import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamGoogleGeminiCli } from "@oh-my-pi/pi-ai/providers/google-gemini-cli";
import type { AssistantMessageEvent, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

// A Gemini turn that finishes with `finishReason: STOP` but carries only an empty text part —
// the well-known "empty response" failure. Delivered as-is, the agent receives a blank message
// and silently halts, so the provider must retry instead of surfacing it.

function sse(...chunks: unknown[]): Response {
	const body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** Top-level `candidates` shape (public Generative Language + Vertex). */
function genaiChunk(text: string): Record<string, unknown> {
	return {
		candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }],
		usageMetadata: { promptTokenCount: 10, candidatesTokenCount: text ? 5 : 0, totalTokenCount: 15 },
	};
}

/** A Gemini finish the SDK's enum lacks: the backend failed to produce a response. */
function malformedResponseChunk(): Record<string, unknown> {
	return {
		candidates: [{ content: { parts: [{ text: "Partial" }] }, finishReason: "MALFORMED_RESPONSE" }],
		usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
	};
}

/** `{ response: { candidates } }` envelope (Cloud Code Assist: google-gemini-cli / antigravity). */
function ccaChunk(text: string): Record<string, unknown> {
	return { response: genaiChunk(text) };
}

/**
 * `{ response: { candidates } }` envelope carrying only a thinking part with `finishReason: STOP` —
 * the intentional-silence Advisor case (#8480): no visible text and no tool call.
 */
function ccaThinkingOnlyChunk(thinking: string): Record<string, unknown> {
	return {
		response: {
			candidates: [{ content: { parts: [{ text: thinking, thought: true }] }, finishReason: "STOP" }],
			usageMetadata: {
				promptTokenCount: 10,
				candidatesTokenCount: 0,
				thoughtsTokenCount: 5,
				totalTokenCount: 15,
			},
		},
	};
}

async function drain(stream: AsyncIterable<AssistantMessageEvent>) {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return { events, starts: events.filter(e => e.type === "start").length };
}

function textOf(message: { content: Array<{ type: string; text?: string }> }): string {
	return message.content
		.filter(b => b.type === "text")
		.map(b => b.text ?? "")
		.join("");
}

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };

const cliModel: Model<"google-gemini-cli"> = buildModel({
	id: "gemini-3-flash",
	name: "Gemini 3 Flash (CCA)",
	api: "google-gemini-cli",
	provider: "google-gemini-cli",
	baseUrl: "https://example.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
});

const ENDPOINT = "https://relay.example";

const antigravityModel: Model<"google-gemini-cli"> = buildModel({
	id: "gemini-3-flash",
	name: "Gemini 3 Flash (Antigravity)",
	api: "google-gemini-cli",
	provider: "cgs-antigravity",
	baseUrl: ENDPOINT,
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
});

function withResponseUrl(response: Response, endpoint: string): Response {
	Object.defineProperty(response, "url", { value: `${endpoint}/v1internal:streamGenerateContent?alt=sse` });
	return response;
}

function endpointFromInput(input: Parameters<FetchImpl>[0]): string {
	const url = input instanceof Request ? input.url : input.toString();
	return new URL(url).origin;
}

describe("Google empty-response retry (Cloud Code Assist path)", () => {
	it("retries a STOP-with-empty-text response (the reported gemini-3-flash hang)", async () => {
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls += 1;
			// Cloud Code Assist re-fetches `response.url` on retry; synthetic Responses default it to "".
			const response = calls === 1 ? sse(ccaChunk("")) : sse(ccaChunk("Done."));
			Object.defineProperty(response, "url", { value: "https://example.com/v1internal:streamGenerateContent" });
			return response;
		};

		const stream = streamGoogleGeminiCli(cliModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
		});
		const { events, starts } = await drain(stream);
		const result = await stream.result();

		expect(calls).toBe(2);
		expect(starts).toBe(1); // the empty attempt must not leave a dangling duplicate start
		expect(result.stopReason).toBe("stop");
		expect(textOf(result)).toBe("Done.");
		void events;
	});

	it("classifies a MALFORMED_RESPONSE finish as transient", async () => {
		const fetchMock: FetchImpl = async () => {
			const response = sse({ response: malformedResponseChunk() });
			Object.defineProperty(response, "url", { value: "https://example.com/v1internal:streamGenerateContent" });
			return response;
		};

		const result = await streamGoogleGeminiCli(cliModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
		}).result();

		expect(result.stopReason).toBe("error");
		expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(true);
	});

	it("surfaces thought-only STOP immediately for session-level final-output recovery", async () => {
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls += 1;
			const response = sse(ccaThinkingOnlyChunk("The task is complete, but I omitted the final answer."));
			Object.defineProperty(response, "url", { value: "https://example.com/v1internal:streamGenerateContent" });
			return response;
		};

		const stream = streamGoogleGeminiCli(cliModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
		});
		const result = await stream.result();

		expect(calls).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("thought-only response without final output");
		expect(AIError.is(result.errorId, AIError.Flag.EmptyResponse)).toBe(true);
		expect(result.content).toEqual([
			expect.objectContaining({
				type: "thinking",
				thinking: "The task is complete, but I omitted the final answer.",
			}),
		]);
	});

	it("accepts an empty STOP when silence is a valid caller result", async () => {
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls += 1;
			return sse(ccaChunk(""));
		};

		const stream = streamGoogleGeminiCli(cliModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
			acceptEmptyResponse: true,
		});
		const result = await stream.result();

		expect(calls).toBe(1);
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
	});

	it("retries a stripped planning leak when empty STOPs are accepted", async () => {
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls += 1;
			const response =
				calls === 1
					? sse(ccaChunk('{\n  "thought": "inspect the project",\n  "call": "lookup"\n}'))
					: sse({
							response: {
								candidates: [
									{
										content: {
											parts: [{ functionCall: { name: "lookup", args: { q: "x" }, id: "call_1" } }],
										},
										finishReason: "STOP",
									},
								],
							},
						});
			Object.defineProperty(response, "url", { value: "https://example.com/v1internal:streamGenerateContent" });
			return response;
		};

		const stream = streamGoogleGeminiCli(antigravityModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
			acceptEmptyResponse: true,
		});
		const { events, starts } = await drain(stream);
		const result = await stream.result();

		expect(calls).toBe(2);
		expect(starts).toBe(1);
		expect(result.stopReason).toBe("toolUse");
		expect(result.content).toHaveLength(1);
		expect(result.content[0]).toMatchObject({
			type: "toolCall",
			id: "call_1",
			name: "lookup",
			arguments: { q: "x" },
		});
		expect(events.filter(e => e.type === "toolcall_start")).toHaveLength(1);
	});

	it("accepts an empty Advisor response on the configured channel without a retry", async () => {
		const requestedEndpoints: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const endpoint = endpointFromInput(input);
			requestedEndpoints.push(endpoint);
			return withResponseUrl(sse(ccaChunk("")), endpoint);
		};

		const stream = streamGoogleGeminiCli(antigravityModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			acceptEmptyResponse: true,
			fetch: fetchMock,
		});
		const result = await stream.result();

		expect(requestedEndpoints).toEqual([ENDPOINT]);
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
	});

	it("accepts Advisor silence without failover after thought events start", async () => {
		const requestedEndpoints: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const endpoint = endpointFromInput(input);
			requestedEndpoints.push(endpoint);
			const response = sse(ccaThinkingOnlyChunk("No concrete risk. I will stay silent."));
			return withResponseUrl(response, endpoint);
		};

		const stream = streamGoogleGeminiCli(antigravityModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			acceptEmptyResponse: true,
			fetch: fetchMock,
		});
		const { events, starts } = await drain(stream);
		const result = await stream.result();

		expect(requestedEndpoints).toEqual([ENDPOINT]);
		expect(starts).toBe(1);
		expect(events.filter(event => event.type === "thinking_start")).toHaveLength(1);
		expect(events.filter(event => event.type === "thinking_delta")).toHaveLength(1);
		expect(events.filter(event => event.type === "thinking_end")).toHaveLength(1);
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(textOf(result)).toBe("");
	});

	it("does not fail over a thought-only error after stream events start", async () => {
		const requestedEndpoints: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const endpoint = endpointFromInput(input);
			requestedEndpoints.push(endpoint);
			const response = sse(ccaThinkingOnlyChunk("I reasoned but omitted the final answer."));
			return withResponseUrl(response, endpoint);
		};

		const stream = streamGoogleGeminiCli(antigravityModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
		});
		const { events, starts } = await drain(stream);
		const result = await stream.result();

		expect(requestedEndpoints).toEqual([ENDPOINT]);
		expect(starts).toBe(1);
		expect(events.filter(event => event.type === "thinking_start")).toHaveLength(1);
		expect(events.filter(event => event.type === "thinking_delta")).toHaveLength(1);
		expect(events.filter(event => event.type === "thinking_end")).toHaveLength(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("thought-only response without final output");
		expect(result.content).toEqual([
			expect.objectContaining({
				type: "thinking",
				thinking: "I reasoned but omitted the final answer.",
			}),
		]);
	});

	it("keeps empty-response retries on the configured channel", async () => {
		const requestedEndpoints: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const requestedEndpoint = endpointFromInput(input);
			requestedEndpoints.push(requestedEndpoint);
			return withResponseUrl(sse(ccaChunk("")), requestedEndpoint);
		};

		const stream = streamGoogleGeminiCli(antigravityModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
		});
		const result = await stream.result();

		expect(requestedEndpoints).toEqual([ENDPOINT, ENDPOINT, ENDPOINT]);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("empty response");
	});

	for (const { name, chunk, errorText } of [
		{
			name: "SAFETY finish",
			chunk: { response: { candidates: [{ content: { parts: [] }, finishReason: "SAFETY" }] } },
			errorText: "SAFETY",
		},
		{
			name: "MALFORMED_FUNCTION_CALL finish",
			chunk: {
				response: { candidates: [{ content: { parts: [] }, finishReason: "MALFORMED_FUNCTION_CALL" }] },
			},
			errorText: "MALFORMED_FUNCTION_CALL",
		},
		{
			name: "PROHIBITED_CONTENT block",
			chunk: {
				response: {
					candidates: [],
					promptFeedback: { blockReason: "PROHIBITED_CONTENT", blockReasonMessage: "policy blocked" },
				},
			},
			errorText: "PROHIBITED_CONTENT",
		},
	] as const) {
		it(`does not fail over after a terminal ${name}`, async () => {
			const requestedEndpoints: string[] = [];
			const fetchMock: FetchImpl = async input => {
				const endpoint = endpointFromInput(input);
				requestedEndpoints.push(endpoint);
				return withResponseUrl(sse(chunk), endpoint);
			};

			const stream = streamGoogleGeminiCli(antigravityModel, context, {
				apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
				fetch: fetchMock,
			});
			const result = await stream.result();

			expect(requestedEndpoints).toEqual([ENDPOINT]);
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain(errorText);
		});
	}

	it("does not fail over after an account-verification HTTP 403", async () => {
		const requestedEndpoints: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const endpoint = endpointFromInput(input);
			requestedEndpoints.push(endpoint);
			return new Response(
				JSON.stringify({
					error: {
						code: 403,
						status: "PERMISSION_DENIED",
						details: [
							{
								"@type": "type.googleapis.com/google.rpc.ErrorInfo",
								reason: "VALIDATION_REQUIRED",
								metadata: { validation_url: "https://accounts.google.com/verify" },
							},
						],
					},
				}),
				{ status: 403 },
			);
		};

		const stream = streamGoogleGeminiCli(antigravityModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
		});
		const result = await stream.result();

		expect(requestedEndpoints).toEqual([ENDPOINT]);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Account verification required");
	});

	it("does not fail over after partial output has started", async () => {
		const requestedEndpoints: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const endpoint = endpointFromInput(input);
			requestedEndpoints.push(endpoint);
			return withResponseUrl(
				sse({ response: { candidates: [{ content: { parts: [{ text: "partial" }] } }] } }),
				endpoint,
			);
		};

		const stream = streamGoogleGeminiCli(antigravityModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
		});
		const { starts } = await drain(stream);
		const result = await stream.result();

		expect(requestedEndpoints).toEqual([ENDPOINT]);
		expect(starts).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(textOf(result)).toBe("partial");
	});

	it("does not coalesce function-call thought signatures into the preceding text block", async () => {
		const chunks = [
			{ response: { candidates: [{ content: { parts: [{ text: "Done" }] } }] } },
			{
				response: {
					candidates: [
						{
							content: {
								parts: [
									{
										functionCall: { name: "lookup", args: { q: "x" }, id: "call_1" },
										thoughtSignature: "function-call-sig",
									},
								],
							},
							finishReason: "STOP",
						},
					],
				},
			},
		];

		const fetchMock: FetchImpl = async () => {
			const response = sse(...chunks);
			Object.defineProperty(response, "url", { value: "https://example.com/v1internal:streamGenerateContent" });
			return response;
		};

		const stream = streamGoogleGeminiCli(cliModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("toolUse");
		expect(result.content).toHaveLength(2);
		expect(result.content[0]).toEqual({ type: "text", text: "Done" });
		expect(result.content[1]).toMatchObject({
			type: "toolCall",
			id: "call_1",
			name: "lookup",
			arguments: { q: "x" },
			thoughtSignature: "function-call-sig",
		});
	});

	it("does not retry if finishReason is SAFETY and bubbles up the error", async () => {
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls += 1;
			const response = sse({
				response: {
					candidates: [{ content: { parts: [] }, finishReason: "SAFETY" }],
				},
			});
			Object.defineProperty(response, "url", { value: "https://example.com/v1internal:streamGenerateContent" });
			return response;
		};

		const stream = streamGoogleGeminiCli(cliModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
		});

		await drain(stream);
		const result = await stream.result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Generation failed with finish reason: SAFETY");
		expect(calls).toBe(1);
	});
});
