/** A small crawl report for the export and HTML tests, with hostile values. */
import type { CrawlReport } from "../src/crawl/run.js";
import type { CrawlIssue, CrawlRecord } from "../src/crawl/types.js";

export function record(over: Partial<CrawlRecord> = {}): CrawlRecord {
  return {
    url: "https://example.com/",
    finalUrl: "https://example.com/",
    status: 200,
    error: null,
    contentType: "text/html",
    bytes: 1200,
    responseMs: 120,
    redirectChain: [],
    internal: true,
    depth: 0,
    source: "start",
    inSitemap: true,
    blockedByRobots: false,
    indexable: true,
    indexabilityReason: null,
    metaRobots: [],
    xRobotsTag: null,
    canonical: "https://example.com/",
    canonicalStatus: "self",
    title: "Home",
    titleCount: 1,
    titleLength: 4,
    titlePixels: 40,
    description: "A description",
    descriptionCount: 1,
    descriptionLength: 13,
    h1: ["Home"],
    h2Count: 2,
    headingOrderOk: true,
    wordCount: 320,
    contentHash: null,
    simhash: null,
    lang: "en",
    hreflang: [],
    images: { total: 0, missingAlt: 0, missingDimensions: 0 },
    outlinks: [],
    inlinks: 5,
    uniqueInlinks: 4,
    security: { https: true, hsts: false, mixedContent: 0, headers: { csp: false, xFrameOptions: false, xContentTypeOptions: false, referrerPolicy: false } },
    pagination: { next: null, prev: null },
    structuredDataTypes: [],
    ogTitle: null,
    ogImage: null,
    lastModified: null,
    ...over,
  };
}

export const HOSTILE_TITLE = `<script>alert(1)</script> "quoted" & <img src=x onerror=alert(2)>`;
export const HOSTILE_URL = `https://example.com/a?x="><script>alert(3)</script>&y=1`;

export function issue(over: Partial<CrawlIssue> = {}): CrawlIssue {
  return { id: "titles.missing", area: "Page titles", severity: "error", title: "Missing title", description: "The page has no title.", fix: "Add a title.", urls: [], count: 0, ...over };
}

export function fixtureReport(): CrawlReport {
  const records = [
    record(),
    record({ url: "https://example.com/about", finalUrl: "https://example.com/about", depth: 1, title: HOSTILE_TITLE, wordCount: 90, inlinks: 2, responseMs: 900 }),
    record({ url: HOSTILE_URL, finalUrl: HOSTILE_URL, depth: 2, title: '=HYPERLINK("http://evil")', inlinks: 1, responseMs: 40 }),
    record({ url: "https://example.com/gone", finalUrl: "https://example.com/gone", status: 404, indexable: false, indexabilityReason: "non-200", depth: 1, title: null, wordCount: 0, inlinks: 3, responseMs: 80 }),
    record({ url: "https://example.com/old", finalUrl: "https://example.com/", status: 301, indexable: false, indexabilityReason: "redirect", depth: 1, title: null, wordCount: 0, inlinks: 1, responseMs: 30 }),
    record({ url: "javascript:alert(4)", finalUrl: "javascript:alert(4)", status: null, error: "timeout", indexable: false, indexabilityReason: "error", depth: 3, title: null, wordCount: 0, inlinks: 0, responseMs: null }),
  ];
  const issues: CrawlIssue[] = [
    issue({ id: "response.4xx", area: "Response codes", title: "Client error (4xx)", urls: ["https://example.com/gone"], count: 1 }),
    issue({ id: "titles.missing", area: "Page titles", title: "Missing title", urls: ["https://example.com/gone", "javascript:alert(4)", HOSTILE_URL], count: 3 }),
    issue({ id: "titles.long", area: "Page titles", severity: "warning", title: "Title too long <b>x</b>", urls: [HOSTILE_URL], count: 205 }),
    issue({ id: "response.slow", area: "Response codes", severity: "notice", title: "Slow response", urls: ["https://example.com/about"], count: 1 }),
    issue({ id: "site.none", area: "Sitemaps", severity: "notice", title: "Site-wide note", urls: [], count: 0 }),
  ];
  return {
    startUrl: "https://example.com/",
    siteHost: "example.com",
    pagesCrawled: records.length,
    urlsDiscovered: 9,
    truncated: false,
    stoppedReason: null,
    records,
    issues,
    summary: { byStatus: { "200": 3, "301": 1, "404": 1 }, indexable: 3, nonIndexable: 3, avgResponseMs: 234, maxDepth: 3, health: 72 },
    startedAt: "2026-11-29T10:00:00.000Z",
    durationMs: 1500,
    sitemaps: [],
    robotsApplied: true,
    skipped: { urlTooLong: 0, tooDeep: 0, queryVariants: 0, repeatedSegments: 0, nonHtmlExtension: 0, external: 0, discoveryLimit: 0, denied: 0 },
  } as CrawlReport;
}
