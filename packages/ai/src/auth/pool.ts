import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { logger } from "@oh-my-pi/pi-utils";
import { serializeCredential } from "./sqlite-credential-store";
import type { BlockStoreHealth } from "./blocks";
import type { AuthCredentialStore } from "./store";
import { REMOTE_REFRESH_SENTINEL } from "./types";
import type {
	AuthCredential,
	CredentialDisabledEvent,
	CredentialsApi,
	DisabledCredentialSummary,
	OAuthCredential,
	SnapshotCredential,
	StoredAuthCredential,
} from "./types";
import type { UsageCredential } from "../usage";

const OAUTH_BEARER_FINGERPRINT_HISTORY_LIMIT = 8;
const MAX_PENDING_DISABLED_EVENTS = 32;

/** SHA-256 bearer fingerprint, so superseded OAuth token bytes never enter the identity cache. */
function fingerprintOAuthBearer(bearer: string): string {
	return Bun.SHA256.hash(bearer, "base64url");
}
/**
 * Strip broker-invisible secrets before a credential crosses the wire: the
 * refresh token becomes the sentinel and the Kiro OIDC client secret is
 * dropped. Used for refresh replies.
 */
export function redactCredentialForWire(credential: AuthCredential): SnapshotCredential {
	if (credential.type === "api_key") return credential;
	const { kiroClientSecret: _kiroClientSecret, ...withoutSecrets } = credential;
	return { ...withoutSecrets, refresh: REMOTE_REFRESH_SENTINEL };
}

/** One stored credential row as cached in memory. */
export type StoredCredential = { id: number; credential: AuthCredential };

/** {@link CredentialDisabledEvent} for a torn-down row, carrying the account identity it was signed in as. */
export function credentialDisabledEvent(
	provider: string,
	row: StoredCredential,
	disabledCause: string,
): CredentialDisabledEvent {
	const event: CredentialDisabledEvent = { provider, disabledCause, credentialId: row.id };
	const { credential } = row;
	if (credential.type === "oauth") {
		if (credential.email) event.email = credential.email;
		if (credential.accountId) event.accountId = credential.accountId;
		if (credential.orgId) event.orgId = credential.orgId;
		if (credential.orgName) event.orgName = credential.orgName;
	}
	return event;
}

/** Credential equality used for snapshot change detection. */
export function authCredentialEquals(left: AuthCredential, right: AuthCredential): boolean {
	if (left.type !== right.type) return false;
	if (left.type === "api_key") {
		return right.type === "api_key" && left.key === right.key;
	}
	if (right.type !== "oauth") return false;
	return (
		left.access === right.access &&
		left.refresh === right.refresh &&
		left.expires === right.expires &&
		left.accountId === right.accountId &&
		left.email === right.email &&
		left.projectId === right.projectId &&
		left.enterpriseUrl === right.enterpriseUrl
	);
}

/** Dependencies for corruption handling and assignment reset. */
export interface CredentialPoolOptions {
	blockHealth: BlockStoreHealth;
	/** Called whenever a provider's credential set changed locally. */
	onReset: (provider: string) => void;
}

/** In-memory credential snapshot over an AuthCredentialStore: CRUD, change detection, events. */
export class CredentialPool implements CredentialsApi {
	#data = new Map<string, StoredCredential>();
	/** Recent bearer fingerprints resolved for each durable OAuth row; used only for delayed usage-limit attribution. */
	#oauthBearerFingerprints = new Map<string, string[]>();
	#credentialDisabledListeners: Set<(event: CredentialDisabledEvent) => void | Promise<void>> = new Set();
	/**
	 * Buffer for credential_disabled events fired while no listener is subscribed.
	 * Drained (in insertion order) to the first listener that triggers the empty→non-empty
	 * transition via {@link CredentialPool.onDisabled}. Bounded at
	 * {@link MAX_PENDING_DISABLED_EVENTS}; oldest entries are dropped to keep memory predictable
	 * if a long-lived AuthStorage somehow accumulates a backlog (provider count is naturally small,
	 * but a process that runs without subscribers for a long time shouldn't grow this unboundedly).
	 */
	#pendingDisabledEvents: CredentialDisabledEvent[] = [];
	#generation = 1;
	#generationListeners: Set<(generation: number) => void> = new Set();
	#closed = false;

	#store: AuthCredentialStore;
	#options: CredentialPoolOptions;

	constructor(store: AuthCredentialStore, options: CredentialPoolOptions) {
		this.#store = store;
		this.#options = options;
	}

	get closed(): boolean {
		return this.#closed;
	}

	/** Snapshot generation; refilters first so a pause change shows as a new generation. */
	get generation(): number {
		return this.#generation;
	}

	providers(): IterableIterator<string> {
		return this.#data.keys();
	}

	/** Clear usage attribution after a local login change. */
	reset(provider: string): void {
		this.#options.onReset(provider);
	}

	reloadProvider(provider: string): StoredAuthCredential | undefined {
		const row = this.#store.listAuthCredentials(provider)[0];
		this.replace(provider, row);
		return row;
	}

	/**
	 * Close the underlying credential store.
	 *
	 * After calling this, the instance must not be reused.
	 */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#store.close();
	}

	/**
	 * Reload state after another process commits to the backing store, then
	 * notify snapshot consumers even when only credential blocks changed.
	 */
	async poll(): Promise<boolean> {
		const pollExternalChanges = this.#store.pollExternalChanges?.bind(this.#store);
		if (!pollExternalChanges?.()) return false;
		const previousGeneration = this.#generation;
		await this.reload();
		if (this.#generation === previousGeneration) this.bump("external-store");
		return true;
	}

	/**
	 * Adopt credentials another process committed before selecting or rotating.
	 *
	 * The store is shared across every omp process, but the pool is an
	 * in-process cache refreshed only by this process's own writes. Without
	 * this a long-running session ranks a stale pool for its whole lifetime:
	 * `omp auth` in another terminal is invisible, rotation reports no usable
	 * sibling while a freshly added account sits unblocked in SQLite, and the
	 * turn degrades to the fallback chain. The auth-broker path already polls;
	 * direct-store sessions had no equivalent.
	 *
	 * A poll is two cheap reads (`PRAGMA data_version` plus the auth revision)
	 * and re-lists credentials only when another connection committed, so it
	 * runs on every resolution rather than on a timer that would make recovery
	 * depend on wall-clock spacing. It sits on the paths that read the pool —
	 * OAuth selection, and the two public usage-limit entry points — and is
	 * idempotent, so a rotation reached through `markUsageLimitReached` costs
	 * one extra `data_version` read and no second reload.
	 */
	async adoptExternalChanges(): Promise<void> {
		if (this.#closed || this.#store.pollExternalChanges === undefined) return;
		try {
			await this.poll();
		} catch (error) {
			// A failed poll must not fail credential resolution: the in-memory
			// pool is still serviceable, just possibly stale.
			logger.debug("External credential poll failed", { error: String(error) });
		}
	}

	/**
	 * Take over the subscribers, buffered disable events, and generation counter of
	 * the pool this one replaces (store swap). Listener sets are shared, so
	 * unsubscribe functions handed out by `previous` keep working.
	 */
	adoptSubscribers(previous: CredentialPool): void {
		this.#credentialDisabledListeners = previous.#credentialDisabledListeners;
		this.#generationListeners = previous.#generationListeners;
		this.#pendingDisabledEvents = previous.#pendingDisabledEvents;
		previous.#pendingDisabledEvents = [];
		this.#generation = previous.#generation;
	}

	onGeneration(listener: (generation: number) => void): () => void {
		this.#generationListeners.add(listener);
		return () => {
			this.#generationListeners.delete(listener);
		};
	}

	bump(reason: string): void {
		this.#generation += 1;
		this.#store.acknowledgeLocalChanges?.();
		for (const listener of Array.from(this.#generationListeners)) {
			try {
				listener(this.#generation);
			} catch (error) {
				logger.debug("AuthStorage generation listener failed", {
					reason,
					error: String(error),
				});
			}
		}
	}

	/**
	 * Subscribe to {@link CredentialDisabledEvent}s. Multiple subscribers are supported and
	 * each fires for every disable event; subscribers are invoked in registration order with
	 * exceptions and async rejections isolated per-listener so a misbehaving subscriber
	 * cannot break the disable path or starve the rest of the chain.
	 *
	 * If `credential_disabled` events were emitted while no listener was subscribed, they are
	 * replayed (in insertion order) to the listener that triggers the empty→non-empty
	 * transition. The drain is one-shot — listeners that subscribe after that no longer see
	 * past events.
	 *
	 * Returns an unsubscribe function. The function is idempotent: calling it more than once
	 * is a no-op. After every subscriber has unsubscribed, subsequent disable events buffer
	 * again until the next subscribe.
	 *
	 * @param listener Callback invoked with each disable event. May be sync or async.
	 * @returns A function that removes this listener from the subscriber set.
	 */
	onDisabled(listener: (event: CredentialDisabledEvent) => void | Promise<void>): () => void {
		const wasEmpty = this.#credentialDisabledListeners.size === 0;
		this.#credentialDisabledListeners.add(listener);
		if (wasEmpty && this.#pendingDisabledEvents.length > 0) {
			const drained = this.#pendingDisabledEvents;
			this.#pendingDisabledEvents = [];
			for (const event of drained) {
				this.#invokeListener(listener, event);
			}
		}
		return () => {
			this.#credentialDisabledListeners.delete(listener);
		};
	}

	/**
	 * Reload credentials from storage.
	 */
	async reload(): Promise<void> {
		let records: StoredAuthCredential[];
		try {
			records = this.#store.listAuthCredentials();
		} catch (err) {
			// Latch + surface repair guidance on corruption, but still fail the
			// reload: silently continuing with zero credentials would log the
			// user out of every provider without explanation.
			this.#options.blockHealth.handle(err);
			throw err;
		}
		const removedProviders = new Set(this.#data.keys());
		const loaded = new Set<string>();
		for (const record of records) {
			if (loaded.has(record.provider)) continue;
			loaded.add(record.provider);
			this.replace(record.provider, record);
			removedProviders.delete(record.provider);
		}
		for (const provider of removedProviders) {
			this.replace(provider, undefined);
		}
	}

	/** Recheck the durable id after asynchronous work so a new login never inherits a stale result. */
	entry(provider: string, id?: number): StoredCredential | undefined {
		const row = this.#data.get(provider);
		return id === undefined || row?.id === id ? row : undefined;
	}

	replace(provider: string, row: StoredCredential | undefined): void {
		const current = this.#data.get(provider);
		if (current === row || (row && current?.id === row.id && authCredentialEquals(current.credential, row.credential))) return;
		if (current?.id !== row?.id || row?.credential.type !== "oauth") this.#oauthBearerFingerprints.delete(provider);
		if (row) this.#data.set(provider, row);
		else this.#data.delete(provider);
		this.bump("credentials");
	}

	noteBearer(provider: string, bearer: string): void {
		const fingerprint = fingerprintOAuthBearer(bearer);
		let history = this.#oauthBearerFingerprints.get(provider);
		if (!history) this.#oauthBearerFingerprints.set(provider, (history = []));
		const previous = history.indexOf(fingerprint);
		if (previous !== -1) history.splice(previous, 1);
		history.push(fingerprint);
		if (history.length > OAUTH_BEARER_FINGERPRINT_HISTORY_LIMIT) history.shift();
	}

	idForBearer(provider: string, bearer: string): number | undefined {
		return this.#oauthBearerFingerprints.get(provider)?.includes(fingerprintOAuthBearer(bearer))
			? this.#data.get(provider)?.id
			: undefined;
	}

	/**
	 * CAS-style disable used when OAuth refresh definitively fails: only disables
	 * persisted `data` still matches the credential we attempted to refresh.
	 * Returns `false` when a peer rotated the row between our pre-check and the
	 * disable, so the caller can reload and retry instead of clobbering the
	 * freshly-rotated credential.
	 */
	disableIfMatches(provider: string, id: number, expectedCredential: AuthCredential, disabledCause: string): boolean {
		const target = this.entry(provider, id);
		if (!target) return false;
		const serialized = serializeCredential(expectedCredential);
		if (!serialized) return false;
		const disabled = this.#store.tryDisableAuthCredentialIfMatches(target.id, serialized.data, disabledCause);
		if (!disabled) return false;
		this.replace(provider, undefined);
		this.reset(provider);
		this.emitDisabled(credentialDisabledEvent(provider, target, disabledCause));
		return true;
	}

	/**
	 * Persist a refreshed credential by id only while the row still matches this
	 * process's snapshot. A peer rotation wins the CAS and is reloaded instead of
	 * being overwritten after this process releases its refresh lease. An
	 * unchanged credential still runs the CAS check (stores skip rewriting
	 * identical bytes), so peer rotations are detected without churning the row.
	 *
	 * Returns false if this login is no longer active.
	 */
	replaceById(provider: string, id: number, credential: AuthCredential): boolean {
		const entry = this.entry(provider, id);
		if (!entry) return false;
		const expected = serializeCredential(entry.credential);
		if (
			expected &&
			this.#store.tryUpdateAuthCredentialIfMatches &&
			!this.#store.tryUpdateAuthCredentialIfMatches(id, expected.data, credential)
		) {
			return this.reloadProvider(provider)?.id === id;
		}
		if (!expected || !this.#store.tryUpdateAuthCredentialIfMatches) {
			if (serializeCredential(credential)?.data !== expected?.data) {
				this.#store.updateAuthCredential(id, credential);
			}
		}
		this.replace(provider, { id, credential });
		return true;
	}

	emitDisabled(event: CredentialDisabledEvent): void {
		// Every automatic disable leaves a log line, with or without subscribers: the event
		// alone left nothing on disk once a session had moved on to a sibling account.
		logger.warn("Auth credential disabled", { ...event });
		if (this.#credentialDisabledListeners.size === 0) {
			// No subscribers — buffer for later replay. Cap the backlog so a process that runs
			// without subscribers for a long time can't grow memory unboundedly; drop oldest
			// under pressure.
			if (this.#pendingDisabledEvents.length >= MAX_PENDING_DISABLED_EVENTS) {
				this.#pendingDisabledEvents.shift();
			}
			this.#pendingDisabledEvents.push(event);
			return;
		}
		// Snapshot before iteration so a listener that subscribes/unsubscribes during fan-out
		// can't observe a partially-mutated set or receive an event it just registered for.
		const listeners = [...this.#credentialDisabledListeners];
		for (const listener of listeners) {
			this.#invokeListener(listener, event);
		}
	}

	#invokeListener(
		listener: (event: CredentialDisabledEvent) => void | Promise<void>,
		event: CredentialDisabledEvent,
	): void {
		const logListenerError = (error: unknown): void => {
			logger.warn("onCredentialDisabled listener threw", {
				provider: event.provider,
				error: String(error),
			});
		};
		try {
			const result = listener(event);
			if (result && typeof (result as PromiseLike<void>).then === "function") {
				(result as Promise<void>).catch(logListenerError);
			}
		} catch (error) {
			logListenerError(error);
		}
	}

	get(provider: string): AuthCredential | undefined {
		return this.#data.get(provider)?.credential;
	}

	/**
	 * Set credential for a provider.
	 */
	async set(provider: string, credential: AuthCredential): Promise<void> {
		const stored = await this.#store.upsertAuthCredential(provider, credential);
		this.replace(provider, stored);
		this.reset(provider);
	}

	/**
	 * List stored credential rows, optionally filtered by provider.
	 */
	list(provider?: string): StoredAuthCredential[] {
		if (provider !== undefined) {
			const entry = this.#data.get(provider);
			return entry ? [{ id: entry.id, provider, credential: entry.credential, disabledCause: null }] : [];
		}
		const rows: StoredAuthCredential[] = [];
		for (const [provider, { id, credential }] of this.#data) {
			rows.push({ id, provider, credential, disabledCause: null });
		}
		return rows;
	}

	/**
	 * Remove credential for a provider.
	 */
	async remove(provider: string): Promise<void> {
		await this.#store.deleteAuthCredentials(provider, "deleted by user");
		this.replace(provider, undefined);
		this.reset(provider);
	}

	/**
	 * Check if credentials exist for a provider in storage.
	 */
	has(provider: string): boolean {
		return this.#data.has(provider);
	}

	/**
	 * Check if OAuth credentials are configured for a provider.
	 */
	hasOAuth(provider: string): boolean {
		return this.get(provider)?.type === "oauth";
	}

	/** OAuth and provider-opted-in login API keys use subscription billing. */
	hasSubscription(provider: string): boolean {
		const credential = this.get(provider);
		return credential?.type === "oauth" || (credential?.source === "login" && authPolicyFor(provider)?.loginSubscription === true);
	}

	/**
	 * Get OAuth credentials for a provider.
	 */
	getOAuth(provider: string): OAuthCredential | undefined {
		const credential = this.get(provider);
		return credential?.type === "oauth" ? credential : undefined;
	}

	/**
	 * Disabled credential tombstones for display surfaces (`omp usage`,
	 * broker `GET /v1/credentials/disabled`). Empty when the backing store
	 * keeps no tombstones or the remote broker predates the endpoint.
	 */
	async listDisabled(provider?: string, signal?: AbortSignal): Promise<DisabledCredentialSummary[]> {
		if (!this.#store.listDisabledCredentials) return [];
		return this.#store.listDisabledCredentials(provider, signal);
	}

	/**
	 * Force the backing store to revalidate its credential snapshot, then
	 * reload. Remote broker stores re-fetch the snapshot; local stores are
	 * always current, so only the reload runs. Callers that pair live
	 * per-credential data with stored identities (`omp usage`) use this so a
	 * disk-cached snapshot cannot misattribute fresh reports.
	 */
	async revalidate(): Promise<void> {
		if (this.#store.refreshSnapshot) await this.#store.refreshSnapshot();
		await this.reload();
	}

	/**
	 * Disable the credential with the given id and emit a
	 * {@link CredentialDisabledEvent}. Used by the auth-broker server to honour
	 * `POST /v1/credential/:id/disable`. Returns `false` when no such row exists.
	 */
	async disable(id: number, disabledCause: string): Promise<boolean> {
		for (const [provider, entry] of this.#data) {
			if (entry.id !== id) continue;
			if (!(await this.#store.deleteAuthCredential(id, disabledCause))) return false;
			if (this.entry(provider, id)) {
				this.replace(provider, undefined);
				this.reset(provider);
			}
			this.emitDisabled(credentialDisabledEvent(provider, entry, disabledCause));
			return true;
		}
		return false;
	}

	/**
	 * Find the stored credential id matching a {@link UsageCredential} so the
	 * refresh override can address the row. Mirrors the matching logic in
	 * `UsageService.persistRefreshedCredential`.
	 */
	findIdForUsageCredential(provider: string, previous: UsageCredential): number | undefined {
		const entry = this.entry(provider);
		if (entry?.credential.type !== "oauth") return undefined;
		const { credential, id } = entry;
		if (previous.refreshToken && previous.refreshToken !== REMOTE_REFRESH_SENTINEL && credential.refresh === previous.refreshToken) return id;
		if (previous.accessToken && credential.access === previous.accessToken) return id;
		if (!previous.accountId && !previous.email && !previous.projectId && !previous.orgId) return undefined;
		return credential.accountId === previous.accountId && credential.email === previous.email &&
			credential.projectId === previous.projectId && credential.orgId === previous.orgId ? id : undefined;
	}
}
