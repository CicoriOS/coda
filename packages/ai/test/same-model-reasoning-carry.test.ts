/**
 * Reasoning carry between hosts of the same model.
 *
 * An earlier turn's reasoning replays natively on a different host when the
 * family declares `portable-reasoning` in KDL, both hosts classify to the same
 * class/family/revision, the target's encoder already replays its own
 * reasoning natively, and the stored text is the trace rather than a
 * provider-written summary. Everything else keeps today's demotion to visible
 * `<think>` text.
 *
 * Models are built from specs so the KDL rules, not baked rows, decide.
 */
import { describe, expect, it } from "bun:test";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { stream } from "@oh-my-pi/pi-ai/stream";
import type { Api, AssistantMessage, Message, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const TRACE = "Earlier reasoning: read foo.ts, then patch bar().";
const THINK = `<think>\n${TRACE}\n</think>`;
const DEMOTED = `${THINK}\nPatched.`;

const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type Source = Pick<AssistantMessage, "provider" | "api" | "model">;

function priorTurn(source: Source, thinking: { thinkingSignature?: string; summary?: boolean } = {}): AssistantMessage {
	return {
		role: "assistant",
		...source,
		content: [
			{ type: "thinking", thinking: TRACE, summary: false, ...thinking },
			{ type: "text", text: "Patched." },
		],
		usage: zeroUsage,
		stopReason: "stop",
		timestamp: 1,
	};
}

function history(prior: AssistantMessage): Message[] {
	return [
		{ role: "user", content: "fix the bug", timestamp: 0 },
		prior,
		{ role: "user", content: "continue", timestamp: 2 },
	];
}

function target<TApi extends Api>(
	api: TApi,
	provider: string,
	id: string,
	compat?: ModelSpec<TApi>["compat"],
): Model<TApi> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://example.invalid/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 262_144,
		maxTokens: 32_768,
		...(compat && { compat }),
	} as ModelSpec<TApi>);
}

function completionsAssistant(model: Model<"openai-completions">, messages: Message[]): Record<string, unknown> {
	const assistant = convertMessages(model, { messages }, model.compat).find(message => message.role === "assistant");
	if (!assistant) throw new Error("assistant message missing");
	return assistant as unknown as Record<string, unknown>;
}

async function responsesAssistantItems(
	model: Model<"openrouter">,
	messages: Message[],
	options: { filterReasoningHistory?: boolean } = {},
): Promise<unknown[]> {
	const input = buildResponsesInput({
		model: model as unknown as Model<"openai-responses">,
		context: { messages },
		strictResponsesPairing: true,
		supportsImageDetailOriginal: false,
		nativeHistory: { replay: true, filterReasoning: options.filterReasoningHistory ?? false },
	});
	return input.filter(
		(item: unknown) =>
			typeof item === "object" &&
			item !== null &&
			(("type" in item && item.type === "reasoning") || ("role" in item && item.role === "assistant")),
	);
}

const moonshotK3 = () => target("openai-completions", "moonshot", "kimi-k3");
const openRouterK3 = () => target("openrouter", "openrouter", "moonshotai/kimi-k3");
const factoryK3: Source = { provider: "factory-droid", api: "openai-completions", model: "kimi-k3" };
const fieldSignature = { thinkingSignature: "reasoning_content" };

describe("same-model reasoning carry", () => {
	it("replays another K3 host's reasoning in Moonshot's reasoning_content", () => {
		const wire = completionsAssistant(moonshotK3(), history(priorTurn(factoryK3, fieldSignature)));

		expect(wire.reasoning_content).toBe(TRACE);
		expect(wire.content).toBe("Patched.");
	});

	it("drops another host's Responses item and replays only its text", () => {
		const openRouterItem = JSON.stringify({
			id: "rs_tmp_abc123",
			type: "reasoning",
			status: "completed",
			content: [{ type: "reasoning_text", text: TRACE }],
			summary: [],
		});
		const source: Source = { provider: "openrouter", api: "openrouter", model: "moonshotai/kimi-k3" };

		const wire = completionsAssistant(
			moonshotK3(),
			history(priorTurn(source, { thinkingSignature: openRouterItem })),
		);

		expect(wire.reasoning_content).toBe(TRACE);
		expect(wire.content).toBe("Patched.");
	});

	it("replays carried reasoning as an id-less plaintext item on a fresh OpenRouter Responses session", async () => {
		const items = await responsesAssistantItems(openRouterK3(), history(priorTurn(factoryK3, fieldSignature)));

		expect(items).toEqual([
			{ type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: TRACE }] },
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "Patched.", annotations: [] }],
				status: "completed",
			},
		]);
	});

	it("demotes instead of dropping when the request filters reasoning history", async () => {
		const items = await responsesAssistantItems(openRouterK3(), history(priorTurn(factoryK3, fieldSignature)), {
			filterReasoningHistory: true,
		});

		expect(JSON.stringify(items)).toContain(`"text":${JSON.stringify(THINK)}`);
	});

	it("still demotes on a host whose encoder drops its own reasoning", () => {
		// No flag makes this host's encoder write reasoning for its own turns,
		// so it has no native slot to carry into either.
		const noSlot = target("openai-completions", "custom-k3", "kimi-k3", {
			thinkingFormat: "openai",
			requiresReasoningContentForToolCalls: false,
		});
		const ownSource: Source = { provider: "custom-k3", api: "openai-completions", model: "kimi-k3" };
		expect(
			completionsAssistant(noSlot, history(priorTurn(ownSource, fieldSignature))).reasoning_content,
		).toBeUndefined();

		const carried = completionsAssistant(noSlot, history(priorTurn(factoryK3, fieldSignature)));

		expect(carried.reasoning_content).toBeUndefined();
		expect(carried.content).toBe(DEMOTED);
	});

	it("never carries reasoning from a host that opts out", () => {
		const cursorK3: Source = { provider: "cursor", api: "cursor-agent", model: "kimi-k3" };

		const wire = completionsAssistant(moonshotK3(), history(priorTurn(cursorK3)));

		expect(wire.reasoning_content).not.toBe(TRACE);
		expect(wire.content).toBe(DEMOTED);
	});

	it("never carries reasoning from modified weights that classify as the base model", async () => {
		// Abliteration's Large is an abliterated GLM 5.2 and classifies as GLM 5.2.
		const abliterated: Source = {
			provider: "abliteration",
			api: "openai-responses",
			model: "abliterated-model-large",
		};

		const items = await responsesAssistantItems(
			target("openrouter", "openrouter", "z-ai/glm-5.2"),
			history(priorTurn(abliterated)),
		);

		expect(JSON.stringify(items)).toContain(`"text":${JSON.stringify(THINK)}`);
	});

	it("never carries a provider-written summary", () => {
		const source: Source = { provider: "openrouter", api: "openrouter", model: "moonshotai/kimi-k3" };

		const wire = completionsAssistant(moonshotK3(), history(priorTurn(source, { summary: true })));

		expect(wire.reasoning_content).not.toBe(TRACE);
		expect(wire.content).toBe(DEMOTED);
	});

	describe("reasoning recorded before parsers confirmed the trace stays text", () => {
		const source: Source = { provider: "openrouter", api: "openrouter", model: "moonshotai/kimi-k3" };
		const summaryItem = {
			id: "rs_legacy",
			type: "reasoning",
			summary: [{ type: "summary_text", text: TRACE }],
		};
		const unconfirmed = { summary: undefined };

		it("with its item in the signature", () => {
			const prior = JSON.parse(
				JSON.stringify(priorTurn(source, { ...unconfirmed, thinkingSignature: JSON.stringify(summaryItem) })),
			) as AssistantMessage;

			const wire = completionsAssistant(moonshotK3(), history(prior));

			expect(wire.reasoning_content).not.toBe(TRACE);
			expect(wire.content).toBe(DEMOTED);
		});

		it("keyed by item id", () => {
			const prior = priorTurn(source);
			prior.content[0] = { type: "thinking", thinking: TRACE, itemId: summaryItem.id };
			prior.providerPayload = { type: "openaiResponsesHistory", items: [summaryItem] };

			const wire = completionsAssistant(moonshotK3(), history(prior));

			expect(wire.content).toBe(DEMOTED);
		});

		it("with no item id, its summary only in the native-history payload", () => {
			const prior = priorTurn(source, unconfirmed);
			prior.providerPayload = { type: "openaiResponsesHistory", items: [summaryItem] };

			const wire = completionsAssistant(moonshotK3(), history(prior));

			expect(wire.content).toBe(DEMOTED);
		});

		it("already reparented, with neither signature nor payload", () => {
			const wire = completionsAssistant(moonshotK3(), history(priorTurn(source, unconfirmed)));

			expect(wire.content).toBe(DEMOTED);
		});
	});

	it("keeps an errored turn's reasoning as text on a Responses host", async () => {
		const prior = priorTurn(factoryK3, fieldSignature);
		prior.stopReason = "error";

		const items = await responsesAssistantItems(openRouterK3(), history(prior));

		expect(JSON.stringify(items)).toContain(`"text":${JSON.stringify(THINK)}`);
	});

	it("judges a routed turn by the model that actually served it", () => {
		const devinK3: Source = { provider: "devin", api: "devin-agent", model: "kimi-k3" };
		const servedElsewhere = { ...priorTurn(devinK3), upstreamModel: "MODEL_GOOGLE_GEMINI_3_PRO" };
		const servedByK3 = { ...priorTurn(devinK3), upstreamModel: "kimi-k3" };

		expect(completionsAssistant(moonshotK3(), history(servedElsewhere)).content).toBe(DEMOTED);
		expect(completionsAssistant(moonshotK3(), history(servedByK3)).reasoning_content).toBe(TRACE);
	});

	it("carries the same DeepSeek revision between hosts", () => {
		const source: Source = { provider: "openrouter", api: "openrouter", model: "deepseek/deepseek-v4-flash" };

		const wire = completionsAssistant(
			target("openai-completions", "deepseek", "deepseek-v4-flash"),
			history(priorTurn(source, fieldSignature)),
		);

		expect(wire.reasoning_content).toBe(TRACE);
		expect(wire.content).toBe("Patched.");
	});

	it("still demotes reasoning from a different revision of the family", () => {
		const source: Source = { provider: "openrouter", api: "openrouter", model: "deepseek/deepseek-v4-flash" };

		const wire = completionsAssistant(
			target("openai-completions", "deepseek", "deepseek-v4.1-flash"),
			history(priorTurn(source, fieldSignature)),
		);

		expect(wire.reasoning_content).not.toBe(TRACE);
		expect(wire.content).toBe(DEMOTED);
	});

	it("keeps demoting a family that is not declared portable, even with a matching identity", async () => {
		// gpt-5.6-sol and gpt-5.6-terra share class/family/revision; GPT reasoning
		// reaches omp as summaries plus encrypted content, so it is not declared.
		const terra: Source = { provider: "openai-codex", api: "openai-codex-responses", model: "gpt-5.6-terra" };

		const items = await responsesAssistantItems(
			target("openrouter", "openrouter", "openai/gpt-5.6-sol"),
			history(priorTurn(terra)),
		);
		const wire = JSON.stringify(items);

		expect(wire).not.toContain(`"reasoning_text","text":${JSON.stringify(TRACE)}`);
		expect(wire).toContain(`"text":${JSON.stringify(THINK)}`);
	});
});

describe("chat-completions parser confirms its reasoning as the trace", () => {
	it("carries a Moonshot reasoning_content turn to OpenRouter", async () => {
		const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
			`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "kimi-k3", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
		const body = [
			chunk({ role: "assistant", reasoning_content: TRACE }),
			chunk({ content: "Patched." }),
			chunk({}, "stop"),
			"data: [DONE]\n\n",
		].join("");
		const fetchImpl = Object.assign(
			async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
			{ preconnect: fetch.preconnect },
		);
		const prior = await stream(moonshotK3(), { messages: [] }, { apiKey: "test-key", fetch: fetchImpl }).result();

		expect(prior.content[0]).toMatchObject({ type: "thinking", thinking: TRACE, summary: false });
		const items = await responsesAssistantItems(openRouterK3(), history(prior));
		expect(items[0]).toEqual({ type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: TRACE }] });
	});
});
