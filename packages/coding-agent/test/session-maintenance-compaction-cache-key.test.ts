import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { normalizeOpenAIPromptCacheKey } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as catalog from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { assistantMsg, userMsg } from "./utilities";

// Codex keeps the normalized conversation header independent of the normalized body cache key.
/** Raw SDK session id over the 64-char cache-key wire limit (normalizes to pc_…). */
const CHILD_SESSION_ID = `ses_${"0123456789abcdef".repeat(6)}`;
/** Task-family affinity key persisted in the session header; also over the 64-char wire limit. */
const FAMILY_CACHE_KEY = `ses_${"fedcba9876543210".repeat(4)}`;

interface CapturedCompactionRequest {
	url: string;
	sessionHeader: string | null;
	body: { prompt_cache_key?: string; input: Array<Record<string, unknown>> };
}

function sseResponse(events: Array<Record<string, unknown>>): Response {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const event of events) {
				controller.enqueue(encoder.encode(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`));
			}
			controller.close();
		},
	});
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

describe("session-maintenance V2 compaction cache-key provenance", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession;
	let codexModel: Model;
	let compactionRequests: CapturedCompactionRequest[];

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-compaction-provenance-");
		codexModel = buildModel({
			id: "gpt-5", name: "GPT-5", provider: "cgs-codex", api: "openai-codex-responses",
			baseUrl: "https://compact.example", preferWebsockets: false, reasoning: true, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 400000, maxTokens: 128000,
			remoteCompaction: { enabled: true, v2StreamingEnabled: true },
		});
		const settings = Settings.isolated({
			"compaction.autoContinue": false,
			"compaction.keepRecentTokens": 1,
			"compaction.methodOrder": ["remote"],
			"contextPromotion.enabled": false,
		});
		const agent = new Agent({
			initialState: { model: codexModel, systemPrompt: ["Test"], tools: [], messages: [] },
		});

		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime(codexModel.provider, "test-token");
		modelRegistry = new ModelRegistry(authStorage);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			// Long raw SDK provider session id; no providerPromptCacheKey in the
			// session header, so agent.promptCacheKey stays undefined.
			providerSessionId: CHILD_SESSION_ID,
		});
		session.subscribe(() => {});
		for (const [userText, assistantText] of [
			["first question", "first answer"],
			["second question", "second answer"],
		] as const) {
			const user = userMsg(userText);
			const assistant = assistantMsg(assistantText);
			session.agent.appendMessage(user);
			session.sessionManager.appendMessage(user);
			session.agent.appendMessage(assistant);
			session.sessionManager.appendMessage(assistant);
		}
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([codexModel]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");

		compactionRequests = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				const url = String(input);
				const body = JSON.parse(String(init?.body ?? "{}")) as CapturedCompactionRequest["body"];
				if (body.input?.at(-1)?.type === "compaction_trigger") {
					compactionRequests.push({
						url,
						sessionHeader: new Headers(init?.headers).get("session-id"),
						body,
					});
					return sseResponse([
						{
							type: "response.output_item.done",
							output_index: 0,
							item: { type: "compaction", encrypted_content: "enc" },
						},
						{
							type: "response.completed",
							response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
						},
					]);
				}
				throw new Error(`Unexpected request during compaction provenance test: ${url}`);
			}),
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		if (session) {
			await session.dispose();
		}
		authStorage?.close();
		tempDir.removeSync();
	});

	function expectChildIdentity(): void {
		expect(session.agent.promptCacheKey).toBeUndefined();
		expect(compactionRequests).toHaveLength(1);
		const request = compactionRequests[0];
		if (!request) throw new Error("Expected a V2 compaction request");
		const normalized = normalizeOpenAIPromptCacheKey(CHILD_SESSION_ID);
		if (!normalized?.startsWith("pc_")) throw new Error("Expected the long session id to normalize to pc_…");
		expect(normalized).not.toBe(CHILD_SESSION_ID);
		expect(request.body.prompt_cache_key).toBe(normalized);
		expect(request.sessionHeader).toBe(normalized);
		expect(request.url.endsWith("/responses")).toBe(true);
	}

	it("keeps the normalized child session id on manual compaction V2 requests without an explicit cache key", async () => {
		const result = await session.compact();
		await session.waitForIdle();
		expect(result?.shortSummary).toBe("Remote compaction");
		expectChildIdentity();
	});

	/** Drive a threshold-crossing assistant turn so `runAutoCompaction` issues its V2 request. */
	async function triggerAutoCompaction(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") resolve();
		});
		const contextWindow = codexModel.contextWindow;
		if (!contextWindow) throw new Error("Expected current model context window");
		const assistant = {
			...assistantMsg("threshold reached"),
			api: codexModel.api,
			provider: codexModel.provider,
			model: codexModel.id,
			usage: {
				input: contextWindow,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: contextWindow + 1,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		session.agent.emitExternalEvent({ type: "message_end", message: assistant });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistant] });
		await promise;
		await session.waitForIdle();
	}

	it("keeps the normalized child session id on auto-compaction V2 requests without an explicit cache key", async () => {
		await triggerAutoCompaction();
		expectChildIdentity();
	});

	async function seedTaskFamilyAffinity(): Promise<string> {
		// Exercise an opted-in target without changing the default Codex policy.
		const resolve = catalog.resolveCatalogPolicy;
		const target = codexModel.remoteCompaction?.model ?? codexModel.id;
		vi.spyOn(catalog, "resolveCatalogPolicy").mockImplementation((model, route) => ({
			...resolve(model, route), sharedPromptCache: model.id === target,
		}));
		await session.sessionManager.setTaskPromptCacheKey(FAMILY_CACHE_KEY);
		expect(session.sessionManager.getHeader()?.taskPromptCacheKey).toBe(FAMILY_CACHE_KEY);
		expect(session.agent.promptCacheKey).toBeUndefined();
		const normalized = normalizeOpenAIPromptCacheKey(FAMILY_CACHE_KEY);
		if (normalized === undefined || !normalized.startsWith("pc_")) {
			throw new Error("Expected the family key to normalize to pc_…");
		}
		expect(normalized).not.toBe(CHILD_SESSION_ID);
		return normalized;
	}

	function expectFamilyKeyOnWire(familyKey: string): void {
		expect(session.agent.promptCacheKey).toBeUndefined();
		expect(compactionRequests).toHaveLength(1);
		const request = compactionRequests[0];
		if (!request) throw new Error("Expected a V2 compaction request");
		const childKey = normalizeOpenAIPromptCacheKey(CHILD_SESSION_ID);
		if (!childKey) throw new Error("Missing normalized child session id");
		expect(request.sessionHeader).toBe(childKey);
		expect(request.sessionHeader).not.toBe(familyKey);
		expect(request.body.prompt_cache_key).toBe(familyKey);
		expect(request.url.endsWith("/responses")).toBe(true);
	}

	it("passes the session-header Task family cache key into manual compaction", async () => {
		const familyKey = await seedTaskFamilyAffinity();
		const result = await session.compact();
		await session.waitForIdle();
		expect(result?.shortSummary).toBe("Remote compaction");
		expectFamilyKeyOnWire(familyKey);
	});

	it("passes the session-header Task family cache key into auto compaction", async () => {
		const familyKey = await seedTaskFamilyAffinity();
		await triggerAutoCompaction();
		expectFamilyKeyOnWire(familyKey);
	});

	it("gates the remote compaction key on the override target, not the unopted active model", async () => {
		codexModel.remoteCompaction = { enabled: true, v2StreamingEnabled: true, model: "gpt-5-compact" };
		const familyKey = await seedTaskFamilyAffinity();
		expect(session.getPromptCacheKeyForModel(codexModel)).toBeUndefined();
		const result = await session.compact();
		await session.waitForIdle();
		expect(result?.shortSummary).toBe("Remote compaction");
		expectFamilyKeyOnWire(familyKey);
	});
});
