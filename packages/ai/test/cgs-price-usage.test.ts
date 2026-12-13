import { expect, test } from "bun:test";
import type { AssistantMessage } from "../src/types";
import { AssistantMessageEventStream } from "../src/utils/event-stream";

function message(provider: string): AssistantMessage {
	return {
		role: "assistant",
		provider,
		api: "anthropic-messages",
		model: "a",
		content: [],
		stopReason: "stop",
		timestamp: 0,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

test("finalizes a CGS estimate once, before result or terminal consumers run", async () => {
	const key = Symbol.for("cgscli.priceUsage");
	const prior: unknown = Reflect.get(globalThis, key);
	let calls = 0;
	Reflect.set(globalThis, key, (value: AssistantMessage) => {
		calls++;
		value.usage.cost.total = 3;
	});
	try {
		const stream = new AssistantMessageEventStream();
		const done = message("cgs-claude");
		stream.push({ type: "done", reason: "stop", message: done });
		stream.end(done);
		expect((await stream.result()).usage.cost.total).toBe(3);
		const forwarded = new AssistantMessageEventStream();
		forwarded.end(done);
		expect(calls).toBe(1);
		const other = new AssistantMessageEventStream();
		other.end(message("anthropic"));
		expect((await other.result()).usage.cost.total).toBe(0);
		expect(calls).toBe(1);
	} finally {
		if (prior === undefined) Reflect.deleteProperty(globalThis, key);
		else Reflect.set(globalThis, key, prior);
	}
});
