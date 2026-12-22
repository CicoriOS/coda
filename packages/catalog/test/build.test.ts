import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { isOfficialAnthropicApiUrl } from "@oh-my-pi/pi-catalog/compat/anthropic";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";

function completionsSpec(overrides: Partial<ModelSpec<"openai-completions">> = {}): ModelSpec<"openai-completions"> {
	return {
		id: "some-model",
		name: "Some Model",
		api: "openai-completions",
		provider: "custom",
		baseUrl: "https://api.example.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
		...overrides,
	};
}

function responsesSpec(overrides: Partial<ModelSpec<"openai-responses">> = {}): ModelSpec<"openai-responses"> {
	return {
		id: "some-model",
		name: "Some Model",
		api: "openai-responses",
		provider: "custom",
		baseUrl: "https://api.example.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		...overrides,
	};
}

function openrouterSpec(overrides: Partial<ModelSpec<"openrouter">> = {}): ModelSpec<"openrouter"> {
	return {
		id: "anthropic/claude-sonnet-4",
		name: "Claude Sonnet 4",
		api: "openrouter",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		...overrides,
	};
}

describe("buildModel", () => {
	it("resolves a complete compat record for an openai-completions spec with no compat", () => {
		const model = buildModel(completionsSpec());

		expect(model.compat).toBeDefined();
		expect(typeof model.compat.supportsStore).toBe("boolean");
		expect(model.compat.maxTokensField).toBe("max_completion_tokens");
		expect(model.compat.thinkingFormat).toBe("openai");
		expect(typeof model.compat.isOpenRouterHost).toBe("boolean");
		expect(model.compat.isOpenRouterHost).toBe(false);
		expect(model.compatConfig).toBeUndefined();
	});

	it("built models survive a JSON roundtrip, so generator-materialized rows need no rebuild", () => {
		// models.ts consumes models.json rows verbatim as complete Models; this
		// holds only if buildModel output is pure JSON (no functions, no
		// undefined-valued fields that JSON would drop).
		const generated = [buildModel(completionsSpec({ reasoning: true })), buildModel(openrouterSpec())];
		for (const model of generated) {
			expect(JSON.parse(JSON.stringify(model)) as Model<Api>).toEqual(model);
		}
	});

	it("lets sparse overrides win over detection and keeps the verbatim config", () => {
		const sparse = { supportsDeveloperRole: true } as const;
		const model = buildModel(
			completionsSpec({
				provider: "groq",
				baseUrl: "https://api.groq.com/openai/v1",
				compat: sparse,
			}),
		);

		// Detection would say false for a non-OpenAI host; the override wins.
		expect(model.compat.supportsDeveloperRole).toBe(true);
		// The verbatim sparse object is preserved by reference.
		expect(model.compatConfig).toBe(sparse);
	});

	it("materializes the opencode whenThinking variant without mutating the base view", () => {
		const model = buildModel(
			completionsSpec({
				provider: "opencode-zen",
				baseUrl: "https://opencode.ai/zen/v1",
				reasoning: true,
			}),
		);

		expect(model.compat.whenThinking).toBeDefined();
		expect(model.compat.whenThinking?.requiresReasoningContentForToolCalls).toBe(true);
		expect(model.compat.whenThinking?.allowsSyntheticReasoningContentForToolCalls).toBe(false);
		// Base compat stays on the thinking-off defaults.
		expect(model.compat.requiresReasoningContentForToolCalls).toBe(false);
		expect(model.compat.allowsSyntheticReasoningContentForToolCalls).toBe(true);
	});

	it("leaves whenThinking undefined for non-opencode reasoning specs", () => {
		const model = buildModel(completionsSpec({ reasoning: true }));
		expect(model.compat.whenThinking).toBeUndefined();
	});

	it("builds OpenRouter pseudo-API models with shared chat and Responses compat", () => {
		const model = buildModel(
			openrouterSpec({
				compat: { openRouterRouting: { only: ["anthropic"], order: ["anthropic"] } },
			}),
		);

		expect(model.compat).toBeDefined();
		expect(model.compat.isOpenRouterHost).toBe(true);
		expect(model.compat.thinkingFormat).toBe("openrouter");
		expect(model.compat.supportsStrictMode).toBe(true);
		expect(model.compat.strictResponsesPairing).toBe(false);
		expect(model.compat.openRouterRouting).toEqual({ only: ["anthropic"], order: ["anthropic"] });
	});
	it("materializes glyph-tokenization eligibility for Anthropic-compatible wire models", () => {
		const anthropic = buildModel({
			id: "claude-opus-4-8",
			name: "Some Model",
			api: "anthropic-messages",
			provider: "anthropic-compatible",
			baseUrl: "https://api.example.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		});

		expect(anthropic.requiresGlyphTokenization).toBe(true);
		expect(buildModel(completionsSpec()).requiresGlyphTokenization).toBe(false);
		expect(buildModel({ ...completionsSpec(), id: "claude-opus-4-8" }).requiresGlyphTokenization).toBe(true);
		expect(
			buildModel({
				id: "other-model",
				name: "Other Model",
				api: "anthropic-messages",
				provider: "anthropic-compatible",
				baseUrl: "https://api.example.com/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 8_192,
			}).requiresGlyphTokenization,
		).toBe(false);
		expect(getBundledModel("anthropic", "claude-opus-4-8").requiresGlyphTokenization).toBe(true);
	});

	it("loads bundled OpenRouter models with resolved compat", () => {
		const model = getBundledModel<"openrouter">("openrouter", "anthropic/claude-sonnet-4.6");

		expect(model.compat).toBeDefined();
		expect(model.compat?.isOpenRouterHost).toBe(true);
		expect(model.compat?.supportsStrictMode).toBe(true);
	});

	it("strips gateway author prefixes and extrinsic tags from display names", () => {
		const cases: [string, string][] = [
			["Anthropic: Claude Opus 4.6 (Fast) ($$$$)", "Claude Opus 4.6 (Fast)"],
			["Claude Opus 4.5 (latest)", "Claude Opus 4.5"],
			["Gemini 2.5 Flash (Thinking) (Antigravity)", "Gemini 2.5 Flash (Thinking)"],
			["Stealth: Claude Opus 4.6 (20% off)", "Claude Opus 4.6"],
			["NousResearch: Hermes 2 Pro (retires Jun 5)", "Hermes 2 Pro"],
			["Z.ai: GLM 5", "GLM 5"],
		];
		for (const [raw, cleaned] of cases) {
			expect(buildModel(completionsSpec({ name: raw })).name).toBe(cleaned);
		}
	});

	it("keeps variant tags that map to distinct wire ids", () => {
		const keep = [
			"Trinity Large Preview (free)",
			"Grok 4.1 Fast (Non-Reasoning)",
			"GPT-4o (2024-08-06)",
			"Claude Haiku 3.5 (EU)",
			"Llama-3.3+(3.1v3.3)-70B-Hanami-x1",
		];
		for (const name of keep) {
			expect(buildModel(completionsSpec({ name })).name).toBe(name);
		}
	});
	it("limits inferred GA computer capability to first-party Responses transports", () => {
		const common = {
			id: "gpt-5.6-terra",
			name: "GPT-5.6 Terra",
			reasoning: true,
			input: ["text", "image"] as Array<"text" | "image">,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400_000,
			maxTokens: 128_000,
		};
		const direct = {
			...common,
			api: "openai-responses" as const,
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
		} satisfies ModelSpec<"openai-responses">;

		expect(buildModel(direct).supportsComputerUse).toBe(true);
		expect(buildModel({ ...direct, baseUrl: "https://gateway.example/v1" }).supportsComputerUse).toBe(false);
		expect(buildModel({ ...direct, provider: "gpt-proxy" }).supportsComputerUse).toBe(false);

		const subscription = {
			...common,
			api: "openai-codex-responses" as const,
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
		} satisfies ModelSpec<"openai-codex-responses">;
		for (const id of ["gpt-5.3-codex-spark", "gpt-5.6-luna", "gpt-5.6-terra", "gpt-5.6-sol"]) {
			expect(buildModel({ ...subscription, id, name: id }).supportsComputerUse).toBe(false);
		}
		expect(buildModel({ ...subscription, supportsComputerUse: true }).supportsComputerUse).toBe(true);

		const azure = {
			...common,
			api: "azure-openai-responses" as const,
			provider: "azure",
			baseUrl: "",
		} satisfies ModelSpec<"azure-openai-responses">;
		expect(buildModel(azure).supportsComputerUse).toBe(true);
		expect(buildModel({ ...azure, provider: "azure-openai" }).supportsComputerUse).toBe(true);
		expect(buildModel({ ...azure, provider: "custom-azure-proxy" }).supportsComputerUse).toBe(false);
		expect(buildModel({ ...azure, baseUrl: "https://gateway.example/openai/v1" }).supportsComputerUse).toBe(false);
	});
	it("recomputes inferred computer capability when a built model is rerouted while preserving explicit metadata", () => {
		const direct = {
			id: "gpt-5.4",
			name: "GPT-5.4",
			api: "openai-responses" as const,
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
			input: ["text", "image"] as Array<"text" | "image">,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400_000,
			maxTokens: 128_000,
		} satisfies ModelSpec<"openai-responses">;
		const reroute = (model: Model<"openai-responses">, baseUrl: string) =>
			buildModel({ ...model, baseUrl, compat: model.compatConfig } as ModelSpec<"openai-responses">);

		expect(reroute(buildModel(direct), "https://gateway.example/v1").supportsComputerUse).toBe(false);
		const inferred = buildModel(direct);
		expect(
			buildModel({
				...inferred,
				provider: "gpt-proxy",
				compat: inferred.compatConfig,
			} as ModelSpec<"openai-responses">).supportsComputerUse,
		).toBe(false);
		expect(
			reroute(buildModel({ ...direct, supportsComputerUse: true }), "https://gateway.example/v1")
				.supportsComputerUse,
		).toBe(true);
		expect(reroute(buildModel({ ...direct, supportsComputerUse: false }), direct.baseUrl).supportsComputerUse).toBe(
			false,
		);
	});
});

describe("TypeSafe Jev image input", () => {
	const typesafeModel = (id: string, provider = "typesafe") =>
		buildModel({
			id,
			name: id,
			api: "typesafe",
			provider,
			baseUrl: "https://api.typesafe.ai",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: null,
			maxTokens: null,
		} satisfies ModelSpec<"typesafe">);

	it("exposes images only for the four confirmed direct TypeSafe ids", () => {
		expect(typesafeModel("jev-latest").input).toEqual(["text", "image"]);
		expect(typesafeModel("jev-1.14.0").input).toEqual(["text", "image"]);
		expect(typesafeModel("jev-fast").input).toEqual(["text"]);
		expect(typesafeModel("jev-1.13").input).toEqual(["text"]);
		expect(typesafeModel("jev-latest", "unrelated-provider").input).toEqual(["text"]);
	});
});

describe("Responses native-resolution image compatibility", () => {
	it.each([
		["custom loopback", "custom", "openai-responses", "http://127.0.0.1:8080/v1", false],
		["OpenAI routed through a custom host", "openai", "openai-responses", "https://proxy.example/v1", false],
		["official OpenAI", "openai", "openai-responses", "https://api.openai.com/v1", true],
		["OpenAI host with a custom provider name", "custom", "openai-responses", "https://api.openai.com/v1", true],
		["Codex subscription", "openai-codex", "openai-codex-responses", "https://chatgpt.com/backend-api", true],
		["Codex legacy backend", "openai-codex", "openai-codex-responses", "https://chat.openai.com/backend-api", true],
		[
			"Codex routed through a custom host",
			"openai-codex",
			"openai-codex-responses",
			"http://127.0.0.1:8080/v1",
			false,
		],
		["custom Codex proxy", "cc-switch", "openai-codex-responses", "http://127.0.0.1:8080/v1", false],
		["Azure runtime endpoint", "azure", "azure-openai-responses", "", true],
		["Azure host", "custom", "openai-responses", "https://resource.openai.azure.com/openai/v1", true],
		[
			"Azure provider routed through a custom host",
			"azure",
			"azure-openai-responses",
			"http://127.0.0.1:8080/v1",
			false,
		],
		["Copilot", "github-copilot", "openai-responses", "https://api.githubcopilot.com", false],
		["xAI", "xai", "openai-responses", "https://api.x.ai/v1", false],
	] as const)("uses only supported image detail on %s", (_label, provider, api, baseUrl, supported) => {
		const model = buildModel({ ...responsesSpec({ input: ["text", "image"] }), provider, api, baseUrl });
		expect(model.compat.supportsImageDetailOriginal).toBe(supported);
	});

	it.each([
		["custom opt-in", "custom", "openai-responses", "http://127.0.0.1:8080/v1", true],
		["OpenAI opt-out", "openai", "openai-responses", "https://api.openai.com/v1", false],
		["Codex opt-out", "openai-codex", "openai-codex-responses", "https://chatgpt.com/backend-api", false],
		["xAI wire-rule opt-in", "xai-oauth", "openai-responses", "https://api.x.ai/v1", true],
	] as const)(
		"lets explicit image-detail compat win over detection and wire rules: %s",
		(_label, provider, api, baseUrl, supported) => {
			const model = buildModel({
				...responsesSpec({ id: "grok-4.3", input: ["text", "image"] }),
				provider,
				api,
				baseUrl,
				compat: { supportsImageDetailOriginal: supported },
			});
			expect(model.compat.supportsImageDetailOriginal).toBe(supported);
		},
	);
});

describe("xAI Responses reasoning-effort suppression", () => {
	const grokResponsesSpec = (
		id: string,
		provider: "xai" | "xai-oauth" = "xai-oauth",
	): ModelSpec<"openai-responses"> => ({
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl: "https://api.x.ai/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 512_000,
		maxTokens: 512_000,
	});

	it("omits the effort dial for a custom grok-build spec (off the allowlist)", () => {
		const compat = resolveModelPolicy(grokResponsesSpec("grok-build")).compat;
		expect(compat.supportsReasoningEffort).toBe(false);
		expect(compat.omitReasoningEffort).toBe(true);
		expect(buildModel(grokResponsesSpec("grok-build")).thinking).toBeUndefined();
	});

	it("keeps the effort dial for a custom grok-4.3 spec (on the allowlist)", () => {
		expect(resolveModelPolicy(grokResponsesSpec("grok-4.3")).compat.supportsReasoningEffort).toBe(true);
	});

	it("applies the same Responses dialect to paid xai and xai-oauth", () => {
		const paid = resolveModelPolicy(grokResponsesSpec("grok-4.3", "xai")).compat;
		const oauth = resolveModelPolicy(grokResponsesSpec("grok-4.3", "xai-oauth")).compat;
		expect(paid.promptCacheSessionHeader).toBe("x-grok-conv-id");
		expect(oauth.promptCacheSessionHeader).toBe("x-grok-conv-id");
		expect(paid.includeEncryptedReasoning).toBe(true);
		expect(oauth.includeEncryptedReasoning).toBe(true);
		expect(paid.filterReasoningHistory).toBe(false);
		expect(oauth.filterReasoningHistory).toBe(false);
		expect(paid.supportsImageDetailOriginal).toBe(false);
		expect(oauth.supportsImageDetailOriginal).toBe(false);
		expect(paid.supportsReasoningEffort).toBe(true);
		expect(oauth.supportsReasoningEffort).toBe(true);
		expect(paid.reasoningEffortMap).toEqual({ minimal: "low", xhigh: "high", max: "high" });
		expect(oauth.reasoningEffortMap).toEqual({ minimal: "low", xhigh: "high", max: "high" });
		expect(
			resolveModelPolicy(grokResponsesSpec("grok-4.20-multi-agent-0309", "xai")).compat.reasoningEffortMap,
		).toEqual({ minimal: "low" });
		expect(paid.supportsPenaltyAndStopParams).toBe(false);
		expect(oauth.supportsPenaltyAndStopParams).toBe(false);
		expect(paid.supportsReasoningSummary).toBe(false);
		expect(oauth.supportsReasoningSummary).toBe(false);
	});

	it("suppresses penalty params on every first-party xAI Responses model", () => {
		const reasoning = resolveModelPolicy(grokResponsesSpec("grok-4.5", "xai")).compat;
		const nonReasoning = resolveModelPolicy({
			...grokResponsesSpec("grok-2", "xai"),
			reasoning: false,
		}).compat;
		expect(reasoning.supportsPenaltyAndStopParams).toBe(false);
		expect(nonReasoning.supportsPenaltyAndStopParams).toBe(false);
	});

	it("omits effort for paid xai models off the Grok allowlist", () => {
		const compat = resolveModelPolicy(grokResponsesSpec("grok-code-fast-1", "xai")).compat;
		expect(compat.supportsReasoningEffort).toBe(false);
		expect(compat.omitReasoningEffort).toBe(true);
		expect(buildModel(grokResponsesSpec("grok-code-fast-1", "xai")).thinking).toBeUndefined();
	});

	it("exposes the grok-4.6 low..xhigh ladder and rejects max", () => {
		const model = buildModel(grokResponsesSpec("grok-4.6"));
		expect(model.compat.supportsReasoningEffort).toBe(true);
		expect(model.compat.omitReasoningEffort).toBe(false);
		expect(model.thinking?.efforts).toEqual([Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]);
		expect(model.thinking?.efforts).not.toContain(Effort.Max);
	});

	it("exposes the grok-4.7 low..xhigh ladder on xai-oauth and paid xai", () => {
		for (const provider of ["xai-oauth", "xai"] as const) {
			const model = buildModel(grokResponsesSpec("grok-4.7", provider));
			expect(model.compat.supportsReasoningEffort).toBe(true);
			expect(model.compat.omitReasoningEffort).toBe(false);
			expect(model.thinking?.efforts).toEqual([
				Effort.Minimal,
				Effort.Low,
				Effort.Medium,
				Effort.High,
				Effort.XHigh,
			]);
			expect(model.thinking?.efforts).not.toContain(Effort.Max);
			// xhigh is native on 4.6+ (docs.x.ai reasoning): only minimal clamps to low.
			expect(model.compat.reasoningEffortMap).toEqual({ minimal: "low" });
		}
	});

	it("prices paid grok-4.7 at the 2x long-context tier", () => {
		const model = buildModel({
			...grokResponsesSpec("grok-4.7", "xai"),
			cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
		});
		expect(model.cost.longContext).toEqual({
			inputThreshold: 200_000,
			inputThresholdInclusive: true,
			input: 4,
			output: 12,
			cacheRead: 1,
			cacheWrite: 0,
		});
	});

	it("lets the grok-4.6 allowlist beat a stale cached omitReasoningEffort flag", () => {
		const model = buildModel({
			...grokResponsesSpec("grok-4.6"),
			compat: { omitReasoningEffort: true },
		});
		expect(model.compat.supportsReasoningEffort).toBe(true);
		expect(model.compat.omitReasoningEffort).toBe(false);
		expect(model.thinking?.efforts).toContain(Effort.XHigh);
		expect(model.thinking?.efforts).not.toContain(Effort.Max);
	});

	it("lets an explicit compat.supportsReasoningEffort override the allowlist default", () => {
		const compat = resolveModelPolicy({
			...grokResponsesSpec("grok-build"),
			compat: { supportsReasoningEffort: true },
		}).compat;
		expect(compat.supportsReasoningEffort).toBe(true);
	});

	it("does not suppress effort for a non-xAI provider with a grok-like id", () => {
		const compat = resolveModelPolicy({
			...grokResponsesSpec("grok-build"),
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
		}).compat;
		expect(compat.supportsReasoningEffort).toBe(true);
	});
});

describe("Morph worker affinity", () => {
	// Morph is reached only through custom providers, so the base URL alone identifies it.
	it.each([
		["openai-completions", completionsSpec],
		["openai-responses", responsesSpec],
	] as const)("sends x-session-id only to Morph over %s", (_api, spec) => {
		const morph = resolveModelPolicy(spec({ provider: "my-morph", baseUrl: "https://api.morphllm.com/v1" }));
		const other = resolveModelPolicy(spec({ provider: "my-morph", baseUrl: "https://llm.example.com/v1" }));
		expect(morph.compat.promptCacheSessionHeader).toBe("x-session-id");
		expect(other.compat.promptCacheSessionHeader).toBeUndefined();
	});
});

describe("openai-completions wire-quirk compat detection", () => {
	it("derives wireModelIdMode from provider/host", () => {
		expect(resolveModelPolicy(completionsSpec({ provider: "firepass" })).compat.wireModelIdMode).toBe("firepass");
		expect(
			resolveModelPolicy(
				completionsSpec({ provider: "fireworks", baseUrl: "https://api.fireworks.ai/inference/v1" }),
			).compat.wireModelIdMode,
		).toBe("fireworks");
		// Fireworks "Fast" variants route through the router namespace (like Fire Pass).
		expect(
			resolveModelPolicy(
				completionsSpec({
					provider: "fireworks",
					id: "kimi-k2.6-fast",
					baseUrl: "https://api.fireworks.ai/inference/v1",
				}),
			).compat.wireModelIdMode,
		).toBe("firepass");
		expect(
			resolveModelPolicy(completionsSpec({ provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" })).compat
				.wireModelIdMode,
		).toBe("openrouter");
		expect(resolveModelPolicy(completionsSpec()).compat.wireModelIdMode).toBe("raw");
	});

	it("strips DeepSeek special tokens only for deepseek ids on nvidia/deepseek providers", () => {
		expect(
			resolveModelPolicy(
				completionsSpec({
					provider: "nvidia",
					id: "deepseek-ai/deepseek-v3.1",
					baseUrl: "https://integrate.api.nvidia.com/v1",
				}),
			).compat.stripDeepseekSpecialTokens,
		).toBe(true);
		expect(
			resolveModelPolicy(
				completionsSpec({ provider: "deepseek", id: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1" }),
			).compat.stripDeepseekSpecialTokens,
		).toBe(true);
		// DeepSeek id behind another host must NOT strip (only nvidia/deepseek hosts emit the raw tokens).
		expect(
			resolveModelPolicy(
				completionsSpec({
					provider: "openrouter",
					id: "deepseek/deepseek-v3.1",
					baseUrl: "https://openrouter.ai/api/v1",
				}),
			).compat.stripDeepseekSpecialTokens,
		).toBe(false);
		// Non-deepseek id on nvidia must NOT strip.
		expect(
			resolveModelPolicy(
				completionsSpec({
					provider: "nvidia",
					id: "meta/llama-3.1",
					baseUrl: "https://integrate.api.nvidia.com/v1",
				}),
			).compat.stripDeepseekSpecialTokens,
		).toBe(false);
	});

	it("keeps image input for the natively multimodal DeepSeek V4.1 Flash lineage", () => {
		// DeepSeek V4.1 Flash is image-text-to-text, but its id carries no
		// `vision` token, so the class-wide strip rule dropped every attachment
		// the model reads on hosts without their own carve-out.
		expect(
			resolveModelPolicy(completionsSpec({ provider: "vllm", id: "deepseek-v4.1-flash", input: ["text", "image"] }))
				.compat.stripImageInput,
		).toBe(false);
		// Hosts that were carved out individually must keep working without them.
		expect(
			resolveModelPolicy(
				completionsSpec({
					provider: "openrouter",
					id: "deepseek/deepseek-v4.1-flash",
					baseUrl: "https://openrouter.ai/api/v1",
					input: ["text", "image"],
				}),
			).compat.stripImageInput,
		).toBe(false);
		// Text-only DeepSeek SKUs keep the wire guard.
		expect(
			resolveModelPolicy(completionsSpec({ provider: "vllm", id: "deepseek-v4-flash", input: ["text", "image"] }))
				.compat.stripImageInput,
		).toBe(true);
		// The lineage carve-out covers dated SKUs, not just the bare id.
		expect(
			resolveModelPolicy(
				completionsSpec({ provider: "vllm", id: "deepseek-v4.1-flash-0731", input: ["text", "image"] }),
			).compat.stripImageInput,
		).toBe(false);
		// Hosts that spell the release with a hyphen (Mistral's live roster:
		// `deepseek-v4-1-flash-1017`) serve the same multimodal weights (#18405).
		expect(
			resolveModelPolicy(
				completionsSpec({ provider: "mistral", id: "deepseek-v4-1-flash-1017", input: ["text", "image"] }),
			).compat.stripImageInput,
		).toBe(false);
		// A V4.1 id that also carries a `vision` token matches both exceptions at
		// equal rank; the explicit priority keeps that resolvable instead of
		// throwing AmbiguousOverlapError.
		expect(
			resolveModelPolicy(
				completionsSpec({ provider: "vllm", id: "deepseek-v4.1-flash-vision-exp", input: ["text", "image"] }),
			).compat.stripImageInput,
		).toBe(false);
		// Non-Flash V4.1 lineages are not established as multimodal and keep the guard.
		expect(
			resolveModelPolicy(completionsSpec({ provider: "vllm", id: "deepseek-v4.1-pro", input: ["text", "image"] }))
				.compat.stripImageInput,
		).toBe(true);
	});

	it("downgrades forced tool choice only for DeepSeek reasoning models on OpenCode gateways", () => {
		const deepseekReasoning = {
			id: "deepseek-v4-flash",
			name: "DeepSeek V4 Flash",
			reasoning: true,
		} as const;

		expect(
			resolveModelPolicy(
				completionsSpec({
					...deepseekReasoning,
					provider: "opencode-zen",
					baseUrl: "https://opencode.ai/zen/v1",
				}),
			).compat.supportsForcedToolChoice,
		).toBe(false);
		expect(
			resolveModelPolicy(
				completionsSpec({
					...deepseekReasoning,
					provider: "custom",
					baseUrl: "https://opencode.ai/zen/go/v1",
				}),
			).compat.supportsForcedToolChoice,
		).toBe(false);
		expect(
			resolveModelPolicy(
				completionsSpec({
					...deepseekReasoning,
					provider: "nvidia",
					baseUrl: "https://integrate.api.nvidia.com/v1",
				}),
			).compat.supportsForcedToolChoice,
		).toBe(true);
		expect(
			resolveModelPolicy(
				completionsSpec({
					...deepseekReasoning,
					provider: "opencode-zen",
					baseUrl: "https://opencode.ai/zen/v1",
					reasoning: false,
				}),
			).compat.supportsForcedToolChoice,
		).toBe(true);
	});
	it("downgrades forced tool choice for OpenCode gateways on Responses API", () => {
		expect(
			resolveModelPolicy(
				responsesSpec({
					id: "muse-spark-1.2-contributor",
					provider: "opencode-go",
					name: "Muse Spark",
					baseUrl: "https://opencode.ai/zen/go/v1",
				}),
			).compat.supportsForcedToolChoice,
		).toBe(false);
		expect(
			resolveModelPolicy(
				responsesSpec({
					id: "muse-spark-1.2",
					provider: "opencode-zen",
					name: "Muse Spark",
					baseUrl: "https://opencode.ai/zen/v1",
				}),
			).compat.supportsForcedToolChoice,
		).toBe(false);
		expect(
			resolveModelPolicy(
				responsesSpec({ id: "gpt-5", provider: "openai", name: "GPT-5", baseUrl: "https://api.openai.com/v1" }),
			).compat.supportsForcedToolChoice,
		).toBe(true);
	});
	it("replays encrypted reasoning for tested OpenCode Go Muse Spark revisions without changing Zen policy", () => {
		for (const id of ["muse-spark-1.2-contributor", "muse-spark-1.3-contributor"]) {
			const go = resolveModelPolicy(
				responsesSpec({
					id,
					provider: "opencode-go",
					name: `Muse Spark ${id}`,
					baseUrl: "https://opencode.ai/inference/go/v1",
					reasoning: true,
				}),
			).compat;
			expect(go.includeEncryptedReasoning).toBe(true);
			expect(go.filterReasoningHistory).toBe(false);
		}

		const zen = resolveModelPolicy(
			responsesSpec({
				id: "muse-spark-1.3",
				provider: "opencode-zen",
				name: "Muse Spark 1.3",
				baseUrl: "https://opencode.ai/zen/v1",
				reasoning: true,
			}),
		).compat;
		expect(zen.includeEncryptedReasoning).toBe(false);
		expect(zen.filterReasoningHistory).toBe(true);

		const other = resolveModelPolicy(
			responsesSpec({
				id: "big-pickle",
				provider: "opencode-zen",
				name: "Big Pickle",
				baseUrl: "https://opencode.ai/zen/v1",
				reasoning: true,
			}),
		).compat;
		expect(other.includeEncryptedReasoning).toBe(true);
		expect(other.filterReasoningHistory).toBe(false);
	});

	it("requires a synthetic assistant bridge after tool results only for Mistral hosts", () => {
		// Mistral/Devstral reject a user message directly after a tool result; the chat
		// builder bridges it with a synthetic assistant turn, keyed on the Mistral host.
		expect(
			resolveModelPolicy(
				completionsSpec({ provider: "mistral", id: "devstral-latest", baseUrl: "https://api.mistral.ai/v1" }),
			).compat.requiresAssistantAfterToolResult,
		).toBe(true);
		// URL-only match (custom provider fronting Mistral).
		expect(
			resolveModelPolicy(
				completionsSpec({
					provider: "custom",
					id: "mistral-large",
					baseUrl: "https://proxy.example/mistral.ai/v1",
				}),
			).compat.requiresAssistantAfterToolResult,
		).toBe(true);
		// Non-Mistral hosts must not insert the bridge.
		expect(resolveModelPolicy(completionsSpec()).compat.requiresAssistantAfterToolResult).toBe(false);
		expect(
			resolveModelPolicy(completionsSpec({ provider: "openai", id: "gpt-5", baseUrl: "https://api.openai.com/v1" }))
				.compat.requiresAssistantAfterToolResult,
		).toBe(false);
	});

	it("folds user text into the preceding tool result for Gemini 4 models only", () => {
		// Gemini 4 ends requests closing on user text after a function response with
		// an empty MALFORMED_RESPONSE; Gemini 3.x does not.
		expect(resolveModelPolicy(openrouterSpec({ id: "google/gemini-4-neon" })).compat.foldUserAfterToolResult).toBe(
			true,
		);
		expect(
			resolveModelPolicy(
				responsesSpec({ provider: "custom", id: "gemini-4-neon", baseUrl: "https://proxy.example/v1" }),
			).compat.foldUserAfterToolResult,
		).toBe(true);
		expect(resolveModelPolicy(openrouterSpec({ id: "google/gemini-4-argon" })).compat.foldUserAfterToolResult).toBe(
			true,
		);
		expect(resolveModelPolicy(openrouterSpec({ id: "google/gemini-3.1-pro" })).compat.foldUserAfterToolResult).toBe(
			false,
		);
	});

	it("splits multi-call assistant turns only for Llama 3 models", () => {
		// vLLM's Llama 3 chat templates reject an assistant message with several tool
		// calls; Llama 4's template takes parallel calls.
		expect(resolveModelPolicy(openrouterSpec({ id: "meta-llama/llama-3.1-8b-instruct" })).compat.splitToolCalls).toBe(
			true,
		);
		expect(
			resolveModelPolicy(
				completionsSpec({ provider: "custom", id: "llama3.3:70b", baseUrl: "http://localhost:8000/v1" }),
			).compat.splitToolCalls,
		).toBe(true);
		expect(resolveModelPolicy(openrouterSpec({ id: "meta-llama/llama-4-maverick" })).compat.splitToolCalls).toBe(
			false,
		);
		expect(resolveModelPolicy(openrouterSpec({ id: "google/gemma-3-12b-it" })).compat.splitToolCalls).toBe(false);
	});

	it("flags cumulative reasoning deltas for MiniMax provider or id", () => {
		expect(resolveModelPolicy(completionsSpec({ provider: "minimax" })).compat.reasoningDeltasMayBeCumulative).toBe(
			true,
		);
		expect(resolveModelPolicy(completionsSpec({ id: "MiniMax-M2" })).compat.reasoningDeltasMayBeCumulative).toBe(
			true,
		);
		expect(resolveModelPolicy(completionsSpec()).compat.reasoningDeltasMayBeCumulative).toBe(false);
	});

	it("extends the reasoning stream idle floor to Kimi K2.6 and K2.7 Code, not other reasoning models", () => {
		const kimiOverrides = {
			provider: "moonshot",
			baseUrl: "https://api.moonshot.ai/v1",
			reasoning: true,
		} as const;
		expect(
			resolveModelPolicy(completionsSpec({ ...kimiOverrides, id: "kimi-k2.6" })).compat.streamIdleTimeoutMs,
		).toBe(300_000);
		expect(
			resolveModelPolicy(completionsSpec({ ...kimiOverrides, id: "kimi-k2.7-code" })).compat.streamIdleTimeoutMs,
		).toBe(300_000);
		expect(
			resolveModelPolicy(completionsSpec({ ...kimiOverrides, id: "kimi-k2.7-code-highspeed" })).compat
				.streamIdleTimeoutMs,
		).toBe(300_000);
		// K2.7 Code on non-native OpenAI-compatible hosts keeps their default.
		expect(
			resolveModelPolicy(completionsSpec({ id: "kimi-k2.7-code", reasoning: true })).compat.streamIdleTimeoutMs,
		).toBeUndefined();
		// A non-Kimi reasoning model on a generic host keeps the runtime default.
		expect(
			resolveModelPolicy(completionsSpec({ id: "some-reasoner", reasoning: true })).compat.streamIdleTimeoutMs,
		).toBeUndefined();
	});

	it("maps the remaining provider-keyed wire quirks", () => {
		expect(resolveModelPolicy(completionsSpec({ provider: "ollama" })).compat.emptyLengthFinishIsContextError).toBe(
			true,
		);
		expect(resolveModelPolicy(completionsSpec()).compat.emptyLengthFinishIsContextError).toBe(false);
		expect(
			resolveModelPolicy(completionsSpec({ provider: "openai", baseUrl: "https://api.openai.com/v1" })).compat
				.usesOpenAIToolCallIdLimit,
		).toBe(true);
		expect(resolveModelPolicy(completionsSpec()).compat.usesOpenAIToolCallIdLimit).toBe(false);
		expect(
			resolveModelPolicy(
				completionsSpec({ provider: "fireworks", baseUrl: "https://api.fireworks.ai/inference/v1" }),
			).compat.dropThinkingWhenReasoningEffort,
		).toBe(true);
		expect(resolveModelPolicy(completionsSpec()).compat.dropThinkingWhenReasoningEffort).toBe(false);
	});

	it("floors the stream timeout for a loopback litellm proxy without enabling reasoning replay (#4786)", () => {
		// A litellm proxy on a loopback baseUrl fronts a local llama-server whose
		// prefill can exceed the 100s default first-event budget on large prompts.
		// The proxy carve-out (which keeps `replayReasoningContent` off so the
		// field is never forwarded to an unrelated cloud upstream) must NOT also
		// strip the widened stream-timeout floor, or the turn aborts and
		// retry-loops during a slow reprocess.
		const loopback = resolveModelPolicy(
			completionsSpec({ provider: "litellm", id: "qwen3", baseUrl: "http://127.0.0.1:4000/v1" }),
		).compat;
		expect(loopback.streamIdleTimeoutMs).toBe(300_000);
		expect(loopback.replayReasoningContent).toBe(false);

		// A litellm proxy on a remote baseUrl gets neither: no local upstream to
		// wait on, and replay would risk a 400 on the cloud upstream.
		const remote = resolveModelPolicy(
			completionsSpec({ provider: "litellm", id: "qwen3", baseUrl: "https://litellm.example.com/v1" }),
		).compat;
		expect(remote.streamIdleTimeoutMs).toBeUndefined();
		expect(remote.replayReasoningContent).toBe(false);

		// A first-party local backend (llama.cpp) still gets both the floor and
		// the reasoning replay it needs for KV-cache reuse.
		const native = resolveModelPolicy(
			completionsSpec({ provider: "llama.cpp", id: "qwen3", baseUrl: "http://127.0.0.1:8080/v1" }),
		).compat;
		expect(native.streamIdleTimeoutMs).toBe(300_000);
		expect(native.replayReasoningContent).toBe(true);
	});

	it("disables the leaked-markup healer for the official OpenAI endpoint only", () => {
		// Official OpenAI returns structured reasoning and never leaks fences, so
		// the provider-local healer stays off; every other OpenAI-compatible host
		// keeps the default "thinking" healer, and Kimi/DSML keep their grammars.
		expect(
			resolveModelPolicy(completionsSpec({ provider: "openai", baseUrl: "https://api.openai.com/v1" })).compat
				.streamMarkupHealingPattern,
		).toBeUndefined();
		expect(
			resolveModelPolicy(completionsSpec({ provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" })).compat
				.streamMarkupHealingPattern,
		).toBe("thinking");
		// A lookalike host under the openai provider id is NOT the official endpoint.
		expect(
			resolveModelPolicy(completionsSpec({ provider: "openai", baseUrl: "https://api.openai.com.evil/v1" })).compat
				.streamMarkupHealingPattern,
		).toBe("thinking");
		expect(
			resolveModelPolicy(
				completionsSpec({ provider: "moonshot", id: "kimi-k2", baseUrl: "https://api.moonshot.ai/v1" }),
			).compat.streamMarkupHealingPattern,
		).toBe("kimi");
		// Transparent gateways / user-configured hosts forward the upstream chat
		// template unchanged: a deepseek-classed model behind a LiteLLM proxy or
		// the NousResearch inference API still emits DSML envelopes and needs the
		// DSML grammar, not the generic thinking healer.
		expect(
			resolveModelPolicy(
				completionsSpec({
					provider: "litellm",
					id: "deepseek/deepseek-chat",
					baseUrl: "http://127.0.0.1:4000/v1",
				}),
			).compat.streamMarkupHealingPattern,
		).toBe("dsml");
		expect(
			resolveModelPolicy(
				completionsSpec({
					provider: "nous",
					id: "deepseek/deepseek-v4-flash-0731",
					baseUrl: "https://inference-api.nousresearch.com/v1",
				}),
			).compat.streamMarkupHealingPattern,
		).toBe("dsml");
	});

	it("selects the DSML healer for DeepSeek models on any host", () => {
		// DSML is the model's own tool-call grammar: any server running its chat
		// template without a working tool parser leaks it, whatever the provider.
		const pattern = (provider: string, id: string, baseUrl: string) =>
			resolveModelPolicy(completionsSpec({ provider, id, baseUrl })).compat.streamMarkupHealingPattern;
		expect(pattern("llama.cpp", "deepseek-v4-flash", "http://192.168.1.20:8080/v1")).toBe("dsml");
		expect(pattern("vllm", "deepseek-ai/DeepSeek-V4-Flash", "http://10.0.0.5:8000/v1")).toBe("dsml");
		// User-configured providers, local or remote.
		expect(pattern("my-box", "deepseek-v4-pro", "http://127.0.0.1:9000/v1")).toBe("dsml");
		expect(pattern("my-box", "deepseek-v4-pro", "https://inference.example.com/v1")).toBe("dsml");
		// Other model classes keep the generic healer.
		expect(pattern("llama.cpp", "qwen3-coder", "http://127.0.0.1:8080/v1")).toBe("thinking");
	});

	it("derives Responses obfuscation opt-out and wire mode per surface", () => {
		expect(
			resolveModelPolicy(
				responsesSpec({ id: "gpt-5", provider: "openai", name: "GPT 5", baseUrl: "https://api.openai.com/v1" }),
			).compat.supportsObfuscationOptOut,
		).toBe(true);
		// Azure mirrors the schema but is NOT the OpenAI host: no obfuscation opt-out.
		expect(
			resolveModelPolicy({
				id: "gpt-5",
				name: "gpt-5",
				api: "azure-openai-responses",
				provider: "azure",
				baseUrl: "",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: null,
				maxTokens: null,
			}).compat.supportsObfuscationOptOut,
		).toBe(false);
		const openrouterResponses = resolveModelPolicy(
			responsesSpec({
				id: "anthropic/claude-sonnet-4",
				provider: "openrouter",
				name: "Claude Sonnet 4",
				baseUrl: "https://openrouter.ai/api/v1",
			}),
		).compat;
		expect(openrouterResponses.supportsObfuscationOptOut).toBe(false);
		expect(openrouterResponses.wireModelIdMode).toBe("openrouter");
	});
});

describe("OpenAI explicit prompt-cache breakpoint compat", () => {
	it("enables the 30-minute breakpoint contract for GPT-5.6+ on the official API", () => {
		const completions = resolveModelPolicy(
			completionsSpec({ id: "gpt-5.6", provider: "openai", baseUrl: "https://api.openai.com/v1" }),
		).compat;
		const responses = resolveModelPolicy(
			responsesSpec({
				id: "gpt-5.6-mini",
				provider: "openai",
				name: "GPT 5.6 Mini",
				baseUrl: "https://api.openai.com/v1",
			}),
		).compat;

		expect(completions.supportsPromptCacheBreakpoints).toBe(true);
		expect(completions.promptCacheBreakpointTtl).toBe("30m");
		expect(responses.supportsPromptCacheBreakpoints).toBe(true);
		expect(responses.promptCacheBreakpointTtl).toBe("30m");

		expect(
			resolveModelPolicy(
				completionsSpec({ id: "gpt-5.6-preview", provider: "openai", baseUrl: "https://api.openai.com/v1" }),
			).compat.supportsPromptCacheBreakpoints,
		).toBe(true);
		expect(
			resolveModelPolicy(
				completionsSpec({ id: "gpt-5.7", provider: "openai", baseUrl: "https://api.openai.com/v1" }),
			).compat.supportsPromptCacheBreakpoints,
		).toBe(true);
		expect(
			resolveModelPolicy(
				responsesSpec({
					id: "gpt-6.1-mini",
					provider: "openai",
					name: "GPT 6.1 Mini",
					baseUrl: "https://api.openai.com/v1",
				}),
			).compat.supportsPromptCacheBreakpoints,
		).toBe(true);

		expect(
			resolveModelPolicy(
				completionsSpec({ id: "gpt-5.5", provider: "openai", baseUrl: "https://api.openai.com/v1" }),
			).compat.supportsPromptCacheBreakpoints,
		).toBe(false);
		expect(
			resolveModelPolicy(
				responsesSpec({
					id: "gpt-5.6",
					provider: "openrouter",
					name: "GPT 5.6 through OpenRouter",
					baseUrl: "https://openrouter.ai/api/v1",
				}),
			).compat.supportsPromptCacheBreakpoints,
		).toBe(false);
		expect(
			resolveModelPolicy(
				responsesSpec({ id: "gpt-4.1", provider: "openai", name: "GPT 4.1", baseUrl: "https://api.openai.com/v1" }),
			).compat.supportsPromptCacheBreakpoints,
		).toBe(false);
		expect(
			resolveModelPolicy(
				responsesSpec({
					id: "gpt-5.6",
					provider: "openai",
					name: "GPT 5.6",
					baseUrl: "https://api.openai.com.evil/v1",
				}),
			).compat.supportsPromptCacheBreakpoints,
		).toBe(false);
	});

	it("keeps custom endpoint support opt-in", () => {
		const compat = resolveModelPolicy(
			completionsSpec({
				id: "gpt-5.6",
				compat: { supportsPromptCacheBreakpoints: true, promptCacheBreakpointTtl: "30m" },
			}),
		).compat;

		expect(compat.supportsPromptCacheBreakpoints).toBe(true);
		expect(compat.promptCacheBreakpointTtl).toBe("30m");
	});
});

describe("Responses configuration_update compat", () => {
	/** The gpt-6-astra id served by a custom Responses-compatible proxy. */
	function astraProxySpec(overrides: Partial<ModelSpec<"openai-responses">> = {}): ModelSpec<"openai-responses"> {
		return responsesSpec({
			id: "gpt-6-astra",
			name: "GPT-6 Astra",
			provider: "astra-proxy",
			baseUrl: "https://proxy.example.com/v1",
			reasoning: true,
			contextWindow: 400_000,
			maxTokens: 128_000,
			...overrides,
		});
	}

	it("turns supportsConfigurationUpdate on for the GPT-6 family on any host and leaves GPT-5.6 off", () => {
		// The class rule is keyed on the GPT-6 revision, not on the host: a custom
		// proxy serving any GPT-6 id gets the item, earlier generations never do.
		for (const id of ["gpt-6-astra", "gpt-6-sol", "gpt-6.1-sol", "gpt-6-luna"]) {
			expect(buildModel(astraProxySpec({ id, name: id })).compat.supportsConfigurationUpdate).toBe(true);
		}
		expect(
			buildModel(astraProxySpec({ id: "gpt-5.6-sol", name: "GPT-5.6 Sol" })).compat.supportsConfigurationUpdate,
		).toBe(false);
	});

	it("keeps OpenRouter's GPT-6 rows on request-level effort changes", () => {
		const model = buildModel({
			...astraProxySpec({ id: "openai/gpt-6-sol", name: "OpenAI: GPT-6 Sol" }),
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
		});
		expect(model.compat.supportsConfigurationUpdate).toBe(false);
	});

	it("lets a spec-level compat override switch configuration_update off for a custom endpoint", () => {
		// Spec-authored overrides are the last compat layer, so a models.yml
		// `compat.supportsConfigurationUpdate: false` beats the class rule.
		const model = buildModel(astraProxySpec({ compat: { supportsConfigurationUpdate: false } }));
		expect(model.compat.supportsConfigurationUpdate).toBe(false);
	});
});

describe("GitHub Copilot catalog corrections", () => {
	it("prices Copilot Haiku 5.5 cache legs per tier without a second long-context tier", () => {
		// `billing.token_prices` carries no cache prices for Haiku 5.5, so both
		// discovered tiers arrive with $0 cache legs.
		const base = buildModel(
			completionsSpec({
				id: "claude-haiku-5.5",
				provider: "github-copilot",
				cost: { input: 0.1, output: 0.5, cacheRead: 0, cacheWrite: 0 },
			}),
		);
		expect(base.cost).toEqual({ input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 });
		// The `-1m` sibling is the long tier itself; a nested tier would charge it 5x twice.
		const long = buildModel(
			completionsSpec({
				id: "claude-haiku-5.5-1m",
				provider: "github-copilot",
				cost: { input: 0.5, output: 2.5, cacheRead: 0, cacheWrite: 0 },
			}),
		);
		expect(long.cost).toEqual({ input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 });
	});
});

describe("isOfficialAnthropicApiUrl", () => {
	it("treats a missing baseUrl as official", () => {
		expect(isOfficialAnthropicApiUrl(undefined)).toBe(true);
	});

	it("accepts the https first-party host", () => {
		expect(isOfficialAnthropicApiUrl("https://api.anthropic.com/v1")).toBe(true);
	});

	it("rejects non-https schemes", () => {
		expect(isOfficialAnthropicApiUrl("http://api.anthropic.com")).toBe(false);
	});

	it("rejects lookalike hostnames", () => {
		expect(isOfficialAnthropicApiUrl("https://api.anthropic.com.evil.com")).toBe(false);
	});
});

describe("explicit thinking ladders", () => {
	it("inherit rule effort budgets without replacing explicit budgets", () => {
		const spec: ModelSpec<"google-generative-ai"> = {
			id: "gemini-2.5-pro",
			name: "Gemini 2.5 Pro",
			provider: "google",
			api: "google-generative-ai",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			reasoning: true,
			input: ["text"],
			contextWindow: 1000000,
			maxTokens: 65536,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			thinking: { mode: "budget", efforts: [Effort.Low, Effort.High] },
		};
		const inherited = resolveModelPolicy(spec).thinking?.effortBudgets;
		expect(inherited?.low).toBeNumber();
		expect(inherited?.high).toBeNumber();
		expect(
			resolveModelPolicy({
				...spec,
				thinking: { mode: "budget", efforts: [Effort.Low, Effort.High], effortBudgets: { high: 1234 } },
			}).thinking?.effortBudgets,
		).toEqual({ high: 1234 });
	});
});

describe("Gemini 4 long decodes", () => {
	// A request capped at a reported per-segment limit (32,768 from the Gemini
	// API's models.get, 65,536 on Vertex) ends with MAX_TOKENS instead of a
	// continuation token, so a long answer could never resume.
	it("lifts the reported per-segment output cap on the Gemini API and Vertex", () => {
		for (const id of ["gemini-4-argon", "gemini-4-carbon", "gemini-4-hydrogen"]) {
			for (const [api, provider, reported] of [
				["google-generative-ai", "google", 32_768],
				["google-vertex", "google-vertex", 65_536],
			] as const) {
				const model = buildModel({
					id,
					name: id,
					api,
					provider,
					baseUrl: "",
					reasoning: true,
					input: ["text", "image"],
					contextWindow: 1_048_576,
					maxTokens: reported,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				} as ModelSpec<typeof api>);
				expect(model.maxTokens).toBe(262_144);
			}
		}
	});
});
