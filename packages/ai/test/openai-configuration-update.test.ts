import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import {
	createOpenAIEffortControlState,
	planStableOpenAIEffort,
} from "@oh-my-pi/pi-ai/providers/openai-configuration-update";
import type { Context, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import * as piUtils from "@oh-my-pi/pi-utils";
import { createCodexModel } from "./helpers";

/** Loose wire item for planner tests: replayed items carry output-only `status`/`id`. */
interface TestItem {
	type?: string;
	role?: string;
	id?: string;
	status?: string;
	[key: string]: unknown;
}

const user = (text: string): TestItem => ({ role: "user", content: [{ type: "input_text", text }] });
const assistant = (id: string, text: string): TestItem => ({
	type: "message",
	id,
	role: "assistant",
	status: "completed",
	content: [{ type: "output_text", text }],
});
const update = (effort: string) => ({ type: "configuration_update", reasoning: { effort } });

describe("planStableOpenAIEffort", () => {
	it("pins the request-level effort to the baseline and carries changes as configuration_update items", () => {
		const state = createOpenAIEffortControlState<string>("session");

		const first = [user("one")];
		expect(planStableOpenAIEffort(state, first, "low")).toBe("low");
		expect(first).toEqual([user("one")]);

		// Same effort next turn: nothing is inserted.
		const second = [user("one"), assistant("msg_1", "a"), user("two")];
		expect(planStableOpenAIEffort(state, second, "low")).toBe("low");
		expect(second).toHaveLength(3);

		// Effort changes on a new user turn: request-level stays "low", the
		// update lands before the user message it applies to.
		const third = [user("one"), assistant("msg_1", "a"), user("two"), assistant("msg_2", "b"), user("three")];
		expect(planStableOpenAIEffort(state, third, "high")).toBe("low");
		expect(third.map(item => item.type ?? item.role)).toEqual([
			"user",
			"message",
			"user",
			"message",
			"configuration_update",
			"user",
		]);
		expect(third[4]).toEqual(update("high"));

		// Replayed in position on the next request; the live response item's
		// output-only `status` does not disturb the anchor.
		const fourth = [
			user("one"),
			assistant("msg_1", "a"),
			user("two"),
			{ ...assistant("msg_2", "b"), status: "in_progress" },
			user("three"),
			assistant("msg_3", "c"),
			user("four"),
		];
		expect(planStableOpenAIEffort(state, fourth, "high")).toBe("low");
		expect(fourth[4]).toEqual(update("high"));
		expect(fourth.filter(item => item.type === "configuration_update")).toHaveLength(1);
	});

	it("appends the update after the latest tool result when the level changes inside a tool loop", () => {
		const state = createOpenAIEffortControlState<string>("session");
		planStableOpenAIEffort(state, [user("one")], "medium");

		const loop: TestItem[] = [
			user("one"),
			{ type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "{}" },
			{ type: "function_call_output", call_id: "call_1", output: "contents" },
		];
		expect(planStableOpenAIEffort(state, loop, "xhigh")).toBe("medium");
		expect(loop.at(-1)).toEqual(update("xhigh"));

		// A later change at a different position stays separate — never adjacent.
		const next: TestItem[] = [
			user("one"),
			{ type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "{}" },
			{ type: "function_call_output", call_id: "call_1", output: "contents" },
			assistant("msg_1", "done"),
			user("two"),
		];
		expect(planStableOpenAIEffort(state, next, "low")).toBe("medium");
		expect(next.map(item => item.type ?? item.role)).toEqual([
			"user",
			"function_call",
			"function_call_output",
			"configuration_update",
			"message",
			"configuration_update",
			"user",
		]);
	});

	it("drops a change that returns to the effort already in force at that position", () => {
		const state = createOpenAIEffortControlState<string>("session");
		planStableOpenAIEffort(state, [user("one")], "low");
		const turn = [user("one"), assistant("msg_1", "a"), user("two")];
		planStableOpenAIEffort(state, turn, "high");
		expect(turn).toHaveLength(4);

		// Toggled back before the request went out: the redundant item is gone.
		const again = [user("one"), assistant("msg_1", "a"), user("two")];
		expect(planStableOpenAIEffort(state, again, "low")).toBe("low");
		expect(again).toHaveLength(3);
	});

	it("re-baselines from the requested effort when the history under a transition is rewritten", () => {
		const state = createOpenAIEffortControlState<string>("session");
		planStableOpenAIEffort(state, [user("one")], "low");
		planStableOpenAIEffort(state, [user("one"), assistant("msg_1", "a"), user("two")], "high");

		// Compaction replaced the transcript: no stale update is replayed and the
		// request-level effort becomes the live one.
		const compacted = [user("summary"), user("three")];
		expect(planStableOpenAIEffort(state, compacted, "high")).toBe("high");
		expect(compacted).toHaveLength(2);
		expect(state.baseEffort).toBe("high");
	});
});

describe("openai-codex configuration_update", () => {
	const TEST_INSTALLATION_ID = "00000000-0000-4000-8000-000000000001";

	beforeEach(() => {
		vi.spyOn(piUtils, "getInstallId").mockReturnValue(TEST_INSTALLATION_ID);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	function turnContext(messages: Context["messages"]): Context {
		return { systemPrompt: ["You are a helpful assistant."], messages };
	}

	const firstUser = { role: "user" as const, content: "one", timestamp: 1 };
	const firstAssistant = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "a" }],
		api: "openai-codex-responses" as const,
		provider: "openai-codex",
		model: "gpt-6-astra",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: 2,
	};
	const secondUser = { role: "user" as const, content: "two", timestamp: 3 };
	const secondAssistant = { ...firstAssistant, content: [{ type: "text" as const, text: "b" }], timestamp: 4 };

	/** User turns and `configuration_update` items, in wire order. */
	const shape = (input: readonly { type?: string | null; role?: string | null }[] | undefined) =>
		(input ?? []).flatMap<unknown>(item =>
			item.type === "configuration_update" ? [item] : item.role === "user" ? ["user"] : [],
		);

	it("plans side requests against a copy of the parent's updates", async () => {
		const model = createCodexModel("gpt-6-astra");
		const providerSessionState = new Map<string, ProviderSessionState>();
		const parent = { apiKey: "token", sessionId: "astra-parent", providerSessionState };
		const side = { ...parent, sessionId: "astra-parent:side:1", parentSessionId: "astra-parent" };
		const history = [firstUser, firstAssistant, secondUser, secondAssistant];
		const sidePrompt = { role: "user" as const, content: "side", timestamp: 5 };

		await buildTransformedCodexRequestBody(model, turnContext([firstUser]), { ...parent, reasoning: "high" });
		const parentFollowUp = await buildTransformedCodexRequestBody(
			model,
			turnContext([firstUser, firstAssistant, secondUser]),
			{ ...parent, reasoning: "medium" },
		);
		const plain = await buildTransformedCodexRequestBody(model, turnContext([...history, sidePrompt]), {
			...side,
			reasoning: "medium",
		});
		const minimized = await buildTransformedCodexRequestBody(model, turnContext([...history, sidePrompt]), {
			...side,
			reasoning: "medium",
			minimizeEffort: true,
		});
		const parentNext = await buildTransformedCodexRequestBody(
			model,
			turnContext([...history, { role: "user", content: "three", timestamp: 6 }]),
			{ ...parent, reasoning: "medium" },
		);

		for (const body of [parentFollowUp, plain, minimized, parentNext]) expect(body.reasoning?.effort).toBe("high");
		expect(shape(parentFollowUp.input)).toEqual(["user", update("medium"), "user"]);
		expect(shape(plain.input)).toEqual(["user", update("medium"), "user", "user"]);
		expect(shape(minimized.input)).toEqual(["user", update("medium"), "user", update("low"), "user"]);
		// Neither side request recorded its effort in the parent's state.
		expect(shape(parentNext.input)).toEqual(["user", update("medium"), "user", "user"]);
	});

	it("keeps a minimized side request at the requested effort when the parent has no baseline", async () => {
		// Lowering the request-level effort would forfeit the cached prefix.
		const body = await buildTransformedCodexRequestBody(createCodexModel("gpt-6-astra"), turnContext([firstUser]), {
			apiKey: "token",
			sessionId: "fresh:side:1",
			parentSessionId: "fresh",
			providerSessionState: new Map<string, ProviderSessionState>(),
			reasoning: "high",
			minimizeEffort: true,
		});
		expect(body.reasoning?.effort).toBe("high");
		expect(shape(body.input)).toEqual(["user"]);
	});

	it("keeps reasoning.effort stable for gpt-6-astra and inserts the update before the new user turn", async () => {
		const model = createCodexModel("gpt-6-astra");
		const providerSessionState = new Map<string, ProviderSessionState>();
		const options = { apiKey: "token", sessionId: "astra-session", providerSessionState };

		const first = await buildTransformedCodexRequestBody(model, turnContext([firstUser]), {
			...options,
			reasoning: "low",
		});
		expect(first.reasoning?.effort).toBe("low");

		const second = await buildTransformedCodexRequestBody(
			model,
			turnContext([firstUser, firstAssistant, secondUser]),
			{ ...options, reasoning: "high" },
		);
		expect(second.reasoning?.effort).toBe("low");
		const input = second.input ?? [];
		const updateIndex = input.findIndex(item => item.type === "configuration_update");
		expect(updateIndex).toBeGreaterThan(0);
		expect(input[updateIndex]).toEqual(update("high"));
		expect(input[updateIndex + 1]?.role).toBe("user");
	});

	it("sends the changed effort at the request level for models without configuration_update", async () => {
		const model = createCodexModel("gpt-5.6-sol");
		const providerSessionState = new Map<string, ProviderSessionState>();
		const options = { apiKey: "token", sessionId: "sol-session", providerSessionState };

		await buildTransformedCodexRequestBody(model, turnContext([firstUser]), { ...options, reasoning: "low" });
		const second = await buildTransformedCodexRequestBody(
			model,
			turnContext([firstUser, firstAssistant, secondUser]),
			{ ...options, reasoning: "high" },
		);
		expect(second.reasoning?.effort).toBe("high");
		expect(second.input?.some(item => item.type === "configuration_update")).toBe(false);
	});

	it("sends the changed effort at the request level for a Codex-transport endpoint that opts out", async () => {
		// A custom Codex-compatible proxy serving the gpt-6-astra id but rejecting
		// the item type: the models.yml override must switch the update off.
		const model = createCodexModel("gpt-6-astra", {
			provider: "cc-switch",
			baseUrl: "http://127.0.0.1:8080/v1",
			compat: { supportsConfigurationUpdate: false },
		});
		const providerSessionState = new Map<string, ProviderSessionState>();
		const options = { apiKey: "token", sessionId: "cc-switch-session", providerSessionState };

		await buildTransformedCodexRequestBody(model, turnContext([firstUser]), { ...options, reasoning: "low" });
		const second = await buildTransformedCodexRequestBody(
			model,
			turnContext([firstUser, firstAssistant, secondUser]),
			{ ...options, reasoning: "high" },
		);
		expect(second.reasoning?.effort).toBe("high");
		expect(second.input?.some(item => item.type === "configuration_update")).toBe(false);
	});
});
