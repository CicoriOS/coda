import type { Provider } from "../types";
import { isWithinUsageReserve, resolveUsedFraction } from "../usage";
import type { UsageReport } from "../usage";
import type { RankingStrategyResolver } from "../usage/registry";
import { raceSignal } from "./abort";
import { credentialBlockScopesForRequest, providerTypeKey } from "./blocks";
import type { CredentialBlocks } from "./blocks";
import type { KeyCascade } from "./cascade";
import type { CredentialPool } from "./pool";
import type { AuthCredentialStore } from "./store";
import { DEFAULT_USAGE_RESERVE_PCT, type HealthApi, type ModelUsageHealth, type ModelUsageHealthOptions } from "./types";
import type { UsageService } from "./usage";
import { isUsageLimitExhausted, reserveUsageLimits, windowResetAt } from "./usage-report";

export interface CredentialHealthDeps {
	store: AuthCredentialStore;
	pool: CredentialPool;
	keys: KeyCascade;
	blocks: CredentialBlocks;
	usage: UsageService;
	strategies?: RankingStrategyResolver;
}

/** Usage preflight for the same login that serves the request. */
export class CredentialHealth implements HealthApi {
	#deps: CredentialHealthDeps;

	constructor(deps: CredentialHealthDeps) {
		this.#deps = deps;
	}

	async model(provider: Provider, options: ModelUsageHealthOptions): Promise<ModelUsageHealth> {
		options.signal?.throwIfAborted();
		const origin = this.#deps.keys.source(provider);
		const strategy = this.#deps.strategies?.(provider);
		const usageProvider = this.#deps.usage.providerFor(provider);
		const canFetchOAuthUsage = usageProvider !== undefined || this.#deps.store.getUsageReport !== undefined;
		if (
			!origin ||
			(origin.kind !== "oauth" && origin.kind !== "api_key") ||
			(strategy === undefined && (origin.kind !== "oauth" || !canFetchOAuthUsage))
		) {
			return { state: "unknown" };
		}

		const stored = this.#deps.pool.entries(provider);
		const index = stored.findIndex(({ credential }) =>
			credential.type === origin.kind && (credential.type === "oauth" || credential.source === "login"),
		);
		const entry = stored[index];
		if (!entry) return { state: "unknown" };
		const context = { modelId: options.modelId };
		const providerKey = providerTypeKey(provider, entry.credential.type);
		const scopes = credentialBlockScopesForRequest(strategy, context, strategy?.blockScope?.(context));
		let blockedUntil = this.#deps.blocks.blockedUntil(provider, providerKey, index, scopes);
		if (blockedUntil !== undefined && !this.#deps.blocks.canHeal(provider, providerKey, index, scopes)) {
			return { state: "depleted", resetsAt: blockedUntil };
		}

		let report: UsageReport | null;
		try {
			report = await raceSignal(
				this.#deps.usage.report(provider, entry.credential, {
					baseUrl: options.baseUrl,
					timeoutMs: this.#deps.usage.requestTimeoutMs,
					signal: options.signal,
				}),
				options.signal,
				"usage fetch aborted",
			);
		} catch (error) {
			if (options.signal?.aborted) throw error;
			report = null;
		}
		// A refresh can remove a login, and a fresh usage report may lift a stale block.
		if (this.#deps.pool.entries(provider)[index]?.id !== entry.id) return { state: "unknown" };
		if (this.#deps.blocks.supportsHealing(provider)) {
			blockedUntil = this.#deps.blocks.blockedUntil(provider, providerKey, index, scopes);
		}
		if (blockedUntil !== undefined) return { state: "depleted", resetsAt: blockedUntil };
		if (!report) return { state: "unknown" };

		const now = Date.now();
		let exhausted = false;
		let resetsAt: number | undefined;
		let used: number | undefined;
		for (const limit of reserveUsageLimits(strategy, report, context)) {
			const reset = windowResetAt(limit.window);
			if (reset !== undefined && reset <= now && report.fetchedAt < reset) continue;
			if (isUsageLimitExhausted(limit)) {
				exhausted = true;
				if (reset !== undefined && reset > now && (resetsAt === undefined || reset < resetsAt)) resetsAt = reset;
			}
			const fraction = resolveUsedFraction(limit);
			if (fraction !== undefined && (used === undefined || fraction > used)) used = fraction;
		}
		if (exhausted) return { state: "depleted", resetsAt };
		if (used === undefined) return { state: "unknown" };
		const remainingFraction = Math.max(0, 1 - used);
		const reserve = Number.isFinite(options.reserveFraction)
			? Math.max(0, Math.min(1, options.reserveFraction))
			: DEFAULT_USAGE_RESERVE_PCT / 100;
		return { state: isWithinUsageReserve(remainingFraction, reserve) ? "reserve" : "healthy", remainingFraction };
	}
}
