/**
 * The page type. The checks that apply to a page depend on it (see `PAGE_TYPE_CHECKS`). The freshness, byline and evidence
 * checks apply to articles. They do not apply to documentation, product pages, index pages, video pages or home pages.
 */
import { mainContent, walkMain, type MainContent } from "../html/content.js";
import { classTokens, wrap, type Doc, type DomNode } from "../html/dom.js";
import { meta, pageTitle } from "../html/head.js";
import { headerRegion, headerRegionLines } from "../html/header-region.js";
import { elementsNamed, findInMainContent, selectBelow } from "../html/select.js";
import { countWords } from "../html/words.js";
import { isObject, type JsonObject } from "../json.js";
import {
  deepEntities,
  mainEntities,
  pageJsonLd,
  topLevelEntities,
  topLevelTypedEntities,
  topLevelTypes,
  type JsonLdScript,
  type MainEntity,
} from "../jsonld.js";
import { ARTICLE_TYPES, typesOf } from "../schema-rules.js";
import { absolutize, hostOf, isApexHost, pathSegments, registrableDomain, safePath, sameDocument } from "../url.js";
import { findAuthor, type Byline } from "./byline.js";
import { articleDates, type ArticleDates } from "./dates.js";
import { microdataItems } from "./microdata.js";

/**
 * - `article`: a dated post, a news story or a blog post.
 * - `discussion`: a forum thread, a social post with comments or a question with answers. The users write the text.
 * - `recipe`: a recipe (JSON-LD Recipe).
 * - `event`: one event, for example a concert, a course or a conference (JSON-LD or microdata Event and its subtypes).
 * - `podcast`: a podcast episode or a podcast series.
 * - `video`: a page with one embedded video player as its main content and little other text.
 * - `changelog`: release notes, patch notes or a changelog.
 * - `docs`: product or API documentation, a guide or a reference.
 * - `product`: a page that sells or shows one product, also a game or an app.
 * - `index`: a list of links to other pages, for example a blog index, a category, a forum category or a news front page.
 * - `home`: the root of a site or of a language version (`/`, `/en`) on the apex or the `www.` host.
 * - `other`: all other pages, for example a landing page or a pricing page.
 */
export const PAGE_TYPES = [
  "article",
  "discussion",
  "recipe",
  "event",
  "podcast",
  "video",
  "changelog",
  "docs",
  "product",
  "index",
  "home",
  "other",
] as const;
export type PageType = (typeof PAGE_TYPES)[number];

/** The content checks that apply to a page type. The other checks apply to all page types. */
export interface TypeChecks {
  /**
   * The word target of `content.depth`, or null when the check does not apply. A list of links and a legal page
   * also get no `content.depth` check (see `depthTarget` in check-page).
   */
  depth: number | null;
  /** `content.sections`: a page with enough words that is not a list of links and not a legal page. */
  sections: boolean;
  /** `content.structure`: a page with enough words that is not a list of links, not a news story and not a legal page. */
  structure: boolean;
  /** `content.citations`, `content.statistics` and `content.quotations`: a page with enough words. */
  evidence: boolean;
  /** `content.freshness`. */
  freshness: boolean;
  /** `content.author`. */
  author: boolean;
}

/** The word target of `content.depth` for most page types. */
export const DEPTH_WORDS = 300;
/** The word target of `content.depth` on a video page: a short description of the video. */
export const VIDEO_DEPTH_WORDS = 50;

/**
 * The content checks for each page type.
 * An index page is a list of links. The text of each linked page is on that page, so `content.depth` does not apply.
 * A video page shows one video. A short description is enough, so the `content.depth` target is lower.
 * The users write the text of a discussion, so the page owner cannot add sections, structure or evidence to it.
 * A recipe has ingredient lists and steps, but no sources, no quotes and often no named author.
 * An event page gives the facts of the event: the date, the place and the tickets. The date of the event is not the date of the page.
 * A podcast page has the audio and show notes. The date of the episode is important, but the page has no sources and often no byline.
 * A changelog lists changes by version and date. It has no sources and no quotes, and a team writes it.
 * A home page introduces the site, so lists, tables and question headings do not fit it.
 */
export const PAGE_TYPE_CHECKS: Readonly<Record<PageType, TypeChecks>> = {
  article: { depth: DEPTH_WORDS, sections: true, structure: true, evidence: true, freshness: true, author: true },
  discussion: { depth: DEPTH_WORDS, sections: false, structure: false, evidence: false, freshness: true, author: true },
  recipe: { depth: DEPTH_WORDS, sections: true, structure: true, evidence: false, freshness: true, author: false },
  event: { depth: DEPTH_WORDS, sections: false, structure: false, evidence: false, freshness: false, author: false },
  // The date of an episode is the date it aired. An old episode is not stale, so freshness does not apply.
  podcast: { depth: DEPTH_WORDS, sections: false, structure: false, evidence: false, freshness: false, author: false },
  // An old video is not stale, as for a podcast episode, so freshness does not apply.
  video: { depth: VIDEO_DEPTH_WORDS, sections: false, structure: false, evidence: false, freshness: false, author: false },
  changelog: { depth: DEPTH_WORDS, sections: true, structure: true, evidence: false, freshness: true, author: false },
  // Help, support and academy pages are docs or other pages. They keep the full depth target, because answer engines cite help text.
  docs: { depth: DEPTH_WORDS, sections: true, structure: true, evidence: false, freshness: false, author: false },
  product: { depth: DEPTH_WORDS, sections: true, structure: true, evidence: false, freshness: false, author: false },
  index: { depth: null, sections: false, structure: false, evidence: false, freshness: false, author: false },
  home: { depth: DEPTH_WORDS, sections: true, structure: false, evidence: false, freshness: false, author: false },
  other: { depth: DEPTH_WORDS, sections: true, structure: true, evidence: false, freshness: false, author: false },
};

export interface PageClass {
  type: PageType;
  /** The signal that set the type, in one sentence. */
  reason: string;
  /** True when the JSON-LD type of the article is NewsArticle or a subtype of it. */
  news: boolean;
  /** The link facts of the main content. */
  density: LinkDensity;
  /** True when the URL path has a legal segment, for example `/privacy` or `/impressum` (see `isLegalPath`). */
  legal: boolean;
  /**
   * The markup declares a type that does not fit the page, or null. For example, a forum category page that is
   * a list of threads has DiscussionForumPosting markup for itself.
   */
  schemaMismatch: SchemaMismatch | null;
}

/** A markup type that does not fit the page type. */
export interface SchemaMismatch {
  /** The type in the markup, for example DiscussionForumPosting. */
  declared: string;
  /** The page type from the classifier. */
  page: PageType;
}

/** The facts that `classifyPage` can get from the caller, so that the caller and the classifier do the work once. */
export interface ClassifyInput {
  main?: MainContent;
  /** The number of words of the main content. */
  words?: number;
  dates?: ArticleDates;
  /** The byline of the page, or null when the page has none. */
  byline?: Byline | null;
}

/**
 * The path segments of a documentation page. A segment counts only as the first segment of the path,
 * or as the segment after a locale segment (`/en-US/docs/…`).
 */
const DOCS_SEGMENTS = new Set(["docs", "doc", "documentation", "guide", "guides", "reference", "api", "manual", "handbook", "learn"]);
/** A locale segment: `en`, `fr`, `en-us`, `pt_br`. */
const LOCALE_SEGMENT = /^[a-z]{2}(?:[-_][a-z\d]{2,4})?$/;
/** The host prefixes of a documentation site. */
const DOCS_HOST_PREFIXES = ["docs.", "doc.", "developer.", "developers."];
/** The host label `dev` marks a documentation site only when it is a subdomain label, so `dev.to` does not count. */
const DEV_HOST_PREFIX = "dev.";
/** The news segments in other languages: Dutch, German, Spanish, Portuguese, French, Italian and the Nordic languages. */
export const LOCALIZED_NEWS_SEGMENTS: readonly string[] = [
  "nieuws", "neuigkeiten", "nachrichten", "aktuelles", "noticias", "novedades", "noticia",
  "actualites", "actualite", "nouvelles", "notizie", "novita", "nyheter", "nyheder", "uutiset",
];
/**
 * The path segments of a blog or a news section. On a documentation host, they mark an article.
 * A page below one of them, with a date and enough prose, is an article (see `postSegment`).
 */
export const POST_SEGMENTS = new Set([
  "blog", "blogs", "news", "newsroom", "press", "press-releases", "posts", "post",
  "articles", "article", "stories", "story", "updates", "insights",
  ...LOCALIZED_NEWS_SEGMENTS,
]);
/** The JSON-LD types of documentation. TechArticle is an Article subtype, but it describes documentation. */
const DOCS_TYPES: ReadonlySet<string> = new Set(["TechArticle", "APIReference"]);
/** The JSON-LD types of a list page. */
const INDEX_TYPES: ReadonlySet<string> = new Set(["CollectionPage", "ItemList", "SearchResultsPage", "Blog"]);
/** The JSON-LD types of a product page: a top-level entity or the main entity of a page. A game and an app are products. */
export const PRODUCT_TYPES: ReadonlySet<string> = new Set([
  "Product",
  "ProductGroup",
  "ProductModel",
  "IndividualProduct",
  "SomeProducts",
  "Offer",
  "AggregateOffer",
  "VideoGame",
  "SoftwareApplication",
  "MobileApplication",
  "WebApplication",
]);
/** The JSON-LD types of a discussion: a forum thread or a question with answers. */
const DISCUSSION_TYPES: ReadonlySet<string> = new Set(["DiscussionForumPosting", "QAPage"]);
/**
 * The microdata types of a discussion. A top-level microdata Question is a question page. In JSON-LD, a Question is
 * often the main entity of an FAQPage, so only the microdata rule reads it.
 */
const MICRODATA_DISCUSSION_TYPES: ReadonlySet<string> = new Set([...DISCUSSION_TYPES, "Question"]);
/** The schema.org Event type and its subtypes. */
export const EVENT_TYPES: ReadonlySet<string> = new Set([
  "Event",
  "BusinessEvent",
  "ChildrensEvent",
  "ComedyEvent",
  "CourseInstance",
  "DanceEvent",
  "DeliveryEvent",
  "EducationEvent",
  "EventSeries",
  "ExhibitionEvent",
  "Festival",
  "FoodEvent",
  "Hackathon",
  "LiteraryEvent",
  "MusicEvent",
  "PublicationEvent",
  "BroadcastEvent",
  "OnDemandEvent",
  "SaleEvent",
  "ScreeningEvent",
  "SocialEvent",
  "SportsEvent",
  "TheaterEvent",
  "VisualArtsEvent",
]);
/** The schema.org types of a podcast. */
export const PODCAST_TYPES: ReadonlySet<string> = new Set([
  "PodcastEpisode",
  "PodcastSeries",
  "PodcastSeason",
  "RadioEpisode",
  "RadioSeries",
  "Episode",
]);
/** A social post is a discussion when it has comments, or when it is short. A long post without comments is an article. */
const SOCIAL_POST_TYPE = "SocialMediaPosting";
/** The schema.org type of a recipe. */
const RECIPE_TYPES: ReadonlySet<string> = new Set(["Recipe"]);
/**
 * A product path on a shop: `/dp/<ASIN>` and `/gp/product/<ASIN>`. An ASIN is "B0" and 8 letters or digits,
 * or an ISBN-10 for a book.
 */
const ASIN = /^(?:b0[a-z\d]{8}|\d{9}[\dx])$/;
/** The path segments of release notes: `/changelog`, `/release-notes`, `/en/news/patchnotes-2610-14`. */
const CHANGELOG_SEGMENTS = new Set([
  "changelog",
  "changelogs",
  "change-log",
  "release-notes",
  "releasenotes",
  "patch-notes",
  "patchnotes",
  "whats-new",
  "what-s-new",
  "whatsnew",
  "version-history",
  "versions",
]);
/** A path segment that starts or ends with a release-notes word and a hyphen: `patchnotes-2610-14`, `v2-release-notes`. */
const CHANGELOG_SEGMENT_PART = /^(?:changelog|release-?notes|patch-?notes)-|-(?:changelog|release-?notes|patch-?notes)$/;
/** The release-notes words in a page title: "Patch notes", "Changelog", "Release notes", "What's new". */
const CHANGELOG_TITLE = /\b(?:patch\s?notes|change\s?log|release\s?notes|what['’]s\s{1,3}new)\b/i;
/** The path segments that support a release-notes phrase in the title: `/releases`, `/updates`. */
const CHANGELOG_TITLE_PATH_HINTS: ReadonlySet<string> = new Set(["releases", "release", "updates", "update"]);
/** A version number in a heading: `v2.4`, `1.12.0`, `Version 3.1`. */
const VERSION_HEADING = /\bv?\d+\.\d+(?:\.\d+)?\b/i;
/** The number of headings with a version number that support a release-notes phrase in the title. */
const MIN_VERSION_HEADINGS = 2;
/** The maximum number of headings that the version heading search reads. */
const MAX_VERSION_HEADINGS = 200;
/** The file name extensions of a podcast audio file. */
const AUDIO_LINK = /\.(?:mp3|m4a)(?:[?#]|$)/i;
/** The path segments and the class-name parts that mark a podcast episode. */
const EPISODE_WORDS = new Set(["episode", "episodes", "podcast", "podcasts"]);
/** The maximum number of elements that the episode class search reads: the body and the roots of the main content. */
const MAX_EPISODE_ROOTS = 10;
/** The `og:type` values of a product page. */
const PRODUCT_OG_TYPES = new Set(["product", "product.item", "product.group", "og:product"]);
/** The JSON-LD types of a news story. */
export const NEWS_TYPES: ReadonlySet<string> = new Set([
  "NewsArticle",
  "AnalysisNewsArticle",
  "AskPublicNewsArticle",
  "BackgroundNewsArticle",
  "OpinionNewsArticle",
  "ReportageNewsArticle",
  "ReviewNewsArticle",
]);
/** The byline sources that name the author of this page. A `<meta name="author">` is often the site name. */
const PAGE_BYLINE_SOURCES = new Set(["rel-author", "itemprop", "jsonld", "class", "by-text", "author-link"]);

/** An index page has at least this number of links in the main content. */
export const INDEX_MIN_LINKS = 10;
/** On an index page, at least this part of the main-content words is link text. */
export const INDEX_LINK_WORD_SHARE = 0.5;
/** On an index page, the main content has fewer words outside the links than this number for each link. */
export const INDEX_WORDS_PER_LINK = 12;
/**
 * A page without article markup is an article when it has a date, a byline and at least this number of prose words.
 * A page below a post path segment (`/news/…`, `/blog/…`) does not need the byline.
 */
export const PROSE_ARTICLE_MIN_WORDS = 300;
/** For the prose rule, the link text is less than this part of the main-content words. */
export const PROSE_MAX_LINK_SHARE = 0.25;
/**
 * The minimum number of words outside links of a short post. Many news posts are short. A post below a post path
 * segment with a visible date or a byline is an article when it has this number of words.
 */
export const SHORT_POST_MIN_WORDS = 60;
/** A video page has fewer than this number of words outside links, so the video is the main content. */
export const VIDEO_MAX_PROSE_WORDS = 150;

/**
 * The path segments of a legal page: a privacy policy, terms, a cookie policy or an imprint, also in other languages.
 * A segment matches when it is equal to one of these values, or when it starts with a word of `LEGAL_SEGMENT_START`.
 */
const LEGAL_SEGMENTS: ReadonlySet<string> = new Set([
  "privacy",
  "privacy-policy",
  "privacypolicy",
  "terms",
  "terms-of-service",
  "terms-of-use",
  "terms-and-conditions",
  "tos",
  "eula",
  "imprint",
  "impressum",
  "cookies",
  "cookie-policy",
  "legal",
  "legal-notice",
  "gdpr",
  "agb",
  "datenschutz",
  "datenschutzerklaerung",
  "datenschutzerklarung",
  "nutzungsbedingungen",
  "cgu",
  "cgv",
  "mentions-legales",
  "confidentialite",
  "politique-de-confidentialite",
  "aviso-legal",
  "avisos-legales",
  "privacidad",
  "politica-de-privacidad",
  "terminos-y-condiciones",
  "condiciones-de-uso",
  "privacybeleid",
  "privacyverklaring",
  "algemene-voorwaarden",
  "gebruiksvoorwaarden",
  "informativa-privacy",
  "termini-e-condizioni",
]);
/** More legal segments: `privacy-notice`, `terms-of-sale`, `cookie-settings`, `legal-information`. */
const LEGAL_SEGMENT_PATTERN =
  /^(?:privacy-(?:notice|statement|center|centre|settings)|terms-(?:of-[a-z]+|conditions)|cookies?-(?:notice|statement|settings|declaration)|legal-(?:notices|information|terms))$/;
/** The first path segments of a section that holds legal pages, for example `/about/privacy` or `/policies/terms`. */
const LEGAL_HUB_SEGMENTS: ReadonlySet<string> = new Set(["legal", "policies", "policy", "about", "company", "info", "pages", "page", "site", "help", "support"]);

function isLegalSegment(s: string): boolean {
  return LEGAL_SEGMENTS.has(s) || LEGAL_SEGMENT_PATTERN.test(s);
}

/**
 * The legal segment of the path, or undefined. The legal segment must be the last segment of the path.
 * After an optional locale segment, it is the only segment (`/privacy`, `/de/impressum`).
 * Or it comes below a legal section or a different legal segment (`/legal/privacy`, `/en/legal/terms`, `/policies/terms`).
 * Thus `/recipes/cookies`, `/cookies/chocolate-chip`, `/legal/case-study` and `/privacy/new-article` are not legal pages.
 */
export function legalSegment(segments: readonly string[]): string | undefined {
  const rest = segments.length > 1 && LOCALE_SEGMENT.test(segments[0] ?? "") ? segments.slice(1) : segments;
  const first = rest[0];
  const last = rest[rest.length - 1];
  if (first === undefined || last === undefined || !isLegalSegment(last)) return undefined;
  if (rest.length === 1) return last;
  return LEGAL_HUB_SEGMENTS.has(first) || isLegalSegment(first) ? last : undefined;
}

/** True when the URL path is the path of a legal page (see `legalSegment`). */
export function isLegalPath(segments: readonly string[]): boolean {
  return legalSegment(segments) !== undefined;
}

/** The hosts of video players. A subdomain of a host also matches, for example www.youtube.com. */
const VIDEO_HOSTS = [
  "youtube.com",
  "youtube-nocookie.com",
  "youtu.be",
  "player.vimeo.com",
  "vimeo.com",
  "wistia.com",
  "wistia.net",
  "dailymotion.com",
  "loom.com",
  "vidyard.com",
  "brightcove.net",
  "jwplayer.com",
  "jwplatform.com",
  "player.twitch.tv",
  "streamable.com",
  "videopress.com",
];
/** The maximum number of iframe and video elements that the video test reads. */
const MAX_VIDEO_ELEMENTS = 50;
/** The JSON-LD type of a video. */
const VIDEO_TYPE = "VideoObject";

/** True when the URL is the URL of a video player, for example `https://www.youtube.com/embed/…`. */
export function isVideoPlayerUrl(src: string): boolean {
  let host: string;
  try {
    host = new URL(src.trim(), "https://invalid.invalid/").hostname.toLowerCase();
  } catch {
    return false;
  }
  return VIDEO_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/** A muted video that plays in a loop or starts automatically, without controls, is decoration. */
function isBackgroundVideo(el: DomNode): boolean {
  const a = el.attribs ?? {};
  return a["muted"] !== undefined && (a["loop"] !== undefined || a["autoplay"] !== undefined) && a["controls"] === undefined;
}

/** The source of an iframe. Lazy loaders put it in `data-src`. */
function iframeSrc(el: DomNode): string {
  const a = el.attribs ?? {};
  return a["src"] || a["data-src"] || a["data-lazy-src"] || "";
}

/**
 * The video players of the main content: `<video>` elements and iframes from a video player host.
 * A background video does not count. The search reads at most `MAX_VIDEO_ELEMENTS` elements.
 */
export function videoPlayers($: Doc, main: MainContent): DomNode[] {
  const els = findInMainContent($, main, (n) => n.name === "iframe" || n.name === "video", MAX_VIDEO_ELEMENTS);
  return els.filter((el) => (el.name === "video" ? !isBackgroundVideo(el) : isVideoPlayerUrl(iframeSrc(el))));
}

/** The JSON-LD forum type that marks a thread. A list of threads must not use it for itself. */
const FORUM_POST_TYPE = "DiscussionForumPosting";
/** A thread link has at least this number of words. A user name, "Reply" or a page number has fewer. */
const THREAD_LINK_MIN_WORDS = 2;
/** The maximum number of links that the thread-link count reads. */
const MAX_THREAD_LINKS = 2_000;

/** Link facts of the main content. */
export interface LinkDensity {
  /** The links with text. */
  links: number;
  /** The words in the link text. */
  linkWords: number;
  /** All words of the main content. */
  words: number;
}

/** Count the links and the link words of the main content in one walk. */
export function linkDensity(main: MainContent, words = countWords(main.text)): LinkDensity {
  let links = 0;
  const linkText: string[] = [];
  // The state is a number, because `false` from the visit function skips the children.
  walkMain<0 | 1>(main, 0, (n, inLink) => {
    if (n.type === "text") {
      if (inLink && n.data) linkText.push(n.data);
      return inLink;
    }
    if (n.name === "a" && n.attribs?.["href"] !== undefined && !inLink) {
      links++;
      return 1;
    }
    return inLink;
  });
  return { links, linkWords: countWords(linkText.join(" ")), words };
}

/** True when the links are most of the main content: a list of links with little prose for each link. */
export function isLinkList(d: LinkDensity): boolean {
  if (d.links < INDEX_MIN_LINKS) return false;
  const prose = Math.max(0, d.words - d.linkWords);
  return d.linkWords >= INDEX_LINK_WORD_SHARE * d.words || prose < INDEX_WORDS_PER_LINK * d.links;
}

/**
 * `/`, or a locale root such as `/en`, `/fr/`, `/en-US` (i18n sites redirect `/` to it).
 * A single segment with a locale shape counts only when it matches `<html lang>` or an `hreflang`
 * alternate, so `/ai` and `/go` stay inner pages.
 */
export function isHomePath(path: string, $: Doc): boolean {
  if (path === "/" || path === "") return true;
  const seg = /^\/([a-z]{2,3}(?:[-_][a-z\d]{2,4})?)\/?$/i.exec(path)?.[1]?.toLowerCase().replace("_", "-");
  if (!seg) return false;
  const primary = (tag: string) => tag.trim().toLowerCase().replace("_", "-").split("-")[0] ?? "";
  const want = primary(seg);
  const hreflangs = elementsNamed($, "link").map((el) => el.attribs?.["hreflang"] ?? "");
  const langs = [elementsNamed($, "html")[0]?.attribs?.["lang"] ?? "", ...hreflangs];
  return langs.some((l) => l && primary(l) === want);
}

/**
 * True when the URL is the home page of a site. The path is the root or a locale root (see `isHomePath`),
 * and the host is the apex host or the `www.` host. The root of a subdomain, for example `blog.example.com/`, is not a home page.
 */
export function isHomeUrl(pageUrl: string, $: Doc): boolean {
  const host = hostOf(pageUrl);
  return host !== null && isApexHost(host) && isHomePath(safePath(pageUrl), $);
}

/** The segment at the start of the path: the first segment, or the segment after a locale segment. */
function leadSegment(segments: string[], set: ReadonlySet<string>): string | undefined {
  const [first, second] = segments;
  if (first !== undefined && set.has(first)) return first;
  if (first !== undefined && second !== undefined && LOCALE_SEGMENT.test(first) && set.has(second)) return second;
  return undefined;
}

/** The documentation segment of the path: the first segment, or the segment after a locale segment. */
function docsSegment(segments: string[]): string | undefined {
  return leadSegment(segments, DOCS_SEGMENTS);
}

/**
 * The post segment of the path (`news`, `blog`, …): the first segment, or the segment after a locale segment.
 * At least one segment follows it, so `/news` and `/en/blog` (the index pages) do not count.
 */
export function postSegment(segments: string[]): string | undefined {
  const seg = leadSegment(segments, POST_SEGMENTS);
  return seg !== undefined && segments.indexOf(seg) < segments.length - 1 ? seg : undefined;
}

/** True for a shop product path: `/dp/<ASIN>`, `/<slug>/dp/<ASIN>` or `/gp/product/<ASIN>`. */
export function isShopProductPath(segments: string[]): boolean {
  const dp = segments.indexOf("dp");
  if (dp >= 0 && dp <= 1 && ASIN.test(segments[dp + 1] ?? "")) return true;
  return segments[0] === "gp" && segments[1] === "product" && ASIN.test(segments[2] ?? "");
}

/** The documentation prefix of the host, or undefined. */
function docsHostPrefix(host: string): string | undefined {
  const prefix = DOCS_HOST_PREFIXES.find((p) => host.startsWith(p));
  if (prefix) return prefix;
  // `dev.example.com` is a subdomain of example.com. `dev.to` is a site of its own.
  if (host.startsWith(DEV_HOST_PREFIX) && registrableDomain(host) !== host) return DEV_HOST_PREFIX;
  return undefined;
}

/**
 * The release-notes signal of the page, or undefined. The signal is a path segment (`/changelog`, `/patchnotes-2610-14`)
 * or a release-notes phrase in the title. The title signal applies only to a page without Article markup.
 * A story or a blog post can be about the release notes of a product, for example "What is new in Python 3.14".
 * The title signal also needs a
 * second signal: a path segment such as `/releases` or `/updates`, or `MIN_VERSION_HEADINGS` headings with a version number.
 */
function changelogSignal($: Doc, main: MainContent, segments: string[] | null, articleMarkup: boolean): string | undefined {
  const segment = segments?.find((s) => CHANGELOG_SEGMENTS.has(s) || CHANGELOG_SEGMENT_PART.test(s));
  if (segment) return `The URL path has the release-notes segment /${segment}.`;
  if (articleMarkup) return undefined;
  const title = pageTitle($) ?? "";
  const phrase = CHANGELOG_TITLE.exec(title)?.[0];
  if (!phrase) return undefined;
  const hint = segments?.find((s) => CHANGELOG_TITLE_PATH_HINTS.has(s));
  if (hint) return `The title has the release-notes phrase "${phrase}", and the URL path has the segment /${hint}.`;
  const headings = findInMainContent($, main, (n) => /^h[1-6]$/.test(n.name ?? ""), MAX_VERSION_HEADINGS);
  const versions = headings.filter((h) => VERSION_HEADING.test(wrap($, h).text())).length;
  return versions >= MIN_VERSION_HEADINGS
    ? `The title has the release-notes phrase "${phrase}", and ${versions} headings have a version number.`
    : undefined;
}

/** Text in lower case without punctuation and with single spaces, to compare a headline with a title. */
function normalizeTitle(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * True when a JSON-LD Article entity describes this page. Its `url`, `@id` or `mainEntityOfPage` is the page URL.
 * Or its headline matches the H1 or the title of the page.
 */
function describesPage($: Doc, e: JsonObject, pageUrl: string | null): boolean {
  const ref = e.mainEntityOfPage;
  const urls = [e.url, e["@id"], typeof ref === "string" ? ref : isObject(ref) ? ref["@id"] : undefined];
  if (pageUrl !== null) {
    for (const u of urls) {
      if (typeof u !== "string" || u.trim() === "") continue;
      const abs = absolutize(u.trim(), pageUrl);
      if (abs !== null && sameDocument(abs, pageUrl)) return true;
    }
  }
  const headline = typeof e.headline === "string" ? normalizeTitle(e.headline) : typeof e.name === "string" ? normalizeTitle(e.name) : "";
  if (headline === "") return false;
  const h1 = elementsNamed($, "h1")[0];
  const candidates = [h1 ? normalizeTitle(wrap($, h1).text()) : "", normalizeTitle(pageTitle($) ?? "")].filter(Boolean);
  return candidates.some((c) => c === headline || c.includes(headline));
}

/** True when the class tokens of the element have the part `episode` or `podcast` (`node-type-episode`, `podcast-player`). */
function hasEpisodeClass(n: DomNode): boolean {
  return classTokens(n).some((token) => token.split(/[-_]+/).some((part) => EPISODE_WORDS.has(part)));
}

/**
 * The podcast signal of a page without podcast markup, or undefined. The main content has an `<audio>` element or
 * a link to an MP3 or M4A file. Also, the URL path has an episode segment (`/episode/…`, `/podcast/…`), or the body
 * or a root of the main content has an episode class (`node-type-episode`).
 */
function podcastAudioSignal($: Doc, main: MainContent, segments: string[] | null): string | undefined {
  const audio = findInMainContent($, main, (n) => n.name === "audio" || (n.name === "a" && AUDIO_LINK.test(n.attribs?.["href"] ?? "")), 1);
  if (audio.length === 0) return undefined;
  const what = audio[0]?.name === "audio" ? "an <audio> element" : "a link to an audio file";
  const segment = segments?.find((s) => EPISODE_WORDS.has(s));
  if (segment) return `The main content has ${what}, and the URL path has the segment /${segment}.`;
  const roots = [...elementsNamed($, "body").slice(0, 1), ...main.roots.slice(0, MAX_EPISODE_ROOTS)];
  if (roots.some((n) => hasEpisodeClass(n))) return `The main content has ${what}, and the page has an episode class.`;
  return undefined;
}

/** True when a JSON-LD social post has comments: a `comment` value, or a comment count above 0. */
function hasComments(e: MainEntity): boolean {
  const c = e.entity.comment;
  if (Array.isArray(c) ? c.length > 0 : isObject(c)) return true;
  if (Number(e.entity.commentCount) > 0) return true;
  const stats = e.entity.interactionStatistic;
  return (Array.isArray(stats) ? stats : [stats]).some(
    (s) => isObject(s) && String(s.interactionType ?? "").endsWith("CommentAction") && Number(s.userInteractionCount) > 0,
  );
}

/**
 * The discussion type of the JSON-LD, or undefined:
 * - a DiscussionForumPosting or a QAPage
 * - a SocialMediaPosting with comments, or with fewer than `PROSE_ARTICLE_MIN_WORDS` words in the main content.
 *   A long SocialMediaPosting without comments is an article (for example a post on a blog platform).
 */
function discussionType(entities: MainEntity[], words: number): string | undefined {
  const forum = entities.flatMap((e) => e.types).find((t) => DISCUSSION_TYPES.has(t));
  if (forum) return forum;
  const social = entities.find((e) => e.types.includes(SOCIAL_POST_TYPE));
  if (social && (hasComments(social) || words < PROSE_ARTICLE_MIN_WORDS)) return SOCIAL_POST_TYPE;
  return undefined;
}

/** True when the entity names a URL (`url`, `@id` or `mainEntityOfPage`) of a different page. */
function isOtherPage(e: JsonObject, pageUrl: string | null): boolean {
  const ref = e.mainEntityOfPage;
  const candidates = [e.url, e["@id"], typeof ref === "string" ? ref : isObject(ref) ? ref["@id"] : undefined];
  const url = candidates.find((v): v is string => typeof v === "string" && v.trim() !== "");
  if (url === undefined) return false;
  if (pageUrl === null) return true;
  const abs = absolutize(url.trim(), pageUrl);
  return abs !== null && !sameDocument(abs, pageUrl);
}

/** The JSON-LD forum posts of a list of threads. */
interface ForumList {
  /** The DiscussionForumPosting entities at the top level or as a main entity that name a different page. */
  items: number;
  /** A top-level list type (ItemList, CollectionPage, …) that holds DiscussionForumPosting entities, or undefined. */
  listType: string | undefined;
}

/** The forum posts in the JSON-LD that describe other pages, so the page lists threads. */
function forumList(blocks: JsonLdScript[], pageUrl: string | null): ForumList {
  let items = 0;
  let listType: string | undefined;
  for (const b of blocks) {
    if (b.parsed === undefined) continue;
    for (const top of topLevelEntities(b.parsed)) {
      const types = typesOf(top, b.prefixes);
      const list = types.find((t) => INDEX_TYPES.has(t));
      if (list) {
        // The postings in the list must name other pages. A thread can be in a CollectionPage of its own.
        const lists = deepEntities(top).some((x) => x !== top && typesOf(x, b.prefixes).includes(FORUM_POST_TYPE) && isOtherPage(x, pageUrl));
        if (listType === undefined && lists) listType = list;
        continue;
      }
      const main = top.mainEntity;
      for (const e of [top, ...(Array.isArray(main) ? main : [main])]) {
        if (isObject(e) && typesOf(e, b.prefixes).includes(FORUM_POST_TYPE) && isOtherPage(e, pageUrl)) items++;
      }
    }
  }
  return { items, listType };
}

/**
 * The forum type that the markup declares for the page itself, or undefined. The JSON-LD has exactly one
 * DiscussionForumPosting or QAPage for this page. Without one, the page has exactly one top-level microdata discussion item.
 */
function pageForumType($: Doc, pageUrl: string | null): string | undefined {
  const own = mainEntities(pageJsonLd($)).filter((e) => e.types.some((t) => DISCUSSION_TYPES.has(t)) && !isOtherPage(e.entity, pageUrl));
  if (own.length > 1) return undefined;
  const ld = own[0]?.types.find((t) => DISCUSSION_TYPES.has(t));
  if (ld) return ld;
  const micro = microdataItems($).flat().filter((t) => MICRODATA_DISCUSSION_TYPES.has(t));
  return micro.length === 1 ? micro[0] : undefined;
}

/**
 * The markup mismatch of a page, or null. A list of threads (an index page) with DiscussionForumPosting or QAPage
 * markup for itself has a mismatch: these types describe one thread.
 */
export function forumSchemaMismatch($: Doc, pageUrl: string | null, type: PageType): SchemaMismatch | null {
  if (type !== "index") return null;
  const declared = pageForumType($, pageUrl);
  return declared ? { declared, page: type } : null;
}

/** A link to a user profile or an author page: `/user/…`, `/members/…`, `/u/…`. It is not a thread link. */
const PROFILE_PATH = /\/(?:user|users|profile|profiles|members|member|u|author|authors)\//i;

/**
 * The number of thread links in the main content. A thread link has at least `THREAD_LINK_MIN_WORDS` words and goes to a
 * different page that is not a user profile (see `PROFILE_PATH`). Links with the same text or the same target count one time.
 * Thus the "Report this post" link below each reply counts once.
 */
export function threadLinks(main: MainContent, pageUrl: string | null): number {
  const links: Array<{ href: string; text: string[] }> = [];
  // The state is the index of the open link, or -1 outside a link.
  walkMain<number>(main, -1, (n, at) => {
    if (n.type === "text") {
      if (at >= 0 && n.data) links[at]?.text.push(n.data);
      return at;
    }
    const href = n.attribs?.["href"];
    if (n.name === "a" && href !== undefined && at < 0 && links.length < MAX_THREAD_LINKS) {
      links.push({ href: href.trim(), text: [] });
      return links.length - 1;
    }
    return at;
  });
  const texts = new Set<string>();
  const targets = new Set<string>();
  for (const l of links) {
    const text = l.text.join(" ").replace(/\s+/g, " ").trim().toLowerCase();
    if (countWords(text) < THREAD_LINK_MIN_WORDS || l.href === "" || l.href.startsWith("#") || /^(?:javascript|mailto|tel):/i.test(l.href)) continue;
    let target = l.href;
    if (pageUrl !== null) {
      const abs = absolutize(l.href, pageUrl);
      if (abs === null || sameDocument(abs, pageUrl)) continue;
      target = abs.split("#")[0] ?? abs;
    }
    let path = "/";
    try {
      path = new URL(target, "https://invalid.invalid/").pathname;
    } catch {
      // Keep "/": the path has no profile segment.
    }
    if (PROFILE_PATH.test(`${path}/`)) continue;
    texts.add(text);
    targets.add(target);
  }
  return Math.min(texts.size, targets.size);
}

/**
 * True when the main content is a list of threads. The main content has at least `INDEX_MIN_LINKS` thread links
 * (see `threadLinks`), and the link text is at least `INDEX_LINK_WORD_SHARE` of the words.
 * A thread has replies in prose, so it does not pass, also when the replies are short.
 */
function isThreadList(main: MainContent, d: LinkDensity, pageUrl: string | null): { links: number } | null {
  if (d.links < INDEX_MIN_LINKS || d.linkWords < INDEX_LINK_WORD_SHARE * d.words) return null;
  const links = threadLinks(main, pageUrl);
  return links >= INDEX_MIN_LINKS ? { links } : null;
}

/**
 * Classify the page. The rules apply in this order, and the first rule that matches sets the type:
 * 1. home: the URL is `/` or a locale root on the apex or the `www.` host.
 * 2. docs: a JSON-LD TechArticle or APIReference, or a documentation path segment such as `/docs`,
 *    `/guide`, `/reference` or `/api`. The segment is the first segment, or the segment after a locale segment.
 * 3. index: a list of threads. The JSON-LD has a list type (ItemList, CollectionPage, …) with DiscussionForumPosting
 *    items, or two or more DiscussionForumPosting entities that name other pages. Or the page has discussion markup
 *    (rule 4), but the main content is a list of thread links (see `isThreadList`).
 * 4. discussion: a JSON-LD DiscussionForumPosting or QAPage, or a SocialMediaPosting with comments or few words.
 *    Also a top-level microdata DiscussionForumPosting, QAPage or Question.
 * 5. recipe: a JSON-LD or microdata Recipe.
 * 6. other: a legal page, for example a privacy policy, terms or an imprint (see `legalSegment`).
 * 7. changelog: a release-notes path segment (`/changelog`, `/patchnotes-2610-14`). Or a release-notes phrase in the
 *    title of a page without Article markup, with a second signal (see `changelogSignal`). The page has at most one
 *    Article entity, and the link text is less than `INDEX_LINK_WORD_SHARE` of the words.
 * 8. article: exactly one top-level JSON-LD Article entity (Article, NewsArticle, BlogPosting, …). An entity with
 *    many Article types counts as one entity. When the page is a list of links (see `isLinkList`) and the entity
 *    does not describe this page (see `describesPage`), the page is an index.
 * 9. index: two or more Article entities.
 * 10. event: a JSON-LD or microdata Event, or a subtype of Event (EducationEvent, MusicEvent, Festival, …).
 * 11. podcast: a JSON-LD or microdata PodcastEpisode, PodcastSeries or PodcastSeason.
 * 12. article: a long SocialMediaPosting without comments.
 * 13. product: a JSON-LD or microdata Product, Offer, VideoGame or SoftwareApplication, the `og:type` product, or a
 *    shop product path (`/dp/<ASIN>`).
 * 14. index: a JSON-LD CollectionPage, ItemList, SearchResultsPage or Blog.
 * 15. docs: a documentation host (`docs.`, `developer.`, `developers.`, a `dev.` subdomain), but not a blog path on it.
 * 16. podcast: an `<audio>` element or a link to an MP3 or M4A file in the main content. Also, an episode
 *    segment in the path or an episode class on the page (see `podcastAudioSignal`).
 * 17. video: a JSON-LD VideoObject (top level or main entity), an `og:type` `video.*`, or one video player in the main
 *    content (see `videoSignal`). A dated post below a post path segment is an article (rule 22).
 * 18. index: the links are most of the main content (see `isLinkList`).
 * 19. article: `og:type` is `article` and the page has a date or a byline, an `article:published_time`
 *    meta tag, or exactly one `<article>` that contains a `<time datetime>`. Many sites set `og:type`
 *    `article` on every page, so the tag alone does not make a page an article.
 * 20. article: a visible date, a byline and at least `PROSE_ARTICLE_MIN_WORDS` words outside links.
 * 21. article: a post path segment (`/news/…`, `/blog/…`, see `postSegment`), a date and at least
 *    `PROSE_ARTICLE_MIN_WORDS` words outside links. The page does not need a byline.
 * 22. article: a short post. A post path segment, a visible date or a byline, and at least `SHORT_POST_MIN_WORDS`
 *    words outside links. The page has at most one `<article>` element, and the link text is less than
 *    `INDEX_LINK_WORD_SHARE` of the words.
 * 23. home: the URL is `/` or a locale root on a subdomain, and no rule above matches.
 * 24. other.
 *
 * The JSON-LD rules 4, 5, 10, 11, 12, 13 and 17 read the top-level entities and their main entities (see `mainEntities`).
 * The microdata rules read the top-level items (see `microdataItems`).
 * Without a URL, the rules that read the URL do not apply.
 */
export function classifyPage($: Doc, pageUrl: string | null, input: ClassifyInput = {}): PageClass {
  const main = input.main ?? mainContent($);
  const density = linkDensity(main, input.words);
  const segments = pathSegments(pageUrl);
  const legal = segments ? isLegalPath(segments) : false;
  const result = (type: PageType, reason: string, news = false): PageClass => ({
    type,
    reason,
    news,
    density,
    legal,
    schemaMismatch: forumSchemaMismatch($, pageUrl, type),
  });

  if (pageUrl && segments && isHomeUrl(pageUrl, $)) return result("home", "The URL is the root of the site.");

  const blocks = pageJsonLd($);
  const types = topLevelTypes(blocks);
  const docsType = types.find((t) => DOCS_TYPES.has(t));
  if (docsType) return result("docs", `The JSON-LD type is ${docsType}.`);

  const segment = segments ? docsSegment(segments) : undefined;
  if (segment) return result("docs", `The URL path has the documentation segment /${segment}.`);

  const entities = mainEntities(blocks);
  const mainTypes = entities.flatMap((e) => e.types);
  const microTypes = microdataItems($).flat();
  // The markup type and its source, for the reason text: JSON-LD first, then microdata.
  const markup = (set: ReadonlySet<string>, microSet: ReadonlySet<string> = set): string | undefined => {
    const ld = mainTypes.find((t) => set.has(t));
    if (ld) return `The JSON-LD type is ${ld}.`;
    const md = microTypes.find((t) => microSet.has(t));
    return md ? `The microdata type is ${md}.` : undefined;
  };

  const discussion = discussionType(entities, density.words);
  const microDiscussion = microTypes.find((t) => MICRODATA_DISCUSSION_TYPES.has(t));
  if (discussion || microDiscussion) {
    // A forum category page lists threads. Some forum software puts thread markup on it, but it is not a thread.
    const forum = forumList(blocks, pageUrl);
    if (forum.listType)
      return result("index", `The JSON-LD type is ${forum.listType}, and its items are ${FORUM_POST_TYPE} entities, so the page is a list of threads.`);
    if (forum.items >= 2)
      return result("index", `The JSON-LD has ${forum.items} ${FORUM_POST_TYPE} entities for other pages, so the page is a list of threads.`);
    const list = isThreadList(main, density, pageUrl);
    if (list)
      return result(
        "index",
        `The page is a list of threads: the main content has ${list.links} thread links and ${density.words - density.linkWords} words outside links.`,
      );
    if (discussion) return result("discussion", `The JSON-LD type is ${discussion}.`);
    if (microDiscussion) return result("discussion", `The microdata type is ${microDiscussion}.`);
  }
  const recipe = markup(RECIPE_TYPES);
  if (recipe) return result("recipe", recipe);

  const legalSeg = segments ? legalSegment(segments) : undefined;
  if (legalSeg) return result("other", `The URL path has the legal segment /${legalSeg}, so the page is a legal page.`);

  // Count the entities, not the types: one entity with the types NewsArticle and Article is one article.
  const articleEntities = topLevelTypedEntities(blocks).filter(
    (e) => e.types.some((t) => ARTICLE_TYPES.has(t)) && !e.types.some((t) => DOCS_TYPES.has(t)),
  );
  const news = articleEntities.some((e) => e.types.some((t) => NEWS_TYPES.has(t)));
  if (articleEntities.length <= 1) {
    const changelog = changelogSignal($, main, segments, articleEntities.length > 0);
    // A changelog links to many issues and pull requests, so only the share of link words marks a list of links.
    if (changelog && density.linkWords < INDEX_LINK_WORD_SHARE * density.words) return result("changelog", changelog);
  }
  const article = articleEntities[0];
  if (articleEntities.length === 1 && article) {
    const articleTypes = article.types.filter((t) => ARTICLE_TYPES.has(t)).join("/");
    // A news front page can have the markup of one story. When the page is a list of links and the entity does not
    // describe this page, the page is an index.
    if (isLinkList(density) && !describesPage($, article.entity, pageUrl))
      return result(
        "index",
        `The main content has ${density.links} links, and the JSON-LD ${articleTypes} does not describe this page, so the page lists articles.`,
      );
    return result("article", `The JSON-LD type is ${articleTypes}.`, news);
  }
  if (articleEntities.length > 1)
    return result("index", `The JSON-LD has ${articleEntities.length} Article entities, so the page lists articles.`);

  const event = markup(EVENT_TYPES);
  if (event) return result("event", event);
  const podcast = markup(PODCAST_TYPES);
  if (podcast) return result("podcast", podcast);
  if (mainTypes.includes(SOCIAL_POST_TYPE))
    return result("article", `The JSON-LD type is ${SOCIAL_POST_TYPE}. The post is long and has no comments.`);

  const productType = markup(PRODUCT_TYPES);
  if (productType) return result("product", productType);
  const ogType = (meta($, "og:type") ?? "").toLowerCase();
  if (PRODUCT_OG_TYPES.has(ogType)) return result("product", `The og:type is ${ogType}.`);
  if (segments && isShopProductPath(segments)) return result("product", "The URL path is a shop product path (/dp/<ASIN>).");

  const indexType = types.find((t) => INDEX_TYPES.has(t));
  if (indexType) return result("index", `The JSON-LD type is ${indexType}.`);

  const host = pageUrl ? (hostOf(pageUrl) ?? "") : "";
  const docsHost = docsHostPrefix(host);
  if (docsHost && !segments?.some((s) => POST_SEGMENTS.has(s)))
    return result("docs", `The host starts with ${docsHost}, a documentation site.`);

  const audio = podcastAudioSignal($, main, segments);
  if (audio) return result("podcast", audio);

  // The prose facts need the dates and the byline. The function finds them one time, and only when a rule needs them.
  let facts: ProseFacts | undefined;
  const prose = (): ProseFacts => (facts ??= proseFacts($, main, density, input));
  const post = segments ? postSegment(segments) : undefined;
  const datedPost = (): boolean => post !== undefined && prose().short && (prose().visibleDate || prose().byline);

  const video = videoSignal($, main, density, mainTypes, ogType);
  if (video && !datedPost()) return result("video", video);

  if (isLinkList(density))
    return result(
      "index",
      `The main content has ${density.links} links, and the link text is ${density.linkWords} of ${density.words} words.`,
    );

  // og:type is a tag for link previews, and many sites set "article" on every page through a template.
  // No search or answer engine documents it as the type of the page. It counts only together with a date
  // or a byline. Without these facts (a caller that gives no dates and no byline), the tag counts alone.
  if (ogType === "article") {
    const known = input.dates !== undefined || input.byline !== undefined;
    const dated = Boolean(input.dates?.published || input.dates?.modified);
    if (!known) return result("article", "The og:type is article.");
    if (dated || input.byline) return result("article", "The og:type is article, and the page has a date or a byline.");
  }
  if (meta($, "article:published_time")) return result("article", "The page has an article:published_time meta tag.");
  const articles = elementsNamed($, "article");
  if (articles.length === 1 && selectBelow($, articles, (n) => n.name === "time" && n.attribs?.["datetime"] !== undefined, { limit: 1 }).length > 0)
    return result("article", "The page has one <article> with a <time datetime> element.");

  const p = prose();
  if (p.long && p.fewLinks && p.visibleDate && p.byline)
    return result("article", `The page has a visible date, a byline and at least ${PROSE_ARTICLE_MIN_WORDS} words of prose.`);
  if (post && p.long && p.anyDate)
    return result(
      "article",
      `The URL path has the post segment /${post}, and the page has a date and at least ${PROSE_ARTICLE_MIN_WORDS} words of prose.`,
    );
  // Many news posts are short. A short post with a date or a byline is an article, but a list of short posts is not.
  if (post && datedPost() && articles.length <= 1 && density.linkWords < INDEX_LINK_WORD_SHARE * density.words)
    return result(
      "article",
      `The URL path has the post segment /${post}, and the page has a visible date or a byline and at least ${SHORT_POST_MIN_WORDS} words of prose.`,
    );
  // A product or a project often has its own subdomain (app.example.com). The root of such a host
  // is its home page. A subdomain root that lists posts (blog.example.com) is an index: rule 18 above.
  if (pageUrl && isHomePath(safePath(pageUrl), $))
    return result("home", "The URL is the root of a subdomain, and the page is not a list of links.");
  return result(
    "other",
    "The page has no article, discussion, recipe, event, podcast, video, changelog, documentation, product or index signal.",
  );
}

/**
 * The video signal of the page, or undefined. The page has a JSON-LD VideoObject, an `og:type` `video.*` or one video
 * player in the main content. It has at most one player and fewer than `VIDEO_MAX_PROSE_WORDS` words outside links.
 * The page must not be a list of links: a list of videos is an index page, also when it has one player. For a page
 * with one player, the link text must also be at least `INDEX_LINK_WORD_SHARE` of the words to make it a list.
 */
function videoSignal($: Doc, main: MainContent, d: LinkDensity, mainTypes: string[], ogType: string): string | undefined {
  const other = Math.max(0, d.words - d.linkWords);
  if (other >= VIDEO_MAX_PROSE_WORDS) return undefined;
  const players = videoPlayers($, main).length;
  if (players > 1) return undefined;
  // A list of videos is an index page. With one player, the link text must also be most of the words, so that a
  // video page with a short list of related videos stays a video page.
  if (isLinkList(d) && (players === 0 || d.linkWords >= INDEX_LINK_WORD_SHARE * d.words)) return undefined;
  const words = `the main content has ${other} words outside links`;
  if (mainTypes.includes(VIDEO_TYPE)) return `The JSON-LD type is ${VIDEO_TYPE}, and ${words}.`;
  if (ogType.startsWith("video.")) return `The og:type is ${ogType}, and ${words}.`;
  return players === 1 ? `The main content is one video player, and ${words}.` : undefined;
}

/** The prose facts of a page without article markup. */
interface ProseFacts {
  /** At least `PROSE_ARTICLE_MIN_WORDS` words outside links. */
  long: boolean;
  /** At least `SHORT_POST_MIN_WORDS` words outside links. */
  short: boolean;
  /**
   * The link text is less than `PROSE_MAX_LINK_SHARE` of the words. The post path rule does not need it,
   * because a post often has a list of related posts below the text.
   */
  fewLinks: boolean;
  /** A visible date: a `<time datetime>` or a date in the text. */
  visibleDate: boolean;
  /** A date from any source, also a meta tag or the JSON-LD. */
  anyDate: boolean;
  /** A byline that names the author of this page (not a `<meta name="author">`). */
  byline: boolean;
}

/**
 * The signs of a simple blog post or news post on a page without article markup. The function finds the dates
 * and the byline only when the page has at least `SHORT_POST_MIN_WORDS` words outside links.
 */
function proseFacts($: Doc, main: MainContent, d: LinkDensity, input: ClassifyInput): ProseFacts {
  const words = d.words - d.linkWords;
  if (words < SHORT_POST_MIN_WORDS) return { long: false, short: false, fewLinks: false, visibleDate: false, anyDate: false, byline: false };
  let { dates, byline } = input;
  if (dates === undefined || byline === undefined) {
    const region = headerRegion($, main);
    const lines = headerRegionLines(region);
    dates ??= articleDates($, main, lines, region);
    if (byline === undefined) byline = findAuthor($, region, lines, main);
  }
  return {
    long: words >= PROSE_ARTICLE_MIN_WORDS,
    short: true,
    fewLinks: d.linkWords < PROSE_MAX_LINK_SHARE * d.words,
    visibleDate: dates.source === "time" || dates.source === "text",
    anyDate: dates.source !== null,
    byline: byline !== null && PAGE_BYLINE_SOURCES.has(byline.source),
  };
}
