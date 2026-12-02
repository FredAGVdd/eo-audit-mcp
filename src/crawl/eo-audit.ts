/**
 * The EO audit: the SEO crawl of a site, then the GEO checks of a sample of the crawled pages.
 * The GEO part uses the site audit of geo_score_site with the page list of the crawl. Thus its
 * scores, fixes and report sections are the same as in the GEO site report.
 * The MCP tool `eo_audit` and the CLI command `crawl` call `runEoAudit`.
 */

import type { FetchContext } from "../http.js";
import { buildSiteModel, compactPageReport } from "../report/build.js";
import type { ReportModel } from "../report/model.js";
import { pickBySection } from "../site/discover.js";
import type { GeoScoreReport } from "../tools/geo-score.js";
import { geoScoreSite, type GeoScoreSiteReport } from "../tools/geo-score-site.js";
import { runCrawl, type CrawlReport } from "./run.js";
import type { CrawlOptions, CrawlRecord } from "./types.js";

/** The default number of crawled pages that get the GEO page audit. There is no maximum. */
export const DEFAULT_GEO_PAGES = 20;
/** The time limit of the GEO part. */
export const GEO_DEADLINE_MS = 60_000;

export interface EoAuditOptions extends CrawlOptions {
  /** True: do the SEO crawl only, without the GEO page audit. */
  seoOnly?: boolean;
  /** The number of crawled pages for the GEO page audit, 1 or more. Default DEFAULT_GEO_PAGES. */
  geoPages?: number;
  /** The time limit of the GEO part in ms. Default GEO_DEADLINE_MS. */
  geoDeadlineMs?: number;
}

/** The GEO part of an EO audit. */
export interface EoGeo {
  /** The site audit of the sampled pages. */
  site: GeoScoreSiteReport;
  /** The view model of the GEO site report. */
  model: ReportModel;
}

export interface EoAudit {
  crawl: CrawlReport;
  /** True when the caller asked for the SEO crawl only. */
  seoOnly: boolean;
  /** The GEO part. `null` with `seoOnly`, or when the GEO checks could not run (see `geoError`). */
  geo: EoGeo | null;
  /** Why the GEO part is missing, when the caller did not ask for `seoOnly`. */
  geoError: string | null;
}

/** True for a crawled page that can get the GEO page audit: internal, indexable HTML with status 200. */
function geoCandidate(r: CrawlRecord): boolean {
  return (
    r.internal &&
    r.indexable &&
    !r.blockedByRobots &&
    r.status === 200 &&
    r.error === null &&
    (r.contentType ?? "").toLowerCase().includes("html")
  );
}

/**
 * Choose the pages for the GEO page audit from the crawl. The first page is the first candidate in
 * the crawl order (normally the start page). The other pages come from all sections of the site in turn.
 */
export function geoSample(crawl: Pick<CrawlReport, "records">, count: number): { urls: string[]; truncated: boolean } {
  const n = Math.max(1, Math.floor(count));
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const r of crawl.records) {
    if (!geoCandidate(r) || seen.has(r.url)) continue;
    seen.add(r.url);
    candidates.push(r.url);
  }
  const [start, ...rest] = candidates;
  if (start === undefined) return { urls: [], truncated: false };
  return { urls: [start, ...pickBySection(rest, n - 1, start)], truncated: candidates.length > n };
}

/** Run the GEO site audit on a sample of the crawled pages. */
export async function geoForCrawl(
  crawl: CrawlReport,
  ctx: FetchContext,
  opts: Pick<EoAuditOptions, "geoPages" | "geoDeadlineMs" | "signal">,
): Promise<EoGeo | string> {
  const sample = geoSample(crawl, opts.geoPages ?? DEFAULT_GEO_PAGES);
  const start = sample.urls[0];
  if (start === undefined) return "The crawl found no indexable HTML page with status 200, so the GEO checks did not run.";
  const pageReports = new Map<number, GeoScoreReport>();
  const site = await geoScoreSite(start, ctx, {
    maxPages: sample.urls.length,
    pages: sample,
    whatIf: true,
    deadlineMs: opts.geoDeadlineMs ?? GEO_DEADLINE_MS,
    onPageReport: (r, i) => void pageReports.set(i, compactPageReport(r)),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  return { site, model: buildSiteModel(site, pageReports) };
}

/** The EO audit: the SEO crawl, then (unless `seoOnly`) the GEO checks of a sample of the crawled pages. */
export async function runEoAudit(url: string, opts: EoAuditOptions): Promise<EoAudit> {
  const crawl = await runCrawl(url, opts);
  if (opts.seoOnly) return { crawl, seoOnly: true, geo: null, geoError: null };
  if (opts.signal?.aborted) return { crawl, seoOnly: false, geo: null, geoError: "The client cancelled the request before the GEO checks." };
  try {
    const geo = await geoForCrawl(crawl, opts.ctx ?? {}, opts);
    return typeof geo === "string" ? { crawl, seoOnly: false, geo: null, geoError: geo } : { crawl, seoOnly: false, geo, geoError: null };
  } catch (err) {
    // The crawl result stays useful when the GEO part fails, for example at a timeout of the start page.
    return { crawl, seoOnly: false, geo: null, geoError: `The GEO checks failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
