/**
 * Usage report credential attribution (#19456): every report probed from a
 * stored credential row must carry that row's durable id in
 * `metadata.credentialId`, including API-key rows, so account-scoped consumers
 * (the status-line usage segment) can attribute quota to the account the
 * session router actually serves from instead of merging sibling accounts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	type AuthCredential,
	type AuthCredentialStore,
	AuthStorage,
	type StoredAuthCredential,
} from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";

interface CacheEntry {
	value: string;
	expiresAtSec: number;
}

/** Minimal in-memory AuthCredentialStore (same shape as the usage-cache tests). */
function makeStore(rows: StoredAuthCredential[]): AuthCredentialStore & { cache: Map<string, CacheEntry> } {
	const cache = new Map<string, CacheEntry>();
	return {
		cache,
		close() {},
		listAuthCredentials() {
			return rows;
		},
		updateAuthCredential() {},
		async deleteAuthCredential() {
			return false;
		},
		tryDisableAuthCredentialIfMatches() {
			return false;
		},
		async replaceAuthCredentials() {
			return rows;
		},
		async upsertAuthCredential() {
			return rows;
		},
		async deleteAuthCredentials() {},
		getCache(key) {
			const entry = cache.get(key);
			if (!entry) return null;
			if (entry.expiresAtSec * 1000 <= Date.now()) return null;
			return entry.value;
		},
		setCache(key, value, expiresAtSec) {
			cache.set(key, { value, expiresAtSec });
		},
		cleanExpiredCache() {},
	};
}

function apiKeyRow(id: number, key: string, provider = "anthropic"): StoredAuthCredential {
	const credential: AuthCredential = { type: "api_key", key };
	return { id, provider, credential, disabledCause: null };
}

function oauthRow(id: number, provider: string): StoredAuthCredential {
	const credential: AuthCredential = {
		type: "oauth",
		access: `oat-${id}`,
		refresh: `refresh-${id}`,
		expires: Date.now() + 3_600_000,
		accountId: `account-${id}`,
	};
	return { id, provider, credential, disabledCause: null };
}

function apiReport(account: string, provider: UsageReport["provider"] = "anthropic"): UsageReport {
	const limit: UsageLimit = {
		id: `${provider}:5h:${account}`,
		label: "5 Hour",
		scope: { provider, windowId: "5h", accountId: account },
		window: { id: "5h", label: "5 Hour" },
		amount: { usedFraction: 0.42, unit: "percent" },
		status: "ok",
	};
	return {
		provider,
		fetchedAt: Date.now(),
		limits: [limit],
		metadata: { accountId: account },
	};
}

describe("usage reports carry the probing credential's row id", () => {
	let storage: AuthStorage;

	beforeEach(async () => {
		const store = makeStore([apiKeyRow(2, "sk-account-two"), apiKeyRow(4, "sk-account-four")]);
		// A permissive usage provider that answers each probe with the account
		// named by the probing key; keeps the pass off the network.
		const provider: UsageProvider = {
			id: "anthropic",
			supports: () => true,
			async fetchUsage(request) {
				const apiKey = request.credential.type === "api_key" ? request.credential.apiKey : undefined;
				return apiReport(apiKey?.slice(3) ?? "unknown");
			},
		};
		storage = new AuthStorage(store, {
			usageProviderResolver: candidate => (candidate === "anthropic" ? provider : undefined),
		});
		await storage.credentials.reload();
	});

	afterEach(() => {
		storage.close();
		vi.restoreAllMocks();
	});

	it("probes only the active login and tags its report with the durable id", async () => {
		const reports = (await storage.usage.reports()) ?? [];
		const anthropic = reports.filter(report => report.provider === "anthropic");
		expect(anthropic.map(report => [report.metadata?.accountId, report.metadata?.credentialId])).toEqual([
			["account-two", 2],
		]);
	});
});

describe("usage reports carry the stored OAuth row id", () => {
	let storage: AuthStorage;

	beforeEach(async () => {
		const store = makeStore([oauthRow(2, "xai-oauth"), oauthRow(4, "xai-oauth")]);
		const provider: UsageProvider = {
			id: "xai-oauth",
			supports: () => true,
			async fetchUsage(request) {
				return apiReport(`oauth-${request.credential.accountId ?? "x"}`, "xai-oauth");
			},
		};
		storage = new AuthStorage(store, {
			usageProviderResolver: candidate => (candidate === "xai-oauth" ? provider : undefined),
		});
		await storage.credentials.reload();
	});

	afterEach(() => {
		storage.close();
		vi.restoreAllMocks();
	});

	it("does not probe a second legacy OAuth row", async () => {
		const reports = (await storage.usage.reports()) ?? [];
		expect(reports.map(report => report.metadata?.credentialId)).toEqual([2]);
	});
});

describe("sessions.sticky attribution gating", () => {
	let storage: AuthStorage;

	beforeEach(async () => {
		const store = makeStore([apiKeyRow(2, "sk-account-two")]);
		storage = new AuthStorage(store, {});
		await storage.credentials.reload();
	});

	afterEach(() => {
		storage.close();
		vi.restoreAllMocks();
	});

	it("reports the stored row until a runtime key takes over", async () => {
		const sessionId = "status-line-test-session";
		// Serving the stored API key records the session's affinity to row 2.
		await storage.keys.get("anthropic", sessionId);
		expect(storage.sessions?.sticky("anthropic", sessionId)?.credentialId).toBe(2);

		storage.keys.setRuntime("anthropic", "override");
		expect(storage.sessions?.sticky("anthropic", sessionId)).toBeUndefined();
	});
});

describe("usage reports carry the row id on the usesRequestKey path", () => {
	let storage: AuthStorage;

	beforeEach(async () => {
		const store = makeStore([apiKeyRow(2, "sk-account-two")]);
		const provider: UsageProvider = {
			id: "anthropic",
			usesRequestKey: true,
			supports: () => true,
			async fetchUsage(request) {
				const apiKey = request.credential.type === "api_key" ? request.credential.apiKey : undefined;
				return apiReport(apiKey?.slice(3) ?? "unknown");
			},
		};
		storage = new AuthStorage(store, {
			usageProviderResolver: candidate => (candidate === "anthropic" ? provider : undefined),
		});
		await storage.credentials.reload();
	});

	afterEach(() => {
		storage.close();
		vi.restoreAllMocks();
	});

	it("attributes the probe to the stored row the resolved key belongs to", async () => {
		const reports = (await storage.usage.reports()) ?? [];
		const tagged = reports
			.filter(report => report.provider === "anthropic")
			.map(report => report.metadata?.credentialId);
		expect(tagged).toEqual([2]);
	});
});
