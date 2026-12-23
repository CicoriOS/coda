import type { Model } from "@oh-my-pi/pi-ai";
import { isCgsProvider } from "../../../cgs-currency";
/** Title-case a provider id for display (`openai-codex` → `Openai Codex`). */
export function formatProviderName(provider: string): string {
	// The CGS login and its four channels (cgs-claude, cgs-codex, ...) are one service to the user.
	if (isCgsProvider(provider)) return "Cicori Chorus";
	return provider
		.split(/[-_]/g)
		.map(part => (part ? part[0].toUpperCase() + part.slice(1) : ""))
		.join(" ");
}

export const SPECIAL = "Chorus Special";

// These labels never participate in registry lookups or persisted selectors.
export function modelGroup(model: Model): string {
	if (model.capabilities?.instant) return SPECIAL;
	return model.capabilities?.vendorName?.replace(/^cgs-/i, "") || channelLabel(model.provider);
}

function channelLabel(provider: string): string {
	switch (provider) {
		case "cgs-claude": return "Anthropic";
		case "cgs-antigravity": return "Google";
		case "cgs-codex": return "OpenAI";
		// An OpenAI-compatible transport does not establish the vendor of a BYOK model.
		case "cgs-openai": return formatProviderName(provider);
		default: return provider.replace(/^cgs-/, "");
	}
}

export function compareGroups(a: string, b: string): number {
	return Number(b === SPECIAL) - Number(a === SPECIAL) || a.localeCompare(b);
}

export function modelLabel(model: Model): string {
	if (!isCgsProvider(model.provider)) return model.id;
	if (model.capabilities?.instant) return "Instant";
	return (model.name || model.id).replace(/^cgs-/i, "");
}

export function modelTitle(model: Model): string {
	return `${modelGroup(model)}/${modelLabel(model)}`;
}

/** Missing models have no manifest entry. Keep the selector recognizable without exposing channel ids. */
export function selectorLabel(value: string): string {
	return value.replace(/\bcgs-openai\/cgs-instant\b/g, SPECIAL + "/Instant")
		// The shared completions channel does not identify a missing BYOK vendor.
		.replace(/\bcgs-openai\//g, "")
		.replace(/\bcgs-[\w-]+(?=\/)/g, channelLabel).replace(/\bcgs-/g, "");
}

/** Format a millisecond duration as a coarse-grained human label. */
export function formatCoarseDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours}h`;
	const days = Math.round(hours / 24);
	return `${days}d`;
}

/**
 * A plain-text progress bar with a trailing percent label (`[██████░░░░] 60%`).
 * `fraction` is clamped to `[0, 1]`; `undefined` draws a dotted placeholder without a label.
 */
export function renderAsciiBar(fraction: number | undefined, width = 24): string {
	const cells = Math.max(0, Math.trunc(width));
	if (fraction === undefined || !Number.isFinite(fraction)) return `[${"·".repeat(cells)}]`;
	const value = Math.min(1, Math.max(0, fraction));
	const filled = Math.round(value * cells);
	return `[${"█".repeat(filled)}${"░".repeat(cells - filled)}] ${Math.round(value * 100)}%`;
}
