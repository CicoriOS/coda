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
	): { credential: Extract<AuthCredential, { type: T }>; index: number } | undefined {
		const rows = this.#deps.pool.entries(provider);
		for (let index = 0; index < rows.length; index++) {
			const row = rows[index]!;
			if (row.credential.type !== type) continue;
			const credential = row.credential as Extract<AuthCredential, { type: T }>;
			if (!filter || filter(credential)) return { credential, index };
		}
		return undefined;
	}

	async resolveOAuth(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<OAuthResolutionResult | undefined> {
		await this.#deps.pool.adoptExternalChanges();
		const row = this.#deps.pool.entries(provider).find(entry => entry.credential.type === "oauth");
		if (!row || row.credential.type !== "oauth") return undefined;
		return this.tryOAuth(provider, row.id, row.credential, sessionId, options);
	}

	/** Address every operation after an await by row id, never by a stale position. */
	async tryOAuth(
		provider: string,
		credentialId: number,
		observed: OAuthCredential,
		sessionId: string | undefined,
		options: AuthApiKeyOptions | undefined,
	): Promise<OAuthResolutionResult | undefined> {
		const { store, pool, blocks, refresher, affinity } = this.#deps;
		if (store.prepareForRequest) await store.prepareForRequest(credentialId, { signal: options?.signal });
		const rows = store.listAuthCredentials(provider);
		pool.replace(provider, rows);
		const index = rows.findIndex(row => row.id === credentialId);
		const current = rows[index]?.credential;
		if (current?.type !== "oauth") return undefined;
		const providerKey = providerTypeKey(provider, "oauth");
		if (blocks.isScopeBlocked(provider, providerKey, index, OAUTH_ORG_POLICY_BLOCK_SCOPE)) return undefined;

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
				const failed = pool.entries(provider).findIndex(row => row.id === credentialId);
				if (failed !== -1) {
					blocks.mark(provider, providerKey, failed, Date.now() + OAUTH_REFRESH_FAILURE_BACKOFF_MS,
						OAUTH_REFRESH_FAILURE_BLOCK_SCOPE);
				}
				if (AIError.retriable(AIError.classify(error))) throw new AIError.OAuthRefreshUnavailableError(provider, error);
				logger.warn("OAuth refresh failed", { provider, credentialId, error: String(error) });
				return undefined;
			}
			const outcome = await refresher.disableDefinitiveFailure(provider, credentialId, current, index, String(error));
			if (outcome === "disabled") return undefined;
			const peer = pool.entries(provider).find(row => row.id === credentialId)?.credential;
			if (peer?.type !== "oauth" || peer.access === current.access || peer.access === rejected || peer.expires <= Date.now()) {
				return undefined;
			}
			credential = peer;
		}

		const result = await getOAuthApiKey(provider, { [provider]: credential });
		if (!result) return undefined;
		const active = pool.entries(provider).findIndex(row => row.id === credentialId && row.credential.type === "oauth");
		if (active === -1) return undefined;
		pool.noteBearer(provider, result.apiKey, credentialId);
		if (options?.recordAffinity !== false) affinity.record(provider, sessionId, "oauth", active);
		const scope = serviceTierBlockScope(options?.serviceTier, options?.modelId);
		const serviceTierUnavailable = scope !== undefined && blocks.isScopeBlocked(provider, providerKey, active, scope);
		return { apiKey: result.apiKey, credential, credentialId, serviceTierUnavailable };
	}
}
