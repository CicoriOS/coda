import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { $envExact, logger } from "@oh-my-pi/pi-utils";
import { type ApiKeyResolver, refreshingApiKeyResolver, type ResolvedApiKey } from "../auth-retry";
import * as AIError from "../error";
import { getOAuthProvider, type OAuthProviderInterface } from "../registry/oauth";
import type { SessionAffinity } from "./affinity";
import { type CredentialBlocks, providerTypeKey, serviceTierBlockScope } from "./blocks";
import type { CredentialPool } from "./pool";
import type { CredentialSelector, OAuthResolutionResult } from "./select";
import type {
	ApiKeyCredential,
	AuthApiKeyOptions,
	AuthPeekOptions,
	AuthCredential,
	AuthSource,
	KeysApi,
	OAuthCredential,
	OAuthRequestIdentity,
} from "./types";

type OAuthKeyEncoder = NonNullable<OAuthProviderInterface["getApiKey"]>;

/** A stored API key chosen for a request, and whether it leaves the request's service tier unserved. */
type StoredApiKeyChoice = { selection: { credential: ApiKeyCredential; index: number }; serviceTierUnavailable: boolean };

/**
 * Default config value resolver that checks env vars and treats as literal.
 * Does NOT support "!command" syntax (that requires omp-natives).
 */
async function defaultConfigValueResolver(config: string): Promise<string | undefined> {
	const envValue = $envExact(config);
	return envValue || config;
}

/** Runtime (--api-key) and config (models.yml) key overrides plus the config-value resolver. */
export class KeyOverrides {
	#runtimeOverrides: Map<string, string> = new Map();
	#configOverrides: Map<string, string> = new Map();
	#configFallbacks: Map<string, string> = new Map();
	#configValueResolver: (config: string) => Promise<string | undefined>;

	constructor(resolver?: (config: string) => Promise<string | undefined>) {
		this.#configValueResolver = resolver ?? defaultConfigValueResolver;
	}

	has(provider: string): boolean {
		return this.#runtimeOverrides.has(provider) || this.#configOverrides.has(provider);
	}

	runtimeKey(provider: string): string | undefined {
		return this.#runtimeOverrides.get(provider);
	}

	configKey(provider: string): string | undefined {
		return this.#configOverrides.get(provider);
	}

	/** Config value consulted only after stored OAuth/login credentials. */
	fallbackKey(provider: string): string | undefined {
		return this.#configFallbacks.get(provider);
	}

	/** Resolve a config value (env var name, "!command", literal) to the secret. */
	resolve(config: string): Promise<string | undefined> {
		return this.#configValueResolver(config);
	}

	/**
	 * Set a runtime API key override (not persisted to disk).
	 * Used for CLI --api-key flag.
	 */
	setRuntime(provider: string, apiKey: string): void {
		this.#runtimeOverrides.set(provider, apiKey);
	}

	/**
	 * Remove a runtime API key override.
	 */
	removeRuntime(provider: string): void {
		this.#runtimeOverrides.delete(provider);
	}

	/**
	 * Register a per-provider API key sourced from user configuration
	 * (e.g. `models.yml` `providers.<name>.apiKey`). Higher priority than
	 * stored credentials and OAuth tokens — when the user pins a key in
	 * config, that key is what authenticates outbound requests, regardless
	 * of whatever the broker happens to have loaded for that provider.
	 *
	 * Lower priority than {@link KeyOverrides.setRuntime} so a CLI `--api-key`
	 * still wins for the duration of a single invocation.
	 *
	 * `fallback: true` instead ranks the value below stored OAuth and `/login`
	 * credentials (at the env-var tier). Providers that own a `/login` flow use
	 * this so their default key reference (e.g. an unset env-var name, which
	 * resolves to its literal text) cannot shadow the key the user logged in with.
	 */
	setConfig(provider: string, apiKeyConfig: string, options?: { fallback?: boolean }): void {
		if (options?.fallback) {
			this.#configOverrides.delete(provider);
			this.#configFallbacks.set(provider, apiKeyConfig);
		} else {
			this.#configFallbacks.delete(provider);
			this.#configOverrides.set(provider, apiKeyConfig);
		}
	}

	/**
	 * Remove a single config-sourced API key (override or fallback).
	 */
	removeConfig(provider: string): void {
		this.#configOverrides.delete(provider);
		this.#configFallbacks.delete(provider);
	}

	/**
	 * Drop every config-sourced API key. Called by `ModelRegistry` before
	 * re-parsing `models.yml` so removed entries actually disappear.
	 */
	clearConfig(): void {
		this.#configOverrides.clear();
		this.#configFallbacks.clear();
	}

	/**
	 * Install the host's async config-value resolver. Coding-agent uses this so
	 * every stored/config credential reference shares command caching,
	 * failure backoff, and process hardening even when AuthStorage was created
	 * independently and later attached to a registry.
	 */
	setResolver(resolver: (config: string) => Promise<string | undefined>): void {
		this.#configValueResolver = resolver;
	}
}

/** Dependencies of the provider key precedence cascade. */
export interface KeyCascadeDeps {
	pool: CredentialPool;
	overrides: KeyOverrides;
	selector: CredentialSelector;
	blocks: CredentialBlocks;
	affinity: SessionAffinity;
	sourceLabel?: string;
}

/** Resolve runtime and extension overrides before stored credentials. */
export class KeyCascade implements KeysApi {
	#deps: KeyCascadeDeps;

	constructor(deps: KeyCascadeDeps) {
		this.#deps = deps;
	}

	/**
	 * The request key a provider's `getApiKey` hook builds from a stored OAuth
	 * row, or undefined when the hook rejects the row (an incomplete login).
	 */
	#encodeOAuthKey(getApiKey: OAuthKeyEncoder, credential: OAuthCredential): string | undefined {
		try {
			return getApiKey(credential);
		} catch (error) {
			logger.debug("Stored OAuth credential skipped: provider cannot build its key", { error: String(error) });
			return undefined;
		}
	}

	/**
	 * True when a stored credential is the provider's KDL `empty-fallback`
	 * keyless-mode marker — what an empty paste at an "Optional: paste API key"
	 * login prompt stores (e.g. `lm-studio-local` for lm-studio). The wire layer
	 * never sends these as a bearer (`isDiscoveryBearerApiKey` strips them), so
	 * auth-status surfaces must not count them either; otherwise the model hub
	 * and `/login` report the provider as authenticated while every request
	 * goes out bare (issue #12281). The credential itself stays stored: `/logout`
	 * can still remove it, and availability treats the provider as keyless.
	 */
	isKeylessFallback(provider: string, credential: AuthCredential): boolean {
		if (credential.type !== "api_key") return false;
		const login = authPolicyFor(provider)?.login;
		if (login?.kind !== "api-key") return false;
		const fallback = login.emptyFallback;
		return fallback !== undefined && fallback !== "" && credential.key === fallback;
	}

	/** Stored credentials that carry real auth — keyless-fallback markers excluded. */
	#getAuthBearingCredentials(provider: string): AuthCredential[] {
		return this.#deps.pool.credentials(provider).filter(credential => !this.isKeylessFallback(provider, credential));
	}

	/**
	 * True when the provider has stored credentials but none of them carries
	 * auth — i.e. its only credential is the KDL `empty-fallback` keyless-mode
	 * marker (an empty paste at an optional-key login prompt). Such a provider
	 * is configured-but-keyless: model availability treats it like an
	 * `auth: none` endpoint instead of locking it out (issue #12281).
	 */
	keyless(provider: string): boolean {
		const stored = this.#deps.pool.credentials(provider);
		return stored.length > 0 && stored.every(credential => this.isKeylessFallback(provider, credential));
	}

	source(provider: string): AuthSource | undefined {
		if (this.#deps.overrides.runtimeKey(provider) !== undefined) return { kind: "runtime", concrete: true };
		if (this.#deps.overrides.configKey(provider) !== undefined) return { kind: "config", concrete: true };
		const bearing = this.#getAuthBearingCredentials(provider);
		if (bearing.some(credential => credential.type === "oauth")) return { kind: "oauth", concrete: true };
		if (bearing.some(credential => credential.type === "api_key" && credential.source === "login")) {
			return { kind: "api_key", concrete: true };
		}
		if (this.#deps.overrides.fallbackKey(provider) !== undefined) return { kind: "config", concrete: true };
		if (bearing.some(credential => credential.type === "api_key")) return { kind: "api_key", concrete: true };
		return undefined;
	}

	async peek(provider: string, options?: AuthPeekOptions): Promise<string | undefined> {
		const runtimeKey = this.#deps.overrides.runtimeKey(provider);
		if (runtimeKey) {
			return runtimeKey;
		}

		const configKey = this.#deps.overrides.configKey(provider);
		if (configKey !== undefined) {
			return await this.#deps.overrides.resolve(configKey);
		}

		await this.#deps.pool.adoptExternalChanges();

		const oauth = options?.excludeOAuth ? undefined : this.#deps.pool.getOAuth(provider);
		if (oauth && Number.isFinite(oauth.expires) && oauth.expires > Date.now()) {
			const encode = getOAuthProvider(provider)?.getApiKey;
			return encode ? this.#encodeOAuthKey(encode, oauth) : oauth.access;
		}

		const loginApiKeySelection = this.#deps.selector.selectByType(
			provider,
			"api_key",
			credential =>
				credential.type === "api_key" &&
				credential.source === "login" &&
				!this.isKeylessFallback(provider, credential),
		);
		if (loginApiKeySelection) {
			return this.#deps.overrides.resolve(loginApiKeySelection.credential.key);
		}

		const fallbackKey = this.#deps.overrides.fallbackKey(provider);
		if (fallbackKey !== undefined) return this.#deps.overrides.resolve(fallbackKey);

		const apiKeySelection = this.#deps.selector.selectByType(provider, "api_key", key => key.source !== "login");
		if (apiKeySelection) {
			return this.#deps.overrides.resolve(apiKeySelection.credential.key);
		}
		return undefined;
	}

	/**
	 * Resolve a bearer together with the stored row that supplied it, for a request.
	 * Same precedence as {@link KeyCascade.get}, but rejects with
	 * {@link AIError.OAuthRefreshUnavailableError} (transient, retryable) when OAuth
	 * refresh failed with a retryable error and no other permitted source could serve
	 * the request, so request paths retry instead of reporting a missing key.
	 */
	async getWithCredential(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<ResolvedApiKey | undefined> {
		return this.#resolve(provider, sessionId, options);
	}

	/**
	 * Get API key for a provider.
	 * Priority (first match wins): runtime override, config override, OAuth,
	 * login API key, config fallback, then another stored API key.
	 * A transient OAuth refresh failure resolves `undefined`, so availability
	 * probes move on to their next candidate; request paths use
	 * {@link KeyCascade.getWithCredential}, which surfaces it.
	 */
	async get(provider: string, sessionId?: string, options?: AuthApiKeyOptions): Promise<string | undefined> {
		try {
			return (await this.#resolve(provider, sessionId, options))?.apiKey;
		} catch (error) {
			if (!(error instanceof AIError.OAuthRefreshUnavailableError)) throw error;
			logger.debug("API key probe skipped transient OAuth refresh failure", { provider, error: error.message });
			return undefined;
		}
	}

	#selectStoredApiKey(
		provider: string,
		options: AuthApiKeyOptions | undefined,
		filter: (credential: ApiKeyCredential) => boolean,
	): StoredApiKeyChoice | undefined {
		const selection = this.#deps.selector.selectByType(provider, "api_key", filter);
		const tierScope = serviceTierBlockScope(options?.serviceTier, options?.modelId);
		return (
			selection && {
				selection,
				serviceTierUnavailable:
					tierScope !== undefined &&
					this.#deps.blocks.isScopeBlocked(
						provider,
						providerTypeKey(provider, "api_key"),
						selection.index,
						tierScope,
					),
			}
		);
	}

	/** A key with no stored row behind it, flagged while it is refused the request's service tier. */
	#unstoredKey(
		provider: string,
		apiKey: string | undefined,
		options: AuthApiKeyOptions | undefined,
	): ResolvedApiKey | undefined {
		if (apiKey === undefined) return undefined;
		const tierScope = serviceTierBlockScope(options?.serviceTier, options?.modelId);
		return tierScope !== undefined && this.#deps.blocks.isUnstoredKeyRefused(provider, tierScope)
			? { apiKey, serviceTierUnavailable: true }
			: { apiKey };
	}

	/** Resolve a stored API key and record its usage attribution. */
	async #useStoredApiKey(
		provider: string,
		sessionId: string | undefined,
		options: AuthApiKeyOptions | undefined,
		{ selection, serviceTierUnavailable }: StoredApiKeyChoice,
	): Promise<ResolvedApiKey | undefined> {
		const credentialId = this.#deps.pool.entries(provider)[selection.index]?.id;
		const apiKey = await this.#deps.overrides.resolve(selection.credential.key);
		if (apiKey === undefined) return undefined;
		if (options?.recordAffinity !== false && sessionId) {
			const index = this.#deps.pool.entries(provider).findIndex(row => row.id === credentialId);
			if (index !== -1) this.#deps.affinity.record(provider, sessionId, "api_key", index);
		}
		return { apiKey, credentialId, ...(serviceTierUnavailable ? { serviceTierUnavailable: true } : {}) };
	}

	async #resolve(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<ResolvedApiKey | undefined> {
		// Runtime override takes highest priority
		const runtimeKey = this.#deps.overrides.runtimeKey(provider);
		if (runtimeKey) {
			return this.#unstoredKey(provider, runtimeKey, options);
		}

		// Never send a stored OAuth token to a provider configured with an explicit key.
		const configKey = this.#deps.overrides.configKey(provider);
		if (configKey !== undefined) {
			return this.#unstoredKey(provider, await this.#deps.overrides.resolve(configKey), options);
		}

		// A transient OAuth refresh failure still lets later sources serve the request; it is
		// rethrown only when none can, so callers retry instead of reporting a missing key.
		let oauthResolved: OAuthResolutionResult | undefined;
		let oauthRefreshFailure: AIError.OAuthRefreshUnavailableError | undefined;
		try {
			oauthResolved = await this.#deps.selector.resolveOAuth(provider, sessionId, options);
		} catch (error) {
			if (!(error instanceof AIError.OAuthRefreshUnavailableError)) throw error;
			oauthRefreshFailure = error;
		}
		if (oauthResolved) {
			const { credentialId, credential, serviceTierUnavailable } = oauthResolved;
			const oauthIdentity: OAuthRequestIdentity = {
				accountId: credential.accountId,
				orgId: credential.orgId,
				region: credential.region,
				inferenceRegion: credential.inferenceRegion,
			};
			return {
				apiKey: oauthResolved.apiKey,
				credentialId,
				...(credential.access ? { oauthAccess: credential.access } : {}),
				oauthIdentity,
				...(serviceTierUnavailable ? { serviceTierUnavailable: true } : {}),
			};
		}
		const loginApiKey = this.#selectStoredApiKey(
			provider,
			options,
			credential => credential.source === "login" && !this.isKeylessFallback(provider, credential),
		);
		if (loginApiKey) return this.#useStoredApiKey(provider, sessionId, options, loginApiKey);

		// API-key requests must not inherit an OAuth account identity.
		this.#deps.affinity.clear(provider, sessionId);

		const fallbackKey = this.#deps.overrides.fallbackKey(provider);
		if (fallbackKey !== undefined) {
			return this.#unstoredKey(provider, await this.#deps.overrides.resolve(fallbackKey), options);
		}

		const storedApiKey = this.#selectStoredApiKey(
			provider,
			options,
			credential => credential.source !== "login",
		);
		if (storedApiKey) return this.#useStoredApiKey(provider, sessionId, options, storedApiKey);
		if (oauthRefreshFailure) throw oauthRefreshFailure;
		return undefined;
	}

	resolver(provider: string, options?: { sessionId?: string; baseUrl?: string; modelId?: string }): ApiKeyResolver {
		const { sessionId, baseUrl, modelId } = options ?? {};
		return refreshingApiKeyResolver(request => this.getWithCredential(provider, sessionId, { baseUrl, modelId, ...request }));
	}

	/**
	 * Describe where the active credential for a provider came from.
	 *
	 * Mirrors {@link KeyCascade.get} precedence, highest first:
	 *   1. Runtime override (`--api-key`).
	 *   2. Config override (`models.yml` `providers.<name>.apiKey`).
	 *   3. Stored OAuth credential.
	 *   4. API key persisted by a successful `/login`.
	 *   5. Config fallback, then another stored API key.
	 *
	 * The string is purely informational; consumers must not parse it.
	 */
	describe(provider: string, sessionId?: string): string | undefined {
		if (this.#deps.overrides.runtimeKey(provider) !== undefined) {
			return "runtime override (--api-key)";
		}
		if (this.#deps.overrides.configKey(provider) !== undefined) {
			return "config override (models.yml)";
		}

		const baseLabel = this.#deps.sourceLabel ?? "local store";
		const stored = this.#deps.pool.entries(provider);
		const session = this.#deps.affinity.get(provider, sessionId);
		const describeStored = (
			type: AuthCredential["type"],
			filter?: (credential: AuthCredential) => boolean,
		): string | undefined => {
			const typed = stored
				.map((entry, index) => ({ entry, index }))
				.filter(({ entry }) => entry.credential.type === type && (filter?.(entry.credential) ?? true));
			if (typed.length === 0) return undefined;
			const sticky = session?.type === type ? typed.find(entry => entry.index === session.index) : undefined;
			const chosen = sticky?.entry ?? typed[0].entry;
			const credential = chosen.credential;
			const identity =
				credential.type === "oauth"
					? (credential.email ?? credential.accountId ?? credential.projectId ?? `cred ${chosen.id}`)
					: `cred ${chosen.id}`;
			return `${baseLabel} · ${type} #${chosen.id} (${identity})`;
		};

		const oauthSource = describeStored("oauth");
		if (oauthSource) return oauthSource;
		const loginApiKeySource = describeStored(
			"api_key",
			credential =>
				credential.type === "api_key" &&
				credential.source === "login" &&
				!this.isKeylessFallback(provider, credential),
		);
		if (loginApiKeySource) return loginApiKeySource;
		if (this.#deps.overrides.fallbackKey(provider) !== undefined) return "provider config (fallback)";
		const apiKeySource = describeStored(
			"api_key",
			credential => credential.type !== "api_key" || credential.source !== "login",
		);
		if (apiKeySource) return apiKeySource;
		return undefined;
	}

	setRuntime(provider: string, apiKey: string): void {
		this.#deps.overrides.setRuntime(provider, apiKey);
	}

	removeRuntime(provider: string): void {
		this.#deps.overrides.removeRuntime(provider);
	}

	setConfig(provider: string, apiKeyConfig: string, options?: { fallback?: boolean }): void {
		this.#deps.overrides.setConfig(provider, apiKeyConfig, options);
	}

	removeConfig(provider: string): void {
		this.#deps.overrides.removeConfig(provider);
	}

	clearConfig(): void {
		this.#deps.overrides.clearConfig();
	}

	setResolver(resolver: (config: string) => Promise<string | undefined>): void {
		this.#deps.overrides.setResolver(resolver);
	}
}
