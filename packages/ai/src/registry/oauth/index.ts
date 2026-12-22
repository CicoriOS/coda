// ============================================================================
// High-level API: extension-registered OAuth providers only
// ============================================================================

import * as AIError from "../../error";
import type {
	OAuthCredentials,
	OAuthProvider,
	OAuthProviderId,
	OAuthProviderInfo,
	OAuthProviderInterface,
} from "./types";

export * from "./callback-server";
export * from "./jwt";
export * from "./pkce";
export type * from "./types";

const customOAuthProviders = new Map<string, OAuthProviderInterface>();

/** Register a custom OAuth provider (extensions own the `cgs` login). */
export function registerOAuthProvider(provider: OAuthProviderInterface): void {
	customOAuthProviders.set(provider.id, provider);
}

/** Remove a custom OAuth provider by ID. */
export function unregisterOAuthProvider(id: string): void {
	customOAuthProviders.delete(id);
}

/** Get a custom OAuth provider by ID. */
export function getOAuthProvider(id: OAuthProviderId): OAuthProviderInterface | undefined {
	return customOAuthProviders.get(id);
}

/** Remove all custom OAuth providers registered by a source. */
export function unregisterOAuthProviders(sourceId: string): void {
	for (const [id, provider] of customOAuthProviders.entries()) {
		if (provider.sourceId === sourceId) customOAuthProviders.delete(id);
	}
}

/** Refresh a custom OAuth grant. Built-in upstream grants were removed. */
export async function refreshOAuthToken(
	provider: OAuthProviderId,
	credentials: OAuthCredentials,
	signal?: AbortSignal,
	reason?: Parameters<NonNullable<OAuthProviderInterface["refreshToken"]>>[2],
): Promise<OAuthCredentials> {
	const custom = customOAuthProviders.get(provider);
	if (!custom) {
		throw new AIError.OAuthError(`Unknown OAuth provider: ${provider}`, { kind: "validation", provider });
	}
	if (!custom.refreshToken) {
		throw new AIError.OAuthError(`OAuth provider "${provider}" does not support token refresh`, {
			kind: "configuration",
			provider,
		});
	}
	return custom.refreshToken(credentials, signal, reason);
}

/** Refresh `credentials` through the extension login that owns `provider`. */
export async function refreshProviderOAuthToken(
	provider: OAuthProviderId,
	credentials: OAuthCredentials,
	signal?: AbortSignal,
	reason?: Parameters<NonNullable<OAuthProviderInterface["refreshToken"]>>[2],
): Promise<OAuthCredentials> {
	return refreshOAuthToken(provider, credentials, signal, reason);
}

/**
 * Build API-key bytes from an already-fresh OAuth credential.
 * Refresh is owned by AuthStorage; this helper refuses expired credentials.
 */
export async function getOAuthApiKey(
	provider: OAuthProvider,
	credentials: Record<string, OAuthCredentials>,
): Promise<{ newCredentials: OAuthCredentials; apiKey: string } | null> {
	const creds = credentials[provider];
	if (!creds) return null;
	if (Date.now() >= creds.expires) {
		throw new AIError.OAuthError(
			`OAuth credential for ${provider} is expired and must be refreshed via AuthStorage before getOAuthApiKey is called`,
			{ kind: "validation", provider },
		);
	}
	const custom = customOAuthProviders.get(provider);
	const apiKey = custom?.getApiKey ? custom.getApiKey(creds) : creds.access;
	return { newCredentials: creds, apiKey };
}

/** List extension-registered OAuth providers. */
export function getOAuthProviders(): OAuthProviderInfo[] {
	return Array.from(customOAuthProviders.values(), provider => ({
		id: provider.id,
		name: provider.name,
		available: true,
		storeCredentialsAs: provider.storeCredentialsAs,
	}));
}

/** Provider id that stores `providerId`'s credentials. */
export function getOAuthCredentialProvider(providerId: string): string {
	return getOAuthProviders().find(provider => provider.id === providerId)?.storeCredentialsAs ?? providerId;
}
