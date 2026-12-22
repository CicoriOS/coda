/**
 * Anthropic Authentication
 *
 * Thin helper for turning an already-resolved API key into the request-shaping
 * config consumed by {@link buildAnthropicSearchHeaders} / {@link buildAnthropicUrl}.
 *
 * Credential storage and refresh live in `AuthStorage` — call
 * `authStorage.getApiKey("anthropic", sessionId)` first, then pass the result
 * through {@link buildAnthropicAuthConfig} for header/URL shaping.
 */
import * as AIError from "../error";
import { buildAnthropicHeaders } from "../providers/anthropic-headers";
import { normalizeAnthropicBaseUrl } from "../providers/anthropic-state";

/** Auth configuration for Anthropic */
export interface AnthropicAuthConfig {
	apiKey: string;
	baseUrl: string;
	isOAuth: boolean;
}

/**
 * Checks if a token is an OAuth token by looking for sk-ant-oat prefix.
 */
export function isOAuthToken(apiKey: string): boolean {
	return apiKey.includes("sk-ant-oat");
}

/** Optional request-shaping overrides for an already-resolved Anthropic credential. */
export interface AnthropicAuthOptions {
	/** Override token detection; false explicitly disables OAuth-style request shaping. */
	isOAuth?: boolean;
}

/**
 * Build an {@link AnthropicAuthConfig} from an already-resolved API key.
 *
 * The channel supplies the endpoint. Local environment settings never redirect the request.
 * `options.isOAuth` defaults to token detection. Pass the selected model's
 * `isOAuth` to match the streaming path, which lets the model override the
 * prefix (custom `anthropic-messages` providers default to OAuth shaping).
 */
export function buildAnthropicAuthConfig(
	apiKey: string,
	baseUrl: string,
	options: AnthropicAuthOptions = {},
): AnthropicAuthConfig {
	const endpoint = normalizeAnthropicBaseUrl(baseUrl);
	if (!endpoint) throw new AIError.ConfigurationError("Missing Anthropic channel URL");
	return {
		apiKey,
		baseUrl: endpoint,
		isOAuth: options.isOAuth ?? isOAuthToken(apiKey),
	};
}

/** Configured headers and fingerprint override policy for Anthropic hosted web search. */
export interface AnthropicSearchHeaderOptions {
	/** The selected model's configured headers (`ModelRegistry.resolveModelHeaders`). */
	modelHeaders?: Record<string, string>;
	/** The selected model's `compat.allowAnthropicHeaderOverrides`. */
	allowAnthropicHeaderOverrides?: boolean;
	/** Request-specific betas sent alongside the web search beta. */
	extraBetas?: readonly string[];
}

/**
 * Builds HTTP headers for Anthropic API requests (search variant).
 */
export function buildAnthropicSearchHeaders(
	auth: AnthropicAuthConfig,
	options: AnthropicSearchHeaderOptions = {},
): Record<string, string> {
	return buildAnthropicHeaders({
		apiKey: auth.apiKey,
		baseUrl: auth.baseUrl,
		isOAuth: auth.isOAuth,
		extraBetas: ["web-search-2025-03-05", ...(options.extraBetas ?? [])],
		stream: false,
		modelHeaders: options.modelHeaders,
		allowAnthropicHeaderOverrides: options.allowAnthropicHeaderOverrides,
	});
}

/**
 * Builds the full API URL for Anthropic messages endpoint.
 */
export function buildAnthropicUrl(auth: AnthropicAuthConfig): string {
	return `${auth.baseUrl}/v1/messages?beta=true`;
}
