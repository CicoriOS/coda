// Local IPC bridge between an omp CLI process and the shared `cgsconnect` daemon GatewayMuxClient (ADR 0064).
// Important invariant: closing the local IPC tunnel (CLI exit or crash) NEVER sends `CANCEL` to the server;
// only an explicit `AbortSignal` triggers `ipc_abort` -> `CANCEL`.
import { randomUUID } from "node:crypto";
import { edgeEvidence } from "@cgscli/wire";
import { gatewayMetadata, permits, type GatewayMetadata, type Permit } from "../providers/inference.ts";
import type { CloudflarePreset } from "../router/cloudflare.ts";
import { createGatewayResponse, gatewayAbortError } from "./response.ts";
import {
  diagnosticId,
  GatewayError,
  type GatewayMuxClient,
  type GatewayRequestSpec,
} from "./client.ts";
import {
  DEFAULT_CHUNK_BYTES,
  INFER_CHANNEL_PREFIX,
  IpcPacketReader,
  decodeEnvelope,
  encodeEnvelope,
  encodeIpcPacket,
  type HeaderPair,
  type IpcGatewayCtrl,
} from "./wire.ts";

export interface DaemonTunnelLike {
  readonly closed?: boolean;
  send(data: string | Uint8Array): boolean;
  drained?(): Promise<void>;
  start(onData: (chunk: Uint8Array) => void, onClose: (reason?: string | null) => void): void;
  close(): void;
}

export interface DaemonGatewayBridgeOptions {
  agentDir: string;
  dataDir?: string;
  upstream: string[];
  cloudflare?: CloudflarePreset;

  env?: NodeJS.ProcessEnv;
  log?: (msg: string) => void;
  openTunnel: () => Promise<DaemonTunnelLike>;
}

export interface DaemonGatewayTransport {
  fetch(req: Request): Promise<Response>;
  close(): void;
}

interface IpcConnection {
  tunnel?: DaemonTunnelLike;
  writer?: TunnelWriter;
  attached: boolean;
  ended: boolean;
  error?: Error;
  waiters: Set<ReturnType<typeof Promise.withResolvers<DaemonTunnelLike>>>;
  pending: Map<string, ReturnType<typeof createGatewayResponse>>;
}
function closedTransport(): GatewayError {
  return new GatewayError("gateway_closed", "Daemon gateway transport closed");
}

function closeTunnel(tunnel: DaemonTunnelLike): void {
  try { tunnel.close(); } catch { /* disconnected; preserve the original failure */ }
}

function closedIpcError(): GatewayError {
  return new GatewayError("daemon_ipc_closed", "Daemon gateway IPC send failed");
}

class TunnelWriter {
  #queue: Promise<void> | null = null;

  constructor(
    private readonly tunnel: DaemonTunnelLike,
    private readonly isClosed: () => boolean,
  ) {}

  send(ctrl: IpcGatewayCtrl, payload?: Uint8Array, signal?: AbortSignal): Promise<void> | null {
    const packet = encodeIpcPacket(encodeEnvelope(ctrl, payload));
    if (!this.#queue) {
      if (this.tunnel.closed || this.isClosed()) throw closedIpcError();
      if (this.tunnel.send(packet)) return null;
      if (this.tunnel.closed || this.isClosed() || typeof this.tunnel.drained !== "function") {
        throw closedIpcError();
      }
      const pending = this.#waitDrained();
      this.#track(pending);
      return pending;
    }
    const pending = this.#queue.then(async () => {
      if (this.tunnel.closed || this.isClosed()) throw closedIpcError();
      // A deadline can expire behind another request's drain. Do not submit
      // a stale head (or complete a staged body) just to cancel it afterwards.
      if (signal?.aborted) return;
      if (this.tunnel.send(packet)) return;
      if (this.tunnel.closed || this.isClosed() || typeof this.tunnel.drained !== "function") {
        throw closedIpcError();
      }
      await this.#waitDrained();
    });
    this.#track(pending);
    return pending;
  }

  #track(pending: Promise<void>): void {
    const clear = () => {
      if (this.#queue === pending) this.#queue = null;
    };
    this.#queue = pending;
    void pending.then(clear, clear);
  }

  async #waitDrained(): Promise<void> {
    await this.tunnel.drained!();
    if (this.tunnel.closed || this.isClosed()) throw closedIpcError();
  }
}

async function waitForReady(connection: IpcConnection, signal: AbortSignal): Promise<DaemonTunnelLike> {
  if (signal.aborted) throw gatewayAbortError(signal);
  if (connection.error) throw connection.error;
  const waiter = Promise.withResolvers<DaemonTunnelLike>();
  const abort = () => waiter.reject(gatewayAbortError(signal));
  connection.waiters.add(waiter);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await waiter.promise;
  } finally {
    connection.waiters.delete(waiter);
    signal.removeEventListener("abort", abort);
  }
}

function collectProxyEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["PI_PROXY", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) {
    const v = env[k];
    if (typeof v === "string" && v !== "") out[k] = v;
  }
  return out;
}

export function createDaemonGatewayTransport(o: DaemonGatewayBridgeOptions): DaemonGatewayTransport {
  let connection: IpcConnection | undefined;
  let closed = false;
  let unavailable: GatewayError | undefined;

  const dropTunnel = (target: IpcConnection, error: Error, close = true) => {
    if (connection !== target) return;
    connection = undefined;
    target.ended = true;
    target.error = error;
    for (const waiter of target.waiters) waiter.reject(error);
    target.waiters.clear();
    for (const req of target.pending.values()) req.onError(error);
    if (close && target.tunnel) closeTunnel(target.tunnel);
  };

  const connect = async (target: IpcConnection) => {
    try {
      const t = await o.openTunnel();
      if (connection !== target) {
        closeTunnel(t);
        return;
      }
      const writer = new TunnelWriter(t, () => target.ended || connection !== target);
      target.tunnel = t;
      target.writer = writer;
      const reader = new IpcPacketReader();

      t.start(
        (chunk) => {
          if (connection !== target) return;
          try {
            reader.push(chunk, (packet) => {
              if (connection !== target) return;
              const { ctrl, payload } = decodeEnvelope<IpcGatewayCtrl>(packet);
              switch (ctrl.type) {
                case "ipc_hello_ok":
                  target.attached = true;
                  for (const waiter of target.waiters) waiter.resolve(t);
                  target.waiters.clear();
                  break;
                case "resp_head":
                  target.pending.get(ctrl.request_id)?.onHead(ctrl.status, ctrl.headers);
                  break;
                case "resp_body":
                  target.pending.get(ctrl.request_id)?.onBody(payload, ctrl.eof);
                  break;
                case "stream_error": {
                  const response = target.pending.get(ctrl.request_id);
                  if (!response && ctrl.code === "gateway_not_sent") {
                    // A real IPC round trip normally loses the race to the
                    // local deadline. Never reopen the completed invocation.
                    try {
                      o.log?.(`gateway ipc_abort_late req=${diagnosticId(ctrl.request_id)} (gateway_not_sent)`);
                    } catch { /* diagnostics must not close another caller's tunnel */ }
                    break;
                  }
                  const error = new GatewayError(ctrl.code, ctrl.message, edgeEvidence(ctrl),
                    ctrl.origin === "chorus" ? "chorus" : undefined);
                  if (GatewayError.isUnavailable(error)) unavailable = error;
                  response?.onError(error);
                  break;
                }
              }
            });
          } catch (e) {
            dropTunnel(target, e instanceof Error ? e : new Error(String(e)));
          }
        },
        () => {
          const err = new GatewayError("daemon_ipc_closed", target.attached ? "Daemon gateway IPC closed after hello" : "Daemon gateway IPC closed");
          dropTunnel(target, err, false);
        },
      );

      if (connection === target) {
        const wait = writer.send({
          type: "ipc_hello",
          agentDir: o.agentDir,
          ...(o.dataDir ? { dataDir: o.dataDir } : {}),
          upstream: o.upstream,
          ...(o.cloudflare ? { cloudflare: o.cloudflare } : {}),
          env: collectProxyEnv(o.env ?? process.env),
        });
        if (wait) await wait;
      }
    } catch (e) {
      dropTunnel(target, e instanceof Error ? e : new Error(String(e)));
    }
  };

  return {
    async fetch(req: Request): Promise<Response> {
      if (req.signal.aborted) throw gatewayAbortError(req.signal);
      if (closed) throw closedTransport();
      if (unavailable) throw unavailable;
      const credential = req.headers.get("authorization");
      if (credential && !/^Bearer cgc_/i.test(credential)) {
        throw new GatewayError("gateway_auth_forbidden", "A Chorus device credential is required");
      }
      const u = new URL(req.url);
      const headers: HeaderPair[] = [];
      req.headers.forEach((value, key) => {
        if (!/^(?:authorization|host|cookie|content-length|proxy-authorization|x-api-key|x-goog-api-key|x-cgs-edge-.*)$/i.test(key)) {
          headers.push([key, value]);
        }
      });
      const body = req.body ? new Uint8Array(await req.arrayBuffer()) : new Uint8Array(0);
      if (req.signal.aborted) throw gatewayAbortError(req.signal);
      if (closed) throw closedTransport();

      // Only a cached tunnel known to be dead *before* this request is
      // enqueued can be replaced. A send or drain failure is ambiguous.
      if (connection?.tunnel?.closed) dropTunnel(connection, closedIpcError(), false);
      const target: IpcConnection = connection ?? { attached: false, ended: false, waiters: new Set(), pending: new Map() };
      if (!connection) {
        connection = target;
        void connect(target);
      }
      if (!target.attached) await waitForReady(target, req.signal);
      if (req.signal.aborted) throw gatewayAbortError(req.signal);
      // A close racing the hello acknowledgement must not publish or use the dead tunnel.
      if (target.error) throw target.error;
      const writer = target.writer!;
      const requestId = randomUUID();
      const pending = target.pending;
      const response = createGatewayResponse(req, () => {
        // Only an explicit signal abort sends ipc_abort; close and reader.cancel only detach locally.
        try {
          const reason = req.signal.reason?.name === "TimeoutError" ? "signal_timeout" : "signal_aborted";
          const wait = writer.send({ type: "ipc_abort", request_id: requestId, reason });
          if (wait) void wait.catch(() => dropTunnel(target, closedIpcError()));
        } catch {
          dropTunnel(target, closedIpcError());
        }
      }, () => pending.delete(requestId));
      pending.set(requestId, response);

      const firstEnd = Math.min(DEFAULT_CHUNK_BYTES, body.byteLength);
      // A rejected drain may happen after the daemon submitted the entire
      // request. Never reopen/retry this operation, even on a reused tunnel.
      const upload = async () => {
        const headWait = writer.send({
          type: "req_head",
          permit: permits.get(req),
          metadata: gatewayMetadata.get(req),
          request_id: requestId,
          method: req.method.toUpperCase(),
          path: `${u.pathname}${u.search}`,
          headers,
          eof: firstEnd >= body.byteLength,
        }, body.subarray(0, firstEnd), req.signal);
        if (headWait) await headWait;
        let seq = 1;
        for (let off = firstEnd; off < body.byteLength && pending.has(requestId); off += DEFAULT_CHUNK_BYTES) {
          const end = Math.min(off + DEFAULT_CHUNK_BYTES, body.byteLength);
          const bodyWait = writer.send({ type: "req_body", request_id: requestId, seq: seq++, eof: end >= body.byteLength },
            body.subarray(off, end), req.signal);
          if (bodyWait) await bodyWait;
        }
      };
      // Neither a blocked write nor the eventual ipc_abort receipt owns
      // the caller's deadline. The writer still serializes the shared tunnel.
      void upload().catch(error => {
        dropTunnel(target, error instanceof GatewayError ? error : new GatewayError("daemon_ipc_closed", "Daemon gateway IPC write threw"));
      });
      return response.promise;
    },
    close() {
      if (closed) return;
      closed = true;
      if (connection) dropTunnel(connection, closedTransport());
    },
  };
}

/** Daemon-side handler for one `infer:` local IPC tunnel attached to `RemoteUnit`. */
export class DaemonInferChannel {
  readonly #tunnel: DaemonTunnelLike;
  readonly #writer: TunnelWriter;
  readonly #resolveClient: (hello: Extract<IpcGatewayCtrl, { type: "ipc_hello" }>) => GatewayMuxClient;
  readonly #onClose: () => void;
  readonly #reader = new IpcPacketReader();
  readonly #uploads = new Map<string, { method: string; path: string; headers: HeaderPair[]; chunks: Uint8Array[]; nextSeq: number; permit?: Permit; metadata?: GatewayMetadata }>();
  readonly #attachedRequests = new Map<string, { cancel: ReturnType<GatewayMuxClient["submit"]>["cancel"]; nextSeq: number }>();
  #client: GatewayMuxClient | null = null;
  #hello: Extract<IpcGatewayCtrl, { type: "ipc_hello" }> | null = null;
  #ended = false;
  constructor(
    tunnel: DaemonTunnelLike,
    resolveClient: (hello: Extract<IpcGatewayCtrl, { type: "ipc_hello" }>) => GatewayMuxClient,
    onClose: () => void,
  ) {
    this.#tunnel = tunnel;
    this.#onClose = onClose;
    this.#writer = new TunnelWriter(tunnel, () => this.#ended);
    this.#resolveClient = resolveClient;
  }

  start(): void {
    try {
      this.#tunnel.start(
        (chunk) => {
          if (this.#ended) return;
          try {
            this.#reader.push(chunk, (packet) => this.#handlePacket(packet));
          } catch {
            this.shutdown();
          }
        },
        () => this.#detach(),
      );
    } catch {
      this.shutdown();
    }
  }

  shutdown(): void {
    if (this.#ended) return;
    this.#detach();
    closeTunnel(this.#tunnel);
  }

  uses(client: GatewayMuxClient): boolean {
    return this.#client === client;
  }

  #detach(): void {
    if (this.#ended) return;
    this.#ended = true;
    // Intentional: local IPC teardown only stops forwarding to this dead CLI; NEVER cancels in-flight upstream requests!
    this.#uploads.clear();
    this.#attachedRequests.clear();
    this.#client = null;
    this.#hello = null;
    try { this.#onClose(); } catch { /* owner teardown must not escape the tunnel callback */ }
  }

  #send(ctrl: IpcGatewayCtrl, payload?: Uint8Array): void {
    if (this.#ended) return;
    try {
      const wait = this.#writer.send(ctrl, payload);
      if (wait) void wait.catch(() => this.shutdown());
    } catch {
      this.shutdown();
    }
  }

  #handlePacket(packet: Uint8Array): void {
    if (this.#ended) return;
    const { ctrl, payload } = decodeEnvelope<IpcGatewayCtrl>(packet);
    if (ctrl.type === "ipc_hello") {
      this.#hello = ctrl;
      this.#client = this.#resolveClient(ctrl);
      this.#send({ type: "ipc_hello_ok", connection_id: this.#client.connectionId() });
      return;
    }
    if (!this.#client) return;

    if (ctrl.type === "req_head") {
      if (this.#uploads.has(ctrl.request_id) || this.#attachedRequests.has(ctrl.request_id)) {
        this.shutdown();
        return;
      }
      if (ctrl.eof) {
        this.#submitToGateway({
          ...ctrl.metadata,
          requestId: ctrl.request_id,
          permit: ctrl.permit,
          method: ctrl.method,
          path: ctrl.path,
          headers: ctrl.headers,
          body: payload,
        });
      } else {
        this.#uploads.set(ctrl.request_id, {
          metadata: ctrl.metadata,
          permit: ctrl.permit,
          method: ctrl.method,
          path: ctrl.path,
          headers: ctrl.headers,
          chunks: payload.byteLength > 0 ? [payload] : [],
          nextSeq: 1,
        });
      }
      return;
    }

    if (ctrl.type === "req_body") {
      const up = this.#uploads.get(ctrl.request_id);
      if (!up) return;
      if (ctrl.seq !== up.nextSeq) {
        this.#uploads.delete(ctrl.request_id);
        this.#send({ type: "stream_error", request_id: ctrl.request_id, code: "invalid_req_seq", message: "Out-of-order IPC chunk" });
        return;
      }
      up.nextSeq++;
      if (payload.byteLength > 0) up.chunks.push(payload);
      if (ctrl.eof) {
        this.#uploads.delete(ctrl.request_id);
        const total = up.chunks.reduce((n, c) => n + c.byteLength, 0);
        const merged = new Uint8Array(total);
        let off = 0;
        for (const c of up.chunks) {
          merged.set(c, off);
          off += c.byteLength;
        }
        this.#submitToGateway({
          ...up.metadata,
          requestId: ctrl.request_id,
          method: up.method,
          permit: up.permit,
          path: up.path,
          headers: up.headers,
          body: merged,
        });
      }
      return;
    }

    if (ctrl.type === "ipc_abort") {
      const id = ctrl.request_id;
      if (this.#uploads.delete(id)) {
        // A partial IPC body cannot have reached submit().
        if (ctrl.reason === "signal_timeout") {
          const { code, message } = this.#client.notSentError(id);
          this.#send({ type: "stream_error", request_id: id, code, message });
        }
        return;
      }
      // Keep the binding through cancel's synchronous first-send check so
      // the normal error sink can forward a proven gateway_not_sent.
      const attached = this.#attachedRequests.get(id);
      if (!attached) return;
      attached.cancel(ctrl.reason ?? "ipc_abort");
      if (this.#attachedRequests.get(id) === attached) this.#attachedRequests.delete(id);
    }
  }

  #submitToGateway(spec: GatewayRequestSpec): void {
    const stopped = this.#client?.stopError();
    if (stopped && this.#hello && !GatewayError.isUnavailable(stopped)) {
      this.#client = this.#resolveClient(this.#hello);
    }
    const client = this.#client;
    if (!client || !spec.requestId) return;
    const id = spec.requestId;
    const handle = client.submit(spec, {
      onHead: (status, headers) => {
        if (!this.#attachedRequests.has(id)) return;
        this.#send({ type: "resp_head", request_id: id, seq: 1, status, headers });
      },
      onBody: (chunk, eof) => {
        const attached = this.#attachedRequests.get(id);
        if (!attached) return;
        const seq = attached.nextSeq++;
        if (eof) this.#attachedRequests.delete(id);
        this.#send({ type: "resp_body", request_id: id, seq, eof }, chunk);
      },
      onError: (err) => {
        if (!this.#attachedRequests.has(id)) return;
        this.#attachedRequests.delete(id);
        const code = err instanceof GatewayError ? err.code : "gateway_error";
        this.#send({ type: "stream_error", request_id: id, code, message: err instanceof GatewayError ? err.message : code,
          ...(err instanceof GatewayError && err.failureOrigin === "chorus" ? { origin: err.failureOrigin } : edgeEvidence(err)) });
      },
    });
    this.#attachedRequests.set(id, { cancel: handle.cancel, nextSeq: 2 });
  }
}

export { INFER_CHANNEL_PREFIX };
