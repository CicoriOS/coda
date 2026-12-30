import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { type EdgeEvidence, isInferenceTerminal } from "@cgscli/wire";
import { CHORUS, t } from "@oh-my-pi/pi-utils/coda-i18n";
import type { AssistantMessage } from "./types";

// The separately bundled extension owns the physical send counter (ADR 0109).
// Share only this invocation, never a global "current model" or a session id.
export interface CgsInference {
	id: string;
	edge?: EdgeEvidence;
	failureSource?: "edge" | "chorus" | "unknown";
	/** Opaque transport slot, independent of provider identity and of the retry budget. */
	contextId?: string;
	owner?: string;
	retain?: boolean;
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
export const cgsInference = (globals[key] ??= new AsyncLocalStorage<CgsInference>());

const contextSalt = randomBytes(32);

/** SDK and side jobs may have only a provider session key, not an AgentSession.
 * Bind once, before wire identity rotation, without sending the provider key. */
export function bindCgsContext(sessionId: string | undefined, retain: boolean): void {
	const state = cgsInference.getStore();
	if (!state) return;
	if (!retain) state.retain = false;
	if (sessionId && !state.contextId) {
		state.contextId = createHmac("sha256", contextSalt).update(sessionId).digest("hex");
	}
}

export function newCgsInference(maxAttempts = 4): CgsInference {
	return { id: randomUUID(), sent: 0, limit: Math.max(1, Math.min(maxAttempts, 4)), visited: new Set() };
}

export function cgsReplayForbidden(): boolean {
	const state = cgsInference.getStore();
	return !!state && !!(state.stop || state.unsafe || state.innerStopped || state.sent >= state.limit);
}

/** Survives persistence after the per-invocation transport state is gone. */
export function isCgsTerminalFailure(message: AssistantMessage): boolean {
	return message.stopReason === "error" &&
		(message.errorCode === "replay_forbidden" || isInferenceTerminal(message.errorCode));
}

export function cgsFailure(message: AssistantMessage, state = cgsInference.getStore()): void {
	if (!state || message.stopReason !== "error" || message.errorCode === "instant_quota_exhausted") return;
	if (isInferenceTerminal(message.errorCode)) state.stop ??= message.errorCode;
	if (isInferenceTerminal(state.stop)) state.unsafe = true;
	if (state.unsafe) state.stop ??= "replay_forbidden";
	if (state.sent >= state.limit) state.stop ??= "retry_budget_exhausted";
	if (!state.stop) return;
	message.retryStopped = true;
	message.errorCode = state.stop;
	if (isInferenceTerminal(state.stop)) {
		const key = state.stop === "chorus_backpressure" ? "common.inference.backpressure"
			: state.stop === "empty_upstream_response" ? "common.inference.empty"
			: state.stop === "sensitive_word_blocked" ? "common.inference.blocked"
			: state.stop === "sensitive_word_unavailable" ? "common.inference.unavailable"
			: state.stop === "gateway_replay_gap" ? "common.inference.gap"
			: "common.inference.unknown";
		message.errorMessage = t(key, { service: CHORUS });
		// Even a complete tool call before the rejected suffix is not authorized.
		if (message.content.some(block => block.type === "toolCall")) {
			message.content = message.content.filter(block => block.type !== "toolCall");
		}
	} else if (state.stop === "edge_unavailable") {
		message.errorMessage = t("coda.edge.unavailable");
	} else if (state.edge) {
		message.errorMessage = t("coda.edge.failure", { code: String(state.edge.edge_code) });
	} else if (state.stop === "account_unavailable") {
		message.errorMessage = t("coda.auth.unavailable");
	} else if (state.stop === "token_revoked") {
		message.errorMessage = t("coda.auth.expired", { brand: CHORUS });
	} else if (state.stop === "replay_forbidden") {
		message.errorMessage = t("common.inference.unknown");
	} else if (state.stop === "retry_budget_exhausted") {
		if (!message.errorMessage?.endsWith("Retries stopped.")) {
			message.errorMessage = `${message.errorMessage ?? message.model} Retries stopped.`;
		}
	} else {
		message.errorMessage = `${message.model}: model unavailable; retries stopped (${state.stop}).`;
	}
}
