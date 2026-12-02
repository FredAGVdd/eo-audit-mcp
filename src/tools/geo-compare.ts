/**
 * The comparison (`geo_compare`): the page audit of `geo_score` for one page and up to 3 competitor pages.
 * The tool shows the scores side by side. It also shows the gaps: the checks that fail on the page but pass on a
 * competitor. The leads are the checks that pass on the page but fail on all competitors.
 * It compares checks. It does not measure which page the answer engines cite.
 */
import { UNSCORED } from "../checks.js";
import { AuditError, normalizeUrl, type FetchContext } from "../http.js";
import type { Access, Confidence, Grade } from "../scoring.js";
import type { Patch } from "../patches/types.js";
import type { Category, Check, Impact } from "../types.js";
import { pool } from "./geo-score-site.js";
import { SCORE_NOTE, fetchSideFiles, geoScorePage, patchLines, type GeoScoreReport, type SideFiles } from "./geo-score.js";

/** The number of pages that the comparison audits at the same time. */
export const COMPARE_CONCURRENCY = 2;

/** The maximum number of competitor pages. */
export const MAX_COMPETITORS = 3;

/** The maximum number of gaps in the summary sentence. */
const SUMMARY_GAPS = 2;

export type CompareRole = "page" | "competitor";

export interface CompareError {
  code: string;
  message: string;
  status?: number;
  /** true: only the site-level checks ran (a partial report). false: the page audit did not run. */
  partial: boolean;
}

export interface ComparePage {
  url: string;
  /** The URL after redirects. `null` when the page audit did not run. */
  finalUrl: string | null;
  role: CompareRole;
  pageType: GeoScoreReport["page"]["pageType"];
  geo: number | null;
  seo: number | null;
  score: number | null;
  grade: Grade | null;
  geoConfidence: Confidence | null;
  /** The access credit and the access checks that did not pass. `null` when the page audit did not run. */
  access: Access | null;
  error: CompareError | null;
}

export interface CompareGap {
  id: string;
  category: Category;
  impact: Impact;
  /** The credit of the check on your page, 0–1. */
  yourScore: number;
  /** The points that your overall score gets when the check passes (from the `geo_score` fixes of your page). */
  gain: number;
  /** Other access checks that must pass too before `gain` is possible. */
  together?: string[];
  /** The competitor URLs on which the check passes. */
  competitorsPassing: string[];
  message: string;
  fix: string;
  patch?: Patch;
}

export interface CompareLead {
  id: string;
  category: Category;
  impact: Impact;
  /** The competitor URLs on which the check fails. The check fails on all competitors that have it. */
  competitorsFailing: string[];
}

export interface CompareAccessRow {
  url: string;
  role: CompareRole;
  /** The answer crawlers (Googlebot and Bingbot included) that robots.txt blocks. `null` when the audit did not run. */
  answerBotsBlocked: string[] | null;
  /** The AI crawlers that the firewall probe found blocked. `null` when the audit did not run. */
  firewallBlocked: string[] | null;
}

export interface GeoCompareReport {
  summary: string;
  pages: ComparePage[];
  gaps: CompareGap[];
  leads: CompareLead[];
  access: {
    pages: CompareAccessRow[];
    /** The answer crawlers that robots.txt blocks for your page but permits for at least one competitor. */
    blockedOnlyOnYourPage: string[];
    /** The answer crawlers that robots.txt permits for your page but blocks for at least one competitor. */
    blockedOnlyOnCompetitors: string[];
  };
  note: string;
}

/** The result of one page audit: a report, or the error that stopped the audit. */
export type CompareOutcome = { url: string; report: GeoScoreReport } | { url: string; error: CompareError };

export interface CompareOptions {
  /** When this signal aborts, the comparison stops the requests in progress. */
  signal?: AbortSignal;
}

/**
 * Validate the input. `url` and each competitor must be http(s) URLs, the competitors must be distinct,
 * and no competitor can be the page itself. Returns the normalized URLs.
 */
export function compareTargets(url: string, competitors: string[]): { page: string; competitors: string[] } {
  const page = normalizeUrl(url).href;
  if (competitors.length < 1 || competitors.length > MAX_COMPETITORS) {
    throw new AuditError(
      "INVALID_URL",
      `Give 1 to ${MAX_COMPETITORS} competitor URLs in competitors. The request has ${competitors.length}.`,
    );
  }
  const seen = new Set([sameKey(page)]);
  const out: string[] = [];
  for (const raw of competitors) {
    let href: string;
    try {
      href = normalizeUrl(raw).href;
    } catch (err) {
      if (err instanceof AuditError) throw new AuditError("INVALID_URL", `Competitor URL: ${err.message}`, err.details);
      throw err;
    }
    const key = sameKey(href);
    if (key === sameKey(page)) {
      throw new AuditError("INVALID_URL", `The competitor URL ${raw} is the same page as url. Give a different page.`, { input: raw });
    }
    if (seen.has(key)) {
      throw new AuditError("INVALID_URL", `The competitor URL ${raw} is in competitors more than one time. Give each page one time.`, {
        input: raw,
      });
    }
    seen.add(key);
    out.push(href);
  }
  return { page, competitors: out };
}

/** Two URLs are the same page when they differ only in the fragment or in a trailing slash. */
function sameKey(href: string): string {
  const u = new URL(href);
  u.hash = "";
  return u.href.replace(/\/$/, "");
}

/**
 * Audit the page and the competitor pages, with at most COMPARE_CONCURRENCY pages at the same time.
 * An error on a competitor page becomes a row with an error. An error on your page stops the comparison.
 */
export async function geoCompare(
  url: string,
  competitors: string[],
  ctx: FetchContext = {},
  opts: CompareOptions = {},
): Promise<GeoCompareReport> {
  const targets = compareTargets(url, competitors);
  // When your page fails, the comparison stops the competitor audits.
  const controller = new AbortController();
  const signals = [ctx.signal, opts.signal, controller.signal].filter((s): s is AbortSignal => s !== undefined);
  const auditCtx: FetchContext = { ...ctx, signal: AbortSignal.any(signals) };
  // Pages on the same origin use the same side files (robots.txt, llms.txt, llms-full.txt).
  const cache = new Map<string, Promise<SideFiles>>();
  const sideFiles = (origin: string) => {
    let p = cache.get(origin);
    if (!p) {
      p = fetchSideFiles(origin, auditCtx);
      cache.set(origin, p);
    }
    return p;
  };
  let pageError: unknown = null;
  const all = [targets.page, ...targets.competitors];
  const results = await pool(all, COMPARE_CONCURRENCY, async (pageUrl, i): Promise<CompareOutcome> => {
    try {
      return { url: pageUrl, report: await geoScorePage(pageUrl, auditCtx, { sideFiles, probe: true }) };
    } catch (err) {
      if (i === 0) {
        pageError = err;
        controller.abort();
      }
      return { url: pageUrl, error: errorOf(err) };
    }
  });
  if (pageError !== null) throw pageError;
  const [first, ...rest] = results as CompareOutcome[];
  if (!first || !("report" in first)) throw new Error("The page audit gave no result.");
  return compareReports(first.report, rest);
}

function errorOf(err: unknown): CompareError {
  if (err instanceof AuditError) {
    return { code: err.code, message: err.message, ...(err.details.status !== undefined ? { status: err.details.status } : {}), partial: false };
  }
  return { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err), partial: false };
}

const IMPACT_RANK: Record<Impact, number> = { high: 0, medium: 1, low: 2 };

/**
 * Compare the report of your page with the competitor results. This function does no network requests.
 * Only the competitors with a score count for `gaps` and `leads`. A partial competitor report has
 * only the site-level checks, so it would give wrong leads.
 */
export function compareReports(page: GeoScoreReport, competitors: CompareOutcome[]): GeoCompareReport {
  const rows = [rowOf(page.url, "page", page), ...competitors.map((c) => rowOf(c.url, "competitor", "report" in c ? c.report : c.error))];
  const scored = page.score === null ? [] : competitors.flatMap((c) => ("report" in c && c.report.score !== null ? [c] : []));
  const byId = (r: GeoScoreReport) => new Map<string, Check>(r.checks.map((c) => [c.id, c]));
  const theirs = scored.map((c) => ({ url: c.url, checks: byId(c.report) }));

  const gaps: CompareGap[] = [];
  for (const f of page.score === null ? [] : page.fixes) {
    // An unscored check (the firewall probe, llms.*) does not change the score, so it is not a gap.
    if (UNSCORED.has(f.id)) continue;
    const passing = theirs.filter((t) => (t.checks.get(f.id)?.score ?? 0) >= 1).map((t) => t.url);
    if (passing.length === 0) continue;
    gaps.push({
      id: f.id,
      category: f.category,
      impact: f.impact,
      yourScore: f.score,
      gain: f.gain,
      ...(f.together ? { together: f.together } : {}),
      competitorsPassing: passing,
      message: f.message,
      fix: f.fix,
      ...(f.patch ? { patch: f.patch } : {}),
    });
  }
  gaps.sort(
    (a, b) =>
      b.gain - a.gain ||
      b.competitorsPassing.length - a.competitorsPassing.length ||
      IMPACT_RANK[a.impact] - IMPACT_RANK[b.impact] ||
      a.id.localeCompare(b.id),
  );

  const leads: CompareLead[] = [];
  for (const c of page.score === null ? [] : page.checks) {
    if (c.score < 1 || UNSCORED.has(c.id)) continue;
    const having = theirs.filter((t) => t.checks.has(c.id));
    if (having.length === 0 || having.some((t) => (t.checks.get(c.id)?.score ?? 0) >= 1)) continue;
    leads.push({ id: c.id, category: c.category, impact: c.impact, competitorsFailing: having.map((t) => t.url) });
  }
  leads.sort(
    (a, b) =>
      IMPACT_RANK[a.impact] - IMPACT_RANK[b.impact] ||
      b.competitorsFailing.length - a.competitorsFailing.length ||
      a.id.localeCompare(b.id),
  );

  const access = accessOfAll(page, competitors);
  return {
    summary: summaryOf(rows, gaps),
    pages: rows,
    gaps,
    leads,
    access,
    note: noteOf(rows, scored.length),
  };
}

function rowOf(url: string, role: CompareRole, r: GeoScoreReport | CompareError): ComparePage {
  if (!("checks" in r)) {
    return { url, finalUrl: null, role, pageType: null, geo: null, seo: null, score: null, grade: null, geoConfidence: null, access: null, error: r };
  }
  const e = r.pageError;
  return {
    url,
    finalUrl: r.finalUrl,
    role,
    pageType: r.page.pageType,
    geo: r.breakdown?.geo ?? null,
    seo: r.breakdown?.seo ?? null,
    score: r.score,
    grade: r.grade,
    geoConfidence: r.geoConfidence,
    access: r.access,
    error: e ? { code: e.code, message: e.message, ...(e.status !== undefined ? { status: e.status } : {}), partial: true } : null,
  };
}

function accessOfAll(page: GeoScoreReport, competitors: CompareOutcome[]): GeoCompareReport["access"] {
  const rows: CompareAccessRow[] = [
    { url: page.url, role: "page", answerBotsBlocked: page.page.answerBotsBlocked, firewallBlocked: page.page.firewallBlocked },
    ...competitors.map((c): CompareAccessRow =>
      "report" in c
        ? { url: c.url, role: "competitor", answerBotsBlocked: c.report.page.answerBotsBlocked, firewallBlocked: c.report.page.firewallBlocked }
        : { url: c.url, role: "competitor", answerBotsBlocked: null, firewallBlocked: null },
    ),
  ];
  const theirs = rows.slice(1).flatMap((r) => (r.answerBotsBlocked ? [r.answerBotsBlocked] : []));
  const mine = page.page.answerBotsBlocked;
  return {
    pages: rows,
    blockedOnlyOnYourPage: theirs.length ? mine.filter((bot) => theirs.some((t) => !t.includes(bot))) : [],
    blockedOnlyOnCompetitors: [...new Set(theirs.flat())].filter((bot) => !mine.includes(bot)).sort(),
  };
}

/** The URL without the scheme, for tables and sentences. */
function label(url: string): string {
  return url.replace(/^https?:\/\//, "");
}

function summaryOf(rows: ComparePage[], gaps: CompareGap[]): string {
  const [mine, ...others] = rows;
  if (!mine || mine.geo === null) {
    const why = mine?.error ? ` (${mine.error.code}${mine.error.status !== undefined ? ` ${mine.error.status}` : ""})` : "";
    return `Your page has no score${why}, so the tool cannot compare the checks. Repair your page first, then compare again.`;
  }
  const best = others.filter((r) => r.geo !== null).sort((a, b) => (b.geo ?? 0) - (a.geo ?? 0))[0];
  if (!best) return `Your page scores GEO ${mine.geo}. No competitor page has a score, so the tool cannot compare the checks.`;
  const head = `Your page scores GEO ${mine.geo}; the best competitor (${label(best.url)}) scores GEO ${best.geo}.`;
  const top = gaps.filter((g) => g.gain > 0).slice(0, SUMMARY_GAPS);
  if (top.length) return `${head} The largest gaps: ${top.map((g) => `${g.id} (+${g.gain})`).join(", ")}.`;
  if (gaps.length) return `${head} The checks that pass only on a competitor add less than 1 point to your score.`;
  return `${head} No check fails on your page and passes on a competitor.`;
}

const COMPARE_NOTE =
  "The tool compares checks. It does not measure which page the answer engines cite. Pages of different types have different checks, so compare similar pages.";

function noteOf(rows: ComparePage[], scoredCompetitors: number): string {
  const [mine, ...others] = rows;
  const parts = [SCORE_NOTE, COMPARE_NOTE];
  if (mine?.pageType) {
    for (const r of others) {
      if (r.pageType && r.pageType !== mine.pageType) {
        parts.push(`Your page has the type ${mine.pageType}, and ${label(r.url)} has the type ${r.pageType}: some checks apply to only one of them.`);
      }
    }
  }
  const skipped = others.length - scoredCompetitors;
  if (mine?.geo !== null && skipped > 0) {
    parts.push(`${skipped} competitor ${skipped === 1 ? "page has" : "pages have"} no score, so the gaps and leads do not include ${skipped === 1 ? "it" : "them"}.`);
  }
  return parts.join(" ");
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
}

/** The Markdown report of a comparison for the text block. */
export function renderCompareMarkdown(r: GeoCompareReport): string {
  const lines = ["# GEO comparison", "", r.summary, "", "| Page | Type | GEO | SEO | Overall | Answer crawlers blocked |", "|---|---|---|---|---|---|"];
  r.pages.forEach((p, i) => {
    const name = p.role === "page" ? `**You:** ${cell(label(p.url))}` : cell(label(p.url));
    const blocked = r.access.pages[i]?.answerBotsBlocked;
    const bots = blocked ? (blocked.length ? blocked.join(", ") : "none") : "-";
    if (p.score === null) {
      const why = p.error ? `${p.error.code}${p.error.status !== undefined ? ` ${p.error.status}` : ""}` : "not scored";
      lines.push(`| ${name} | ${p.pageType ?? "-"} | - | - | not scored (${cell(why)}) | ${bots} |`);
      return;
    }
    const low = p.geoConfidence === "low" ? " (low)" : "";
    lines.push(`| ${name} | ${p.pageType ?? "-"} | ${p.geo}${low} | ${p.seo ?? "n/a"} | ${p.score} (${p.grade}) | ${bots} |`);
  });
  if (r.access.blockedOnlyOnYourPage.length) {
    lines.push(
      "",
      `> **Crawler access:** robots.txt blocks ${r.access.blockedOnlyOnYourPage.join(", ")} on your page, but at least one competitor lets ${r.access.blockedOnlyOnYourPage.length === 1 ? "it" : "them"} in.`,
    );
  }
  if (r.gaps.length) {
    lines.push("", "## Where competitors are ahead", "");
    r.gaps.forEach((g, i) => {
      const gain = g.gain > 0 ? ` · +${g.gain} ${g.gain === 1 ? "point" : "points"}` : "";
      const who = g.competitorsPassing.map(label).join(", ");
      lines.push(`${i + 1}. **[${g.category.toUpperCase()}${gain}]** \`${g.id}\` passes on ${who}. Your page: ${g.message}  `, `   → ${g.fix}`);
      if (g.patch) lines.push(...patchLines(g.patch));
    });
  }
  if (r.leads.length) {
    lines.push("", "## Where you are ahead", "");
    for (const l of r.leads) {
      lines.push(`- **[${l.category.toUpperCase()} · ${l.impact}]** \`${l.id}\` passes on your page and fails on ${l.competitorsFailing.map(label).join(", ")}.`);
    }
  }
  lines.push("", `_${r.note}_`);
  return lines.join("\n");
}
