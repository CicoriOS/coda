import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { writeAccount } from "../../src/account.ts";
import { createCalls } from "../../src/desktop/calls.ts";
import type { SidecarContext } from "../../src/desktop/context.ts";
import { remoteCalls } from "../../src/desktop/remote.ts";
import { createRouter } from "../../src/router/index.ts";
import { ORIGIN_HEADER } from "../../src/router/tunnel.ts";
import { fetchSiteDomains } from "../../src/site-domains.ts";

const panel = "https://panel.test";
const publication = {
  dashboard: ["panel.test"],
  api: ["panel.test", "i.test", "r.test", "s.test", "*.wild.test"],
  edges: [
    { id: "inference", endpoints: ["https://i.test:8443"], inference: true },
    { id: "relay", endpoints: ["https://r.test"], relay: true },
    { id: "backup", endpoints: ["https://s.test"], relay: true },
    { id: "untrusted", endpoints: [
      "https://panel.test", "https://i.test/", "http://r.test", "https://user@i.test", "https://i.test?q",
      "https://i.test#", "https://i.test/../", "https://gone.test", "https://foo.wild.test",
    ], inference: true, relay: true },
  ],
};

function site(domains: object, origin = panel) {
  const sockets: string[] = [];
  const requests: string[] = [];
  const router = createRouter({
    upstream: origin, discoverDomains: true, env: {},
    directFetch: async req => {
      if (req.url === `${origin}/cgi/domains`) return Response.json(domains);
      if (req.url.endsWith("/cgi/tunnel/health")) return new Response("ok", { headers: { [ORIGIN_HEADER]: "1" } });
      requests.push(req.url);
      return Response.json({ ticket: "single-use" }, { headers: { "x-cgs-edge-id": "inference" } });
    },
    webSocket(url) {
      sockets.push(url);
      return new EventTarget() as WebSocket;
    },
  });
  return { router, sockets, requests };
}

const relayOnly = { id: "relay", inference: false, relay: true, endpoints: ["https://r.test:443"] };
const listing = { dashboard: ["ai.cicori.com", "ai.cubegarden.cn"], api: [], edges: [relayOnly] };

test("either fixed panel may publish relay-only nodes outside api; device credentials never go to a panel", async () => {
  for (const origin of ["https://ai.cicori.com", "https://ai.cubegarden.cn"]) {
    const domains = { ...listing };
    const { router, sockets, requests } = site(domains, origin);
    try {
      await router.ready();
      expect(router.upstream()).toBe(origin);
      expect(await router.gatewayRoutes()).toEqual([]);
      await expect(router.fetch(new Request("https://ignored.test/v1/messages", { method: "POST" }))).rejects.toThrow("gateway_unavailable");
      const ws = await router.socket("/cgi/relay", {});
      ws.dispatchEvent(new Event("open"));
      expect(sockets).toEqual(["wss://r.test/cgi/relay"]);
      domains.edges = [];
      await expect(router.socket("/cgi/relay", {})).rejects.toThrow("relay_unavailable");
      expect(router.relayEndpoints()).toEqual([]);
      expect(sockets).toHaveLength(1);
      expect(requests).toEqual([]);
    } finally { router.stop(); }
  }
});

test("a self-declared dashboard, wrong scheme or port, or substituted response cannot authorize unlisted relay hosts", async () => {
  for (const origin of [panel, "http://ai.cicori.com", "https://ai.cubegarden.cn:8443", "https://ai.cicori.com.other.test"]) {
    for (const api of [[], ["r.test"]]) {
      const domains = await fetchSiteDomains(async () => Response.json({ ...listing, api, dashboard: [...listing.dashboard, new URL(origin).hostname] }), origin);
      expect(domains?.edges).toEqual([]);
    }
  }
  const result = await fetchSiteDomains(async () => {
    const response = Response.json(listing);
    Object.defineProperty(response, "url", { value: `${panel}/cgi/domains` });
    return response;
  }, "https://ai.cicori.com");
  expect(result).toBeNull();
});

test("relay-only membership never relaxes public origin checks or grants unlisted inference", async () => {
  const { router } = site({
    dashboard: ["panel.test", "*.dash.test"],
    api: ["I.test", "*.wild.test", "https://other.test", "alt.test:443"],
    edges: [
      { ...relayOnly, endpoints: [
        "https://r.test:443", "https://s.test:8443", "https://ai.cicori.com", "https://ai.cubegarden.cn:8443",
        "https://panel.test", "https://x.dash.test", "https://a.cnklp.cn", "https://127.0.0.1", "https://127.1",
        "https://0x7f000001", "https://[::1]", "https://localhost", "https://host.local", "https://host.internal",
        "https://*.wild.test", "http://x.test", "https://user@x.test", "https://x.test?", "https://x.test#",
        "https://x.test/", "https://x.test/../", "https://x.test:0", "https://x.test:0443", "https://x.test:65536",
      ] },
      { id: "both", inference: true, relay: true, endpoints: ["https://i.test", "https://other.test", "https://alt.test", "https://x.wild.test"] },
      { id: "missing", relay: true, endpoints: ["https://missing.test"] },
    ],
  }, "https://ai.cicori.com");
  try {
    await router.ready();
    expect(router.gatewayOrigins()).toEqual(["https://i.test"]);
    expect(router.relayEndpoints()?.sort()).toEqual(["https://i.test", "https://r.test", "https://s.test:8443"]);
  } finally { router.stop(); }
});

test("different roles, default ports or distinct ports cannot disguise conflicting host ownership", async () => {
  const repeated = { ...relayOnly, endpoints: ["https://r.test", "https://R.test:8443"] };
  const result = await fetchSiteDomains(async () => Response.json({ ...listing, edges: [repeated] }), "https://ai.cicori.com");
  expect(result?.edges).toEqual([]);
  for (const conflict of [
    { id: "other", endpoints: ["https://R.test"], inference: true },
    { id: "other", endpoints: ["https://r.test:8443"], inference: true },
    { id: "relay", endpoints: ["https://other.test"], relay: true },
  ]) {
    const domains = await fetchSiteDomains(async () => Response.json({ ...listing, edges: [relayOnly, conflict] }), "https://ai.cicori.com");
    expect(domains?.edges).toEqual([]);
  }
});

test("an absent production manifest cannot authorize API-only credentials or move CGI off the panel", async () => {
  const origin = "https://ai.cicori.com";
  const { router, sockets, requests } = site({ dashboard: ["other.test"], api: ["i.test"] }, origin);
  try {
    await router.ready();
    expect(router.upstream()).toBe(origin);
    expect(await router.gatewayRoutes()).toEqual([]);
    expect(router.relayEndpoints()).toEqual([]);
    await expect(router.fetch(new Request("https://ignored.test/v1/models"))).rejects.toThrow("gateway_unavailable");
    await expect(router.socket("/cgi/relay", {})).rejects.toThrow("relay_unavailable");
    await router.fetch(new Request("https://ignored.test/cgi/client/remote/devices"));
    expect(requests).toEqual([`${origin}/cgi/client/remote/devices`]);
    expect(sockets).toHaveLength(0);
  } finally { router.stop(); }
});

test("native HTTP recovers from an empty manifest using fresh discovery before sending the request once", async () => {
  const domains = { ...listing, api: ["i.test"], edges: [] as typeof listing.edges };
  const { router, requests } = site(domains, "https://ai.cubegarden.cn");
  try {
    await router.ready();
    expect(router.gatewayOrigins()).toEqual([]);
    domains.edges = [{ id: "inference", inference: true, relay: false, endpoints: ["https://i.test"] }];
    await router.fetch(new Request("https://ignored.test/v1/messages", { method: "POST" }));
    expect(requests).toEqual(["https://i.test/v1/messages"]);
  } finally { router.stop(); }
});

test("relay discovery recovers without moving inference and refuses an obsolete listing on refresh failure", async () => {
  let publication: object | null = { ...listing, api: ["i.test"], edges: [{ id: "infer", inference: true, endpoints: ["https://i.test"] }] };
  const sockets: string[] = [];
  const router = createRouter({
    upstream: "https://ai.cicori.com", env: {},
    directFetch: async req => {
      if (req.url.endsWith("/cgi/tunnel/health")) return new Response("ok", { headers: { [ORIGIN_HEADER]: "1" } });
      if (!publication) throw new Error("offline");
      return Response.json(publication);
    },
    webSocket(url) {
      sockets.push(url);
      return new EventTarget() as WebSocket;
    },
  });
  try {
    await router.ready();
    expect(router.gatewayOrigins()).toEqual(["https://i.test"]);
    expect(router.relayEndpoints()).toEqual([]);
    publication = { ...listing, api: ["i.test"], edges: [{ id: "infer", inference: true, endpoints: ["https://i.test"] }, relayOnly] };
    (await router.socket("/cgi/relay", {})).dispatchEvent(new Event("open"));
    expect(router.gatewayOrigins()).toEqual(["https://i.test"]);
    publication = null;
    await expect(router.socket("/cgi/relay", {})).rejects.toThrow("relay_unavailable");
    expect(sockets).toEqual(["wss://r.test/cgi/relay"]);
    expect(router.gatewayOrigins()).toEqual([]);
  } finally { router.stop(); }
});

test("inference and relay use disjoint endpoint sets even when every HTTP probe succeeds", async () => {
  const { router, sockets, requests } = site(publication);
  try {
    await router.ready();
    expect(router.gatewayOrigins()).toEqual(["https://i.test:8443"]);
    expect(router.relayEndpoints()?.sort()).toEqual(["https://r.test", "https://s.test"]);
    await router.fetch(new Request("https://external.test/v1/messages", { method: "POST" }));
    expect(requests).toEqual(["https://i.test:8443/v1/messages"]);
    for (let i = 0; i < 6; i++) {
      const ws = await router.socket("/cgi/relay", {});
      ws.dispatchEvent(new Event("error"));
      await Bun.sleep(0);
    }
    expect(new Set(sockets).size).toBe(1);
    const healthy = await router.socket("/cgi/relay", {});
    healthy.dispatchEvent(new Event("open"));
    expect(sockets[6]).not.toBe(sockets[0]);
    expect(sockets.every(url => /^wss:\/\/[rs]\.test\/cgi\/relay$/.test(url))).toBe(true);
    expect(router.gatewayOrigins()).toEqual(["https://i.test:8443"]);
  } finally { router.stop(); }
});

test("upgrade denials do not poison relay health or bypass access policy by changing nodes", async () => {
  const { router, sockets } = site(publication);
  try {
    for (let i = 0; i < 7; i++) {
      const ws = await router.socket("/cgi/relay", {});
      ws.dispatchEvent(new CloseEvent("close", { code: 4403 }));
      await Bun.sleep(0);
    }
    expect(new Set(sockets).size).toBe(1);
  } finally { router.stop(); }
});

test("missing edges uses legacy API hosts; empty, malformed and ambiguous manifests never downgrade", async () => {
  const legacy = site({ dashboard: ["panel.test"], api: ["i.test"] });
  try {
    await legacy.router.ready();
    expect(legacy.router.gatewayOrigins()).toEqual(["https://i.test"]);
    expect(legacy.router.relayEndpoints()).toBeUndefined();
  } finally { legacy.router.stop(); }
  for (const edges of [[], null, [...publication.edges, { id: "two", endpoints: ["https://r.test"], inference: true }]]) {
    const { router, sockets, requests } = site({ ...publication, edges });
    try {
      await router.ready();
      expect(router.gatewayOrigins()).toEqual([]);
      expect(router.relayEndpoints()).toEqual([]);
      await expect(router.socket("/cgi/relay", {})).rejects.toThrow("relay_unavailable");
      await expect(router.fetch(new Request("https://ignored.test/v1/messages", { method: "POST" }))).rejects.toThrow("gateway_unavailable");
      expect(sockets).toHaveLength(0);
      expect(requests).toHaveLength(0);
    } finally { router.stop(); }
  }
});

test("the fastest healthy inference host binds its node, even across a manifest refresh or withdrawal", async () => {
  const domains = { ...listing, api: ["a.test", "b.test", "c.test"], edges: [
    { id: "other", inference: true, relay: true, endpoints: ["https://c.test"] },
    { id: "selected", inference: true, relay: false, endpoints: ["https://a.test", "https://b.test"] },
  ] };
  const sent: string[] = [];
  let fastest = "b.test";
  const router = createRouter({
    upstream: "https://ai.cicori.com", env: {},
    directFetch: async req => {
      const { hostname, pathname } = new URL(req.url);
      if (pathname === "/cgi/domains") return Response.json(domains);
      if (pathname === "/cgi/tunnel/health") {
        return new Response(null, { headers: hostname === fastest ? { [ORIGIN_HEADER]: "1" } : {} });
      }
      sent.push(hostname);
      return new Response(null, { headers: { "x-cgs-edge-id": "selected" } });
    },
  });
  try {
    await router.ready();
    expect(router.gatewayOrigins()).toEqual(["https://b.test", "https://a.test"]);
    expect(router.relayEndpoints()).toEqual(["https://c.test"]);
    const request = () => router.fetch(new Request("https://ignored.test/v1/messages", { method: "POST" }));
    await request();
    fastest = "c.test";
    expect((await router.gatewayRoutes(true)).map(r => r.edgeId)).toEqual(["selected", "selected"]);
    domains.edges.pop();
    expect(await router.gatewayRoutes(true)).toEqual([]);
    await expect(request()).rejects.toMatchObject({ code: "edge_unavailable" });
    expect(sent).toEqual(["b.test"]);
  } finally { router.stop(); }
});

test("when ordinary inference paths fail the best Cloudflare IP selects the node without moving panel traffic", async () => {
  const traffic: string[] = [];
  const router = createRouter({
    upstream: "https://ai.cicori.com", env: {}, cloudflare: { enabled: true, ips: ["192.0.2.1"], sample: 0 },
    directFetch: async req => {
      if (req.url.endsWith("/cgi/domains")) return Response.json({ ...listing, api: ["a.test", "b.test"],
        edges: ["a", "b"].map(id => ({ id, inference: true, endpoints: [`https://${id}.test`] })) });
      throw new Error("unreachable");
    },
    cloudflareHooks: {
      resolve: async () => [],
      probe: async host => host === "b.test" ? 5 : 50,
      pinned: (host, ip) => async req => {
        traffic.push(`${host}:${ip}:${req.url}`);
        return new Response(null, { headers: { "x-cgs-edge-id": "b" } });
      },
    },
  });
  try {
    await router.ready();
    expect(router.upstream()).toBe("https://ai.cicori.com");
    expect(await router.gatewayRoutes()).toMatchObject([{ edgeId: "b", ip: "192.0.2.1" }]);
    await router.fetch(new Request("https://ignored.test/v1/messages", { method: "POST" }));
    expect(traffic).toEqual(["b.test:192.0.2.1:https://b.test/v1/messages"]);
  } finally { router.stop(); }
});

test("a redirected domain listing cannot introduce a new credential destination", async () => {
  const result = await fetchSiteDomains(async (_url, init) => {
    expect(init?.redirect).toBe("error");
    const response = Response.json(publication);
    Object.defineProperty(response, "redirected", { value: true });
    return response;
  }, panel);
  expect(result).toBeNull();
});

test("desktop ticket exposes only the filtered relay origins, preserving the distinction between absent and empty", async () => {
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "coda-edge-"));
  try {
    writeAccount(agentDir, {
      baseUrl: panel, accessToken: "cgc_test", refreshToken: "cgr_test", expiresAt: Date.now() + 3600000,
      models: [], capabilities: {}, pricing: {}, userId: 1, deviceId: 2,
    });
    const ctx = { agentDir, state: () => ({ phase: "ready" }) } as SidecarContext;
    for (const domains of [publication, { ...publication, edges: [] }, { api: ["i.test"] }]) {
      const { router, requests } = site(domains);
      try {
        const calls = await createCalls(ctx, [remoteCalls({
          fetch: router.fetch, router: () => router, origin: async () => router.upstream(),
        })]);
        if ("edges" in domains && !domains.edges.length) {
          await expect(calls.call("remote.ticket", { device_id: 3 })).rejects.toThrow("remote_unavailable");
          expect(requests).toEqual([]);
          continue;
        }
        const ticket = await calls.call("remote.ticket", { device_id: 3 }) as { relayEndpoints?: string[] };
        if ("edges" in domains) {
          expect(requests).toEqual([`${panel}/cgi/client/remote/tickets`]);
          expect(ticket.relayEndpoints?.sort()).toEqual(["https://r.test", "https://s.test"]);
        } else {
          expect(ticket).not.toHaveProperty("relayEndpoints");
        }
      } finally { router.stop(); }
    }
  } finally { await fs.rm(agentDir, { recursive: true, force: true }); }
});
