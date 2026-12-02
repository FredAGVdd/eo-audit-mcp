/**
 * The fixes of the site plan: the variants of a message, the fixes on one page, the site gain and the example patch.
 * The tests also examine the GEO average without low-confidence pages.
 */
import { describe, expect, it } from "vitest";
import {
  aggregateFixes,
  messageSignature,
  pageFixes,
  recurringFixes,
  renderSiteMarkdown,
  siteAverages,
  type GeoScoreSiteReport,
  type SitePage,
} from "../src/tools/geo-score-site.js";
import type { Patch } from "../src/patches/types.js";

const page = (url: string): SitePage => ({
  url,
  pageType: "other",
  geo: 50,
  seo: 50,
  score: 50,
  grade: "D",
  geoConfidence: "normal",
  topFixes: [],
  error: null,
});
const patch = (content: string): Patch => ({ kind: "json-ld", apply: "Add this script to the <head> of the page.", content, placeholders: [] });
const fail = (id: string, gain: number, message: string, p?: Patch) => ({
  id,
  category: "geo" as const,
  gain,
  message,
  fix: `Repair ${id}.`,
  ...(p ? { patch: p } : {}),
});

describe("messageSignature", () => {
  it("replaces numbers, quoted values and URLs", () => {
    expect(messageSignature("The main content has 120 words.")).toBe(messageSignature("The main content has 8 words."));
    expect(messageSignature('The title "Home" has 4 characters.')).toBe(messageSignature('The title "About us" has 8 characters.'));
    expect(messageSignature("The image https://a.test/x.png has no alt text.")).toBe("The image <url> has no alt text.");
  });

  it("keeps different words as different signatures", () => {
    expect(messageSignature("The thread has no byline.")).not.toBe(messageSignature("The article has no byline."));
  });
});

describe("aggregateFixes", () => {
  const results = [
    {
      page: page("https://x.test/1"),
      failed: [fail("content.length", 4, "The main content has 120 words."), fail("content.byline", 2, "The article has no byline.")],
    },
    {
      page: page("https://x.test/2"),
      failed: [fail("content.length", 2, "The main content has 80 words."), fail("content.byline", 2, "The thread has no byline.", patch('{"b":2}'))],
    },
    {
      page: page("https://x.test/3"),
      failed: [fail("content.length", 3, "The main content has 95 words."), fail("schema.org", 6, "The page has no Organization.", patch('{"a":1}'))],
    },
    { page: page("https://x.test/4"), failed: [fail("content.byline", 2, "The article has no byline.")] },
  ];

  it("groups the messages of a check into variants, largest first", () => {
    const length = aggregateFixes(results, 4).find((f) => f.id === "content.length");
    expect(length?.variants).toEqual([
      {
        message: "The main content has 120 words.",
        fix: "Repair content.length.",
        pages: 3,
        examples: ["https://x.test/1", "https://x.test/2", "https://x.test/3"],
      },
    ]);
    const byline = aggregateFixes(results, 4).find((f) => f.id === "content.byline");
    expect(byline?.variants?.map((v) => [v.message, v.pages])).toEqual([
      ["The article has no byline.", 2],
      ["The thread has no byline.", 1],
    ]);
    expect(byline?.message).toBe("The article has no byline.");
  });

  it("gives the site gain as the average gain times the share", () => {
    const length = aggregateFixes(results, 4).find((f) => f.id === "content.length");
    expect(length).toMatchObject({ pages: 3, share: 0.75, averageGain: 3, siteGain: 2.3 });
  });

  it("takes the patch from the first affected page with a patch", () => {
    const byline = aggregateFixes(results, 4).find((f) => f.id === "content.byline");
    expect(byline?.patch?.content).toBe('{"b":2}');
    expect(byline?.patchFrom).toBe("https://x.test/2");
    expect(aggregateFixes(results, 4).find((f) => f.id === "content.length")?.patch).toBeUndefined();
  });

  it("puts a check that fails on one page in pageFixes, not in recurringFixes", () => {
    expect(recurringFixes(results, 4).map((f) => f.id)).toEqual(["content.length", "content.byline"]);
    const single = pageFixes(results, 4);
    expect(single).toHaveLength(1);
    expect(single[0]).toMatchObject({ id: "schema.org", pages: 1, averageGain: 6, siteGain: 1.5, patchFrom: "https://x.test/3" });
  });
});

describe("siteAverages", () => {
  const p = (geo: number, seo: number, low = false) => ({ geo, seo, geoConfidence: low ? ("low" as const) : ("normal" as const) });

  it("leaves out the low-confidence pages from the GEO average when one or more pages have a normal confidence", () => {
    const a = siteAverages([p(60, 80), p(40, 60), p(100, 70, true)]);
    expect(a).toMatchObject({ geo: 50, seo: 70, overall: 60, geoAllPages: 67, geoBasis: "normal-confidence", lowConfidencePages: 1 });
  });

  it("uses all pages when all pages have a low confidence", () => {
    expect(siteAverages([p(100, 80, true), p(80, 60, true)])).toMatchObject({ geo: 90, geoAllPages: 90, geoBasis: "all", overall: 80 });
  });

  it("gives null averages without scored pages", () => {
    expect(siteAverages([])).toMatchObject({ geo: null, seo: null, overall: null, geoAllPages: null });
  });
});

describe("renderSiteMarkdown: site plan", () => {
  const report = (): GeoScoreSiteReport => ({
    site: { origin: "https://x.test", startUrl: "https://x.test/", pagesAudited: 4, pagesFailed: 0, source: "sitemap", sitemaps: [], truncated: false, notes: [] },
    averages: { geo: 50, seo: 70, overall: 60, lowConfidencePages: 1, grades: { A: 0, B: 0, C: 4, D: 0, F: 0 }, geoAllPages: 55, geoBasis: "normal-confidence" },
    siteFixes: [],
    recurringFixes: [
      {
        id: "content.byline",
        category: "geo",
        pages: 3,
        share: 0.75,
        averageGain: 2,
        siteGain: 1.5,
        message: "The article has no byline.",
        fix: "Add a byline.",
        examples: [],
        variants: [
          { message: "The article has no byline.", fix: "Add a byline.", pages: 2, examples: ["https://x.test/1"] },
          { message: "The thread has no byline.", fix: "Add a byline.", pages: 1, examples: ["https://x.test/2"] },
        ],
        patch: patch('{"b":2}'),
        patchFrom: "https://x.test/2",
      },
    ],
    pageFixes: [
      { id: "schema.org", category: "seo", pages: 1, share: 0.25, averageGain: 6, siteGain: 1.5, message: "No Organization.", fix: "Add it.", examples: ["https://x.test/3"] },
    ],
    pages: [],
    note: "",
  });

  it("shows the site points and the average gain, the variants and the example patch", () => {
    const md = renderSiteMarkdown(report());
    expect(md).toContain("+1.5 site points (avg +2 on the 3 affected pages)");
    expect(md).toContain("  - 1 page: The thread has no byline. (for example https://x.test/2)");
    expect(md).toContain("Example patch from https://x.test/2; adapt the values for each page.");
    expect(md).toContain("## Fixes on one page");
    expect(md).toContain("https://x.test/3 · +1.5 site points (avg +6 on the 1 affected page)");
  });

  it("tells which pages give the GEO average", () => {
    expect(renderSiteMarkdown(report())).toContain("**GEO:** 50 (from 3 pages with enough checks; 55 over all pages)");
  });
});
