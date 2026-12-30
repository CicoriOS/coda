import { afterEach, expect, test, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	createTokenManager,
	TokenRevokedError,
	writeAccount,
	type Account,
	type TokenManager,
} from "../../src/account.ts";
import { CGSCONNECT_ORIGIN } from "../../src/contracts.ts";
import {
	createDaemonGatewayTransport,
	DaemonInferChannel,
	decodeEnvelope,
	encodeDelta,
	encodeEnvelope,
	GatewayMuxClient,
	type DaemonTunnelLike,
	type GatewayMuxOptions,
	type GatewayOutboundCtrl,
	type IpcGatewayCtrl,
} from "../../src/gateway/index.ts";
import { inference, newInference, type Inference } from "../../src/providers/inference.ts";
import { defaultDeps, RemoteUnit } from "../../src/remote/daemon/unit.ts";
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
		bytes('{"cch":"原文\\u0000","payload":"'),
		attachment,
		original.subarray(25, 838),
		bytes("insert"),
		original.subarray(879),
		attachment,
		bytes('"}\n'),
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
	const body = Uint8Array.from({ length: 32000 }, (_, i) => (Math.floor(i / 64) % 2 ? 7 : 240));
	expect(encodeDelta(base, body)).toBeUndefined();
});

type Frame = { ctrl: GatewayOutboundCtrl; payload: Uint8Array };
type Head = Extract<GatewayOutboundCtrl, { type: "req_head" }>;
class Peer extends EventTarget {
	readyState = WebSocket.CONNECTING as number;
	bufferedAmount?: number;
	onSend?: (ctrl: GatewayOutboundCtrl) => void;
	readonly frames: Frame[] = [];
	readonly firstHead = Promise.withResolvers<void>();
	constructor(
		readonly url: string,
		readonly generation: number,
	) {
		super();
	}
	send(data: Uint8Array) {
		const frame = decodeEnvelope<GatewayOutboundCtrl>(data);
		this.frames.push(frame);
		if (frame.ctrl.type === "req_head") this.firstHead.resolve();
		this.onSend?.(frame.ctrl);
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
	accept(edge: string | null = "hk", options: object = {}) {
		const ctrl = this.open();
		this.emit({
			type: "attach_ok",
			generation: this.generation,
			connection_id: ctrl.connection_id,
			server_boot_id: "boot",
			...(edge ? { delta_version: 1, edge_id: edge } : {}),
			...options,
		});
		return ctrl;
	}
	async attach(edge: string | null = "hk", options: object = {}) {
		const ctrl = this.accept(edge, options);
		await Bun.sleep(0);
		return ctrl;
	}
	heads() {
		return this.frames.flatMap(frame => (frame.ctrl.type === "req_head" ? [frame.ctrl] : []));
	}
	publish(head: Head) {
		this.emit({
			type: "base_ok",
			request_id: head.request_id,
			context_id: head.context_id,
			revision: head.request_id,
		});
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
	const auth: (string | undefined)[] = [];
	const dials: { host?: string; sni?: string }[] = [];
	let dial = Promise.withResolvers<Peer>();
	const mux = new GatewayMuxClient({
		env: {},
		upstream: "https://panel.test",
		gatewayRoutes: async () => routes,
		accessToken: "cgc_test",
		reconnectBaseMs: 1,
		reconnectMaxMs: 2,
		...options,
		webSocket(url, init) {
			auth.push(init.headers.Authorization);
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
	const submit = (contextId: string, body: Uint8Array = original, retain = true) =>
		mux.submit(
			{
				contextId,
				body,
				retain,
				method: "POST",
				path: "/v1/messages",
				headers: [["content-type", "application/octet-stream"]],
			},
			{
				onHead() {},
				onBody() {},
				onError(error) {
					errors.push(error);
				},
			},
		);
	return { mux, peer, peers, submit, errors, dials, auth };
}

function clock() {
	vi.useFakeTimers();
	let now = 0;
	const mock = vi.spyOn(performance, "now").mockImplementation(() => now);
	cleanups.push(() => {
		mock.mockRestore();
		vi.useRealTimers();
	});
	return (ms: number) => {
		now += ms;
		vi.advanceTimersByTime(ms);
	};
}

function login() {
	const account: Account = {
		baseUrl: "https://panel.test",
		userId: 1,
		deviceId: 2,
		scope: "inference",
		accessToken: "cgc_first",
		expiresAt: Date.now() + 3600_000,
		refreshToken: "cgr_first",
		models: [],
		pricing: {},
		capabilities: {},
	};
	let changed: ((a: Account | null) => void) | undefined;
	const tokenManager: TokenManager = {
		getAccount: async () => ({ ...account }),
		refreshAfter401: async () => ({ ...account }),
		watchAccount(listener) {
			changed = listener;
			return () => {
				changed = undefined;
			};
		},
	};
	return { account, tokenManager, notify: (value: Account | null) => changed!(value) };
}

function loginDirectory(account: Account) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-grant-"));
	cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
	writeAccount(dir, account);
	return dir;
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
		encoding: "delta",
		base_revision: parent!.request_id,
		context_id: "parent",
		body_length: next.length,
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

test.each(["accepted", "body_changed", "deadline", "boot_changed"])(
	"a queued delta repair cannot ignore %s or claim the first attempt never left",
	async event => {
		const { peer, submit, errors, mux } = harness();
		submit("slot");
		const ws = await peer();
		await ws.attach();
		ws.publish(ws.heads()[0]!);
		ws.finish(ws.heads()[0]!);
		const body = next.slice();
		const op = submit("slot", body);
		await Promise.resolve();
		expect(ws.heads()[1]?.encoding).toBe("delta");
		const request_id = op.requestId;
		ws.emit({ type: "base_miss", request_id, forwarded: false });
		if (event === "accepted") ws.emit({ type: "accepted", request_id, state: "running" });
		if (event === "body_changed") body[0] = 33;
		if (event === "deadline") op.cancel("signal_timeout");
		if (event === "boot_changed") {
			ws.close();
			const replacement = await peer();
			await replacement.attach("hk", { server_boot_id: "different" });
			expect(replacement.heads()).toEqual([]);
		}
		await Promise.resolve();
		expect(ws.heads()).toHaveLength(2);
		expect(mux.activeRequestCount()).toBe(0);
		expect(mux.status().timeline.some(e => e.event === "gateway_not_sent")).toBe(false);
		if (event === "deadline") expect(errors).toEqual([]);
		else
			expect(errors).toMatchObject([
				{ code: event === "boot_changed" ? "gateway_boot_changed" : "gateway_base_conflict" },
			]);
	},
);

test.each(["edge_full", "changed_body", "regressed_ack", "accepted_running", "future_ack"])(
	"an uploading cursor cannot resume %s, or disturb the neighboring stream",
	async failure => {
		const { peer, submit, errors, mux } = harness({ chunkBytes: 3, gatewayRoutes: undefined });
		const body = bytes("abcdefghijkl");
		const { requestId: request_id } = submit("upload", body);
		submit("neighbor", bytes("ok"));
		const first = await peer();
		const edge = failure === "edge_full" ? "hk" : null;
		await first.attach(edge);
		const neighbor = first.heads()[1]!;
		if (failure === "accepted_running") first.emit({ type: "accepted", request_id, state: "running" });
		first.close();
		if (failure === "changed_body") body[4] = 0;
		let resume = await peer();
		await resume.attach(edge);
		if (failure === "regressed_ack") {
			resume.emit({ type: "stream_state", request_id, state: "uploading", req_ack_seq: 1 });
			await Promise.resolve();
			expect(resume.frames.slice(1).map(f => f.ctrl)).toMatchObject([
				{ type: "req_body", seq: 2, eof: false },
				{ type: "req_body", seq: 3, eof: true },
			]);
			expect(Buffer.concat(resume.frames.slice(1).map(f => f.payload)).toString()).toBe("ghijkl");
			resume.close();
			resume = await peer();
			await resume.attach(edge);
		}
		resume.emit({
			type: "stream_state",
			request_id,
			state: "uploading",
			req_ack_seq: failure === "future_ack" ? 4 : 0,
		});
		resume.finish(neighbor);
		await Promise.resolve();
		expect(errors).toMatchObject([{ code: "gateway_upload_unknown" }]);
		expect(resume.frames.map(f => f.ctrl.type)).toEqual(["attach", "ack"]);
		expect(mux.activeRequestCount()).toBe(0);
	},
);

test("same Edge recovery retains only ready revisions; exhausting it stops even with another node online", async () => {
	const { peer, submit, mux, peers, errors } = harness();
	submit("main");
	submit("child");
	const a = await peer();
	await a.attach();
	for (const head of a.heads()) {
		a.publish(head);
		a.finish(head);
	}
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
	for (const head of b.heads()) {
		b.publish(head);
		b.finish(head);
	}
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

test("a pre-attach refresh challenge preserves the SSE cursor; only the fresh owner can finish it", async () => {
	const { tokenManager, account } = login();
	const refreshed: string[] = [];
	tokenManager.refreshAfter401 = async token => {
		refreshed.push(token);
		account.accessToken = "cgc_rotated";
		return account;
	};
	const { mux, peer, auth } = harness({ tokenManager });
	const pending = mux.fetch(new Request("https://local/v1/messages"));
	const first = await peer();
	await first.attach();
	const request_id = first.heads()[0]!.request_id;
	first.emit({ type: "resp_head", request_id, seq: 1, status: 200, headers: [] });
	const output = (await pending).text();
	first.emit({ type: "resp_body", request_id, seq: 2, eof: false }, bytes("prefix "));
	first.close();
	const challenge = await peer();
	const cursor = challenge.open();
	expect(cursor.streams).toEqual([{ request_id, resp_seq: 2 }]);
	challenge.close(4401, "credential_refresh_required");
	const fresh = await peer();
	expect(fresh.url).toBe(challenge.url);
	expect(await fresh.attach()).toEqual(cursor);
	expect(auth).toEqual(["Bearer cgc_first", "Bearer cgc_first", "Bearer cgc_rotated"]);
	expect(refreshed).toEqual(["cgc_first"]);
	challenge.emit({ type: "resp_body", request_id, seq: 3, eof: true }, bytes("stale"));
	fresh.emit({ type: "resp_body", request_id, seq: 3, eof: true }, bytes("tool"));
	expect(await output).toBe("prefix tool");
	expect(fresh.heads()).toEqual([]);
	expect(mux.status().timeline.filter(e => e.event === "req_complete")).toHaveLength(1);
});

test.each([
	[4403, "authorization_scope_changed", "gateway_auth_forbidden"],
	[4403, "edge:5006:scope_revoked", "edge_error"],
	[4409, "device_revoked", "token_revoked"],
] as const)("close %i/%s is terminal without refreshing or disclosing its text", async (code, reason, expected) => {
	const { tokenManager } = login();
	let refreshes = 0;
	tokenManager.refreshAfter401 = async () => {
		refreshes++;
		return null;
	};
	const logs: string[] = [];
	const { mux, submit, peer, peers, errors } = harness({ tokenManager, log: line => logs.push(line) });
	const op = submit("private-slot");
	const ws = await peer();
	ws.open();
	ws.close(code, reason);
	await Promise.resolve();
	expect(errors).toMatchObject([{ code: expected }]);
	expect(mux.status().state).toBe("stopped");
	expect(refreshes).toBe(0);
	expect(peers).toHaveLength(1);
	const diagnostic = JSON.stringify({ logs, status: mux.status() });
	for (const value of [op.requestId, reason, "cgc_first", mux.connectionId()]) expect(diagnostic).not.toContain(value);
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
	const channel = new DaemonInferChannel(
		server,
		() => {
			resolutions++;
			return mux;
		},
		() => {},
	);
	channel.start();
	const bridge = createDaemonGatewayTransport({
		agentDir: "/unit",
		upstream: ["https://a.test"],
		openTunnel: async () => client,
	});
	const connect = createConnect({ upstream: "https://a.test", transport: bridge.fetch, muxTransport: true });
	cleanups.push(() => {
		bridge.close();
		channel.shutdown();
		connect.stop();
	});
	const run = (state: Inference) =>
		inference.run(state, () =>
			connect.fetch(
				new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-openai/v1/chat/completions`, {
					method: "POST",
					body: JSON.stringify({ model: "outage" }),
				}),
			),
		);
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
	const offline = async (): Promise<never> => {
		throw new Error("offline");
	};
	const connect = createConnect({
		upstream: "https://panel.test",
		tokenManager: { getAccount: offline, refreshAfter401: offline },
		muxTransport: true,
		transport: async () => {
			sends++;
			return new Response();
		},
	});
	cleanups.push(() => connect.stop());
	const state = newInference();
	await expect(
		inference.run(state, () =>
			connect.fetch(
				new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-openai/v1/chat/completions`, {
					method: "POST",
					body: JSON.stringify({ model: "test" }),
				}),
			),
		),
	).rejects.toMatchObject({ code: "account_unavailable" });
	expect(state.stop).toBe("account_unavailable");
	expect(sends).toBe(0);
});

test("HTTP attribution separates an Edge upload timeout from a Chorus refusal and an unmarked proxy response", async () => {
	const responses = [
		new Response(null, { status: 504, headers: { "X-CGS-Edge-Code": "5022", "X-CGS-Edge-Origin": "unknown" } }),
		Response.json({ error: { code: "edge_overloaded", edge_code: 5010, origin: "not_sent" } }, { status: 503 }),
		Response.json(
			{ error: { code: "rejected", edge_code: 5010 } },
			{ status: 403, headers: { "X-CGS-Edge-Origin": "responded" } },
		),
		new Response(null, { status: 403, headers: { "X-CGS-Edge-Code": "5101" } }),
	];
	const connect = createConnect({ upstream: "https://panel.test", transport: async () => responses.shift()! });
	cleanups.push(() => connect.stop());
	const run = (state: Inference) =>
		inference.run(state, () =>
			connect.fetch(
				new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-openai/v1/chat/completions`, {
					method: "POST",
					body: JSON.stringify({ model: "test" }),
				}),
			),
		);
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

test.each(["sensitive_word_blocked", "sensitive_word_unavailable", "empty_upstream_response", "upstream_execution_unknown"])(
	"terminal HTTP receipt %s prevents replay even on a new route",
	async code => {
		let sends = 0;
		const connect = createConnect({
			upstream: "https://panel.test",
			transport: async () => {
				sends++;
				return Response.json({ error: { code, retryable: false } }, { status: code === "sensitive_word_blocked" ? 403 : 503 });
			},
		});
		cleanups.push(() => connect.stop());
		const state = newInference();
		const run = (model: string) =>
			inference.run(state, () =>
				connect.fetch(new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-openai/v1/chat/completions`, {
					method: "POST",
					body: JSON.stringify({ model }),
				})),
			);
		expect((await run("initial")).ok).toBe(false);
		expect(state).toMatchObject({ stop: code, unsafe: true });
		expect((await run("another")).headers.get("x-cgs-retry")).toBe("never");
		expect(sends).toBe(1);
	},
);

test.each(["unknown", "gap", "uploading", "boot_change", "late_miss"])(
	"after publication %s cannot create another inference",
	async state => {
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
		"legacy_protocol_disabled",
		"legacy_protocol_disabled",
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
		encoding: "full",
		body_length: 0,
		body_digest: createHash("sha256").digest("hex"),
		eof: true,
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
	const { peer, submit, errors } = harness({
		pingIntervalMs: 4,
		pongTimeoutMs: 12,
		openTimeoutMs: 200,
		attachTimeoutMs: 200,
	});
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
		transport: async () => {
			sends++;
			return new Response(null, { status: 401 });
		},
	});
	cleanups.push(() => connect.stop());
	const state = newInference();
	const run = () =>
		inference.run(state, () =>
			connect.fetch(
				new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-openai/v1/chat/completions`, {
					method: "POST",
					body: JSON.stringify({ model: "test" }),
				}),
			),
		);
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
		agentDir: "/unit",
		upstream: ["https://a.test"],
		openTunnel: async () => {
			probes++;
			throw new Error("unexpected daemon probe");
		},
	});
	cleanups.push(() => bridge.close());
	await expect(
		bridge.fetch(
			new Request("http://local/v1/messages", {
				method: "POST",
				headers: { authorization: "Bearer sk-example" },
			}),
		),
	).rejects.toMatchObject({ code: "gateway_auth_forbidden" });
	expect(probes).toBe(0);
});

test("a missing base cannot evade the invocation's final send limit", async () => {
	const { peer, mux } = harness();
	const connect = createConnect({ upstream: "https://a.test", transport: req => mux.fetch(req), muxTransport: true });
	cleanups.push(() => connect.stop());
	const call = (state: Inference) =>
		inference.run(state, () =>
			connect.fetch(
				new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-openai/v1/chat/completions`, {
					method: "POST",
					body: JSON.stringify({ model: "limited", messages: ["abcdef".repeat(80)] }),
				}),
			),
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
	const pending = connect.fetch(
		new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/${channel}${path}?alt=sse`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-cgs-edge-id": "fake" },
			body,
		}),
	);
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
	const account = {
		baseUrl: "https://panel.test",
		userId: 1,
		deviceId: 2,
		scope: "models",
		accessToken: "cgc_first",
	} as Account;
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

test("a token rotated during Upgrade cannot admit queued heads until a fresh handshake on the same node", async () => {
	const { account, tokenManager } = login();
	const { peer, submit, auth } = harness({ tokenManager });
	submit("first");
	submit("second");
	const stale = await peer();
	account.accessToken = "cgc_during_upgrade";
	await stale.attach();
	const current = await peer();
	await current.attach();
	expect(stale.heads()).toHaveLength(0);
	expect(current.heads().map(h => h.context_id)).toEqual(["first", "second"]);
	expect(current.url).toBe(stale.url);
	expect(auth).toEqual(["Bearer cgc_first", "Bearer cgc_during_upgrade"]);
});

test("an explicit empty refresh scope cannot silently inherit the previous grant on takeover", async () => {
	const { account } = login();
	const agentDir = loginDirectory(account);
	const tokenManager = createTokenManager({
		agentDir,
		env: {},
		via: async () =>
			Response.json({
				access_token: "cgc_new",
				refresh_token: "cgr_new",
				expires_in: 3600,
				scope: "",
			}),
	});
	const { peer, submit, peers, mux } = harness({ tokenManager });
	submit("old");
	const first = await peer();
	await first.attach();
	const affected = mux.fetch(new Request("https://local/v1/messages"));
	first.close(4401);
	await expect(affected).rejects.toMatchObject({ code: "gateway_owner_changed" });
	expect(peers).toHaveLength(1);
});

test("concurrent refreshes drain six real response bodies and their final ACKs once, without sending expired queued work", async () => {
	const { account, tokenManager, notify } = login();
	const { mux, peer, peers, auth } = harness({ tokenManager });
	const call = (signal?: AbortSignal) => mux.fetch(new Request("https://local/v1/messages", { signal }));
	const initial = Array.from({ length: 6 }, () => call());
	const first = await peer();
	const attach = await first.attach();
	const old = first.heads();
	for (const { request_id } of old) first.emit({ type: "resp_head", request_id, seq: 1, status: 200, headers: [] });
	const output = (await Promise.all(initial)).map(response => response.text());
	account.accessToken = "cgc_second";
	const deadline = new AbortController(),
		cancel = new AbortController();
	const waiting = call();
	const aborted = Promise.allSettled([call(deadline.signal), call(cancel.signal)]);
	await Promise.resolve();
	await Promise.resolve();
	account.accessToken = "cgc_latest";
	notify(account);
	deadline.abort(new DOMException("caller deadline", "TimeoutError"));
	cancel.abort();
	expect(await aborted).toMatchObject([
		{ status: "rejected", reason: { code: "gateway_not_sent" } },
		{ status: "rejected", reason: { name: "AbortError" } },
	]);
	const expected = old.map(() => "");
	for (let seq = 2; seq <= 835; seq++) {
		for (const [index, { request_id }] of old.entries()) {
			const chunk = `${index}:${seq};`;
			expected[index] += chunk;
			first.emit({ type: "resp_body", request_id, seq, eof: seq === 835 }, bytes(chunk));
		}
		if (seq % 64 === 0) await Promise.resolve();
	}
	expect(await Promise.all(output)).toEqual(expected);
	const second = await peer();
	expect(first.heads()).toHaveLength(6);
	expect(first.frames.slice(-6).map(f => f.ctrl)).toEqual(
		old.map(({ request_id }) => ({ type: "ack", request_id, seq: 835 })),
	);
	expect(first.readyState).toBe(WebSocket.CLOSED);
	expect(second.url).toBe(first.url);
	const nextAttach = await second.attach();
	expect(nextAttach.connection_id).toBe(attach.connection_id);
	expect(nextAttach.streams).toBeUndefined();
	expect(second.heads()).toHaveLength(1);
	second.finish(second.heads()[0]!);
	expect(await (await waiting).text()).toBe("OK");
	expect(peers).toHaveLength(2);
	expect(auth).toEqual(["Bearer cgc_first", "Bearer cgc_latest"]);
	expect(
		mux
			.status()
			.timeline.filter(e => e.event === "rotation_wait")
			.map(e => e.reason)
			.sort(),
	).toEqual(["cancelled", "not_sent", "sent"]);
});

test("rotation continues only the authorised upload, then stays idle until new work needs a dial", async () => {
	const advance = clock();
	const { tokenManager, account, notify } = login();
	const { mux, peer, submit, peers } = harness({ tokenManager, chunkBytes: 3 });
	submit("upload", bytes("abcdefghi"));
	const first = await peer();
	first.onSend = ctrl => {
		if (ctrl.type === "req_head") first.bufferedAmount = 3 * 1024 * 1024;
	};
	first.accept();
	await first.firstHead.promise;
	account.accessToken = "cgc_next";
	notify(account);
	first.bufferedAmount = 0;
	advance(10);
	await Promise.resolve();
	expect(Buffer.concat(first.frames.slice(1).map(f => f.payload)).toString()).toBe("abcdefghi");
	first.finish(first.heads()[0]!);
	await Promise.resolve();
	expect(first.frames.at(-1)?.ctrl).toMatchObject({ type: "ack", seq: 2 });
	expect(mux.status().state).toBe("idle");
	advance(60_000);
	expect(peers).toHaveLength(1);
	submit("next", bytes("ok"));
	const second = await peer();
	expect(second.url).toBe(first.url);
});

test.each(["logout", "site", "account", "device", "scope"])(
	"%s invalidates a draining generation immediately, even without another request",
	async change => {
		const { tokenManager, account, notify } = login();
		const { peer, submit, errors, peers } = harness({ tokenManager });
		submit("old");
		const first = await peer();
		await first.attach();
		account.accessToken = "cgc_next";
		notify(account);
		submit("queued");
		if (change === "site") account.baseUrl = "https://another.test";
		if (change === "account") account.userId = 7;
		if (change === "device") account.deviceId = 7;
		if (change === "scope") account.scope = "console";
		notify(change === "logout" ? null : account);
		expect(first.readyState).toBe(WebSocket.CLOSED);
		first.finish(first.heads()[0]!);
		await Promise.resolve();
		expect(errors.map(e => (e as { code?: string }).code)).toEqual([
			"gateway_owner_changed",
			"gateway_owner_changed",
		]);
		expect(peers).toHaveLength(1);
	},
);

test("cancelling a grant check cannot hide revocation from older streams", async () => {
	const { tokenManager } = login();
	const { peer, submit, errors } = harness({ tokenManager });
	submit("old");
	const first = await peer();
	await first.attach();
	const check = Promise.withResolvers<Account>();
	tokenManager.getAccount = () => check.promise;
	const queued = submit("queued");
	await Promise.resolve();
	queued.cancel();
	check.reject(new TokenRevokedError("invalid_refresh_token", "revoked"));
	await Promise.resolve();
	expect(first.readyState).toBe(WebSocket.CLOSED);
	expect(errors[0]).toMatchObject({ code: "token_revoked" });
});

test("a real disconnect during drain takes over old cursors with the latest grant and sends cancellation before new work", async () => {
	const { tokenManager, account, notify } = login();
	const { peer, submit, auth, mux } = harness({ tokenManager });
	const running = mux.fetch(new Request("https://local/v1/messages"));
	const cancelled = submit("cancel");
	const first = await peer();
	await first.attach();
	const request_id = first.heads()[0]!.request_id;
	first.emit({ type: "resp_head", request_id, seq: 1, status: 200, headers: [] });
	first.emit({ type: "resp_body", request_id, seq: 2, eof: false }, bytes("earlier "));
	const text = (await running).text();
	account.accessToken = "cgc_current";
	notify(account);
	const waiting = submit("queued");
	first.close();
	cancelled.cancel();
	const second = await peer();
	expect((await second.attach()).streams).toEqual([
		{ request_id, resp_seq: 2 },
		{ request_id: cancelled.requestId, resp_seq: 0 },
	]);
	expect(auth.at(-1)).toBe("Bearer cgc_current");
	expect(second.frames[1]?.ctrl).toMatchObject({ type: "cancel", request_id: cancelled.requestId });
	expect(second.heads().map(h => h.request_id)).toEqual([waiting.requestId]);
	second.emit({ type: "cancel_ack", request_id: cancelled.requestId, state: "cancelled" });
	first.emit({ type: "resp_body", request_id, seq: 3, eof: true }, bytes("late"));
	second.emit({ type: "resp_body", request_id, seq: 3, eof: true }, bytes("result"));
	second.finish(second.heads()[0]!);
	expect(await text).toBe("earlier result");
	expect(mux.activeRequestCount()).toBe(0);
});

test("a stale grant refusal is terminal for that upload; only new work gets the refreshed socket", async () => {
	const { tokenManager, account } = login();
	let refreshes = 0;
	tokenManager.refreshAfter401 = async () => {
		refreshes++;
		account.accessToken = "cgc_fresh";
		return account;
	};
	const { peer, submit, auth, errors } = harness({ tokenManager });
	submit("running");
	const refused = submit("expired");
	const first = await peer();
	await first.attach();
	first.emit({ type: "stream_error", request_id: refused.requestId, code: "credential_expired" });
	expect(errors[0]).toMatchObject({ code: "credential_expired" });
	const next = submit("new");
	await Promise.resolve();
	expect(first.readyState).toBe(WebSocket.OPEN);
	first.finish(first.heads()[0]!);
	const second = await peer();
	await second.attach();
	expect(second.heads().map(h => h.request_id)).toEqual([next.requestId]);
	expect(auth.at(-1)).toBe("Bearer cgc_fresh");
	expect(refreshes).toBe(1);
});

function probe(ws: Peer): number {
	const ctrl = ws.frames.findLast(frame => frame.ctrl.type === "ping")?.ctrl;
	if (ctrl?.type !== "ping" || !ctrl.ts) throw new Error("Missing ping timestamp");
	return ctrl.ts;
}

test("post-Ping chunks and a head-only receipt cannot hide an earlier stalled body behind another response", async () => {
	const advance = clock();
	const { peer, submit, mux } = harness({ pingIntervalMs: 150, pongTimeoutMs: 100, chunkBytes: 2 });
	const replay = submit("replay", bytes("ok"));
	const { requestId: request_id } = submit("bulk", bytes("abcdefgh"));
	const ws = await peer();
	ws.onSend = ctrl => {
		if (ctrl.type === "req_body" && ctrl.seq === 1) advance(150);
	};
	ws.accept();
	await Promise.resolve();
	expect(ws.frames.map(f => f.ctrl.type)).toEqual([
		"attach",
		"req_head",
		"req_head",
		"req_body",
		"ping",
		"req_body",
		"req_body",
	]);
	ws.emit({ type: "accepted", request_id, state: "uploading" });
	ws.emit({ type: "resp_head", request_id: replay.requestId, seq: 1, status: 200, headers: [] });
	advance(99);
	ws.emit({ type: "resp_body", request_id: replay.requestId, seq: 2, eof: false }, bytes("still streaming"));
	expect(ws.readyState).toBe(WebSocket.OPEN);
	advance(1);
	expect(ws.readyState).toBe(WebSocket.CLOSED);
	expect(mux.status().timeline.find(e => e.event === "ws_closed")).toMatchObject({
		reason: "upload_timeout",
		metrics: { write_seq: 5, probe_cutoff: 3, pong_through: 0, unconfirmed_streams: 1 },
	});
});

test.each(["pong", "accepted_head"])(
	"%s only releases the pre-Ping head; a later EOF still needs its own evidence",
	async evidence => {
		const advance = clock();
		const { peer, submit, mux } = harness({ pingIntervalMs: 150, pongTimeoutMs: 100, chunkBytes: 2 });
		const { requestId: request_id } = submit("bulk", bytes("abcd"));
		const ws = await peer();
		ws.onSend = ctrl => {
			if (ctrl.type === "req_head") advance(150);
		};
		ws.accept();
		await Promise.resolve();
		const ts = probe(ws);
		if (evidence === "pong") ws.emit({ type: "pong", ts });
		else ws.emit({ type: "accepted", request_id, state: "uploading" });
		advance(100);
		expect(ws.readyState).toBe(WebSocket.OPEN);
		advance(50);
		expect(probe(ws)).not.toBe(ts);
		ws.emit({ type: "pong", ts });
		ws.emit({ type: "accepted", request_id, state: "uploading" });
		advance(100);
		expect(mux.status().timeline.find(e => e.event === "ws_closed")).toMatchObject({
			reason: "upload_timeout",
			metrics: { probe_cutoff: 2, pong_through: evidence === "pong" ? 1 : 0 },
		});
	},
);

test("cancel writes have their own evidence, even with a base publication, running receipt and pending replay", async () => {
	const advance = clock();
	const { peer, submit, mux } = harness({ pingIntervalMs: 150, pongTimeoutMs: 100 });
	const op = submit("cancel");
	const ws = await peer();
	ws.accept();
	await Promise.resolve();
	op.cancel();
	op.cancel();
	await Promise.resolve();
	advance(150);
	ws.publish(ws.heads()[0]!);
	ws.emit({ type: "accepted", request_id: op.requestId, state: "running" });
	ws.emit({ type: "stream_state", request_id: op.requestId, state: "pending" });
	advance(100);
	expect(ws.frames.filter(f => f.ctrl.type === "cancel")).toHaveLength(1);
	expect(mux.status().timeline.find(e => e.event === "ws_closed")).toMatchObject({
		reason: "upload_timeout",
		metrics: { probe_cutoff: 2, write_seq: 2 },
	});
	advance(1);
	const next = await peer();
	next.accept();
	expect(next.frames.map(f => f.ctrl.type)).toEqual(["attach", "cancel"]);
	ws.emit({ type: "pong", ts: probe(ws) });
	next.emit({ type: "stream_state", request_id: op.requestId, state: "unknown" });
	expect(mux.activeRequestCount()).toBe(1);
	next.emit({ type: "cancel_ack", request_id: op.requestId, state: "cancelled" });
	next.emit({ type: "cancel_ack", request_id: op.requestId, state: "unknown" });
	expect(mux.activeRequestCount()).toBe(0);
	expect(mux.status().timeline.filter(e => e.event === "cancel_ack")).toMatchObject([{ reason: "cancelled" }]);
	next.close();
	expect(mux.status().timeline.findLast(e => e.event === "ws_closed")?.metrics).toMatchObject({
		write_seq: 1,
		pong_through: 0,
		unconfirmed_streams: 0,
	});
});

test("a terminal, an acknowledged cancel, a base and running each clear only their own probe wait", async () => {
	const advance = clock();
	const { peer, submit, mux, errors } = harness({ pingIntervalMs: 150, pongTimeoutMs: 100 });
	const cancel = submit("cancel");
	submit("complete");
	submit("published");
	const running = submit("running");
	const ws = await peer();
	ws.accept();
	await Promise.resolve();
	cancel.cancel();
	await Promise.resolve();
	advance(150);
	ws.emit({ type: "cancel_ack", request_id: cancel.requestId, state: "cancelled" });
	ws.finish(ws.heads()[1]!);
	ws.publish(ws.heads()[2]!);
	ws.emit({ type: "accepted", request_id: running.requestId, state: "running" });
	advance(100);
	expect(ws.readyState).toBe(WebSocket.OPEN);
	advance(50);
	ws.emit({ type: "pong", ts: probe(ws) });
	expect(mux.activeRequestCount()).toBe(2);
	ws.close(4403, "untrusted private reason");
	expect(errors).toHaveLength(2);
	expect(
		mux
			.status()
			.timeline.filter(e => e.event === "req_failed")
			.map(e => e.reason),
	).toEqual(["unknown", "accepted_undelivered"]);
	expect(JSON.stringify(mux.status())).not.toContain("untrusted private reason");
});

test("losing bufferedAmount is not a drain and an unmatched Pong cannot renew the silence deadline", async () => {
	const advance = clock();
	const { peer, submit, mux } = harness({ pingIntervalMs: 150, pongTimeoutMs: 100 });
	submit("payload");
	const ws = await peer();
	ws.accept();
	await Promise.resolve();
	ws.bufferedAmount = 7;
	advance(150);
	ws.bufferedAmount = undefined;
	advance(50);
	ws.emit({ type: "pong", ts: probe(ws) - 1 });
	advance(50);
	expect(mux.status().timeline.find(e => e.event === "ws_closed")).toMatchObject({
		reason: "ping_timeout",
		metrics: { needs_pong: 1, buffered_after: 7 },
	});
});

test("one local backlog probe pauses payloads but not cancel or final ACK, and only its matching Pong releases it", async () => {
	const advance = clock();
	const { peer, submit } = harness({ pingIntervalMs: 150, pongTimeoutMs: 100, chunkBytes: 3 });
	submit("complete", bytes("a"));
	const cancelled = submit("cancel", bytes("b"));
	submit("bulk", bytes("123456789"));
	const ws = await peer();
	ws.onSend = ctrl => {
		if (ctrl.type === "req_head" && !ctrl.eof) ws.bufferedAmount = 3 * 1024 * 1024;
	};
	ws.accept();
	await Promise.resolve();
	advance(150);
	const ts = probe(ws);
	ws.bufferedAmount = 10;
	ws.emit({ type: "pong", ts: ts - 1 });
	cancelled.cancel();
	ws.finish(ws.heads()[0]!);
	await Promise.resolve();
	// Exercise the backlog poll before a second probe is due.
	advance(50);
	await Promise.resolve();
	expect(ws.frames.slice(4).map(f => f.ctrl.type)).toEqual(["ping", "cancel", "ack"]);
	ws.emit({ type: "pong", ts });
	await Promise.resolve();
	expect(ws.frames.slice(-2).map(f => f.ctrl.type)).toEqual(["req_body", "req_body"]);
	expect(Buffer.concat(ws.frames.slice(-2).map(f => f.payload)).toString()).toBe("456789");
});

test("drain buys at most one extra inbound window; a healthy-looking local queue does not prove receipt", async () => {
	const advance = clock();
	const logs: string[] = [];
	const { peer, submit, mux } = harness({ pingIntervalMs: 150, pongTimeoutMs: 100, log: line => logs.push(line) });
	const { requestId } = submit("secret-context");
	const ws = await peer();
	const { connection_id } = ws.accept("hk", { server_boot_id: "private-boot" });
	await Promise.resolve();
	ws.bufferedAmount = 8;
	ws.onSend = ctrl => {
		if (ctrl.type === "ping") ws.bufferedAmount = 42;
	};
	advance(150);
	const ts = probe(ws);
	submit("waiting");
	await Promise.resolve();
	expect(ws.heads()).toHaveLength(1);
	advance(50);
	ws.bufferedAmount = 0;
	advance(50);
	await Promise.resolve();
	expect(ws.heads()).toHaveLength(2);
	advance(99);
	expect(ws.readyState).toBe(WebSocket.OPEN);
	advance(1);
	expect(ws.readyState).toBe(WebSocket.CLOSED);
	const id = (raw: string) => createHash("sha256").update(raw).digest().readBigUInt64BE().toString();
	const status = mux.status();
	expect(status.timeline.find(e => e.event === "ws_closed")).toMatchObject({
		reason: "ping_timeout",
		connectionId: id(connection_id),
		serverBootId: id("private-boot"),
		metrics: { probe: ts, buffered_before: 8, buffered_after: 42, local_wait_ms: 100, needs_pong: 1 },
	});
	expect(logs.join("\n")).toContain(`req=${id(requestId)}`);
	const diagnostics = JSON.stringify({ status, logs });
	for (const raw of [connection_id, requestId, "secret-context", "private-boot", "cgc_test"]) {
		expect(diagnostics).not.toContain(raw);
	}
});

test.each(["local_send_blocked", "upload_timeout", "ping_timeout"])(
	"one-way stall is bounded and attributed as %s even with no buffer visibility",
	async failure => {
		const advance = clock();
		const { peer, submit, mux } = harness({ pingIntervalMs: 150, pongTimeoutMs: 100 });
		const { requestId: request_id } = submit("old");
		submit("unacknowledged");
		const ws = await peer();
		ws.accept();
		await Promise.resolve();
		ws.emit({ type: "resp_head", request_id, seq: 1, status: 200, headers: [] });
		if (failure === "local_send_blocked") ws.bufferedAmount = 10;
		advance(150);
		if (failure !== "ping_timeout") {
			ws.emit({ type: "resp_body", request_id, seq: 2, eof: false }, bytes("replay"));
		}
		advance(100);
		expect(ws.readyState).toBe(WebSocket.CLOSED);
		expect(mux.status().timeline.find(e => e.event === "ws_closed")).toMatchObject({ reason: failure });
	},
);

test("a thrown ping write disconnects immediately and a stale timer cannot close its successor", async () => {
	const advance = clock();
	const { peer, submit, mux } = harness({ pingIntervalMs: 150, pongTimeoutMs: 100 });
	submit("running");
	const first = await peer();
	first.accept();
	await Promise.resolve();
	first.onSend = ctrl => {
		if (ctrl.type === "ping") throw new Error("private exception");
	};
	advance(150);
	expect(first.readyState).toBe(WebSocket.CLOSED);
	expect(mux.status().timeline.find(e => e.event === "ws_closed")?.reason).toBe("ws_send_error");
	advance(1);
	const second = await peer();
	second.accept();
	advance(100);
	expect(second.readyState).toBe(WebSocket.OPEN);
});

test("backoff grows across short takeovers; time and a Pong alone cannot reset a stalled replay", async () => {
	const advance = clock();
	const { mux, peer, peers } = harness({ reconnectBaseMs: 500, reconnectMaxMs: 15_000 });
	const response = mux.fetch(new Request("https://local/v1/responses"));
	let ws = await peer();
	ws.accept();
	await Promise.resolve();
	const request_id = ws.heads()[0]!.request_id;
	ws.emit({ type: "resp_head", request_id, seq: 1, status: 200, headers: [] });
	const output = (await response).text();
	const reconnect = async (cursor: number, attempt: number) => {
		const count = peers.length;
		ws.close();
		ws.close();
		const retry = mux.status().timeline.findLast(e => e.event === "reconnect_scheduled")!;
		const base = 500 * 2 ** (attempt - 1);
		expect(retry.attempt).toBe(attempt);
		expect(retry.delayMs!).toBeGreaterThanOrEqual(base);
		expect(retry.delayMs!).toBeLessThanOrEqual(base * 1.2);
		advance(retry.delayMs! - 1);
		await Promise.resolve();
		expect(peers).toHaveLength(count);
		advance(1);
		ws = await peer();
		expect(ws.accept().streams).toEqual([{ request_id, resp_seq: cursor }]);
		expect(ws.heads()).toHaveLength(0);
	};
	for (let i = 1; i <= 4; i++) {
		await reconnect(i, i);
		ws.emit({ type: "accepted", request_id, state: "running" });
		ws.emit({ type: "resp_body", request_id, seq: i + 1, eof: false }, bytes(String(i)));
	}
	advance(15_000);
	ws.emit({ type: "pong", ts: probe(ws) });
	advance(15_000);
	expect(mux.status().timeline.some(e => e.event === "recovery_stable")).toBe(false);
	ws.emit({ type: "resp_body", request_id, seq: 6, eof: false }, bytes("5"));
	await reconnect(6, 1);
	ws.emit({ type: "resp_body", request_id, seq: 7, eof: true }, bytes("6"));
	expect(await output).toBe("123456");
	expect(peers.every(p => p.url.startsWith("wss://a.test/") || p.url.startsWith("wss://b.test/"))).toBe(true);
});

test("a normal credential change preserves a failed attempt, but a stable round trip while pending resets it", async () => {
	const advance = clock();
	const { tokenManager, account, notify } = login();
	const { mux, submit, peer } = harness({ tokenManager, reconnectBaseMs: 10, reconnectMaxMs: 100 });
	submit("a");
	const first = await peer();
	first.accept();
	await first.firstHead.promise;
	first.close();
	advance(12);
	const second = await peer();
	second.accept();
	second.finish(first.heads()[0]!);
	account.accessToken = "cgc_new";
	notify(account);
	const { requestId: request_id } = submit("new");
	const third = await peer();
	third.accept();
	await third.firstHead.promise;
	third.close();
	advance(24);
	const fourth = await peer();
	fourth.accept();
	fourth.emit({ type: "stream_state", request_id, state: "pending" });
	advance(15_000);
	fourth.emit({ type: "pong", ts: probe(fourth) });
	advance(15_000);
	fourth.close();
	expect(
		mux
			.status()
			.timeline.filter(e => e.event === "reconnect_scheduled")
			.map(e => e.attempt),
	).toEqual([1, 2, 1]);
});

test("handshake failures consume exactly eight capped reconnects and a later submission cannot restart the client", async () => {
	const advance = clock();
	const { peer, submit, mux, peers, errors } = harness({
		gatewayRoutes: undefined,
		upstream: ["https://a.test", "https://b.test"],
		reconnectBaseMs: 500,
		reconnectMaxMs: 15_000,
	});
	submit("first");
	for (let attempt = 1; attempt <= 8; attempt++) {
		(await peer()).close();
		const retry = mux.status().timeline.at(-1)!;
		expect(retry).toMatchObject({ event: "reconnect_scheduled", attempt });
		const base = 500 * 2 ** (attempt - 1);
		expect(retry.delayMs!).toBeGreaterThanOrEqual(Math.min(15_000, base));
		expect(retry.delayMs!).toBeLessThanOrEqual(Math.min(15_000, base * 1.2));
		advance(retry.delayMs!);
	}
	(await peer()).close();
	submit("child");
	advance(60_000);
	await Promise.resolve();
	expect(errors.map(e => (e as { code?: string }).code)).toEqual(["gateway_unavailable", "gateway_unavailable"]);
	expect(peers).toHaveLength(9);
});

test("same-boot unknown without accepted ends even a direct invocation and cannot reset its provider budget", async () => {
	const { peer, mux } = harness({ gatewayRoutes: undefined });
	const connect = createConnect({ upstream: "https://a.test", transport: req => mux.fetch(req), muxTransport: true });
	cleanups.push(() => connect.stop());
	const state = newInference();
	const call = () =>
		inference.run(state, () =>
			connect.fetch(
				new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-openai/v1/chat/completions`, {
					method: "POST",
					body: JSON.stringify({ model: "direct-unknown" }),
				}),
			),
		);
	const request = call();
	const first = await peer();
	await first.attach(null);
	const request_id = first.heads()[0]!.request_id;
	first.close();
	const next = await peer();
	expect((await next.attach(null)).streams).toEqual([{ request_id, resp_seq: 0 }]);
	next.emit({ type: "stream_state", request_id, state: "unknown" });
	await expect(request).rejects.toMatchObject({ code: "gateway_stream_unknown" });
	expect(state.sent).toBe(1);
	expect((await call()).headers.get("x-cgs-retry")).toBe("never");
	expect(next.heads()).toHaveLength(0);
});

test("a second IPC channel cannot rediscover around an exhausted daemon using a different bootstrap hint", async () => {
	const { account, tokenManager } = login();
	const agentDir = loginDirectory(account);
	const dials: string[] = [];
	let retry = Promise.withResolvers<void>();
	const unit = new RemoteUnit({
		...defaultDeps(path.join(agentDir, "remote.json")),
		tokenManager,
		gatewayWebSocket(url) {
			dials.push(url);
			throw new Error("offline");
		},
		warn(message) {
			if (message.startsWith("gateway reconnect_scheduled ")) retry.resolve();
		},
	});
	await unit.init();
	try {
		const advance = clock();
		const open = (name: string) =>
			createDaemonGatewayTransport({
				agentDir,
				upstream: [`https://${name}.test`],
				openTunnel: async () => {
					const { server, client } = pair();
					unit.attach(server, `infer:${name}`);
					return client;
				},
			});
		const run = (name: string) => open(name).fetch(new Request("https://local/v1/messages"));
		const parent = run("parent");
		for (let attempt = 0; attempt < 8; attempt++) {
			await retry.promise;
			retry = Promise.withResolvers<void>();
			advance(15_000);
		}
		await expect(parent).rejects.toMatchObject({ code: "gateway_unavailable" });
		await expect(run("child")).rejects.toMatchObject({ code: "gateway_unavailable" });
		expect(dials).toEqual(Array(9).fill("wss://panel.test/cgi/gateway/ws"));
	} finally {
		await unit.stop();
	}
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
		drained(): Promise<void> {
			return Promise.reject(new Error("delivery unknown"));
		}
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
	const client = new End(),
		server = new End();
	client.other = server;
	server.other = client;
	return { client, server };
}

function ipcHarness(mux: GatewayMuxClient) {
	const { client, server } = pair();
	const channel = new DaemonInferChannel(
		server,
		() => mux,
		() => {},
	);
	channel.start();
	const logs: string[] = [];
	const bridge = createDaemonGatewayTransport({
		agentDir: "/unit",
		upstream: ["https://a.test"],
		openTunnel: async () => client,
		log: line => logs.push(line),
	});
	cleanups.push(() => {
		bridge.close();
		channel.shutdown();
	});
	return { client, bridge, logs };
}

test.each(["synchronous", "late"])(
	"daemon proof of an unsent queued request is %s and cannot finish the caller twice",
	async delivery => {
		const { mux, peer } = harness();
		const { bridge, client, logs } = ipcHarness(mux);
		const abort = new AbortController();
		const pending = bridge.fetch(new Request("https://local/v1/messages", { signal: abort.signal }));
		const ws = await peer();
		const receive = client.receive!;
		const replies: Uint8Array[] = [];
		client.receive = packet => {
			replies.push(packet);
			if (delivery === "synchronous") receive(packet);
		};
		const deadline = new DOMException("private timeout reason", "TimeoutError");
		abort.abort(deadline);
		expect(replies).toHaveLength(1);
		const { ctrl } = decodeEnvelope<IpcGatewayCtrl>(replies[0]!.subarray(4));
		if (ctrl.type !== "stream_error") throw new Error("Missing IPC rejection");
		expect(ctrl.code).toBe("gateway_not_sent");
		const id = createHash("sha256").update(ctrl.request_id).digest().readBigUInt64BE().toString();
		expect(mux.status().timeline.filter(e => e.event === "gateway_not_sent")).toMatchObject([{ requestId: id }]);
		expect(mux.activeRequestCount()).toBe(0);
		client.receive = receive;
		if (delivery === "late") {
			await expect(pending).rejects.toBe(deadline);
			const next = bridge.fetch(new Request("https://local/v1/next"));
			receive(replies[0]!);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toContain(`req=${id}`);
			expect(logs[0]).toContain("gateway_not_sent");
			await ws.attach();
			expect(ws.heads().map(h => h.path)).toEqual(["/v1/next"]);
			ws.finish(ws.heads()[0]!);
			expect(await (await next).text()).toBe("OK");
		} else {
			await expect(pending).rejects.toMatchObject({ code: "gateway_not_sent" });
			expect(logs).toEqual([]);
			await ws.attach();
			expect(ws.heads()).toEqual([]);
		}
		expect(ws.frames.some(f => f.ctrl.type === "cancel")).toBe(false);
		const diagnostics = JSON.stringify({ logs, status: mux.status() });
		for (const value of [ctrl.request_id, "private timeout reason", mux.connectionId()])
			expect(diagnostics).not.toContain(value);
	},
);

test("the IPC deadline beats a blocked partial upload and never submits the stale head queued behind it", async () => {
	const { mux, peers } = harness();
	const { bridge, client, logs } = ipcHarness(mux);
	const drain = Promise.withResolvers<void>();
	const staged = Promise.withResolvers<void>();
	const sent: string[] = [];
	const send = client.send.bind(client);
	client.drained = () => drain.promise;
	client.send = packet => {
		if (typeof packet === "string") throw new Error("unexpected text");
		const { ctrl } = decodeEnvelope<IpcGatewayCtrl>(packet.subarray(4));
		sent.push(ctrl.type);
		if (ctrl.type === "req_head") {
			client.blocked = true;
			staged.resolve();
		}
		return send(packet);
	};
	const first = new AbortController(),
		queued = new AbortController();
	const partial = bridge.fetch(
		new Request("https://local/large", {
			method: "POST",
			body: new Uint8Array(70_000),
			signal: first.signal,
		}),
	);
	await staged.promise;
	const waiting = bridge.fetch(new Request("https://local/queued", { signal: queued.signal }));
	const results = Promise.allSettled([partial, waiting]);
	const deadline = new DOMException("private timeout", "TimeoutError");
	first.abort(deadline);
	queued.abort(deadline);
	expect(await results).toMatchObject([
		{ status: "rejected", reason: deadline },
		{ status: "rejected", reason: deadline },
	]);
	expect(logs).toEqual([]);
	client.blocked = false;
	drain.resolve();
	await Bun.sleep(0);
	expect(sent).toEqual(["ipc_hello", "req_head", "ipc_abort", "ipc_abort"]);
	expect(peers).toHaveLength(0);
	expect(logs).toHaveLength(1);
	expect(mux.status().timeline.filter(e => e.event === "gateway_not_sent")).toHaveLength(1);
});

test("a timeout racing the first WS send and disconnect stays ambiguous; recovery sends only the explicit cancel", async () => {
	const { mux, peer } = harness();
	const { bridge, logs } = ipcHarness(mux);
	const abort = new AbortController();
	const pending = bridge.fetch(new Request("https://local/v1/messages", { signal: abort.signal }));
	const first = await peer();
	const deadline = new DOMException("private timeout", "TimeoutError");
	first.onSend = ctrl => {
		if (ctrl.type !== "req_head") return;
		first.close();
		abort.abort(deadline);
	};
	first.accept();
	await expect(pending).rejects.toBe(deadline);
	const request_id = first.heads()[0]!.request_id;
	const second = await peer();
	expect((await second.attach()).streams).toEqual([{ request_id, resp_seq: 0 }]);
	expect(second.frames.map(f => f.ctrl.type)).toEqual(["attach", "cancel"]);
	second.emit({ type: "cancel_ack", request_id, state: "unknown" });
	expect(mux.activeRequestCount()).toBe(0);
	expect(mux.status().timeline.some(e => e.event === "gateway_not_sent")).toBe(false);
	expect(logs).toEqual([]);
});

test("a WS stream error cannot forge the daemon's local not-sent receipt", async () => {
	const { mux, peer } = harness();
	const { bridge, logs } = ipcHarness(mux);
	const pending = bridge.fetch(new Request("https://local/v1/messages"));
	const ws = await peer();
	await ws.attach();
	ws.emit({
		type: "stream_error",
		request_id: ws.heads()[0]!.request_id,
		code: "gateway_not_sent",
		message: "private error",
	});
	await expect(pending).rejects.toMatchObject({ code: "gateway_error" });
	expect(logs).toEqual([]);
	expect(JSON.stringify(mux.status())).not.toContain("private error");
});

test("provider → daemon preserves multi-frame slots; interrupted stream and uncertain IPC write stop outer retries", async () => {
	const { mux, peer } = harness();
	const { client, server } = pair();
	const channel = new DaemonInferChannel(
		server,
		() => mux,
		() => {},
	);
	channel.start();
	let opens = 0;
	const bridge = createDaemonGatewayTransport({
		agentDir: "/unit",
		upstream: ["https://a.test"],
		openTunnel: async () => {
			opens++;
			return client;
		},
	});
	const connect = createConnect({ upstream: "https://a.test", transport: bridge.fetch, muxTransport: true });
	cleanups.push(() => {
		bridge.close();
		channel.shutdown();
		connect.stop();
	});
	const run = (state: Inference, large = true) =>
		inference.run(state, () =>
			connect.fetch(
				new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-openai/v1/chat/completions`, {
					method: "POST",
					body: JSON.stringify({ model: "test", messages: ["X".repeat(large ? 70_000 : 100)] }),
				}),
			),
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
	expect(state.stop).toBe("gateway_replay_gap");
	expect((await run(state)).headers.get("x-cgs-retry")).toBe("never");
	const rejected = newInference();
	const rejection = run(rejected, false);
	await Bun.sleep(0);
	ws.emit({
		type: "stream_error",
		request_id: ws.heads()[2]!.request_id,
		code: "snapshot_capacity",
		edge_code: 5063,
		origin: "not_sent",
		message: "private details",
	});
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

test.each(["sensitive_word_blocked", "sensitive_word_unavailable", "chorus_backpressure"])(
	"terminal MUX receipt %s survives IPC after a successful response head",
	async code => {
		const { mux, peer } = harness();
		const { bridge } = ipcHarness(mux);
		const connect = createConnect({ upstream: "https://a.test", transport: bridge.fetch, muxTransport: true });
		cleanups.push(() => connect.stop());
		const state = newInference();
		const run = () => inference.run(state, () =>
			connect.fetch(new Request(`${CGSCONNECT_ORIGIN}/_cgsconnect/c/cgs-openai/v1/chat/completions`, {
				method: "POST",
				body: JSON.stringify({ model: "test" }),
			})),
		);
		const response = run();
		const ws = await peer();
		await ws.attach();
		const request_id = ws.heads()[0]!.request_id;
		ws.emit({ type: "resp_head", request_id, seq: 1, status: 200, headers: [] });
		const read = (await response).text();
		ws.emit({ type: "stream_error", request_id, code, ...(code === "chorus_backpressure" ? { origin: "chorus" as const } : { seq: 2 }) });
		await expect(read).rejects.toThrow();
		expect(state).toMatchObject({ stop: code, unsafe: true });
		if (code === "chorus_backpressure") expect(state.failureSource).toBe("chorus");
		expect((await run()).headers.get("x-cgs-retry")).toBe("never");
		expect(ws.heads()).toHaveLength(1);
	},
);

test("Chorus backpressure resumes the same request without rotating Edge", async () => {
	const { peer, submit, errors, mux } = harness();
	const operation = submit("main");
	const first = await peer();
	await first.attach();
	const head = first.heads()[0]!;
	first.publish(head);
	first.close(1013, "chorus:backpressure");
	const resumed = await peer();
	expect(resumed.url).toBe(first.url);
	const attach = await resumed.attach();
	expect(attach.type).toBe("attach");
	if (attach.type !== "attach") throw new Error("Missing attach frame");
	expect(attach.streams).toContainEqual({ request_id: operation.requestId, resp_seq: 0 });
	expect(resumed.heads()).toEqual([]);
	resumed.finish(head);
	await Bun.sleep(0);
	expect(errors).toEqual([]);
	expect(mux.activeRequestCount()).toBe(0);
});

test("exhausted Chorus backpressure is not reported as Edge unavailability", async () => {
	const { peer, submit, errors, mux } = harness();
	submit("main");
	let socket = await peer();
	const initialUrl = socket.url;
	await socket.attach();
	for (let attempt = 0; attempt <= 8; attempt++) {
		socket.close(1013, "chorus:backpressure");
		if (attempt < 8) {
			socket = await peer();
			expect(socket.url).toBe(initialUrl);
			await socket.attach();
		}
	}
	expect(errors).toMatchObject([{ code: "chorus_backpressure" }]);
	expect(mux.status().state).toBe("stopped");
});

test("Chorus request errors retain their source and stable backpressure code", async () => {
	const { peer, submit, errors } = harness();
	const operation = submit("main");
	const socket = await peer();
	await socket.attach();
	socket.emit({
		type: "stream_error",
		origin: "chorus",
		request_id: operation.requestId,
		code: "chorus_backpressure",
		message: "private server detail",
	});
	expect(errors).toMatchObject([{ code: "chorus_backpressure", failureOrigin: "chorus" }]);
});

test("Responses store=true remains unchanged in the MUX request body", async () => {
	const { peer, mux } = harness();
	const body = JSON.stringify({ model: "gpt-5", store: true, input: "keep upstream storage" });
	const pending = mux.submit(
		{
			contextId: "responses",
			method: "POST",
			path: "/v1/responses",
			headers: [["content-type", "application/json"]],
			body: bytes(body),
			retain: true,
		},
		{ onHead() {}, onBody() {}, onError() {} },
	);
	const socket = await peer();
	await socket.attach();
	const head = socket.heads()[0]!;
	socket.publish(head);
	expect(new TextDecoder().decode(socket.frames[1]!.payload)).toBe(body);
	socket.finish(head);
	await Bun.sleep(0);
	expect(mux.activeRequestCount()).toBe(0);
	expect(pending.requestId).toBe(head.request_id);
});
