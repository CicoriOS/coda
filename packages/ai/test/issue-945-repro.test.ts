import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { type OpenAICompletionsOptions, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Context, Model, Tool } from "@oh-my-pi/pi-ai/types";
import { getFixtureModel } from "../../catalog/test/model-fixtures";

const echoTool: Tool = {
	name: "echo",
	description: "Echo input",
	parameters: type({ text: "string" }),
};

const context: Context = {
	messages: [{ role: "user", content: "call echo", timestamp: Date.now() }],
	tools: [echoTool],
};

function abortedSignal(): AbortSignal {
	const controller = new AbortController();
	controller.abort();
	return controller.signal;
}

async function capturePayload(
	model: Model<"openai-completions">,
	opts: OpenAICompletionsOptions,
): Promise<Record<string, unknown>> {
	const { promise, resolve } = Promise.withResolvers<unknown>();
	streamOpenAICompletions(model, context, {
		...opts,
		apiKey: "test-key",
		signal: abortedSignal(),
		onPayload: payload => resolve(payload),
	});
	return (await promise) as Record<string, unknown>;
}

describe("OpenCode Go tool_choice compatibility", () => {
	it("omits tool_choice from MiMo title-style payloads while preserving tools", async () => {
		const model = getFixtureModel("opencode-go", "mimo-v2.5-pro") as Model<"openai-completions">;
		const body = await capturePayload(model, { reasoning: "high", toolChoice: { type: "tool", name: "echo" } });
		expect(body.tools).toBeDefined();
		expect(body.tool_choice).toBeUndefined();
		expect(body.reasoning_effort).toBe("high");
	});

	it("omits tool_choice from DeepSeek payloads but preserves tools and reasoning_effort", async () => {
		const model = getFixtureModel("opencode-go", "deepseek-v4-pro") as Model<"openai-completions">;
		const body = await capturePayload(model, { reasoning: "high", toolChoice: "auto" });
		expect(body.tools).toBeDefined();
		expect(body.tool_choice).toBeUndefined();
		expect(body.reasoning_effort).toBe("high");
	});
});
