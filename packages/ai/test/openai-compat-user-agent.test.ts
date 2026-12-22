import { describe, expect, test } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Context, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveOpenAIRequestSetup } from "../src/providers/openai-shared";

const context: Context = {
	messages: [{ role: "user", content: "ping", timestamp: 0 }],
};

function createChatSse(): Response {
	return new Response(
		`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n` +
			`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
			`data: [DONE]\n\n`,
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
}

function openaiCompletionsModel(): Model<"openai-completions"> {
	return buildModel({
		id: "gpt-4o-mini",
		name: "GPT-4o Mini",
		api: "openai-completions",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	} as ModelSpec<"openai-completions">);
}

async function captureStreamHeaders(
	run: (fetch: FetchImpl) => AsyncIterable<{ type: string }>,
	sse: Response,
): Promise<{ url: string; userAgent: string | null }> {
	let url = "";
	let userAgent: string | null = null;
	const fetchMock: FetchImpl = async (input, init) => {
		url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		userAgent = new Headers(init?.headers).get("user-agent");
		return sse;
	};
	for await (const event of run(fetchMock)) {
		if (event.type === "done" || event.type === "error") break;
	}
	return { url, userAgent };
}

describe("resolveOpenAIRequestSetup User-Agent", () => {
	test("does not override a caller-supplied xAI User-Agent", () => {
		const setup = resolveOpenAIRequestSetup(
			{
				provider: "xai",
				id: "grok-4.6",
				api: "openai-responses",
				reasoning: true,
				baseUrl: "https://api.x.ai/v1",
				headers: { "User-Agent": "custom-xai-client/1.0" },
			},
			{ apiKey: "sk-test", messages: [] },
		);
		expect(setup.headers["User-Agent"]).toBe("custom-xai-client/1.0");
	});

	test("does not override a lowercase xAI user-agent header", () => {
		const setup = resolveOpenAIRequestSetup(
			{
				provider: "xai",
				id: "grok-4.6",
				api: "openai-responses",
				reasoning: true,
				baseUrl: "https://api.x.ai/v1",
				headers: { "user-agent": "custom-xai-client/1.0" },
			},
			{ apiKey: "sk-test", messages: [] },
		);
		expect(setup.headers["user-agent"]).toBe("custom-xai-client/1.0");
		expect(setup.headers["User-Agent"]).toBeUndefined();
	});
});

test("per-call headers replace differently cased model headers", () => {
	const setup = resolveOpenAIRequestSetup(
		{
			provider: "openai",
			id: "gpt-4o-mini",
			api: "openai-completions",
			reasoning: false,
			baseUrl: "https://api.openai.com/v1",
			headers: { "X-Client-Identity": "model-client" },
		},
		{ apiKey: "sk-test", messages: [], extraHeaders: { "x-client-identity": "request-client" } },
	);
	expect(new Headers(setup.headers).get("x-client-identity")).toBe("request-client");
});

describe("Chat Completions User-Agent", () => {
	test("OpenAI Completions POST does not send omp User-Agent", async () => {
		const captured = await captureStreamHeaders(
			fetch => streamOpenAICompletions(openaiCompletionsModel(), context, { apiKey: "sk-test", fetch }),
			createChatSse(),
		);
		expect(captured.url).toBe("https://api.openai.com/v1/chat/completions");
		expect(captured.userAgent).toBeNull();
	});
});
