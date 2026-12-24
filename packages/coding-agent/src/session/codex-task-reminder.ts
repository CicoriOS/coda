import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";

/**
 * Private CGS extension hook (ADR 0063). The CGS extension registers a
 * formatter under this symbol; a stock omp never has one, so this module is a
 * no-op there. omp supplies request facts (actual provider, model, and whether
 * `todo` is exposed for the request) and the formatter decides whether this
 * request gets a reminder and what it says.
 */
export const CGS_TASK_REMINDER_HOOK = Symbol.for("cgscli.taskReminder");

export interface CgsTaskReminderRequest {
	provider: string;
	model: string;
	/** Whether the `todo` tool is actually exposed to this request. */
	todoAvailable: boolean;
}

export type CgsTaskReminderHook = (request: CgsTaskReminderRequest) => string | undefined;

/**
 * User-authored messages that started a new task. Marking never touches the
 * message: the transcript, session file, and caller-owned objects stay exactly
 * as authored (including images). The outbound copy is made per request.
 */
const taskStartMessages = new WeakSet<AgentMessage>();

/** Record `message` as the user prompt that started a new task. */
export function markTaskStartMessage(message: AgentMessage): void {
	taskStartMessages.add(message);
}

function readTaskReminderHook(): CgsTaskReminderHook | undefined {
	const hook = Reflect.get(globalThis, CGS_TASK_REMINDER_HOOK);
	return typeof hook === "function" ? (hook as CgsTaskReminderHook) : undefined;
}

/**
 * Append `suffix` at the tail of the message's user-authored text. String
 * content is concatenated; array content extends its last text part so the
 * suffix stays contiguous with the user's prose, and every other part (images
 * included) keeps its position. Returns the original message when it carries
 * no user text.
 */
function appendTaskReminderSuffix(message: AgentMessage, suffix: string): AgentMessage {
	if (message.role !== "user" && message.role !== "custom") return message;
	if (typeof message.content === "string") {
		return { ...message, content: message.content + suffix };
	}
	if (!Array.isArray(message.content)) return message;
	const content = message.content.slice();
	const lastTextIndex = content.findLastIndex(part => part.type === "text");
	const lastText = lastTextIndex < 0 ? undefined : content[lastTextIndex];
	if (!lastText || lastText.type !== "text") return message;
	content[lastTextIndex] = { ...lastText, text: lastText.text + suffix };
	return Object.assign({}, message, { content });
}

/**
 * Every marked task-start message in the outbound user context carries exactly
 * one reminder suffix. Each new task therefore leaves the earlier task's bytes
 * untouched, keeping the provider prompt-cache prefix stable; a steer/aside is
 * unmarked and carries none. Marking happens only for a delivered task prompt
 * (direct or the final qualifying user message of a follow-up batch), so a
 * retry or replay recomputes the exact same text instead of stacking another
 * reminder. The source array and messages are never mutated; the array and only
 * marked messages are copied lazily on the first hit.
 */
export function applyTaskReminder(
	messages: AgentMessage[],
	request: { model: Model | undefined; todoAvailable: boolean },
): AgentMessage[] {
	const hook = readTaskReminderHook();
	const model = request.model;
	if (!hook || !model) return messages;

	let suffix: string | undefined;
	try {
		suffix = hook({ provider: model.provider, model: model.id, todoAvailable: request.todoAvailable });
	} catch {
		return messages;
	}
	if (typeof suffix !== "string" || suffix.length === 0) return messages;

	let annotated: AgentMessage[] | undefined;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (!message || !taskStartMessages.has(message)) continue;
		annotated ??= messages.slice();
		annotated[index] = appendTaskReminderSuffix(message, suffix);
	}
	return annotated ?? messages;
}

export type TaskReminderTransformContext = (
	messages: AgentMessage[],
	signal?: AbortSignal,
) => Promise<AgentMessage[]>;

/**
 * Wrap a context transform so every request reads the current task facts.
 * The resolver runs per request, keeping provider switches and tool roster
 * changes live.
 */
export function withTaskReminderTransform(
	transform: TaskReminderTransformContext,
	resolve: () => { model: Model | undefined; todoAvailable: boolean },
): TaskReminderTransformContext {
	return async (messages, signal) => transform(applyTaskReminder(messages, resolve()), signal);
}
