import { describe, expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	type CapturedRequest,
	captureFetch,
	completionsChunks,
} from "./helpers/factory-droid";

const CONTEXT: Context = {
	messages: [{ role: "user", content: "hi", timestamp: 1 }],
};

const STUB = "x";

describe("simple request stopSequences and frequencyPenalty projection", () => {
	it("retains provider capability filtering for models or APIs that reject stop or penalties", async () => {
		const reasoningCompletions = buildModel({
			id: "gpt-5",
			name: "GPT-5",
			api: "openai-completions",
			provider: "custom-proxy",
			baseUrl: "http://127.0.0.1:9/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 32_000,
		});
		const reasoningUpstream: CapturedRequest[] = [];
		await streamSimple(reasoningCompletions, CONTEXT, {
			apiKey: STUB,
			stopSequences: ["END"],
			frequencyPenalty: 0.8,
			fetch: captureFetch(reasoningUpstream, completionsChunks("ok", "gpt-5")),
		}).result();
		expect(reasoningUpstream[0].body.stop).toBe("END");
		expect(reasoningUpstream[0].body).not.toHaveProperty("frequency_penalty");

		const xaiCompletions = buildModel({
			id: "grok-3-mini",
			name: "Grok 3 Mini",
			api: "openai-completions",
			provider: "xai",
			baseUrl: "https://api.x.ai/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		const xaiUpstream: CapturedRequest[] = [];
		await streamSimple(xaiCompletions, CONTEXT, {
			apiKey: STUB,
			stopSequences: ["END"],
			frequencyPenalty: 0.8,
			fetch: captureFetch(xaiUpstream, completionsChunks("ok", "grok-3-mini")),
		}).result();
		expect(xaiUpstream[0].body).not.toHaveProperty("stop");
		expect(xaiUpstream[0].body).not.toHaveProperty("frequency_penalty");
	});
});
