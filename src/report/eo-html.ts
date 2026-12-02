/**
 * The HTML renderer of the EO audit report. It makes one self-contained HTML document with an overview,
 * an SEO section and a GEO section. The SEO section has the issue tree and the URL table (crawl-html.ts).
 * The GEO section has the site report sections of html.ts. Without the GEO part (`seoOnly`, or failed GEO checks), the document has
 * no GEO section.
 *
 * Security rules:
 * - This module and the renderers that it uses escape every string from the site for its context.
 * - The page loads nothing from the network by default. One Content-Security-Policy permits only the
 *   three inline scripts (the head script and the client scripts of html.ts and crawl-html.ts), by their
 *   sha256 hash. Share preview images load only when the reader asks for them (see html.ts).
 */

import type { EoAudit } from "../crawl/eo-audit.js";
import type { CrawlIssue } from "../crawl/types.js";
import { issueDomId, issuesSection, num, plural, SEO_CSS, SEO_JS, SEO_JS_HASH, severityCounts, statusBar, urlsSection } from "./crawl-html.js";
import {
  BODY_HASH,
  BODY_JS,
  escapeHtml,
  gradeOf,
  HEAD_HASH,
  HEAD_JS,
  MIN_CSS,
  renderAbout,
  renderReportParts,
  renderTopbar,
  safeHref,
  scoreRing,
  SPRITE,
  type ReportParts,
} from "./html.js";
import type { ReportFix } from "./model.js";
import { VERSION } from "../version.js";

const esc = escapeHtml;

/** The number of items in the top lists of the overview. */
const TOP_ITEMS = 5;

/** The Content-Security-Policy of the EO audit report. Exported for tests. */
export function eoReportCsp(): string {
  return `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${HEAD_HASH}' 'sha256-${BODY_HASH}' 'sha256-${SEO_JS_HASH}'; img-src data: https:; base-uri 'none'; form-action 'none'`;
}

/** The file name of the report, for example `example.com-eo-audit.html`. */
export function eoReportFileName(audit: { crawl: { siteHost: string } }): string {
  const slug = audit.crawl.siteHost.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/-+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80) || "site";
  return `${slug}-eo-audit.html`;
}

const EO_CSS = `
.brand .kind{color:var(--muted);font-size:13px;white-space:nowrap}
#summary{padding-top:8px}
.eo-hero{padding:28px}
.eo-hero h1{font-size:28px;font-weight:700;margin:6px 0 8px;letter-spacing:-.02em;overflow-wrap:anywhere}
.eo-hero .lede{color:var(--muted);max-width:72ch}
.eo-scores{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;margin-top:22px}
.eo-score{display:grid;grid-template-columns:auto 1fr;gap:20px;align-items:center;padding:18px;border:1px solid var(--border);border-radius:var(--radius);background:var(--sunken);color:inherit;text-decoration:none}
a.eo-score:hover{border-color:var(--border-strong)}
.eo-score .ring{width:140px;height:140px}
.eo-score .ring .score{font-size:38px}
.eo-score .ring .of{font-size:11.5px;max-width:104px;line-height:1.3}
.eo-score h2{font-size:18px;font-weight:650}
.eo-score h2 small{font-size:13px;color:var(--subtle);font-weight:400;margin-left:6px}
.eo-score p{color:var(--muted);font-size:13.5px;margin-top:4px}
.eo-score.off{grid-template-columns:1fr}
.eo-tops{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:12px}
.eo-top{padding:16px 18px;min-width:0}
.eo-top h3{font-size:15px;font-weight:650;margin-bottom:8px}
.eo-top ol{margin:0;padding:0;list-style:none;display:grid;gap:2px}
.eo-top li a{display:flex;align-items:center;gap:10px;padding:6px 8px;margin:0 -8px;border-radius:var(--radius-sm);color:inherit;text-decoration:none;font-size:14px}
.eo-top li a:hover{background:var(--surface-2)}
.eo-top li .t{flex:1;min-width:0;overflow-wrap:anywhere}
.eo-top .gain{font-variant-numeric:tabular-nums;font-weight:600;color:var(--t-a);flex:none;font-size:13px;min-width:3.4em}
.eo-top .empty{color:var(--muted);font-size:14px}
.eo-head h2{font-size:26px;font-weight:700}
.subnav{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 8px}
.subnav a{padding:4px 11px;border:1px solid var(--border);border-radius:99px;font-size:13px;color:var(--muted);text-decoration:none;background:var(--surface)}
.subnav a:hover{color:var(--text);border-color:var(--border-strong)}
.sub-h{font-size:19px;font-weight:650}
.eo-sub > section{padding:28px 0 8px}
.eo-sub .sec-head h2{font-size:19px}
.eo-sub > #overview{padding-top:12px}
.eo-note{padding:16px 18px;color:var(--muted)}
@media (max-width:900px){.eo-scores,.eo-tops{grid-template-columns:1fr}}
@media (max-width:560px){.eo-score{grid-template-columns:1fr;justify-items:start}}
`;
const MIN_EO_CSS = EO_CSS.replace(/\s*\n\s*/g, "").replace(/;}/g, "}");

function link(url: string): string {
  const href = safeHref(url);
  if (href === null) return esc(url);
  return `<a class="print-url" href="${esc(href)}" target="_blank" rel="noopener noreferrer nofollow">${esc(url)}</a>`;
}

function fmtGain(g: number): string {
  return g >= 10 ? String(Math.round(g)) : String(Math.round(g * 10) / 10);
}

function topIssues(issues: readonly CrawlIssue[]): string {
  const top = issues.filter((i) => i.severity !== "notice").slice(0, TOP_ITEMS);
  const list = top.length ? top : issues.slice(0, TOP_ITEMS);
  if (!list.length) return `<p class="empty">No issues found.</p>`;
  return `<ol>${list
    .map(
      (i) =>
        `<li><a href="#${esc(issueDomId(i.id))}"><span class="sev sev-${i.severity}">${i.severity}</span><span class="t">${esc(i.title)}</span><span class="scount">${plural(i.count, "URL", "URLs")}</span></a></li>`,
    )
    .join("")}</ol>`;
}

function topFixes(fixes: readonly ReportFix[], ids: ReadonlyMap<ReportFix, string>): string {
  const top = fixes.filter((f) => !f.unscored && f.gain > 0).slice(0, TOP_ITEMS);
  if (!top.length) return `<p class="empty">No scored fixes.</p>`;
  return `<ol>${top
    .map((f) => {
      const where = f.scope === "site" ? "site-wide" : f.pagesAffected !== undefined ? plural(f.pagesAffected, "page", "pages") : "one page";
      return `<li><a href="#${esc(ids.get(f) ?? "fixes")}"><span class="gain">+${fmtGain(f.gain)}</span><span class="t">${esc(f.title)}</span><span class="scount">${esc(where)}</span></a></li>`;
    })
    .join("")}</ol>`;
}

function summarySection(audit: EoAudit, parts: ReportParts | null): string {
  const c = audit.crawl;
  const s = c.summary;
  const sev = severityCounts(c.issues);
  const geo = audit.geo;
  const stopped = c.truncated ? ` The crawl stopped early${c.stoppedReason ? ` (${esc(c.stoppedReason)})` : ""}, so the results cover only part of the site.` : "";
  const lede = geo
    ? `Classic search (SEO) and AI answer engines (GEO) in one report. The SEO part crawled ${esc(plural(c.pagesCrawled, "URL", "URLs"))}. The GEO part audited ${esc(plural(geo.site.site.pagesAudited, "page", "pages"))} of the crawl.${stopped}`
    : `Classic search (SEO): a crawl of ${esc(plural(c.pagesCrawled, "URL", "URLs"))}.${stopped}${audit.seoOnly ? " This run has no GEO part." : ""}`;

  const seoPanel = `<a class="eo-score seo" href="#seo">${scoreRing(s.health, gradeOf(s.health), false, "crawl health")}<div><h2>SEO <small>crawl health</small></h2><p>Technical issues of the crawled URLs: ${plural(sev.error, "error", "errors")}, ${plural(sev.warning, "warning", "warnings")}.</p>${statusBar(c)}</div></a>`;
  let geoPanel: string;
  if (geo) {
    const a = geo.site.averages;
    const w = geo.site.whatIf;
    const scored = geo.site.site.pagesAudited - geo.site.site.pagesFailed;
    const proj = w && w.geo !== null && a.geo !== null && w.geo > a.geo ? ` About ${w.geo} with the suggested patches (simulated).` : "";
    geoPanel = `<a class="eo-score" href="#geo">${scoreRing(a.geo, a.geo === null ? null : gradeOf(a.geo), geo.model.scores.lowConfidence, "GEO score")}<div><h2>GEO <small>AI answer engines</small></h2><p>The mean GEO score of ${plural(scored, "scored page", "scored pages")}.${proj}</p></div></a>`;
  } else {
    const why = audit.seoOnly ? "This run is SEO only. Run it again without the SEO-only option to add the GEO checks." : audit.geoError ?? "The GEO checks did not run.";
    geoPanel = `<div class="eo-score off"><div><h2>GEO <small>AI answer engines</small></h2><p>${esc(why)}</p></div></div>`;
  }

  const avg = s.avgResponseMs === null ? "n/a" : `${num(Math.round(s.avgResponseMs))} ms`;
  const tiles = [
    `<a class="kpi card kpi-link" href="#seo-urls"><div class="label">URLs crawled</div><div class="value">${num(c.pagesCrawled)}</div><div class="hint">${num(c.urlsDiscovered)} found · ${num(s.indexable)} indexable</div></a>`,
    `<a class="kpi card kpi-link" href="#seo-issues"><div class="label">SEO issues</div><div class="value">${num(c.issues.length)}</div><div class="hint">${plural(sev.error, "error", "errors")}, ${plural(sev.warning, "warning", "warnings")}</div></a>`,
    `<div class="kpi card"><div class="label">Average response</div><div class="value">${avg}</div><div class="hint">maximum depth ${num(s.maxDepth)}</div></div>`,
  ];
  if (geo) {
    const counts = geo.model.fixes.filter((f) => !f.unscored && f.gain >= 1).length;
    tiles.push(`<a class="kpi card kpi-link" href="#fixes"><div class="label">GEO fixes</div><div class="value">${num(counts)}</div><div class="hint">${plural(geo.model.fixes.filter((f) => f.patch).length, "ready-made patch", "ready-made patches")}</div></a>`);
  } else {
    tiles.push(`<div class="kpi card"><div class="label">Not indexable</div><div class="value">${num(s.nonIndexable)}</div><div class="hint">noindex, canonical, status or robots.txt</div></div>`);
  }

  const tops = `<div class="eo-tops seo"><div class="card eo-top"><h3>Top SEO issues</h3>${topIssues(c.issues)}</div>${
    geo && parts ? `<div class="card eo-top"><h3>Top GEO fixes</h3>${topFixes(geo.model.fixes, parts.fixIds)}</div>` : ""
  }</div>`;

  return `<section id="summary" aria-labelledby="summary-h"><div class="card eo-hero"><p class="eyebrow">EO audit${geo ? " · SEO and GEO" : " · SEO only"}</p><h1 id="summary-h">EO audit of ${esc(c.siteHost)}</h1>
<p class="lede">${lede}</p><p class="hero-url">${link(c.startUrl)}</p>
<div class="eo-scores">${seoPanel}${geoPanel}</div></div>
<div class="kpis">${tiles.join("")}</div>${tops}</section>`;
}

function seoSection(audit: EoAudit): string {
  const c = audit.crawl;
  return `<section id="seo" class="seo" aria-labelledby="seo-h"><div class="sec-head eo-head"><div><p class="eyebrow">Classic search</p><h2 id="seo-h">SEO</h2><p>The crawl follows the internal links from the start URL, then the sitemap URLs. It obeys robots.txt (Googlebot rules) and does not run JavaScript. Crawl health ${c.summary.health}/100 is about technical issues; it is separate from the GEO score.</p></div></div>
<nav class="subnav" aria-label="SEO sections"><a href="#seo-issues">Issues</a><a href="#seo-urls">URLs</a></nav>
${issuesSection(c)}
${urlsSection(c)}
</section>`;
}

function geoSection(audit: EoAudit, parts: ReportParts): string {
  const m = audit.geo!.model;
  const sub: Array<[string, string]> = [["overview", "Scores"], ["fixes", "Fix plan"]];
  if (parts.share) sub.push(["share", "Sharing"]);
  if (parts.pages) sub.push(["pages", "Pages"]);
  if (parts.health) sub.push(["health", "Site health"]);
  sub.push(["crawlers", "Crawlers"]);
  return `<section id="geo" aria-labelledby="geo-h"><div class="sec-head eo-head"><div><p class="eyebrow">AI answer engines</p><h2 id="geo-h">GEO</h2><p>The geo_score checks on ${plural(m.stats.pagesAudited, "page", "pages")} of the crawl, chosen from all sections of the site. The overall score here is the mean of the GEO score and the page SEO score of these pages.</p></div></div>
<nav class="subnav" aria-label="GEO sections">${sub.map(([id, label]) => `<a href="#${id}">${label}</a>`).join("")}</nav>
<div class="eo-sub">
${[parts.overview, parts.fixPlan, parts.share, parts.pages, parts.health, parts.crawlers].filter(Boolean).join("\n")}
</div></section>`;
}

function aboutSection(audit: EoAudit): string {
  const c = audit.crawl;
  const m = audit.geo?.model;
  const method = [
    "An EO audit has two parts. The SEO part is a crawl of the site without a browser. The crawl reads the HTML that the server sends, obeys robots.txt and checks each URL against the crawl issue rules. The crawl health score counts the affected URLs. It does not predict rankings.",
    ...(m ? ["The GEO part audits a sample of the indexable HTML pages of the crawl with the geo_score checks.", ...m.methodology] : []),
  ];
  const meta: Array<[string, string]> = [
    ["Report", audit.geo ? "EO audit: SEO and GEO" : "EO audit: SEO only"],
    ["Start URL", link(c.startUrl)],
    ["Generated", `<time datetime="${esc(c.startedAt)}" data-local>${esc(c.startedAt)}</time>`],
    ["Crawl", `${esc(plural(c.pagesCrawled, "URL", "URLs"))} in ${esc(num(Math.round(c.durationMs / 1000)))} s`],
    ["Tool", `eo-audit-mcp ${esc(VERSION)}`],
  ];
  const notes = [...(audit.geoError && !audit.seoOnly ? [audit.geoError] : []), ...(m?.notes ?? [])];
  return renderAbout({ method, notes, meta, keys: Boolean(audit.geo) });
}

/** Render the EO audit report of a crawl, with the GEO part when the audit has it. */
export function renderEoAuditHtml(audit: EoAudit): string {
  const c = audit.crawl;
  const parts = audit.geo ? renderReportParts(audit.geo.model) : null;
  const geoAvg = audit.geo?.site.averages.geo ?? null;
  const title = parts
    ? `${c.siteHost} · crawl health ${c.summary.health}/100 · GEO ${geoAvg === null ? "no score" : `${geoAvg}/100`} · EO audit`
    : `${c.siteHost} · crawl health ${c.summary.health}/100 · EO audit — SEO only`;
  const nav: Array<[string, string]> = [["summary", "Overview"], ["seo", "SEO"]];
  if (parts) nav.push(["geo", "GEO"]);
  nav.push(["about", "About"]);
  const sections = [summarySection(audit, parts), seoSection(audit), parts ? geoSection(audit, parts) : "", aboutSection(audit)].filter(Boolean).join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${eoReportCsp()}">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<meta name="generator" content="eo-audit-mcp ${esc(VERSION)}">
<title>${esc(title)}</title>
<style>${MIN_CSS}${SEO_CSS}${MIN_EO_CSS}</style>
<script>${HEAD_JS}</script>
</head>
<body>
${SPRITE}
<a class="skip" href="#main">Skip to content</a>
${renderTopbar(c.siteHost, `<span class="kind">EO audit${parts ? "" : " · SEO only"}</span>`, nav, { patches: parts !== null })}
<main id="main" class="wrap" tabindex="-1">
${sections}
</main>
<footer><div class="wrap"><span>Generated by eo-audit-mcp ${esc(VERSION)}</span><span>The crawl does not run JavaScript. Scores are a guide, not a guarantee of rankings or AI citations.</span></div></footer>
<div id="live" class="sr-only" aria-live="polite" role="status"></div>
<script type="application/json" id="data">${parts ? parts.data : "{}"}</script>
<script>${BODY_JS}</script>
<script>${SEO_JS}</script>
</body>
</html>
`;
}
