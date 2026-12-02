/**
 * The SEO part of the EO audit report. It has the issue tree and the URL table of a crawl, the styles of
 * these sections and their client script. eo-html.ts puts the parts into one document with the GEO part.
 *
 * Security rules:
 * - Every title, URL and issue text can come from a hostile site. The renderer escapes each one for its context.
 * - Only http and https URLs become links. Other URLs show as text.
 * - The client script never writes site data as markup. It only sorts, hides and shows elements that the
 *   server made.
 *
 * The sections work without JavaScript. The script adds the sort, the filters and the search.
 */

import { escapeHtml, safeHref, sha256 } from "./html.js";
import type { CrawlReport } from "../crawl/run.js";
import type { CrawlIssue, CrawlRecord, IssueSeverity } from "../crawl/types.js";

const esc = escapeHtml;

/** The maximum number of rows in the URL table. A larger crawl shows the first rows and a note. */
export const MAX_TABLE_ROWS = 5000;

// ---------------------------------------------------------------------------------------------
// Client script
// ---------------------------------------------------------------------------------------------

const BODY_JS_SRC = String.raw`(function(){
"use strict";
var d=document;
function $(s,c){return (c||d).querySelector(s);}
function $$(s,c){return Array.prototype.slice.call((c||d).querySelectorAll(s));}
/* Issue filter by severity */
var sev={error:true,warning:true,notice:true};
function applyIssues(){
$$("details.issue").forEach(function(i){i.hidden=!sev[i.getAttribute("data-sev")];});
$$("details.area").forEach(function(a){
var any=$$("details.issue",a).some(function(i){return !i.hidden;});
a.hidden=!any;
});
}
$$("button[data-sev]").forEach(function(b){
b.addEventListener("click",function(){
var k=b.getAttribute("data-sev");sev[k]=!sev[k];
b.setAttribute("aria-pressed",sev[k]?"true":"false");applyIssues();
});
});
var expand=$("#expand-issues");
if(expand)expand.addEventListener("click",function(){
var open=expand.getAttribute("aria-pressed")!=="true";
expand.setAttribute("aria-pressed",open?"true":"false");
expand.querySelector(".btn-label").textContent=open?"Collapse all":"Expand all";
$$("details.area, details.issue").forEach(function(x){x.open=open;});
});
/* Deep links to issues */
function openIssue(){
var id="";try{id=decodeURIComponent(location.hash.slice(1));}catch(e){return;}
if(!id)return;
var el=d.getElementById(id);if(!el||!el.classList.contains("issue"))return;
var p=el;while(p){if(p.tagName==="DETAILS")p.open=true;p=p.parentElement;}
el.hidden=false;var ar=el.closest("details.area");if(ar)ar.hidden=false;
el.scrollIntoView({block:"start"});
}
window.addEventListener("hashchange",openIssue);
openIssue();
/* URL table: sort, filter, search */
var table=$("#urls");
if(table){
var body=$("tbody",table);
var rows=$$("tr",body);
var qIn=$("#q"),stSel=$("#f-status"),ixSel=$("#f-index"),count=$("#row-count"),empty=$("#row-empty");
var sortKey=null,sortDir=1;
function visible(){
var q=qIn.value.trim().toLowerCase(),st=stSel.value,ix=ixSel.value,n=0;
rows.forEach(function(r){
var ok=(!q||r.getAttribute("data-q").indexOf(q)>-1)&&(st==="all"||r.getAttribute("data-g")===st)&&(ix==="all"||r.getAttribute("data-ix")===ix);
r.hidden=!ok;if(ok)n++;
});
count.textContent=n+" of "+rows.length+" URLs";
empty.hidden=n!==0;
}
function sortBy(k,t){
if(sortKey===k)sortDir=-sortDir;else{sortKey=k;sortDir=1;}
rows.sort(function(a,b){
var x=a.getAttribute("data-"+k),y=b.getAttribute("data-"+k);
if(t==="n"){x=parseFloat(x);y=parseFloat(y);var nx=isNaN(x),ny=isNaN(y);if(nx||ny)return nx&&ny?0:nx?1:-1;return (x-y)*sortDir;}
return x.localeCompare(y)*sortDir;
});
rows.forEach(function(r){body.appendChild(r);});
$$("th[data-k]",table).forEach(function(th){th.setAttribute("aria-sort",th.getAttribute("data-k")===k?(sortDir===1?"ascending":"descending"):"none");});
}
$$("th[data-k] button",table).forEach(function(b){
b.addEventListener("click",function(){var th=b.parentNode;sortBy(th.getAttribute("data-k"),th.getAttribute("data-t"));});
});
[qIn,stSel,ixSel].forEach(function(el){el.addEventListener("input",visible);el.addEventListener("change",visible);});
visible();
}
})();`;

/** The body script without comment lines and indentation. The same rule as in html.ts. */
const BODY_JS = BODY_JS_SRC.replace(/^\/\*.*\*\/$/gm, "").replace(/\n\s*/g, "\n").replace(/([;{,])\n/g, "$1");

/** The sha256 hash of the SEO script, for the Content-Security-Policy of the document. */
export const SEO_JS_HASH = sha256(BODY_JS);
export const SEO_JS = BODY_JS;

// ---------------------------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------------------------

/**
 * The styles of the SEO sections. Each rule starts with `.seo`, so that the rules do not change the GEO
 * sections. The document gets the base styles and the color tokens from html.ts.
 */
const CSS = `
.seo{--be:var(--b-f);--bw:var(--b-c);--bn:var(--accent-bg);--te:var(--t-f);--tw:var(--t-c);--tn:var(--accent)}
.seo .split{display:flex;height:10px;border-radius:99px;overflow:hidden;background:var(--surface-2);margin-top:10px}
.seo .split i{display:block;height:100%}
.seo .slegend{display:flex;flex-wrap:wrap;gap:6px 16px;margin-top:10px;font-size:13px;color:var(--muted)}
.seo .slegend .sdot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;vertical-align:0}
.seo .c2{background:var(--g-a)}.seo .c3{background:var(--g-c)}.seo .c4{background:var(--g-f)}.seo .c5{background:var(--g-d)}.seo .cx{background:var(--subtle)}
.seo .schips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.seo .schip{height:30px;padding:0 11px;border-radius:99px;border:1px solid var(--border);background:var(--surface);font-size:13px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;color:var(--muted)}
.seo .schip:hover{color:var(--text);border-color:var(--border-strong)}
.seo .schip[aria-pressed="true"]{background:var(--surface-2);color:var(--text);border-color:var(--border-strong)}
.seo .schip[aria-pressed="false"]{opacity:.55}
.seo .sev{display:inline-flex;align-items:center;height:22px;padding:0 9px;border-radius:99px;font-size:12px;font-weight:600;flex:none;text-transform:capitalize}
.seo .sev-error{background:var(--be);color:var(--te)}.seo .sev-warning{background:var(--bw);color:var(--tw)}.seo .sev-notice{background:var(--bn);color:var(--tn)}
.seo .scount{font-variant-numeric:tabular-nums;color:var(--muted);font-size:13px;flex:none}
.seo details.area{margin-bottom:10px}
.seo details.area>summary{display:flex;align-items:center;gap:12px;padding:12px 16px;cursor:pointer;list-style:none;font-weight:600}
.seo details>summary::-webkit-details-marker{display:none}
.seo details.area>summary::before,.seo details.issue>summary::before{content:"";width:7px;height:7px;border-right:1.6px solid var(--muted);border-bottom:1.6px solid var(--muted);transform:rotate(-45deg);flex:none;transition:transform .12s}
.seo details[open]>summary::before{transform:rotate(45deg)}
.seo details.area>summary .name{flex:1;min-width:0}
.seo .area-body{border-top:1px solid var(--border)}
.seo details.issue{border-top:1px solid var(--border)}
.seo details.issue:first-child{border-top:0}
.seo details.issue>summary{display:flex;align-items:center;gap:10px;padding:10px 16px 10px 28px;cursor:pointer;list-style:none}
.seo details.issue>summary .t{flex:1;min-width:0;overflow-wrap:anywhere}
.seo .issue-body{padding:4px 16px 16px 46px;color:var(--muted);font-size:14px}
.seo .issue-body .ifix{margin-top:8px;color:var(--text)}
.seo .issue-body .iid{font-family:var(--mono);font-size:12px;color:var(--subtle);margin-top:8px}
.seo .urllist{list-style:none;margin:10px 0 0;padding:0;font-family:var(--mono);font-size:12.5px;max-height:320px;overflow:auto;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--sunken)}
.seo .urllist li{padding:4px 10px;border-top:1px solid var(--border);overflow-wrap:anywhere}
.seo .urllist li:first-child{border-top:0}
.seo .urllist .more{color:var(--subtle);font-family:inherit}
.seo .snone{padding:20px;color:var(--muted)}
.seo .controls{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:12px}
.seo .controls input[type=search],.seo .controls select{height:34px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface);padding:0 10px;font-size:14px}
.seo .controls input[type=search]{flex:1 1 260px;min-width:0}
.seo .tablewrap{overflow:auto;max-height:720px}
.seo table{width:100%;border-collapse:collapse;font-size:13.5px}
.seo th,.seo td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--border);vertical-align:top}
.seo th{font-weight:600;color:var(--muted);background:var(--surface-2);white-space:nowrap;position:sticky;top:0;z-index:1}
.seo th button{all:unset;cursor:pointer;display:inline-flex;gap:4px;align-items:center}
.seo th button:hover{color:var(--text)}
.seo th button:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.seo th[aria-sort="ascending"] button::after{content:"\\2191"}
.seo th[aria-sort="descending"] button::after{content:"\\2193"}
.seo td.num,.seo th.num{text-align:right;font-variant-numeric:tabular-nums}
.seo td.u{max-width:340px;overflow-wrap:anywhere;font-family:var(--mono);font-size:12.5px}
.seo td.ti{max-width:300px;overflow-wrap:anywhere}
.seo tbody tr:hover{background:var(--surface-2)}
.seo .st{display:inline-block;min-width:34px;text-align:center;padding:1px 7px;border-radius:99px;font-weight:600;font-size:12px;font-variant-numeric:tabular-nums}
.seo .st-2{background:var(--b-a);color:var(--t-a)}.seo .st-3{background:var(--b-c);color:var(--t-c)}.seo .st-4{background:var(--b-f);color:var(--t-f)}.seo .st-5{background:var(--b-d);color:var(--t-d)}.seo .st-x{background:var(--surface-2);color:var(--muted)}
.seo .snote{padding:12px 16px;color:var(--muted);font-size:13px}
@media (max-width:680px){.seo .issue-body{padding-left:28px}}
@media print{.seo .controls{display:none}.seo details>*{display:block}.seo .tablewrap{max-height:none}}
`;
/** The SEO styles without comments and line breaks. */
export const SEO_CSS = CSS.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s*\n\s*/g, "").replace(/;}/g, "}");

// ---------------------------------------------------------------------------------------------
// Markup
// ---------------------------------------------------------------------------------------------

const SEVERITIES: IssueSeverity[] = ["error", "warning", "notice"];
const SEV_RANK: Record<IssueSeverity, number> = { error: 0, warning: 1, notice: 2 };

export const num = (n: number): string => n.toLocaleString("en-US");
export const plural = (n: number, one: string, many: string): string => `${num(n)} ${n === 1 ? one : many}`;

/** The status group of a record: 2xx, 3xx, 4xx, 5xx, "blocked" (robots.txt, no request) or "err" (no response). */
function statusGroup(r: CrawlRecord): "2xx" | "3xx" | "4xx" | "5xx" | "blocked" | "err" {
  if (r.blockedByRobots) return "blocked";
  const s = r.status;
  if (s === null) return "err";
  if (s >= 200 && s < 300) return "2xx";
  if (s >= 300 && s < 400) return "3xx";
  if (s >= 400 && s < 500) return "4xx";
  if (s >= 500 && s < 600) return "5xx";
  return "err";
}

const GROUP_CLASS = { "2xx": "c2", "3xx": "c3", "4xx": "c4", "5xx": "c5", blocked: "cx", err: "cx" } as const;
const GROUP_LABEL = { "2xx": "2xx OK", "3xx": "3xx Redirect", "4xx": "4xx Client error", "5xx": "5xx Server error", blocked: "Blocked by robots.txt", err: "No response" } as const;
const GROUP_ORDER = ["2xx", "3xx", "4xx", "5xx", "blocked", "err"] as const;

/** The element id of the block of an issue. */
export function issueDomId(id: string): string {
  return `issue-${id.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "x"}`;
}

function urlText(url: string): string {
  const href = safeHref(url);
  if (href === null) return esc(url);
  return `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer nofollow">${esc(url)}</a>`;
}

/** The status bar of the crawl: one colored part and one legend item for each status group. */
export function statusBar(report: CrawlReport): string {
  const counts: Record<string, number> = { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0, blocked: 0, err: 0 };
  for (const r of report.records) counts[statusGroup(r)]!++;
  const total = Math.max(1, report.records.length);
  const present = GROUP_ORDER.filter((g) => counts[g]! > 0);
  const bar = present
    .map((g) => `<i class="${GROUP_CLASS[g]}" style="width:${((counts[g]! / total) * 100).toFixed(2)}%" title="${GROUP_LABEL[g]}: ${counts[g]}"></i>`)
    .join("");
  const legend = present.map((g) => `<span><span class="sdot ${GROUP_CLASS[g]}"></span>${GROUP_LABEL[g]}: ${num(counts[g]!)}</span>`).join("");
  return `<div class="split" role="img" aria-label="Status codes">${bar}</div><div class="slegend">${legend}</div>`;
}

/** The number of issue types for each severity. */
export function severityCounts(issues: readonly CrawlIssue[]): Record<IssueSeverity, number> {
  const c = { error: 0, warning: 0, notice: 0 };
  for (const i of issues) c[i.severity]++;
  return c;
}

function issueBlock(i: CrawlIssue): string {
  const shown = i.urls.length;
  const more = i.count - shown;
  const list = shown
    ? `<ul class="urllist">${i.urls.map((u) => `<li>${urlText(u)}</li>`).join("")}${more > 0 ? `<li class="more">and ${num(more)} more</li>` : ""}</ul>`
    : "";
  return `<details class="issue" id="${esc(issueDomId(i.id))}" data-sev="${i.severity}"><summary><span class="sev sev-${i.severity}">${i.severity}</span><span class="t">${esc(i.title)}</span><span class="scount">${plural(i.count, "URL", "URLs")}</span></summary>
<div class="issue-body"><p>${esc(i.description)}</p><p class="ifix"><strong>Fix:</strong> ${esc(i.fix)}</p>${list}<p class="iid">${esc(i.id)}</p></div></details>`;
}

/** The issue tree: the issues by area, the areas with the most errors first. */
export function issuesSection(report: CrawlReport): string {
  const head = (p: string, tools = "") => `<div class="sec-head"><div><h3 class="sub-h" id="seo-issues-h">Issues</h3>${p}</div>${tools}</div>`;
  if (report.issues.length === 0) {
    return `<section id="seo-issues" aria-labelledby="seo-issues-h">${head("")}<div class="card snone">No issues found.</div></section>`;
  }
  const areas = new Map<string, CrawlIssue[]>();
  for (const i of report.issues) areas.set(i.area, [...(areas.get(i.area) ?? []), i]);
  const rank = (list: CrawlIssue[]): number[] => [0, 1, 2].map((s) => -list.filter((i) => SEV_RANK[i.severity] === s).length);
  const ordered = [...areas.entries()].sort(([an, a], [bn, b]) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let k = 0; k < 3; k++) if (ra[k] !== rb[k]) return ra[k]! - rb[k]!;
    return an.localeCompare(bn);
  });
  const sevCounts = severityCounts(report.issues);
  const chips = SEVERITIES.map(
    (s) => `<button type="button" class="schip js-only" data-sev="${s}" aria-pressed="true"><span class="sev sev-${s}">${s}</span>${sevCounts[s]}</button>`,
  ).join("");
  const groups = ordered
    .map(([area, list], n) => {
      const c = severityCounts(list);
      const badges = SEVERITIES.filter((s) => c[s] > 0)
        .map((s) => `<span class="sev sev-${s}">${c[s]} ${s}${c[s] === 1 ? "" : "s"}</span>`)
        .join("");
      return `<details class="card area"${n < 2 ? " open" : ""}><summary><span class="name">${esc(area)}</span>${badges}</summary><div class="area-body">${list.map(issueBlock).join("")}</div></details>`;
    })
    .join("\n");
  const tools = `<div class="schips">${chips}<button type="button" class="btn js-only" id="expand-issues" aria-pressed="false"><span class="btn-label">Expand all</span></button></div>`;
  return `<section id="seo-issues" aria-labelledby="seo-issues-h">
${head(`<p>${plural(report.issues.length, "issue", "issues")} in ${plural(areas.size, "area", "areas")}. Select an issue to see the affected URLs.</p>`, tools)}
${groups}
</section>`;
}

function urlRow(r: CrawlRecord): string {
  const g = statusGroup(r);
  const status = r.blockedByRobots ? "blocked" : r.status === null ? "err" : String(r.status);
  const title = r.title ?? "";
  const q = `${r.url} ${title}`.toLowerCase();
  const ms = r.responseMs === null ? "" : String(Math.round(r.responseMs));
  const stCls = g === "2xx" ? "st-2" : g === "3xx" ? "st-3" : g === "4xx" ? "st-4" : g === "5xx" ? "st-5" : "st-x";
  const why = r.indexable ? "" : r.indexabilityReason ? ` title="${esc(r.indexabilityReason)}"` : "";
  return `<tr data-q="${esc(q)}" data-g="${g}" data-ix="${r.indexable ? "yes" : "no"}" data-status="${r.status ?? ""}" data-title="${esc(title.toLowerCase())}" data-url="${esc(r.url.toLowerCase())}" data-words="${r.wordCount}" data-depth="${r.depth}" data-in="${r.inlinks}" data-ms="${ms}"><td class="u">${urlText(r.url)}</td><td><span class="st ${stCls}"${r.error ? ` title="${esc(r.error)}"` : ""}>${esc(status)}</span></td><td${why}>${r.indexable ? "Yes" : "No"}</td><td class="ti">${title ? esc(title) : '<span class="muted">none</span>'}</td><td class="num">${num(r.wordCount)}</td><td class="num">${r.depth}</td><td class="num">${num(r.inlinks)}</td><td class="num">${ms === "" ? "" : num(Number(ms))}</td></tr>`;
}

/** The URL table with a sort, status and indexability filters and a search. */
export function urlsSection(report: CrawlReport): string {
  const records = report.records.slice(0, MAX_TABLE_ROWS);
  const groupsPresent = GROUP_ORDER.filter((g) => report.records.some((r) => statusGroup(r) === g));
  const th = (k: string, t: "s" | "n", label: string, cls = ""): string =>
    `<th data-k="${k}" data-t="${t}" aria-sort="none"${cls ? ` class="${cls}"` : ""}><button type="button">${label}</button></th>`;
  const capped = report.records.length > records.length ? `<p class="snote">The table shows the first ${num(records.length)} of ${num(report.records.length)} URLs. Use the CSV or JSON export for all URLs.</p>` : "";
  return `<section id="seo-urls" aria-labelledby="seo-urls-h">
<div class="sec-head"><div><h3 class="sub-h" id="seo-urls-h">URLs</h3><p>Sort a column with its heading. Search covers the URL and the title.</p></div></div>
<div class="controls js-only">
<input type="search" id="q" placeholder="Search URL or title" aria-label="Search URL or title">
<select id="f-status" aria-label="Filter by status"><option value="all">All statuses</option>${groupsPresent.map((g) => `<option value="${g}">${GROUP_LABEL[g]}</option>`).join("")}</select>
<select id="f-index" aria-label="Filter by indexability"><option value="all">Indexable and not</option><option value="yes">Indexable</option><option value="no">Not indexable</option></select>
<span class="muted" id="row-count" aria-live="polite"></span>
</div>
<div class="card tablewrap"><table id="urls"><thead><tr>${th("url", "s", "URL")}${th("status", "n", "Status")}<th>Indexable</th>${th("title", "s", "Title")}${th("words", "n", "Words", "num")}${th("depth", "n", "Depth", "num")}${th("in", "n", "Inlinks", "num")}${th("ms", "n", "Response ms", "num")}</tr></thead>
<tbody>${records.map(urlRow).join("\n")}</tbody></table>
<p class="snote" id="row-empty" hidden>No URL matches the filters.</p>${capped}</div>
</section>`;
}
