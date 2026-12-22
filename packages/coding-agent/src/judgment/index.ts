/**
 * Resolves the {@link Judge} that answers typed judgments through the `judge`
 * model role. The chain is re-resolved at most every {@link CANDIDATE_TTL_MS}
 * so live catalog discovery, role edits, credential changes, and session
 * fallback all take effect without recreating feature consumers, while bulk
 * callers (`judge_batch`) do not re-scan the whole catalog per item.
 *
 * Each chat attempt reaches the session ledger and telemetry through the backend's
 * `onAttempt`. Never bill the aggregate result a second time.
 */
import {
	type AgentTelemetry,
	type AgentTelemetryConfig,
	recordJudgmentTelemetry,
	resolveTelemetry,
} from "@oh-my-pi/pi-agent-core";
import {
	type Answer,
	type AssistantMessage,
	chatTextBackend,
	type ImageContent,
	type Judge,
	type JudgeOptions,
	type JudgmentRequest,
	type JudgmentResult,
	type Model,
	type Questions,
	TextJudge,
	type Usage,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isEmbeddedImageContent } from "@oh-my-pi/pi-ai/images/shared";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { logger, untilAborted } from "@oh-my-pi/pi-utils";
import { normalizeModelContextImages } from "../utils/image-loading";
import { cfgNoJudge, cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import {
	formatModelStringWithRouting,
	resolveModelRoleValue,
	resolveRoleChain,
	type RoleChainCandidate,
} from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import type { Settings } from "../config/settings";
import type { CostGateApi } from "../session/cost-gate";
import { isModelUsageLedger, type ModelUsageLedger } from "../session/model-usage-journal";
/** Usage of one billed judgment attempt, recorded on the session ledger by callers. */
export interface JudgmentUsage {
	/** Why the judgment ran; see {@link JudgeDeps.purpose}. */
	purpose: string;
	role: string;
	api: string;
	provider: string;
	model: string;
	usage: Usage;
	stopReason: AssistantMessage["stopReason"];
	errorMessage?: string;
	/** Wall time of the provider request in milliseconds. */
	duration?: number;
}

export interface JudgeDeps {
	settings: Settings;
	registry: ModelRegistry;
	/** The session's active model, appended when the judge role does not already route to it. */
	sessionModel?: Model;
	sessionId?: string;
	metadataResolver?: (provider: string) => Record<string, unknown> | undefined;
	/** Why the judgment runs (`find`, `ttsr`, `judge_batch`, …); labels ledger entries and telemetry spans. */
	purpose: string;
	/** Receives every billed chat attempt, including failed attempts. */
	onUsage?: (usage: JudgmentUsage) => void;
	telemetry?: AgentTelemetryConfig;
	/** The session tree's cost gate: refuses each candidate attempt at the cap and adds billed attempts' cost. */
	costGate?: CostGateApi;
	/**
	 * Model selector tried first, as an explicit candidate, before the `judge` role chain
	 * (which follows without duplicates). Resolved against the judge role's candidate pool
	 * with role-value syntax; a selector matching nothing is logged once and ignored.
	 */
	leadModel?: string;
}

interface JudgmentAttempt extends Omit<JudgmentUsage, "purpose"> {
	startedAt: number;
}

/**
 * Build a {@link JudgeDeps.onUsage} that journals every billed judgment attempt
 * as a `model_usage` entry beneath the session leaf at record time, so
 * `getSessionStats()` counts it in session totals. Attempts that land after
 * the session changes are dropped by the ledger. Returns `undefined` when the
 * journal cannot record usage.
 */
export function journalJudgmentUsage(manager: Partial<ModelUsageLedger> | undefined): JudgeDeps["onUsage"] {
	if (!isModelUsageLedger(manager)) return undefined;
	const sessionId = manager.getSessionId();
	return usage => {
		manager.appendModelUsage(usage, { sessionId, parentId: manager.getLeafId() });
	};
}

/** Skip missing models briefly; account and region rejections last for the process. */
const CANDIDATE_REJECTION_COOLDOWN_MS = 5 * 60 * 1000;
/**
 * How long a resolved role chain is reused. Resolution filters the full
 * catalog (thousands of models) synchronously — milliseconds per call, which a
 * concurrent fan-out turns into sustained event-loop stalls. The chain is
 * shared by every judge built over the same settings and registry, since
 * per-call consumers (auto-thinking, subagent starts) resolve a fresh judge.
 */
const CANDIDATE_TTL_MS = 1_000;
/** Skip-until timestamps and reasons keyed by routed model identity, carried by the registry that produced the rejection. */
const kRejections = Symbol("judgment.rejections");
/** Last resolved judge role chain, carried by the registry it was drawn from. */
const kRoleChain = Symbol("judgment.roleChain");
interface RegistryWithRejections extends ModelRegistry {
	[kRejections]?: Map<string, CandidateRejection>;
	[kRoleChain]?: {
		settings: Settings;
		revision: number;
		pool: Model[];
		roleChain: RoleChainCandidate[];
		expiresAt: number;
	};
}

/** Share role resolution across judgments until the settings change or the short TTL expires. */
function cachedJudgeRoleChain(
	settings: Settings,
	registry: RegistryWithRejections,
): { pool: Model[]; roleChain: RoleChainCandidate[] } {
	const now = Date.now();
	const revision = settings.revision;
	const cached = registry[kRoleChain];
	if (cached && cached.settings === settings && cached.revision === revision && now < cached.expiresAt) {
		return cached;
	}
	const pool = roleCandidatePool("judge", settings, registry);
	const roleChain = resolveRoleChain("judge", settings, pool);
	const entry = {
		settings,
		revision,
		pool,
		roleChain,
		expiresAt: now + CANDIDATE_TTL_MS,
	};
	registry[kRoleChain] = entry;
	return entry;
}

/** Append a compatible session model unless the chain already routes to it. */
function withSessionFallback(candidates: RoleChainCandidate[], sessionModel?: Model): RoleChainCandidate[] {
	if (!sessionModel) return candidates;
	const sessionIdentity = formatModelStringWithRouting(sessionModel);
	if (candidates.some(candidate => formatModelStringWithRouting(candidate.model) === sessionIdentity)) {
		return candidates;
	}
	return [...candidates, { model: sessionModel, explicit: false }];
}

/** `lead` first as an explicit candidate, then `roleChain` without `lead`'s routed identity. */
function leadRoleChain(roleChain: RoleChainCandidate[], lead: Model): RoleChainCandidate[] {
	const identity = formatModelStringWithRouting(lead);
	return [
		{ model: lead, explicit: true },
		...roleChain.filter(candidate => formatModelStringWithRouting(candidate.model) !== identity),
	];
}

/** Restrict auxiliary judgments to the active provider when requested; an unknown provider fails closed. */
function allowedJudgeCandidates(
	candidates: RoleChainCandidate[],
	settings: Settings,
	sessionModel?: Model,
): RoleChainCandidate[] {
	if (!cfgNoJudge.get(settings) && !cfgOffline.get(settings)) return candidates;
	const provider = sessionModel?.provider;
	return provider ? candidates.filter(candidate => candidate.model.provider === provider) : [];
}

/** Resolve a live judge-role chain. Candidates resolve lazily and are reused for {@link CANDIDATE_TTL_MS}. With `deps.leadModel`, that model is tried first. */
export function resolveJudge(deps: JudgeDeps): ChainJudge {
	return new ChainJudge(deps);
}

export class ChainJudge implements Judge {
	readonly label = "judge role chain";
	readonly #deps: JudgeDeps;
	readonly #telemetry: AgentTelemetry | undefined;
	#lead?: { source: { pool: Model[]; roleChain: RoleChainCandidate[] }; roleChain: RoleChainCandidate[] };
	#leadWarned = false;

	constructor(deps: JudgeDeps) {
		this.#deps = deps;
		this.#telemetry = resolveTelemetry(deps.telemetry, deps.sessionId);
	}

	async judge<Q extends Questions>(
		request: JudgmentRequest<Q>,
		options: JudgeOptions = {},
	): Promise<JudgmentResult<Q>> {
		const requestImages = request.images ?? [];
		// Malformed input is the caller's error, not a candidate failure: reject it before trying any candidate.
		for (const [index, image] of requestImages.entries()) {
			if (!isEmbeddedImageContent(image)) {
				throw new AIError.ValidationError(
					`judgment: images[${index}] must contain non-empty base64 data and an image MIME type`,
				);
			}
		}
		for (const id in request.questions) {
			if (request.questions[id].type === "box") throw new AIError.ValidationError("Chat judges cannot answer box questions");
		}
		return this.withCandidate(async (judge, model) => {
			if (!requestImages.length) return judge.judge(request, options);
			const images = await normalizeModelContextImages([...requestImages], { model });
			return judge.judge({ ...request, images }, options);
		}, options, requestImages.length > 0);
	}

	/**
	 * Model of the first judge-role candidate, i.e. the one a judgment routes to
	 * when it is credentialed and healthy. Used to price work before running it;
	 * undefined when no candidate resolves.
	 */
	primaryModel(): Model | undefined {
		return this.#resolveCandidates()[0]?.model;
	}

	/** Keep multi-round questions on a single model, restarting the whole operation on fallback. */
	async withCandidate<T>(
		run: (judge: Judge, model: Model) => Promise<T>,
		options: JudgeOptions = {},
		requiresImages = false,
	): Promise<T> {
		const signal = options.signal;
		let lastFailure: string | undefined;
		let lastUnavailable: string | undefined;
		const candidates = this.#resolveCandidates(requiresImages);
		const rejections = this.#rejections();
		for (const candidate of candidates) {
			if (signal?.aborted) {
				throw signal.reason instanceof Error ? signal.reason : new AIError.AbortError("judgment aborted");
			}
			const identity = formatModelStringWithRouting(candidate.model);
			const rejection = rejections.get(identity);
			if (rejection !== undefined) {
				if (rejection.until > Date.now()) {
					lastUnavailable = `${identity} ${rejection.reason} recently`;
					continue;
				}
				rejections.delete(identity);
			}
			// Outside the candidate's failure handling: a refusal ends the judgment.
			this.#deps.costGate?.admit();
			try {
				const judge = await untilAborted(signal, () => this.#createJudge(candidate, signal));
				if (!judge) {
					lastUnavailable = `no API key for ${candidate.model.provider}/${candidate.model.id}`;
					continue;
				}
				return await untilAborted(signal, () => run(judge, candidate.model));
			} catch (error) {
				if (signal?.aborted) {
					throw signal.reason instanceof Error ? signal.reason : new AIError.AbortError("judgment aborted");
				}
				if (isAbortOrTimeout(error)) throw error;
				const rejected = rejectionOf(error);
				if (rejected) {
					rejections.set(identity, { until: Date.now() + rejected.cooldownMs, reason: rejected.reason });
				}
				lastFailure = error instanceof Error ? error.message : String(error);
				logger.warn("judgment candidate failed", {
					candidate: identity,
					status: AIError.status(error),
					error: lastFailure,
					skippedForMs: rejected
						? Number.isFinite(rejected.cooldownMs)
							? rejected.cooldownMs
							: "session"
							: undefined,
				});
			}
		}
		if (candidates.length === 0) {
			if (requiresImages) throw new Error("judgment: no compatible judge candidate supports images");
			throw new Error("judgment: no judge model available");
		}
		throw new Error(`judgment: every judge candidate failed: ${lastFailure ?? lastUnavailable ?? "unknown error"}`);
	}

	#report(attempt: JudgmentAttempt): void {
		const { startedAt, ...rest } = attempt;
		const usage: JudgmentUsage = { purpose: this.#deps.purpose, ...rest };
		this.#deps.costGate?.record(usage.usage.cost.total);
		this.#deps.onUsage?.(usage);
		recordJudgmentTelemetry(this.#telemetry, {
			provider: usage.provider,
			model: usage.model,
			purpose: usage.purpose,
			usage: usage.usage,
			stopReason: usage.stopReason,
			errorMessage: usage.errorMessage,
			startTime: startedAt,
		}).catch(error => logger.warn("judgment telemetry failed", { error: String(error) }));
	}

	#rejections(): Map<string, CandidateRejection> {
		const registry: RegistryWithRejections = this.#deps.registry;
		return (registry[kRejections] ??= new Map());
	}

	#roleChain(): RoleChainCandidate[] {
		const { settings, registry, leadModel, purpose } = this.#deps;
		const cached = cachedJudgeRoleChain(settings, registry);
		const selector = leadModel?.trim();
		if (!selector) return cached.roleChain;
		if (this.#lead?.source === cached) return this.#lead.roleChain;
		const resolved = resolveModelRoleValue(selector, cached.pool, { settings });
		if (!resolved.model && !this.#leadWarned) {
			this.#leadWarned = true;
			logger.warn("judgment lead model matched no judge candidate; using the judge role chain", {
				leadModel: selector,
				purpose,
				warning: resolved.warning,
			});
		}
		const roleChain = resolved.model ? leadRoleChain(cached.roleChain, resolved.model) : cached.roleChain;
		this.#lead = { source: cached, roleChain };
		return roleChain;
	}

	#resolveCandidates(requiresImages = false): RoleChainCandidate[] {
		const { sessionModel, settings } = this.#deps;
		const chain = withSessionFallback(this.#roleChain(), sessionModel);
		const allowed = allowedJudgeCandidates(chain, settings, sessionModel);
		return requiresImages ? allowed.filter(({ model }) => sendsImageInputOnWire(model)) : allowed;
	}

	async #createJudge(candidate: RoleChainCandidate, signal: AbortSignal | undefined): Promise<Judge | undefined> {
		const model = candidate.model;
		if (!(await this.#deps.registry.getApiKey(model, this.#deps.sessionId, { signal }))) return undefined;
		const apiKey = this.#deps.registry.resolver(model, this.#deps.sessionId);
		const metadata = this.#deps.metadataResolver?.(model.provider);
		const backend = chatTextBackend(model, {
			apiKey,
			sessionId: this.#deps.sessionId,
			metadata,
			// Sole attribution point for prompted judgments: TextJudge's result.usage
			// aggregates these same attempts and must never be billed again.
			onAttempt: attempt =>
				this.#report({
					role: "judge",
					api: attempt.api,
					provider: attempt.provider,
					model: attempt.model,
					usage: attempt.usage,
					stopReason: attempt.stopReason,
					errorMessage: attempt.errorMessage,
					duration: attempt.duration,
					startedAt: attempt.timestamp,
				}),
		});
		return new TextJudge(backend);
	}
}

/** Why a candidate is skipped until {@link CandidateRejection.until}; rendered as `<identity> <reason> recently`. */
interface CandidateRejection {
	until: number;
	reason: string;
}

function rejectionOf(error: unknown): { reason: string; cooldownMs: number } | undefined {
	const status = AIError.status(error);
	switch (status) {
		case 401:
		case 402:
		case 403:
			return { reason: `rejected the account (${status})`, cooldownMs: Number.POSITIVE_INFINITY };
		case 451:
			return { reason: "is unavailable in this region (451)", cooldownMs: Number.POSITIVE_INFINITY };
		case 404:
			return { reason: "did not serve the model", cooldownMs: CANDIDATE_REJECTION_COOLDOWN_MS };
		default:
			return undefined;
	}
}

function isAbortOrTimeout(error: unknown): boolean {
	if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return true;
	return AIError.is(AIError.classify(error), AIError.Flag.Abort);
}
