/**
 * Make one CrawlRecord from one response of the crawl. The functions here are pure: the engine
 * (engine.ts) sends the requests and gives the response facts to `pageRecord` or `emptyRecord`.
 * The record keeps compact facts only. It does not keep the body.
 */

import { createHash } from "node:crypto";
import { mainContent } from "../html/content.js";
import { wrap, hasAncestor, type Doc, type DomNode } from "../html/dom.js";
import { documentBase, linkHref, meta, metaAll } from "../html/head.js";
import { loadHtml } from "../html/parse.js";
import { elementsNamed } from "../html/select.js";
import { countWords } from "../html/words.js";
import { pageJsonLd, topLevelTypes } from "../jsonld.js";
import { extractHreflang } from "../page/hreflang.js";
import { microdataItems } from "../page/microdata.js";
import { anchorText, isGenericAnchor, navTest, siteHostKey } from "../site/links.js";
import { clean } from "../text.js";
import { isNoindex } from "../tools/check-page.js";
import { absolutize, isTrackingParam } from "../url.js";
import type { CrawlRecord, LinkStats } from "./types.js";

/** The maximum number of outlinks that a record keeps. */
export const MAX_OUTLINKS = 500;
/** The maximum number of anchors that the record reads on one page. */
const MAX_ANCHORS = 5_000;
/** The maximum number of H1 texts that a record keeps, and the maximum length of each text. */
const MAX_H1 = 10;
const MAX_H1_LENGTH = 200;
/** The maximum length of an anchor text, a title, a description and an Open Graph value in a record. */
const MAX_ANCHOR_LENGTH = 100;
const MAX_TEXT_LENGTH = 500;
/** The maximum number of images and resources that the record reads on one page. */
const MAX_IMAGES = 1_000;
const MAX_RESOURCES = 2_000;
/** The maximum number of structured data types that a record keeps. */
const MAX_SCHEMA_TYPES = 20;
/** The maximum number of headings that the order test reads. */
const MAX_HEADINGS = 500;

/** The facts of one response that the engine gives to the record functions. */
export interface ResponseFacts {
  url: string;
  finalUrl: string;
  status: number | null;
  error: string | null;
  contentType: string | null;
  bytes: number | null;
  responseMs: number | null;
  headers: Headers | null;
  redirectChain: Array<{ url: string; status: number }>;
}

/** The crawl facts of a URL that do not come from the response. */
export interface CrawlFacts {
  internal: boolean;
  depth: number;
  source: CrawlRecord["source"];
  inSitemap: boolean;
  blockedByRobots: boolean;
  /** The host of the crawled site (see `siteHostKey`). It sets `internal` for each outlink. */
  siteHost: string;
}

/** The minimum number of words of a page that gets a near-duplicate fingerprint. */
export const MIN_SIMHASH_WORDS = 50;

/**
 * The form of each URL in a record: absolute http(s), without the fragment and without tracking parameters.
 * The path and the trailing slash do not change. Null for a URL that does not parse or that is not http(s).
 */
export function normalizeCrawlUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  u.hash = "";
  if (u.search) {
    const kept = [...u.searchParams].filter(([name]) => !isTrackingParam(name));
    u.search = kept.length ? new URLSearchParams(kept).toString() : "";
  }
  return u.href;
}

/** `normalizeCrawlUrl` for a nullable value. */
function norm(raw: string | null): string | null {
  return raw === null ? null : normalizeCrawlUrl(raw);
}

const NO_SECURITY_HEADERS = { csp: false, xFrameOptions: false, xContentTypeOptions: false, referrerPolicy: false };

/**
 * A record without HTML facts: a redirect, an error, a URL that robots.txt blocks, an external URL or a
 * response that is not HTML. The function sets the indexability from the status and the headers.
 */
export function emptyRecord(res: ResponseFacts, crawl: CrawlFacts): CrawlRecord {
  const xRobotsTag = res.headers?.get("x-robots-tag") ?? null;
  const directives = directiveList([xRobotsTag]);
  const https = safeProtocol(res.finalUrl) === "https:";
  const record: CrawlRecord = {
    url: res.url,
    finalUrl: res.finalUrl,
    status: res.status,
    error: res.error,
    contentType: res.contentType,
    bytes: res.bytes,
    responseMs: res.responseMs,
    redirectChain: res.redirectChain,
    internal: crawl.internal,
    depth: crawl.depth,
    source: crawl.source,
    inSitemap: crawl.inSitemap,
    blockedByRobots: crawl.blockedByRobots,
    indexable: false,
    indexabilityReason: null,
    metaRobots: [],
    xRobotsTag,
    canonical: null,
    canonicalStatus: "missing",
    title: null,
    titleCount: 0,
    titleLength: 0,
    titlePixels: 0,
    description: null,
    descriptionCount: 0,
    descriptionLength: 0,
    h1: [],
    h2Count: 0,
    headingOrderOk: true,
    wordCount: 0,
    contentHash: null,
    simhash: null,
    lang: null,
    hreflang: [],
    images: { total: 0, missingAlt: 0, missingDimensions: 0 },
    outlinks: [],
    inlinks: 0,
    uniqueInlinks: 0,
    security: { https, hsts: false, mixedContent: 0, headers: { ...NO_SECURITY_HEADERS } },
    pagination: { next: null, prev: null },
    structuredDataTypes: [],
    ogTitle: null,
    ogImage: null,
    lastModified: res.headers?.get("last-modified") ?? null,
  };
  if (res.headers) record.security = securityFacts(res.finalUrl, res.headers, 0);
  const reason = indexability(record, directives, "missing");
  record.indexable = reason === null;
  record.indexabilityReason = reason;
  return record;
}

/** A record with the HTML facts of a page. `body` is the HTML text of the response. */
export function pageRecord(res: ResponseFacts, crawl: CrawlFacts, body: string): CrawlRecord {
  const record = emptyRecord(res, crawl);
  const $ = loadHtml(body);
  const base = res.finalUrl;

  const metaRobots = directiveList([...metaAll($, "robots"), ...metaAll($, "googlebot")]);
  record.metaRobots = metaRobots;

  const canonicalLink = linkHref($, "canonical", base) ?? linkHeaderCanonical(res.headers?.get("link") ?? null, base);
  const canonicalRaw = canonicalHref($);
  record.canonical = norm(canonicalLink);
  record.canonicalStatus = canonicalStatus(canonicalLink, canonicalRaw, base);

  const titles = titleElements($);
  const title = titles[0] ? clean(wrap($, titles[0]).text()) || null : null;
  record.title = title === null ? null : capText(title);
  record.titleCount = titles.length;
  record.titleLength = title ? [...title].length : 0;
  record.titlePixels = title ? titlePixelWidth(title) : 0;

  const descriptions = metaAll($, "description");
  const description = descriptions[0] ?? null;
  record.description = description === null ? null : capText(description);
  record.descriptionCount = elementsNamed($, "meta").filter((el) => (el.attribs?.["name"] ?? "").toLowerCase() === "description").length;
  record.descriptionLength = description ? [...description].length : 0;

  const headings = headingFacts($);
  record.h1 = headings.h1;
  record.h2Count = headings.h2Count;
  record.headingOrderOk = headings.orderOk;

  const main = mainContent($);
  const text = normalizeText(main.text);
  record.wordCount = countWords(main.text);
  record.contentHash = text ? createHash("sha1").update(text).digest("hex") : null;
  record.simhash = record.wordCount >= MIN_SIMHASH_WORDS ? simhash(text) : null;

  record.lang = clean(elementsNamed($, "html")[0]?.attribs?.["lang"]) || null;
  record.hreflang = extractHreflang($, res.headers?.get("link") ?? null).map((l) => ({ code: l.code, url: norm(l.url) }));
  record.images = imageCounts($);
  record.outlinks = outlinks($, base, crawl.siteHost);
  record.security = securityFacts(base, res.headers, mixedContent($, base));
  record.pagination = { next: norm(linkHref($, "next", base)), prev: norm(linkHref($, "prev", base)) };
  // JSON-LD and microdata: some sites use only microdata.
  record.structuredDataTypes = [...new Set([...topLevelTypes(pageJsonLd($)), ...microdataItems($).flat()])].slice(0, MAX_SCHEMA_TYPES);
  const ogTitle = meta($, "og:title");
  record.ogTitle = ogTitle === null ? null : capText(ogTitle);
  const ogImage = meta($, "og:image");
  record.ogImage = ogImage === null ? null : (absolutize(ogImage, documentBase($, base)) ?? capText(ogImage));

  const reason = indexability(record, [...metaRobots, ...directiveList([record.xRobotsTag])], record.canonicalStatus);
  record.indexable = reason === null;
  record.indexabilityReason = reason;
  return record;
}

/**
 * The reason why a search engine does not index the URL, or null when it can index it.
 * The order of the tests sets the reason when more than one applies.
 */
function indexability(r: CrawlRecord, directives: string[], canonical: CrawlRecord["canonicalStatus"]): string | null {
  if (r.blockedByRobots) return "robots";
  if (r.status !== 200) return "non-200";
  if (directives.some(isNoindex)) return "noindex";
  if (canonical === "other") return "canonicalised";
  return null;
}

/** Split robots directives at commas, in lower case. A plain split is linear on hostile input. */
function directiveList(values: Array<string | null>): string[] {
  return values
    .filter((v): v is string => Boolean(v))
    .flatMap((v) => v.toLowerCase().split(","))
    .map((d) => d.trim())
    .filter(Boolean);
}

function safeProtocol(url: string): string | null {
  try {
    return new URL(url).protocol;
  } catch {
    return null;
  }
}

function capText(s: string, max = MAX_TEXT_LENGTH): string {
  return s.length > max ? s.slice(0, max) : s;
}

/** The raw href of the first canonical link element, or null. */
function canonicalHref($: Doc): string | null {
  for (const el of elementsNamed($, "link")) {
    const rels = (el.attribs?.["rel"] ?? "").toLowerCase().split(/\s+/);
    if (rels.includes("canonical")) return el.attribs?.["href"] ?? "";
  }
  return null;
}

/** The canonical URL in a `Link` response header, or null. */
function linkHeaderCanonical(header: string | null, base: string): string | null {
  if (!header) return null;
  for (const part of header.split(/,(?=\s*<)/).slice(0, 50)) {
    const href = /<([^>]*)>/.exec(part)?.[1]?.trim();
    if (href && /rel\s*=\s*"?[^";]*\bcanonical\b/i.test(part)) return absolutize(href, base);
  }
  return null;
}

/**
 * The canonical status of a page:
 * - "self": the canonical URL is the URL of the page. The fragment does not count.
 * - "other": the canonical URL is a different URL.
 * - "missing": the page has no canonical link.
 * - "invalid": the href is empty or it is not an http(s) URL.
 */
function canonicalStatus(canonical: string | null, raw: string | null, pageUrl: string): CrawlRecord["canonicalStatus"] {
  if (canonical === null) return raw === null ? "missing" : "invalid";
  if (raw !== null && raw.trim() === "") return "invalid";
  let c: URL;
  let p: URL;
  try {
    c = new URL(canonical);
    p = new URL(pageUrl);
  } catch {
    return "invalid";
  }
  if (c.protocol !== "http:" && c.protocol !== "https:") return "invalid";
  return normalizeCrawlUrl(c.href) === normalizeCrawlUrl(p.href) ? "self" : "other";
}

/** The `<title>` elements of the document, not the titles of inline SVG or MathML. */
function titleElements($: Doc): DomNode[] {
  return elementsNamed($, "title").filter((t) => !hasAncestor(t, (a) => a.name === "svg" || a.name === "math"));
}

/**
 * The character widths of Arial in units of 1/1000 em, for the ASCII characters from the space (32) to "~" (126).
 * Search results show titles in Arial at about 20 px.
 */
const ARIAL_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556,
  556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778,
  722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222,
  500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
/** The font size in px of a title in search results. */
const TITLE_FONT_PX = 20;

/** The approximate width in px of a title in search results (Arial, 20 px). Wide scripts (CJK) count as 1 em. */
export function titlePixelWidth(title: string): number {
  let units = 0;
  for (const ch of title) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 32 && code <= 126) units += ARIAL_WIDTHS[code - 32] ?? 556;
    else if (code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff00 && code <= 0xff60))) units += 1000;
    else units += 556;
  }
  return Math.round((units * TITLE_FONT_PX) / 1000);
}

/** The H1 texts, the number of H2 elements, and true when no heading skips a level downward (for example H1 → H3). */
function headingFacts($: Doc): { h1: string[]; h2Count: number; orderOk: boolean } {
  const h1: string[] = [];
  let h2Count = 0;
  let orderOk = true;
  let previous = 0;
  let read = 0;
  const visit = (n: DomNode): void => {
    const name = n.name?.toLowerCase() ?? "";
    if (/^h[1-6]$/.test(name) && read < MAX_HEADINGS) {
      read++;
      const level = Number(name[1]);
      if (level === 1 && h1.length < MAX_H1) h1.push(capText(clean(wrap($, n).text()), MAX_H1_LENGTH));
      if (level === 2) h2Count++;
      if (previous > 0 && level > previous + 1) orderOk = false;
      previous = level;
    }
  };
  // Document order: the headings of all levels in one pass.
  $("h1, h2, h3, h4, h5, h6").each((_, el) => visit(el as unknown as DomNode));
  return { h1, h2Count, orderOk };
}

/** Lower case with collapsed whitespace, for the content hash and the near-duplicate fingerprint. */
function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/** 32-bit FNV-1a hash of a string, with a seed. */
function fnv1a(s: string, seed: number): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** The number of words in one shingle of the near-duplicate fingerprint. */
const SHINGLE_WORDS = 3;
/** The maximum number of words that the fingerprint reads. */
const MAX_SIMHASH_WORDS = 20_000;

/**
 * A 64-bit SimHash of the text (16 hex characters), from shingles of 3 words. Two texts that are almost the same
 * have fingerprints with a small Hamming distance. Null for an empty text.
 */
export function simhash(text: string): string | null {
  const words = text.split(" ").filter(Boolean).slice(0, MAX_SIMHASH_WORDS);
  if (words.length === 0) return null;
  const weights = new Int32Array(64);
  const count = Math.max(1, words.length - SHINGLE_WORDS + 1);
  for (let i = 0; i < count; i++) {
    const shingle = words.slice(i, i + SHINGLE_WORDS).join(" ");
    const lo = fnv1a(shingle, 0);
    const hi = fnv1a(shingle, 0x9e3779b9);
    for (let bit = 0; bit < 32; bit++) {
      weights[bit]! += (lo >>> bit) & 1 ? 1 : -1;
      weights[bit + 32]! += (hi >>> bit) & 1 ? 1 : -1;
    }
  }
  let lo = 0;
  let hi = 0;
  for (let bit = 0; bit < 32; bit++) {
    if (weights[bit]! > 0) lo |= 1 << bit;
    if (weights[bit + 32]! > 0) hi |= 1 << bit;
  }
  return (hi >>> 0).toString(16).padStart(8, "0") + (lo >>> 0).toString(16).padStart(8, "0");
}

/** The Hamming distance of two fingerprints of `simhash`. */
export function hammingDistance(a: string, b: string): number {
  let d = 0;
  for (let i = 0; i < 16; i += 8) {
    let x = (parseInt(a.slice(i, i + 8), 16) ^ parseInt(b.slice(i, i + 8), 16)) >>> 0;
    while (x) {
      x &= x - 1;
      d++;
    }
  }
  return d;
}

/** The images of the full document. A tracking pixel (1 or 2 px) does not count. */
function imageCounts($: Doc): CrawlRecord["images"] {
  let total = 0;
  let missingAlt = 0;
  let missingDimensions = 0;
  for (const img of elementsNamed($, "img").slice(0, MAX_IMAGES)) {
    const a = img.attribs ?? {};
    const w = Number(a["width"]);
    const h = Number(a["height"]);
    if ((Number.isFinite(w) && w > 0 && w <= 2) || (Number.isFinite(h) && h > 0 && h <= 2)) continue;
    total++;
    if (a["alt"] === undefined) missingAlt++;
    if (a["width"] === undefined || a["height"] === undefined) missingDimensions++;
  }
  return { total, missingAlt, missingDimensions };
}

/**
 * The link counts of a record. The engine sets `linkStats` and empties `outlinks`. A record without
 * `linkStats` (for example a record that a test makes) gets the counts from `outlinks`.
 */
export function linkStatsOf(r: Pick<CrawlRecord, "outlinks" | "linkStats">): LinkStats {
  if (r.linkStats) return r.linkStats;
  let internalNofollow = 0;
  let genericAnchors = 0;
  for (const l of r.outlinks) {
    if (l.internal && l.nofollow) internalNofollow++;
    if (isGenericAnchor(l.anchor)) genericAnchors++;
  }
  return { total: r.outlinks.length, internalNofollow, genericAnchors };
}

/** The http(s) links of the page, in document order, without the fragment. At most MAX_OUTLINKS. */
function outlinks($: Doc, pageUrl: string, siteHost: string): CrawlRecord["outlinks"] {
  const base = documentBase($, pageUrl);
  const inNav = navTest();
  const out: CrawlRecord["outlinks"] = [];
  const anchors = elementsNamed($, "a");
  const count = Math.min(anchors.length, MAX_ANCHORS);
  for (let k = 0; k < count && out.length < MAX_OUTLINKS; k++) {
    const el = anchors[k];
    const href = el?.attribs?.["href"]?.trim();
    if (!el || !href || href.startsWith("#")) continue;
    let u: URL;
    try {
      u = new URL(href, base);
    } catch {
      continue;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    if (u.username || u.password) continue;
    const url = normalizeCrawlUrl(u.href);
    if (url === null) continue;
    const rel = (el.attribs?.["rel"] ?? "").toLowerCase().split(/\s+/);
    out.push({
      url,
      anchor: capText(anchorText($, el), MAX_ANCHOR_LENGTH),
      nofollow: rel.includes("nofollow"),
      internal: siteHostKey(u) === siteHost,
      nav: inNav(el),
    });
  }
  return out;
}

/** The number of http resources (images, scripts, styles, frames, media) on an https page. */
function mixedContent($: Doc, pageUrl: string): number {
  if (safeProtocol(pageUrl) !== "https:") return 0;
  const base = documentBase($, pageUrl);
  let n = 0;
  let read = 0;
  const test = (raw: string | undefined): void => {
    if (!raw || read >= MAX_RESOURCES) return;
    read++;
    const abs = absolutize(raw, base);
    if (abs && abs.startsWith("http:")) n++;
  };
  for (const name of ["img", "script", "iframe", "source", "video", "audio", "embed"]) {
    for (const el of elementsNamed($, name)) test(el.attribs?.["src"]);
  }
  for (const el of elementsNamed($, "link")) {
    const rels = (el.attribs?.["rel"] ?? "").toLowerCase().split(/\s+/);
    if (rels.includes("stylesheet") || rels.includes("preload") || rels.includes("icon")) test(el.attribs?.["href"]);
  }
  return n;
}

function securityFacts(pageUrl: string, headers: Headers | null, mixed: number): CrawlRecord["security"] {
  const has = (name: string) => headers?.get(name) != null;
  return {
    https: safeProtocol(pageUrl) === "https:",
    hsts: has("strict-transport-security"),
    mixedContent: mixed,
    headers: {
      csp: has("content-security-policy"),
      xFrameOptions: has("x-frame-options"),
      xContentTypeOptions: has("x-content-type-options"),
      referrerPolicy: has("referrer-policy"),
    },
  };
}
