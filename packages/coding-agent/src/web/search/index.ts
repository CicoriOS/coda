import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { type Api, type AssistantMessage, type Model, tokenUsage } from "@oh-my-pi/pi-ai";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { formatAge, formatCount, prompt, truncate } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import type { ModelRegistry } from "../../config/model-registry";
import { settings, type Settings } from "../../config/settings";
import type { CustomTool, CustomToolContext } from "../../extensibility/custom-tools/types";
import webSearchSystemPrompt from "../../prompts/system/web-search.md" with { type: "text" };
import webSearchDescription from "../../prompts/tools/web-search.md" with { type: "text" };
import { journalCompletion, type ModelUsageLedger } from "../../session/model-usage-journal";
import type { ToolSession } from "../../tools";
import { throwIfAborted } from "../../tools/tool-errors";
import { searchAnthropic } from "./providers/anthropic";
import { searchCodex } from "./providers/codex";
import { searchGemini } from "./providers/gemini";
import { applyQueryConstraints, parseSearchQuery, scopeConstraints } from "./query";
import {
	DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS,
	MAX_WEB_SEARCH_TIMEOUT_SECONDS,
	SearchProviderError,
	getSearchProviderLabel,
	type SearchResponse,
	type SearchResultDetails,
} from "./types";

import { cfgProvidersWebSearchTimeoutSeconds } from "../../session/settings";

/** Web search tool parameters schema */
export const webSearchSchema = type({
	query: "string",
	recency: "'day' | 'week' | 'month' | 'year'?",
	limit: "number?",
	max_tokens: "number?",
	temperature: "number?",
	num_search_results: "number?",
	"google_search?": type({ "[string]": "unknown" }),
	"code_execution?": type({ "[string]": "unknown" }),
	"url_context?": type({ "[string]": "unknown" }),
});

export type SearchToolParams = typeof webSearchSchema.infer;

/** Format response for LLM consumption. `notes` lead the output (e.g. relaxed-constraint warnings). */
function formatForLLM(response: SearchResponse, notes: readonly string[] = []): string {
	const parts: string[] = [];
	for (const note of notes) {
		parts.push(`Note: ${note}`);
	}

	if (response.answer) {
		parts.push(response.answer);
		if (response.sources.length > 0) {
			parts.push("\n## Sources");
			parts.push(formatCount("source", response.sources.length));
		}
	}

	for (const [i, src] of response.sources.entries()) {
		const age = formatAge(src.ageSeconds) || src.publishedDate;
		const agePart = age ? ` (${age})` : "";
		parts.push(`[${i + 1}] ${src.title}${agePart}\n    ${src.url}`);
		if (src.snippet) {
			parts.push(`    ${truncate(src.snippet, 240)}`);
		}
	}

	if (response.citations && response.citations.length > 0) {
		parts.push("\n## Citations");
		parts.push(formatCount("citation", response.citations.length));
		for (const [i, citation] of response.citations.entries()) {
			const title = citation.title || citation.url;
			parts.push(`[${i + 1}] ${title}\n    ${citation.url}`);
			if (citation.citedText) {
				parts.push(`    ${truncate(citation.citedText, 240)}`);
			}
		}
	}

	if (response.relatedQuestions && response.relatedQuestions.length > 0) {
		parts.push("\n## Related");
		parts.push(formatCount("question", response.relatedQuestions.length));
		for (const q of response.relatedQuestions) {
			parts.push(`- ${q}`);
		}
	}

	if (response.searchQueries && response.searchQueries.length > 0) {
		parts.push(`Search queries: ${response.searchQueries.length}`);
		for (const query of response.searchQueries.slice(0, 3)) {
			parts.push(`- ${truncate(query, 120)}`);
		}
	}

	return parts.join("\n");
}

interface ExecuteSearchOptions {
	modelRegistry?: ModelRegistry;
	sessionId?: string;
	settings?: Settings;
	signal?: AbortSignal;
	/** Session journal each provider response's usage is billed to; unjournaled when omitted. */
	usageLedger?: Partial<ModelUsageLedger>;
}

/**
 * A provider response's token usage as an assistant message for the session's usage journal, or
 * `undefined` when the provider reported no usage. Search usage carries no billed amount, so
 * the cost is the catalog price of the reported tokens; per-search fees are not included.
 */
function searchUsageMessage(
	model: Model<Api>,
	response: SearchResponse,
	duration: number,
): AssistantMessage | undefined {
	const reported = response.usage;
	if (!reported) return undefined;
	const usage = tokenUsage(reported.inputTokens, reported.outputTokens);
	// A provider's total can count token classes (reasoning, cached input) the split leaves out.
	if (reported.totalTokens !== undefined && reported.totalTokens > usage.totalTokens) {
		usage.totalTokens = reported.totalTokens;
	}
	if (reported.searchRequests !== undefined) usage.server = { webSearch: reported.searchRequests };
	calculateCost(model, usage);
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: response.model ?? model.id,
		usage,
		stopReason: "stop",
		timestamp: Date.now(),
		duration,
	};
}

/** The synced web role names one manifest entry, not a local fallback chain. */
export async function runSearchQuery(
	params: SearchToolParams,
	options: ExecuteSearchOptions,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: SearchResultDetails }> {
	const { modelRegistry, sessionId, signal } = options;
	throwIfAborted(signal);
	const activeSettings = options.settings ?? settings;
	try {
		if (cfgOffline.get(activeSettings)) throw new Error("Web search is unavailable offline.");
		const selector = activeSettings.getGlobalModelRole("web");
		const model = selector ? modelRegistry?.findChorusModel(selector) : undefined;
		if (!modelRegistry || !model?.baseUrl.trim()) throw new Error("No Chorus web search model is available.");
		const search = model.api === "google-gemini-cli" ? searchGemini
			: model.api === "anthropic-messages" ? searchAnthropic
			: model.api === "openai-codex-responses" ? searchCodex
			: undefined;
		if (!search) throw new Error(`Model ${model.provider}/${model.id} does not support web search.`);
		const parsedQuery = parseSearchQuery(params.query);
		const scope = parsedQuery.hasConstraints ? scopeConstraints(parsedQuery) : undefined;
		const seconds = cfgProvidersWebSearchTimeoutSeconds.get(activeSettings);
		const timeoutMs = Number.isFinite(seconds) && seconds > 0
			? Math.ceil(Math.min(seconds, MAX_WEB_SEARCH_TIMEOUT_SECONDS) * 1_000)
			: DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS * 1_000;
		const sentAt = Date.now();
		const response = await search({
			query: params.query,
			parsedQuery,
			limit: params.limit,
			recency: params.recency,
			systemPrompt: webSearchSystemPrompt,
			maxOutputTokens: params.max_tokens,
			numSearchResults: params.num_search_results,
			temperature: params.temperature,
			googleSearch: params.google_search,
			codeExecution: params.code_execution,
			urlContext: params.url_context,
			signal,
			timeoutMs,
			model,
			modelRegistry,
			sessionId,
		});
		// A response discarded by scope or grounding checks is still billed.
		const billed = searchUsageMessage(model, response, Date.now() - sentAt);
		if (billed) journalCompletion(options.usageLedger, { purpose: "web-search", usageOnly: true })?.(billed);
		if (!response.sources.length && !response.citations?.length) {
			if (response.provider === "none") throw new Error("Web search returned no sources.");
			throw new SearchProviderError(response.provider, "The Chorus web search model returned no sources.", 204);
		}
		let finalResponse = response;
		const constraintNotes: string[] = [];
		if (parsedQuery.hasConstraints) {
			const filtered = applyQueryConstraints(response.sources, parsedQuery);
			const citations = scope ? response.citations?.filter(scope.matches) : response.citations;
			if (filtered.sources.length !== response.sources.length || citations !== response.citations) {
				finalResponse = {
					...response,
					sources: filtered.sources,
					...(citations === undefined ? {} : { citations }),
				};
			}
			for (const label of filtered.dropped) {
				constraintNotes.push(`no results matched \`${label}\`; the constraint was relaxed`);
			}
			if (scope) {
				if (filtered.sources.length === 0 && !citations?.length) {
					return {
						content: [{ type: "text", text: `No results matched \`${scope.label}\`.` }],
						details: { response: { provider: response.provider, sources: [] } },
					};
				}
				const offScope =
					response.sources.filter(source => !scope.matches(source)).length +
					(response.citations?.length ?? 0) -
					(citations?.length ?? 0);
				if (response.answer?.trim() && offScope > 0) {
					constraintNotes.push(
						`removed ${formatCount("source", offScope)} outside \`${scope.label}\`; the answer text is unfiltered and may draw on them`,
					);
				}
			}
		}
		if (finalResponse.answer?.trim()) {
			constraintNotes.unshift(
				`synthesized answer by ${model.provider}/${model.id} hosted search, not a result list; check claims against the cited sources`,
			);
		}
		return {
			content: [{ type: "text", text: formatForLLM(finalResponse, constraintNotes) }],
			details: { response: finalResponse },
		};
	} catch (error) {
		throwIfAborted(signal);
		const message = error instanceof Error ? error.message : String(error);
		const provider = error instanceof SearchProviderError ? error.provider : "none";
		const failures = error instanceof SearchProviderError ? [{
			provider: error.provider,
			label: getSearchProviderLabel(error.provider),
			reason: truncate(message.replace(/\s+/g, " ").trim(), 240),
			status: error.status,
		}] : undefined;
		return {
			content: [{ type: "text", text: `Error: ${message}` }],
			details: { response: { provider, sources: [] }, error: message, failures },
		};
	}
}

const plainDescription = prompt.render(webSearchDescription);

export class WebSearchTool implements AgentTool<typeof webSearchSchema, SearchResultDetails> {
	readonly name = "web_search";
	readonly approval = "read" as const;
	readonly label = "Web Search";
	readonly parameters = webSearchSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Search the web for up-to-date information";

	#session: ToolSession;

	constructor(session: ToolSession) {
		this.#session = session;
	}

	readonly description = plainDescription;

	async execute(
		_toolCallId: string,
		params: SearchToolParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<SearchResultDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<SearchResultDetails>> {
		const sessionId = this.#session.getSessionId?.() ?? undefined;
		return runSearchQuery(params, {
			modelRegistry: this.#session.modelRegistry,
			sessionId,
			settings: this.#session.settings,
			signal,
			usageLedger: this.#session.sessionManager,
		});
	}
}

/** Web search tool as CustomTool for consumers embedding the custom-tool API. */
export const webSearchCustomTool: CustomTool<typeof webSearchSchema, SearchResultDetails> = {
	name: "web_search",
	label: "Web Search",
	description: plainDescription,
	parameters: webSearchSchema,

	approval: "read",
	async execute(
		_toolCallId: string,
		params: SearchToolParams,
		_onUpdate,
		ctx: CustomToolContext,
		signal?: AbortSignal,
	) {
		const sessionId = ctx.sessionManager.getSessionId();
		return runSearchQuery(params, {
			modelRegistry: ctx.modelRegistry,
			sessionId,
			signal,
		});
	},
};

export function getSearchTools(): CustomTool<typeof webSearchSchema, SearchResultDetails>[] {
	return [webSearchCustomTool];
}

export type { SearchProviderId as SearchProvider, SearchResponse } from "./types";
