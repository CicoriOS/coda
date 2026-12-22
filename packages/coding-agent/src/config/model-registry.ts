import type { ApiKeyResolver, ResolvedApiKey, UsageProvider } from "@oh-my-pi/pi-ai";
import type { AuthApiKeyOptions } from "@oh-my-pi/pi-ai/auth-storage";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { getProviderHooks, type ProviderHooks, setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { registerOAuthProvider, unregisterOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@oh-my-pi/pi-ai/oauth/types";
import { setCodexAttestationProvider } from "@oh-my-pi/pi-ai/providers/openai-codex-attestation";
import { OAuthRefreshUnavailableError } from "@oh-my-pi/pi-ai/error";
import type {
	Api,
	Context,
	Model,
	ModelSpec,
	RemoteCompactionConfig,
	SimpleStreamOptions,
	StreamOptions,
	ThinkingConfig,
} from "@oh-my-pi/pi-ai/types";
import type {
	ImageGenerationOptions,
	ImageGenerationRequest,
	ImageGenerationResult,
} from "@oh-my-pi/pi-ai/images/types";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { modelKind, type ModelKind, servedKinds } from "@oh-my-pi/pi-catalog/types";
import { logger } from "@oh-my-pi/pi-utils";
import { resolveProviderModelReference } from "./model-resolver";
import { generateCodexAttestation } from "../live/attestation";
import type { AuthStorage } from "../session/auth-storage";
import { type ApiKeyResolverModel, type ApiKeyResolverOptions, createApiKeyResolver } from "./api-key-resolver";
import { buildRegisteredModel, normalizeSuppressedSelector } from "./custom-models";
import { mergeRemoteCompactionConfig } from "./model-patch";
import {
	createConfigHeaderResolver,
	invalidateAllCommandConfigs,
	invalidateCommandConfig,
	isCommandConfigValue,
	resolveConfigValue,
} from "./resolve-config-value";
import { type Settings, settings } from "./settings";

import { cfgDisabledProviders } from "./model-settings";
import {
	cfgCompactionModelThresholds,
	cfgCompactionModelThresholdsEnabled,
	cfgExtendedContext,
} from "../session/context-settings";
import { matchModelCompactionThreshold } from "./compaction-threshold";

// DeviceCheck attestation (`x-oai-attestation`) for ChatGPT-OAuth Codex
// requests; the pi-ai provider resolves it just-in-time per request.
setCodexAttestationProvider(generateCodexAttestation);

export const kNoAuth = "N/A";

export function isAuthenticated(apiKey: string | undefined | null): apiKey is string {
	return Boolean(apiKey) && apiKey !== kNoAuth;
}

const KIND_LIST = new Intl.ListFormat("en", { type: "disjunction" });

function validateProviderConfiguration(providerName: string, config: ProviderConfigInput): void {
	if (config.streamSimple && !config.api) {
		throw new Error(`Provider ${providerName}: "api" is required when registering streamSimple.`);
	}
	if (!config.models?.length) return;
	if (!config.baseUrl) throw new Error(`Provider ${providerName}: "baseUrl" is required when defining custom models.`);
	if (!config.apiKey && !config.oauth) {
		throw new Error(`Provider ${providerName}: "apiKey" or "oauth" is required when defining models.`);
	}
	for (const model of config.models) {
		if (!model.id) throw new Error(`Provider ${providerName}: model missing "id"`);
		const api = model.api ?? config.api;
		if (!api) throw new Error(`Provider ${providerName}, model ${model.id}: no "api" specified.`);
		if (model.kind === undefined) continue;
		const served = servedKinds(api);
		if (served && !served.includes(model.kind)) {
			throw new Error(
				`Provider ${providerName}, model ${model.id}: kind "${model.kind}" does not match api "${api}", which serves kind ${KIND_LIST.format(served.map(k => `"${k}"`))}.`,
			);
		}
	}
}

function getDisabledProviderIdsFromSettings(settingsInstance?: Settings): Set<string> {
	try {
		return new Set(cfgDisabledProviders.get(settingsInstance ?? settings));
	} catch {
		return new Set();
	}
}

/**
 * Whether extended context windows are enabled: advertised maximum windows
 * plus premium long-context tiers. Matches the schema default (`false`) when
 * no settings source is available (SDK embedding without settings, early
 * boot): callers get default windows until they opt in, never silently
 * elevated ones.
 */
function isExtendedContextEnabledFromSettings(settingsInstance?: Settings): boolean {
	try {
		return cfgExtendedContext.get(settingsInstance ?? settings);
	} catch {
		return false;
	}
}

/** The `compaction.modelThresholds` map in force, or undefined when it is switched off or unreadable. */
function getModelCompactionPointsFromSettings(settingsInstance?: Settings): unknown {
	try {
		const scope = settingsInstance ?? settings;
		return cfgCompactionModelThresholdsEnabled.get(scope) ? cfgCompactionModelThresholds.get(scope) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Whether `model`'s `compaction.modelThresholds` token entry needs more than
 * `window`. A base entry stands in for the window, so it needs a larger one
 * once it exceeds `window`; a fixed trigger (`"f90000"`) needs room above it,
 * so it does at `window` already. Such an entry opts that model into its
 * extended window. Percentage entries scale with the window and never opt in.
 */
function compactionPointReaches(points: unknown, model: Model<Api>, window: number): boolean {
	const threshold = matchModelCompactionThreshold(points, model)?.threshold;
	if (!threshold || threshold.thresholdTokens <= 0) return false;
	return threshold.fixed ? threshold.thresholdTokens >= window : threshold.thresholdTokens > window;
}

function contextWindowKey(model: { provider: string; id: string }): string {
	return `${model.provider}\u0000${model.id}`;
}

/** The context window a model runs with by default, and the larger one extended context opts it into. */
export interface ContextWindowTiers {
	standard: number;
	extended: number;
}

/** Authentication material returned to legacy extensions for one model request. */
export type ResolvedRequestAuth =
	| {
			ok: true;
			apiKey?: string;
			headers?: Record<string, string>;
			env?: Record<string, string>;
	  }
	| { ok: false; error: string };

/** Only explicit registrations populate the catalog. Mirrors replay the same registrations in order. */
export class ModelRegistry {
	#models: Model<Api>[] = [];
	#definitions = new Map<string, ProviderConfigInput>();
	#overrides = new Map<string, ProviderConfigInput>();
	#byKind = new Map<ModelKind, Model<Api>[]>();
	#providerKeys: Map<string, string> = new Map();
	#registeredProviderSources: Set<string> = new Set();
	#suppressedSelectors: Map<string, number> = new Map();
	#windowTiers = new Map<string, ContextWindowTiers>();
	// A catalog row refitted to the other tier by `fitContextWindow`; a row has only one other tier.
	#refittedRows = new WeakMap<Model<Api>, Model<Api>>();
	#commandConfigs: Map<string, Set<string>> = new Map();
	#runtimeProvidersBySource: Map<string, Set<string>> = new Map();
	#runtimeProviderSourceByName: Map<string, string> = new Map();
	#settings: Settings | undefined;
	/** Registry this one mirrors (on another thread); see the constructor option. */
	#owner: ModelRegistryOwner | undefined;
	readonly modelsDbPath?: string;
	#runtimeRegistrations: ModelRegistryRegisterChange[] = [];
	#mirrorListeners = new Set<(batch: ModelRegistryMirrorBatch) => void>();
	#pendingMirrorChanges: ModelRegistryMirrorChange[] = [];
	#mirrorFlushQueued = false;
	// Sequence number of the latest runtime change (owner) or the latest applied one (mirror).
	#mirrorSeq = 0;
	// Nesting depth of runtime-change entry points; only the outermost records a change.
	#mirrorChangeDepth = 0;

	/**
	 * Accumulate every command-backed (`!cmd`) config value from an apiKey and a
	 * header record into `target`. Used at load time to record which commands a
	 * provider depends on so the 401 refresh path can invalidate all of them.
	 */
	#collectCommandConfigValues(
		target: Set<string>,
		apiKey: string | undefined,
		headers: Record<string, string> | undefined,
	): void {
		if (isCommandConfigValue(apiKey)) target.add(apiKey);
		if (!headers) return;
		for (const key in headers) {
			const value = headers[key];
			if (isCommandConfigValue(value)) target.add(value);
		}
	}

	/**
	 * Drop the process-cached results of every command-backed config value a
	 * provider carries (apiKey plus provider/model header commands) so
	 * the next resolve re-runs them. Invoked on the 401 force-refresh path: the
	 * apiKey alone was refreshed before, leaving command-backed header
	 * credentials pinned to their stale value across the retry (#9760).
	 */
	#invalidateProviderCommandConfigs(provider: string): void {
		this.#owner?.invalidateCommandConfigs(provider);
		this.#invalidateLocalProviderCommandConfigs(provider);
		this.#recordMirrorChange({ kind: "invalidateCommands", provider });
	}

	/** Drop only this process's cached results for `provider`'s command-backed values. */
	#invalidateLocalProviderCommandConfigs(provider: string): void {
		const runtimeConfigs = this.#commandConfigs.get(provider);
		if (!runtimeConfigs) return;
		for (const config of runtimeConfigs) invalidateCommandConfig(config);
	}

	#recordRuntimeCommandConfigs(providerName: string, config: ProviderConfigInput): void {
		const target = this.#commandConfigs.get(providerName) ?? new Set<string>();
		this.#collectCommandConfigValues(target, config.apiKey, config.headers);
		for (const modelDef of config.models ?? []) {
			this.#collectCommandConfigValues(target, undefined, modelDef.headers);
		}
		if (target.size > 0) this.#commandConfigs.set(providerName, target);
		else this.#commandConfigs.delete(providerName);
	}

	#invalidateAllCommandConfigs(): void {
		this.#owner?.invalidateCommandConfigs();
		invalidateAllCommandConfigs();
		this.#recordMirrorChange({ kind: "invalidateCommands", provider: undefined });
	}

	/**
	 * Drop this process's cached `!command` results (one provider's, or all) so
	 * the next key or header resolve re-runs them. A mirror registry forwards
	 * this to its {@link ModelRegistryOwner}, whose resolver mints the keys.
	 */
	invalidateCommandConfigs(provider?: string): void {
		if (provider === undefined) this.#invalidateAllCommandConfigs();
		else this.#invalidateProviderCommandConfigs(provider);
	}

	constructor(
		readonly authStorage: AuthStorage,
		options?: { settings?: Settings; cacheDbPath?: string; owner?: ModelRegistryOwner },
	) {
		this.#owner = options?.owner;
		this.#settings = options?.settings;
		this.modelsDbPath = options?.cacheDbPath;
		if (!this.#owner) authStorage.keys.setResolver(resolveConfigValue);
	}

	mirrorInputs(): ModelRegistryMirrorInputs {
		return { settings: this.#settings, cacheDbPath: this.modelsDbPath };
	}

	/**
	 * Follow this registry's runtime state from a mirror: `snapshot` reproduces
	 * it now (every live registration), and
	 * `listener` then receives each later change batch in order, coalesced per
	 * microtask, until `unsubscribe`.
	 */
	subscribeMirror(listener: (batch: ModelRegistryMirrorBatch) => void): {
		snapshot: ModelRegistryMirrorBatch;
		unsubscribe: () => void;
	} {
		this.#mirrorListeners.add(listener);
		return {
			snapshot: { seq: this.#mirrorSeq, changes: [...this.#runtimeRegistrations] },
			unsubscribe: () => {
				this.#mirrorListeners.delete(listener);
			},
		};
	}

	/**
	 * Mirror only: apply a batch from the owner's {@link subscribeMirror} — the
	 * snapshot first, then each change batch in order. Changes the mirror
	 * already applied (by sequence number) are skipped.
	 */
	applyMirrorBatch(batch: ModelRegistryMirrorBatch): void {
		if (!this.#owner) throw new Error("applyMirrorBatch: this registry is not a mirror");
		for (const change of batch.changes) {
			if (change.seq <= this.#mirrorSeq) continue;
			try {
				this.#applyMirrorChange(change);
			} catch (error) {
				// The owner hit the same failure applying it; its partial effect is mirrored.
				logger.warn("model registry mirror: owner change failed to apply", {
					change: change.kind,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		this.#mirrorSeq = Math.max(this.#mirrorSeq, batch.seq);
	}

	#applyMirrorChange(change: ModelRegistryMirrorChange): void {
		switch (change.kind) {
			case "register":
				this.#registerProvider(change.name, change.config, change.sourceId);
				return;
			case "unregister":
				this.#unregisterProvider(change.name);
				return;
			case "clearSources":
				this.#clearSourceRegistrations(change.sourceIds);
				return;
			case "syncSources":
				this.#syncExtensionSources(change.activeSourceIds);
				return;
			case "policies":
				this.#rebuildCatalog();
				return;
			case "invalidateCommands":
				// Local caches only: forwarding to the owner would echo the invalidation back.
				if (change.provider === undefined) invalidateAllCommandConfigs();
				else this.#invalidateLocalProviderCommandConfigs(change.provider);
				return;
		}
	}

	/**
	 * Run one public runtime-change entry point; only the outermost one is
	 * recorded for mirrors, and only when it completed.
	 */
	#runtimeChange(change: ModelRegistryMirrorChangeInput, apply: () => void): void {
		const outermost = this.#mirrorChangeDepth === 0;
		this.#mirrorChangeDepth++;
		try {
			apply();
		} finally {
			this.#mirrorChangeDepth--;
		}
		if (outermost) this.#recordMirrorChange(change);
	}

	/** Owner only: number `change` and queue it for subscribed mirrors. A mirror's own sequence tracks its owner's. */
	#recordMirrorChange(change: ModelRegistryMirrorChangeInput): void {
		if (this.#owner) return;
		const recorded: ModelRegistryMirrorChange = { ...change, seq: ++this.#mirrorSeq };
		// After the registration ran: a source handoff inside it already dropped the provider's older entries.
		if (recorded.kind === "register") this.#runtimeRegistrations.push(recorded);
		if (this.#mirrorListeners.size === 0) return;
		this.#pendingMirrorChanges.push(recorded);
		this.#scheduleMirrorFlush();
	}

	#scheduleMirrorFlush(): void {
		if (this.#mirrorFlushQueued || this.#mirrorListeners.size === 0) return;
		this.#mirrorFlushQueued = true;
		queueMicrotask(() => this.#flushMirror());
	}

	#flushMirror(): void {
		this.#mirrorFlushQueued = false;
		const changes = this.#pendingMirrorChanges;
		this.#pendingMirrorChanges = [];
		if (this.#mirrorListeners.size === 0) return;
		const batch: ModelRegistryMirrorBatch = { seq: this.#mirrorSeq, changes };
		for (const listener of this.#mirrorListeners) {
			try {
				listener(batch);
			} catch (error) {
				logger.warn("model registry mirror listener failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	async reapplyModelPolicies(): Promise<void> {
		if (this.#owner) return this.#owner.reapplyModelPolicies();
		this.#rebuildCatalog();
		this.#recordMirrorChange({ kind: "policies" });
	}

	#rebuildCatalog(): void {
		const models: Model<Api>[] = [];
		this.#windowTiers.clear();
		const extended = isExtendedContextEnabledFromSettings(this.#settings);
		const points = getModelCompactionPointsFromSettings(this.#settings);
		for (const [provider, config] of this.#definitions) {
			const override = this.#overrides.get(provider);
			for (const definition of config.models ?? []) {
				const model = buildRegisteredModel(provider, config, definition, override);
				const standard = model.contextWindow;
				const maximum = definition.maxContextWindow;
				if (standard !== null && maximum !== undefined && maximum > standard) {
					this.#windowTiers.set(contextWindowKey(model), { standard, extended: maximum });
					if (extended || compactionPointReaches(points, model, standard)) model.contextWindow = maximum;
				}
				models.push(model);
			}
		}
		this.#models = models;
		this.#byKind.clear();
	}

	contextWindowTiers(model: { provider: string; id: string }): ContextWindowTiers | undefined {
		return this.#windowTiers.get(contextWindowKey(model));
	}

	/**
	 * `model` with the tier `scope`'s own settings select: extended when its
	 * `extendedContext` is on or its `compaction.modelThresholds` entry for the
	 * model reaches past the standard window, else standard. Catalog rows follow
	 * the registry's settings; a session whose settings differ (a subagent with a
	 * `task.agentCompactionThresholdOverrides` entry runs with model entries off)
	 * adopts rows through this so it never inherits another scope's opt-in.
	 * Returns `model` itself when it already has that window.
	 */
	fitContextWindow(model: Model<Api>, scope: Settings): Model<Api> {
		const tiers = this.contextWindowTiers(model);
		if (!tiers || (model.contextWindow !== tiers.standard && model.contextWindow !== tiers.extended)) return model;
		const window =
			isExtendedContextEnabledFromSettings(scope) ||
			compactionPointReaches(getModelCompactionPointsFromSettings(scope), model, tiers.standard)
				? tiers.extended
				: tiers.standard;
		if (model.contextWindow === window) return model;
		const cached = this.#refittedRows.get(model);
		if (cached?.contextWindow === window) return cached;
		const refitted = { ...model, contextWindow: window };
		this.#refittedRows.set(model, refitted);
		return refitted;
	}

	/** Identity of the current full catalog snapshot. Credential availability is checked separately. */
	get catalogRevision(): object {
		return this.#models;
	}

	getAll(kind: ModelKind | "all" = "chat"): Model<Api>[] {
		if (kind === "all") return this.#models;
		let models = this.#byKind.get(kind);
		if (!models) {
			models = this.#models.filter(model => modelKind(model) === kind);
			this.#byKind.set(kind, models);
		}
		return models;
	}

	getAvailableForProviders(providers: ReadonlySet<string>, kind: ModelKind | "all" = "chat"): Model<Api>[] {
		const requested = new Set([...providers].map(provider => provider.trim().toLowerCase()));
		return this.#available(kind, requested);
	}

	getAvailable(kind: ModelKind | "all" = "chat"): Model<Api>[] {
		return this.#available(kind);
	}

	#available(kind: ModelKind | "all", requested?: ReadonlySet<string>): Model<Api>[] {
		const disabled = getDisabledProviderIdsFromSettings(this.#settings);
		const allowed = new Set<string>();
		for (const provider of this.#definitions.keys()) {
			if (disabled.has(provider) || (requested && !requested.has(provider.toLowerCase()))) continue;
			if (this.authStorage.keys.source(provider) || this.authStorage.keys.keyless(provider)) allowed.add(provider);
		}
		return this.getAll(kind).filter(model => allowed.has(model.provider));
	}

	/**
	 * Check whether auth is configured for a model's provider.
	 *
	 * Mirrors the upstream `@mariozechner/pi-coding-agent` API surface so that
	 * external plugins/extensions and downstream wrappers (e.g. subagent launch
	 * paths that pre-flight auth before model resolution) can probe a model
	 * without resolving an API key. Returns true for keyless providers as well
	 * as providers with stored credentials. See issue #993.
	 *
	 * Side-effect-free and synchronous: a command-backed key (`!cmd`) counts as
	 * configured by its presence alone — the program is NOT executed — and OAuth
	 * tokens are NOT refreshed (`authStorage.hasResolvableAuth`). This is what keeps the
	 * model-switch pre-flight off the event loop's hot path; the real key
	 * (command execution + OAuth refresh) is resolved lazily per request.
	 */
	hasConfiguredAuth(model: Model<Api>): boolean {
		const keyConfig = this.#providerKeys.get(model.provider);
		return (
			keyConfig !== undefined ||
			this.authStorage.keys.source(model.provider) !== undefined ||
			this.authStorage.keys.keyless(model.provider)
		);
	}

	hasConcreteAuth(provider: string): boolean {
		const keyConfig = this.#providerKeys.get(provider);
		return (
			keyConfig !== undefined ||
			this.authStorage.keys.source(provider)?.concrete === true ||
			this.authStorage.keys.keyless(provider)
		);
	}

	hasCommandBackedApiKey(provider: string): boolean {
		const keyConfig = this.#providerKeys.get(provider);
		return isCommandConfigValue(keyConfig);
	}

	hasProvider(providerId: string): boolean {
		return this.#definitions.has(providerId) && !this.#isProviderDisabled(providerId);
	}

	/**
	 * Find a model by provider and ID. A provider disabled in settings has no
	 * models to find: every caller that falls back to a literal lookup when
	 * availability-filtered resolution misses (retry fallback candidates,
	 * advisors, restored and CLI models) would otherwise reach it anyway.
	 */
	find(provider: string, modelId: string): Model<Api> | undefined {
		if (this.#isProviderDisabled(provider)) return undefined;
		return resolveProviderModelReference(provider, modelId, this.#models);
	}

	/** Whether settings disable `provider` (`disabledProviders`). */
	#isProviderDisabled(provider: string): boolean {
		return getDisabledProviderIdsFromSettings(this.#settings).has(provider);
	}

	getProviderModels(provider: string): Model<Api>[] {
		const normalizedProvider = provider.trim().toLowerCase();
		return this.#models.filter(
			model => model.provider.toLowerCase() === normalizedProvider,
		);
	}

	getProviderBaseUrl(provider: string): string | undefined {
		return this.#overrides.get(provider)?.baseUrl ?? this.#definitions.get(provider)?.baseUrl;
	}

	async getProviderHeaders(provider: string): Promise<Record<string, string> | undefined> {
		const resolve = createConfigHeaderResolver([
			this.#definitions.get(provider)?.headers,
			this.#overrides.get(provider)?.headers,
		]);
		return await resolve?.();
	}

	/** Materialize a model's complete configured header chain for one request. */
	async resolveModelHeaders(model: Model<Api>, signal?: AbortSignal): Promise<Record<string, string> | undefined> {
		if (model.resolveHeaders) return await model.resolveHeaders(signal);
		return model.headers ? { ...model.headers } : undefined;
	}

	#isKeylessProvider(provider: string): boolean {
		return this.authStorage.keys.keyless(provider) && this.authStorage.keys.source(provider) === undefined;
	}

	/** Resolve a model's request credential or the no-auth sentinel. */
	async getApiKey(
		model: Model<Api>,
		sessionId?: string,
		options?: { signal?: AbortSignal },
	): Promise<string | undefined> {
		// A disabled provider gets no credential, so no request reaches it however
		// its model was obtained.
		if (this.#isProviderDisabled(model.provider)) return undefined;
		if (this.#isKeylessProvider(model.provider)) {
			return kNoAuth;
		}
		return this.authStorage.keys.get(model.provider, sessionId, {
			baseUrl: model.baseUrl,
			modelId: model.id,
			signal: options?.signal,
		});
	}

	/** Resolve request authentication through the historical Pi extension facade. */
	async getApiKeyAndHeaders(model: Model<Api>): Promise<ResolvedRequestAuth> {
		try {
			const apiKey = await this.getApiKey(model);
			if (apiKey === undefined) {
				return { ok: false, error: `No API key found for "${model.provider}"` };
			}
			const headers = await this.getProviderHeaders(model.provider);
			return { ok: true, apiKey, headers };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	/**
	 * Resolve a provider's credential or the no-auth sentinel, for availability
	 * checks. A transient OAuth refresh failure resolves `undefined` (like
	 * `authStorage.keys.get`); request paths use
	 * {@link getApiKeyWithCredentialForProvider}, which surfaces it.
	 */
	async getApiKeyForProvider(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<string | undefined> {
		try {
			return (await this.getApiKeyWithCredentialForProvider(provider, sessionId, options))?.apiKey;
		} catch (error) {
			if (error instanceof OAuthRefreshUnavailableError) return undefined;
			throw error;
		}
	}

	/**
	 * Resolve a provider's request credential or the no-auth sentinel.
	 *
	 * `options.forceRefresh` powers step (b) of the auth-retry policy. Rejects
	 * with `OAuthRefreshUnavailableError` (transient, retryable) when OAuth
	 * refresh failed with a retryable error and nothing else can serve.
	 */
	async getApiKeyWithCredentialForProvider(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<ResolvedApiKey | undefined> {
		if (this.#isProviderDisabled(provider)) return undefined;
		if (options?.forceRefresh) this.#invalidateProviderCommandConfigs(provider);
		if (this.#isKeylessProvider(provider)) {
			return { apiKey: kNoAuth };
		}
		return this.authStorage.keys.getWithCredential(provider, sessionId, {
			baseUrl: options?.baseUrl,
			modelId: options?.modelId,
			serviceTier: options?.serviceTier,
			forceRefresh: options?.forceRefresh,
			refreshReason: options?.refreshReason,
			rejectedAccessToken: options?.rejectedAccessToken,
			signal: options?.signal,
		});
	}

	/**
	 * Build an {@link ApiKeyResolver} implementing the central a/b/c auth-retry
	 * policy. Accepts a provider id with options, or a model with an optional
	 * session id (`resolver(model, sessionId)`) which derives `baseUrl`/`modelId`
	 * from the model. Callers that need the initial key for a guard can call
	 * `resolveApiKeyOnce(resolver)`.
	 */
	resolver(provider: string, options?: ApiKeyResolverOptions): ApiKeyResolver;
	resolver(model: ApiKeyResolverModel, sessionId?: string): ApiKeyResolver;
	resolver(target: string | ApiKeyResolverModel, optionsOrSessionId?: ApiKeyResolverOptions | string): ApiKeyResolver {
		const options = typeof optionsOrSessionId === "string" ? { sessionId: optionsOrSessionId } : optionsOrSessionId;
		if (typeof target === "string") {
			return createApiKeyResolver(this, target, options);
		}
		return createApiKeyResolver(this, target.provider, {
			...options,
			baseUrl: target.baseUrl,
			modelId: target.id,
		});
	}

	/** Resolve a synced selector exactly, only among models registered by the Chorus channels. */
	findChorusModel(selector: string): Model | undefined {
		const entry = this.#models.find(({ provider, id }) =>
			provider.startsWith("cgs-") && (id === selector || `${provider}/${id}` === selector),
		);
		if (!entry || !this.#providerKeys.has(entry.provider)) return undefined;
		return this.find(entry.provider, entry.id);
	}

	/** Whether a model uses OAuth credentials. Kept separate from subscription billing for cache-tier decisions. */
	isUsingOAuth(model: Model<Api>): boolean {
		return this.authStorage.credentials.hasOAuth(model.provider);
	}

	/** Whether a model's credentials represent subscription billing. */
	isUsingSubscription(model: Model<Api>): boolean {
		return this.authStorage.credentials.hasSubscription(model.provider);
	}

	#clearRuntimeProviderState(providerName: string): void {
		this.#providerKeys.delete(providerName);
		this.#overrides.delete(providerName);
		this.#definitions.delete(providerName);
		this.#commandConfigs.delete(providerName);
		this.#runtimeRegistrations = this.#runtimeRegistrations.filter(change => change.name !== providerName);
		// Hooks and rules are per-thread module state: a mirror drops its own copies too.
		setProviderHooks(providerName, undefined);
		setRuntimeProviderRule(providerName, undefined);
		if (this.#owner) return;
		this.authStorage.keys.removeConfig(providerName);
		this.authStorage.usage.removeProvider(providerName);
	}

	/**
	 * Remove custom API/OAuth registrations for one or more extension sources.
	 * The model catalog is rebuilt once, however many sources are cleared.
	 */
	clearSourceRegistrations(sourceIds: string | Iterable<string>): void {
		if (this.#ignoreMirrorLocalChange("clearSourceRegistrations")) return;
		const ids = typeof sourceIds === "string" ? [sourceIds] : [...sourceIds];
		this.#runtimeChange({ kind: "clearSources", sourceIds: ids }, () => this.#clearSourceRegistrations(ids));
	}

	#clearSourceRegistrations(sourceIds: readonly string[]): void {
		let cleared = false;
		for (const sourceId of sourceIds) {
			unregisterCustomApis(sourceId);
			unregisterOAuthProviders(sourceId);
			const sourceProviders = this.#runtimeProvidersBySource.get(sourceId);
			if (!sourceProviders || sourceProviders.size === 0) {
				continue;
			}
			this.#runtimeProvidersBySource.delete(sourceId);
			for (const providerName of sourceProviders) {
				if (this.#runtimeProviderSourceByName.get(providerName) !== sourceId) {
					continue;
				}
				this.#runtimeProviderSourceByName.delete(providerName);
				this.#clearRuntimeProviderState(providerName);
			}
			cleared = true;
		}
		if (cleared) this.#rebuildCatalog();
	}

	/**
	 * Remove one extension-registered provider.
	 */
	unregisterProvider(providerName: string): void {
		if (this.#ignoreMirrorLocalChange("unregisterProvider")) return;
		this.#runtimeChange({ kind: "unregister", name: providerName }, () => this.#unregisterProvider(providerName));
	}

	#unregisterProvider(providerName: string): void {
		const sourceId = this.#runtimeProviderSourceByName.get(providerName);
		if (sourceId) {
			const sourceProviders = this.#runtimeProvidersBySource.get(sourceId);
			sourceProviders?.delete(providerName);
			if (sourceProviders?.size === 0) {
				this.#runtimeProvidersBySource.delete(sourceId);
			}
			this.#runtimeProviderSourceByName.delete(providerName);
		}
		unregisterOAuthProvider(providerName);
		this.#clearRuntimeProviderState(providerName);
		this.#rebuildCatalog();
	}

	/**
	 * Remove registrations for extension sources that are no longer active.
	 */
	syncExtensionSources(activeSourceIds: string[]): void {
		if (this.#ignoreMirrorLocalChange("syncExtensionSources")) return;
		const ids = [...activeSourceIds];
		this.#runtimeChange({ kind: "syncSources", activeSourceIds: ids }, () => this.#syncExtensionSources(ids));
	}

	#syncExtensionSources(activeSourceIds: readonly string[]): void {
		const activeSources = new Set(activeSourceIds);
		const inactiveSources = [...this.#registeredProviderSources].filter(sourceId => !activeSources.has(sourceId));
		this.#clearSourceRegistrations(inactiveSources);
		for (const sourceId of inactiveSources) {
			this.#registeredProviderSources.delete(sourceId);
		}
	}

	/**
	 * Register a provider dynamically (from extensions).
	 *
	 * If provider has models: replaces all existing models for this provider.
	 * If provider has only baseUrl/headers: overrides existing models' URLs.
	 * If provider has streamSimple: registers a custom API streaming function.
	 * If provider has oauth: registers OAuth provider for /login support.
	 */
	registerProvider(providerName: string, config: ProviderConfigInput, sourceId?: string): void {
		if (this.#ignoreMirrorLocalChange("registerProvider")) return;
		this.#runtimeChange({ kind: "register", name: providerName, config, sourceId }, () =>
			this.#registerProvider(providerName, config, sourceId),
		);
	}

	/**
	 * Whether a runtime registration call on this registry is dropped because it
	 * is a mirror: its owner holds every runtime registration (worker-side
	 * extension instances re-bound from the owner's prepared extensions repeat
	 * what the owner already registered) and pushes them through
	 * {@link applyMirrorBatch}, so the owner stays the single source of truth.
	 */
	#ignoreMirrorLocalChange(method: string): boolean {
		if (!this.#owner) return false;
		logger.debug(`ModelRegistry.${method} ignored on a mirror registry; its owner holds runtime registrations`);
		return true;
	}

	#registerProvider(providerName: string, config: ProviderConfigInput, sourceId: string | undefined): void {
		validateProviderConfiguration(providerName, config);
		if (sourceId) {
			this.#registeredProviderSources.add(sourceId);
			const previousSourceId = this.#runtimeProviderSourceByName.get(providerName);
			if (previousSourceId && previousSourceId !== sourceId) {
				const previousProviders = this.#runtimeProvidersBySource.get(previousSourceId);
				previousProviders?.delete(providerName);
				if (previousProviders && previousProviders.size === 0) {
					this.#runtimeProvidersBySource.delete(previousSourceId);
				}
				this.#clearRuntimeProviderState(providerName);
				unregisterOAuthProvider(providerName);
			}
			const sourceProviders = this.#runtimeProvidersBySource.get(sourceId) ?? new Set<string>();
			sourceProviders.add(providerName);
			this.#runtimeProvidersBySource.set(sourceId, sourceProviders);
			this.#runtimeProviderSourceByName.set(providerName, sourceId);
		}
		if (config.streamSimple && config.api) {
			const streamSimple = config.streamSimple;
			registerCustomApi(config.api, streamSimple, sourceId, (model, context, options) =>
				streamSimple(model, context, options as SimpleStreamOptions),
			);
		}

		if (config.oauth) {
			registerOAuthProvider({
				...config.oauth,
				id: providerName,
				sourceId,
			});
		}

		if (config.stream || config.generateImage) {
			const hooks: ProviderHooks = { ...getProviderHooks(providerName) };
			if (config.stream) hooks.stream = config.stream;
			if (config.generateImage) hooks.generateImage = config.generateImage;
			setProviderHooks(providerName, hooks);
		}
		// Rules change how every model of the provider builds; the rebuild below re-resolves them.
		if (config.rules) setRuntimeProviderRule(providerName, config.rules);

		if (config.usage && !this.#owner) {
			this.authStorage.usage.setProvider(providerName, config.usage, config.apiKey);
		}
		if (config.apiKey) {
			this.#providerKeys.set(providerName, config.apiKey);
			if (!this.#owner) this.authStorage.keys.setConfig(providerName, config.apiKey, { fallback: !!config.oauth });
		}
		this.#recordRuntimeCommandConfigs(providerName, config);

		if (config.models) {
			if (config.models.length) this.#definitions.set(providerName, config);
			else this.#definitions.delete(providerName);
		} else if (config.baseUrl || config.headers || config.apiKey || config.authHeader !== undefined || config.remoteCompaction || config.transport) {
			const previous = this.#overrides.get(providerName);
			this.#overrides.set(providerName, {
				baseUrl: config.baseUrl ?? previous?.baseUrl,
				apiKey: config.apiKey ?? previous?.apiKey,
				authHeader: config.authHeader ?? previous?.authHeader,
				headers: previous?.headers && config.headers ? { ...previous.headers, ...config.headers } : config.headers ?? previous?.headers,
				remoteCompaction: mergeRemoteCompactionConfig(previous?.remoteCompaction, config.remoteCompaction),
				transport: config.transport ?? previous?.transport,
			});
		}
		this.#rebuildCatalog();
	}

	/**
	 * Suppress a specific model selector (e.g., "provider/id") until a specific timestamp.
	 */
	suppressSelector(selector: string, untilMs: number): void {
		this.#suppressedSelectors.set(
			normalizeSuppressedSelector(selector, (provider, id) => this.find(provider, id) !== undefined),
			untilMs,
		);
	}

	/**
	 * Check if a model selector is currently suppressed due to rate limits.
	 */
	isSelectorSuppressed(selector: string): boolean {
		const normalizedSelector = normalizeSuppressedSelector(
			selector,
			(provider, id) => this.find(provider, id) !== undefined,
		);
		const suppressedUntil = this.#suppressedSelectors.get(normalizedSelector);
		if (!suppressedUntil) return false;
		if (suppressedUntil <= Date.now()) {
			this.#suppressedSelectors.delete(normalizedSelector);
			return false;
		}
		return true;
	}

	/**
	 * Clear the cooldown suppression for one selector after an explicit user selection.
	 */
	clearSuppressedSelector(selector: string): void {
		this.#suppressedSelectors.delete(
			normalizeSuppressedSelector(selector, (provider, id) => this.find(provider, id) !== undefined),
		);
	}

	/**
	 * Clear all cooldown suppressions recorded via {@link suppressSelector}.
	 */
	clearSuppressedSelectors(): void {
		this.#suppressedSelectors.clear();
	}
}

export interface ModelRegistryOwner {
	/** Drop the owner's cached `!command` results for `provider` (every provider when omitted). */
	invalidateCommandConfigs(provider?: string): void;
	reapplyModelPolicies(): Promise<void>;
}

/** What {@link ModelRegistry.mirrorInputs} reports: the construction inputs a mirror reuses. */
export interface ModelRegistryMirrorInputs {
	readonly cacheDbPath: string | undefined;
	/** Explicit settings source, or undefined for the process settings. */
	readonly settings: Settings | undefined;
}

/** A runtime change of an owner registry before it is numbered. */
type ModelRegistryMirrorChangeInput =
	| {
			readonly kind: "register";
			readonly name: string;
			readonly config: ProviderConfigInput;
			readonly sourceId: string | undefined;
	  }
	| { readonly kind: "unregister"; readonly name: string }
	| { readonly kind: "clearSources"; readonly sourceIds: readonly string[] }
	| { readonly kind: "syncSources"; readonly activeSourceIds: readonly string[] }
	| { readonly kind: "policies" }
	/** Owner dropped cached `!command` results (one provider's, or all when `provider` is undefined). */
	| { readonly kind: "invalidateCommands"; readonly provider: string | undefined };

/** A runtime change of an owner registry, as {@link ModelRegistry.applyMirrorBatch} replays it. */
export type ModelRegistryMirrorChange = ModelRegistryMirrorChangeInput & { readonly seq: number };

/** A recorded `registerProvider` call. */
type ModelRegistryRegisterChange = Extract<ModelRegistryMirrorChange, { kind: "register" }>;

export interface ModelRegistryMirrorBatch {
	/** Owner sequence number of the latest change this batch reflects. */
	readonly seq: number;
	readonly changes: readonly ModelRegistryMirrorChange[];
}

/**
 * Input type for registerProvider API (from extensions).
 */
export interface ProviderConfigInput {
	baseUrl?: string;
	apiKey?: string;
	api?: Api;
	streamSimple?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
	headers?: Record<string, string>;
	compat?: ModelSpec<Api>["compat"];
	remoteCompaction?: RemoteCompactionConfig<Api>;
	authHeader?: boolean;
	/** Streaming transport override — see {@link Model.transport}. */
	transport?: Model<Api>["transport"];
	/** Optional normalized usage fetcher. */
	usage?: UsageProvider;
	/** Streams every request to this provider's models in place of their api's adapter ({@link ProviderHooks.stream}). */
	stream?(model: Model<Api>, context: Context, options: StreamOptions): AssistantMessageEventStream;
	/** Generates images with this provider's image models ({@link ProviderHooks.generateImage}). */
	generateImage?(
		model: Model<Api>,
		request: ImageGenerationRequest,
		options: ImageGenerationOptions,
	): Promise<ImageGenerationResult>;
	/** Rule directives for every model of this provider, as a KDL `provider` block sets them (`{ "prompt-perturbation": true }`). */
	rules?: Readonly<Record<string, unknown>>;
	oauth?: {
		name: string;
		login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials | string>;
		refreshToken?(credentials: OAuthCredentials): Promise<OAuthCredentials>;
		getApiKey?(credentials: OAuthCredentials): string;
	};
	models?: Array<{
		id: string;
		name: string;
		capabilities?: Model["capabilities"];
		api?: Api;
		kind?: ModelKind;
		baseUrl?: string;
		/** Reasoning capability declared by the channel. */
		reasoning?: boolean;
		thinking?: ThinkingConfig;
		input: ("text" | "image")[];
		supportsTools?: boolean;
		/** Snapcompact frame shape, replacing the model line's default (see `Model.snapcompactShape`). */
		snapcompactShape?: Model<Api>["snapcompactShape"];
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
		contextWindow: number;
		/** Optional larger window selected by the extended-context policy. */
		maxContextWindow?: number;
		maxTokens: number;
		promptCache?: Model<Api>["promptCache"];
		/** WebSocket preference within catalog policy; explicit false disables transport selection. */
		preferWebsockets?: boolean;
		headers?: Record<string, string>;
		compat?: ModelSpec<Api>["compat"];
		contextPromotionTarget?: string;
		compactionModel?: string;
		remoteCompaction?: RemoteCompactionConfig<Api>;
		premiumMultiplier?: number;
	}>;
}
