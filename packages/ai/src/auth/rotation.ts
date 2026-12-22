import type { ServiceTier } from "../types";
import type { CredentialRankingContext } from "../usage";
import type { RankingStrategyResolver } from "../usage/registry";
import { raceSignal } from "./abort";
import { AUTH_BLOCK_SCOPE, DEFAULT_BLOCK_MS, providerTypeKey, serviceTierBlockScope } from "./blocks";
import type { CredentialBlocks } from "./blocks";
import type { KeyOverrides } from "./cascade";
import type { SessionAffinity } from "./affinity";
import type { CredentialPool } from "./pool";
import type { AuthCredentialStore } from "./store";
import {
	type AuthCredential,
	type InvalidateCredentialMatchingOptions,
	type LimitsApi,
	type MarkServiceTierUnavailableOptions,
	type MarkUsageLimitOptions,
	SERVICE_TIER_BLOCK_MS,
	type UsageLimitMarkResult,
} from "./types";
import type { UsageService } from "./usage";
import {
	isUsageLimitExhausted,
	isUsageLimitReached,
	scopedUsageLimits,
	usageResetAtMs,
	windowResetAt,
} from "./usage-report";

/** Dependencies for rate-limit tracking and credential invalidation. */
export interface RateLimitsDeps {
	store: AuthCredentialStore;
	pool: CredentialPool;
	overrides: KeyOverrides;
	blocks: CredentialBlocks;
	affinity: SessionAffinity;
	usage: UsageService;
	strategies?: RankingStrategyResolver;
}

/** Mark usage limits, remember tier refusals and invalidate rejected bearers. */
export class RateLimits implements LimitsApi {
	#deps: RateLimitsDeps;

	constructor(deps: RateLimitsDeps) {
		this.#deps = deps;
	}

	async #resolveCredentialTarget(
		provider: string,
		sessionId: string | undefined,
		options?: MarkUsageLimitOptions,
	): Promise<number | undefined> {
		if (options?.credentialId === undefined && options?.apiKey === undefined) {
			return this.#deps.affinity.get(provider, sessionId)?.credentialId;
		}
		const row = this.#deps.pool.reloadProvider(provider);
		if (!row) return undefined;
		if (options.credentialId !== undefined) return row.id === options.credentialId ? row.id : undefined;
		const key = options.apiKey;
		if (key === undefined) return undefined;
		if (await this.#credentialMatchesApiKey(row.credential, key)) return row.id;
		return this.#deps.pool.idForBearer(provider, key);
	}

	async markReached(
		provider: string,
		sessionId: string | undefined,
		options?: MarkUsageLimitOptions,
	): Promise<UsageLimitMarkResult> {
		await this.#deps.pool.adoptExternalChanges();
		const targetCredentialId = await this.#resolveCredentialTarget(provider, sessionId, options);
		if (targetCredentialId === undefined) return {};
		const target = this.#deps.pool.entry(provider, targetCredentialId);
		if (!target) return {};
		const credentialType = target.credential.type;

		const providerKey = providerTypeKey(provider, credentialType);
		const strategy = this.#deps.strategies?.(provider);
		const rankingContext: CredentialRankingContext = { modelId: options?.modelId };
		const blockScope = strategy?.blockScope?.(rankingContext);
		const now = Date.now();
		const requestedBlockedUntilMs = now + (options?.retryAfterMs ?? DEFAULT_BLOCK_MS);
		let blockedUntil = requestedBlockedUntilMs;
		// Heuristic/default fallbacks are guesses; provider-stated hints and
		// report-derived extensions are timed.
		let providerTimed = options?.providerTimed === true;

		// Epoch ms of the usage-report-derived reset. Authoritative only when
		// EVERY exhausted window carries a future reset: a permanent cap
		// alongside a timed window must not authorize a wait that can never
		// clear it, and a bare heuristic must not sleep alone. Set
		// independently of whether the report extends the hint so a shorter
		// authoritative window still counts as provider timing.
		let reportResetAtMs: number | undefined;
		if (strategy) {
			const report = await raceSignal(
				this.#deps.usage.report(provider, target.credential, options),
				options?.signal,
				"usage fetch aborted",
			);
			if (report) {
				const scopedLimits = scopedUsageLimits(strategy, report, rankingContext);
				if (isUsageLimitReached(scopedLimits)) {
					const resetAtMs = usageResetAtMs(scopedLimits, Date.now());
					if (resetAtMs && resetAtMs > blockedUntil) {
						blockedUntil = resetAtMs;
						providerTimed = true;
					}
					const nowMs = Date.now();
					const exhaustedLimits = scopedLimits.filter(limit => isUsageLimitExhausted(limit));
					const futureResets = exhaustedLimits
						.map(limit => windowResetAt(limit.window))
						.filter((reset): reset is number => reset !== undefined && reset > nowMs);
					if (exhaustedLimits.length > 0 && futureResets.length === exhaustedLimits.length) {
						reportResetAtMs = Math.max(...futureResets);
					}
				}
			}
		}
		options?.signal?.throwIfAborted();

		if (!this.#deps.pool.entry(provider, targetCredentialId)) return {};
		const priorBlockedUntilMs = this.#deps.blocks.blockedUntil(providerKey, targetCredentialId, blockScope);
		const priorBlockedUntilTimed = priorBlockedUntilMs !== undefined &&
			this.#deps.blocks.isTimed(providerKey, blockScope, targetCredentialId, priorBlockedUntilMs);
		this.#deps.blocks.mark(provider, providerKey, targetCredentialId, blockedUntil, blockScope, providerTimed);
		return {
			blockedUntilMs: this.#deps.blocks.blockedUntil(providerKey, targetCredentialId, blockScope) ?? blockedUntil,
			priorBlockedUntilMs,
			priorBlockedUntilTimed,
			requestedBlockedUntilMs,
			...(reportResetAtMs === undefined ? {} : { reportResetAtMs }),
		};
	}
	async markServiceTierUnavailable(provider: string, options: MarkServiceTierUnavailableOptions): Promise<boolean> {
		const blockScope = serviceTierBlockScope(options.serviceTier, options.modelId);
		if (blockScope === undefined) return false;
		const blockedUntilMs = Date.now() + (options.retryAfterMs ?? SERVICE_TIER_BLOCK_MS);
		// A refusal already on record means selection knew and the request went
		// to this credential with the tier regardless: recording it again changes
		// nothing, so the caller has to stop asking.
		if (options.credentialId === undefined) {
			if (this.#deps.blocks.isUnstoredKeyRefused(provider, blockScope)) return false;
			this.#deps.blocks.markUnstoredKeyRefused(provider, blockScope, blockedUntilMs);
			return true;
		}
		await this.#deps.pool.adoptExternalChanges();
		const entry = this.#deps.pool.entry(provider, options.credentialId);
		if (!entry) return false;
		const providerKey = providerTypeKey(provider, entry.credential.type);
		if (this.#deps.blocks.isScopeBlocked(providerKey, entry.id, blockScope)) return false;
		this.#deps.blocks.mark(
			provider,
			providerKey,
			entry.id,
			blockedUntilMs,
			blockScope,
			options.retryAfterMs !== undefined,
		);
		return true;
	}

	async rearmServiceTier(provider: string, serviceTier: ServiceTier, modelId: string): Promise<void> {
		const blockScope = serviceTierBlockScope(serviceTier, modelId);
		if (blockScope === undefined) return;
		await this.#deps.pool.adoptExternalChanges();
		this.#deps.blocks.clearServiceTierRefusals(provider, blockScope);
	}

	#extractStructuredApiKeyToken(apiKey: string): string | undefined {
		if (!apiKey.startsWith("{")) return undefined;
		try {
			const parsed = JSON.parse(apiKey) as { token?: unknown };
			return typeof parsed.token === "string" ? parsed.token : undefined;
		} catch {
			return undefined;
		}
	}

	async #credentialMatchesApiKey(credential: AuthCredential, apiKey: string): Promise<boolean> {
		if (credential.type === "api_key") {
			return (await this.#deps.overrides.resolve(credential.key)) === apiKey;
		}
		if (credential.access === apiKey) return true;
		return this.#extractStructuredApiKeyToken(apiKey) === credential.access;
	}
	async invalidateMatching(
		provider: string,
		apiKey: string,
		options?: InvalidateCredentialMatchingOptions,
	): Promise<boolean> {
		const signal = options?.signal;
		const sessionId = options?.sessionId;
		const matched = this.#deps.pool.entry(provider);
		if (!matched || !(await this.#credentialMatchesApiKey(matched.credential, apiKey)) || !this.#deps.pool.entry(provider, matched.id)) {
			await this.#deps.pool.reload();
			return false;
		}

		this.#deps.affinity.clear(provider, sessionId);
		this.#deps.blocks.mark(
			provider,
			providerTypeKey(provider, matched.credential.type),
			matched.id,
			Date.now() + DEFAULT_BLOCK_MS,
			AUTH_BLOCK_SCOPE,
		);

		const markSuspect = this.#deps.store.markCredentialSuspect?.bind(this.#deps.store);
		if (markSuspect) await markSuspect(matched.id, { signal });
		this.#deps.pool.reloadProvider(provider);
		return true;
	}
}
