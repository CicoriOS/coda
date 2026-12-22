import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import type { KeyOverrides } from "./cascade";
import type { CredentialPool } from "./pool";
import type { AuthCredential, OAuthCredential, SessionsApi } from "./types";

/** Last served row, for usage attribution only. Never persisted or used for selection. */
export type SessionCredential = {
	type: AuthCredential["type"];
	index: number;
	credentialId: number;
	lastUsedAtMs: number;
};

export class SessionAffinity implements SessionsApi {
	readonly #sessions = new Map<string, LRUCache<string, SessionCredential>>();
	readonly #pool: CredentialPool;
	readonly #overrides: KeyOverrides;

	constructor(pool: CredentialPool, overrides: KeyOverrides) {
		this.#pool = pool;
		this.#overrides = overrides;
	}

	clearProvider(provider: string): void {
		this.#sessions.delete(provider);
	}

	clear(provider: string, sessionId: string | undefined): void {
		if (sessionId) this.#sessions.get(provider)?.delete(sessionId);
	}

	record(provider: string, sessionId: string | undefined, type: AuthCredential["type"], index: number): void {
		if (!sessionId) return;
		const row = this.#pool.entries(provider)[index];
		if (row?.credential.type !== type) return;
		let sessions = this.#sessions.get(provider);
		if (!sessions) {
			sessions = new LRUCache<string, SessionCredential>({ max: 256 });
			this.#sessions.set(provider, sessions);
		}
		sessions.set(sessionId, { type, index, credentialId: row.id, lastUsedAtMs: Date.now() });
	}

	get(provider: string, sessionId: string | undefined): SessionCredential | undefined {
		if (!sessionId) return undefined;
		const session = this.#sessions.get(provider)?.get(sessionId);
		if (!session) return undefined;
		const index = this.#pool.entries(provider).findIndex(row => row.id === session.credentialId && row.credential.type === session.type);
		if (index === -1) {
			this.clear(provider, sessionId);
			return undefined;
		}
		session.index = index;
		return session;
	}

	sticky(provider: string, sessionId: string | undefined): SessionCredential | undefined {
		return this.#overrides.has(provider) ? undefined : this.get(provider, sessionId);
	}

	activeOAuth(provider: string, sessionId?: string): OAuthCredential | undefined {
		if (this.#overrides.has(provider)) return undefined;
		const session = this.get(provider, sessionId);
		if (!session) return this.#pool.getOAuth(provider);
		const selected = this.#pool.entries(provider)[session.index]?.credential;
		return selected?.type === "oauth" ? selected : undefined;
	}
}
