/**
 * The SEO crawler: a breadth-first crawl of one site, without a browser.
 *
 * - The crawl starts at the start URL and follows the links of each HTML page on the same site.
 *   www and the apex domain are the same site. The crawl also follows canonical, hreflang and next/prev links.
 * - When the links give no more URLs, it crawls the sitemap URLs that it did not find. Thus a sitemap URL
 *   without inlinks (an orphan) gets a record with the source "sitemap".
 * - The engine follows each redirect itself, one hop at a time. Each hop goes through the network guard
 *   (`blockPrivateNetworks`) and, for internal URLs, through the rules of robots.txt.
 *   A redirecting URL gets a record with the status of the first hop, the full `redirectChain` and the
 *   `finalUrl`. The target gets its own record from the same response.
 * - robots.txt applies by default, with the rules for Googlebot. A blocked URL gets a record without a request.
 * - Limits against crawl traps: URL length, depth, query variants for each path, repeated path segments,
 *   redirects for each URL and the number of discovered URLs.
 * - External links get one request for the status only when `includeExternal` is true.
 * - The deny list (`opts.rules`) removes URLs before the queue: the crawl never fetches them, also not as a
 *   redirect target. The URLs of the priority list go into a first queue tier. The engine takes URLs from
 *   that tier first. Each tier keeps the breadth-first order.
 * - A record keeps link counts (`linkStats`), not its link list. The engine keeps the internal link targets
 *   as numbers until it counts the inlinks. Thus a crawl of many pages uses less memory.
 *
 * The engine does not make issues. `run.ts` adds them.
 */

import { AuditError, DEFAULT_TIMEOUT_MS, USER_AGENT, decode, fetchText, isHtml, normalizeUrl, type FetchContext } from "../http.js";
import { findBlocked, findDnsFailure, guardedDispatcher, guardedFetch, isBlockedHost } from "../net-guard.js";
import { parseRobotsFile, robotsAccess, type RobotsFile } from "../crawlers/robots.js";
import { fetchRobotsTxt } from "../tools/check-ai-crawlers.js";
import { hasNonHtmlExtension, parseSitemapXml, MAX_SITEMAP_BYTES } from "../site/discover.js";
import { siteHostKey } from "../site/links.js";
import { absolutize } from "../url.js";
import { emptyRecord, linkStatsOf, normalizeCrawlUrl, pageRecord, type CrawlFacts, type ResponseFacts } from "./record.js";
import { deniedStartError, isDenied, isPriority } from "./url-rules.js";
import type { CrawlOptions, CrawlRecord, CrawlResult } from "./types.js";

/** The limits of the crawl. */
export const CRAWL_LIMITS = {
  /** The maximum length of a URL that the crawl adds to the queue. */
  maxUrlLength: 1_024,
  /** The maximum depth (clicks from the start URL) of a URL that the crawl adds to the queue. */
  maxDepth: 20,
  /** The maximum number of different queries for one path. More variants are probably a crawl trap (filters, calendars). */
  maxQueryVariants: 20,
  /** The maximum number of times that one path segment can occur in a URL (for example /a/b/a/b/a/b). */
  maxSegmentRepeats: 3,
  /** The maximum number of redirect hops for one URL. */
  maxRedirects: 10,
  /** The maximum number of concurrent requests. */
  maxConcurrency: 16,
  /** The maximum number of sitemap files that the crawl reads. */
  maxSitemapFiles: 15,
  /** The maximum number of sitemap URLs that the crawl keeps. */
  maxSitemapUrls: 50_000,
  /** The maximum number of bytes of an HTML page that the crawl reads. */
  maxHtmlBytes: 5 * 1024 * 1024,
} as const;

/** The default number of concurrent requests. */
export const DEFAULT_CONCURRENCY = 4;
/** The robots.txt token whose rules apply. */
const ROBOTS_TOKEN = "googlebot";
const SITEMAP_ACCEPT = "application/xml,text/xml;q=0.9,*/*;q=0.5";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** The URLs that the crawl did not add to the queue, by reason. */
export interface CrawlSkips {
  urlTooLong: number;
  tooDeep: number;
  queryVariants: number;
  repeatedSegments: number;
  nonHtmlExtension: number;
  external: number;
  discoveryLimit: number;
  /** The unique URLs that the deny list matches. The crawl never fetches them. */
  denied: number;
}

/** A crawl result with facts that the tool and the CLI show, more than CrawlResult. */
export interface CrawlRun extends CrawlResult {
  /** The host of the crawled site, after a redirect of the start URL to another host of the same site. */
  siteHost: string;
  /** The sitemap files that the crawl read. */
  sitemaps: string[];
  /** True when robots.txt applied to the crawl (respectRobots and a robots.txt file). */
  robotsApplied: boolean;
  skipped: CrawlSkips;
}

interface QueueItem {
  url: string;
  depth: number;
  source: CrawlRecord["source"];
  internal: boolean;
}

/**
 * The queue of the crawl with two tiers. The URLs of the priority list come before the other URLs.
 * Each tier keeps the breadth-first order.
 */
class Frontier {
  private readonly tiers: [QueueItem[], QueueItem[]] = [[], []];
  private readonly heads = [0, 0];

  push(item: QueueItem, priority: boolean): void {
    this.tiers[priority ? 0 : 1].push(item);
  }

  get pending(): number {
    return this.tiers[0].length - this.heads[0]! + this.tiers[1].length - this.heads[1]!;
  }

  shift(): QueueItem | undefined {
    for (const t of [0, 1] as const) {
      const tier = this.tiers[t];
      const head = this.heads[t]!;
      if (head >= tier.length) continue;
      const item = tier[head]!;
      this.heads[t] = head + 1;
      // Release the memory of the processed part of the tier.
      if (head + 1 > 10_000 && (head + 1) * 2 > tier.length) {
        tier.splice(0, head + 1);
        this.heads[t] = 0;
      }
      return item;
    }
    return undefined;
  }
}

interface Hop {
  status: number;
  headers: Headers;
  contentType: string | null;
  bytes: number | null;
  body: string | null;
  ms: number;
}

/** The number of URLs that the crawl keeps in its list of discovered URLs, for a page limit. */
function discoveryLimit(maxPages: number): number {
  return Math.min(100_000, Math.max(10_000, maxPages * 20));
}

/** The key that finds duplicate URLs. It is the URL form of the records (see `normalizeCrawlUrl`). */
export const urlKey = normalizeCrawlUrl;

/** Crawl one site. The function throws an AuditError only when it cannot get the start URL at all. */
export async function crawlSite(startInput: string, opts: CrawlOptions): Promise<CrawlRun> {
  const startedAt = new Date();
  const t0 = performance.now();
  const start = normalizeUrl(startInput);
  start.hash = "";
  // The crawl never fetches a URL of the deny list, also not the start URL.
  if (isDenied(opts.rules, start, true)) throw deniedStartError(start.href);
  const maxPages = Math.max(1, Math.floor(opts.maxPages));
  const concurrency = Math.min(CRAWL_LIMITS.maxConcurrency, Math.max(1, Math.floor(opts.concurrency ?? DEFAULT_CONCURRENCY)));
  const delayMs = Math.max(0, opts.delayMs ?? 0);
  const respectRobots = opts.respectRobots !== false;
  const userAgent = opts.userAgent ?? USER_AGENT;
  const baseCtx: FetchContext = opts.ctx ?? {};

  // One signal stops the crawl: the caller signal, the signal of the context, or the time limit.
  const stopper = new AbortController();
  const signals = [stopper.signal, opts.signal, baseCtx.signal].filter((s): s is AbortSignal => s !== undefined);
  const signal = AbortSignal.any(signals);
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let stoppedReason: string | null = null;
  if (opts.deadlineMs !== undefined && opts.deadlineMs > 0) {
    deadlineTimer = setTimeout(() => {
      stoppedReason ??= "deadline";
      stopper.abort();
    }, opts.deadlineMs);
  }
  const ctx: FetchContext = { ...baseCtx, signal };

  let siteHost = siteHostKey(start);
  const skipped: CrawlSkips = { urlTooLong: 0, tooDeep: 0, queryVariants: 0, repeatedSegments: 0, nonHtmlExtension: 0, external: 0, discoveryLimit: 0, denied: 0 };
  const records: CrawlRecord[] = [];
  const seen = new Set<string>();
  const queryVariants = new Map<string, number>();
  const queue = new Frontier();
  const rules = opts.rules;
  const deniedKeys = new Set<string>();
  const maxDiscovered = discoveryLimit(maxPages);
  // The internal link targets of each page, as numbers. A large crawl then does not keep the link objects in memory.
  const linkIds = new LinkIds();
  let internalFetches = 0;
  let externalFetches = 0;
  let truncated = false;

  // Politeness: the delay applies between the starts of two requests, for all workers together.
  let nextSlot = 0;
  async function waitSlot(): Promise<void> {
    if (delayMs <= 0) return;
    const now = performance.now();
    const at = Math.max(now, nextSlot);
    nextSlot = at + delayMs;
    if (at > now) await sleep(at - now, signal);
  }

  /** One request without a redirect. Each hop goes through the network guard of the context. */
  async function request(url: URL, readBody: boolean): Promise<Hop> {
    await waitSlot();
    if (ctx.blockPrivateNetworks === true && isBlockedHost(url.hostname)) {
      throw new AuditError("BLOCKED_ADDRESS", `The network policy blocks private networks. The host ${url.hostname} is on a private, loopback or reserved network.`, {
        url: url.href,
        host: url.hostname,
      });
    }
    const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
    const reqSignal = AbortSignal.any([signal, timeout]);
    const init: RequestInit = {
      redirect: "manual",
      signal: reqSignal,
      headers: { "user-agent": userAgent, accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" },
      ...(ctx.blockPrivateNetworks === true ? { dispatcher: guardedDispatcher() as unknown as RequestInit["dispatcher"] } : {}),
    };
    const t = performance.now();
    let res: Response;
    try {
      res = await (ctx.blockPrivateNetworks === true ? guardedFetch : fetch)(url, init);
    } catch (err) {
      throw networkError(err, url, signal);
    }
    const ms = Math.round(performance.now() - t);
    const contentType = res.headers.get("content-type");
    const declared = Number(res.headers.get("content-length"));
    const declaredBytes = res.headers.get("content-length") !== null && Number.isFinite(declared) ? declared : null;
    const html = !REDIRECT_STATUSES.has(res.status) && isHtmlType(contentType);
    if (!readBody || !html || !res.body) {
      await res.body?.cancel().catch(() => {});
      return { status: res.status, headers: res.headers, contentType, bytes: declaredBytes, body: null, ms };
    }
    try {
      const { bytes, total } = await readCapped(res, CRAWL_LIMITS.maxHtmlBytes);
      return { status: res.status, headers: res.headers, contentType, bytes: Math.max(total, declaredBytes ?? 0), body: decode(bytes, contentType ?? ""), ms };
    } catch (err) {
      throw networkError(err, url, signal);
    }
  }

  // robots.txt and the sitemaps, before the first page.
  let robotsState = respectRobots ? await loadRobots(start.origin, ctx) : null;
  let robots = robotsState?.file ?? null;
  let robotsOrigin = robotsState?.finalOrigin ?? start.origin;
  const allowedByRobots = (u: URL): boolean => !robots || robotsAccess(robots.groups, u.pathname + u.search)(ROBOTS_TOKEN);

  /** Add a URL to the queue when it passes the limits. A URL that robots.txt blocks also uses one page of the limit. */
  function enqueue(raw: string, depth: number, source: CrawlRecord["source"]): void {
    if (raw.length > CRAWL_LIMITS.maxUrlLength) {
      skipped.urlTooLong++;
      return;
    }
    const key = urlKey(raw);
    if (key === null || seen.has(key)) return;
    const u = new URL(key);
    const internal = siteHostKey(u) === siteHost;
    if (isDenied(rules, u, internal)) {
      countDenied(key);
      return;
    }
    if (!internal && !opts.includeExternal) {
      skipped.external++;
      return;
    }
    if (internal) {
      if (depth > CRAWL_LIMITS.maxDepth) {
        skipped.tooDeep++;
        return;
      }
      if (hasNonHtmlExtension(u.pathname)) {
        skipped.nonHtmlExtension++;
        return;
      }
      if (repeatsSegments(u.pathname)) {
        skipped.repeatedSegments++;
        return;
      }
      if (u.search) {
        const pathKey = `${u.protocol}//${u.host}${u.pathname}`;
        const n = queryVariants.get(pathKey) ?? 0;
        if (n >= CRAWL_LIMITS.maxQueryVariants) {
          skipped.queryVariants++;
          return;
        }
        queryVariants.set(pathKey, n + 1);
      }
    }
    if (seen.size >= maxDiscovered) {
      skipped.discoveryLimit++;
      truncated = true;
      return;
    }
    seen.add(key);
    queue.push({ url: key, depth, source, internal }, isPriority(rules, u, internal));
  }

  /** Count a URL of the deny list one time. */
  function countDenied(key: string): void {
    if (deniedKeys.size < maxDiscovered) deniedKeys.add(key);
    skipped.denied = deniedKeys.size;
  }

  // The start URL first. A redirect of the start URL to another host of the same site (for example to www) changes the site host.
  seen.add(urlKey(start.href) ?? start.href);
  queue.push({ url: urlKey(start.href) ?? start.href, depth: 0, source: "start", internal: true }, false);

  const sitemapState = { urls: new Set<string>(), files: [] as string[], read: new Set<string>(), queued: false };
  await readSitemaps(start, robots, ctx, sitemapState);
  const inSitemap = (url: string): boolean => {
    const key = urlKey(url);
    return key !== null && sitemapState.urls.has(key);
  };

  /** Take the links of a page record into the queue. */
  function discover(record: CrawlRecord): void {
    const next = record.depth + 1;
    for (const link of record.outlinks) enqueue(link.url, next, "link");
    if (record.canonical) enqueue(record.canonical, next, "link");
    for (const h of record.hreflang) if (h.url) enqueue(h.url, next, "link");
    if (record.pagination.next) enqueue(record.pagination.next, next, "link");
    if (record.pagination.prev) enqueue(record.pagination.prev, next, "link");
  }

  function facts(item: QueueItem, url: string, blocked = false): CrawlFacts {
    return { internal: item.internal, depth: item.depth, source: item.source, inSitemap: inSitemap(url), blockedByRobots: blocked, siteHost };
  }

  function responseFacts(url: string, finalUrl: string, hop: Hop | null, chain: ResponseFacts["redirectChain"], error: string | null = null, status?: number | null): ResponseFacts {
    return {
      url,
      finalUrl: urlKey(finalUrl) ?? finalUrl,
      status: status !== undefined ? status : (hop?.status ?? null),
      error,
      contentType: hop?.contentType ?? null,
      bytes: hop?.bytes ?? null,
      responseMs: hop?.ms ?? null,
      headers: hop?.headers ?? null,
      redirectChain: chain.map((h) => ({ url: urlKey(h.url) ?? h.url, status: h.status })),
    };
  }

  /** The record of a final response. HTML of an internal URL gives the page facts. */
  function finalRecord(res: ResponseFacts, crawl: CrawlFacts, hop: Hop): CrawlRecord {
    if (crawl.internal && hop.body !== null) return pageRecord(res, crawl, hop.body);
    return emptyRecord(res, crawl);
  }

  /** Fetch one queued URL, follow its redirects, and add the records. */
  async function processItem(item: QueueItem): Promise<void> {
    const startUrl = new URL(item.url);
    if (item.internal && !allowedByRobots(startUrl)) {
      records.push(emptyRecord(responseFacts(item.url, item.url, null, [], null, null), facts(item, item.url, true)));
      return;
    }
    const chain: Array<{ url: string; status: number }> = [];
    const visited = new Set<string>([item.url]);
    let hopUrl = startUrl;
    let firstHop: Hop | null = null;
    for (;;) {
      let hop: Hop;
      try {
        // Read the HTML only on the site. An internal URL can redirect to an external page.
        hop = await request(hopUrl, siteHostKey(hopUrl) === siteHost);
      } catch (err) {
        if (signal.aborted) return;
        const message = err instanceof AuditError ? `${err.code}: ${err.message}` : String(err);
        if (item.depth === 0 && item.source === "start" && chain.length === 0) throw err;
        records.push(emptyRecord(responseFacts(item.url, hopUrl.href, firstHop, [...chain], message, firstHop ? firstHop.status : null), facts(item, item.url)));
        return;
      }
      firstHop ??= hop;
      const location = hop.headers.get("location");
      if (!REDIRECT_STATUSES.has(hop.status) || location === null) {
        if (chain.length === 0) {
          addFinal(finalRecord(responseFacts(item.url, hopUrl.href, hop, []), facts(item, item.url), hop));
          return;
        }
        if (item.source === "start" && hopUrl.origin !== start.origin) {
          if (respectRobots && hopUrl.origin !== robotsOrigin) {
            robotsState = await loadRobots(hopUrl.origin, ctx);
            robots = robotsState.file;
            robotsOrigin = robotsState.finalOrigin;
          }
          if (sitemapState.files.length === 0 || (robots?.sitemaps.length ?? 0) > 0) {
            await readSitemaps(hopUrl, robots, ctx, sitemapState);
          }
        }
        await redirectDone(item, chain, firstHop, hopUrl, hop);
        return;
      }
      chain.push({ url: hopUrl.href, status: hop.status });
      const nextRaw = absolutize(location, hopUrl.href);
      let next: URL | null = null;
      try {
        next = nextRaw ? new URL(nextRaw) : null;
      } catch {
        next = null;
      }
      const fail = (error: string, finalUrl: string): void => {
        records.push(emptyRecord(responseFacts(item.url, finalUrl, firstHop, [...chain], error, chain[0]?.status ?? null), facts(item, item.url)));
      };
      if (!next || (next.protocol !== "http:" && next.protocol !== "https:") || next.username || next.password) {
        fail("Invalid redirect: the redirect target is not a valid http(s) URL.", hopUrl.href);
        return;
      }
      next.hash = "";
      if (visited.has(next.href)) {
        fail("Redirect loop: the redirect chain returns to a URL of the chain.", next.href);
        return;
      }
      if (chain.length >= CRAWL_LIMITS.maxRedirects) {
        fail(`Too many redirects: the chain has more than ${CRAWL_LIMITS.maxRedirects} hops.`, next.href);
        return;
      }
      visited.add(next.href);
      const nextInternal = siteHostKey(next) === siteHost;
      // A redirect of the start URL to another host variant of the same site (for example, a different port) updates `siteHost`.
      if (item.source === "start" && !nextInternal && sameSiteVariant(next, start)) siteHost = siteHostKey(next);
      if (isDenied(rules, next, siteHostKey(next) === siteHost)) {
        // The deny list matches the redirect target: the chain stops without a request to the target.
        records.push(emptyRecord(responseFacts(item.url, next.href, firstHop, [...chain], null, chain[0]?.status ?? null), facts(item, item.url)));
        countDenied(urlKey(next.href) ?? next.href);
        return;
      }
      if (siteHostKey(next) !== siteHost && !opts.includeExternal) {
        // An external redirect target gets a request only with `includeExternal`: the chain stops here.
        records.push(emptyRecord(responseFacts(item.url, next.href, firstHop, [...chain], null, chain[0]?.status ?? null), facts(item, item.url)));
        return;
      }
      if (siteHostKey(next) === siteHost && !allowedByRobots(next)) {
        // The redirect target is blocked: the chain stops, and the target gets a record without a request.
        records.push(emptyRecord(responseFacts(item.url, next.href, firstHop, [...chain], null, chain[0]?.status ?? null), facts(item, item.url)));
        enqueue(next.href, item.depth + 1, "link");
        return;
      }
      hopUrl = next;
    }
  }

  /** The records for a URL that redirected: one for the URL, and one for the target from the same response. */
  async function redirectDone(item: QueueItem, chain: Array<{ url: string; status: number }>, firstHop: Hop, finalUrl: URL, hop: Hop): Promise<void> {
    const redirectRecord = emptyRecord(
      responseFacts(item.url, finalUrl.href, firstHop, [...chain], null, chain[0]?.status ?? firstHop.status),
      facts(item, item.url),
    );
    redirectRecord.responseMs = firstHop.ms;
    records.push(redirectRecord);
    const key = urlKey(finalUrl.href);
    if (key === null || seen.has(key)) return;
    const internal = siteHostKey(finalUrl) === siteHost;
    if (!internal && !opts.includeExternal) return;
    if (internal && item.source !== "start" && internalFetches >= maxPages) {
      truncated = true;
      return;
    }
    if (!internal && externalFetches >= maxPages) return;
    seen.add(key);
    if (internal) {
      if (internalFetches < maxPages) internalFetches++;
    } else {
      externalFetches++;
    }
    const target: QueueItem = { url: key, depth: item.depth + 1, source: "link", internal };
    addFinal(finalRecord(responseFacts(key, key, hop, []), facts(target, key), hop));
  }

  /** Add the record of a final response, take its links into the queue, and keep only the compact link facts. */
  function addFinal(record: CrawlRecord): void {
    records.push(record);
    if (record.internal && record.status !== null && record.status < 300) discover(record);
    linkIds.keep(record);
  }

  // The worker pool. Each worker takes the next item of the queue. When the queue is empty and no worker
  // is active, the sitemap URLs that the links did not give go into the queue one time.
  let active = 0;
  let waiters: Array<() => void> = [];
  const notify = () => {
    const w = waiters;
    waiters = [];
    for (const r of w) r();
  };
  let startError: unknown = null;

  async function worker(): Promise<void> {
    for (;;) {
      if (signal.aborted || startError) return;
      const item = queue.shift();
      if (item === undefined) {
        if (active > 0) {
          await new Promise<void>((r) => waiters.push(r));
          continue;
        }
        if (!sitemapState.queued) {
          sitemapState.queued = true;
          for (const url of sitemapState.urls) enqueue(url, 0, "sitemap");
          notify();
          continue;
        }
        notify();
        return;
      }
      if (item.internal) {
        if (internalFetches >= maxPages) {
          // Skip the internal URLs; the external URLs in the queue can still get a check.
          truncated = true;
          stoppedReason ??= "maxPages";
          continue;
        }
        internalFetches++;
      } else {
        if (externalFetches >= maxPages) continue;
        externalFetches++;
      }
      active++;
      try {
        await processItem(item);
      } catch (err) {
        // Only the start URL can stop the crawl (see startItem). An unexpected failure on another URL gives an error record.
        if (!signal.aborted) {
          const message = err instanceof AuditError ? `${err.code}: ${err.message}` : `INTERNAL_ERROR: ${err instanceof Error ? err.message : String(err)}`;
          records.push(emptyRecord(responseFacts(item.url, item.url, null, [], message, null), facts(item, item.url)));
        }
      } finally {
        active--;
        notify();
      }
    }
  }

  try {
    // The start URL first, alone. Then the full pool.
    await startItem();
    if (startError) throw startError;
    // The sitemap URLs of the priority list go into the queue now, not after the links.
    if (rules && rules.priority.length > 0) {
      for (const url of sitemapState.urls) {
        const u = new URL(url);
        if (isPriority(rules, u, siteHostKey(u) === siteHost)) enqueue(url, 0, "sitemap");
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (startError) throw startError;
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
  if (signal.aborted) {
    stoppedReason ??= opts.signal?.aborted || baseCtx.signal?.aborted ? "aborted" : "deadline";
    truncated = true;
  }
  if (queue.pending > 0) truncated = true;

  linkIds.fillInlinks(records);
  return {
    startUrl: start.href,
    pagesCrawled: records.filter((r) => r.status !== null || r.error !== null).length,
    urlsDiscovered: seen.size,
    truncated,
    stoppedReason: truncated ? (stoppedReason ?? "maxPages") : null,
    records,
    issues: [],
    summary: summarize(records),
    startedAt: startedAt.toISOString(),
    durationMs: Math.round(performance.now() - t0),
    siteHost,
    sitemaps: sitemapState.files,
    robotsApplied: robots !== null,
    skipped,
  };

  /**
   * Process the start URL alone, before the pool starts. The start URL can redirect to another host of the
   * same site (for example to www). Then the site host changes before the other requests.
   */
  async function startItem(): Promise<void> {
    const item = queue.shift();
    if (!item) return;
    internalFetches++;
    try {
      await processItem(item);
    } catch (err) {
      startError = err;
    }
  }
}

/**
 * The internal link targets of the pages, as numbers. Each target URL gets one number, so many pages
 * with the same navigation links share one string for each target.
 */
class LinkIds {
  private readonly ids = new Map<string, number>();
  private readonly targets = new Map<CrawlRecord, Uint32Array>();

  /** The number of a URL key. A new key gets a new number. */
  id(key: string): number {
    let id = this.ids.get(key);
    if (id === undefined) {
      id = this.ids.size;
      this.ids.set(key, id);
    }
    return id;
  }

  /** The number of a URL key, or undefined when no link goes to it. */
  find(key: string): number | undefined {
    return this.ids.get(key);
  }

  /** Keep the internal link targets of a page (not the links to the page itself), then remove the link objects. */
  keep(record: CrawlRecord): void {
    if (record.outlinks.length === 0 && record.linkStats) return;
    record.linkStats = linkStatsOf(record);
    const sourceKey = urlKey(record.url);
    const out: number[] = [];
    for (const link of record.outlinks) {
      if (!link.internal) continue;
      const key = urlKey(link.url);
      if (key === null || key === sourceKey) continue;
      out.push(this.id(key));
    }
    if (out.length > 0) this.targets.set(record, Uint32Array.from(out));
    record.outlinks = [];
  }

  /** Count the internal links to each record. A link counts one time for `uniqueInlinks` for each source page. */
  fillInlinks(records: CrawlRecord[]): void {
    for (const r of records) this.keep(r);
    const byId = new Map<number, CrawlRecord>();
    for (const r of records) {
      const key = urlKey(r.url);
      const id = key === null ? undefined : this.find(key);
      if (id !== undefined) byId.set(id, r);
    }
    for (const ids of this.targets.values()) {
      const unique = new Set<CrawlRecord>();
      for (const id of ids) {
        const target = byId.get(id);
        if (!target) continue;
        target.inlinks++;
        unique.add(target);
      }
      for (const t of unique) t.uniqueInlinks++;
    }
  }
}

/** True when `u` is the www or the apex variant of the host of `start`, with any scheme. */
function sameSiteVariant(u: URL, start: URL): boolean {
  const strip = (h: string) => (h.startsWith("www.") ? h.slice(4) : h);
  return strip(u.hostname.toLowerCase()) === strip(start.hostname.toLowerCase());
}

/** True when one path segment occurs more than `maxSegmentRepeats` times. */
function repeatsSegments(pathname: string): boolean {
  const counts = new Map<string, number>();
  for (const seg of pathname.split("/")) {
    if (!seg) continue;
    const n = (counts.get(seg) ?? 0) + 1;
    if (n > CRAWL_LIMITS.maxSegmentRepeats) return true;
    counts.set(seg, n);
  }
  return false;
}

function isHtmlType(contentType: string | null): boolean {
  const ct = (contentType ?? "").toLowerCase();
  return ct === "" || isHtml(ct, "");
}

/** The parsed robots.txt, or null when the site has none or the request fails. Also returns the final origin after redirects. */
async function loadRobots(origin: string, ctx: FetchContext): Promise<{ file: RobotsFile | null; finalOrigin: string }> {
  try {
    const res = await fetchRobotsTxt(origin, ctx);
    if (res instanceof AuditError) return { file: null, finalOrigin: origin };
    const finalOrigin = safeOrigin(res.finalUrl) ?? origin;
    if (res.status !== 200 || isHtml(res.contentType, res.body)) return { file: null, finalOrigin };
    return { file: parseRobotsFile(res.body), finalOrigin };
  } catch {
    return { file: null, finalOrigin: origin };
  }
}

/**
 * Read the sitemaps of robots.txt (else /sitemap.xml) and keep their page URLs on the site host.
 * One level of sitemap indexes. The function never throws: a sitemap that fails gives no URLs.
 */
async function readSitemaps(
  start: URL,
  robots: RobotsFile | null,
  ctx: FetchContext,
  state: { urls: Set<string>; files: string[]; read: Set<string> },
): Promise<void> {
  const host = siteHostKey(start);
  const roots = (robots?.sitemaps ?? [])
    .map((s) => absolutize(s, start.origin))
    .filter((s): s is string => s !== null && safeSiteHost(s) === host);
  if (roots.length === 0) roots.push(`${start.origin}/sitemap.xml`);
  const todo = [...new Set(roots)].map((url) => ({ url, index: true }));
  const { read } = state;
  while (todo.length > 0 && read.size < CRAWL_LIMITS.maxSitemapFiles && state.urls.size < CRAWL_LIMITS.maxSitemapUrls && !ctx.signal?.aborted) {
    const { url, index } = todo.shift()!;
    if (read.has(url) || url.toLowerCase().endsWith(".gz")) continue;
    read.add(url);
    let body: string;
    try {
      const res = await fetchText(url, { ...ctx, accept: SITEMAP_ACCEPT, maxBytes: MAX_SITEMAP_BYTES, truncate: true });
      if (res.status !== 200) continue;
      body = res.body;
    } catch {
      continue;
    }
    const parsed = parseSitemapXml(body, CRAWL_LIMITS.maxSitemapUrls);
    if (parsed.kind === null) continue;
    state.files.push(url);
    for (const loc of parsed.locs) {
      const abs = absolutize(loc, url);
      if (!abs) continue;
      if (parsed.kind === "sitemapindex") {
        if (index && safeSiteHost(abs) === host) todo.push({ url: abs, index: false });
        continue;
      }
      const key = urlKey(abs);
      if (key && safeSiteHost(key) === host && state.urls.size < CRAWL_LIMITS.maxSitemapUrls) state.urls.add(key);
    }
  }
}

function safeOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function safeSiteHost(url: string): string | null {
  try {
    return siteHostKey(new URL(url));
  } catch {
    return null;
  }
}

function summarize(records: CrawlRecord[]): CrawlResult["summary"] {
  const byStatus: Record<string, number> = {};
  let indexable = 0;
  let timeSum = 0;
  let timeCount = 0;
  let maxDepth = 0;
  for (const r of records) {
    const key = r.blockedByRobots ? "blocked" : r.status === null ? "error" : String(r.status);
    byStatus[key] = (byStatus[key] ?? 0) + 1;
    if (r.internal) {
      if (r.indexable) indexable++;
      maxDepth = Math.max(maxDepth, r.depth);
    }
    if (r.responseMs !== null) {
      timeSum += r.responseMs;
      timeCount++;
    }
  }
  const internal = records.filter((r) => r.internal).length;
  return { byStatus, indexable, nonIndexable: internal - indexable, avgResponseMs: timeCount ? Math.round(timeSum / timeCount) : null, maxDepth };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Map a fetch failure to an AuditError with a stable code. */
function networkError(err: unknown, url: URL, signal: AbortSignal): AuditError {
  if (err instanceof AuditError) return err;
  if (signal.aborted) return new AuditError("ABORTED", `The request to ${url.href} stopped, because the crawl stopped.`, { url: url.href });
  if (findBlocked(err) || findDnsFailure(err)) {
    return new AuditError("NETWORK_ERROR", `Could not reach ${url.hostname}.`, { url: url.href, host: url.hostname, reason: "unreachable or blocked by the network policy" });
  }
  const name = (err as { name?: string })?.name;
  if (name === "TimeoutError" || name === "AbortError") {
    return new AuditError("TIMEOUT", `The request to ${url.href} timed out after ${DEFAULT_TIMEOUT_MS} ms.`, { url: url.href, timeoutMs: DEFAULT_TIMEOUT_MS });
  }
  const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
  const reason = cause?.code ?? cause?.message ?? (err as Error)?.message ?? String(err);
  return new AuditError("NETWORK_ERROR", `Could not fetch ${url.href}: ${reason}`, { url: url.href, reason });
}

/** Read at most `maxBytes` of the body. `total` is the number of bytes that the crawl read. */
async function readCapped(res: Response, maxBytes: number): Promise<{ bytes: Uint8Array; total: number }> {
  const reader = res.body!.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - total));
      total = maxBytes;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return { bytes: out, total };
}
