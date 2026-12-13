import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { AssistantMessage } from "./types";

// The separately bundled extension owns the physical send counter (ADR 0109).
// Share only this invocation, never a global "current model" or a session id.
export interface CgsInference {
	id: string;
	sent: number;
	limit: number;
	visited: Set<string>;
	blocked?: (provider: string, id: string) => boolean;
	maxDelayMs?: number;
	retryAt?: number;
	innerStopped?: boolean;
	stop?: string;
	unsafe?: boolean;
	session?: boolean;
	chain?: string;
}

const key = Symbol.for("cgscli.inference");
const globals = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<CgsInference> };
export const cgsInference = globals[key] ??= new AsyncLocalStorage<CgsInference>();

export function newCgsInference(maxAttempts = 4): CgsInference {
	return { id: randomUUID(), sent: 0, limit: Math.max(1, Math.min(maxAttempts, 4)), visited: new Set() };
}

export function cgsReplayForbidden(): boolean {
	const state = cgsInference.getStore();
	return !!state && !!(state.stop || state.unsafe || state.innerStopped || state.sent >= state.limit);
}

export function cgsFailure(message: AssistantMessage, state = cgsInference.getStore()): void {
	if (!state || message.stopReason !== "error" || message.errorCode === "instant_quota_exhausted") return;
	if (state.unsafe) state.stop ??= "replay_forbidden";
	if (state.sent >= state.limit) state.stop ??= "retry_budget_exhausted";
	if (!state.stop) return;
	message.retryStopped = true;
	message.errorCode = state.stop;
	if (state.stop === "replay_forbidden" || state.stop === "retry_budget_exhausted") {
		if (!message.errorMessage?.endsWith("Retries stopped.")) {
			message.errorMessage = `${message.errorMessage ?? message.model} Retries stopped.`;
		}
	} else {
		message.errorMessage = `${message.model}: model unavailable; retries stopped (${state.stop}).`;
	}
}
