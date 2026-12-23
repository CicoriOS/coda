import type { SessionEntry } from "./session-entries";

export interface DesktopPolicy {
	threshold_percent: number;
	tool_use_threshold: number;
	idle_seconds: number;
	mode: "snapcompact" | "soft";
}

export interface DesktopController {
	policies: Record<string, DesktopPolicy>;
	available: () => boolean;
	output: (event: object) => void;
}

export function desktopPolicy(model: { provider: string; id: string; contextWindow: number | null }, policies: DesktopController["policies"]) {
	if (model.contextWindow === null || model.contextWindow <= 0) return;
	if (!/^cgs-(?:claude|codex|antigravity|openai)$/.test(model.provider)) {
		return { threshold_percent: model.contextWindow >= 1_000_000 ? 40 : 75,
			tool_use_threshold: 20, idle_seconds: 1800, mode: "snapcompact" as const };
	}
	if (!Object.hasOwn(policies, model.id)) return;
	const p = policies[model.id];
	if (!p || !Number.isInteger(p.threshold_percent) || p.threshold_percent < 1 || p.threshold_percent > 100 ||
		!Number.isSafeInteger(p.tool_use_threshold) || p.tool_use_threshold < 1 ||
		!Number.isSafeInteger(p.idle_seconds) || p.idle_seconds < 1 ||
		(p.mode !== "soft" && p.mode !== "snapcompact")) return;
	return p;
}

export type Boundary = "idle" | "tools" | "settled";

/** Only persisted results count, so replay, progress frames and inactive branches are invisible. */
export function compactDecision(policy: DesktopPolicy, boundary: Boundary, used: number, window: number,
	branch: readonly SessionEntry[], now: number) {
	if (!(window > 0 && used > 0 && Number.isFinite(window) && Number.isFinite(used))) return;
	const context = boundary !== "idle" && used * 100 >= window * policy.threshold_percent;
	if (!context && (used < 16_000 || boundary === "settled")) return;
	let anchor: string | undefined;
	let tools = 0;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "compaction") break;
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role !== "assistant" && message.role !== "user" && message.role !== "toolResult") continue;
		if (!anchor) {
			anchor = entry.id;
			if (boundary === "settled" && (message.role !== "assistant" || message.stopReason !== "stop")) return;
			if (context) return { anchor, reason: "context" };
			if (boundary === "idle") {
				if (now - Date.parse(entry.timestamp) >= policy.idle_seconds * 1000) return { anchor, reason: "idle" };
				return;
			}
		}
		if (message.role === "toolResult" && ++tools >= policy.tool_use_threshold) return { anchor, reason: "tools" };
	}
}
