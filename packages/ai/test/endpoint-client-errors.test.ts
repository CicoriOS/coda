import { describe, expect, it } from "bun:test";
import { transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";

function model(api: Api, id: string, kind: "stt"): Model<Api> {
	return buildModel({
		id,
		name: id,
		api,
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		kind,
	} satisfies ModelSpec<Api>);
}

/** An upstream that answers every request with `body` and a 400. */
function failing(body: string): FetchImpl {
	return async () => new Response(body, { status: 400, statusText: "Bad Request" });
}

describe("endpoint client errors", () => {
	it("transcription surfaces a top-level message instead of the JSON body", async () => {
		const run = transcribeAudio(
			model("openai-transcriptions", "whisper-1", "stt"),
			{ audio: new Uint8Array([1, 2, 3]), mimeType: "audio/wav", responseFormat: "json" },
			{ apiKey: "k", fetch: failing('{"message":"unsupported audio"}') },
		);
		await expect(run).rejects.toThrow("transcription API error (400): unsupported audio");
	});
});
