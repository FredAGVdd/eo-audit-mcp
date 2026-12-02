/**
 * Page discovery for the site audit. The function finds a small sample of pages on the host of a start URL.
 *
 * Order of sources:
 * 1. The sitemaps from the `Sitemap:` lines of robots.txt (or from `opts.robotsSitemaps`).
 * 2. `/sitemap.xml`, when no sitemap of step 1 gave a page URL.
 * 3. The links of the start page, when no sitemap gave a page URL.
 * 4. The start URL only.
 *
 * All network access goes through `fetchText` and `fetchPage`, so the network policy applies to each request.
 * The sitemaps and the pages come from the audited site, so the text is not trusted. The XML scan and the
 * link scan read each character a fixed number of times. Hard limits apply to the bytes, the files and the URLs.
 */
import { parseRobotsFile, robotsAccess, type RobotsFile } from "../crawlers/robots.js";
import { elementsNamed } from "../html/select.js";
import { documentBase } from "../html/head.js";
import { loadHtml } from "../html/parse.js";
import { AuditError, fetchPage, fetchText, isHtml, looksLikeHtml, normalizeUrl, type FetchContext } from "../http.js";
import { fetchRobotsTxt } from "../tools/check-ai-crawlers.js";
import { absolutize, isTrackingParam, siteKey } from "../url.js";
import { isDenied, isPriority, type UrlRules } from "../crawl/url-rules.js";
import { DEFAULT_SITE_PAGES, type DiscoverOptions, type DiscoveredPages } from "./types.js";
import { DEFAULT_LOCALE, confirmedLocales, countLocales, htmlLang, localeKey, restPath } from "./locales.js";

/** The maximum number of bytes that the tool reads from one sitemap file. The tool reads the start of a larger file. */
export const MAX_SITEMAP_BYTES = 5 * 1024 * 1024;
/** The maximum number of child sitemaps that the tool reads from one sitemap index. */
export const MAX_CHILD_SITEMAPS = 5;
/** The maximum number of top-level sitemaps (from robots.txt) that the tool reads. */
export const MAX_ROOT_SITEMAPS = 10;
/** The maximum number of sitemap files that the tool fetches for one discovery. */
export const MAX_SITEMAP_FETCHES = 15;
/**
 * The maximum number of page and sitemap URLs (the `<loc>` elements in `<url>` and `<sitemap>`) that the tool reads
 * in all sitemap files together. Other `<loc>` elements (for example `<image:loc>`) do not count. The byte limit of
 * each file limits the scan time of all elements.
 */
export const MAX_SCANNED_LOCS = 50_000;
/** The maximum number of candidate page URLs that the tool keeps. */
export const MAX_CANDIDATES = 10_000;
/** The maximum number of `<a>` elements that the link fallback reads from the start page. */
export const MAX_LINKS = 5_000;
/** The maximum length of one URL. The tool ignores a longer `<loc>` or `href`. */
export const MAX_URL_LENGTH = 2_048;
/** The maximum depth of the element stack of the XML scan. Real sitemaps are less than 5 levels deep. */
const MAX_XML_DEPTH = 32;
/** The maximum number of characters between `&` and `;` in an entity reference. */
const MAX_ENTITY_LENGTH = 12;

/** The start page, when the caller has fetched it already. Then `discoverPages` does not fetch it again. */
export interface StartPage {
  /** The URL of the start page after redirects. */
  finalUrl: string;
  /** The HTML of the start page. The link fallback reads it. */
  body: string;
}

/** The options of `discoverPages`: the contract options and the files that the caller fetched already. */
export interface DiscoverPagesOptions extends DiscoverOptions {
  startPage?: StartPage;
  /**
   * The text of robots.txt, when the caller has it. Use null when the site has no robots.txt.
   * The tool reads its rules and its `Sitemap:` lines. When this field and `robotsSitemaps` are not set,
   * `discoverPages` fetches robots.txt. When only `robotsSitemaps` is set, no robots.txt rule applies.
   */
  robotsTxt?: string | null;
  /** The deny list (candidates that the tool never uses) and the priority list (candidates that come first). */
  rules?: UrlRules;
}

/** The maximum number of candidate URLs that the tool examines against the rules of robots.txt. */
export const MAX_ROBOTS_CHECKS = 2_000;
/** The robots.txt token of the crawler whose rules apply to the candidate URLs. */
const ROBOTS_TOKEN = "googlebot";

/** File extensions of documents that are not HTML pages. The tool does not audit such URLs. */
const NON_HTML_EXTENSIONS: ReadonlySet<string> = new Set([
  "pdf",
  "jpg",
  "jpeg",
  "png",
  "gif",
  "webp",
  "avif",
  "svg",
  "ico",
  "zip",
  "gz",
  "xml",
  "json",
  "txt",
  "csv",
  "mp4",
  "webm",
  "mp3",
  "wav",
  "css",
  "js",
  "woff",
  "woff2",
]);

/**
 * The path rules for utility pages: pages that a site lists in its sitemap or links, but that are not content.
 * Examples are a "thank you" page, an error page, a login page or a test page. Such pages lower the site averages.
 * The tool compares path segments in lower case. A trailing slash and a `.html`, `.htm` or `.php` extension
 * of the last segment do not count. The tool does not examine the query.
 * - `lastExact`: the last segment is equal to one of these words. Thus `/account` is a utility page,
 *   but `/account-based-marketing`, `/success-stories` and `/error-handling` are content pages.
 * - `lastPrefix`: the last segment is equal to one of these words, or it is a short slug that starts with the word and "-".
 *   A short slug has at most `MAX_UTILITY_SLUG_WORDS` more words and no digits. Thus `/notes/test-note` and
 *   `/thank-you-for-your-order` are utility pages, but `/blog/testing-guide` and the forum thread
 *   `/forum/test-of-the-new-alliance-rules-1234` are not.
 * - `anySegment`: one segment is equal to one of these words. Thus `/admin/users` and `/staging/home` are utility pages.
 * The tool never skips the start URL.
 */
export const UTILITY_PATH_RULES = {
  lastExact: [
    "success",
    "error",
    "404",
    "500",
    "maintenance",
    "offline",
    "login",
    "log-in",
    "signin",
    "sign-in",
    "signup",
    "sign-up",
    "register",
    "logout",
    "account",
    "cart",
    "checkout",
    "basket",
    "password",
    "reset-password",
    "search",
    "preview",
    "draft",
    "sandbox",
    "staging",
    "confirmation",
    "confirm",
  ],
  lastPrefix: [
    "thanks",
    "thank-you",
    "thankyou",
    "request-received",
    "subscribed",
    "unsubscribe",
    "service-error",
    "not-found",
    "test",
  ],
  anySegment: ["wp-admin", "wp-login.php", "admin", "preview", "drafts", "test", "tests", "sandbox", "staging", "tmp", "internal"],
} as const;

const UTILITY_LAST_EXACT: ReadonlySet<string> = new Set(UTILITY_PATH_RULES.lastExact);
const UTILITY_ANY_SEGMENT: ReadonlySet<string> = new Set(UTILITY_PATH_RULES.anySegment);
/** The maximum number of words after the word of a `lastPrefix` rule. A longer slug is a content page. */
export const MAX_UTILITY_SLUG_WORDS = 3;
/** The maximum number of example paths in the note about utility pages. */
const MAX_UTILITY_EXAMPLES = 3;

/** True when the path looks like a utility page by the rules of `UTILITY_PATH_RULES`. */
export function isUtilityPath(pathname: string): boolean {
  const segments = pathname.toLowerCase().split("/").filter(Boolean);
  if (segments.length === 0) return false;
  if (segments.some((s) => UTILITY_ANY_SEGMENT.has(s))) return true;
  const last = segments[segments.length - 1]!.replace(/\.(?:html?|php)$/, "");
  if (UTILITY_LAST_EXACT.has(last)) return true;
  return UTILITY_PATH_RULES.lastPrefix.some((w) => last === w || (last.startsWith(`${w}-`) && isShortSlug(last.slice(w.length + 1))));
}

/** True for the rest of a slug with at most `MAX_UTILITY_SLUG_WORDS` words and no digits. */
function isShortSlug(rest: string): boolean {
  return !/[0-9]/.test(rest) && rest.split("-").filter(Boolean).length <= MAX_UTILITY_SLUG_WORDS;
}

const SITEMAP_ACCEPT = "application/xml,text/xml;q=0.9,*/*;q=0.5";

/**
 * Find up to `opts.maxPages` page URLs on the host of `startUrl`. The first URL is the start URL after redirects.
 * The function throws the `AuditError` of the start page when it cannot fetch the start page.
 * It does not throw for a sitemap problem: it adds a note.
 */
export async function discoverPages(startUrl: string, ctx: FetchContext, opts: DiscoverPagesOptions): Promise<DiscoveredPages> {
  const maxPages = clampPages(opts.maxPages);
  let finalUrl: string;
  let body: string;
  if (opts.startPage) {
    ({ finalUrl, body } = opts.startPage);
  } else {
    const page = await fetchPage(normalizeUrl(startUrl).href, ctx);
    ({ finalUrl, body } = page);
  }
  const start = new URL(normalizeUrl(finalUrl).href);
  start.hash = "";
  const startHref = start.href;
  const notes: string[] = [];
  const pool = new CandidatePool(start);

  const robots = await robotsFile(start.origin, ctx, opts);
  const sitemaps = await readSitemaps(start, ctx, opts.robotsSitemaps ?? robots?.sitemaps ?? [], pool, notes);
  let source: DiscoveredPages["source"] = "start";
  if (pool.urls.length > 0) {
    source = "sitemap";
  } else {
    collectLinks(body, startHref, pool);
    if (pool.urls.length > 0) source = "links";
  }
  pool.addNotes(notes, source === "sitemap" ? "the sitemap" : source === "links" ? "the start page" : "the sitemap and the start page");
  if (source === "start") notes.push("The tool found no other page URLs in a sitemap or in the links of the start page.");

  // The start URL is never removed: the caller asked for it. The rules apply only to the other candidates.
  const filter = robots && robots.groups.length > 0 ? robotsFilter(robots) : null;
  const lang = htmlLang(body);
  // The deny list removes candidates. The candidates of the priority list come first, then the other sections.
  const rules = opts.rules;
  const allowed = rules && rules.deny.length > 0 ? pool.urls.filter((u) => !isDenied(rules, new URL(u), true)) : pool.urls;
  const denied = pool.urls.length - allowed.length;
  let rest: string[];
  if (rules && rules.priority.length > 0) {
    const first: string[] = [];
    const other: string[] = [];
    for (const u of allowed) (isPriority(rules, new URL(u), true) ? first : other).push(u);
    const picked = pickBySection(first, maxPages - 1, startHref, filter?.accept, lang);
    rest = [...picked, ...pickBySection(other, maxPages - 1 - picked.length, startHref, filter?.accept, lang)];
  } else {
    rest = pickBySection(allowed, maxPages - 1, startHref, filter?.accept, lang);
  }
  if (denied > 0) notes.push(`The tool skipped ${denied} URL${plural(denied)} that the deny list matches.`);
  if (filter && filter.disallowed > 0) {
    notes.push(`The tool skipped ${filter.disallowed} URL${plural(filter.disallowed)} that robots.txt disallows for Googlebot.`);
  }
  if (filter?.cut) {
    notes.push(`The tool examined only ${MAX_ROBOTS_CHECKS} URLs against the rules of robots.txt. It did not use the other URLs.`);
  }
  return {
    urls: [startHref, ...rest],
    source,
    sitemaps,
    truncated: allowed.length - (filter?.disallowed ?? 0) > rest.length,
    notes,
    locales: countLocales([startHref, ...pool.urls], lang).length,
  };
}

/**
 * A test for candidate URLs with the rules of robots.txt for Googlebot. The test uses the matcher of robots.txt,
 * so the longest rule wins and Allow wins a tie. It examines at most `MAX_ROBOTS_CHECKS` URLs, so the time has a limit.
 */
function robotsFilter(robots: RobotsFile) {
  const state = { disallowed: 0, checks: 0, cut: false, accept: (_url: string) => true };
  state.accept = (href: string) => {
    if (state.checks >= MAX_ROBOTS_CHECKS) {
      state.cut = true;
      return false;
    }
    state.checks++;
    const url = new URL(href);
    if (robotsAccess(robots.groups, url.pathname + url.search)(ROBOTS_TOKEN)) return true;
    state.disallowed++;
    return false;
  };
  return state;
}

/** `maxPages` as a whole number of 1 or more. A value that is not a number gives `DEFAULT_SITE_PAGES`. There is no maximum. */
export function clampPages(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_SITE_PAGES;
  return Math.max(1, Math.floor(n));
}

/** The candidate page URLs, in order, without duplicates. It also counts the URLs that the filters removed. */
class CandidatePool {
  readonly urls: string[] = [];
  private readonly seen = new Set<string>();
  otherHost = 0;
  wwwVariant = 0;
  otherScheme = 0;
  private readonly host: string;
  private readonly protocol: string;
  nonHtml = 0;
  utility = 0;
  private readonly utilityExamples: string[] = [];
  full = false;

  constructor(start: URL) {
    this.host = hostKey(start);
    this.protocol = start.protocol;
    this.seen.add(dedupeKey(start));
  }

  /** Add a raw URL. The function resolves it against `base` and applies the filters. */
  add(raw: string, base: string): void {
    if (this.full || raw.length > MAX_URL_LENGTH) return;
    const abs = absolutize(raw, base);
    if (!abs) return;
    const url = new URL(abs);
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    if (url.username || url.password) return;
    const host = hostKey(url);
    if (host !== this.host) {
      this.otherHost++;
      if (siteKey(host) === siteKey(this.host)) this.wwwVariant++;
      return;
    }
    // An http URL on an https site usually redirects to https. Thus the tool keeps only the scheme of the start page.
    if (url.protocol !== this.protocol) {
      this.otherScheme++;
      return;
    }
    if (hasNonHtmlExtension(url.pathname)) {
      this.nonHtml++;
      return;
    }
    url.hash = "";
    removeTrackingParams(url);
    const key = dedupeKey(url);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (isUtilityPath(url.pathname)) {
      this.utility++;
      if (this.utilityExamples.length < MAX_UTILITY_EXAMPLES) this.utilityExamples.push(url.pathname);
      return;
    }
    this.urls.push(url.href);
    if (this.urls.length >= MAX_CANDIDATES) this.full = true;
  }

  addNotes(notes: string[], where: string): void {
    if (this.otherHost > 0) {
      const www =
        this.wwwVariant > 0
          ? ` ${this.wwwVariant} of them differ only in "www.". The tool counts www and the apex domain as different hosts.`
          : "";
      notes.push(`The tool skipped ${this.otherHost} URL${plural(this.otherHost)} from ${where} on other hosts than ${this.host}.${www}`);
    }
    if (this.otherScheme > 0) {
      const scheme = this.protocol.slice(0, -1);
      notes.push(`The tool skipped ${this.otherScheme} URL${plural(this.otherScheme)} from ${where} that do not use ${scheme}, the scheme of the start page.`);
    }
    if (this.nonHtml > 0) {
      notes.push(`The tool skipped ${this.nonHtml} URL${plural(this.nonHtml)} from ${where} to files that are not HTML pages (for example PDF or images).`);
    }
    if (this.utility > 0) {
      notes.push(
        `The tool skipped ${this.utility} URL${plural(this.utility)} that ${this.utility === 1 ? "looks" : "look"} like utility pages, for example ${this.utilityExamples.join(", ")}.`,
      );
    }
    if (this.full) notes.push(`The tool kept only the first ${MAX_CANDIDATES} page URLs from ${where}.`);
  }
}

function plural(n: number): string {
  return n === 1 ? "" : "s";
}

/** The key that finds duplicates: the URL without the fragment and without tracking parameters, with the host of `hostKey`. */
function dedupeKey(url: URL): string {
  const u = new URL(url.href);
  removeTrackingParams(u);
  return `${u.protocol}//${hostKey(u)}${u.pathname}${u.search}`;
}

/**
 * The host and the port of a URL for a comparison, in lower case and without one trailing dot.
 * Thus `example.com.` and `example.com` are the same host.
 */
export function hostKey(url: URL): string {
  const name = url.hostname.toLowerCase();
  const bare = name.endsWith(".") ? name.slice(0, -1) : name;
  return url.port ? `${bare}:${url.port}` : bare;
}

function removeTrackingParams(url: URL): void {
  if (!url.search) return;
  const names = [...url.searchParams.keys()];
  if (!names.some(isTrackingParam)) return;
  const kept = [...url.searchParams].filter(([name]) => !isTrackingParam(name));
  url.search = kept.length ? new URLSearchParams(kept).toString() : "";
}

/** True when the last path segment ends with a file extension of a document that is not HTML. */
export function hasNonHtmlExtension(pathname: string): boolean {
  const slash = pathname.lastIndexOf("/");
  const last = pathname.slice(slash + 1);
  const dot = last.lastIndexOf(".");
  if (dot < 0) return false;
  return NON_HTML_EXTENSIONS.has(last.slice(dot + 1).toLowerCase());
}

/**
 * The section of a URL: the first `depth` path segments, in lower case. The root page has the section "".
 */
function sectionOf(href: string, depth: number): string {
  const parts = new URL(href).pathname.toLowerCase().split("/").filter(Boolean);
  return parts.slice(0, depth).join("/");
}

/** The share of the sample for the locales other than the locale of the start URL. */
export const OTHER_LOCALE_SHARE = 0.3;
/** From this sample size (the start page included), each other locale gets at least one page, when the sample has space. */
export const MIN_PAGES_FOR_ALL_LOCALES = 5;

/**
 * Choose `count` URLs that cover different sections of the site. The function groups the URLs by the first path
 * segment, in the order of the first URL of each group. Then it takes one URL from each group in turn (round-robin).
 * Thus a sample of 10 pages is not 10 blog posts when the sitemap lists the blog first.
 * When all URLs have the same first segment (for example a language prefix such as `/en/`), the function groups
 * by the first two segments.
 *
 * When the URLs have two or more locales, the function divides the sample (see `localeOf` and `confirmedLocales`).
 * The URLs without a locale segment are one more locale. A bare code of two letters (`/ca/`, `/be/`) is a locale
 * only when `confirmedLocales` confirms it. Thus a country folder on a site in one language does not get the share. About 70% of the sample (the start page included) has the locale of `startUrl`.
 * The other 30% goes to the other locales in turn. From `MIN_PAGES_FOR_ALL_LOCALES` pages, each other locale gets
 * at least one page, but the other locales get at most half of `count`. In each other locale, the function prefers
 * the translations of the chosen pages (the same path after the locale segment), then the same sections.
 * Thus `/de/news` pairs with `/en/news`, and the audit can examine the hreflang pairs.
 */
export function pickBySection(
  urls: readonly string[],
  count: number,
  startUrl?: string,
  accept?: (url: string) => boolean,
  /** The `<html lang>` of the start page. It confirms a bare locale code (see `confirmedLocales`). */
  lang?: string | null,
): string[] {
  if (count <= 0 || urls.length === 0) return [];
  // When all URLs fit, the result keeps the order of the sitemap or of the page.
  if (urls.length <= count) return accept ? urls.filter(accept) : [...urls];
  if (startUrl === undefined) return roundRobin(urls, count, accept);
  return pickByLocale(urls, count, startUrl, accept && once(accept), lang);
}

/** The same test as `accept`, but the test runs at most one time for each URL. */
function once(accept: (url: string) => boolean): (url: string) => boolean {
  const seen = new Map<string, boolean>();
  return (url) => {
    let ok = seen.get(url);
    if (ok === undefined) {
      ok = accept(url);
      seen.set(url, ok);
    }
    return ok;
  };
}

function pickByLocale(urls: readonly string[], count: number, startUrl: string, accept?: (url: string) => boolean, lang?: string | null): string[] {
  const confirmed = confirmedLocales([startUrl, ...urls], lang);
  const primary = localeKey(startUrl, confirmed);
  const byLocale = new Map<string, string[]>();
  for (const u of urls) {
    const k = localeKey(u, confirmed);
    const list = byLocale.get(k);
    if (list) list.push(u);
    else byLocale.set(k, [u]);
  }
  const prefixed = [...byLocale.keys()].some((k) => k !== DEFAULT_LOCALE) || primary !== DEFAULT_LOCALE;
  const others = [...byLocale.keys()].filter((k) => k !== primary);
  if (!prefixed || others.length === 0) return roundRobin(urls, count, accept);

  const total = count + 1;
  let reserve = Math.round(total * OTHER_LOCALE_SHARE);
  if (total >= MIN_PAGES_FOR_ALL_LOCALES) reserve = Math.max(reserve, Math.min(others.length, Math.floor(count / 2)));
  reserve = Math.min(reserve, count);
  const own = byLocale.get(primary) ?? [];
  const picked = roundRobin(own, count - reserve, accept);
  const translations = pickOtherLocales(others.map((k) => byLocale.get(k) ?? []), count - picked.length, picked, confirmed, accept);
  // When the other locales have too few pages, the locale of the start URL fills the sample.
  const rest = count - picked.length - translations.length;
  const more = rest > 0 ? roundRobin(own.filter((u) => !picked.includes(u)), rest, accept) : [];
  return [...picked, ...more, ...translations];
}

/**
 * Take one URL of each locale in turn until the result has `count` URLs. In each locale, the translations of the chosen
 * URLs come first (the same rest path). Then come the URLs in the same sections, then the other URLs by section.
 */
function pickOtherLocales(
  locales: string[][],
  count: number,
  chosen: readonly string[],
  confirmed: ReadonlySet<string>,
  accept?: (url: string) => boolean,
): string[] {
  if (count <= 0) return [];
  const paths = new Map<string, number>();
  const sections = new Map<string, number>();
  chosen.forEach((u, i) => {
    const rest = restPath(u, confirmed);
    if (!paths.has(rest)) paths.set(rest, i);
    const section = rest.split("/")[0] ?? "";
    if (!sections.has(section)) sections.set(section, i);
  });
  const queues = locales.map((list) => orderForPairs(list, paths, sections, confirmed));
  const out: string[] = [];
  const at = queues.map(() => 0);
  let active = true;
  while (out.length < count && active) {
    active = false;
    for (let q = 0; q < queues.length && out.length < count; q++) {
      const queue = queues[q] ?? [];
      // Skip the URLs that `accept` refuses, so each round gives one page of each locale when possible.
      while ((at[q] ?? 0) < queue.length) {
        const u = queue[at[q] ?? 0] as string;
        at[q] = (at[q] ?? 0) + 1;
        if (!accept || accept(u)) {
          out.push(u);
          break;
        }
      }
      if ((at[q] ?? 0) < queue.length) active = true;
    }
  }
  return out;
}

/** The URLs of one locale: the translations of the chosen pages first, then the same sections, then the others by section. */
function orderForPairs(
  list: readonly string[],
  paths: ReadonlyMap<string, number>,
  sections: ReadonlyMap<string, number>,
  confirmed: ReadonlySet<string>,
): string[] {
  const exact: Array<[number, string]> = [];
  const sameSection: Array<[number, string]> = [];
  const other: string[] = [];
  const seenPath = new Set<string>();
  const seenSection = new Set<string>();
  for (const u of list) {
    const rest = restPath(u, confirmed);
    const p = paths.get(rest);
    if (p !== undefined && !seenPath.has(rest)) {
      seenPath.add(rest);
      exact.push([p, u]);
      continue;
    }
    const section = rest.split("/")[0] ?? "";
    const s = sections.get(section);
    if (s !== undefined && !seenSection.has(section)) {
      seenSection.add(section);
      sameSection.push([s, u]);
      continue;
    }
    other.push(u);
  }
  const byIndex = (a: [number, string], b: [number, string]) => a[0] - b[0];
  return [
    ...exact.sort(byIndex).map(([, u]) => u),
    ...sameSection.sort(byIndex).map(([, u]) => u),
    ...bySection(other, other.length),
  ];
}

/**
 * Take one URL from each section in turn until the result has `count` URLs. A URL for which `accept` gives false
 * does not go into the result. The function removes a section when it has no more URLs, so it reads each URL at most one time.
 */
function roundRobin(urls: readonly string[], count: number, accept?: (url: string) => boolean): string[] {
  if (count <= 0 || urls.length === 0) return [];
  if (urls.length <= count) return accept ? urls.filter(accept) : [...urls];
  return bySection(urls, count, accept);
}

/** The URLs in the order of `roundRobin`, also when all URLs fit. */
function bySection(urls: readonly string[], count: number, accept?: (url: string) => boolean): string[] {
  let groups = groupBySection(urls, 1);
  if (groups.length === 1) groups = groupBySection(urls, 2);
  const picked: string[] = [];
  for (let round = 0; picked.length < count && groups.length > 0; round++) {
    const active: string[][] = [];
    for (const g of groups) {
      if (picked.length >= count) break;
      const u = g[round];
      if (u === undefined) continue;
      if (round + 1 < g.length) active.push(g);
      if (!accept || accept(u)) picked.push(u);
    }
    groups = active;
  }
  return picked;
}

function groupBySection(urls: readonly string[], depth: number): string[][] {
  const groups = new Map<string, string[]>();
  for (const u of urls) {
    const key = sectionOf(u, depth);
    const g = groups.get(key);
    if (g) g.push(u);
    else groups.set(key, [u]);
  }
  return [...groups.values()];
}

// ---------------------------------------------------------------------------------------------------------------
// Sitemaps
// ---------------------------------------------------------------------------------------------------------------

/** The state of one discovery: the budget of fetches and `<loc>` elements, and the files that the tool read. */
interface SitemapState {
  ctx: FetchContext;
  host: string;
  pool: CandidatePool;
  notes: string[];
  read: string[];
  fetches: number;
  locsLeft: number;
  locCapNoted: boolean;
}

async function readSitemaps(
  start: URL,
  ctx: FetchContext,
  declared: readonly string[],
  pool: CandidatePool,
  notes: string[],
): Promise<string[]> {
  const state: SitemapState = { ctx, host: hostKey(start), pool, notes, read: [], fetches: 0, locsLeft: MAX_SCANNED_LOCS, locCapNoted: false };
  const tried = new Set<string>();
  const roots: string[] = [];
  let otherHosts = 0;
  for (const raw of declared) {
    const abs = absolutize(raw, start.origin);
    if (!abs) continue;
    const u = new URL(abs);
    u.hash = "";
    if (hostKey(u) !== state.host) {
      otherHosts++;
      continue;
    }
    if (!roots.includes(u.href)) roots.push(u.href);
  }
  if (otherHosts > 0) {
    notes.push(`The tool skipped ${otherHosts} sitemap${plural(otherHosts)} from robots.txt on other hosts than ${start.host}.`);
  }
  if (roots.length > MAX_ROOT_SITEMAPS) {
    notes.push(`robots.txt declares ${roots.length} sitemaps. The tool read the first ${MAX_ROOT_SITEMAPS}.`);
  }
  // First the top-level sitemaps, then their child sitemaps in turn. Thus a site with one sitemap index
  // for each language gives pages of each language before the fetch limit applies.
  const children: string[][] = [];
  for (const url of roots.slice(0, MAX_ROOT_SITEMAPS)) {
    tried.add(url);
    children.push(await readSitemap(url, state, true));
  }
  await readChildren(children, state);
  if (pool.urls.length === 0) {
    const fallback = `${start.origin}/sitemap.xml`;
    if (!tried.has(fallback)) await readChildren([await readSitemap(fallback, state, true)], state);
  }
  return state.read;
}

/** Read the child sitemaps of the sitemap indexes, one child of each index in turn. */
async function readChildren(lists: string[][], state: SitemapState): Promise<void> {
  const longest = lists.reduce((m, l) => Math.max(m, l.length), 0);
  for (let k = 0; k < longest; k++) {
    for (const list of lists) {
      const child = list[k];
      if (child !== undefined) await readSitemap(child, state, false);
    }
  }
}

/**
 * The parsed robots.txt for discovery. It comes from `opts.robotsTxt` when the caller gives it. When the caller gives
 * only `opts.robotsSitemaps`, the function does not fetch robots.txt and gives null: then no rule applies.
 * Otherwise the function fetches robots.txt.
 */
async function robotsFile(origin: string, ctx: FetchContext, opts: DiscoverPagesOptions): Promise<RobotsFile | null> {
  if (opts.robotsTxt !== undefined) return opts.robotsTxt === null ? null : parseRobotsFile(opts.robotsTxt);
  if (opts.robotsSitemaps !== undefined) return null;
  return fetchRobotsFile(origin, ctx);
}

/** The parsed robots.txt of the origin. The function gives null when robots.txt is missing or a fetch fails. */
async function fetchRobotsFile(origin: string, ctx: FetchContext): Promise<RobotsFile | null> {
  let res;
  try {
    res = await fetchRobotsTxt(origin, ctx);
  } catch {
    return null;
  }
  if (res instanceof AuditError || res.status !== 200 || isHtml(res.contentType, res.body) || looksLikeHtml(res.body)) return null;
  return parseRobotsFile(res.body);
}

/**
 * Read one sitemap file and add its page URLs to the pool. When the file is a sitemap index and `allowIndex`
 * is true, the function gives the first `MAX_CHILD_SITEMAPS` child sitemaps (one level of indexes). The caller reads them.
 */
async function readSitemap(url: string, state: SitemapState, allowIndex: boolean): Promise<string[]> {
  const { notes } = state;
  if (state.locsLeft <= 0 || state.pool.full) return [];
  if (state.fetches >= MAX_SITEMAP_FETCHES) {
    notes.push(`The tool read the maximum of ${MAX_SITEMAP_FETCHES} sitemap files and did not read ${url}.`);
    return [];
  }
  if (new URL(url).pathname.toLowerCase().endsWith(".gz")) {
    notes.push(`The tool does not read compressed sitemaps, so it skipped ${url}.`);
    return [];
  }
  state.fetches++;
  let res;
  try {
    res = await fetchText(url, { ...state.ctx, accept: SITEMAP_ACCEPT, maxBytes: MAX_SITEMAP_BYTES, truncate: true });
  } catch (err) {
    const why = err instanceof AuditError ? err.message : String(err);
    notes.push(`The tool could not fetch the sitemap ${url}: ${why}`);
    return [];
  }
  if (res.status >= 400) {
    notes.push(`The sitemap ${url} returned HTTP ${res.status}.`);
    return [];
  }
  const ct = res.contentType.toLowerCase();
  if (ct.includes("gzip") || res.body.charCodeAt(0) === 0x1f) {
    notes.push(`The tool does not read compressed sitemaps, so it skipped ${url}.`);
    return [];
  }
  if (isHtml(res.contentType, res.body) || looksLikeHtml(res.body)) {
    notes.push(`The sitemap ${url} returned an HTML page, not XML (probably a soft 404). The tool ignored it.`);
    return [];
  }
  const parsed = parseSitemapXml(res.body, state.locsLeft);
  state.locsLeft -= parsed.scanned;
  if (parsed.kind === null) {
    notes.push(`The file ${url} is not a sitemap: it has no <urlset> or <sitemapindex> root element.`);
    return [];
  }
  state.read.push(url);
  if (res.truncated) {
    notes.push(`The sitemap ${url} is larger than ${MAX_SITEMAP_BYTES / (1024 * 1024)} MB. The tool read only the start of it.`);
  }
  if (parsed.capped && !state.locCapNoted) {
    state.locCapNoted = true;
    notes.push(`The sitemaps list more than ${MAX_SCANNED_LOCS} page or sitemap URLs. The tool read the first ${MAX_SCANNED_LOCS}.`);
  }
  if (parsed.kind === "urlset") {
    for (const loc of parsed.locs) state.pool.add(loc, url);
    return [];
  }
  if (!allowIndex) {
    notes.push(`The sitemap index ${url} is in another sitemap index. The tool reads only one level of sitemap indexes.`);
    return [];
  }
  const children: string[] = [];
  let otherHosts = 0;
  for (const loc of parsed.locs) {
    const abs = loc.length <= MAX_URL_LENGTH ? absolutize(loc, url) : null;
    if (!abs) continue;
    const u = new URL(abs);
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    if (hostKey(u) !== state.host) {
      otherHosts++;
      continue;
    }
    u.hash = "";
    if (!children.includes(u.href)) children.push(u.href);
    if (children.length > MAX_CHILD_SITEMAPS) break;
  }
  if (otherHosts > 0) {
    notes.push(`The sitemap index ${url} lists ${otherHosts} sitemap${plural(otherHosts)} on other hosts. The tool skipped them.`);
  }
  if (parsed.locs.length > MAX_CHILD_SITEMAPS && children.length > MAX_CHILD_SITEMAPS) {
    notes.push(`The sitemap index ${url} has ${parsed.locs.length} sitemaps. The tool read the first ${MAX_CHILD_SITEMAPS}.`);
  }
  return children.slice(0, MAX_CHILD_SITEMAPS);
}

/** The root element of a sitemap file. */
export type SitemapKind = "urlset" | "sitemapindex";

export interface SitemapParse {
  /** The root element, or null when the file is not a sitemap. */
  kind: SitemapKind | null;
  /** The text of the `<loc>` elements in `<url>` (urlset) or in `<sitemap>` (sitemapindex), decoded and trimmed. */
  locs: string[];
  /** The number of `<loc>` elements in `<url>` or `<sitemap>` that the scan read. Other `<loc>` elements do not count. */
  scanned: number;
  /** True when the scan stopped at `maxLocs`. */
  capped: boolean;
}

/**
 * Scan a sitemap file (sitemaps.org). The scan finds each tag with `indexOf`. It ignores namespace prefixes, so
 * `<sm:loc>` is a `loc` element. Element names are case-sensitive. A `<loc>` counts only when its parent element is
 * `<url>` (in `<urlset>`) or `<sitemap>` (in `<sitemapindex>`). Thus `<image:loc>` in `<image:image>` does not count.
 * The text of a `<loc>` can contain CDATA sections, the five XML entities and numeric character references.
 * The scan reads each character a fixed number of times, so it is linear.
 */
export function parseSitemapXml(xml: string, maxLocs: number = MAX_SCANNED_LOCS): SitemapParse {
  const out: SitemapParse = { kind: null, locs: [], scanned: 0, capped: false };
  const stack: string[] = [];
  const n = xml.length;
  let i = 0;
  while (i < n) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) break;
    const skipped = skipSpecial(xml, lt);
    if (skipped !== null) {
      if (skipped < 0) break;
      i = skipped;
      continue;
    }
    const closing = xml.charCodeAt(lt + 1) === 47; /* the character "/" */
    const nameStart = closing ? lt + 2 : lt + 1;
    let nameEnd = nameStart;
    while (nameEnd < n && !isXmlNameEnd(xml.charCodeAt(nameEnd))) nameEnd++;
    if (nameEnd === nameStart) {
      i = lt + 1;
      continue;
    }
    const end = xmlTagEnd(xml, nameEnd);
    if (end < 0) break;
    i = end + 1;
    const name = localName(xml.slice(nameStart, nameEnd));
    if (closing) {
      popTo(stack, name);
      continue;
    }
    const selfClosing = xml.charCodeAt(end - 1) === 47;
    if (out.kind === null) {
      if (name !== "urlset" && name !== "sitemapindex") return out;
      out.kind = name;
    }
    if (name === "loc" && !selfClosing) {
      const counted = stack[stack.length - 1] === (out.kind === "urlset" ? "url" : "sitemap");
      if (counted) {
        if (out.scanned >= maxLocs) {
          out.capped = true;
          break;
        }
        out.scanned++;
      }
      // The scan reads the text of each `<loc>` one time, also of a `<loc>` that does not count, so it stays linear.
      const text = readElementText(xml, i);
      if (text === null) break;
      i = text.next;
      if (counted && !text.tooLong) {
        const value = text.value.trim();
        if (value) out.locs.push(value);
      }
      continue;
    }
    if (!selfClosing && stack.length < MAX_XML_DEPTH) stack.push(name);
  }
  return out;
}

/**
 * Skip a comment, a CDATA section, a processing instruction or a declaration at `lt`.
 * Returns the index after it, -1 when it does not end, or null when `lt` starts another markup.
 */
function skipSpecial(xml: string, lt: number): number | null {
  if (xml.startsWith("<!--", lt)) {
    const e = xml.indexOf("-->", lt + 4);
    return e < 0 ? -1 : e + 3;
  }
  if (xml.startsWith("<![CDATA[", lt)) {
    const e = xml.indexOf("]]>", lt + 9);
    return e < 0 ? -1 : e + 3;
  }
  const c = xml.charCodeAt(lt + 1);
  if (c === 33 /* ! */ || c === 63 /* ? */) {
    const e = xml.indexOf(">", lt + 2);
    return e < 0 ? -1 : e + 1;
  }
  return null;
}

/** Remove the elements from the top of the stack down to the element `name`. The stack has at most `MAX_XML_DEPTH` items. */
function popTo(stack: string[], name: string): void {
  const at = stack.lastIndexOf(name);
  if (at >= 0) stack.length = at;
}

/** The name without a namespace prefix: `loc` for `sm:loc`. */
function localName(qname: string): string {
  const colon = qname.lastIndexOf(":");
  return colon < 0 ? qname : qname.slice(colon + 1);
}

/** True for the characters that end an element name: whitespace, "/", ">" and "<". */
function isXmlNameEnd(c: number): boolean {
  return c === 47 || c === 62 || c === 60 || c === 32 || (c >= 9 && c <= 13);
}

/** The index of the ">" that ends a tag, or -1. A ">" in a quoted attribute value does not end the tag. */
function xmlTagEnd(xml: string, from: number): number {
  let i = from;
  while (i < xml.length) {
    const c = xml.charCodeAt(i);
    if (c === 62 /* > */) return i;
    i++;
    if (c === 34 || c === 39) {
      const close = xml.indexOf(c === 34 ? '"' : "'", i);
      if (close < 0) return -1;
      i = close + 1;
    }
  }
  return -1;
}

/**
 * The decoded text of an element from `from` up to its end tag. CDATA sections stay as they are. The function decodes
 * the entities in the other text. It skips comments and the tags of child elements.
 * Returns null when the element does not end. `tooLong` is true when the text has more than `MAX_URL_LENGTH` characters.
 */
function readElementText(xml: string, from: number): { value: string; next: number; tooLong: boolean } | null {
  const parts: string[] = [];
  let length = 0;
  let i = from;
  const push = (s: string) => {
    length += s.length;
    if (length <= MAX_URL_LENGTH) parts.push(s);
  };
  for (;;) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) return null;
    if (lt > i) push(decodeXmlEntities(xml.slice(i, lt)));
    if (xml.startsWith("<![CDATA[", lt)) {
      const e = xml.indexOf("]]>", lt + 9);
      if (e < 0) return null;
      push(xml.slice(lt + 9, e));
      i = e + 3;
      continue;
    }
    const skipped = skipSpecial(xml, lt);
    if (skipped !== null) {
      if (skipped < 0) return null;
      i = skipped;
      continue;
    }
    const end = xmlTagEnd(xml, lt + 1);
    if (end < 0) return null;
    if (xml.charCodeAt(lt + 1) === 47) {
      return { value: parts.join(""), next: end + 1, tooLong: length > MAX_URL_LENGTH };
    }
    i = end + 1;
  }
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * Decode the five XML entities and the numeric character references (`&#38;`, `&#x26;`). An unknown or
 * broken reference stays as it is. The function looks at most `MAX_ENTITY_LENGTH` characters after each `&`, so it is linear.
 */
export function decodeXmlEntities(s: string): string {
  let amp = s.indexOf("&");
  if (amp < 0) return s;
  const parts: string[] = [];
  let kept = 0;
  while (amp >= 0) {
    let semi = -1;
    const limit = Math.min(s.length, amp + 1 + MAX_ENTITY_LENGTH);
    for (let k = amp + 1; k < limit; k++) {
      if (s.charCodeAt(k) === 59 /* ; */) {
        semi = k;
        break;
      }
    }
    const decoded = semi > 0 ? decodeEntity(s.slice(amp + 1, semi)) : null;
    if (decoded !== null) {
      parts.push(s.slice(kept, amp), decoded);
      kept = semi + 1;
    }
    amp = s.indexOf("&", decoded !== null ? semi + 1 : amp + 1);
  }
  parts.push(s.slice(kept));
  return parts.join("");
}

function decodeEntity(name: string): string | null {
  const named = NAMED_ENTITIES[name];
  if (named !== undefined) return named;
  if (name.charCodeAt(0) !== 35 /* # */) return null;
  const hex = name.charCodeAt(1) === 120 || name.charCodeAt(1) === 88; /* x or X */
  const digits = name.slice(hex ? 2 : 1);
  if (!digits || !(hex ? /^[0-9a-f]+$/i : /^[0-9]+$/).test(digits)) return null;
  const code = Number.parseInt(digits, hex ? 16 : 10);
  if (code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return null;
  return String.fromCodePoint(code);
}

// ---------------------------------------------------------------------------------------------------------------
// Links of the start page
// ---------------------------------------------------------------------------------------------------------------

/**
 * Add the `<a href>` URLs of the start page to the pool, in document order. The function reads at most `MAX_LINKS`
 * links and resolves each one against the document base (`<base href>` or the page URL).
 */
export function collectLinks(body: string, pageUrl: string, pool: { add(raw: string, base: string): void }): void {
  const $ = loadHtml(body);
  const base = documentBase($, pageUrl);
  const anchors = elementsNamed($, "a");
  const count = Math.min(anchors.length, MAX_LINKS);
  for (let k = 0; k < count; k++) {
    const href = anchors[k]?.attribs?.["href"];
    if (href !== undefined && href.trim() !== "") pool.add(href, base);
  }
}

/** The page URLs that `collectLinks` finds on a page, after the filters of `discoverPages`. For tests. */
export function linkCandidates(body: string, pageUrl: string): string[] {
  const start = new URL(pageUrl);
  start.hash = "";
  const pool = new CandidatePool(start);
  collectLinks(body, start.href, pool);
  return pool.urls;
}
