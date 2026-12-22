import { describe, expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, FetchImpl, Model, ThinkingBudgets } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getFixtureModel } from "../../catalog/test/model-fixtures";

// Gemini counts thinking against `maxOutputTokens`, while a caller's
// `maxTokens` is the answer budget. A small budget sent as the total cap is
// exhausted by thinking and the request ends with no answer (thought-only).

interface GenerationConfig {
	maxOutputTokens?: number;
	thinkingConfig?: { includeThoughts?: boolean; thinkingBudget?: number; thinkingLevel?: string };
}

const ctx: Context = { messages: [{ role: "user", content: "ping", timestamp: Date.now() }] };

const level = { ...getFixtureModel("google-antigravity", "gemini-4-argon"), antigravityWireProfiles: undefined };
const budget: Model = {
	...getFixtureModel("google-antigravity", "gemini-2.5-flash"),
	antigravityWireProfiles: undefined,
	thinking: { mode: "budget", efforts: [Effort.High], effortBudgets: { high: 24576 }, suppressWhenOff: true },
};

async function captureGenerationConfig(
	model: Model<Api>,
	maxTokens: number | undefined,
	options: { thinkingBudgets?: ThinkingBudgets; reasoning?: Effort } = {},
): Promise<GenerationConfig | undefined> {
	let generationConfig: GenerationConfig | undefined;
	const fetch: FetchImpl = async (_url, init) => {
		const body = JSON.parse(init?.body as string) as {
			generationConfig?: GenerationConfig;
			request?: { generationConfig?: GenerationConfig };
		};
		generationConfig = body.request?.generationConfig ?? body.generationConfig;
		return new Response('{"error":{"message":"bad request"}}', { status: 400 });
	};
	await streamSimple(model, ctx, {
		apiKey: JSON.stringify({ token: "t", projectId: "p" }),
		maxTokens,
		reasoning: options.reasoning ?? Effort.High,
		thinkingBudgets: options.thinkingBudgets,
		fetch,
	}).result();
	return generationConfig;
}

describe("Google thinking headroom in maxOutputTokens", () => {
	it("adds the level's thinking estimate on top of the caller budget", async () => {
		const config = await captureGenerationConfig(level, 512);

		expect(config?.maxOutputTokens).toBe(512 + 16384);
		expect(config?.thinkingConfig?.thinkingLevel).toBe("HIGH");
	});

	it("budget mode adds the sent budget on top of the caller budget", async () => {
		const config = await captureGenerationConfig(budget, 512);

		expect(config?.maxOutputTokens).toBe(512 + 24576);
		expect(config?.thinkingConfig?.thinkingBudget).toBe(24576);
	});

	it("budget mode lowers the budget to keep answer room when the model cap cannot fit it", async () => {
		const config = await captureGenerationConfig({ ...budget, maxTokens: 8192 }, 512);

		expect(config?.maxOutputTokens).toBe(8192);
		expect(config?.thinkingConfig?.thinkingBudget).toBe(8192 - 1024);
	});

	it("keeps level headroom for a dynamic budget (-1)", async () => {
		const config = await captureGenerationConfig(level, 512, { thinkingBudgets: { high: -1 } });
		expect(config?.maxOutputTokens).toBe(512 + 16384);
		expect(config?.thinkingConfig?.thinkingLevel).toBe("HIGH");
	});

	it("budget mode turns thinking off when the cap leaves no answer room", async () => {
		const config = await captureGenerationConfig({ ...budget, maxTokens: 1000 }, 512);

		expect(config).toBeDefined();
		expect(config?.maxOutputTokens).toBe(512);
		expect(config?.thinkingConfig).toEqual({ includeThoughts: false, thinkingBudget: 0 });
	});

	it("sends no cap when neither the caller nor the model has one", async () => {
		const config = await captureGenerationConfig({ ...level, maxTokens: null }, undefined);

		expect(config).toBeDefined();
		expect(config?.maxOutputTokens).toBeUndefined();
	});
});

describe("Gemini 4 Hydrogen xhigh thinking level", () => {
	// Google's SDK enum stops at HIGH; clamping xhigh to it silently drops Hydrogen's deepest tier.
	it("sends the documented xhigh level", async () => {
		const model = { ...level, id: "gemini-4-hydrogen", thinking: getFixtureModel("google", "gemini-4-hydrogen").thinking };
		const config = await captureGenerationConfig(model, 512, { reasoning: Effort.XHigh });

		expect(config?.thinkingConfig?.thinkingLevel).toBe("xhigh");
	});
});
