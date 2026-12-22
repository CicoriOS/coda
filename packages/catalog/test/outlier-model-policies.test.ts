import { describe, expect, test } from "bun:test";
import { buildModel } from "../src/build";
import type { Api, ModelSpec } from "../src/types";

function chatSpec(provider: string, api: Api, id = "policy-probe"): ModelSpec<Api> {
	return {
		id,
		name: "Policy Probe",
		api,
		provider,
		baseUrl: "https://example.test",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_000,
	};
}

describe("outlier catalog policies", () => {
	test("Antigravity image SKUs build as image models while sibling Flash SKUs stay chat", () => {
		const image = buildModel(chatSpec("google-antigravity", "google-gemini-cli", "gemini-3.1-flash-image"));
		const chat = buildModel(chatSpec("google-antigravity", "google-gemini-cli", "gemini-3.1-flash-lite"));
		expect(image.kind).toBe("image");
		expect(chat.kind).toBeUndefined();
	});

	test("chat providers carry their grounding capability", () => {
		const cases = [
			["google", "google-generative-ai", "gemini"],
			["google-antigravity", "google-gemini-cli", "gemini"],
			["xai", "openai-responses", "xai"],
			["xai-oauth", "openai-responses", "xai"],
			["openrouter", "openrouter", "openrouter"],
		] as const;
		for (const [provider, api, grounding] of cases) {
			expect(buildModel(chatSpec(provider, api)).webSearch).toBe(grounding);
		}
	});

	test("a wire-compatible channel alone does not grant unknown models hosted search", () => {
		expect(buildModel(chatSpec("cgs-claude", "anthropic-messages")).webSearch).toBeUndefined();
		expect(buildModel(chatSpec("cgs-codex", "openai-codex-responses")).webSearch).toBeUndefined();
	});

	test("OpenAI grounding excludes Realtime-only models from Responses web search", () => {
		expect(buildModel(chatSpec("openai", "openai-responses", "gpt-6-luna")).webSearch).toBe("openai");
		expect(buildModel(chatSpec("openai", "openai-responses", "gpt-realtime-2.1")).webSearch).toBeUndefined();
	});
});
