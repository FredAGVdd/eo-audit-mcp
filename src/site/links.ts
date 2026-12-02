/**
 * The internal link graph of a site audit. The audit reads the same-site links of each audited page
 * (`extractPageLinks`). After the audit, `analyzeLinks` compares the links with the audited pages. It finds
 * inlinks, orphans in the sample, generic and empty anchor texts, and links to failed or redirected pages.
 * The links in the navigation, the header and the footer are on almost each page. Thus they do not count
 * for the inlinks and the orphans, but they count for the other results.
 * The analysis applies only to the audited sample, not to the full site.
 */
import { wrap, type Doc, type DomNode } from "../html/dom.js";
import { documentBase } from "../html/head.js";
import { elementsNamed } from "../html/select.js";
import { isTrackingParam, trimTrailingSlashes } from "../url.js";
import { MAX_LINKS, hasNonHtmlExtension, hostKey } from "./discover.js";

/** The maximum number of same-site links that the audit keeps for each page. */
export const MAX_PAGE_LINKS = 200;
/** The maximum length of an anchor text that the audit keeps. */
export const MAX_ANCHOR_LENGTH = 80;
/** The maximum number of groups of generic anchor texts in the report. */
export const MAX_GENERIC_GROUPS = 10;
/** The maximum number of example links for each list item. */
export const MAX_LINK_EXAMPLES = 5;
/** The maximum number of items in `brokenTargets` and `redirectTargets`. */
export const MAX_TARGETS = 20;
/** The maximum number of source pages for each item in `brokenTargets` and `redirectTargets`. */
export const MAX_SOURCES = 10;

/** One same-site link of a page. */
export interface PageLink {
  /** The absolute URL without the fragment and without tracking parameters. */
  to: string;
  /** The anchor text (text, image alt or aria-label), with collapsed spaces. "" when the link has none. */
  text: string;
  /**
   * True when the link is in `<nav>` or in an element with `role="navigation"`. Also true when the link is in a
   * `<header>` or a `<footer>` outside `<main>`, `<article>` and the elements with `role="main"`.
   */
  nav?: boolean;
}

/** The link facts of one audited page, for `analyzeLinks`. */
export interface LinkPage {
  /** The page URL in the audit (the requested URL). */
  url: string;
  /** The URL after redirects. Equal to `url` when the audit did not get a response. */
  finalUrl: string;
  /** Set when the page failed: the HTTP status for HTTP_ERROR, else the error code. */
  failure: { status?: number; code: string } | null;
  /** The same-site links of the page. `null` when the audit did not parse the page (for example not HTML). */
  links: PageLink[] | null;
}

export interface GenericAnchor {
  text: string;
  count: number;
  examples: Array<{ from: string; to: string }>;
}

export interface LinksReport {
  /** The audited pages with parsed links. */
  pagesAnalyzed: number;
  /** The number of same-site links on these pages (at most MAX_PAGE_LINKS for each page), the navigation links included. */
  internalLinks: number;
  /** The links of `internalLinks` in the navigation, the header or the footer. They do not count for `inlinks` and `orphans`. */
  navLinks?: number;
  /** Audited pages (not the start page) that no other audited page links to from its content. Only in this sample. */
  orphans: string[];
  genericAnchors: GenericAnchor[];
  emptyAnchors: { count: number; examples: Array<{ from: string; to: string }> };
  /** Links to audited pages that failed (HTTP 4xx/5xx or a network error). */
  brokenTargets: Array<{ to: string; status?: number; code?: string; from: string[] }>;
  /** Links to audited pages that redirect to a different URL. */
  redirectTargets: Array<{ to: string; finalUrl: string; from: string[] }>;
  /** The number of other audited pages that link to each audited page from their content (not from the navigation), highest first. */
  inlinks: Array<{ url: string; count: number }>;
}

/** The host for a same-site comparison: the host of `hostKey` without the prefix "www.". */
export function siteHostKey(url: URL): string {
  const host = hostKey(url);
  return host.startsWith("www.") ? host.slice(4) : host;
}

/**
 * The key that compares two page URLs: the protocol, the host of `siteHostKey`, the path without trailing
 * slashes and the query without tracking parameters. The key ignores the fragment. `null` for a URL that does not parse.
 */
export function pageKey(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const query = new URLSearchParams([...u.searchParams].filter(([name]) => !isTrackingParam(name))).toString();
  return `${u.protocol}//${siteHostKey(u)}${trimTrailingSlashes(u.pathname)}${query ? `?${query}` : ""}`;
}

/** The URL without the fragment and without tracking parameters. */
function cleanUrl(u: URL): string {
  const out = new URL(u.href);
  out.hash = "";
  if (out.search) {
    const kept = [...out.searchParams].filter(([name]) => !isTrackingParam(name));
    out.search = kept.length ? new URLSearchParams(kept).toString() : "";
  }
  return out.href;
}

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function cap(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * The same-site links of a page, in document order. The function ignores links to other sites, links that are
 * not http(s) (mailto, tel, javascript), links to files (for example .pdf or .jpg) and `<a download>`.
 * It keeps at most MAX_PAGE_LINKS links and reads at most MAX_LINKS anchors.
 */
export function extractPageLinks($: Doc, pageUrl: string): PageLink[] {
  let site: string;
  try {
    site = siteHostKey(new URL(pageUrl));
  } catch {
    return [];
  }
  const base = documentBase($, pageUrl);
  const anchors = elementsNamed($, "a");
  const count = Math.min(anchors.length, MAX_LINKS);
  const out: PageLink[] = [];
  const inNav = navTest();
  for (let k = 0; k < count && out.length < MAX_PAGE_LINKS; k++) {
    const el = anchors[k];
    const href = el?.attribs?.["href"]?.trim();
    if (!el || !href || href.startsWith("#") || el.attribs?.["download"] !== undefined) continue;
    let u: URL;
    try {
      u = new URL(href, base);
    } catch {
      continue;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    if (siteHostKey(u) !== site || hasNonHtmlExtension(u.pathname)) continue;
    out.push({ to: cleanUrl(u), text: cap(anchorText($, el), MAX_ANCHOR_LENGTH), ...(inNav(el) ? { nav: true } : {}) });
  }
  return out;
}

/** The elements that contain the navigation links of a site, at all positions. */
const NAV_TAGS: ReadonlySet<string> = new Set(["nav"]);
/**
 * The elements that contain the navigation links of a site only outside the main content. The header and the footer
 * of an `<article>` or of `<main>` contain content links, for example the author link and the tag links.
 */
const PAGE_REGION_TAGS: ReadonlySet<string> = new Set(["header", "footer"]);

function tagName(node: DomNode): string {
  return node.name?.toLowerCase() ?? "";
}

function role(node: DomNode): string {
  return node.attribs?.["role"]?.trim().toLowerCase() ?? "";
}

/** True when the node is `<main>`, `<article>` or an element with `role="main"`. */
function isMainContentElement(node: DomNode): boolean {
  const name = tagName(node);
  return name === "main" || name === "article" || role(node) === "main";
}

/** True when an ancestor of the node is a main content element (see `isMainContentElement`). */
function inMainContent(node: DomNode): boolean {
  for (let cur = node.parent; cur; cur = cur.parent) if (isMainContentElement(cur)) return true;
  return false;
}

function isNavElement(node: DomNode): boolean {
  if (NAV_TAGS.has(tagName(node)) || role(node) === "navigation") return true;
  return PAGE_REGION_TAGS.has(tagName(node)) && !inMainContent(node);
}

/**
 * A test that is true when a node is in a navigation element. The test keeps the result of each ancestor,
 * so it reads each element of the document at most one time for all links together.
 */
export function navTest(): (node: DomNode) => boolean {
  const known = new Map<DomNode, boolean>();
  return (node) => {
    const path: DomNode[] = [];
    let cur: DomNode | null | undefined = node.parent;
    let result = false;
    while (cur) {
      const k = known.get(cur);
      if (k !== undefined) {
        result = k;
        break;
      }
      path.push(cur);
      if (isNavElement(cur)) {
        result = true;
        break;
      }
      cur = cur.parent;
    }
    // A node above a navigation element is not in it. Thus only the nodes under the found element get the result true.
    for (const p of path) known.set(p, result);
    return result;
  };
}

/** The anchor text of a link: the text, else the alt text of its images, else the aria-label. */
export function anchorText($: Doc, el: DomNode): string {
  const node = wrap($, el);
  const text = collapse(node.text());
  if (text) return text;
  const alts = node
    .find("img[alt]")
    .map((_, img) => collapse(String($(img).attr("alt") ?? "")))
    .get()
    .filter(Boolean)
    .join(" ");
  if (alts) return collapse(alts);
  return collapse(el.attribs?.["aria-label"] ?? "");
}

/**
 * Anchor texts that do not tell what the target page is about, in English, German, French, Spanish,
 * Italian, Dutch and Portuguese. The comparison uses lower case, without punctuation at the two ends.
 */
export const GENERIC_ANCHORS: ReadonlySet<string> = new Set([
  // English
  "click here", "read more", "here", "more", "learn more", "link", "this", "click", "continue reading", "see more", "more info",
  // German
  "hier klicken", "hier", "mehr", "weiterlesen", "mehr erfahren", "mehr lesen", "klicken sie hier",
  // French
  "cliquez ici", "ici", "en savoir plus", "lire la suite", "plus", "lien",
  // Spanish
  "haga clic aquí", "haz clic aquí", "aquí", "leer más", "más", "ver más", "saber más",
  // Italian
  "clicca qui", "qui", "leggi di più", "leggi tutto", "scopri di più", "altro",
  // Dutch
  "klik hier", "lees meer", "meer", "meer lezen", "lees verder",
  // Portuguese
  "clique aqui", "saiba mais", "leia mais", "aqui", "mais", "ver mais",
]);

/** The anchor text in the form of `GENERIC_ANCHORS`: lower case, without punctuation and symbols at the two ends. */
export function genericKey(text: string): string {
  return collapse(text.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""));
}

/** True when the anchor text is generic (see `GENERIC_ANCHORS`). */
export function isGenericAnchor(text: string): boolean {
  return GENERIC_ANCHORS.has(genericKey(text));
}

/** Error codes of a failed page: the page does not exist or the server did not answer. */
const BROKEN_CODES: ReadonlySet<string> = new Set(["HTTP_ERROR", "TIMEOUT", "NETWORK_ERROR", "BLOCKED_ADDRESS", "INVALID_URL"]);

/** True when a failure makes the page a broken link target. */
export function isBrokenFailure(failure: LinkPage["failure"]): boolean {
  if (!failure) return false;
  if (failure.code === "HTTP_ERROR") return failure.status === undefined || failure.status >= 400;
  return BROKEN_CODES.has(failure.code);
}

/**
 * Find the audited page of a URL. A key of a final URL has priority over a key of a requested URL.
 * Thus a link to the final URL of a redirect is a direct link.
 */
export function pageIndex(pages: ReadonlyArray<Pick<LinkPage, "url" | "finalUrl">>): Map<string, number> {
  const index = new Map<string, number>();
  pages.forEach((p, i) => {
    const k = pageKey(p.finalUrl);
    if (k && !index.has(k)) index.set(k, i);
  });
  pages.forEach((p, i) => {
    const k = pageKey(p.url);
    if (k && !index.has(k)) index.set(k, i);
  });
  return index;
}

/** Compare the links of the audited pages with the audited pages. Page 0 is the start page. */
export function analyzeLinks(pages: readonly LinkPage[]): LinksReport {
  const index = pageIndex(pages);
  const sources = pages.map(() => new Set<number>());
  const generic = new Map<string, GenericAnchor>();
  const empty = { count: 0, examples: [] as Array<{ from: string; to: string }> };
  const broken = new Map<number, Set<string>>();
  const redirects = new Map<number, Set<string>>();
  let pagesAnalyzed = 0;
  let internalLinks = 0;
  let navLinks = 0;

  pages.forEach((page, from) => {
    if (!page.links) return;
    pagesAnalyzed++;
    for (const link of page.links) {
      internalLinks++;
      if (link.nav) navLinks++;
      if (!link.text) {
        empty.count++;
        if (empty.examples.length < MAX_LINK_EXAMPLES) empty.examples.push({ from: page.url, to: link.to });
      } else if (isGenericAnchor(link.text)) {
        const key = genericKey(link.text);
        let g = generic.get(key);
        if (!g) {
          g = { text: key, count: 0, examples: [] };
          generic.set(key, g);
        }
        g.count++;
        if (g.examples.length < MAX_LINK_EXAMPLES) g.examples.push({ from: page.url, to: link.to });
      }
      const key = pageKey(link.to);
      const target = key === null ? undefined : index.get(key);
      if (target === undefined || target === from) continue;
      if (!link.nav) sources[target]?.add(from);
      const t = pages[target];
      if (!t) continue;
      if (isBrokenFailure(t.failure)) addSource(broken, target, page.url);
      else if (key === pageKey(t.url) && pageKey(t.url) !== pageKey(t.finalUrl)) addSource(redirects, target, page.url);
    }
  });

  const orphans = pages.flatMap((p, i) => (i > 0 && p.failure === null && sources[i]?.size === 0 ? [p.url] : []));
  return {
    pagesAnalyzed,
    internalLinks,
    navLinks,
    orphans,
    genericAnchors: [...generic.values()].sort((a, b) => b.count - a.count || a.text.localeCompare(b.text)).slice(0, MAX_GENERIC_GROUPS),
    emptyAnchors: empty,
    brokenTargets: targets(broken).map(([i, from]) => {
      const f = pages[i]?.failure;
      return { to: pages[i]?.url ?? "", ...(f?.status !== undefined ? { status: f.status } : { code: f?.code ?? "" }), from };
    }),
    redirectTargets: targets(redirects).map(([i, from]) => ({ to: pages[i]?.url ?? "", finalUrl: pages[i]?.finalUrl ?? "", from })),
    inlinks: pages
      .map((p, i) => ({ url: p.url, count: sources[i]?.size ?? 0 }))
      .sort((a, b) => b.count - a.count),
  };
}

function addSource(map: Map<number, Set<string>>, target: number, from: string): void {
  let set = map.get(target);
  if (!set) {
    set = new Set();
    map.set(target, set);
  }
  set.add(from);
}

/** The targets with the most source pages first, capped. */
function targets(map: Map<number, Set<string>>): Array<[number, string[]]> {
  return [...map.entries()]
    .sort((a, b) => b[1].size - a[1].size || a[0] - b[0])
    .slice(0, MAX_TARGETS)
    .map(([i, set]) => [i, [...set].slice(0, MAX_SOURCES)]);
}
