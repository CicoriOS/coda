import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Context, FetchImpl, Model, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";

const testContext: Context = {
	messages: [{ role: "user", content: "hello", timestamp: 0 }],
};

function createChatSseResponse(): Response {
	const chunks = [
		{
			id: "chatcmpl-reasoning-fallback",
			object: "chat.completion.chunk",
			created: 0,
			model: "fallback-reasoner",
			choices: [{ index: 0, delta: { content: "ok" } }],
		},
		{
			id: "chatcmpl-reasoning-fallback",
			object: "chat.completion.chunk",
			created: 0,
			model: "fallback-reasoner",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		},
		"[DONE]",
	];
	return new Response(
		`${chunks.map(chunk => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}`).join("\n\n")}\n\n`,
		{
			status: 200,
			headers: { "content-type": "text/event-stream" },
		},
	);
}

function invalidReasoningResponse(param: "reasoning_effort" | "reasoning.effort", value: string): Response {
	return new Response(
		JSON.stringify({
			error: {
				message: `invalid reasoning value: '${value}' (must be "high", "medium", "low", "max", or "none")`,
				type: "invalid_request_error",
				param,
			},
		}),
		{ status: 400, headers: { "content-type": "application/json" } },
	);
}

function camelCaseReasoningEffortResponse(): Response {
	const message = "field ReasoningEffort invalid, should be one of: low, medium, high, xhigh, none";
	return new Response(JSON.stringify({ error: { message, type: "invalid_request_error" } }), {
		status: 400,
		headers: { "content-type": "application/json" },
	});
}
/**
 * Ninfer-style strict kwargs whitelist: the server rejects the
 * `chat_template_kwargs.reasoning_effort` spelling itself, not the value.
 */
function templateKwargRejectionResponse(): Response {
	return new Response(
		JSON.stringify({
			error: {
				message: "chat_template_kwargs.ReasoningEffort is not supported",
				type: "invalid_request_error",
				code: "unknown_parameter",
				param: "chat_template_kwargs.ReasoningEffort",
			},
		}),
		{ status: 400, headers: { "content-type": "application/json" } },
	);
}

function templateKwargValueRejectionResponse(): Response {
	return new Response(
		JSON.stringify({
			error: {
				message: "chat_template_kwargs.reasoning_effort: 'xhigh' is not supported, valid levels: low, medium, high",
				type: "invalid_request_error",
				param: "chat_template_kwargs.reasoning_effort",
			},
		}),
		{ status: 400, headers: { "content-type": "application/json" } },
	);
}

/** Local Qwen 3.8 model whose auto-compat routes effort onto the template kwarg. */
function createLocalQwenModel(provider: string, baseUrl: string): Model<"openai-completions"> {
	return buildModel({
		id: "qwen3.8-27b",
		name: "Qwen3.8 27B (local)",
		api: "openai-completions",
		provider,
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 262_144,
		maxTokens: 32_768,
	});
}

function parseJsonBody(init: RequestInit | undefined): Record<string, unknown> {
	return JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
}

function createCompletionsModel(): Model<"openai-completions"> {
	return buildModel({
		id: "fallback-reasoner",
		name: "Fallback Reasoner",
		api: "openai-completions",
		provider: "custom",
		baseUrl: "https://proxy.example.test/v1",
		reasoning: true,
		compat: {
			thinkingFormat: "openai",
			supportsReasoningParams: true,
			supportsReasoningEffort: true,
		},
		thinking: {
			mode: "effort",
			efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
		},
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	});
}

/**
 * First-party OpenAI 5.6 model: disabled reasoning goes out as wire `none`
 * (`reasoning-disable-mode: none-effort`), unlike the default lowest-effort dialects.
 */
function createNoneEffortCompletionsModel(): Model<"openai-completions"> {
	return buildModel({
		id: "gpt-5.6-none-effort-test",
		name: "None Effort Test",
		api: "openai-completions",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		compat: {
			thinkingFormat: "openai",
			supportsReasoningParams: true,
			supportsReasoningEffort: true,
		},
		thinking: {
			mode: "effort",
			efforts: [Effort.Low, Effort.Medium, Effort.High],
		},
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	});
}

function createAzureAstraCompletionsModel(): Model<"openai-completions"> {
	return buildModel({
		id: "gpt-6-astra",
		name: "GPT-6 Astra",
		api: "openai-completions",
		provider: "azure",
		baseUrl: "https://resource.openai.azure.com/openai/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 262_144,
		maxTokens: 128_000,
	});
}

describe("OpenAI reasoning effort fallback retry", () => {
	it("retries Chat Completions xhigh as provider max", async () => {
		const bodies: Record<string, unknown>[] = [];
		const fetchMock: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				const body = parseJsonBody(init);
				bodies.push(body);
				return bodies.length === 1
					? invalidReasoningResponse("reasoning_effort", "xhigh")
					: createChatSseResponse();
			},
			{ preconnect: fetch.preconnect },
		);

		const result = await streamOpenAICompletions(createCompletionsModel(), testContext, {
			apiKey: "test-key",
			fetch: fetchMock,
			reasoning: "xhigh",
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(bodies.map(body => body.reasoning_effort)).toEqual(["xhigh", "max"]);
	});

	it("retries CamelCase ReasoningEffort rejections with the nearest supported tier", async () => {
		const bodies: Record<string, unknown>[] = [];
		const fetchMock: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				const body = parseJsonBody(init);
				bodies.push(body);
				return bodies.length === 1 ? camelCaseReasoningEffortResponse() : createChatSseResponse();
			},
			{ preconnect: fetch.preconnect },
		);

		const result = await streamOpenAICompletions(createCompletionsModel(), testContext, {
			apiKey: "test-key",
			fetch: fetchMock,
			reasoning: "xhigh",
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(bodies.map(body => body.reasoning_effort)).toEqual(["xhigh", "high"]);
	});

	it("does not apply a cached enabled-effort fallback to tool-suppressed Azure Astra requests", async () => {
		const bodies: Record<string, unknown>[] = [];
		const fetchMock: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				const body = parseJsonBody(init);
				bodies.push(body);
				return bodies.length === 1 ? invalidReasoningResponse("reasoning_effort", "max") : createChatSseResponse();
			},
			{ preconnect: fetch.preconnect },
		);
		const providerSessionState = new Map<string, ProviderSessionState>();
		const model = createAzureAstraCompletionsModel();

		const first = await streamOpenAICompletions(model, testContext, {
			apiKey: "test-key",
			fetch: fetchMock,
			reasoning: "max",
			providerSessionState,
		}).result();
		expect(first.stopReason).toBe("stop");

		const second = await streamOpenAICompletions(
			model,
			{
				messages: testContext.messages,
				tools: [
					{
						name: "read",
						description: "Read a file",
						parameters: { type: "object", properties: {} },
					},
				],
			},
			{
				apiKey: "test-key",
				fetch: fetchMock,
				reasoning: "max",
				providerSessionState,
			},
		).result();

		expect(second.stopReason).toBe("stop");
		expect(bodies.map(body => body.reasoning_effort)).toEqual(["max", "high", "none"]);
		expect(bodies[2]!.tools).toHaveLength(1);
	});

	it("retries a disabled-with-effort none rejection at lowest without poisoning later turns", async () => {
		const bodies: Record<string, unknown>[] = [];
		const providerSessionState = new Map<string, ProviderSessionState>();
		const fetchMock: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				const body = parseJsonBody(init);
				bodies.push(body);
				if (body.reasoning_effort === "none") {
					const message =
						"Unsupported value: 'none' is not supported. Supported values are: 'low', 'medium', 'high'.";
					return new Response(JSON.stringify({ error: { message, type: "invalid_request_body" } }), {
						status: 400,
						headers: { "content-type": "application/json" },
					});
				}
				return createChatSseResponse();
			},
			{ preconnect: fetch.preconnect },
		);

		const disabled = await streamOpenAICompletions(createNoneEffortCompletionsModel(), testContext, {
			apiKey: "test-key",
			fetch: fetchMock,
			reasoning: "high",
			disableReasoning: true,
			providerSessionState,
		}).result();
		expect(disabled.stopReason).toBe("stop");

		const enabled = await streamOpenAICompletions(createNoneEffortCompletionsModel(), testContext, {
			apiKey: "test-key",
			fetch: fetchMock,
			reasoning: "high",
			providerSessionState,
		}).result();
		expect(enabled.stopReason).toBe("stop");
		// Explicit disable retries at the lowest allowed tier (not a field
		// delete), and nothing cached may strip the later enabled turn.
		expect(bodies.map(body => body.reasoning_effort)).toEqual(["none", "low", "high"]);
	});

	it("strips a rejected chat_template_kwargs.reasoning_effort, keeps the top-level twin, and remembers it", async () => {
		const bodies: Record<string, unknown>[] = [];
		const fetchMock: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				const body = parseJsonBody(init);
				bodies.push(body);
				return bodies.length === 1 ? templateKwargRejectionResponse() : createChatSseResponse();
			},
			{ preconnect: fetch.preconnect },
		);
		const providerSessionState = new Map<string, ProviderSessionState>();
		const model = createLocalQwenModel("llama.cpp", "http://127.0.0.1:8080/v1");

		const first = await streamOpenAICompletions(model, testContext, {
			apiKey: "test-key",
			fetch: fetchMock,
			reasoning: "medium",
			providerSessionState,
		}).result();

		expect(first.stopReason).toBe("stop");
		expect(bodies).toHaveLength(2);
		// The qwen dialect twin-emits; the rejected kwarg must vanish while the
		// top-level field keeps the user's effort selection alive.
		expect(bodies[0]!.reasoning_effort).toBe("medium");
		expect(bodies[0]!.chat_template_kwargs).toEqual({ preserve_thinking: true, reasoning_effort: "medium" });
		expect(bodies[1]!.reasoning_effort).toBe("medium");
		expect(bodies[1]!.chat_template_kwargs).toEqual({ preserve_thinking: true });

		// Remembered per session: the next request pre-strips without a 400.
		const second = await streamOpenAICompletions(model, testContext, {
			apiKey: "test-key",
			fetch: fetchMock,
			reasoning: "medium",
			providerSessionState,
		}).result();
		expect(second.stopReason).toBe("stop");
		expect(bodies).toHaveLength(3);
		expect(bodies[2]!.reasoning_effort).toBe("medium");
		expect(bodies[2]!.chat_template_kwargs).toEqual({ preserve_thinking: true });
	});

	it("hoists the effort onto the top-level field when the kwargs-only dialect is rejected", async () => {
		const bodies: Record<string, unknown>[] = [];
		const fetchMock: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				const body = parseJsonBody(init);
				bodies.push(body);
				return bodies.length === 1 ? templateKwargRejectionResponse() : createChatSseResponse();
			},
			{ preconnect: fetch.preconnect },
		);
		const model = createLocalQwenModel("vllm", "http://127.0.0.1:8000/v1");

		const result = await streamOpenAICompletions(model, testContext, {
			apiKey: "test-key",
			fetch: fetchMock,
			reasoning: "medium",
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(bodies).toHaveLength(2);
		// vLLM dialect rides kwargs alone — nothing top-level on the first try.
		expect(bodies[0]!.reasoning_effort).toBeUndefined();
		expect(bodies[0]!.chat_template_kwargs).toEqual({
			preserve_thinking: true,
			enable_thinking: true,
			reasoning_effort: "medium",
		});
		expect(bodies[1]!.reasoning_effort).toBe("medium");
		expect(bodies[1]!.chat_template_kwargs).toEqual({ preserve_thinking: true, enable_thinking: true });
	});

	it("remaps a rejected kwargs effort value in both spellings when the error lists allowed levels", async () => {
		const bodies: Record<string, unknown>[] = [];
		const fetchMock: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				const body = parseJsonBody(init);
				bodies.push(body);
				return bodies.length === 1 ? templateKwargValueRejectionResponse() : createChatSseResponse();
			},
			{ preconnect: fetch.preconnect },
		);
		const model = createLocalQwenModel("llama.cpp", "http://127.0.0.1:8080/v1");

		const result = await streamOpenAICompletions(model, testContext, {
			apiKey: "test-key",
			fetch: fetchMock,
			reasoning: "xhigh",
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(bodies).toHaveLength(2);
		expect(bodies[0]!.reasoning_effort).toBe("xhigh");
		expect(bodies[1]!.reasoning_effort).toBe("high");
		// The kwargs twin must not keep the stale rejected value.
		expect(bodies[1]!.chat_template_kwargs).toEqual({ preserve_thinking: true, reasoning_effort: "high" });
	});
});
