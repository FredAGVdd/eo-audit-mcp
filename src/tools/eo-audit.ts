/**
 * The `eo_audit` tool: the EO audit of one site. The SEO part is a classic crawl with issue rules and a
 * health score. The GEO part is the geo_score checks on a sample of the crawled pages.
 * The tool result is compact: the crawl summary, the issues with some affected URLs, the GEO averages and
 * the top GEO fixes. It does not have the crawl records, because the context window of an agent has a
 * limited budget. The CLI (`eo-audit-mcp crawl`) writes the full data to files.
 */

import type { FetchContext } from "../http.js";
import { DEFAULT_GEO_PAGES, GEO_DEADLINE_MS, runEoAudit, type EoAudit } from "../crawl/eo-audit.js";
import type { CrawlReport } from "../crawl/run.js";
import { DEFAULT_CRAWL_MAX_PAGES, type UrlRules } from "../crawl/url-rules.js";

/** The default page limit of the tool. It is a default, not a maximum; above LARGE_CRAWL_PAGES the tool needs a confirmation. */
export const DEFAULT_CRAWL_PAGES = DEFAULT_CRAWL_MAX_PAGES;
/** The page cap of the tool on the HTTP transport. A shared server keeps a cap. */
export const HTTP_MAX_CRAWL_PAGES = 25;
/** The time limit of the crawl of the tool. The GEO part has its own limit (GEO_DEADLINE_MS). */
export const CRAWL_DEADLINE_MS = 120_000;
/** The maximum number of URLs for each issue in the tool result. */
export const TOOL_ISSUE_URLS = 20;
/** The maximum number of GEO fixes in the tool result. */
export const TOOL_GEO_FIXES = 10;

export interface EoAuditInput {
  url: string;
  maxPages: number;
  includeExternal?: boolean;
  /** True: the SEO crawl only. */
  seoOnly?: boolean;
  /** The number of crawled pages for the GEO checks. */
  geoPages?: number;
  /** The deny list and the priority list of the crawl. */
  rules?: UrlRules;
  signal?: AbortSignal;
}

/** The compact SEO part: the crawl summary and the issues with some URLs. */
export function compactCrawl(report: CrawlReport) {
  const issueCounts = { error: 0, warning: 0, notice: 0 };
  for (const i of report.issues) issueCounts[i.severity]++;
  return {
    startUrl: report.startUrl,
    siteHost: report.siteHost,
    pagesCrawled: report.pagesCrawled,
    urlsDiscovered: report.urlsDiscovered,
    truncated: report.truncated,
    stoppedReason: report.stoppedReason,
    durationMs: report.durationMs,
    summary: report.summary,
    issueCounts,
    issues: report.issues.map((i) => ({
      id: i.id,
      area: i.area,
      severity: i.severity,
      title: i.title,
      description: i.description,
      fix: i.fix,
      count: i.count,
      urls: i.urls.slice(0, TOOL_ISSUE_URLS),
    })),
    sitemaps: report.sitemaps,
    robotsApplied: report.robotsApplied,
    skipped: { ...report.skipped },
  };
}

/** The compact GEO part: the averages, the projection with the patches and the top fixes. */
function geoSummary(result: EoAudit) {
  const geo = result.geo;
  if (!geo) return null;
  const { site, model } = geo;
  return {
    pagesAudited: site.site.pagesAudited,
    pagesFailed: site.site.pagesFailed,
    averages: site.averages,
    ...(site.whatIf ? { whatIf: { overall: site.whatIf.overall, geo: site.whatIf.geo, seo: site.whatIf.seo, pages: site.whatIf.pages } } : {}),
    topFixes: model.fixes
      .filter((f) => !f.unscored && f.gain > 0)
      .slice(0, TOOL_GEO_FIXES)
      .map((f) => ({
        id: f.id,
        title: f.title,
        scope: f.scope,
        gain: f.gain,
        ...(f.pagesAffected !== undefined ? { pagesAffected: f.pagesAffected } : {}),
        message: f.message,
        fix: f.fix,
        hasPatch: f.patch !== undefined,
      })),
    pages: site.pages.map((p) => ({ url: p.url, score: p.score, geo: p.geo, seo: p.seo, grade: p.grade, ...(p.error ? { error: p.error.code } : {}) })),
    notes: site.site.notes,
  };
}

/** The compact result of the tool. */
export function compactEoAudit(audit: EoAudit) {
  const seo = compactCrawl(audit.crawl);
  return {
    startUrl: seo.startUrl,
    siteHost: seo.siteHost,
    seoOnly: audit.seoOnly,
    seo,
    geo: geoSummary(audit),
    geoError: audit.geoError,
  };
}

export type EoAuditResult = ReturnType<typeof compactEoAudit>;

/** Run the EO audit for the tool and return the full result (all records, issues and GEO data). */
export async function eoAuditFull(input: EoAuditInput, ctx: FetchContext = {}): Promise<EoAudit> {
  return runEoAudit(input.url, {
    maxPages: input.maxPages,
    includeExternal: input.includeExternal === true,
    ctx,
    deadlineMs: CRAWL_DEADLINE_MS,
    seoOnly: input.seoOnly === true,
    geoPages: input.geoPages ?? DEFAULT_GEO_PAGES,
    geoDeadlineMs: GEO_DEADLINE_MS,
    ...(input.rules ? { rules: input.rules } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function eoAudit(input: EoAuditInput, ctx: FetchContext = {}): Promise<EoAuditResult> {
  return compactEoAudit(await eoAuditFull(input, ctx));
}

/** A short Markdown rendering of the tool result. */
export function renderEoMarkdown(r: EoAuditResult, maxUrls = 5): string {
  const s = r.seo;
  const g = r.geo;
  const lines: string[] = [];
  lines.push(`# EO audit of ${r.siteHost}${r.seoOnly ? " (SEO only)" : ""}`);
  lines.push("");
  lines.push(`- Start URL: ${r.startUrl}`);
  lines.push(`- SEO crawl health: ${s.summary.health}/100`);
  if (g) {
    const geoAvg = g.averages.geo === null ? "no score" : `${g.averages.geo}/100`;
    const wi = g.whatIf && g.whatIf.geo !== null ? ` (about ${g.whatIf.geo} with the suggested patches)` : "";
    lines.push(`- GEO score: ${geoAvg}${wi}, the mean of ${g.pagesAudited - g.pagesFailed} scored ${g.pagesAudited - g.pagesFailed === 1 ? "page" : "pages"}`);
  } else if (r.geoError) {
    lines.push(`- GEO: ${r.geoError}`);
  }

  lines.push("", "## SEO", "");
  lines.push(`- URLs crawled: ${s.pagesCrawled} (found: ${s.urlsDiscovered})${s.truncated ? `, stopped: ${s.stoppedReason ?? "limit"}` : ""}`);
  lines.push(`- Indexable: ${s.summary.indexable}, not indexable: ${s.summary.nonIndexable}, maximum depth: ${s.summary.maxDepth}`);
  const statuses = Object.entries(s.summary.byStatus)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ");
  lines.push(`- Status: ${statuses || "none"}`);
  if (s.summary.avgResponseMs !== null) lines.push(`- Average response time: ${s.summary.avgResponseMs} ms`);
  lines.push(`- robots.txt: ${s.robotsApplied ? "obeyed (Googlebot rules)" : "no rules"}; sitemaps read: ${s.sitemaps.length}`);
  if (s.skipped.denied) lines.push(`- Deny list: ${s.skipped.denied} ${s.skipped.denied === 1 ? "URL" : "URLs"} not fetched`);
  lines.push("");
  lines.push(`### Issues (${s.issueCounts.error} errors, ${s.issueCounts.warning} warnings, ${s.issueCounts.notice} notices)`);
  if (s.issues.length === 0) lines.push("", "No issues found.");
  for (const i of s.issues) {
    lines.push("", `#### [${i.severity}] ${i.title} (${i.count}) \`${i.id}\``, i.description, `Fix: ${i.fix}`);
    for (const u of i.urls.slice(0, maxUrls)) lines.push(`- ${u}`);
    if (i.count > Math.min(maxUrls, i.urls.length)) lines.push(`- … and ${i.count - Math.min(maxUrls, i.urls.length)} more`);
  }

  if (g) {
    lines.push("", "## GEO", "");
    const a = g.averages;
    lines.push(`- Pages audited: ${g.pagesAudited}${g.pagesFailed ? ` (${g.pagesFailed} without a score)` : ""}`);
    lines.push(`- Averages: GEO ${a.geo ?? "–"}, page SEO ${a.seo ?? "–"}, overall ${a.overall ?? "–"}`);
    lines.push("", "### Top fixes");
    if (g.topFixes.length === 0) lines.push("", "No scored fixes.");
    for (const f of g.topFixes) {
      const where = f.scope === "site" ? "site-wide" : f.pagesAffected !== undefined ? `${f.pagesAffected} ${f.pagesAffected === 1 ? "page" : "pages"}` : f.scope;
      lines.push(`- **${f.title}** (+${f.gain} pts, ${where}) \`${f.id}\`: ${f.fix}`);
    }
    lines.push("", "For the patches and the per-page rows, ask for the HTML report or call geo_score on one page.");
  }
  return lines.join("\n");
}
