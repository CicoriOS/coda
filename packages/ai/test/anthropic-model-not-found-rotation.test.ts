import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { deriveClaudeDeviceId } from "@oh-my-pi/pi-ai/providers/anthropic";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getInstallId } from "@oh-my-pi/pi-utils";
import { anthropicChunks, captureFetch, type CapturedRequest } from "./helpers/factory-droid";

const MODEL_ID = "claude-mythos-5-2";
const TOKENS = ["sk-ant-oat01-test-A", "sk-ant-oat01-test-B", "sk-ant-oat01-test-C"] as const;
const model = buildModel({
	id: MODEL_ID,
	name: MODEL_ID,
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "http://127.0.0.1:1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 64,
});

function modelNotFoundBody(modelId: unknown = MODEL_ID): string {
	return JSON.stringify({
		type: "error",
		error: { type: "not_found_error", message: `model: ${modelId}` },
		request_id: "req_test",
	});
}

function rejection(body: string, status = 404, headers?: Record<string, string>): Response {
	return new Response(body, { status, headers: { "Content-Type": "application/json", ...headers } });
}

describe("Anthropic model denials", () => {
	let dir: string;
	let store: SqliteAuthCredentialStore;
	let storage: AuthStorage;
	let requests: CapturedRequest[];
	let unexpectedRequests: string[];

	beforeEach(async () => {
		unexpectedRequests = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: string | URL | Request) => {
					const url = input instanceof Request ? input.url : String(input);
					unexpectedRequests.push(url);
					throw new Error(`Unexpected network or OAuth token request: ${url}`);
				},
				{ preconnect: fetch.preconnect },
			),
		);
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-anthropic-model-404-"));
		store = await SqliteAuthCredentialStore.open(path.join(dir, "auth.db"));
		storage = new AuthStorage(store, { usageProviderResolver: () => undefined });
		await storage.credentials.set(
			"anthropic",
			TOKENS.map((access, index) => ({
				type: "oauth" as const,
				access,
				refresh: `test-refresh-${index}`,
				expires: Date.now() + 3_600_000,
				accountId: `test-account-${index}`,
				orgId: `test-org-${index}`,
				email: `account-${index}@example.test`,
			})),
		);
		requests = [];
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		storage.close();
		await fs.rm(dir, { recursive: true, force: true });
		expect(unexpectedRequests).toEqual([]);
	});

	async function turn(
		respond: (request: CapturedRequest, index: number) => Response | undefined,
		sessionId = "model-404-session",
		signal?: AbortSignal,
	): Promise<AssistantMessage> {
		const success = captureFetch(requests, anthropicChunks("ok"));
		const fetch: FetchImpl = async (input, init) => {
			const response = await success(input, init);
			const request = requests.at(-1)!;
			expect(new URL(request.url).pathname).toBe("/v1/messages");
			expect(request.body.model).toBe(MODEL_ID);
			return respond(request, requests.length - 1) ?? response;
		};
		return streamSimple(
			model,
			{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
			{
				apiKey: storage.keys.resolver("anthropic", { sessionId, modelId: MODEL_ID }),
				sessionId,
				signal,
				fetch,
				// Anthropic already pins HTTP maxRetries to zero; cap any provider-level retry hint too.
				maxRetryDelayMs: 1,
			},
		).result();
	}

	function bearers(): string[] {
		return requests.map(request => request.headers.authorization);
	}

	function blocks(index: number): string[] {
		const row = store.listAuthCredentials("anthropic")[index]!;
		const rows = store.listCredentialBlocks([row.id]);
		expect(rows.every(block => block.providerKey === "anthropic:oauth")).toBe(true);
		return rows.map(block => block.blockScope).sort();
	}

	it.each([
		{ name: "requested model not found", status: 404, body: modelNotFoundBody() },
		{
			name: "thread-not-found 404",
			status: 404,
			body: JSON.stringify({
				type: "error",
				error: {
					type: "not_found_error",
					message: "thread not found",
					details: { error_code: "thread_not_found" },
				},
			}),
		},
		{ name: "another model's 404", status: 404, body: modelNotFoundBody("claude-opus-5-5") },
		{ name: "differently cased model 404", status: 404, body: modelNotFoundBody("CLAUDE-MYTHOS-5-2") },
		{ name: "plain-text Not Found", status: 404, body: "Not Found" },
		{ name: "model-not-found envelope with status 400", status: 400, body: modelNotFoundBody() },
	])("surfaces $name without retrying or blocking an account", async ({ status, body }) => {
		const result = await turn(() => rejection(body, status));
		expect(bearers()).toEqual([`Bearer ${TOKENS[0]}`]);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(status);
		expect(result.errorMessage?.startsWith(`${status} ${body}`)).toBe(true);
		for (let index = 0; index < TOKENS.length; index++) expect(blocks(index)).toEqual([]);
	});

	it("does not block or send a sibling request when the caller aborts the denied attempt", async () => {
		const controller = new AbortController();
		const result = await turn(
			() => {
				controller.abort();
				return rejection(modelNotFoundBody());
			},
			"aborted-model-404",
			controller.signal,
		);
		expect(result.stopReason).toBe("aborted");
		expect(bearers()).toEqual([`Bearer ${TOKENS[0]}`]);
		for (let index = 0; index < TOKENS.length; index++) expect(blocks(index)).toEqual([]);
	});
});

describe("Anthropic OAuth metadata identity", () => {
	const ACCOUNTS = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"] as const;
	let dir: string;
	let store: SqliteAuthCredentialStore;
	let storage: AuthStorage;
	let requests: CapturedRequest[];

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-anthropic-device-id-"));
		store = await SqliteAuthCredentialStore.open(path.join(dir, "auth.db"));
		storage = new AuthStorage(store, { usageProviderResolver: () => undefined });
		requests = [];
	});

	afterEach(async () => {
		storage.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	async function seed(index: number, accountId?: string): Promise<void> {
		await storage.credentials.set("anthropic", {
			type: "oauth",
			access: TOKENS[index]!,
			refresh: `test-refresh-${index}`,
			expires: Date.now() + 3_600_000,
			accountId,
		});
	}

	async function turn(
		sessionId: string,
		metadata?: Record<string, unknown>,
	): Promise<AssistantMessage> {
		const fetch = captureFetch(requests, anthropicChunks("ok"));
		return streamSimple(
			model,
			{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
			{
				apiKey: storage.keys.resolver("anthropic", { sessionId, modelId: MODEL_ID }),
				sessionId,
				fetch,
				metadata,
				maxRetryDelayMs: 1,
			},
		).result();
	}

	function rawUserId(request: CapturedRequest): string {
		const metadata = request.body.metadata;
		if (!metadata || typeof metadata !== "object" || !("user_id" in metadata)) {
			throw new Error("request carried no metadata.user_id");
		}
		const userId = metadata.user_id;
		if (typeof userId !== "string") throw new Error("metadata.user_id is not a string");
		return userId;
	}

	it("uses the current login for device_id and account_uuid after login replacement", async () => {
		const sessionId = "device-session";
		for (const [index, accountId] of ACCOUNTS.entries()) {
			await seed(index, accountId);
			expect((await turn(sessionId)).stopReason).toBe("stop");
			expect((await turn(sessionId)).stopReason).toBe("stop");
		}

		expect(requests.map(request => request.headers.authorization)).toEqual([
			`Bearer ${TOKENS[0]}`,
			`Bearer ${TOKENS[0]}`,
			`Bearer ${TOKENS[1]}`,
			`Bearer ${TOKENS[1]}`,
		]);
		const [a1, a2, b1, b2]: Record<string, string>[] = requests.map(request => JSON.parse(rawUserId(request)));
		expect(a1!.device_id).toBe(deriveClaudeDeviceId(getInstallId(), ACCOUNTS[0]));
		expect(b1!.device_id).toBe(deriveClaudeDeviceId(getInstallId(), ACCOUNTS[1]));
		expect(a1!.device_id).not.toBe(b1!.device_id);
		expect(a2!.device_id).toBe(a1!.device_id);
		expect(b2!.device_id).toBe(b1!.device_id);
		expect([a1, a2, b1, b2].map(userId => userId!.account_uuid)).toEqual([
			ACCOUNTS[0],
			ACCOUNTS[0],
			ACCOUNTS[1],
			ACCOUNTS[1],
		]);
		expect(new Set([a1, a2, b1, b2].map(userId => userId!.session_id))).toEqual(new Set([sessionId]));
	});

	it("keeps the install-wide device_id when the serving credential has no account id", async () => {
		await seed(0);
		const sessionId = "no-account-session";
		expect((await turn(sessionId)).stopReason).toBe("stop");
		expect(rawUserId(requests[0]!)).toBe(
			JSON.stringify({ device_id: deriveClaudeDeviceId(getInstallId()), session_id: sessionId }),
		);
	});

	it("rebinds caller metadata that names a previous account", async () => {
		await seed(1, ACCOUNTS[1]);
		const callerUserId = JSON.stringify({
			device_id: deriveClaudeDeviceId(getInstallId(), ACCOUNTS[0]),
			account_uuid: ACCOUNTS[0],
			session_id: "caller-session",
		});
		const reply = await turn("caller-session", { user_id: callerUserId });
		expect(reply.stopReason).toBe("stop");
		expect(requests[0]!.headers.authorization).toBe(`Bearer ${TOKENS[1]}`);
		expect(JSON.parse(rawUserId(requests[0]!))).toEqual({
			device_id: deriveClaudeDeviceId(getInstallId(), ACCOUNTS[1]),
			account_uuid: ACCOUNTS[1],
			session_id: "caller-session",
		});
	});
});
