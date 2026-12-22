import { describe, expect, it } from "bun:test";
import type {
	Api,
	ApiKeyResolver,
	AssistantMessage,
	AssistantMessageEvent,
	Model,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getFixtureModel } from "../../catalog/test/model-fixtures";
import { type BenchSummary, runBenchCommand } from "@oh-my-pi/pi-coding-agent/cli/bench-cli";
import { type BenchModelRegistry, resolveBenchTargets } from "@oh-my-pi/pi-coding-agent/cli/bench-runtime";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

function fakeModel(provider: string, id: string): Model<Api> {
	return buildModel({
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		maxTokens: 4096,
		contextWindow: 128_000,
	});
}

function fakeStream(): AssistantMessageEventStream {
	const message = {
		role: "assistant",
		content: [],
		stopReason: "stop",
		usage: { input: 5, output: 20 },
		duration: 120,
		ttft: 30,
	} as unknown as AssistantMessage;
	const events = [
		{ type: "text_delta", delta: "hi" },
		{ type: "done", message },
	] as unknown as AssistantMessageEvent[];
	const iterator = (async function* () {
		for (const event of events) yield event;
	})();
	return Object.assign(iterator, { result: async () => message }) as unknown as AssistantMessageEventStream;
}

function emptyStream(): AssistantMessageEventStream {
	const message = {
		role: "assistant",
		content: [],
		stopReason: "stop",
		usage: { input: 5, output: 0 },
		duration: 120,
	} as unknown as AssistantMessage;
	const events = [{ type: "done", message }] as unknown as AssistantMessageEvent[];
	const iterator = (async function* () {
		for (const event of events) yield event;
	})();
	return Object.assign(iterator, { result: async () => message }) as unknown as AssistantMessageEventStream;
}

interface FakeRegistryOptions {
	models: Model<Api>[];
	authedProviders: string[];
}

function fakeRegistry(opts: FakeRegistryOptions): BenchModelRegistry {
	const authed = new Set(opts.authedProviders);
	return {
		getAll: () => opts.models,
		getAvailable: () => opts.models.filter(model => authed.has(model.provider)),
		hasConfiguredAuth: model => authed.has(model.provider),
		getApiKey: async model => (authed.has(model.provider) ? "sk-test" : undefined),
		resolver: () => (() => Promise.resolve("sk-test")) as unknown as ApiKeyResolver,
	};
}

async function runBench(
	selector: string,
	registry: BenchModelRegistry,
	streamFactory: () => AssistantMessageEventStream = fakeStream,
	settings?: Settings,
) {
	const stderr: string[] = [];
	const summary = await runBenchCommand(
		{ models: [selector], flags: { runs: 1, maxTokens: 64, json: false } },
		{
			createRuntime: async () => ({ modelRegistry: registry, settings, close: () => {} }),
			randomSessionId: () => "sess-1",
			writeStdout: () => {},
			writeStderr: text => stderr.push(text),
			setExitCode: () => {},
			streamSimple: () => streamFactory(),
			now: () => 0,
			stdoutIsTTY: false,
		},
	);
	return { summary, stderr: stderr.join("") };
}
it("reports missing benchmark models without probing for new providers", () => {
	const registry = {
		...fakeRegistry({ models: [], authedProviders: [] }),
		getDiscoverableProviders: () => ["local"],
		refresh: () => { throw new Error("Unexpected provider discovery"); },
	};
	expect(() => resolveBenchTargets(["missing-a", "missing-b"], registry, undefined, () => {})).toThrow(
		/missing-a[\s\S]*missing-b/,
	);
});

describe("bench credential-aware provider selection", () => {
	it("redirects an ambiguous shared-id selector to an authenticated provider", async () => {
		// Built-in provider priority makes the unauthenticated `groq` win the default resolution.
		const registry = fakeRegistry({
			models: [fakeModel("groq", "openai/gpt-oss-20b"), fakeModel("openrouter", "openai/gpt-oss-20b")],
			authedProviders: ["openrouter"],
		});

		const { summary, stderr } = await runBench("openai/gpt-oss-20b", registry);

		expect(summary.models[0].model).toBe("openrouter/openai/gpt-oss-20b");
		expect(summary.failures).toBe(0);
		expect(stderr).toContain('no credentials for "groq"');
		expect(stderr).toContain("openrouter/openai/gpt-oss-20b");
	});

	it("does not redirect across providers whose local ids differ", async () => {
		// Bare `gpt-oss-20b` resolves to fireworks (unauthed) by flat-id match.
		// The authenticated openrouter entry has a different local id, so it is
		// not considered an equivalent fallback.
		const registry = fakeRegistry({
			models: [fakeModel("fireworks", "gpt-oss-20b"), fakeModel("openrouter", "openai/gpt-oss-20b")],
			authedProviders: ["openrouter"],
		});

		const { summary } = await runBench("gpt-oss-20b", registry);

		expect(summary.models[0].model).toBe("fireworks/gpt-oss-20b");
		expect(summary.failures).toBe(1);
		expect(summary.models[0].results[0]).toMatchObject({ ok: false });
	});

	it("honors an explicitly pinned provider even without credentials", async () => {
		const registry = fakeRegistry({
			models: [fakeModel("groq", "openai/gpt-oss-20b"), fakeModel("openrouter", "openai/gpt-oss-20b")],
			authedProviders: ["openrouter"],
		});

		const { summary, stderr } = await runBench("groq/openai/gpt-oss-20b", registry);

		// Pinned selector is authoritative: no redirect, surfaces the no-credentials failure.
		expect(summary.models[0].model).toBe("groq/openai/gpt-oss-20b");
		expect(summary.failures).toBe(1);
		expect(summary.models[0].results[0]).toMatchObject({ ok: false });
		expect(stderr).not.toContain("benchmarking");
	});
});

describe("bench configured role selection", () => {
	it("resolves configured bare role names", async () => {
		const model = fakeModel("acme", "bench-model");
		const registry = fakeRegistry({ models: [model], authedProviders: ["acme"] });
		const settings = Settings.isolated({ modelRoles: { task: "acme/bench-model" } });

		const { summary } = await runBench("task", registry, fakeStream, settings);

		expect(summary.models[0].model).toBe("acme/bench-model");
		expect(summary.failures).toBe(0);
	});

	it("honors provider-pinned configured role targets", async () => {
		const registry = fakeRegistry({
			models: [fakeModel("groq", "openai/gpt-oss-20b"), fakeModel("openrouter", "openai/gpt-oss-20b")],
			authedProviders: ["openrouter"],
		});
		const settings = Settings.isolated({
			modelRoles: { task: "groq/openai/gpt-oss-20b" },
		});

		const { summary, stderr } = await runBench("task", registry, fakeStream, settings);

		expect(summary.models[0].model).toBe("groq/openai/gpt-oss-20b");
		expect(summary.failures).toBe(1);
		expect(summary.models[0].results[0]).toMatchObject({ ok: false });
		expect(stderr).not.toContain("benchmarking");
	});
});

describe("bench empty-output guard", () => {
	it("reports a run with no streamed content and no tokens as a failure", async () => {
		const registry = fakeRegistry({ models: [fakeModel("acme", "model-x")], authedProviders: ["acme"] });

		const { summary } = await runBench("acme/model-x", registry, emptyStream);

		expect(summary.failures).toBe(1);
		const run = summary.models[0].results[0];
		expect(run.ok).toBe(false);
		if (!run.ok) expect(run.error).toContain("no output");
		expect(summary.models[0].stats).toBeNull();
	});
});

function settingsStub(serviceTier: string | undefined): Settings | undefined {
	if (serviceTier === undefined) return undefined;
	return Settings.isolated({ "tier.openai": serviceTier, "tier.anthropic": "none", "tier.google": "none" });
}

async function captureServiceTier(opts: {
	flag?: string;
	setting?: string;
}): Promise<{ wire: SimpleStreamOptions["serviceTier"]; summary: BenchSummary["serviceTierByFamily"] }> {
	const registry = fakeRegistry({ models: [fakeModel("openai-codex", "gpt-5.5")], authedProviders: ["openai-codex"] });
	let captured: SimpleStreamOptions | undefined;
	const summary = await runBenchCommand(
		{
			models: ["openai-codex/gpt-5.5"],
			flags: { runs: 1, maxTokens: 64, json: true, serviceTier: opts.flag },
		},
		{
			createRuntime: async () => ({
				modelRegistry: registry,
				settings: settingsStub(opts.setting),
				close: () => {},
			}),
			randomSessionId: () => "sess-1",
			writeStdout: () => {},
			writeStderr: () => {},
			setExitCode: () => {},
			streamSimple: (_model, _context, options) => {
				captured = options;
				return fakeStream();
			},
			now: () => 0,
			stdoutIsTTY: false,
		},
	);
	return { wire: captured?.serviceTier, summary: summary.serviceTierByFamily };
}

describe("bench Codex provider state", () => {
	it("closes request-owned Codex state after each run", async () => {
		const model = { ...fakeModel("openai-codex", "gpt-5.5"), api: "openai-codex-responses" } as Model;
		const registry = fakeRegistry({ models: [model], authedProviders: ["openai-codex"] });
		const captured: SimpleStreamOptions[] = [];
		let closed = 0;
		const summary = await runBenchCommand(
			{ models: ["openai-codex/gpt-5.5"], flags: { runs: 2, maxTokens: 64, json: true } },
			{
				createRuntime: async () => ({ modelRegistry: registry }),
				randomSessionId: () => "sess-1",
				writeStdout: () => {},
				writeStderr: () => {},
				setExitCode: () => {},
				streamSimple: (_model, _context, options) => {
					if (!options?.providerSessionState) throw new Error("Missing request-owned provider state");
					captured.push(options);
					options.providerSessionState.set("codex-test", { close: () => closed++ });
					return fakeStream();
				},
				now: () => 0,
				stdoutIsTTY: false,
			},
		);
		expect(summary.failures).toBe(0);
		expect(captured).toHaveLength(2);
		expect(captured[0]?.providerSessionState).not.toBe(captured[1]?.providerSessionState);
		expect(captured.every(options => options.providerSessionState?.size === 0)).toBe(true);
		expect(closed).toBe(2);
	});
});

describe("bench Responses transport", () => {
	it.each([false, true])(
		"honors model WebSocket preference %s before falling back on an HTTP-only gateway",
		async enabled => {
			let posts = 0;
			let upgrades = 0;
			const item = {
				type: "message",
				id: "msg_bench",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "OK" }],
			};
			const sse = [
				{ type: "response.created", response: { id: "resp_bench" } },
				{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
				{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "OK" },
				{ type: "response.output_item.done", output_index: 0, item },
				{
					type: "response.completed",
					response: {
						id: "resp_bench",
						status: "completed",
						usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
					},
				},
			]
				.map(event => `data: ${JSON.stringify(event)}\n\n`)
				.join("");
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					if (request.headers.get("upgrade")) {
						upgrades++;
						return new Response("HTTP only", { status: 426 });
					}
					if (request.method !== "POST") return new Response("Unexpected request", { status: 404 });
					posts++;
					return new Response(sse, { headers: { "content-type": "text/event-stream" } });
				},
			});
			try {
				const model = buildModel({
					provider: "cgs-codex",
					id: "gpt-5.4",
					name: "Codex gateway",
					api: "openai-codex-responses",
					baseUrl: `http://127.0.0.1:${server.port}/v1`,
					preferWebsockets: enabled,
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 8192,
					maxTokens: 64,
				});
				const registry = fakeRegistry({ models: [model], authedProviders: ["cgs-codex"] });
				const summary = await runBenchCommand(
					{ models: ["cgs-codex/gpt-5.4"], flags: { runs: 1, maxTokens: 8, json: true } },
					{
						createRuntime: async () => ({ modelRegistry: registry }),
						writeStdout: () => {},
						writeStderr: () => {},
						setExitCode: () => {},
						stdoutIsTTY: false,
					},
				);
				expect(summary.failures).toBe(0);
				expect(summary.models[0]?.stats?.outputTokens).toBe(2);
				expect(posts).toBe(1);
				expect(upgrades).toBe(enabled ? 1 : 0);
			} finally {
				await server.stop(true);
			}
		},
	);

	it("does not report a WebSocket handshake as per-generation response-cache evidence", async () => {
		const model = fakeModel("cgs-openai", "test-model");
		const registry = fakeRegistry({ models: [model], authedProviders: [model.provider] });
		const summary = await runBenchCommand(
			{ models: ["cgs-openai/test-model"], flags: { cache: true, json: true } },
			{
				createRuntime: async () => ({ modelRegistry: registry }),
				streamSimple: (_model, _context, options) => {
					void options?.onResponse?.({
						status: 101,
						requestId: "handshake-not-generation",
						headers: { "cf-aig-cache-status": "HIT" },
						metadata: { transport: "websocket" },
					});
					return fakeStream();
				},
				writeStdout: () => {},
				writeStderr: () => {},
				setExitCode: () => {},
				stdoutIsTTY: false,
			},
		);
		expect(summary.failures).toBe(0);
		expect(summary.models[0]?.stats?.outputTokens).toBe(20);
		const pair = summary.models[0]?.cachePairs?.[0];
		expect(pair?.cold.result).toMatchObject({ ok: true, transport: "websocket" });
		expect(pair?.warm.result).toMatchObject({ ok: true, transport: "websocket" });
		expect(pair?.cold.requestIdObserved).toBe(false);
		expect(pair?.cold.observations).not.toContain("response_cache_hit_observed");
	});
});

describe("bench service tier", () => {
	it("rejects a priority run that fell back to standard speed", async () => {
		const model = getFixtureModel("anthropic", "claude-opus-4-5");
		if (!model) throw new Error("Missing Anthropic model");
		const registry = fakeRegistry({ models: [model], authedProviders: ["anthropic"] });
		const summary = await runBenchCommand(
			{ models: ["anthropic/claude-opus-4-5"], flags: { runs: 1, serviceTier: "priority", json: true } },
			{
				createRuntime: async () => ({ modelRegistry: registry }),
				writeStdout: () => {},
				writeStderr: () => {},
				setExitCode: () => {},
				streamSimple: () => {
					const stream = new AssistantMessageEventStream();
					void (async () => {
						try {
							for await (const event of fakeStream()) {
								if (event.type === "done") event.message.disabledFeatures = ["priority"];
								stream.push(event);
							}
						} catch (error) {
							stream.fail(error);
						}
					})();
					return stream;
				},
			},
		);
		expect(summary.failures).toBe(1);
		expect(summary.models[0]?.results[0]).toMatchObject({ ok: false, error: expect.stringContaining("fell back") });
	});

	it("sends the configured serviceTier setting when no flag is passed", async () => {
		const { wire, summary } = await captureServiceTier({ setting: "flex" });
		expect(wire).toBe("flex");
		expect(summary).toEqual({ openai: "flex" });
	});

	it("lets an explicit --service-tier override the configured setting", async () => {
		const { wire, summary } = await captureServiceTier({ flag: "priority", setting: "flex" });
		expect(wire).toBe("priority");
		expect(summary).toEqual({ openai: "priority", anthropic: "priority", google: "priority" });
	});

	it("omits service_tier when the setting is none and no flag is passed", async () => {
		const { wire, summary } = await captureServiceTier({ setting: "none" });
		expect(wire).toBeUndefined();
		expect(summary).toEqual({});
	});

	it("omits service_tier when neither flag nor settings are present", async () => {
		const { wire, summary } = await captureServiceTier({});
		expect(wire).toBeUndefined();
		expect(summary).toEqual({});
	});
});
