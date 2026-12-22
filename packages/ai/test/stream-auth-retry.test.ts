import { afterEach, describe, expect, it } from "bun:test";
import type { ApiKeyResolution, ApiKeyResolveContext } from "@oh-my-pi/pi-ai";
import { registerCustomApi, resolveApiKeyOnce, seedApiKeyResolver, unregisterCustomApis } from "@oh-my-pi/pi-ai";
import { OAuthError, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { classify } from "@oh-my-pi/pi-ai/error/flags";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions, Usage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";

const SOURCE_ID = "stream-auth-retry-test";
const API = "stream-auth-retry-test" as Api;

function usage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistant(content: string[] = []): AssistantMessage {
	return {
		role: "assistant",
		content: content.map(text => ({ type: "text" as const, text })),
		api: API,
		provider: "test-provider",
		model: "test-model",
		timestamp: 1,
		stopReason: "stop",
		usage: usage(),
	};
}

function assistantError(errorMessage: string, errorStatus?: number, errorId?: number): AssistantMessage {
	return { ...assistant(), stopReason: "error", errorMessage, errorStatus, errorId };
}

function authError(): Error & { status: number } {
	return Object.assign(new Error("401 authentication_error"), { status: 401 });
}

function usageLimitError(): Error & { status: number } {
	return Object.assign(new Error("You have hit your ChatGPT usage limit (pro plan). Try again in ~158 min."), {
		status: 429,
	});
}

function model(): Model<Api> {
	return {
		id: "test-model",
		name: "Test Model",
		api: API,
		provider: "test-provider",
		contextWindow: 1000,
		maxTokens: 100,
	} as Model<Api>;
}

const context: Context = {
	systemPrompt: [],
	messages: [{ role: "user", content: "hello", timestamp: 1 }],
};

/** Records the static key each inner attempt actually received. */
function pushKey(keys: unknown[], options?: SimpleStreamOptions): void {
	keys.push(options?.apiKey);
}

function ok(stream: AssistantMessageEventStream): void {
	const message = assistant(["ok"]);
	stream.push({ type: "start", partial: message });
	stream.push({ type: "done", reason: "stop", message });
}

describe("streamSimple resolver auth retry", () => {
	afterEach(() => {
		unregisterCustomApis(SOURCE_ID);
	});

	it("surfaces an exact Anthropic model 404 after text without replaying partial output", async () => {
		const keys: unknown[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		const requestedModel = { ...model(), provider: "anthropic", id: "claude-mythos-5-2" };
		const failure = {
			...assistantError(
				`404 ${JSON.stringify({
					type: "error",
					error: { type: "not_found_error", message: `model: ${requestedModel.id}` },
				})}`,
				404,
			),
			provider: requestedModel.provider,
			model: requestedModel.id,
			content: [{ type: "text" as const, text: "partial" }],
		};
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: assistant() });
					stream.push({
						type: "text_delta",
						contentIndex: 0,
						delta: "partial",
						partial: { ...failure, stopReason: "stop" },
					});
					stream.push({ type: "error", reason: "error", error: failure });
				});
				return stream;
			},
			SOURCE_ID,
		);
		const stream = streamSimple(requestedModel, context, {
			apiKey: ctx => {
				contexts.push(ctx);
				return ctx.error === undefined ? "denied-key" : "sibling-key";
			},
		});
		const deltas: string[] = [];
		for await (const event of stream) {
			if (event.type === "text_delta") deltas.push(event.delta);
		}
		expect(await stream.result()).toEqual(failure);
		expect(deltas).toEqual(["partial"]);
		expect(keys).toEqual(["denied-key"]);
		expect(contexts.map(ctx => ctx.error)).toEqual([undefined]);
	});

	it("retries with a refreshed key when a 401 is thrown before the first event", async () => {
		const keys: unknown[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => (keys.length === 1 ? stream.fail(authError()) : ok(stream)));
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				contexts.push(ctx);
				return ctx.error === undefined ? "old-key" : "refresh-key";
			},
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(keys).toEqual(["old-key", "refresh-key"]);
		expect(keys.every(key => typeof key === "string")).toBe(true);
		expect(contexts[1]?.previousKey).toBe("old-key");
		expect((contexts[1]!.error as { status?: number }).status).toBe(401);
	});

	it("retains the preflight credential identity after refreshing a 401", async () => {
		const attempted: Array<{ key: string | undefined; credentialId: number | undefined }> = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				attempted.push({
					key: typeof options?.apiKey === "string" ? options.apiKey : undefined,
					credentialId: options?.credentialId,
				});
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => (options?.apiKey === "first" ? stream.fail(authError()) : ok(stream)));
				return stream;
			},
			SOURCE_ID,
		);
		const resolver = (ctx: ApiKeyResolveContext) =>
			({ apiKey: ctx.error ? "renewed" : "first", credentialId: 1 });
		let preflight: ApiKeyResolution;
		await resolveApiKeyOnce(resolver, undefined, resolved => {
			preflight = resolved;
		});
		const stream = streamSimple(model(), context, { apiKey: seedApiKeyResolver(preflight, resolver) });
		let doneCredentialId: number | undefined;
		for await (const event of stream) {
			if (event.type === "done") doneCredentialId = event.message.credentialId;
		}
		expect(attempted).toEqual([
			{ key: "first", credentialId: 1 },
			{ key: "renewed", credentialId: 1 },
		]);
		expect(doneCredentialId).toBe(1);
		expect((await stream.result()).credentialId).toBe(1);
	});

	it("replays exactly once after a provider requests token refresh, then succeeds", async () => {
		const keys: unknown[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		let providerCalls = 0;
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				providerCalls += 1;
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() =>
					providerCalls === 1
						? stream.fail(
								new OAuthError("OAuth token expired before request", {
									kind: "token-refresh",
									provider: "google-antigravity",
								}),
							)
						: ok(stream),
				);
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				contexts.push(ctx);
				return ctx.error === undefined ? "expired-key" : "fresh-key";
			},
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(providerCalls).toBe(2);
		expect(keys).toEqual(["expired-key", "fresh-key"]);
		expect(contexts).toHaveLength(2);
		expect(contexts[1]?.error).toBeInstanceOf(OAuthError);
	});

	it("propagates a second token-refresh request without rotating to a third key", async () => {
		const keys: unknown[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		const firstError = new OAuthError("First token expired before request", {
			kind: "token-refresh",
			provider: "google-antigravity",
		});
		const secondError = new OAuthError("Refreshed token also expired before request", {
			kind: "token-refresh",
			provider: "google-antigravity",
		});
		let providerCalls = 0;
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				providerCalls += 1;
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => stream.fail(providerCalls === 1 ? firstError : secondError));
				return stream;
			},
			SOURCE_ID,
		);

		const offeredKeys = ["expired-key", "fresh-key", "third-key"];
		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				const key = offeredKeys[contexts.length];
				contexts.push(ctx);
				return key;
			},
		});
		await expect(
			(async () => {
				for await (const _event of stream) {
					// drain
				}
			})(),
		).rejects.toBe(secondError);

		expect(providerCalls).toBe(2);
		expect(keys).toEqual(["expired-key", "fresh-key"]);
		expect(contexts).toHaveLength(2);
	});

	it("propagates typed OAuth configuration errors without resolving a retry key", async () => {
		const keys: unknown[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		const configurationError = new OAuthError("OAuth provider is misconfigured", {
			kind: "configuration",
			provider: "google-antigravity",
		});
		let providerCalls = 0;
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				providerCalls += 1;
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => stream.fail(configurationError));
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				contexts.push(ctx);
				return ctx.error === undefined ? "initial-key" : "unexpected-retry-key";
			},
		});
		await expect(
			(async () => {
				for await (const _event of stream) {
					// drain
				}
			})(),
		).rejects.toBe(configurationError);

		expect(providerCalls).toBe(1);
		expect(keys).toEqual(["initial-key"]);
		expect(contexts).toHaveLength(1);
	});

	it("surfaces a 403 concurrency cap for transient backoff without rotating credentials", async () => {
		const keys: unknown[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		const concurrencyCap = Object.assign(new Error("concurrent requests limit reached"), { status: 403 });
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => stream.fail(concurrencyCap));
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				contexts.push(ctx);
				return ctx.error === undefined ? "old-key" : "refresh-key";
			},
		});
		await expect(
			(async () => {
				for await (const _event of stream) {
					// drain
				}
			})(),
		).rejects.toBe(concurrencyCap);

		expect(keys).toEqual(["old-key"]);
		expect(contexts.map(ctx => ctx.error)).toEqual([undefined]);
	});

	it("buffers the start event and retries on a 401 error event before content", async () => {
		const keys: unknown[] = [];
		const eventTypes: string[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					if (keys.length === 1) {
						stream.push({ type: "start", partial: assistant() });
						stream.push({
							type: "error",
							reason: "error",
							error: assistantError(
								'Error: 401\n{"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"}}',
							),
						});
						return;
					}
					ok(stream);
				});
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => (ctx.error === undefined ? "old-key" : "new-key"),
		});
		for await (const event of stream) {
			eventTypes.push(event.type);
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(keys).toEqual(["old-key", "new-key"]);
		// The failed attempt's buffered start must not leak — the user sees a
		// single start from the successful attempt, then its healed content.
		expect(eventTypes).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
	});

	it("retries on a 401 carried only via errorStatus", async () => {
		const keys: unknown[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					if (keys.length === 1) {
						stream.push({ type: "start", partial: assistant() });
						stream.push({
							type: "error",
							reason: "error",
							error: assistantError(
								'{"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"}}',
								401,
							),
						});
						return;
					}
					ok(stream);
				});
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => (ctx.error === undefined ? "old-key" : "new-key"),
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(keys).toEqual(["old-key", "new-key"]);
	});

	it("retries when Codex reports an invalidated OAuth token without an HTTP status", async () => {
		const keys: unknown[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					if (keys.length === 1) {
						stream.push({ type: "start", partial: assistant() });
						stream.push({
							type: "error",
							reason: "error",
							error: assistantError("Encountered invalidated oauth token for user, failing request"),
						});
						return;
					}
					ok(stream);
				});
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => (ctx.error === undefined ? "invalidated-key" : "healthy-key"),
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).content).toEqual([{ type: "text", text: "ok" }]);
		expect(keys).toEqual(["invalidated-key", "healthy-key"]);
	});

	it("does not retry after replay-unsafe content has been emitted", async () => {
		let retryResolves = 0;
		const failure = authError();
		registerCustomApi(
			API,
			() => {
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: assistant() });
					stream.push({ type: "text_start", contentIndex: 0, partial: assistant([""]) });
					stream.push({
						type: "text_delta",
						contentIndex: 0,
						delta: "partial",
						partial: assistant(["partial"]),
					});
					stream.fail(failure);
				});
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				if (ctx.error !== undefined) retryResolves += 1;
				return ctx.error === undefined ? "old-key" : "new-key";
			},
		});

		let caught: unknown;
		try {
			for await (const _event of stream) {
				// drain
			}
		} catch (error) {
			caught = error;
		}

		expect(caught).toBe(failure);
		// The resolver is never asked for a retry key once a replay-unsafe event shipped.
		expect(retryResolves).toBe(0);
	});

	it("surfaces a machine-code-only usage error before content without refreshing", async () => {
		const keys: unknown[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		const errorId = classify(new ProviderHttpError("Generic provider failure", 429, { code: "insufficient_quota" }));
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					if (keys.length === 1) {
						stream.push({ type: "start", partial: assistant() });
						stream.push({
							type: "error",
							reason: "error",
							error: assistantError("Generic provider failure", 429, errorId),
						});
						return;
					}
					ok(stream);
				});
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => {
				contexts.push(ctx);
				return ctx.error === undefined ? "old-key" : "new-key";
			},
		});
		for await (const _event of stream) {
			// drain
		}

		expect((await stream.result()).errorId).toBe(errorId);
		expect(keys).toEqual(["old-key"]);
		expect(contexts.map(ctx => ctx.error)).toEqual([undefined]);
	});

	it("preserves quota and billing-cap errors for the fallback layer", async () => {
		const payloads: Array<{ message: string; status?: number }> = [
			{ message: "429", status: 429 },
			{ message: '{"error":{"code":"insufficient_quota","message":"quota exhausted"}}' },
			{ message: '{"error":{"code":"usage_limit_exceeded","message":"usage limit exceeded"}}' },
			{ message: '{"error":{"code":"usage_limit_reached","message":"usage limit reached"}}' },
			{ message: "Upstream request failed: Insufficient account funds", status: 402 },
			{
				message: "422 Budget has been exceeded! Key=analytics-team Current cost: 0.06, Max budget: 0.05",
				status: 422,
			},
		];
		let activePayload = payloads[0]!;
		let keys: unknown[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: assistant() });
					stream.push({
						type: "error",
						reason: "error",
						error: assistantError(activePayload.message, activePayload.status),
					});
				});
				return stream;
			},
			SOURCE_ID,
		);

		for (const payload of payloads) {
			activePayload = payload;
			keys = [];
			const eventTypes: string[] = [];
			const retryContexts: ApiKeyResolveContext[] = [];
			const stream = streamSimple(model(), context, {
				apiKey: async ctx => {
					if (ctx.error !== undefined) retryContexts.push(ctx);
					return ctx.error === undefined ? "credential-A" : "credential-B";
				},
			});
			for await (const event of stream) {
				eventTypes.push(event.type);
			}

			expect((await stream.result()).errorMessage).toBe(payload.message);
			expect(keys).toEqual(["credential-A"]);
			expect(eventTypes).toEqual(["start", "error"]);
			expect(retryContexts).toEqual([]);
		}
	});

	it("does not rotate or refresh on informative transient 429 bodies", async () => {
		const transient429Bodies = [
			"Cloud Code Assist API error (429): Too many requests",
			"Please retry in 5s",
			"Service overloaded 529",
		];
		let active = transient429Bodies[0]!;
		const keys: unknown[] = [];
		const retryResolves: ApiKeyResolveContext[] = [];
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: assistant() });
					stream.push({
						type: "error",
						reason: "error",
						error: assistantError(active, 429),
					});
				});
				return stream;
			},
			SOURCE_ID,
		);

		for (const body of transient429Bodies) {
			active = body;
			keys.length = 0;
			retryResolves.length = 0;
			const eventTypes: string[] = [];
			const stream = streamSimple(model(), context, {
				apiKey: async ctx => {
					if (ctx.error !== undefined) retryResolves.push(ctx);
					return ctx.error === undefined ? "credential-A" : "credential-B";
				},
			});

			for await (const event of stream) {
				eventTypes.push(event.type);
			}
			const result = await stream.result();

			// The provider's own retry/backoff layer owns these — the auth
			// retry loop must NOT capture, refresh, or burn a sibling.
			expect(retryResolves).toEqual([]);
			expect(keys).toEqual(["credential-A"]);
			expect(eventTypes).toEqual(["start", "error"]);
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain(body);
		}
	});

	it("surfaces a thrown quota error without asking for another credential", async () => {
		const keys: unknown[] = [];
		const original = usageLimitError();
		registerCustomApi(
			API,
			(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				pushKey(keys, options);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => stream.fail(original));
				return stream;
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, {
			apiKey: async ctx => (ctx.error === undefined ? "old-key" : "unexpected"),
		});

		let caught: unknown;
		try {
			for await (const _event of stream) {
				// drain
			}
		} catch (error) {
			caught = error;
		}

		expect(caught).toBe(original);
		expect(keys).toEqual(["old-key"]);
	});

	it("fails the stream when the initial resolve yields no key", async () => {
		let attempts = 0;
		registerCustomApi(
			API,
			() => {
				attempts += 1;
				return new AssistantMessageEventStream();
			},
			SOURCE_ID,
		);

		const stream = streamSimple(model(), context, { apiKey: async () => undefined });

		let caught: unknown;
		try {
			for await (const _event of stream) {
				// drain
			}
		} catch (error) {
			caught = error;
		}

		expect((caught as Error).message).toMatch(/No API key for provider/);
		expect(attempts).toBe(0);
	});
});
