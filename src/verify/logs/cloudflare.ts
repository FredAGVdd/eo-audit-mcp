import type { CloudflareConfig } from "../config.js";
import type { LogQuery, LogRecord, LogSource } from "../types.js";

/**
 * A log source that reads grouped request data from the Cloudflare GraphQL Analytics API
 * (dataset `httpRequestsAdaptiveGroups`). Each record is a group of requests with a `count`.
 *
 * Caution: the field names, the filter names and the `settings` node come from the Cloudflare
 * documentation and from a third-party copy of the schema. Nobody tested them against a live
 * account. The code is defensive for this reason:
 * - when Cloudflare rejects the `OR` filter, the source sends one query for each crawler token;
 * - when the plan does not give `clientIP`, the source queries again without it and sets `ip` to "";
 * - when a field is missing in a response, the source uses a safe default value.
 *
 * Privacy: the API token goes only into the `Authorization` header. The source removes the token
 * from all text of the service before the text goes into an error. The label contains no ID.
 */

export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
export const CLOUDFLARE_GRAPHQL = `${CLOUDFLARE_API}/graphql`;

/** The time limit of one request to the Cloudflare API. */
export const CLOUDFLARE_TIMEOUT_MS = 15_000;

/** The source never reads data that is older than this. */
export const MAX_WINDOW_SECONDS = 31 * 24 * 3600;

/** The source sends a maximum of this number of time chunks. It drops the oldest chunks first. */
export const MAX_CHUNKS = 40;

/** The source tries a maximum of this number of host names to find the zone. */
const MAX_ZONE_LOOKUPS = 4;

const DEFAULT_PAGE_SIZE = 10_000;
const DEFAULT_MAX_DURATION = 24 * 3600;

/**
 * The crawler tokens that the source asks for. The filter is `userAgent_like` with `%token%`.
 * Caution: the documentation does not say if `like` ignores case. The tokens use the case that
 * each vendor documents. The caller must still compare the user agents itself.
 */
export const DEFAULT_CRAWLER_TOKENS: readonly string[] = [
  "GPTBot",
  "OAI-SearchBot",
  "ChatGPT-User",
  "ClaudeBot",
  "Claude-SearchBot",
  "Claude-User",
  "PerplexityBot",
  "Perplexity-User",
  "Googlebot",
  "Google-Extended",
  "bingbot",
  "Applebot",
  "DuckAssistBot",
  "Amzn-SearchBot",
  "meta-webindexer",
  "meta-externalagent",
];

/** A query of the Cloudflare source. `tokens` replaces the default crawler tokens. */
export interface CloudflareLogQuery extends LogQuery {
  tokens?: string[];
}

export interface CloudflareStats {
  /** The number of requests that the source sent to the Cloudflare API. */
  queries: number;
  /** False when the plan does not give the client IP address. Then the records have `ip` "", and IP verification is not possible. */
  ipAvailable: boolean;
  /** The start of the time window that the source read, or null before the first read. */
  windowStart: Date | null;
  /** True when a chunk had the maximum number of groups, or when the source dropped old chunks. Then some data can be missing. */
  truncated: boolean;
  /**
   * True when the source read less than the window that the query asked for. The plan limit
   * (`notOlderThan`), the 31-day limit or `MAX_CHUNKS` can cut the window. `windowStart` shows the real start.
   */
  windowLimited: boolean;
  /** True when Cloudflare rejected the `OR` filter and the source sent one query for each token. */
  perTokenQueries: boolean;
}

export type CloudflareLogSource = LogSource & {
  records(query: CloudflareLogQuery): AsyncIterable<LogRecord>;
  stats(): CloudflareStats;
};

export type CloudflareErrorCode =
  | "AUTH" // HTTP 401 or 403: the token is not valid or does not have the necessary permissions
  | "ZONE_NOT_FOUND"
  | "NOT_AVAILABLE" // the plan does not give the dataset
  | "GRAPHQL" // the GraphQL response has errors
  | "HTTP"
  | "NETWORK"
  | "TIMEOUT"
  | "ABORTED";

/** An error of the Cloudflare source. The message never contains the API token. */
export class CloudflareError extends Error {
  readonly code: CloudflareErrorCode;
  readonly status: number | null;
  constructor(code: CloudflareErrorCode, message: string, status: number | null = null) {
    super(message);
    this.name = "CloudflareError";
    this.code = code;
    this.status = status;
  }
}

interface CloudflareSourceOptions {
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** The default crawler tokens of this source. A query can replace them. */
  tokens?: string[];
}

interface GraphqlError {
  message?: unknown;
  extensions?: { code?: unknown };
}

interface Settings {
  enabled: boolean;
  maxDuration: number;
  notOlderThan: number;
  maxPageSize: number;
}

interface Group {
  count?: unknown;
  dimensions?: Record<string, unknown>;
}

/** The longest text from the service that goes into an error message. */
const MAX_SERVICE_TEXT = 300;

export function cloudflareLogSource(cfg: CloudflareConfig, opts: CloudflareSourceOptions = {}): CloudflareLogSource {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? (() => new Date());
  const stats: CloudflareStats = { queries: 0, ipAvailable: true, windowStart: null, truncated: false, windowLimited: false, perTokenQueries: false };
  const zoneCache = new Map<string, string>();

  const redact = (text: string): string => {
    let out = cfg.apiToken.length > 0 ? text.split(cfg.apiToken).join("[redacted]") : text;
    if (out.length > MAX_SERVICE_TEXT) out = `${out.slice(0, MAX_SERVICE_TEXT)}...`;
    return out;
  };

  /** Send one request. Return the parsed JSON body and the HTTP status. */
  async function call(url: string, init: RequestInit, signal: AbortSignal | undefined): Promise<{ status: number; body: unknown }> {
    if (signal?.aborted) throw new CloudflareError("ABORTED", "The caller cancelled the Cloudflare query.");
    const timeout = AbortSignal.timeout(CLOUDFLARE_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    stats.queries++;
    let res: Response;
    try {
      res = await fetchImpl(url, {
        ...init,
        headers: { Authorization: `Bearer ${cfg.apiToken}`, Accept: "application/json", ...(init.headers ?? {}) },
        signal: combined,
      });
    } catch (err) {
      if (signal?.aborted) throw new CloudflareError("ABORTED", "The caller cancelled the Cloudflare query.");
      if (timeout.aborted) {
        throw new CloudflareError("TIMEOUT", `The Cloudflare API did not reply in ${CLOUDFLARE_TIMEOUT_MS / 1000} seconds.`);
      }
      const name = err instanceof Error ? err.name : "Error";
      throw new CloudflareError("NETWORK", `The request to the Cloudflare API failed (${redact(name)}).`);
    }
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (res.status === 401 || res.status === 403) {
      throw new CloudflareError(
        "AUTH",
        `The Cloudflare API refused the token (HTTP ${res.status}${serviceText(body, redact)}). ` +
          "Give the token the Analytics Read permission for the zone, and Zone Read when no zone ID is set.",
        res.status,
      );
    }
    if (!res.ok) {
      throw new CloudflareError("HTTP", `The Cloudflare API sent HTTP ${res.status}${serviceText(body, redact)}.`, res.status);
    }
    return { status: res.status, body };
  }

  async function graphql(query: string, variables: Record<string, unknown>, signal: AbortSignal | undefined) {
    const { body } = await call(
      CLOUDFLARE_GRAPHQL,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) },
      signal,
    );
    const obj = isObject(body) ? body : {};
    const errors = Array.isArray(obj.errors) ? (obj.errors as GraphqlError[]) : [];
    return { data: obj.data, errors };
  }

  async function findZone(host: string, signal: AbortSignal | undefined): Promise<string> {
    if (cfg.zoneId) return cfg.zoneId;
    const cached = zoneCache.get(host);
    if (cached) return cached;
    const labels = host.split(".").filter(Boolean);
    for (let i = 0; i < MAX_ZONE_LOOKUPS && labels.length - i >= 2; i++) {
      const name = labels.slice(i).join(".");
      const { body } = await call(`${CLOUDFLARE_API}/zones?name=${encodeURIComponent(name)}`, { method: "GET" }, signal);
      const result = isObject(body) && Array.isArray(body.result) ? body.result : [];
      const zone = result.find((z): z is { id: string } => isObject(z) && typeof z.id === "string" && z.id.length > 0);
      if (zone) {
        zoneCache.set(host, zone.id);
        return zone.id;
      }
    }
    throw new CloudflareError(
      "ZONE_NOT_FOUND",
      "The Cloudflare API has no zone for this host. Set the zone ID, or give the token Zone Read permission.",
    );
  }

  async function readSettings(zone: string, signal: AbortSignal | undefined): Promise<Settings> {
    const query = `query ($zone: String!) {
  viewer { zones(filter: { zoneTag: $zone }) { settings { httpRequestsAdaptiveGroups { enabled maxDuration notOlderThan maxPageSize } } } }
}`;
    const { data, errors } = await graphql(query, { zone }, signal);
    const node = dig(data, ["viewer", "zones", 0, "settings", "httpRequestsAdaptiveGroups"]);
    if (!isObject(node)) {
      if (errors.length > 0) {
        throw new CloudflareError("GRAPHQL", `The Cloudflare API refused the settings query${errorText(errors, redact)}.`);
      }
      // The settings node is missing. Use safe limits and let the data query find the real limits.
      return { enabled: true, maxDuration: DEFAULT_MAX_DURATION, notOlderThan: MAX_WINDOW_SECONDS, maxPageSize: DEFAULT_PAGE_SIZE };
    }
    return {
      enabled: node.enabled !== false,
      maxDuration: positive(node.maxDuration) ?? DEFAULT_MAX_DURATION,
      notOlderThan: positive(node.notOlderThan) ?? MAX_WINDOW_SECONDS,
      maxPageSize: positive(node.maxPageSize) ?? DEFAULT_PAGE_SIZE,
    };
  }

  /** Send the data query of one chunk. Return the groups, or the GraphQL errors. */
  async function queryGroups(
    zone: string,
    host: string,
    from: Date,
    to: Date,
    uaFilter: Record<string, unknown>,
    limit: number,
    signal: AbortSignal | undefined,
  ): Promise<{ groups: Group[]; errors: GraphqlError[] }> {
    const dims = [...(stats.ipAvailable ? ["clientIP"] : []), "userAgent", "edgeResponseStatus", "clientRequestPath", "clientRequestHTTPHost", "datetimeHour"];
    const filter = {
      datetime_geq: from.toISOString(),
      datetime_lt: to.toISOString(),
      requestSource: "eyeball",
      clientRequestHTTPHost: host,
      ...uaFilter,
    };
    const query = `query ($zone: String!) {
  viewer { zones(filter: { zoneTag: $zone }) {
    httpRequestsAdaptiveGroups(limit: ${limit}, filter: ${graphqlLiteral(filter)}) {
      count
      dimensions { ${dims.join(" ")} }
    }
  } }
}`;
    const { data, errors } = await graphql(query, { zone }, signal);
    const groups = dig(data, ["viewer", "zones", 0, "httpRequestsAdaptiveGroups"]);
    return { groups: Array.isArray(groups) ? (groups as Group[]) : [], errors };
  }

  /** Read one chunk with one filter. Retry without `clientIP` when the plan does not give it. */
  async function readChunk(
    zone: string,
    host: string,
    from: Date,
    to: Date,
    uaFilter: Record<string, unknown>,
    limit: number,
    signal: AbortSignal | undefined,
  ): Promise<{ groups: Group[]; errors: GraphqlError[] }> {
    let result = await queryGroups(zone, host, from, to, uaFilter, limit, signal);
    if (result.errors.length > 0 && stats.ipAvailable && mentions(result.errors, "clientip")) {
      stats.ipAvailable = false;
      result = await queryGroups(zone, host, from, to, uaFilter, limit, signal);
    }
    if (result.groups.length >= limit) stats.truncated = true;
    return result;
  }

  async function* records(query: CloudflareLogQuery): AsyncIterable<LogRecord> {
    const signal = query.signal;
    const host = query.host.toLowerCase();
    const tokens = (query.tokens ?? opts.tokens ?? DEFAULT_CRAWLER_TOKENS).filter((t) => t.length > 0);
    if (tokens.length === 0) return;

    const zone = await findZone(host, signal);
    const settings = await readSettings(zone, signal);
    if (!settings.enabled) {
      throw new CloudflareError("NOT_AVAILABLE", "The Cloudflare plan of this zone does not give the httpRequestsAdaptiveGroups data.");
    }

    const end = now();
    const plan = planWindow(query.since, end, settings);
    const chunks = plan.chunks;
    // The start of the first chunk is the real start of the data that the source reads.
    stats.windowStart = chunks[0]?.from ?? null;
    stats.windowLimited = plan.limited;
    if (plan.chunksDropped) stats.truncated = true;
    const limit = Math.min(settings.maxPageSize, DEFAULT_PAGE_SIZE);
    const orFilter = { OR: tokens.map((t) => ({ userAgent_like: `%${t}%` })) };

    for (const { from, to } of chunks) {
      let groups: Group[] = [];
      if (!stats.perTokenQueries) {
        const result = await readChunk(zone, host, from, to, orFilter, limit, signal);
        if (result.errors.length === 0) {
          groups = result.groups;
        } else {
          // Cloudflare rejected the query. The OR filter is the most probable cause, so use one query for each token.
          stats.perTokenQueries = true;
        }
      }
      if (stats.perTokenQueries) {
        const seen = new Set<string>();
        for (const token of tokens) {
          const result = await readChunk(zone, host, from, to, { userAgent_like: `%${token}%` }, limit, signal);
          if (result.errors.length > 0) {
            throw new CloudflareError("GRAPHQL", `The Cloudflare API refused the data query${errorText(result.errors, redact)}.`);
          }
          for (const g of result.groups) {
            // A user agent can contain more than one token. Count each group one time only.
            const key = JSON.stringify(g.dimensions ?? {});
            if (seen.has(key)) continue;
            seen.add(key);
            groups.push(g);
          }
        }
      }
      for (const g of groups) {
        const record = toRecord(g, stats.ipAvailable);
        if (record) yield record;
      }
    }
  }

  return {
    kind: "cloudflare",
    label: "Cloudflare zone",
    records,
    stats: () => ({ ...stats }),
  };
}

export interface WindowPlan {
  chunks: Array<{ from: Date; to: Date }>;
  /** True when the plan dropped old chunks because of `MAX_CHUNKS`. */
  chunksDropped: boolean;
  /** True when the chunks start later than `since`: the plan limit, the 31-day limit or `MAX_CHUNKS` cut the window. */
  limited: boolean;
}

/**
 * Divide the window from `since` to `end` into chunks of `maxDuration` seconds. The window starts
 * no earlier than `notOlderThan` seconds and 31 days before `end`. When there are more than
 * `MAX_CHUNKS` chunks, the function keeps the newest chunks.
 */
export function planWindow(since: Date, end: Date, settings: { maxDuration: number; notOlderThan: number }): WindowPlan {
  const endMs = end.getTime();
  const oldest = endMs - Math.min(settings.notOlderThan, MAX_WINDOW_SECONDS) * 1000;
  // A small margin keeps the first chunk inside the limit when the request arrives later.
  const startMs = Math.max(since.getTime(), oldest + 60_000);
  const clamped = startMs > since.getTime();
  if (!(startMs < endMs)) return { chunks: [], chunksDropped: false, limited: clamped };
  const step = Math.max(1, settings.maxDuration) * 1000;
  const chunks: Array<{ from: Date; to: Date }> = [];
  let to = endMs;
  for (; to > startMs && chunks.length < MAX_CHUNKS; to -= step) {
    chunks.unshift({ from: new Date(Math.max(startMs, to - step)), to: new Date(to) });
  }
  const chunksDropped = to > startMs;
  return { chunks, chunksDropped, limited: clamped || chunksDropped };
}

/** The chunks of `planWindow` only. */
export function timeChunks(
  since: Date,
  end: Date,
  settings: { maxDuration: number; notOlderThan: number },
): Array<{ from: Date; to: Date }> {
  return planWindow(since, end, settings).chunks;
}

function toRecord(g: Group, ipAvailable: boolean): LogRecord | null {
  const d = isObject(g.dimensions) ? g.dimensions : {};
  const status = typeof d.edgeResponseStatus === "number" ? d.edgeResponseStatus : Number(d.edgeResponseStatus);
  if (!Number.isFinite(status)) return null;
  const time = typeof d.datetimeHour === "string" ? new Date(d.datetimeHour) : null;
  const count = typeof g.count === "number" && g.count > 0 ? g.count : 1;
  const host = typeof d.clientRequestHTTPHost === "string" && d.clientRequestHTTPHost ? d.clientRequestHTTPHost.toLowerCase() : null;
  return {
    time: time && !Number.isNaN(time.getTime()) ? time : null,
    ip: ipAvailable && typeof d.clientIP === "string" ? d.clientIP : "",
    host,
    path: typeof d.clientRequestPath === "string" && d.clientRequestPath ? d.clientRequestPath : "/",
    status,
    userAgent: typeof d.userAgent === "string" ? d.userAgent : "",
    count,
  };
}

/** Write a value as a GraphQL input literal. Strings use JSON quotes, which are valid in GraphQL. */
function graphqlLiteral(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(graphqlLiteral).join(", ")}]`;
  if (isObject(value)) {
    return `{ ${Object.entries(value)
      .map(([k, v]) => `${k}: ${graphqlLiteral(v)}`)
      .join(", ")} }`;
  }
  return JSON.stringify(value);
}

function mentions(errors: GraphqlError[], word: string): boolean {
  return errors.some((e) => typeof e.message === "string" && e.message.toLowerCase().includes(word));
}

/** The redacted messages of the GraphQL errors, for an error message. */
function errorText(errors: GraphqlError[], redact: (s: string) => string): string {
  const parts = errors
    .slice(0, 3)
    .map((e) => (typeof e.message === "string" ? e.message : ""))
    .filter(Boolean);
  return parts.length > 0 ? `: ${redact(parts.join("; "))}` : "";
}

/** The redacted error code and message of a REST or GraphQL error body, for an error message. */
function serviceText(body: unknown, redact: (s: string) => string): string {
  if (!isObject(body) || !Array.isArray(body.errors)) return "";
  const parts = (body.errors as unknown[]).slice(0, 3).flatMap((e) => {
    if (!isObject(e)) return [];
    const code = typeof e.code === "number" || typeof e.code === "string" ? `${e.code} ` : "";
    const msg = typeof e.message === "string" ? e.message : "";
    return code || msg ? [`${code}${msg}`.trim()] : [];
  });
  return parts.length > 0 ? `: ${redact(parts.join("; "))}` : "";
}

function dig(value: unknown, path: Array<string | number>): unknown {
  let cur = value;
  for (const key of path) {
    if (typeof key === "number") {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[key];
    } else {
      if (!isObject(cur)) return undefined;
      cur = cur[key];
    }
  }
  return cur;
}

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
