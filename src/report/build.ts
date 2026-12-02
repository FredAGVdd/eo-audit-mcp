/**
 * Make the view model of the HTML report from a page audit or a site audit.
 * The renderer (`report/html.ts`) uses only the view model.
 */

import { ACCESS_GATES, CHECKS, UNSCORED, type CheckId } from "../checks.js";
import { ANSWER_CRAWLERS, BOTS } from "../crawlers/bots.js";
import { PROBE_USER_AGENTS } from "../crawlers/firewall.js";
import type { Patch } from "../patches/types.js";
import { grade as gradeOf } from "../scoring.js";
import type { GeoScoreReport } from "../tools/geo-score.js";
import type { GeoScoreSiteReport, RecurringFix } from "../tools/geo-score-site.js";
import { REFUSED_SCORE } from "../tools/check-ai-crawlers.js";
import type { VerifyReport } from "../tools/verify-crawler-access.js";
import type { Check, Impact } from "../types.js";
import { VERSION } from "../version.js";
import {
  GATE_LABELS,
  checkTitle,
  type CrawlerCell,
  type GateStatus,
  type ReportCrawler,
  type ReportFix,
  type ReportGate,
  type ReportModel,
  type ReportPage,
  type ReportPatch,
  type ReportLinks,
  type ReportShare,
  type ReportWebVitals,
} from "./model.js";
import { formatValue, type CruxResult } from "../perf/crux.js";

export interface BuildReportOptions {
  /** The time of the report. Default: now. */
  generatedAt?: Date;
  /** The result of verify_crawler_access, when it ran. */
  verify?: VerifyReport;
}

/** The text that explains the score. The report shows it in the About section. */
export const METHODOLOGY: readonly string[] = [
  "The overall score is the mean of two sub-scores. The SEO score measures the classic search basics: title, description, canonical, Open Graph and structured data.",
  "The GEO score measures how easily an AI answer engine can get, read and quote the page. Access problems multiply the GEO score: when a crawler cannot get the page, the content does not matter.",
  "Each fix shows the points that the overall score gains when you repair it. Points are an estimate, because some fixes depend on each other.",
  "The score is a heuristic. It is not a measurement of how often AI engines cite the page.",
  "The firewall test only copies the user agent of each crawler. Real crawlers are often identified by their IP address, so the report shows that test but does not score it.",
];

const MAX_EXAMPLES = 5;
const MAX_PAGE_FIXES = 8;

/**
 * Make a page report smaller for the site model. Keep the access gates, the crawler checks, the fixes
 * and the page facts. A site audit of many pages then uses less memory.
 */
export function compactPageReport(r: GeoScoreReport): GeoScoreReport {
  return { ...r, checks: r.checks.filter((c) => ACCESS_GATES.has(c.id) || c.id.startsWith("crawlers.") || c.id === "og.image.valid") };
}

/** The view model of a page report. */
export function buildPageModel(report: GeoScoreReport, opts: BuildReportOptions = {}): ReportModel {
  const url = report.finalUrl || report.url;
  const fixes = report.fixes.map((f) => fixOf(`page:${f.id}`, f.id, f.category, f.impact, f.gain, "page", f.message, f.fix, f.patch, f.together));
  const overall = report.score;
  return {
    kind: "page",
    host: hostOf(url),
    url,
    generatedAt: (opts.generatedAt ?? new Date()).toISOString(),
    toolVersion: VERSION,
    scores: {
      overall,
      geo: report.breakdown?.geo ?? null,
      seo: report.breakdown?.seo ?? null,
      grade: report.grade,
      lowConfidence: report.geoConfidence === "low",
    },
    stats: {
      pagesAudited: 1,
      pagesFailed: report.pageError ? 1 : 0,
      fixes: fixes.filter((f) => !f.unscored && f.gain >= 1).length,
      potentialScore: potential(overall, fixes),
    },
    gates: gatesOf(report.checks),
    fixes,
    pages: [],
    crawlers: crawlersOf(report, opts.verify),
    pageType: { type: report.page.pageType ?? "unknown", reason: report.page.pageTypeReason },
    share: shareOf(report) ? [shareOf(report) as ReportShare] : [],
    ...(report.webVitals ? webVitalsOf(report.webVitals) : {}),
    ...(report.whatIf
      ? {
          whatIf: {
            score: report.whatIf.score,
            grade: report.whatIf.grade,
            geo: report.whatIf.geo,
            seo: report.whatIf.seo,
            applied: report.whatIf.applied.map(checkTitle),
            placeholders: report.whatIf.placeholders,
            stillOpen: report.whatIf.stillOpen.slice(0, 6).map((f) => ({ title: checkTitle(f.id), gain: f.gain })),
            note: report.whatIf.note,
          },
        }
      : {}),
    notes: [
      ...(report.pageError ? [`The page has no score: ${report.pageError.message}`] : []),
      ...(report.fetchedAs === "browser" ? ["The page refused the user agent of the tool, so the tool used a browser user agent."] : []),
      ...verifyNotes(opts.verify),
      ...(report.note ? [report.note] : []),
    ],
    methodology: [...METHODOLOGY],
  };
}

/**
 * The view model of a site report. `pageReports` holds the full report of each page that the audit
 * finished, by page index (0 = start page), from `SiteOptions.onPageReport`.
 */
export function buildSiteModel(
  site: GeoScoreSiteReport,
  pageReports: ReadonlyMap<number, GeoScoreReport>,
  opts: BuildReportOptions = {},
): ReportModel {
  const startReport = pageReports.get(0) ?? [...pageReports.values()][0];
  const reportsByUrl = new Map<string, GeoScoreReport>();
  for (const r of pageReports.values()) {
    reportsByUrl.set(r.url, r);
    reportsByUrl.set(r.finalUrl, r);
  }

  const siteFixes = site.siteFixes.map((f) =>
    fixOf(`site:${f.id}`, f.id, f.category, f.impact, f.gain, "site", f.message, f.fix, f.patch),
  );
  const planFix = (f: RecurringFix, scope: "recurring" | "page"): ReportFix => {
    const variants = f.variants && f.variants.length > 1 ? f.variants : undefined;
    return {
      ...fixOf(`${scope}:${f.id}`, f.id, f.category, impactOf(f.id), f.siteGain ?? f.averageGain * f.share, scope, f.message, f.fix, f.patch),
      pageGain: round1(f.averageGain),
      pagesAffected: f.pages,
      share: f.share,
      examples: f.examples.slice(0, MAX_EXAMPLES),
      ...(variants
        ? { variants: variants.map((v) => ({ message: v.message, fix: v.fix, pages: v.examples.slice(0, MAX_EXAMPLES) })) }
        : {}),
    };
  };
  const recurring = site.recurringFixes.map((f) => planFix(f, "recurring"));
  const onePage = (site.pageFixes ?? []).map((f) => planFix(f, "page"));
  const fixes = [...siteFixes, ...recurring, ...onePage].sort((a, b) => b.gain - a.gain || a.title.localeCompare(b.title));

  const pages: ReportPage[] = site.pages.map((p) => {
    const full = reportsByUrl.get(p.url);
    const failed = (full?.fixes ?? []).filter((f) => f.gain > 0 && !f.id.startsWith("crawlers.") && !f.id.startsWith("llms."));
    const pageFixes = failed.slice(0, MAX_PAGE_FIXES).map((f) => ({ id: f.id, title: checkTitle(f.id), gain: f.gain, category: f.category }));
    return {
      url: p.url,
      path: pathOf(p.url),
      pageType: p.pageType,
      title: full?.page.title ?? null,
      score: p.score,
      geo: p.geo,
      seo: p.seo,
      grade: p.grade,
      lowConfidence: p.geoConfidence === "low",
      wordCount: full?.page.wordCount ?? null,
      error: p.error ? p.error.message : null,
      fixes: pageFixes,
      fixCount: failed.length,
    };
  });

  const scored = site.pages.filter((p) => p.score !== null).length;
  const overall = site.averages.overall;
  return {
    kind: "site",
    host: hostOf(site.site.origin),
    url: site.site.startUrl,
    generatedAt: (opts.generatedAt ?? new Date()).toISOString(),
    toolVersion: VERSION,
    scores: {
      overall,
      geo: site.averages.geo,
      seo: site.averages.seo,
      grade: overall === null ? null : gradeOf(overall),
      lowConfidence: scored > 0 && site.averages.lowConfidencePages > scored / 2,
      grades: site.averages.grades,
    },
    stats: {
      pagesAudited: site.site.pagesAudited,
      pagesFailed: site.site.pagesFailed,
      fixes: fixes.filter((f) => !f.unscored && f.gain >= 1).length,
      potentialScore: potential(overall, fixes),
    },
    gates: siteGates(pageReports, startReport, site.site.pagesAudited),
    fixes,
    pages,
    crawlers: startReport ? crawlersOf(startReport, opts.verify) : [],
    share: siteShares(pageReports),
    ...(site.duplicates ? { duplicates: site.duplicates.map((d) => ({ field: d.field, label: DUPLICATE_LABELS[d.field] ?? d.field, value: d.value, pages: d.pages })) } : {}),
    ...(site.links ? { links: linksOf(site.links) } : {}),
    // The hreflang block always shows in a site report, also when no audited page has hreflang links.
    hreflang: site.hreflang ?? { pagesWithHreflang: 0, pairsChecked: 0, missingReturn: [], brokenTargets: [] },
    ...(site.locales && site.locales.length > 0 ? { locales: site.locales } : {}),
    ...(site.rootRedirect
      ? { rootRedirect: { chain: site.rootRedirect.chain, finalUrl: site.rootRedirect.finalUrl, verdict: site.rootRedirect.verdict, note: site.rootRedirect.note } }
      : {}),
    ...(startReport?.webVitals ? webVitalsOf(startReport.webVitals) : {}),
    ...(site.whatIf
      ? {
          whatIf: {
            score: site.whatIf.overall,
            grade: site.whatIf.grade,
            geo: site.whatIf.geo,
            seo: site.whatIf.seo,
            applied: [],
            placeholders: 0,
            stillOpen: [],
            pages: site.whatIf.pages,
            note: site.whatIf.note,
          },
        }
      : {}),
    notes: [...site.site.notes, ...verifyNotes(opts.verify), ...(site.note ? [site.note] : [])],
    methodology: [...METHODOLOGY],
  };
}

const DUPLICATE_LABELS: Readonly<Record<string, string>> = {
  title: "Title",
  description: "Meta description",
  ogTitle: "og:title",
  ogDescription: "og:description",
  ogImage: "og:image",
  canonical: "Canonical URL",
};

function linksOf(l: NonNullable<GeoScoreSiteReport["links"]>): ReportLinks {
  return {
    pagesAnalyzed: l.pagesAnalyzed,
    internalLinks: l.internalLinks,
    orphans: l.orphans,
    genericAnchors: l.genericAnchors,
    emptyAnchors: l.emptyAnchors.count,
    brokenTargets: l.brokenTargets.map((b) => ({ to: b.to, status: b.status !== undefined ? `HTTP ${b.status}` : (b.code ?? "error"), from: b.from })),
    redirectTargets: l.redirectTargets,
    topInlinks: [...l.inlinks].sort((a, b) => b.count - a.count).slice(0, 10),
  };
}

const VITAL_LABELS: Readonly<Record<string, string>> = { lcp: "LCP", inp: "INP", cls: "CLS", fcp: "FCP", ttfb: "TTFB" };

/** The Core Web Vitals for the report, or nothing when CrUX has no data. */
function webVitalsOf(r: CruxResult): { webVitals?: ReportWebVitals } {
  if (!r.ok) return {};
  const metrics = (["lcp", "inp", "cls", "fcp", "ttfb"] as const).flatMap((name) => {
    const m = r.metrics[name];
    return m ? [{ name, label: VITAL_LABELS[name] ?? name, p75: formatValue(name, m.p75), rating: m.rating }] : [];
  });
  if (metrics.length === 0) return {};
  return {
    webVitals: {
      level: r.level,
      formFactor: r.formFactor,
      period: r.collectionPeriod ? `${r.collectionPeriod.first} to ${r.collectionPeriod.last}` : null,
      metrics,
    },
  };
}

/** The maximum number of share previews in a site report. */
const MAX_SHARES = 6;

/** The share preview of a page, or null when the page has no title and no share metadata. */
export function shareOf(report: GeoScoreReport): ReportShare | null {
  const m = report.page.meta;
  const url = report.finalUrl || report.url;
  const title = m?.ogTitle ?? report.page.title;
  if (!m || (!title && !m.ogImage)) return null;
  const image = absoluteHttp(m.ogImage, url);
  const twitterImage = absoluteHttp(m.twitterImage, url);
  const imageCheck = report.checks.find((c) => c.id === "og.image.valid");
  return {
    url,
    path: pathOf(url),
    title,
    description: m.ogDescription ?? m.description,
    image,
    twitterImage: twitterImage && twitterImage !== image ? twitterImage : null,
    twitterCard: m.twitterCard,
    siteName: m.siteName,
    imageNote: imageCheck ? imageCheck.message : null,
    imageStatus: imageCheck ? gateStatus(imageCheck.score) : null,
  };
}

/**
 * The share previews of a site. The start page comes first. Then come pages with a different image or
 * title, so that the previews show the variety of the site.
 */
function siteShares(pageReports: ReadonlyMap<number, GeoScoreReport>): ReportShare[] {
  const ordered = [...pageReports.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r);
  const out: ReportShare[] = [];
  const seen = new Set<string>();
  for (const r of ordered) {
    const s = shareOf(r);
    if (!s) continue;
    const key = `${s.image ?? ""}|${s.title ?? ""}`;
    if (seen.has(key) && out.length > 0) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= MAX_SHARES) break;
  }
  return out;
}

/** An absolute http(s) URL, resolved against the page URL, or null. */
function absoluteHttp(value: string | null, base: string): string | null {
  if (!value) return null;
  try {
    const u = new URL(value, base);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

function fixOf(
  key: string,
  id: string,
  category: ReportFix["category"],
  impact: Impact,
  gain: number,
  scope: ReportFix["scope"],
  message: string,
  fix: string,
  patch?: Patch,
  together?: string[],
): ReportFix {
  return {
    key,
    id,
    title: checkTitle(id),
    owner: ownerOf(id),
    category,
    impact,
    gain: round1(gain),
    scope,
    message,
    fix,
    ...(together && together.length > 0 ? { together: together.map(checkTitle) } : {}),
    ...(patch ? { patch: patchOf(id, patch) } : {}),
    unscored: UNSCORED.has(id as CheckId),
  };
}

function patchOf(id: string, p: Patch): ReportPatch {
  return { kind: p.kind, apply: p.apply, content: p.content, placeholders: [...p.placeholders], filename: patchFilename(id, p.kind) };
}

/** A file name for the download button of a patch. */
export function patchFilename(id: string, kind: Patch["kind"]): string {
  if (kind === "robots.txt") return "robots.txt";
  if (kind === "llms.txt") return "llms.txt";
  const base = id.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "patch";
  return kind === "json-ld" ? `${base}.jsonld` : `${base}-head.html`;
}

function impactOf(id: string): Impact {
  return (CHECKS as Record<string, { impact: Impact }>)[id]?.impact ?? "low";
}

function gateStatus(score: number | null): GateStatus {
  if (score === null) return "unknown";
  if (score >= 1) return "pass";
  return score <= 0 ? "fail" : "partial";
}

/** The access gates of one page, in the order of the gate labels. */
function gatesOf(checks: readonly Check[]): ReportGate[] {
  const byId = new Map(checks.map((c) => [c.id, c]));
  return Object.keys(GATE_LABELS)
    .filter((id) => ACCESS_GATES.has(id as CheckId))
    .map((id) => {
      const c = byId.get(id as CheckId);
      return {
        id,
        label: GATE_LABELS[id] ?? id,
        ...(c
          ? { status: gateStatus(c.score), credit: c.score, detail: c.message }
          : absentGate(id, checks)),
      };
    })
    .filter((g) => g.status !== "unknown" || g.id.startsWith("crawlers."));
}

/**
 * A gate without a check. The audit adds `crawlers.robots_reachable` only when robots.txt fails,
 * and `crawlers.content_signal` only when a Content-Signal line limits AI input. Thus, when the
 * audit read robots.txt, a missing check means that the gate passes.
 */
function absentGate(id: string, checks: readonly Check[]): Pick<ReportGate, "status" | "credit" | "detail"> {
  const robotsRead = checks.some((c) => c.id === "crawlers.search" || c.id === "crawlers.answer");
  if (robotsRead && id === "crawlers.robots_reachable") return { status: "pass", credit: 1, detail: "The tool read robots.txt." };
  if (robotsRead && id === "crawlers.content_signal") {
    return { status: "pass", credit: 1, detail: "No Content-Signal line limits AI input." };
  }
  return { status: "unknown", credit: null, detail: "The audit did not run this check." };
}

/**
 * The access gates of a site. A page gate (indexing, snippets, rendering) passes only when it passes
 * on all pages. A crawler gate comes from the start page, because all pages share robots.txt.
 */
function siteGates(pageReports: ReadonlyMap<number, GeoScoreReport>, start: GeoScoreReport | undefined, audited: number): ReportGate[] {
  const reports = [...pageReports.values()];
  const base = start ? gatesOf(start.checks) : [];
  return base.map((g) => {
    if (g.id.startsWith("crawlers.")) return g;
    const results = reports
      .map((r) => r.checks.find((c) => c.id === g.id))
      .filter((c): c is Check => c !== undefined);
    if (results.length === 0) return g;
    const failing = results.filter((c) => c.score < 1);
    const worst = failing.reduce((m, c) => Math.min(m, c.score), 1);
    const missing = Math.max(0, audited - results.length);
    const without = missing > 0 ? ` ${missing} other ${missing === 1 ? "page has" : "pages have"} no full report.` : "";
    if (failing.length === 0) {
      return { ...g, status: "pass", credit: 1, detail: `Passes on all ${results.length} pages with a full report.${without}` };
    }
    return {
      ...g,
      status: failing.length === results.length && worst <= 0 ? "fail" : "partial",
      credit: worst,
      detail: `Fails on ${failing.length} of ${results.length} pages with a full report.${without} Example: ${failing[0]?.message ?? ""}`.trim(),
    };
  });
}

/** Who usually makes a fix: writers (content), developers of the templates, or the people who run the server. */
export function ownerOf(id: string): ReportFix["owner"] {
  if (id.startsWith("content.") && id !== "content.rendering" && id !== "content.image_alt") return "content";
  if (id.startsWith("crawlers.") || id.startsWith("llms.") || id === "page.indexable" || id === "page.reachable" || id === "perf.cwv") return "server";
  return "template";
}

function crawlersOf(report: GeoScoreReport, verify: VerifyReport | undefined): ReportCrawler[] {
  const answerCheck = report.checks.find((c) => c.id === "crawlers.answer");
  const robotsUnknown =
    report.checks.some((c) => c.id === "crawlers.robots_reachable" && c.score < 1) ||
    (answerCheck !== undefined && answerCheck.score === REFUSED_SCORE && report.page.answerBotsBlocked.length === 0) ||
    answerCheck === undefined;
  const probed = new Set(PROBE_USER_AGENTS.map((b) => b.token));
  const firewall = new Map(report.page.firewall.map((f) => [f.token, f]));
  const verdicts = verifiedVerdicts(verify);

  const blockedAll = report.page.botsBlocked;
  return BOTS.map((bot) => {
    const token = bot.token;
    const a = ANSWER_CRAWLERS[token];
    const fw = firewall.get(token);
    let fwCell: CrawlerCell = "not-tested";
    if (probed.has(token)) fwCell = fw ? (fw.outcome === "ok" ? "allowed" : fw.outcome === "blocked" ? "blocked" : "unknown") : "not-tested";
    const blockedList = blockedAll ? blockedAll[bot.purpose] : report.page.answerBotsBlocked;
    const robots: CrawlerCell = robotsUnknown || (!blockedAll && bot.purpose !== "answer" && !a) ? "unknown" : blockedList.includes(token) ? "blocked" : "allowed";
    const verified = verdicts.get(token);
    return {
      token,
      vendor: bot.vendor,
      purpose: bot.purpose,
      surface: a?.surface ?? bot.note ?? PURPOSE_SURFACE[bot.purpose] ?? "",
      weight: a?.weight ?? 0,
      robots,
      firewall: fwCell,
      ...(fw?.assessment ? { firewallAssessment: fw.assessment } : {}),
      ...(verified ? { verified } : {}),
    };
  });
}

const PURPOSE_SURFACE: Readonly<Record<string, string>> = {
  search: "Search results",
  answer: "AI answers",
  user: "A fetch that a person starts in a chat",
  training: "Training data for AI models",
};

/** The verdict of each crawler from the first log source that saw it. */
function verifiedVerdicts(verify: VerifyReport | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of verify?.logs ?? []) {
    for (const c of l.report?.crawlers ?? []) {
      if (!out.has(c.token) && c.verdict !== "not-seen") out.set(c.token, c.verdict);
    }
  }
  return out;
}

function verifyNotes(verify: VerifyReport | undefined): string[] {
  if (!verify) return [];
  return verify.summary.slice(0, 6).map((s) => `Verified access: ${s}`);
}

/** The rough gain of all scored fixes in points: their sum, a maximum of 100 minus the overall score. */
function potential(overall: number | null, fixes: readonly ReportFix[]): number | null {
  if (overall === null) return null;
  const gain = fixes.filter((f) => !f.unscored).reduce((s, f) => s + f.gain, 0);
  return round1(Math.max(0, Math.min(100 - overall, gain)));
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
