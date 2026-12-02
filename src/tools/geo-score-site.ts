/**
 * The site audit (`geo_score_site`): the page audit of `geo_score` for many pages of one site.
 * The audit gets the site files (llms.txt, llms-full.txt, robots.txt) one time for each origin.
 * It sends the firewall probe for the start page only.
 */
import { ogImageCheckFor, type OgImageInfo } from "../page/og-image.js";
import { AuditError, isHtml, looksLikeHtml, normalizeUrl, type AuditErrorCode, type FetchContext, type PageResult } from "../http.js";
import { UNSCORED } from "../checks.js";
import { parseRobotsFile } from "../crawlers/robots.js";
import { llmsTxtMissing, siteLlmsPatch, type LlmsPage } from "../patches/llms.js";
import { fileStatus } from "./check-llms-txt.js";
import type { Patch } from "../patches/types.js";
import type { Category, Impact } from "../types.js";
import { grade, scoreText, type Confidence, type Grade } from "../scoring.js";
import { clampPages, discoverPages, hostKey, type DiscoverPagesOptions } from "../site/discover.js";
import { deniedStartError, isDenied, type UrlRules } from "../crawl/url-rules.js";
import { DEFAULT_SITE_PAGES, type DiscoveredPages, type PageSource } from "../site/types.js";
import { absoluteMeta, compactMeta, fieldLabel, findDuplicates, type DuplicateGroup, type DuplicatesSummary, type MetaPage } from "../site/duplicates.js";
import { analyzeLinks, extractPageLinks, type LinkPage, type LinksReport, type PageLink } from "../site/links.js";
import { checkHreflangPairs, sameSiteAlternates, type HreflangAlternate, type HreflangReport } from "../site/hreflang-pairs.js";
import { extractHreflang } from "../page/hreflang.js";
import { pageKey } from "../site/links.js";
import { countLocales } from "../site/locales.js";
import { followRoot, rootVerdict, type RootChain, type RootRedirect } from "../site/root-redirect.js";
import type { Doc } from "../html/dom.js";
import {
  SCORE_NOTE,
  fetchPageOrError,
  fetchSideFiles,
  geoScorePage,
  patchLines,
  type GeoScoreReport,
  type SharedSite,
  type SideFiles,
} from "./geo-score.js";

/** The number of pages that the audit gets at the same time. */
export const SITE_CONCURRENCY = 2;

/** The maximum number of example URLs for each fix in `recurringFixes`. */
const MAX_EXAMPLES = 3;

/** The maximum number of variants for each fix in `recurringFixes` and `pageFixes`. */
const MAX_VARIANTS = 5;

/** The maximum number of example URLs for each variant. */
const MAX_VARIANT_EXAMPLES = 5;

/** The maximum number of fixes in `pageFixes`. */
const MAX_PAGE_FIXES = 30;

/** The maximum number of top fixes for each page. */
const MAX_TOP_FIXES = 3;

/** Page errors after which the audit has a partial report: the site-level checks ran. */
const PARTIAL_CODES: ReadonlySet<string> = new Set(["HTTP_ERROR", "NOT_HTML", "TOO_LARGE", "INTERSTITIAL", "INTERNAL_SEARCH"]);

export interface SitePageError {
  code: AuditErrorCode | "INTERSTITIAL" | "INTERNAL_SEARCH" | "INTERNAL_ERROR" | "OTHER_HOST" | "DEADLINE" | "CANCELLED";
  message: string;
  status?: number;
  /** true: the server got a response and ran the site-level checks (a partial report). false: the page audit did not run. */
  partial: boolean;
}

export interface SitePage {
  url: string;
  pageType: GeoScoreReport["page"]["pageType"];
  geo: number | null;
  seo: number | null;
  score: number | null;
  grade: Grade | null;
  geoConfidence: Confidence | null;
  /** The first scored fixes of the page, highest gain first. */
  topFixes: Array<{ id: string; gain: number }>;
  /** The projected scores of the page with the patches pasted in (what-if mode only). */
  whatIf?: { score: number | null; grade: Grade | null; geo: number | null; seo: number | null };
  error: SitePageError | null;
}

export interface SiteFix {
  id: string;
  category: Category;
  impact: Impact;
  score: number;
  message: string;
  fix: string;
  gain: number;
  patch?: Patch;
}

/** The pages of one fix with the same message, except numbers, quoted values and URLs. */
export interface FixVariant {
  message: string;
  fix: string;
  pages: number;
  /** Up to 5 page URLs with this message. */
  examples: string[];
}

export interface RecurringFix {
  id: string;
  category: Category;
  /** The number of scored pages on which the check failed. */
  pages: number;
  /** `pages` divided by the number of scored pages, 0–1. */
  share: number;
  /** The mean gain in points on these pages. */
  averageGain: number;
  /**
   * The points that the site average gets from the repair on all these pages: `averageGain` × `share`.
   * `geoScoreSite` always sets it. It is optional for older reports.
   */
  siteGain?: number;
  /** The message and the fix of the largest variant. */
  message: string;
  fix: string;
  /** Up to 3 page URLs where the check failed. */
  examples: string[];
  /**
   * The different messages of the check, largest first, at most 5. `geoScoreSite` always sets it. It is optional for older reports.
   */
  variants?: FixVariant[];
  /** A patch from the page report of the first page with a patch for this check. Adapt the values for each page. */
  patch?: Patch;
  /** The URL of the page that gave `patch`. */
  patchFrom?: string;
}

export interface GeoScoreSiteReport {
  site: {
    origin: string;
    startUrl: string;
    pagesAudited: number;
    pagesFailed: number;
    source: PageSource;
    sitemaps: string[];
    truncated: boolean;
    notes: string[];
  };
  /** The projected averages with the patches pasted in (what-if mode only). */
  whatIf?: SiteWhatIf;
  averages: {
    geo: number | null;
    seo: number | null;
    overall: number | null;
    lowConfidencePages: number;
    grades: Record<Grade, number>;
    /** The mean GEO score of all scored pages. `geo` can leave out the low-confidence pages. Optional for older reports. */
    geoAllPages?: number | null;
    /**
     * The pages of `geo`. "normal-confidence": one or more scored pages have a normal confidence, and `geo` leaves out
     * the low-confidence pages. "all": all scored pages have a low confidence. Optional for older reports.
     */
    geoBasis?: "normal-confidence" | "all";
  };
  siteFixes: SiteFix[];
  /** Page-level fixes that fail on two or more scored pages. */
  recurringFixes: RecurringFix[];
  /** Page-level fixes that fail on one scored page only, highest gain first, at most 30. Optional for older reports. */
  pageFixes?: RecurringFix[];
  pages: SitePage[];
  /**
   * Groups of two or more audited pages with the same title, meta description, Open Graph value or canonical URL.
   * Reported, not scored. `geoScoreSite` always sets the four analysis fields. They are optional for older reports.
   */
  duplicates?: DuplicateGroup[];
  /** The number of compared pages, the missing values for each field and a short summary of `duplicates`. */
  duplicatesSummary?: DuplicatesSummary;
  /** The internal links between the audited pages. The values apply only to this sample. Reported, not scored. */
  links?: LinksReport;
  /** The hreflang return links between the audited pages. `null` when no audited page has hreflang. Reported, not scored. */
  hreflang?: HreflangReport | null;
  /**
   * The audited pages for each locale of the first path segment (for example `en` or `de-de`), largest first.
   * Empty when no audited URL has a locale segment. Optional for older reports.
   */
  locales?: Array<{ locale: string; pages: number }>;
  /** The redirects of the root URL of the site and a verdict. `null` when the request of the root failed. Optional for older reports. */
  rootRedirect?: RootRedirect | null;
  note: string;
}

export interface SiteOptions {
  /** The maximum number of pages, the start page included. Default 10. There is no maximum. */
  maxPages?: number;
  /** The deny list and the priority list for the page discovery. The audit never fetches a page of the deny list. */
  rules?: UrlRules;
  /** The time limit of the audit in ms. Default: SITE_DEADLINE_MS. */
  deadlineMs?: number;
  /** When this signal aborts, the audit stops the requests in progress and starts no more pages. */
  signal?: AbortSignal;
  /**
   * Gets the full report of each page that the audit finished, with the index of the page (0 = start page).
   * The HTML report uses it. Without it, the audit keeps only the compact result of each page.
   */
  onPageReport?: (report: GeoScoreReport, index: number) => void;
  /** The time of the audit in ms, for the freshness check. A replay of a recorded run sets it. Default: now. */
  now?: number;
  /** True: score each page again with its patches pasted into a copy, and add the projected averages (`whatIf`). */
  whatIf?: boolean;
  /**
   * A page list that the caller chose, for example a sample of the pages of a crawl. The audit then does not
   * discover pages. The first URL is the start page. `truncated` tells if the caller had more pages than the list.
   */
  pages?: { urls: string[]; truncated: boolean };
}

/** The time limit of a site audit for the MCP tool. At the limit, the audit stops the pages in progress. */
export const SITE_DEADLINE_MS = 45_000;

type StopCode = "DEADLINE" | "CANCELLED";

/** A page that redirects to a host other than the host of the site. The audit does not get the site files of that host. */
class OtherHostError extends Error {
  constructor(readonly host: string) {
    super(`The page redirects to another host (${host}). The site audit does not audit pages on other hosts.`);
  }
}

/** The compact result of one page. The audit keeps only this data after the page report. */
interface PageResultCompact {
  page: SitePage;
  /** The failed page-level checks (not `crawlers.*` or `llms.*`), for `recurringFixes` and `pageFixes`, with their patches. */
  failed: Array<{ id: string; category: Category; gain: number; message: string; fix: string; patch?: Patch }>;
  /** The failed site-level checks of the page. `null` when the page audit did not run. */
  siteFixes: SiteFix[] | null;
  /** The llms.txt facts of the page, for the llms.txt draft. Only a page with a full analysis has them. */
  llms?: LlmsPage;
}

/** The small facts of one page for the duplicate, link and hreflang analyses. */
interface PageFacts {
  finalUrl: string;
  failure: LinkPage["failure"];
  links: PageLink[] | null;
  alternates: HreflangAlternate[] | null;
  meta: MetaPage | null;
}

/** True for a check about the site, not about the page: robots.txt, the firewall probe and llms.txt. */
export function isSiteCheck(id: string): boolean {
  return id.startsWith("crawlers.") || id.startsWith("llms.");
}

export async function geoScoreSite(url: string, ctx: FetchContext = {}, opts: SiteOptions = {}): Promise<GeoScoreSiteReport> {
  const start = normalizeUrl(url);
  if (isDenied(opts.rules, start, true)) throw deniedStartError(start.href);
  const maxPages = clampPages(opts.maxPages ?? DEFAULT_SITE_PAGES);
  const deadlineMs = opts.deadlineMs ?? SITE_DEADLINE_MS;

  // One signal for all requests of the audit. The time limit and the signal of the caller abort it.
  const controller = new AbortController();
  let stopped: StopCode | null = null;
  const stop = (code: StopCode) => {
    if (stopped) return;
    stopped = code;
    controller.abort();
  };
  const timer = setTimeout(() => stop("DEADLINE"), deadlineMs);
  timer.unref?.();
  const onAbort = () => stop("CANCELLED");
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });
  const auditCtx: FetchContext = { ...ctx, signal: ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal };
  try {
    return await runSiteAudit(start, maxPages, auditCtx, () => stopped, deadlineMs, controller.signal, opts.onPageReport, opts.now, opts.whatIf === true, opts.pages, opts.rules);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

async function runSiteAudit(
  start: URL,
  maxPages: number,
  ctx: FetchContext,
  stopped: () => StopCode | null,
  deadlineMs: number,
  aborted: AbortSignal,
  onPageReport?: SiteOptions["onPageReport"],
  now?: number,
  whatIf = false,
  given?: SiteOptions["pages"],
  rules?: UrlRules,
): Promise<GeoScoreSiteReport> {
  // The start page: discovery reads its links, and the page audit uses the same response.
  // An error that stops a page audit (for example a timeout) stops the site audit too.
  const startRes = await fetchPageOrError(start.href, ctx);
  const startPage =
    startRes instanceof AuditError ? { finalUrl: startRes.details.url || start.href, body: "" } : { finalUrl: startRes.finalUrl, body: startRes.body };
  const siteHost = hostKey(new URL(startPage.finalUrl));
  // The root redirect check runs during the discovery. The audit waits for it before the pages, so the number
  // of page requests at the same time stays at SITE_CONCURRENCY.
  const rootChain = followRoot(new URL(startPage.finalUrl).origin, ctx).catch(() => null);

  // One request set for each origin of the site host. A page on another host gets no site files.
  const cache = new Map<string, Promise<SideFiles>>();
  const sideFiles = (origin: string) => {
    const originUrl = new URL(origin);
    if (hostKey(originUrl) !== siteHost) return Promise.reject(new OtherHostError(originUrl.host));
    let p = cache.get(origin);
    if (!p) {
      p = fetchSideFiles(origin, ctx);
      cache.set(origin, p);
    }
    return p;
  };
  // Discovery uses the same robots.txt: its Sitemap lines, and its rules for Googlebot.
  const robots = (await sideFiles(new URL(startPage.finalUrl).origin)).robots;
  const found: DiscoveredPages = given
    ? { urls: given.urls, source: "crawl", sitemaps: [], truncated: given.truncated, notes: [] }
    : await discoverPages(start.href, ctx, { maxPages, startPage, ...robotsForDiscovery(robots), ...(rules ? { rules } : {}) });
  const urls = found.urls.slice(0, maxPages);
  if (urls.length === 0) urls.push(startPage.finalUrl);
  const root = await rootChain;

  // Every page has the same site checks. Keep them from the first page with a report (normally the
  // start page) and drop them from the other pages, so the memory does not grow with the page count.
  // Many pages share one og:image (a default image of the site). Get each image one time.
  const ogImages = new Map<string, Promise<OgImageInfo>>();
  let siteFixes: SiteFix[] = [];
  let siteFixesFrom = Infinity;
  const facts = new Array<PageFacts | undefined>(urls.length).fill(undefined);
  const results = await pool(
    urls,
    SITE_CONCURRENCY,
    async (pageUrl, i): Promise<Pick<PageResultCompact, "page" | "failed" | "llms"> | undefined> => {
      let full: GeoScoreReport | undefined;
      let docFacts: Pick<PageFacts, "links" | "alternates"> | undefined;
      const onPageDoc = (doc: Doc, finalUrl: string, linkHeader: string | null) => (docFacts = readDocFacts(doc, finalUrl, linkHeader));
      const r = await auditPage(
        pageUrl,
        ctx,
        { sideFiles, probe: i === 0, onPageDoc, ...(now !== undefined ? { now } : {}), ...(whatIf ? { whatIf: true } : {}), extraChecks: async (doc, finalUrl) => {
          const og = await ogImageCheckFor(doc, finalUrl, ctx, ogImages);
          return og ? [og] : [];
        } },
        i === 0 ? startRes : undefined,
        (rep) => (full = rep),
      );
      // After the abort, the requests of the page can have failed because of the abort. Do not keep such a result.
      if (aborted.aborted) return undefined;
      facts[i] = pageFacts(pageUrl, r.page, full, docFacts);
      if (full && onPageReport) onPageReport(full, i);
      if (r.siteFixes && i < siteFixesFrom) {
        siteFixes = r.siteFixes;
        siteFixesFrom = i;
      }
      return { page: r.page, failed: r.failed, ...(r.llms ? { llms: r.llms } : {}) };
    },
    () => stopped() !== null,
  );

  // A page that the audit did not finish gets a row with the error code DEADLINE or CANCELLED.
  const finished = results.filter((r) => r !== undefined).length;
  const code = stopped() ?? "DEADLINE";
  const done = urls.map((u, i) => results[i] ?? { page: stoppedPage(u, code, deadlineMs), failed: [] });
  const pages = done.map((r) => r.page);
  const scored = pages.filter((p) => p.score !== null);
  const averages = siteAverages(scored);
  const grades: Record<Grade, number> = { A: 0, B: 0, C: 0, D: 0, F: 0 };
  for (const p of scored) if (p.grade) grades[p.grade]++;

  const startUrl = urls[0] ?? start.href;
  const origin = new URL(startUrl).origin;
  const llmsFile = await sideFiles(origin).then(
    (s) => fileStatus(s.llms),
    () => null,
  );
  if (llmsFile && llmsTxtMissing(llmsFile)) siteFixes = withSiteLlmsPatch(siteFixes, origin, done, found.truncated);

  // The site-level analyses use only the facts of the finished pages. A page that did not finish has no facts.
  const factPages = urls.map((u, i) => {
    const f = facts[i];
    return f ? { url: u, ...f } : { url: u, finalUrl: u, failure: { code }, links: null, alternates: null, meta: null };
  });
  const { duplicates, summary: duplicatesSummary } = findDuplicates(factPages.flatMap((p) => (p.meta ? [p.meta] : [])));
  const links = analyzeLinks(factPages);
  const hreflang = checkHreflangPairs(factPages);
  const locales = countLocales(factPages.map((p) => p.finalUrl));
  const rootRedirect = root ? rootVerdict(root, xDefaultOf(root, factPages)) : null;
  const fixes = aggregateFixes(done, scored.length);
  return {
    site: {
      origin,
      startUrl,
      pagesAudited: pages.length,
      pagesFailed: pages.length - scored.length,
      source: found.source,
      sitemaps: found.sitemaps,
      truncated: found.truncated,
      notes: [
        ...found.notes,
        ...analysisNotes(duplicates, links, hreflang),
        ...siteNotes(averages, locales.length >= 2 ? Math.max(found.locales ?? 0, locales.length) : 0, hreflang, rootRedirect),
      ],
    },
    averages: { ...averages, grades },
    ...(whatIf ? { whatIf: projectedAverages(scored) } : {}),
    siteFixes,
    recurringFixes: recurringOf(fixes),
    pageFixes: pageFixesOf(fixes),
    pages,
    duplicates,
    duplicatesSummary,
    links,
    hreflang,
    locales,
    rootRedirect,
    note: [SCORE_NOTE, sourceNote(found.source, urls.length, found.truncated), stopNote(stopped(), finished, urls.length, deadlineMs)]
      .filter(Boolean)
      .join(" "),
  };
}

type Averages = Omit<GeoScoreSiteReport["averages"], "grades">;

/**
 * The averages of the scored pages. When one or more pages have a normal confidence, the GEO average leaves out
 * the low-confidence pages. A page with few content checks gives a GEO score that is not reliable.
 * The overall average is the mean of the GEO average and the SEO average.
 */
/**
 * The projected site averages of the what-if mode: the same averages over the projected page scores.
 * A page without a projection keeps its real scores. The confidence of each page stays the real one.
 */
export function projectedAverages(scored: ReadonlyArray<SitePage>): SiteWhatIf {
  const pages = scored.map((p) => ({
    geo: p.whatIf?.geo ?? p.geo,
    seo: p.whatIf?.seo ?? p.seo,
    geoConfidence: p.geoConfidence,
  }));
  const a = siteAverages(pages);
  return {
    overall: a.overall,
    geo: a.geo,
    seo: a.seo,
    grade: a.overall === null ? null : grade(a.overall),
    pages: scored.filter((p) => p.whatIf).length,
    note: "An estimate: each page was scored again with its patches pasted into a copy in memory. Nothing on the site changed. Fill in the TODO values of the patches for this result.",
  };
}

/** The projected averages of a site with the patches pasted in. */
export interface SiteWhatIf {
  overall: number | null;
  geo: number | null;
  seo: number | null;
  grade: Grade | null;
  /** The number of pages with a projection. */
  pages: number;
  note: string;
}

export function siteAverages(scored: ReadonlyArray<Pick<SitePage, "geo" | "seo" | "geoConfidence">>): Averages {
  const raw = (values: number[]) => (values.length ? values.reduce((s, v) => s + v, 0) / values.length : null);
  const round = (v: number | null) => (v === null ? null : Math.round(v));
  const normal = scored.filter((p) => p.geoConfidence !== "low");
  const basis = normal.length > 0 ? "normal-confidence" : "all";
  const geo = raw((basis === "all" ? scored : normal).map((p) => p.geo ?? 0));
  // A page without an SEO sub-score ("n/a") is not in the SEO average.
  const seo = raw(scored.flatMap((p) => (p.seo === null ? [] : [p.seo])));
  return {
    geo: round(geo),
    seo: round(seo),
    overall: geo === null ? null : seo === null ? Math.round(geo) : Math.round((geo + seo) / 2),
    lowConfidencePages: scored.length - normal.length,
    geoAllPages: round(raw(scored.map((p) => p.geo ?? 0))),
    geoBasis: basis,
  };
}

/**
 * The x-default hreflang link of the audited page at the final URL of the root. True: the page has one.
 * False: the page has none. Null: the audit did not read that page.
 */
function xDefaultOf(root: RootChain, pages: ReadonlyArray<Pick<PageFacts, "finalUrl" | "alternates"> & { url: string }>): boolean | null {
  const key = pageKey(root.finalUrl);
  const page = pages.find((p) => p.alternates !== null && (pageKey(p.finalUrl) === key || pageKey(p.url) === key));
  if (!page?.alternates) return null;
  return page.alternates.some((a) => a.code.toLowerCase() === "x-default");
}

/** Notes for the GEO average, the languages and the root redirect. */
function siteNotes(averages: Averages, localeCount: number, hreflang: HreflangReport | null, root: RootRedirect | null): string[] {
  const notes: string[] = [];
  if (averages.geoBasis === "all" && averages.geo !== null) {
    notes.push("All scored pages have a low-confidence GEO score, because they have few content checks. Thus the site GEO average is an estimate.");
  }
  if (localeCount >= 2 && hreflang === null) {
    notes.push(
      `The site has ${localeCount} languages but no audited page has hreflang links. Add hreflang links (with x-default) to each language version, so search engines show the correct language.`,
    );
  }
  if (root?.verdict === "warn") notes.push(`Root redirect: ${root.note}`);
  return notes;
}

/** The links and the same-site hreflang alternates of a parsed page. An error gives no facts, so the page audit continues. */
function readDocFacts(doc: Doc, finalUrl: string, linkHeader: string | null): Pick<PageFacts, "links" | "alternates"> | undefined {
  try {
    return { links: extractPageLinks(doc, finalUrl), alternates: sameSiteAlternates(extractHreflang(doc, linkHeader), finalUrl) };
  } catch {
    return undefined;
  }
}

/** The compact facts of a finished page. The function caps the metadata values, so the memory stays small. */
function pageFacts(url: string, page: SitePage, report: GeoScoreReport | undefined, doc: Pick<PageFacts, "links" | "alternates"> | undefined): PageFacts {
  const finalUrl = report?.finalUrl ?? url;
  const e = page.error;
  const meta = report?.page.meta;
  return {
    finalUrl,
    failure: e ? { code: e.code, ...(e.status !== undefined ? { status: e.status } : {}) } : null,
    links: doc?.links ?? null,
    alternates: doc?.alternates ?? null,
    meta: meta
      ? {
          url,
          finalUrl,
          title: compactMeta(report.page.title),
          description: compactMeta(meta.description),
          ogTitle: compactMeta(meta.ogTitle),
          ogDescription: compactMeta(meta.ogDescription),
          ogImage: absoluteMeta(meta.ogImage, finalUrl),
          canonical: absoluteMeta(meta.canonical, finalUrl),
        }
      : null,
  };
}

/** Notes for the problems of the duplicate, link and hreflang analyses. Info items get no note. */
function analysisNotes(duplicates: DuplicateGroup[], links: LinksReport, hreflang: HreflangReport | null): string[] {
  const notes: string[] = [];
  const warnings = duplicates.filter((g) => g.level === "warning");
  const texts = warnings.filter((g) => g.field !== "canonical");
  if (texts.length) {
    const fields = [...new Set(texts.map((g) => fieldLabel(g.field)))].join(", ");
    notes.push(`Some audited pages have the same ${fields}. Give each page its own text, so search engines and AI answers can tell the pages apart.`);
  }
  const home = warnings.find((g) => g.field === "canonical");
  if (home) {
    notes.push(`${home.count} audited pages declare the home page as their canonical URL. Search engines can then drop these pages from the index.`);
  }
  if (links.brokenTargets.length) {
    notes.push(`Internal links go to ${count(links.brokenTargets.length, "audited page")} that failed. Correct or remove these links.`);
  }
  if (links.redirectTargets.length) {
    notes.push(`Internal links go to ${count(links.redirectTargets.length, "audited page")} that redirect. Link to the final URL.`);
  }
  if (hreflang?.missingReturn.length) {
    notes.push(`${count(hreflang.missingReturn.length, "hreflang alternate")} do not link back to the source page. Search engines can ignore hreflang pairs without a return link.`);
  }
  if (hreflang?.brokenTargets.length) {
    notes.push(`${count(hreflang.brokenTargets.length, "hreflang alternate")} point to audited pages that failed.`);
  }
  return notes;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/**
 * The robots.txt options of discovery. A failed fetch (network error or HTTP 5xx) gives no options, so discovery
 * gets robots.txt itself. A missing file (for example HTTP 404, or an HTML page in place of the file) gives `null`.
 */
function robotsForDiscovery(robots: SideFiles["robots"]): Pick<DiscoverPagesOptions, "robotsTxt" | "robotsSitemaps"> {
  if (robots instanceof AuditError || robots.status >= 500) return {};
  if (robots.status !== 200 || isHtml(robots.contentType, robots.body) || looksLikeHtml(robots.body)) {
    return { robotsTxt: null, robotsSitemaps: [] };
  }
  return { robotsTxt: robots.body, robotsSitemaps: parseRobotsFile(robots.body).sitemaps };
}

/**
 * Put a draft of llms.txt from all scored pages in the patch of the `llms.present` fix. The draft
 * replaces the draft of the first page. Without scored pages, the fix has no patch.
 */
function withSiteLlmsPatch(
  fixes: SiteFix[],
  origin: string,
  results: Array<Pick<PageResultCompact, "page" | "llms">>,
  truncated: boolean,
): SiteFix[] {
  return fixes.map((f) => {
    if (f.id !== "llms.present") return f;
    const { patch: _first, ...rest } = f;
    const pages = results.flatMap((r) => (r.page.score !== null && r.llms ? [r.llms] : []));
    const patch = siteLlmsPatch(origin, pages, truncated);
    return patch ? { ...rest, patch } : rest;
  });
}

function seconds(ms: number): string {
  return `${ms / 1000} s`;
}

/** The row of a page that the audit did not finish, because of the time limit or a cancellation. */
function stoppedPage(url: string, code: StopCode, deadlineMs: number): SitePage {
  const message =
    code === "DEADLINE"
      ? `The audit did not finish this page, because the site audit reached its time limit of ${seconds(deadlineMs)}.`
      : "The audit did not finish this page, because the client cancelled the request.";
  return { url, pageType: null, geo: null, seo: null, score: null, grade: null, geoConfidence: null, topFixes: [], error: { code, message, partial: false } };
}

function stopNote(stopped: StopCode | null, finished: number, total: number, deadlineMs: number): string {
  if (!stopped || finished === total) return "";
  const why = stopped === "DEADLINE" ? `at the time limit of ${seconds(deadlineMs)}` : "because the client cancelled the request";
  return `The audit stopped after ${finished} of ${total} pages ${why}. The other pages have the error code ${stopped}.`;
}

function sourceNote(source: PageSource, n: number, truncated: boolean): string {
  const from =
    source === "sitemap"
      ? "from the sitemap"
      : source === "links"
      ? "from the links of the start page"
      : source === "crawl"
      ? "from the indexable pages of the crawl"
      : "(the start page only, because the tool found no other pages)";
  const cut = truncated
    ? ` The ${source === "crawl" ? "crawl found" : "site has"} more pages than the limit, so the tool chose pages from all sections in turn (by the first segment of the path).`
    : "";
  return `The tool audited ${n} ${n === 1 ? "page" : "pages"} ${from}.${cut} The averages include only the pages with a score.`;
}

/** Audit one page and keep only the compact result. An error becomes a page error, so the other pages continue. */
async function auditPage(
  url: string,
  ctx: FetchContext,
  shared: SharedSite,
  prefetched?: PageResult | AuditError,
  onReport?: (report: GeoScoreReport) => void,
): Promise<PageResultCompact> {
  let report: GeoScoreReport;
  let llms: LlmsPage | undefined;
  try {
    report = await geoScorePage(url, ctx, { ...shared, onLlmsPage: (p) => (llms = p) }, prefetched);
    onReport?.(report);
  } catch (err) {
    const error: SitePageError =
      err instanceof OtherHostError
        ? { code: "OTHER_HOST", message: err.message, partial: false }
        : err instanceof AuditError
        ? { code: err.code, message: err.message, partial: false }
        : { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err), partial: false };
    return {
      page: { url, pageType: null, geo: null, seo: null, score: null, grade: null, geoConfidence: null, topFixes: [], error },
      failed: [],
      siteFixes: null,
    };
  }
  const e = report.pageError;
  const page: SitePage = {
    url,
    pageType: report.page.pageType,
    geo: report.breakdown?.geo ?? null,
    seo: report.breakdown?.seo ?? null,
    score: report.score,
    grade: report.grade,
    geoConfidence: report.geoConfidence,
    ...(report.whatIf
      ? { whatIf: { score: report.whatIf.score, grade: report.whatIf.grade, geo: report.whatIf.geo, seo: report.whatIf.seo } }
      : {}),
    topFixes: report.score === null
      ? []
      : report.fixes
          .filter((f) => !UNSCORED.has(f.id) && !isSiteCheck(f.id) && f.gain > 0)
          .slice(0, MAX_TOP_FIXES)
          .map((f) => ({ id: f.id, gain: f.gain })),
    error: e
      ? { code: e.code, message: e.message, ...(e.status !== undefined ? { status: e.status } : {}), partial: PARTIAL_CODES.has(e.code) }
      : null,
  };
  const failed =
    report.score === null
      ? []
      : report.fixes
          .filter((f) => !isSiteCheck(f.id))
          .map((f) => ({ id: f.id, category: f.category, gain: f.gain, message: f.message, fix: f.fix, ...(f.patch ? { patch: f.patch } : {}) }));
  const siteFixes = report.fixes
    .filter((f) => isSiteCheck(f.id))
    .map((f) => ({
      id: f.id,
      category: f.category,
      impact: f.impact,
      score: f.score,
      message: f.message,
      fix: f.fix,
      gain: f.gain,
      ...(f.patch ? { patch: f.patch } : {}),
    }));
  return { page, failed, siteFixes, ...(llms ? { llms } : {}) };
}

/**
 * The signature of a message: the message with `#` for each number, `"…"` for each quoted value and `<url>` for each URL.
 * Two messages with the same signature are one variant. Thus "The main content has 120 words." and
 * "The main content has 80 words." are one variant. "The thread has no byline." and "The article has no byline."
 * are two variants.
 */
export function messageSignature(message: string): string {
  return message
    .replace(/https?:\/\/[^\s"'<>)]+/g, "<url>")
    .replace(/"[^"]*"|\u201c[^\u201d]*\u201d/g, '"…"')
    .replace(/\d+(?:[.,]\d+)*/g, "#")
    .replace(/\s+/g, " ")
    .trim();
}

type FixResults = ReadonlyArray<Pick<PageResultCompact, "page" | "failed">>;

/**
 * All failed page-level checks of the scored pages, one entry for each check id, in the order of the first page.
 * The message and the fix text come from the largest variant. The patch comes from the first page with a patch.
 */
export function aggregateFixes(results: FixResults, scoredPages: number): RecurringFix[] {
  interface Entry {
    fix: RecurringFix;
    gainSum: number;
    variants: Map<string, FixVariant & { order: number }>;
  }
  const byId = new Map<string, Entry>();
  for (const r of results) {
    for (const f of r.failed) {
      let entry = byId.get(f.id);
      if (!entry) {
        entry = { fix: { id: f.id, category: f.category, pages: 0, share: 0, averageGain: 0, message: f.message, fix: f.fix, examples: [] }, gainSum: 0, variants: new Map() };
        byId.set(f.id, entry);
      }
      const e = entry.fix;
      e.pages++;
      entry.gainSum += f.gain;
      if (e.examples.length < MAX_EXAMPLES) e.examples.push(r.page.url);
      if (f.patch && !e.patch) {
        e.patch = f.patch;
        e.patchFrom = r.page.url;
      }
      const sig = messageSignature(f.message);
      let v = entry.variants.get(sig);
      if (!v) {
        v = { message: f.message, fix: f.fix, pages: 0, examples: [], order: entry.variants.size };
        entry.variants.set(sig, v);
      }
      v.pages++;
      if (v.examples.length < MAX_VARIANT_EXAMPLES) v.examples.push(r.page.url);
    }
  }
  const round1 = (n: number) => Math.round(n * 10) / 10;
  return [...byId.values()].map(({ fix, gainSum, variants }) => {
    const sorted = [...variants.values()].sort((a, b) => b.pages - a.pages || a.order - b.order).slice(0, MAX_VARIANTS);
    const top = sorted[0];
    return {
      ...fix,
      share: scoredPages ? Math.round((fix.pages / scoredPages) * 100) / 100 : 0,
      averageGain: round1(gainSum / fix.pages),
      siteGain: scoredPages ? round1(gainSum / scoredPages) : 0,
      ...(top ? { message: top.message, fix: top.fix } : {}),
      variants: sorted.map(({ order: _order, ...v }) => v),
    };
  });
}

/** The fixes of `aggregateFixes` that fail on two or more scored pages, highest pages × average gain first. */
function recurringOf(fixes: readonly RecurringFix[]): RecurringFix[] {
  return fixes
    .filter((e) => e.pages >= 2)
    .sort((a, b) => b.pages * b.averageGain - a.pages * a.averageGain || b.pages - a.pages || a.id.localeCompare(b.id));
}

/** The fixes of `aggregateFixes` that fail on one scored page only, highest gain first, at most `MAX_PAGE_FIXES`. */
function pageFixesOf(fixes: readonly RecurringFix[]): RecurringFix[] {
  return fixes
    .filter((e) => e.pages === 1)
    .sort((a, b) => b.averageGain - a.averageGain || a.id.localeCompare(b.id))
    .slice(0, MAX_PAGE_FIXES);
}

/**
 * The page-level fixes that fail on two or more scored pages. The function sorts the list by pages × average
 * gain, highest first. The message and the fix text come from the largest variant.
 */
export function recurringFixes(results: FixResults, scoredPages: number): RecurringFix[] {
  return recurringOf(aggregateFixes(results, scoredPages));
}

/** The page-level fixes that fail on one scored page only, highest gain first, at most 30. */
export function pageFixes(results: FixResults, scoredPages: number): RecurringFix[] {
  return pageFixesOf(aggregateFixes(results, scoredPages));
}

/**
 * Run `fn` on each item, with at most `limit` calls at the same time. The results keep the order of the items.
 * When `stop` returns true, the function starts no more items. The calls in progress continue. An item
 * that did not start has the result `undefined`.
 */
export async function pool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  stop: () => boolean = () => false,
): Promise<Array<R | undefined>> {
  const out = new Array<R | undefined>(items.length).fill(undefined);
  let next = 0;
  const worker = async () => {
    while (next < items.length && !stop()) {
      const i = next++;
      out[i] = await fn(items[i] as T, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
}

/** The Markdown report of a site audit for the text block. */
export function renderSiteMarkdown(r: GeoScoreSiteReport): string {
  const n = r.site.pagesAudited;
  const pagesWord = `${n} ${n === 1 ? "page" : "pages"}`;
  const avg = r.averages;
  const lines = [
    avg.geo === null ? `# Site GEO readiness: not scored (${pagesWord})` : `# Site GEO readiness: ${avg.geo}/100 (${pagesWord})`,
    "",
    `**Site:** ${r.site.origin}  `,
  ];
  if (avg.overall !== null) {
    const grades = (Object.entries(avg.grades) as Array<[Grade, number]>)
      .filter(([, c]) => c > 0)
      .map(([g, c]) => `${c} ${g}`)
      .join(", ");
    lines.push(`**Average overall:** ${avg.overall}/100 · **SEO:** ${scoreText(avg.seo)} · **Grades:** ${grades}  `);
    const geoLine = geoAverageLine(avg, n - r.site.pagesFailed);
    if (geoLine) lines.push(`${geoLine}  `);
  }
  if (r.whatIf && r.whatIf.overall !== null) {
    lines.push(`**What if you paste the patches:** ${avg.overall} → ${r.whatIf.overall} (${r.whatIf.grade}), GEO ${r.whatIf.geo ?? "n/a"}, SEO ${r.whatIf.seo ?? "n/a"}, over ${r.whatIf.pages} pages. Nothing on the site changed.  `);
  }
  if (r.site.pagesFailed) lines.push(`**Pages without a score:** ${r.site.pagesFailed} of ${n}  `);
  if (avg.lowConfidencePages) lines.push(`**Low-confidence GEO scores:** ${avg.lowConfidencePages} of ${n - r.site.pagesFailed} pages  `);
  lines.push("", `_${r.note}_`, "", "| URL | Type | GEO | SEO | Overall | Top fix |", "|---|---|---|---|---|---|");
  for (const p of r.pages) {
    if (p.score === null) {
      const why = p.error ? `${p.error.code}${p.error.status !== undefined ? ` ${p.error.status}` : ""}` : "not scored";
      lines.push(`| ${cell(p.url)} | ${p.pageType ?? "-"} | - | - | - | ${cell(why)} |`);
      continue;
    }
    const top = p.topFixes[0] ? `${p.topFixes[0].id} (+${p.topFixes[0].gain})` : "-";
    const low = p.geoConfidence === "low" ? " (low)" : "";
    lines.push(`| ${cell(p.url)} | ${p.pageType ?? "-"} | ${p.geo}${low} | ${p.seo ?? "n/a"} | ${p.score} (${p.grade}) | ${top} |`);
  }
  const scored = n - r.site.pagesFailed;
  if (r.recurringFixes.length) {
    lines.push("", "## Fixes on many pages", "", "The page report (`geo_score`) of each page has the patch with the values of that page.", "");
    for (const f of r.recurringFixes) {
      lines.push(`- **[${f.category.toUpperCase()} · ${f.pages} of ${scored} pages${gainText(f)}]** \`${f.id}\`: ${f.message}  `, `  → ${f.fix}`);
      lines.push(...variantLines(f), ...templatePatchLines(f));
    }
  }
  if (r.pageFixes?.length) {
    lines.push("", "## Fixes on one page", "");
    for (const f of r.pageFixes) {
      lines.push(`- **[${f.category.toUpperCase()} · ${cell(f.examples[0] ?? "")}${gainText(f)}]** \`${f.id}\`: ${f.message}  `, `  → ${f.fix}`);
      if (f.patch) lines.push(`  The page report (\`geo_score\`) of this page has a patch.`);
    }
  }
  if (r.siteFixes.length) {
    lines.push("", "## Site-wide fixes", "");
    for (const f of r.siteFixes) {
      lines.push(`- **[${f.category.toUpperCase()}]** ${f.message}  `, `  → ${f.fix}`);
      if (f.patch) lines.push(...patchLines(f.patch));
    }
  }
  lines.push(...analysisMarkdown(r), ...languageMarkdown(r));
  if (r.site.notes.length) {
    lines.push("", "## Notes", "", ...r.site.notes.map((note) => `- ${note}`));
  }
  return lines.join("\n");
}

/** The line about the pages of the GEO average, when the average leaves out pages or is an estimate. */
function geoAverageLine(avg: GeoScoreSiteReport["averages"], scored: number): string | null {
  if (avg.geo === null || avg.geoBasis === undefined) return null;
  if (avg.geoBasis === "all") return `**GEO:** ${avg.geo} (an estimate: all ${scored} pages have few content checks)`;
  const normal = scored - avg.lowConfidencePages;
  if (avg.lowConfidencePages === 0) return null;
  return `**GEO:** ${avg.geo} (from ${normal} ${normal === 1 ? "page" : "pages"} with enough checks; ${avg.geoAllPages ?? "-"} over all pages)`;
}

/** The gain of a fix: the site points, and the mean gain on the affected pages. Empty when the fix gives no points. */
function gainText(f: RecurringFix): string {
  if (f.averageGain <= 0) return "";
  const site = f.siteGain ?? Math.round(f.averageGain * f.share * 10) / 10;
  return ` · +${site} site points (avg +${f.averageGain} on the ${count(f.pages, "affected page")})`;
}

/** The variants of a fix as sub-items, when the fix has more than one message. */
function variantLines(f: RecurringFix): string[] {
  if (!f.variants || f.variants.length < 2) return [];
  return f.variants.map((v) => `  - ${count(v.pages, "page")}: ${cell(v.message)} (for example ${cell(v.examples[0] ?? "")})`);
}

/** The example patch of a fix that fails on many pages. */
function templatePatchLines(f: RecurringFix): string[] {
  if (!f.patch || !f.patchFrom) return [];
  return [`  Example patch from ${f.patchFrom}; adapt the values for each page.`, ...patchLines(f.patch)];
}

/** The Markdown sections of the languages and the root redirect. */
function languageMarkdown(r: GeoScoreSiteReport): string[] {
  const lines: string[] = [];
  if (r.locales && r.locales.length > 1) {
    lines.push("", "## Languages", "", `The audited pages by language folder: ${r.locales.map((l) => `${l.locale} (${l.pages})`).join(", ")}.`);
  }
  const root = r.rootRedirect;
  if (root && root.chain.length > 1) {
    lines.push("", "## Root redirect", "", root.chain.map((h) => `${cell(h.url)} (${h.status})`).join(" → "), "", `${root.verdict === "warn" ? "**Warning:** " : ""}${root.note}`);
  } else if (root?.verdict === "warn") {
    lines.push("", "## Root redirect", "", `**Warning:** ${root.note}`);
  }
  return lines;
}

/** The Markdown sections of the duplicate, link and hreflang analyses. Empty sections are not in the report. */
function analysisMarkdown(r: GeoScoreSiteReport): string[] {
  const lines: string[] = [];
  if (r.duplicates?.length) {
    lines.push("", "## Duplicate metadata", "", ...(r.duplicatesSummary ? [r.duplicatesSummary.text, ""] : []));
    for (const g of r.duplicates) {
      const info = g.level === "info" ? " (often intended)" : "";
      const more = g.count > g.pages.length ? `, and ${g.count - g.pages.length} more` : "";
      lines.push(`- **${fieldLabel(g.field)}**${info}, ${g.count} pages: "${cell(g.value)}"  `, `  ${g.pages.map(cell).join(", ")}${more}`);
    }
  }
  const l = r.links;
  if (l && l.pagesAnalyzed > 1) {
    lines.push(
      "",
      "## Internal links (in this sample)",
      "",
      `The audit read ${l.internalLinks} internal links on ${l.pagesAnalyzed} pages${l.navLinks ? ` (${l.navLinks} of them in the navigation, the header or the footer; the inlinks do not count them)` : ""}. The values apply only to the audited pages, not to the full site.`,
      "",
    );
    if (l.orphans.length) lines.push(`- **No inlinks from other audited pages:** ${l.orphans.map(cell).join(", ")}`);
    for (const t of l.brokenTargets) {
      lines.push(`- **Link to a failed page:** ${cell(t.to)} (${t.status ?? t.code}), from ${t.from.map(cell).join(", ")}`);
    }
    for (const t of l.redirectTargets) {
      lines.push(`- **Link to a redirect:** ${cell(t.to)} → ${cell(t.finalUrl)}, from ${t.from.map(cell).join(", ")}`);
    }
    if (l.genericAnchors.length) {
      lines.push(`- **Generic anchor texts:** ${l.genericAnchors.map((g) => `"${cell(g.text)}" (${g.count})`).join(", ")}`);
    }
    if (l.emptyAnchors.count) lines.push(`- **Links without an anchor text:** ${l.emptyAnchors.count}`);
  }
  const h = r.hreflang;
  if (h) {
    lines.push("", "## hreflang return links", "", `The audit checked ${h.pairsChecked} pairs of audited pages on ${h.pagesWithHreflang} pages with hreflang.`, "");
    for (const m of h.missingReturn) lines.push(`- **No return link:** ${cell(m.from)} lists ${cell(m.to)} (${cell(m.code)}), but that page does not list it back.`);
    for (const b of h.brokenTargets) lines.push(`- **Alternate to a failed page:** ${cell(b.from)} lists ${cell(b.to)} (${cell(b.code)}).`);
  }
  return lines;
}
