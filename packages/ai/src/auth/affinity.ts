import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import type { KeyOverrides } from "./cascade";
import type { CredentialPool } from "./pool";
import type { AuthCredential, OAuthCredential, SessionsApi } from "./types";

/** Last served row, for usage attribution only. Never persisted or used for selection. */
export type SessionCredential = {
	type: AuthCredential["type"];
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

	record(provider: string, sessionId: string | undefined, type: AuthCredential["type"], credentialId: number): void {
		if (!sessionId) return;
		if (this.#pool.entry(provider, credentialId)?.credential.type !== type) return;
		let sessions = this.#sessions.get(provider);
		if (!sessions) {
			sessions = new LRUCache<string, SessionCredential>({ max: 256 });
			this.#sessions.set(provider, sessions);
		}
		sessions.set(sessionId, { type, credentialId, lastUsedAtMs: Date.now() });
	}

	get(provider: string, sessionId: string | undefined): SessionCredential | undefined {
		if (!sessionId) return undefined;
		const session = this.#sessions.get(provider)?.get(sessionId);
		if (!session) return undefined;
		if (this.#pool.entry(provider, session.credentialId)?.credential.type !== session.type) {
			this.clear(provider, sessionId);
			return undefined;
		}
		return session;
	}

	sticky(provider: string, sessionId: string | undefined): SessionCredential | undefined {
		return this.#overrides.has(provider) ? undefined : this.get(provider, sessionId);
	}

	activeOAuth(provider: string): OAuthCredential | undefined {
		return this.#overrides.has(provider) ? undefined : this.#pool.getOAuth(provider);
	}
}
