/** Gemini message conversion and Cloud Code Assist streaming helpers. */

import { renderDemotedThinking } from "../dialect/demotion";
import { ThinkingFenceStripper } from "../dialect/thinking-fence-strip";
import type {
	AssistantMessage,
	Context,
	ImageContent,
	Model,
	StopReason,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	Usage,
} from "../types";
import { normalizeToolCallId } from "../utils";
import type { AssistantMessageEventStream } from "../utils/event-stream";
import { normalizeSchemaForCCA, normalizeSchemaForGoogle, toolWireSchema } from "../utils/schema";
import type {
	Content,
	FunctionCallingConfigMode,
	Part,
	UsageMetadata,
} from "./google-types";
import { transformMessages } from "./transform-messages";
import { NON_VISION_IMAGE_PLACEHOLDER } from "./vision-guard";

export type {
	Content,
	FunctionCallingConfigMode,
	ThinkingConfig,
} from "./google-types";
export { normalizeSchemaForGoogle };

type GoogleApiType = "google-generative-ai" | "google-gemini-cli" | "google-vertex";

function convertGoogleImagePart(image: ImageContent): Part {
	if (image.providerFile?.provider === "google" && image.providerFile.uri) {
		return { fileData: { fileUri: image.providerFile.uri, mimeType: image.mimeType } };
	}
	return image.url
		? { fileData: { fileUri: image.url, mimeType: image.mimeType } }
		: { inlineData: { mimeType: image.mimeType, data: image.data } };
}

/**
 * Thinking level for Gemini 3+ models. Mirrors Google's `ThinkingLevel` enum values,
 * plus the API-documented lowercase `xhigh` (Gemini 4 Hydrogen) the SDK enum lacks.
 * Defined here (not in any specific provider) so all Google providers can reference it
 * without inducing a circular dependency.
 */
export type GoogleThinkingLevel = "THINKING_LEVEL_UNSPECIFIED" | "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "xhigh";

/**
 * Determines whether a streamed Gemini `Part` should be treated as "thinking".
 *
 * Protocol note (Gemini / Vertex AI thought signatures):
 * - `thought: true` is the definitive marker for thinking content (thought summaries).
 * - `thoughtSignature` is an encrypted representation of the model's internal thought process
 *   used to preserve reasoning context across multi-turn interactions.
 * - `thoughtSignature` can appear on ANY part type (text, functionCall, etc.) - it does NOT
 *   indicate the part itself is thinking content.
 * - For non-functionCall responses, the signature appears on the last part for context replay.
 * - When persisting/replaying model outputs, signature-bearing parts must be preserved as-is;
 *   do not merge/move signatures across parts.
 *
 * See: https://ai.google.dev/gemini-api/docs/thought-signatures
 */
export function isThinkingPart(part: Pick<Part, "thought" | "thoughtSignature">): boolean {
	return part.thought === true;
}

/**
 * Retain thought signatures during streaming.
 *
 * Some backends only send `thoughtSignature` on the first delta for a given part/block; later deltas may omit it.
 * This helper preserves the last non-empty signature for the current block.
 *
 * Note: this does NOT merge or move signatures across distinct response parts. It only prevents
 * a signature from being overwritten with `undefined` within the same streamed block.
 */
export function retainThoughtSignature(existing: string | undefined, incoming: string | undefined): string | undefined {
	if (typeof incoming === "string" && incoming.length > 0) return incoming;
	return existing;
}

// Thought signatures must be base64 for Google APIs (TYPE_BYTES).
const base64SignaturePattern = /^[A-Za-z0-9+/]+={0,2}$/;

export const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";
const SKIP_THOUGHT_SIGNATURE_BASE64 = Buffer.from(SKIP_THOUGHT_SIGNATURE).toString("base64");

function isValidThoughtSignature(signature: string | undefined): boolean {
	if (!signature) return false;
	if (signature.length % 4 !== 0) return false;
	return base64SignaturePattern.test(signature);
}

/**
 * Only keep signatures from the same provider/model and with valid base64.
 */
function resolveThoughtSignature(isSameProviderAndModel: boolean, signature: string | undefined): string | undefined {
	return isSameProviderAndModel && isValidThoughtSignature(signature) ? signature : undefined;
}

/** Sort the items whose key is known into key order within the slots they occupy; others stay put. */
function sortKnownInPlace<T>(items: T[], keyOf: (item: T) => number | undefined): void {
	const known: Array<{ position: number; key: number; item: T }> = [];
	items.forEach((item, position) => {
		const key = keyOf(item);
		if (key !== undefined) known.push({ position, key, item });
	});
	if (known.length < 2) return;
	const inOrder = [...known].sort((a, b) => a.key - b.key);
	known.forEach(({ position }, index) => {
		items[position] = inOrder[index].item;
	});
}

/**
 * Gemini pairs id-less function responses with calls by position. The agent loop stores
 * parallel results in call order, but histories can still arrive out of call order (sessions
 * saved by older versions, contexts built through the SDK), so the converters guard the wire:
 * record each call as it is emitted and each response with its call, then {@link apply} sorts
 * every turn's matched responses back into call order within the slots they already occupy.
 */
export class FunctionCallOrder {
	#ordinals = new Map<string, number>();
	#responses = new Map<Part, number>();
	#next = 0;

	call(id: string): void {
		this.#ordinals.set(id, this.#next++);
	}

	/** The call ordinal of `id`, if that call was recorded. */
	ordinal(id: string): number | undefined {
		return this.#ordinals.get(id);
	}

	response(part: Part, callId: string): void {
		const ordinal = this.#ordinals.get(callId);
		if (ordinal !== undefined) this.#responses.set(part, ordinal);
	}

	apply(contents: readonly { parts?: Part[] }[]): void {
		for (const content of contents) {
			if (content.parts) sortKnownInPlace(content.parts, part => this.#responses.get(part));
		}
	}
}

/**
 * Convert internal messages to Gemini Content[] format.
 */
export function convertMessages<T extends GoogleApiType>(model: Model<T>, context: Context): Content[] {
	const contents: Content[] = [];
	const emittedToolCallNames = new Map<string, string>();
	const callOrder = new FunctionCallOrder();

	const transformedMessages = transformMessages(context.messages, model, id => normalizeToolCallId(id));

	// Gemini < 3 image tool results go in a separate user turn, but parallel tool results must
	// stay a single contiguous functionResponse turn ("number of function response parts is not
	// equal to number of function call parts"). Buffer image turns and flush them only after the
	// merged functionResponse turn is complete, each result's images in its call's order.
	let pendingToolImages: Array<{ ordinal: number | undefined; parts: Part[] }> = [];
	const flushPendingToolImages = () => {
		if (pendingToolImages.length === 0) return;
		sortKnownInPlace(pendingToolImages, group => group.ordinal);
		contents.push({ role: "user", parts: pendingToolImages.flatMap(group => group.parts) });
		pendingToolImages = [];
	};

	for (const msg of transformedMessages) {
		if (msg.role !== "toolResult") flushPendingToolImages();
		if (msg.role === "user" || msg.role === "developer") {
			if (typeof msg.content === "string") {
				// Skip empty user messages
				if (!msg.content || msg.content.trim() === "") continue;
				contents.push({
					role: "user",
					parts: [{ text: msg.content.toWellFormed() }],
				});
			} else {
				const supportsImages = model.input.includes("image");
				const parts: Part[] = [];
				let omittedImages = false;
				for (const item of msg.content) {
					if (item.type === "text") {
						const text = item.text.toWellFormed();
						if (text.trim().length === 0) continue;
						parts.push({ text });
					} else if (supportsImages) {
						parts.push(convertGoogleImagePart(item));
					} else {
						omittedImages = true;
					}
				}
				if (omittedImages) {
					parts.push({ text: NON_VISION_IMAGE_PLACEHOLDER });
				}
				if (parts.length === 0) continue;
				contents.push({
					role: "user",
					parts,
				});
			}
		} else if (msg.role === "assistant") {
			const parts: Part[] = [];
			// Check if message is from same provider and model - only then keep thinking blocks
			const isSameProviderAndModel = msg.provider === model.provider && msg.model === model.id;
			const dropsUnsignedThinking = model.compat.dropUnsignedThinking;
			let isFirstToolCall = true;

			for (const block of msg.content) {
				if (block.type === "text") {
					// Skip empty text blocks - they can cause issues with some models (e.g. Claude via Antigravity)
					if (!block.text || block.text.trim() === "") continue;
					const thoughtSignature = resolveThoughtSignature(isSameProviderAndModel, block.textSignature);
					parts.push({
						text: block.text.toWellFormed(),
						...(thoughtSignature && { thoughtSignature }),
					});
				} else if (block.type === "thinking") {
					const thoughtSignature = resolveThoughtSignature(isSameProviderAndModel, block.thinkingSignature);
					// Skip empty thinking unless it carries the signature of a signature-only thought part
					if ((!block.thinking || block.thinking.trim() === "") && !thoughtSignature) continue;
					if (dropsUnsignedThinking && !thoughtSignature) continue;
					if (isSameProviderAndModel) {
						// The model's own thinking replays in the thought slot even unsigned: Gemini
						// signs the part after a thought summary, not the summary, and replayed as
						// visible text the summary's fence leaks into later answers.
						parts.push({
							thought: true,
							text: block.thinking.toWellFormed(),
							...(thoughtSignature && { thoughtSignature }),
						});
					} else {
						parts.push({
							text: renderDemotedThinking(model.id, block.thinking),
						});
					}
				} else if (block.type === "toolCall") {
					emittedToolCallNames.set(block.id, block.name);
					callOrder.call(block.id);
					// Gemini 3 requires a thought signature on function calls it makes. The
					// public API requires the bypass sentinel on every unsigned call. Cloud
					// Code Assist and Vertex AI require it only when the first call itself is
					// unsigned; signed-first parallel turns must leave unsigned secondary calls
					// bare. (#9638, #10602)
					const thoughtSignature = resolveThoughtSignature(isSameProviderAndModel, block.thoughtSignature);
					const requiresFallback =
						model.compat.requiresSkipThoughtSignature ||
						(isFirstToolCall && model.compat.requiresSkipThoughtSignatureOnFirstFunctionCall);
					const skipSignature = model.compat.base64SkipThoughtSignature
						? SKIP_THOUGHT_SIGNATURE_BASE64
						: SKIP_THOUGHT_SIGNATURE;
					const effectiveSignature = thoughtSignature || (requiresFallback ? skipSignature : undefined);
					isFirstToolCall = false;

					const part: Part = {
						functionCall: {
							name: block.name,
							args: block.arguments ?? {},
							...(model.compat.supportsFunctionPartId ? { id: block.id } : {}),
						},
					};
					if (effectiveSignature) {
						part.thoughtSignature = effectiveSignature;
					}
					parts.push(part);
				}
			}

			if (parts.length === 0) continue;
			contents.push({
				role: "model",
				parts,
			});
		} else if (msg.role === "toolResult") {
			// Extract text and image content
			const supportsImages = model.input.includes("image");
			const textContent = msg.content.filter((c): c is TextContent => c.type === "text");
			const textResult = textContent.map(c => c.text).join("\n");
			const imageContent = supportsImages ? msg.content.filter((c): c is ImageContent => c.type === "image") : [];
			const omittedImages = !supportsImages && msg.content.some((c): c is ImageContent => c.type === "image");

			const hasText = textResult.length > 0;
			const hasImages = imageContent.length > 0;

			// Gemini 3+ models support multimodal function responses with images nested inside
			// functionResponse.parts. Claude and other non-Gemini models behind Cloud Code Assist /
			// Antigravity also accept this shape. Gemini < 3 still needs a separate user image turn.
			const modelSupportsMultimodalFunctionResponse = model.compat.multimodalFunctionResponse;

			// Use "output" key for success, "error" key for errors as per SDK documentation
			const responseValue = omittedImages
				? [hasText ? textResult.toWellFormed() : "", NON_VISION_IMAGE_PLACEHOLDER].filter(Boolean).join("\n")
				: hasText
					? textResult.toWellFormed()
					: hasImages
						? "(see attached image)"
						: "";

			const imageParts = imageContent.map(convertGoogleImagePart);

			const includeId = model.compat.supportsFunctionPartId;
			const emittedName = emittedToolCallNames.get(msg.toolCallId);
			const functionResponsePart: Part = {
				functionResponse: {
					name: emittedName ?? msg.toolName,
					response: msg.isError ? { error: responseValue } : { output: responseValue },
					...(hasImages && modelSupportsMultimodalFunctionResponse && { parts: imageParts }),
					...(includeId ? { id: msg.toolCallId } : {}),
				},
			};
			callOrder.response(functionResponsePart, msg.toolCallId);

			// Cloud Code Assist API requires all function responses to be in a single user turn.
			// Check if the last content is already a user turn with function responses and merge.
			const lastContent = contents[contents.length - 1];
			if (lastContent?.role === "user" && lastContent.parts?.some(p => p.functionResponse)) {
				lastContent.parts.push(functionResponsePart);
			} else {
				contents.push({
					role: "user",
					parts: [functionResponsePart],
				});
			}

			// For Gemini < 3, buffer images for a separate user message after the functionResponse turn
			if (hasImages && !modelSupportsMultimodalFunctionResponse) {
				pendingToolImages.push({
					ordinal: callOrder.ordinal(msg.toolCallId),
					parts: [{ text: "Tool result image:" }, ...imageParts],
				});
			}
		}
	}
	flushPendingToolImages();
	callOrder.apply(contents);

	return contents;
}

/**
 * Convert tools to Gemini function declarations format.
 *
 * We prefer `parametersJsonSchema` (full JSON Schema: anyOf/oneOf/const/etc.).
 *
 * Claude models via Cloud Code Assist require the legacy `parameters` field; the API
 * translates it into Anthropic's `input_schema`. When using that path, we sanitize the
 * schema to remove Google-unsupported JSON Schema keywords.
 */
export function convertTools(
	tools: Tool[],
	model: Model<"google-generative-ai" | "google-gemini-cli" | "google-vertex">,
): { functionDeclarations: Record<string, unknown>[] }[] | undefined {
	if (tools.length === 0) return undefined;

	/**
	 * Claude models on Cloud Code Assist need the legacy `parameters` field;
	 * the API translates it into Anthropic's `input_schema`.
	 */
	const useParameters = model.compat.ccaLegacyParametersSchema;

	return [
		{
			functionDeclarations: tools.map(tool => ({
				name: tool.name,
				description: tool.description || "",
				...(useParameters
					? { parameters: normalizeSchemaForCCA(toolWireSchema(tool)) }
					: { parametersJsonSchema: normalizeSchemaForGoogle(toolWireSchema(tool)) }),
			})),
		},
	];
}

/**
 * Map tool choice string to Gemini FunctionCallingConfigMode.
 */
export function mapToolChoice(choice: string): FunctionCallingConfigMode {
	switch (choice) {
		case "auto":
			return "AUTO";
		case "none":
			return "NONE";
		case "any":
			return "ANY";
		default:
			return "AUTO";
	}
}

/**
 * Map string finish reason to our StopReason (for raw API responses).
 */
export function mapStopReasonString(reason: string): StopReason {
	switch (reason) {
		case "STOP":
			return "stop";
		case "MAX_TOKENS":
		case "CONTINUATION":
			return "length";
		default:
			return "error";
	}
}

/**
 * Bounded retries for the well-known Gemini "empty response" failure: a benign
 * `finishReason: STOP` carrying only an empty/whitespace text part and no tool call.
 */
export const MAX_EMPTY_STREAM_RETRIES = 2;
export const EMPTY_STREAM_BASE_DELAY_MS = 500;

/**
 * Attempts per continuation request of a segmented generation (`followGoogleContinuations`).
 * A failed resume discards every segment already streamed, so transient failures (429, 5xx,
 * network errors, a resume that never returns headers) retry here instead of restarting the
 * whole generation upstream.
 */
export const CONTINUATION_MAX_ATTEMPTS = 4;

/**
 * Whether a completed Google assistant message carries content worth delivering.
 *
 * A tool call or any non-whitespace text counts as meaningful. An empty/whitespace-only
 * text part — or thinking that never produced an answer — is the "empty response" failure:
 * delivered as-is the agent loop has nothing to act on and silently halts, so the request
 * must be retried instead of surfaced.
 */
export function hasMeaningfulGoogleContent(output: AssistantMessage): boolean {
	for (const block of output.content) {
		if (block.type === "toolCall") return true;
		if (block.type === "text" && block.text.trim().length > 0) return true;
	}
	return false;
}

/** `usageMetadata` of a generation Google split into segments, as `followGoogleContinuations` passes it on. */
export interface ContinuedUsageMetadata extends UsageMetadata {
	/**
	 * Not sent by Google. The current segment's own total: its prompt is the original
	 * prompt plus all earlier output, so it is the conversation's real size, while the
	 * counts above are summed across the segments' requests (each is billed).
	 */
	contextTokenCount?: number;
}

/**
 * Maps Gemini `usageMetadata` onto {@link Usage} (cost zeroed for `calculateCost`).
 *
 * `promptTokenCount` includes `cachedContentTokenCount`, so input = prompt − cached,
 * matching the OpenAI convention where input + cacheRead = total prompt tokens.
 * Upstream sometimes omits `promptTokenCount` or reports a cache count above the
 * prompt (Antigravity), so the prompt falls back to `total − candidates − thoughts`
 * and cached tokens are clamped to it: input is never negative.
 * Ref: https://ai.google.dev/api/generate-content#v1beta.GenerateContentResponse.UsageMetadata
 */
export function mapGoogleUsage(metadata: ContinuedUsageMetadata): Usage {
	const candidates = metadata.candidatesTokenCount || 0;
	const thinking = metadata.thoughtsTokenCount || 0;
	const total = metadata.totalTokenCount || 0;
	const prompt = metadata.promptTokenCount || Math.max(0, total - candidates - thinking);
	const cacheRead = Math.min(metadata.cachedContentTokenCount || 0, prompt);
	return {
		input: prompt - cacheRead,
		output: candidates + thinking,
		cacheRead,
		cacheWrite: 0,
		totalTokens: total,
		...(thinking > 0 ? { reasoningTokens: thinking } : {}),
		...(metadata.contextTokenCount !== undefined ? { contextTokens: metadata.contextTokenCount } : {}),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

const USAGE_COUNTS = [
	"promptTokenCount",
	"candidatesTokenCount",
	"thoughtsTokenCount",
	"totalTokenCount",
	"cachedContentTokenCount",
] as const;

/**
 * Usage of a generation split into segments: every count is summed, since each segment's
 * request is billed in full, and `contextTokenCount` is the latest segment's own total.
 * That segment's prompt is the original prompt plus all earlier output, so its total is
 * what one unsplit request would report; the summed total re-counts the earlier output
 * once per later segment and would make the conversation look several times its size.
 */
function addGoogleUsage(earlier: UsageMetadata, segment: UsageMetadata): ContinuedUsageMetadata {
	const sum: ContinuedUsageMetadata = { ...segment };
	for (const key of USAGE_COUNTS) {
		if (earlier[key] !== undefined || segment[key] !== undefined)
			sum[key] = (earlier[key] ?? 0) + (segment[key] ?? 0);
	}
	// Some chunks omit `totalTokenCount`; fall back to the segment's parts, as `mapGoogleUsage` does.
	const segmentTotal =
		segment.totalTokenCount ||
		(segment.promptTokenCount ?? 0) + (segment.candidatesTokenCount ?? 0) + (segment.thoughtsTokenCount ?? 0);
	if (segmentTotal > 0) sum.contextTokenCount = segmentTotal;
	return sum;
}

/**
 * Streams a generation Google splits into output segments as one stream of chunks.
 *
 * Gemini 4 Hydrogen ends each 65,536-token segment of a longer generation with
 * `finishReason: CONTINUATION` and a `continuationToken`; resending the same request with
 * that token streams the next segment. `resume` sends that request. Chunks pass through
 * as they arrive, except that a CONTINUATION finish carrying a token is dropped (the next
 * segment follows it), so the consumer sees one generation. From the second segment on,
 * usage is summed across segments (see `addGoogleUsage`): each segment reports only its
 * own request, whose prompt is the original prompt plus all output so far.
 * A CONTINUATION without a token is passed on and ends the generation as cut short.
 * Each resume resends the request unchanged, so Google caps the whole generation at its
 * `maxOutputTokens`: the segment that reaches it ends with MAX_TOKENS (verified live on
 * the Gemini API, ending at exactly the requested total), which passes through as `length`.
 * Ref: https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-4-hydrogen
 */
export async function* followGoogleContinuations<C>(
	firstSegment: AsyncIterable<C>,
	responseOf: (chunk: C) =>
		| {
				candidates?: { finishReason?: string; continuationToken?: string }[];
				usageMetadata?: UsageMetadata;
		  }
		| undefined,
	resume: (continuationToken: string) => Promise<AsyncIterable<C>>,
): AsyncGenerator<C> {
	let segment: AsyncIterable<C> | undefined = firstSegment;
	// Unset until a segment ends in CONTINUATION, so an unsplit generation keeps Google's usage as sent.
	let earlierUsage: UsageMetadata | undefined;
	while (segment) {
		let continuationToken: string | undefined;
		let segmentUsage: UsageMetadata | undefined;
		for await (const chunk of segment) {
			const response = responseOf(chunk);
			const candidate = response?.candidates?.[0];
			if (candidate?.finishReason === "CONTINUATION" && candidate.continuationToken) {
				continuationToken = candidate.continuationToken;
				candidate.finishReason = undefined;
			}
			if (response?.usageMetadata) {
				segmentUsage = response.usageMetadata;
				if (earlierUsage) response.usageMetadata = addGoogleUsage(earlierUsage, segmentUsage);
			}
			yield chunk;
		}
		segment = undefined;
		if (continuationToken) {
			earlierUsage = addGoogleUsage(earlierUsage ?? {}, segmentUsage ?? {});
			segment = await resume(continuationToken);
		}
	}
}

/**
 * Module-local counter for generating unique tool call IDs across Google providers.
 * Shared so that a single monotonically-increasing sequence is used regardless of which
 * Google API surface produced the stream — purely for uniqueness, not ordering semantics.
 */
let toolCallCounter = 0;

export function nextToolCallId(name: string): string {
	return `${name}_${Date.now()}_${++toolCallCounter}`;
}

/**
 * Push the appropriate `text_end` / `thinking_end` event for the given block.
 * Shared between the SDK-backed stream consumer and the gemini-cli SSE consumer so
 * the end-of-block event shape stays in lockstep.
 */
export function pushBlockEndEvent(
	block: TextContent | ThinkingContent,
	contentIndex: number,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
): void {
	if (block.type === "text") {
		stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
	} else {
		stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
	}
}

/**
 * Push the three lifecycle events (`toolcall_start` / `toolcall_delta` / `toolcall_end`) for a
 * fully-assembled `ToolCall`. Caller is responsible for appending the toolCall to `output.content`
 * before invoking — this helper does not mutate `output.content`.
 */
export function pushToolCallEvents(
	toolCall: ToolCall,
	contentIndex: number,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
): void {
	stream.push({ type: "toolcall_start", contentIndex, partial: output });
	stream.push({
		type: "toolcall_delta",
		contentIndex,
		delta: JSON.stringify(toolCall.arguments),
		partial: output,
	});
	stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
}

/** How {@link GoogleTextBlocks} keeps thought text: healed of leaked fence delimiters (#8719), or as received. */
export type GoogleThoughtText = "healed" | "verbatim";

/**
 * Folds streamed generateContent text and thought parts into text and thinking
 * blocks, opening a new block whenever the part kind changes. A part's
 * `thoughtSignature` stays on the block it belongs to; the empty text part
 * Gemini sends after a reply's last chunk signs the open block.
 *
 * {@link push} folds whole parts. A route that rewrites visible text before it
 * lands (Gemini CLI's planning-leak buffer and markup healing) feeds the
 * rewritten text through {@link appendText}/{@link appendThinking} and
 * signature-only parts through {@link sign}, so block and signature placement
 * live only here.
 */
export class GoogleTextBlocks {
	readonly #output: AssistantMessage;
	readonly #stream: AssistantMessageEventStream;
	readonly #thoughtText: GoogleThoughtText;
	readonly #onBlockStart: (() => void) | undefined;
	#block: TextContent | ThinkingContent | null = null;
	#contentIndex = -1;
	// Heals a leaked reasoning-fence opener (```thinking / ``````thinking) that some
	// Gemini thought summaries emit as a between-summary delimiter (#8719). One
	// stripper per thinking block; created lazily on first thinking delta.
	#thinkingStripper: ThinkingFenceStripper | null = null;

	/** `onBlockStart` runs before each `text_start`/`thinking_start`, e.g. to emit the stream's `start` first. */
	constructor(
		output: AssistantMessage,
		stream: AssistantMessageEventStream,
		thoughtText: GoogleThoughtText,
		onBlockStart?: () => void,
	) {
		this.#output = output;
		this.#stream = stream;
		this.#thoughtText = thoughtText;
		this.#onBlockStart = onBlockStart;
	}

	/** Folds one response part; parts without text are ignored. */
	push(part: Part): void {
		const { text, thoughtSignature } = part;
		if (text === undefined) return;
		const isThinking = isThinkingPart(part);
		if (text === "") {
			if (thoughtSignature && !part.functionCall) this.sign(thoughtSignature, isThinking);
			return;
		}
		if (isThinking) this.appendThinking(text, thoughtSignature);
		else this.appendText(text, thoughtSignature);
	}

	/**
	 * Places a signature-only part's signature: an unmarked one signs the open block
	 * (Gemini's trailing part after a reply), a thought part signs thinking of its own.
	 */
	sign(signature: string, isThought: boolean): void {
		const signed = isThought && this.#block?.type !== "thinking" ? this.#open(true) : this.#block;
		if (signed) this.#sign(signed, signature);
	}

	/** Appends reply text to the open text block, opening one if needed. */
	appendText(text: string, signature?: string): void {
		const block = this.#block?.type === "text" ? this.#block : this.#open(false);
		this.#sign(block, signature);
		block.text += text;
		this.#stream.push({ type: "text_delta", contentIndex: this.#contentIndex, delta: text, partial: this.#output });
	}

	/** Appends thought text to the open thinking block, opening one if needed. */
	appendThinking(text: string, signature?: string): void {
		const block = this.#block?.type === "thinking" ? this.#block : this.#open(true);
		this.#sign(block, signature);
		if (this.#thoughtText === "healed") this.#thinkingStripper ??= new ThinkingFenceStripper();
		const delta = this.#thinkingStripper ? this.#thinkingStripper.push(text) : text;
		if (!delta) return;
		block.thinking += delta;
		this.#stream.push({ type: "thinking_delta", contentIndex: this.#contentIndex, delta, partial: this.#output });
	}

	/** Ends the open block, releasing thinking text the fence stripper held back. */
	close(): void {
		const block = this.#block;
		if (!block) return;
		if (block.type === "thinking" && this.#thinkingStripper) {
			const tail = this.#thinkingStripper.flush();
			if (tail) {
				block.thinking += tail;
				this.#stream.push({
					type: "thinking_delta",
					contentIndex: this.#contentIndex,
					delta: tail,
					partial: this.#output,
				});
			}
		}
		this.#thinkingStripper = null;
		this.#block = null;
		pushBlockEndEvent(block, this.#contentIndex, this.#output, this.#stream);
	}

	#open(isThinking: true): ThinkingContent;
	#open(isThinking: false): TextContent;
	#open(isThinking: boolean): TextContent | ThinkingContent;
	#open(isThinking: boolean): TextContent | ThinkingContent {
		this.close();
		const block = startTextOrThinkingBlock(isThinking, this.#output, this.#stream, this.#onBlockStart);
		this.#block = block;
		this.#contentIndex = this.#output.content.length - 1;
		return block;
	}

	/** Keeps the newest non-empty signature a block's parts carried; an unsigned block gets no signature key. */
	#sign(block: TextContent | ThinkingContent, signature: string | undefined): void {
		if (!signature) return;
		if (block.type === "thinking")
			block.thinkingSignature = retainThoughtSignature(block.thinkingSignature, signature);
		else block.textSignature = retainThoughtSignature(block.textSignature, signature);
	}
}

/**
 * Append a new text- or thinking-block to `output.content` and push the matching
 * `text_start` / `thinking_start` event. `onBeforeStartEvent` lets the SSE consumer
 * inject its `ensureStarted()` first-token side effect into the canonical event order.
 */
export function startTextOrThinkingBlock(
	isThinking: true,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	onBeforeStartEvent?: () => void,
): ThinkingContent;
export function startTextOrThinkingBlock(
	isThinking: false,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	onBeforeStartEvent?: () => void,
): TextContent;
export function startTextOrThinkingBlock(
	isThinking: boolean,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	onBeforeStartEvent?: () => void,
): TextContent | ThinkingContent;
export function startTextOrThinkingBlock(
	isThinking: boolean,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	onBeforeStartEvent?: () => void,
): TextContent | ThinkingContent {
	// Gemini returns thought summaries, never the raw thoughts.
	const block: TextContent | ThinkingContent = isThinking
		? { type: "thinking", thinking: "", thinkingSignature: undefined, summary: true }
		: { type: "text", text: "" };
	output.content.push(block);
	onBeforeStartEvent?.();
	const contentIndex = output.content.length - 1;
	if (isThinking) {
		stream.push({ type: "thinking_start", contentIndex, partial: output });
	} else {
		stream.push({ type: "text_start", contentIndex, partial: output });
	}
	return block;
}

/** Request id from a Google or Vertex HTTP response, if the host sent one. */
export function googleStreamRequestId(response: Response): string | null {
	return (
		response.headers.get("x-goog-request-id") ??
		response.headers.get("x-request-id") ??
		response.headers.get("request-id")
	);
}
