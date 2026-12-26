import { expect, test } from "bun:test";
import net from "node:net";
import { ORIGIN_HEADER } from "../../src/router/tunnel.ts";
import { createRouter } from "../../src/router/index.ts";
import { probeTlsHandshake, selectDashboardOrigin } from "../../src/site-domains.ts";

async function withServer(onConnection: (socket: net.Socket) => void, run: (port: number) => Promise<void>): Promise<void> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    onConnection(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await run(port);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("a stalled TLS handshake is abandoned after the timeout", async () => {
  await withServer(() => {}, async (port) => {
    const started = Date.now();
    expect(await probeTlsHandshake(`https://127.0.0.1:${port}`, { timeoutMs: 80 })).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

test("a reset TLS connection is abandoned immediately", async () => {
  await withServer((socket) => socket.resetAndDestroy(), async (port) => {
    const started = Date.now();
    expect(await probeTlsHandshake(`https://127.0.0.1:${port}`, { timeoutMs: 2_000 })).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});

test("dashboard selection drops cicori.com after a TLS failure and keeps cubegarden.cn", async () => {
  const tlsCalls: { origin: string; timeoutMs?: number }[] = [];
  const fetches: string[] = [];
  const origin = await selectDashboardOrigin("https://ai.cicori.com", null, ["https://ai.cicori.com", "https://ai.cubegarden.cn"], {
    env: {},
    tlsProbe: async (target, options) => {
      tlsCalls.push({ origin: target, ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) });
      return target !== "https://ai.cicori.com";
    },
    fetch: async (input) => {
      fetches.push(input instanceof Request ? input.url : String(input));
      return new Response("ok", { status: 200 });
    },
  });
  expect(origin).toBe("https://ai.cubegarden.cn");
  expect(tlsCalls).toEqual([
    { origin: "https://ai.cicori.com", timeoutMs: 5_000 },
    { origin: "https://ai.cubegarden.cn", timeoutMs: 5_000 },
  ]);
  expect(fetches).toEqual(["https://ai.cubegarden.cn/cgi/tunnel/health"]);
});

test("even a server preference for cicori.com falls back when its TLS probe fails", async () => {
  const fetches: string[] = [];
  const origin = await selectDashboardOrigin(
    "https://ai.cubegarden.cn",
    { loginMainland: false, dashboard: ["ai.cicori.com", "ai.cubegarden.cn"], api: [] },
    ["https://ai.cicori.com", "https://ai.cubegarden.cn"],
    {
      env: {},
      tlsProbe: async (target) => target !== "https://ai.cicori.com",
      fetch: async (input) => {
        fetches.push(input instanceof Request ? input.url : String(input));
        return new Response("ok", { status: 200 });
      },
    },
  );
  expect(origin).toBe("https://ai.cubegarden.cn");
  expect(fetches).toEqual(["https://ai.cubegarden.cn/cgi/tunnel/health"]);
});

test("a stalled primary loses to the backup and slow CF routes do not outrank a faster API", async () => {
  let primary: AbortSignal | undefined;
  const router = createRouter({
    upstream: ["https://primary.test", "https://backup.test"],
    discoverDomains: true,
    env: {},
    directFetch: async req => {
      const { hostname } = new URL(req.url);
      if (hostname === "primary.test") {
        primary = req.signal;
        const stalled = Promise.withResolvers<Response>();
        req.signal.addEventListener("abort", () => stalled.reject(req.signal.reason));
        return stalled.promise;
      }
      if (hostname === "backup.test") return Response.json({ api: ["slow.test", "cdn.test", "fast.test"] });
      if (hostname === "cdn.test") return new Response("not the origin");
      if (hostname === "slow.test") {
        await Bun.sleep(25);
        return new Response("ok", { headers: { [ORIGIN_HEADER]: "1", "cf-ray": "test" } });
      }
      return new Response("ok", { headers: { [ORIGIN_HEADER]: "1" } });
    },
  });
  try {
    await router.ready();
    expect(primary?.aborted).toBe(true);
    expect(router.gatewayOrigins().slice(0, 2)).toEqual(["https://fast.test", "https://slow.test"]);
  } finally {
    router.stop();
  }
});

test("a reset during discovery keeps CGI on the second panel and ranks reachable inference edges separately", async () => {
  const fetched: string[] = [];
  const router = createRouter({
    upstream: ["https://ai.cicori.com", "https://ai.cubegarden.cn"],
    discoverDomains: true,
    cloudflare: { enabled: false },
    cloudflareHooks: { resolve: async () => [] },
    env: {},
    directFetch: async (req) => {
      fetched.push(req.url);
      if (req.url === "https://ai.cicori.com/cgi/domains") throw new Error("ECONNRESET");
      const health = { status: 200, headers: { [ORIGIN_HEADER]: "1", "cf-ray": "test" } };
      if (req.url === "https://ai.cubegarden.cn/cgi/tunnel/health") return new Response("ok", health);
      if (req.url === "https://ai.cubegarden.cn/cgi/domains") {
        return Response.json({
          dashboard: ["ai.cicori.com", "ai.cubegarden.cn"],
          api: ["api.cicori.com", "api.cubegarden.cn"],
          edges: [{ id: "edge", inference: true, relay: false, endpoints: ["https://api.cicori.com", "https://api.cubegarden.cn"] }],
        });
      }
      if (req.url === "https://api.cubegarden.cn/cgi/tunnel/health") return new Response("ok", health);
      if (req.url === "https://api.cicori.com/cgi/tunnel/health") throw new Error("api.cicori.com unreachable");
      throw new Error(`unexpected request: ${req.url}`);
    },
  });
  try {
    await router.ready();
    expect(router.upstream()).toBe("https://ai.cubegarden.cn");
    expect(fetched).toContain("https://ai.cubegarden.cn/cgi/domains");
    expect(router.gatewayOrigins()[0]).toBe("https://api.cubegarden.cn");
    expect(fetched.slice(0, 2)).toEqual(["https://ai.cicori.com/cgi/domains", "https://ai.cubegarden.cn/cgi/domains"]);
  } finally {
    router.stop();
  }
});

test("a failed token exchange selects a healthy panel for the next request without replaying the POST", async () => {
  const sends: string[] = [];
  const router = createRouter({
    upstream: ["https://first.test", "https://second.test"],
    env: {},
    directFetch: async req => {
      const { hostname } = new URL(req.url);
      if (req.method === "GET") {
        if (sends.length && hostname === "first.test") throw new Error("offline");
        return new Response("ok", { headers: { [ORIGIN_HEADER]: "1" } });
      }
      sends.push(hostname);
      return new Response(null, { status: hostname === "first.test" ? 504 : 200 });
    },
  });
  const request = () => new Request("https://first.test/cgi/client/auth/token", { method: "POST", body: "{}" });
  try {
    expect((await router.fetch(request())).status).toBe(504);
    expect(sends).toEqual(["first.test"]);
    expect((await router.fetch(request())).status).toBe(200);
    expect(sends).toEqual(["first.test", "second.test"]);
  } finally {
    router.stop();
  }
});

test("a dashboard listing and a redirect cannot expand login beyond the two fixed panels", async () => {
  const probes: string[] = [];
  const selected = await selectDashboardOrigin("https://ai.cicori.com", {
    dashboard: ["other.test"], api: [], loginMainland: true,
  }, [], {
    env: {},
    tlsProbe: async () => true,
    fetch: async (input, init) => {
      probes.push(String(input));
      if (init?.redirect !== "error") throw new Error("unsafe health check");
      return probes.length === 1 ? Response.redirect("https://other.test", 302) : new Response("ok");
    },
  });
  expect(probes).toEqual(["https://ai.cubegarden.cn/cgi/tunnel/health", "https://ai.cicori.com/cgi/tunnel/health"]);
  expect(selected).toBe("https://ai.cicori.com");
});
