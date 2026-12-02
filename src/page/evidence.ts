/**
 * The evidence in the main content that an answer engine can quote and attribute: links to external
 * sources, numeric facts and quotations. The source is the benchmark of Aggarwal et al., GEO, KDD 2024
 * (arXiv:2311.09735).
 *
 * One iterative walk reads the main content, so the cost is linear in the size of the page.
 */
import { elementText, walkMain, type MainContent } from "../html/content.js";
import { classTokens, isQuoteBox, type Doc, type DomNode } from "../html/dom.js";
import { documentBase } from "../html/head.js";
import { countWords } from "../html/words.js";
import { cap } from "../text.js";
import { absolutize, brandLabel, hostOf, isApexHost, registrableDomain, sameBrand, siteGroup } from "../url.js";
import { findStatistics } from "./statistics.js";

/** The evidence in the main content that an answer engine can quote and attribute. */
export interface ContentEvidence {
  /**
   * The number of different external sites (registrable domains) that the prose of the main content links to.
   * Social profiles, share links, search and catalogue sites, and links outside paragraphs, list items, table cells,
   * quotations and captions do not count. A site of the same brand as the page (`bbc.com` on `bbc.co.uk`, see `sameBrand`)
   * is not external. The Wikimedia sites (Wikipedia, Wiktionary, …) count as one site.
   */
  externalSources: number;
  /** The external sites (registrable domains, for example `bbc.co.uk`), at most `MAX_SOURCE_HOSTS`. */
  sourceHosts: string[];
  /** The numeric facts in the main text (a number with a unit, a scale or a currency sign), at most 50. */
  statistics: number;
  /** The first numeric facts, at most 3, each capped. */
  statisticExamples: string[];
  /**
   * The quotations in the main content. These are `<blockquote>` and `<q>` elements with at least 5 words,
   * and the quote boxes of forum posts (`<aside class="quote">`). Attributed quotes in a paragraph ("…," she said) also count.
   * Callouts and embedded posts do not count.
   */
  quotations: number;
}

/** The maximum number of prose links in the main content that the source search reads. */
const MAX_CONTENT_LINKS = 5_000;
/** The maximum number of external links of each kind (in paragraphs, in other prose elements) that the source search keeps. */
const MAX_EXTERNAL_LINKS = 500;
/** The maximum number of quotation elements that the quotation search reads. */
const MAX_QUOTE_ELEMENTS = 200;
/** The maximum number of paragraphs that the inline quotation search reads. */
const MAX_PARAGRAPHS = 500;
/** The inline quotation search reads at most this number of characters of one paragraph. */
const MAX_PARAGRAPH_CHARS = 5_000;
/** The maximum number of hosts in `sourceHosts`. */
export const MAX_SOURCE_HOSTS = 10;
/** A quotation element has at least this number of words. */
export const QUOTE_MIN_WORDS = 5;
/** An inline quote in a paragraph has at least this number of words. */
export const INLINE_QUOTE_MIN_WORDS = 8;
/** An inline quote has at most this number of characters. A longer span is not one quote. */
const INLINE_QUOTE_MAX_CHARS = 600;
/** The attribution ("she said") is at most this number of characters before or after the quote. */
const ATTRIBUTION_WINDOW = 80;
/** The maximum length of a host in the tool output. */
const CAP_HOST = 100;

/** The elements whose links are prose citations. */
const PROSE_ELEMENTS = new Set(["p", "li", "td", "blockquote", "figcaption"]);

/** Social networks: a link to them is a profile, a post or a share link, not a source. */
const SOCIAL_SITES = new Set([
  "facebook.com",
  "twitter.com",
  "x.com",
  "linkedin.com",
  "instagram.com",
  "tiktok.com",
  "threads.net",
  "threads.com",
  "bsky.app",
  "pinterest.com",
  "wa.me",
  "whatsapp.com",
]);
/** Sites that are not a source at any host and any path: catalogues of identifiers and libraries, and a search engine. */
const NON_SOURCE_SITES = new Set(["wikidata.org", "worldcat.org", "duckduckgo.com"]);
/**
 * The brand labels of search engines. A link to the apex or the `www.` host of them (`google.com/search`,
 * `www.google.co.uk/maps`, `bing.com`) is not a source. A subdomain, for example `developers.google.com`, is a source.
 */
const SEARCH_BRANDS = new Set(["google", "bing"]);
/** The first path segments of share and intent links on any site (for example a Mastodon instance). */
const SHARE_SEGMENTS = new Set(["share", "sharer", "sharer.php", "intent", "submit", "submitlink", "sharing", "sharearticle"]);
/** The first path segments of a YouTube channel page. A video link is a source. */
const YOUTUBE_CHANNEL_SEGMENTS = new Set(["channel", "c", "user"]);

/** The class-name parts of a callout or an embedded post. A blockquote with one of them is not a quotation. */
const CALLOUT_PARTS = new Set([
  "callout",
  "note",
  "warning",
  "tip",
  "admonition",
  "alert",
  "caution",
  "important",
  "info",
  "danger",
]);
/** The class tokens of embedded posts. */
const EMBED_TOKENS = ["twitter-tweet", "instagram-media", "tiktok-embed", "bluesky-embed", "reddit-embed"];

/**
 * The verbs that attribute a quote to a person or a source, in English, German, French, Spanish, Dutch and Italian.
 * The windows have a fixed size, so the test is linear.
 */
const ATTRIBUTION = new RegExp(
  `(?<!\\p{L})(?:${[
    "said|says|say|told|tells|according to|explained|explains|added|adds|wrote|writes|noted|notes|asked|asks|stated|states|argued|argues|recalled|recalls",
    "sagte|sagt|erklärte|erklärt|betonte|meinte|schrieb|laut",
    "a déclaré|a dit|selon|a expliqué|explique|affirme|a affirmé|a ajouté|estime",
    "dijo|afirmó|según|explicó|aseguró|declaró|señaló|añadió|afirma|asegura|explica|señala|añade|sostiene|subraya",
    "ha (?:dicho|afirmado|asegurado|explicado|declarado|señalado|añadido|defendido|sentenciado|subrayado|destacado|insistido)",
    "zei|zegt|aldus|verklaarde|volgens",
    "ha detto|disse|secondo|ha spiegato",
  ].join("|")})(?!\\p{L})`,
  "iu",
);
/**
 * The attribution verbs of Japanese, Chinese and Korean. These scripts do not put spaces between words,
 * so the test has no word boundary. Examples: 「…」と語った, “…”他表示, "…"라고 말했다.
 */
const CJK_ATTRIBUTION =
  /と(?:語|述べ|話し|話す|言っ|言う|いい|説明|強調|主張|訴え|明かし|指摘)|说|說|表示|指出|称|稱|认为|認為|透露|强调|強調|坦言|말했|밝혔|전했/u;
/** The German form ", so <Name>" after a quote: „…“, so Müller. */
const GERMAN_SO = /^\s{0,2},\s{0,2}so\s{1,3}\p{Lu}/u;
/** A CJK letter: Han, Hiragana, Katakana or Hangul. */
const CJK_LETTERS = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/gu;
/** An inline quote in a CJK text has at least this number of CJK letters. These scripts do not put spaces between words. */
export const INLINE_QUOTE_MIN_CJK_CHARS = 15;

/** True when an attribution verb is in the text before or after a quote. */
function isAttributed(before: string, after: string): boolean {
  return ATTRIBUTION.test(before) || ATTRIBUTION.test(after) || CJK_ATTRIBUTION.test(before) || CJK_ATTRIBUTION.test(after) || GERMAN_SO.test(after);
}

/** True when the text of a quote is long enough: `INLINE_QUOTE_MIN_WORDS` words, or `INLINE_QUOTE_MIN_CJK_CHARS` CJK letters. */
function isLongQuote(inner: string): boolean {
  return wordCount(inner) >= INLINE_QUOTE_MIN_WORDS || (inner.match(CJK_LETTERS)?.length ?? 0) >= INLINE_QUOTE_MIN_CJK_CHARS;
}

/** True when a link is not a source: a social network, a share link, a search engine or a catalogue (Wikidata, WorldCat). */
export function isNonSourceLink(url: URL, site: string): boolean {
  if (SOCIAL_SITES.has(site) || NON_SOURCE_SITES.has(site)) return true;
  const host = url.hostname.toLowerCase();
  if (isApexHost(host) && SEARCH_BRANDS.has(brandLabel(host))) return true;
  const first = url.pathname.split("/")[1]?.toLowerCase() ?? "";
  if (SHARE_SEGMENTS.has(first) && (url.search !== "" || site === "reddit.com")) return true;
  if (site === "youtube.com" && (first.startsWith("@") || YOUTUBE_CHANNEL_SEGMENTS.has(first))) return true;
  return false;
}

/** True when a blockquote is a callout (a note, a tip, a warning) or an embedded post. */
export function isCallout(n: DomNode): boolean {
  if ((n.attribs?.["role"] ?? "").trim().toLowerCase() === "note") return true;
  return classTokens(n).some(
    (token) => EMBED_TOKENS.some((e) => token.includes(e)) || token.split(/[-_]+/).some((p) => CALLOUT_PARTS.has(p)),
  );
}

/** The quotation marks that open a quote, and the marks that close it. 「」 and 『』 are the Japanese and Chinese marks. */
const CLOSE_FOR: Record<string, string> = { "“": "”", "„": "“”", "«": "»", '"': '"', "「": "」", "『": "』" };

/**
 * The number of attributed inline quotes in a paragraph text. A quote is a span in quotation marks
 * with at least `INLINE_QUOTE_MIN_WORDS` words, or `INLINE_QUOTE_MIN_CJK_CHARS` CJK letters.
 * An attribution verb ("said", "according to", "sagte", "と語った", "表示") is near it.
 * One pass over the text pairs the marks, so the search is linear.
 */
export function countInlineQuotes(text: string): number {
  let count = 0;
  let openAt = -1;
  let closers = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (openAt >= 0 && i - openAt > INLINE_QUOTE_MAX_CHARS) openAt = -1;
    if (openAt >= 0 && closers.includes(ch)) {
      const inner = text.slice(openAt + 1, i);
      const before = text.slice(Math.max(0, openAt - ATTRIBUTION_WINDOW), openAt);
      const after = text.slice(i + 1, i + 1 + ATTRIBUTION_WINDOW);
      if (isLongQuote(inner) && isAttributed(before, after)) count++;
      openAt = -1;
      continue;
    }
    const close = CLOSE_FOR[ch];
    if (openAt < 0 && close !== undefined) {
      openAt = i;
      closers = close;
    }
  }
  return count;
}

/** The number of words in a short text, split at whitespace. */
function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

interface WalkState {
  /** The node is in a paragraph, a list item, a table cell, a quotation or a caption. */
  prose: boolean;
  /** The node is in a paragraph. */
  inP: boolean;
  /** The node is in a `<blockquote>` or a `<q>`. */
  quote: boolean;
  /** The index of the paragraph buffer, or -1. */
  para: number;
  /** The node is in a link. */
  inLink: boolean;
  /** The external link that the node is in, or null. Its text nodes set `hasText`. */
  source: SourceLink | null;
}

/** A link to an external site in the prose of the main content. */
interface SourceLink {
  site: string;
  hasText: boolean;
}

/**
 * The external site of a link, or null when the link is not a source. These links are not sources:
 * - a link to the page site, to a site of the same group (see `siteGroup`) or to a site of the same brand (see `sameBrand`)
 * - a link that is not http or https
 * - a non-source link (see `isNonSourceLink`)
 */
function externalSite(href: string | undefined, base: string, pageHost: string | null): string | null {
  const abs = absolutize(href ?? "", base);
  if (abs === null) return null;
  let url: URL;
  try {
    url = new URL(abs);
  } catch {
    return null;
  }
  // mailto:, tel: and javascript: links are not sources.
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (!host) return null;
  const site = registrableDomain(host);
  if (pageHost !== null && (siteGroup(site) === siteGroup(registrableDomain(pageHost)) || sameBrand(host, pageHost))) return null;
  if (isNonSourceLink(url, site)) return null;
  return site;
}

/**
 * The external sources, the numeric facts and the quotations of the main content.
 * The source search reads at most `MAX_CONTENT_LINKS` prose links. It keeps at most `MAX_EXTERNAL_LINKS`
 * external links in paragraphs, and the same number in the other prose elements. The links in paragraphs come first,
 * so the links of a long list or a table of contents cannot fill the limit.
 */
export function contentEvidence($: Doc, main: MainContent, pageUrl: string): ContentEvidence {
  const pageHost = hostOf(pageUrl);
  const base = documentBase($, pageUrl);
  const paragraphLinks: SourceLink[] = [];
  const otherLinks: SourceLink[] = [];
  const quotes: DomNode[] = [];
  const paragraphs: string[] = [];
  let readLinks = 0;

  walkMain<WalkState>(
    main,
    { prose: false, inP: false, quote: false, para: -1, inLink: false, source: null },
    (n, s) => {
      if (n.type === "text") {
        const data = n.data ?? "";
        if (s.source && data.trim()) s.source.hasText = true;
        if (s.para >= 0 && paragraphs[s.para]!.length < MAX_PARAGRAPH_CHARS) paragraphs[s.para] += data;
        return s;
      }
      const name = n.name ?? "";
      if (name === "a" && n.attribs?.["href"] !== undefined && s.prose && !s.inLink && readLinks < MAX_CONTENT_LINKS) {
        readLinks++;
        const list = s.inP ? paragraphLinks : otherLinks;
        const site = list.length < MAX_EXTERNAL_LINKS ? externalSite(n.attribs["href"], base, pageHost) : null;
        if (site === null) return { ...s, inLink: true };
        const source: SourceLink = { site, hasText: false };
        list.push(source);
        return { ...s, inLink: true, source };
      }
      if (name === "blockquote" || name === "q" || (name === "aside" && isQuoteBox(n))) {
        // A <q> in a <blockquote>, and a <blockquote> in a forum quote box (`<aside class="quote">`), are part of the same quotation.
        if (!s.quote && quotes.length < MAX_QUOTE_ELEMENTS && !(name === "blockquote" && isCallout(n))) quotes.push(n);
        return { ...s, prose: true, quote: true, para: -1 };
      }
      if (name === "p") {
        if (!s.quote && paragraphs.length < MAX_PARAGRAPHS) {
          paragraphs.push("");
          return { ...s, prose: true, inP: true, para: paragraphs.length - 1 };
        }
        return { ...s, prose: true, inP: true };
      }
      if (PROSE_ELEMENTS.has(name)) return { ...s, prose: true };
      return s;
    },
  );

  // The key is the site group, so that the Wikimedia sites count as one source. The value is the first site of the group.
  const hosts = new Map<string, string>();
  for (const { site, hasText } of [...paragraphLinks, ...otherLinks]) {
    const group = siteGroup(site);
    if (hasText && !hosts.has(group)) hosts.set(group, site);
  }

  const elementQuotes = quotes.filter((el) => countWords(elementText(el)) >= QUOTE_MIN_WORDS).length;
  const inlineQuotes = paragraphs.reduce((sum, text) => sum + countInlineQuotes(text), 0);
  const stats = findStatistics(main.text);
  return {
    externalSources: hosts.size,
    sourceHosts: [...hosts.values()].slice(0, MAX_SOURCE_HOSTS).map((h) => cap(h, CAP_HOST)),
    statistics: stats.count,
    statisticExamples: stats.examples,
    quotations: elementQuotes + inlineQuotes,
  };
}
