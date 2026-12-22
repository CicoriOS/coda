import { describe, expect, test } from "bun:test";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";

const channel: ProviderConfigInput = {
	api: "openai-completions",
	apiKey: "test-key",
	baseUrl: "https://gateway.invalid/v1",
	models: [{
		id: "gpt-4o", name: "Manifest model", input: ["text"], contextWindow: 77777, maxContextWindow: 123456,
		maxTokens: 2222, cost: { input: 7, output: 8, cacheRead: 2, cacheWrite: 3 },
	}],
};

describe("registered catalog", () => {
	test("credentials alone cannot introduce models; replacing a channel retires stale selectors", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			auth.keys.setRuntime("openai", "test-key");
			const registry = new ModelRegistry(auth, { settings: Settings.isolated() });
			expect(registry.getAll("all")).toEqual([]);
			registry.registerProvider("cgs-openai", channel);
			expect(registry.getAvailable().map(model => model.provider)).toEqual(["cgs-openai"]);
			expect(registry.findChorusModel("gpt-4o")).toMatchObject({
				contextWindow: 77777, maxTokens: 2222, cost: { input: 7, output: 8 },
			});
			registry.registerProvider("cgs-openai", { ...channel, models: [] });
			expect(registry.findChorusModel("gpt-4o")).toBeUndefined();
			expect(registry.getAvailable()).toEqual([]);
		} finally {
			auth.close();
		}
	});

	test("a scope can opt out of the registered larger window without losing manifest limits", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			const settings = Settings.isolated();
			const registry = new ModelRegistry(auth, { settings });
			registry.registerProvider("cgs-openai", channel);
			cfgExtendedContext.set(settings, true);
			await registry.reapplyModelPolicies();
			const model = registry.getAvailable()[0];
			expect(model.contextWindow).toBe(123456);
			expect(registry.fitContextWindow(model, Settings.isolated({ extendedContext: false })).contextWindow).toBe(77777);
			expect(model.contextWindow).toBe(123456);
		} finally {
			auth.close();
		}
	});
});
