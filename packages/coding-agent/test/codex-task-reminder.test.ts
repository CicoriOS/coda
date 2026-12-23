import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Model } from "@oh-my-pi/pi-ai";
import {
	applyTaskReminder,
	CGS_TASK_REMINDER_HOOK,
	markTaskStartMessage,
	withTaskReminderTransform,
} from "@oh-my-pi/pi-coding-agent/session/codex-task-reminder";

const REMINDER = "\n\n<system-reminder>\ncall todo\n</system-reminder>";
const codexModel = { provider: "cgs-codex", id: "gpt-5.6-sol" } as Model;
const anthropicModel = { provider: "anthropic", id: "claude-sonnet-4-5" } as Model;

function installHook(hook: (request: { provider: string; model: string; todoAvailable: boolean }) => string | undefined): () => void {
	const prior = Object.getOwnPropertyDescriptor(globalThis, CGS_TASK_REMINDER_HOOK);
	Reflect.set(globalThis, CGS_TASK_REMINDER_HOOK, hook);
	return () => {
		if (prior) Object.defineProperty(globalThis, CGS_TASK_REMINDER_HOOK, prior);
		else Reflect.deleteProperty(globalThis, CGS_TASK_REMINDER_HOOK);
	};
}

function textOf(message: AgentMessage): string {
	if (!("content" in message)) return "";
	if (typeof message.content === "string") return message.content;
	const parts: string[] = [];
	for (const part of message.content) {
		if (part.type === "text") parts.push(part.text);
	}
	return parts.join("\n");
}

function userTask(text: string): Extract<AgentMessage, { role: "user" }> {
	return { role: "user", content: text, timestamp: 1 };
}

describe("CGS task reminder", () => {
	it("appends the hook suffix to a task-start message without mutating the source", () => {
		const restore = installHook(() => REMINDER);
		try {
			const message = userTask("fix the parser");
			const source = [message];
			markTaskStartMessage(message);

			const outbound = applyTaskReminder(source, { model: codexModel, todoAvailable: true });

			expect(outbound).not.toBe(source);
			expect(textOf(outbound[0]!)).toBe(`fix the parser${REMINDER}`);
			// The stored message and its content remain exactly as authored.
			expect(message.content).toBe("fix the parser");
			expect(textOf(message)).toBe("fix the parser");
		} finally {
			restore();
		}
	});

	it("keeps images in place and appends the suffix to the last text part", () => {
		const restore = installHook(() => REMINDER);
		try {
			const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
			const message: AgentMessage = {
				role: "user",
				content: [{ type: "text", text: "inspect this" }, image],
				timestamp: 1,
			};
			markTaskStartMessage(message);

			const outbound = applyTaskReminder([message], { model: codexModel, todoAvailable: true });
			const content = outbound[0]?.role === "user" ? outbound[0].content : undefined;
			if (!Array.isArray(content)) throw new Error("Expected array content");
			expect(content).toHaveLength(2);
			expect(content[0]).toEqual({ type: "text", text: `inspect this${REMINDER}` });
			expect(content[1]).toEqual(image);
			expect(message.content).toHaveLength(2);
			expect(message.content[0]).toEqual({ type: "text", text: "inspect this" });
		} finally {
			restore();
		}
	});

	it("keeps each delivered task's suffix stable and adds none to a steer", () => {
		const restore = installHook(() => REMINDER);
		try {
			const firstTask = userTask("first task");
			const currentTask = userTask("current task");
			const steer: AgentMessage = { role: "user", content: "adjust this", timestamp: 2, steering: true };
			markTaskStartMessage(firstTask);

			const firstRequest = applyTaskReminder([firstTask], { model: codexModel, todoAvailable: true });
			markTaskStartMessage(currentTask);
			const laterRequest = applyTaskReminder([firstTask, steer, currentTask], {
				model: codexModel,
				todoAvailable: true,
			});

			// The earlier task's outbound bytes do not change when a new task arrives.
			expect(textOf(laterRequest[0]!)).toBe(textOf(firstRequest[0]!));
			expect(textOf(laterRequest[0]!)).toBe(`first task${REMINDER}`);
			expect(textOf(laterRequest[1]!)).toBe("adjust this");
			expect(textOf(laterRequest[2]!)).toBe(`current task${REMINDER}`);
		} finally {
			restore();
		}
	});

	it("is a no-op on a stock omp with no extension hook", () => {
		const message = userTask("fix the parser");
		const source = [message];
		markTaskStartMessage(message);
		expect(applyTaskReminder(source, { model: codexModel, todoAvailable: true })).toBe(source);
	});

	it("leaves the request untouched for another provider or without the todo tool", () => {
		const restore = installHook(({ provider, todoAvailable }) =>
			provider === "cgs-codex" && todoAvailable ? REMINDER : undefined,
		);
		try {
			const message = userTask("fix the parser");
			markTaskStartMessage(message);

			expect(applyTaskReminder([message], { model: anthropicModel, todoAvailable: true })[0]).toBe(message);
			expect(applyTaskReminder([message], { model: codexModel, todoAvailable: false })[0]).toBe(message);
		} finally {
			restore();
		}
	});

	it("is idempotent across retries: the same source always yields exactly one identical suffix", () => {
		const restore = installHook(() => REMINDER);
		try {
			const message = userTask("fix the parser");
			markTaskStartMessage(message);
			const request = { model: codexModel, todoAvailable: true };

			const first = applyTaskReminder([message], request);
			const retry = applyTaskReminder([message], request);

			expect(textOf(first[0]!)).toBe(textOf(retry[0]!));
			expect(textOf(first[0]!).split("<system-reminder>")).toHaveLength(2);
			expect(textOf(message)).toBe("fix the parser");
		} finally {
			restore();
		}
	});

	it("wraps a context transform with per-request request facts", async () => {
		const restore = installHook(({ provider, todoAvailable }) =>
			provider === "cgs-codex" && todoAvailable ? REMINDER : undefined,
		);
		try {
			const message = userTask("fix the parser");
			markTaskStartMessage(message);
			let todoAvailable = false;
			let emitted: AgentMessage[] = [];
			const transform = withTaskReminderTransform(
				async messages => {
					emitted = messages;
					return messages;
				},
				() => ({ model: codexModel, todoAvailable }),
			);

			await transform([message]);
			expect(textOf(emitted[0]!)).toBe("fix the parser");

			todoAvailable = true;
			await transform([message]);
			expect(textOf(emitted[0]!)).toBe(`fix the parser${REMINDER}`);
		} finally {
			restore();
		}
	});
});
