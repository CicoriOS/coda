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

test("router discovers API domains from cubegarden.cn after cicori.com TLS fails", async () => {
  const fetched: string[] = [];
  const router = createRouter({
    upstream: ["https://ai.cicori.com", "https://ai.cubegarden.cn"],
    discoverDomains: true,
    cloudflare: { enabled: false },
    cloudflareHooks: { resolve: async () => [] },
    env: {},
    tlsProbe: async (origin) => origin !== "https://ai.cicori.com",
    directFetch: async (req) => {
      fetched.push(req.url);
      if (req.url.startsWith("https://ai.cicori.com/")) throw new Error("cicori.com must not be fetched after TLS failure");
      const health = { status: 200, headers: { [ORIGIN_HEADER]: "1", "cf-ray": "test" } };
      if (req.url === "https://ai.cubegarden.cn/cgi/tunnel/health") return new Response("ok", health);
      if (req.url === "https://ai.cubegarden.cn/cgi/domains") {
        return Response.json({
          dashboard: ["ai.cicori.com", "ai.cubegarden.cn"],
          api: ["api.cicori.com", "api.cubegarden.cn"],
        });
      }
      if (req.url === "https://api.cubegarden.cn/cgi/tunnel/health") return new Response("ok", health);
      if (req.url === "https://api.cicori.com/cgi/tunnel/health") throw new Error("api.cicori.com unreachable");
      throw new Error(`unexpected request: ${req.url}`);
    },
  });
  try {
    await router.ready();
    expect(router.upstream()).toBe("https://api.cubegarden.cn");
    expect(fetched).toContain("https://ai.cubegarden.cn/cgi/domains");
    expect(fetched.some((url) => url.startsWith("https://ai.cicori.com/"))).toBe(false);
  } finally {
    router.stop();
  }
});
