/**
 * The contract between page discovery (src/site/discover.ts) and the site audit
 * (src/tools/geo-score-site.ts).
 */

/** Where the page list came from. */
/** `crawl`: the caller gave the list, for example a sample of the pages of a crawl (the EO audit). */
export type PageSource = "sitemap" | "links" | "start" | "crawl";

export interface DiscoverOptions {
  /** The maximum number of page URLs, the start URL included. */
  maxPages: number;
  /** Sitemap URLs from the `Sitemap:` lines of robots.txt, if the caller has them. */
  robotsSitemaps?: string[];
}

export interface DiscoveredPages {
  /**
   * Page URLs to audit. The first one is the start URL (after redirects). All URLs are on the same
   * host as the start URL, are http(s), have no fragment and are unique. At most `maxPages`.
   */
  urls: string[];
  /** The source of the URLs: `sitemap` (a sitemap), `links` (the links of the start page) or `start` (only the start URL). */
  source: PageSource;
  /** The sitemap files that the tool read, in order. */
  sitemaps: string[];
  /** True when the sitemap or the links gave more URLs than `maxPages`. */
  truncated: boolean;
  /** Short notes for the report, for example "The sitemap index has 40 sitemaps; the tool read the first 5." */
  notes: string[];
  /**
   * The number of locales in the candidate URLs, by the first path segment (for example `/en/` or `/de-de/`).
   * The URLs without a locale segment count as one locale. 0 when no URL has a locale segment.
   */
  locales?: number;
}

/** The default number of pages of one site audit. There is no maximum; see LARGE_CRAWL_PAGES for the confirmation. */
export const DEFAULT_SITE_PAGES = 10;
