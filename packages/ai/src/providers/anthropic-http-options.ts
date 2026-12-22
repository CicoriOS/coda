import * as tls from "node:tls";
import { isOfficialAnthropicApiUrl } from "@oh-my-pi/pi-catalog/compat/anthropic";
import * as AIError from "../error";
import type { Api, Model } from "../types";
import type { AnthropicFetchOptions } from "./anthropic-client";
import { normalizeAnthropicBaseUrl } from "./anthropic-state";
import { isAnthropicMessagesModel } from "./transform-messages";

const CLAUDE_CODE_TLS_CIPHERS = tls.DEFAULT_CIPHERS;

export function resolveAnthropicBaseUrl(model: Model<"anthropic-messages">): string {
	const baseUrl = normalizeAnthropicBaseUrl(model.baseUrl);
	if (!baseUrl) throw new AIError.ConfigurationError("Missing Anthropic channel URL");
	return baseUrl;
}

export function buildClaudeCodeTlsFetchOptions(
	model: Model<"anthropic-messages">,
	baseUrl: string | undefined,
): AnthropicFetchOptions | undefined {
	if (!model.compat.firstPartyProvider) return undefined;
	if (!baseUrl) return undefined;

	let serverName: string;
	try {
		serverName = new URL(baseUrl).hostname;
	} catch {
		return undefined;
	}

	if (!serverName) return undefined;

	return {
		tls: {
			rejectUnauthorized: true,
			serverName,
			...(CLAUDE_CODE_TLS_CIPHERS ? { ciphers: CLAUDE_CODE_TLS_CIPHERS } : {}),
		},
	};
}

/**
 * Warm-up target for a first-party `anthropic` model: the effective official
 * API URL plus the TLS options real requests use (sockets pool per TLS
 * configuration, so a warm-up made with other options is never reused).
 * Other endpoints never receive unsolicited probes.
 */
export function resolveAnthropicPrewarmTarget(model: Model<Api>): { url: string; init: RequestInit } | undefined {
	if (!isAnthropicMessagesModel(model)) return undefined;
	const baseUrl = normalizeAnthropicBaseUrl(model.baseUrl);
	if (!baseUrl) return undefined;
	if (!isOfficialAnthropicApiUrl(baseUrl)) return undefined;
	return { url: baseUrl, init: { ...buildClaudeCodeTlsFetchOptions(model, baseUrl) } };
}
