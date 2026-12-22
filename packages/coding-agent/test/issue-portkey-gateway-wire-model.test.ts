import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveWireModelId } from "@oh-my-pi/pi-catalog/model-thinking";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";

describe("Portkey gateway custom models", () => {
	let authStorage: AuthStorage;

	beforeEach(async () => {
		resetSettingsForTest();
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		resetSettingsForTest();
		authStorage.close();
	});

	test("gateway @modal/GLM-5-2-FP8 keeps full wire id (not devin glm-5-2)", () => {
		const registry = new ModelRegistry(authStorage);
		registry.registerProvider("gateway", {
			baseUrl: "https://gateway.example.com/v1", api: "openai-completions", apiKey: "gateway-key", authHeader: true,
			headers: { "x-portkey-api-key": "test" },
			models: [{
				id: "@modal/GLM-5-2-FP8", name: "glm-5p2 (modal)", reasoning: true, input: ["text"],
				contextWindow: 1048576, maxTokens: 131072, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				compat: { thinkingFormat: "openai", supportsReasoningEffort: true,
					reasoningEffortMap: { minimal: "none", low: "low", medium: "medium", high: "high", xhigh: "max" } },
			}],
		});
		const model = registry.find("gateway", "@modal/GLM-5-2-FP8");
		expect(model).toBeDefined();
		expect(resolveWireModelId(model!, Effort.High)).toBe("@modal/GLM-5-2-FP8");
		expect(resolveWireModelId(model!, undefined)).toBe("@modal/GLM-5-2-FP8");
	});
});
