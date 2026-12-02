/**
 * Find the requests of search and AI crawlers in access logs, and verify each one by IP address.
 * The result for each crawler tells if the real crawler got the pages or a block.
 *
 * Privacy: the report contains counts, HTTP status groups, times and site paths only.
 * It never contains an IP address or a full user agent string.
 */

import { BOTS, type BotPurpose } from "../../crawlers/bots.js";
import type { IpVerifier } from "../ip-ranges.js";
import type { LogQuery, LogRecord, LogSource } from "../types.js";

/** The HTTP statuses that mean "blocked" for a crawler. 429 is a separate group: a rate limit is a slow-down, not a block. */
const BLOCK_STATUSES = new Set([401, 402, 403]);

/** The tokens that a user agent can contain. Robots.txt-only tokens (Google-Extended, Applebot-Extended) never appear in a user agent. */
const UA_TOKENS = BOTS.map((b) => b.token).filter((t) => t !== "Google-Extended" && t !== "Applebot-Extended");

/** The maximum number of paths with a block in the report for one crawler. */
const MAX_BLOCKED_PATHS = 5;

export interface StatusGroups {
  ok: number; // 2xx
  redirect: number; // 3xx
  blocked: number; // 401, 402, 403
  rateLimited: number; // 429
  notFound: number; // 404, 410
  otherClientError: number; // other 4xx
  serverError: number; // 5xx
}

/**
 * - `ok`: the verified crawler got the pages.
 * - `blocked`: half or more of the verified requests got 401, 402 or 403.
 * - `partly-blocked`: some verified requests got a block.
 * - `server-errors`: many verified requests got 5xx or 429.
 * - `only-spoofed`: all requests with this user agent came from other networks. The real crawler did not come.
 * - `unverified`: the vendor publishes no verification method, or the log has no IP. The status counts include all requests.
 * - `not-seen`: no request with this user agent in the time window.
 */
export type LogVerdict = "ok" | "blocked" | "partly-blocked" | "server-errors" | "only-spoofed" | "unverified" | "not-seen";

export interface CrawlerLogResult {
  token: string;
  vendor: string;
  purpose: BotPurpose;
  /** All requests with this user agent. */
  requests: number;
  /** Requests from the network of the vendor. */
  verified: number;
  /** Requests from other networks: another client used the user agent. */
  spoofed: number;
  /** Requests that the tool could not verify (no method, or no IP in the log). */
  unverified: number;
  /** The statuses of the verified requests. For a crawler without a verification method, the statuses of all requests. */
  statuses: StatusGroups;
  /** The time of the last verified request (ISO 8601), or of the last request when no verification is possible. */
  lastSeen: string | null;
  /** The paths with the most blocked verified requests. */
  blockedPaths: Array<{ path: string; count: number }>;
  verdict: LogVerdict;
}

export interface CrawlerLogReport {
  host: string;
  since: string;
  source: { kind: string; label: string };
  /** The number of log records that the tool read for this host. */
  recordsForHost: number;
  /**
   * The number of these records without a host. A log without hosts can contain more than one site.
   * Then the results can include the requests to other sites.
   */
  recordsWithoutHost: number;
  /** The number of crawler records without a time. The tool did not count them, because their date is unknown. */
  recordsWithoutTime: number;
  /** True when the time limit or the caller stopped the read. Then the counts are not complete. */
  stopped: boolean;
  crawlers: CrawlerLogResult[];
  /** The number of vendor IP lists that the tool could not get. Then some requests can be `unverified`. */
  unavailableIpLists: number;
}

export interface AnalyzeOptions {
  /** Examine only the paths that start with this prefix, for example `/blog/`. */
  pathPrefix?: string;
  signal?: AbortSignal;
}

/** The token of the crawler in a user agent, or null. The longest match wins (Claude-SearchBot before ClaudeBot). */
export function crawlerToken(userAgent: string): string | null {
  const ua = userAgent.toLowerCase();
  let best: string | null = null;
  for (const t of UA_TOKENS) {
    if (ua.includes(t.toLowerCase()) && (best === null || t.length > best.length)) best = t;
  }
  return best;
}

/** True when a record is for the host. `www.` and the apex count as the same site. A record without a host counts. */
export function sameSite(recordHost: string | null, host: string): boolean {
  if (recordHost === null) return true;
  const strip = (h: string) => h.replace(/^www\./, "");
  return strip(recordHost) === strip(host);
}

/** The path without the query and the fragment. */
export function pathOnly(path: string): string {
  const cut = path.search(/[?#]/);
  return cut === -1 ? path : path.slice(0, cut);
}

function emptyGroups(): StatusGroups {
  return { ok: 0, redirect: 0, blocked: 0, rateLimited: 0, notFound: 0, otherClientError: 0, serverError: 0 };
}

function addStatus(g: StatusGroups, status: number, n: number): void {
  if (status >= 200 && status < 300) g.ok += n;
  else if (status >= 300 && status < 400) g.redirect += n;
  else if (BLOCK_STATUSES.has(status)) g.blocked += n;
  else if (status === 429) g.rateLimited += n;
  else if (status === 404 || status === 410) g.notFound += n;
  else if (status >= 400 && status < 500) g.otherClientError += n;
  else if (status >= 500) g.serverError += n;
}

interface Acc {
  requests: number;
  verified: number;
  spoofed: number;
  unverified: number;
  /** The statuses of the verified requests. */
  verifiedStatuses: StatusGroups;
  /** The statuses of the requests that the tool could not verify. */
  otherStatuses: StatusGroups;
  lastVerified: number | null;
  lastAny: number | null;
  blockedPaths: Map<string, number>;
  /** True when at least one request could not be verified because the vendor has no method. */
  noMethod: boolean;
}

/** Read the records of a source and build the report. */
export async function analyzeCrawlerLogs(
  source: LogSource,
  query: LogQuery,
  verifier: IpVerifier,
  opts: AnalyzeOptions = {},
): Promise<CrawlerLogReport> {
  const acc = new Map<string, Acc>();
  let recordsForHost = 0;
  let recordsWithoutHost = 0;
  let recordsWithoutTime = 0;
  let stopped = false;
  for await (const raw of source.records({ ...query, ...(opts.signal ? { signal: opts.signal } : {}) })) {
    if (opts.signal?.aborted) {
      stopped = true;
      break;
    }
    if (!sameSite(raw.host, query.host)) continue;
    // The report keeps the path without the query. A query can contain a token or an e-mail address.
    const r = { ...raw, path: pathOnly(raw.path) };
    if (opts.pathPrefix && !r.path.startsWith(opts.pathPrefix)) continue;
    const n = r.count ?? 1;
    const token = crawlerToken(r.userAgent);
    if (r.time === null) {
      if (token) recordsWithoutTime += n;
      continue;
    }
    if (r.time < query.since) continue;
    recordsForHost += n;
    if (r.host === null) recordsWithoutHost += n;
    if (!token) continue;
    await addRecord(acc, token, r, n, verifier);
  }
  if (opts.signal?.aborted) stopped = true;

  const crawlers = BOTS.filter((b) => UA_TOKENS.includes(b.token)).map((b) => result(b.token, b.vendor, b.purpose, acc.get(b.token)));
  return {
    host: query.host,
    since: query.since.toISOString(),
    source: { kind: source.kind, label: source.label },
    recordsForHost,
    recordsWithoutHost,
    recordsWithoutTime,
    stopped,
    crawlers,
    unavailableIpLists: verifier.unavailableLists(),
  };
}

async function addRecord(acc: Map<string, Acc>, token: string, r: LogRecord, n: number, verifier: IpVerifier): Promise<void> {
  let a = acc.get(token);
  if (!a) {
    a = {
      requests: 0,
      verified: 0,
      spoofed: 0,
      unverified: 0,
      verifiedStatuses: emptyGroups(),
      otherStatuses: emptyGroups(),
      lastVerified: null,
      lastAny: null,
      blockedPaths: new Map(),
      noMethod: false,
    };
    acc.set(token, a);
  }
  a.requests += n;
  const t = r.time?.getTime() ?? null;
  if (t !== null && (a.lastAny === null || t > a.lastAny)) a.lastAny = t;
  const verdict = await verifier.verify(token, r.ip);
  if (verdict === "verified") {
    a.verified += n;
    addStatus(a.verifiedStatuses, r.status, n);
    if (t !== null && (a.lastVerified === null || t > a.lastVerified)) a.lastVerified = t;
    if (BLOCK_STATUSES.has(r.status)) a.blockedPaths.set(r.path, (a.blockedPaths.get(r.path) ?? 0) + n);
  } else if (verdict === "spoofed") {
    a.spoofed += n;
  } else {
    a.unverified += n;
    if (verdict === "unverifiable") a.noMethod = true;
    addStatus(a.otherStatuses, r.status, n);
  }
}

function result(token: string, vendor: string, purpose: BotPurpose, a: Acc | undefined): CrawlerLogResult {
  if (!a) {
    return {
      token,
      vendor,
      purpose,
      requests: 0,
      verified: 0,
      spoofed: 0,
      unverified: 0,
      statuses: emptyGroups(),
      lastSeen: null,
      blockedPaths: [],
      verdict: "not-seen",
    };
  }
  const useVerified = a.verified > 0;
  const statuses = useVerified ? a.verifiedStatuses : a.otherStatuses;
  const last = useVerified ? a.lastVerified : a.lastAny;
  const blockedPaths = [...a.blockedPaths.entries()]
    .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
    .slice(0, MAX_BLOCKED_PATHS)
    .map(([path, count]) => ({ path, count }));
  return {
    token,
    vendor,
    purpose,
    requests: a.requests,
    verified: a.verified,
    spoofed: a.spoofed,
    unverified: a.unverified,
    statuses,
    lastSeen: last === null ? null : new Date(last).toISOString(),
    blockedPaths,
    verdict: verdictOf(a),
  };
}

/** The verdict for one crawler. See `LogVerdict`. */
export function verdictOf(a: Pick<Acc, "verified" | "spoofed" | "unverified" | "verifiedStatuses">): LogVerdict {
  if (a.verified === 0) {
    if (a.unverified > 0) return "unverified";
    return a.spoofed > 0 ? "only-spoofed" : "not-seen";
  }
  const s = a.verifiedStatuses;
  const blockShare = s.blocked / a.verified;
  if (blockShare >= 0.5) return "blocked";
  if (s.blocked > 0 && (blockShare >= 0.05 || s.blocked >= 3)) return "partly-blocked";
  if ((s.serverError + s.rateLimited) / a.verified >= 0.2) return "server-errors";
  return "ok";
}
