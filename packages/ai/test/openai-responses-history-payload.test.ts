import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	buildTransformedCodexRequestBody,
	convertCodexResponsesMessages,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Context, Model, ModelSpec, Tool } from "@oh-my-pi/pi-ai/types";
import {
	createOpenAIResponsesHistoryPayload,
	sanitizeOpenAIResponsesHistoryItemsForReplay,
} from "@oh-my-pi/pi-ai/utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as piUtils from "@oh-my-pi/pi-utils";
import { createCodexModel } from "./helpers";

const TEST_INSTALLATION_ID = "00000000-0000-4000-8000-000000000001";

beforeEach(() => {
	vi.spyOn(piUtils, "getInstallId").mockReturnValue(TEST_INSTALLATION_ID);
});

afterEach(() => {
	vi.restoreAllMocks();
});

function getOpenAIReasoningModel(provider: GeneratedProvider, id: string): Model<"openai-responses"> {
	const model = getBundledModel<"openai-responses">(provider, id);
	return model;
}

const ISSUE_5002_PATCH = "*** Begin Patch\n*** End Patch\n";
const ISSUE_5002_TOOL_OUTPUT = "patch applied";
const issue5002XaiOAuthModel = buildModel({
	id: "grok-build",
	name: "Grok Build",
	api: "openai-responses",
	provider: "xai-oauth",
	baseUrl: "https://api.x.ai/v1",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 256000,
	maxTokens: 64000,
} satisfies ModelSpec<"openai-responses">);

const issue5002ZeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const issue5002EditTool: Tool = {
	name: "edit",
	customWireName: "apply_patch",
	description: "Apply a hashline patch",
	parameters: type({ input: "string" }),
	customFormat: { syntax: "lark", definition: 'start: "*** Begin Patch" LF\nLF: /\\n/' },
};

function encodeHistory(model: Model<"openai-responses">, context: Context, strictResponsesPairing = model.compat.strictResponsesPairing): unknown[] {
	return buildResponsesInput({
		model,
		context,
		strictResponsesPairing,
		supportsImageDetailOriginal: model.compat.supportsImageDetailOriginal,
		nativeHistory: { replay: true, filterReasoning: false },
		includeThinkingSignatures: true,
		repairOrphanOutputs: true,
	});
}

const incrementalItems1 = [
	{
		type: "message",
		role: "assistant",
		content: [{ type: "output_text", text: "First response" }],
		status: "completed",
		id: "msg_1",
		phase: "commentary",
	},
];

const incrementalItems2 = [
	{
		type: "message",
		role: "assistant",
		content: [{ type: "output_text", text: "Second response" }],
		status: "completed",
		id: "msg_2",
		phase: "final_answer",
	},
];

function makeAssistantMessage(
	items: Record<string, unknown>[],
	incremental = false,
	provider: "openai" | "openai-codex" | "github-copilot" = "openai",
	model = provider === "openai-codex" ? "gpt-5.5" : provider === "github-copilot" ? "gpt-5.4" : "gpt-5-mini",
) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "ignored" }],
		api: provider === "openai-codex" ? ("openai-codex-responses" as const) : ("openai-responses" as const),
		provider,
		model,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		providerPayload: createOpenAIResponsesHistoryPayload(provider, items, incremental),
		timestamp: Date.now(),
	};
}

const incrementalContext: Context = {
	messages: [
		{ role: "user", content: "first question", timestamp: Date.now() },
		makeAssistantMessage(incrementalItems1, true),
		{ role: "user", content: "second question", timestamp: Date.now() },
		makeAssistantMessage(incrementalItems2, true),
		{ role: "user", content: "third question", timestamp: Date.now() },
	],
};

function containsAssistantOutputText(input: unknown[] | undefined, text: string): boolean {
	return (input ?? []).some(item => {
		if (!item || typeof item !== "object") return false;
		const candidate = item as { type?: unknown; role?: unknown; content?: unknown };
		if (candidate.type !== "message" || candidate.role !== "assistant" || !Array.isArray(candidate.content))
			return false;
		return candidate.content.some(part => {
			if (!part || typeof part !== "object") return false;
			const content = part as { type?: unknown; text?: unknown };
			return content.type === "output_text" && content.text === text;
		});
	});
}

function containsEncryptedReasoning(input: unknown[] | undefined): boolean {
	return (input ?? []).some(item => {
		if (!item || typeof item !== "object") return false;
		const candidate = item as { encrypted_content?: unknown };
		return typeof candidate.encrypted_content === "string";
	});
}

function findResponsesInputItem(input: unknown[] | undefined, type: string): Record<string, unknown> | undefined {
	return input?.find(item => {
		if (!item || typeof item !== "object") return false;
		return (item as { type?: unknown }).type === type;
	}) as Record<string, unknown> | undefined;
}

function isIssue5002Record(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	return true;
}

function findResponsesInputItemByCallId(
	input: unknown[],
	type: string,
	callId: string,
): Record<string, unknown> | undefined {
	for (const item of input) {
		if (!isIssue5002Record(item)) continue;
		if (item.type === type && item.call_id === callId) return item;
	}
	return undefined;
}

function listResponsesToolItems(input: unknown[] | undefined): Array<[unknown, unknown, unknown]> {
	const tools: Array<[unknown, unknown, unknown]> = [];
	for (const item of input ?? []) {
		if (!isIssue5002Record(item)) continue;
		if (item.type === "function_call" || item.type === "function_call_output") {
			tools.push([item.type, item.call_id, item.name]);
		}
	}
	return tools;
}

function collectResponsesInputImageDetails(input: unknown): string[] {
	const details: string[] = [];
	const visit = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (!isIssue5002Record(node)) return;
		if (node.type === "input_image" && typeof node.detail === "string") details.push(node.detail);
		for (const key in node) visit(node[key]);
	};
	visit(input);
	return details;
}

function containsUserInputText(input: unknown[] | undefined, text: string): boolean {
	return (input ?? []).some(item => {
		if (!item || typeof item !== "object") return false;
		const candidate = item as { role?: unknown; content?: unknown };
		if (candidate.role !== "user" || !Array.isArray(candidate.content)) return false;
		return candidate.content.some(part => {
			if (!part || typeof part !== "object") return false;
			const content = part as { type?: unknown; text?: unknown };
			return content.type === "input_text" && content.text === text;
		});
	});
}

describe("OpenAI responses history payload", () => {
	it("replays frozen native computer calls without writing to stored history", async () => {
		const model = { ...createCodexModel("gpt-5.5"), supportsComputerUse: true };
		const computer = Object.freeze({
			type: "computer_call",
			id: "cu_stored",
			call_id: "call_stored",
			action: { type: "screenshot" },
			pending_safety_checks: [],
		});
		const context: Context = {
			messages: [
				makeAssistantMessage(
					[
						computer,
						{
							type: "computer_call_output",
							call_id: "call_stored",
							output: { type: "computer_screenshot", image_url: "data:image/png;base64,AAEC" },
						},
					],
					true,
					"openai-codex",
				),
				{ role: "user", content: "Continue", timestamp: Date.now() },
			],
		};
		const payload = await buildTransformedCodexRequestBody(model, context, undefined);
		expect(findResponsesInputItem(payload.input, "computer_call")).toMatchObject({
			id: "cu_stored",
			call_id: "call_stored",
		});
		expect(computer.call_id).toBe("call_stored");
	});

	it.each([
		{ provider: "openai-codex", snapshot: false },
		{ provider: "openai-codex", snapshot: true },
	] as const)(
		"strips internal response metadata from $provider replay (snapshot=$snapshot) without changing stored history",
		async ({ provider, snapshot }) => {
			const message = Object.freeze({
				type: "message",
				role: "assistant",
				phase: "commentary",
				content: [{ type: "output_text", text: "Previous answer", annotations: [] }],
				metadata: { turn_id: "turn_1" },
				internal_chat_message_metadata_passthrough: {
					content_token_count: 52,
					create_time: 1793472704,
					turn_id: "turn_1",
				},
			});
			const context: Context = {
				messages: [
					snapshot
						? {
								role: "user",
								content: "Compacted history",
								providerPayload: createOpenAIResponsesHistoryPayload(provider, [message], false),
								timestamp: Date.now(),
							}
						: makeAssistantMessage([message], true, provider),
					{ role: "user", content: "Continue", timestamp: Date.now() },
				],
			};
			const payload = await buildTransformedCodexRequestBody(createCodexModel("gpt-5.5"), context, undefined);
			const replayed = findResponsesInputItem(payload.input, "message");
			const { internal_chat_message_metadata_passthrough: _internal, ...expected } = message;
			expect(replayed).toEqual(expected);
			expect(message.internal_chat_message_metadata_passthrough.content_token_count).toBe(52);
		},
	);

	it("clamps stored original image hints when replay support is unknown", () => {
		const items = [
			{ type: "input_image", detail: "original", image_url: "data:image/png;base64,ZmFrZQ==" },
			{
				type: "message",
				role: "user",
				content: [{ type: "input_image", detail: "original", image_url: "data:image/png;base64,ZmFrZQ==" }],
			},
		];
		expect(collectResponsesInputImageDetails(sanitizeOpenAIResponsesHistoryItemsForReplay(items))).toEqual([
			"auto",
			"auto",
		]);
		expect(
			collectResponsesInputImageDetails(
				sanitizeOpenAIResponsesHistoryItemsForReplay(items, { supportsImageDetailOriginal: true }),
			),
		).toEqual(["original", "original"]);
	});

	it("adapts reconstructed apply_patch replay for xai-oauth while preserving OpenAI custom replay", () => {
		const context: Context = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "previous frame" },
						{ type: "image", mimeType: "image/png", data: "ZmFrZQ==", detail: "original" },
					],
					timestamp: Date.now(),
				},
				{
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "call_apply",
							name: "apply_patch",
							arguments: { input: ISSUE_5002_PATCH },
							customWireName: "apply_patch",
						},
					],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5-mini",
					usage: issue5002ZeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				{
					role: "toolResult",
					toolCallId: "call_apply",
					toolName: "edit",
					content: [{ type: "text", text: ISSUE_5002_TOOL_OUTPUT }],
					isError: false,
					timestamp: Date.now(),
				},
			],
			tools: [issue5002EditTool],
		};

		const xaiInput = buildResponsesInput({
			model: issue5002XaiOAuthModel,
			context,
			strictResponsesPairing: false,
			supportsImageDetailOriginal: issue5002XaiOAuthModel.compat.supportsImageDetailOriginal,
			nativeHistory: { replay: true, filterReasoning: issue5002XaiOAuthModel.compat.filterReasoningHistory },
		});
		expect(findResponsesInputItemByCallId(xaiInput, "function_call", "call_apply")).toEqual({
			type: "function_call",
			call_id: "call_apply",
			name: "edit",
			arguments: JSON.stringify({ input: ISSUE_5002_PATCH }),
		});
		expect(findResponsesInputItemByCallId(xaiInput, "function_call_output", "call_apply")).toEqual({
			type: "function_call_output",
			call_id: "call_apply",
			output: ISSUE_5002_TOOL_OUTPUT,
		});
		expect(JSON.stringify(xaiInput)).not.toContain("custom_tool_call");
		expect(collectResponsesInputImageDetails(xaiInput)).toEqual(["auto"]);

		const openaiModel = getOpenAIReasoningModel("openai", "gpt-5-mini");
		const openaiInput = buildResponsesInput({
			model: openaiModel,
			context,
			strictResponsesPairing: false,
			supportsImageDetailOriginal: openaiModel.compat.supportsImageDetailOriginal,
			nativeHistory: { replay: true, filterReasoning: openaiModel.compat.filterReasoningHistory },
		});
		expect(findResponsesInputItemByCallId(openaiInput, "custom_tool_call", "call_apply")).toEqual({
			type: "custom_tool_call",
			call_id: "call_apply",
			name: "apply_patch",
			input: ISSUE_5002_PATCH,
		});
		expect(findResponsesInputItemByCallId(openaiInput, "custom_tool_call_output", "call_apply")).toEqual({
			type: "custom_tool_call_output",
			call_id: "call_apply",
			output: ISSUE_5002_TOOL_OUTPUT,
		});
		expect(collectResponsesInputImageDetails(openaiInput)).toEqual(["original"]);
	});

	it("adapts persisted native apply_patch Responses items for xai-oauth continuations", () => {
		const nativeHistoryItems = [
			{
				type: "message",
				role: "user",
				content: [
					{ type: "input_text", text: "previous native frame" },
					{ type: "input_image", detail: "original", image_url: "data:image/png;base64,ZmFrZQ==" },
				],
			},
			{ type: "custom_tool_call", call_id: "call_native_apply", name: "apply_patch", input: ISSUE_5002_PATCH },
			{
				type: "custom_tool_call_output",
				call_id: "call_native_apply",
				output: ISSUE_5002_TOOL_OUTPUT,
			},
		];
		const xaiContext: Context = {
			messages: [
				{
					role: "assistant",
					content: [{ type: "text", text: "fallback should not be replayed" }],
					api: "openai-responses",
					provider: "xai-oauth",
					model: issue5002XaiOAuthModel.id,
					usage: issue5002ZeroUsage,
					stopReason: "stop",
					providerPayload: createOpenAIResponsesHistoryPayload("xai-oauth", nativeHistoryItems),
					timestamp: Date.now(),
				},
				{ role: "user", content: "continue", timestamp: Date.now() },
			],
		};

		const xaiInput = buildResponsesInput({
			model: issue5002XaiOAuthModel,
			context: xaiContext,
			strictResponsesPairing: false,
			supportsImageDetailOriginal: issue5002XaiOAuthModel.compat.supportsImageDetailOriginal,
			nativeHistory: { replay: true, filterReasoning: issue5002XaiOAuthModel.compat.filterReasoningHistory },
		});
		expect(findResponsesInputItemByCallId(xaiInput, "function_call", "call_native_apply")).toEqual({
			type: "function_call",
			call_id: "call_native_apply",
			name: "edit",
			arguments: JSON.stringify({ input: ISSUE_5002_PATCH }),
		});
		expect(findResponsesInputItemByCallId(xaiInput, "function_call_output", "call_native_apply")).toEqual({
			type: "function_call_output",
			call_id: "call_native_apply",
			output: ISSUE_5002_TOOL_OUTPUT,
		});
		expect(JSON.stringify(xaiInput)).not.toContain("custom_tool_call");
		expect(collectResponsesInputImageDetails(xaiInput)).toEqual(["auto"]);

		const openaiModel = getOpenAIReasoningModel("openai", "gpt-5-mini");
		const openaiContext: Context = {
			messages: [
				{
					role: "assistant",
					content: [{ type: "text", text: "fallback should not be replayed" }],
					api: "openai-responses",
					provider: "openai",
					model: openaiModel.id,
					usage: issue5002ZeroUsage,
					stopReason: "stop",
					providerPayload: createOpenAIResponsesHistoryPayload("openai", nativeHistoryItems),
					timestamp: Date.now(),
				},
				{ role: "user", content: "continue", timestamp: Date.now() },
			],
		};
		const openaiInput = buildResponsesInput({
			model: openaiModel,
			context: openaiContext,
			strictResponsesPairing: false,
			supportsImageDetailOriginal: openaiModel.compat.supportsImageDetailOriginal,
			nativeHistory: { replay: true, filterReasoning: openaiModel.compat.filterReasoningHistory },
		});
		expect(findResponsesInputItemByCallId(openaiInput, "custom_tool_call", "call_native_apply")).toEqual({
			type: "custom_tool_call",
			call_id: "call_native_apply",
			name: "apply_patch",
			input: ISSUE_5002_PATCH,
		});
		expect(findResponsesInputItemByCallId(openaiInput, "custom_tool_call_output", "call_native_apply")).toEqual({
			type: "custom_tool_call_output",
			call_id: "call_native_apply",
			output: ISSUE_5002_TOOL_OUTPUT,
		});
		expect(collectResponsesInputImageDetails(openaiInput)).toEqual(["original"]);
	});

	it("preserves native-only assistant response items without visible assistant text", async () => {
		const followUp = "continue after native-only assistant turn";
		const context: Context = {
			messages: [
				makeAssistantMessage(
					[
						{
							type: "web_search_call",
							id: "ws_native_only",
							status: "completed",
						},
					],
					false,
					"github-copilot",
					"gpt-5.4",
				),
				{ role: "user", content: followUp, timestamp: Date.now() },
			],
		};
		const model = getBundledModel("github-copilot", "gpt-5.4") as Model<"openai-responses">;
		const input = encodeHistory(model, context);
		const webSearchItem = findResponsesInputItem(input, "web_search_call");

		expect(webSearchItem).toMatchObject({ type: "web_search_call", status: "completed" });
		expect(webSearchItem?.id).toBeUndefined();
		expect(containsAssistantOutputText(input, "ignored")).toBe(false);
		expect(containsUserInputText(input, followUp)).toBe(true);
	});

	it("builds up history incrementally from multiple assistant messages", async () => {
		const model = getOpenAIReasoningModel("openai", "gpt-5-mini");
		const payload = { input: encodeHistory(model, incrementalContext) };
		expect(payload.input).toEqual([
			{ role: "user", content: [{ type: "input_text", text: "first question" }] },
			...incrementalItems1.map(({ id: _id, status: _status, ...item }) => item),
			{ role: "user", content: [{ type: "input_text", text: "second question" }] },
			...incrementalItems2.map(({ id: _id, status: _status, ...item }) => item),
			{ role: "user", content: [{ type: "input_text", text: "third question" }] },
		]);
	});

	it("preserves assistant message phase when rebuilding fallback replay history", async () => {
		const context: Context = {
			messages: [
				{ role: "user", content: "first user", timestamp: Date.now() },
				{
					role: "assistant",
					content: [
						{
							type: "text",
							text: "Commentary answer",
							textSignature: JSON.stringify({ v: 1, id: "msg_commentary", phase: "commentary" }),
						},
					],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5-mini",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				},
				{ role: "user", content: "follow-up", timestamp: Date.now() },
			],
		};
		const model = getOpenAIReasoningModel("openai", "gpt-5-mini");
		const payload = { input: encodeHistory(model, context) };
		expect(payload.input).toEqual([
			{ role: "user", content: [{ type: "input_text", text: "first user" }] },
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "Commentary answer", annotations: [] }],
				status: "completed",
				phase: "commentary",
			},
			{ role: "user", content: [{ type: "input_text", text: "follow-up" }] },
		]);
	});

	it("omits legacy plain-string text signature IDs when rebuilding fallback replay history without reasoning", async () => {
		const context: Context = {
			messages: [
				{ role: "user", content: "first user", timestamp: Date.now() },
				{
					role: "assistant",
					content: [{ type: "text", text: "Legacy answer", textSignature: "msg_legacy" }],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5-mini",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				},
				{ role: "user", content: "follow-up", timestamp: Date.now() },
			],
		};
		const model = getOpenAIReasoningModel("openai", "gpt-5-mini");
		const payload = { input: encodeHistory(model, context) };
		expect(payload.input).toEqual([
			{ role: "user", content: [{ type: "input_text", text: "first user" }] },
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "Legacy answer", annotations: [] }],
				status: "completed",
			},
			{ role: "user", content: [{ type: "input_text", text: "follow-up" }] },
		]);
	});

	it("omits long non-msg legacy signature IDs when rebuilding fallback replay history without reasoning", async () => {
		const legacySignature = `item_${"copilot/legacy+opaque=".repeat(8)}`;
		const context: Context = {
			messages: [
				{ role: "user", content: "first user", timestamp: Date.now() },
				{
					role: "assistant",
					content: [{ type: "text", text: "Legacy answer", textSignature: legacySignature }],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5-mini",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				},
				{ role: "user", content: "follow-up", timestamp: Date.now() },
			],
		};
		const model = getOpenAIReasoningModel("openai", "gpt-5-mini");
		const payload = { input: encodeHistory(model, context) };
		expect(payload.input).toEqual([
			{ role: "user", content: [{ type: "input_text", text: "first user" }] },
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "Legacy answer", annotations: [] }],
				status: "completed",
			},
			{ role: "user", content: [{ type: "input_text", text: "follow-up" }] },
		]);
	});

	it("keeps hashed long legacy signature IDs when the replayed turn carries its reasoning item", async () => {
		const legacySignature = `item_${"copilot/legacy+opaque=".repeat(8)}`;
		const context: Context = {
			messages: [
				{ role: "user", content: "first user", timestamp: Date.now() },
				{
					role: "assistant",
					content: [
						{
							type: "thinking",
							thinking: "",
							thinkingSignature: JSON.stringify({
								type: "reasoning",
								id: "rs_keep",
								encrypted_content: "enc_keep",
							}),
						},
						{ type: "text", text: "Signed answer", textSignature: legacySignature },
					],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5-mini",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				},
				{ role: "user", content: "follow-up", timestamp: Date.now() },
			],
		};
		const model = getOpenAIReasoningModel("openai", "gpt-5-mini");
		const payload = { input: encodeHistory(model, context) };
		expect(payload.input).toEqual([
			{ role: "user", content: [{ type: "input_text", text: "first user" }] },
			{ type: "reasoning", id: "rs_keep", encrypted_content: "enc_keep" },
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "Signed answer", annotations: [] }],
				status: "completed",
				id: `msg_${Bun.hash(legacySignature).toString(36)}`,
			},
			{ role: "user", content: [{ type: "input_text", text: "follow-up" }] },
		]);
	});

	it.each([
		{ callSuffix: "|fc_call", resultSuffix: "" },
		{ callSuffix: "", resultSuffix: "|fc_result" },
	])("preserves real output for mixed Responses ids ($callSuffix, $resultSuffix)", ({ callSuffix, resultSuffix }) => {
		const callId = `googleai-ts1:${"opaque/signature+token=".repeat(12)}`;
		const context: Context = {
			messages: [
				{ role: "user", content: "weather?", timestamp: 0 },
				{
					...makeAssistantMessage([]),
					content: [
						{
							type: "toolCall",
							id: `${callId}${callSuffix}`,
							name: "get_weather",
							arguments: { city: "Paris" },
						},
					],
					providerPayload: undefined,
					stopReason: "toolUse",
					timestamp: 0,
				},
				{
					role: "toolResult",
					toolCallId: `${callId}${resultSuffix}`,
					toolName: "get_weather",
					content: [{ type: "text", text: "15C" }],
					isError: false,
					timestamp: 0,
				},
			],
		};
		const input = buildResponsesInput({
			model: getOpenAIReasoningModel("openai", "gpt-5-mini"),
			context,
			strictResponsesPairing: true,
			supportsImageDetailOriginal: true,
		});

		expect(findResponsesInputItem(input, "function_call")?.call_id).toBe(callId);
		expect(input.filter(item => item.type === "function_call_output")).toEqual([
			{ type: "function_call_output", call_id: callId, output: "15C" },
		]);
	});

	it("strips output-only replay metadata while echoing opaque call_id values verbatim", async () => {
		const opaqueReasoningId = `item_${"copilot/reasoning+token=".repeat(8)}`;
		const opaqueMessageId = `item_${"copilot/message+opaque=".repeat(8)}`;
		const opaqueCallId = `googleai-ts1:${"function-signature.".repeat(12)}`;
		const opaqueFunctionItemId = `item_${"copilot/function-item+opaque/=".repeat(8)}`;
		const opaqueCustomCallId = `googleai-ts1:${"custom-signature.".repeat(12)}`;
		const opaqueCustomItemId = `item_${"copilot/custom-item+opaque/=".repeat(8)}`;
		const replayHistoryItems: Array<Record<string, unknown>> = [
			{ type: "reasoning", id: opaqueReasoningId, encrypted_content: "enc_opaque", status: "completed" },
			{
				type: "message",
				role: "assistant",
				id: opaqueMessageId,
				status: "completed",
				content: [{ type: "output_text", text: "Sanitized assistant answer", annotations: [] }],
			},
			{
				type: "function_call",
				id: opaqueFunctionItemId,
				call_id: opaqueCallId,
				name: "lookup_weather",
				arguments: '{"city":"Oslo"}',
				status: "completed",
			},
			{ type: "function_call_output", id: "fco_should_be_removed", call_id: opaqueCallId, output: "72F" },
			{
				type: "custom_tool_call",
				id: opaqueCustomItemId,
				call_id: opaqueCustomCallId,
				name: "apply_patch",
				input: "*** Begin Patch\n*** End Patch\n",
				status: "completed",
			},
			{
				type: "custom_tool_call_output",
				call_id: opaqueCustomCallId,
				output: "patch applied",
			},
			{
				type: "compaction",
				encrypted_content: "encrypted-compaction",
				status: "completed",
			},
			{
				type: "compaction_summary",
				summary: "compacted context",
				status: "completed",
			},
			{ type: "item_reference", id: opaqueMessageId },
		];
		const context: Context = {
			messages: [
				makeAssistantMessage(replayHistoryItems, false),
				{ role: "user", content: "follow-up user", timestamp: Date.now() },
			],
		};

		const model = getOpenAIReasoningModel("openai", "gpt-5-mini");
		const payload = { input: encodeHistory(model, context) };
		const reasoningItem = findResponsesInputItem(payload.input, "reasoning");
		const messageItem = findResponsesInputItem(payload.input, "message");
		const functionCallItem = findResponsesInputItem(payload.input, "function_call");
		const functionCallOutputItem = findResponsesInputItem(payload.input, "function_call_output");
		const customToolCallItem = findResponsesInputItem(payload.input, "custom_tool_call");
		const itemReference = findResponsesInputItem(payload.input, "item_reference");
		const compactionItem = findResponsesInputItem(payload.input, "compaction");
		const compactionSummaryItem = findResponsesInputItem(payload.input, "compaction_summary");

		expect(reasoningItem).toBeDefined();
		expect(messageItem).toBeDefined();
		expect(functionCallItem).toBeDefined();
		expect(functionCallOutputItem).toBeDefined();
		expect(customToolCallItem).toBeDefined();
		expect(reasoningItem?.id).toBeUndefined();
		expect(messageItem?.id).toBeUndefined();
		expect(functionCallItem?.id).toBeUndefined();
		expect(functionCallOutputItem?.id).toBeUndefined();
		expect(itemReference).toBeUndefined();
		expect(reasoningItem).not.toHaveProperty("status");
		expect(messageItem).not.toHaveProperty("status");
		expect(functionCallItem).not.toHaveProperty("status");
		expect(customToolCallItem).not.toHaveProperty("status");
		expect(compactionItem).not.toHaveProperty("status");
		expect(compactionSummaryItem).not.toHaveProperty("status");
		expect(
			(payload.input ?? []).some(
				item => item && typeof item === "object" && "id" in (item as Record<string, unknown>),
			),
		).toBe(false);
		expect(reasoningItem?.encrypted_content).toBe("enc_opaque");
		expect(compactionItem?.encrypted_content).toBe("encrypted-compaction");
		expect(compactionSummaryItem?.summary).toBe("compacted context");
		expect(functionCallItem).toBeDefined();
		expect(functionCallItem!.call_id).toBe(opaqueCallId);
		expect(functionCallOutputItem?.call_id).toBe(opaqueCallId);
		expect(customToolCallItem?.call_id).toBe(opaqueCustomCallId);
		expect(containsAssistantOutputText(payload.input, "Sanitized assistant answer")).toBe(true);
		expect(replayHistoryItems[0]?.id).toBe(opaqueReasoningId);
		expect(replayHistoryItems[1]?.id).toBe(opaqueMessageId);
		expect(replayHistoryItems[2]?.id).toBe(opaqueFunctionItemId);
		expect(replayHistoryItems[2]?.call_id).toBe(opaqueCallId);
		expect(replayHistoryItems[1]?.status).toBe("completed");
		expect(replayHistoryItems[2]?.status).toBe("completed");
		expect(replayHistoryItems[3]?.id).toBe("fco_should_be_removed");
		expect(replayHistoryItems[3]?.call_id).toBe(opaqueCallId);
		expect(replayHistoryItems[4]?.status).toBe("completed");
		expect(replayHistoryItems[6]?.status).toBe("completed");
		expect(replayHistoryItems[7]?.status).toBe("completed");
		expect(replayHistoryItems[8]?.id).toBe(opaqueMessageId);
	});

	it("preserves the reasoning ID linked to a native computer call in the next request", async () => {
		const nativeComputerHistory = [
			{
				type: "reasoning",
				id: "rs_interrupted_computer_turn",
				summary: [],
				encrypted_content: "encrypted-computer-reasoning",
				status: "completed",
			},
			{
				type: "computer_call",
				id: "cu_interrupted_computer_turn",
				call_id: "call_interrupted_computer_turn",
				action: { type: "screenshot" },
				pending_safety_checks: [],
				status: "completed",
			},
			{
				type: "computer_call_output",
				call_id: "call_interrupted_computer_turn",
				output: { type: "computer_screenshot", image_url: "data:image/png;base64,AAEC" },
			},
		];
		const context: Context = {
			messages: [
				makeAssistantMessage(nativeComputerHistory, false, "openai", "gpt-5.4"),
				{ role: "user", content: "continue after interrupt", timestamp: Date.now() },
			],
		};

		const model = getOpenAIReasoningModel("openai", "gpt-5.4");
		const payload = { input: encodeHistory(model, context) };

		expect(payload.input).toEqual([
			{
				type: "reasoning",
				id: "rs_interrupted_computer_turn",
				summary: [],
				encrypted_content: "encrypted-computer-reasoning",
			},
			{
				type: "computer_call",
				id: "cu_interrupted_computer_turn",
				call_id: "call_interrupted_computer_turn",
				action: { type: "screenshot" },
				pending_safety_checks: [],
				status: "completed",
			},
			{
				type: "computer_call_output",
				call_id: "call_interrupted_computer_turn",
				output: { type: "computer_screenshot", image_url: "data:image/png;base64,AAEC" },
			},
			{ role: "user", content: [{ type: "input_text", text: "continue after interrupt" }] },
		]);
	});

	it("preserves linked reasoning when the screenshot is a later tool result", async () => {
		const context: Context = {
			messages: [
				{
					...makeAssistantMessage(
						[
							{
								type: "reasoning",
								id: "rs_split_computer_turn",
								summary: [],
								encrypted_content: "encrypted-split-computer-reasoning",
								status: "completed",
							},
							{
								type: "computer_call",
								id: "cu_split_computer_turn",
								call_id: "call_split_computer_turn",
								action: { type: "screenshot" },
								pending_safety_checks: [],
								status: "completed",
							},
						],
						true,
						"openai",
						"gpt-5.4",
					),
					content: [
						{
							type: "toolCall" as const,
							id: "call_split_computer_turn|cu_split_computer_turn",
							name: "computer",
							arguments: { actions: [{ type: "screenshot" }] },
							providerMetadata: {
								type: "computer" as const,
								providerItemId: "cu_split_computer_turn",
								actions: [{ type: "screenshot" as const }],
								pendingSafetyChecks: [],
							},
						},
					],
				},
				{
					role: "toolResult",
					toolCallId: "call_split_computer_turn|cu_split_computer_turn",
					toolName: "computer",
					content: [{ type: "image", data: "AAEC", mimeType: "image/png" }],
					isError: false,
					timestamp: Date.now(),
					providerMetadata: {
						type: "computer",
						screenshot: { type: "computer_screenshot", image_url: "data:image/png;base64,AAEC" },
						acknowledgedSafetyChecks: [],
					},
				},
				{ role: "user", content: "continue after split persistence", timestamp: Date.now() },
			],
		};

		const model = getOpenAIReasoningModel("openai", "gpt-5.4");
		const payload = { input: encodeHistory(model, context) };

		expect(findResponsesInputItem(payload.input, "reasoning")?.id).toBe("rs_split_computer_turn");
		expect(findResponsesInputItem(payload.input, "computer_call")).toMatchObject({
			id: "cu_split_computer_turn",
			call_id: "call_split_computer_turn",
		});
		expect(findResponsesInputItem(payload.input, "computer_call_output")).toMatchObject({
			call_id: "call_split_computer_turn",
		});
	});

	it("backward compat: old full-snapshot payloads still replace history for legacy same-provider assistant turns", async () => {
		const fullSnapshotItems = [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "Canonical user" }] },
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Canonical assistant" }] },
		];
		const context: Context = {
			messages: [
				{ role: "user", content: "old user message that gets replaced", timestamp: Date.now() },
				{
					...makeAssistantMessage(fullSnapshotItems, false),
					providerPayload: { type: "openaiResponsesHistory", items: fullSnapshotItems },
				},
				{ role: "user", content: "follow-up", timestamp: Date.now() },
			],
		};
		const model = getOpenAIReasoningModel("openai", "gpt-5-mini");
		const payload = { input: encodeHistory(model, context) };
		expect(payload.input).toEqual([
			...fullSnapshotItems,
			{ role: "user", content: [{ type: "input_text", text: "follow-up" }] },
		]);
	});
	it("rebuilds failed tool calls before replaying tool results for openai-responses", async () => {
		const callId = "call_failed_openai_1";
		const context: Context = {
			messages: [
				{ role: "user", content: "Start", timestamp: Date.now() },
				{
					role: "assistant",
					content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: "README.md" } }],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5-mini",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "error",
					errorMessage: "Tool arguments were invalid.",
					timestamp: Date.now(),
				},
				{
					role: "toolResult",
					toolCallId: callId,
					toolName: "read",
					content: [{ type: "text", text: "Tool execution was aborted." }],
					isError: true,
					timestamp: Date.now(),
				},
				{ role: "user", content: "Resume", timestamp: Date.now() },
			],
		};
		const model = getOpenAIReasoningModel("openai", "gpt-5-mini");
		const payload = { input: encodeHistory(model, context) };
		const functionCallItem = findResponsesInputItem(payload.input, "function_call");
		const functionCallOutputItem = findResponsesInputItem(payload.input, "function_call_output");

		expect(functionCallItem).toMatchObject({
			type: "function_call",
			call_id: callId,
			name: "read",
			arguments: '{"path":"README.md"}',
		});
		expect(functionCallOutputItem).toMatchObject({
			type: "function_call_output",
			call_id: callId,
			output: "Tool execution was aborted.",
		});
	});

	it("keeps an invocation-text tool name from another API out of the Responses request", async () => {
		// Shape of a GLM-5.3 (openai-completions) turn whose gateway returned the
		// whole tool invocation as the name; OpenAI rejected the replay with
		// `Invalid 'input[401].name': string too long ... length 9654`.
		const invocationName = "eval>\n<code>\n".padEnd(9654, "print('step')\n");
		const usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const context: Context = {
			messages: [
				{ role: "user", content: "Run the script", timestamp: 1 },
				{
					role: "assistant",
					content: [
						{ type: "text", text: "Running the script." },
						{ type: "toolCall", id: "chatcmpl-tool-invocation", name: invocationName, arguments: {} },
						{ type: "toolCall", id: "chatcmpl-tool-read", name: "read", arguments: { path: "README.md" } },
					],
					api: "openai-completions",
					provider: "zai",
					model: "glm-5.3",
					usage,
					stopReason: "toolUse",
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "chatcmpl-tool-invocation",
					toolName: invocationName,
					content: [{ type: "text", text: "Tool not found" }],
					isError: true,
					timestamp: 3,
				},
				{
					role: "toolResult",
					toolCallId: "chatcmpl-tool-read",
					toolName: "read",
					content: [{ type: "text", text: "file contents" }],
					isError: false,
					timestamp: 4,
				},
				{ role: "user", content: "continue", timestamp: 5 },
			],
		};
		const model = getOpenAIReasoningModel("openai", "gpt-5-mini");
		const payload = { input: encodeHistory(model, context) };
		expect(listResponsesToolItems(payload.input)).toEqual([
			["function_call", "chatcmpl-tool-read", "read"],
			["function_call_output", "chatcmpl-tool-read", undefined],
		]);
		expect(containsAssistantOutputText(payload.input, "Running the script.")).toBe(true);
	});

	describe("length-cut native tool calls (#17847)", () => {
		function cutContext(provider: "openai" | "openai-codex", modelId: string): Context {
			const assistant = {
				...makeAssistantMessage(
					[
						{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Writing files" }] },
						{ type: "function_call", call_id: "call_A", id: "fc_A", name: "write", arguments: '{"path":"a"}' },
					],
					true,
					provider,
					modelId,
				),
				content: [
					{ type: "text" as const, text: "Writing files" },
					{ type: "toolCall" as const, id: "call_A|fc_A", name: "write", arguments: { path: "a" } },
					{ type: "toolCall" as const, id: "call_B|fc_B", name: "write", arguments: { path: "b" } },
				],
				stopReason: "length" as const,
			};
			return {
				messages: [
					{ role: "user", content: "Write two files", timestamp: 1 },
					assistant,
					{
						role: "toolResult",
						toolCallId: "call_A|fc_A",
						toolName: "write",
						content: [{ type: "text", text: "Stopped at output limit" }],
						isError: true,
						timestamp: 2,
					},
					{
						role: "toolResult",
						toolCallId: "call_B|fc_B",
						toolName: "write",
						content: [{ type: "text", text: "Stopped at output limit" }],
						isError: true,
						timestamp: 3,
					},
				],
			};
		}

		const pairedCalls: Array<[unknown, unknown, unknown]> = [
			["function_call", "call_A", "write"],
			["function_call", "call_B", "write"],
			["function_call_output", "call_A", undefined],
			["function_call_output", "call_B", undefined],
		];

		it("pairs both synthetic results on Responses replay instead of ending on an assistant prefill", () => {
			const model = getOpenAIReasoningModel("openai", "gpt-5-mini");
			const input = buildResponsesInput({
				model,
				context: cutContext("openai", model.id),
				strictResponsesPairing: true,
				supportsImageDetailOriginal: true,
				nativeHistory: { replay: true, filterReasoning: false },
				repairOrphanOutputs: true,
			});
			expect(listResponsesToolItems(input)).toEqual(pairedCalls);
			expect(input.at(-1)?.type).toBe("function_call_output");
		});

		it("pairs both synthetic results on Codex native replay", () => {
			const model = createCodexModel("gpt-5.1-codex");
			const input = convertCodexResponsesMessages(model, cutContext("openai-codex", model.id));
			expect(listResponsesToolItems(input)).toEqual(pairedCalls);
			expect(input.at(-1)?.type).toBe("function_call_output");
		});

		it("rebuilds a cut call whose id an earlier snapshot round already used", () => {
			const model = getOpenAIReasoningModel("openai", "gpt-5-mini");
			const context = cutContext("openai", model.id);
			const assistant = context.messages[1];
			if (assistant?.role !== "assistant") throw new Error("expected assistant turn");
			assistant.providerPayload = createOpenAIResponsesHistoryPayload(
				"openai",
				[
					{ type: "message", role: "user", content: [{ type: "input_text", text: "Earlier round" }] },
					{ type: "function_call", call_id: "call_B", name: "write", arguments: '{"path":"old"}' },
					{ type: "function_call_output", call_id: "call_B", output: "old result" },
					{ type: "message", role: "user", content: [{ type: "input_text", text: "Write two files" }] },
					{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Writing files" }] },
					{ type: "function_call", call_id: "call_A", name: "write", arguments: '{"path":"a"}' },
				],
				false,
			);
			const input = buildResponsesInput({
				model,
				context,
				strictResponsesPairing: true,
				supportsImageDetailOriginal: true,
				nativeHistory: { replay: true, filterReasoning: false },
				repairOrphanOutputs: true,
			});
			expect(listResponsesToolItems(input)).toEqual([
				["function_call", "call_B", "write"],
				["function_call_output", "call_B", undefined],
				...pairedCalls,
			]);
			expect(input.at(-1)?.type).toBe("function_call_output");
		});

		// Failure mode: a model that requires reasoning before tool calls receives the cut call's turn
		// without it and rejects the continuation.
		it("replays the required reasoning item ahead of a turn whose only call was cut", () => {
			const model = getOpenAIReasoningModel("openai", "gpt-5-mini");
			const context: Context = {
				messages: [
					{ role: "user", content: "Write a file", timestamp: 1 },
					{
						...makeAssistantMessage(
							[
								{
									type: "message",
									role: "assistant",
									content: [{ type: "output_text", text: "Writing the file" }],
								},
							],
							true,
							"openai",
							model.id,
						),
						content: [
							{ type: "text" as const, text: "Writing the file" },
							{ type: "toolCall" as const, id: "call_B|fc_B", name: "write", arguments: { path: "b" } },
						],
						stopReason: "length" as const,
					},
					{
						role: "toolResult",
						toolCallId: "call_B|fc_B",
						toolName: "write",
						content: [{ type: "text", text: "Stopped at output limit" }],
						isError: true,
						timestamp: 2,
					},
				],
			};
			const input = buildResponsesInput({
				model,
				context,
				strictResponsesPairing: true,
				supportsImageDetailOriginal: true,
				nativeHistory: { replay: true, filterReasoning: false },
				repairOrphanOutputs: true,
				requiresReasoningReplayForToolCalls: true,
			});
			expect(input.map(item => (isIssue5002Record(item) ? (item.type ?? item.role) : item))).toEqual([
				"user",
				"reasoning",
				"message",
				"function_call",
				"function_call_output",
			]);
		});

		// Failure mode: on a host that prefixes tool names (Muse Code), the rebuilt call goes out under the
		// bare name the request never declares, next to the native call under the prefixed one.
		it("rebuilds a cut call under the host's prefixed tool name", () => {
			const model = getOpenAIReasoningModel("openai", "gpt-5-mini");
			const context = cutContext("openai", model.id);
			const assistant = context.messages[1];
			if (assistant?.role !== "assistant") throw new Error("expected assistant turn");
			// The host answered under the prefixed names the request declared.
			assistant.providerPayload = createOpenAIResponsesHistoryPayload(
				"openai",
				[
					{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Writing files" }] },
					{ type: "function_call", call_id: "call_A", id: "fc_A", name: "_write", arguments: '{"path":"a"}' },
				],
				true,
			);
			const input = buildResponsesInput({
				model,
				context,
				strictResponsesPairing: true,
				supportsImageDetailOriginal: true,
				nativeHistory: { replay: true, filterReasoning: false },
				repairOrphanOutputs: true,
				toolNaming: { prefix: "_", maxLength: undefined },
			});
			expect(listResponsesToolItems(input)).toEqual([
				["function_call", "call_A", "_write"],
				["function_call", "call_B", "_write"],
				["function_call_output", "call_A", undefined],
				["function_call_output", "call_B", undefined],
			]);
		});
	});

	it("drops malformed tool names from same-model native history replay", async () => {
		const malformedName = 'bash\0arg_key="command"\0arg_value="ls -la"';
		const assistantMessage = {
			...makeAssistantMessage(
				[
					{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc_tools" },
					{ type: "function_call", id: "fc_bad", call_id: "call_bad", name: malformedName, arguments: "{}" },
					{
						type: "function_call",
						id: "fc_read",
						call_id: "call_read",
						name: "read",
						arguments: '{"path":"README.md"}',
					},
				],
				true,
			),
			content: [
				{ type: "toolCall" as const, id: "call_bad|fc_bad", name: malformedName, arguments: {} },
				{ type: "toolCall" as const, id: "call_read|fc_read", name: "read", arguments: { path: "README.md" } },
			],
			stopReason: "toolUse" as const,
		};
		const context: Context = {
			messages: [
				{ role: "user", content: "List the repo", timestamp: Date.now() },
				assistantMessage,
				{
					role: "toolResult",
					toolCallId: "call_bad|fc_bad",
					toolName: malformedName,
					content: [{ type: "text", text: "Tool not found" }],
					isError: true,
					timestamp: Date.now(),
				},
				{
					role: "toolResult",
					toolCallId: "call_read|fc_read",
					toolName: "read",
					content: [{ type: "text", text: "file contents" }],
					isError: false,
					timestamp: Date.now(),
				},
				{ role: "user", content: "continue", timestamp: Date.now() },
			],
		};
		const model = getOpenAIReasoningModel("openai", "gpt-5-mini");
		const payload = { input: encodeHistory(model, context) };
		expect(containsEncryptedReasoning(payload.input)).toBe(true);
		expect(listResponsesToolItems(payload.input)).toEqual([
			["function_call", "call_read", "read"],
			["function_call_output", "call_read", undefined],
		]);
	});

	it("drops a same-model snapshot's paired malformed output and still notes a genuine orphan", () => {
		const malformedName = "bad invocation text";
		const assistantMessage = {
			...makeAssistantMessage(
				[
					{ type: "reasoning", id: "rs_keep", summary: [], encrypted_content: "enc_keep" },
					{ type: "function_call", call_id: "call_shared", name: malformedName, arguments: "{}" },
					{ type: "function_call_output", call_id: "call_shared", output: "Tool not found" },
					{
						type: "function_call",
						call_id: "call_shared",
						name: "read",
						arguments: '{"path":"README.md"}',
					},
					{ type: "function_call_output", call_id: "call_shared", output: "file contents" },
					{ type: "function_call_output", call_id: "call_genuine_orphan", output: "unrelated orphan" },
				],
				true,
			),
			stopReason: "toolUse" as const,
		};
		const input = buildResponsesInput({
			model: getOpenAIReasoningModel("openai", "gpt-5-mini"),
			context: {
				messages: [
					{ role: "user", content: "List the repo", timestamp: 1 },
					assistantMessage,
					{ role: "user", content: "continue", timestamp: 2 },
				],
			},
			strictResponsesPairing: true,
			supportsImageDetailOriginal: true,
			nativeHistory: { replay: true, filterReasoning: false },
			repairOrphanOutputs: true,
		});
		const wire = JSON.stringify(input);
		expect(wire).not.toContain(malformedName);
		expect(wire).not.toContain("Tool not found");
		expect(wire).not.toContain("[Orphan tool result; call_id=call_shared]");
		expect(wire).toContain("[Orphan tool result; call_id=call_genuine_orphan]: unrelated orphan");
		expect(containsEncryptedReasoning(input)).toBe(true);
		expect(listResponsesToolItems(input)).toEqual([
			["function_call", "call_shared", "read"],
			["function_call_output", "call_shared", undefined],
		]);
		expect(findResponsesInputItemByCallId(input, "function_call_output", "call_shared")?.output).toBe(
			"file contents",
		);
	});

	it("converts orphan function_call_output replayed from providerPayload into an assistant note (issue #1351)", async () => {
		// Reproduces the symptom: a previous turn's snapshot carries a
		// `function_call_output` whose matching `function_call` was wiped by an
		// earlier `dt: false` splice (or never landed because the call was
		// rejected locally). OpenAI rejects that with
		// `400 No tool call found for function call output with call_id …`.
		const orphanCallId = "call_jR3cVxeU10g0YVtR2KSgpveO";
		const orphanOutput = "(see attached image)";
		const pairedCallId = "call_paired_ok";
		const context: Context = {
			messages: [
				{
					role: "user",
					content: "follow-up after aborted turn",
					providerPayload: createOpenAIResponsesHistoryPayload("openai", [
						{
							type: "function_call",
							call_id: pairedCallId,
							name: "read",
							arguments: '{"path":"README.md"}',
						},
						{
							type: "function_call_output",
							call_id: pairedCallId,
							output: "file contents",
						},
						{
							type: "function_call_output",
							call_id: orphanCallId,
							output: orphanOutput,
						},
					]),
					timestamp: Date.now(),
				},
			],
		};

		const model = getOpenAIReasoningModel("openai", "gpt-5-mini");
		const payload = { input: encodeHistory(model, context) };

		const orphanSurvivors = (payload.input ?? []).filter(item => {
			if (!item || typeof item !== "object") return false;
			const candidate = item as { type?: unknown; call_id?: unknown };
			return candidate.type === "function_call_output" && candidate.call_id === orphanCallId;
		});
		expect(orphanSurvivors).toEqual([]);

		const pairedOutputs = (payload.input ?? []).filter(item => {
			if (!item || typeof item !== "object") return false;
			const candidate = item as { type?: unknown; call_id?: unknown };
			return candidate.type === "function_call_output" && candidate.call_id === pairedCallId;
		});
		expect(pairedOutputs).toHaveLength(1);

		const note = (payload.input ?? []).find(item => {
			if (!item || typeof item !== "object") return false;
			const candidate = item as { type?: unknown; role?: unknown; content?: unknown };
			return (
				candidate.type === "message" &&
				candidate.role === "assistant" &&
				typeof candidate.content === "string" &&
				(candidate.content as string).includes(orphanCallId)
			);
		}) as { content?: string } | undefined;
		expect(note?.content).toContain(orphanOutput);
	});

	it("honors strict pairing overrides against opposite catalog defaults", async () => {
		const orphanCallId = "call_override_orphan";
		const orphanOutput = "orphan result";
		const context: Context = {
			messages: [
				{
					role: "assistant",
					content: [{ type: "toolCall", id: orphanCallId, name: "read", arguments: { path: "README.md" } }],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5-mini",
					usage: issue5002ZeroUsage,
					stopReason: "toolUse",
					providerPayload: createOpenAIResponsesHistoryPayload(
						"openai",
						[
							{ type: "message", role: "assistant", content: [{ type: "output_text", text: "snapshot" }] },
							{ type: "function_call", call_id: orphanCallId, name: "bad invocation text", arguments: "{}" },
						],
						false,
					),
					timestamp: Date.now(),
				},
				{
					role: "toolResult",
					toolCallId: orphanCallId,
					toolName: "read",
					content: [{ type: "text", text: orphanOutput }],
					isError: false,
					timestamp: Date.now(),
				},
				{ role: "user", content: "Continue", timestamp: Date.now() },
			],
		};
		const catalogNonStrictModel = getOpenAIReasoningModel("openai", "gpt-5-mini");
		const catalogStrictModel: Model<"openai-responses"> = {
			...catalogNonStrictModel,
			compat: { ...catalogNonStrictModel.compat, strictResponsesPairing: true },
		};
		const strictOverridePayload = { input: encodeHistory(catalogNonStrictModel, context, true) };
		const nonStrictOverridePayload = { input: encodeHistory(catalogStrictModel, context, false) };
		const orphanNote = (input: unknown[] | undefined): { content?: string } | undefined =>
			input?.find(item => {
				if (!item || typeof item !== "object") return false;
				const candidate = item as { type?: unknown; role?: unknown; content?: unknown };
				return (
					candidate.type === "message" &&
					candidate.role === "assistant" &&
					typeof candidate.content === "string" &&
					candidate.content.includes(orphanCallId) &&
					candidate.content.includes(orphanOutput)
				);
			}) as { content?: string } | undefined;

		expect(orphanNote(strictOverridePayload.input)?.content).toContain("[Orphan read result;");
		expect(orphanNote(nonStrictOverridePayload.input)?.content).toContain("[Orphan tool result;");
	});
});
