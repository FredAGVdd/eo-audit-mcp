/**
 * The `verify_crawler_access` tool: results from real crawlers, not from a copied user agent.
 *
 * It uses the sources that the user configured on the user's own machine:
 * - access logs (local files, a stream, or the Cloudflare GraphQL API), verified by IP address;
 * - vendor fetches (Anthropic web fetch, Google URL Inspection).
 *
 * When no source is configured, the report tells how to configure one.
 */

import { normalizeUrl, type FetchContext } from "../http.js";
import { describeVerifyConfig, redactSecrets, VERIFY_ENV, type VerifyConfig } from "../verify/config.js";
import { createIpVerifier } from "../verify/ip-ranges.js";
import { analyzeCrawlerLogs, type CrawlerLogReport } from "../verify/logs/analyze.js";
import { cloudflareLogSource } from "../verify/logs/cloudflare.js";
import { fileLogSource } from "../verify/logs/file-source.js";
import type { LogSource } from "../verify/types.js";
import { fetchWithAnthropic, type AnthropicFetchOptions, type VendorFetchResult } from "../verify/vendor/anthropic.js";
import { inspectWithGoogle, type GoogleInspection } from "../verify/vendor/google.js";

export const DEFAULT_LOG_DAYS = 7;
export const MAX_LOG_DAYS = 31;
/** The time limit of one verification. The log sources stop when it is reached. */
export const VERIFY_DEADLINE_MS = 90_000;

export const PRIVACY_NOTE =
  "The server ran on this machine with your configuration. Log files stay on this machine. The server sent requests only to the services that you configured, with your own credentials, and to the public IP lists of the crawler vendors. The report contains counts, statuses and site paths only: no IP addresses, no user agent strings and no configuration values.";

export interface LogSourceResult {
  report?: CrawlerLogReport;
  /** The error of the source, without secrets. */
  error?: string;
  /** Extra facts about the source, for example the number of files that the tool read. */
  stats?: Record<string, unknown>;
}

export interface VerifyReport {
  url: string;
  host: string;
  configured: { logSources: string[]; vendorFetches: string[] };
  logs: LogSourceResult[];
  vendorFetch: { anthropic?: VendorFetchResult; google?: GoogleInspection | { ok: false; error: string; message: string } };
  /** The main results, most important first. */
  summary: string[];
  /** How to configure a source. Present when no source is configured. */
  setup?: string;
  privacy: string;
}

export interface VerifyOptions {
  /** The number of days of logs to examine. Default 7, maximum 31. */
  days?: number;
  /** Examine only the paths that start with this prefix. */
  pathPrefix?: string;
  /** Extra log sources, for example a stream from the command line. */
  extraSources?: LogSource[];
  signal?: AbortSignal;
  now?: () => Date;
  /** Replace the Claude API client of the vendor fetch, for tests. */
  anthropicClient?: AnthropicFetchOptions["client"];
}

export const SETUP_TEXT = [
  "No verified source is configured. Set one or more environment variables in the MCP client configuration (the `env` block of this server). The values stay on your machine.",
  `Access logs: ${VERIFY_ENV.logFiles}=/var/log/nginx (files or directories; nginx, Apache, Caddy, IIS, CloudFront, Cloudflare Logpush, Vercel log drain exports; .gz is OK).`,
  `Cloudflare: ${VERIFY_ENV.cloudflareToken} (an API token with Analytics Read) and optionally ${VERIFY_ENV.cloudflareZone}.`,
  `Anthropic fetch: ${VERIFY_ENV.anthropicKey} (your own key; each check costs one short request) and optionally ${VERIFY_ENV.anthropicModel}.`,
  `Google URL Inspection: ${VERIFY_ENV.googleCredentials} (a service account key file) and ${VERIFY_ENV.googleProperty} (for example sc-domain:example.com). Add the service account as a user of the Search Console property.`,
  "Other hosts: pipe the logs into the command line, for example `vercel logs --json | eo-audit-mcp verify https://example.com --stdin`.",
].join("\n");

export async function verifyCrawlerAccess(
  url: string,
  ctx: FetchContext,
  config: VerifyConfig | undefined,
  opts: VerifyOptions = {},
): Promise<VerifyReport> {
  const target = normalizeUrl(url);
  const host = target.hostname.toLowerCase();
  const now = opts.now ?? (() => new Date());
  const days = Math.min(MAX_LOG_DAYS, Math.max(1, Math.floor(opts.days ?? DEFAULT_LOG_DAYS)));
  const since = new Date(now().getTime() - days * 24 * 60 * 60 * 1000);
  const configured = describeVerifyConfig(config);

  const deadline = AbortSignal.timeout(VERIFY_DEADLINE_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;

  const sources: Array<LogSource & { stats?: () => unknown }> = [
    ...(config?.logFiles ? [fileLogSource(config.logFiles)] : []),
    ...(config?.cloudflare ? [cloudflareLogSource(config.cloudflare)] : []),
    ...(opts.extraSources ?? []),
  ];
  const verifier = createIpVerifier({ ctx, signal });

  const [logs, anthropic, google] = await Promise.all([
    Promise.all(
      sources.map(async (source): Promise<LogSourceResult> => {
        try {
          const report = await analyzeCrawlerLogs(source, { host, since, signal }, verifier, {
            ...(opts.pathPrefix ? { pathPrefix: opts.pathPrefix } : {}),
            signal,
          });
          const stats = source.stats?.();
          return { report, ...(stats && typeof stats === "object" ? { stats: stats as Record<string, unknown> } : {}) };
        } catch (err) {
          return { error: `${source.label}: ${redactSecrets(err instanceof Error ? err.message : String(err), config)}` };
        }
      }),
    ),
    config?.anthropic ? cachedAnthropicFetch(config.anthropic, target.href, signal, now, opts.anthropicClient) : Promise.resolve(undefined),
    config?.google
      ? inspectWithGoogle(config.google, target.href, { signal }).catch(() => ({
          ok: false as const,
          error: "NETWORK",
          message: "The Google URL Inspection request failed.",
        }))
      : Promise.resolve(undefined),
  ]);

  const vendorFetch = { ...(anthropic ? { anthropic } : {}), ...(google ? { google } : {}) };
  const report: VerifyReport = {
    url: target.href,
    host,
    configured: { logSources: [...configured.logSources, ...(opts.extraSources ?? []).map((s) => s.kind)], vendorFetches: configured.vendorFetches },
    logs,
    vendorFetch,
    summary: summarize(logs, vendorFetch, days),
    privacy: PRIVACY_NOTE,
  };
  if (sources.length === 0 && !anthropic && !google) report.setup = SETUP_TEXT;
  return report;
}

/** A vendor fetch result stays in the cache for this time. Then repeated calls do not cost the user money. */
export const VENDOR_CACHE_MS = 10 * 60 * 1000;
/** The maximum number of paid vendor fetches in one server process. It protects the key of the user from a loop of an agent. */
export const MAX_VENDOR_FETCHES = 50;

const anthropicCache = new Map<string, { at: number; result: VendorFetchResult }>();
let anthropicFetches = 0;

/** Clear the vendor fetch cache and the counter. For tests. */
export function resetVendorFetchCache(): void {
  anthropicCache.clear();
  anthropicFetches = 0;
}

async function cachedAnthropicFetch(
  cfg: NonNullable<VerifyConfig["anthropic"]>,
  url: string,
  signal: AbortSignal,
  now: () => Date,
  client?: AnthropicFetchOptions["client"],
): Promise<VendorFetchResult> {
  const hit = anthropicCache.get(url);
  if (hit && now().getTime() - hit.at < VENDOR_CACHE_MS) {
    return { ...hit.result, note: `${hit.result.note} (Result of a fetch less than 10 minutes ago.)` };
  }
  if (anthropicFetches >= MAX_VENDOR_FETCHES) {
    return {
      vendor: "Anthropic",
      method: "Claude API web fetch",
      outcome: "inconclusive",
      note: `This server process did ${MAX_VENDOR_FETCHES} Anthropic fetches, which is the limit. Restart the server to reset the limit.`,
    };
  }
  anthropicFetches++;
  const result = await fetchWithAnthropic(cfg, url, { signal, ...(client ? { client } : {}) });
  if (result.outcome !== "inconclusive") anthropicCache.set(url, { at: now().getTime(), result });
  return result;
}

/** Build the summary lines: blocks of verified crawlers first, then other facts. */
export function summarize(logs: LogSourceResult[], vendor: VerifyReport["vendorFetch"], days: number): string[] {
  const first: string[] = [];
  const rest: string[] = [];
  for (const l of logs) {
    if (l.error) {
      rest.push(`Log source error: ${l.error}`);
      continue;
    }
    const r = l.report;
    if (!r) continue;
    const label = `${r.source.label}`;
    if (r.stopped) rest.unshift(`${label}: the read stopped at the time limit, so the counts are not complete.`);
    if (r.recordsWithoutHost > 0 && r.recordsWithoutHost === r.recordsForHost) {
      rest.push(`${label}: the log has no host names. If it contains more than one site, the results include the other sites.`);
    }
    if (r.recordsWithoutTime > 0) rest.push(`${label}: ${r.recordsWithoutTime} crawler requests had no readable time, so the tool did not count them.`);
    if (r.recordsForHost === 0) {
      rest.push(`${label}: no requests for ${r.host} in the last ${days} days.`);
      continue;
    }
    for (const c of r.crawlers) {
      const s = c.statuses;
      if (c.verdict === "blocked" || c.verdict === "partly-blocked") {
        const paths = c.blockedPaths.map((p) => p.path).join(", ");
        first.push(
          `${c.token} (${c.vendor}, verified by IP): ${s.blocked} of ${c.verified} requests got 401/402/403${paths ? `, for example on ${paths}` : ""}. ${c.verdict === "blocked" ? "The real crawler is blocked." : "The real crawler is partly blocked."} [${label}]`,
        );
      } else if (c.verdict === "server-errors") {
        first.push(`${c.token} (verified by IP): ${s.serverError} server errors and ${s.rateLimited} rate limits in ${c.verified} requests. [${label}]`);
      } else if (c.verdict === "ok" && (c.purpose === "answer" || c.purpose === "search")) {
        rest.push(`${c.token}: ${c.verified} verified requests, ${s.ok} got 2xx. Last visit ${c.lastSeen ?? "unknown"}. [${label}]`);
      } else if (c.verdict === "only-spoofed") {
        rest.push(`${c.token}: ${c.spoofed} requests used the user agent from other networks (not the real crawler). The real crawler did not come. [${label}]`);
      } else if (c.verdict === "unverified" && s.blocked > 0) {
        rest.push(`${c.token}: ${s.blocked} of ${c.unverified} requests got 401/402/403, but the tool cannot verify these requests. [${label}]`);
      }
    }
    const missing = r.crawlers.filter((c) => c.purpose === "answer" && c.verdict === "not-seen").map((c) => c.token);
    if (missing.length > 0) rest.push(`${label}: no requests from ${missing.join(", ")} in the last ${days} days.`);
    if (l.stats?.ipAvailable === false) {
      rest.push(`${label}: the API gave no IP addresses on this plan, so the tool could not verify the crawlers. The statuses include all requests with each user agent.`);
    }
    const windowStart = l.stats?.windowStart;
    if (l.stats?.windowLimited === true && windowStart instanceof Date) {
      rest.unshift(`${label}: the API gave data only from ${windowStart.toISOString().slice(0, 16)}Z, not for all ${days} days. A crawler that is "not-seen" can have come before that time.`);
    }
    if (l.stats?.truncated === true) {
      rest.push(
        r.source.kind === "cloudflare"
          ? `${label}: the API returned the maximum number of rows, so some requests can be missing.`
          : `${label}: the tool stopped at its line or file limit, so some requests can be missing.`,
      );
    }
    if (r.unavailableIpLists > 0) rest.push(`${label}: ${r.unavailableIpLists} vendor IP lists were not available, so some requests are unverified.`);
  }
  if (vendor.anthropic) {
    const line = `Anthropic web fetch: ${vendor.anthropic.outcome}. ${vendor.anthropic.note}`;
    (vendor.anthropic.outcome === "http-error" ? first : rest).push(line);
  }
  if (vendor.google) {
    if (vendor.google.ok) {
      const line = `Google URL Inspection: ${vendor.google.interpretation}. ${vendor.google.note}`;
      (vendor.google.interpretation === "blocked-access" || vendor.google.interpretation === "server-error" ? first : rest).push(line);
    } else {
      rest.push(`Google URL Inspection: ${vendor.google.message}`);
    }
  }
  return [...first, ...rest];
}

/** A short Markdown rendering for the text block of the tool result and for the command line. */
export function renderVerifyMarkdown(r: VerifyReport): string {
  const lines = [`# Verified crawler access: ${r.host}`, ""];
  if (r.setup) return [...lines, r.setup, "", `_${r.privacy}_`].join("\n");
  lines.push(`Sources: ${[...r.configured.logSources, ...r.configured.vendorFetches].join(", ") || "none"}`, "");
  for (const s of r.summary) lines.push(`- ${s}`);
  for (const l of r.logs) {
    if (!l.report) continue;
    const seen = l.report.crawlers.filter((c) => c.requests > 0);
    if (seen.length === 0) continue;
    lines.push("", `## ${l.report.source.label} (since ${l.report.since.slice(0, 10)})`, "");
    lines.push("| Crawler | Requests | Verified | Spoofed | 2xx | Blocked | 429 | 5xx | Verdict |", "|---|---|---|---|---|---|---|---|---|");
    for (const c of seen) {
      const s = c.statuses;
      lines.push(`| ${c.token} | ${c.requests} | ${c.verified} | ${c.spoofed} | ${s.ok} | ${s.blocked} | ${s.rateLimited} | ${s.serverError} | ${c.verdict} |`);
    }
  }
  lines.push("", `_${r.privacy}_`);
  return lines.join("\n");
}
