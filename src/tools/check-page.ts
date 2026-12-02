import { fetchPage, type FetchResult, type FetchContext, type PageResult } from "../http.js";
import { extractHreflang } from "../page/hreflang.js";
import { hreflangCheck } from "../page/hreflang-check.js";
import { imageAltCheck, imageFacts, type ImageFacts } from "../page/images.js";
import { boundedText, mainContent, visibleText } from "../html/content.js";
import type { Doc, DomNode } from "../html/dom.js";
import { linkHref, meta, metaAll, pageTitle } from "../html/head.js";
import { headerRegion, headerRegionLines } from "../html/header-region.js";
import { loadHtml } from "../html/parse.js";
import { elementsNamed, findFirstBounded, findInMainContent, isTag, selectInDocument } from "../html/select.js";
import { countWords } from "../html/words.js";
import { CAP_HEADING, cap, clean } from "../text.js";
import { findAuthor, type AuthorSource } from "../page/byline.js";
import { articleDates, type ArticleDates } from "../page/dates.js";
import { contentEvidence, type ContentEvidence } from "../page/evidence.js";
import { detectInterstitial, type Interstitial } from "../page/interstitial.js";
import { detectPaywall, type Paywall } from "../page/paywall.js";
import { DEPTH_WORDS, PAGE_TYPE_CHECKS, classifyPage, isLinkList, type PageType, type SchemaMismatch } from "../page/page-type.js";
import { renderingFacts, type RenderingFacts } from "../page/rendering.js";
import { MAX_STATISTICS } from "../page/statistics.js";
import { boldLabels, contentStructure, type BoldLabels, type ContentStructure } from "../page/structure.js";
import { check, findingsFrom, type Check, type Finding } from "../types.js";
import { pageJsonLd, topLevelTypes } from "../jsonld.js";
import { pathSegments, sameDocument } from "../url.js";
import { ANSWER_CRAWLERS } from "../crawlers/bots.js";

export interface Heading {
  level: 1 | 2 | 3;
  text: string;
}

/** The robots directives that control the snippet of the page in search results. */
export interface SnippetControls {
  /** A `nosnippet` directive applies to the page. */
  nosnippet: boolean;
  /** The smallest `max-snippet` value that applies to the page. -1 = no limit. null = not set. */
  maxSnippet: number | null;
  /** The number of elements with the `data-nosnippet` attribute. */
  dataNosnippetElements: number;
  /**
   * A `noarchive` directive for Bingbot or for all crawlers applies to the page. Bing does not use the page
   * in Copilot answers and does not link to it there.
   */
  noarchive: boolean;
  /**
   * A `nocache` directive for Bingbot or for all crawlers applies to the page. Copilot answers show only the URL,
   * the title and the snippet of the page.
   */
  nocache: boolean;
}

export interface PageReport {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  title: string | null;
  metaDescription: string | null;
  canonical: string | null;
  lang: string | null;
  /** The hreflang alternates of the page (head and Link header). Empty when the page has none. */
  hreflang: Array<{ code: string; url: string | null }>;
  /** The images of the main content: all, without an alt attribute, and with a file name as alt text. */
  images: ImageFacts;
  /** The directives of `<meta name="robots">`, `<meta name="googlebot">`, `<meta name="bingbot">` and `X-Robots-Tag`, lower-cased. */
  robots: string[];
  indexable: boolean;
  snippetControls: SnippetControls;
  /** `<link rel="alternate" type="text/markdown">`: the markdown version of the page (llms.txt v2). */
  markdownAlternate: string | null;
  headings: Heading[];
  headingCounts: { h1: number; h2: number; h3: number };
  /** The words of the main content: `<main>`, else one `<article>`, else the body without navigation and footers. */
  wordCount: number;
  /** The words of the full body. */
  totalWordCount: number;
  rendering: RenderingFacts;
  /** The page type (see `classifyPage`). The content checks that apply depend on it (see `PAGE_TYPE_CHECKS`). */
  pageType: PageType;
  /** The signal that set `pageType`, in one sentence. */
  pageTypeReason: string;
  /**
   * True for an index page, or a home page that is mostly links. Then `content.depth`, `content.sections` and
   * `content.structure` do not apply.
   */
  linkList: boolean;
  /**
   * True for a legal page: a privacy policy, terms, a cookie policy or an imprint (see `legalSegment`).
   * Then `content.depth`, `content.sections` and `content.structure` do not apply.
   */
  legal: boolean;
  /**
   * The markup declares a type that does not fit the page, or null. For example, a forum category page that lists
   * threads has DiscussionForumPosting markup for itself. `check_structured_data` reports it in `schema.article`.
   */
  schemaMismatch: SchemaMismatch | null;
  dates: ArticleDates;
  /** The byline of the page, or null. */
  author: string | null;
  /** The source of `author`. Null when the page has no byline. */
  authorSource: AuthorSource | null;
  structure: ContentStructure;
  evidence: ContentEvidence;
  /**
   * A bot challenge or a consent wall that the server sent with HTTP 200 in place of the page, or null.
   * When it is not null, the analysis describes the interstitial, not the real page.
   */
  interstitial: Interstitial | null;
  /**
   * The paywall of an article, or null. When it is set, the main content is the free part only. Then `content.depth`
   * gives full credit, and the sections, structure and evidence checks do not apply.
   */
  paywall: Paywall | null;
  /** True for an internal search result page with a noindex directive. Engines are not meant to index it. */
  internalSearch: boolean;
  /** The user agent of the request that gave the page: "browser" when the server refused the tool user agent. Only `checkPage` sets it. */
  fetchedAs?: "default" | "browser";
  checks: Check[];
  findings: Finding[];
}

const MAX_OUTLINE = 100;
/** The word target of `content.depth` on most page types (see `PAGE_TYPE_CHECKS`). */
export const THIN_CONTENT_WORDS = DEPTH_WORDS;
/** A `max-snippet` value below this number of characters gives a snippet that is too short to quote. */
export const SHORT_SNIPPET_CHARS = 50;
/** `content.structure`, and the evidence checks of an article, apply only to a page with at least this number of main-content words. */
export const STRUCTURE_MIN_WORDS = 150;
/** The outline reads at most this number of nodes of one heading to find an image alt text or an aria-label. */
const OUTLINE_LABEL_NODES = 500;
/** A date that is older than this number of years is stale for `content.freshness`. */
export const FRESH_YEARS = 2;
const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000;
/** A date later than the reference time plus this tolerance (time zones) is in the future. */
const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;
/** The outline reads at most this number of characters of one heading. */
const OUTLINE_READ_CHARS = CAP_HEADING * 4;
/** The maximum number of hosts in the message of `content.citations`. */
const MAX_MESSAGE_HOSTS = 5;
/** The maximum number of H1 headings in the main content that the section count reads. */
const MAX_MAIN_H1 = 50;

/**
 * Analyze an HTML page that the caller fetched before. This function has no side effects.
 * `now` (milliseconds since the epoch) sets the reference time for the age of the article dates.
 */
export function analyzePage(res: FetchResult, $: Doc = loadHtml(res.body), now: number = Date.now()): PageReport {
  const base = res.finalUrl;
  const headings = outline($);
  const headingCounts = {
    h1: headings.filter((h) => h.level === 1).length,
    h2: headings.filter((h) => h.level === 2).length,
    h3: headings.filter((h) => h.level === 3).length,
  };

  const metaRobots = metaAll($, "robots");
  const metaBingbot = metaAll($, "bingbot");
  const robots = directiveList([...metaRobots, ...metaAll($, "googlebot"), ...metaBingbot, res.xRobotsTag]);
  // The directives that Bingbot reads. A `<meta name="googlebot">` tag does not apply to Bingbot.
  const bingRobots = directiveList([...metaRobots, ...metaBingbot, res.xRobotsTag]);
  const indexable = !robots.some(isNoindex);
  // The noarchive and nocache directives in the robots meta tag and in an unscoped X-Robots-Tag apply to all robots.
  const generalRobots = directiveList([...metaRobots, res.xRobotsTag]).filter((d) => !d.includes(":"));

  const fullTitle = pageTitle($);
  const title = fullTitle ? cap(fullTitle) : null;
  const canonical = linkHref($, "canonical", base);
  const lang = clean(elementsNamed($, "html")[0]?.attribs?.["lang"]) || null;
  const markdownAlternate = linkHref($, "alternate", base, "text/markdown");

  const main = mainContent($);
  const wordCount = countWords(main.text);
  const bodyText = visibleText($);
  const totalWordCount = countWords(bodyText);
  const snippetControls = readSnippetControls(robots, selectInDocument($, (n) => n.attribs?.["data-nosnippet"] !== undefined).length, bingRobots);
  const rendering = renderingFacts($, wordCount, bodyText.length);
  const region = headerRegion($, main);
  const lines = headerRegionLines(region);
  const dates = articleDates($, main, lines, region);
  const byline = findAuthor($, region, lines, main);
  const author = byline?.name ?? null;
  const pageClass = classifyPage($, base, { main, words: wordCount, dates, byline });
  // A list of links (an index page, or a home page that is mostly links) has no sections to divide.
  const linkList = pageClass.type === "index" || (pageClass.type === "home" && isLinkList(pageClass.density));
  const structure = contentStructure($, main);
  const evidence = contentEvidence($, main, base);
  const interstitial = detectInterstitial(res.body, fullTitle, base, totalWordCount);
  // Only an article can have a paywall. An event or a product with isAccessibleForFree: false has a price, not a paywall.
  const paywall = pageClass.type === "article" ? detectPaywall($, main, wordCount) : null;
  const internalSearch = !indexable && isInternalSearch($, base);

  const checks = pageChecks({
    indexable,
    internalSearch,
    robots,
    generalRobots,
    canonical,
    finalUrl: base,
    lang,
    headingCounts,
    mainH1: findInMainContent($, main, isTag("h1"), MAX_MAIN_H1).length,
    wordCount,
    nosnippetWords: countWords(main.nosnippetText),
    snippetControls,
    rendering,
    pageType: pageClass.type,
    news: pageClass.news,
    linkList,
    legal: pageClass.legal,
    dates,
    author,
    structure,
    boldLabels: boldLabels($, main),
    evidence,
    interstitial,
    paywall,
    now,
  });
  const hreflangLinks = extractHreflang($, res.linkHeader);
  const hreflangResult = hreflangCheck(hreflangLinks, base, canonical);
  if (hreflangResult) checks.push(hreflangResult);
  const images = imageFacts($, main);
  const altResult = imageAltCheck(images);
  if (altResult) checks.push(altResult);

  return {
    url: res.url,
    finalUrl: base,
    status: res.status,
    contentType: res.contentType,
    title,
    metaDescription: meta($, "description"),
    canonical,
    lang,
    hreflang: hreflangLinks.map((l) => ({ code: l.code, url: l.url })),
    images: { total: images.total, missingAlt: images.missingAlt, fileNameAlt: images.fileNameAlt },
    robots,
    indexable,
    snippetControls,
    markdownAlternate,
    headings: headings.slice(0, MAX_OUTLINE),
    headingCounts,
    wordCount,
    totalWordCount,
    rendering,
    pageType: pageClass.type,
    pageTypeReason: pageClass.reason,
    linkList,
    legal: pageClass.legal,
    schemaMismatch: pageClass.schemaMismatch,
    dates,
    author,
    authorSource: byline?.source ?? null,
    structure,
    evidence,
    interstitial,
    paywall,
    internalSearch,
    checks,
    findings: findingsFrom(checks),
  };
}

/** The robots directives in the values of the meta tags and the header, lower-cased. */
function directiveList(values: Array<string | null>): string[] {
  return (
    values
      .filter((v): v is string => Boolean(v))
      // Plain split + trim: `/\s*,\s*/` backtracks quadratically on long runs of whitespace
      // (an attacker can control X-Robots-Tag, and nothing collapses its whitespace).
      .flatMap((v) => v.toLowerCase().split(","))
      .map((d) => d.trim())
      .filter(Boolean)
  );
}

function outline($: Doc): Heading[] {
  const headings: Heading[] = [];
  const seen = new Set<string>();
  // A selector list such as "h1, h2, h3" makes cheerio sort the result with a quadratic sibling search.
  for (const el of selectInDocument($, isTag("h1", "h2", "h3"))) {
    // Image-only headings (`<h1><img alt="Acme"></h1>`) are real headings; use their alt/aria text.
    // The text read has a bound, so nested headings in a deep DOM do not make the outline quadratic.
    const text = cap(
      clean(boundedText(el, OUTLINE_READ_CHARS)) ||
        clean(el.attribs?.["aria-label"]) ||
        clean(labelBelow(el, "alt", (n) => n.name === "img")) ||
        clean(labelBelow(el, "aria-label")),
      CAP_HEADING,
    );
    const level = Number((el as { name: string }).name.slice(1)) as 1 | 2 | 3;
    // Responsive layouts often render every heading twice (mobile + desktop markup); keep one.
    const key = `${level}:${text}`;
    if (text && !seen.has(key)) {
      seen.add(key);
      headings.push({ level, text });
    }
  }
  return headings;
}

/** The attribute of the first element below `el` that has it and passes `test`. The search reads at most `OUTLINE_LABEL_NODES` nodes. */
function labelBelow(el: DomNode, attr: string, test: (n: DomNode) => boolean = () => true): string | undefined {
  return findFirstBounded(el, (n) => n.attribs?.[attr] !== undefined && test(n), OUTLINE_LABEL_NODES)?.attribs?.[attr];
}

interface PageFacts {
  indexable: boolean;
  /** The page is an internal search result page with a noindex directive (see `isInternalSearch`). */
  internalSearch: boolean;
  robots: string[];
  /** The directives without a UA scope in the robots meta tags and the X-Robots-Tag header. They apply to all robots. */
  generalRobots: string[];
  canonical: string | null;
  finalUrl: string;
  lang: string | null;
  headingCounts: { h1: number; h2: number; h3: number };
  /** The H1 headings in the main content, at most `MAX_MAIN_H1`. */
  mainH1: number;
  wordCount: number;
  /** The main-content words in elements with the `data-nosnippet` attribute. */
  nosnippetWords: number;
  snippetControls: SnippetControls;
  rendering: RenderingFacts;
  pageType: PageType;
  /** True when the JSON-LD type of the article is NewsArticle or a subtype of it. */
  news: boolean;
  linkList: boolean;
  /** The page is a legal page (see `legalSegment`). */
  legal: boolean;
  dates: ArticleDates;
  author: string | null;
  structure: ContentStructure;
  /** The bold paragraphs that the page uses as section labels (see `boldLabels`). */
  boldLabels: BoldLabels;
  evidence: ContentEvidence;
  interstitial: Interstitial | null;
  paywall: Paywall | null;
  /** The reference time for the age of the dates, in milliseconds since the epoch. */
  now: number;
}

/**
 * True when the evidence checks apply. They apply only to an article with enough main content to divide.
 * A reference page, a product page, a pricing page or a list of links does not usually cite studies or quote experts.
 * The users write a discussion, and a recipe has no sources. See `PAGE_TYPE_CHECKS`.
 */
export function evidenceApplies(pageType: PageType, wordCount: number): boolean {
  return PAGE_TYPE_CHECKS[pageType].evidence && wordCount >= STRUCTURE_MIN_WORDS;
}

/**
 * True when `content.structure` applies. The page type permits it (see `PAGE_TYPE_CHECKS`), and the main content has
 * enough words. The main content is not a list of links, not a news story and not a legal page. A news story tells
 * events in prose, so lists and question headings do not fit it. A legal page states legal terms, and its form is not a content goal.
 */
export function structureApplies(
  p: Pick<PageFacts, "wordCount" | "linkList" | "news"> & { pageType?: PageType; legal?: boolean },
): boolean {
  if (p.pageType !== undefined && !PAGE_TYPE_CHECKS[p.pageType].structure) return false;
  return p.wordCount >= STRUCTURE_MIN_WORDS && !p.linkList && !p.news && !p.legal;
}

/**
 * The word target of `content.depth`, or null when the check does not apply:
 * - A list of links (an index page, or a home page that is mostly links). The text of each linked page is on that page.
 * - A legal page. More words do not make a privacy policy or terms better, and answer engines rarely cite them.
 * - A page type without a target (see `PAGE_TYPE_CHECKS`). A video page has a lower target.
 *
 * Help, support, academy and documentation pages keep the full target. Answer engines often cite help text,
 * and a short help page often does not answer the question.
 */
export function depthTarget(p: Pick<PageFacts, "pageType" | "linkList" | "legal">): number | null {
  if (p.linkList || p.legal) return null;
  return PAGE_TYPE_CHECKS[p.pageType].depth;
}

/** The first path segments of an internal search page: `/search?q=…`, `/search/all?keywords=…`, `/en/search/…`. */
const SEARCH_SEGMENTS = new Set(["search", "suche", "recherche", "buscar", "zoeken", "cerca", "busca"]);
/** A locale segment: `en`, `fr`, `en-us`, `pt_br`. */
const LOCALE_SEGMENT = /^[a-z]{2}(?:[-_][a-z\d]{2,4})?$/;
/** The JSON-LD type of a search result page. */
const SEARCH_RESULTS_TYPE = "SearchResultsPage";

/**
 * True when the page is an internal search result page: a JSON-LD SearchResultsPage, or a search path with a query.
 * The path is `/search` (or `/<locale>/search`) with a query string, or a longer path below it (`/search/all?…`, `/search/term`).
 * A noindex directive is correct on such a page: engines do not want search results in their index.
 */
export function isInternalSearch($: Doc, pageUrl: string): boolean {
  if (topLevelTypes(pageJsonLd($)).includes(SEARCH_RESULTS_TYPE)) return true;
  const segments = pathSegments(pageUrl) ?? [];
  const [first = "", second = ""] = segments;
  const at = SEARCH_SEGMENTS.has(first) ? 0 : LOCALE_SEGMENT.test(first) && SEARCH_SEGMENTS.has(second) ? 1 : -1;
  if (at < 0) return false;
  let query = "";
  try {
    query = new URL(pageUrl).search;
  } catch {
    return false;
  }
  return query.length > 1 || segments.length > at + 1;
}

function pageChecks(p: PageFacts): Check[] {
  const applies = PAGE_TYPE_CHECKS[p.pageType];
  return [
    indexableCheck(p),
    snippetCheck(p),
    canonicalCheck(p),
    h1Check(p),
    renderingCheck(p),
    ...contentChecks(p),
    // On a paywalled article, the main content is the free part only, so the checks of the full text do not apply.
    ...(structureApplies(p) && !p.paywall ? [structureCheck(p)] : []),
    ...(evidenceApplies(p.pageType, p.wordCount) && !p.paywall ? evidenceChecks(p) : []),
    ...(applies.freshness ? [freshnessCheck(p)] : []),
    ...(applies.author ? [authorCheck(p)] : []),
    check(
      "page.lang",
      Boolean(p.lang),
      p.lang ? `Language declared: ${p.lang}.` : "No `lang` attribute on <html>.",
      'Declare the content language, for example `<html lang="en">`.',
    ),
  ];
}

function indexableCheck(p: PageFacts): Check {
  if (p.internalSearch)
    return check(
      "page.indexable",
      1,
      `The page has a noindex directive (${p.robots.join(", ")}). noindex is normal for internal search results, so engines do not index this page.`,
    );
  return check(
    "page.indexable",
    p.indexable,
    p.indexable ? "Page is indexable." : `The page has a noindex directive (${p.robots.join(", ")}).`,
    "Remove `noindex` from the robots meta tag and the X-Robots-Tag header. Search and answer engines do not use a noindex page.",
  );
}

function canonicalCheck(p: PageFacts): Check {
  const self = p.canonical !== null && sameDocument(p.canonical, p.finalUrl);
  return check(
    "page.canonical",
    p.canonical ? (self ? 1 : 0.5) : 0,
    p.canonical
      ? self
        ? "The canonical URL points to this page."
        : `The canonical URL points to a different URL: ${p.canonical}.`
      : "No canonical URL declared.",
    p.canonical
      ? "Make sure that the canonical URL is correct. Engines give credit to the canonical URL, not to this URL."
      : 'Add `<link rel="canonical" href="…">` so that engines combine the signals on one URL.',
  );
}

function h1Check(p: PageFacts): Check {
  const { h1 } = p.headingCounts;
  return check(
    "page.h1",
    h1 === 1 ? 1 : h1 === 0 ? 0 : 0.5,
    h1 === 1 ? "Exactly one H1." : h1 === 0 ? "No H1 heading." : `${h1} H1 headings.`,
    h1 === 0
      ? "Add a single H1 that states the main topic of the page."
      : "Use exactly one H1. Change the other H1 headings to H2.",
  );
}

/** The message part for an interstitial page: the analysis describes the interstitial, not the real page. */
function interstitialNote(i: Interstitial | null): string {
  if (!i) return "";
  const what = i.kind === "consent" ? "a consent page" : "a bot challenge";
  return ` The server sent ${what} in place of the page, so the result does not describe the real page. ${i.reason}`;
}

/**
 * `content.depth` (see `depthTarget`), and `content.sections` for a page with enough main content to divide.
 * `content.sections` does not apply to a list of links, a legal page or the page types in `PAGE_TYPE_CHECKS` without sections.
 * A page without H2 headings that uses two or more H1 headings in the main content as section headings gets
 * credit for these sections. `page.h1` already gives the penalty for the extra H1 headings.
 */
function contentChecks(p: PageFacts): Check[] {
  const { h1, h2 } = p.headingCounts;
  if (p.paywall)
    return [
      check(
        "content.depth",
        1,
        `The main content has ${p.wordCount} words. The full text is behind a paywall. ${p.paywall.reason} The engines that read the paywall markup (Google) can read the full text. Other crawlers see only the free part.`,
      ),
    ];
  const target = depthTarget(p);
  const short = target !== null && p.wordCount < target;
  const depth =
    target === null
      ? []
      : [
          check(
            "content.depth",
            Math.min(1, p.wordCount / target),
            (short ? `The main content has ${p.wordCount} words, fewer than ${target}.` : `The main content has ${p.wordCount} words.`) +
              (short && p.rendering.signalStrength === "weak"
                ? " The page has many scripts, so the content possibly loads with JavaScript. Crawlers that do not run JavaScript see only these words."
                : "") +
              interstitialNote(p.interstitial),
            p.pageType === "video"
              ? `Add a description of the video below the player: what it shows, and the main points. The target of this check is ${target} words of main content.`
              : `Add substantive answers to the questions that the page is about. The target of this check is ${target} words of main content.`,
          ),
        ];
  // Sections need enough text to divide, so the limit is the full depth target, also on a page type with a lower target.
  const thin = p.wordCount < THIN_CONTENT_WORDS;
  if (thin || p.linkList || p.legal || !PAGE_TYPE_CHECKS[p.pageType].sections) return depth;
  // One H1 is the page title. The other H1 headings are the sections.
  const h1Sections = h2 === 0 && p.mainH1 >= 2 ? Math.max(0, h1 - 1) : 0;
  if (h1Sections > 0)
    return [
      ...depth,
      check(
        "content.sections",
        Math.min(1, h1Sections / 2),
        `The main content has no H2 heading. It uses ${h1Sections} H1 heading(s) as section headings in ${p.wordCount} words.`,
        "Change the section H1 headings to H2. Keep one H1 for the title of the page.",
      ),
    ];
  const labels = h2 < 2 ? p.boldLabels : { count: 0, example: null };
  return [
    ...depth,
    check(
      "content.sections",
      Math.min(1, h2 / 2),
      `${h2} H2 section heading(s) in ${p.wordCount} words of main content.` +
        (labels.count
          ? ` The page uses ${labels.count} bold paragraph(s) as section labels (for example "${labels.example}"). Engines do not read a bold paragraph as a heading.`
          : ""),
      labels.count
        ? "Use H2 headings instead of bold paragraphs for the section labels, for example `<h2>Changes</h2>` in place of `<p><strong>Changes</strong></p>`."
        : "Divide the content into H2 sections with descriptive headings, so that each section answers one question.",
    ),
  ];
}

/** The share of Bingbot in the `crawlers.answer` weights: the part of the answer reach that Copilot has. */
export const BING_ANSWER_SHARE =
  (ANSWER_CRAWLERS["Bingbot"]?.weight ?? 0) / Object.values(ANSWER_CRAWLERS).reduce((sum, c) => sum + c.weight, 0);

/**
 * The part of the `page.snippet` credit that a Bing directive removes.
 * - `noarchive`: Bing does not use the page in Copilot answers, so the cut is the full share of Bing.
 * - `nocache`: Copilot answers show only the URL, the title and the snippet, so the cut is half the share of Bing.
 *   When the page has `noarchive` and `nocache`, Bing applies `nocache`.
 */
export function bingSnippetCut(s: Pick<SnippetControls, "noarchive" | "nocache">): number {
  if (s.nocache) return BING_ANSWER_SHARE / 2;
  return s.noarchive ? BING_ANSWER_SHARE : 0;
}

function snippetCheck(p: PageFacts): Check {
  const s = p.snippetControls;
  const ratio = p.wordCount > 0 ? p.nosnippetWords / p.wordCount : 0;
  const bingCredit = 1 - bingSnippetCut(s);
  // A directive in the general robots rules applies to all robots, and Bing applies it too.
  const scope = (d: string) => (p.generalRobots.includes(d) ? "for all robots (Bing applies it)" : "for Bingbot");
  const bingNote = s.nocache
    ? s.noarchive
      ? ` The page has noarchive ${scope("noarchive")} and nocache ${scope("nocache")}, so Copilot answers show only the URL, the title and the snippet of the page.`
      : ` The page has nocache ${scope("nocache")}, so Copilot answers show only the URL, the title and the snippet of the page.`
    : s.noarchive
      ? ` The page has noarchive ${scope("noarchive")}, so Bing does not use the page in Copilot answers and does not link to it there.`
      : "";
  const bingDirectives = [s.noarchive && "noarchive", s.nocache && "nocache"].filter(Boolean).join(" and ");
  const bingFix = bingDirectives
    ? ` Remove ${bingDirectives} from the robots meta tags and the X-Robots-Tag header if the page must show in Copilot answers.`
    : "";
  if (s.nosnippet || s.maxSnippet === 0) {
    const directive = s.nosnippet ? "nosnippet" : "max-snippet:0";
    return check(
      "page.snippet",
      0,
      `The page has a ${directive} directive. Google shows no snippet for the page and does not use it in AI Overviews or AI Mode.${bingNote}`,
      `Remove ${directive} from the robots meta tag and the X-Robots-Tag header. To hide only some text, put data-nosnippet on those elements.${bingFix}`,
    );
  }
  if (s.maxSnippet !== null && s.maxSnippet > 0 && s.maxSnippet < SHORT_SNIPPET_CHARS) {
    return check(
      "page.snippet",
      Math.min(0.5, bingCredit),
      `The page has max-snippet:${s.maxSnippet}. Google shows at most ${s.maxSnippet} characters of the page in a snippet.${bingNote}`,
      `Increase max-snippet, or set max-snippet:-1 for no limit.${bingFix}`,
    );
  }
  if (ratio >= 0.5) {
    return check(
      "page.snippet",
      Math.min(0.5, bingCredit),
      `data-nosnippet hides ${Math.round(ratio * 100)}% of the main content (${s.dataNosnippetElements} element(s)) from snippets.${bingNote}`,
      `Remove data-nosnippet from the main text. Use it only on text that must not show in a snippet.${bingFix}`,
    );
  }
  const elements = s.dataNosnippetElements ? ` ${s.dataNosnippetElements} element(s) have data-nosnippet.` : "";
  // When a Bing directive removes credit, the message starts with that cost.
  const cost = s.nocache
    ? s.noarchive
      ? `The robots directives noarchive ${scope("noarchive")} and nocache ${scope("nocache")} limit Copilot answers to the URL, the title and the snippet of the page. Bing applies nocache when a page has the two directives. The other directives permit snippets.`
      : `The robots directive nocache ${scope("nocache")} limits Copilot answers to the URL, the title and the snippet of the page. The other directives permit snippets.`
    : s.noarchive
      ? `The robots directive noarchive ${scope("noarchive")} keeps the page out of Bing Copilot answers, and Bing does not link to the page there. The other directives permit snippets.`
      : "The robots directives permit snippets.";
  return bingCredit < 1 ? check("page.snippet", bingCredit, cost + elements, bingFix.trim()) : check("page.snippet", 1, cost + elements);
}

function structureCheck(p: PageFacts): Check {
  const { lists, tables, questionHeadings } = p.structure;
  const found = [
    lists && `${lists} list(s)`,
    tables && `${tables} table(s)`,
    questionHeadings && `${questionHeadings} question heading(s) with an answer`,
  ].filter((x): x is string => Boolean(x));
  return check(
    "content.structure",
    found.length > 0,
    found.length
      ? `The main content has ${found.join(", ")}.`
      : "The main content has no list, no table and no question heading with an answer.",
    "Divide the answers into lists, tables or sections with a question heading and a paragraph that answers it. Answer engines can quote these parts directly.",
  );
}

/**
 * `content.citations`, `content.statistics` and `content.quotations`. The source is the benchmark of
 * Aggarwal et al., GEO, KDD 2024 (arXiv:2311.09735). In that benchmark, an LLM rewrote source texts.
 * Rewrites that added quotations, statistics or cited sources increased the visibility of the source
 * in generated answers, mostly for sources at a low rank. For the source at rank 1, these rewrites
 * decreased the visibility. The benchmark did not test HTML markup or links. The medium impact is a judgement.
 */
function evidenceChecks(p: PageFacts): Check[] {
  const e = p.evidence;
  const hosts = e.sourceHosts.slice(0, MAX_MESSAGE_HOSTS).join(", ");
  const examples = e.statisticExamples.map((x) => `"${x}"`).join(", ");
  return [
    check(
      "content.citations",
      e.externalSources >= 2 ? 1 : e.externalSources === 1 ? 0.5 : 0,
      e.externalSources
        ? `The text of the main content links to ${e.externalSources} external source(s): ${hosts}.`
        : "The text of the main content has no link to a source on a different site.",
      "Link the main claims to their primary sources, for example studies, official documentation and data sets. Answer engines favour pages that cite their sources.",
    ),
    check(
      "content.statistics",
      e.statistics >= 3 ? 1 : e.statistics >= 1 ? 0.5 : 0,
      e.statistics
        ? `The main text has ${e.statistics >= MAX_STATISTICS ? `${MAX_STATISTICS} or more` : e.statistics} numeric fact(s), for example ${examples}.`
        : "The main text has no numeric fact, for example a percentage, an amount or a duration.",
      "Support the main claims with specific numbers, and give the source of each number.",
    ),
    check(
      "content.quotations",
      e.quotations >= 1,
      e.quotations
        ? `The main content has ${e.quotations} quotation(s).`
        : "The main content has no quotation: no <blockquote> or <q> element and no attributed quote in a paragraph.",
      "Quote experts or primary sources in a <blockquote> or <q> element, or in quotation marks in a paragraph. Name the person or the source of each quote.",
    ),
  ];
}

const RENDERING_FIX =
  "Render the main content on the server (SSR or static generation). The answer crawlers OAI-SearchBot, Claude-SearchBot and PerplexityBot do not run JavaScript, so they read only the HTML that the server sends. Googlebot and Applebot run JavaScript.";

/**
 * `content.rendering`. This check is an access gate, so a fail sets the GEO score to 0. Only strong
 * signals fail: an empty app root or a `<noscript>` message that asks for JavaScript, with few words.
 * Many scripts and few words do not decrease the credit, because a short server-rendered page can have them too.
 * Then the check passes, and the message tells that the page possibly needs JavaScript. `content.depth` scores the low word count.
 */
function renderingCheck(p: PageFacts): Check {
  const r = p.rendering;
  const signals = r.signals.join(", ");
  if (r.signalStrength === "strong")
    return check(
      "content.rendering",
      0,
      `The page probably needs JavaScript to show its content: the main content has ${p.wordCount} words, and the HTML has ${signals}.`,
      RENDERING_FIX,
    );
  if (r.signalStrength === "weak")
    return check(
      "content.rendering",
      1,
      `The page possibly needs JavaScript to show all its content: the main content has ${p.wordCount} words, and the HTML has ${signals}. A short server-rendered page can have the same signals, so this is not proof.`,
    );
  return check("content.rendering", 1, "The HTML that the server sends contains the main content.");
}

/** The name of the page type in the messages of `content.freshness` and `content.author`. */
const TYPE_NOUN: Partial<Record<PageType, string>> = {
  article: "article",
  discussion: "thread",
  recipe: "recipe",
  changelog: "changelog",
};

/** `content.freshness`. For articles, discussions, recipes and changelogs (see `PAGE_TYPE_CHECKS`). */
function freshnessCheck(p: PageFacts): Check {
  const noun = TYPE_NOUN[p.pageType] ?? "page";
  const { published, modified, source } = p.dates;
  const times = [published, modified].filter((d): d is string => d !== null).map((d) => Date.parse(d));
  // A date in the future is an error in the page, not a sign of fresh content.
  const valid = times.filter((ms) => ms <= p.now + FUTURE_SLACK_MS);
  const future = times.length > valid.length;
  const dated = valid.length > 0;
  const newest = dated ? Math.max(...valid) : 0;
  const fresh = dated && p.now - newest <= FRESH_YEARS * YEAR_MS;
  const kind = source === "text" ? `Dates in the ${noun} text` : "Machine-readable dates";
  const found = `${kind}: published ${published ?? "unknown"}, modified ${modified ?? "unknown"}.`;
  const futureNote = future ? " A date in the future does not count." : "";
  let message: string;
  if (times.length === 0) message = `The ${noun} has no visible or machine-readable date.`;
  else if (!dated) message = `${found} All dates are in the future, so the ${noun} has no valid date.`;
  else if (fresh) message = `${found}${futureNote}`;
  else message = `${found} The newest date is more than ${FRESH_YEARS} years old.${futureNote}`;
  return check(
    "content.freshness",
    fresh ? 1 : dated ? 0.5 : 0,
    message,
    `Show the publication date and the date of the last update on the page, in \`<time datetime="2026-01-15">\` elements or with the \`article:published_time\` and \`article:modified_time\` meta tags. Update content that is more than ${FRESH_YEARS} years old, and change the update date.`,
  );
}

/** `content.author`. For articles and discussions (see `PAGE_TYPE_CHECKS`). */
function authorCheck(p: PageFacts): Check {
  const noun = TYPE_NOUN[p.pageType] ?? "page";
  return check(
    "content.author",
    Boolean(p.author),
    p.author ? `Author: ${p.author}.` : `The ${noun} has no byline.`,
    'Show the author name in a byline, for example `<a rel="author" href="/about/jane">Jane Doe</a>`, or add `<meta name="author" content="…">`.',
  );
}

/** Search crawlers for which a UA-scoped directive (`googlebot: noindex`) applies to the full page. */
const SCOPED_UAS = new Set(["googlebot", "bingbot", "*"]);

/** The robots directives that have a value after a colon (`max-snippet: 50`). They have no UA scope. */
const VALUE_DIRECTIVES = new Set(["max-snippet", "max-image-preview", "max-video-preview", "unavailable_after"]);

/**
 * The directive without its UA scope (`googlebot: nosnippet` → `nosnippet`), lower-cased.
 * Null when the scope is a crawler that the score does not include (`otherbot: noindex`).
 */
export function scopedDirective(directive: string): string | null {
  const d = directive.trim().toLowerCase();
  const colon = d.indexOf(":");
  if (colon < 0) return d;
  const head = d.slice(0, colon).trim();
  if (VALUE_DIRECTIVES.has(head)) return d;
  return SCOPED_UAS.has(head) ? d.slice(colon + 1).trim() : null;
}

/**
 * `noindex` / `none`, or a UA-scoped form for a search crawler that the score includes
 * (`X-Robots-Tag: googlebot: noindex`). A directive with a value, such as
 * `max-image-preview: none`, is not noindex.
 */
export function isNoindex(directive: string): boolean {
  const d = scopedDirective(directive);
  return d === "noindex" || d === "none";
}

/**
 * The directive for Bingbot without its UA scope (`bingbot: noarchive` → `noarchive`), lower-cased.
 * Null when the scope is a different crawler (`googlebot: noarchive`).
 */
export function bingDirective(directive: string): string | null {
  const d = directive.trim().toLowerCase();
  const colon = d.indexOf(":");
  if (colon < 0) return d;
  const head = d.slice(0, colon).trim();
  if (VALUE_DIRECTIVES.has(head)) return d;
  return head === "bingbot" || head === "*" ? d.slice(colon + 1).trim() : null;
}

/**
 * Read `nosnippet` and `max-snippet` with the same UA-scope rules as `isNoindex`.
 * Read `noarchive` and `nocache` from `bingRobots`, for Bingbot or for all crawlers.
 * `bingRobots` has the directives of the robots and bingbot meta tags and of the X-Robots-Tag header.
 * Bing documents these two directives for Copilot.
 */
export function readSnippetControls(
  robots: string[],
  dataNosnippetElements: number,
  bingRobots: string[] = robots,
): SnippetControls {
  let nosnippet = false;
  let noarchive = false;
  let nocache = false;
  let maxSnippet: number | null = null;
  for (const raw of robots) {
    const d = scopedDirective(raw);
    if (d === null) continue;
    if (d === "nosnippet") nosnippet = true;
    const colon = d.indexOf(":");
    if (colon < 0 || d.slice(0, colon).trim() !== "max-snippet") continue;
    const value = d.slice(colon + 1).trim();
    if (!/^-?\d{1,9}$/.test(value)) continue;
    const n = Number(value);
    // The most restrictive value applies. A negative value means "no limit".
    if (n >= 0) maxSnippet = maxSnippet === null || maxSnippet < 0 ? n : Math.min(maxSnippet, n);
    else if (maxSnippet === null) maxSnippet = -1;
  }
  for (const raw of bingRobots) {
    const d = bingDirective(raw);
    if (d === "noarchive") noarchive = true;
    if (d === "nocache") nocache = true;
  }
  return { nosnippet, maxSnippet, dataNosnippetElements, noarchive, nocache };
}

/**
 * Tool entry point: fetch + analyze. Throws `AuditError` on fetch failures.
 * When the server refuses the tool user agent (HTTP 401 or 403), the function sends the request again with a browser user agent (see `fetchPage`).
 */
export async function checkPage(url: string, ctx: FetchContext = {}): Promise<PageReport> {
  const res: PageResult = await fetchPage(url, ctx);
  return { ...analyzePage(res), fetchedAs: res.fetchedAs ?? "default" };
}
