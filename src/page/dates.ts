/**
 * Article dates. This module has a search for the calendar dates in a plain text. It also finds the
 * publication and update dates of a page. The ISO 8601 parser is in `iso8601.ts`.
 */
import { boundedText, type MainContent } from "../html/content.js";
import { wrap, type Doc, type DomNode } from "../html/dom.js";
import { meta } from "../html/head.js";
import { attrContains, findInMainContent, selectBelow, selectInDocument } from "../html/select.js";
import { parseIso8601, utcDate } from "../iso8601.js";
import type { JsonObject } from "../json.js";
import { findContentEntity, mainEntities, pageJsonLd, type MainEntity } from "../jsonld.js";

/** Where the article dates come from. */
export const DATE_SOURCES = ["time", "meta", "jsonld", "text"] as const;
export type DateSource = (typeof DATE_SOURCES)[number];

export interface ArticleDates {
  /**
   * ISO 8601. The first value found: `article:published_time`, the JSON-LD `datePublished`
   * of the main entity, the oldest `<time datetime>` in the main content. The main entity is an Article, a forum post, a recipe or a similar entity.
   * If the page has no machine-readable date, the oldest date in the text of the article header.
   */
  published: string | null;
  /** ISO 8601. The newest date found, when it is newer than `published`. */
  modified: string | null;
  /** The source of `published` (else of `modified`). Null when the page has no date. */
  source: DateSource | null;
}

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};
// Fixed alternatives with optional fixed suffixes and bounded repeats: the regexes stay linear.
const MONTH =
  "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
const DAY = "(\\d{1,2})(?:st|nd|rd|th)?";
const YEAR = "(\\d{4})";
/** "Oct 28, 2026", "October 28 2026" and "December 31st, 2024". */
const MONTH_DAY_YEAR = new RegExp(`\\b${MONTH}\\s{1,3}${DAY},?\\s{1,3}${YEAR}\\b`, "gi");
/** "28 October 2026", "28 Oct, 2026" and "31st December 2024". */
const DAY_MONTH_YEAR = new RegExp(`\\b${DAY}\\s{1,3}${MONTH},?\\s{1,3}${YEAR}\\b`, "gi");
/**
 * "2026-10-28", also as the start of a timestamp such as "2026-10-28T10:00:00Z".
 * A slash date such as 28/10/2026 is ambiguous, so the search ignores it.
 */
const ISO_DAY = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g;
/**
 * The dotted date of Korean and other sites: "2026.11.02.", "2026. 11. 2." and "2026.11.02. 오후 5:13".
 * A version number can have the same form, so the search reads only the header lines and the date lines.
 */
const DOTTED_DAY = /(?<![\d.])(\d{4})\.\s?(\d{1,2})\.\s?(\d{1,2})(?![\d]|\.\d)/g;
/** The CJK date: "2026年11月2日" (Japanese and Chinese) and "2026년 11월 2일" (Korean). */
const CJK_DAY = /(?<!\d)(\d{4})\s?[年년]\s?(\d{1,2})\s?[月월]\s?(\d{1,2})\s?[日일]/gu;
/** The maximum number of dates that `findTextDates` returns. */
const MAX_TEXT_DATES = 10;

function monthNumber(name: string): number {
  return MONTHS[name.slice(0, 3).toLowerCase()] ?? 0;
}

/**
 * The calendar dates in a plain text, as UTC milliseconds, in text order.
 * The formats are "Oct 28, 2026", "October 28th, 2026", "28 October 2026", "28th Oct 2026", "2026-10-28",
 * "2026.10.28." and "2026年10月28日" (also the Korean "2026년 10월 28일").
 * For an ISO timestamp such as "2026-10-28T10:00:00Z", the search reads the date part.
 */
export function findTextDates(text: string): number[] {
  const found: Array<[number, number]> = [];
  for (const m of text.matchAll(MONTH_DAY_YEAR)) {
    const ms = utcDate(Number(m[3]), monthNumber(m[1] ?? ""), Number(m[2]));
    if (ms !== null) found.push([m.index, ms]);
  }
  for (const m of text.matchAll(DAY_MONTH_YEAR)) {
    const ms = utcDate(Number(m[3]), monthNumber(m[2] ?? ""), Number(m[1]));
    if (ms !== null) found.push([m.index, ms]);
  }
  for (const re of [ISO_DAY, DOTTED_DAY, CJK_DAY]) {
    for (const m of text.matchAll(re)) {
      const ms = utcDate(Number(m[1]), Number(m[2]), Number(m[3]));
      if (ms !== null) found.push([m.index, ms]);
    }
  }
  return found
    .sort((a, b) => a[0] - b[0])
    .slice(0, MAX_TEXT_DATES)
    .map(([, ms]) => ms);
}

/** The maximum number of `<time>` elements that the date search reads. */
const MAX_TIME_ELEMENTS = 50;
/** The maximum number of date-line elements (class `date`, `posted`, …) that the text search reads. */
const MAX_DATE_LINES = 30;
/** A date line with more characters than this is body text. */
const DATE_LINE_MAX_CHARS = 300;
/**
 * The elements that often show the date of a post outside the article header, for example
 * `<p class="mobile-date">` or `<div class="entryFooter">Posted …</div>`.
 */
const isDateLine = attrContains("class", ["date", "posted", "published", "timestamp", "byline", "footer", "meta"]);
/**
 * The date attributes of some news sites (for example Naver): `data-date-time="2026-11-02 17:13:07"` for the publication
 * and `data-modify-date-time` for the update. The value has no zone, so the parser reads it as UTC.
 */
const PUBLISHED_ATTR = "data-date-time";
const MODIFIED_ATTR = "data-modify-date-time";
/** The maximum number of date-attribute elements that the date search reads. */
const MAX_DATE_ATTRS = 10;
/** A `<time>` element with a `datetime` attribute. */
const isDatedTime = (n: DomNode) => n.name === "time" && n.attribs?.["datetime"] !== undefined;

/** A date and the source that gave it. */
type Dated = [ms: number, source: DateSource];

/**
 * The article dates. The machine-readable sources come first: the `article:*` meta tags, the
 * main JSON-LD entity, the `<time datetime>` elements and the date attributes (see `PUBLISHED_ATTR`). These elements are in the main content or in the
 * article header (see `articleHeaderTimes`). If the page has none
 * of them, the dates in the text of the article header apply. If the header has no date, the
 * short date lines of the main content apply (for example a "Posted 1st May 2026" footer).
 */
export function articleDates($: Doc, main: MainContent, headerLines: string[], region: readonly DomNode[] = []): ArticleDates {
  const timeElements = findInMainContent($, main, isDatedTime, MAX_TIME_ELEMENTS);
  const times = [...new Set([...timeElements, ...articleHeaderTimes($, region)])]
    .map((el) => parseIso8601(wrap($, el).attr("datetime")))
    .filter((ms): ms is number => ms !== null);
  const ld = jsonLdDates($);
  const attrs = attributeDates($);
  const tag = (ms: number | null, source: DateSource): Dated[] => (ms === null ? [] : [[ms, source]]);
  const oldest = (list: number[]) => (list.length ? Math.min(...list) : null);

  let publishedList = [
    ...tag(parseIso8601(meta($, "article:published_time")), "meta"),
    ...tag(ld.published, "jsonld"),
    ...tag(oldest(times), "time"),
    ...tag(oldest(attrs.published), "time"),
  ];
  let all = [
    ...publishedList,
    ...tag(parseIso8601(meta($, "article:modified_time")), "meta"),
    ...tag(ld.modified, "jsonld"),
    ...times.map((ms): Dated => [ms, "time"]),
    ...[...attrs.published, ...attrs.modified].map((ms): Dated => [ms, "time"]),
  ];
  if (all.length === 0) {
    let text = headerLines.flatMap(findTextDates);
    if (text.length === 0) text = dateLines($, main).flatMap(findTextDates);
    publishedList = tag(oldest(text), "text");
    all = text.map((ms): Dated => [ms, "text"]);
  }

  const published = publishedList[0] ?? null;
  const newest = all.reduce<Dated | null>((best, d) => (best === null || d[0] > best[0] ? d : best), null);
  const modified = newest !== null && (published === null || newest[0] > published[0]) ? newest : null;
  const iso = (d: Dated | null) => (d === null ? null : new Date(d[0]).toISOString());
  return { published: iso(published), modified: iso(modified), source: (published ?? modified)?.[1] ?? null };
}

/** The value of a date attribute. The value can have a space in place of the `T`: "2026-11-02 17:13:07". */
function attributeDate(value: string | undefined): number | null {
  return parseIso8601(value, { allowSpace: true });
}

/** The dates in the `data-date-time` and `data-modify-date-time` attributes of the page (see `PUBLISHED_ATTR`). */
function attributeDates($: Doc): { published: number[]; modified: number[] } {
  const els = selectInDocument($, (n) => n.attribs?.[PUBLISHED_ATTR] !== undefined || n.attribs?.[MODIFIED_ATTR] !== undefined, MAX_DATE_ATTRS);
  const read = (attr: string) => els.map((el) => attributeDate(el.attribs?.[attr])).filter((ms): ms is number => ms !== null);
  return { published: read(PUBLISHED_ATTR), modified: read(MODIFIED_ATTR) };
}

/**
 * The `<time datetime>` elements in the `<header>` of the article region: the header that contains the H1
 * (for example `<header class="entry-header">` of WordPress). A site-wide header does not count: a header
 * with the role `banner` or with a `<nav>` in it. A `<time>` in a `<nav>` does not count.
 */
function articleHeaderTimes($: Doc, region: readonly DomNode[]): DomNode[] {
  const header = region.find((el) => el.name === "header");
  if (!header) return [];
  const h = wrap($, header);
  if ((h.attr("role") ?? "").trim().toLowerCase() === "banner" || selectBelow($, [header], "nav, [role=navigation]", { limit: 1 }).length > 0)
    return [];
  return selectBelow($, [header], isDatedTime, { limit: MAX_TIME_ELEMENTS }).filter((el) => wrap($, el).closest("nav").length === 0);
}

/** The short text of the date-line elements in the main content. */
function dateLines($: Doc, main: MainContent): string[] {
  const lines: string[] = [];
  for (const el of findInMainContent($, main, isDateLine, MAX_DATE_LINES)) {
    // Read one character more than the limit, to know if the element is too long.
    const text = boundedText(el, DATE_LINE_MAX_CHARS + 1);
    if (text.length <= DATE_LINE_MAX_CHARS) lines.push(text);
  }
  return lines;
}

/**
 * The JSON-LD types that do not give the date of the page content: the site, the publisher, the breadcrumbs and a person.
 * A web page type gives the date of the page, so it comes after the other entities.
 */
const NOT_CONTENT_TYPES: ReadonlySet<string> = new Set([
  "WebSite",
  "Organization",
  "Corporation",
  "NewsMediaOrganization",
  "LocalBusiness",
  "Person",
  "BreadcrumbList",
  "SiteNavigationElement",
  "ImageObject",
  "SearchAction",
]);
const WEB_PAGE_TYPES: ReadonlySet<string> = new Set([
  "WebPage",
  "ItemPage",
  "AboutPage",
  "CollectionPage",
  "ContactPage",
  "FAQPage",
  "ProfilePage",
  "QAPage",
  "SearchResultsPage",
]);

/** The dates of a JSON-LD entity. A VideoObject gives its `uploadDate` when it has no `datePublished`. */
function entityDates(e: JsonObject): { published: number | null; modified: number | null } {
  return { published: parseIso8601(e.datePublished) ?? parseIso8601(e.uploadDate), modified: parseIso8601(e.dateModified) };
}

/**
 * `datePublished` and `dateModified` of the main JSON-LD entity, in this order:
 * 1. the first Article entity, or else the first forum post, social post, question or recipe (see `findContentEntity`)
 * 2. the first other main entity with a date, for example a Product or a VideoObject (see `mainEntities`)
 * 3. the first web page entity with a date (WebPage, CollectionPage, …)
 */
function jsonLdDates($: Doc): { published: number | null; modified: number | null } {
  const blocks = pageJsonLd($);
  const content = findContentEntity(blocks);
  if (content) {
    const d = entityDates(content);
    if (d.published !== null || d.modified !== null) return d;
  }
  const candidates = mainEntities(blocks).filter((e) => e.types.length > 0 && !e.types.some((t) => NOT_CONTENT_TYPES.has(t)));
  const isPage = (e: MainEntity) => e.types.some((t) => WEB_PAGE_TYPES.has(t));
  for (const e of [...candidates.filter((x) => !isPage(x)), ...candidates.filter(isPage)]) {
    const d = entityDates(e.entity);
    if (d.published !== null || d.modified !== null) return d;
  }
  return { published: null, modified: null };
}
