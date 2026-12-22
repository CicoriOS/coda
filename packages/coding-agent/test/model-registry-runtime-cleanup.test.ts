import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { type AssistantMessageEventStream, clearCustomApis, getCustomApi } from "@oh-my-pi/pi-ai";
import { getOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";

describe("ModelRegistry runtime source cleanup", () => {
	let authStorage: AuthStorage;

	const sourceId = "ext://runtime-cleanup";
	const baseModel: NonNullable<ProviderConfigInput["models"]>[number] = {
		id: "runtime-model",
		name: "Runtime Model",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	};

	const streamSimple: NonNullable<ProviderConfigInput["streamSimple"]> = () =>
		({}) as unknown as AssistantMessageEventStream;

	beforeEach(async () => {
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearCustomApis();
		authStorage.close();
	});

	test("clearSourceRegistrations removes runtime overlays and fallback auth for that source", () => {
		const registry = new ModelRegistry(authStorage);
		const config: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "custom-runtime-cleanup-api",
			streamSimple,
			models: [baseModel],
		};

		registry.registerProvider("runtime-provider", config, sourceId);

		expect(registry.find("runtime-provider", "runtime-model")).toBeDefined();
		expect(registry.authStorage.keys.source("runtime-provider") !== undefined).toBe(true);
		expect(getCustomApi("custom-runtime-cleanup-api")).toBeDefined();

		registry.clearSourceRegistrations(sourceId);

		expect(registry.find("runtime-provider", "runtime-model")).toBeUndefined();
		expect(registry.authStorage.keys.source("runtime-provider") !== undefined).toBe(false);
		expect(getCustomApi("custom-runtime-cleanup-api")).toBeUndefined();
	});

	test("clearing several sources preserves unrelated registrations", () => {
		const registry = new ModelRegistry(authStorage);
		const sources = ["ext://batch-a", "ext://batch-b", "ext://batch-c"];
		sources.forEach((source, index) => {
			registry.registerProvider(
				`batch-provider-${index}`,
				{
					baseUrl: "https://batch.example.com/v1",
					apiKey: "BATCH_KEY",
					api: "openai-responses",
					models: [baseModel],
				},
				source,
			);
		});
		registry.registerProvider(
			"kept-provider",
			{ baseUrl: "https://kept.example.com/v1", apiKey: "KEPT_KEY", api: "openai-responses", models: [baseModel] },
			"ext://kept",
		);

		registry.clearSourceRegistrations(sources);

		for (let index = 0; index < sources.length; index++) {
			expect(registry.find(`batch-provider-${index}`, "runtime-model")).toBeUndefined();
		}
		expect(registry.find("kept-provider", "runtime-model")).toBeDefined();
	});

	test("unregisterProvider removes only the named provider and its login entry", () => {
		const registry = new ModelRegistry(authStorage);
		registry.registerProvider(
			"runtime-provider",
			{
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "custom-runtime-cleanup-api",
				streamSimple,
				models: [baseModel],
				oauth: {
					name: "Runtime Provider",
					login: async () => "runtime-token",
				},
			},
			sourceId,
		);
		registry.registerProvider(
			"peer-provider",
			{
				baseUrl: "https://peer.example.com/v1",
				apiKey: "PEER_KEY",
				api: "openai-completions",
				models: [{ ...baseModel, id: "peer-model" }],
			},
			sourceId,
		);

		expect(getOAuthProvider("runtime-provider")).toBeDefined();
		registry.unregisterProvider("runtime-provider");

		expect(registry.find("runtime-provider", "runtime-model")).toBeUndefined();
		expect(registry.authStorage.keys.source("runtime-provider") !== undefined).toBe(false);
		expect(getOAuthProvider("runtime-provider")).toBeUndefined();
		expect(registry.find("peer-provider", "peer-model")).toBeDefined();
	});
});
