import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Account } from "../../src/account.ts";
import { CGSCONNECT_ORIGIN } from "../../src/contracts.ts";
import {
  createDaemonGatewayTransport, DaemonInferChannel, decodeEnvelope, encodeDelta, encodeEnvelope,
  GatewayMuxClient, type DaemonTunnelLike, type GatewayMuxOptions, type GatewayOutboundCtrl,
} from "../../src/gateway/index.ts";
import { inference, newInference, type Inference } from "../../src/providers/inference.ts";
import { createConnect } from "../../src/service.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const original = bytes("stable history ".repeat(120));
const next = bytes("X" + "stable history ".repeat(120) + "Y");
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function decode(base: Uint8Array, patch: Uint8Array) {
  const view = new DataView(patch.buffer, patch.byteOffset, patch.byteLength);
  const chunks: Uint8Array[] = [];
  for (let at = 0; at < patch.length;) {
    const op = patch[at++];
    if (op === 0) {
      const start = view.getUint32(at);
      const n = view.getUint32(at + 4);
      expect(start + n).toBeLessThanOrEqual(base.length);
      expect(n).toBeGreaterThan(0);
      chunks.push(base.subarray(start, start + n));
      at += 8;
    } else {
      expect(op).toBe(1);
      const n = view.getUint32(at);
      at += 4;
      expect(n).toBeGreaterThan(0);
      expect(at + n).toBeLessThanOrEqual(patch.length);
      chunks.push(patch.subarray(at, at + n));
      at += n;
    }
  }
  return Buffer.concat(chunks);
}

test("COPY/ADD preserves exact bytes across offset shifts, duplicate blocks, UTF-8 and opaque provider metadata", () => {
  const attachment = Uint8Array.from({ length: 256 * 1024 }, (_, i) => (i * 13) & 255);
  const base = Buffer.concat([bytes("header"), attachment, original, attachment]);
  const target = Buffer.concat([
    bytes('{"cch":"原文\\u0000","payload":"'), attachment, original.subarray(25, 838),
    bytes("insert"), original.subarray(879), attachment, bytes('"}\n'),
  ]);
  const patch = encodeDelta(base, target)!;
  expect(patch.length).toBeLessThan(target.length / 10);
  expect(decode(base, patch)).toEqual(target);
  expect(encodeDelta(base, new Uint8Array())).toBeUndefined();
  expect(encodeDelta(base, bytes("abcdef"))).toBeUndefined();
  expect(encodeDelta(base, new Uint8Array(1000).fill(254))).toBeUndefined();
});

test("a tiny alternating two-record copy storm falls back to full rather than exceeding the Edge read budget", () => {
  const base = new Uint8Array(131072);
  base.fill(240, 0, 65536);
  base.fill(7, 65536);
  const body = Uint8Array.from({ length: 32000 }, (_, i) => Math.floor(i / 64) % 2 ? 7 : 240);
  expect(encodeDelta(base, body)).toBeUndefined();
});

type Frame = { ctrl: GatewayOutboundCtrl; payload: Uint8Array };
type Head = Extract<GatewayOutboundCtrl, { type: "req_head" }>;
class Peer extends EventTarget {
  readyState = WebSocket.CONNECTING as number;
  readonly frames: Frame[] = [];
  constructor(readonly url: string, readonly generation: number) { super(); }
  send(data: Uint8Array) {
    this.frames.push(decodeEnvelope<GatewayOutboundCtrl>(data));
  }
  close(code = 1006, reason = "") {
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
  open() {
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
    const ctrl = this.frames[0]!.ctrl;
    if (ctrl.type !== "attach") throw new Error("Missing attach");
    return ctrl;
  }
  emit(ctrl: object, payload?: Uint8Array) {
    this.dispatchEvent(new MessageEvent("message", { data: encodeEnvelope(ctrl, payload) }));
  }
  async attach(edge: string | null = "hk", options: object = {}) {
    const ctrl = this.open();
    this.emit({
      type: "attach_ok", generation: this.generation, connection_id: ctrl.connection_id, server_boot_id: "boot",
      ...(edge ? { delta_version: 1, edge_id: edge } : {}), ...options,
    });
    await Bun.sleep(0);
    return ctrl;
  }
  heads() {
    return this.frames.flatMap(frame => frame.ctrl.type === "req_head" ? [frame.ctrl] : []);
  }
  publish(head: Head) {
    this.emit({ type: "base_ok", request_id: head.request_id, context_id: head.context_id, revision: head.request_id });
  }
  finish(head: Head) {
    this.emit({ type: "resp_head", request_id: head.request_id, seq: 1, status: 200, headers: [] });
    this.emit({ type: "resp_body", request_id: head.request_id, seq: 2, eof: true }, bytes("OK"));
  }
}

const routes = [
  { origin: new URL("https://a.test"), edgeId: "hk" },
  { origin: new URL("https://c.test"), edgeId: "cn" },
  { origin: new URL("https://b.test"), edgeId: "hk" },
];
function harness(options: Partial<GatewayMuxOptions> = {}) {
  const peers: Peer[] = [];
  const dials: { host?: string; sni?: string }[] = [];
  let dial = Promise.withResolvers<Peer>();
  const mux = new GatewayMuxClient({
    env: {}, upstream: "https://panel.test", gatewayRoutes: async () => routes,
    accessToken: "cgc_test", reconnectBaseMs: 1, reconnectMaxMs: 2, ...options,
    webSocket(url, init) {
      dials.push({ host: init.headers.Host, sni: init.tls?.serverName });
      const peer = new Peer(url, peers.length + 1);
      peers.push(peer);
      dial.resolve(peer);
      return peer as unknown as WebSocket;
    },
  });
  cleanups.push(() => mux.stop());
  const peer = async () => {
    const result = await dial.promise;
    dial = Promise.withResolvers<Peer>();
    return result;
  };
  const errors: Error[] = [];
  const submit = (contextId: string, body: Uint8Array = original, retain = true) => mux.submit({
    contextId, body, retain, method: "POST", path: "/v1/messages", headers: [["content-type", "application/octet-stream"]],
  }, {
    onHead() {}, onBody() {}, onError(error) { errors.push(error); },
  });
  return { mux, peer, peers, submit, errors, dials };
}

test("only the confirmed writer advances a slot; parallel agents and no-retention requests never replace it", async () => {
  const { peer, submit } = harness();
  submit("parent");
  submit("parent", next);
  submit("child");
  const ws = await peer();
  expect((await ws.attach()).delta_version).toBe(1);
  const [parent, child] = ws.heads();
  expect(ws.heads().map(h => h.context_id)).toEqual(["parent", "child"]);
  expect(parent!.encoding).toBe("full");
  expect(child!.encoding).toBe("full");
  ws.publish(parent!);
  await Bun.sleep(0);
  const patch = ws.heads()[2]!;
  expect(patch).toMatchObject({
    encoding: "delta", base_revision: parent!.request_id, context_id: "parent", body_length: next.length,
    body_digest: createHash("sha256").update(next).digest("hex"),
  });
  expect(decode(original, ws.frames[3]!.payload)).toEqual(Buffer.from(next));
  ws.publish(patch);
  ws.emit({ type: "stream_error", request_id: patch.request_id, code: "busy" });
  submit("parent", original, false);
  await Bun.sleep(0);
  const privateHead = ws.heads()[3]!;
  expect(privateHead).toMatchObject({ encoding: "full", retain: false });
  expect(privateHead.base_revision).toBeUndefined();
  ws.finish(privateHead);
  submit("parent", next);
  await Bun.sleep(0);
  expect(ws.heads()[4]?.base_revision).toBe(patch.request_id);
});

test("only base_miss forwarded:false at EOF permits one identical full replacement under the same ID", async () => {
  const { peer, submit, errors } = harness({ chunkBytes: 512 });
  submit("a");
  const ws = await peer();
  await ws.attach();
  ws.publish(ws.heads()[0]!);
  submit("a", next);
  await Bun.sleep(0);
  const patch = ws.heads()[1]!;
  const miss = { type: "base_miss", request_id: patch.request_id, forwarded: false };
  const at = ws.frames.length;
  ws.emit(miss);
  await Bun.sleep(0);
  const full = ws.heads()[2]!;
  expect(full).toMatchObject({ request_id: patch.request_id, body_digest: patch.body_digest, encoding: "full" });
  expect(Buffer.concat(ws.frames.slice(at).map(f => f.payload))).toEqual(Buffer.from(next));
  ws.emit(miss);
  await Bun.sleep(0);
  expect(errors[0]).toMatchObject({ code: "gateway_base_conflict" });
  expect(ws.heads()).toHaveLength(3);
});

test("same Edge recovery retains only ready revisions; exhausting it stops even with another node online", async () => {
  const { peer, submit, mux, peers, errors } = harness();
  submit("main");
  submit("child");
  const a = await peer();
  await a.attach();
  for (const head of a.heads()) { a.publish(head); a.finish(head); }
  a.close();
  const b = await peer();
  expect(b.url).toBe("wss://b.test/cgi/gateway/ws");
  const first = a.heads()[0]!;
  const cursor = { context_id: "main", revision: first.request_id };
  const recovered = await b.attach("hk", { contexts: [{ ...cursor, context_ready: true }] });
  expect(recovered.contexts).toContainEqual(cursor);
  submit("main", next);
  submit("child", next);
  await Bun.sleep(0);
  expect(b.heads().map(h => h.encoding)).toEqual(["delta", "full"]);
  for (const head of b.heads()) { b.publish(head); b.finish(head); }
  b.close();
  const failed = await peer();
  submit("main");
  failed.close();
  expect(errors[0]).toMatchObject({ code: "edge_unavailable" });
  expect(mux.status().state).toBe("stopped");
  submit("main");
  await Promise.resolve();
  expect(errors[1]).toMatchObject({ code: "edge_unavailable" });
  expect(peers.map(p => p.url)).toEqual([a.url, b.url, a.url]);
});

test("Cloudflare recovery ranks only the pinned node's IPs and retains the original SNI and Host", async () => {
  const probed = new Set<string>();
  const { peer, submit, dials, errors } = harness({
    cloudflare: { enabled: true, sample: 0, ips: ["192.0.2.1", "192.0.2.2"] },
    cloudflareHooks: {
      loadRanges: async () => ({ source: "builtin", cidrs: [] }),
      resolve: async () => [],
      probe: async (host, ip) => {
        probed.add(host);
        return host === "b.test" && ip === "192.0.2.2" ? 1 : 50;
      },
    },
  });
  submit("main");
  (await peer()).close();
  (await peer()).close();
  const selected = await peer();
  expect(probed).toEqual(new Set(["a.test", "b.test"]));
  expect(selected.url).toBe("wss://192.0.2.2/cgi/gateway/ws");
  expect(dials.at(-1)).toEqual({ host: "b.test", sni: "b.test" });
  await selected.attach();
  expect(selected.heads()[0]?.encoding).toBe("full");
  expect(errors).toEqual([]);
});

test("a revoked device stops in-flight work with an authentication error, without a second dial", async () => {
  const { peer, submit, errors, mux, dials } = harness();
  submit("main");
  const socket = await peer();
  await socket.attach();
  socket.close(4409, "device revoked");
  expect(errors[0]).toMatchObject({ code: "token_revoked" });
  expect(mux.status().state).toBe("stopped");
  expect(dials).toHaveLength(1);
});

test("a policy denial in the close frame alone is not credential expiry and cannot rotate", async () => {
  const { peer, submit, errors, mux } = harness();
  submit("main");
  (await peer()).close(4403, "edge:5009:legacy_protocol_disabled");
  expect(errors[0]).toMatchObject({ code: "legacy_protocol_disabled", edge_code: 5009 });
  expect(mux.status().state).toBe("stopped");
});

test("the daemon cannot swap a stopped node under the same CLI after a link failure", async () => {
  const { mux, peer } = harness();
  const { client, server } = pair();
  let resolutions = 0;
  const channel = new DaemonInferChannel(server, () => { resolutions++; return mux; }, () => {});
  channel.start();
  const bridge = createDaemonGatewayTransport({ agentDir: "/unit", upstream: ["https://a.test"], openTunnel: async () => client });
  const connect = createConnect({ upstream: "https://a.test", transport: bridge.fetch, muxTransport: true });
  cleanups.push(() => { bridge.close(); channel.shutdown(); connect.stop(); });
  const run = (state: Inference) => inference.run(state, () => connect.fetch(new Request(
    `${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-openai/v1/chat/completions`,
    { method: "POST", body: JSON.stringify({ model: "outage" }) },
  )));
  const state = newInference();
  const first = run(state);
  (await peer()).close();
  (await peer()).close();
  await expect(first).rejects.toMatchObject({ code: "edge_unavailable" });
  expect(state.stop).toBe("edge_unavailable");
  expect(state.unsafe).toBe(true);
  await expect(run(newInference())).rejects.toMatchObject({ code: "edge_unavailable" });
  expect(resolutions).toBe(1);
});

test("a refresh failure cannot turn an already logged-in user into an anonymous request", async () => {
  let sends = 0;
  const offline = async (): Promise<never> => { throw new Error("offline"); };
  const connect = createConnect({
    upstream: "https://panel.test", tokenManager: { getAccount: offline, refreshAfter401: offline },
    muxTransport: true, transport: async () => { sends++; return new Response(); },
  });
  cleanups.push(() => connect.stop());
  const state = newInference();
  await expect(inference.run(state, () => connect.fetch(new Request(
    `${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-openai/v1/chat/completions`,
    { method: "POST", body: JSON.stringify({ model: "test" }) },
  )))).rejects.toMatchObject({ code: "account_unavailable" });
  expect(state.stop).toBe("account_unavailable");
  expect(sends).toBe(0);
});

test("HTTP attribution separates an Edge upload timeout from a Chorus refusal and an unmarked proxy response", async () => {
  const responses = [
    new Response(null, { status: 504, headers: { "X-CGS-Edge-Code": "5022", "X-CGS-Edge-Origin": "unknown" } }),
    Response.json({ error: { code: "edge_overloaded", edge_code: 5010, origin: "not_sent" } }, { status: 503 }),
    Response.json({ error: { code: "rejected", edge_code: 5010 } }, { status: 403, headers: { "X-CGS-Edge-Origin": "responded" } }),
    new Response(null, { status: 403, headers: { "X-CGS-Edge-Code": "5101" } }),
  ];
  const connect = createConnect({ upstream: "https://panel.test", transport: async () => responses.shift()! });
  cleanups.push(() => connect.stop());
  const run = (state: Inference) => inference.run(state, () => connect.fetch(new Request(
    `${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-openai/v1/chat/completions`,
    { method: "POST", body: JSON.stringify({ model: "test" }) },
  )));
  const timeout = newInference();
  expect((await run(timeout)).status).toBe(504);
  expect(timeout.edge).toEqual({ edge_code: 5022, origin: "unknown" });
  expect((await run(timeout)).headers.get("x-cgs-local-rejection")).toBe("1");
  const busy = newInference();
  expect((await run(busy)).status).toBe(503);
  expect(busy.edge).toEqual({ edge_code: 5010, origin: "not_sent" });
  const center = newInference();
  expect((await run(center)).status).toBe(403);
  expect(center.failureSource).toBe("chorus");
  expect(center.edge).toBeUndefined();
  const proxy = newInference();
  expect((await run(proxy)).status).toBe(403);
  expect(proxy.failureSource).toBe("unknown");
});

test.each(["unknown", "gap", "uploading", "boot_change", "late_miss"])(
  "after publication %s cannot create another inference", async state => {
    const { peer, submit, errors } = harness();
    const { requestId } = submit("a");
    const first = await peer();
    await first.attach();
    first.publish(first.heads()[0]!);
    first.close();
    const second = await peer();
    const resume = await second.attach("hk", state === "boot_change" ? { server_boot_id: "new" } : {});
    expect(resume.streams).toEqual([{ request_id: requestId, resp_seq: 0 }]);
    if (state === "late_miss") second.emit({ type: "base_miss", request_id: requestId, forwarded: false });
    else second.emit({ type: "stream_state", request_id: requestId, state, req_ack_seq: 0 });
    await Bun.sleep(0);
    expect(errors).toHaveLength(1);
    expect(second.frames.map(f => f.ctrl.type)).toEqual(["attach"]);
  },
);

test("a resumed SSE consumes only frames after its delivered cursor, ignoring duplicate tool bytes", async () => {
  const { mux, peer } = harness();
  const result = mux.fetch(new Request("http://local/v1/responses", { method: "POST", body: "test" }));
  const a = await peer();
  await a.attach();
  const request_id = a.heads()[0]!.request_id;
  a.emit({ type: "resp_head", request_id, status: 200, seq: 1, headers: [] });
  const body = (await result).text();
  a.emit({ type: "resp_body", request_id, seq: 2, eof: false }, bytes("tool"));
  a.close();
  const b = await peer();
  expect((await b.attach()).streams).toEqual([{ request_id, resp_seq: 2 }]);
  b.emit({ type: "resp_body", request_id, seq: 2, eof: false }, bytes("tool"));
  b.emit({ type: "resp_body", request_id, seq: 3, eof: true }, bytes(" done"));
  expect(await body).toBe("tool done");
  expect(b.heads()).toHaveLength(0);
});

test("legacy attach gets only original fields; explicit compatibility denial cannot trigger failover", async () => {
  const { peer, peers, submit, errors } = harness({ gatewayRoutes: undefined });
  submit("a");
  const ws = await peer();
  await ws.attach(null);
  expect(ws.heads()[0]?.encoding).toBeUndefined();
  expect(ws.heads()[0]?.context_id).toBeUndefined();
  expect(Buffer.from(ws.frames[1]!.payload)).toEqual(Buffer.from(original));
  ws.emit({ type: "stream_error", code: "legacy_protocol_disabled", request_id: "" });
  await Bun.sleep(5);
  expect(errors[0]).toMatchObject({ code: "legacy_protocol_disabled" });
  expect(peers).toHaveLength(1);
});

test("a policy change drains the running legacy stream but rejects subsequent requests without changing hosts", async () => {
  const { peer, submit, errors, peers } = harness();
  submit("parent");
  submit("child");
  const ws = await peer();
  await ws.attach(null);
  const [active, rejected] = ws.heads();
  ws.emit({ type: "accepted", request_id: active!.request_id, state: "running" });
  ws.emit({ type: "stream_error", request_id: rejected!.request_id, code: "legacy_protocol_disabled" });
  submit("other");
  await Bun.sleep(0);
  expect(errors.map(error => (error as { code?: string }).code)).toEqual([
    "legacy_protocol_disabled", "legacy_protocol_disabled",
  ]);
  expect(ws.readyState).toBe(WebSocket.OPEN);
  ws.finish(active!);
  expect(ws.readyState).toBe(WebSocket.CLOSED);
  expect(ws.heads()).toHaveLength(2);
  expect(peers).toHaveLength(1);
});

test("an empty body uses full with an empty digest, and explicit cancel does not become a replay", async () => {
  const { peer, submit, mux } = harness();
  const operation = submit("slot", new Uint8Array());
  const ws = await peer();
  await ws.attach();
  expect(ws.heads()[0]).toMatchObject({
    encoding: "full", body_length: 0, body_digest: createHash("sha256").digest("hex"), eof: true,
  });
  operation.cancel();
  await Bun.sleep(0);
  expect(ws.frames.at(-1)?.ctrl).toMatchObject({ type: "cancel", request_id: operation.requestId });
  ws.close();
  const next = await peer();
  const attach = await next.attach();
  expect(attach.streams).toEqual([{ request_id: operation.requestId, resp_seq: 0 }]);
  expect(next.heads()).toHaveLength(0);
  expect(next.frames.at(-1)?.ctrl.type).toBe("cancel");
  next.emit({ type: "cancel_ack", request_id: operation.requestId, state: "cancelled" });
  expect(mux.activeRequestCount()).toBe(0);
});

test("a missing heartbeat prefers the other same-machine entry; stale generations cannot publish or write", async () => {
  const { peer, submit, errors } = harness({ pingIntervalMs: 4, pongTimeoutMs: 12, openTimeoutMs: 200, attachTimeoutMs: 200 });
  submit("main");
  const ws = await peer();
  await ws.attach();
  const next = await peer();
  expect(next.url).toBe("wss://b.test/cgi/gateway/ws");
  ws.publish(ws.heads()[0]!);
  expect((await next.attach("hk", { generation: 1 })).contexts).toBeUndefined();
  expect(errors[0]).toMatchObject({ code: "gateway_stale_generation" });
  expect(next.heads()).toHaveLength(0);
});

test("a 403 during Upgrade is terminal even while another same-machine endpoint is reachable", async () => {
  const { peer, peers, submit, errors } = harness();
  submit("main");
  const ws = await peer();
  ws.dispatchEvent(Object.assign(new Event("error"), { status: 403 }));
  await Bun.sleep(5);
  expect(peers).toHaveLength(1);
  expect(errors[0]).toMatchObject({ code: "gateway_auth_forbidden" });
});

test("a provider 401 never sends the same history under another account", async () => {
  let sends = 0;
  const account = { baseUrl: "https://panel.test", userId: 1, deviceId: 2, accessToken: "cgc_a" } as Account;
  const connect = createConnect({
    upstream: account.baseUrl,
    tokenManager: {
      getAccount: async () => account,
      refreshAfter401: async () => ({ ...account, userId: 9, accessToken: "cgc_other" }),
    },
    transport: async () => { sends++; return new Response(null, { status: 401 }); },
  });
  cleanups.push(() => connect.stop());
  const state = newInference();
  const run = () => inference.run(state, () => connect.fetch(new Request(
    `${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-openai/v1/chat/completions`,
    { method: "POST", body: JSON.stringify({ model: "test" }) },
  )));
  expect((await run()).headers.get("x-cgs-retry")).toBe("never");
  expect((await run()).headers.get("x-cgs-local-rejection")).toBe("1");
  expect(sends).toBe(1);
});

test("mismatched ownership refreshes discovery, discards requested contexts, and never authorizes a new origin from attach", async () => {
  const lookups: boolean[] = [];
  const { peer, submit } = harness({
    gatewayRoutes: async refresh => {
      lookups.push(Boolean(refresh));
      return refresh ? [routes[0]!] : routes;
    },
  });
  submit("a");
  const first = await peer();
  await first.attach();
  first.publish(first.heads()[0]!);
  first.finish(first.heads()[0]!);
  first.close();
  const wrong = await peer();
  await wrong.attach("different");
  submit("a");
  const recovered = await peer();
  expect(recovered.url).toBe("wss://a.test/cgi/gateway/ws");
  expect((await recovered.attach()).contexts).toBeUndefined();
  expect(recovered.heads()[0]?.encoding).toBe("full");
  expect(wrong.heads()).toHaveLength(0);
  expect(lookups).toEqual([false, true]);
});

test("sk- API keys cannot open a device MUX", async () => {
  const { mux, peers } = harness({ accessToken: "sk-example" });
  await expect(mux.fetch(new Request("http://local/v1/messages", { method: "POST" }))).rejects.toThrow();
  expect(peers).toHaveLength(0);
  let probes = 0;
  const bridge = createDaemonGatewayTransport({
    agentDir: "/unit", upstream: ["https://a.test"],
    openTunnel: async () => { probes++; throw new Error("unexpected daemon probe"); },
  });
  cleanups.push(() => bridge.close());
  await expect(bridge.fetch(new Request("http://local/v1/messages", {
    method: "POST", headers: { authorization: "Bearer sk-example" },
  }))).rejects.toMatchObject({ code: "gateway_auth_forbidden" });
  expect(probes).toBe(0);
});

test("a missing base cannot evade the invocation's final send limit", async () => {
  const { peer, mux } = harness();
  const connect = createConnect({ upstream: "https://a.test", transport: req => mux.fetch(req), muxTransport: true });
  cleanups.push(() => connect.stop());
  const call = (state: Inference) => inference.run(state, () =>
    connect.fetch(new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-openai/v1/chat/completions`, {
      method: "POST", body: JSON.stringify({ model: "limited", messages: ["abcdef".repeat(80)] }),
    })),
  );
  const first = call({ ...newInference(), contextId: "slot" });
  const ws = await peer();
  await ws.attach();
  ws.publish(ws.heads()[0]!);
  ws.finish(ws.heads()[0]!);
  await (await first).text();
  const state = { ...newInference(), contextId: "slot", limit: 1 };
  const second = call(state);
  await Bun.sleep(0);
  const patch = ws.heads()[1]!;
  expect(patch.encoding).toBe("delta");
  ws.emit({ type: "base_miss", request_id: patch.request_id, forwarded: false });
  expect((await second).headers.get("x-cgs-retry")).toBe("never");
  expect(state.stop).toBe("retry_budget_exhausted");
  expect(ws.heads()).toHaveLength(2);
});

test.each([
  ["cgs-claude", "/v1/messages"],
  ["cgs-codex", "/v1/responses"],
  ["cgs-openai", "/v1/chat/completions"],
  ["cgs-antigravity", "/v1internal:streamGenerateContent"],
])("%s keeps native HTTP fields and final provider bytes with an explicit no-store opt-out", async (channel, path) => {
  const { peer, mux } = harness();
  const connect = createConnect({ upstream: "https://a.test", transport: req => mux.fetch(req), muxTransport: true });
  cleanups.push(() => connect.stop());
  const body = JSON.stringify({ model: "test", store: false, cch: "raw", input: "a😀b".repeat(30) });
  const pending = connect.fetch(new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/${channel}${path}?alt=sse`, {
    method: "POST", headers: { "content-type": "application/json", "x-cgs-edge-id": "fake" }, body,
  }));
  const ws = await peer();
  await ws.attach();
  const head = ws.heads()[0]!;
  expect(head).toMatchObject({ method: "POST", path: `${path}?alt=sse`, retain: false, encoding: "full" });
  expect(head.headers).toContainEqual(["content-type", "application/json"]);
  expect(head.headers.some(([k]) => k === "x-cgs-edge-id")).toBe(false);
  const payload = ws.frames[1]!.payload;
  expect(head.body_digest).toBe(createHash("sha256").update(payload).digest("hex"));
  const raw = new TextDecoder().decode(payload);
  if (channel === "cgs-claude") {
    expect(JSON.parse(raw)).toMatchObject(JSON.parse(body));
    expect(JSON.parse(raw).metadata.user_id).toBeString();
  } else expect(raw).toBe(body);
  ws.finish(head);
  expect(await (await pending).text()).toBe("OK");
});

test("lost base_ok and a late forwarded base_miss never authorize a patch or replay", async () => {
  const { peer, submit, errors } = harness();
  submit("a");
  const ws = await peer();
  await ws.attach();
  ws.finish(ws.heads()[0]!);
  submit("a", next);
  await Bun.sleep(0);
  expect(ws.heads()[1]?.encoding).toBe("full");
  ws.publish(ws.heads()[1]!);
  submit("a");
  await Bun.sleep(0);
  const patch = ws.heads()[2]!;
  expect(patch.encoding).toBe("delta");
  ws.emit({ type: "base_miss", request_id: patch.request_id, forwarded: true });
  await Bun.sleep(0);
  expect(errors[0]).toMatchObject({ code: "gateway_base_conflict" });
  expect(ws.heads()).toHaveLength(3);
});

test("rotated credentials reattach on the same connection, but a scope change fails before the next write", async () => {
  const account = { baseUrl: "https://panel.test", userId: 1, deviceId: 2, scope: "models", accessToken: "cgc_first" } as Account;
  const { peer, submit, errors } = harness({
    tokenManager: { getAccount: async () => account, refreshAfter401: async () => account },
  });
  submit("a");
  const a = await peer();
  const attach = await a.attach();
  a.publish(a.heads()[0]!);
  a.finish(a.heads()[0]!);
  account.accessToken = "cgc_second";
  submit("a", next);
  const b = await peer();
  expect((await b.attach()).connection_id).toBe(attach.connection_id);
  expect(b.heads()[0]?.encoding).toBe("full");
  b.finish(b.heads()[0]!);
  account.scope = "changed";
  submit("a");
  await Bun.sleep(0);
  expect(b.heads()).toHaveLength(1);
  expect(errors[0]).toMatchObject({ code: "gateway_owner_changed" });
});

// Two real length-prefixed endpoints; no direct access to either request map.
function pair() {
  class End implements DaemonTunnelLike {
    other!: End;
    receive?: (data: Uint8Array) => void;
    finish?: () => void;
    closed = false;
    blocked = false;
    send(data: string | Uint8Array) {
      if (typeof data === "string") throw new Error("unexpected text");
      this.other.receive!(data);
      return !this.blocked;
    }
    drained() { return Promise.reject(new Error("delivery unknown")); }
    start(receive: (data: Uint8Array) => void, finish: () => void) {
      this.receive = receive;
      this.finish = finish;
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.finish?.();
      this.other.close();
    }
  }
  const client = new End(), server = new End();
  client.other = server;
  server.other = client;
  return { client, server };
}

test("provider → daemon preserves multi-frame slots; interrupted stream and uncertain IPC write stop outer retries", async () => {
  const { mux, peer } = harness();
  const { client, server } = pair();
  const channel = new DaemonInferChannel(server, () => mux, () => {});
  channel.start();
  let opens = 0;
  const bridge = createDaemonGatewayTransport({
    agentDir: "/unit", upstream: ["https://a.test"],
    openTunnel: async () => { opens++; return client; },
  });
  const connect = createConnect({ upstream: "https://a.test", transport: bridge.fetch, muxTransport: true });
  cleanups.push(() => { bridge.close(); channel.shutdown(); connect.stop(); });
  const run = (state: Inference, large = true) => inference.run(state, () =>
    connect.fetch(new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-openai/v1/chat/completions`, {
      method: "POST", body: JSON.stringify({ model: "test", messages: ["X".repeat(large ? 70_000 : 100)] }),
    })),
  );
  const first = run({ ...newInference(), contextId: "parent" });
  const ws = await peer();
  await ws.attach();
  const head = ws.heads()[0]!;
  expect(head.context_id).toBe("parent");
  ws.publish(head);
  ws.finish(head);
  expect(await (await first).text()).toBe("OK");
  const state = { ...newInference(), contextId: "parent" };
  const second = run(state);
  await Bun.sleep(0);
  const patch = ws.heads()[1]!;
  expect(patch.base_revision).toBe(head.request_id);
  ws.emit({ type: "resp_head", request_id: patch.request_id, seq: 1, status: 200, headers: [] });
  const read = (await second).text();
  ws.emit({ type: "stream_error", request_id: patch.request_id, seq: 2, code: "gateway_replay_gap" });
  await expect(read).rejects.toThrow();
  expect(state.stop).toBe("replay_forbidden");
  expect((await run(state)).headers.get("x-cgs-retry")).toBe("never");
  const rejected = newInference();
  const rejection = run(rejected, false);
  await Bun.sleep(0);
  ws.emit({ type: "stream_error", request_id: ws.heads()[2]!.request_id, code: "snapshot_capacity",
    edge_code: 5063, origin: "not_sent", message: "private details" });
  await expect(rejection).rejects.toMatchObject({ code: "snapshot_capacity", edge_code: 5063, origin: "not_sent" });
  expect(rejected.edge).toEqual({ edge_code: 5063, origin: "not_sent" });
  expect(JSON.stringify(mux.status())).not.toContain("private details");
  client.blocked = true;
  const child = { ...newInference(), contextId: "child", retain: false };
  await expect(run(child, false)).rejects.toThrow();
  expect(child.stop).toBe("replay_forbidden");
  expect(opens).toBe(1);
  expect(ws.heads()).toHaveLength(4);
  expect(ws.heads()[3]).toMatchObject({ context_id: "child", retain: false, encoding: "full" });
});
