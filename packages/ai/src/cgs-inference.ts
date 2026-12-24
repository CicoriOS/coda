import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { EdgeEvidence } from "@cgscli/wire";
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
export const cgsInference = globals[key] ??= new AsyncLocalStorage<CgsInference>();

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

export function cgsFailure(message: AssistantMessage, state = cgsInference.getStore()): void {
	if (!state || message.stopReason !== "error" || message.errorCode === "instant_quota_exhausted") return;
	if (state.unsafe) state.stop ??= "replay_forbidden";
	if (state.sent >= state.limit) state.stop ??= "retry_budget_exhausted";
	if (!state.stop) return;
	message.retryStopped = true;
	message.errorCode = state.stop;
	if (state.stop === "edge_unavailable") {
		message.errorMessage = t("coda.edge.unavailable");
	} else if (state.edge) {
		message.errorMessage = t("coda.edge.failure", { code: String(state.edge.edge_code) });
	} else if (state.stop === "account_unavailable") {
		message.errorMessage = t("coda.auth.unavailable");
	} else if (state.stop === "token_revoked") {
		message.errorMessage = t("coda.auth.expired", { brand: CHORUS });
	} else if (state.stop === "replay_forbidden" || state.stop === "retry_budget_exhausted") {
		if (!message.errorMessage?.endsWith("Retries stopped.")) {
			message.errorMessage = `${message.errorMessage ?? message.model} Retries stopped.`;
		}
	} else {
		message.errorMessage = `${message.model}: model unavailable; retries stopped (${state.stop}).`;
	}
}
