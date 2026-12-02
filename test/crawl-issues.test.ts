import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { crawlHealth } from "../src/crawl/health.js";
import { hammingHex, nearDuplicateUrls } from "../src/crawl/issues/content.js";
import { buildIssues } from "../src/crawl/issues/index.js";
import type { CrawlIssue, CrawlRecord } from "../src/crawl/types.js";

const SITE = "https://example.com";
const ctx = { startUrl: `${SITE}/`, includeExternal: false };

function digest(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

/** A healthy, indexable page. The rules report nothing for it. Each test changes one field. */
function rec(path: string, over: Partial<CrawlRecord> = {}): CrawlRecord {
  const url = over.url ?? `${SITE}${path}`;
  const slug = path.replace(/\W+/g, " ").trim() || "home";
  return {
    url, finalUrl: url, status: 200, error: null, contentType: "text/html; charset=utf-8", bytes: 20000, responseMs: 200,
    redirectChain: [], internal: true, depth: 1, source: "link", inSitemap: true,
    blockedByRobots: false, indexable: true, indexabilityReason: null, metaRobots: [], xRobotsTag: null,
    canonical: url, canonicalStatus: "self",
    title: `Guide to ${slug} for the whole team`, titleCount: 1, titleLength: 40, titlePixels: 380,
    description: `A complete description of ${slug} that tells a visitor what the page offers and why it helps.`, descriptionCount: 1, descriptionLength: 95,
    h1: [`Heading about ${slug}`], h2Count: 2, headingOrderOk: true,
    wordCount: 400, contentHash: digest(url), simhash: digest(`s${url}`).slice(0, 16),
    lang: "en", hreflang: [],
    images: { total: 2, missingAlt: 0, missingDimensions: 0 },
    outlinks: [{ url: `${SITE}/other`, anchor: "pricing details", nofollow: false, internal: true, nav: false }],
    inlinks: 3, uniqueInlinks: 3,
    security: { https: true, hsts: true, mixedContent: 0, headers: { csp: true, xFrameOptions: true, xContentTypeOptions: true, referrerPolicy: true } },
    pagination: { next: null, prev: null },
    structuredDataTypes: ["Article"], ogTitle: null, ogImage: null, lastModified: null,
    ...over,
  };
}

const ids = (issues: CrawlIssue[]): string[] => issues.map((i) => i.id);
const get = (records: CrawlRecord[], id: string, options = ctx): CrawlIssue | undefined => buildIssues(records, options).find((i) => i.id === id);

const A = rec("/a");
const B = rec("/b");
const link = (anchor: string, over: Partial<CrawlRecord["outlinks"][number]> = {}) => ({ url: `${SITE}/x`, anchor, nofollow: false, internal: true, nav: false, ...over });
const redirect = (path: string, hops = 1): CrawlRecord =>
  rec(path, { status: 200, finalUrl: `${SITE}/final`, redirectChain: Array.from({ length: hops }, (_, i) => ({ url: `${SITE}${path}${i ? `-${i}` : ""}`, status: 301 })) });

interface Case { id: string; bad: CrawlRecord[]; good: CrawlRecord[]; options?: typeof ctx }

const cases: Case[] = [
  // response
  { id: "response.4xx", bad: [rec("/gone", { status: 404 })], good: [rec("/gone", { status: 200 })] },
  { id: "response.5xx", bad: [rec("/down", { status: 503 })], good: [rec("/down", { status: 404 })] },
  { id: "response.timeout_or_error", bad: [rec("/slow", { status: null, error: "TIMEOUT" })], good: [rec("/slow", { status: null, error: "Too many redirects (loop)" })] },
  { id: "response.redirect_internal", bad: [rec("/old", { status: 301, finalUrl: `${SITE}/new` })], good: [rec("/old")] },
  { id: "response.redirect_chain", bad: [redirect("/old", 2)], good: [redirect("/old", 1)] },
  { id: "response.redirect_loop", bad: [rec("/loop", { status: null, error: "Redirect loop" })], good: [rec("/loop", { status: null, error: "TIMEOUT" })] },
  {
    id: "response.external_broken",
    bad: [rec("/ext", { url: "https://other.test/ext", internal: false, status: 404 })],
    good: [rec("/ext", { url: "https://other.test/ext", internal: false, status: 200 })],
    options: { ...ctx, includeExternal: true },
  },
  { id: "response.slow", bad: [rec("/s", { responseMs: 1500 })], good: [rec("/s", { responseMs: 1000 })] },
  { id: "response.large_html", bad: [rec("/big", { bytes: 2_000_000 })], good: [rec("/big", { bytes: 1_000_000 })] },
  // url
  { id: "url.uppercase", bad: [rec("/About")], good: [rec("/about")] },
  { id: "url.underscores", bad: [rec("/my_page")], good: [rec("/my-page")] },
  { id: "url.parameters", bad: [rec("/p?id=3")], good: [rec("/p")] },
  { id: "url.too_long", bad: [rec(`/${"a".repeat(120)}`)], good: [rec(`/${"a".repeat(90)}`)] },
  { id: "url.non_ascii", bad: [rec("/café")], good: [rec("/cafe")] },
  { id: "url.multiple_slashes", bad: [rec("/a//b")], good: [rec("/a/b")] },
  { id: "url.trailing_slash_duplicate", bad: [rec("/docs"), rec("/docs/")], good: [rec("/docs/"), rec("/guide")] },
  // titles
  { id: "title.missing", bad: [rec("/t", { title: null, titleCount: 0, titleLength: 0 })], good: [rec("/t")] },
  { id: "title.duplicate", bad: [rec("/a", { title: "Same title for two pages here" }), rec("/b", { title: "same title for two pages here" })], good: [A, B] },
  { id: "title.too_long", bad: [rec("/t", { titlePixels: 700 })], good: [rec("/t", { titlePixels: 580 })] },
  { id: "title.too_short", bad: [rec("/t", { title: "Short", titleLength: 5 })], good: [rec("/t", { titleLength: 30 })] },
  { id: "title.multiple", bad: [rec("/t", { titleCount: 2 })], good: [rec("/t", { titleCount: 1 })] },
  { id: "title.same_as_h1", bad: [rec("/t", { title: "Same words here for both", h1: ["same words here for both"] })], good: [rec("/t")] },
  { id: "title.repeated_segment", bad: [rec("/t", { title: "Rules | Supremacy - Supremacy" })], good: [rec("/t", { title: "Rules | Supremacy" })] },
  // descriptions
  { id: "description.missing", bad: [rec("/d", { description: null, descriptionLength: 0 })], good: [rec("/d")] },
  { id: "description.duplicate", bad: [rec("/a", { description: "The same description for two pages" }), rec("/b", { description: "The same description for two pages" })], good: [A, B] },
  { id: "description.too_long", bad: [rec("/d", { descriptionLength: 161 })], good: [rec("/d", { descriptionLength: 160 })] },
  { id: "description.too_short", bad: [rec("/d", { descriptionLength: 69 })], good: [rec("/d", { descriptionLength: 70 })] },
  { id: "description.multiple", bad: [rec("/d", { descriptionCount: 2 })], good: [rec("/d")] },
  // headings
  { id: "h1.missing", bad: [rec("/h", { h1: [] })], good: [rec("/h")] },
  { id: "h1.multiple", bad: [rec("/h", { h1: ["One", "Two"] })], good: [rec("/h", { h1: ["One"] })] },
  { id: "h1.duplicate", bad: [rec("/a", { h1: ["Shared"] }), rec("/b", { h1: ["shared"] })], good: [A, B] },
  { id: "h2.missing", bad: [rec("/h", { h2Count: 0 })], good: [rec("/h", { h2Count: 1 })] },
  { id: "headings.non_sequential", bad: [rec("/h", { headingOrderOk: false })], good: [rec("/h")] },
  // content
  { id: "content.low_word_count", bad: [rec("/c", { wordCount: 120 })], good: [rec("/c", { wordCount: 200 })] },
  { id: "content.exact_duplicate", bad: [rec("/a", { contentHash: "h1" }), rec("/b", { contentHash: "h1" })], good: [A, B] },
  { id: "content.near_duplicate", bad: [rec("/a", { simhash: "ffff0000ffff0000" }), rec("/b", { simhash: "ffff0000ffff0007" })], good: [rec("/a", { simhash: "ffff0000ffff0000" }), rec("/b", { simhash: "ffff0000ffff000f" })] },
  // canonicals
  { id: "canonical.missing", bad: [rec("/k", { canonical: null, canonicalStatus: "missing" })], good: [rec("/k")] },
  {
    id: "canonical.to_non_200",
    bad: [rec("/k", { canonical: `${SITE}/dead`, canonicalStatus: "other", indexable: false }), rec("/dead", { status: 404 })],
    good: [rec("/k", { canonical: `${SITE}/live`, canonicalStatus: "other", indexable: false }), rec("/live")],
  },
  {
    id: "canonical.to_redirect",
    bad: [rec("/k", { canonical: `${SITE}/old`, canonicalStatus: "other", indexable: false }), rec("/old", { status: 301, finalUrl: `${SITE}/new` })],
    good: [rec("/k", { canonical: `${SITE}/new`, canonicalStatus: "other", indexable: false }), rec("/new")],
  },
  {
    id: "canonical.to_noindex",
    bad: [rec("/k", { canonical: `${SITE}/hidden`, canonicalStatus: "other", indexable: false }), rec("/hidden", { metaRobots: ["noindex"], indexable: false })],
    good: [rec("/k", { canonical: `${SITE}/shown`, canonicalStatus: "other", indexable: false }), rec("/shown")],
  },
  {
    id: "canonical.chain",
    bad: [
      rec("/k", { canonical: `${SITE}/m`, canonicalStatus: "other", indexable: false }),
      rec("/m", { canonical: `${SITE}/end`, canonicalStatus: "other", indexable: false }),
      rec("/end"),
    ],
    good: [rec("/k", { canonical: `${SITE}/end`, canonicalStatus: "other", indexable: false }), rec("/end")],
  },
  // directives
  { id: "directive.noindex", bad: [rec("/n", { xRobotsTag: "noindex", indexable: false })], good: [rec("/n")] },
  { id: "directive.nofollow", bad: [rec("/n", { metaRobots: ["index", "nofollow"] })], good: [rec("/n", { metaRobots: ["index"] })] },
  { id: "directive.blocked_by_robots", bad: [rec("/n", { blockedByRobots: true, status: null, inlinks: 2 })], good: [rec("/n", { blockedByRobots: true, status: null, inlinks: 0, uniqueInlinks: 0 })] },
  { id: "directive.noindex_in_sitemap", bad: [rec("/n", { metaRobots: ["noindex"], indexable: false, inSitemap: true })], good: [rec("/n", { metaRobots: ["noindex"], indexable: false, inSitemap: false })] },
  // links
  { id: "links.orphan", bad: [rec("/o", { inlinks: 0, uniqueInlinks: 0, source: "sitemap" })], good: [rec("/o", { inlinks: 1, uniqueInlinks: 1 })] },
  { id: "links.not_in_sitemap", bad: [rec("/o", { inSitemap: false }), rec("/p")], good: [rec("/o"), rec("/p")] },
  { id: "links.deep", bad: [rec("/o", { depth: 4 })], good: [rec("/o", { depth: 3 })] },
  { id: "links.nofollow_internal", bad: [rec("/o", { outlinks: [link("pricing", { nofollow: true })] })], good: [rec("/o", { outlinks: [link("pricing", { nofollow: true, internal: false })] })] },
  { id: "links.no_outlinks", bad: [rec("/o", { outlinks: [] })], good: [rec("/o")] },
  { id: "links.generic_anchor", bad: [rec("/o", { outlinks: [link("Read more.")] })], good: [rec("/o", { outlinks: [link("Read the pricing guide")] })] },
  { id: "links.high_outlinks", bad: [rec("/o", { outlinks: Array.from({ length: 301 }, (_, i) => link(`link ${i}`)) })], good: [rec("/o", { outlinks: Array.from({ length: 300 }, (_, i) => link(`link ${i}`)) })] },
  // images
  { id: "images.missing_alt", bad: [rec("/i", { images: { total: 3, missingAlt: 1, missingDimensions: 0 } })], good: [rec("/i")] },
  { id: "images.missing_dimensions", bad: [rec("/i", { images: { total: 3, missingAlt: 0, missingDimensions: 2 } })], good: [rec("/i")] },
  // hreflang
  { id: "hreflang.invalid_code", bad: [rec("/h", { hreflang: [{ code: "en_GB", url: `${SITE}/h` }] })], good: [rec("/h", { hreflang: [{ code: "en-GB", url: `${SITE}/h` }] })] },
  {
    id: "hreflang.missing_return",
    bad: [
      rec("/en", { hreflang: [{ code: "en", url: `${SITE}/en` }, { code: "de", url: `${SITE}/de` }] }),
      rec("/de", { hreflang: [{ code: "de", url: `${SITE}/de` }] }),
    ],
    good: [
      rec("/en", { hreflang: [{ code: "en", url: `${SITE}/en` }, { code: "de", url: `${SITE}/de` }] }),
      rec("/de", { hreflang: [{ code: "de", url: `${SITE}/de` }, { code: "en", url: `${SITE}/en` }] }),
    ],
  },
  {
    id: "hreflang.to_non_200",
    bad: [rec("/en", { hreflang: [{ code: "en", url: `${SITE}/en` }, { code: "de", url: `${SITE}/de` }] }), rec("/de", { status: 404 })],
    good: [rec("/en", { hreflang: [{ code: "en", url: `${SITE}/en` }, { code: "de", url: `${SITE}/de` }] }), rec("/de")],
  },
  {
    id: "hreflang.missing_self",
    bad: [rec("/en", { hreflang: [{ code: "de", url: `${SITE}/de` }] })],
    good: [rec("/en", { hreflang: [{ code: "en", url: `${SITE}/en/` }] })],
  },
  // security
  {
    id: "security.http_pages",
    bad: [rec("/s", { url: "http://example.com/s", security: { ...A.security, https: false } })],
    good: [rec("/s")],
  },
  { id: "security.mixed_content", bad: [rec("/s", { security: { ...A.security, mixedContent: 2 } })], good: [rec("/s")] },
  { id: "security.no_hsts", bad: [rec("/s", { security: { ...A.security, hsts: false } })], good: [rec("/s")] },
  { id: "security.missing_headers", bad: [rec("/s", { security: { ...A.security, headers: { ...A.security.headers, csp: false } } })], good: [rec("/s")] },
  // sitemap
  { id: "sitemap.non_200", bad: [rec("/m", { status: 404 })], good: [rec("/m", { status: 404, inSitemap: false })] },
  { id: "sitemap.non_indexable", bad: [rec("/m", { indexable: false, indexabilityReason: "noindex" })], good: [rec("/m")] },
  { id: "sitemap.redirect", bad: [rec("/m", { status: 301, finalUrl: `${SITE}/n` })], good: [rec("/m")] },
  // pagination
  {
    id: "pagination.broken_next_prev",
    bad: [rec("/p1", { pagination: { next: `${SITE}/p2`, prev: null } }), rec("/p2", { status: 404 })],
    good: [rec("/p1", { pagination: { next: `${SITE}/p2`, prev: null } }), rec("/p2")],
  },
  // structured data
  { id: "schema.missing_on_indexable", bad: [rec("/j", { structuredDataTypes: [] })], good: [rec("/j")] },
];

describe("buildIssues rules", () => {
  it("reports nothing for a healthy page", () => {
    expect(buildIssues([A, B], ctx)).toEqual([]);
  });

  it.each(cases)("reports $id for a matching record", ({ id, bad, options }) => {
    const issue = get(bad, id, options);
    expect(issue).toBeDefined();
    expect(issue!.count).toBeGreaterThan(0);
    expect(issue!.urls.length).toBeGreaterThan(0);
  });

  it.each(cases)("does not report $id for a record that follows the rule", ({ id, good, options }) => {
    expect(ids(buildIssues(good, options ?? ctx))).not.toContain(id);
  });

  it("covers every rule id that the records can support", () => {
    expect(new Set(cases.map((c) => c.id)).size).toBe(67);
  });
});

describe("buildIssues details", () => {
  it("lists the right URLs and area", () => {
    const issue = get([rec("/a", { title: "Same title for two pages here" }), rec("/b", { title: "Same title for two pages here" }), rec("/c")], "title.duplicate");
    expect(issue?.urls).toEqual([`${SITE}/a`, `${SITE}/b`]);
    expect(issue?.area).toBe("titles");
    expect(issue?.severity).toBe("warning");
  });

  it("does not report response.external_broken when includeExternal is off", () => {
    const external = rec("/ext", { url: "https://other.test/ext", internal: false, status: 404 });
    expect(ids(buildIssues([external], ctx))).not.toContain("response.external_broken");
  });

  it("ignores external records in the page rules", () => {
    const external = rec("/x", { url: "https://other.test/x", internal: false, title: null, titleCount: 0 });
    expect(ids(buildIssues([A, external], ctx))).not.toContain("title.missing");
  });

  it("does not report links.not_in_sitemap when the crawl found no sitemap", () => {
    expect(ids(buildIssues([rec("/a", { inSitemap: false })], ctx))).not.toContain("links.not_in_sitemap");
  });

  it("does not report a canonicalised page as missing a title", () => {
    expect(ids(buildIssues([rec("/a", { title: null, indexable: false })], ctx))).not.toContain("title.missing");
  });

  it("sorts errors, then warnings, then notices, and then by count", () => {
    const records = [
      rec("/a", { status: 404 }),
      rec("/b", { wordCount: 50 }),
      rec("/c", { wordCount: 50, h2Count: 0 }),
      rec("/d", { h2Count: 0 }),
      rec("/e", { h2Count: 0 }),
    ];
    const issues = buildIssues(records, ctx);
    const rank = { error: 0, warning: 1, notice: 2 };
    for (let i = 1; i < issues.length; i++) {
      const [p, q] = [issues[i - 1]!, issues[i]!];
      expect(rank[p.severity]).toBeLessThanOrEqual(rank[q.severity]);
      if (p.severity === q.severity) expect(p.count).toBeGreaterThanOrEqual(q.count);
    }
    expect(issues[0]?.severity).toBe("error");
  });

  it("caps the URL list at 200 and keeps the full count", () => {
    const records = Array.from({ length: 250 }, (_, i) => rec(`/p${i}`, { responseMs: 2000 }));
    const issue = get(records, "response.slow");
    expect(issue?.urls).toHaveLength(200);
    expect(issue?.count).toBe(250);
  });

  it("reports a redirect loop from the redirect chain", () => {
    const loop = rec("/a", { status: null, error: "x", finalUrl: `${SITE}/a`, redirectChain: [{ url: `${SITE}/a`, status: 301 }, { url: `${SITE}/b`, status: 301 }, { url: `${SITE}/a`, status: 301 }] });
    expect(ids(buildIssues([loop], ctx))).toContain("response.redirect_loop");
  });

  it("writes a fix and a description for each issue", () => {
    for (const c of cases) {
      const issue = get(c.bad, c.id, c.options);
      expect(issue?.fix.length).toBeGreaterThan(10);
      expect(issue?.description.length).toBeGreaterThan(10);
    }
  });
});

describe("near-duplicate search", () => {
  it("measures the Hamming distance of hex strings", () => {
    expect(hammingHex("0000", "0000")).toBe(0);
    expect(hammingHex("000f", "0000")).toBe(4);
    expect(hammingHex("0001", "0003")).toBe(1);
    expect(hammingHex("00", "0000")).toBe(Infinity);
  });

  it("finds a pair that differs in 2 bits of the last band", () => {
    const urls = nearDuplicateUrls([rec("/a", { simhash: "aaaabbbbccccdddd" }), rec("/b", { simhash: "aaaabbbbccccddd7" }), rec("/c")]);
    expect(urls).toEqual([`${SITE}/a`, `${SITE}/b`]);
  });

  it("finds a pair with 3 differing bits in 3 different bands", () => {
    const urls = nearDuplicateUrls([rec("/a", { simhash: "0000000000000000" }), rec("/b", { simhash: "0001000100010000" })]);
    expect(urls).toHaveLength(2);
  });

  it("skips a pair with the same content hash, because the exact rule covers it", () => {
    const urls = nearDuplicateUrls([rec("/a", { simhash: "aaaabbbbccccdddd", contentHash: "x" }), rec("/b", { simhash: "aaaabbbbccccdddd", contentHash: "x" })]);
    expect(urls).toEqual([]);
  });

  it("skips pages with few words", () => {
    const urls = nearDuplicateUrls([rec("/a", { simhash: "aaaabbbbccccdddd", wordCount: 10 }), rec("/b", { simhash: "aaaabbbbccccdddd", wordCount: 10 })]);
    expect(urls).toEqual([]);
  });

  it("stays fast for 10000 pages", () => {
    const pages = Array.from({ length: 10000 }, (_, i) => rec(`/p${i}`));
    const start = Date.now();
    nearDuplicateUrls(pages);
    expect(Date.now() - start).toBeLessThan(5000);
  });
});

describe("crawlHealth", () => {
  it("gives 100 for a crawl without issues", () => {
    expect(crawlHealth([A, B], [])).toBe(100);
  });

  it("gives 100 for a crawl without internal records", () => {
    expect(crawlHealth([], [])).toBe(100);
  });

  it("counts an error with weight 3 and a warning with weight 1", () => {
    const records = [rec("/a"), rec("/b"), rec("/c"), rec("/d")];
    const error = buildIssues([rec("/a", { status: 404 }), rec("/b"), rec("/c"), rec("/d")], ctx);
    expect(crawlHealth(records, error)).toBe(75);
    const warning = buildIssues([rec("/a", { wordCount: 50 }), rec("/b"), rec("/c"), rec("/d")], ctx);
    expect(crawlHealth(records, warning)).toBe(92);
  });

  it("does not count notices", () => {
    const records = [rec("/a", { h2Count: 0 })];
    expect(crawlHealth(records, buildIssues(records, ctx))).toBe(100);
  });

  it("counts a URL once, with its worst issue", () => {
    const records = [rec("/a", { status: 404, title: null, titleCount: 0 }), rec("/b")];
    const issues: CrawlIssue[] = buildIssues(records, ctx);
    expect(crawlHealth(records, issues)).toBe(50);
  });

  it("gives 0 when every URL has an error", () => {
    const records = [rec("/a", { status: 500 }), rec("/b", { status: 500 })];
    expect(crawlHealth(records, buildIssues(records, ctx))).toBe(0);
  });

  it("counts the URLs that an issue does not list", () => {
    const records = Array.from({ length: 300 }, (_, i) => rec(`/p${i}`, { status: 404 }));
    expect(crawlHealth(records, buildIssues(records, ctx))).toBe(0);
  });
});

describe("buildIssues false positives", () => {
  it("does not read a directive with a value as noindex or nofollow", () => {
    const r = rec("/v", { metaRobots: ["max-image-preview:none", "max-snippet:-1"], xRobotsTag: "max-video-preview: none" });
    expect(get([r], "directive.noindex")).toBeUndefined();
    expect(get([r], "directive.nofollow")).toBeUndefined();
  });

  it("reads a noindex for Googlebot in X-Robots-Tag, but not for another crawler", () => {
    expect(get([rec("/g", { xRobotsTag: "googlebot: noindex, nofollow", indexable: false })], "directive.noindex")?.count).toBe(1);
    expect(get([rec("/o", { xRobotsTag: "otherbot: noindex" })], "directive.noindex")).toBeUndefined();
  });

  it("does not report a sitemap URL as an orphan when a link reaches it through a redirect", () => {
    const old = rec("/old", { status: 301, finalUrl: `${SITE}/new`, redirectChain: [{ url: `${SITE}/old`, status: 301 }], inSitemap: false });
    const target = rec("/new", { source: "link", inlinks: 0, uniqueInlinks: 0, inSitemap: true });
    expect(get([old, target], "links.orphan")).toBeUndefined();
  });

  it("does not report the start URL or a sitemap-only URL as an internal link to a redirect", () => {
    const start = rec("/", { source: "start", status: 301, finalUrl: `${SITE}/en/`, redirectChain: [{ url: `${SITE}/`, status: 301 }], inlinks: 0, inSitemap: false });
    const listed = rec("/listed", { source: "sitemap", status: 301, finalUrl: `${SITE}/x`, redirectChain: [{ url: `${SITE}/listed`, status: 301 }], inlinks: 0 });
    expect(get([start, listed], "response.redirect_internal")).toBeUndefined();
    expect(get([start, listed], "sitemap.redirect")?.urls).toEqual([`${SITE}/listed`]);
  });

  it("does not report URL format issues for a redirect or a URL that robots.txt blocks", () => {
    const upper = rec("/About", { status: 301, finalUrl: `${SITE}/about`, redirectChain: [{ url: `${SITE}/About`, status: 301 }] });
    const blocked = rec("/Private_Page?id=1", { status: null, blockedByRobots: true, indexable: false, inlinks: 0 });
    const found = ids(buildIssues([upper, blocked], ctx));
    expect(found).not.toContain("url.uppercase");
    expect(found).not.toContain("url.underscores");
    expect(found).not.toContain("url.parameters");
  });
});
