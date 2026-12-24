import net from "node:net";
import tls from "node:tls";
import { proxyFor } from "./router/proxy.ts";
import { matchesDomain, PANEL_ORIGINS, readSiteDomains, type SiteDomains } from "./remote/wire/discovery.ts";
import { HEALTH_PATH } from "./router/tunnel.ts";

export type { SiteDomains, SiteEdge } from "./remote/wire/discovery.ts";

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const LOOKUP_TIMEOUT_MS = 5_000;
export const TLS_PROBE_TIMEOUT_MS = 5_000;

export interface TlsProbeOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type TlsProbe = (origin: string, options?: TlsProbeOptions) => Promise<boolean>;

/**
 * True when the TCP connection and TLS handshake finish within the deadline (5 s by default). A timeout, an
 * ECONNRESET/RST or any other handshake failure returns false so bootstrap immediately tries the next panel domain.
 */
export function probeTlsHandshake(origin: string, options: TlsProbeOptions = {}): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return Promise.resolve(false);
  }
  if (url.protocol === "http:") return Promise.resolve(true);
  if (url.protocol !== "https:") return Promise.resolve(false);
  if (options.signal?.aborted) return Promise.resolve(false);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port || 443);
  const timeoutMs = options.timeoutMs ?? TLS_PROBE_TIMEOUT_MS;
  const { promise, resolve } = Promise.withResolvers<boolean>();
  let settled = false;
  let socket: tls.TLSSocket | undefined;
  const finish = (ok: boolean) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    try {
      socket?.destroy();
    } catch {
      /* already closed */
    }
    resolve(ok);
  };
  const timer = setTimeout(() => finish(false), timeoutMs);
  timer.unref?.();
  const onAbort = () => finish(false);
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    socket = tls.connect({
      host,
      port,
      servername: net.isIP(host) ? undefined : host,
    });
  } catch {
    finish(false);
    return promise;
  }
  socket.once("secureConnect", () => finish(true));
  socket.once("error", () => finish(false));
  socket.once("close", () => finish(false));
  return promise;
}

/** `GET /cgi/domains`'s host roles, or null when the server did not declare them (older server, unreachable, malformed). */
export async function fetchSiteDomains(f: FetchFn, baseUrl: string, signal?: AbortSignal): Promise<SiteDomains | null> {
  const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const base = baseUrl.replace(/\/+$/, "");
    const response = await f(`${base}/cgi/domains`, {
      headers: { accept: "application/json" },
      signal: merged,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    return await readSiteDomains(response, base);
  } catch {
    return null;
  }
}

function hostnameOf(origin: string): string | null {
  try {
    return new URL(origin).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
}

export interface LoginOriginOptions {
  /**
   * Whether an exact dashboard host the server declares may be used even when it is not in the candidate list. Set false
   * for `CICORI_BASE_URL` overrides so a test server can never send a login to a production domain.
   */
  allowServerListed?: boolean;
}

/** The origin a browser login page must open on: a declared dashboard host, else the traffic origin (unrestricted sites). */
export function loginOrigin(
  trafficBase: string,
  domains: SiteDomains | null | undefined,
  candidates: readonly string[] = [],
  options: LoginOriginOptions = {},
): string {
  const base = trafficBase.replace(/\/+$/, "");
  if (PANEL_ORIGINS.includes(base)) return base;
  const dashboard = domains?.dashboard ?? [];
  if (dashboard.length === 0) return base;

  const trafficHost = hostnameOf(base);
  if (trafficHost && dashboard.some((pattern) => matchesDomain(pattern, trafficHost))) return base;

  for (const candidate of candidates) {
    const host = hostnameOf(candidate);
    if (host && dashboard.some((pattern) => matchesDomain(pattern, host))) return new URL(candidate).origin;
  }

  if (options.allowServerListed !== false) {
    const exact = dashboard.find((pattern) => !pattern.startsWith("*."));
    if (exact) return `${new URL(base).protocol}//${exact}`;
  }
  return base;
}

export interface SelectDashboardOriginOptions extends LoginOriginOptions {
  fetch?: FetchFn;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Test seam for the TLS handshake reachability probe. */
  tlsProbe?: TlsProbe;
  tlsTimeoutMs?: number;
}

const PROBE_TIMEOUT_MS = 3_000;

/**
 * Ordered dashboard origin candidates: server-configured exact dashboard hosts first (preserving order),
 * then matching candidate origins, then `trafficBase` if it matches.
 */
function dashboardCandidates(
  trafficBase: string,
  domains: SiteDomains | null | undefined,
  candidates: readonly string[],
  options: LoginOriginOptions,
): string[] {
  const base = trafficBase.replace(/\/+$/, "");
  const dashboard = domains?.dashboard ?? [];
  if (dashboard.length === 0) return [base];

  const protocol = new URL(base).protocol;
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (origin: string) => {
    if (!seen.has(origin)) {
      seen.add(origin);
      out.push(origin);
    }
  };

  if (options.allowServerListed !== false) {
    for (const pattern of dashboard) {
      if (!pattern.startsWith("*.")) push(`${protocol}//${pattern}`);
    }
  }
  for (const candidate of candidates) {
    const host = hostnameOf(candidate);
    if (host && dashboard.some((pattern) => matchesDomain(pattern, host))) {
      push(new URL(candidate).origin);
    }
  }
  const trafficHost = hostnameOf(base);
  if (trafficHost && dashboard.some((pattern) => matchesDomain(pattern, trafficHost))) {
    push(base);
  }

  return out.length > 0 ? out : [loginOrigin(trafficBase, domains, candidates, options)];
}

/**
 * Pick the first reachable dashboard origin in server-configured order, probing each through
 * the local environment's proxy (`proxyFor`) and falling back to the next on failure.
 */
export async function selectDashboardOrigin(
  trafficBase: string,
  domains: SiteDomains | null | undefined,
  candidates: readonly string[] = [],
  options: SelectDashboardOriginOptions = {},
): Promise<string> {
  const production = options.allowServerListed !== false && (PANEL_ORIGINS.includes(trafficBase)
    || candidates.some(origin => PANEL_ORIGINS.includes(origin)));
  const preferred = production && domains?.loginMainland !== undefined
    ? domains.loginMainland ? "https://ai.cubegarden.cn" : "https://ai.cicori.com"
    : undefined;
  const ordered = production
    ? preferred
      ? [preferred, ...PANEL_ORIGINS.filter(origin => origin !== preferred)]
      : PANEL_ORIGINS
    : dashboardCandidates(trafficBase, domains, candidates, options);
  if (ordered.length <= 1) return ordered[0]!;

  const f = options.fetch ?? fetch;
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const tlsProbe = options.tlsProbe ?? probeTlsHandshake;
  const tlsTimeoutMs = options.tlsTimeoutMs ?? TLS_PROBE_TIMEOUT_MS;

  for (const origin of ordered) {
    if (options.signal?.aborted) break;
    if (PANEL_ORIGINS.includes(origin)) {
      const reachable = await tlsProbe(origin, { timeoutMs: tlsTimeoutMs, signal: options.signal }).catch(() => false);
      if (!reachable) continue;
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const proxy = proxyFor(new URL(origin), env);
    try {
      const init: RequestInit & { proxy?: string } = { signal, redirect: "error", credentials: "omit", cache: "no-store" };
      if (proxy) init.proxy = proxy;
      const res = await f(new URL(HEALTH_PATH, origin).toString(), init);
      await res.arrayBuffer().catch(() => {});
      if (!res.redirected && (res.status === 200 || res.status === 204)) return origin;
    } catch {
      if (options.signal?.aborted) break;
    }
  }

  return ordered[0]!;
}
