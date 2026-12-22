import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearCustomApis } from "@oh-my-pi/pi-ai";
import { unregisterOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
describe("runtime provider apiKey vs /login credential", () => {
	const provider = "login-key-precedence";
	const envName = "LOGIN_KEY_PRECEDENCE_TEST_KEY";
	const sourceId = "ext://login-key-precedence";
	const savedKey = "saved-login-key";
	let authStorage: AuthStorage;
	let registry: ModelRegistry;

	beforeEach(async () => {
		authStorage = await AuthStorage.create(":memory:");
		registry = new ModelRegistry(authStorage);
		delete process.env[envName];
	});

	afterEach(() => {
		delete process.env[envName];
		clearCustomApis();
		unregisterOAuthProviders(sourceId);
		authStorage.close();
	});

	function register(options: { oauth: boolean }): void {
		const config: ProviderConfigInput = {
			apiKey: envName,
			baseUrl: "https://login-key-precedence.example.com/v1",
			api: "openai-completions",
			...(options.oauth ? { oauth: { name: "Test", login: async () => savedKey } } : {}),
		};
		registry.registerProvider(provider, config, sourceId);
	}

	async function login(): Promise<void> {
		await authStorage.oauth.login(provider, {
			onAuth() {},
			onPrompt: async () => savedKey,
		});
	}

	test("saved /login key beats an unset env-var apiKey", async () => {
		register({ oauth: true });
		await login();
		expect(await registry.getApiKeyForProvider(provider)).toBe(savedKey);
	});

	test("without a login, the provider apiKey still resolves from the environment", async () => {
		process.env[envName] = "env-key";
		register({ oauth: true });
		expect(await registry.getApiKeyForProvider(provider)).toBe("env-key");
	});

	test("providers without a /login flow keep apiKey as an override", async () => {
		process.env[envName] = "env-key";
		register({ oauth: false });
		// A /login-sourced key outranks the fallback tier, so env-key wins only as an override.
		await authStorage.credentials.set(provider, { type: "api_key", key: "stored-key", source: "login" });

		expect(await registry.getApiKeyForProvider(provider)).toBe("env-key");
	});
});
