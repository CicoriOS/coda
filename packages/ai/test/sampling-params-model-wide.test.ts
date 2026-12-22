import { afterEach, describe, expect, test } from "bun:test";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { stream, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getFixtureModel } from "../../catalog/test/model-fixtures";

// Whether a model accepts `temperature`/`top_p` is a property of the model
// lineage, not of the provider serving it: GPT-5+/GPT-6 and adaptive Claude
// reject them with a 400 regardless of the host. Class
// rules assign `supportsSamplingParams` on every compat record, and the
// stream entry points drop sampling options when it resolves `false`.

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

const emptyResponse = async () => new Response(new Uint8Array(), { status: 200 });

/** The body as sent: providers may build `temperature: undefined`, which serialization drops. */
const wire = (payload: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(payload));

function simplePayload(model: Model<Api>): Promise<Record<string, unknown>> {
	const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
	void streamSimple(model, context, {
		apiKey: "test-key",
		maxTokens: 16,
		temperature: 0,
		topP: 0.9,
		frequencyPenalty: 1,
		fetch: emptyResponse,
		onPayload: payload => resolve(wire(payload)),
	});
	return promise;
}

afterEach(() => {
	clearCustomApis();
});

describe("sampling params are gated by model, on every provider", () => {
	function gateway(id: string): Model<"openai-completions"> {
		return buildModel({
			id,
			name: id,
			api: "openai-completions",
			provider: "cgs-openai",
			baseUrl: "https://gateway.invalid/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 32_000,
		});
	}

	test.each(["gpt-6-luna", "claude-opus-5-5"])("%s omits sampling on a compatible gateway", async id => {
		const payload = await simplePayload(gateway(id));
		expect(payload.max_tokens ?? payload.max_completion_tokens).toBe(16);
		expect(payload).not.toHaveProperty("temperature");
		expect(payload).not.toHaveProperty("top_p");
	});

	test("Kimi on the gateway does not inherit Bedrock's sampling veto", async () => {
		const payload = await simplePayload(gateway("kimi-k3.1"));
		expect(payload.temperature).toBe(0);
		expect(payload.top_p).toBe(0.9);
	});

	test("Claude Sonnet 4.5 still sends temperature and top_p", async () => {
		const payload = await simplePayload(getFixtureModel("anthropic", "claude-sonnet-4-5"));
		expect(payload.temperature).toBe(0);
		expect(payload.top_p).toBe(0.9);
	});

	test("a custom API adapter receives no sampling options, including frequencyPenalty", () => {
		let received: SimpleStreamOptions | undefined;
		registerCustomApi("sampling-gate-test", (_model, _context, options) => {
			received = options;
			return new AssistantMessageEventStream();
		});
		const model = getFixtureModel("anthropic", "claude-opus-5-5");
		void streamSimple({ ...model, api: "sampling-gate-test" }, context, {
			temperature: 0,
			topP: 0.9,
			frequencyPenalty: 1,
			presencePenalty: 1,
		});
		expect(received).toBeDefined();
		expect(received).not.toHaveProperty("temperature");
		expect(received).not.toHaveProperty("topP");
		expect(received).not.toHaveProperty("frequencyPenalty");
		expect(received).not.toHaveProperty("presencePenalty");
	});

	test("an explicit compat override re-enables sampling for a custom endpoint", async () => {
		const model = buildModel({
			id: "gpt-5",
			name: "gpt-5",
			api: "openai-completions",
			provider: "custom-proxy",
			baseUrl: "http://127.0.0.1:9/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 32_000,
			compat: { supportsSamplingParams: true },
		});
		const payload = await simplePayload(model);
		expect(payload.temperature).toBe(0);
	});

	test("the non-simple stream() entry applies the same gate", async () => {
		const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
		void stream(getFixtureModel<"anthropic-messages">("anthropic", "claude-opus-5-5"), context, {
			apiKey: "test-key",
			maxTokens: 16,
			temperature: 0,
			fetch: emptyResponse,
			onPayload: payload => resolve(wire(payload)),
		});
		expect(await promise).not.toHaveProperty("temperature");
	});
});
