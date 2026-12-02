/**
 * The HTML renderer of the report. It makes one self-contained HTML document from a ReportModel.
 *
 * Security rules:
 * - Every model string can come from a hostile site. The renderer escapes each one for its context.
 * - Only http and https URLs become links. Other URLs show as text.
 * - The page loads nothing from the network by default. A Content-Security-Policy permits only the
 *   two inline scripts of this module, by their sha256 hash.
 * - Share preview images load only when the reader asks for them. The markup has no `src` attribute
 *   for these images, only `data-src` (https URLs only). The client script copies the value on request.
 * - The client script never writes model data as markup. It reads the JSON data block and changes
 *   elements that the server made.
 *
 * The page works without JavaScript. The script adds filters, the "done" state, copy and download.
 */
import { createHash } from "node:crypto";
import { checkTitle } from "./model.js";
import type {
  CrawlerCell,
  GateStatus,
  ReportCrawler,
  ReportDuplicate,
  ReportFix,
  ReportGate,
  ReportHreflang,
  ReportLinks,
  ReportModel,
  ReportPage,
  ReportShare,
} from "./model.js";
import type { Grade } from "../scoring.js";
import type { Impact } from "../types.js";

// ---------------------------------------------------------------------------------------------
// Escape and format helpers
// ---------------------------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Escapes a string for HTML text and for a quoted attribute value. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);
}

const esc = escapeHtml;

/** Returns the URL when its scheme is http or https. Otherwise returns null. */
export function safeHref(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/** A link for a safe URL, or plain text for all other URLs. */
function link(url: string, label: string, cls = ""): string {
  const href = safeHref(url);
  const c = cls ? ` class="${cls}"` : "";
  if (href === null) return `<span${c}>${esc(label)}</span>`;
  return `<a${c} href="${esc(href)}" target="_blank" rel="noopener noreferrer nofollow">${esc(label)}</a>`;
}

/** JSON for a script block. With these escapes, the text cannot close the block or break a JS parser. */
export function jsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function gradeOf(score: number): Grade {
  if (score >= 90) return "A";
  if (score >= 75) return "B";
  if (score >= 60) return "C";
  if (score >= 40) return "D";
  return "F";
}

function num(n: number): string {
  return String(Math.round(n));
}

function fmtGain(g: number): string {
  if (g >= 10) return String(Math.round(g));
  const r = Math.round(g * 10) / 10;
  return r === 0 && g > 0 ? "<0.1" : String(r);
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A safe value for an id attribute. Only letters, digits, "-" and "_" stay. */
function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "x";
}

// ---------------------------------------------------------------------------------------------
// Icons: one inline SVG sprite, and <use> references to it (16 px, stroke = currentColor)
// ---------------------------------------------------------------------------------------------

const ICON_PATHS = {
  check: '<path d="M3.5 8.5l3 3 6-7"/>',
  x: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>',
  partial: '<circle cx="8" cy="8" r="5.5"/><path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor" stroke="none"/>',
  unknown: '<circle cx="8" cy="8" r="5.5"/><path d="M6.4 6.4a1.6 1.6 0 1 1 2.2 1.5c-.4.2-.6.5-.6.9v.3"/><path d="M8 11.1v.01"/>',
  dash: '<path d="M4.5 8h7"/>',
  sun: '<circle cx="8" cy="8" r="2.75"/><path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M3.6 12.4l1.05-1.05M11.35 4.65l1.05-1.05"/>',
  moon: '<path d="M13 9.6A5.5 5.5 0 0 1 6.4 3a5.5 5.5 0 1 0 6.6 6.6z"/>',
  system: '<rect x="2" y="3" width="12" height="8" rx="1.5"/><path d="M5.5 13.5h5M8 11v2.5"/>',
  print: '<path d="M4.5 6V2.5h7V6"/><rect x="2" y="6" width="12" height="5.5" rx="1.25"/><path d="M4.5 9.5h7V14h-7z"/>',
  expand: '<path d="M5 6l3-3 3 3M5 10l3 3 3-3"/>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/>',
  download: '<path d="M8 2.5v8M4.75 7.5L8 10.75l3.25-3.25M3 13.5h10"/>',
  link: '<path d="M6.75 9.25a2.5 2.5 0 0 0 3.5 0l2-2a2.5 2.5 0 0 0-3.5-3.5l-.6.6M9.25 6.75a2.5 2.5 0 0 0-3.5 0l-2 2a2.5 2.5 0 0 0 3.5 3.5l.6-.6"/>',
  search: '<circle cx="7" cy="7" r="4.25"/><path d="M10.25 10.25L13.5 13.5"/>',
  chevron: '<path d="M6 4l4 4-4 4"/>',
  arrow: '<path d="M2.75 8h10.5M9.25 4l4 4-4 4"/>',
  info: '<circle cx="8" cy="8" r="5.75"/><path d="M8 7.25v3.5M8 5.25v.01"/>',
  warn: '<path d="M8 2.5l6 10.5H2z"/><path d="M8 6.5v3M8 11.25v.01"/>',
  image: '<rect x="2.25" y="3" width="11.5" height="10" rx="1.75"/><circle cx="6" cy="6.75" r="1.25"/><path d="M13.75 10.75l-3.25-3.25-6.75 5.5"/>',
  pen: '<path d="M10.25 3.25l2.5 2.5L6 12.5H3.5V10z"/><path d="M8.75 4.75l2.5 2.5"/>',
  layout: '<rect x="2.5" y="2.5" width="11" height="11" rx="1.5"/><path d="M2.5 6h11M6.25 6v7.5"/>',
  server: '<rect x="2.5" y="2.5" width="11" height="4.75" rx="1.25"/><rect x="2.5" y="8.75" width="11" height="4.75" rx="1.25"/><path d="M5 4.9h.01M5 11.1h.01"/>',
} as const;

type IconName = keyof typeof ICON_PATHS;

export const SPRITE = `<svg width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false">${Object.entries(ICON_PATHS)
  .map(([name, paths]) => `<symbol id="i-${name}" viewBox="0 0 16 16">${paths}</symbol>`)
  .join("")}</svg>`;

function icon(name: IconName, cls = "i"): string {
  return `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

const I = {
  check: icon("check"),
  x: icon("x"),
  partial: icon("partial"),
  unknown: icon("unknown"),
  dash: icon("dash"),
  sun: icon("sun"),
  moon: icon("moon"),
  system: icon("system"),
  print: icon("print"),
  expand: icon("expand"),
  copy: icon("copy"),
  download: icon("download"),
  link: icon("link"),
  search: icon("search"),
  chevron: icon("chevron", "i chev"),
  info: icon("info"),
  warn: icon("warn"),
  image: icon("image"),
  pen: icon("pen"),
  layout: icon("layout"),
  server: icon("server"),
  arrow: icon("arrow", "i wi-arrow"),
  mark:'<svg class="logo" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" focusable="false"><circle cx="10" cy="10" r="7.5" fill="none" stroke="currentColor" stroke-width="2" opacity=".25"/><path d="M10 2.5a7.5 7.5 0 0 1 7.5 7.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="10" cy="10" r="2.25" fill="currentColor"/></svg>',
};

const GATE_ICON: Record<GateStatus, string> = { pass: I.check, partial: I.partial, fail: I.x, unknown: I.unknown };
const GATE_TEXT: Record<GateStatus, string> = { pass: "Pass", partial: "Partial", fail: "Fail", unknown: "Unknown" };
const CELL_ICON: Record<CrawlerCell, string> = { allowed: I.check, blocked: I.x, unknown: I.unknown, "not-tested": I.dash };
const CELL_TEXT: Record<CrawlerCell, string> = { allowed: "Allowed", blocked: "Blocked", unknown: "Unknown", "not-tested": "Not tested" };
const IMPACT_RANK: Record<Impact, number> = { high: 0, medium: 1, low: 2 };

const VERDICT: Record<Grade, [string, string]> = {
  A: ["Ready for AI answers", "Answer engines and search can reach, read and quote this content. Keep it that way."],
  B: ["Good, with a few gaps", "Answer engines can use this content. A few missing signals keep it from being a first-choice source."],
  C: ["Fair: reachable, but thin on signals", "Answer engines can reach the content, but key trust and structure signals are missing."],
  D: ["Weak: important gaps", "Access or content gaps make it unlikely that answer engines quote this content."],
  F: ["Not ready", "Answer engines will probably skip or misread this content. Start with the top fixes."],
};

// ---------------------------------------------------------------------------------------------
// Client scripts. They contain no model data, so their hashes are constant.
// ---------------------------------------------------------------------------------------------

/** Runs in <head>: it sets the theme before the first paint and marks that JavaScript runs. */
export const HEAD_JS = String.raw`(function(){var r=document.documentElement;r.classList.add("js");var t=null;try{var m=/[?&]theme=(light|dark|system)\b/.exec(location.search);t=m?m[1]:localStorage.getItem("eo-audit:theme")}catch(e){}if(t==="light"||t==="dark")r.setAttribute("data-theme",t);})();`;

const BODY_JS_SRC = String.raw`(function(){
"use strict";
var d=document,root=d.documentElement;
var data={};
try{data=JSON.parse(d.getElementById("data").textContent||"{}")||{};}catch(e){data={};}
var fixData=data.fixes||{};
function $(s,c){return (c||d).querySelector(s);}
function $$(s,c){return Array.prototype.slice.call((c||d).querySelectorAll(s));}
function sget(k){try{return window.localStorage.getItem(k);}catch(e){return null;}}
function sset(k,v){try{if(v===null)window.localStorage.removeItem(k);else window.localStorage.setItem(k,v);}catch(e){}}
var live=$("#live");
function announce(msg){if(!live)return;live.textContent="";setTimeout(function(){live.textContent=msg;},30);}

/* Theme */
var THEMES=["system","light","dark"];
var NAMES={system:"System",light:"Light",dark:"Dark"};
var themeBtn=$("#theme-btn");
var theme=root.getAttribute("data-theme")||"system";
function applyTheme(t,save){
  theme=t;
  if(t==="light"||t==="dark")root.setAttribute("data-theme",t);else root.removeAttribute("data-theme");
  if(themeBtn){
    themeBtn.setAttribute("data-mode",t);
    var l=$(".btn-label",themeBtn);if(l)l.textContent=NAMES[t];
    themeBtn.setAttribute("aria-label","Theme: "+NAMES[t]+". Select to change.");
  }
  if(save)sset("eo-audit:theme",t==="system"?null:t);
}
applyTheme(theme,false);
if(themeBtn)themeBtn.addEventListener("click",function(){
  var n=THEMES[(THEMES.indexOf(theme)+1)%THEMES.length];applyTheme(n,true);announce("Theme: "+NAMES[n]);
});
var printBtn=$("#print-btn");
if(printBtn)printBtn.addEventListener("click",function(){window.print();});

/* Local time */
$$("time[data-local]").forEach(function(t){
  var v=new Date(t.getAttribute("datetime")||"");
  if(!isNaN(v.getTime())){try{t.textContent=v.toLocaleString(undefined,{dateStyle:"medium",timeStyle:"short"});}catch(e){t.textContent=v.toLocaleString();}}
});

/* Gate popovers: one open at a time; outside click and Escape close them */
var gates=$$("details.gate");
gates.forEach(function(g){g.addEventListener("toggle",function(){if(g.open)gates.forEach(function(o){if(o!==g)o.open=false;});});});
d.addEventListener("click",function(ev){gates.forEach(function(g){if(g.open&&!g.contains(ev.target))g.open=false;});});

/* Patches: expand all, copy, download */
var patches=$$("details.patch");
var expandBtn=$("#expand-btn");
function syncExpand(){
  if(!expandBtn)return;
  var all=patches.length>0&&patches.every(function(p){return p.open;});
  expandBtn.setAttribute("aria-pressed",all?"true":"false");
  var l=$(".btn-label",expandBtn);if(l)l.textContent=all?"Collapse patches":"Expand patches";
}
function toggleAll(){
  var open=!patches.every(function(p){return p.open;});
  patches.forEach(function(p){p.open=open;});
  syncExpand();announce(open?"All patches expanded":"All patches collapsed");
}
patches.forEach(function(p){p.addEventListener("toggle",syncExpand);});
if(expandBtn){if(!patches.length)expandBtn.disabled=true;expandBtn.addEventListener("click",toggleAll);}
syncExpand();

function flashLabel(btn,text){
  var l=$(".btn-label",btn);if(!l)return;
  var old=btn.getAttribute("data-label")||l.textContent;btn.setAttribute("data-label",old);
  l.textContent=text;btn.classList.add("ok");
  setTimeout(function(){l.textContent=old;btn.classList.remove("ok");},1600);
}
function fallbackCopy(text){
  var ta=d.createElement("textarea");ta.value=text;ta.setAttribute("readonly","");
  ta.style.position="fixed";ta.style.top="-1000px";ta.style.opacity="0";d.body.appendChild(ta);ta.select();
  var ok=false;try{ok=d.execCommand("copy");}catch(e){ok=false;}
  d.body.removeChild(ta);return ok;
}
$$("[data-copy]").forEach(function(btn){
  btn.hidden=false;
  btn.addEventListener("click",function(){
    var f=fixData[btn.getAttribute("data-copy")];if(!f||!f.patch)return;
    var text=f.patch.content;
    function done(ok){flashLabel(btn,ok?"Copied":"Copy failed");announce(ok?"Patch copied to clipboard":"Copy failed. Select the text and copy it by hand.");}
    if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(text).then(function(){done(true);},function(){done(fallbackCopy(text));});}
    else done(fallbackCopy(text));
  });
});
$$("[data-download]").forEach(function(btn){
  btn.hidden=false;
  btn.addEventListener("click",function(){
    var f=fixData[btn.getAttribute("data-download")];if(!f||!f.patch)return;
    var name=String(f.patch.filename||"patch.txt").replace(/[\\/:*?"<>|\u0000-\u001f]+/g,"_").slice(0,120)||"patch.txt";
    var url=URL.createObjectURL(new Blob([f.patch.content],{type:"text/plain;charset=utf-8"}));
    var a=d.createElement("a");a.href=url;a.download=name;d.body.appendChild(a);a.click();d.body.removeChild(a);
    setTimeout(function(){URL.revokeObjectURL(url);},2000);
    flashLabel(btn,"Saved");announce("Downloaded "+name);
  });
});

/* Done state, progress and projected score */
var cards=$$("article.fix");
var storeKey="eo-audit:done:"+(data.storageKey||"");
var doneMap={};
try{doneMap=JSON.parse(sget(storeKey)||"{}")||{};}catch(e){doneMap={};}
var progBar=$("#progress-bar"),progText=$("#progress-text"),projText=$("#projected"),progWrap=$("#progress");
function updateProgress(){
  var total=cards.length,n=0,gain=0;
  cards.forEach(function(c){
    var k=c.getAttribute("data-key");
    if(doneMap[k]){n++;var f=fixData[k];if(f&&!f.unscored)gain+=Number(f.gain)||0;}
  });
  if(progBar){progBar.style.width=(total?Math.round(n/total*100):0)+"%";}
  if(progWrap){progWrap.setAttribute("aria-valuenow",String(n));progWrap.setAttribute("aria-valuetext",n+" of "+total+" fixes done");}
  if(progText)progText.textContent=(total&&n===total)?"All "+total+" done":n+" of "+total+" done";
  if(progWrap)progWrap.classList.toggle("all-done",total>0&&n===total);
  if(projText&&typeof data.overall==="number"){
    var p=Math.min(100,Math.round(data.overall+gain));
    projText.textContent=n?String(p):String(data.overall);
    var delta=$("#projected-delta");if(delta)delta.textContent=n&&p>data.overall?"+"+(p-data.overall):"";
  }
}
cards.forEach(function(c){
  var k=c.getAttribute("data-key"),cb=$("input.done-cb",c);if(!cb)return;
  cb.checked=!!doneMap[k];c.classList.toggle("is-done",cb.checked);
  cb.addEventListener("change",function(){
    if(cb.checked)doneMap[k]=1;else delete doneMap[k];
    sset(storeKey,Object.keys(doneMap).length?JSON.stringify(doneMap):null);
    c.classList.toggle("is-done",cb.checked);updateProgress();applyFilters();
  });
});
var resetDone=$("#reset-done");
if(resetDone){resetDone.hidden=false;resetDone.addEventListener("click",function(){
  doneMap={};sset(storeKey,null);
  cards.forEach(function(c){var cb=$("input.done-cb",c);if(cb)cb.checked=false;c.classList.remove("is-done");});
  updateProgress();applyFilters();announce("All fixes marked as not done");
});}
updateProgress();

/* Fix filters */
var state={cat:"all",impact:{},owner:{},patch:false,hideDone:false,q:""};
var search=$("#fix-search"),countEl=$("#fix-count"),emptyEl=$("#fix-empty");
cards.forEach(function(c){c._text=(c.textContent||"").toLowerCase().replace(/\s+/g," ");});
function anyOn(o){for(var k in o)if(o[k])return true;return false;}
function filtersActive(){return state.cat!=="all"||anyOn(state.impact)||anyOn(state.owner)||state.patch||state.hideDone||state.q!=="";}
function applyFilters(){
  var shown=0,useImpact=anyOn(state.impact),useOwner=anyOn(state.owner);
  cards.forEach(function(c){
    var ok=true;
    if(state.cat!=="all"&&c.getAttribute("data-cat")!==state.cat)ok=false;
    if(ok&&useImpact&&!state.impact[c.getAttribute("data-impact")])ok=false;
    if(ok&&useOwner&&!state.owner[c.getAttribute("data-owner")])ok=false;
    if(ok&&state.patch&&c.getAttribute("data-patch")!=="1")ok=false;
    if(ok&&state.hideDone&&c.classList.contains("is-done"))ok=false;
    if(ok&&state.q){var words=state.q.split(" ");for(var i=0;i<words.length;i++){if(words[i]&&c._text.indexOf(words[i])<0){ok=false;break;}}}
    c.hidden=!ok;if(ok)shown++;
  });
  $$(".fix-group").forEach(function(g){var vis=$$("article.fix",g).some(function(c){return !c.hidden;});g.hidden=!vis;});
  if(countEl)countEl.textContent=filtersActive()?("Showing "+shown+" of "+cards.length):(cards.length+(cards.length===1?" fix":" fixes"));
  if(emptyEl)emptyEl.hidden=shown>0||!cards.length;
  var clr=$("#fix-clear");if(clr)clr.hidden=!filtersActive();
}
function setPressed(btn,on){btn.setAttribute("aria-pressed",on?"true":"false");}
$$("[data-filter-cat]").forEach(function(b){b.addEventListener("click",function(){
  state.cat=b.getAttribute("data-filter-cat");
  $$("[data-filter-cat]").forEach(function(o){setPressed(o,o===b);});applyFilters();
});});
$$("[data-filter-impact]").forEach(function(b){b.addEventListener("click",function(){
  var k=b.getAttribute("data-filter-impact");state.impact[k]=!state.impact[k];setPressed(b,state.impact[k]);applyFilters();
});});
$$("[data-filter-owner]").forEach(function(b){b.addEventListener("click",function(){
  var k=b.getAttribute("data-filter-owner");state.owner[k]=!state.owner[k];setPressed(b,state.owner[k]);applyFilters();
});});
var patchBtn=$("[data-filter-patch]");
if(patchBtn)patchBtn.addEventListener("click",function(){state.patch=!state.patch;setPressed(patchBtn,state.patch);applyFilters();});
var hideDoneBtn=$("[data-filter-done]");
if(hideDoneBtn)hideDoneBtn.addEventListener("click",function(){state.hideDone=!state.hideDone;setPressed(hideDoneBtn,state.hideDone);applyFilters();});
if(search)search.addEventListener("input",function(){state.q=search.value.trim().toLowerCase().replace(/\s+/g," ");applyFilters();});
function clearFilters(){
  state={cat:"all",impact:{},owner:{},patch:false,hideDone:false,q:""};
  if(search)search.value="";
  $$("[data-filter-cat]").forEach(function(o){setPressed(o,o.getAttribute("data-filter-cat")==="all");});
  $$("[data-filter-impact],[data-filter-owner],[data-filter-patch],[data-filter-done]").forEach(function(o){setPressed(o,false);});
  applyFilters();
}
$$("#fix-clear,#fix-empty-clear").forEach(function(b){b.addEventListener("click",function(){clearFilters();if(search)search.focus();});});
$$(".fix-toolbar").forEach(function(t){t.hidden=false;});
applyFilters();

/* Pages table: sort, filter, expand */
var ptable=$("#pages-table");
if(ptable){
  var bodies=$$("tbody.prow",ptable);
  var sortKey="score",sortDir=-1;
  var psearch=$("#page-search"),ptype=$("#page-type"),psort=$("#page-sort"),pcount=$("#page-count"),pempty=$("#page-empty");
  function txt(tb,s){var e=$(s,tb);return e?e.textContent:"";}
  function sortVal(tb,k){if(k==="path")return txt(tb,".path").toLowerCase();var v=tb.getAttribute("data-"+k)||"";return (k==="type"||k==="path")?v.toLowerCase():Number(v);}
  function sortPages(){
    bodies.sort(function(a,b){
      var x=sortVal(a,sortKey),y=sortVal(b,sortKey);
      if(x<y)return -sortDir;if(x>y)return sortDir;
      return sortVal(a,"order")-sortVal(b,"order");
    });
    bodies.forEach(function(tb){ptable.appendChild(tb);});
    $$("th[data-sort]",ptable).forEach(function(th){
      var on=th.getAttribute("data-sort")===sortKey;
      if(on)th.setAttribute("aria-sort",sortDir>0?"ascending":"descending");else th.removeAttribute("aria-sort");
    });
    if(psort)psort.value=sortKey+":"+(sortDir>0?"asc":"desc");
  }
  $$("th[data-sort] button",ptable).forEach(function(b){b.addEventListener("click",function(){
    var k=b.parentNode.getAttribute("data-sort");
    if(k===sortKey)sortDir=-sortDir;else{sortKey=k;sortDir=(k==="type"||k==="path")?1:-1;}
    sortPages();announce("Sorted by "+b.textContent.trim()+(sortDir>0?", ascending":", descending"));
  });});
  if(psort)psort.addEventListener("change",function(){var p=psort.value.split(":");sortKey=p[0];sortDir=p[1]==="asc"?1:-1;sortPages();});
  function filterPages(){
    var q=psearch?psearch.value.trim().toLowerCase():"",t=ptype?ptype.value:"",n=0;
    bodies.forEach(function(tb){
      var ok=true;
      if(t==="__failed")ok=tb.getAttribute("data-failed")==="1";
      else if(t)ok=tb.getAttribute("data-type")===t;
      if(ok&&q)ok=(txt(tb,".path")+" "+txt(tb,".ttl")).toLowerCase().indexOf(q)>=0;
      tb.hidden=!ok;if(ok)n++;
    });
    if(pcount)pcount.textContent=(n===bodies.length)?(n+(n===1?" page":" pages")):("Showing "+n+" of "+bodies.length+" pages");
    if(pempty)pempty.hidden=n>0;
  }
  if(psearch)psearch.addEventListener("input",filterPages);
  if(ptype)ptype.addEventListener("change",filterPages);
  $$("button.row-toggle",ptable).forEach(function(b){
    b.hidden=false;
    b.addEventListener("click",function(){
      var tb=b.closest("tbody"),open=b.getAttribute("aria-expanded")!=="true";
      b.setAttribute("aria-expanded",open?"true":"false");tb.classList.toggle("open",open);
    });
  });
  $$(".page-toolbar").forEach(function(t){t.hidden=false;});
  sortPages();filterPages();
}

/* Share previews: page tabs. Without JavaScript, all panels show. */
var tabs=$$("[data-share-tab]");
function selectTab(t,focus){
  tabs.forEach(function(o){var on=o===t;o.setAttribute("aria-selected",on?"true":"false");o.tabIndex=on?0:-1;
    var p=d.getElementById(o.getAttribute("aria-controls"));if(p)p.hidden=!on;});
  if(focus)t.focus();
}
if(tabs.length){
  var tl=$("#share-tabs");if(tl)tl.hidden=false;
  tabs.forEach(function(t,i){
    t.addEventListener("click",function(){selectTab(t,false);});
    t.addEventListener("keydown",function(ev){
      var j=-1,n=tabs.length;
      if(ev.key==="ArrowRight")j=(i+1)%n;else if(ev.key==="ArrowLeft")j=(i-1+n)%n;else if(ev.key==="Home")j=0;else if(ev.key==="End")j=n-1;
      if(j>=0){ev.preventDefault();selectTab(tabs[j],true);}
    });
  });
  selectTab(tabs[0],false);
}

/* Share previews: images load only on request, because a load contacts the image host */
var imgs=$$("img[data-src]"),imgBtn=$("#img-btn"),imgState=$("#img-state"),IMGKEY="eo-audit:images",imgOn=false;
imgs.forEach(function(im){
  var w=im.parentNode;
  im.addEventListener("load",function(){if(im.getAttribute("src"))imgState_(w,"loaded");});
  im.addEventListener("error",function(){if(im.getAttribute("src"))imgState_(w,"err");});
});
function imgState_(w,c){["wait","loaded","err"].forEach(function(k){w.classList.toggle(k,k===c);});}
function setImages(on,save){
  imgOn=on;
  imgs.forEach(function(im){
    var w=im.parentNode,u=im.getAttribute("data-src")||"";
    if(on&&/^https:\/\//i.test(u)){if(im.getAttribute("src")!==u){imgState_(w,"wait");im.setAttribute("src",u);}}
    else{im.removeAttribute("src");imgState_(w,"");}
  });
  if(imgBtn){var l=$(".btn-label",imgBtn);if(l)l.textContent=on?"Hide preview images":"Load preview images";}
  if(imgState)imgState.textContent=on?"Preview images are loaded from the servers that host them.":"Images are not loaded. Loading them contacts the servers that host them, usually the audited site.";
  var ib=$("#img-bar");if(ib)ib.classList.toggle("on",on);
  if(save)sset(IMGKEY,on?"1":null);
}
if(imgBtn){
  if(!imgs.length)imgBtn.disabled=true;
  imgBtn.addEventListener("click",function(){setImages(!imgOn,true);announce(imgOn?"Preview images loading":"Preview images hidden");});
}
var wantImgs=sget(IMGKEY)==="1";

if(wantImgs&&imgs.length)setImages(true,false);

/* Deep links to fix cards */
function openHash(){
  var id="";try{id=decodeURIComponent(location.hash.slice(1));}catch(e){return;}
  if(!id)return;
  var el=d.getElementById(id);if(!el||!el.classList.contains("fix"))return;
  if(el.hidden)clearFilters();
  var p=el.parentElement;while(p){if(p.tagName==="DETAILS")p.open=true;p=p.parentElement;}
  var patch=$("details.patch",el);if(patch)patch.open=true;
  el.classList.remove("flash");void el.offsetWidth;el.classList.add("flash");
  el.scrollIntoView({block:"start",behavior:"instant"});
  try{el.focus({preventScroll:true});}catch(e){}
}
window.addEventListener("hashchange",openHash);
openHash();

/* Copy a link to a fix */
$$("a.fix-anchor").forEach(function(a){a.addEventListener("click",function(){
  var url=location.href.split("#")[0]+a.getAttribute("href");
  if(navigator.clipboard&&window.isSecureContext)navigator.clipboard.writeText(url).then(function(){announce("Link copied");},function(){});
});});

/* Keyboard shortcuts */
d.addEventListener("keydown",function(ev){
  var t=ev.target,tag=t&&t.tagName,typing=tag==="INPUT"||tag==="TEXTAREA"||tag==="SELECT"||(t&&t.isContentEditable);
  if(ev.key==="Escape"){
    var closed=false;gates.forEach(function(g){if(g.open){g.open=false;closed=true;var s=$("summary",g);if(s&&g.contains(d.activeElement))s.focus();}});
    if(!closed&&typing&&t.type==="search"&&t.value){t.value="";t.dispatchEvent(new Event("input"));}
    else if(!closed&&typing)t.blur();
    return;
  }
  if(typing||ev.metaKey||ev.ctrlKey||ev.altKey)return;
  if(ev.key==="/"&&search){ev.preventDefault();search.scrollIntoView({block:"center"});search.focus();}
  else if(ev.key==="e"||ev.key==="E"){if(patches.length){ev.preventDefault();toggleAll();}}
});

/* Section nav: mark the section in view */
var links=$$(".nav a");
if("IntersectionObserver" in window&&links.length){
  var map={};links.forEach(function(a){map[a.getAttribute("href").slice(1)]=a;});
  var obs=new IntersectionObserver(function(es){es.forEach(function(e){
    if(e.isIntersecting){links.forEach(function(a){a.removeAttribute("aria-current");});var a=map[e.target.id];if(a)a.setAttribute("aria-current","true");}
  });},{rootMargin:"-30% 0px -65% 0px"});
  $$("main > section[id]").forEach(function(s){obs.observe(s);});
}

/* Print: open all details, then restore */
var saved=[];
window.addEventListener("beforeprint",function(){saved=$$("details").map(function(x){return [x,x.open];});saved.forEach(function(p){if(!p[0].classList.contains("gate"))p[0].open=true;});});
window.addEventListener("afterprint",function(){saved.forEach(function(p){p[0].open=p[1];});saved=[];syncExpand();});
})();`;

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("base64");
}

/**
 * The body script without comment lines and indentation. A line break after ";", "{" or "," cannot
 * end a statement, so the script also removes these line breaks. The other line breaks stay.
 */
export const BODY_JS = BODY_JS_SRC.replace(/^\/\*.*\*\/$/gm, "").replace(/\n\s*/g, "\n").replace(/([;{,])\n/g, "$1");

export const HEAD_HASH = sha256(HEAD_JS);
export const BODY_HASH = sha256(BODY_JS);

// ---------------------------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------------------------

export const DARK = `
  --bg:#0b0b0d;--surface:#141417;--surface-2:#1b1b1f;--sunken:#0f0f12;--border:#27272c;--border-strong:#3a3a41;
  --text:#ededf0;--muted:#a3a3ad;--subtle:#8b8b96;--accent:#7aa2ff;--focus:#7aa2ff;--accent-bg:rgba(122,162,255,.14);
  --g-a:#4ade80;--g-b:#a3e635;--g-c:#fbbf24;--g-d:#fb923c;--g-f:#f87171;
  --t-a:#86efac;--t-b:#bef264;--t-c:#fcd34d;--t-d:#fdba74;--t-f:#fca5a5;
  --b-a:rgba(74,222,128,.13);--b-b:rgba(163,230,53,.12);--b-c:rgba(251,191,36,.13);--b-d:rgba(251,146,60,.13);--b-f:rgba(248,113,113,.14);
  --code-bg:#0f0f12;--todo-bg:rgba(251,191,36,.18);--todo-text:#fde68a;--todo-line:rgba(251,191,36,.07);
  --shadow:0 1px 0 rgba(255,255,255,.03) inset,0 1px 2px rgba(0,0,0,.4);--topbar:rgba(11,11,13,.8);color-scheme:dark;`;

export const LIGHT = `
  --bg:#fafafa;--surface:#ffffff;--surface-2:#f4f4f5;--sunken:#f6f6f7;--border:#e4e4e7;--border-strong:#d4d4d8;
  --text:#18181b;--muted:#52525b;--subtle:#63636e;--accent:#2952cc;--focus:#3b6cf6;--accent-bg:rgba(41,82,204,.08);
  --g-a:#16a34a;--g-b:#65a30d;--g-c:#d97706;--g-d:#ea580c;--g-f:#dc2626;
  --t-a:#166534;--t-b:#3f6212;--t-c:#92400e;--t-d:#9a3412;--t-f:#991b1b;
  --b-a:#dcfce7;--b-b:#ecfccb;--b-c:#fef3c7;--b-d:#ffedd5;--b-f:#fee2e2;
  --code-bg:#fbfbfc;--todo-bg:#fde68a;--todo-text:#713f12;--todo-line:#fffbeb;
  --shadow:0 1px 2px rgba(16,16,20,.05),0 0 0 1px rgba(16,16,20,.02);--topbar:rgba(250,250,250,.82);
  --radius:10px;--radius-sm:6px;--mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace;
  color-scheme:light;
`;

const CSS = `
:root{${LIGHT}}
@media screen and (prefers-color-scheme:dark){:root:not([data-theme="light"]){${DARK}}}
@media screen{:root[data-theme="dark"]{${DARK}}}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;scroll-behavior:smooth;scroll-padding-top:76px}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased;overflow-x:hidden}
h1,h2,h3,h4{line-height:1.25;margin:0;letter-spacing:-.011em}
p{margin:0}
a{color:var(--accent);text-underline-offset:2px;text-decoration-thickness:1px}
a:hover{text-decoration-thickness:2px}
button,input,select{font:inherit;color:inherit}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px;border-radius:4px}
[hidden]{display:none !important}
.i{width:16px;height:16px;flex:none;vertical-align:-3px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.skip{position:absolute;left:12px;top:-60px;z-index:100;background:var(--text);color:var(--bg);padding:8px 14px;border-radius:var(--radius-sm);text-decoration:none;font-weight:600}
.skip:focus{top:10px}
.mono{font-family:var(--mono);font-size:.92em}
.muted{color:var(--muted)}
.wrap{max-width:1120px;margin:0 auto;padding:0 24px}

/* Top bar */
.topbar{position:sticky;top:0;z-index:50;background:var(--topbar);backdrop-filter:saturate(1.6) blur(12px);-webkit-backdrop-filter:saturate(1.6) blur(12px);border-bottom:1px solid var(--border)}
.topbar .wrap{display:flex;align-items:center;gap:16px;height:56px}
.brand{display:flex;align-items:center;gap:10px;min-width:0;flex:0 1 auto}
.brand .logo{color:var(--text);flex:none}
.brand .host{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:260px}
.nav{display:flex;gap:2px;margin:0 auto 0 8px;overflow-x:auto;scrollbar-width:none}
.nav::-webkit-scrollbar{display:none}
.nav a{color:var(--muted);text-decoration:none;padding:6px 10px;border-radius:var(--radius-sm);font-size:14px;white-space:nowrap}
.nav a:hover{color:var(--text);background:var(--surface-2)}
.nav a[aria-current="true"]{color:var(--text);background:var(--surface-2);font-weight:550}
.tools{display:flex;gap:6px;flex:none}
.btn{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 10px;border-radius:var(--radius-sm);border:1px solid var(--border);background:var(--surface);color:var(--text);font-size:13px;font-weight:500;cursor:pointer;white-space:nowrap;box-shadow:var(--shadow);transition:background .12s,border-color .12s}
.btn:hover{background:var(--surface-2);border-color:var(--border-strong)}
.btn:disabled{opacity:.5;cursor:not-allowed}
.btn[aria-pressed="true"]{background:var(--text);color:var(--bg);border-color:var(--text)}
.btn.ok{border-color:var(--g-a);color:var(--t-a)}
.btn.ghost{background:transparent;box-shadow:none;border-color:transparent;color:var(--muted)}
.btn.ghost:hover{background:var(--surface-2);color:var(--text)}
#theme-btn .ic{display:none}
#theme-btn[data-mode="system"] .ic-system,#theme-btn[data-mode="light"] .ic-light,#theme-btn[data-mode="dark"] .ic-dark{display:inline-flex}
html:not(.js) .js-only{display:none !important}

/* Grade badge */
.grade{display:inline-grid;place-items:center;min-width:26px;height:22px;padding:0 6px;border-radius:5px;font-size:12.5px;font-weight:700;letter-spacing:.02em}
.ga{background:var(--b-a);color:var(--t-a)}.gb{background:var(--b-b);color:var(--t-b)}.gc{background:var(--b-c);color:var(--t-c)}.gd{background:var(--b-d);color:var(--t-d)}.gf{background:var(--b-f);color:var(--t-f)}
.gn{background:var(--surface-2);color:var(--muted)}
.grade.est{white-space:nowrap;background:transparent;box-shadow:inset 0 0 0 1.5px currentColor;font-weight:650}
.fa{background:var(--g-a)}.fb{background:var(--g-b)}.fc{background:var(--g-c)}.fd{background:var(--g-d)}.ff{background:var(--g-f)}.fn{background:var(--border-strong)}

/* Sections */
main{padding:28px 0 64px}
main > section{padding:36px 0 8px}
main > section + section{border-top:1px solid var(--border);margin-top:28px}
.sec-head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:18px}
.sec-head h2{font-size:22px;font-weight:650}
.sec-head p{color:var(--muted);margin-top:4px;max-width:62ch}
.eyebrow{font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--subtle)}
.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow)}

/* Hero */
#overview{padding-top:8px}
.hero{display:grid;grid-template-columns:auto 1fr;gap:32px;padding:28px;align-items:center}
.ring{position:relative;width:168px;height:168px;flex:none}
.ring svg{width:100%;height:100%;transform:rotate(-90deg)}
.ring .track{stroke:var(--surface-2)}
.ring .val{transition:stroke-dashoffset .8s cubic-bezier(.2,.7,.2,1)}
.ring .center{position:absolute;inset:0;display:grid;place-content:center;text-align:center}
.ring .score{font-size:46px;font-weight:700;letter-spacing:-.03em;line-height:1;font-variant-numeric:tabular-nums}
.ring .of{font-size:13px;color:var(--subtle);margin-top:2px}
.ring .grade{margin:8px auto 0;font-size:13px;height:24px;padding:0 8px}
.ring .est-cap{font-weight:600}
.sa{stroke:var(--g-a)}.sb{stroke:var(--g-b)}.sc{stroke:var(--g-c)}.sd{stroke:var(--g-d)}.sf{stroke:var(--g-f)}
.hero-main h1{font-size:28px;font-weight:700;margin:6px 0 8px;letter-spacing:-.02em}
.hero-main .lede{color:var(--muted);max-width:60ch}
.hero-url{margin-top:10px;font-size:13.5px;color:var(--subtle);overflow-wrap:anywhere}
.hero-url a{color:var(--muted)}
.subscores{display:grid;grid-template-columns:1fr 1fr;gap:12px 24px;margin-top:20px;max-width:560px}
.sub .row{display:flex;justify-content:space-between;align-items:baseline;font-size:13.5px;margin-bottom:6px}
.sub .row b{font-size:15px;font-variant-numeric:tabular-nums}
.sub .row span{color:var(--muted)}
.sub .row small{color:var(--subtle);font-weight:400;margin-left:6px}
.bar{height:6px;border-radius:99px;background:var(--surface-2);overflow:hidden}
.bar > span{display:block;height:100%;border-radius:inherit}
.ptype{display:inline-flex;gap:8px;align-items:baseline;flex-wrap:wrap;margin-top:14px;padding:8px 12px;border-radius:var(--radius-sm);background:var(--surface-2);font-size:13.5px}
.ptype b{font-weight:600}
.callout{display:flex;gap:10px;align-items:flex-start;padding:12px 14px;border-radius:var(--radius-sm);border:1px solid var(--border);background:var(--sunken);font-size:14px;margin-top:16px}
.callout .i{margin-top:2px}
.callout.warn{background:var(--b-c);border-color:transparent;color:var(--t-c)}
.callout.warn b{color:inherit}
.callout:not(.warn) .i{color:var(--subtle)}
.callout p{color:var(--muted)}
.callout p b{color:var(--text);font-weight:600}
.next{margin-top:18px;padding:12px 14px;border-radius:var(--radius-sm);border:1px solid var(--border-strong);background:var(--surface);max-width:560px;text-align:left}
.next .eyebrow{display:block;margin-bottom:2px}
.next-row{display:flex;align-items:baseline;justify-content:space-between;gap:12px}
.next-title{font-size:16px;font-weight:650;color:var(--text);text-decoration:none;display:inline-flex;align-items:center;gap:4px}
.next-title:hover{text-decoration:underline}
.next-title .chev{color:var(--subtle)}
.next-gain{font-size:16px;font-weight:700;color:var(--t-a);font-variant-numeric:tabular-nums;white-space:nowrap}
.next-gain.none{color:var(--subtle);font-size:13px;font-weight:600}
.next-meta{font-size:13px;color:var(--subtle);margin-top:2px}
.next.ok{display:flex;gap:10px;align-items:center;border-color:transparent;background:var(--b-a);color:var(--t-a)}
.kpi-link{display:block;color:inherit;text-decoration:none;transition:border-color .12s}
.kpi-link:hover{border-color:var(--border-strong)}
.kpi-link:hover .label{color:var(--text)}
.gstat{display:inline-flex;align-items:center;gap:4px;font-size:12.5px;font-weight:600}
.gstat.ok{color:var(--t-a)}.gstat.bad{color:var(--t-f)}
.gstat .i{width:14px;height:14px}
.chips-label{font-size:12px;color:var(--subtle);margin-right:2px}
/* What-if simulation */
.whatif{margin-top:12px;padding:20px 22px;display:grid;grid-template-columns:minmax(0,5fr) minmax(0,6fr);gap:18px 32px;border-style:dashed;border-color:var(--border-strong)}
.wi-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;grid-column:1 / -1}
.wi-head h3{font-size:15px;font-weight:650}
.pill.sim{background:var(--accent-bg);color:var(--accent);font-weight:600}
.wi-jump{display:flex;align-items:center;flex-wrap:wrap;gap:10px 14px}
.wi-score{display:inline-flex;align-items:center;gap:8px;font-size:34px;font-weight:700;letter-spacing:-.03em;font-variant-numeric:tabular-nums;line-height:1}
.wi-score .grade{font-size:13px;height:24px;letter-spacing:.02em}
.wi-score.now{color:var(--muted);font-size:26px}
.wi-arrow{color:var(--subtle);width:22px;height:22px}
.wi-delta{font-size:14px;font-weight:650;color:var(--t-a);font-variant-numeric:tabular-nums}
.wi-subs{display:flex;flex-wrap:wrap;gap:6px 18px;margin-top:12px;font-size:13.5px;color:var(--muted);font-variant-numeric:tabular-nums}
.wi-subs b{color:var(--text);font-weight:650}
.wi-meta{margin-top:10px;font-size:13.5px;color:var(--muted)}
.wi-meta b{color:var(--text);font-weight:600}
.wi-lists{display:grid;gap:14px;align-content:start;min-width:0}
.wi-lists h4{font-size:12.5px;font-weight:600;color:var(--muted);margin-bottom:6px}
.wi-list{list-style:none;margin:0;padding:0;display:grid;gap:4px;font-size:13.5px}
.wi-list li{display:flex;gap:8px;align-items:baseline;justify-content:space-between;min-width:0}
.wi-list li > span{min-width:0;overflow-wrap:anywhere}
.wi-list .i{color:var(--g-a);margin-right:6px}
.wi-list.open .i{color:var(--subtle)}
.wi-list .gain{color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap;font-weight:600}
.wi-more > summary{cursor:pointer;font-size:13px;color:var(--accent);margin-top:4px;list-style:none}
.wi-more > summary::-webkit-details-marker{display:none}
.wi-more[open] > summary{margin-bottom:4px}
.wi-note{grid-column:1 / -1;font-size:12.5px;color:var(--subtle);border-top:1px solid var(--border);padding-top:12px;max-width:110ch}
.kpi .label .sim-tag{color:var(--subtle);font-weight:400}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-top:12px}
.kpi{padding:16px 18px;min-width:0}
.kpi .label{font-size:12.5px;color:var(--muted);font-weight:500}
.kpi .value{font-size:28px;font-weight:700;letter-spacing:-.02em;margin-top:2px;font-variant-numeric:tabular-nums;line-height:1.2}
.kpi .value small{font-size:14px;color:var(--subtle);font-weight:500;margin-left:4px;letter-spacing:0}
.kpi .hint{font-size:12.5px;color:var(--subtle);margin-top:2px}
.kpi .hint.bad{color:var(--t-f)}
.dist{display:flex;align-items:flex-end;gap:6px;height:52px;margin-top:6px}
.dist .col{flex:1;display:flex;flex-direction:column;align-items:center;gap:3px;min-width:0;height:100%;justify-content:flex-end}
.dist .b{width:100%;max-width:26px;border-radius:3px 3px 1px 1px;min-height:2px}
.dist .n{font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums;line-height:1}
.dist .l{font-size:11px;font-weight:600;color:var(--subtle);line-height:1}

/* Gates */
.gates-wrap{margin-top:24px}
.gates-wrap h3{font-size:13px;font-weight:600;color:var(--muted);margin-bottom:10px;display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline}
.gates-wrap h3 small{font-weight:400;color:var(--subtle)}
.gates{display:flex;flex-wrap:wrap;gap:8px;list-style:none;margin:0;padding:0}
details.gate{position:relative}
details.gate > summary{list-style:none;display:inline-flex;align-items:center;gap:7px;height:32px;padding:0 12px 0 9px;border-radius:99px;border:1px solid var(--border);background:var(--surface);font-size:13.5px;cursor:pointer;user-select:none;box-shadow:var(--shadow)}
details.gate > summary::-webkit-details-marker{display:none}
details.gate > summary:hover{border-color:var(--border-strong)}
details.gate > summary .st{font-size:12px;color:var(--subtle)}
.gate.pass summary .i{color:var(--g-a)}.gate.partial summary .i{color:var(--g-c)}.gate.fail summary .i{color:var(--g-f)}.gate.unknown summary .i{color:var(--subtle)}
.gate.fail > summary{border-color:color-mix(in srgb,var(--g-f) 45%,var(--border))}
.gate.partial > summary{border-color:color-mix(in srgb,var(--g-c) 45%,var(--border))}
.gate .pop{position:absolute;z-index:20;top:calc(100% + 6px);left:0;width:min(320px,calc(100vw - 32px));padding:12px 14px;border-radius:var(--radius);border:1px solid var(--border);background:var(--surface);box-shadow:0 10px 30px rgba(0,0,0,.14);font-size:13.5px}
.gate .pop b{display:block;margin-bottom:4px}
.gate .pop .meta{color:var(--subtle);font-size:12.5px;margin-top:6px}

/* Fix plan */
.plan-top{display:grid;grid-template-columns:1fr auto;gap:16px;align-items:center;padding:16px 18px;margin-bottom:14px}
.prog-row{display:flex;justify-content:space-between;align-items:baseline;gap:12px;font-size:13.5px;margin-bottom:8px}
.prog-row b{font-variant-numeric:tabular-nums}
#progress .bar{height:8px}
#progress-bar{background:var(--text);width:0;transition:width .3s}
#progress.all-done #progress-bar{background:var(--g-a)}
.proj{text-align:right;padding-left:20px;border-left:1px solid var(--border)}
.proj .label{font-size:12.5px;color:var(--muted)}
.proj .value{font-size:24px;font-weight:700;font-variant-numeric:tabular-nums;letter-spacing:-.02em}
.proj .delta{font-size:13px;color:var(--t-a);font-weight:600;margin-left:4px}
.proj .est{font-size:11.5px;color:var(--subtle)}
.fix-toolbar{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;margin-bottom:14px}
.searchbox{position:relative;flex:1 1 220px;max-width:320px}
.searchbox .i{position:absolute;left:10px;top:50%;transform:translateY(-50%);color:var(--subtle);pointer-events:none}
.searchbox input,.select{width:100%;height:34px;border-radius:var(--radius-sm);border:1px solid var(--border);background:var(--surface);padding:0 34px 0 32px;font-size:14px;box-shadow:var(--shadow)}
.searchbox input::placeholder{color:var(--subtle)}
.searchbox kbd{position:absolute;right:8px;top:50%;transform:translateY(-50%)}
.select{padding:0 10px;width:auto}
kbd{font-family:var(--mono);font-size:11px;padding:1px 5px;border-radius:4px;border:1px solid var(--border);border-bottom-width:2px;background:var(--surface-2);color:var(--muted)}
.chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.chips .sep{width:1px;height:20px;background:var(--border);margin:0 4px}
.chip{height:30px;padding:0 11px;border-radius:99px;border:1px solid var(--border);background:var(--surface);font-size:13px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;color:var(--muted)}
.chip:hover{color:var(--text);border-color:var(--border-strong)}
.chip[aria-pressed="true"]{background:var(--text);color:var(--bg);border-color:var(--text)}
.chip .dot{width:7px;height:7px;border-radius:50%}
.count{font-size:13px;color:var(--subtle);margin-left:auto;font-variant-numeric:tabular-nums}
.fix-list{display:flex;flex-direction:column;gap:10px}
.fix-group + .fix-group{margin-top:22px}
.group-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:10px;margin:0 0 10px;font-size:14px;font-weight:600}
.group-head small{font-weight:400;color:var(--subtle);font-size:13px}
details.group > summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:8px;padding:12px 14px;border:1px dashed var(--border-strong);border-radius:var(--radius);font-size:14px;font-weight:600;color:var(--muted)}
details.group > summary::-webkit-details-marker{display:none}
details.group > summary:hover{color:var(--text)}
details.group[open] > summary{margin-bottom:10px}
details[open] > summary .chev{transform:rotate(90deg)}
.chev{transition:transform .15s}
.fix{padding:16px 18px;scroll-margin-top:84px;position:relative}
.fix-head{display:grid;grid-template-columns:auto 1fr auto;gap:12px;align-items:start}
.done-toggle{position:relative;display:grid;place-items:center;width:22px;height:22px;margin-top:1px;cursor:pointer}
.done-toggle input{position:absolute;inset:0;opacity:0;margin:0;cursor:pointer}
.done-toggle .box{width:18px;height:18px;border-radius:50%;border:1.5px solid var(--border-strong);display:grid;place-items:center;color:transparent;transition:background .12s,border-color .12s}
.done-toggle .box .i{width:12px;height:12px;stroke-width:2.4}
.done-toggle:hover .box{border-color:var(--muted)}
.done-toggle input:checked + .box{background:var(--g-a);border-color:var(--g-a);color:#fff}
.done-toggle input:focus-visible + .box{outline:2px solid var(--focus);outline-offset:2px}
.fix-title{font-size:16px;font-weight:600;display:flex;align-items:center;gap:6px}
.fix-anchor{color:var(--subtle);opacity:0;display:inline-grid;place-items:center;width:22px;height:22px;border-radius:4px}
.fix:hover .fix-anchor,.fix-anchor:focus-visible{opacity:1}
.fix-anchor:hover{background:var(--surface-2);color:var(--text)}
.pills{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.pill{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 8px;border-radius:5px;font-size:12px;font-weight:500;background:var(--surface-2);color:var(--muted);white-space:nowrap}
.pill .dot{width:6px;height:6px;border-radius:50%}
.pill.cat{font-family:var(--mono);font-size:11px;letter-spacing:.04em;border:1px solid var(--border);background:transparent}
.pill.wt{background:transparent;color:var(--subtle);font-weight:400;padding:0 2px;cursor:help}
.pill.own .i{width:13px;height:13px;color:var(--subtle)}
.pill.pg{background:transparent;border:1px solid var(--border);max-width:280px;overflow:hidden}
.pill.pg a{font-family:var(--mono);font-size:11.5px;overflow:hidden;text-overflow:ellipsis}
.chip .i{width:14px;height:14px}
.vars{list-style:none;margin:6px 0 0;padding:0;display:grid;gap:8px}
.var{padding:9px 12px;border-radius:var(--radius-sm);background:var(--sunken);border:1px solid var(--border);overflow-wrap:anywhere}
.var-lead{color:var(--muted);font-size:13.5px}
.var-do{color:var(--muted);font-size:13.5px;margin-top:3px}
.var-do span{font-size:11px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--subtle);margin-right:4px}
.var details.sub{margin-top:2px}
.imp-high .dot,.chip .dot.imp-high{background:var(--g-f)}.imp-medium .dot,.chip .dot.imp-medium{background:var(--g-c)}.imp-low .dot,.chip .dot.imp-low{background:var(--subtle)}
.gain{text-align:right;white-space:nowrap;line-height:1.1}
.gain b{font-size:20px;font-weight:700;letter-spacing:-.02em;color:var(--t-a);font-variant-numeric:tabular-nums}
.gain span{display:block;font-size:11.5px;color:var(--subtle);margin-top:2px}
.gain.none b{color:var(--subtle);font-size:14px;font-weight:600}
.fix-body{margin:12px 0 0 34px;display:grid;gap:10px;font-size:14.5px}
.kv{display:grid;grid-template-columns:52px 1fr;gap:10px}
.kv > span{font-size:11.5px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--subtle);padding-top:3px}
.kv p{overflow-wrap:anywhere}
.together{font-size:13.5px;color:var(--muted)}
.together b{color:var(--text);font-weight:550}
details.sub > summary,details.patch > summary{list-style:none;cursor:pointer;display:inline-flex;align-items:center;gap:6px;font-size:13.5px;font-weight:550;color:var(--muted);padding:4px 8px 4px 4px;margin-left:-4px;border-radius:var(--radius-sm)}
details.sub > summary::-webkit-details-marker,details.patch > summary::-webkit-details-marker{display:none}
details.sub > summary:hover,details.patch > summary:hover{color:var(--text);background:var(--surface-2)}
details.sub ul{margin:6px 0 0;padding:0 0 0 24px;font-size:13.5px;display:grid;gap:3px}
details.sub li{overflow-wrap:anywhere}
.ph-count{display:inline-flex;align-items:center;gap:4px;font-size:12px;font-weight:600;padding:1px 7px;border-radius:99px;background:var(--b-c);color:var(--t-c)}
.patch-box{margin-top:8px;border:1px solid var(--border);border-radius:var(--radius);overflow:hidden;background:var(--code-bg)}
.patch-bar{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap;padding:8px 10px 8px 14px;border-bottom:1px solid var(--border);background:var(--surface)}
.patch-bar p{font-size:13px;color:var(--muted);flex:1 1 240px;overflow-wrap:anywhere}
.patch-bar .acts{display:flex;gap:6px}
.patch-bar .btn{height:28px;font-size:12.5px}
pre.code{margin:0;padding:10px 0;overflow-x:auto;font:12.5px/1.65 var(--mono);tab-size:2;counter-reset:ln;max-height:460px}
pre.code .ln{display:block;padding:0 16px 0 0;white-space:pre;min-width:max-content}
pre.code .ln::before{counter-increment:ln;content:counter(ln);display:inline-block;width:3.2em;padding-right:1.2em;text-align:right;color:var(--subtle);opacity:.7;user-select:none;-webkit-user-select:none}
pre.code .ln.has-todo{background:var(--todo-line)}
mark.todo{background:var(--todo-bg);color:var(--todo-text);border-radius:3px;padding:0 2px;font-weight:600}
.ph-list{padding:8px 14px;border-top:1px solid var(--border);font-size:12.5px;color:var(--muted);display:flex;flex-wrap:wrap;gap:6px 10px;background:var(--surface)}
.ph-list b{font-weight:600;color:var(--text)}
.fix.is-done{background:var(--sunken)}
.fix.is-done .fix-title,.fix.is-done .fix-body{opacity:.55}
.fix.is-done .fix-title > span{text-decoration:line-through;text-decoration-color:var(--subtle)}
.fix.is-done .gain{opacity:.5}
.fix.flash{animation:flash 2.2s ease-out}
@keyframes flash{0%,30%{box-shadow:0 0 0 3px var(--focus)}100%{box-shadow:var(--shadow)}}
.fix-group.muted .fix{background:transparent;box-shadow:none;border-style:dashed}
.empty{padding:36px 20px;text-align:center;color:var(--muted)}
.empty .big{display:inline-grid;place-items:center;width:44px;height:44px;border-radius:50%;background:var(--b-a);color:var(--t-a);margin-bottom:10px}
.empty .big .i{width:22px;height:22px}
.empty h3{color:var(--text);font-size:16px;margin-bottom:4px}
.empty .btn{margin-top:12px}

/* Tables */
.page-toolbar{display:flex;flex-wrap:wrap;gap:8px 10px;align-items:center;margin-bottom:12px}
.tablebox{overflow:hidden}
table{width:100%;border-collapse:collapse;font-size:14px}
th{text-align:left;font-size:12px;font-weight:600;color:var(--muted);padding:10px 12px;border-bottom:1px solid var(--border);background:var(--surface-2);white-space:nowrap}
th button{all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:4px;border-radius:4px}
th button:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
th button::after{content:"";width:0;height:0;border:4px solid transparent;opacity:.0}
th[aria-sort="descending"] button::after{border-top-color:currentColor;margin-top:4px;opacity:1}
th[aria-sort="ascending"] button::after{border-bottom-color:currentColor;margin-bottom:4px;opacity:1}
th[aria-sort]{color:var(--text)}
td{padding:10px 12px;border-bottom:1px solid var(--border);vertical-align:middle}
tbody:last-of-type tr:last-child td{border-bottom:0}
.num{text-align:right;font-variant-numeric:tabular-nums}
#pages-table tbody.prow:hover > tr:first-child{background:var(--sunken)}
.pcell{display:flex;gap:8px;align-items:flex-start;min-width:0}
.pcell .txt{min-width:0}
.pcell .path{font-family:var(--mono);font-size:13px;overflow-wrap:anywhere;color:var(--text);text-decoration:none}
.pcell a.path:hover{text-decoration:underline}
.pcell .ttl{font-size:12.5px;color:var(--subtle);overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow-wrap:anywhere}
.pcell .err{font-size:12.5px;color:var(--t-f);margin-top:2px;overflow-wrap:anywhere}
.row-toggle{all:unset;cursor:pointer;display:grid;place-items:center;width:22px;height:22px;border-radius:4px;color:var(--subtle);flex:none}
.row-toggle:hover{background:var(--surface-2);color:var(--text)}
.row-toggle:focus-visible{outline:2px solid var(--focus)}
.row-toggle[aria-expanded="true"] .chev{transform:rotate(90deg)}
.flag{display:inline-block;font-size:11px;font-weight:600;padding:0 6px;border-radius:4px;background:var(--b-c);color:var(--t-c);margin-left:6px;vertical-align:1px;white-space:nowrap}
.flag.fail{background:var(--b-f);color:var(--t-f)}
.flag.lc{background:transparent;color:var(--subtle);border:1px solid var(--border);font-weight:500}
.scell{display:flex;align-items:center;gap:8px;justify-content:flex-end}
.scell .bar{width:56px;height:5px}
.scell b{min-width:22px;text-align:right;font-variant-numeric:tabular-nums}
.typ{font-size:12.5px;color:var(--muted)}
html.js tbody.prow:not(.open) tr.detail{display:none}
tr.detail td{background:var(--sunken);padding:10px 12px 14px 46px}
.pfixes{list-style:none;margin:0;padding:0;display:grid;gap:4px;max-width:640px}
.pfixes li{display:grid;grid-template-columns:1fr auto auto;gap:12px;align-items:center;font-size:13.5px}
.pfixes li.more{display:block;color:var(--subtle);font-size:12.5px}
.pfixes .g{color:var(--t-a);font-weight:600;font-variant-numeric:tabular-nums;min-width:48px;text-align:right}
.pfixes .pill.cat{height:20px}
.cr td{vertical-align:top}
.cell{display:inline-flex;align-items:center;gap:6px;padding:2px 8px 2px 6px;border-radius:5px;font-size:12.5px;font-weight:550;white-space:nowrap}
.c-allowed{background:var(--b-a);color:var(--t-a)}
.c-blocked{background:var(--b-f);color:var(--t-f)}
.c-unknown{background:var(--surface-2);color:var(--muted)}
.c-not-tested{background:transparent;color:var(--subtle);border:1px dashed var(--border-strong)}
.cnote{display:block;font-size:12px;color:var(--subtle);margin-top:4px;max-width:30ch;overflow-wrap:anywhere}
.tok{font-family:var(--mono);font-size:13px;font-weight:600;white-space:nowrap}
.vendor{display:block;font-size:12.5px;color:var(--subtle)}
.weight{display:inline-flex;gap:3px;vertical-align:middle}
.weight i{width:7px;height:7px;border-radius:50%;background:var(--border-strong)}
.weight i.on{background:var(--text)}
.cg th{background:var(--surface);padding:16px 12px 8px;font-size:13px;color:var(--text);white-space:normal;border-bottom:1px solid var(--border)}
.cg-t{font-weight:650;margin-right:8px}
.cg .pill{height:20px;font-size:11px;vertical-align:1px}
.cg .pill.sc{background:var(--accent-bg);color:var(--accent)}
.cg-n{display:block;font-weight:400;color:var(--subtle);font-size:12.5px;margin-top:3px}
.nsc{font-size:12.5px;white-space:nowrap}
.legend{display:flex;flex-wrap:wrap;gap:10px 18px;margin-top:14px;font-size:13px;color:var(--muted);align-items:center}
.legend .note{flex-basis:100%;max-width:none}

/* About */
.about{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(0,1fr);gap:28px}
.prose p{color:var(--muted);max-width:68ch}
.prose p + p{margin-top:10px}
.notes{margin:14px 0 0;padding:0;list-style:none;display:grid;gap:8px}
.notes li{display:flex;gap:10px;font-size:14px;padding:10px 12px;border-radius:var(--radius-sm);background:var(--sunken);border:1px solid var(--border)}
.notes li .i{color:var(--g-c);margin-top:2px}
dl.meta{margin:0;display:grid;grid-template-columns:auto 1fr;gap:8px 16px;font-size:13.5px;padding:16px 18px}
dl.meta dt{color:var(--subtle)}
dl.meta dd{margin:0;overflow-wrap:anywhere}
.keys{margin-top:12px;padding:14px 18px;font-size:13px;color:var(--muted);display:grid;gap:6px}
.keys div{display:flex;justify-content:space-between;gap:12px}
footer{border-top:1px solid var(--border);padding:22px 0 40px;font-size:13px;color:var(--subtle)}
footer .wrap{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}

/* Status chips (og:image check, Web Vitals ratings) */
.c-partial{background:var(--b-c);color:var(--t-c)}
.r-good{background:var(--b-a);color:var(--t-a)}.r-needs-improvement{background:var(--b-c);color:var(--t-c)}.r-poor{background:var(--b-f);color:var(--t-f)}
.cnt{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:99px;font-size:12px;font-weight:600;background:var(--surface-2);color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}
.cnt.bad{background:var(--b-f);color:var(--t-f)}.cnt.warn{background:var(--b-c);color:var(--t-c)}

/* Core Web Vitals */
.cwv{margin-top:20px;padding:16px 18px}
.cwv-head{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center}
.cwv-head h3{font-size:15px;font-weight:650}
.cwv-head .pill{height:20px;font-size:11.5px}
.cwv-meta{font-size:12.5px;color:var(--subtle);margin-left:auto}
.cwv-level{font-size:13px;color:var(--muted);margin-top:6px;display:flex;gap:6px;align-items:flex-start}
.cwv-level .i{color:var(--subtle);margin-top:2px}
.vitals{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-top:12px}
.vital{padding:10px 12px;border-radius:var(--radius-sm);background:var(--sunken);border:1px solid var(--border);min-width:0}
.vital.poor{border-color:color-mix(in srgb,var(--g-f) 40%,var(--border))}
.vital .nm{display:flex;justify-content:space-between;gap:6px;font-size:12px;color:var(--muted)}
.vital .nm b{font-weight:650;color:var(--text)}
.vital .nm span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.vital .v{font-size:22px;font-weight:700;letter-spacing:-.02em;font-variant-numeric:tabular-nums;line-height:1.25;margin:2px 0 4px}

/* Share previews */
.img-bar{display:flex;align-items:center;gap:10px 14px;flex-wrap:wrap;padding:10px 12px 10px 14px;margin-bottom:16px}
.img-bar p{flex:1 1 280px;font-size:13.5px;color:var(--muted);display:flex;gap:8px;align-items:flex-start}
.img-bar p .i{margin-top:2px;color:var(--subtle)}
.img-bar.on p .i{color:var(--g-a)}
.tabs{display:flex;gap:2px;overflow-x:auto;scrollbar-width:none;border-bottom:1px solid var(--border);margin-bottom:16px}
.tabs::-webkit-scrollbar{display:none}
.tab{all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:7px;padding:9px 12px;margin-bottom:-1px;border-bottom:2px solid transparent;font-family:var(--mono);font-size:12.5px;color:var(--muted);white-space:nowrap;max-width:260px}
.tab span{overflow:hidden;text-overflow:ellipsis}
.tab:hover{color:var(--text)}
.tab[aria-selected="true"]{color:var(--text);border-bottom-color:var(--text);font-weight:600}
.tab:focus-visible{outline:2px solid var(--focus);outline-offset:-3px;border-radius:6px}
.sdot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--border-strong)}
.sdot.pass{background:var(--g-a)}.sdot.partial{background:var(--g-c)}.sdot.fail{background:var(--g-f)}
.share-panel + .share-panel{margin-top:28px}
.sp-head{display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center;margin-bottom:14px;font-size:13.5px}
.sp-head .path{font-family:var(--mono);font-size:13px;font-weight:600;overflow-wrap:anywhere;color:var(--text)}
.mocks{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;align-items:start}
figure.mock{margin:0;min-width:0}
.mock-label{display:flex;justify-content:space-between;gap:8px;font-size:12px;font-weight:600;color:var(--muted);margin-bottom:8px}
.mock-label .mono{font-weight:400;color:var(--subtle);font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.stage{padding:14px;border-radius:var(--radius);background:var(--surface);border:1px solid var(--border);box-shadow:var(--shadow)}
.clamp1,.clamp2,.clamp3{display:-webkit-box;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.clamp1{-webkit-line-clamp:1}.clamp2{-webkit-line-clamp:2}.clamp3{-webkit-line-clamp:3}
.miss{font-style:italic;color:var(--subtle) !important}
.simg{position:relative;display:block;overflow:hidden;background:var(--surface-2);background-image:repeating-linear-gradient(135deg,transparent 0 9px,var(--sunken) 9px 18px)}
.simg img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
.simg img:not([src]),.simg.err img{display:none}
.simg .ph{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;padding:10px;text-align:center;font-size:12px;line-height:1.35;color:var(--subtle)}
.simg .ph .i{width:20px;height:20px;margin-bottom:2px;opacity:.8}
.simg .ph b{font-family:var(--mono);font-weight:500;font-size:11.5px;color:var(--muted);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.simg .n::after{content:"Image not loaded"}
.simg.wait .n::after{content:"Loading image"}
.simg.err .n::after{content:"Image failed to load"}
.simg.err .ph{color:var(--t-f)}
.simg.loaded .ph{display:none}
.simg.k-http .ph,.simg.k-bad .ph{color:var(--t-c)}
.simg.k-none{background-image:none}
.r191{aspect-ratio:1.91/1}
.xl{position:relative;border-radius:16px;overflow:hidden;border:1px solid var(--border)}
.xl .ov{position:absolute;left:10px;bottom:10px;max-width:calc(100% - 20px);background:rgba(0,0,0,.72);color:#fff;font-size:13px;line-height:20px;padding:0 6px;border-radius:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.xfrom{font-size:13px;color:var(--subtle);margin-top:5px;overflow-wrap:anywhere}
.xs{display:flex;border:1px solid var(--border);border-radius:16px;overflow:hidden;min-height:110px}
.xs .simg{width:110px;flex:none;border-right:1px solid var(--border)}
.xs .simg .ph span{display:none}
.xs .txt,.fbk .txt{display:flex;flex-direction:column;justify-content:center;gap:1px;min-width:0;padding:10px 12px;font-size:14px;line-height:1.35}
.dom{color:var(--subtle);font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mt{color:var(--text)}
.md{color:var(--subtle)}
.fbk{border:1px solid var(--border);border-radius:8px;overflow:hidden}
.fbk .txt{background:var(--surface-2);border-top:1px solid var(--border);gap:2px}
.fbk .dom{font-size:12px;text-transform:uppercase;letter-spacing:.02em}
.fbk .mt{font-weight:650;font-size:15px;line-height:1.3}
.fbk .md{font-size:13.5px}
.lnk{display:block;font-size:13.5px;color:var(--accent);overflow-wrap:anywhere;margin-bottom:6px}
.embed{display:flex;flex-direction:column;gap:3px;border-left:4px solid var(--border-strong);background:var(--surface-2);border-radius:4px;padding:10px 12px 12px;font-size:13.5px;line-height:1.4}
.embed .sn{font-size:12px;color:var(--muted)}
.embed .mt{color:var(--accent);font-weight:600;font-size:14.5px}
.embed .md{color:var(--muted)}
.embed .simg{margin-top:8px;border-radius:4px}
.mock-note{font-size:12px;color:var(--subtle);margin-top:8px}

/* Site health */
.hblock{padding:18px 20px}
.hblock + .hblock{margin-top:14px}
.hblock > h3{font-size:16px;font-weight:650;display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline}
.hblock > h3 small{font-size:13px;color:var(--subtle);font-weight:400}
.hlead{color:var(--muted);font-size:13.5px;margin-top:4px;max-width:72ch}
.dfield{font-size:13px;font-weight:600;color:var(--muted);margin:18px 0 8px;display:flex;gap:8px;align-items:baseline}
.dfield small{font-weight:400;color:var(--subtle)}
.dups{display:grid;gap:6px}
details.dup{border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface)}
details.dup > summary{list-style:none;cursor:pointer;display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:8px;align-items:start;padding:9px 12px 9px 8px;border-radius:var(--radius-sm)}
details.dup > summary::-webkit-details-marker{display:none}
details.dup > summary:hover{background:var(--sunken)}
details.dup > summary .chev{margin-top:3px;color:var(--subtle)}
.dv{font-size:14px;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere}
details.dup[open] .dv{display:block}
.dv.mono{font-size:12.5px;padding-top:1px}
.dpages{list-style:none;margin:0;padding:2px 12px 10px 32px;display:grid;gap:3px;font-size:13px}
.dups.weak details.dup{border-style:dashed;background:transparent}
.dups.weak .dv{color:var(--muted)}
.dnote{display:flex;gap:6px;align-items:flex-start;font-size:12.5px;color:var(--subtle);margin:-2px 0 8px}
.dnote .i{width:14px;height:14px;margin-top:2px}
.mstats{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:1px;background:var(--border);border:1px solid var(--border);border-radius:var(--radius-sm);overflow:hidden;margin:14px 0 6px}
.mstat{background:var(--surface);padding:10px 12px;min-width:0}
.mstat .v{font-size:20px;font-weight:700;letter-spacing:-.02em;font-variant-numeric:tabular-nums;line-height:1.3}
.mstat .l{font-size:12px;color:var(--muted);line-height:1.3}
.mstat.bad .v{color:var(--t-f)}.mstat.warn .v{color:var(--t-c)}
.links-grid{display:grid;grid-template-columns:minmax(0,1.55fr) minmax(0,1fr);gap:8px 28px;align-items:start}
details.hd{border-bottom:1px solid var(--border)}
details.hd > summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:8px;padding:11px 2px;font-size:14px;font-weight:600}
details.hd > summary::-webkit-details-marker{display:none}
details.hd > summary .chev{color:var(--subtle)}
details.hd > summary:hover{color:var(--accent)}
.hd-body{padding:0 0 14px 24px;font-size:13.5px}
.hd-body > p{color:var(--subtle);font-size:12.5px;margin-bottom:8px}
.plist{list-style:none;margin:0;padding:0;display:grid;gap:8px}
.plist > li{overflow-wrap:anywhere}
.from{font-size:12.5px;color:var(--subtle);margin-top:2px}
.from .p{color:var(--muted)}
.anc-h{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.anc-h q{font-weight:600;quotes:"\\201C" "\\201D"}
.arrow{color:var(--subtle);padding:0 4px}
.ibars-h{font-size:13px;font-weight:600;color:var(--muted);margin:12px 0 10px}
.ibars{list-style:none;margin:0;padding:0;display:grid;gap:9px}
.ibars li{display:grid;grid-template-columns:minmax(0,1fr) 72px 26px;gap:10px;align-items:center;font-size:13px}
.hblock a,.hblock .p{font-family:var(--mono);font-size:12.5px;overflow-wrap:anywhere}
.ibars a,.ibars .p{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ibars .bar span{background:var(--accent);opacity:.75}
.ibars b{text-align:right;font-variant-numeric:tabular-nums;font-weight:600}
.okline{display:flex;gap:8px;align-items:center;margin-top:12px;padding:10px 12px;border-radius:var(--radius-sm);background:var(--b-a);color:var(--t-a);font-size:14px;font-weight:550}
.infoline{display:flex;gap:8px;align-items:center;margin-top:12px;padding:10px 12px;border-radius:var(--radius-sm);background:var(--sunken);border:1px solid var(--border);color:var(--muted);font-size:14px}
.infoline .i{color:var(--subtle)}
.hblock .callout{margin-top:10px}
.hd-s{font-weight:400;color:var(--subtle);font-size:12.5px}
.lrows{display:grid;gap:14px;margin-top:14px}
.lrow{display:grid;grid-template-columns:170px minmax(0,1fr);gap:12px;align-items:start}
.lk{font-size:13px;color:var(--muted);font-weight:600;padding-top:3px}
.lchip{display:inline-flex;gap:6px;align-items:baseline;padding:3px 10px;border-radius:99px;border:1px solid var(--border);background:var(--surface);font-size:12.5px;color:var(--muted)}
.lchip b{font-family:var(--mono);color:var(--text);font-weight:600}
.chain{display:flex;flex-wrap:wrap;align-items:center;gap:2px}
.hop{font-family:var(--mono);font-size:13px;font-weight:600;overflow-wrap:anywhere}
.code-tag.warn{background:var(--b-c);color:var(--t-c);font-weight:600}
.chain .cell{margin-left:10px}
.lnote{font-size:13px;color:var(--muted);margin-top:6px;max-width:72ch}
.htable{margin-top:12px;border:1px solid var(--border);border-radius:var(--radius-sm);overflow:hidden}
.htable table{font-size:13px;table-layout:fixed}
.htable th:nth-child(2){width:120px}
.htable th{padding:8px 12px}
.htable td{padding:8px 12px;overflow-wrap:anywhere}
.htable caption{caption-side:top;text-align:left;font-size:13px;font-weight:600;padding:8px 12px;background:var(--surface);border-bottom:1px solid var(--border)}
.code-tag{font-family:var(--mono);font-size:12px;padding:1px 6px;border-radius:4px;background:var(--surface-2);white-space:nowrap}

/* Responsive */
@media (max-width:980px){.mocks{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:900px){
  .links-grid{grid-template-columns:1fr}
  .mstats{grid-template-columns:repeat(3,minmax(0,1fr))}
  .kpis{grid-template-columns:repeat(2,minmax(0,1fr))}
  .about{grid-template-columns:1fr}
  .brand .host{max-width:200px}
  .tools .btn .btn-label{display:none}
  .tools .btn{width:32px;padding:0;justify-content:center}
}
@media (max-width:720px){
  html{scroll-padding-top:110px}
  .wrap{padding:0 16px}
  .topbar .wrap{flex-wrap:wrap;height:auto;padding-top:8px;gap:6px 10px}
  .brand{flex:1 1 0;min-width:0}
  .brand .host{max-width:none;min-width:0}
  .sub .row small{display:none}
  .nav{order:3;flex-basis:100%;margin:0 -16px;padding:0 12px 6px}
  main{padding-top:16px}
  main > section{padding-top:28px}
  .hero{grid-template-columns:1fr;justify-items:center;text-align:center;padding:22px 18px;gap:18px}
  .hero-main .lede{margin:0 auto}
  .subscores{margin:18px auto 0;text-align:left;width:100%}
  .callout{text-align:left}
  .ring{width:148px;height:148px}
  .ring .score{font-size:40px}
  .hero-main h1{font-size:23px}
  .kpi{padding:14px}
  .kpi .value{font-size:24px}
  .whatif{grid-template-columns:1fr;padding:16px}
  .wi-score{font-size:28px}
  .wi-score.now{font-size:22px}
  .plan-top{grid-template-columns:1fr}
  .proj{text-align:left;border-left:0;border-top:1px solid var(--border);padding:10px 0 0;display:grid;grid-template-columns:1fr auto;align-items:baseline;column-gap:12px}
  .proj .est{grid-column:1 / -1}
  .next{margin-left:auto;margin-right:auto}
  .searchbox{max-width:none;flex-basis:100%}
  .searchbox kbd,.kbd-hint{display:none}
  .count{margin-left:0;flex-basis:100%}
  .fix{padding:14px}
  .fix-head{grid-template-columns:auto 1fr}
  .fix-head .gain{grid-column:2;text-align:left;display:flex;gap:6px;align-items:baseline}
  .fix-head .gain span{display:inline;margin:0}
  .fix-body{margin-left:0}
  .kv{grid-template-columns:1fr;gap:2px}
  .kv > span{padding:0}
  .fix-anchor{opacity:1}
  /* Tables become cards */
  .rtable thead{display:none}
  .rtable,.rtable tbody,.rtable tr,.rtable td{display:block;width:100%}
  .rtable tbody{border-bottom:1px solid var(--border)}
  .rtable tbody:last-of-type{border-bottom:0}
  .rtable tr.main{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px 12px;padding:14px}
  .rtable tr.main td{padding:0;border:0}
  .rtable tr.main td.wide{grid-column:1 / -1}
  .rtable td[data-label]::before{content:attr(data-label);display:block;font-size:11px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--subtle);margin-bottom:3px}
  .rtable .num{text-align:left}
  .rtable .scell{justify-content:flex-start}
  .rtable .scell .bar{width:40px}
  html.js .rtable tbody.prow.open tr.detail{display:block}
  tr.detail td{padding:12px 14px;border:0}
  .pfixes li{grid-template-columns:1fr auto}
  .pfixes li .cat{display:none}
  .page-sort-m{display:inline-flex !important}
  .group-head small,.gates-wrap h3 small{flex-basis:100%}
  .ptable tr.main{grid-template-columns:1.6fr 1fr 1fr .6fr}
  .ptable td.tcol{display:none}
  .ptable .typ-m{display:inline}
  .ptable td.subs .bar{display:none}
  .mocks{grid-template-columns:1fr}
  .hblock{padding:16px 14px}
  .hd-body{padding-left:4px}
  .dpages{padding-left:12px}
  .cwv{padding:14px}
  .cwv-meta{margin-left:0;flex-basis:100%}
  .vitals{grid-template-columns:repeat(2,minmax(0,1fr))}
  .htable{overflow-x:auto}
  .lrow{grid-template-columns:1fr;gap:4px}
  .rtable .cg th{display:block;padding:14px}
}
.page-sort-m{display:none !important}
.typ-m{display:none;font-size:12px;color:var(--subtle);margin-left:6px}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none !important;transition:none !important;scroll-behavior:auto !important}}

/* Print */
@media print{
  body{background:#fff;color:#000;font-size:12px}
  .topbar,.tools,.fix-toolbar,.page-toolbar,.skip,.done-toggle,.fix-anchor,.patch-bar .acts,.row-toggle,.keys,#reset-done,.no-print{display:none !important}
  .wrap{max-width:none;padding:0}
  main > section{padding-top:18px;break-inside:auto}
  .card,.fix,.kpi,.hero{box-shadow:none;break-inside:avoid}
  .fix{break-inside:avoid;page-break-inside:avoid}
  pre.code{max-height:none;white-space:pre-wrap;overflow:visible}
  pre.code .ln{white-space:pre-wrap;min-width:0}
  html.js tbody.prow tr.detail{display:table-row !important}
  .fix-group[hidden],.fix[hidden]{display:block !important}
  tbody.prow[hidden]{display:table-row-group !important}
  .gate .pop{position:static;box-shadow:none;border:0;padding:4px 0 0;width:auto}
  a.print-url::after{content:" (" attr(href) ")";font-size:.85em;color:#555;overflow-wrap:anywhere}
  details > summary .chev{display:none}
  .img-bar,.tabs{display:none !important}
  .share-panel[hidden]{display:block !important}
  .mocks{grid-template-columns:repeat(3,minmax(0,1fr))}
  .stage,figure.mock,.hblock,.vital{break-inside:avoid}
}
`;

/** The CSS without comments, line breaks and the last ";" of each block. The CSS has no line breaks or ";}" in strings. */
export const MIN_CSS = CSS.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s*\n\s*/g, "").replace(/;}/g, "}");

// ---------------------------------------------------------------------------------------------
// Render parts
// ---------------------------------------------------------------------------------------------

/** A grade badge. `estimate` gives it an outline style and a "≈" sign, for a score with low confidence. */
export function gradeBadge(grade: Grade | null, label?: string, estimate = false): string {
  const g = grade ?? null;
  const cls = g ? `g${g.toLowerCase()}` : "gn";
  const est = estimate && g !== null;
  const aria = label ?? (g ? `${est ? "Estimated grade" : "Grade"} ${g}` : "No grade");
  return `<span class="grade ${cls}${est ? " est" : ""}" title="${esc(aria)}"><span class="sr-only">${esc(aria)}: </span><span aria-hidden="true">${est ? "≈ " : ""}${g ?? "–"}</span></span>`;
}

function fillClass(score: number | null): string {
  return score === null ? "fn" : `f${gradeOf(score).toLowerCase()}`;
}

function bar(score: number | null, label: string): string {
  const w = score === null ? 0 : Math.max(0, Math.min(100, score));
  return `<div class="bar" role="img" aria-label="${esc(label)}"><span class="${fillClass(score)}" style="width:${w}%"></span></div>`;
}

export function scoreRing(score: number | null, grade: Grade | null, estimate = false, name = "overall score"): string {
  const r = 52;
  const c = 2 * Math.PI * r;
  const v = score === null ? 0 : Math.max(0, Math.min(100, score));
  const off = c * (1 - v / 100);
  const stroke = grade ? `s${grade.toLowerCase()}` : "";
  const label = score === null ? `No ${name}` : `${name.charAt(0).toUpperCase()}${name.slice(1)} ${num(v)} of 100${grade ? `, grade ${grade}` : ""}${estimate ? ", an estimate" : ""}`;
  return `<div class="ring" role="img" aria-label="${esc(label)}">
<svg viewBox="0 0 120 120" aria-hidden="true" focusable="false"><circle class="track" cx="60" cy="60" r="${r}" fill="none" stroke-width="10"/><circle class="val ${stroke}" cx="60" cy="60" r="${r}" fill="none" stroke-width="10" stroke-linecap="round" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${off.toFixed(2)}"/></svg>
<div class="center" aria-hidden="true"><div class="score">${score === null ? "–" : num(v)}</div><div class="of">of 100${estimate && score !== null ? ` · <span class="est-cap">estimate</span>` : ""}</div>${gradeBadge(grade, undefined, estimate)}</div></div>`;
}

function topbar(m: ReportModel): string {
  const nav: Array<[string, string]> = [
    ["overview", "Overview"],
    ["fixes", "Fix plan"],
  ];
  if (m.share?.length) nav.push(["share", "Sharing"]);
  if (m.kind === "site") nav.push(["pages", "Pages"]);
  if (hasHealth(m)) nav.push(["health", "Site health"]);
  nav.push(["crawlers", "Crawlers"], ["about", "About"]);
  return renderTopbar(m.host, gradeBadge(m.scores.grade, undefined, m.scores.lowConfidence), nav);
}

/**
 * The sticky top bar: the host, a badge (markup made by the caller), the section links and the tool buttons.
 * `patches: false` leaves out the button that expands the patches.
 */
export function renderTopbar(host: string, badge: string, nav: ReadonlyArray<readonly [string, string]>, opts: { patches?: boolean } = {}): string {
  const expand = opts.patches === false
    ? ""
    : `<button type="button" class="btn js-only" id="expand-btn" aria-pressed="false" title="Expand or collapse all patches (E)">${I.expand}<span class="btn-label">Expand patches</span></button>\n`;
  return `<header class="topbar"><div class="wrap">
<div class="brand">${I.mark}<span class="host" title="${esc(host)}">${esc(host)}</span>${badge}</div>
<nav class="nav" aria-label="Sections">${nav.map(([id, label]) => `<a href="#${esc(id)}">${esc(label)}</a>`).join("")}</nav>
<div class="tools">
${expand}<button type="button" class="btn js-only" id="theme-btn" data-mode="system" aria-label="Theme: System. Select to change." title="Theme"><span class="ic ic-system">${I.system}</span><span class="ic ic-light">${I.sun}</span><span class="ic ic-dark">${I.moon}</span><span class="btn-label">System</span></button>
<button type="button" class="btn js-only" id="print-btn" title="Print or save as PDF">${I.print}<span class="btn-label">Print</span></button>
</div></div></header>`;
}

function gateChip(g: ReportGate): string {
  const credit = g.credit === null ? "Credit unknown" : `Access credit ${Math.round(g.credit * 100)}%`;
  return `<li><details class="gate ${g.status}"><summary aria-label="${esc(`${g.label}: ${GATE_TEXT[g.status]}`)}">${GATE_ICON[g.status]}<span>${esc(g.label)}</span><span class="st">${GATE_TEXT[g.status]}</span></summary>
<div class="pop" role="note"><b>${esc(g.label)} · ${GATE_TEXT[g.status]}</b><p>${esc(g.detail)}</p><p class="meta"><span class="mono">${esc(g.id)}</span> · ${credit}</p></div></details></li>`;
}

/** The fix counts that the hero, the tiles and the fix plan show. All parts use these numbers. */
interface FixCounts {
  total: number;
  scored: number;
  top: number;
  /** Scored fixes for one page of a site report. They have their own group. */
  page: number;
  small: number;
  unscored: number;
  /** Fixes in the page templates. */
  template: number;
}

/** The groups of the fix plan. All counts and the plan use this split. */
function fixGroups(m: ReportModel): { top: ReportFix[]; page: ReportFix[]; small: ReportFix[]; unscored: ReportFix[] } {
  const scored = m.fixes.filter((f) => !f.unscored);
  const isPage = (f: ReportFix) => m.kind === "site" && f.scope === "page";
  const multi = scored.filter((f) => !isPage(f));
  return {
    top: sortFixes(multi.filter((f) => f.gain >= 1)),
    page: sortFixes(scored.filter(isPage)),
    small: sortFixes(multi.filter((f) => f.gain < 1)),
    unscored: sortFixes(m.fixes.filter((f) => f.unscored)),
  };
}

function fixCounts(m: ReportModel): FixCounts {
  const g = fixGroups(m);
  const scored = g.top.length + g.page.length + g.small.length;
  const template = m.fixes.filter((f) => ownerOf(f) === "template").length;
  return { total: m.fixes.length, scored, top: g.top.length, page: g.page.length, small: g.small.length, unscored: g.unscored.length, template };
}

/** A short breakdown of the fixes, for example "2 top fixes · 1 on one page · 4 small · 1 not scored". */
function fixBreakdown(c: FixCounts): string {
  const parts: string[] = [];
  if (c.top) parts.push(plural(c.top, "top fix", "top fixes"));
  if (c.page) parts.push(`${c.page} on one page`);
  if (c.small) parts.push(`${c.small} small`);
  if (c.unscored) parts.push(`${c.unscored} not scored`);
  return parts.join(" · ");
}

/** The "Start here" box of the hero: the first fix of the plan, with a link to its card. */
function nextStep(m: ReportModel, ids: Map<ReportFix, string>, c: FixCounts): string {
  const g = fixGroups(m);
  const first = g.top[0] ?? sortFixes([...g.page, ...g.small])[0] ?? g.unscored[0];
  if (!first) {
    return `<div class="next ok">${I.check}<div><b>Nothing to fix.</b> <span class="muted">Every scored check passed.</span></div></div>`;
  }
  const id = ids.get(first) ?? "fixes";
  const gain = first.unscored ? `<span class="next-gain none">Not scored</span>` : `<span class="next-gain">+${fmtGain(first.gain)} pts</span>`;
  const more = c.total > 1 ? `<a class="next-all" href="#fixes">See all ${c.total} fixes</a>` : "";
  return `<div class="next"><span class="eyebrow">Start here</span><div class="next-row"><a class="next-title" href="#${id}">${esc(first.title)}${I.chevron}</a>${gain}</div>
<p class="next-meta">${esc(scopeText(first, m.kind))} · ${first.category === "seo" ? "SEO" : "GEO"} · ${OWNER_LABEL[ownerOf(first)]}${more ? ` · ${more}` : ""}</p></div>`;
}

/** The number of applied patch titles that the what-if card shows before it collapses the rest. */
const WHAT_IF_VISIBLE = 5;

/** A score with its grade badge, or a dash when the score is unknown. */
function scoreWithGrade(score: number | null, grade: Grade | null, cls: string, estimate = false): string {
  const g = grade ?? (score === null ? null : gradeOf(score));
  return `<span class="wi-score ${cls}">${score === null ? "–" : num(score)}${gradeBadge(g, undefined, estimate)}</span>`;
}

/** A subscore change, for example "GEO 70 → 81". */
function subChange(label: string, before: number | null, after: number | null): string {
  const v = (n: number | null) => (n === null ? "–" : num(n));
  return `<span>${label} ${v(before)} → <b>${v(after)}</b></span>`;
}

/**
 * The what-if card: the score of a copy of the page with the suggested patches pasted in.
 * The tool did this in memory. The card tells clearly that nothing on the site changed.
 */
function whatIfCard(m: ReportModel): string {
  const w = m.whatIf;
  if (!w) return "";
  const s = m.scores;
  const delta = s.overall !== null && w.score !== null ? Math.round(w.score) - Math.round(s.overall) : null;
  const deltaText = delta !== null && delta !== 0 ? `<span class="wi-delta">${delta > 0 ? "+" : ""}${delta} pts</span>` : "";
  const label = `Score now ${s.overall === null ? "unknown" : num(s.overall)}, simulated score with the patches ${w.score === null ? "unknown" : num(w.score)}`;
  const jump = `<div class="wi-jump" role="img" aria-label="${esc(label)}">${scoreWithGrade(s.overall, s.grade, "now", s.lowConfidence)}${I.arrow}${scoreWithGrade(w.score, w.grade, "after")}${deltaText}</div>`;
  const subs = `<div class="wi-subs">${subChange("GEO", s.geo, w.geo)}${subChange("SEO", s.seo, w.seo)}</div>`;

  let meta = "";
  let lists = "";
  if (m.kind === "site") {
    const open = m.fixes.filter((f) => !f.unscored && !f.patch).length;
    meta = `<p class="wi-meta">Over <b>${plural(w.pages ?? 0, "page", "pages")}</b>, each with its own patches pasted in.</p>`;
    if (open) {
      lists = `<div class="wi-lists"><div><h4>Still needs a person:</h4><p class="wi-meta" style="margin:0">${plural(open, "scored fix has", "scored fixes have")} no patch: mostly writing work. <a href="#fixes">See the fix plan</a>.</p></div></div>`;
    }
  } else {
    meta = `<p class="wi-meta"><b>${plural(w.applied.length, "patch", "patches")}</b> · <b>${plural(w.placeholders, "value", "values")}</b> to fill</p>`;
    const li = (t: string) => `<li><span>${I.check}${esc(t)}</span></li>`;
    const shown = w.applied.slice(0, WHAT_IF_VISIBLE).map(li).join("");
    const rest = w.applied.slice(WHAT_IF_VISIBLE);
    const more = rest.length
      ? `<details class="wi-more"><summary>Show ${rest.length} more</summary><ul class="wi-list">${rest.map(li).join("")}</ul></details>`
      : "";
    const applied = w.applied.length ? `<div><h4>Patches in the simulation</h4><ul class="wi-list">${shown}</ul>${more}</div>` : "";
    const still = w.stillOpen.length
      ? `<div><h4>Still needs a person:</h4><ul class="wi-list open">${w.stillOpen
          .map((f) => `<li><span>${I.pen}${esc(f.title)}</span><span class="gain">+${fmtGain(f.gain)} pts</span></li>`)
          .join("")}</ul></div>`
      : "";
    lists = applied || still ? `<div class="wi-lists">${applied}${still}</div>` : "";
  }

  return `<div class="whatif card" id="whatif" role="region" aria-labelledby="whatif-h">
<div class="wi-head"><h3 id="whatif-h">What if you paste the patches</h3><span class="pill sim">Simulation · nothing changed</span></div>
<div>${jump}${subs}${meta}</div>${lists}
<p class="wi-note">${esc(w.note)}</p></div>`;
}

function overview(m: ReportModel, ids: Map<ReportFix, string>): string {
  const s = m.scores;
  const [headline, lede] = s.grade ? VERDICT[s.grade] : ["No score", "The audit could not score this page. See the notes below."];
  const kindLabel = m.kind === "site" ? `Site report · ${plural(m.stats.pagesAudited, "page", "pages")}` : "Page report";
  const meanNote = s.seo === null ? "No SEO check applies, so the overall score is the GEO score." : "The overall score is the mean of GEO and SEO.";
  const counts = fixCounts(m);

  const pt = m.kind === "page" && m.pageType
    ? `<p class="ptype"><span class="muted">Page type</span> <b>${esc(m.pageType.type)}</b>${m.pageType.reason ? `<span class="muted">· ${esc(m.pageType.reason)}</span>` : ""}</p>`
    : "";

  // Low confidence is a caveat about the GEO number, not a problem of the site. Thus the note is neutral.
  const lowPages = m.pages.filter((p) => p.lowConfidence).length;
  const one = m.kind === "page" || lowPages === 1;
  const lowWhat = m.kind === "site"
    ? `${lowPages || "More than half"} of ${plural(m.pages.length || m.stats.pagesAudited, "page", "pages")} ${one ? "has" : "have"} little text`
    : "The page has little text";
  const low = s.lowConfidence
    ? `<div class="callout" role="note">${I.info}<p><b>GEO is an estimate here.</b> ${esc(lowWhat)}, so ${one ? "its" : "their"} GEO score is less certain. Use it as a guide.</p></div>`
    : "";

  const notesLink = m.notes.length ? `<p class="hero-url"><a href="#about">${plural(m.notes.length, "audit note", "audit notes")}</a> about this run.</p>` : "";

  const hero = `<div class="hero card">${scoreRing(s.overall, s.grade, s.lowConfidence)}
<div class="hero-main"><p class="eyebrow">${esc(kindLabel)}</p><h1>${esc(headline)}</h1><p class="lede">${esc(lede)} ${meanNote}</p>
<p class="hero-url">${link(m.url, m.url, "print-url")}</p>${pt}
<div class="subscores">
<div class="sub"><div class="row"><span>GEO <small>AI answer engines</small></span><b>${s.geo === null ? "–" : num(s.geo)}</b></div>${bar(s.geo, `GEO score ${s.geo === null ? "unknown" : num(s.geo)} of 100`)}</div>
<div class="sub"><div class="row"><span>SEO <small>classic search</small></span><b>${s.seo === null ? "–" : num(s.seo)}</b></div>${bar(s.seo, `SEO score ${s.seo === null ? "unknown" : num(s.seo)} of 100`)}</div>
</div>${nextStep(m, ids, counts)}${low}${notesLink}</div></div>`;

  const st = m.stats;
  const potential = s.overall !== null && st.potentialScore !== null ? Math.min(100, Math.round(s.overall + st.potentialScore)) : null;
  const tiles: string[] = [];
  if (m.kind === "site") {
    tiles.push(`<div class="kpi card"><div class="label">Pages audited</div><div class="value">${st.pagesAudited}</div><div class="hint${st.pagesFailed ? " bad" : ""}">${st.pagesFailed ? `${st.pagesFailed} failed to load` : "All pages loaded"}</div></div>`);
  } else {
    const passed = m.gates.filter((g) => g.status === "pass").length;
    tiles.push(`<div class="kpi card"><div class="label">Access gates</div><div class="value">${passed}<small>/ ${m.gates.length}</small></div><div class="hint">pass</div></div>`);
  }
  tiles.push(`<a class="kpi card kpi-link" href="#fixes"><div class="label">Fixes to do</div><div class="value">${counts.total}</div><div class="hint">${counts.total ? esc(fixBreakdown(counts)) : "Nothing to fix"}</div></a>`);
  const w = m.whatIf;
  if (w) {
    // One projection only: the tile shows the simulation of the card, not the sum of the fix gains.
    const sim = w.score === null ? null : Math.round(w.score);
    const allHint = potential !== null && sim !== null && potential > sim ? ` · about ${potential} with all fixes` : "";
    tiles.push(`<a class="kpi card kpi-link" href="#whatif"><div class="label">With the suggested patches <span class="sim-tag">(simulated)</span></div><div class="value">${sim === null ? "–" : sim}${sim !== null ? `<small>/ 100</small>` : ""}</div><div class="hint">Nothing changed${allHint}</div></a>`);
  } else {
    const gainHint = st.potentialScore !== null && st.potentialScore > 0
      ? `+${num(st.potentialScore)} pts if you do ${counts.scored === 1 ? "the scored fix" : `all ${counts.scored} scored fixes`}`
      : "No score gains left";
    tiles.push(`<div class="kpi card"><div class="label">Potential score</div><div class="value">${potential === null ? "–" : potential}${potential !== null ? `<small>/ 100</small>` : ""}</div><div class="hint">${gainHint}</div></div>`);
  }
  if (m.kind === "site" && s.grades) {
    const grades: Grade[] = ["A", "B", "C", "D", "F"];
    const max = Math.max(1, ...grades.map((g) => s.grades?.[g] ?? 0));
    const desc = grades.map((g) => `${g}: ${s.grades?.[g] ?? 0}`).join(", ");
    tiles.push(`<div class="kpi card"><div class="label">Grade distribution</div><div class="dist" role="img" aria-label="${esc(`Pages per grade. ${desc}`)}">${grades
      .map((g) => {
        const n = s.grades?.[g] ?? 0;
        return `<div class="col" aria-hidden="true"><span class="n">${n}</span><span class="b f${g.toLowerCase()}" style="height:${Math.round((n / max) * 30)}px"></span><span class="l">${g}</span></div>`;
      })
      .join("")}</div></div>`);
  } else {
    const done = m.fixes.filter((f) => f.patch).length;
    tiles.push(`<div class="kpi card"><div class="label">Ready-made patches</div><div class="value">${done}</div><div class="hint">copy, fill in, paste</div></div>`);
  }

  // The gates that need attention come first, so the reader sees them without a search.
  const passCount = m.gates.filter((g) => g.status === "pass").length;
  const gateOrder: Record<GateStatus, number> = { fail: 0, partial: 1, unknown: 2, pass: 3 };
  const orderedGates = [...m.gates].sort((a, b) => gateOrder[a.status] - gateOrder[b.status]);
  const open = m.gates.length - passCount;
  const gateStatus = open
    ? `<span class="gstat bad">${I.warn}${open} of ${m.gates.length} need attention</span>`
    : `<span class="gstat ok">${I.check}All ${m.gates.length} pass</span>`;
  const gates = m.gates.length
    ? `<div class="gates-wrap"><h3 id="gates-h">Access gates ${gateStatus}<small>Select a gate for details</small></h3><ul class="gates" aria-labelledby="gates-h">${orderedGates.map(gateChip).join("")}</ul></div>`
    : "";

  return `<section id="overview" aria-labelledby="overview-h"><h2 id="overview-h" class="sr-only">Overview</h2>${hero}${whatIfCard(m)}<div class="kpis">${tiles.join("")}</div>${gates}${webVitalsCard(m)}</section>`;
}

/** Splits a line into text and placeholder marks. The function escapes all parts. */
function highlight(line: string, placeholders: string[]): { html: string; hits: number } {
  const phs = [...new Set(placeholders.filter((p) => p.length > 0))].sort((a, b) => b.length - a.length);
  if (!phs.length) return { html: esc(line), hits: 0 };
  let out = "";
  let i = 0;
  let hits = 0;
  while (i < line.length) {
    let best = -1;
    let bestPh = "";
    for (const p of phs) {
      const at = line.indexOf(p, i);
      if (at >= 0 && (best < 0 || at < best)) {
        best = at;
        bestPh = p;
      }
    }
    if (best < 0) break;
    out += esc(line.slice(i, best)) + `<mark class="todo">${esc(bestPh)}</mark>`;
    hits++;
    i = best + bestPh.length;
  }
  out += esc(line.slice(i));
  return { html: out, hits };
}

function codeBlock(content: string, placeholders: string[]): string {
  const lines = content.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
  return `<pre class="code" tabindex="0"><code>${lines
    .map((l) => {
      const h = highlight(l, placeholders);
      return `<span class="ln${h.hits ? " has-todo" : ""}">${h.html || " "}</span>`;
    })
    .join("")}</code></pre>`;
}

function scopeText(f: ReportFix, kind: ReportModel["kind"] = "page"): string {
  if (f.scope === "site") return "Site-wide";
  if (f.scope === "page") return kind === "site" ? "1 page" : "This page";
  const n = f.pagesAffected ?? 0;
  const share = f.share !== undefined ? ` · ${Math.round(f.share * 100)}%` : "";
  return `${plural(n, "page", "pages")}${share}`;
}

type Owner = ReportFix["owner"];
const OWNERS: Owner[] = ["content", "template", "server"];
const OWNER_LABEL: Record<Owner, string> = { content: "Content", template: "Templates", server: "Server" };
const OWNER_ICON: Record<Owner, string> = { content: I.pen, template: I.layout, server: I.server };
const OWNER_HINT: Record<Owner, string> = {
  content: "Writers or marketing change the page text",
  template: "A developer changes the page template. One change often fixes many pages.",
  server: "A change to robots.txt, the headers or the hosting",
};

/** The owner of a fix. A value that is not known becomes `content`, so it cannot get into an attribute. */
function ownerOf(f: ReportFix): Owner {
  return OWNERS.includes(f.owner) ? f.owner : "content";
}

const IMPACTS: Impact[] = ["high", "medium", "low"];

/** The check weight of a fix. A value that is not known becomes `low`. */
function impactOf(f: ReportFix): Impact {
  return IMPACTS.includes(f.impact) ? f.impact : "low";
}

const WEIGHT_HINT = "How much this check counts on one page. The points show the real effect on this report.";

/** The page list of a variant or a single-page fix. */
function pageList(pages: string[]): string {
  return `<ul>${pages.map((u) => `<li>${link(u, u, "print-url mono")}</li>`).join("")}</ul>`;
}

function fixCard(f: ReportFix, domId: string, h: "h3" | "h4", kind: ReportModel["kind"]): string {
  // The check weight is how much the check counts on one page. The gain ("+7 pts") is the effect on this report.
  // The weight is a secondary pill, so a "low" weight next to a large gain does not look like a contradiction.
  const impact = impactOf(f);
  const owner = ownerOf(f);
  const imp = `<span class="pill wt imp-${impact}" title="${WEIGHT_HINT}"><span class="dot"></span>Check weight: ${impact}</span>`;
  const own = `<span class="pill own" title="${esc(OWNER_HINT[owner])}">${OWNER_ICON[owner]}${OWNER_LABEL[owner]}</span>`;
  const cat = `<span class="pill cat">${f.category === "seo" ? "SEO" : "GEO"}</span>`;
  const onePage = kind === "site" && f.scope === "page" ? (f.examples?.[0] ?? null) : null;
  const scope = `<span class="pill">${esc(scopeText(f, kind))}</span>${onePage ? `<span class="pill pg">${pathLink(onePage, "print-url")}</span>` : ""}`;
  let gainNote = "pts";
  if (kind === "site" && f.pageGain !== undefined && f.scope !== "site") {
    gainNote = f.scope === "page" ? `site pts · +${fmtGain(f.pageGain)} on this page` : `site pts · avg +${fmtGain(f.pageGain)} on ${plural(f.pagesAffected ?? 0, "page", "pages")}`;
  }
  const gain = f.unscored
    ? `<div class="gain none"><b>Not scored</b><span>no score change</span></div>`
    : `<div class="gain"><b>+${fmtGain(f.gain)}</b><span>${esc(gainNote)}</span></div>`;

  const parts: string[] = [];
  const variants = f.variants?.filter((v) => v.pages.length) ?? [];
  if (variants.length > 1) {
    // Different pages have different findings. One message for all of them would be wrong on some pages.
    const items = variants
      .map((v) => `<li class="var"><p class="var-msg">${esc(v.message)}</p><p class="var-do"><span>Do</span> ${esc(v.fix)}</p><details class="sub"><summary>${I.chevron}${plural(v.pages.length, "page", "pages")}</summary>${pageList(v.pages)}</details></li>`)
      .join("");
    parts.push(`<div class="kv"><span>Found</span><div><p class="var-lead">${plural(variants.length, "different finding", "different findings")} on these pages:</p><ul class="vars">${items}</ul></div></div>`);
  } else {
    parts.push(`<div class="kv"><span>Found</span><p>${esc(f.message)}</p></div>`);
    parts.push(`<div class="kv"><span>Do</span><p>${esc(f.fix)}</p></div>`);
  }
  if (f.together?.length) {
    parts.push(`<p class="together">Fix together with ${f.together.map((t) => `<b>${esc(checkTitle(t))}</b>`).join(", ")}. The gain needs all of them.</p>`);
  }
  if (f.scope === "page" && kind === "site" && (f.examples?.length ?? 0) > 1) {
    parts.push(`<details class="sub"><summary>${I.chevron}Pages (${f.examples?.length})</summary>${pageList(f.examples ?? [])}</details>`);
  }
  if (f.scope === "recurring" && f.examples?.length && variants.length <= 1) {
    const more = (f.pagesAffected ?? 0) > f.examples.length ? ` of ${f.pagesAffected}` : "";
    parts.push(`<details class="sub"><summary>${I.chevron}Example pages (${f.examples.length}${more})</summary><ul>${f.examples.map((u) => `<li>${link(u, u, "print-url mono")}</li>`).join("")}</ul></details>`);
  }
  if (f.patch) {
    const p = f.patch;
    const n = p.placeholders.length;
    const phBadge = n ? `<span class="ph-count">${plural(n, "placeholder", "placeholders")} to fill</span>` : "";
    const phList = n
      ? `<div class="ph-list"><b>Fill in:</b>${p.placeholders.map((x) => `<span class="mono">${esc(x)}</span>`).join("<span aria-hidden=\"true\">·</span>")}</div>`
      : "";
    const k = esc(f.key);
    parts.push(`<details class="patch"><summary>${I.chevron}Show patch · <span class="mono">${esc(p.kind)}</span> ${phBadge}</summary>
<div class="patch-box"><div class="patch-bar"><p>${esc(p.apply)}</p><div class="acts"><button type="button" class="btn" data-copy="${k}" hidden>${I.copy}<span class="btn-label">Copy</span></button><button type="button" class="btn" data-download="${k}" hidden title="${esc(p.filename)}">${I.download}<span class="btn-label">Download</span></button></div></div>
${codeBlock(p.content, p.placeholders)}${phList}</div></details>`);
  }

  return `<article class="fix card" id="${domId}" tabindex="-1" data-key="${esc(f.key)}" data-cat="${f.category === "seo" ? "seo" : "geo"}" data-impact="${impact}" data-owner="${owner}" data-patch="${f.patch ? "1" : "0"}" aria-labelledby="${domId}-t">
<div class="fix-head"><label class="done-toggle no-print" title="Mark as done"><input type="checkbox" class="done-cb" aria-label="${esc(`Mark as done: ${f.title}`)}"><span class="box" aria-hidden="true">${I.check}</span></label>
<div><${h} class="fix-title" id="${domId}-t"><span>${esc(f.title)}</span><a class="fix-anchor" href="#${domId}" aria-label="${esc(`Link to this fix: ${f.title}`)}" title="Link to this fix">${I.link}</a></${h}><div class="pills">${cat}${scope}${own}${imp}</div></div>
${gain}</div><div class="fix-body">${parts.join("")}</div></article>`;
}

function sortFixes(list: ReportFix[]): ReportFix[] {
  return [...list].sort((a, b) => b.gain - a.gain || IMPACT_RANK[a.impact] - IMPACT_RANK[b.impact] || a.title.localeCompare(b.title));
}

function fixPlan(m: ReportModel, ids: Map<ReportFix, string>): string {
  const c = fixCounts(m);
  const summary = c.total ? `<b>${plural(c.total, "fix", "fixes")}</b>: ${esc(fixBreakdown(c))}. ` : "";
  const tpl = c.template && m.kind === "site"
    ? ` <b>${c.template} of them ${c.template === 1 ? "is a template fix" : "are template fixes"}</b>: one change in a template often fixes many pages.`
    : "";
  const head = `<div class="sec-head"><div><h2 id="fixes-h">Fix plan</h2><p>${summary}The plan sorts the fixes by score gain, so start at the top. Each card says what the audit found and what to do.${tpl}</p></div></div>`;
  if (!m.fixes.length) {
    return `<section id="fixes" aria-labelledby="fixes-h">${head}<div class="card empty"><span class="big">${I.check}</span><h3>Nothing to fix, nice.</h3><p>Every scored check passed. Run the audit again after big changes.</p></div></section>`;
  }
  const { top: main, page: onePage, small, unscored } = fixGroups(m);
  const card = (f: ReportFix, h: "h3" | "h4") => fixCard(f, ids.get(f) ?? "fix-x", h, m.kind);

  const overall = m.scores.overall;
  const top = `<div class="plan-top card js-only"><div><div class="prog-row"><span>Your progress</span><b id="progress-text">0 of ${m.fixes.length} done</b></div>
<div id="progress" role="progressbar" aria-label="Fixes done" aria-valuemin="0" aria-valuemax="${m.fixes.length}" aria-valuenow="0"><div class="bar"><span id="progress-bar"></span></div></div>
<p class="muted" style="font-size:12.5px;margin-top:8px">Tick a card when you finish it. This browser remembers it. <button type="button" class="btn ghost" id="reset-done" hidden style="height:24px;font-size:12px;padding:0 6px">Reset</button></p></div>
${overall !== null ? `<div class="proj"><div class="label" title="An estimate from the gains of the cards that you tick. It is not the simulation.">Projected from ticked fixes</div><div><span class="value" id="projected">${num(overall)}</span><span class="delta" id="projected-delta"></span></div><div class="est">Now ${num(overall)}${m.stats.potentialScore ? ` · ${Math.min(100, Math.round(overall + m.stats.potentialScore))} when all are done` : ""}</div></div>` : ""}</div>`;

  const toolbar = `<div class="fix-toolbar" hidden role="search" aria-label="Filter fixes">
<div class="searchbox">${I.search}<label class="sr-only" for="fix-search">Search fixes</label><input type="search" id="fix-search" placeholder="Search fixes" autocomplete="off" spellcheck="false"><kbd aria-hidden="true">/</kbd></div>
<div class="chips" role="group" aria-label="Category"><button type="button" class="chip" data-filter-cat="all" aria-pressed="true">All</button><button type="button" class="chip" data-filter-cat="geo" aria-pressed="false">GEO</button><button type="button" class="chip" data-filter-cat="seo" aria-pressed="false">SEO</button></div>
<div class="chips" role="group" aria-label="Owner"><span class="chips-label">Owner</span>${OWNERS.map((o) => `<button type="button" class="chip" data-filter-owner="${o}" aria-pressed="false" title="${esc(OWNER_HINT[o])}">${OWNER_ICON[o]}${OWNER_LABEL[o]}</button>`).join("")}</div>
<div class="chips" role="group" aria-label="Check weight"><span class="chips-label" title="${WEIGHT_HINT}">Check weight</span><button type="button" class="chip" data-filter-impact="high" aria-pressed="false"><span class="dot imp-high"></span>High</button><button type="button" class="chip" data-filter-impact="medium" aria-pressed="false"><span class="dot imp-medium"></span>Medium</button><button type="button" class="chip" data-filter-impact="low" aria-pressed="false"><span class="dot imp-low"></span>Low</button></div>
<div class="chips" role="group" aria-label="More filters"><button type="button" class="chip" data-filter-patch aria-pressed="false">Has patch</button><button type="button" class="chip" data-filter-done aria-pressed="false">Hide done</button><button type="button" class="chip" id="fix-clear" hidden>Clear filters</button></div>
<span class="count" id="fix-count" aria-live="polite"></span></div>`;

  const groups: string[] = [];
  if (main.length) {
    groups.push(`<div class="fix-group"><h3 class="group-head">Top fixes <small>${plural(main.length, "fix", "fixes")}, 1 point or more each</small></h3><div class="fix-list">${main.map((f) => card(f, "h4")).join("")}</div></div>`);
  }
  if (onePage.length) {
    const pageGain = onePage.reduce((sum, f) => sum + f.gain, 0);
    groups.push(`<details class="fix-group group"><summary>${I.chevron}Fixes on one page <small class="muted" style="font-weight:400">${plural(onePage.length, "fix", "fixes")} for a single page · +${fmtGain(pageGain)} site pts in total</small></summary><div class="fix-list">${onePage.map((f) => card(f, "h4")).join("")}</div></details>`);
  }
  if (small.length) {
    const smallGain = small.reduce((sum, f) => sum + f.gain, 0);
    groups.push(`<details class="fix-group group"><summary>${I.chevron}Also worth fixing <small class="muted" style="font-weight:400">${plural(small.length, "small fix", "small fixes")}, under 1 point each · +${fmtGain(smallGain)} pts in total</small></summary><div class="fix-list">${small.map((f) => card(f, "h4")).join("")}</div></details>`);
  }
  if (unscored.length) {
    groups.push(`<div class="fix-group muted"><h3 class="group-head">Reported, not scored <small>These checks do not change the score, but they help AI crawlers and agents.</small></h3><div class="fix-list">${unscored.map((f) => card(f, "h4")).join("")}</div></div>`);
  }
  if (!main.length && !small.length && !onePage.length) {
    groups.unshift(`<div class="card empty"><span class="big">${I.check}</span><h3>Nothing to fix in the score, nice.</h3><p>All scored checks pass. Some extra checks are below.</p></div>`);
  }
  const empty = `<div class="card empty" id="fix-empty" hidden><h3>No fixes match the filters</h3><p>Change the search or the filters.</p><button type="button" class="btn" id="fix-empty-clear">Clear filters</button></div>`;

  return `<section id="fixes" aria-labelledby="fixes-h">${head}${top}${toolbar}${groups.join("")}${empty}</section>`;
}

function scoreCell(score: number | null, label: string, withGrade: boolean): string {
  if (score === null) return `<span class="muted">–</span>`;
  const g = gradeOf(score);
  return `<div class="scell">${bar(score, `${label} ${num(score)} of 100`)}<b>${num(score)}</b>${withGrade ? gradeBadge(g) : ""}</div>`;
}

/** Finds the fix card for a failed check of a page. Returns the DOM id of the card, or undefined. */
type CardFinder = (checkId: string, pageUrl: string) => string | undefined;

/**
 * Finds the card for a check of a page. The order is: a single-page fix for that page, a recurring fix
 * that lists the page, then the first card for the check id.
 */
function cardFinder(byCheck: Map<string, Array<{ fix: ReportFix; id: string }>>): CardFinder {
  return (checkId, pageUrl) => {
    const list = byCheck.get(checkId) ?? [];
    const has = (f: ReportFix) => Boolean(f.examples?.includes(pageUrl) || f.variants?.some((v) => v.pages.includes(pageUrl)));
    const pick = list.find((c) => c.fix.scope === "page" && has(c.fix))
      ?? list.find((c) => c.fix.scope === "recurring" && has(c.fix))
      ?? list.find((c) => c.fix.scope === "recurring")
      ?? list.find((c) => c.fix.scope === "page")
      ?? list[0];
    return pick?.id;
  };
}

function pagesSection(m: ReportModel, cardFor: CardFinder): string {
  const head = `<div class="sec-head"><div><h2 id="pages-h">Pages</h2><p>Every audited page with its scores. Open a row to see the checks that failed on that page.</p></div></div>`;
  if (!m.pages.length) {
    return `<section id="pages" aria-labelledby="pages-h">${head}<div class="card empty"><h3>No pages</h3><p>The audit found no pages to score.</p></div></section>`;
  }
  const types = [...new Set(m.pages.map((p) => p.pageType ?? "unknown"))].sort();
  const anyFailed = m.pages.some((p) => p.error !== null || p.score === null);
  const toolbar = `<div class="page-toolbar" hidden>
<div class="searchbox">${I.search}<label class="sr-only" for="page-search">Search pages</label><input type="search" id="page-search" placeholder="Search by path or title" autocomplete="off" spellcheck="false"></div>
<label class="sr-only" for="page-type">Page type</label><select class="select" id="page-type"><option value="">All types</option>${types.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join("")}${anyFailed ? `<option value="__failed">Failed pages</option>` : ""}</select>
<span class="page-sort-m"><label class="sr-only" for="page-sort">Sort pages</label><select class="select" id="page-sort"><option value="score:desc">Score, high to low</option><option value="score:asc">Score, low to high</option><option value="geo:asc">GEO, low to high</option><option value="seo:asc">SEO, low to high</option><option value="fixes:desc">Most fixes</option><option value="path:asc">Path, A to Z</option></select></span>
<span class="count" id="page-count" aria-live="polite"></span></div>`;

  const rows = m.pages.map((p, i) => pageRow(p, i, cardFor)).join("");
  const th = (key: string, label: string, cls = "") => `<th scope="col" data-sort="${key}"${cls ? ` class="${cls}"` : ""}><button type="button">${label}</button></th>`;
  return `<section id="pages" aria-labelledby="pages-h">${head}${toolbar}<div class="card tablebox"><table class="rtable ptable" id="pages-table"><caption class="sr-only">Audited pages. Column headers sort the table.</caption>
<thead><tr>${th("path", "Page")}${th("type", "Type")}${th("score", "Score", "num")}${th("geo", "GEO", "num")}${th("seo", "SEO", "num")}${th("fixes", "Fixes", "num")}</tr></thead>${rows}</table>
<div class="empty" id="page-empty" hidden><h3>No pages match</h3><p>Change the search or the type filter.</p></div></div></section>`;
}

function pageRow(p: ReportPage, order: number, cardFor: CardFinder): string {
  const failed = p.error !== null || p.score === null;
  const detailId = `page-${order}-detail`;
  const flags = `${p.lowConfidence ? `<span class="flag lc" title="Too little text for a reliable GEO score">Low confidence</span>` : ""}${failed ? `<span class="flag fail">Failed</span>` : ""}`;
  const href = safeHref(p.url);
  const pathHtml = href
    ? `<a class="path print-url" href="${esc(href)}" target="_blank" rel="noopener noreferrer nofollow">${esc(p.path)}</a>`
    : `<span class="path">${esc(p.path)}</span>`;
  const hasDetail = p.fixes.length > 0 || p.error !== null;
  const toggle = hasDetail
    ? `<button type="button" class="row-toggle" aria-expanded="false" aria-controls="${detailId}" hidden aria-label="${esc(`Show details for ${p.path}`)}">${I.chevron}</button>`
    : `<span class="row-toggle" aria-hidden="true"></span>`;
  const cell = `<div class="pcell">${toggle}<div class="txt">${pathHtml}<span class="typ-m">${esc(p.pageType ?? "unknown")}</span>${flags}${p.title ? `<div class="ttl">${esc(p.title)}</div>` : ""}${p.error ? `<div class="err">${esc(p.error)}</div>` : ""}</div></div>`;

  // `fixes` holds a maximum of 8 checks. `fixCount` is the full number, so the table counts with it.
  const fixCount = Math.max(p.fixCount ?? 0, p.fixes.length);
  const n = (v: number | null) => (v === null ? -1 : Math.round(v * 10) / 10);
  const attrs = `data-order="${order}" data-score="${n(p.score)}" data-geo="${n(p.geo)}" data-seo="${n(p.seo)}" data-fixes="${fixCount}" data-type="${esc(p.pageType ?? "unknown")}" data-failed="${failed ? "1" : "0"}"`;

  let detail = "";
  if (hasDetail) {
    const items = p.fixes
      .map((f) => {
        const target = cardFor(f.id, p.url);
        const title = target ? `<a href="#${target}">${esc(f.title)}</a>` : esc(f.title);
        return `<li><span>${title}</span><span class="pill cat">${f.category.toUpperCase()}</span><span class="g">+${fmtGain(f.gain)}</span></li>`;
      })
      .join("");
    const hidden = fixCount - p.fixes.length;
    const more = hidden > 0 ? `<li class="more">+${hidden} more, with a smaller gain</li>` : "";
    const body = p.fixes.length
      ? `<ul class="pfixes" aria-label="${esc(`Failed checks on ${p.path}`)}">${items}${more}</ul>`
      : `<p class="muted">${p.error ? `No score: ${esc(p.error)}` : "No failed checks."}</p>`;
    detail = `<tr class="detail" id="${detailId}"><td colspan="6">${body}</td></tr>`;
  }

  return `<tbody class="prow" ${attrs}><tr class="main"><td class="wide">${cell}</td><td class="tcol" data-label="Type"><span class="typ">${esc(p.pageType ?? "unknown")}</span></td>
<td class="num" data-label="Score">${failed ? `<span class="muted">No score</span>` : scoreCell(p.score, "Score", true)}</td>
<td class="num subs" data-label="GEO">${scoreCell(p.geo, "GEO", false)}</td><td class="num subs" data-label="SEO">${scoreCell(p.seo, "SEO", false)}</td>
<td class="num" data-label="Fixes">${fixCount}</td></tr>${detail}</tbody>`;
}

function crawlerCell(c: CrawlerCell, note?: string, neutral = false): string {
  const cls = neutral && c === "blocked" ? "c-unknown" : `c-${c}`;
  return `<span class="cell ${cls}">${CELL_ICON[c]}${CELL_TEXT[c]}</span>${note ? `<span class="cnote">${esc(note)}</span>` : ""}`;
}

type Purpose = ReportCrawler["purpose"];
const PURPOSES: Array<{ id: Purpose; title: string; scored: boolean; note: string }> = [
  { id: "search", title: "Search engines", scored: true, note: "Classic search and the AI features of search, such as AI Overviews." },
  { id: "answer", title: "AI answer engines", scored: true, note: "They find and read pages for AI answers with sources." },
  { id: "user", title: "AI fetchers started by a person", scored: false, note: "They load a page when a user asks for it in a chat." },
  { id: "training", title: "AI training crawlers", scored: false, note: "A business decision. Blocking them does not remove you from AI answers." },
];

/** The purpose of a crawler. A value that is not known becomes `answer`. */
function purposeOf(c: ReportCrawler): Purpose {
  return PURPOSES.some((p) => p.id === c.purpose) ? c.purpose : "answer";
}

function crawlersSection(m: ReportModel): string {
  const head = `<div class="sec-head"><div><h2 id="crawlers-h">Crawlers</h2><p>Which search and AI crawlers can reach the site. Only search engines and AI answer engines count in the score. Weight is how much each one counts.</p></div></div>`;
  if (!m.crawlers.length) {
    return `<section id="crawlers" aria-labelledby="crawlers-h">${head}<div class="card empty"><h3>No crawler data</h3><p>This report has no crawler results. The audit could not read robots.txt, or the check did not run.</p></div></section>`;
  }
  const row = (c: ReportCrawler, scored: boolean, neutral: boolean) => {
    const w = Math.max(0, Math.min(3, Math.round(c.weight)));
    const dots = scored
      ? `<span class="weight" role="img" aria-label="${esc(`Weight ${w} of 3`)}">${[0, 1, 2].map((i) => `<i class="${i < w ? "on" : ""}"></i>`).join("")}</span>`
      : `<span class="muted nsc">Not scored</span>`;
    const verified = c.verified ? `<span class="cell c-unknown">${I.info}${esc(c.verified)}</span>` : `<span class="muted">Not run</span>`;
    return `<tbody><tr class="main cr"><td class="wide"><span class="tok">${esc(c.token)}</span><span class="vendor">${esc(c.vendor)}</span></td><td data-label="Surface">${esc(c.surface)}</td><td data-label="Weight">${dots}</td>
<td data-label="robots.txt">${crawlerCell(c.robots, undefined, neutral)}</td><td data-label="Firewall probe">${crawlerCell(c.firewall, c.firewallAssessment, neutral)}</td><td data-label="Verified (logs)">${verified}</td></tr></tbody>`;
  };
  const rows = PURPOSES.map((p) => {
    const list = m.crawlers.filter((c) => purposeOf(c) === p.id);
    if (!list.length) return "";
    const gid = `cg-${p.id}`;
    // A blocked training crawler is a choice of the site owner, so its cells use a neutral tone.
    return `<tbody class="cg"><tr><th colspan="6" scope="colgroup" id="${gid}"><span class="cg-t">${p.title}</span><span class="pill${p.scored ? " sc" : ""}">${p.scored ? "Scored" : "Reported, not scored"}</span><span class="cg-n">${p.note}</span></th></tr></tbody>${list.map((c) => row(c, p.scored, p.id === "training")).join("")}`;
  }).join("");
  const legend = `<div class="legend" aria-label="Legend">${(["allowed", "blocked", "unknown", "not-tested"] as CrawlerCell[]).map((c) => crawlerCell(c)).join("")}
<p class="note">The firewall probe sends the crawler's user agent from the audit host. It does not come from the vendor's IP ranges, so a firewall that checks IP addresses can still treat the real crawler differently. Only "Verified (logs)" shows real crawler visits, from your access logs.</p></div>`;
  return `<section id="crawlers" aria-labelledby="crawlers-h">${head}<div class="card tablebox"><table class="rtable"><caption class="sr-only">Crawler access by robots.txt, firewall probe and access logs</caption>
<thead><tr><th scope="col">Crawler</th><th scope="col">Surface</th><th scope="col">Weight</th><th scope="col">robots.txt</th><th scope="col">Firewall probe</th><th scope="col">Verified (logs)</th></tr></thead>${rows}</table></div>${legend}</section>`;
}

// ---------------------------------------------------------------------------------------------
// Core Web Vitals, share previews and site health
// ---------------------------------------------------------------------------------------------

/** The host name of a URL, or null when the URL is not valid. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** The path and query of a URL, for compact display. Returns the input when the URL is not valid. */
function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

/** The path of the URL as plain text, for a URL that only gives context. */
function pathText(url: string): string {
  return `<span class="p">${esc(pathOf(url))}</span>`;
}

/** A link with the path of the URL as its label. */
function pathLink(url: string, cls = ""): string {
  const href = safeHref(url);
  const c = cls ? ` class="${cls}"` : "";
  if (href === null) return `<span class="p">${esc(url)}</span>`;
  return `<a${c} href="${esc(href)}" target="_blank" rel="noopener noreferrer nofollow">${esc(pathOf(url))}</a>`;
}

const RATING_TEXT: Record<string, string> = { good: "Good", "needs-improvement": "Needs improvement", poor: "Poor" };
const RATING_ICON: Record<string, string> = { good: I.check, "needs-improvement": I.partial, poor: I.x };

function webVitalsCard(m: ReportModel): string {
  const w = m.webVitals;
  if (!w || !w.metrics.length) return "";
  const meta = [w.level === "origin" ? "Whole site" : "This page", `p75 of real Chrome users`, w.formFactor ? `${w.formFactor}` : "", w.period ?? ""].filter(Boolean).map(esc).join(" · ");
  const level = w.level === "origin"
    ? `<p class="cwv-level">${I.info}<span><b>Whole site.</b> This page has too little traffic for its own data, so Google reports the values of the whole origin.</span></p>`
    : "";
  const tiles = w.metrics
    .map((x) => {
      const r = RATING_TEXT[x.rating] ? x.rating : "needs-improvement";
      return `<div class="vital${r === "poor" ? " poor" : ""}"><div class="nm"><b>${esc(x.name)}</b><span>${esc(x.label)}</span></div><div class="v">${esc(x.p75)}</div><span class="cell r-${r}">${RATING_ICON[r]}${RATING_TEXT[r]}</span></div>`;
    })
    .join("");
  return `<div class="cwv card" role="region" aria-labelledby="cwv-h"><div class="cwv-head"><h3 id="cwv-h">Core Web Vitals</h3><span class="pill">Reported, not scored</span><span class="cwv-meta">${meta}</span></div>${level}<div class="vitals">${tiles}</div></div>`;
}

type ImgKind = "ok" | "http" | "bad" | "none";

/**
 * An image box of a share mockup. The image has no `src` attribute. Only an https URL gets a
 * `data-src` attribute, which the client script uses when the reader asks for the images.
 */
function shareImage(url: string | null, cls: string): string {
  const href = url ? safeHref(url) : null;
  const kind: ImgKind = !url ? "none" : href === null ? "bad" : href.startsWith("https:") ? "ok" : "http";
  const host = href ? (hostOf(href) ?? "") : "";
  let inner: string;
  if (kind === "ok") {
    inner = `<span class="ph">${I.image}<b>${esc(host)}</b><span class="n"></span></span><img data-src="${esc(href ?? "")}" alt="" referrerpolicy="no-referrer" loading="lazy" decoding="async">`;
  } else if (kind === "http") {
    inner = `<span class="ph">${I.warn}<b>${esc(host)}</b><span>http image — not loaded, also insecure for social networks</span></span>`;
  } else if (kind === "bad") {
    inner = `<span class="ph">${I.warn}<span>The image URL is not http or https, so it is not loaded</span></span>`;
  } else {
    inner = `<span class="ph">${I.image}<span>No og:image</span></span>`;
  }
  return `<div class="simg ${cls} k-${kind}">${inner}</div>`;
}

function imageChip(s: ReportShare): string {
  if (s.imageStatus === null) return `<span class="cell c-unknown">${I.unknown}og:image not checked</span>`;
  const cls: Record<GateStatus, string> = { pass: "c-allowed", partial: "c-partial", fail: "c-blocked", unknown: "c-unknown" };
  return `<span class="cell ${cls[s.imageStatus]}">${GATE_ICON[s.imageStatus]}og:image · ${GATE_TEXT[s.imageStatus]}</span>`;
}

/** The three mockups of one page: X, Facebook and LinkedIn, and a chat app. */
function shareMocks(s: ReportShare, fallbackHost: string): string {
  const host = (hostOf(s.url) ?? fallbackHost).replace(/^www\./i, "");
  const title = s.title
    ? `<span class="mt clamp2">${esc(s.title)}</span>`
    : `<span class="mt clamp2 miss">${esc(s.url)}</span>`;
  const title1 = title.replace("clamp2", "clamp1");
  const desc = (lines: number) => (s.description ? `<span class="md clamp${lines}">${esc(s.description)}</span>` : "");
  const card = (s.twitterCard ?? "").trim();
  const large = card === "summary_large_image";
  const xImage = s.twitterImage ?? s.image;

  const xLabel = card ? `<span class="mono">${esc(card)}</span>` : `<span class="mono">no twitter:card</span>`;
  const xBody = large
    ? `<div class="xl">${shareImage(xImage, "r191")}<span class="ov">${esc(s.title ?? host)}</span></div><p class="xfrom">From ${esc(host)}</p>`
    : `<div class="xs">${shareImage(xImage, "")}<div class="txt"><span class="dom">${esc(host)}</span>${title1}${desc(2)}</div></div>`;
  const xNote = s.twitterImage ? `<p class="mock-note">X uses twitter:image, a different image than og:image.</p>` : !card ? `<p class="mock-note">Without twitter:card, X shows a small card at best.</p>` : "";
  const x = `<figure class="mock"><figcaption class="mock-label"><span>X</span>${xLabel}</figcaption><div class="stage">${xBody}</div>${xNote}</figure>`;

  const fb = `<figure class="mock"><figcaption class="mock-label">Facebook · LinkedIn</figcaption><div class="stage"><div class="fbk">${shareImage(s.image, "r191")}<div class="txt"><span class="dom">${esc(host)}</span>${title}${desc(1)}</div></div></div></figure>`;

  const site = s.siteName ? esc(s.siteName) : esc(host);
  const chat = `<figure class="mock"><figcaption class="mock-label">Discord · Slack</figcaption><div class="stage"><span class="lnk">${esc(s.url)}</span><div class="embed"><span class="sn">${site}</span>${title}${desc(3)}${shareImage(s.image, "r191")}</div></div></figure>`;

  return `<div class="mocks">${x}${fb}${chat}</div>`;
}

function sharePanelHead(s: ReportShare): string {
  const note = s.imageNote ? `<span class="muted">${esc(s.imageNote)}</span>` : "";
  return `<div class="sp-head">${pathLink(s.url, "path print-url")}${imageChip(s)}${note}</div>`;
}

function shareSection(m: ReportModel): string {
  const shares = m.share ?? [];
  if (!shares.length) return "";
  const many = shares.length > 1;
  const pages = m.kind === "site"
    ? `${plural(shares.length, "page", "pages")} of the sample.`
    : "";
  const head = `<div class="sec-head"><div><h2 id="share-h">How links look when shared</h2><p>Close copies of the cards that social networks and chat apps make from the Open Graph and X tags. ${pages} Each platform changes its layout from time to time.</p></div></div>`;
  const imgBar = `<div class="img-bar card" id="img-bar"><p>${I.image}<span id="img-state">Images are not loaded, so this report stays private. Loading them contacts the servers that host them, usually the audited site.</span></p><button type="button" class="btn js-only" id="img-btn"><span class="btn-label">Load preview images</span></button></div>`;

  const tabs = many
    ? `<div class="tabs" id="share-tabs" role="tablist" aria-label="Page" hidden>${shares
        .map((s, i) => `<button type="button" role="tab" class="tab" id="share-tab-${i}" data-share-tab aria-controls="share-panel-${i}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}"><span class="sdot ${s.imageStatus ?? ""}" aria-hidden="true"></span><span>${esc(s.path || pathOf(s.url))}</span></button>`)
        .join("")}</div>`
    : "";
  const panels = shares
    .map((s, i) => {
      const attrs = many ? ` id="share-panel-${i}" role="tabpanel" aria-labelledby="share-tab-${i}"` : "";
      return `<div class="share-panel"${attrs}>${sharePanelHead(s)}${shareMocks(s, m.host)}</div>`;
    })
    .join("");
  return `<section id="share" aria-labelledby="share-h">${head}${imgBar}${tabs}${panels}</section>`;
}

function hd(summary: string, count: number, tone: "" | "bad" | "warn", body: string, open = false): string {
  return `<details class="hd"${open ? " open" : ""}><summary>${I.chevron}${summary}<span class="cnt${count && tone ? ` ${tone}` : ""}">${count}</span></summary><div class="hd-body">${body}</div></details>`;
}

function fromList(from: string[]): string {
  const shown = from.slice(0, 5).map(pathText).join(", ");
  const more = from.length > 5 ? ` and ${from.length - 5} more` : "";
  return `<div class="from">Linked from ${shown}${more}</div>`;
}

function duplicatesBlock(list: ReportDuplicate[]): string {
  // The og:image groups go last: a shared default share image is common and often harmless.
  const isImage = (d: ReportDuplicate) => d.field === "ogImage";
  const fields: string[] = [];
  for (const d of list) if (!fields.includes(d.field)) fields.push(d.field);
  fields.sort((a, b) => Number(a === "ogImage") - Number(b === "ogImage"));
  const groups = fields
    .map((field) => {
      const items = list.filter((d) => d.field === field).sort((a, b) => b.pages.length - a.pages.length);
      const first = items[0];
      if (!first) return "";
      const weak = isImage(first);
      const total = items.reduce((n, d) => n + d.pages.length, 0);
      const rows = items
        .map((d) => `<details class="dup"><summary>${I.chevron}<span class="dv${weak ? " mono" : ""}">${esc(d.value)}</span><span class="cnt${weak ? "" : " warn"}">${plural(d.pages.length, "page", "pages")}</span></summary><ul class="dpages">${d.pages.map((u) => `<li>${pathLink(u)}</li>`).join("")}</ul></details>`)
        .join("");
      const note = weak ? `<p class="dnote">${I.info}<span>Often the default share image of the site. That is fine for utility pages, but key pages get more clicks with their own image.</span></p>` : "";
      return `<h4 class="dfield">${esc(first.label)} <small>${plural(items.length, "value", "values")} on ${plural(total, "page", "pages")}</small></h4>${note}<div class="dups${weak ? " weak" : ""}">${rows}</div>`;
    })
    .join("");
  return `<div class="hblock card"><h3>Duplicate metadata <small>${plural(list.length, "shared value", "shared values")}</small></h3><p class="hlead">Pages that share a title or a description compete with each other. Search engines and answer engines then pick one of them, or rewrite the text. Open a value to see the pages.</p>${groups}</div>`;
}

function linksBlock(l: ReportLinks): string {
  const genericTotal = l.genericAnchors.reduce((n, a) => n + a.count, 0);
  const stat = (v: number, label: string, tone: "" | "bad" | "warn") => `<div class="mstat${v && tone ? ` ${tone}` : ""}"><div class="v">${v}</div><div class="l">${label}</div></div>`;
  const stats = `<div class="mstats">${stat(l.internalLinks, "Internal links", "")}${stat(l.orphans.length, "Not linked in sample", "warn")}${stat(genericTotal, "Generic anchors", "warn")}${stat(l.emptyAnchors, "Empty anchors", "warn")}${stat(l.brokenTargets.length, "Broken targets", "bad")}${stat(l.redirectTargets.length, "Redirects", "warn")}</div>`;

  const lists: string[] = [];
  if (l.brokenTargets.length) {
    lists.push(hd("Broken targets", l.brokenTargets.length, "bad", `<p>Links that point to a page that does not load.</p><ul class="plist">${l.brokenTargets.map((b) => `<li>${pathLink(b.to)} <span class="flag fail">${esc(b.status)}</span>${fromList(b.from)}</li>`).join("")}</ul>`, true));
  }
  if (l.orphans.length) {
    lists.push(hd(`Not linked from other sampled pages <small class="hd-s">(navigation links excluded)</small>`, l.orphans.length, "warn", `<p>No other audited page links to these pages in its content. Pages outside the sample can still link to them.</p><ul class="plist">${l.orphans.map((u) => `<li>${pathLink(u)}</li>`).join("")}</ul>`));
  }
  if (l.genericAnchors.length) {
    const items = [...l.genericAnchors].sort((a, b) => b.count - a.count).map((a) => {
      const ex = a.examples.slice(0, 3).map((e) => `<li>${pathText(e.from)}<span class="arrow" aria-hidden="true">→</span><span class="sr-only">links to</span>${pathText(e.to)}</li>`).join("");
      return `<li><div class="anc-h"><q>${esc(a.text)}</q><span class="cnt">${plural(a.count, "link", "links")}</span></div>${ex ? `<ul class="plist from" style="gap:2px;margin-top:4px">${ex}</ul>` : ""}</li>`;
    }).join("");
    lists.push(hd("Generic anchor texts", genericTotal, "warn", `<p>Anchor texts such as “read more” tell crawlers nothing about the target. Use words that describe the target page.</p><ul class="plist">${items}</ul>`));
  }
  if (l.redirectTargets.length) {
    lists.push(hd("Links to redirects", l.redirectTargets.length, "warn", `<p>Link to the final URL to save a request.</p><ul class="plist">${l.redirectTargets.map((r) => `<li>${pathLink(r.to)}<span class="arrow" aria-hidden="true">→</span><span class="sr-only">redirects to</span>${pathLink(r.finalUrl)}${fromList(r.from)}</li>`).join("")}</ul>`));
  }
  if (l.emptyAnchors) {
    lists.push(`<p class="from" style="padding:10px 2px">${plural(l.emptyAnchors, "link has", "links have")} no anchor text and no image alt text.</p>`);
  }
  const listsHtml = lists.length ? lists.join("") : `<p class="okline">${I.check}No link problems in this sample</p>`;

  const top = [...l.topInlinks].sort((a, b) => b.count - a.count).slice(0, 8);
  const max = Math.max(1, ...top.map((t) => t.count));
  const bars = top.length
    ? `<div><h4 class="ibars-h">Most linked pages</h4><ol class="ibars">${top
        .map((t) => `<li>${pathLink(t.url)}<div class="bar" role="img" aria-label="${esc(`${t.count} links`)}"><span style="width:${Math.round((t.count / max) * 100)}%"></span></div><b>${t.count}</b></li>`)
        .join("")}</ol></div>`
    : "";
  return `<div class="hblock card"><h3>Internal links <small>in this sample of ${plural(l.pagesAnalyzed, "page", "pages")}</small></h3><p class="hlead">Links between the audited pages only. Pages outside the sample can still link to them.</p>${stats}<div class="links-grid"><div>${listsHtml}</div>${bars}</div></div>`;
}

function hreflangTable(caption: string, rows: Array<{ from: string; to: string; code: string }>, toLabel: string): string {
  return `<div class="htable"><table><caption>${esc(caption)}</caption><thead><tr><th scope="col">From</th><th scope="col">hreflang</th><th scope="col">${toLabel}</th></tr></thead><tbody>${rows
    .map((r) => `<tr><td>${pathLink(r.from)}</td><td><span class="code-tag">${esc(r.code)}</span></td><td>${pathLink(r.to)}</td></tr>`)
    .join("")}</tbody></table></div>`;
}

function hreflangBlock(h: ReportHreflang, locales: Array<{ locale: string; pages: number }>): string {
  const parts: string[] = [];
  if (h.pagesWithHreflang === 0) {
    parts.push(`<p class="infoline">${I.info}No audited page has hreflang links.</p>`);
    if (locales.length >= 2) {
      const codes = locales.slice(0, 6).map((l) => l.locale).join(", ") + (locales.length > 6 ? ", …" : "");
      parts.push(`<div class="callout warn" role="note">${I.warn}<p><b>The audit found ${locales.length} languages (${esc(codes)}) but no hreflang links.</b> Search engines may show the wrong language.</p></div>`);
    }
  } else if (h.pairsChecked === 0) parts.push(`<p class="infoline">${I.info}No pair could be checked: the alternates point to pages outside the sample.</p>`);
  else if (!h.missingReturn.length) parts.push(`<p class="okline">${I.check}All return links present</p>`);
  else parts.push(hreflangTable(`${plural(h.missingReturn.length, "missing return link", "missing return links")}`, h.missingReturn, "To (does not link back)"));
  if (h.brokenTargets.length) parts.push(hreflangTable(`${plural(h.brokenTargets.length, "broken target", "broken targets")}`, h.brokenTargets, "To (does not load)"));
  return `<div class="hblock card"><h3>hreflang return links <small>${plural(h.pagesWithHreflang, "page", "pages")} with hreflang · ${plural(h.pairsChecked, "pair", "pairs")} checked</small></h3><p class="hlead">Each language version must link back to the page that links to it. Without the return link, search engines can ignore the pair.</p>${parts.join("")}</div>`;
}

/** The root redirect chain as compact text parts, for example "/ → 307 → /en". */
function redirectChain(r: NonNullable<ReportModel["rootRedirect"]>): string {
  // Each item of the chain is one response. A 3xx response points to the next item, or to the final URL.
  const hops = r.chain.length ? r.chain : [{ url: r.finalUrl, status: 200 }];
  const hop = (url: string) => `<span class="hop">${esc(pathOf(url))}</span>`;
  const out: string[] = [hop(hops[0]?.url ?? r.finalUrl)];
  hops.forEach((h, i) => {
    const next = hops[i + 1]?.url ?? (h.status >= 300 && h.status < 400 ? r.finalUrl : null);
    if (next === null) return;
    const temp = h.status === 302 || h.status === 303 || h.status === 307;
    out.push(`<span class="arrow" aria-hidden="true">→</span><span class="code-tag${temp ? " warn" : ""}">${Number.isFinite(h.status) ? Math.trunc(h.status) : "?"}</span><span class="arrow" aria-hidden="true">→</span>${hop(next)}`);
  });
  return out.join("");
}

/** The languages of the sample and the redirect of the root URL. */
function languagesBlock(m: ReportModel): string {
  const locales = [...(m.locales ?? [])].sort((a, b) => b.pages - a.pages);
  const r = m.rootRedirect;
  if (!locales.length && !r) return "";
  const rows: string[] = [];
  if (locales.length) {
    rows.push(`<div class="lrow"><span class="lk">Languages in the sample</span><div class="lv chips">${locales.map((l) => `<span class="lchip"><b>${esc(l.locale)}</b>${plural(l.pages, "page", "pages")}</span>`).join("")}</div></div>`);
  }
  if (r) {
    const ok = r.verdict === "ok";
    const chip = `<span class="cell ${ok ? "c-allowed" : "c-partial"}">${ok ? I.check : I.warn}${ok ? "OK" : "Check"}</span>`;
    rows.push(`<div class="lrow"><span class="lk">Root redirect</span><div class="lv"><div class="chain">${redirectChain(r)}${chip}</div>${r.note ? `<p class="lnote">${esc(r.note)}</p>` : ""}</div></div>`);
  }
  return `<div class="hblock card"><h3>Languages and root URL</h3><p class="hlead">The languages of the audited pages, and where the root URL of the site sends visitors and crawlers.</p><div class="lrows">${rows.join("")}</div></div>`;
}

function healthSection(m: ReportModel): string {
  if (m.kind !== "site") return "";
  const blocks: string[] = [];
  if (m.duplicates?.length) blocks.push(duplicatesBlock(m.duplicates));
  if (m.links) blocks.push(linksBlock(m.links));
  blocks.push(languagesBlock(m));
  if (m.hreflang) blocks.push(hreflangBlock(m.hreflang, m.locales ?? []));
  if (!blocks.some(Boolean)) return "";
  return `<section id="health" aria-labelledby="health-h"><div class="sec-head"><div><h2 id="health-h">Site health</h2><p>How the audited pages fit together: shared metadata, internal links and language versions. These checks look only at the pages in this sample.</p></div></div>${blocks.join("")}</section>`;
}

/** True when the site report has data for the Site health section. */
function hasHealth(m: ReportModel): boolean {
  return m.kind === "site" && Boolean(m.duplicates?.length || m.links || m.hreflang || m.locales?.length || m.rootRedirect);
}

function aboutSection(m: ReportModel): string {
  const method = m.methodology.length
    ? m.methodology
    : ["The score combines GEO (AI answer-engine readiness) and SEO (classic search) checks. The overall score is the mean of the two."];
  return renderAbout({
    method,
    notes: m.notes,
    meta: [
      ["Report", esc(m.kind === "site" ? "Site audit" : "Page audit")],
      ["URL", link(m.url, m.url, "print-url")],
      ["Generated", `<time datetime="${esc(m.generatedAt)}" data-local>${esc(m.generatedAt)}</time>`],
      ["Tool", `eo-audit-mcp ${esc(m.toolVersion)}`],
    ],
  });
}

/**
 * The About section: method paragraphs (text), audit notes (text), and metadata rows. The values of `meta`
 * are markup: the caller escapes them. `keys: false` leaves out the card with the keyboard shortcuts.
 */
export function renderAbout(a: { method: readonly string[]; notes: readonly string[]; meta: ReadonlyArray<readonly [string, string]>; keys?: boolean }): string {
  const method = a.method.map((p) => `<p>${esc(p)}</p>`).join("");
  const notes = a.notes.length
    ? `<h3 style="font-size:15px;margin-top:22px">Audit notes</h3><ul class="notes">${a.notes.map((n) => `<li>${I.info}<span>${esc(n)}</span></li>`).join("")}</ul>`
    : "";
  const meta = a.meta.map(([dt, dd]) => `<dt>${esc(dt)}</dt><dd>${dd}</dd>`).join("");
  const keys = a.keys === false
    ? ""
    : `\n<div class="keys card js-only" aria-label="Keyboard shortcuts"><div><span>Search fixes</span><kbd>/</kbd></div><div><span>Expand or collapse patches</span><kbd>E</kbd></div><div><span>Close a popup or clear a search</span><kbd>Esc</kbd></div></div>`;
  return `<section id="about" aria-labelledby="about-h"><div class="sec-head"><div><h2 id="about-h">About this report</h2></div></div>
<div class="about"><div class="prose">${method}${notes}</div>
<div><dl class="meta card">${meta}</dl>${keys}</div></div></section>`;
}

// ---------------------------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------------------------

/** The Content-Security-Policy of the report. Exported for tests. */
export function reportCsp(): string {
  return `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${HEAD_HASH}' 'sha256-${BODY_HASH}'; img-src data: https:; base-uri 'none'; form-action 'none'`;
}

/** The rendered sections of a report and the JSON data block of its client script. The EO audit report uses them too. */
export interface ReportParts {
  overview: string;
  fixPlan: string;
  share: string;
  pages: string;
  health: string;
  crawlers: string;
  about: string;
  /** The content of the `<script type="application/json" id="data">` block, already safe for a script block. */
  data: string;
  /** The element id of each fix card. */
  fixIds: ReadonlyMap<ReportFix, string>;
}

export function renderReportParts(model: ReportModel): ReportParts {
  const ids = new Map<ReportFix, string>();
  const used = new Set<string>();
  const byCheck = new Map<string, Array<{ fix: ReportFix; id: string }>>();
  for (const f of model.fixes) {
    let id = `fix-${slug(f.key)}`;
    for (let n = 2; used.has(id); n++) id = `fix-${slug(f.key)}-${n}`;
    used.add(id);
    ids.set(f, id);
    byCheck.set(f.id, [...(byCheck.get(f.id) ?? []), { fix: f, id }]);
  }

  const data = {
    storageKey: `${model.url}|${model.generatedAt}`,
    overall: model.scores.overall === null ? null : Math.round(model.scores.overall),
    fixes: Object.fromEntries(
      model.fixes.map((f) => [f.key, { gain: f.gain, unscored: f.unscored, patch: f.patch ? { content: f.patch.content, filename: f.patch.filename } : null }]),
    ),
  };
  return {
    overview: overview(model, ids),
    fixPlan: fixPlan(model, ids),
    share: shareSection(model),
    pages: model.kind === "site" ? pagesSection(model, cardFinder(byCheck)) : "",
    health: healthSection(model),
    crawlers: crawlersSection(model),
    about: aboutSection(model),
    data: jsonForScript(data),
    fixIds: ids,
  };
}

export function renderHtmlReport(model: ReportModel): string {
  const parts = renderReportParts(model);
  const title = `${model.host} · ${model.scores.overall === null ? "no score" : `${num(model.scores.overall)}/100`} · EO audit`;
  const sections = [parts.overview, parts.fixPlan, parts.share, parts.pages, parts.health, parts.crawlers, parts.about].join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${reportCsp()}">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<meta name="generator" content="eo-audit-mcp ${esc(model.toolVersion)}">
<title>${esc(title)}</title>
<style>${MIN_CSS}</style>
<script>${HEAD_JS}</script>
</head>
<body>
${SPRITE}
<a class="skip" href="#main">Skip to content</a>
${topbar(model)}
<main id="main" class="wrap" tabindex="-1">
${sections}
</main>
<footer><div class="wrap"><span>Generated by eo-audit-mcp ${esc(model.toolVersion)}</span><span>Scores are a guide, not a guarantee of AI citations.</span></div></footer>
<div id="live" class="sr-only" aria-live="polite" role="status"></div>
<script type="application/json" id="data">${parts.data}</script>
<script>${BODY_JS}</script>
</body>
</html>
`;
}
