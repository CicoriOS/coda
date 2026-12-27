// Shared HTTP-in-WS multiplexed client with fixed connection_id, anti-blocking entry rotation,
// 15s ping/pong keepalive, resumable replay cursors, and explicit-only CANCEL (ADR 0064).
import { createHash, randomUUID } from "node:crypto";
import { edgeEvidence, type EdgeEvidence } from "@cgscli/wire";
import { gatewayMetadata, gatewayOwner, inferenceStore, permits, type Permit } from "../providers/inference.ts";
import { TokenRevokedError, type Account, type TokenManager } from "../account.ts";
import { loadRanges, preferIps, probeIp, type CloudflarePreset, type PreferOptions } from "../router/cloudflare.ts";
import { upgradeDenial, type GatewayRoute, type SocketInit } from "../router/index.ts";
import { proxyFor } from "../router/proxy.ts";
import { createGatewayResponse, gatewayAbortError } from "./response.ts";
import { encodeDelta, GatewayBases } from "./delta.ts";
import {
  DEFAULT_CHUNK_BYTES,
  DEFAULT_MAX_FRAME_BYTES,
  GATEWAY_WS_PATH,
  decodeEnvelope,
  encodeEnvelope,
  type AttachStreamCursor,
  type GatewayInboundCtrl,
  type GatewayOutboundCtrl,
  type HeaderPair,
  type UploadMetadata,
} from "./wire.ts";

const HOP_HEADERS: Record<string, true> = {
  connection: true,
  "keep-alive": true,
  "proxy-authenticate": true,
  "proxy-authorization": true,
  "proxy-connection": true,
  te: true,
  trailer: true,
  "transfer-encoding": true,
  upgrade: true,
  "content-length": true,
  host: true,
  authorization: true,
  "x-api-key": true,
  "x-goog-api-key": true,
};
const EMPTY_BODY = new Uint8Array(0);

const STABLE_AFTER_MS = 30_000;
const RECONNECT_LIMIT = 8;

// ADR 0100: unsigned decimal, not a JS number (which would lose the low bits).
export function diagnosticId(id: string): string {
  return createHash("sha256").update(id).digest().readBigUInt64BE().toString();
}

export class GatewayError extends Error {
  readonly edge_code?: number;
  readonly origin?: EdgeEvidence["origin"];

  static isUnavailable(error?: Error): boolean {
    return error instanceof GatewayError && !error.edge_code &&
      (error.code === "edge_unavailable" || error.code === "gateway_unavailable");
  }

  constructor(
    readonly code: string,
    message: string,
    evidence?: EdgeEvidence,
  ) {
    super(message);
    this.name = "GatewayError";
    this.edge_code = evidence?.edge_code;
    this.origin = evidence?.origin;
  }
}

export interface GatewayTimelineEvent extends Partial<EdgeEvidence> {
  ts: number;
  connectionId: string;
  generation: number;
  event: string;
  endpoint?: string;
  requestId?: string;
  seq?: number;
  reason?: string;
  streamCount?: number;
  serverBootId?: string;
  code?: number;
  attachedDurationMs?: number;
  delayMs?: number;
  attempt?: number;
  metrics?: {
    probe?: number;
    probe_cutoff?: number;
    write_seq: number;
    pong_through: number;
    unconfirmed_streams: number;
    buffered_before?: number;
    buffered_after?: number;
    buffered_peak?: number;
    timer_late_ms?: number;
    local_wait_ms?: number;
    first_blocked_ms?: number;
    last_recv_age_ms?: number;
    last_pong_age_ms?: number;
    last_enqueue_age_ms?: number;
    enqueued_bytes: number;
    waiting_streams: number;
    needs_time: number;
    needs_pong: number;
  };
}

export interface GatewayStatus {
  connectionId: string;
  generation: number;
  state: "idle" | "connecting" | "attached" | "reconnecting" | "stopped";
  endpoint?: string;
  activeRequests: number;
  timeline: GatewayTimelineEvent[];
}

export interface GatewayRequestSpec {
  contextId?: string;
  retain?: boolean;
  owner?: string;
  permit?: Permit;
  requestId?: string;
  method: string;
  path: string;
  headers: HeaderPair[];
  body?: Uint8Array;
  /** Optional explicit cgc_ token override for callers without TokenManager. */
  accessToken?: string;
}

export interface GatewayStreamSink {
  onHead(status: number, headers: HeaderPair[]): void;
  onBody(chunk: Uint8Array, eof: boolean): void;
  onError(error: Error): void;
  onCancelAck?(state: "cancelled" | "already_finished" | "unknown"): void;
}

export interface GatewayMuxOptions {
  upstream: string | string[];
  /** Production uses trusted dashboard discovery, never the seed list as a fallback. */
  gatewayRoutes?: (refresh?: boolean) => Promise<GatewayRoute[]>;
  /** Logical login site, never the selected CDN hostname. */
  site?: string;
  cloudflare?: CloudflarePreset;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  tokenManager?: TokenManager;
  accessToken?: string;
  webSocket?: (url: string, init: SocketInit) => WebSocket;
  cloudflareHooks?: { probe?: typeof probeIp; loadRanges?: typeof loadRanges; resolve?: PreferOptions["resolve"] };
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  openTimeoutMs?: number;
  attachTimeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  chunkBytes?: number;
  maxTimelineEvents?: number;
  log?: (msg: string) => void;
}
interface TrackedRequest {
  contextId: string;
  retain: boolean;
  owner?: string;
  verified?: GatewaySocket;
  checking?: GatewaySocket;
  sentSocket?: GatewaySocket;
  metadata?: UploadMetadata;
  patch?: Uint8Array;
  eofSubmitted: boolean;
  chunkSize: number;
  originalDigest?: string;
  resumeAck: number;
  repaired: boolean;
  permit?: Permit;
  requestId: string;
  method: string;
  path: string;
  headers: HeaderPair[];
  body: Uint8Array;
  sink: GatewayStreamSink;
  state: "queued" | "submitted" | "accepted_uploading" | "running" | "streaming" | "cancelling" | "done";
  sentOverWs: boolean;
  serverAccepted: boolean;
  sentServerBootId?: string;
  rotationWaitAt?: number;
  recoveryCursor?: number;
  // Socket-local write numbers, independent of the request and response chunk numbers.
  headWrite: number;
  uploadWrite: number;
  cancelWrite: number;
  probeWrite: number;
  awaitingResume: boolean;
  nextUploadSeq: number;
  lastRecvSeq: number;
  unackedFrames: number;
  unackedBytes: number;
  cancelRequested: boolean;
  cancelReason?: string;
  headDelivered: boolean;
}

const targetLabel = (t: GatewayRoute) => t.edgeId ? diagnosticId(t.edgeId) : t.ip ? "pinned" : "direct";

const bodyDigest = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");

// Evidence for a head need not cover the last body, and no upload evidence
// covers a cancellation. The probe's frozen write may differ from both.
function confirmUpload(req: TrackedRequest, headOnly = false): void {
  if (!headOnly || req.uploadWrite === req.headWrite) req.uploadWrite = 0;
  if (req.probeWrite !== req.cancelWrite && (!headOnly || req.probeWrite === req.headWrite)) req.probeWrite = 0;
}

const isDiagnosticId = (id: string) => /^[a-z0-9_-]{1,128}$/i.test(id) && !/^(?:cg[cr]_|sk-)/i.test(id);

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

interface Probe {
  ts: number;
  cutoff: number;
  startedAt: number;
  deadline: number;
  timerLateMs: number;
  before?: number;
  after?: number;
  local: boolean;
  localWaitMs?: number;
  inbound: boolean;
}

function buffered(ws: WebSocket): number | undefined {
  const amount = ws.bufferedAmount;
  return Number.isFinite(amount) && amount >= 0 ? amount : undefined;
}

interface GatewaySocket {
  ws: WebSocket;
  writeSeq: number;
  pongThrough: number;
  attachedAt?: number;
  rotating?: boolean;
  verification?: Promise<Account | null>;
  nextPingAt: number;
  probe?: Probe;
  lastProbe?: Probe;
  lastReceiveAt?: number;
  lastPongAt?: number;
  lastEnqueueAt?: number;
  firstBlockedAt?: number;
  bufferedPeak?: number;
  enqueuedBytes: number;
  disconnect(reason: string, code?: number): void;
}

export class GatewayMuxClient {
  readonly #connectionId = randomUUID();
  readonly #diagnosticId = diagnosticId(this.#connectionId);
  #candidates: URL[];
  readonly #gatewayRoutes?: GatewayMuxOptions["gatewayRoutes"];
  readonly #site?: string;
  #loadRoutes = true;
  #refreshRoutes = false;
  #mismatch?: string;
  #owner?: string;
  #edgeId?: string;
  #pinnedEdge?: string;
  readonly #bases = new GatewayBases();
  readonly #writers = new Map<string, TrackedRequest>();
  readonly #tried = new Set<number>();
  #maxFrame = DEFAULT_MAX_FRAME_BYTES;
  #maxBody = Infinity;
  readonly #cf: CloudflarePreset | null;
  readonly #dataDir?: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #tokenManager?: TokenManager;
  #unwatchAccount?: () => void;
  #lastAccessToken?: string;
  #expiresAt?: number;
  #refreshRequired = false;
  readonly #webSocket: (url: string, init: SocketInit) => WebSocket;
  readonly #cfHooks: NonNullable<GatewayMuxOptions["cloudflareHooks"]>;
  readonly #pingIntervalMs: number;
  readonly #pongTimeoutMs: number;
  readonly #openTimeoutMs: number;
  readonly #attachTimeoutMs: number;
  readonly #reconnectBaseMs: number;
  readonly #reconnectMaxMs: number;
  #chunkBytes: number;
  readonly #maxTimeline: number;
  readonly #log: (msg: string) => void;

  #entries: GatewayRoute[];
  #entryIdx = 0;
  #cfLoaded = false;
  #wrappedOnce = false;
  #state: GatewayStatus["state"] = "idle";
  #generation = 0;
  #serverBootId: string | undefined;
  #socket: GatewaySocket | null = null;
  #attached = false;
  #attempt = 0;
  #authRefreshCount = 0;
  #lastProbeTs = 0;
  #attachTimer?: NodeJS.Timeout;
  #pingTimer?: NodeJS.Timeout;
  #stabilityTimer?: NodeJS.Timeout;
  #flushTimer?: NodeJS.Timeout;
  #reconnectTimer?: NodeJS.Timeout;
  #dialing = false;
  #stopped = false;
  #stopError?: Error;
  #draining?: GatewayError;
  #flushScheduled = false;
  readonly #requests = new Map<string, TrackedRequest>();
  readonly #ctrlQueue: GatewayOutboundCtrl[] = [];
  #uploadRing: string[] = [];
  readonly #timeline: GatewayTimelineEvent[] = [];

  constructor(o: GatewayMuxOptions) {
    const list = (Array.isArray(o.upstream) ? o.upstream : [o.upstream]).map((s) => new URL(s));
    if (list.length === 0) throw new Error("GatewayMuxClient requires at least one upstream URL");
    for (const c of list) {
      if ((c.protocol !== "https:" && c.protocol !== "http:") || !c.host || c.username || c.password) {
        throw new Error("Invalid upstream URL");
      }
    }
    this.#candidates = list;
    this.#gatewayRoutes = o.gatewayRoutes;
    this.#site = o.site ? new URL(o.site).origin : undefined;
    this.#entries = list.map((origin) => ({ origin }));
    this.#env = o.env ?? process.env;
    const proxied = list.some((c) => proxyFor(c, this.#env) !== undefined);
    this.#cf = o.cloudflare?.enabled && !proxied ? o.cloudflare : null;
    this.#dataDir = o.dataDir;
    this.#tokenManager = o.tokenManager;
    this.#lastAccessToken = o.accessToken;
    this.#webSocket = o.webSocket ?? ((url, init) => new WebSocket(url, init as unknown as string[]));
    this.#cfHooks = o.cloudflareHooks ?? {};
    this.#pingIntervalMs = o.pingIntervalMs ?? 15_000;
    this.#pongTimeoutMs = o.pongTimeoutMs ?? 10_000;
    this.#openTimeoutMs = o.openTimeoutMs ?? o.pongTimeoutMs ?? 15_000;
    this.#attachTimeoutMs = o.attachTimeoutMs ?? o.pongTimeoutMs ?? 15_000;
    this.#reconnectBaseMs = o.reconnectBaseMs ?? 500;
    this.#reconnectMaxMs = o.reconnectMaxMs ?? 15_000;
    this.#chunkBytes = o.chunkBytes ?? DEFAULT_CHUNK_BYTES;
    this.#maxTimeline = o.maxTimelineEvents ?? 200;
    this.#log = o.log ?? (() => {});
  }

  connectionId(): string {
    return this.#connectionId;
  }

  stopError(): Error | undefined {
    return this.#stopError;
  }
  status(): GatewayStatus {
    const current = this.#entries[this.#entryIdx];
    return {
      connectionId: this.#diagnosticId,
      generation: this.#generation,
      state: this.#state,
      ...(current ? { endpoint: targetLabel(current) } : {}),
      activeRequests: this.#requests.size,
      timeline: [...this.#timeline],
    };
  }

  activeRequestCount(): number {
    return this.#requests.size;
  }

  submit(spec: GatewayRequestSpec, sink: GatewayStreamSink): { requestId: string; cancel: (reason?: string) => void } {
    if (this.#stopped || this.#draining) {
      const err = this.#draining ?? this.#stopError ?? new GatewayError("gateway_stopped", "GatewayMuxClient is stopped");
      queueMicrotask(() => this.#notifyError(spec.requestId ?? "", sink, err));
      return { requestId: spec.requestId ?? "", cancel: () => {} };
    }
    const requestId = spec.requestId ?? randomUUID();
    if (this.#requests.size >= 128) {
      const error = new GatewayError("gateway_busy", "Gateway stream limit reached");
      queueMicrotask(() => this.#notifyError(requestId, sink, error));
      return { requestId, cancel: () => {} };
    }
    if (this.#requests.has(requestId)) {
      const err = new GatewayError("gateway_duplicate_request", "Gateway request is already active");
      queueMicrotask(() => this.#notifyError(requestId, sink, err));
      return { requestId, cancel: () => {} };
    }
    if (spec.accessToken && !spec.accessToken.startsWith("cgc_")) {
      const error = new GatewayError("gateway_auth_forbidden", "A Chorus device credential is required");
      queueMicrotask(() => this.#notifyError(requestId, sink, error));
      return { requestId, cancel: () => {} };
    }
    if (spec.accessToken && !this.#tokenManager) {
      if (this.#lastAccessToken && this.#lastAccessToken !== spec.accessToken) {
        const error = new GatewayError("gateway_owner_changed", "Gateway credential changed");
        queueMicrotask(() => this.#notifyError(requestId, sink, error));
        return { requestId, cancel: () => {} };
      }
      this.#lastAccessToken = spec.accessToken;
    }
    const req: TrackedRequest = {
      contextId: spec.contextId ?? randomUUID(),
      retain: spec.retain !== false && !spec.headers.some(([k, v]) =>
        k.toLowerCase() === "cache-control" && /\bno-store\b/i.test(v)),
      owner: spec.owner,
      eofSubmitted: false,
      resumeAck: 0,
      repaired: false,
      chunkSize: this.#chunkBytes,
      permit: spec.permit,
      requestId,
      method: spec.method.toUpperCase(),
      path: spec.path,
      headers: spec.headers.filter(([k]) => !Object.hasOwn(HOP_HEADERS, k.toLowerCase()) &&
        !/^(?:x-cgs-edge-|cookie$)/i.test(k)),
      body: spec.body ?? EMPTY_BODY,
      sink,
      state: "queued",
      sentOverWs: false,
      serverAccepted: false,
      headWrite: 0,
      uploadWrite: 0,
      cancelWrite: 0,
      probeWrite: 0,
      rotationWaitAt: this.#socket?.rotating ? performance.now() : undefined,
      awaitingResume: false,
      nextUploadSeq: 0,
      lastRecvSeq: 0,
      unackedFrames: 0,
      unackedBytes: 0,
      cancelRequested: false,
      headDelivered: false,
    };
    this.#requests.set(requestId, req);
    if (!this.#writers.has(req.contextId)) {
      this.#writers.set(req.contextId, req);
      this.#uploadRing.push(requestId);
    }
    this.#record("req_submit", { requestId });
    this.#ensureConnected();
    this.#scheduleFlush();
    return {
      requestId,
      cancel: (reason?: string) => {
        if (this.#requests.get(requestId) === req) this.cancel(requestId, reason);
      },
    };
  }

  notSentError(requestId: string): GatewayError {
    this.#record("gateway_not_sent", { requestId });
    return new GatewayError("gateway_not_sent", "Gateway request expired before sending");
  }

  cancel(requestId: string, reason = "user_cancel"): void {
    if (this.#stopped) return;
    const req = this.#requests.get(requestId);
    if (!req || req.state === "done" || req.cancelRequested) return;
    req.cancelRequested = true;
    req.cancelReason = reason;
    req.state = "cancelling";
    this.#removeUpload(requestId);
    this.#record("req_cancel", { requestId });

    if (!req.sentOverWs) {
      // A rejected delta has crossed the first-send boundary, even if its
      // replacement has not. There is no active upload to cancel in either case.
      this.#finish(req);
      if (reason === "signal_timeout" && !req.repaired) {
        this.#notifyError(requestId, req.sink, this.notSentError(requestId));
      } else {
        this.#notifyCancelAck(req, "cancelled");
      }
      return;
    }
    if (this.#attached) {
      this.#ctrlQueue.push({ type: "cancel", request_id: requestId, reason });
      this.#scheduleFlush();
    }
  }

  async fetch(req: Request): Promise<Response> {
    if (req.signal.aborted) throw gatewayAbortError(req.signal);
    const u = new URL(req.url);
    const headers: HeaderPair[] = [];
    let authBearer: string | undefined;
    req.headers.forEach((value, key) => {
      if (key.toLowerCase() === "authorization" && value.toLowerCase().startsWith("bearer ")) {
        authBearer = value.slice(7).trim();
      }
      if (!Object.hasOwn(HOP_HEADERS, key.toLowerCase())) {
        headers.push([key, value]);
      }
    });
    const body = req.body ? new Uint8Array(await req.arrayBuffer()) : EMPTY_BODY;
    if (req.signal.aborted) throw gatewayAbortError(req.signal);

    let cancel: ((reason?: string) => void) | undefined;
    let requestId: string | undefined;
    const response = createGatewayResponse(req, () => {
      cancel?.(req.signal.reason?.name === "TimeoutError" ? "signal_timeout" : "signal_aborted");
    }, (reason) => {
      // HEAD/204 may settle fetch at the head; retain the wire cursor through terminal ACK.
      if (reason === "error" && requestId) {
        const active = this.#requests.get(requestId);
        if (active && !active.cancelRequested) this.#finish(active);
      }
    });
    try {
      const handle = this.submit(
        {
          ...gatewayMetadata.get(req),
          method: req.method,
          permit: permits.get(req),
          path: `${u.pathname}${u.search}`,
          headers,
          body,
          ...(authBearer ? { accessToken: authBearer } : {}),
        },
        response,
      );
      requestId = handle.requestId;
      cancel = handle.cancel;
      if (req.signal.aborted) cancel("signal_aborted");
    } catch (e) {
      response.onError(e instanceof Error ? e : new Error(String(e)));
    }
    return response.promise;
  }

  stop(): void {
    this.#stop(new GatewayError("gateway_stopped", "GatewayMuxClient stopped"));
  }

  #stop(error: Error): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#stopError = error;
    this.#clearTimers();
    this.#unwatchAccount?.();
    this.#unwatchAccount = undefined;
    this.#bases.restore();
    this.#state = "stopped";
    const socket = this.#socket;
    this.#socket = null;
    this.#attached = false;
    this.#uploadRing = [];
    this.#ctrlQueue.length = 0;
    if (socket) this.#recordClose(socket, error instanceof GatewayError ? error.code : "gateway_stopped");
    for (const req of this.#requests.values()) {
      this.#finishWithError(req, error);
    }
    if (socket) {
      try { socket.ws.close(1000, "client stopped"); } catch { /* ignore */ }
    }
  }

  #record(event: string, extra: Partial<Omit<GatewayTimelineEvent, "ts" | "connectionId" | "generation" | "event">> = {}): void {
    const entry: GatewayTimelineEvent = {
      ts: Date.now(),
      connectionId: this.#diagnosticId,
      generation: this.#generation,
      event,
      ...extra,
    };
    if (entry.requestId !== undefined) {
      if (typeof entry.requestId === "string") entry.requestId = diagnosticId(entry.requestId);
      else delete entry.requestId;
    }
    if (entry.seq !== undefined && !Number.isSafeInteger(entry.seq)) delete entry.seq;
    this.#timeline.push(entry);
    if (this.#timeline.length > this.#maxTimeline) {
      this.#timeline.splice(0, this.#timeline.length - this.#maxTimeline);
    }
    try {
      this.#log(
        `gateway ${event} conn=${entry.connectionId} gen=${entry.generation}` +
        (entry.endpoint ? ` ep=${entry.endpoint}` : "") +
        (entry.requestId ? ` req=${entry.requestId}` : "") +
        (entry.seq !== undefined ? ` seq=${entry.seq}` : "") +
        (entry.streamCount !== undefined ? ` streams=${entry.streamCount}` : "") +
        (entry.serverBootId ? ` boot=${entry.serverBootId}` : "") +
        (entry.code !== undefined ? ` code=${entry.code}` : "") +
        (entry.edge_code !== undefined ? ` edge_code=${entry.edge_code}` : "") +
        (entry.origin ? ` origin=${entry.origin}` : "") +
        (entry.attachedDurationMs !== undefined ? ` attached_ms=${entry.attachedDurationMs}` : "") +
        (entry.delayMs !== undefined ? ` delay_ms=${entry.delayMs}` : "") +
        (entry.attempt !== undefined ? ` attempt=${entry.attempt}` : "") +
        (entry.metrics ? Object.entries(entry.metrics).map(([k, v]) => ` ${k}=${v ?? "unknown"}`).join("") : "") +
        (entry.reason ? ` (${entry.reason})` : ""),
      );
    } catch { /* an observer must not interrupt gateway state transitions */ }
  }

  #recordClose(socket: GatewaySocket, reason: string, code?: number): void {
    const now = performance.now();
    const age = (time?: number) => time === undefined ? undefined : Math.round(now - time);
    const probe = socket.lastProbe;
    let unconfirmed = 0;
    for (const req of this.#requests.values()) {
      if (req.probeWrite > socket.pongThrough) unconfirmed++;
    }
    this.#record("ws_closed", {
      endpoint: targetLabel(this.#entries[this.#entryIdx]!),
      reason, code, attempt: this.#attempt,
      attachedDurationMs: age(socket.attachedAt) ?? 0,
      serverBootId: socket.attachedAt !== undefined && this.#serverBootId ? diagnosticId(this.#serverBootId) : undefined,
      metrics: {
        probe: probe?.ts, probe_cutoff: probe?.cutoff, write_seq: socket.writeSeq,
        pong_through: socket.pongThrough, unconfirmed_streams: unconfirmed,
        buffered_before: probe?.before, buffered_after: probe?.after,
        buffered_peak: socket.bufferedPeak, timer_late_ms: probe?.timerLateMs,
        local_wait_ms: probe?.local ? age(probe.startedAt) : probe?.localWaitMs,
        first_blocked_ms: socket.firstBlockedAt !== undefined && socket.attachedAt !== undefined
          ? Math.round(socket.firstBlockedAt - socket.attachedAt) : undefined,
        last_recv_age_ms: age(socket.lastReceiveAt), last_pong_age_ms: age(socket.lastPongAt),
        last_enqueue_age_ms: age(socket.lastEnqueueAt), enqueued_bytes: socket.enqueuedBytes,
        waiting_streams: this.#waitingStreams(),
        needs_time: Number(socket.attachedAt === undefined || now - socket.attachedAt < STABLE_AFTER_MS),
        needs_pong: Number(socket.lastPongAt === undefined),
      },
    });
  }

  #ensureConnected(): void {
    if (this.#stopped || this.#dialing || this.#socket || this.#reconnectTimer) return;
    void this.#dial().catch(() => {
      this.#dialing = false;
      if (this.#stopped) return;
      const socket = this.#socket;
      if (socket) socket.disconnect("dial_error");
      else this.#scheduleReconnect("dial_error");
    });
  }

  #clearTimers(): void {
    this.#clearSocketTimers();
    if (this.#reconnectTimer) { clearTimeout(this.#reconnectTimer); this.#reconnectTimer = undefined; }
  }

  #sameGrant(account: Account | null): account is Account {
    if (!account || (this.#site && URL.parse(account.baseUrl)?.origin !== this.#site) ||
        (this.#owner && gatewayOwner(account) !== this.#owner)) {
      this.#stop(new GatewayError("gateway_owner_changed", "Gateway account, device or scope changed"));
      return false;
    }
    return true;
  }

  #rotateCredential(socket: GatewaySocket): void {
    if (socket !== this.#socket || socket.rotating) return;
    socket.rotating = true;
    const now = performance.now();
    for (const req of this.#requests.values()) {
      if (!req.sentOverWs && !req.repaired) req.rotationWaitAt ??= now;
    }
    this.#record("credential_draining", { streamCount: this.#requests.size });
    if (this.#attached) this.#scheduleFlush();
    else socket.disconnect("credential_rotated");
  }

  async #resolveToken(): Promise<string | null> {
    if (this.#tokenManager) {
      const acct = this.#refreshRequired && this.#lastAccessToken
        ? await this.#tokenManager.refreshAfter401(this.#lastAccessToken)
        : await this.#tokenManager.getAccount();
      if (this.#stopped || !acct || !this.#sameGrant(acct)) return null;
      if (acct.expiresAt <= Date.now() || (this.#refreshRequired && acct.accessToken === this.#lastAccessToken)) {
        this.#stop(new GatewayError("account_unavailable", "account_unavailable"));
        return null;
      }
      this.#refreshRequired = false;
      this.#owner ??= gatewayOwner(acct);
      this.#lastAccessToken = acct.accessToken;
      this.#expiresAt = acct.expiresAt;
      this.#unwatchAccount ??= this.#tokenManager.watchAccount?.((account) => {
        if (this.#stopped || !this.#sameGrant(account)) return;
        if (this.#socket && account.accessToken !== this.#lastAccessToken) this.#rotateCredential(this.#socket);
      });
      return acct.accessToken;
    }
    return this.#lastAccessToken ?? null;
  }

  async #verifyUpload(req: TrackedRequest, socket: GatewaySocket): Promise<void> {
    req.checking = socket;
    try {
      // A slow Upgrade can outlive the grant used to dial. Share one fresh lookup
      // across the writers about to send heads, not across the handshake.
      const account = await (socket.verification ??= this.#tokenManager!.getAccount());
      if (this.#socket !== socket || !this.#sameGrant(account)) return;
      if (account.accessToken !== this.#lastAccessToken) this.#rotateCredential(socket);
      if (this.#requests.get(req.requestId) !== req || req.cancelRequested) return;
      if (req.owner && req.owner !== this.#owner) {
        this.#finishWithError(req, new GatewayError("gateway_owner_changed", "Stale gateway request owner"));
        return;
      }
      if (socket.rotating) return;
      this.#uploadRing.push(req.requestId);
      req.verified = socket;
      this.#scheduleFlush();
    } catch (error) {
      if (this.#socket === socket) {
        if (error instanceof TokenRevokedError) this.#stop(new GatewayError("token_revoked", "token_revoked"));
        else this.#finishWithError(req, new GatewayError("account_unavailable", "account_unavailable"));
      }
    } finally {
      socket.verification = undefined;
      if (req.checking === socket) req.checking = undefined;
    }
  }

  async #expandCloudflareTargets(): Promise<void> {
    if (!this.#cf || this.#cfLoaded) return;
    this.#cfLoaded = true;
    const httpsHosts = [...new Set(this.#candidates.filter(c =>
      c.protocol === "https:" && !c.port && !proxyFor(c, this.#env)).map(c => c.hostname))];
    if (httpsHosts.length === 0) return;
    try {
      const loadFn = this.#cfHooks.loadRanges ?? loadRanges;
      const { cidrs } = await loadFn({ dir: this.#dataDir });
      const perHost = await Promise.all(
        httpsHosts.map(async (host) => {
          const best = await preferIps(host, this.#cf!, { probe: this.#cfHooks.probe, resolve: this.#cfHooks.resolve, ranges: cidrs });
          const candidate = this.#candidates.find((c) => c.hostname === host)!;
          return best.slice(0, 5).map(hit => ({ origin: candidate, ip: hit.ip, ms: hit.ms, edgeId: this.#pinnedEdge }));
        }),
      );
      const added = perHost.flat().sort((a, b) => a.ms - b.ms);
      if (added.length > 0) {
        this.#entries = [...this.#entries.filter(entry => !entry.ip), ...added];
        this.#entryIdx = this.#entries.length - added.length;
        this.#record("cf_targets_loaded", { reason: `${added.length} IPs` });
      }
    } catch {
      this.#record("cf_targets_failed");
    }
  }

  async #dial(): Promise<void> {
    if (this.#stopped || this.#dialing || this.#socket) return;
    this.#dialing = true;
    this.#state = this.#generation === 0 ? "connecting" : "reconnecting";
    if (this.#gatewayRoutes && this.#loadRoutes) {
      const listed = await this.#gatewayRoutes(this.#refreshRoutes);
      if (this.#stopped) return;
      this.#pinnedEdge ??= listed[0]?.edgeId;
      const routes = this.#pinnedEdge ? listed.filter(route => route.edgeId === this.#pinnedEdge) : listed;
      if (!routes.length) {
        this.#stop(new GatewayError("edge_unavailable", "edge_unavailable"));
        return;
      }
      this.#loadRoutes = false;
      this.#refreshRoutes = false;
      this.#entries = routes;
      this.#candidates = routes.map(route => route.origin);
      this.#cfLoaded = routes.some(route => route.ip);
      if (this.#pinnedEdge) this.#wrappedOnce = false;
      this.#entryIdx = 0;
      if (this.#mismatch) {
        const other = routes.findIndex(route => route.origin.origin !== this.#mismatch);
        if (other >= 0) this.#entryIdx = other;
        this.#mismatch = undefined;
      }
      this.#tried.clear();
    }
    if (this.#cf && this.#wrappedOnce && !this.#cfLoaded) {
      await this.#expandCloudflareTargets();
      if (this.#pinnedEdge && !this.#entries[this.#entryIdx]?.ip) {
        this.#stop(new GatewayError("edge_unavailable", "edge_unavailable"));
        return;
      }
    }
    if (this.#stopped) {
      this.#dialing = false;
      return;
    }
    let token: string | null = null;
    try {
      token = await this.#resolveToken();
    } catch (e) {
      this.#dialing = false;
      if (this.#stopped) return;
      if (e instanceof TokenRevokedError) {
        this.#stop(new GatewayError("token_revoked", "Device token was revoked"));
        return;
      }
      this.#stop(new GatewayError("account_unavailable", "account_unavailable"));
      return;
    }
    if (this.#stopped) {
      this.#dialing = false;
      return;
    }
    if (!token?.startsWith("cgc_")) {
      this.#dialing = false;
      this.#stop(new GatewayError("not_logged_in", "A Chorus device credential is required"));
      return;
    }

    const target = this.#entries[this.#entryIdx] ?? this.#entries[0]!;
    const ep = targetLabel(target);
    const scheme = target.origin.protocol === "https:" ? "wss:" : "ws:";
    const hostOrIp = target.ip ? (target.ip.includes(":") ? `[${target.ip}]` : target.ip) : target.origin.host;
    const url = `${scheme}//${hostOrIp}${GATEWAY_WS_PATH}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    const proxy = target.ip ? undefined : proxyFor(new URL(`${scheme}//${target.origin.host}`), this.#env);
    const init: SocketInit = target.ip
      ? { headers: { ...headers, Host: target.origin.host }, tls: { serverName: target.origin.hostname } }
      : { headers, ...(proxy ? { proxy } : {}) };

    this.#record("dial", { endpoint: ep });
    let ws: WebSocket;
    try {
      ws = this.#webSocket(url, init);
      ws.binaryType = "arraybuffer";
    } catch (error) {
      this.#dialing = false;
      const denial = upgradeDenial(error, "gateway");
      if (denial) {
        if (denial === 4401) this.#reauthenticate(ep);
        else if (denial === 4409) this.#stop(new GatewayError("token_revoked", "Device token revoked"));
        else this.#stop(new GatewayError("gateway_auth_forbidden", "Gateway upgrade denied"));
        return;
      }
      this.#record("ws_error", { endpoint: ep, reason: "ws_construct_error" });
      this.#rotateEntry("ws_construct_error");
      this.#scheduleReconnect("ws_construct_error");
      return;
    }
    let opened = false;
    const socket: GatewaySocket = {
      ws,
      writeSeq: 0,
      pongThrough: 0,
      nextPingAt: Infinity,
      enqueuedBytes: 0,
      disconnect: (reason, code) => {
        if (this.#socket !== socket) return;
        this.#maybeStable(socket);
        this.#recordClose(socket, reason, code);
        this.#socket = null;
        this.#dialing = false;
        const wasAttached = this.#attached;
        this.#attached = false;
        this.#clearSocketTimers();
        this.#ctrlQueue.length = 0;
        this.#uploadRing.length = 0;
        for (const req of this.#requests.values()) {
          req.verified = req.checking = req.sentSocket = undefined;
          req.headWrite = req.uploadWrite = req.cancelWrite = req.probeWrite = 0;
          if (req.sentOverWs) {
            req.awaitingResume = true;
            req.recoveryCursor = req.lastRecvSeq;
            req.patch = undefined;
          } else if (this.#writers.get(req.contextId) === req) {
            this.#uploadRing.push(req.requestId);
          }
        }
        if (ws.readyState < WebSocket.CLOSING) {
          try { ws.close(4000, "gateway disconnected"); } catch { /* already disconnected */ }
        }
        if (this.#stopped) return;
        if (this.#draining) {
          this.#stop(this.#draining);
          return;
        }
        if (code === 4401) {
          this.#reauthenticate(ep);
          return;
        }
        if (code === 4409) {
          this.#stop(new GatewayError("token_revoked", "Device token revoked"));
          return;
        }
        if (code === 4009 || code === 1008) {
          this.#stop(new GatewayError("gateway_protocol_error", `Gateway closed with ${code}`));
          return;
        }
        if (code === 4403) {
          this.#stop(new GatewayError("gateway_auth_forbidden", `Gateway closed with ${code}`));
          return;
        }
        if (reason === "credential_rotated" || reason === "reauth_required") {
          if (this.#requests.size) this.#ensureConnected();
          else this.#state = "idle";
          return;
        }
        if (!(wasAttached && this.#pinnedEdge && this.#entries.length === 1)) this.#rotateEntry(reason);
        this.#scheduleReconnect(reason);
      },
    };
    this.#socket = socket;
    this.#attachTimer = setTimeout(() => socket.disconnect("ws_open_timeout"), this.#openTimeoutMs);
    this.#attachTimer.unref?.();

    ws.addEventListener("open", () => {
      if (this.#socket !== socket || opened) return;
      opened = true;
      this.#dialing = false;
      const streams: AttachStreamCursor[] = [];
      for (const req of this.#requests.values()) {
        if (req.state !== "done" && req.sentOverWs) {
          streams.push({ request_id: req.requestId, resp_seq: req.lastRecvSeq });
        }
      }
      // Heartbeats start after attach_ok, so an open socket must not wait for it indefinitely.
      if (this.#attachTimer) { clearTimeout(this.#attachTimer); this.#attachTimer = undefined; }
      this.#attachTimer = setTimeout(() => socket.disconnect("attach_timeout"), this.#attachTimeoutMs);
      this.#attachTimer.unref?.();
      this.#record("attach", {
        endpoint: ep,
        streamCount: streams.length,
        ...(streams[0] ? { requestId: streams[0].request_id } : {}),
      });
      const contexts = this.#bases.cursors(target.edgeId ?? (this.#gatewayRoutes ? undefined : this.#edgeId));
      const attach = {
        type: "attach",
        connection_id: this.#connectionId,
        delta_version: 1,
        ...(streams.length > 0 ? { streams } : {}),
      };
      let packet = encodeEnvelope(contexts.length ? { ...attach, contexts } : attach);
      if (packet.byteLength > this.#maxFrame && contexts.length) {
        this.#bases.restore();
        packet = encodeEnvelope(attach);
      }
      if (packet.byteLength > this.#maxFrame) {
        this.#stop(new GatewayError("gateway_attach_limit", "Gateway recovery cursor limit exceeded"));
        return;
      }
      this.#sendRaw(socket, packet);
    });

    const receive = (bytes: Uint8Array | null) => {
      if (this.#socket !== socket) return;
      if (!bytes) socket.disconnect("invalid_text_frame");
      else this.#onMessage(socket, bytes);
    };
    const readFailed = () => {
      socket.disconnect("ws_read_error");
    };
    let pendingMessage: Promise<void> | null = null;
    ws.addEventListener("message", (ev) => {
      if (this.#socket !== socket) return;
      const data: unknown = (ev as MessageEvent).data;
      if (!pendingMessage && !(data instanceof Blob)) {
        try { receive(toBytes(data)); } catch { readFailed(); }
        return;
      }
      // Blob conversion is asynchronous; later frames still have to be dispatched in wire order.
      const next = (pendingMessage ?? Promise.resolve()).then(async () => {
        if (this.#socket !== socket) return;
        receive(data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : toBytes(data));
      }).catch(readFailed).finally(() => {
        if (pendingMessage === next) pendingMessage = null;
      });
      pendingMessage = next;
    });

    ws.addEventListener("error", (ev) => {
      if (this.#socket !== socket) return;
      const msg = (ev as ErrorEvent)?.message ?? "";
      const code = !opened ? upgradeDenial(ev, "gateway") : undefined;
      const netCode = /\b(ECONNRESET|ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|EPIPE)\b/i.exec(msg)?.[1]?.toUpperCase();
      this.#record("ws_error", { endpoint: ep, ...(code !== undefined ? { code } : {}), ...(netCode ? { reason: netCode } : {}) });
      socket.disconnect(netCode ? `ws_error_${netCode}` : "ws_error", code);
    });

    ws.addEventListener("close", (ev) => {
      // Peer-provided close text and exception messages can contain request data or credentials.
      if (this.#socket !== socket) return;
      const { reason, code } = ev as CloseEvent;
      const match = /^edge:(\d{4}):[a-z0-9_]+$/.exec(reason);
      const evidence = match ? edgeEvidence({ edge_code: Number(match[1]) }) : undefined;
      if (evidence) this.#record("edge_close", { endpoint: ep, code, ...evidence });
      if (reason === "legacy_protocol_disabled" || evidence?.edge_code === 5009) {
        this.#stop(new GatewayError("legacy_protocol_disabled", "legacy_protocol_disabled", evidence));
        return;
      }
      if (evidence && (code === 1008 || code === 4009 || code === 4403 || code === 4409)) {
        this.#stop(new GatewayError("edge_error", "edge_error", evidence));
        return;
      }
      socket.disconnect("ws_close", code);
    });
  }

  #reauthenticate(ep: string): void {
    if (!this.#tokenManager || this.#authRefreshCount >= 2) {
      this.#stop(new GatewayError("gateway_auth_forbidden", "Gateway closed with 4401"));
      return;
    }
    this.#authRefreshCount++;
    this.#record("auth_refresh", { endpoint: ep });
    this.#refreshRequired = true;
    this.#ensureConnected();
  }

  #rotateEntry(reason: string): void {
    const prev = this.#entries[this.#entryIdx];
    this.#tried.add(this.#entryIdx);
    let nextIdx = this.#entries.findIndex((_, i) => !this.#tried.has(i));
    if (nextIdx < 0) {
      if (this.#pinnedEdge) {
        if (this.#loadRoutes) return;
        if (this.#cf && !this.#cfLoaded) this.#wrappedOnce = true;
        else this.#stop(new GatewayError("edge_unavailable", "edge_unavailable"));
        return;
      }
      this.#tried.clear();
      nextIdx = 0;
      this.#loadRoutes = this.#refreshRoutes = true;
      this.#wrappedOnce = true;
      if (this.#cf && this.#cfLoaded) {
        // Re-sample fresh Cloudflare edge IPs on the next full round if all previous targets failed.
        this.#cfLoaded = false;
      }
    }
    this.#entryIdx = nextIdx;
    const next = this.#entries[this.#entryIdx];
    if (prev && next && prev !== next) {
      this.#record("switch_origin", { endpoint: `${targetLabel(prev)} -> ${targetLabel(next)}`, reason });
    }
  }

  #scheduleReconnect(reason: string): void {
    if (this.#stopped || this.#reconnectTimer) return;
    if (this.#attempt >= RECONNECT_LIMIT) {
      this.#record("reconnect_exhausted", { reason, attempt: this.#attempt });
      this.#stop(new GatewayError(this.#pinnedEdge ? "edge_unavailable" : "gateway_unavailable", "Gateway reconnect limit exceeded"));
      return;
    }
    if (this.#requests.size === 0 && !this.#attached && this.#generation === 0) {
      this.#state = "idle";
      return;
    }
    const base = this.#reconnectBaseMs * 2 ** this.#attempt++;
    const delay = Math.min(this.#reconnectMaxMs, base + Math.floor(Math.random() * base * 0.2));
    this.#state = "reconnecting";
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      this.#ensureConnected();
    }, delay);
    this.#reconnectTimer.unref?.();
    this.#record("reconnect_scheduled", { reason, delayMs: delay, attempt: this.#attempt });
  }

  #clearSocketTimers(): void {
    if (this.#attachTimer) clearTimeout(this.#attachTimer);
    if (this.#pingTimer) clearTimeout(this.#pingTimer);
    if (this.#stabilityTimer) clearTimeout(this.#stabilityTimer);
    if (this.#flushTimer) clearTimeout(this.#flushTimer);
    this.#attachTimer = this.#pingTimer = this.#stabilityTimer = this.#flushTimer = undefined;
  }

  #waitingStreams(): number {
    let waiting = 0;
    for (const req of this.#requests.values()) {
      if (req.recoveryCursor !== undefined) waiting++;
    }
    return waiting;
  }

  #maybeStable(socket: GatewaySocket): void {
    if ((!this.#attempt && !this.#authRefreshCount) || this.#socket !== socket ||
        socket.attachedAt === undefined || socket.lastPongAt === undefined ||
        performance.now() - socket.attachedAt < STABLE_AFTER_MS || this.#waitingStreams()) return;
    this.#record("recovery_stable", { attempt: this.#attempt });
    this.#attempt = 0;
    this.#authRefreshCount = 0;
  }

  #responseAdvanced(req: TrackedRequest, socket: GatewaySocket): void {
    // This address can serve traffic. That is not a reset of the connection's retry budget.
    if (this.#tried.size) this.#tried.clear();
    confirmUpload(req);
    req.awaitingResume = false;
    if (req.recoveryCursor !== undefined && req.lastRecvSeq >= req.recoveryCursor + 2) {
      req.recoveryCursor = undefined;
      this.#maybeStable(socket);
    }
  }

  #startPingLoop(socket: GatewaySocket): void {
    this.#clearSocketTimers();
    socket.nextPingAt = socket.attachedAt! + this.#pingIntervalMs;
    this.#armHeartbeat(socket);
    if (this.#attempt || this.#authRefreshCount) {
      this.#stabilityTimer = setTimeout(() => this.#maybeStable(socket), STABLE_AFTER_MS);
      this.#stabilityTimer.unref?.();
    }
  }

  #armHeartbeat(socket: GatewaySocket): void {
    if (this.#pingTimer) clearTimeout(this.#pingTimer);
    const probe = socket.probe;
    const remaining = (probe?.deadline ?? socket.nextPingAt) - performance.now();
    const delay = probe?.local ? Math.min(50, remaining) : remaining;
    this.#pingTimer = setTimeout(() => this.#heartbeat(socket), Math.max(1, Math.ceil(delay)));
    this.#pingTimer.unref?.();
  }

  #heartbeat(socket: GatewaySocket): void {
    if (socket !== this.#socket || !this.#attached) return;
    const now = performance.now();
    const pending = socket.probe;
    if (pending?.local) {
      const amount = buffered(socket.ws);
      if (amount === 0 || amount === undefined) {
        pending.local = false;
        // Losing visibility is not a drain and cannot buy another window.
        if (amount === 0) {
          pending.localWaitMs = Math.round(now - pending.startedAt);
          pending.deadline = Math.min(now + this.#pongTimeoutMs, pending.startedAt + 2 * this.#pongTimeoutMs);
        }
        this.#scheduleFlush();
      }
    }
    if (pending && now >= pending.deadline) {
      let failure = pending.local ? "local_send_blocked" : !pending.inbound ? "ping_timeout" : undefined;
      let waiting: TrackedRequest | undefined;
      if (!failure) {
        // Downstream replay cannot prove an unrelated upload or cancel made progress.
        for (const req of this.#requests.values()) {
          if (req.probeWrite > socket.pongThrough) {
            failure = "upload_timeout";
            waiting = req;
            break;
          }
        }
      }
      if (failure) {
        this.#record(failure, {
          endpoint: targetLabel(this.#entries[this.#entryIdx]!), requestId: waiting?.requestId, seq: waiting?.probeWrite,
        });
        socket.disconnect(failure);
        return;
      }
      socket.probe = undefined;
    }
    if (!socket.probe && now >= socket.nextPingAt) {
      const ts = this.#lastProbeTs = Math.max(Date.now(), this.#lastProbeTs + 1);
      const probe: Probe = {
        ts, cutoff: socket.writeSeq, startedAt: now, deadline: now + this.#pongTimeoutMs, before: buffered(socket.ws),
        timerLateMs: Math.round(now - socket.nextPingAt), local: false, inbound: false,
      };
      for (const req of this.#requests.values()) {
        req.probeWrite = req.cancelWrite || req.uploadWrite;
      }
      socket.probe = socket.lastProbe = probe;
      socket.nextPingAt = now + this.#pingIntervalMs;
      if (!this.#sendRaw(socket, encodeEnvelope({ type: "ping", ts }))) return;
      probe.after = buffered(socket.ws);
      if (socket.probe === probe && probe.after !== undefined && probe.after > 0) {
        socket.firstBlockedAt ??= now;
        probe.local = true;
      }
    }
    this.#armHeartbeat(socket);
  }

  #onPong(socket: GatewaySocket, ts?: number): void {
    const probe = socket.probe;
    if (!probe || ts !== probe.ts) return;
    socket.lastPongAt = performance.now();
    this.#tried.clear();
    // This round trip says nothing about later writes, acceptance, or cancellation.
    socket.pongThrough = probe.cutoff;
    if (probe.local) {
      probe.localWaitMs = Math.round(socket.lastPongAt - probe.startedAt);
      probe.local = false;
      this.#scheduleFlush();
    }
    socket.probe = undefined;
    this.#armHeartbeat(socket);
    this.#maybeStable(socket);
  }

  #onMessage(socket: GatewaySocket, bytes: Uint8Array): void {
    let ctrl: GatewayInboundCtrl;
    let payload: Uint8Array;
    try {
      ({ ctrl, payload } = decodeEnvelope<GatewayInboundCtrl>(bytes));
    } catch {
      this.#record("decode_error");
      socket.disconnect("decode_error");
      return;
    }
    const receivedAt = performance.now();
    if (socket.probe && receivedAt >= socket.probe.deadline) {
      this.#heartbeat(socket);
      if (socket !== this.#socket) return;
    }
    if (ctrl.type === "pong" && (!socket.probe || ctrl.ts !== socket.probe.ts)) return;
    socket.lastReceiveAt = receivedAt;
    if (socket.probe) socket.probe.inbound = true;
    const evidence = ctrl.type === "error" || ctrl.type === "stream_error" ? edgeEvidence(ctrl) : undefined;
    if (evidence) this.#record("edge_error", {
      ...evidence, requestId: ctrl.type === "stream_error" ? ctrl.request_id : undefined,
    });
    if ((ctrl.type === "error" || ctrl.type === "stream_error") && (ctrl.code === "legacy_protocol_disabled" || evidence?.edge_code === 5009) &&
        (ctrl.type === "error" || !ctrl.request_id || !this.#attached)) {
      this.#stop(new GatewayError("legacy_protocol_disabled", "legacy_protocol_disabled", evidence));
      return;
    }
    if (ctrl.type === "error" || (!this.#attached && ctrl.type !== "attach_ok")) {
      this.#stop(new GatewayError("gateway_attach_rejected", "Gateway connection rejected", evidence));
      return;
    }
    if (ctrl.type === "accepted" || ctrl.type === "stream_state" || ctrl.type === "resp_head" || ctrl.type === "resp_body") {
      const req = this.#requests.get(ctrl.request_id);
      if (req?.repaired && !req.sentOverWs) {
        // A contradictory receipt raced the queued full replacement. Stop
        // before another head consumes the inference's remaining budget.
        this.#finishWithError(req, new GatewayError("gateway_base_conflict", "Conflicting gateway repair evidence"));
        return;
      }
    }
    switch (ctrl.type) {
      case "pong": {
        this.#onPong(socket, ctrl.ts);
        return;
      }
      case "attach_ok": {
        if (this.#attached) return;
        if (!Number.isSafeInteger(ctrl.generation) || ctrl.generation < 1 ||
          ctrl.connection_id !== this.#connectionId) {
          socket.disconnect("invalid_attach_generation");
          return;
        }
        if (ctrl.server_boot_id && ctrl.server_boot_id === this.#serverBootId && ctrl.generation <= this.#generation) {
          this.#stop(new GatewayError("gateway_stale_generation", "Gateway attach did not advance generation"));
          return;
        }
        const target = this.#entries[this.#entryIdx]!;
        if ((ctrl.edge_id !== undefined && target.edgeId && ctrl.edge_id !== target.edgeId) ||
            (ctrl.delta_version === 1 && (typeof ctrl.edge_id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(ctrl.edge_id)))) {
          this.#bases.restore();
          this.#mismatch = target.origin.origin;
          this.#loadRoutes = this.#refreshRoutes = true;
          socket.disconnect("edge_identity_mismatch");
          return;
        }
        this.#edgeId = ctrl.delta_version === 1 ? ctrl.edge_id : undefined;
        this.#bases.restore(this.#edgeId, ctrl.contexts);
        this.#generation = ctrl.generation;
        this.#serverBootId = typeof ctrl.server_boot_id === "string" ? ctrl.server_boot_id : undefined;
        for (const req of this.#requests.values()) {
          if ((req.sentOverWs || req.repaired) && (req.sentServerBootId !== this.#serverBootId ||
              (!req.sentServerBootId && (req.metadata || this.#edgeId)))) {
            this.#record("req_boot_changed", { requestId: req.requestId, seq: req.lastRecvSeq });
            this.#finishWithError(req, new GatewayError("gateway_boot_changed", "Gateway restarted; execution status unknown"));
          }
        }
        if (socket !== this.#socket) return;
        this.#attached = true;
        socket.attachedAt = performance.now();
        this.#state = "attached";
        this.#maxFrame = ctrl.limits?.max_frame_bytes ?? DEFAULT_MAX_FRAME_BYTES;
        this.#maxBody = ctrl.limits?.max_body_bytes ?? Infinity;
        this.#chunkBytes = Math.min(this.#chunkBytes, Math.max(1, this.#maxFrame - 1024));
        const bootId = this.#serverBootId;
        this.#record("attach_ok", {
          endpoint: targetLabel(this.#entries[this.#entryIdx]!),
          ...(bootId ? { serverBootId: diagnosticId(bootId) } : {}),
        });
        this.#startPingLoop(socket);

        // Rebuild intent from live requests. Never transfer the old socket's queued ACKs.
        for (const req of this.#requests.values()) {
          if (req.cancelRequested && req.sentOverWs && req.state !== "done") {
            this.#ctrlQueue.push({ type: "cancel", request_id: req.requestId, reason: req.cancelReason });
          }
        }
        if (this.#flushControls(socket)) this.#scheduleFlush();
        return;
      }
      case "base_ok": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req || req.sentSocket !== socket || !req.metadata?.retain ||
            this.#writers.get(req.contextId) !== req) return;
        if (!req.eofSubmitted || ctrl.context_id !== req.contextId || ctrl.revision !== req.requestId) {
          this.#finishWithError(req, new GatewayError("gateway_invalid_base", "Invalid gateway base acknowledgement"));
          return;
        }
        confirmUpload(req);
        if (req.cancelRequested) return;
        this.#bases.publish(req.contextId, req.requestId, req.body);
        this.#record("base_ok", { requestId: req.requestId });
        req.body = EMPTY_BODY;
        this.#releaseWriter(req);
        return;
      }
      case "base_miss": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req || req.cancelRequested) return;
        if (req.sentSocket !== socket || req.metadata?.encoding !== "delta" || req.repaired || !req.eofSubmitted ||
            ctrl.forwarded !== false || req.serverAccepted || req.awaitingResume || this.#writers.get(req.contextId) !== req) {
          this.#finishWithError(req, new GatewayError("gateway_base_conflict", "Gateway upload outcome unknown"));
          return;
        }
        req.repaired = true;
        confirmUpload(req);
        req.sentOverWs = false;
        req.eofSubmitted = false;
        req.verified = undefined;
        req.nextUploadSeq = 0;
        req.state = "queued";
        this.#uploadRing.push(req.requestId);
        this.#scheduleFlush();
        return;
      }
      case "accepted": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req?.sentOverWs || req.state === "done") return;
        const state = ctrl.state;
        if ((state !== "running" && state !== "uploading") ||
            (state === "running" && !req.eofSubmitted) ||
            (state === "uploading" && (req.state === "running" || req.headDelivered))) {
          this.#finishWithError(req, new GatewayError("gateway_upload_unknown", "Inconsistent gateway acceptance"));
          return;
        }
        req.serverAccepted = true;
        confirmUpload(req, state === "uploading");
        if (req.eofSubmitted) {
          this.#releaseWriter(req);
          if (state === "running" || req.metadata) req.body = EMPTY_BODY;
        }
        this.#record("accepted", { requestId: req.requestId, reason: state });
        if (!req.cancelRequested && !req.headDelivered) {
          req.state = state === "uploading" ? "accepted_uploading" : "running";
        }
        return;
      }
      case "stream_state": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req?.sentOverWs || req.state === "done") return;
        const state = ctrl.state;
        if (state !== "uploading" && state !== "pending" && state !== "gap" && state !== "unknown") return;
        req.serverAccepted ||= state !== "unknown";
        this.#record("stream_state", { requestId: req.requestId, reason: state });
        if (state === "uploading") {
          if (req.cancelRequested) return;
          // Edge derives its own full-body chunks after validating EOF.
          // That cursor never describes the client-to-Edge upload.
          const ack = ctrl.req_ack_seq;
          if (!req.awaitingResume || req.metadata || this.#edgeId || req.headDelivered || req.state === "running" ||
              ctrl.latest_seq !== undefined ||
              ack === undefined || !Number.isSafeInteger(ack) || ack < req.resumeAck || ack >= req.nextUploadSeq ||
              (ack + 1) * req.chunkSize >= req.body.byteLength || req.chunkSize > this.#chunkBytes ||
              req.originalDigest !== bodyDigest(req.body)) {
            this.#finishWithError(req, new GatewayError("gateway_upload_unknown", "Gateway upload cursor cannot be resumed"));
            return;
          }
          req.awaitingResume = false;
          req.state = "accepted_uploading";
          req.resumeAck = ack;
          req.eofSubmitted = false;
          req.nextUploadSeq = ack + 1;
          if (!this.#uploadRing.includes(req.requestId)) this.#uploadRing.unshift(req.requestId);
          this.#record("req_resume_upload", { requestId: req.requestId, seq: req.nextUploadSeq });
          this.#scheduleFlush();
          return;
        }
        if (state === "pending") {
          if (ctrl.latest_seq !== undefined && (!Number.isSafeInteger(ctrl.latest_seq) || ctrl.latest_seq < req.lastRecvSeq)) {
            this.#finishWithError(req, new GatewayError("gateway_seq_mismatch", "Inconsistent gateway response cursor"));
            return;
          }
          confirmUpload(req);
          this.#removeUpload(req.requestId);
          this.#releaseWriter(req);
          req.body = EMPTY_BODY;
          req.patch = undefined;
          req.awaitingResume = false;
          if (!req.cancelRequested) {
            if (!req.headDelivered) req.state = "running";
            req.recoveryCursor = undefined;
            this.#tried.clear();
            this.#maybeStable(socket);
          }
          this.#record("req_resume_pending", { requestId: req.requestId, ...(ctrl.latest_seq !== undefined ? { seq: ctrl.latest_seq } : {}) });
          return;
        }
        if (state === "gap") {
          this.#record("req_gap", { requestId: req.requestId, ...(ctrl.latest_seq !== undefined ? { seq: ctrl.latest_seq } : {}) });
          this.#finishWithError(req, new GatewayError("gateway_replay_gap", "Server replay buffer overflowed while disconnected"));
          return;
        }
        this.#record("req_unknown", { requestId: req.requestId, reason: req.cancelRequested ? "cancelling" : "rejected" });
        // The attach result can precede the answer to the new generation's cancel.
        if (!req.cancelRequested) this.#finishWithError(req, new GatewayError("gateway_stream_unknown", "Request is unknown to gateway on reconnect"));
        return;
      }
      case "resp_head": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req?.sentOverWs || req.state === "done") return;
        req.serverAccepted = true;
        if (req.cancelRequested) return;
        if (req.headDelivered && ctrl.seq === 1) return;
        if (ctrl.seq !== 1 || req.lastRecvSeq !== 0) {
          this.#finishWithError(req, new GatewayError("gateway_seq_mismatch", "Invalid gateway response head sequence"));
          return;
        }
        this.#releaseWriter(req);
        req.body = EMPTY_BODY;
        this.#removeUpload(req.requestId);
        req.lastRecvSeq = ctrl.seq;
        this.#responseAdvanced(req, socket);
        req.headDelivered = true;
        req.state = "streaming";
        if (Number.isInteger(ctrl.status) && ctrl.status >= 400 && ctrl.status < 600) {
          this.#record("chorus_response", { requestId: req.requestId, code: ctrl.status });
        }
        req.unackedFrames++;
        this.#maybeAck(req, false);
        try { req.sink.onHead(ctrl.status, ctrl.headers); } catch { this.#sinkError(req.requestId); }
        return;
      }
      case "resp_body": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req?.sentOverWs || req.state === "done") return;
        req.serverAccepted = true;
        if (req.cancelRequested) return;
        if (ctrl.seq <= req.lastRecvSeq) return;
        if (!req.headDelivered) {
          this.#finishWithError(req, new GatewayError("gateway_seq_mismatch", "Gateway response body arrived before its head"));
          return;
        }
        if (ctrl.seq !== req.lastRecvSeq + 1) {
          this.#finishWithError(req, new GatewayError("gateway_seq_mismatch", "Invalid gateway response sequence"));
          return;
        }
        req.lastRecvSeq = ctrl.seq;
        this.#responseAdvanced(req, socket);
        req.unackedFrames++;
        req.unackedBytes += payload.byteLength;
        this.#maybeAck(req, ctrl.eof);
        if (ctrl.eof) {
          this.#record("req_complete", { requestId: req.requestId, seq: req.lastRecvSeq });
          this.#finish(req);
        }
        try { req.sink.onBody(payload, ctrl.eof); } catch { this.#sinkError(req.requestId); }
        return;
      }
      case "stream_error": {
        if (ctrl.code === "legacy_protocol_disabled" || evidence?.edge_code === 5009) {
          this.#draining = new GatewayError("legacy_protocol_disabled", "legacy_protocol_disabled", evidence);
          for (const queued of this.#requests.values()) {
            if (!queued.sentOverWs) this.#finishWithError(queued, this.#draining);
          }
        }
        const req = this.#requests.get(ctrl.request_id);
        if (!req || req.state === "done") {
          if (!ctrl.request_id) this.#stop(new GatewayError("gateway_protocol_error", "Gateway protocol error", evidence));
          return;
        }
        if (ctrl.code === "credential_expired" && req.sentSocket === socket && ctrl.seq === undefined) {
          // The failed request is terminal. Only future work can use a refreshed grant.
          if (this.#tokenManager) {
            this.#refreshRequired = true;
            this.#rotateCredential(socket);
          } else {
            this.#draining = new GatewayError("gateway_auth_forbidden", "Gateway credential expired");
            for (const queued of this.#requests.values()) {
              if (!queued.sentOverWs) this.#finishWithError(queued, this.#draining);
            }
          }
        }
        if (ctrl.seq !== undefined && ctrl.seq <= req.lastRecvSeq) return;
        if (ctrl.seq !== undefined && ctrl.seq !== req.lastRecvSeq + 1) {
          this.#finishWithError(req, new GatewayError("gateway_seq_mismatch", "Invalid gateway terminal sequence"));
          return;
        }
        if (ctrl.seq !== undefined) {
          req.lastRecvSeq = ctrl.seq;
          this.#ctrlQueue.push({ type: "ack", request_id: req.requestId, seq: ctrl.seq });
          this.#scheduleFlush();
        }
        // Only the local first-send boundary can establish gateway_not_sent.
        const code = typeof ctrl.code === "string" && ctrl.code !== "gateway_not_sent" && isDiagnosticId(ctrl.code)
          ? ctrl.code : "gateway_error";
        this.#finishWithError(req, new GatewayError(code, `Gateway stream failed (${code})`, evidence));
        return;
      }
      case "cancel_ack": {
        const req = this.#requests.get(ctrl.request_id);
        if (!req?.cancelRequested || !req.cancelWrite) return;
        if (ctrl.state !== "cancelled" && ctrl.state !== "already_finished" && ctrl.state !== "unknown") return;
        this.#record("cancel_ack", { requestId: req.requestId, reason: ctrl.state });
        this.#finish(req);
        this.#notifyCancelAck(req, ctrl.state);
        return;
      }
      default:
        this.#record("protocol_error", { reason: "unknown_control" });
        socket.disconnect("unknown_control");
        return;
    }
  }

  #maybeAck(req: TrackedRequest, force: boolean): void {
    if (force || req.unackedFrames >= 8 || req.unackedBytes >= 128 * 1024) {
      req.unackedFrames = 0;
      req.unackedBytes = 0;
      this.#ctrlQueue.push({ type: "ack", request_id: req.requestId, seq: req.lastRecvSeq });
      this.#scheduleFlush();
    }
  }

  #removeUpload(requestId: string): void {
    const i = this.#uploadRing.indexOf(requestId);
    if (i !== -1) this.#uploadRing.splice(i, 1);
  }

  #releaseWriter(req: TrackedRequest): void {
    if (this.#writers.get(req.contextId) !== req) return;
    this.#writers.delete(req.contextId);
    if (this.#stopped) return;
    for (const next of this.#requests.values()) {
      if (next !== req && next.contextId === req.contextId && next.state === "queued") {
        this.#writers.set(req.contextId, next);
        this.#uploadRing.push(next.requestId);
        this.#scheduleFlush();
        break;
      }
    }
  }

  #endRotationWait(req: TrackedRequest, reason: "sent" | "cancelled" | "not_sent"): void {
    if (req.rotationWaitAt === undefined) return;
    this.#record("rotation_wait", {
      requestId: req.requestId, reason, delayMs: Math.round(performance.now() - req.rotationWaitAt),
    });
    req.rotationWaitAt = undefined;
  }

  #finish(req: TrackedRequest): void {
    this.#endRotationWait(req, req.cancelRequested && req.cancelReason !== "signal_timeout" ? "cancelled" : "not_sent");
    req.state = "done";
    this.#requests.delete(req.requestId);
    this.#removeUpload(req.requestId);
    this.#releaseWriter(req);
    const socket = this.#socket;
    if (socket && req.recoveryCursor !== undefined) this.#maybeStable(socket);
    if (socket?.rotating) this.#scheduleFlush();
    if (this.#draining && !this.#requests.size) this.#stop(this.#draining);
  }

  #sinkError(requestId: string): void {
    this.#record("sink_error", { requestId });
  }

  #notifyError(requestId: string, sink: GatewayStreamSink, error: Error): void {
    try { sink.onError(error); } catch { this.#sinkError(requestId); }
  }

  #notifyCancelAck(req: TrackedRequest, state: Extract<GatewayInboundCtrl, { type: "cancel_ack" }>["state"]): void {
    try { req.sink.onCancelAck?.(state); } catch { this.#sinkError(req.requestId); }
  }

  #finishWithError(req: TrackedRequest, err: Error): void {
    if (this.#requests.get(req.requestId) !== req) return;
    this.#record("req_failed", {
      requestId: req.requestId, seq: req.lastRecvSeq,
      reason: req.cancelRequested ? "cancel_requested" : !req.sentOverWs && !req.repaired ? "not_sent" :
        req.serverAccepted ? "accepted_undelivered" : !req.eofSubmitted ? "upload_interrupted" : "unknown",
    });
    this.#finish(req);
    if (!req.cancelRequested) {
      this.#notifyError(req.requestId, req.sink, err);
    }
  }

  #scheduleFlush(): void {
    if (this.#flushScheduled) return;
    this.#flushScheduled = true;
    queueMicrotask(() => {
      this.#flushScheduled = false;
      this.#flushOutbound();
    });
  }

  #flushControls(socket: GatewaySocket): boolean {
    while (this.#ctrlQueue.length > 0) {
      const ctrl = this.#ctrlQueue.shift()!;
      if (ctrl.type === "cancel") {
        const req = this.#requests.get(ctrl.request_id);
        if (!req?.cancelRequested) continue;
        req.cancelWrite = ++socket.writeSeq;
      }
      if (!this.#sendRaw(socket, encodeEnvelope(ctrl))) return false;
    }
    return true;
  }

  #resumeFlush(socket: GatewaySocket, delay: number): void {
    if (this.#flushTimer) return;
    this.#flushTimer = setTimeout(() => {
      if (socket !== this.#socket) return;
      this.#flushTimer = undefined;
      this.#scheduleFlush();
    }, delay);
  }

  #flushOutbound(): void {
    const socket = this.#socket;
    if (!socket || !this.#attached || socket.ws.readyState !== WebSocket.OPEN) return;
    if (!this.#flushControls(socket)) return;
    if (socket.rotating) {
      // All terminal ACKs were handed to this socket before checking the drain barrier.
      let active = false;
      for (const req of this.#requests.values()) {
        if (req.sentOverWs) { active = true; break; }
      }
      if (!active) {
        socket.disconnect("credential_rotated");
        return;
      }
    }

    // Priority 2: round-robin one chunk per active request upload so big bodies never starve concurrent requests.
    const maxBatch = 8;
    let sent = 0;
    while (this.#uploadRing.length > 0 && sent < maxBatch) {
      // A pending timer may be late because a previous packet was expensive to prepare.
      const now = performance.now();
      if (now >= (socket.probe?.deadline ?? socket.nextPingAt)) this.#heartbeat(socket);
      if (this.#socket !== socket || socket.probe?.local) return;
      if ((buffered(socket.ws) ?? 0) > 2 * DEFAULT_MAX_FRAME_BYTES) {
        socket.firstBlockedAt ??= now;
        this.#resumeFlush(socket, 10);
        return;
      }
      const id = this.#uploadRing.shift()!;
      const req = this.#requests.get(id);
      if (!req || req.state === "done" || req.cancelRequested || req.awaitingResume) continue;

      if (this.#expiresAt !== undefined && Date.now() >= this.#expiresAt) {
        // An unfinished upload needs an authenticated takeover, not a grace period.
        if (req.sentOverWs) {
          socket.disconnect("reauth_required");
          return;
        }
        this.#rotateCredential(socket);
      }
      if (!req.sentOverWs && req.nextUploadSeq === 0) {
        if (this.#tokenManager && req.verified !== socket) {
          if (req.checking !== socket) void this.#verifyUpload(req, socket);
          continue;
        }
        // Park in #writers until the next dial; no second queue or repeated polling.
        if (socket.rotating) continue;
        if (req.body.byteLength > this.#maxBody) {
          this.#finishWithError(req, new GatewayError("gateway_body_limit", "Gateway body exceeds upload limit"));
          continue;
        }
        req.chunkSize = this.#chunkBytes;
        req.patch = undefined;
        // Only a legacy, unencoded upload can reuse our chunk boundaries.
        // Keep its original fingerprint across takeovers; a full repair must
        // likewise match the exact body whose delta was rejected.
        const digest = this.#edgeId || req.body.byteLength > req.chunkSize ? bodyDigest(req.body) : undefined;
        if (req.repaired && (!this.#edgeId || digest !== req.metadata?.body_digest)) {
          this.#finishWithError(req, new GatewayError("gateway_base_conflict", "Gateway repair body cannot be verified"));
          continue;
        }
        req.originalDigest = digest;
        if (this.#edgeId) {
          const base = req.retain && !req.repaired ? this.#bases.get(req.contextId) : undefined;
          req.patch = base ? encodeDelta(base.body, req.body) : undefined;
          req.metadata = {
            context_id: req.contextId,
            encoding: req.patch ? "delta" : "full",
            ...(req.patch && base ? { base_revision: base.revision } : {}),
            body_length: req.body.byteLength,
            body_digest: digest!,
            retain: req.retain,
          };
        }
        const upload = req.patch ?? req.body;
        const end = Math.min(req.chunkSize, upload.byteLength);
        const slice = upload.subarray(0, end);
        const eof = end >= upload.byteLength;
        const packet = encodeEnvelope(
            {
              type: "req_head",
              ...req.metadata,
              request_id: req.requestId,
              method: req.method,
              path: req.path,
              headers: req.headers,
              eof,
            },
            slice,
          );
        if (packet.byteLength > this.#maxFrame) {
          this.#finishWithError(req, new GatewayError("gateway_frame_limit", "Gateway frame exceeds upload limit"));
          continue;
        }
        const write = () => {
          // A throw or close from send() is not proof of non-delivery.
          // Register the original cursor *before* handing the frame to WS.
          req.sentOverWs = true;
          req.sentSocket = socket;
          req.headWrite = req.uploadWrite = ++socket.writeSeq;
          this.#endRotationWait(req, "sent");
          req.sentServerBootId = this.#serverBootId;
          req.nextUploadSeq = 1;
          req.eofSubmitted = eof;
          req.state = "submitted";
          if (req.metadata?.retain) this.#bases.forget(req.contextId);
          if (eof) req.patch = undefined;
          return this.#sendRaw(socket, packet);
        };
        let ok = false;
        if (req.permit) {
          try {
            const blocked = inferenceStore(this.#dataDir).send(req.permit, () => ok = write());
            if (blocked) {
              this.#finish(req);
              req.sink.onHead(blocked.status, Array.from(blocked.headers.entries()));
              void blocked.arrayBuffer().then(body => req.sink.onBody(new Uint8Array(body), true));
              continue;
            }
          } catch (error) {
            this.#finishWithError(req, error instanceof Error ? error : new Error(String(error)));
            continue;
          }
        } else ok = write();
        if (!ok || this.#socket !== socket) return;
        sent++;
        if (!eof && !req.cancelRequested && !req.headDelivered && this.#requests.get(id) === req) this.#uploadRing.push(id);
        this.#record("req_sent", { requestId: req.requestId, seq: req.headWrite });
      } else {
        const chunkSize = req.chunkSize;
        const upload = req.patch ?? req.body;
        const seq = req.nextUploadSeq;
        const start = seq * chunkSize;
        const end = Math.min(start + chunkSize, upload.byteLength);
        const slice = upload.subarray(start, end);
        const eof = end >= upload.byteLength;
        req.nextUploadSeq = seq + 1;
        req.uploadWrite = ++socket.writeSeq;
        if (eof) {
          req.eofSubmitted = true;
          req.patch = undefined;
        }
        const ok = this.#sendRaw(
          socket,
          encodeEnvelope({ type: "req_body", request_id: req.requestId, seq, eof }, slice),
        );
        if (!ok || this.#socket !== socket) return;
        if (!eof && !req.cancelRequested && !req.headDelivered && this.#requests.get(id) === req) this.#uploadRing.push(id);
        sent++;
      }

      if (!this.#flushControls(socket)) return;
    }
    // Yield to inbound cancels/close frames between batches and bound the
    // writer backlog on slow links rather than spinning the microtask queue.
    if (this.#uploadRing.length > 0) this.#resumeFlush(socket, 0);
  }

  #sendRaw(socket: GatewaySocket, bytes: Uint8Array<ArrayBuffer>): boolean {
    if (this.#socket !== socket) return false;
    try {
      if (socket.ws.readyState === WebSocket.OPEN) {
        socket.ws.send(bytes);
        if (this.#socket !== socket) return false;
        socket.lastEnqueueAt = performance.now();
        socket.enqueuedBytes += bytes.byteLength;
        const amount = buffered(socket.ws);
        if (amount !== undefined) socket.bufferedPeak = Math.max(amount, socket.bufferedPeak ?? 0);
        return true;
      }
      socket.disconnect("ws_send_closed");
    } catch {
      socket.disconnect("ws_send_error");
    }
    return false;
  }
}
