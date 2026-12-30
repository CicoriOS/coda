import { AsyncLocalStorage } from "node:async_hooks";
import { edgeEvidence, type EdgeEvidence, isInferenceTerminal } from "@cgscli/wire";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { Database } from "bun:sqlite";
import type { Account } from "../account.ts";

/** P33 carries this object only for the lifetime of one inference, never in session history. */
export interface Inference {
	id: string;
	edge?: EdgeEvidence;
	failureSource?: "edge" | "chorus" | "unknown";
	contextId?: string;
	owner?: string;
	retain?: boolean;
	sent: number;
	limit: number;
	unsafe?: boolean;
	stop?: string;
	innerStopped?: boolean;
	session?: boolean;
	retryAt?: number;
	maxDelayMs?: number;
	visited: Set<string>;
	blocked?: (provider: string, model: string) => boolean;
}

const key = Symbol.for("cgscli.inference");
const globals = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<Inference> };
export const inference = (globals[key] ??= new AsyncLocalStorage<Inference>());

/** IPC only: opaque scope keys, no authorization or user data on the upstream wire. */
export interface Permit {
	user: string;
	model: string;
	route: string;
	revision: string;
	id: string;
	limit: number;
	generation: number;
	trial: boolean;
}
export interface GatewayMetadata {
	contextId: string;
	retain: boolean;
	owner?: string;
}

// Keep local transport controls off the provider wire, including for the
// separately bundled extension and for unmetered provider operations.
const transportKey = Symbol.for("cgscli.gatewayRequestState");
interface RequestState {
	permits: WeakMap<Request, Permit>;
	metadata: WeakMap<Request, GatewayMetadata>;
	inferences: WeakMap<Request, Inference>;
}
const shared = globalThis as typeof globalThis & { [transportKey]?: RequestState };
const requests = (shared[transportKey] ??= {
	permits: new WeakMap<Request, Permit>(),
	metadata: new WeakMap<Request, GatewayMetadata>(),
	inferences: new WeakMap<Request, Inference>(),
});
export const permits = requests.permits;
export const gatewayMetadata = requests.metadata;

export function trackInference(request: Request, state: Inference): void {
	requests.inferences.set(request, state);
}

export function stopReplay(request: Request, failure?: unknown): void {
	const state = requests.inferences.get(request);
	if (!state) return;
	state.unsafe = true;
	const code = typeof failure === "object" && failure && "code" in failure ? failure.code : failure;
	const evidence = edgeEvidence(failure);
	const fromChorus = typeof failure === "object" && failure !== null &&
		"failureOrigin" in failure && failure.failureOrigin === "chorus";
	if (isInferenceTerminal(code)) {
		// A moderation receipt can also carry Edge evidence. It is a business
		// decision, not an instruction to rotate the node or open the circuit.
		state.stop = code;
		if (fromChorus || code === "chorus_backpressure" || code === "empty_upstream_response") {
			state.failureSource = "chorus";
		} else if (evidence) {
			state.edge = evidence;
			state.failureSource = "edge";
		}
	} else if (evidence) {
		state.edge = evidence;
		state.failureSource = "edge";
		state.stop = evidence.edge_code === 5009 ? "legacy_protocol_disabled" : "edge_error";
	} else if (
		code === "legacy_protocol_disabled" ||
		code === "edge_unavailable" ||
		code === "account_unavailable" ||
		code === "token_revoked"
	) {
		state.stop = code;
	} else if (fromChorus) {
		state.failureSource = "chorus";
		state.stop = typeof code === "string" ? code : "chorus_error";
	} else {
		state.stop ??= "replay_forbidden";
	}
}

/** Reuse on credential rotation only with a positively identified user and device. */
export function gatewayOwner(account: Account): string {
	return digest(
		account.baseUrl,
		account.userId,
		account.deviceId,
		account.scope,
		account.userId && account.deviceId ? undefined : account.accessToken,
	);
}
type Breaker = {
	generation: number;
	failures: number;
	until_ms: number;
	revision: string;
	trial: string;
	code: string;
};
const stores = new Map<string, InferenceStore>();
const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const configErrors = new Set(["no_upstream_configured", "upstream_disabled"]);

export function inferenceStore(dir?: string): InferenceStore {
	const file = dir ? path.join(dir, "inference.sqlite") : ":memory:";
	let store = stores.get(file);
	if (!store) {
		if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
		store = new InferenceStore(file);
		stores.set(file, store);
	}
	return store;
}

export function localRejection(code: string, seconds?: number, scope?: string): Response {
	const limited = code === "retry_limit_exceeded";
	return Response.json(
		{ error: { code, retryable: false, scope, message: "Model unavailable; retries stopped." } },
		{
			status: limited ? 429 : 422,
			headers: {
				"x-should-retry": "false",
				"x-cgs-retry": "never",
				"x-cgs-local-rejection": "1",
				...(seconds ? { "retry-after": String(seconds) } : {}),
			},
		},
	);
}

/** All processes under one connect directory arbitrate probes and actual req_head sends here. */
export class InferenceStore {
	readonly db: Database;
	#sweep = 0;
	constructor(
		file = ":memory:",
		readonly now = Date.now,
	) {
		// The shared package also has non-Bun consumers which never open a gateway.
		const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
		this.db = new Database(file, { create: true });
		this.db.exec(`PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS circuit(route TEXT PRIMARY KEY, generation INTEGER, failures INTEGER,
        until_ms INTEGER, revision TEXT, trial TEXT, code TEXT);
      CREATE TABLE IF NOT EXISTS cooling(key TEXT PRIMARY KEY, until_ms INTEGER);
      CREATE TABLE IF NOT EXISTS sends(id TEXT PRIMARY KEY, count INTEGER, touched INTEGER);`);
	}

	#circuit(route: string) {
		return this.db.query<Breaker, [string]>("SELECT * FROM circuit WHERE route=?").get(route);
	}

	#cooling(p: Permit, now: number) {
		const row = this.db
			.query<{ key: string; until_ms: number }, [string, string, number]>(
				"SELECT * FROM cooling WHERE key IN (?,?) AND until_ms>? ORDER BY until_ms DESC LIMIT 1",
			)
			.get(p.user, p.model, now);
		return (
			row &&
			localRejection(
				"retry_limit_exceeded",
				Math.ceil((row.until_ms - now) / 1000),
				row.key === p.user ? "user" : "user_model",
			)
		);
	}

	blocked(p: Permit): Response | undefined {
		const now = this.now();
		const cooling = this.#cooling(p, now);
		if (cooling) return cooling;
		const c = this.#circuit(p.route);
		if (c && c.until_ms > now && (c.trial || c.revision === p.revision)) return localRejection(c.code);
	}

	count(id: string) {
		return this.db.query<{ count: number }, [string]>("SELECT count FROM sends WHERE id=?").get(id)?.count ?? 0;
	}

	admit(p: Permit): Response | undefined {
		return this.db
			.transaction(() => {
				const now = this.now();
				if (now >= this.#sweep) {
					this.db.run("DELETE FROM sends WHERE touched<?", [now - 86_400_000]);
					this.db.run("DELETE FROM cooling WHERE until_ms<=?", [now]);
					this.#sweep = now + 60_000;
				}
				const refusal = this.blocked(p);
				if (refusal) return refusal;
				if (this.count(p.id) >= p.limit) return localRejection("retry_budget_exhausted");
				const c = this.#circuit(p.route);
				p.generation = c?.generation ?? 0;
				if (c?.until_ms) {
					p.trial = true;
					p.generation++;
					this.db.run("UPDATE circuit SET generation=?, trial=?, until_ms=?, revision=? WHERE route=?", [
						p.generation,
						p.id,
						now + 300_000,
						p.revision,
						p.route,
					]);
				}
			})
			.immediate();
	}

	// Check again *after* IPC, connection setup, and reconnect waits. Replacing
	// an explicitly unforwarded delta costs one send; attaching does not.
	send(p: Permit, write: () => boolean): Response | undefined {
		return this.db
			.transaction(() => {
				const cooling = this.#cooling(p, this.now());
				if (cooling) return cooling;
				const c = this.#circuit(p.route);
				if ((c?.generation ?? 0) !== p.generation || (c?.until_ms && c.trial !== p.id)) {
					return localRejection(c?.code || "circuit_open");
				}
				if (this.count(p.id) >= p.limit) return localRejection("retry_budget_exhausted");
				if (write())
					this.db.run(
						`INSERT INTO sends VALUES (?,1,?)
        ON CONFLICT(id) DO UPDATE SET count=count+1,touched=excluded.touched`,
						[p.id, this.now()],
					);
			})
			.immediate();
	}

	settle(p: Permit, code: string, transient: boolean, retryAt = 0, scope?: string) {
		this.db
			.transaction(() => {
				if (code === "retry_limit_exceeded") {
					this.db.run(
						`INSERT INTO cooling VALUES (?,?) ON CONFLICT(key)
          DO UPDATE SET until_ms=max(until_ms,excluded.until_ms)`,
						[scope === "user" ? p.user : p.model, retryAt],
					);
				}
				const c = this.#circuit(p.route);
				if ((c?.generation ?? 0) !== p.generation) return;
				const config = configErrors.has(code);
				const failures = transient ? (c?.failures ?? 0) + 1 : 0;
				const open = config || failures >= 5 || (p.trial && transient);
				if (!open && !failures && !c) return;
				this.db.run("INSERT OR REPLACE INTO circuit VALUES (?,?,?,?,?,'',?)", [
					p.route,
					p.generation + Number(open || p.trial),
					failures,
					open ? this.now() + (config ? 300_000 : 60_000) : 0,
					p.revision,
					config ? code : "circuit_open",
				]);
			})
			.immediate();
	}
}

function retryTime(value: string | null, now: number) {
	if (!value) return 0;
	return /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value) || 0;
}

export async function sendInference(
	store: InferenceStore,
	state: Inference,
	account: Account | null | undefined,
	provider: string,
	wireModel: string,
	mode: string | undefined,
	request: Request,
	transport: (req: Request) => Promise<Response>,
	deferred: boolean,
	mux = false,
): Promise<Response> {
	trackInference(request, state);
	const user = digest(
		account?.baseUrl,
		account?.userId ?? account?.email ?? account?.deviceId ?? request.headers.get("authorization"),
	);
	const target = (channel: string, id: string): Permit => {
		const stem = id.replace(
			/-(?:tiered-xhigh|tiered-high|extra-high|extra-low|minimal|medium|xhigh|high|low|max|tiered)$/,
			"",
		);
		if (channel === "cgs-antigravity" && !account?.models.includes(id) && account?.models.includes(stem)) id = stem;
		const model = digest(user, id);
		return {
			user,
			model,
			route: digest(model, channel, mode === "clean"),
			id: state.id,
			limit: state.limit,
			revision: digest(account?.modelFamilies?.[id], account?.capabilities?.[id], account?.untrustedModels?.[id]),
			generation: 0,
			trial: false,
		};
	};
	const p = target(provider, wireModel);
	state.blocked = (channel, id) => {
		const candidate = target(channel, id);
		return state.visited.has(candidate.model) || !!store.blocked(candidate);
	};
	state.visited.add(p.model);
	function refuse(code: string) {
		state.stop = code;
		return localRejection(code);
	}
	if (state.innerStopped && !state.stop) return localRejection("inner_replay_forbidden");
	if (state.stop || state.unsafe) return refuse(state.stop ?? "replay_forbidden");
	if (state.sent >= state.limit) return refuse("retry_budget_exhausted");
	const delay = (state.retryAt ?? 0) - store.now();
	if (delay > 0 && !store.blocked(p)) {
		if (state.maxDelayMs && delay > state.maxDelayMs) return refuse("retry_deadline_exceeded");
		await wait(delay, undefined, { signal: request.signal });
	}
	request.signal.throwIfAborted();
	let response = store.admit(p);
	const admitted = !response;
	if (!response) {
		try {
			state.failureSource = undefined;
			if (deferred) permits.set(request, p);
			else response = store.send(p, () => true);
			response ??= await transport(request);
		} catch (error) {
			// Transport failures have no HTTP result proving a retry is safe.
			// This includes a write whose local daemon acknowledgement was lost.
			stopReplay(request, error);
			// An unreachable node or account service says nothing about the health of the model.
			if (
				state.edge ||
				isInferenceTerminal(state.stop) ||
				state.stop === "edge_unavailable" ||
				state.stop === "account_unavailable" ||
				state.stop === "token_revoked"
			) {
				if (p.trial) store.settle(p, "", false);
			} else if (!request.signal.aborted || p.trial) store.settle(p, "", !request.signal.aborted);
			throw error;
		} finally {
			state.sent = store.count(p.id);
		}
	}
	const now = store.now();
	const hint = retryTime(response.headers.get("retry-after"), now);
	let code = "",
		scope: string | undefined;
	const never = response.headers.get("x-cgs-retry")?.trim().toLowerCase() === "never";
	const origin = response.headers.get("x-cgs-edge-origin");
	const header = response.headers.get("x-cgs-edge-code");
	let evidence =
		!mux && header && /^\d{4}$/.test(header) ? edgeEvidence({ edge_code: Number(header), origin }) : undefined;
	if (
		!response.ok &&
		(never ||
			[400, 403, 404, 422, 429, 502, 503].includes(response.status) ||
			(!mux && response.headers.get("content-type")?.includes("json")))
	) {
		const body = (await response
			.clone()
			.json()
			.catch(() => null)) as { error?: { code?: string; scope?: string } & Partial<EdgeEvidence> } | null;
		if (typeof body?.error?.code === "string") code = body.error.code;
		scope = body?.error?.scope;
		if (!mux && !header && origin !== "responded") evidence = edgeEvidence(body?.error);
	}
	if (admitted && !response.ok && !response.headers.has("x-cgs-local-rejection")) {
		if (isInferenceTerminal(code)) {
			stopReplay(request, { code, ...evidence });
			if (p.trial) store.settle(p, "", false);
			return response;
		}
		if (evidence) {
			stopReplay(request, evidence);
			if (p.trial) store.settle(p, "", false);
			return response;
		}
		state.failureSource = mux || (!header && origin === "responded") ? "chorus" : "unknown";
		if (!mux && (origin === "unknown" || origin === "granted")) {
			stopReplay(request);
			if (p.trial) store.settle(p, "", false);
			return response;
		}
	}
	const transient =
		!never &&
		!configErrors.has(code) &&
		(response.status >= 500 || response.status === 408 || response.status === 429) &&
		code !== "retry_limit_exceeded" &&
		code !== "trust_switch_required" &&
		code !== "instant_quota_exhausted";
	if (admitted && !response.headers.has("x-cgs-local-rejection")) {
		store.settle(p, code, transient, hint || now + 60_000, scope);
	}
	if (code === "legacy_protocol_disabled" || code === "previous_response_not_found") {
		// The mux receives fully built requests; never strip a lost reference
		// without the provider's original history or resend the same delta.
		stopReplay(request, code);
	} else if (never || configErrors.has(code) || code === "retry_limit_exceeded") {
		state.stop = code || "gateway_retry_forbidden";
	} else if (!response.ok) {
		state.innerStopped = response.headers.get("x-should-retry")?.trim().toLowerCase() === "false";
		if (transient) {
			const base = [0, 2000, 5000, 15000][state.sent] ?? 0;
			state.retryAt = Math.max(hint, now + Math.round(base * (1 + Math.random() * 0.2)));
		}
		if (state.sent >= state.limit && transient) state.stop = "retry_budget_exhausted";
		// Session recovery can consult the explicit chain before a provider spends
		// every remaining send on the same unhealthy model.
		if (state.session && code === "no_healthy_upstream") state.innerStopped = true;
	}
	return response;
}

export function newInference(): Inference {
	return { id: randomUUID(), sent: 0, limit: 4, visited: new Set() };
}
