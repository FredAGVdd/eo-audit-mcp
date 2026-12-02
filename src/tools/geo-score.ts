import {
  AuditError,
  DEFAULT_MAX_BYTES,
  fetchPage,
  fetchText,
  normalizeUrl,
  type AuditErrorCode,
  type FetchContext,
  type FetchOptions,
  type FetchResult,
  type PageResult,
} from "../http.js";
import { simulateWhatIf, type WhatIfResult } from "../whatif/simulate.js";
import { ogImageCheckFor } from "../page/og-image.js";
import { cruxForPage, cwvCheck, type CruxResult } from "../perf/crux.js";
import type { CruxConfig } from "../perf/config.js";
import type { Doc } from "../html/dom.js";
import { loadHtml } from "../html/parse.js";
import {
  accessOf,
  geoSubScore,
  grade,
  overallOf,
  rankFixes,
  scoredContentChecks,
  scoreText,
  seoSubScore,
  geoConfidence,
  type Access,
  type Confidence,
  type Fix,
  type Grade,
} from "../scoring.js";
import { UNSCORED } from "../checks.js";
import { buildPatches, type PatchInput } from "../patches/index.js";
import { llmsPageFacts, type LlmsPage } from "../patches/llms.js";
import type { Patch } from "../patches/types.js";
import { byPriority, check, type Check } from "../types.js";
import { analyzeAiCrawlers, fetchRobotsTxt, type AiCrawlersReport, type RobotsResponse } from "./check-ai-crawlers.js";
import { PROBE_USER_AGENTS, buildBotProbe, fetchAsBot, withControls, type BotProbe, type ProbeOptions } from "../crawlers/firewall.js";
import { discoverLlmsLinks, validateLlmsLinks, type LlmsLinksReport } from "./check-llms-links.js";
import { LLMS_FETCH, analyzeLlmsTxt } from "./check-llms-txt.js";
import { analyzeMetaOg } from "./check-meta-og.js";
import { analyzeStructuredData } from "./check-structured-data.js";
import { analyzePage, type PageReport } from "./check-page.js";

/** How to read the numbers. Part of every report, so an agent does not present the score as more than it is. */
export const SCORE_NOTE =
  "A heuristic score. Access checks (search and AI crawlers in robots.txt, Content-Signal, snippet controls, rendering, indexing) are prerequisites: the worst one multiplies the GEO score. The firewall probe and llms.txt checks are reported but not scored. The score is a checklist of basics. In a first test, the score did not predict which pages an AI engine cites. Reachability and enough content did.";

/** The metadata values of a page. Each value is `null` when the page does not have it. */
export interface PageMeta {
  description: string | null;
  canonical: string | null;
  ogTitle: string | null;
  ogDescription: string | null;
  ogImage: string | null;
  twitterImage: string | null;
  twitterCard: string | null;
  siteName: string | null;
}

export interface GeoScoreReport {
  url: string;
  finalUrl: string;
  /** The mean of the GEO and SEO sub-scores, 0–100. `null` for a partial report (see `pageError`). */
  score: number | null;
  grade: Grade | null;
  /**
   * `geo`: content checks × access credit. `seo`: weighted SEO checks, or null ("n/a") when no SEO check applies.
   * `null` for a partial report.
   */
  breakdown: { seo: number | null; geo: number } | null;
  /** Access prerequisites for AI answers (see ACCESS_GATES). Present also in a partial report. */
  access: Access;
  /** The scored content checks behind the GEO score. */
  geoBasis: string[];
  /** "low" when only low-impact content checks (length and layout) apply. `null` in a partial report. */
  geoConfidence: Confidence | null;
  /** "browser": the page refused the tool's own user agent, so the server fetched it with a browser user agent. */
  fetchedAs: "default" | "browser";
  note: string;
  summary: { passed: number; failed: number; checks: number };
  fixes: Fix[];
  /** Short page facts, so the agent does not need a second call. */
  page: {
    title: string | null;
    wordCount: number;
    schemaTypes: string[];
    llmsTxt: boolean;
    answerBotsBlocked: string[];
    /** The crawlers that robots.txt blocks for this page, by purpose. `null` when robots.txt was refused or unreachable. */
    botsBlocked: { search: string[]; answer: string[]; user: string[]; training: string[] } | null;
    firewallBlocked: string[];
    /**
     * The outcome of the firewall probe for each probed crawler, with the assessment of the control
     * requests when they ran. Empty when the probe did not run (for example on the other pages of a site audit).
     */
    firewall: Array<{ token: string; outcome: "ok" | "blocked" | "unknown"; assessment?: string }>;
    /**
     * The metadata of the page, for the duplicate check of the site audit and the share previews of
     * the HTML report. `null` in a partial report.
     */
    meta: PageMeta | null;
    clientRendered: boolean;
    /** The page type: evidence, date and byline checks apply to articles only. `null` in a partial report. */
    pageType: PageReport["pageType"] | null;
    /** The signal that set the page type, in one sentence. `null` in a partial report. */
    pageTypeReason: string | null;
  };
  /**
   * Set when the server got the site but could not analyze the page itself (HTTP 4xx/5xx, not HTML,
   * too large). The report then has only the site-level checks and a failed `page.reachable` check.
   */
  pageError: { code: AuditErrorCode | "INTERSTITIAL" | "INTERNAL_SEARCH"; message: string; status?: number; contentType?: string } | null;
  /** llms.txt v2 links that the page advertises, validated. `null` when the page advertises none. */
  llmsLinks: Pick<LlmsLinksReport, "markdownAlternate" | "describedBy"> | null;
  /** The Core Web Vitals of real Chrome users (CrUX). Present only when a CrUX API key is configured. */
  webVitals?: CruxResult;
  /** The projected score with the patches of the report pasted into a copy of the page. Present only when asked for. */
  whatIf?: WhatIfResult;
  checks: Check[];
}

/** Page errors after which the site-level checks still make sense. Other errors stop the audit. */
const DEGRADABLE: ReadonlySet<AuditErrorCode> = new Set(["HTTP_ERROR", "NOT_HTML", "TOO_LARGE"]);

export interface GeoScoreOptions {
  /** The CrUX API key. When it is set, the report has the `perf.cwv` check and `webVitals`. */
  crux?: CruxConfig;
  /** The time of the audit in ms, for the freshness check. A replay of a recorded run sets it. Default: now. */
  now?: number;
  /** True: add `whatIf`, the projected score with the patches of the report pasted into a copy of the page. */
  whatIf?: boolean;
}

export async function geoScore(
  url: string,
  ctx: FetchContext = {},
  probeOptions: ProbeOptions = {},
  opts: GeoScoreOptions = {},
): Promise<GeoScoreReport> {
  let webVitals: CruxResult | undefined;
  const report = await geoScorePage(url, ctx, {
    sideFiles: (origin) => fetchSideFiles(origin, ctx),
    probe: true,
    probeOptions,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(opts.whatIf ? { whatIf: true } : {}),
    extraChecks: async (doc, finalUrl) => {
      const [og, cwv] = await Promise.all([
        ogImageCheckFor(doc, finalUrl, ctx),
        // A short time limit for each CrUX request, so that geo_score waits a maximum of about 10 s (page, then origin).
        opts.crux ? cruxForPage(opts.crux, finalUrl, { timeoutMs: 5_000, ...(ctx.signal ? { signal: ctx.signal } : {}) }) : Promise.resolve(undefined),
      ]);
      webVitals = cwv;
      const cwvResult = cwv ? cwvCheck(cwv) : null;
      return [...(og ? [og] : []), ...(cwvResult ? [cwvResult] : [])];
    },
  });
  return webVitals ? { ...report, webVitals } : report;
}

/** The site-level inputs of a page audit. A site audit gives the same object to each page. */
export interface SharedSite {
  /** Gets llms.txt, llms-full.txt and robots.txt of an origin. A site audit caches the result for each origin. */
  sideFiles: (origin: string) => Promise<SideFiles>;
  /** True: send the firewall probe (requests with AI crawler user agents) for this page. */
  probe: boolean;
  /** The options of the firewall probe, for example the control requests. */
  probeOptions?: ProbeOptions;
  /** Gets the llms.txt facts of the page. The report calls it only for a page with a full analysis. */
  onLlmsPage?: (page: LlmsPage) => void;
  /**
   * Gets the parsed page and its final URL, when the page is HTML. The site audit uses it for the
   * internal links and the hreflang links of each page.
   */
  onPageDoc?: (doc: Doc, finalUrl: string, linkHeader: string | null) => void;
  /**
   * Makes more checks for a page that has a full analysis, for example the og:image check, which
   * needs a request. The checks go into the report as page checks.
   */
  extraChecks?: (doc: Doc, finalUrl: string) => Promise<Check[]>;
  /** The time of the audit in ms, for the freshness check. Default: now. */
  now?: number;
  /** True: also score a copy of the page with the patches of the report pasted in (see `whatIf` in the report). */
  whatIf?: boolean;
}

/** Get llms.txt, llms-full.txt and robots.txt of an origin at the same time. */
export async function fetchSideFiles(origin: string, ctx: FetchContext): Promise<SideFiles> {
  const [llms, llmsFull, robots] = await Promise.all([
    fetchSide(`${origin}/llms.txt`, { ...LLMS_FETCH, ...ctx }),
    fetchSide(`${origin}/llms-full.txt`, { ...LLMS_FETCH, ...ctx }),
    fetchRobotsTxt(origin, ctx),
  ]);
  return { llms, llmsFull, robots };
}

/**
 * Audit one page. `geoScore` and the site audit use this function. The site audit gets the side
 * files one time for each origin, and sends the firewall probe for the start page only.
 * `prefetched` is the response of `fetchPageOrError` for `url`, when the caller has it already.
 */
export async function geoScorePage(
  url: string,
  ctx: FetchContext,
  shared: SharedSite,
  prefetched?: PageResult | AuditError,
): Promise<GeoScoreReport> {
  const target = normalizeUrl(url);

  // One page fetch for all HTML analyzers. The side files and the bot user-agent requests run at
  // the same time; the normal page response is also the baseline for the firewall probe.
  const [pageRes, early, botResponses] = await Promise.all([
    prefetched ?? fetchPageOrError(target.href, ctx),
    shared.sideFiles(target.origin),
    shared.probe ? Promise.all(PROBE_USER_AGENTS.map((b) => fetchAsBot(target.href, b.userAgent, ctx))) : null,
  ]);
  // After a redirect to another origin (apex → www, http → https), the side files live on that origin.
  const finalOrigin = new URL(pageUrlOf(pageRes, target.href)).origin;
  const side = finalOrigin === target.origin ? early : await shared.sideFiles(finalOrigin);
  const probe = botResponses
    ? await withControls(buildBotProbe(target.href, pageRes, botResponses), pageRes, botResponses, target.href, ctx, shared.probeOptions ?? {})
    : undefined;

  let doc: Doc | undefined;
  let page: PageReport | undefined;
  let llmsLinks: LlmsLinksReport | undefined;
  if (!(pageRes instanceof AuditError)) {
    doc = loadHtml(pageRes.body);
    page = analyzePage(pageRes, doc, shared.now ?? Date.now());
    shared.onPageDoc?.(doc, pageRes.finalUrl, pageRes.linkHeader);
    const links = discoverLlmsLinks(doc, pageRes.finalUrl, pageRes.linkHeader);
    if (links.markdownAlternate || links.describedBy) {
      llmsLinks = await validateLlmsLinks(links, { pageWordCount: page.wordCount }, ctx);
    }
  }
  const extra = doc && page && !page.interstitial && !page.internalSearch && shared.extraChecks
    ? await shared.extraChecks(doc, pageUrlOf(pageRes, target.href)).catch(() => [])
    : [];
  const report = buildReport(pageRes, side, {
    requestedUrl: target.href,
    doc,
    page,
    ...(shared.now !== undefined ? { now: shared.now } : {}),
    llmsLinks,
    ...(extra.length > 0 ? { extraChecks: extra } : {}),
    ...(probe ? { probe } : {}),
    ...(shared.onLlmsPage ? { onLlmsPage: shared.onLlmsPage } : {}),
  });
  if (!shared.whatIf || pageRes instanceof AuditError) return report;
  // The what-if copy is scored with the same options, without the parsed page (the HTML changed) and without hooks.
  const whatIf = simulateWhatIf({
    report,
    pageRes,
    side,
    now: shared.now ?? Date.now(),
    rebuild: (pr, sd, o) =>
      buildReport(pr, sd, { requestedUrl: target.href, ...(llmsLinks ? { llmsLinks } : {}), ...(probe ? { probe } : {}), ...o }),
  });
  return whatIf ? { ...report, whatIf } : report;
}

/**
 * Get the page. A page can be reachable but unusable for the analyzers (4xx/5xx, not HTML, too
 * large). Then the function returns the AuditError as a value, and the site-level checks still run.
 * Other errors (invalid URL, timeout, network, blocked address) stop the audit.
 */
export async function fetchPageOrError(url: string, ctx: FetchContext): Promise<PageResult | AuditError> {
  try {
    return await fetchPage(url, ctx);
  } catch (err) {
    if (err instanceof AuditError && DEGRADABLE.has(err.code)) return err;
    throw err;
  }
}

function pageUrlOf(page: FetchResult | AuditError, requested: string): string {
  if (!(page instanceof AuditError)) return page.finalUrl;
  return page.details.url || requested;
}

function fetchSide(url: string, opts: FetchOptions): Promise<FetchResult | AuditError> {
  return fetchText(url, opts).catch((e: unknown) => {
    if (e instanceof AuditError) return e;
    throw e;
  });
}

export interface SideFiles {
  llms: FetchResult | AuditError;
  llmsFull: FetchResult | AuditError;
  robots: RobotsResponse | AuditError;
}

export interface BuildOptions {
  /** The URL that the caller asked for. Used when the page itself failed. */
  requestedUrl?: string;
  /** The parsed page, if the caller has it already. */
  doc?: Doc;
  /** The page analysis, if the caller has it already. It must come from `doc`. */
  page?: PageReport;
  /** The llms.txt v2 link validation, if the page advertises links. */
  llmsLinks?: LlmsLinksReport;
  /** The firewall probe (requests with AI crawler user agents). */
  probe?: BotProbe;
  /** The current time in ms, for the freshness check. Default: Date.now(). */
  now?: number;
  /** Gets the llms.txt facts of the page. The report calls it only for a page with a full analysis. */
  onLlmsPage?: (page: LlmsPage) => void;
  /** More page checks, for example the og:image check (see `SharedSite.extraChecks`). */
  extraChecks?: Check[];
}

export function buildReport(pageRes: PageResult | AuditError, side: SideFiles, opts: BuildOptions = {}): GeoScoreReport {
  const requestedUrl = opts.requestedUrl ?? (pageRes instanceof AuditError ? "" : pageRes.url);
  const pageUrl = pageUrlOf(pageRes, requestedUrl);
  const llms = analyzeLlmsTxt(new URL(pageUrl).origin, side.llms, side.llmsFull);
  const crawlers = analyzeAiCrawlers(pageUrl, side.robots, opts.probe);
  const firewallBlocked = opts.probe?.bots.filter((b) => b.outcome === "blocked").map((b) => b.token) ?? [];
  const firewall =
    opts.probe?.bots.map((b) => ({ token: b.token, outcome: b.outcome, ...(b.assessment ? { assessment: b.assessment } : {}) })) ?? [];

  let pageChecks: Check[];
  let facts: GeoScoreReport["page"];
  let pageError: GeoScoreReport["pageError"] = null;
  let paywalled = false;
  let analyses: PatchInput["page"];
  if (pageRes instanceof AuditError) {
    pageError = pageErrorOf(pageRes);
    pageChecks = [unreachableCheck(pageError)];
    facts = {
      title: null,
      wordCount: 0,
      schemaTypes: [],
      llmsTxt: llms.llmsTxt.present,
      answerBotsBlocked: answerBlocked(crawlers),
      botsBlocked: crawlers.robotsTxt === "found" || crawlers.robotsTxt === "none" ? crawlers.blocked : null,
      firewallBlocked,
      firewall,
      meta: null,
      clientRendered: false,
      pageType: null,
      pageTypeReason: null,
    };
  } else {
    const $ = opts.doc ?? loadHtml(pageRes.body);
    const page = opts.page ?? analyzePage(pageRes, $, opts.now ?? Date.now());
    paywalled = page.paywall !== null;
    let schemaTypes: string[] = [];
    // A bot challenge or a consent page is not the real page. Its checks would describe the wrong
    // page, so the report is partial, as for an HTTP error. The other analyzers do not run.
    if (page.interstitial) {
      pageError = { code: "INTERSTITIAL", message: interstitialMessage(page.interstitial) };
      pageChecks = [interstitialCheck(pageError.message)];
    } else if (page.internalSearch) {
      // Sites keep internal search results out of the index on purpose (noindex, and often a
      // robots.txt block). A GEO score for such a page has no meaning.
      pageError = {
        code: "INTERNAL_SEARCH",
        message: "The page is an internal search result page with a noindex directive. Engines are not meant to index it, so the page has no score.",
      };
      pageChecks = [];
    } else {
      const metaOg = analyzeMetaOg($, pageRes.finalUrl);
      const schema = analyzeStructuredData($, pageRes.finalUrl, opts.now ?? Date.now(), page.pageType);
      pageChecks = [...page.checks, ...metaOg.checks, ...schema.checks, ...(opts.extraChecks ?? [])];
      schemaTypes = schema.typesFound;
      analyses = { page, metaOg, structured: schema };
    }
    facts = {
      title: page.title,
      wordCount: page.wordCount,
      schemaTypes,
      llmsTxt: llms.llmsTxt.present,
      answerBotsBlocked: answerBlocked(crawlers),
      botsBlocked: crawlers.robotsTxt === "found" || crawlers.robotsTxt === "none" ? crawlers.blocked : null,
      firewallBlocked,
      firewall,
      meta: analyses
        ? {
            description: analyses.metaOg.description.value,
            canonical: page.canonical,
            ogTitle: analyses.metaOg.openGraph["og:title"] ?? null,
            ogDescription: analyses.metaOg.openGraph["og:description"] ?? null,
            ogImage: analyses.metaOg.openGraph["og:image"] ?? null,
            twitterImage: analyses.metaOg.twitterEffective.image ?? null,
            twitterCard: analyses.metaOg.twitterEffective.card ?? null,
            siteName: analyses.metaOg.openGraph["og:site_name"] ?? null,
          }
        : null,
      clientRendered: page.rendering.clientRendered,
      pageType: page.pageType,
      pageTypeReason: page.pageTypeReason,
    };
  }

  const checks = [...pageChecks, ...(opts.llmsLinks?.checks ?? []), ...llms.checks, ...crawlers.checks];
  const access = accessOf(checks);
  const geo = geoSubScore(checks, access);
  const seo = seoSubScore(checks);
  const score = overallOf(checks);
  // A partial report has no page score, so the repair of the page itself comes first.
  const ranked = pageError ? withoutGains(rankFixes(checks)) : rankFixes(checks);
  const llmsPage = analyses ? llmsPageFacts(analyses.page, analyses.metaOg) : undefined;
  if (llmsPage) opts.onLlmsPage?.(llmsPage);
  const patches = buildPatches({
    crawlers,
    robotsBody: side.robots instanceof AuditError ? null : side.robots.body,
    origin: new URL(pageUrl).origin,
    page: analyses,
    ...(llmsPage ? { llms: { report: llms, page: llmsPage } } : {}),
  });
  const fixes = ranked.map((f) => {
    const patch = patches[f.id];
    return patch ? { ...f, patch } : f;
  });
  const passed = checks.filter((c) => c.score >= 1).length;
  const geoBasis = scoredContentChecks(checks).map((c) => c.id);

  return {
    url: pageRes instanceof AuditError ? requestedUrl : pageRes.url,
    finalUrl: pageUrl,
    score: pageError ? null : score,
    grade: pageError ? null : grade(score),
    breakdown: pageError ? null : { seo, geo },
    access,
    geoBasis,
    geoConfidence: pageError ? null : geoConfidence(checks),
    fetchedAs: pageRes instanceof AuditError ? "default" : (pageRes.fetchedAs ?? "default"),
    note: noteFor(facts.pageType, geoBasis, pageError === null, paywalled),
    summary: { passed, failed: checks.length - passed, checks: checks.length },
    fixes,
    page: facts,
    pageError,
    llmsLinks: opts.llmsLinks
      ? { markdownAlternate: opts.llmsLinks.markdownAlternate, describedBy: opts.llmsLinks.describedBy }
      : null,
    checks,
  };
}

const EVIDENCE_CHECKS = ["content.citations", "content.statistics", "content.quotations"];

/** The page types that get the date check but not the evidence checks. */
const DATED_TYPES: ReadonlySet<string> = new Set(["discussion", "recipe", "changelog"]);

/**
 * The score note, plus one sentence when the evidence checks did not run. Then the GEO score covers
 * access, depth and structure only, and a high score means less than on an article with evidence.
 */
function noteFor(type: GeoScoreReport["page"]["pageType"], geoBasis: string[], scored: boolean, paywalled: boolean): string {
  if (!scored || !type || geoBasis.some((id) => EVIDENCE_CHECKS.includes(id))) return SCORE_NOTE;
  const why = paywalled
    ? "The article text is behind a paywall, so the evidence checks do not apply"
    : type === "article"
      ? "The article is too short for the evidence checks"
      : DATED_TYPES.has(type)
        ? `The page type is ${type}, and the evidence checks apply to articles only`
        : `The page type is ${type}, and the evidence, date and byline checks apply to articles only`;
  return `${SCORE_NOTE} ${why}.`;
}

function interstitialMessage(i: NonNullable<PageReport["interstitial"]>): string {
  const what = i.kind === "consent" ? "a consent page" : "a bot challenge";
  return `The server sent ${what} in place of the page. ${i.reason}`;
}

/** The page check of a partial report after an interstitial. */
function interstitialCheck(message: string): Check {
  return check(
    "page.reachable",
    false,
    `The page analysis did not run: ${message}`,
    "Check what Googlebot gets with URL Inspection in Google Search Console. If the crawlers get the real page, the interstitial applies to this tool only. Then run the audit from a network or a session that gets the real page.",
  );
}

/** The crawlers in the answer score (Googlebot and Bingbot included) that robots.txt blocks. */
function answerBlocked(report: AiCrawlersReport): string[] {
  return report.crawlers.filter((c) => c.weight > 0 && c.allowed === false).map((c) => c.token);
}

/**
 * A partial report has no score, so a gain in points has no meaning. The repair of the page comes
 * first, then the other fixes in impact order.
 */
function withoutGains(fixes: Fix[]): Fix[] {
  const ordered = [...fixes].sort(byPriority);
  const first = ordered.filter((f) => f.id === "page.reachable");
  return [...first, ...ordered.filter((f) => f.id !== "page.reachable")].map(({ together: _, ...f }, i) => ({
    ...f,
    gain: 0,
    rank: i + 1,
  }));
}

function pageErrorOf(err: AuditError): NonNullable<GeoScoreReport["pageError"]> {
  const { status, contentType } = err.details;
  return {
    code: err.code,
    message: err.message,
    ...(status !== undefined ? { status } : {}),
    ...(contentType !== undefined ? { contentType } : {}),
  };
}

const MAX_MB = Math.round(DEFAULT_MAX_BYTES / (1024 * 1024));

/** A reachable page that the analyzers cannot use. High impact: engines cannot index or cite it. */
function unreachableCheck(e: NonNullable<GeoScoreReport["pageError"]>): Check {
  // A 401 or 403 after the browser retry is often bot protection. Verified search crawlers can still
  // get the page, so "return HTTP 200" is not the correct instruction. The fix tells the user to
  // check what the crawlers get, and to run the audit from a permitted network.
  if (e.code === "HTTP_ERROR" && (e.status === 401 || e.status === 403)) {
    return check(
      "page.reachable",
      false,
      `The page analysis did not run: ${e.message} The site refused this tool, also with a browser user agent. Bot protection can refuse the tool but let verified search crawlers through.`,
      "Check what Googlebot gets with URL Inspection in Google Search Console. Check what Bingbot gets with URL Inspection in Bing Webmaster Tools. If the crawlers get HTTP 200, the block applies to this tool only. Then run the audit from a network that the site permits.",
    );
  }
  const fix =
    e.code === "HTTP_ERROR"
      ? e.status === 404 || e.status === 410
        ? `If the page must exist, make the URL return HTTP 200. If you removed it on purpose, redirect it (301) to the closest page, or keep HTTP ${e.status} and remove the links to it.`
        : `Make the URL return HTTP 200. Engines do not index or cite a page that returns HTTP ${e.status ?? "4xx/5xx"}.`
      : e.code === "NOT_HTML"
        ? "Audit an HTML page. Other content types do not have the meta tags, headings and structured data that this audit checks."
        : `Make the HTML smaller than ${MAX_MB} MB. Crawlers stop at a size limit and do not see the rest of the page.`;
  return check("page.reachable", false, `The page analysis did not run: ${e.message}`, fix);
}

/** The Markdown report for the text block. It leads with the GEO sub-score, the reason for the tool. */
export function renderMarkdown(r: GeoScoreReport): string {
  const lines = r.breakdown
    ? [
        `# GEO readiness: ${r.breakdown.geo}/100${r.geoConfidence === "low" ? " (low confidence)" : ""}`,
        "",
        `**URL:** ${r.finalUrl}  `,
        `**Overall:** ${r.score}/100 (${r.grade}) · **SEO:** ${scoreText(r.breakdown.seo)} · ${r.summary.passed}/${r.summary.checks} checks passed`,
      ]
    : ["# GEO readiness: not scored", "", `**URL:** ${r.finalUrl}  `, `${r.summary.passed}/${r.summary.checks} site-level checks passed`];
  if (r.whatIf && r.whatIf.score !== null) {
    const w = r.whatIf;
    lines.push(
      `**What if you paste the patches:** ${r.score} (${r.grade}) → ${w.score} (${w.grade}), GEO ${w.geo}, SEO ${w.seo}. ${w.applied.length} ${w.applied.length === 1 ? "patch" : "patches"}, ${w.placeholders} TODO ${w.placeholders === 1 ? "value" : "values"} for you to fill. Nothing on the site changed.`,
    );
  }
  lines.push("", `_${r.note}_`, "");
  if (r.access.credit < 1) {
    const factor = r.access.credit.toFixed(2).replace(/\.?0+$/, "");
    const effect = r.breakdown ? ` The GEO score is multiplied by ${factor}.` : "";
    lines.push(`> **AI access is limited** (${r.access.blockers.join(", ")}).${effect}`, "");
  }
  if (r.breakdown && r.geoConfidence === "low") {
    lines.push(
      "> **Low confidence:** for this page, the GEO score checks only access and the layout of the page. It does not check facts, sources or freshness.",
      "",
    );
  }
  if (r.fetchedAs === "browser") {
    lines.push("> The page refused the tool's user agent. The server fetched it again with a browser user agent.", "");
  }
  if (r.pageError) {
    const why =
      r.pageError.code === "INTERSTITIAL" || r.pageError.code === "INTERNAL_SEARCH"
        ? r.pageError.message
        : `The server did not analyze the page (${r.pageError.code}).`;
    const tail = r.pageError.code === "INTERNAL_SEARCH" ? "Only the site-level checks (AI crawlers, llms.txt) ran." : "Only the site-level checks (AI crawlers, llms.txt) ran, so the page has no score.";
    lines.push(`> **Partial report.** ${why} ${tail}`, "");
  }
  // With a score, a fix that recovers no points goes to a separate section, after the fixes that do.
  const scored = r.fixes.filter((f) => !UNSCORED.has(f.id) && (f.gain > 0 || !r.breakdown));
  const minor = r.breakdown ? r.fixes.filter((f) => !UNSCORED.has(f.id) && f.gain <= 0) : [];
  const reported = r.fixes.filter((f) => UNSCORED.has(f.id));
  if (r.fixes.length === 0) lines.push("No issues found.");
  if (scored.length) {
    lines.push(r.breakdown ? "## Prioritized fixes (by points recovered)" : "## Fixes", "");
    for (const f of scored) {
      // The label shows the points, not the impact level. A low-impact check can recover many
      // points on a page with few other checks, and a label such as "LOW (+46)" confuses the reader.
      const together = f.together ? `, together with ${f.together.join(", ")}` : "";
      const gain = f.gain > 0 ? ` · +${f.gain} ${f.gain === 1 ? "point" : "points"}${together}` : "";
      lines.push(`${f.rank}. **[${f.category.toUpperCase()}${gain}]** ${f.message}  `, `   → ${f.fix}`);
      if (f.patch) lines.push(...patchLines(f.patch));
    }
  }
  if (minor.length) {
    lines.push("", "## Also worth fixing (less than 1 point)", "");
    // Say why the points are 0, so an agent does not drop these fixes.
    if (r.access.credit === 0) {
      lines.push("The access credit is 0, so a GEO fix adds no points until the access problems above are repaired.", "");
    } else {
      lines.push("These checks have a low weight, or the page has many other checks. They still affect how engines read the page.", "");
    }
    for (const f of minor) {
      lines.push(`- **[${f.category.toUpperCase()}]** ${f.message}  `, `  → ${f.fix}`);
      if (f.patch) lines.push(...patchLines(f.patch));
    }
  }
  if (reported.length) {
    lines.push("", "## Reported, not scored", "");
    for (const f of reported) {
      lines.push(`- ${f.message}  `, `  → ${f.fix}`);
      if (f.patch) lines.push(...patchLines(f.patch));
    }
  }
  return lines.join("\n");
}

/** The code-block language for each patch kind. */
const PATCH_LANGUAGE: Record<Patch["kind"], string> = { "robots.txt": "text", "html-head": "html", "json-ld": "html", "llms.txt": "markdown" };

/**
 * A patch as an indented Markdown code block under its fix. The fence is longer than any run of
 * backticks in the content, so the content cannot close the block.
 */
export function patchLines(patch: Patch): string[] {
  let longest = 0;
  let run = 0;
  for (const ch of patch.content) {
    run = ch === "`" ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  const fence = "`".repeat(Math.max(3, longest + 1));
  const todo = patch.placeholders.length ? ` Replace the ${patch.placeholders.length} TODO value(s) first.` : "";
  return [
    "",
    `   ${patch.apply}${todo}`,
    "",
    `   ${fence}${PATCH_LANGUAGE[patch.kind]}`,
    ...patch.content.trimEnd().split("\n").map((l) => (l ? `   ${l}` : "")),
    `   ${fence}`,
    "",
  ];
}
