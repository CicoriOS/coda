import rules from "./rules.json";

const behavior = rules.behavior;

/** UTC offset for a provider's timezone-naive reset stamps, including its declared upstream endpoint. */
export function retryResetTimezoneOffsetFor(provider: string, baseUrl?: string): string | undefined {
	const direct = behavior.retryResetTimezones.find(rule => rule.provider === provider);
	if (direct) return direct.offset;
	if (baseUrl === undefined) return undefined;
	// Custom providers keep the configured spelling; the completions transport
	// strips trailing slashes before issuing the request, so match the same way.
	const normalizedBaseUrl = baseUrl.replace(/\/+$/, "");
	return behavior.retryResetTimezones.find(
		rule => rule.baseUrl !== undefined && rule.baseUrl.replace(/\/+$/, "") === normalizedBaseUrl,
	)?.offset;
}

/** Whether a host's prefix cache should use append-only conversation context by default. */
export function prefersAppendOnlyContext(provider: string): boolean {
	return behavior.appendOnlyContextProviders.includes(provider);
}
