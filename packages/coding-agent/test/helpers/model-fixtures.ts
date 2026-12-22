import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { getFixtureModels } from "../../../catalog/test/model-fixtures";
import { type Model, modelKind } from "@oh-my-pi/pi-catalog/types";

/** Select a chat fixture by behavior rather than a particular model id. */
export function getTestModel(provider: string, matches?: (model: Model) => boolean): Model {
	const model = getFixtureModels(provider).find(
		candidate => modelKind(candidate) === "chat" && (matches === undefined || matches(candidate)),
	);
	if (!model) throw new Error(`No fixture chat model matches the ${provider} test fixture`);
	return model;
}

/** Supply only the test's explicit provider lanes; production registries start empty. */
export function registerTestModels(registry: ModelRegistry, ...providers: string[]): void {
	for (const provider of providers) {
		const models = getFixtureModels(provider).filter(model => modelKind(model) === "chat");
		if (!models.length) throw new Error(`Missing fixture models for ${provider}`);
		registry.registerProvider(provider, {
			baseUrl: models[0].baseUrl, apiKey: "test-key",
			models: models.map(model => ({
				id: model.id, name: model.name, api: model.api, baseUrl: model.baseUrl, input: model.input,
				reasoning: model.reasoning, thinking: model.thinking, cost: model.cost,
				contextWindow: model.contextWindow ?? 128000, maxTokens: model.maxTokens ?? 8192,
			})),
		});
	}
}

export function registerCacheModel(registry: ModelRegistry, provider: string, id: string, api: Model["api"] = "openai-responses"): void {
	registry.registerProvider(provider, {
		baseUrl: "https://cache-test.invalid/v1", apiKey: "test-key", api,
		models: [{ id, name: id, input: ["text"], contextWindow: 128000, maxTokens: 8192,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
	});
}
