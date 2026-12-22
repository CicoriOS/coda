import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Context, Model, ModelSpec, VercelGatewayRouting } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withEnv } from "./helpers";

const context: Context = {
	messages: [{ role: "user", content: "Hello", timestamp: 0 }],
};

type Payload = Record<string, unknown>;

function abortedSignal(): AbortSignal {
	const controller = new AbortController();
	controller.abort();
	return controller.signal;
}

function vercelChatModel(routing?: VercelGatewayRouting): Model<"openai-completions"> {
	return buildModel({
		id: "anthropic/claude-sonnet-4.6",
		name: "Claude Sonnet 4.6",
		api: "openai-completions",
		provider: "vercel-ai-gateway",
		baseUrl: "https://ai-gateway.vercel.sh/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_384,
		...(routing ? { compat: { vercelGatewayRouting: routing } } : {}),
	} satisfies ModelSpec<"openai-completions">);
}

function captureChatPayload(
	model: Model<"openai-completions">,
	options: { cacheRetention?: "long" | "short" | "none" } = {},
): Promise<Payload> {
	const { promise, resolve } = Promise.withResolvers<Payload>();
	streamOpenAICompletions(model, context, {
		apiKey: "test-key",
		signal: abortedSignal(),
		...options,
		onPayload: payload => resolve(payload as Payload),
	});
	return promise;
}

describe("Vercel AI Gateway automatic cache controls", () => {
	it("maps cache fields and routing to their documented Chat request shapes", async () => {
		const routing: VercelGatewayRouting = {
			only: ["anthropic"],
			order: ["anthropic", "bedrock"],
			caching: "auto",
			cacheAnchorItems: 1,
			cacheTtl: "1h",
		};
		const chat = await captureChatPayload(vercelChatModel(routing));

		expect(chat.providerOptions).toEqual({
			gateway: { only: ["anthropic"], order: ["anthropic", "bedrock"], caching: "auto" },
		});
		expect(chat.caching).toBeUndefined();
		expect(chat.cache_anchor_items).toBeUndefined();
		expect(chat.cache_ttl).toBeUndefined();
	});

	it("omits Chat automatic cache controls when cache retention is none", async () => {
		const routing: VercelGatewayRouting = {
			only: ["anthropic"],
			order: ["anthropic", "bedrock"],
			caching: "auto",
			cacheAnchorItems: 1,
			cacheTtl: "1h",
		};
		const chat = await captureChatPayload(vercelChatModel(routing), { cacheRetention: "none" });

		expect(chat.providerOptions).toEqual({ gateway: { only: ["anthropic"], order: ["anthropic", "bedrock"] } });
		expect(chat.caching).toBeUndefined();
		expect(chat.cache_anchor_items).toBeUndefined();
		expect(chat.cache_ttl).toBeUndefined();
	});

	it("omits Chat automatic cache controls when PI_CACHE_RETENTION is none", async () => {
		const routing: VercelGatewayRouting = {
			only: ["anthropic"],
			order: ["anthropic", "bedrock"],
			caching: "auto",
			cacheAnchorItems: 1,
			cacheTtl: "1h",
		};
		await withEnv({ PI_CACHE_RETENTION: "none" }, async () => {
			const chat = await captureChatPayload(vercelChatModel(routing));

			expect(chat.providerOptions).toEqual({ gateway: { only: ["anthropic"], order: ["anthropic", "bedrock"] } });
			expect(chat.caching).toBeUndefined();
			expect(chat.cache_anchor_items).toBeUndefined();
			expect(chat.cache_ttl).toBeUndefined();
		});
	});
});
