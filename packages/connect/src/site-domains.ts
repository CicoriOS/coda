import net from "node:net";
import tls from "node:tls";
import { proxyFor } from "./router/proxy.ts";
import { DISCOVERED_SEEDS } from "./domains.generated.ts";
import { HEALTH_PATH } from "./router/tunnel.ts";

// Server-declared host roles (cgsapi ADR 0027). Dashboard hosts serve the SPA and the API; API-only hosts serve the API
// but no login page. Login links therefore use a dashboard host even when Bootstrap picked an API-only mirror for traffic.
export interface SiteDomains {
  loginMainland?: boolean;
  dashboard: readonly string[];
  api: readonly string[];
}

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const LOOKUP_TIMEOUT_MS = 5_000;
export const TLS_PROBE_TIMEOUT_MS = 5_000;
const PRODUCTION_PANELS: Record<string, true> = {
  "https://ai.cicori.com": true,
  "https://ai.cubegarden.cn": true,
};
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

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
      rejectUnauthorized: false,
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

function normalizePattern(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let pattern = value.trim().toLowerCase();
  if (!pattern) return null;
  if (pattern.includes("://")) {
    try {
      pattern = new URL(pattern).hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  pattern = pattern.replace(/:\d+$/, "").replace(/\.$/, "");
  // Old discovery responses can outlive control of the retired domain (ADR 0113).
  if (pattern === "cnklp.cn" || pattern.endsWith(".cnklp.cn")) return null;
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(2);
    return HOST_RE.test(suffix) ? `*.${suffix}` : null;
  }
  return HOST_RE.test(pattern) ? pattern : null;
}

function patterns(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const pattern = normalizePattern(item);
    return pattern === null ? [] : [pattern];
  });
}

/** `GET /cgi/domains`'s host roles, or null when the server did not declare them (older server, unreachable, malformed). */
export async function fetchSiteDomains(f: FetchFn, baseUrl: string, signal?: AbortSignal): Promise<SiteDomains | null> {
  const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await f(`${baseUrl.replace(/\/+$/, "")}/cgi/domains`, {
      headers: { accept: "application/json" },
      signal: merged,
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      return null;
    }
    const body = (await response.json()) as { dashboard?: unknown; api?: unknown; login_mainland?: unknown } | null;
    const dashboard = patterns(body?.dashboard);
    const api = patterns(body?.api);
    return dashboard.length === 0 && api.length === 0 ? null : {
      dashboard, api, ...(typeof body?.login_mainland === "boolean" ? { loginMainland: body.login_mainland } : {}),
    };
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

function matches(pattern: string, host: string): boolean {
  const suffix = pattern.startsWith("*.") ? pattern.slice(2) : null;
  return suffix !== null ? host.endsWith(`.${suffix}`) && host.length > suffix.length : host === pattern;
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
  const dashboard = domains?.dashboard ?? [];
  if (dashboard.length === 0) return base;

  const trafficHost = hostnameOf(base);
  if (trafficHost && dashboard.some((pattern) => matches(pattern, trafficHost))) return base;

  for (const candidate of candidates) {
    const host = hostnameOf(candidate);
    if (host && dashboard.some((pattern) => matches(pattern, host))) return new URL(candidate).origin;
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
    if (host && dashboard.some((pattern) => matches(pattern, host))) {
      push(new URL(candidate).origin);
    }
  }
  const trafficHost = hostnameOf(base);
  if (trafficHost && dashboard.some((pattern) => matches(pattern, trafficHost))) {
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
  const panels = DISCOVERED_SEEDS.filter(origin => Boolean(PRODUCTION_PANELS[origin]));
  const production = options.allowServerListed !== false && (panels.some(panel => domains?.dashboard.includes(new URL(panel).hostname))
    || DISCOVERED_SEEDS.some(origin => origin === trafficBase));
  const preferred = production && domains?.loginMainland !== undefined
    ? domains.loginMainland ? "https://ai.cubegarden.cn" : "https://ai.cicori.com"
    : undefined;
  const ordered = production && panels.length > 0
    ? preferred
      ? [preferred, ...panels.filter(origin => origin !== preferred)]
      : panels
    : dashboardCandidates(trafficBase, domains, candidates, options);
  if (ordered.length <= 1) return ordered[0]!;

  const f = options.fetch ?? fetch;
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const tlsProbe = options.tlsProbe ?? probeTlsHandshake;
  const tlsTimeoutMs = options.tlsTimeoutMs ?? TLS_PROBE_TIMEOUT_MS;

  for (const origin of ordered) {
    if (options.signal?.aborted) break;
    if (PRODUCTION_PANELS[origin]) {
      const reachable = await tlsProbe(origin, { timeoutMs: tlsTimeoutMs, signal: options.signal }).catch(() => false);
      if (!reachable) continue;
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const proxy = proxyFor(new URL(origin), env);
    try {
      const init: RequestInit & { proxy?: string } = { signal };
      if (proxy) init.proxy = proxy;
      const res = await f(new URL(HEALTH_PATH, origin).toString(), init);
      await res.arrayBuffer().catch(() => {});
      if (res.status === 200 || res.status === 204 || res.status === 301 || res.status === 302) return origin;
    } catch {
      if (options.signal?.aborted) break;
    }
  }

  return ordered[0]!;
}
