import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type {
	Context,
	FetchImpl,
	Model,
	ModelSpec,
	OpenAICompat,
	ProviderSessionState,
	Tool,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getFixtureModel } from "../../catalog/test/model-fixtures";

const testTool: Tool = {
	name: "echo",
	description: "Echo input",
	parameters: type({
		text: "string",
	}),
};

const looseYieldTool: Tool = {
	name: "yield",
	description: "Submit result",
	strict: false,
	parameters: {
		type: "object",
		additionalProperties: false,
		properties: {
			result: {
				anyOf: [
					{
						type: "object",
						additionalProperties: false,
						properties: {
							data: {
								type: "object",
								additionalProperties: true,
							},
						},
						required: ["data"],
					},
				],
			},
		},
		required: ["result"],
	},
};

const testContext: Context = {
	messages: [
		{
			role: "user",
			content: "say hi",
			timestamp: Date.now(),
		},
	],
	tools: [testTool],
};

function createAbortedSignal(): AbortSignal {
	const controller = new AbortController();
	controller.abort();
	return controller.signal;
}

function toRecord(value: unknown): Record<string, unknown> {
	return value != null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function getYieldDataSchema(parameters: unknown): Record<string, unknown> {
	const resultSchema = toRecord(toRecord(parameters).properties).result;
	const variants = toRecord(resultSchema).anyOf;
	if (!Array.isArray(variants)) return {};
	for (const variant of variants) {
		const dataSchema = toRecord(toRecord(variant).properties).data;
		if (dataSchema !== undefined) return toRecord(dataSchema);
	}
	return {};
}

function createSseResponse(events: unknown[]): Response {
	const payload = `${events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}`).join("\n\n")}\n\n`;
	return new Response(payload, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function captureCompletionsPayload(
	model: Model<"openai-completions">,
	context: Context = testContext,
): Promise<unknown> {
	const { promise, resolve } = Promise.withResolvers<unknown>();
	streamOpenAICompletions(model, context, {
		apiKey: "test-key",
		signal: createAbortedSignal(),
		onPayload: payload => resolve(payload),
	});
	return promise;
}

describe("OpenAI tool strict mode", () => {
	it("sends strict=true for openai-completions tool schemas", async () => {
		const model: Model<"openai-completions"> = {
			...(getFixtureModel("openai", "gpt-4o-mini") as Model<"openai-completions">),
			api: "openai-completions",
		};

		const payload = (await captureCompletionsPayload(model)) as {
			tools?: Array<{ function?: { strict?: boolean } }>;
		};
		expect(payload.tools?.[0]?.function?.strict).toBe(true);
	});

	it("omits strict for openai-completions when compatibility disables strict mode", async () => {
		const model: Model<"openai-completions"> = buildModel({
			...(getFixtureModel("openai", "gpt-4o-mini") as Model<"openai-completions">),
			api: "openai-completions",
			compat: { supportsStrictMode: false } satisfies OpenAICompat,
		} as ModelSpec<"openai-completions">);

		const payload = (await captureCompletionsPayload(model)) as {
			tools?: Array<{ function?: { strict?: boolean } }>;
		};
		expect(payload.tools?.[0]?.function?.strict).toBeUndefined();
	});

	it("preserves explicit strict:false on the wire for openai-completions", async () => {
		const model: Model<"openai-completions"> = {
			...(getFixtureModel("openai", "gpt-4o-mini") as Model<"openai-completions">),
			api: "openai-completions",
		};
		const payload = (await captureCompletionsPayload(model, {
			...testContext,
			tools: [looseYieldTool],
		})) as {
			tools?: Array<{ function?: { strict?: boolean; parameters?: Record<string, unknown> } }>;
		};
		const fn = payload.tools?.[0]?.function;

		// #4336: `strict: false` from the tool author is semantically distinct from
		// omitted `strict` on some backends and MUST survive to the wire.
		expect(fn?.strict).toBe(false);
		expect(getYieldDataSchema(fn?.parameters).additionalProperties).toBe(true);
	});

	it("omits explicit strict:false for openai-completions when compat disables the strict field", async () => {
		const model: Model<"openai-completions"> = buildModel({
			...(getFixtureModel("openai", "gpt-4o-mini") as Model<"openai-completions">),
			api: "openai-completions",
			compat: { supportsStrictMode: false } satisfies OpenAICompat,
		} as ModelSpec<"openai-completions">);

		const payload = (await captureCompletionsPayload(model, {
			...testContext,
			tools: [looseYieldTool],
		})) as {
			tools?: Array<{ function?: { strict?: boolean } }>;
		};
		// `supportsStrictMode: false` providers reject the `strict` key entirely,
		// so the explicit `false` MUST still be suppressed.
		expect(payload.tools?.[0]?.function?.strict).toBeUndefined();
	});

	it("sends strict=true for openai-completions tool schemas on GitHub Copilot", async () => {
		const model = getFixtureModel("github-copilot", "gpt-4o") as Model<"openai-completions">;

		const payload = (await captureCompletionsPayload(model)) as {
			tools?: Array<{ function?: { strict?: boolean } }>;
		};
		expect(payload.tools?.[0]?.function?.strict).toBe(true);
	});

	it("sends strict=true for openai-completions tool schemas on OpenRouter", async () => {
		const model = getFixtureModel("openrouter", "anthropic/claude-sonnet-4.6") as Model<"openai-completions">;

		const payload = (await captureCompletionsPayload(model)) as {
			tools?: Array<{ function?: { strict?: boolean } }>;
		};
		expect(payload.tools?.[0]?.function?.strict).toBe(true);
	});

	it("omits stream_options usage requests for Cerebras chat completions", async () => {
		const model = getFixtureModel("cerebras", "gpt-oss-120b") as Model<"openai-completions">;

		const payload = (await captureCompletionsPayload(model)) as {
			stream_options?: { include_usage?: boolean };
		};
		expect(payload.stream_options).toBeUndefined();
	});

	it("uses uniformly non-strict tool schemas when provider requires all-or-none strictness", async () => {
		const model: Model<"openai-completions"> = buildModel({
			...(getFixtureModel("openai", "gpt-4o-mini") as Model<"openai-completions">),
			api: "openai-completions",
			compat: { toolStrictMode: "all_strict" } satisfies OpenAICompat,
		} as ModelSpec<"openai-completions">);
		const context: Context = {
			...testContext,
			tools: [
				testTool,
				{
					name: "dynamic_map",
					description: "Dynamic object map",
					parameters: type({
						"values?": { "[string]": "string" },
					}),
				},
			],
		};

		const payload = (await captureCompletionsPayload(model, context)) as {
			tools?: Array<{ function?: { strict?: boolean } }>;
		};
		expect(payload.tools).toHaveLength(2);
		expect(payload.tools?.every(tool => tool.function?.strict === undefined)).toBe(true);
	});

	it("keeps strict uniformly absent when all_strict collapses on an explicit strict:false tool", async () => {
		const model: Model<"openai-completions"> = buildModel({
			...(getFixtureModel("openai", "gpt-4o-mini") as Model<"openai-completions">),
			api: "openai-completions",
			compat: { toolStrictMode: "all_strict" } satisfies OpenAICompat,
		} as ModelSpec<"openai-completions">);
		const payload = (await captureCompletionsPayload(model, {
			...testContext,
			tools: [testTool, looseYieldTool],
		})) as {
			tools?: Array<{ function?: { strict?: boolean } }>;
		};

		// #4336: preserving explicit `false` MUST NOT leak into the all_strict →
		// none collapse — providers that reject mixed strict values still get a
		// uniformly absent flag.
		expect(payload.tools).toHaveLength(2);
		expect(payload.tools?.every(tool => tool.function?.strict === undefined)).toBe(true);
	});

	it("surfaces captured JSON error bodies when the SDK reports no body", async () => {
		const model: Model<"openai-completions"> = {
			...(getFixtureModel("openai", "gpt-4o-mini") as Model<"openai-completions">),
			api: "openai-completions",
		};
		const fetchMock: FetchImpl = Object.assign(
			async (_input: string | URL | Request, _init?: RequestInit): Promise<Response> =>
				new Response(
					JSON.stringify({
						message: "Tools with mixed values for 'strict' are not allowed.",
						type: "invalid_request_error",
						param: "tools",
						code: "wrong_api_format",
					}),
					{
						status: 422,
						headers: { "content-type": "application/json" },
					},
				),
			{ preconnect: fetch.preconnect },
		);

		const result = await streamOpenAICompletions(model, testContext, {
			apiKey: "test-key",
			fetch: fetchMock,
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Tools with mixed values for 'strict' are not allowed.");
		expect(result.errorMessage).toContain("param=tools");
		expect(result.errorMessage).toContain("code=wrong_api_format");
	});

	it("retries with non-strict tool schemas after strict-mode request errors", async () => {
		const model: Model<"openai-completions"> = buildModel({
			...(getFixtureModel("openai", "gpt-4o-mini") as Model<"openai-completions">),
			api: "openai-completions",
			compat: { toolStrictMode: "all_strict" } satisfies OpenAICompat,
		} as ModelSpec<"openai-completions">);
		const strictFlags: boolean[][] = [];
		const fetchMock: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				const bodyText = typeof init?.body === "string" ? init.body : "";
				const payload = JSON.parse(bodyText) as {
					tools?: Array<{ function?: { strict?: boolean } }>;
				};
				strictFlags.push((payload.tools ?? []).map(tool => tool.function?.strict === true));
				if (strictFlags.length === 1) {
					return new Response(
						JSON.stringify({
							message: "Strict tool schema validation failed.",
							type: "invalid_request_error",
							param: "tools",
							code: "wrong_api_format",
						}),
						{
							status: 422,
							headers: { "content-type": "application/json" },
						},
					);
				}
				return createSseResponse([
					{
						id: "chatcmpl-retry",
						object: "chat.completion.chunk",
						created: 0,
						model: model.id,
						choices: [{ index: 0, delta: { content: "Hello" } }],
					},
					{
						id: "chatcmpl-retry",
						object: "chat.completion.chunk",
						created: 0,
						model: model.id,
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					},
					"[DONE]",
				]);
			},
			{ preconnect: fetch.preconnect },
		);

		const result = await streamOpenAICompletions(model, testContext, {
			apiKey: "test-key",
			fetch: fetchMock,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toContainEqual({ type: "text", text: "Hello" });
		expect(strictFlags).toEqual([[true], [false]]);
	});

	it("keeps OpenRouter Anthropic tools non-strict after compiled grammar errors", async () => {
		const model = getFixtureModel("openrouter", "anthropic/claude-sonnet-4.6") as Model<"openai-completions">;
		const providerSessionState = new Map<string, ProviderSessionState>();
		const strictFlags: boolean[][] = [];
		let attempt = 0;
		const fetchMock: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				attempt += 1;
				const bodyText = typeof init?.body === "string" ? init.body : "";
				const payload = JSON.parse(bodyText) as {
					tools?: Array<{ function?: { strict?: boolean } }>;
				};
				strictFlags.push((payload.tools ?? []).map(tool => tool.function?.strict === true));
				if (attempt === 1) {
					return new Response(
						JSON.stringify({
							type: "error",
							error: {
								type: "invalid_request_error",
								message:
									"The compiled grammar is too large, which would cause performance issues. Simplify your tool schemas or reduce the number of strict tools.",
							},
							request_id: "req_test",
						}),
						{
							status: 400,
							headers: { "content-type": "application/json" },
						},
					);
				}
				return createSseResponse([
					{
						id: "chatcmpl-openrouter-retry",
						object: "chat.completion.chunk",
						created: 0,
						model: model.id,
						choices: [{ index: 0, delta: { content: attempt === 2 ? "Recovered" : "Later" } }],
					},
					{
						id: "chatcmpl-openrouter-retry",
						object: "chat.completion.chunk",
						created: 0,
						model: model.id,
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					},
					"[DONE]",
				]);
			},
			{ preconnect: fetch.preconnect },
		);

		const result = await streamOpenAICompletions(model, testContext, {
			apiKey: "test-key",
			providerSessionState,
			fetch: fetchMock,
		}).result();

		expect(result.stopReason).toBe("stop");
		// A successful strict-grammar fallback must NOT leak the original 400 onto
		// the done message — agent.ts records errorMessage as turn error regardless
		// of stopReason, so a non-empty errorMessage here mis-flags a clean turn.
		expect(result.errorMessage).toBeUndefined();
		expect(result.content).toContainEqual({ type: "text", text: "Recovered" });
		expect(strictFlags).toEqual([[true], [false]]);

		const nextResult = await streamOpenAICompletions(model, testContext, {
			apiKey: "test-key",
			providerSessionState,
			fetch: fetchMock,
		}).result();

		expect(nextResult.stopReason).toBe("stop");
		expect(nextResult.content).toContainEqual({ type: "text", text: "Later" });
		expect(strictFlags).toEqual([[true], [false], [false]]);
	});

	it("retries non-strict when a gateway rejects structured outputs for the model", async () => {
		const model = getFixtureModel("openrouter", "anthropic/claude-sonnet-4.6") as Model<"openai-completions">;
		const providerSessionState = new Map<string, ProviderSessionState>();
		const strictFlags: boolean[][] = [];
		let attempt = 0;
		const fetchMock: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				attempt += 1;
				const bodyText = typeof init?.body === "string" ? init.body : "";
				const payload = JSON.parse(bodyText) as {
					tools?: Array<{ function?: { strict?: boolean } }>;
				};
				strictFlags.push((payload.tools ?? []).map(tool => tool.function?.strict === true));
				if (attempt === 1) {
					return new Response(
						JSON.stringify({ error: { code: "BadRequest", message: "structured_outputs not supported" } }),
						{ status: 400, headers: { "content-type": "application/json" } },
					);
				}
				return createSseResponse([
					{
						id: "chatcmpl-foundry-retry",
						object: "chat.completion.chunk",
						created: 0,
						model: model.id,
						choices: [{ index: 0, delta: { content: "Recovered" } }],
					},
					{
						id: "chatcmpl-foundry-retry",
						object: "chat.completion.chunk",
						created: 0,
						model: model.id,
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					},
					"[DONE]",
				]);
			},
			{ preconnect: fetch.preconnect },
		);

		const result = await streamOpenAICompletions(model, testContext, {
			apiKey: "test-key",
			providerSessionState,
			fetch: fetchMock,
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(result.content).toContainEqual({ type: "text", text: "Recovered" });
		expect(strictFlags).toEqual([[true], [false]]);
	});

	it("does not disable OpenRouter Anthropic strict tools for unrelated invalid requests", async () => {
		const model = getFixtureModel("openrouter", "anthropic/claude-sonnet-4.6") as Model<"openai-completions">;
		const providerSessionState = new Map<string, ProviderSessionState>();
		const strictFlags: boolean[][] = [];
		const fetchMock: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				const bodyText = typeof init?.body === "string" ? init.body : "";
				const payload = JSON.parse(bodyText) as {
					tools?: Array<{ function?: { strict?: boolean } }>;
				};
				strictFlags.push((payload.tools ?? []).map(tool => tool.function?.strict === true));
				return new Response(
					JSON.stringify({
						type: "error",
						error: { type: "invalid_request_error", message: "Some other validation error." },
						request_id: "req_test",
					}),
					{
						status: 400,
						headers: { "content-type": "application/json" },
					},
				);
			},
			{ preconnect: fetch.preconnect },
		);

		const result = await streamOpenAICompletions(model, testContext, {
			apiKey: "test-key",
			providerSessionState,
			fetch: fetchMock,
		}).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Some other validation error");
		expect(strictFlags).toEqual([[true]]);
	});

	it.each([
		["a descriptive schema error", "Invalid tool parameters schema : field `anyOf`: missing field `type`"],
		["an opaque provider error", "Provider returned error"],
	])("falls back to non-strict tools after %s, and remembers it", async (_case, rejectionMessage) => {
		const model = getFixtureModel("openrouter", "deepseek/deepseek-v4-flash-0731") as Model<"openai-completions">;
		const providerSessionState = new Map<string, ProviderSessionState>();
		const strictFlags: boolean[][] = [];
		let attempt = 0;
		const fetchMock: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				attempt += 1;
				const bodyText = typeof init?.body === "string" ? init.body : "";
				const payload = JSON.parse(bodyText) as {
					tools?: Array<{ function?: { strict?: boolean } }>;
				};
				strictFlags.push((payload.tools ?? []).map(tool => tool.function?.strict === true));
				if (attempt === 1) {
					return new Response(
						JSON.stringify({
							error: {
								message: rejectionMessage,
								type: "invalid_request_error",
							},
						}),
						{
							status: 400,
							headers: { "content-type": "application/json" },
						},
					);
				}
				return createSseResponse([
					{
						id: "chatcmpl-deepseek-retry",
						object: "chat.completion.chunk",
						created: 0,
						model: model.id,
						choices: [{ index: 0, delta: { content: attempt === 2 ? "Recovered" : "Later" } }],
					},
					{
						id: "chatcmpl-deepseek-retry",
						object: "chat.completion.chunk",
						created: 0,
						model: model.id,
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					},
					"[DONE]",
				]);
			},
			{ preconnect: fetch.preconnect },
		);

		const result = await streamOpenAICompletions(model, testContext, {
			apiKey: "test-key",
			providerSessionState,
			fetch: fetchMock,
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(result.content).toContainEqual({ type: "text", text: "Recovered" });
		expect(strictFlags).toEqual([[true], [false]]);

		// The schema is static per session — later requests skip the doomed strict attempt.
		const nextResult = await streamOpenAICompletions(model, testContext, {
			apiKey: "test-key",
			providerSessionState,
			fetch: fetchMock,
		}).result();

		expect(nextResult.stopReason).toBe("stop");
		expect(nextResult.content).toContainEqual({ type: "text", text: "Later" });
		expect(strictFlags).toEqual([[true], [false], [false]]);
	});

	it("preserves strict OpenRouter tools when an opaque envelope includes an unrelated upstream error", async () => {
		const model = getFixtureModel("openrouter", "deepseek/deepseek-v4-flash-0731") as Model<"openai-completions">;
		const providerSessionState = new Map<string, ProviderSessionState>();
		const strictFlags: boolean[][] = [];
		const fetchMock: FetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				const bodyText = typeof init?.body === "string" ? init.body : "";
				const tools = toRecord(JSON.parse(bodyText)).tools;
				strictFlags.push(
					Array.isArray(tools) ? tools.map(tool => toRecord(toRecord(tool).function).strict === true) : [],
				);
				return new Response(
					JSON.stringify({
						error: {
							message: "Provider returned error",
							code: 400,
							metadata: { raw: "Input tokens exceed the model context window." },
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				);
			},
			{ preconnect: fetch.preconnect },
		);

		for (let request = 0; request < 2; request += 1) {
			const result = await streamOpenAICompletions(model, testContext, {
				apiKey: "test-key",
				providerSessionState,
				fetch: fetchMock,
			}).result();
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("Provider returned error");
		}
		expect(strictFlags).toEqual([[true], [true]]);
	});
});
