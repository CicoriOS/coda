import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { WebSearchTool } from "@oh-my-pi/pi-coding-agent/web/search";

const SSE_RESPONSE =
	'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"Gemini answer"}]}}],"modelVersion":"gemini-2.5-flash"}}\n\n';
const DEVELOPER_SSE_RESPONSE =
	'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Developer answer"}]},"groundingMetadata":{"webSearchQueries":["latest Bun version"],"groundingChunks":[{"web":{"uri":"https://bun.sh","title":"Bun"}}],"groundingSupports":[{"segment":{"text":"Developer answer"},"groundingChunkIndices":[0]}]}}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":4,"totalTokenCount":7},"modelVersion":"gemini-2.5-flash"}\n\n';
describe("Gemini through web_search", () => {
	const cgsModel = "gemini-3.1-flash-lite";
	const cgsProvider = "cgs-antigravity";
	const cgsBaseUrl = "http://cgsconnect.invalid/cgs-antigravity";
	const cgsResponse = DEVELOPER_SSE_RESPONSE.replace(/^data: (.+)$/, 'data: {"response":$1}');
	let authStorage: AuthStorage;

	beforeEach(() => {
		authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		authStorage.close();
	});

	function toolSession(provider: string, model: string) {
		const selector = `${provider}/${model}`;
		const settings = Settings.isolated({ "retry.fallbackChains": { web: [`${cgsProvider}/${cgsModel}`] } });
		settings.setModelRole("web", selector);
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings, ignoreLocalModelConfig: true });
		const sessionManager = SessionManager.inMemory();
		const tool = new WebSearchTool({
			authStorage,
			modelRegistry,
			sessionManager,
			getSessionId: () => sessionManager.getSessionId(),
			settings,
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
		} satisfies ToolSession);
		return { tool, modelRegistry, sessionManager };
	}

	function registerCgs(modelRegistry: ModelRegistry) {
		modelRegistry.registerProvider(cgsProvider, {
			api: "google-gemini-cli",
			baseUrl: cgsBaseUrl,
			apiKey: JSON.stringify({ token: "fixture-cgs", projectId: "fixture-project" }),
			headers: { "x-fixture-route": "tenant", "user-agent": "fixture-antigravity" },
			models: [{ id: cgsModel, name: cgsModel, contextWindow: 1_000_000, maxTokens: 8192,
				input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		});
	}

	it("routes the configured CGS model through global fetch and journals grounded search usage", async () => {
		const { tool, modelRegistry, sessionManager } = toolSession(cgsProvider, cgsModel);
		registerCgs(modelRegistry);
		const oauth = vi.spyOn(authStorage.oauth, "access");
		const transport = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(cgsResponse));

		const result = await tool.execute("search-call", {
			query: "Bun releases",
			google_search: { dynamicRetrievalConfig: { mode: "MODE_DYNAMIC" } },
			code_execution: {},
			url_context: {},
		});

		expect(oauth).not.toHaveBeenCalled();
		expect(transport).toHaveBeenCalledTimes(1);
		const [url, init] = transport.mock.calls[0]!;
		expect(String(url)).toBe(`${cgsBaseUrl}/v1internal:streamGenerateContent?alt=sse`);
		expect(Object.fromEntries(new Headers(init?.headers))).toMatchObject({
			authorization: "Bearer fixture-cgs",
			"accept-encoding": "gzip",
			"user-agent": "fixture-antigravity",
			"x-fixture-route": "tenant",
		});
		expect(JSON.parse(init?.body as string)).toMatchObject({
			project: "fixture-project",
			model: cgsModel,
			userAgent: "antigravity",
			request: {
				systemInstruction: { role: "user" },
				tools: [
					{ googleSearch: { dynamicRetrievalConfig: { mode: "MODE_DYNAMIC" } } },
					{ codeExecution: {} },
					{ urlContext: {} },
				],
			},
		});
		expect(result.details?.error).toBeUndefined();
		expect(result.details?.response).toMatchObject({
			provider: "gemini",
			sources: [{ title: "Bun", url: "https://bun.sh" }],
			citations: [{ title: "Bun", url: "https://bun.sh", citedText: "Developer answer" }],
			searchQueries: ["latest Bun version"],
			usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7, searchRequests: 1 },
		});
		expect(sessionManager.getEntries().filter(entry => entry.type === "model_usage")).toMatchObject([
			{ purpose: "web-search", provider: cgsProvider, usage: { input: 3, output: 4, server: { webSearch: 1 } } },
		]);
	});

	it("does not fall back to a registered channel for a local web role, even with a configured key", async () => {
		const { tool, modelRegistry } = toolSession("google", "gemini-2.5-flash");
		registerCgs(modelRegistry);
		authStorage.keys.setRuntime("google", "local-test-key");
		const transport = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected HTTP request"));
		const result = await tool.execute("missing-call", { query: "Bun releases" });
		expect(result.details?.response.provider).toBe("none");
		expect(transport).not.toHaveBeenCalled();
	});

	it("removes out-of-scope answers and citations without losing billed usage", async () => {
		const { tool, modelRegistry, sessionManager } = toolSession(cgsProvider, cgsModel);
		registerCgs(modelRegistry);
		const transport = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(cgsResponse));
		const result = await tool.execute("scope", { query: "Bun site:example.org" });
		expect(result.details?.response).toEqual({ provider: "gemini", sources: [] });
		expect(result.details?.error).toBeUndefined();
		expect(transport).toHaveBeenCalledTimes(1);
		expect(sessionManager.getEntries().filter(entry => entry.type === "model_usage")).toMatchObject([
			{ purpose: "web-search", provider: cgsProvider, usage: { input: 3, output: 4 } },
		]);
	});

	it("surfaces cancellation without retry or fallback", async () => {
		const { tool, modelRegistry } = toolSession(cgsProvider, cgsModel);
		registerCgs(modelRegistry);
		const requested = Promise.withResolvers<AbortSignal>();
		const transport = vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign((_url: string | URL | Request, init?: RequestInit) => {
			const signal = init?.signal;
			if (!signal) throw new Error("missing request signal");
			requested.resolve(signal);
			const { promise, reject } = Promise.withResolvers<Response>();
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			return promise;
		}, { preconnect: fetch.preconnect }));
		const controller = new AbortController();
		const pending = tool.execute("cancelled-call", { query: "Bun releases" }, controller.signal);
		const signal = await Promise.race([
			requested.promise,
			pending.then(() => {
				throw new Error("search did not start a request");
			}),
		]);
		controller.abort();
		await expect(pending).rejects.toBeInstanceOf(ToolAbortError);
		expect(signal.aborted).toBe(true);
		expect(transport).toHaveBeenCalledTimes(1);
	});

	it("rejects a Gemini text-only answer as a search without sources", async () => {
		const { tool, modelRegistry } = toolSession(cgsProvider, cgsModel);
		registerCgs(modelRegistry);
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(SSE_RESPONSE));
		const result = await tool.execute("ungrounded-call", { query: "Bun releases" });
		expect(result.details?.failures).toMatchObject([{ provider: "gemini", status: 204 }]);
		expect(result.details?.error).toContain("returned no sources");
	});
});
