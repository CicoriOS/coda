import { logger } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { getOAuthApiKey } from "../registry/oauth";
import type { SessionAffinity } from "./affinity";
import {
	type CredentialBlocks,
	OAUTH_ORG_POLICY_BLOCK_SCOPE,
	OAUTH_REFRESH_FAILURE_BLOCK_SCOPE,
	providerTypeKey,
	serviceTierBlockScope,
} from "./blocks";
import { authCredentialEquals, type CredentialPool } from "./pool";
import { mergeRefreshedCredential, type OAuthRefresher, oauthRefreshSkewMs } from "./refresh";
import type { AuthCredentialStore } from "./store";
import type { AuthApiKeyOptions, AuthCredential, OAuthCredential } from "./types";

export const OAUTH_REFRESH_FAILURE_BACKOFF_MS = 5 * 60 * 1000;

export type OAuthResolutionResult = {
	apiKey: string;
	credential: OAuthCredential;
	credentialId: number;
	serviceTierUnavailable?: boolean;
};

export interface CredentialSelectorDeps {
	store: AuthCredentialStore;
	pool: CredentialPool;
	blocks: CredentialBlocks;
	affinity: SessionAffinity;
	refresher: OAuthRefresher;
}

/** Resolve one stored login. Session history, quota and discovery never choose another row. */
export class CredentialSelector {
	readonly #deps: CredentialSelectorDeps;

	constructor(deps: CredentialSelectorDeps) {
		this.#deps = deps;
	}

	selectByType<T extends AuthCredential["type"]>(
		provider: string,
		type: T,
		filter?: (credential: Extract<AuthCredential, { type: T }>) => boolean,
	): { credential: Extract<AuthCredential, { type: T }>; id: number } | undefined {
		const row = this.#deps.pool.entry(provider);
		if (row?.credential.type !== type) return undefined;
		const credential = row.credential as Extract<AuthCredential, { type: T }>;
		return !filter || filter(credential) ? { credential, id: row.id } : undefined;
	}

	async resolveOAuth(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<OAuthResolutionResult | undefined> {
		await this.#deps.pool.adoptExternalChanges();
		const row = this.#deps.pool.entry(provider);
		if (!row || row.credential.type !== "oauth") return undefined;
		// After an await, identify the login by durable row id, not by a stale position.
		const { id: credentialId, credential: observed } = row;
		const { store, pool, blocks, refresher, affinity } = this.#deps;
		if (store.prepareForRequest) await store.prepareForRequest(credentialId, { signal: options?.signal });
		const latest = pool.reloadProvider(provider);
		const current = latest?.id === credentialId ? latest.credential : undefined;
		if (current?.type !== "oauth") return undefined;
		const providerKey = providerTypeKey(provider, "oauth");
		if (blocks.isScopeBlocked(providerKey, credentialId, OAUTH_ORG_POLICY_BLOCK_SCOPE)) return undefined;

		const rejected = options?.rejectedAccessToken;
		const peerRefreshed = !authCredentialEquals(observed, current) && current.access !== rejected &&
			current.expires > Date.now() + oauthRefreshSkewMs(provider);
		const force = options?.forceRefresh && !peerRefreshed;
		let credential: OAuthCredential;
		try {
			// The refresher owns single-flight, the durable lease and CAS persistence.
			const refreshed = await refresher.refresh(
				provider, force ? { ...current, expires: 0 } : current, credentialId, options?.signal,
				force ? options?.refreshReason : undefined, force ? rejected : undefined,
			);
			credential = mergeRefreshedCredential(current, refreshed);
		} catch (error) {
			if (error instanceof Error && error.name === "AbortError") return undefined;
			if (!AIError.isDefinitiveOAuthFailure(error)) {
				if (pool.entry(provider, credentialId)) {
					blocks.mark(provider, providerKey, credentialId, Date.now() + OAUTH_REFRESH_FAILURE_BACKOFF_MS,
						OAUTH_REFRESH_FAILURE_BLOCK_SCOPE);
				}
				if (AIError.retriable(AIError.classify(error))) throw new AIError.OAuthRefreshUnavailableError(provider, error);
				logger.warn("OAuth refresh failed", { provider, credentialId, error: String(error) });
				return undefined;
			}
			const outcome = await refresher.disableDefinitiveFailure(provider, credentialId, current, String(error));
			if (outcome === "disabled") return undefined;
			const peer = pool.entry(provider, credentialId)?.credential;
			if (peer?.type !== "oauth" || peer.access === current.access || peer.access === rejected || peer.expires <= Date.now()) {
				return undefined;
			}
			credential = peer;
		}

		const result = await getOAuthApiKey(provider, { [provider]: credential });
		if (!result) return undefined;
		if (pool.entry(provider, credentialId)?.credential.type !== "oauth") return undefined;
		pool.noteBearer(provider, result.apiKey);
		if (options?.recordAffinity !== false) affinity.record(provider, sessionId, "oauth", credentialId);
		const scope = serviceTierBlockScope(options?.serviceTier, options?.modelId);
		const serviceTierUnavailable = scope !== undefined && blocks.isScopeBlocked(providerKey, credentialId, scope);
		return { apiKey: result.apiKey, credential, credentialId, serviceTierUnavailable };
	}
}
