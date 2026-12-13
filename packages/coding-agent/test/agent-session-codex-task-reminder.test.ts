import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Model, TextContent, ToolCall } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	applyTaskReminder,
	CGS_TASK_REMINDER_HOOK,
	withTaskReminderTransform,
} from "@oh-my-pi/pi-coding-agent/session/codex-task-reminder";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const REMINDER = "\n\n<system-reminder>\ncall todo for this task\n</system-reminder>";

function model(provider: string): Model {
	return buildModel({
		id: "mock",
		name: "mock",
		api: "openai-completions",
		provider,
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	}) as Model;
}

function tool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: type({}),
		execute: async () => ({ content: [{ type: "text" as const, text: `${name} ok` }] }),
	};
}

function toolCallMessage(name: string, args: Record<string, unknown>): AssistantMessage {
	const toolCall: ToolCall = { type: "toolCall", id: `call_${name}`, name, arguments: args };
	return {
		role: "assistant",
		content: [toolCall],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

function textOf(message: unknown): string {
	if (!message || typeof message !== "object" || !("content" in message)) return "";
	const content: unknown = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content as Array<{ type?: string; text?: string }>) {
		if (part.type === "text" && typeof part.text === "string") parts.push(part.text);
	}
	return parts.join("\n");
}

function userTexts(context: Context | undefined): string[] {
	const texts: string[] = [];
	for (const message of context?.messages ?? []) {
		if (message.role === "user") texts.push(textOf(message));
	}
	return texts;
}

describe("AgentSession CGS task reminder", () => {
	let session: AgentSession | undefined;
	let restoreHook: (() => void) | undefined;
	let previousNoTitle: string | undefined;

	beforeAll(() => {
		previousNoTitle = Bun.env.PI_NO_TITLE;
		Bun.env.PI_NO_TITLE = "1";
	});

	afterAll(() => {
		if (previousNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
		else Bun.env.PI_NO_TITLE = previousNoTitle;
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
		restoreHook?.();
		restoreHook = undefined;
	});

	function installHook(): void {
		const prior = Object.getOwnPropertyDescriptor(globalThis, CGS_TASK_REMINDER_HOOK);
		Reflect.set(globalThis, CGS_TASK_REMINDER_HOOK, (request: { provider: string; todoAvailable: boolean }) =>
			request.provider === "cgs-codex" && request.todoAvailable ? REMINDER : undefined,
		);
		restoreHook = () => {
			if (prior) Object.defineProperty(globalThis, CGS_TASK_REMINDER_HOOK, prior);
			else Reflect.deleteProperty(globalThis, CGS_TASK_REMINDER_HOOK);
		};
	}

	function setup(options: { provider?: string; todo?: boolean } = {}): {
		session: AgentSession;
		requests: Context[];
		streams: AssistantMessageEventStream[];
		waitForRequests: (count: number) => Promise<void>;
		respond: (stream: AssistantMessageEventStream, message: AssistantMessage) => void;
	} {
		const provider = options.provider ?? "cgs-codex";
		const todo = options.todo ?? true;
		const tools = todo ? [tool("todo"), tool("bash")] : [tool("bash")];
		const requests: Context[] = [];
		const streams: AssistantMessageEventStream[] = [];
		let nextRequest = Promise.withResolvers<void>();
		let agent: Agent;
		agent = new Agent({
			initialState: { model: model(provider), systemPrompt: ["Test"], tools, messages: [] },
			getApiKey: () => "test-key",
			convertToLlm,
			transformContext: withTaskReminderTransform(async messages => messages, () => ({
				model: agent.state.model,
				todoAvailable: agent.state.tools.some(candidate => candidate.name === "todo"),
			})),
			streamFn: (_model, context) => {
				requests.push({
					systemPrompt: [...(context.systemPrompt ?? [])],
					messages: structuredClone(context.messages),
					tools: context.tools ? [...context.tools] : undefined,
				});
				const stream = new AssistantMessageEventStream();
				streams.push(stream);
				nextRequest.resolve();
				nextRequest = Promise.withResolvers<void>();
				return stream;
			},
		});
		const instance = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"todo.enabled": todo,
				"todo.eager": "default",
				"todo.reminders": false,
			}),
			modelRegistry: { getApiKey: async () => "test-key" } as unknown as ModelRegistry,
			toolRegistry: new Map(tools.map(candidate => [candidate.name, candidate])),
			builtInToolNames: tools.map(candidate => candidate.name),
		});
		session = instance;
		return {
			session: instance,
			requests,
			streams,
			waitForRequests: async count => {
				while (requests.length < count) await nextRequest.promise;
			},
			respond: (stream, message) => {
				stream.push({ type: "start", partial: message });
				const text = message.content.find(part => part.type === "text");
				if (text?.type === "text") {
					stream.push({ type: "text_delta", contentIndex: 0, delta: text.text, partial: message });
				}
				stream.push({
					type: "done",
					reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
					message,
				});
			},
		};
	}

	it("appends once to each ordinary user task without changing stored history", async () => {
		installHook();
		const fixture = setup();
		const run = fixture.session.prompt("first task");
		await fixture.waitForRequests(1);
		fixture.respond(fixture.streams[0]!, createAssistantMessage("done"));
		await run;

		expect(fixture.requests).toHaveLength(1);
		expect(userTexts(fixture.requests[0]).at(-1)).toBe(`first task${REMINDER}`);
		// The stored transcript carries the user's original text, not the outbound annotation.
		const storedUser = fixture.session.messages.findLast(message => message.role === "user");
		expect(textOf(storedUser)).toBe("first task");
		expect(JSON.stringify(fixture.session.messages)).not.toContain("<system-reminder>");
		expect(fixture.session.formatSessionAsText()).not.toContain("<system-reminder>");

		const next = fixture.session.prompt("another task after completion");
		await fixture.waitForRequests(2);
		fixture.respond(fixture.streams[1]!, createAssistantMessage("done again"));
		await next;

		expect(userTexts(fixture.requests[1])).toEqual([
			`first task${REMINDER}`,
			`another task after completion${REMINDER}`,
		]);
		expect(textOf(fixture.session.messages.findLast(message => message.role === "user"))).toBe(
			"another task after completion",
		);
	});

	it("appends the reminder to an admitted queued follow-up task and preserves the superseded task's suffix", async () => {
		installHook();
		const fixture = setup();
		const run = fixture.session.prompt("first task");
		await fixture.waitForRequests(1);
		await fixture.session.followUp("second task");
		fixture.respond(fixture.streams[0]!, createAssistantMessage("first done"));
		await fixture.waitForRequests(2);

		const followUpRequest = fixture.requests[1]!;
		expect(userTexts(followUpRequest).at(-1)).toBe(`second task${REMINDER}`);
		// The first task keeps the exact suffix it was delivered with; the new task adds its own.
		expect(userTexts(followUpRequest).find(text => text.includes("first task"))).toBe(`first task${REMINDER}`);
		expect(userTexts(followUpRequest).filter(text => text.includes("<system-reminder>"))).toHaveLength(2);

		fixture.respond(fixture.streams[1]!, createAssistantMessage("second done"));
		await run;
		await fixture.session.waitForIdle();
		expect(JSON.stringify(fixture.session.messages)).not.toContain("<system-reminder>");
	});

	it("marks only the final qualifying user prompt of a follow-up batch", async () => {
		installHook();
		const fixture = setup();
		const first: AgentMessage = { role: "user", content: "batch first", timestamp: 1 };
		const second: AgentMessage = { role: "user", content: "batch second", timestamp: 2 };
		const preparation = await fixture.session.agent.prepareQueuedMessages?.(
			[first, second],
			new AbortController().signal,
			"followUp",
		);
		if (!preparation) throw new Error("Expected a queued preparation");
		const additional = preparation.commit();
		if (additional === undefined) throw new Error("Expected the batch to be admitted");

		const outbound = applyTaskReminder([first, second, ...additional], {
			model: fixture.session.agent.state.model,
			todoAvailable: true,
		});
		expect(textOf(outbound[0])).toBe("batch first");
		expect(textOf(outbound[1])).toBe(`batch second${REMINDER}`);
	});

	it("does not annotate a steer delivered mid-task; the task bytes stay identical on replay", async () => {
		installHook();
		const fixture = setup();
		const run = fixture.session.prompt("task with a tool");
		await fixture.waitForRequests(1);
		const firstTaskText = userTexts(fixture.requests[0]).at(-1);

		await fixture.session.steer("adjust this");
		fixture.respond(fixture.streams[0]!, toolCallMessage("bash", {}));
		await fixture.waitForRequests(2);

		const steeredRequest = fixture.requests[1]!;
		const texts = userTexts(steeredRequest);
		// The steering message itself stays clean; the task prompt keeps one identical reminder.
		expect(texts.find(text => text.includes("adjust this"))).not.toContain("<system-reminder>");
		const replayTaskText = texts.find(text => text.includes("task with a tool"));
		expect(replayTaskText).toBe(firstTaskText);
		expect(replayTaskText?.split("<system-reminder>")).toHaveLength(2);

		fixture.respond(fixture.streams[1]!, createAssistantMessage("done"));
		await run;
		await fixture.session.waitForIdle();
		expect(JSON.stringify(fixture.session.messages)).not.toContain("<system-reminder>");
	});

	it("does not annotate an automatic continuation prompt", async () => {
		installHook();
		const fixture = setup();
		const run = fixture.session.prompt("continue the work", { synthetic: true });
		await fixture.waitForRequests(1);
		fixture.respond(fixture.streams[0]!, createAssistantMessage("done"));
		await run;

		for (const message of fixture.requests[0]!.messages) {
			expect(textOf(message)).not.toContain("<system-reminder>");
		}
	});

	it("leaves other providers and requests without the todo tool unannotated", async () => {
		installHook();
		const otherProvider = setup({ provider: "anthropic" });
		const otherRun = otherProvider.session.prompt("other provider task");
		await otherProvider.waitForRequests(1);
		otherProvider.respond(otherProvider.streams[0]!, createAssistantMessage("done"));
		await otherRun;
		expect(userTexts(otherProvider.requests[0])).toEqual(["other provider task"]);
		await otherProvider.session.dispose();
		session = undefined;

		const noTodo = setup({ todo: false });
		const noTodoRun = noTodo.session.prompt("no todo task");
		await noTodo.waitForRequests(1);
		noTodo.respond(noTodo.streams[0]!, createAssistantMessage("done"));
		await noTodoRun;
		expect(userTexts(noTodo.requests[0])).toEqual(["no todo task"]);
	});

	it("preserves images while appending the reminder at the tail of the outbound user text", async () => {
		installHook();
		const fixture = setup();
		const image = {
			type: "image" as const,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
			mimeType: "image/png",
		};
		const run = fixture.session.prompt("inspect this", { images: [image] });
		await fixture.waitForRequests(1);
		fixture.respond(fixture.streams[0]!, createAssistantMessage("done"));
		await run;

		const outbound = fixture.requests[0]!.messages.at(-1);
		if (!outbound || !("content" in outbound) || typeof outbound.content === "string") {
			throw new Error("Expected array user content");
		}
		const outboundText = outbound.content.filter((part): part is TextContent => part.type === "text");
		expect(outboundText).toEqual([{ type: "text", text: `inspect this${REMINDER}` }]);
		// Compare at the reminder boundary: session admission may re-encode the image
		// before storing it, but annotation must not drop or alter those bytes.
		const stored = fixture.session.messages.findLast(message => message.role === "user");
		if (!stored || !("content" in stored) || typeof stored.content === "string") {
			throw new Error("Expected stored array content");
		}
		expect(stored.content).toHaveLength(2);
		expect(stored.content[0]).toEqual({ type: "text", text: "inspect this" });
		const storedImage = stored.content[1];
		if (storedImage?.type !== "image") throw new Error("Expected an image in the stored user message");
		const outboundImages = outbound.content.filter(part => part.type === "image");
		expect(outboundImages).toHaveLength(1);
		expect(outboundImages[0]).toMatchObject({ data: storedImage.data, mimeType: storedImage.mimeType });
	});
});
