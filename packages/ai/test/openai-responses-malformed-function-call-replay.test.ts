import { expect, it } from "bun:test";
import { convertCodexResponsesMessages } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { removeDsmlToolMarkupLeak } from "@oh-my-pi/pi-ai/utils/dsml-leak";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { createCodexModel } from "./helpers";

const model = createCodexModel("gpt-5");

function assistantWithNativeHistory(items: Array<Record<string, unknown>>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 1,
		providerPayload: { type: "openaiResponsesHistory", provider: model.provider, items },
	};
}

it("replays a truncated function call with parseable diagnostic arguments so its output stays paired", () => {
	const completeArguments = JSON.stringify({ command: "curl https://example.com | jq .", i: "Fetch data" });
	const truncatedArguments = completeArguments.slice(0, -5);
	const previous = assistantWithNativeHistory([
		{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc_1" },
		{ type: "function_call", id: "fc_ok", call_id: "call_ok", name: "bash", arguments: "{}" },
		{
			type: "function_call",
			id: "fc_bad",
			call_id: "call_bad",
			name: "bash",
			arguments: truncatedArguments,
		},
		{ type: "function_call_output", call_id: "call_ok", output: "valid result" },
		{ type: "function_call_output", call_id: "call_bad", output: "durable result" },
	]);

	// No follow-up user message: the repaired history is the tail of the request (#15568).
	const input = convertCodexResponsesMessages(model, { messages: [previous] }) as unknown as Array<
		Record<string, unknown>
	>;

	const badCall = input.find(item => item.type === "function_call" && item.call_id === "call_bad");
	expect(JSON.parse(String(badCall?.arguments))).toEqual({
		__parseError: expect.any(String),
		__rawJson: truncatedArguments,
	});
	expect(input).toContainEqual(
		expect.objectContaining({ type: "function_call", call_id: "call_ok", arguments: "{}" }),
	);
	expect(input.at(-1)).toMatchObject({ type: "function_call_output", call_id: "call_bad", output: "durable result" });
	expect(JSON.stringify(input)).not.toContain("Orphan");
});

it("replays frozen caller-owned function calls without mutating them", () => {
	const items = [
		Object.freeze({ type: "function_call", id: "fc_ok", call_id: "call_ok", name: "bash", arguments: '{"a":1}' }),
		Object.freeze({ type: "function_call", id: "fc_bad", call_id: "call_bad", name: "bash", arguments: '{"a":' }),
		Object.freeze({ type: "function_call_output", call_id: "call_ok", output: "ok" }),
		Object.freeze({ type: "function_call_output", call_id: "call_bad", output: "bad" }),
	];
	const previous = assistantWithNativeHistory(items);

	const input = convertCodexResponsesMessages(model, { messages: [previous] }) as unknown as Array<
		Record<string, unknown>
	>;

	expect(input).toContainEqual(expect.objectContaining({ call_id: "call_ok", arguments: '{"a":1}' }));
	const badCall = input.find(item => item.type === "function_call" && item.call_id === "call_bad");
	expect(JSON.parse(String(badCall?.arguments))).toMatchObject({ __rawJson: '{"a":' });
});

it("replays a DSML-cleaned turn without the leaked markup in its text, reasoning or arguments", () => {
	const leaked = { i: "Read the struct</｜DSML｜ parameter><｜DSML｜ parameter name=", path: "src/dict.rs" };
	const reasoning = {
		type: "reasoning",
		id: "rs_1",
		summary: [],
		content: [{ type: "reasoning_text", text: "Plan.</｜｜DSML｜｜parameter>" }],
	};
	const previous = assistantWithNativeHistory([
		reasoning,
		{
			type: "message",
			id: "msg_1",
			role: "assistant",
			content: [{ type: "output_text", text: "Checking.</｜｜DSML｜｜invoke>" }],
		},
		{ type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: JSON.stringify(leaked) },
	]);
	previous.content = [
		{ type: "thinking", thinking: "Plan.</｜｜DSML｜｜parameter>", thinkingSignature: JSON.stringify(reasoning) },
		{ type: "text", text: "Checking.</｜｜DSML｜｜invoke>" },
		{ type: "toolCall", id: "call_1|fc_1", name: "read", arguments: leaked },
	];

	expect(removeDsmlToolMarkupLeak(previous)).toBe(true);
	const input = convertCodexResponsesMessages(model, { messages: [previous] }) as unknown as Array<
		Record<string, unknown>
	>;

	expect(JSON.stringify(input)).not.toContain("DSML");
	expect(input).toContainEqual(
		expect.objectContaining({ type: "reasoning", content: [{ type: "reasoning_text", text: "Plan." }] }),
	);
	expect(input).toContainEqual(
		expect.objectContaining({ type: "message", content: [{ type: "output_text", text: "Checking." }] }),
	);
	const call = input.find(item => item.type === "function_call" && item.call_id === "call_1");
	expect(JSON.parse(String(call?.arguments))).toEqual({ i: "Read the struct", path: "src/dict.rs" });
});
