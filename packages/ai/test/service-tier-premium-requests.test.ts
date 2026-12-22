import { describe, expect, it } from "bun:test";
import type { Api } from "@oh-my-pi/pi-ai/types";
import {
	coerceServiceTierByFamily,
	resolveModelServiceTier,
	shouldSendServiceTier,
} from "@oh-my-pi/pi-ai/types";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";

const m = (provider: string, api: Api, id: string) => ({
	provider,
	api,
	id,
	identity: classifyModel(provider, id),
});

const openai = m("cgs-openai", "openai-completions", "gpt-5");
const codex = m("cgs-codex", "openai-codex-responses", "opaque-deployment");
const anthropic = m("cgs-claude", "anthropic-messages", "claude-opus-4-6");
const gemini = m("cgs-antigravity", "google-gemini-cli", "gemini-3-flash");
const byok = m("cgs-openai", "openai-completions", "qwen3");

describe("service tier routing", () => {
	it("scopes tiers by the request protocol without promoting unrelated BYOK models", () => {
		const tiers = { openai: "flex", anthropic: "priority", google: "priority" } as const;
		expect(resolveModelServiceTier(tiers, openai)).toBe("flex");
		expect(resolveModelServiceTier(tiers, codex)).toBe("flex");
		expect(resolveModelServiceTier(tiers, anthropic)).toBe("priority");
		expect(resolveModelServiceTier(tiers, gemini)).toBeUndefined();
		expect(resolveModelServiceTier(tiers, byok)).toBeUndefined();
		expect(resolveModelServiceTier(undefined, openai)).toBeUndefined();
		expect(resolveModelServiceTier({ google: "priority" }, openai)).toBeUndefined();
	});

	it("does not let the registration name force a wire field", () => {
		expect(shouldSendServiceTier("priority", m("openai", "google-gemini-cli", "gpt-5"))).toBe(false);
		expect(shouldSendServiceTier("priority", anthropic)).toBe(false);
		expect(shouldSendServiceTier("priority", gemini)).toBe(false);
		expect(shouldSendServiceTier("priority", openai)).toBe(true);
		expect(shouldSendServiceTier("auto", openai)).toBe(false);
		expect(shouldSendServiceTier("auto", codex)).toBe(false);
	});

	it("requires advertised ultrafast on both transports", () => {
		expect(shouldSendServiceTier("ultrafast", openai)).toBe(false);
		expect(shouldSendServiceTier("ultrafast", { ...openai, serviceTiers: ["ultrafast"] })).toBe(true);
		expect(shouldSendServiceTier("ultrafast", { ...codex, serviceTiers: ["priority"] })).toBe(false);
		expect(shouldSendServiceTier("ultrafast", { ...codex, serviceTiers: ["ultrafast"] })).toBe(true);
	});

	it("gates Codex priority/scale only on a non-empty tier list", () => {
		const unlisted = { ...codex, serviceTiers: ["ultrafast"] };
		expect(shouldSendServiceTier("priority", unlisted)).toBe(false);
		expect(shouldSendServiceTier("scale", unlisted)).toBe(false);
		expect(shouldSendServiceTier("priority", { ...codex, serviceTiers: ["priority"] })).toBe(true);
		const unreported = { ...codex, serviceTiers: [] };
		expect(shouldSendServiceTier("priority", unreported)).toBe(true);
		expect(shouldSendServiceTier("ultrafast", unreported)).toBe(false);
		// Flex is always an accepted request option; `default` is out of this gate's scope.
		expect(shouldSendServiceTier("flex", unlisted)).toBe(true);
		expect(shouldSendServiceTier("default", unlisted)).toBe(true);
		// An omitted list does not veto priority.
		expect(shouldSendServiceTier("priority", codex)).toBe(true);
	});

	it("returns false for unset tiers", () => {
		expect(shouldSendServiceTier(undefined, openai)).toBe(false);
		expect(shouldSendServiceTier(null, openai)).toBe(false);
	});
});

describe("coerceServiceTierByFamily", () => {
	it("migrates legacy scalar values to a per-family map", () => {
		expect(coerceServiceTierByFamily("priority")).toEqual({
			openai: "priority",
			anthropic: "priority",
			google: "priority",
		});
		expect(coerceServiceTierByFamily("openai-only")).toEqual({ openai: "priority" });
		expect(coerceServiceTierByFamily("claude-only")).toEqual({ anthropic: "priority" });
		expect(coerceServiceTierByFamily("flex")).toEqual({ openai: "flex" });
		expect(coerceServiceTierByFamily("none")).toBeUndefined();
		expect(coerceServiceTierByFamily(null)).toBeUndefined();
	});

	it("passes a per-family map through, dropping invalid entries", () => {
		expect(coerceServiceTierByFamily({ openai: "priority", google: "flex" })).toEqual({
			openai: "priority",
			google: "flex",
		});
		expect(coerceServiceTierByFamily({ openai: "bogus" })).toBeUndefined();
	});
});
