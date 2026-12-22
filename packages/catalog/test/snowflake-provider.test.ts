import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";

function spec(id: string, api: Api): ModelSpec<Api> {
	return {
		id, name: id, provider: "snowflake", api,
		baseUrl: "https://snowflake-account.invalid/api/v2/cortex", input: ["text"], reasoning: true,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 16_384,
	};
}

describe("Snowflake Cortex thinking ladders", () => {
	// Live Cortex probes: Opus 4.7+/Sonnet 5 accept xhigh and max; Opus 4.6 and
	// Sonnet 4.6 reject xhigh; GPT-5.x before 5.2 documents minimal..high.
	test.each([
		["claude-opus-5-5", "anthropic-messages", [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]],
		["claude-sonnet-5", "anthropic-messages", [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]],
		["claude-opus-4-6", "anthropic-messages", [Effort.Low, Effort.Medium, Effort.High, Effort.Max]],
		["claude-sonnet-4-6", "anthropic-messages", [Effort.Low, Effort.Medium, Effort.High]],
		["openai-gpt-5.1", "openai-completions", [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High]],
	])("%s resolves the effort ladder Cortex accepts", (id, api, efforts) => {
		expect(buildModel(spec(id, api)).thinking?.efforts).toEqual(efforts);
	});

	test("a GPT-5.2+ row keeps the OpenAI lineage ladder instead of the pre-5.2 restatement", () => {
		const model = buildModel(spec("openai-gpt-5.2", "openai-completions"));
		expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]);
	});
});
