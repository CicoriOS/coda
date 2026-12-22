import type {
	AuthApiKeyOptions,
	OAuthAccess,
	OAuthApi,
	OAuthRefreshReason,
	OAuthRequestIdentity,
} from "./auth/types";
import type { ServiceTier } from "./types";
import * as AIError from "./error";
import { isAuthRetryableError, isRevokedOAuthBearerError } from "./error/auth-classify";

/** Initial resolution or a refresh of the rejected credential. */
export interface ApiKeyResolveContext {
	/** The auth error that triggered this re-resolution, or `undefined` on the initial resolve. */
	error: unknown;
	/** Bearer used by the failed attempt, when the caller can expose it. */
	previousKey?: string;
	/** Caller cancellation during credential refresh. */
	signal?: AbortSignal;
	/**
	 * Service tier the request will ask for, so resolution can prefer a
	 * credential that offers it. Stamped by {@link withRequestServiceTier}.
	 */
	serviceTier?: ServiceTier;
}

/** Bearer and its request metadata. */
export interface ResolvedApiKey {
	apiKey: string;
	/** Durable row id of the credential that supplied this bearer, when known. */
	credentialId?: number;
	/**
	 * The OAuth access token behind this bearer, when the bearer came from a
	 * stored OAuth credential. A provider whose API key wraps the token in a
	 * structured document makes the two differ, so a 401 recovery names this
	 * one as the token the provider rejected.
	 */
	oauthAccess?: string;
	/** Non-secret request scope belonging to this bearer. */
	oauthIdentity?: OAuthRequestIdentity;
	/**
	 * The request's {@link ApiKeyResolveContext.serviceTier} is known not to be
	 * offered by this credential (not entitled, or refused it recently), and no
	 * credential that offers it was available. The driver sends the request
	 * without the tier instead of provoking a rejection.
	 */
	serviceTierUnavailable?: boolean;
}

export type ApiKeyResolution = string | ResolvedApiKey | undefined;

export type ApiKeyResolver = (ctx: ApiKeyResolveContext) => Promise<ApiKeyResolution> | ApiKeyResolution;

/**
 * Stamp `serviceTier` on every resolve of `key`, so the credential a request
 * gets is chosen for the tier it will ask for. Static keys and tierless
 * requests pass through untouched.
 */
export function withRequestServiceTier<K extends ApiKey | undefined>(key: K, serviceTier: ServiceTier | undefined): K;
export function withRequestServiceTier(
	key: ApiKey | undefined,
	serviceTier: ServiceTier | undefined,
): ApiKey | undefined {
	if (!isApiKeyResolver(key) || serviceTier === undefined) return key;
	return ctx => key({ ...ctx, serviceTier });
}

/** Tag on an assistant message's `disabledFeatures` when the serving credential did not offer the requested service tier. */
export const SERVICE_TIER_UNAVAILABLE_FEATURE = "service-tier";

/** Extract the bearer while preserving optional credential provenance for streaming callers. */
export function resolvedApiKeyBearer(resolved: ApiKeyResolution): string | undefined {
	return (typeof resolved === "string" ? resolved : resolved?.apiKey) || undefined;
}

/** Bearers a resolver served recently, each with the OAuth access token behind it. */
const OAUTH_PROVENANCE_LIMIT = 8;

/**
 * Remembers which OAuth access token produced each bearer a resolver served,
 * so a 401 recovery can name the token of the request that actually failed.
 * A resolver serves many requests, and they fail out of order: the last
 * resolution is not that request's identity.
 */
function createOAuthProvenance(): {
	record: (resolved: ApiKeyResolution) => void;
	accessFor: (bearer: string | undefined) => string | undefined;
} {
	const byBearer = new Map<string, string>();
	return {
		record(resolved) {
			if (typeof resolved !== "object" || resolved === undefined) return;
			const access = resolved.oauthAccess;
			if (access === undefined) return;
			byBearer.delete(resolved.apiKey);
			byBearer.set(resolved.apiKey, access);
			while (byBearer.size > OAUTH_PROVENANCE_LIMIT) {
				const oldest = byBearer.keys().next();
				if (oldest.done) break;
				byBearer.delete(oldest.value);
			}
		},
		accessFor(bearer) {
			return bearer === undefined ? undefined : byBearer.get(bearer);
		},
	};
}

/**
 * Refresh reason for the same-login retry after `error`: `"auth-recovery"` when
 * the provider refused the bearer itself (a 401, or a revoked-token 403), so the
 * refresher adopts a newer stored token before exchanging the grant again.
 */
export function refreshReasonFor(error: unknown): OAuthRefreshReason | undefined {
	return AIError.status(error) === 401 || isRevokedOAuthBearerError(error) ? "auth-recovery" : undefined;
}

/** A static bearer or a resolver that can refresh it. */
export type ApiKey = string | ApiKeyResolver;

/** Keyless-provider credential marker; transports must not send it in authentication headers. */
export const NO_AUTH_SENTINEL = "N/A";

/** Narrows {@link ApiKey} to its resolver form. */
export function isApiKeyResolver(key: ApiKey | undefined): key is ApiKeyResolver {
	return typeof key === "function";
}

/** Build a resolver that refreshes only the login whose bearer was rejected. */
export function refreshingApiKeyResolver(resolve: (options: AuthApiKeyOptions) => Promise<ApiKeyResolution>): ApiKeyResolver {
	const provenance = createOAuthProvenance();
	return async ({ error, previousKey, signal, serviceTier }) => {
		const resolved = await resolve(error === undefined ? { signal, serviceTier } : {
			forceRefresh: true,
			refreshReason: refreshReasonFor(error),
			rejectedAccessToken: provenance.accessFor(previousKey),
			signal,
			serviceTier,
		});
		provenance.record(resolved);
		return resolved;
	};
}

/** Resolve the initial credential, passing static keys through unchanged. */
export async function resolveApiKeyOnce(
	key: ApiKey | undefined,
	signal?: AbortSignal,
	onResolved?: (resolved: ApiKeyResolution) => void,
): Promise<string | undefined> {
	if (key === undefined) return undefined;
	if (isApiKeyResolver(key)) {
		const resolved = await key({ error: undefined, signal });
		onResolved?.(resolved);
		return resolvedApiKeyBearer(resolved);
	}
	return key;
}

/**
 * Wraps a resolver with a credential already selected for this request.
 *
 * Callers that preflight credentials can pass the returned resolver to the
 * auth-retry driver without making the driver know about that preflight: the
 * first initial resolution reuses `seed` (including its credential identity),
 * and all later resolutions delegate to `resolver`.
 */
export function seedApiKeyResolver(seed: ApiKeyResolution, resolver: ApiKeyResolver): ApiKeyResolver {
	let seedPending = resolvedApiKeyBearer(seed) !== undefined;
	return ctx => {
		if (seedPending && ctx.error === undefined) {
			seedPending = false;
			return seed;
		}
		return resolver(ctx);
	};
}

// Re-exported from the error module (its new home); see error/auth-classify.ts.
export { isAuthRetryableError };

/** One normal refresh, plus one explicit pre-request token refresh if required. */
export interface AuthRetryKeyState {
	readonly initialKey: string;
	readonly credentialId?: number;
	lastKey: string;
	tokenRefreshReplayUsed: boolean;
}

export function createAuthRetryKeyState(initialKey: string, credentialId?: number): AuthRetryKeyState {
	return { initialKey, lastKey: initialKey, credentialId, tokenRefreshReplayUsed: false };
}

function canRefresh(state: AuthRetryKeyState, error: unknown): boolean {
	if (error instanceof AIError.OAuthError && error.kind === "token-refresh") {
		if (state.tokenRefreshReplayUsed) return false;
		state.tokenRefreshReplayUsed = true;
		return true;
	}
	return state.lastKey === state.initialKey;
}

function acceptRefresh(state: AuthRetryKeyState, key: string, credentialId?: number): boolean {
	if (key === state.initialKey || key === state.lastKey) return false;
	if (state.credentialId !== undefined && credentialId !== state.credentialId) return false;
	state.lastKey = key;
	return true;
}

/** On refresh failure, surface the original provider error without replaying the request. */
export async function resolveNextAuthRetryKey(
	state: AuthRetryKeyState,
	resolver: ApiKeyResolver,
	error: unknown,
	signal?: AbortSignal,
): Promise<ApiKeyResolution> {
	if (signal?.aborted || !canRefresh(state, error)) return undefined;
	let resolved: ApiKeyResolution;
	try {
		resolved = await resolver({ error, signal, previousKey: state.lastKey });
	} catch {
		return undefined;
	}
	const key = resolvedApiKeyBearer(resolved);
	if (signal?.aborted || !key || !acceptRefresh(state, key, typeof resolved === "object" ? resolved.credentialId : undefined)) {
		return undefined;
	}
	return resolved;
}

/** Retry authentication failures with a refreshed bearer. Static keys are never retried. */
export async function withAuth<T>(
	key: ApiKey | undefined,
	attempt: (key: string) => Promise<T>,
	opts?: { isAuthError?: (error: unknown) => boolean; signal?: AbortSignal; missingKeyMessage?: string },
): Promise<T> {
	const isAuthError = opts?.isAuthError ?? isAuthRetryableError;
	const missingKey = (): Error => new AIError.MissingApiKeyError(undefined, opts?.missingKeyMessage);

	if (!isApiKeyResolver(key)) {
		if (key === undefined) throw missingKey();
		return attempt(key);
	}

	const resolver = key;
	const signal = opts?.signal;
	let initialKey: string | undefined;
	let credentialId: number | undefined;
	try {
		const initial = await resolver({ error: undefined, signal });
		initialKey = resolvedApiKeyBearer(initial);
		if (typeof initial === "object") credentialId = initial.credentialId;
	} catch (error) {
		// A resolver that deliberately reports a missing key keeps that type.
		if (error instanceof AIError.MissingApiKeyError) throw error;
		// A thrown resolver is a broker/OAuth/network failure, not a missing
		// key — surface the cause instead of masking it as "No API key".
		throw new AIError.ConfigurationError(
			`Failed to resolve API key: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
	if (initialKey === undefined) throw missingKey();

	const state = createAuthRetryKeyState(initialKey, credentialId);
	while (true) {
		try {
			return await attempt(state.lastKey);
		} catch (error) {
			if (!isAuthError(error) || !(await resolveNextAuthRetryKey(state, resolver, error, signal))) throw error;
		}
	}
}

/**
 * Minimal structural slice of `AuthStorage` consumed by {@link withOAuthAccess}.
 * Typed structurally (type-only imports) so this module never takes a runtime
 * dependency on `./auth-storage`.
 */
export interface OAuthAccessSource {
	readonly oauth: Pick<OAuthApi, "access">;
}

export interface WithOAuthAccessOptions {
	/** Session id for credential stickiness, threaded into every resolve. */
	sessionId?: string;
	signal?: AbortSignal;
	/** Override the retryable-error classifier (default {@link isAuthRetryableError}). */
	isAuthError?: (error: unknown) => boolean;
	/**
	 * Pre-resolved access used for the initial attempt. Callers that already
	 * resolved access for an availability gate pass it here so the helper
	 * doesn't double-resolve (mirrors the gateway resolver's `initialKey`).
	 */
	seed?: OAuthAccess;
	missingAccessMessage?: string;
}

/** Refresh OAuth access in place, preserving the identity metadata for each request. */
export async function withOAuthAccess<T>(
	storage: OAuthAccessSource,
	provider: string,
	attempt: (access: OAuthAccess) => Promise<T>,
	opts?: WithOAuthAccessOptions,
): Promise<T> {
	const isAuthError = opts?.isAuthError ?? isAuthRetryableError;
	const { sessionId, signal } = opts ?? {};

	let lastAccess = opts?.seed ?? (await storage.oauth.access(provider, sessionId, { signal }));
	if (!lastAccess) {
		throw new AIError.MissingApiKeyError(
			provider,
			opts?.missingAccessMessage ?? `No OAuth credential available for provider: ${provider}`,
		);
	}

	const state = createAuthRetryKeyState(lastAccess.accessToken, lastAccess.credentialId);
	while (true) {
		try {
			return await attempt(lastAccess);
		} catch (error) {
			if (signal?.aborted || !isAuthError(error) || !canRefresh(state, error)) throw error;
			let next: OAuthAccess | undefined;
			try {
				next = await storage.oauth.access(provider, sessionId, {
					forceRefresh: true,
					refreshReason: refreshReasonFor(error),
					rejectedAccessToken: lastAccess.accessToken,
					signal,
				});
			} catch {
				throw error;
			}
			if (signal?.aborted || !next || !acceptRefresh(state, next.accessToken, next.credentialId)) throw error;
			lastAccess = next;
		}
	}
}
