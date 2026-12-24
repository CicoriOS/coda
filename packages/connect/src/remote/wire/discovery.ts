// Chorus ADR 0093. Shared by the device router and Conduit. A listing cannot
// confer panel authority on its own source by naming it in `dashboard`.
export const PANEL_ORIGINS: readonly string[] = Object.freeze([
  "https://ai.cicori.com",
  "https://ai.cubegarden.cn",
]);

export interface SiteDomains {
  loginMainland?: boolean;
  dashboard: readonly string[];
  api: readonly string[];
  /** Absent on legacy sites. An explicitly empty manifest disables both services. */
  edges?: readonly SiteEdge[];
}

export interface SiteEdge {
  id: string;
  endpoints: string[];
  inference: boolean;
  relay: boolean;
}

const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function normalizePattern(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let pattern = value.trim().toLowerCase();
  if (!pattern) return null;
  if (pattern.includes("://")) {
    try {
      pattern = new URL(pattern).hostname;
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

export function matchesDomain(pattern: string, host: string): boolean {
  return pattern.startsWith("*.") ? host.endsWith(pattern.slice(1)) : host === pattern;
}

/** Check the raw authority before URL normalization can erase e.g. credentials, a path or a query. */
export function edgeOrigin(value: unknown): URL | null {
  if (typeof value !== "string" || !/^https:\/\/[a-z0-9.-]+(?::[1-9][0-9]{0,4})?$/i.test(value)) return null;
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  const host = url.hostname;
  // WHATWG URL canonicalizes even abbreviated, octal and hexadecimal IPv4 literals.
  if (host.length > 253 || !host.includes(".") || /^[0-9.]+$/.test(host) || normalizePattern(host) !== host ||
      /\.(?:localhost|local|internal|lan|home\.arpa)$/.test(host) || PANEL_ORIGINS.includes(`https://${host}`)) return null;
  return url;
}

function parseEdges(value: unknown, api: unknown, dashboard: string[], source: URL): SiteEdge[] {
  if (!Array.isArray(value) || !Array.isArray(api)) return [];
  const trusted = PANEL_ORIGINS.includes(source.origin) && source.href === `${source.origin}/`;
  // The legacy pattern parser also accepts URLs, ports and wildcards. None
  // of those is an exact hostname authorizing an inference credential.
  const allowed = new Set(api.filter((v): v is string => typeof v === "string").map(v => v.toLowerCase()));
  const ids = new Set<string>();
  const hosts = new Set<string>();
  const entries: SiteEdge[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const edge = raw as Partial<SiteEdge>;
    if (typeof edge.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(edge.id) || !Array.isArray(edge.endpoints)) continue;
    if (ids.has(edge.id)) return [];
    ids.add(edge.id);
    const relayOnly = edge.inference === false && edge.relay === true;
    const endpoints: string[] = [];
    for (const endpoint of edge.endpoints) {
      const url = edgeOrigin(endpoint);
      if (!url || source.hostname === url.hostname || dashboard.some(pattern => matchesDomain(pattern, url.hostname))) continue;
      // Check *all* roles before filtering. Different ports cannot transfer a host to another node.
      if (hosts.has(url.hostname)) return [];
      hosts.add(url.hostname);
      if (relayOnly ? trusted : allowed.has(url.hostname)) endpoints.push(url.origin);
    }
    const inference = edge.inference === true;
    const relay = edge.relay === true;
    if (endpoints.length && (inference || relay)) entries.push({ id: edge.id, endpoints, inference, relay });
  }
  return entries;
}

/** Only consume the direct response to this origin's GET /cgi/domains. Never follow a redirect. */
export async function readSiteDomains(response: Response, base: string): Promise<SiteDomains | null> {
  const source = new URL(base);
  if (!response.ok || response.redirected || (response.url && response.url !== new URL(`${base}/cgi/domains`).href)) {
    await response.body?.cancel?.().catch(() => {});
    return null;
  }
  const body = (await response.json()) as { dashboard?: unknown; api?: unknown; edges?: unknown; login_mainland?: unknown } | null;
  const dashboard = patterns(body?.dashboard);
  const api = patterns(body?.api);
  const hasEdges = body != null && Object.hasOwn(body, "edges");
  if (!hasEdges && dashboard.length === 0 && api.length === 0) return null;
  return {
    ...(hasEdges ? { edges: parseEdges(body.edges, body.api, dashboard, source) } : {}),
    dashboard, api, ...(typeof body?.login_mainland === "boolean" ? { loginMainland: body.login_mainland } : {}),
  };
}
