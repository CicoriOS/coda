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
	): Promise<{ type: AuthCredential["type"]; index: number } | undefined> {
		const explicit = options?.credentialId !== undefined || options?.apiKey !== undefined;
		if (explicit) {
			const latestRows = this.#deps.store.listAuthCredentials(provider);
			this.#deps.pool.replace(
				provider,
				latestRows.map(row => ({ id: row.id, credential: row.credential })),
			);
		}
		if (options?.credentialId !== undefined) {
			const stored = this.#deps.pool.entries(provider);
			const index = stored.findIndex(entry => entry.id === options.credentialId);
			const entry = index === -1 ? undefined : stored[index];
			if (entry) return { type: entry.credential.type, index };
		}
		if (options?.apiKey !== undefined) {
			const stored = this.#deps.pool.entries(provider);
			for (let index = 0; index < stored.length; index++) {
				const entry = stored[index];
				if (entry && (await this.#credentialMatchesApiKey(entry.credential, options.apiKey))) {
					return { type: entry.credential.type, index };
				}
			}
			// Quota limits survive a token refresh.
			if (options.credentialId === undefined) {
				const credentialId = this.#deps.pool.idForBearer(provider, options.apiKey);
				const index =
					credentialId === undefined
						? -1
						: stored.findIndex(entry => entry.id === credentialId && entry.credential.type === "oauth");
				if (index >= 0) return { type: "oauth", index };
			}
		}
		if (explicit) return undefined;
		return this.#deps.affinity.get(provider, sessionId);
	}

	async markReached(
		provider: string,
		sessionId: string | undefined,
		options?: MarkUsageLimitOptions,
	): Promise<UsageLimitMarkResult> {
		await this.#deps.pool.adoptExternalChanges();
		const sessionCredential = await this.#resolveCredentialTarget(provider, sessionId, options);
		if (!sessionCredential) return {};
		const target = this.#deps.pool.entries(provider)[sessionCredential.index];
		if (!target || target.credential.type !== sessionCredential.type) return {};
		const credentialType = sessionCredential.type;
		const targetCredentialId = target.id;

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

		// Usage lookup may refresh, disable, or remove a row. Re-resolve its
		// durable id before applying positional in-memory and persisted blocks.
		const targetIndex = this.#deps.pool
			.entries(provider)
			.findIndex(entry => entry.id === targetCredentialId && entry.credential.type === credentialType);
		if (targetIndex < 0) return {};
		const priorBlockedUntilMs = this.#deps.blocks.blockedUntil(provider, providerKey, targetIndex, blockScope);
		const priorBlockedUntilTimed = priorBlockedUntilMs !== undefined &&
			this.#deps.blocks.isTimed(providerKey, blockScope, targetCredentialId, priorBlockedUntilMs);
		this.#deps.blocks.mark(provider, providerKey, targetIndex, blockedUntil, blockScope, providerTimed);
		return {
			blockedUntilMs: this.#deps.blocks.blockedUntil(provider, providerKey, targetIndex, blockScope) ?? blockedUntil,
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
		const entries = this.#deps.pool.entries(provider);
		const index = entries.findIndex(entry => entry.id === options.credentialId);
		const entry = entries[index];
		if (!entry) return false;
		const providerKey = providerTypeKey(provider, entry.credential.type);
		if (this.#deps.blocks.isScopeBlocked(provider, providerKey, index, blockScope)) return false;
		this.#deps.blocks.mark(
			provider,
			providerKey,
			index,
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
		const stored = this.#deps.pool.entries(provider);
		let matched: { id: number; type: AuthCredential["type"]; index: number } | undefined;
		for (let index = 0; index < stored.length; index++) {
			const entry = stored[index];
			if (entry && (await this.#credentialMatchesApiKey(entry.credential, apiKey))) {
				matched = { id: entry.id, type: entry.credential.type, index };
				break;
			}
		}

		if (!matched) {
			await this.#deps.pool.reload();
			return false;
		}

		this.#deps.affinity.clear(provider, sessionId);
		this.#deps.blocks.mark(
			provider,
			providerTypeKey(provider, matched.type),
			matched.index,
			Date.now() + DEFAULT_BLOCK_MS,
			AUTH_BLOCK_SCOPE,
		);

		const markSuspect = this.#deps.store.markCredentialSuspect?.bind(this.#deps.store);
		if (markSuspect) {
			await markSuspect(matched.id, { signal });
		} else {
			await this.#deps.pool.reload();
		}

		const latestRows = this.#deps.store.listAuthCredentials(provider);
		this.#deps.pool.replace(
			provider,
			latestRows.map(row => ({ id: row.id, credential: row.credential })),
		);
		return true;
	}
}
