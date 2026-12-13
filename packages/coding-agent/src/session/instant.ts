import type { Model } from "@oh-my-pi/pi-ai";

export interface InstantTarget { provider: string; modelId: string }
export interface InstantState {
	status: "available" | "exhausted" | "recharge_required" | "suspended" | "budget_paused" | "unknown";
	nextRefreshAt?: number;
	mainAgent?: InstantTarget;
}
interface InstantHost {
	initial(explicit: boolean): "new" | "instant" | "existing";
	choice(instant: boolean): void;
	mainAgent(): string | undefined;
	snapshot(refresh: boolean): Promise<InstantState | null>;
	exhausted(id: string, state: InstantState, confirm: (target: InstantTarget) => Promise<unknown>): Promise<void>;
}
export const INSTANT_SELECTOR = "cgs-openai/cgs-instant";
export function instantHost(): InstantHost | undefined {
	return Reflect.get(globalThis, Symbol.for("cgscli.instant"));
}
export function isInstant(model: Model | undefined): boolean {
	return model?.provider === "cgs-openai" && model.id === "cgs-instant" && model.capabilities?.instant === true;
}
export function instantHeaders(segment: string, headers?: Record<string, string>): Record<string, string> {
	return { ...headers, "X-CGS-Instant-Session": segment };
}
export class InstantError extends Error {
	constructor(readonly code: `instant_${string}`, message: string) {
		super(message);
	}
}
