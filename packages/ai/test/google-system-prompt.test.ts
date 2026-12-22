import { describe, expect, it } from "bun:test";
import { renderDemotedThinking } from "@oh-my-pi/pi-ai/dialect";
import { streamGoogleGeminiCli } from "@oh-my-pi/pi-ai/providers/google-gemini-cli";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const model: Model<"google-gemini-cli"> = buildModel({
	id: "gemini-3-pro-preview",
	name: "Gemini 3 Pro Preview",
	api: "google-gemini-cli",
	provider: "google-gemini-cli",
	baseUrl: "https://relay.example",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
});

async function captureGooglePayload(context: Context) {
	type Request = { systemInstruction?: unknown; contents: unknown[] };
	let captured: Request | undefined;
	const fetch: FetchImpl = async (_url, init) => {
		captured = JSON.parse(String(init?.body)).request;
		const response = { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] };
		return new Response(`data: ${JSON.stringify({ response })}\n\n`, { headers: { "content-type": "text/event-stream" } });
	};
	await streamGoogleGeminiCli(model, context, { apiKey: JSON.stringify({ token: "token", projectId: "project" }), fetch }).result();
	if (!captured) throw new Error("Missing Gemini CLI request");
	return captured;
}

describe("Google provider system prompts", () => {
	it("sends every system prompt block as systemInstruction text parts", async () => {
		const payload = await captureGooglePayload({
			systemPrompt: ["primary instruction", "secondary instruction"],
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});

		expect(payload.systemInstruction).toEqual({
			parts: [{ text: "primary instruction" }, { text: "secondary instruction" }],
		});
		expect(payload.contents).toEqual([{ role: "user", parts: [{ text: "hello" }] }]);
	});

	it("does not inject extra user turns before signed model history", async () => {
		const payload = await captureGooglePayload({
			systemPrompt: ["stable instruction", "cacheable instruction"],
			messages: [
				{
					role: "assistant",
					api: "google-gemini-cli",
					provider: "google-gemini-cli",
					model: model.id,
					content: [{ type: "thinking", thinking: "prior thought", thinkingSignature: "QUJDRA==" }],
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 1,
				},
			],
		});

		expect(payload.contents[0]).toEqual({
			role: "model",
			parts: [{ thought: true, text: "prior thought", thoughtSignature: "QUJDRA==" }],
		});
		expect(payload.contents).toHaveLength(1);
	});

	it("replays the same model's unsigned thinking as an unsigned thought part", async () => {
		const payload = await captureGooglePayload({
			messages: [
				{
					role: "assistant",
					api: "google-gemini-cli",
					provider: "google-gemini-cli",
					model: model.id,
					content: [
						{ type: "thinking", thinking: "unsigned prior thought" },
						{ type: "text", text: "answer", textSignature: "QUJDRA==" },
					],
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 1,
				},
			],
		});

		expect(payload.contents[0]).toEqual({
			role: "model",
			parts: [
				{ thought: true, text: "unsigned prior thought" },
				{ text: "answer", thoughtSignature: "QUJDRA==" },
			],
		});
	});

	it("replays a signature-only thought part after reply text as the thought part it was", async () => {
		const frame = {
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{ text: "answer" },
							{ thought: true, text: "", thoughtSignature: "QUJDRA==" },
							{ text: " more" },
						],
					},
					finishReason: "STOP",
				},
			],
		};
		const sse: FetchImpl = async () =>
			new Response(`data: ${JSON.stringify({ response: frame })}\n\n`, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		const reply = await streamGoogleGeminiCli(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
			{
				apiKey: JSON.stringify({ token: "token", projectId: "project" }),
				fetch: sse,
			},
		).result();
		expect(reply.content).toMatchObject([
			{ type: "text", text: "answer" },
			{ type: "thinking", thinking: "", thinkingSignature: "QUJDRA==" },
			{ type: "text", text: " more" },
		]);

		const payload = await captureGooglePayload({ messages: [reply] });
		expect(payload.contents[0]).toEqual({
			role: "model",
			parts: [{ text: "answer" }, { thought: true, text: "", thoughtSignature: "QUJDRA==" }, { text: " more" }],
		});
	});

	it("demotes another model's thinking to fenced text without its signatures", async () => {
		const payload = await captureGooglePayload({
			messages: [
				{
					role: "assistant",
					api: "google-gemini-cli",
					provider: "google-gemini-cli",
					model: "gemini-2.5-pro",
					content: [
						{ type: "thinking", thinking: "other model's thought", thinkingSignature: "QUJDRA==" },
						{ type: "text", text: "answer", textSignature: "QUJDRA==" },
					],
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 1,
				},
			],
		});

		expect(payload.contents[0]).toEqual({
			role: "model",
			parts: [{ text: renderDemotedThinking(model.id, "other model's thought") }, { text: "answer" }],
		});
	});
});
