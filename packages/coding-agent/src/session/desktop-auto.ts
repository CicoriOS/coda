import type { Api, Model } from "@oh-my-pi/pi-ai";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import type { ModelRegistry } from "../config/model-registry";
import { disabledProviderIds, resolveModelOverride } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { isInstantModel, isInstantSubagentSelector } from "../task/cgs-instant-policy";
import { AUTO_THINKING, parseThinkingLevel } from "../thinking/levels";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";

export type DesktopAutoManagedTier = "eco" | "daily" | "pro" | "mad_dog";
export type DesktopAutoClassifiedTier = "instant" | "eco" | "daily" | "pro";
export type DesktopAutoMode = "manual" | "instant" | "auto" | DesktopAutoManagedTier;

export interface DesktopAutoRoleEntry {
	model: string;
	thinking?: string;
}

export interface DesktopAutoAgentEntry extends DesktopAutoRoleEntry {
	name: string;
}

export interface DesktopAutoLayoutTemplate {
	orchestrator: DesktopAutoRoleEntry;
	agents: DesktopAutoAgentEntry[];
}

export interface DesktopAutoConfig {
	layouts: Record<DesktopAutoManagedTier, DesktopAutoLayoutTemplate>;
}

export interface DesktopAutoClassifyInput {
	text: string;
	signal?: AbortSignal;
	findModel?: (provider: string, modelId: string) => Record<string, unknown> | undefined;
}

export type DesktopAutoClassifyResult =
	| { ok: true; tier: DesktopAutoClassifiedTier; source: "model" | "zero_balance" | "billing_refusal" }
	| { ok: false; reason: "cancelled" | "desktop_auto_failed"; detail?: string };

export interface DesktopAutoHost {
	getConfig(): DesktopAutoConfig | null;
	classify(input: DesktopAutoClassifyInput): Promise<DesktopAutoClassifyResult>;
}

export interface DesktopAutoState {
	available: boolean;
	mode: DesktopAutoMode;
}

export class DesktopAutoError extends Error {
	constructor(readonly code: "desktop_auto_failed" | "instant_unavailable") {
		super(code);
		this.name = "DesktopAutoError";
	}
}

export const DESKTOP_AUTO_HOST_SYMBOL = Symbol.for("cgscli.desktopAuto");

const DESKTOP_AUTO_MODES: Record<DesktopAutoMode, true> = {
	manual: true,
	instant: true,
	auto: true,
	eco: true,
	daily: true,
	pro: true,
	mad_dog: true,
};

const DESKTOP_AUTO_MANAGED_TIERS: Record<DesktopAutoManagedTier, true> = {
	eco: true,
	daily: true,
	pro: true,
	mad_dog: true,
};
const DESKTOP_AUTO_CLASSIFIED_TIERS: Record<DesktopAutoClassifiedTier, true> = {
	instant: true,
	eco: true,
	daily: true,
	pro: true,
};
const DESKTOP_AUTO_THINKING_VALUES: Record<string, true> = {
	off: true,
	minimal: true,
	low: true,
	medium: true,
	high: true,
	xhigh: true,
	max: true,
	auto: true,
};

export function desktopAutoHost(): DesktopAutoHost | undefined {
	const value = Reflect.get(globalThis, DESKTOP_AUTO_HOST_SYMBOL);
	if (!value || typeof value !== "object") return undefined;
	const candidate = value as Partial<DesktopAutoHost>;
	if (typeof candidate.getConfig !== "function" || typeof candidate.classify !== "function") return undefined;
	return candidate as DesktopAutoHost;
}

export function isDesktopAutoMode(value: unknown): value is DesktopAutoMode {
	return typeof value === "string" && Object.hasOwn(DESKTOP_AUTO_MODES, value);
}

export function isDesktopAutoManagedTier(mode: DesktopAutoMode): mode is DesktopAutoManagedTier {
	return Object.hasOwn(DESKTOP_AUTO_MANAGED_TIERS, mode);
}

export function isDesktopAutoClassifiedTier(value: unknown): value is DesktopAutoClassifiedTier {
	return typeof value === "string" && Object.hasOwn(DESKTOP_AUTO_CLASSIFIED_TIERS, value);
}

export function parseDesktopAutoThinking(
	value: string | undefined,
): { ok: true; hasExplicitThinking: boolean; thinkingLevel: ConfiguredThinkingLevel | undefined } | { ok: false } {
	if (value === undefined) {
		return { ok: true, hasExplicitThinking: false, thinkingLevel: undefined };
	}
	const trimmed = value.trim();
	if (!trimmed || !Object.hasOwn(DESKTOP_AUTO_THINKING_VALUES, trimmed)) {
		return { ok: false };
	}
	if (trimmed === AUTO_THINKING) {
		return { ok: true, hasExplicitThinking: true, thinkingLevel: AUTO_THINKING };
	}
	const parsed = parseThinkingLevel(trimmed);
	if (parsed === undefined) return { ok: false };
	return { ok: true, hasExplicitThinking: true, thinkingLevel: parsed };
}

export function resolveDesktopAutoEntry(
	entry: DesktopAutoRoleEntry,
	modelRegistry: Pick<ModelRegistry, "getAvailable" | "hasConfiguredAuth">,
	settings: Settings,
): { model: Model<Api>; hasExplicitThinking: boolean; thinkingLevel: ConfiguredThinkingLevel | undefined } {
	const modelSelector = typeof entry.model === "string" ? entry.model.trim() : "";
	if (!modelSelector || isInstantSubagentSelector(modelSelector)) {
		throw new DesktopAutoError("desktop_auto_failed");
	}
	const thinking = parseDesktopAutoThinking(entry.thinking);
	if (!thinking.ok) {
		throw new DesktopAutoError("desktop_auto_failed");
	}
	const disabled = disabledProviderIds(settings);
	const eligible = modelRegistry
		.getAvailable("chat")
		.filter(candidate => !isInstantModel(candidate) && !disabled.has(candidate.provider));
	const resolved = resolveModelOverride([modelSelector], { getAvailable: () => eligible }, settings);
	const model = resolved.model;
	if (!model || isInstantModel(model) || modelKind(model) !== "chat" || !modelRegistry.hasConfiguredAuth(model)) {
		throw new DesktopAutoError("desktop_auto_failed");
	}
	return {
		model,
		hasExplicitThinking: thinking.hasExplicitThinking || resolved.explicitThinkingLevel,
		thinkingLevel: thinking.hasExplicitThinking ? thinking.thinkingLevel : resolved.thinkingLevel,
	};
}
