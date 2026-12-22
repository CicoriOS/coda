import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resolvedApiKeyBearer, withAuth } from "@oh-my-pi/pi-ai";
import * as oauth from "@oh-my-pi/pi-ai/oauth";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { createApiKeyResolver } from "../src/config/api-key-resolver";

describe("AuthStorage resolver refresh", () => {
	let authStorage: AuthStorage;
	const targetProvider = "unit-refresh";
	const sourceId = "auth-storage-resolver";

	beforeEach(async () => {
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		oauth.unregisterOAuthProviders(sourceId);
		authStorage.close();
	});

	test("ModelRegistry distinguishes forced renewal from provider 401 recovery", async () => {
		let mints = 0;
		oauth.registerOAuthProvider({
			id: targetProvider,
			name: targetProvider,
			sourceId,
			async login() {
				throw new Error("login is not used");
			},
			async refreshToken(credential) {
				mints += 1;
				return { ...credential, access: `mint-${mints}`, expires: Date.now() + 3_600_000 };
			},
			getApiKey: credential => credential.access,
		});
		await authStorage.credentials.set(targetProvider, [
			{ type: "oauth", access: "initial", refresh: "refresh", expires: Date.now() + 3_600_000 },
		]);
		const registry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
		const resolver = registry.resolver(targetProvider, { sessionId: "intent" });
		expect(await registry.getApiKeyForProvider(targetProvider, "intent", { forceRefresh: true })).toBe("mint-1");
		expect(await registry.getApiKeyForProvider(targetProvider, "intent", { forceRefresh: true })).toBe("mint-2");
		expect(
			resolvedApiKeyBearer(
				await resolver({
					error: Object.assign(new Error("unauthorized"), { status: 401 }),
				}),
			),
		).toBe("mint-2");
		expect(
			resolvedApiKeyBearer(
				await resolver({
					error: Object.assign(new Error("server error"), { status: 500 }),
				}),
			),
		).toBe("mint-3");
		expect(mints).toBe(3);
	});

	test("API key resolver re-resolves after a concurrent OAuth refresh makes a 401 bearer stale", async () => {
		const resolvedKeys = ["stale-access", "refreshed-access"];
		const registry: Parameters<typeof createApiKeyResolver>[0] = {
			async getApiKeyWithCredentialForProvider() {
				const apiKey = resolvedKeys.shift();
				return apiKey === undefined ? undefined : { apiKey };
			},
		};
		const resolver = createApiKeyResolver(registry, "openai-codex", {
			sessionId: "concurrent-oauth-refresh",
		});

		const initial = await resolver({ error: undefined });
		const refreshed = await resolver({
			error: Object.assign(new Error("401 authentication_error"), { status: 401 }),
			previousKey: resolvedApiKeyBearer(initial),
		});

		expect(resolvedApiKeyBearer(initial)).toBe("stale-access");
		expect(resolvedApiKeyBearer(refreshed)).toBe("refreshed-access");
	});

	test("API key resolver stops on a usage limit without selecting another account", async () => {
		const resolvedKeys = ["quota-blocked-B", "quota-blocked-A"];
		const registry: Parameters<typeof createApiKeyResolver>[0] = {
			async getApiKeyWithCredentialForProvider() {
				const apiKey = resolvedKeys.shift();
				return apiKey === undefined ? undefined : { apiKey };
			},
		};
		const attemptedKeys: string[] = [];

		await expect(
			withAuth(createApiKeyResolver(registry, "openai-codex"), async key => {
				attemptedKeys.push(key);
				throw Object.assign(new Error("You have hit your ChatGPT usage limit (pro plan). Try again later."), {
					status: 429,
				});
			}),
		).rejects.toThrow("usage limit");

		expect(attemptedKeys).toEqual(["quota-blocked-B"]);
		expect(resolvedKeys).toEqual(["quota-blocked-A"]);
	});
});
