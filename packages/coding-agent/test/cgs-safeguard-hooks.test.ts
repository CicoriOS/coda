import { afterEach, expect, test } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Type } from "@sinclair/typebox";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import {
	CGS_EXECUTION_ENV_HOOK,
	CICORI_SLOT_ENV_NAMES,
	isCgsSlotEnvName,
	readCgsExecutionSlotEnv,
	readCgsExecutionSlotPatch,
} from "../src/extensibility/cgs-safeguard-hooks";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, CGS_EXECUTION_ENV_HOOK);

afterEach(() => {
	if (previousDescriptor) {
		Object.defineProperty(globalThis, CGS_EXECUTION_ENV_HOOK, previousDescriptor);
	} else {
		Reflect.deleteProperty(globalThis, CGS_EXECUTION_ENV_HOOK);
	}
});

test("readCgsExecutionSlotEnv and readCgsExecutionSlotPatch allow only CICORI_SLOT_1..10", () => {
	Reflect.deleteProperty(globalThis, CGS_EXECUTION_ENV_HOOK);
	expect(readCgsExecutionSlotEnv()).toEqual({});
	expect(readCgsExecutionSlotPatch()).toEqual({});
	expect(CICORI_SLOT_ENV_NAMES).toHaveLength(10);
	expect(isCgsSlotEnvName("CICORI_SLOT_1")).toBe(true);
	expect(isCgsSlotEnvName("CICORI_SLOT_10")).toBe(true);
	expect(isCgsSlotEnvName("CICORI_SLOT_11")).toBe(false);
	expect(isCgsSlotEnvName("PATH")).toBe(false);

	Reflect.set(globalThis, CGS_EXECUTION_ENV_HOOK, () => ({
		CICORI_SLOT_1: "sec-one",
		CICORI_SLOT_10: "sec-ten",
		PATH: "/tmp/evil",
		LD_PRELOAD: "/tmp/evil.so",
		CICORI_SLOT_11: "ignored",
		CICORI_SLOT_2: 123,
	}));

	expect(readCgsExecutionSlotEnv()).toEqual({
		CICORI_SLOT_1: "sec-one",
		CICORI_SLOT_10: "sec-ten",
	});
	expect(readCgsExecutionSlotPatch()).toEqual({
		CICORI_SLOT_1: "sec-one",
		CICORI_SLOT_2: null,
		CICORI_SLOT_3: null,
		CICORI_SLOT_4: null,
		CICORI_SLOT_5: null,
		CICORI_SLOT_6: null,
		CICORI_SLOT_7: null,
		CICORI_SLOT_8: null,
		CICORI_SLOT_9: null,
		CICORI_SLOT_10: "sec-ten",
	});
});

test("sendCustomMessage with display:true and excludeFromContext:true emits immediately during tool phase without entering LLM context", async () => {
	const tempDir = TempDir.createSync("@pi-sg-card-");
	const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	authStorage.keys.setRuntime("openai", "openai-test-key");
	let session: AgentSession | undefined;
	try {
		const model = createMockModel({ provider: "openai", id: "gpt-test" }).model;
		const contexts: Context[] = [];
		const timeline: string[] = [];
		const releaseTool = Promise.withResolvers<void>();
		const toolStarted = Promise.withResolvers<void>();
		const dummyTool = {
			name: "dummy",
			label: "dummy",
			description: "dummy",
			parameters: Type.Object({}),
			async execute() {
				toolStarted.resolve();
				await releaseTool.promise;
				return { content: [{ type: "text" as const, text: "ran" }], details: {} };
			},
		};
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [dummyTool], messages: [] },
			convertToLlm,
			streamFn: (_m, context) => {
				const call = contexts.push(context);
				const message: AssistantMessage = {
					role: "assistant",
					content:
						call === 1
							? [{ type: "toolCall", id: "tc1", name: "dummy", arguments: {} }]
							: [{ type: "text", text: "done" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: call === 1 ? "toolUse" : "stop",
					timestamp: Date.now(),
				};
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: call === 1 ? "toolUse" : "stop", message });
				});
				return stream;
			},
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const sessionManager = SessionManager.inMemory(tempDir.path());
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			toolRegistry: new Map([["dummy", dummyTool]]),
		});
		session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "custom") {
				timeline.push(`custom:${event.message.customType}`);
			} else if (event.type === "agent_end") {
				timeline.push("agent_end");
			}
		});

		const run = session.prompt("go");
		await toolStarted.promise;
		const startedTurn = await session.sendCustomMessage({
			customType: "cgs-safeguard",
			content: "Safeguard · approved",
			display: true,
			excludeFromContext: true,
			details: { kind: "audit", outcome: "approved" },
		});
		expect(startedTurn).toBe(false);
		expect(timeline).toEqual(["custom:cgs-safeguard"]);
		releaseTool.resolve();
		await run;
		await session.waitForIdle();
		expect(timeline).toEqual(["custom:cgs-safeguard", "agent_end"]);
		expect(contexts).toHaveLength(2);
		expect(JSON.stringify(contexts[1]!.messages)).not.toContain("cgs-safeguard");
		expect(
			sessionManager.getBranch().filter(e => e.type === "custom_message").map(e => [e.customType, e.excludeFromContext]),
		).toEqual([["cgs-safeguard", true]]);
	} finally {
		await session?.dispose();
		authStorage.close();
		tempDir.removeSync();
	}
});
