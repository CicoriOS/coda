import * as crypto from "node:crypto";
import { scheduler } from "node:timers/promises";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	defaultSupportedEffort,
	GOOGLE_THINKING_BUDGETS,
	mapEffortToAnthropicAdaptiveEffort,
	mapEffortToGoogleThinkingLevel,
	requireSupportedEffort,
	resolveWireModelId,
	withoutUnverifiedThinking,
} from "@oh-my-pi/pi-catalog/model-thinking";
import { logger } from "@oh-my-pi/pi-utils";
import { getCustomApi } from "./api-registry";
import { withCgsSessionIdentity } from "./cgs-session";
import { cgsInference, cgsReplayForbidden, newCgsInference } from "./cgs-inference";
import {
	type ApiKeyResolution,
	createAuthRetryKeyState,
	isApiKeyResolver,
	preferAuthRetryError,
	resolvedApiKeyBearer,
	resolveNextAuthRetryKey,
	SERVICE_TIER_UNAVAILABLE_FEATURE,
	withRequestServiceTier,
} from "./auth-retry";
import { withProbedThinking } from "./thinking-probe";
import * as AIError from "./error";
import { ProviderHttpError } from "./error";
import { isConcurrencyCapExclusion, isUsageLimitOutcome } from "./error/rate-limit";
import { reachesOfficialEndpoint } from "./providers/anthropic-state";
import type { AnthropicOptions } from "./providers/anthropic";
import { perturbContext } from "./prompts/perturbation";
import type { GoogleGeminiCliOptions } from "./providers/google-gemini-cli";
import type { OpenAICompletionsOptions } from "./providers/openai-completions";
import {
	streamAnthropic,
	streamGoogleGeminiCli,
	streamOpenAICodexResponses,
	streamOpenAICompletions,
} from "./providers/register-builtins";
import { getProviderHooks } from "./provider-hooks";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	OptionsForApi,
	SimpleStreamOptions,
	StreamOptions,
	ThinkingBudgets,
	ToolChoice,
} from "./types";
import { AssistantMessageEventStream } from "./utils/event-stream";
import { applyGlyphCodec } from "./utils/glyph-codec";
import { wrapLeakedThinkingStream } from "./utils/leaked-thinking-stream";
import { withResolvedHeaders } from "./utils/model-headers";
import { withThinkingLoopGuard } from "./utils/thinking-loop";
import { withTransportFetch } from "./utils/transport-fetch";

/**
 * Apply live leaked-thinking healing unless the request reaches the model's official endpoint
 * ({@link reachesOfficialEndpoint}): official Anthropic / OpenAI / Codex endpoints return structured
 * thinking blocks and never leak reasoning idioms into the visible text channel.
 */
function healLeakedThinking(model: Model<Api>, inner: AssistantMessageEventStream): AssistantMessageEventStream {
	return reachesOfficialEndpoint(model) ? inner : wrapLeakedThinkingStream(inner);
}

/**
 * Admits a request to a provider against the requests of other processes
 * that share its limit (`maxInFlightRequests`). pi-ai bounds each process on
 * its own; a host running several processes installs one with
 * {@link configureProviderSlotBroker} (coding-agent: through its daemon).
 */
export interface ProviderSlotBroker {
	/**
	 * Resolve with the slot's release once fewer than `limit` requests to
	 * `provider` run across processes. Rejects with the abort reason when
	 * `signal` aborts first. The release never throws.
	 */
	acquire(provider: string, limit: number, signal?: AbortSignal): Promise<() => void>;
}

/** One provider's requests in this process: how many run, and who waits, in arrival order. */
interface LocalSlots {
	running: number;
	waiting: { limit: number; grant: () => void }[];
}

let configuredProviderMaxInFlightRequests: Record<string, number> = {};
let providerSlotBroker: ProviderSlotBroker | undefined;
let providerInFlightWaitObserver: ((provider: string) => void) | undefined;
const localSlots = new Map<string, LocalSlots>();

export function configureProviderMaxInFlightRequests(limits: Record<string, number> | undefined): void {
	configuredProviderMaxInFlightRequests = limits ?? {};
}

/** Share in-flight limits across processes through `broker`; `undefined` keeps them per process. */
export function configureProviderSlotBroker(broker: ProviderSlotBroker | undefined): void {
	providerSlotBroker = broker;
}

function resolveProviderInFlightLimit(
	provider: string,
	options?: Pick<StreamOptions, "maxInFlightRequests">,
): number | undefined {
	const limits = options?.maxInFlightRequests ?? configuredProviderMaxInFlightRequests;
	const value = limits[provider];
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	return Math.max(1, Math.floor(value));
}

/**
 * Take one of this process's slots for `provider`, waiting in arrival order
 * while `limit` of its requests run; a waiter with a higher limit passes one
 * with a lower. Rejects with the abort reason when `signal` aborts first.
 */
function acquireLocalSlot(provider: string, limit: number, signal?: AbortSignal): Promise<() => void> {
	let slots = localSlots.get(provider);
	if (!slots) {
		slots = { running: 0, waiting: [] };
		localSlots.set(provider, slots);
	}
	const owned = slots;
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		owned.running--;
		grantLocalSlots(provider, owned);
	};
	if (owned.running < limit) {
		owned.running++;
		return Promise.resolve(release);
	}
	if (signal?.aborted)
		return Promise.reject(signal.reason ?? new AIError.AbortError("Provider request aborted before dispatch"));
	providerInFlightWaitObserver?.(provider);
	logger.debug("Provider in-flight limit blocked request", { provider, limit });
	const { promise, resolve, reject } = Promise.withResolvers<() => void>();
	const waiter = {
		limit,
		grant: () => {
			signal?.removeEventListener("abort", onAbort);
			resolve(release);
		},
	};
	const onAbort = () => {
		owned.waiting.splice(owned.waiting.indexOf(waiter), 1);
		reject(signal?.reason ?? new AIError.AbortError("Provider request aborted before dispatch"));
	};
	owned.waiting.push(waiter);
	signal?.addEventListener("abort", onAbort, { once: true });
	return promise;
}

/** Start every waiting request of `provider` that fits under its own limit, in arrival order. */
function grantLocalSlots(provider: string, slots: LocalSlots): void {
	const waiting: LocalSlots["waiting"] = [];
	for (const waiter of slots.waiting) {
		if (slots.running < waiter.limit) {
			slots.running++;
			waiter.grant();
		} else {
			waiting.push(waiter);
		}
	}
	slots.waiting = waiting;
	if (slots.running === 0 && waiting.length === 0) localSlots.delete(provider);
}

/**
 * Take a slot for a request to `provider`: one of this process's, then the
 * broker's when one is installed. Resolves with the release of both.
 */
async function acquireProviderSlot(provider: string, limit: number, signal?: AbortSignal): Promise<() => void> {
	const releaseLocal = await acquireLocalSlot(provider, limit, signal);
	if (!providerSlotBroker) return releaseLocal;
	try {
		const releaseShared = await providerSlotBroker.acquire(provider, limit, signal);
		return () => {
			releaseShared();
			releaseLocal();
		};
	} catch (error) {
		releaseLocal();
		throw error;
	}
}

export const __providerInFlightForTesting = {
	/** Observe each request that has to wait for one of this process's slots. */
	setWaitObserver(observer: ((provider: string) => void) | undefined): void {
		providerInFlightWaitObserver = observer;
	},
};

function withProviderInFlightLimit<
	TOptions extends Pick<StreamOptions, "signal" | "maxInFlightRequests" | "beforeDispatch">,
>(
	model: Model<Api>,
	options: TOptions | undefined,
	dispatch: (limited: boolean) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	// Leaked-thinking healing folds in here — the one shared provider-dispatch
	// chokepoint — so the loop guard (which wraps this) sees healed events and all
	// provider exits are covered by one wrap. Official first-party providers are
	// exempt (see `healLeakedThinking`); healing is otherwise idempotent.
	const limit = resolveProviderInFlightLimit(model.provider, options);
	if (limit === undefined) {
		options?.beforeDispatch?.();
		return healLeakedThinking(model, dispatch(false));
	}

	const outer = new AssistantMessageEventStream();
	void (async () => {
		let release: (() => void) | undefined;
		const releaseOnce = () => {
			release?.();
			release = undefined;
		};
		try {
			release = await acquireProviderSlot(model.provider, limit, options?.signal);
			if (options?.signal?.aborted) {
				throw options.signal.reason ?? new AIError.AbortError("Provider request aborted before dispatch");
			}
			options?.beforeDispatch?.();
			const inner = healLeakedThinking(model, dispatch(true));
			let terminalEvent: AssistantMessageEvent | undefined;
			for await (const event of inner) {
				if (event.type === "done" || event.type === "error") {
					terminalEvent = event;
					break;
				}
				outer.push(event);
				if (outer.done) {
					releaseOnce();
					return;
				}
			}
			const result = await inner.result();
			// Releasing the slot is part of request completion: publishing the
			// result first would let an immediate follow-up turn queue behind
			// its own finished request.
			releaseOnce();
			if (!outer.done) {
				if (terminalEvent) outer.push(terminalEvent);
				else outer.end(result);
			}
		} catch (error) {
			releaseOnce();
			if (!outer.done) outer.fail(error);
		}
	})();
	return outer;
}

function withResolvedModelHeaders<TApi extends Api>(
	model: Model<TApi>,
	signal: AbortSignal | undefined,
	run: (resolvedModel: Model<TApi>) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	if (!model.resolveHeaders) return run(model);

	const outer = new AssistantMessageEventStream();
	void (async () => {
		try {
			const inner = run(await withResolvedHeaders(model, signal));
			for await (const event of inner) {
				outer.push(event);
				if (outer.done) return;
			}
			if (!outer.done) outer.end(await inner.result());
		} catch (error) {
			outer.fail(error);
		}
	})();
	return outer;
}

export function stream<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: OptionsForApi<TApi>,
): AssistantMessageEventStream {
	if (model.provider.startsWith("cgs-") && !cgsInference.getStore()) {
		return cgsInference.run(newCgsInference(options?.maxHttpAttempts), () => stream(model, context, options));
	}
	if (model.resolveHeaders) {
		return withResolvedModelHeaders(model, options?.signal, resolvedModel => stream(resolvedModel, context, options));
	}
	if (!model.requiresGlyphTokenization) {
		return withThinkingLoopGuard(model, options, opts =>
			withProviderInFlightLimit(model, opts, limited => streamDispatch(model, context, opts, limited)),
		);
	}
	const codec = applyGlyphCodec(context);
	const execHandlers = options?.execHandlers;
	const wireOptions: OptionsForApi<TApi> | undefined =
		execHandlers === undefined ? options : { ...options, execHandlers: codec.wrapCursorExecHandlers(execHandlers) };
	return codec.wrap(
		withThinkingLoopGuard(model, wireOptions, opts =>
			withProviderInFlightLimit(model, opts, limited => streamDispatch(model, codec.context, opts, limited)),
		),
	);
}

function streamDispatch<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: OptionsForApi<TApi> | undefined,
	limited: boolean,
): AssistantMessageEventStream {
	context = perturbContext(model, context);
	let sessionOptions = (options || {}) as StreamOptions;
	const canRotateCgsGemini = model.provider === "cgs-antigravity" && sessionOptions.sessionId !== undefined;
	if (canRotateCgsGemini && !sessionOptions.providerSessionState) {
		sessionOptions = { ...sessionOptions, providerSessionState: new Map() };
	}
	const requestOptions = withSupportedSamplingParams(
		model,
		withTransportFetch(model, withCgsSessionIdentity(model.provider, sessionOptions)),
	) as OptionsForApi<TApi>;
	// A provider hook owns every request to the provider, ahead of api-level dispatch.
	const hooks = getProviderHooks(model.provider);
	if (hooks?.stream) {
		return hooks.stream(model, context, { ...requestOptions, waitForTerminalDrain: limited });
	}

	const customApiProvider = getCustomApi(model.api);
	if (customApiProvider) {
		return customApiProvider.stream(model, context, { ...requestOptions, waitForTerminalDrain: limited });
	}

	const providerModel = model;
	const providerOptions = requestOptions as StreamOptions;
	if (!providerOptions.apiKey) throw new AIError.MissingApiKeyError(model.provider);
	const api: Api = model.api;
	switch (api) {
		case "anthropic-messages": {
			const anthropicOptions = providerOptions as AnthropicOptions;
			return streamAnthropic(providerModel as Model<"anthropic-messages">, context, {
				...anthropicOptions,
				isOAuth: anthropicOptions.isOAuth ?? providerModel.isOAuth,
				waitForTerminalDrain: limited,
			});
		}

		case "openai-completions":
			return streamOpenAICompletions(providerModel as Model<"openai-completions">, context, {
				...(providerOptions as OpenAICompletionsOptions),
				waitForTerminalDrain: limited,
			});

		case "openai-codex-responses":
			return streamOpenAICodexResponses(
				providerModel as Model<"openai-codex-responses">,
				context,
				providerOptions as OptionsForApi<"openai-codex-responses">,
			);

		case "google-gemini-cli": {
			const geminiOptions = providerOptions as GoogleGeminiCliOptions;
			return streamGoogleGeminiCli(
				providerModel as Model<"google-gemini-cli">,
				context,
				canRotateCgsGemini
					? {
							...geminiOptions,
							refreshCgsSessionId: () => withCgsSessionIdentity(model.provider, sessionOptions).sessionId,
						}
					: geminiOptions,
			);
		}

		default:
			throw new AIError.ConfigurationError(`Unhandled API: ${api}`);
	}
}

/** Maximum guarded attempts for a detected thinking loop. */
const THINKING_LOOP_MAX_ATTEMPTS = 3;
const THINKING_LOOP_RETRY_BASE_DELAY_MS = 500;
const THINKING_LOOP_RETRY_MAX_DELAY_MS = 8_000;

function isRetryableThinkingLoop(message: AssistantMessage): boolean {
	return (
		message.stopReason === "error" &&
		message.content.length === 0 &&
		AIError.is(message.errorId, AIError.Flag.ThinkingLoop)
	);
}

/**
 * Resolve a completion, re-sampling a thinking-loop stall for at most
 * {@link THINKING_LOOP_MAX_ATTEMPTS} guarded attempts. The loop guard raises an
 * empty `stopReason: "error"` stall; after the budget is spent that error is
 * returned unchanged. Detection is never disabled as a fallback, because an
 * unguarded retry can consume the remaining output budget and persist runaway
 * content. Non-stall results, including genuine errors, return immediately. A
 * caller abort during backoff propagates so cancellation surfaces as an abort,
 * never a stale stall result.
 */
async function resolveWithThinkingLoopRetries(
	signal: AbortSignal | undefined,
	dispatch: () => AssistantMessageEventStream,
	onAttempt?: (message: AssistantMessage) => void,
): Promise<AssistantMessage> {
	const dispatchAttempt = async (): Promise<AssistantMessage> => {
		const response = dispatch();
		for await (const _event of response) {
			// Completion callers do not consume deltas; drain them as they arrive to avoid retaining the response history.
		}
		const message = await response.result();
		onAttempt?.(message);
		return message;
	};
	let message = await dispatchAttempt();
	let thinkingLoopRetry = isRetryableThinkingLoop(message);
	for (let attempt = 1; thinkingLoopRetry && attempt < THINKING_LOOP_MAX_ATTEMPTS; attempt += 1) {
		// A caller abort surfaces as a thrown abort (never the stall, which would
		// misclassify as a 502): throwIfAborted before backoff, and scheduler.wait
		// rejects if the abort lands mid-delay.
		signal?.throwIfAborted();
		const delay = Math.min(THINKING_LOOP_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), THINKING_LOOP_RETRY_MAX_DELAY_MS);
		await scheduler.wait(delay, { signal });
		message = await dispatchAttempt();
		thinkingLoopRetry = isRetryableThinkingLoop(message);
	}
	if (thinkingLoopRetry) signal?.throwIfAborted();
	return message;
}

export async function complete<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: OptionsForApi<TApi>,
): Promise<AssistantMessage> {
	return resolveWithThinkingLoopRetries(options?.signal, () => stream(model, context, options));
}

type AuthRetryFailure = {
	error: unknown;
	bufferedEvents: AssistantMessageEvent[];
	terminalEvent?: Extract<AssistantMessageEvent, { type: "error" }>;
};

function extractStatusFromAssistantError(message: AssistantMessage): number | undefined {
	if (message.errorStatus !== undefined) return message.errorStatus;
	if (!message.errorMessage) return undefined;
	return AIError.status({ message: message.errorMessage });
}

function isRetryableUpstreamError(
	model: Model<Api>,
	error: unknown,
	status: number | undefined,
	message: string | undefined,
): boolean {
	if (AIError.isAuthRetryableError(error)) return true;
	// 401 means the credential is bad; 403 is its valid-token twin (access
	// denied by plan, model policy, or org restriction — a sibling account may
	// not share it). Explicit account-scoped policy errors such as Codex
	// `cyber_policy` are likewise rotatable. A denial of only the requested
	// model (Codex ChatGPT account, Cursor plan, Anthropic model-not-found 404,
	// agy `Unknown model ID`) is rotatable when its provider and requested model
	// match.
	// Usage-limit phrasing (Codex's
	// "You have hit your ChatGPT usage limit", Anthropic's "usage_limit_reached",
	// Google's "resource_exhausted", OpenAI's "insufficient_quota") and 429s
	// without transient rate-limit wording mean this account is parked but a
	// sibling credential can usually pick the request up. Both are rotatable
	// via `onAuthError`, whose resolver hands the error to `limits.rotate` to
	// choose between a credential block and invalidation. Transient 429s
	// ("Too many requests", per-minute caps) classify as RATE_LIMIT_EXCEEDED in
	// `parseRateLimitReason` and stay in the provider's own backoff layer
	// instead of burning siblings.
	if (AIError.isModelEntitlementDenial(error, model.provider, model.id)) return true;
	if (status === 401 || (status === 403 && !isConcurrencyCapExclusion(status, message))) return true;
	return isUsageLimitOutcome(status, message);
}

function createAssistantAuthError(message: AssistantMessage): Error {
	const text = message.errorMessage ?? "Provider authentication failed";
	const status = extractStatusFromAssistantError(message);
	const error =
		status === undefined
			? new AIError.ProviderResponseError(text, { kind: "runtime" })
			: new ProviderHttpError(text, status);
	return typeof message.errorId === "number" ? AIError.attach(error, message.errorId) : error;
}

function contextualizeAuthRetryError(model: Model<Api>, error: unknown): unknown {
	if (!error || typeof error !== "object" || AIError.isAccountPolicyError(error)) return error;
	const kinds = AIError.modelEntitlementDenialKinds(error, model.provider, model.id);
	return kinds === 0 ? error : AIError.attach(error, AIError.create(kinds));
}

function emitBufferedEvents(stream: AssistantMessageEventStream, events: AssistantMessageEvent[]): void {
	for (const event of events) {
		stream.push(event);
	}
}
function withInferenceSessionId(options?: SimpleStreamOptions): SimpleStreamOptions {
	if (options?.sessionId) return options;
	return { ...options, sessionId: crypto.randomUUID() };
}

type SamplingOptions = Pick<
	StreamOptions,
	"temperature" | "topP" | "topK" | "minP" | "presencePenalty" | "repetitionPenalty" | "frequencyPenalty"
>;

/**
 * Drop explicit sampling parameters before any provider builds its payload
 * when the model's resolved `compat.supportsSamplingParams` is `false`. The
 * catalog's class rules assign that per model lineage on every compat record,
 * and an explicit compat override still wins, so this one check covers every
 * provider.
 */
function withSupportedSamplingParams<T extends SamplingOptions>(model: Model<Api>, options: T): T {
	if (
		options.temperature === undefined &&
		options.topP === undefined &&
		options.topK === undefined &&
		options.minP === undefined &&
		options.presencePenalty === undefined &&
		options.repetitionPenalty === undefined &&
		options.frequencyPenalty === undefined
	) {
		return options;
	}
	const compat = model.compat;
	if (!compat || !("supportsSamplingParams" in compat) || compat.supportsSamplingParams !== false) return options;
	const supported = { ...options };
	delete supported.temperature;
	delete supported.topP;
	delete supported.topK;
	delete supported.minP;
	delete supported.presencePenalty;
	delete supported.repetitionPenalty;
	delete supported.frequencyPenalty;
	return supported;
}

export function streamSimple<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	if (model.provider.startsWith("cgs-") && !cgsInference.getStore()) {
		return cgsInference.run(newCgsInference(options?.maxHttpAttempts), () => streamSimple(model, context, options));
	}
	const sessionOptions = withInferenceSessionId(options);
	// Requests without an effort keep unknown thinking controls off the wire.
	const effortRequested =
		sessionOptions.reasoning !== undefined && !sessionOptions.disableReasoning && !sessionOptions.forceReasoningOff;
	if (!effortRequested) model = withoutUnverifiedThinking(model);
	if (!model.requiresGlyphTokenization) {
		return streamSimpleRequest(model, context, sessionOptions);
	}
	const codec = applyGlyphCodec(context);
	const execHandlers = sessionOptions.cursorExecHandlers ?? sessionOptions.execHandlers;
	const wrappedExecHandlers = execHandlers === undefined ? undefined : codec.wrapCursorExecHandlers(execHandlers);
	const wireOptions =
		wrappedExecHandlers === undefined
			? sessionOptions
			: {
					...sessionOptions,
					execHandlers: wrappedExecHandlers,
					cursorExecHandlers: wrappedExecHandlers,
				};
	return codec.wrap(streamSimpleRequest(model, codec.context, wireOptions));
}

function streamSimpleRequest<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const requestOptions = withSupportedSamplingParams(
		model,
		withTransportFetch(model, (options || {}) as SimpleStreamOptions),
	);

	// Every resolve carries the tier the request will ask for, so the credential is chosen for it.
	const apiKeyResolver = isApiKeyResolver(requestOptions?.apiKey)
		? withRequestServiceTier(requestOptions.apiKey, requestOptions.serviceTier)
		: undefined;
	if (apiKeyResolver) {
		const outer = new AssistantMessageEventStream();
		const signal = requestOptions?.signal;
		// Retryable auth failures are buffered until replay is safe.
		const runAttempt = async (resolved?: ApiKeyResolution): Promise<AuthRetryFailure | undefined> => {
			const bufferedEvents: AssistantMessageEvent[] = [];
			let emittedReplayUnsafeEvent = false;
			const flushBuffered = (): void => {
				emitBufferedEvents(outer, bufferedEvents);
				bufferedEvents.length = 0;
			};
			const credential = typeof resolved === "object" ? resolved : undefined;
			const credentialId = credential?.credentialId;
			// A credential known not to offer the requested tier serves at standard
			// speed; sending the tier anyway would only buy a rejected round trip.
			const withheldTier = credential?.serviceTierUnavailable === true && requestOptions.serviceTier !== undefined;
			const tagWithheldTier = (message: AssistantMessage): void => {
				if (!withheldTier || message.disabledFeatures?.includes(SERVICE_TIER_UNAVAILABLE_FEATURE)) return;
				message.disabledFeatures = [...(message.disabledFeatures ?? []), SERVICE_TIER_UNAVAILABLE_FEATURE];
			};

			try {
				const attemptOptions = {
					...requestOptions,
					apiKey: resolvedApiKeyBearer(resolved),
					credentialId,
					oauthIdentity: credential?.oauthIdentity,
					...(withheldTier ? { serviceTier: undefined } : {}),
				};
				const inner = streamSimpleRequest(model, context, attemptOptions);
				for await (const event of inner) {
					if (credentialId !== undefined) {
						if ("partial" in event) event.partial.credentialId = credentialId;
						else if (event.type === "done") event.message.credentialId = credentialId;
						else event.error.credentialId = credentialId;
					}
					if (event.type === "done") tagWithheldTier(event.message);
					if (!emittedReplayUnsafeEvent && event.type === "start") {
						bufferedEvents.push(event);
						continue;
					}
					if (
						!emittedReplayUnsafeEvent &&
						event.type === "error" &&
						!cgsReplayForbidden() &&
						isRetryableUpstreamError(
							model,
							event.error,
							extractStatusFromAssistantError(event.error),
							event.error.errorMessage,
						)
					) {
						return {
							error: contextualizeAuthRetryError(model, createAssistantAuthError(event.error)),
							bufferedEvents,
							terminalEvent: event,
						};
					}
					flushBuffered();
					emittedReplayUnsafeEvent = true;
					outer.push(event);
					if (outer.done) return undefined;
				}
				flushBuffered();
				if (!outer.done) {
					const result = await inner.result();
					if (credentialId !== undefined) result.credentialId = credentialId;
					tagWithheldTier(result);
					outer.end(result);
				}
			} catch (error) {
				if (
					!emittedReplayUnsafeEvent &&
					!cgsReplayForbidden() &&
					isRetryableUpstreamError(
						model,
						error,
						AIError.status(error),
						error instanceof Error ? error.message : undefined,
					)
				) {
					return { error: contextualizeAuthRetryError(model, error), bufferedEvents };
				}
				flushBuffered();
				outer.fail(error);
			}
			return undefined;
		};
		const emitFailure = (failure: AuthRetryFailure): void => {
			emitBufferedEvents(outer, failure.bufferedEvents);
			if (failure.terminalEvent) {
				outer.push(failure.terminalEvent);
			} else {
				outer.fail(failure.error);
			}
		};

		void (async () => {
			let lastKey: string | undefined;
			let initial: ApiKeyResolution;
			try {
				initial = await apiKeyResolver({ lastChance: false, error: undefined, signal });
				lastKey = resolvedApiKeyBearer(initial);
			} catch (error) {
				// A thrown resolver is a broker/OAuth/network failure, not a missing
				// key — surface the cause instead of masking it as "No API key".
				outer.fail(
					new AIError.ConfigurationError(
						`Failed to resolve API key for provider ${model.provider}: ${error instanceof Error ? error.message : String(error)}`,
						{ cause: error },
					),
				);
				return;
			}
			if (lastKey === undefined) {
				outer.fail(new AIError.MissingApiKeyError(model.provider));
				return;
			}
			const retryState = createAuthRetryKeyState(lastKey);
			let failure = await runAttempt(initial);
			if (!failure) return;
			let reportedFailure = failure;
			while (true) {
				// Caller aborted between attempts: don't mint a fresh token or fire
				// another doomed request — emit the captured failure instead.
				if (signal?.aborted) break;
				let nextResolved: ApiKeyResolution;
				const nextKey = await resolveNextAuthRetryKey(
					retryState,
					apiKeyResolver,
					failure.error,
					signal,
					resolved => {
						nextResolved = resolved;
					},
				);
				if (nextKey === undefined) break;
				const next = await runAttempt(nextResolved);
				if (!next) return;
				reportedFailure =
					preferAuthRetryError(reportedFailure.error, next.error) === reportedFailure.error
						? reportedFailure
						: next;
				failure = next;
			}
			emitFailure(reportedFailure);
		})();
		return outer;
	}

	if (model.resolveHeaders) {
		return withResolvedModelHeaders(model, requestOptions.signal, resolvedModel =>
			streamSimpleRequest(resolvedModel, context, requestOptions),
		);
	}

	return withProbedThinking(model, context, requestOptions, streamSimpleDispatch);
}

function streamSimpleDispatch<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	requestOptions: SimpleStreamOptions,
): AssistantMessageEventStream {
	// A hooked provider keeps its api's option mapping; stream() then hands the request to the hook.
	if (getProviderHooks(model.provider)?.stream) {
		return stream(model, context, mapOptionsForApi(model, requestOptions));
	}

	// Check custom API registry (extension-provided APIs)
	const customApiProvider = getCustomApi(model.api);
	if (customApiProvider) {
		return withThinkingLoopGuard(model, requestOptions, opts =>
			withProviderInFlightLimit(model, opts, limited =>
				customApiProvider.streamSimple(model, context, { ...opts, waitForTerminalDrain: limited }),
			),
		);
	}

	const apiKey = typeof requestOptions.apiKey === "string" ? requestOptions.apiKey : undefined;
	if (!apiKey) {
		throw new AIError.MissingApiKeyError(model.provider);
	}

	return stream(model, context, mapOptionsForApi(model, requestOptions, apiKey));
}

export async function completeSimple<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions & {
		/** Receives every completed result, including results retried by the thinking-loop guard. */
		onAttempt?: (message: AssistantMessage) => void;
	},
): Promise<AssistantMessage> {
	const { onAttempt, ...streamOptions } = options ?? {};
	const sessionOptions = withInferenceSessionId(streamOptions);
	return resolveWithThinkingLoopRetries(
		options?.signal,
		() => streamSimple(model, context, sessionOptions),
		onAttempt,
	);
}

const MIN_OUTPUT_TOKENS = 1024;
// Fallback total output cap for models whose catalog entry has no maxTokens.
const OUTPUT_CAP_WHEN_UNKNOWN = 64_000;
function maxTokensWithThinkingBudget(
	baseMaxTokens: number | undefined,
	modelMaxTokens: number | null,
	thinkingBudget: number,
): number {
	const uncappedMaxTokens = baseMaxTokens === undefined ? OUTPUT_CAP_WHEN_UNKNOWN : baseMaxTokens + thinkingBudget;
	return Math.min(uncappedMaxTokens, modelMaxTokens ?? Number.POSITIVE_INFINITY);
}
export const OUTPUT_FALLBACK_BUFFER = 4000;
const ANTHROPIC_USE_INTERLEAVED_THINKING = Bun.env.PI_NO_INTERLEAVED_THINKING !== "1";

export const ANTHROPIC_THINKING: Record<Effort, number> = {
	minimal: 1024,
	low: 4096,
	medium: 8192,
	high: 16384,
	xhigh: 32768,
	max: 32768,
};

/**
 * Estimated thinking spend for an effort, used to size Google's
 * `maxOutputTokens` (Gemini counts thinking against it). Level mode and the
 * dynamic budget (`-1`, from a custom or catalog budget) put no positive
 * number on the wire, so the effort default stands in for them.
 */
function googleThinkingHeadroom(model: Model<Api>, effort: Effort, customBudgets?: ThinkingBudgets): number {
	const custom = customBudgets?.[effort];
	if (custom !== undefined && custom > 0) return custom;
	const catalog = model.thinking?.effortBudgets?.[effort];
	return catalog !== undefined && catalog > 0 ? catalog : GOOGLE_THINKING_BUDGETS[effort];
}

/**
 * Google total output cap for a caller answer budget: the budget plus thinking
 * headroom, bounded by the model cap. `undefined` (no cap sent) when neither
 * the caller nor the model has one.
 */
function googleMaxOutputTokens(
	baseMaxTokens: number | undefined,
	model: Model<Api>,
	headroom: number,
): number | undefined {
	return baseMaxTokens === undefined
		? undefined
		: maxTokensWithThinkingBudget(baseMaxTokens, model.maxTokens, headroom);
}

export function mapAnthropicToolChoice(choice?: ToolChoice): AnthropicOptions["toolChoice"] {
	if (!choice) return undefined;
	if (typeof choice === "string") {
		if (choice === "required") return "any";
		if (choice === "auto" || choice === "none" || choice === "any") return choice;
		return undefined;
	}
	if (choice.type === "tool") {
		return choice.name ? { type: "tool", name: choice.name } : undefined;
	}
	if (choice.type === "function") {
		const name = "function" in choice ? choice.function?.name : choice.name;
		return name ? { type: "tool", name } : undefined;
	}
	return undefined;
}

export function mapGoogleToolChoice(
	choice?: ToolChoice,
): GoogleGeminiCliOptions["toolChoice"] {
	if (!choice) return undefined;
	if (typeof choice === "string") {
		if (choice === "required") return "any";
		if (choice === "auto" || choice === "none" || choice === "any") return choice;
		return undefined;
	}
	// Named-tool routing on Google: emit an `ANY`-mode allow-list of one entry,
	// mirroring the Anthropic mapper that returns `{type: "tool", name}`.
	if (choice.type === "tool") {
		return choice.name ? { mode: "ANY", allowedFunctionNames: [choice.name] } : undefined;
	}
	if (choice.type === "function") {
		const name = "function" in choice ? choice.function?.name : choice.name;
		return name ? { mode: "ANY", allowedFunctionNames: [name] } : undefined;
	}
	return undefined;
}

function mapOpenAiToolChoice(choice?: ToolChoice): OpenAICompletionsOptions["toolChoice"] {
	if (!choice) return undefined;
	if (typeof choice === "string") {
		if (choice === "any") return "required";
		if (choice === "auto" || choice === "none" || choice === "required") return choice;
		return undefined;
	}
	if (choice.type === "tool") {
		return choice.name ? { type: "function", function: { name: choice.name } } : undefined;
	}
	if (choice.type === "function") {
		const name = "function" in choice ? choice.function?.name : choice.name;
		return name ? { type: "function", function: { name } } : undefined;
	}
	return undefined;
}

type ReasoningEffortMapCompat = {
	reasoningEffortMap?: Partial<Record<Effort, string>>;
};

function getCompatReasoningEffortMap<TApi extends Api>(
	model: Model<TApi>,
): Partial<Record<Effort, string>> | undefined {
	const compat = model.compat;
	if (compat === undefined || typeof compat !== "object" || !("reasoningEffortMap" in compat)) {
		return undefined;
	}
	return (compat as ReasoningEffortMapCompat).reasoningEffortMap;
}

function resolveSupportedMappedReasoningEffort<TApi extends Api>(
	model: Model<TApi>,
	reasoning: Effort,
): Effort | undefined {
	const mapped = getCompatReasoningEffortMap(model)?.[reasoning];
	if (!mapped) return undefined;
	const mappedEffort = mapped as Effort;
	return model.thinking?.efforts.includes(mappedEffort) ? mappedEffort : undefined;
}

function resolveOpenAiReasoningEffort<TApi extends Api>(
	model: Model<TApi>,
	options?: SimpleStreamOptions,
): Effort | undefined {
	const reasoning = options?.reasoning;
	if (!reasoning || !model.reasoning) return undefined;
	// Models that reason natively but expose no effort dial carry
	// `thinking: undefined` (baked at build time from
	// `compat.supportsReasoningEffort: false` on openai-responses*). The
	// wire-side omitReasoningEffort gate (stream.ts) is the actual strip; returning
	// undefined here avoids a redundant requireSupportedEffort throw that would
	// defeat the gate and surface a confusing "Compaction failed: Thinking effort
	// high is not supported by..." to the user.
	if (!model.thinking) return undefined;
	if (model.thinking.efforts.includes(reasoning)) return reasoning;
	const mappedReasoning = resolveSupportedMappedReasoningEffort(model, reasoning);
	if (mappedReasoning) return mappedReasoning;
	if (getCompatReasoningEffortMap(model)?.[reasoning] !== undefined) return reasoning;
	if (model.thinking.effortMap?.[reasoning] !== undefined) return reasoning;
	return requireSupportedEffort(model, reasoning);
}

const castApi = <TApi extends Api>(api: OptionsForApi<TApi>): OptionsForApi<Api> => api as OptionsForApi<Api>;

/**
 * Mandatory-reasoning endpoints (`thinking.requiresEffort`) reject disabled
 * or omitted thinking ("Reasoning is mandatory for this endpoint and cannot
 * be disabled") — clamp to the lowest supported effort instead.
 * `suppressWhenOff` models handle off provider-side via explicit wire
 * suppression. Collapsed pairs interplay: pair derivation strips member
 * flags (off routes to a bare SKU that CAN disable), while identity backfill
 * re-flags pairs whose logical id is itself mandatory (Gemini 3.x) — there
 * the clamp wins and the floored effort routes to the thinking SKU.
 */
function normalizeMandatoryReasoningOptions<TApi extends Api>(
	model: Model<TApi>,
	options?: SimpleStreamOptions,
): SimpleStreamOptions | undefined {
	if (
		!model.reasoning ||
		!model.thinking?.requiresEffort ||
		model.thinking.suppressWhenOff ||
		(options?.reasoning !== undefined && !options.disableReasoning && !options.forceReasoningOff)
	) {
		return options;
	}
	const floor = defaultSupportedEffort(model);
	if (floor === undefined) return options;
	return { ...options, reasoning: floor, disableReasoning: undefined, forceReasoningOff: undefined };
}

function mapOptionsForApi<TApi extends Api>(
	model: Model<TApi>,
	rawOptions?: SimpleStreamOptions,
	apiKey?: string,
): OptionsForApi<TApi> {
	const options = normalizeMandatoryReasoningOptions(model, rawOptions);
	const base = {
		temperature: options?.temperature,
		topP: options?.topP,
		topK: options?.topK,
		minP: options?.minP,
		presencePenalty: options?.presencePenalty,
		repetitionPenalty: options?.repetitionPenalty,
		stopSequences: options?.stopSequences,
		frequencyPenalty: options?.frequencyPenalty,
		maxTokens: options?.maxTokens ?? model.maxTokens ?? undefined,
		signal: options?.signal,
		maxHttpAttempts: options?.maxHttpAttempts,
		apiKey: apiKey ?? (typeof options?.apiKey === "string" ? options.apiKey : undefined),
		credentialId: options?.credentialId,
		oauthIdentity: options?.oauthIdentity,
		cacheRetention: options?.cacheRetention,
		headers: options?.headers,
		initiatorOverride: options?.initiatorOverride,
		maxRetryDelayMs: options?.maxRetryDelayMs,
		metadata: options?.metadata,
		loopGuard: options?.loopGuard,
		taskBudget: options?.taskBudget,
		sessionId: options?.sessionId,
		promptCacheKey: options?.promptCacheKey,
		streamFirstEventTimeoutMs: options?.streamFirstEventTimeoutMs,
		streamIdleTimeoutMs: options?.streamIdleTimeoutMs,
		codexSseMaxAttempts: options?.codexSseMaxAttempts,
		providerSessionState: options?.providerSessionState,
		parentSessionId: options?.parentSessionId,
		statefulResponses: options?.statefulResponses,
		minimizeEffort: options?.minimizeEffort,
		liveSteering: options?.liveSteering,
		maxInFlightRequests: options?.maxInFlightRequests,
		beforeDispatch: options?.beforeDispatch,
		onPayload: options?.onPayload,
		onResponse: options?.onResponse,
		onSseEvent: options?.onSseEvent,
		execHandlers: options?.execHandlers,
		fetch: options?.fetch,
		fallbacks: options?.fallbacks,
		acceptEmptyResponse: options?.acceptEmptyResponse,
		anthropicPrefixMismatchBehavior: options?.anthropicPrefixMismatchBehavior,
		omitDemotedReasoning: options?.omitDemotedReasoning,
		anthropicCompaction: options?.anthropicCompaction,
		anthropicSlowMode: options?.anthropicSlowMode,
		userProfileId: options?.userProfileId,
		prewarm: options?.prewarm,
	};

	switch (model.api) {
		case "anthropic-messages": {
			// Explicitly disable thinking when reasoning is not specified, the caller
			// disabled it, an external scratchpad replaces it, or the model doesn't
			// support it. These SimpleStreamOptions flags never reach AnthropicOptions
			// on their own, so fold them into thinkingEnabled here (mandatory-reasoning
			// models already clamp them away in normalizeMandatoryReasoningOptions).
			const reasoning = options?.reasoning;
			if (!reasoning || !model.reasoning || options?.disableReasoning || options?.forceReasoningOff) {
				return castApi<"anthropic-messages">({
					...base,
					requestModelId: resolveWireModelId(model, undefined),
					thinkingEnabled: false,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay: options?.hideThinkingSummary ? "omitted" : undefined,
					serviceTier: options?.serviceTier,
				});
			}

			let thinkingBudget = options.thinkingBudgets?.[reasoning] ?? ANTHROPIC_THINKING[reasoning];
			if (thinkingBudget <= 0) {
				return castApi<"anthropic-messages">({
					...base,
					requestModelId: resolveWireModelId(model, undefined),
					thinkingEnabled: false,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay: options?.hideThinkingSummary ? "omitted" : undefined,
					serviceTier: options?.serviceTier,
				});
			}

			const thinkingMode = model.thinking?.mode;
			const effort =
				thinkingMode === "anthropic-adaptive" || thinkingMode === "anthropic-budget-effort"
					? mapEffortToAnthropicAdaptiveEffort(model, reasoning)
					: undefined;

			// A caller's maxTokens is the output it asked for, but thinking spends the
			// same max_tokens: adaptive thinking can use all of it and leave no answer.
			// Give thinking its budget on top, as the budget-only path below does. An
			// uncapped request keeps the provider default.
			const maxTokensWithThinking =
				base.maxTokens === undefined
					? undefined
					: maxTokensWithThinkingBudget(base.maxTokens, model.maxTokens, thinkingBudget);

			// For Opus 4.6+ and Sonnet 4.6+: use adaptive thinking with effort level
			// For older models: use budget-based thinking
			if (thinkingMode === "anthropic-adaptive") {
				return castApi<"anthropic-messages">({
					...base,
					maxTokens: maxTokensWithThinking,
					requestModelId: resolveWireModelId(model, reasoning),
					thinkingEnabled: true,
					effort,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay: options?.hideThinkingSummary ? "omitted" : undefined,
					serviceTier: options?.serviceTier,
				});
			}

			if (ANTHROPIC_USE_INTERLEAVED_THINKING) {
				if (
					model.maxTokens !== null &&
					model.maxTokens !== undefined &&
					model.maxTokens < thinkingBudget + OUTPUT_FALLBACK_BUFFER
				) {
					thinkingBudget = model.maxTokens - OUTPUT_FALLBACK_BUFFER;
				}
				if (thinkingBudget >= ANTHROPIC_THINKING.minimal) {
					return castApi<"anthropic-messages">({
						...base,
						maxTokens: maxTokensWithThinking,
						requestModelId: resolveWireModelId(model, reasoning),
						thinkingEnabled: true,
						thinkingBudgetTokens: thinkingBudget,
						effort,
						toolChoice: mapAnthropicToolChoice(options?.toolChoice),
						thinkingDisplay: options?.hideThinkingSummary ? "omitted" : undefined,
						serviceTier: options?.serviceTier,
					});
				}
			}

			// Caller's maxTokens is desired output, so add thinking budget on top. With no caller/model cap, use a finite total fallback.
			const maxTokens = maxTokensWithThinkingBudget(base.maxTokens, model.maxTokens, thinkingBudget);

			// Keep the provider's output buffer after thinking, reducing the
			// budget before its wire-level clamp could fall below the API minimum.
			if (maxTokens < thinkingBudget + OUTPUT_FALLBACK_BUFFER) {
				thinkingBudget = maxTokens - OUTPUT_FALLBACK_BUFFER;
			}

			// If thinking budget is too low, disable thinking
			if (thinkingBudget < ANTHROPIC_THINKING.minimal) {
				return castApi<"anthropic-messages">({
					...base,
					requestModelId: resolveWireModelId(model, undefined),
					thinkingEnabled: false,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay: options?.hideThinkingSummary ? "omitted" : undefined,
					serviceTier: options?.serviceTier,
				});
			} else {
				return castApi<"anthropic-messages">({
					...base,
					maxTokens,
					requestModelId: resolveWireModelId(model, reasoning),
					thinkingEnabled: true,
					thinkingBudgetTokens: thinkingBudget,
					effort,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay: options?.hideThinkingSummary ? "omitted" : undefined,
					serviceTier: options?.serviceTier,
				});
			}
		}

		case "openai-completions":
			return castApi<"openai-completions">({
				...base,
				reasoning: resolveOpenAiReasoningEffort(model, options),
				// `OpenAICompletionsOptions` carries no forceReasoningOff; fold it.
				disableReasoning: options?.disableReasoning || options?.forceReasoningOff,
				toolChoice: mapOpenAiToolChoice(options?.toolChoice),
				serviceTier: options?.serviceTier,
				maxTokensExplicit: rawOptions?.maxTokens !== undefined,
				promptCache: options?.promptCache,
			});

		case "openai-codex-responses":
			return castApi<"openai-codex-responses">({
				...base,
				reasoning: resolveOpenAiReasoningEffort(model, options),
				toolChoice: mapOpenAiToolChoice(options?.toolChoice),
				serviceTier: options?.serviceTier,
				preferWebsockets: options?.preferWebsockets,
				codexCompaction: options?.codexCompaction,
				codexAccessPrograms: options?.codexAccessPrograms,
				reasoningSummary: options?.hideThinkingSummary ? null : undefined,
				textVerbosity: options?.textVerbosity,
				disableReasoning: options?.disableReasoning,
				forceReasoningOff: options?.forceReasoningOff,
			});

		case "google-gemini-cli": {
			const reasoning = options?.reasoning;
			const toolChoice = mapGoogleToolChoice(options?.toolChoice);
			if (reasoning && model.reasoning && !options?.disableReasoning && !options?.forceReasoningOff) {
				const effort = requireSupportedEffort(model, reasoning);

				// Gemini 3+ models use thinkingLevel instead of thinkingBudget
				if (model.thinking?.mode === "google-level") {
					return castApi<"google-gemini-cli">({
						...base,
						// Caller's maxTokens is desired output; Gemini counts thinking against the cap.
						maxTokens: googleMaxOutputTokens(
							base.maxTokens,
							model,
							googleThinkingHeadroom(model, effort, options.thinkingBudgets),
						),
						requestModelId: resolveWireModelId(model, effort),
						thinking: {
							enabled: true,
							level: mapEffortToGoogleThinkingLevel(effort, model),
						},
						hideThinkingSummary: options?.hideThinkingSummary,
						toolChoice,
					});
				}

				let thinkingBudget =
					options.thinkingBudgets?.[effort] ??
					model.thinking?.effortBudgets?.[effort] ??
					GOOGLE_THINKING_BUDGETS[effort];

				// Caller's maxTokens is desired output, so add thinking budget on top. With no caller/model cap, use a finite total fallback.
				const maxTokens = maxTokensWithThinkingBudget(base.maxTokens, model.maxTokens, thinkingBudget);

				// If not enough room for thinking + output, reduce thinking budget
				if (maxTokens <= thinkingBudget) {
					thinkingBudget = Math.max(0, maxTokens - MIN_OUTPUT_TOKENS);
				}

				if (thinkingBudget > 0) {
					return castApi<"google-gemini-cli">({
						...base,
						maxTokens,
						requestModelId: resolveWireModelId(model, effort),
						thinking: { enabled: true, budgetTokens: thinkingBudget },
						hideThinkingSummary: options?.hideThinkingSummary,
						toolChoice,
					});
				}
				// Budget clamped to zero — fall through to the thinking-off path.
			}

			const thinking: GoogleGeminiCliOptions["thinking"] = { enabled: false };
			if (model.reasoning && model.thinking?.suppressWhenOff) {
				// CCA re-applies the per-id baked server default when the config
				// is omitted; suppression must be explicit on the wire.
				thinking.suppress = model.thinking.mode === "google-level" ? { level: "MINIMAL" } : { budget: 0 };
			}
			return castApi<"google-gemini-cli">({
				...base,
				requestModelId: resolveWireModelId(model, undefined),
				thinking,
				toolChoice,
			});
		}

		default:
			throw new AIError.ConfigurationError(`Unhandled API in mapOptionsForApi: ${model.api}`);
	}
}
