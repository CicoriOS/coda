/**
 * Wire protocols of the main-thread auth objects a subagent worker reaches by
 * reference: `AuthStorage` (every namespace method as `"<namespace>.<method>"`),
 * `ModelRegistry` (the worker mirror's subscription to main's runtime state,
 * plus credential invalidation and policy changes).
 * A worker's synchronous baseUrlResolver crosses as a {@link BaseUrlTable}.
 */
import type {
	Api,
	ApiKeyResolver,
	AssistantMessage,
	AssistantMessageEvent,
	AuthApiKeyOptions,
	AuthCredential,
	AuthCredentialSnapshotEntry,
	AuthPeekOptions,
	AuthSource,
	AuthStorage,
	Context,
	ClientUsageReport,
	ClientUsageSummary,
	CredentialDisabledEvent,
	DisabledCredentialSummary,
	InvalidateCredentialMatchingOptions,
	MarkServiceTierUnavailableOptions,
	MarkUsageLimitOptions,
	Model,
	ModelUsageHealth,
	ModelUsageHealthOptions,
	OAuthAccess,
	OAuthAccountIdentity,
	OAuthCredential,
	OAuthLoginController,
	OAuthLoginIdentity,
	OAuthProviderId,
	OAuthRefreshByIdOptions,
	ObservedUsageInput,
	Provider,
	ResolvedApiKey,
	ServiceTier,
	StoredAuthCredential,
	StoredCredentialBlock,
	UsageHistoryEntry,
	UsageHistoryQuery,
	UsageLimitMarkResult,
	UsageProvider,
	UsageReport,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import type {
	ImageGenerationOptions,
	ImageGenerationRequest,
	ImageGenerationResult,
} from "@oh-my-pi/pi-ai/images/types";
import type {
	ModelRegistryMirrorBatch,
	ModelRegistryMirrorChange,
	ModelRegistryMirrorInputs,
	ProviderConfigInput,
} from "../../config/model-registry";
import type { RpcMethod } from "../rpc";

/** Exported-class kind of `AuthStorage`. */
export const AUTH_STORAGE_KIND = "auth-storage";
/** Exported-class kind of `ModelRegistry`. */
export const MODEL_REGISTRY_KIND = "model-registry";

/** Provider → base URL: a worker's sync `baseUrlResolver`, evaluated before the call. Absent = resolver returned undefined. */
export type BaseUrlTable = Record<string, string>;

/**
 * One provider’s answers to `keys.source` (absent = no auth),
 * `keys.keyless` and `credentials.hasOAuth`.
 */
export interface ProviderAuthAvailability {
	readonly source?: AuthSource;
	readonly keyless: boolean;
	/** Without a stored OAuth credential no session has an OAuth account (`oauth.identity`, `usage.ingestHeaders`). */
	readonly oauth: boolean;
}

/** Provider → {@link ProviderAuthAvailability}, for every provider main reports at once. */
export type AuthAvailabilityTable = Record<string, ProviderAuthAvailability>;

/** `usage.reports` options on the wire. */
export interface WireUsageReportsOptions {
	provider?: Provider;
	baseUrls?: BaseUrlTable;
	signal?: AbortSignal;
}

/** Every `AuthStorage` call a worker forwards to the main thread's instance. */
export type AuthStorageProtocol = {
	"credentials.generation": RpcMethod<[], number>;
	/** Returns a sync unsubscribe (`rpcSync`). */
	"credentials.onGeneration": RpcMethod<[listener: (generation: number) => void], () => void>;
	/** Returns a sync unsubscribe (`rpcSync`). */
	"credentials.onDisabled": RpcMethod<
		[listener: (event: CredentialDisabledEvent) => void | Promise<void>],
		() => void
	>;
	"credentials.reload": RpcMethod<[], void>;
	"credentials.poll": RpcMethod<[], boolean>;
	"credentials.revalidate": RpcMethod<[], void>;
	"credentials.get": RpcMethod<[provider: string], AuthCredential | undefined>;
	"credentials.list": RpcMethod<[provider?: string], StoredAuthCredential[]>;
	"credentials.has": RpcMethod<[provider: string], boolean>;
	"credentials.hasOAuth": RpcMethod<[provider: string], boolean>;
	"credentials.hasSubscription": RpcMethod<[provider: string], boolean>;
	"credentials.getOAuth": RpcMethod<[provider: string], OAuthCredential | undefined>;
	"credentials.set": RpcMethod<[provider: string, credential: AuthCredential], void>;
	"credentials.remove": RpcMethod<[provider: string], void>;
	"credentials.disable": RpcMethod<[id: number, disabledCause: string], boolean>;
	"credentials.listDisabled": RpcMethod<[provider?: string, signal?: AbortSignal], DisabledCredentialSummary[]>;

	"keys.get": RpcMethod<[provider: string, sessionId?: string, options?: AuthApiKeyOptions], string | undefined>;
	"keys.getWithCredential": RpcMethod<
		[provider: string, sessionId?: string, options?: AuthApiKeyOptions],
		ResolvedApiKey | undefined
	>;
	"keys.peek": RpcMethod<[provider: string, options?: AuthPeekOptions], string | undefined>;
	/**
	 * `keys.source` and `keys.keyless` of requested providers and those with stored credentials.
	 */
	"keys.availability": RpcMethod<[providers: readonly string[]], AuthAvailabilityTable>;
	/** {@link ProviderAuthAvailability} of one provider the cached table lacks. */
	"keys.availabilityOf": RpcMethod<[provider: string], ProviderAuthAvailability>;
	"keys.describe": RpcMethod<[provider: string, sessionId?: string], string | undefined>;
	"keys.setRuntime": RpcMethod<[provider: string, apiKey: string], void>;
	"keys.removeRuntime": RpcMethod<[provider: string], void>;
	"keys.setConfig": RpcMethod<[provider: string, apiKeyConfig: string, options?: { fallback?: boolean }], void>;
	"keys.removeConfig": RpcMethod<[provider: string], void>;
	"keys.clearConfig": RpcMethod<[], void>;
	"keys.setResolver": RpcMethod<[resolver: (config: string) => Promise<string | undefined>], void>;
	"keys.resolver": RpcMethod<
		[provider: string, options?: { sessionId?: string; baseUrl?: string; modelId?: string }],
		ApiKeyResolver
	>;

	"oauth.login": RpcMethod<[provider: OAuthProviderId, ctrl: OAuthLoginController], OAuthLoginIdentity | undefined>;
	"oauth.access": RpcMethod<
		[provider: string, sessionId?: string, options?: AuthApiKeyOptions],
		OAuthAccess | undefined
	>;
	"oauth.identity": RpcMethod<[provider: string, sessionId?: string], OAuthAccountIdentity | undefined>;
	"oauth.refresh": RpcMethod<
		[id: number, signal?: AbortSignal, options?: OAuthRefreshByIdOptions],
		AuthCredentialSnapshotEntry
	>;

	"usage.reports": RpcMethod<[options?: WireUsageReportsOptions], UsageReport[] | null>;
	"usage.ingestHeaders": RpcMethod<
		[
			provider: Provider,
			headers: Record<string, string>,
			options?: { sessionId?: string; baseUrl?: string; responseStatus?: number },
		],
		boolean
	>;
	"usage.invalidate": RpcMethod<[provider?: string, signal?: AbortSignal], void>;
	"usage.history": RpcMethod<[query?: UsageHistoryQuery], UsageHistoryEntry[]>;
	"usage.observe": RpcMethod<[entry: ObservedUsageInput], void>;
	"usage.recordClient": RpcMethod<[report: ClientUsageReport], boolean>;
	"usage.clientSummary": RpcMethod<[sinceMs: number], ClientUsageSummary>;
	/** Sync hooks of the returned provider are `rpcSync` wrappers. */
	"usage.providerFor": RpcMethod<[provider: Provider], UsageProvider | undefined>;
	"usage.reportingModelIds": RpcMethod<
		[provider: Provider, modelIds: readonly string[], reports: readonly UsageReport[]],
		string[]
	>;
	"usage.setProvider": RpcMethod<[provider: Provider, usageProvider: UsageProvider, apiKey?: string], void>;
	"usage.removeProvider": RpcMethod<[provider: Provider], void>;
	"usage.replaceConfiguredProviders": RpcMethod<[providers: [Provider, UsageProvider][]], void>;

	"health.model": RpcMethod<[provider: Provider, options: ModelUsageHealthOptions], ModelUsageHealth>;

	"limits.markReached": RpcMethod<
		[provider: string, sessionId: string | undefined, options?: MarkUsageLimitOptions],
		UsageLimitMarkResult
	>;
	"limits.markServiceTierUnavailable": RpcMethod<
		[provider: string, options: MarkServiceTierUnavailableOptions],
		boolean
	>;
	"limits.rearmServiceTier": RpcMethod<[provider: string, serviceTier: ServiceTier, modelId: string], void>;
	"limits.invalidateMatching": RpcMethod<
		[provider: string, apiKey: string, options?: InvalidateCredentialMatchingOptions],
		boolean
	>;


	"blocks.list": RpcMethod<[credentialIds: readonly number[]], StoredCredentialBlock[]>;
	"blocks.upsert": RpcMethod<[block: StoredCredentialBlock], void>;
	"blocks.delete": RpcMethod<[credentialId: number, providerKey: string, blockScope: string], void>;
	"blocks.deleteAll": RpcMethod<[credentialId: number], void>;
};

/**
 * A provider's `streamSimple` run on the main thread: it iterates the real
 * stream, hands each event to the worker's `sink` in order, and resolves the
 * stream's final message (undefined when it ended without one). It rejects
 * with the error the stream threw.
 */
export type MainStreamSimple = (
	model: Model<Api>,
	context: Context,
	options: WireStreamOptions | undefined,
	sink: (event: AssistantMessageEvent) => void,
) => Promise<AssistantMessage | undefined>;

/**
 * `ProviderConfigInput` on the wire. `streamSimple` stays on main behind
 * {@link streamOnMain}; `usage` stays on main (main's `AuthStorage` already
 * serves it); OAuth `getApiKey` uses `rpcSync`.
 */
export interface WireProviderConfig extends Omit<
	ProviderConfigInput,
	"streamSimple" | "stream" | "generateImage" | "usage"
> {
	streamOnMain?: MainStreamSimple;
	/** The provider `stream` hook, run on main like {@link streamOnMain}. */
	streamHookOnMain?: MainStreamSimple;
	/** The provider `generateImage` hook, run on main with the worker's `fetch` bridged. */
	generateImageOnMain?: MainGenerateImage;
}

/** Image options as a main-side `generateImage` hook receives them; `fetch` crosses as {@link WorkerFetch}. */
export interface WireImageOptions extends Omit<ImageGenerationOptions, "fetch"> {
	fetchOnWorker?: WorkerFetch;
}

/** A provider `generateImage` hook run on main for a worker. */
export type MainGenerateImage = (
	model: Model<Api>,
	request: ImageGenerationRequest,
	options: WireImageOptions,
) => Promise<ImageGenerationResult>;

/**
 * A worker's stream options as a main-side `streamSimple` receives them.
 * `fetch` crosses as {@link WorkerFetch} (main rebuilds a fetch over it).
 */
export interface WireStreamOptions extends Omit<SimpleStreamOptions, "fetch"> {
	fetchOnWorker?: WorkerFetch;
}

/** A request a main-side provider sends through the worker's `fetch`. */
export interface WireFetchRequest {
	url: string;
	method: string;
	headers: [string, string][];
	body?: Uint8Array;
	redirect: Request["redirect"];
	signal?: AbortSignal;
}

/** The worker response body, one chunk per `read` (undefined once done). */
export interface WireFetchBody {
	read(): Promise<Uint8Array | undefined>;
	cancel(reason?: unknown): Promise<void>;
}

/** A worker `fetch` response as main rebuilds it. */
export interface WireFetchResponse {
	status: number;
	statusText: string;
	headers: [string, string][];
	url: string;
	redirected: boolean;
	body?: WireFetchBody;
}

/** The worker's `fetch`, run for main: resolves the response head; the body streams on demand. */
export type WorkerFetch = (request: WireFetchRequest) => Promise<WireFetchResponse>;

/** A `ModelRegistryMirrorChange` on the wire. */
export type WireMirrorChange =
	| Exclude<ModelRegistryMirrorChange, { kind: "register" }>
	| (Omit<Extract<ModelRegistryMirrorChange, { kind: "register" }>, "config"> & {
			readonly config: WireProviderConfig;
	  });

/** A `ModelRegistryMirrorBatch` on the wire. */
export interface WireMirrorBatch extends Omit<ModelRegistryMirrorBatch, "changes"> {
	readonly changes: readonly WireMirrorChange[];
}

/** What a worker needs to build its mirror of a main-thread `ModelRegistry`. */
export interface ModelRegistryMirrorWire extends ModelRegistryMirrorInputs {
	readonly authStorage: AuthStorage;
	/** Main's runtime state at subscription; later batches go to the subscribed listener. */
	readonly snapshot: WireMirrorBatch;
}

/** Calls a worker's mirror registry makes on the main thread's `ModelRegistry`. */
export type ModelRegistryProtocol = {
	/** Sync: subscribe `listener` to main's change batches (until the worker exits) and return the mirror's inputs. */
	mirror: RpcMethod<[listener: (batch: WireMirrorBatch) => void], ModelRegistryMirrorWire>;
	invalidateCommandConfigs: RpcMethod<[provider?: string], void>;
	reapplyModelPolicies: RpcMethod<[], void>;
};
