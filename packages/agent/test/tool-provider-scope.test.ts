import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Agent } from "../src/agent";
import type { AgentTool } from "../src/types";

function message(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "mock",
		provider: "mock",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function tool(name: string, providerScope?: readonly string[]): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: type({}) as unknown as AgentTool["parameters"],
		...(providerScope ? { providerScope } : {}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};
}

function agentFor(model: ReturnType<typeof createMockModel>, tools: AgentTool[], captured: string[][]) {
	return new Agent({
		initialState: { model, systemPrompt: ["system"], tools },
		streamFn: (_model, context) => {
			captured.push(context.tools?.map(entry => entry.name) ?? []);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const final = message("ok");
				stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: final });
				stream.push({ type: "done", reason: "stop", message: final });
			});
			return stream;
		},
	});
}

describe("Agent provider-scoped tools", () => {
	it("omits a scoped tool from requests to other providers and keeps it for its own", async () => {
		const scoped = tool("claude_only", ["cgs-claude"]);
		const always = tool("always");
		const otherModel = createMockModel({ id: "other", provider: "other", responses: [] });
		const claudeModel = createMockModel({ id: "claude", provider: "cgs-claude", responses: [] });

		const otherNames: string[][] = [];
		await agentFor(otherModel, [scoped, always], otherNames).prompt("Q?");
		expect(otherNames[0]).toEqual(["always"]);

		const claudeNames: string[][] = [];
		await agentFor(claudeModel, [scoped, always], claudeNames).prompt("Q?");
		expect(claudeNames[0]).toEqual(["claude_only", "always"]);
	});

	it("applies the same scope to side requests", async () => {
		const scoped = tool("claude_only", ["cgs-claude"]);
		const always = tool("always");
		const other = new Agent({
			initialState: {
				model: createMockModel({ id: "other", provider: "other", responses: [] }),
				systemPrompt: ["system"],
				tools: [scoped, always],
			},
		});
		const context = await other.buildSideRequestContext([
			{ role: "user", content: [{ type: "text", text: "Q?" }], timestamp: Date.now() },
		]);
		expect(context.tools?.map(entry => entry.name)).toEqual(["always"]);
	});

	it("does not let an empty scope exclude a tool", () => {
		const unscoped: AgentTool = tool("empty_scope", []);
		expect(unscoped.providerScope).toEqual([]);
	});
});
