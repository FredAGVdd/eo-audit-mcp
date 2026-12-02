import { describe, expect, it } from "vitest";
import { pageTitle } from "../src/html/head.js";
import { loadHtml } from "../src/html/parse.js";
import { DESCRIPTION_RANGE, TITLE_RANGE, analyzeMetaOg, lengthVerdict, repeatedTitleSegment } from "../src/tools/check-meta-og.js";
import { fixture, growthRatio, html, LINEAR } from "./helpers.js";

const URL_ = "https://example.com/blog/geo-guide";
const analyze = (doc: string) => analyzeMetaOg(loadHtml(doc), URL_);

describe("lengthVerdict", () => {
  it("classifies title lengths by band (inclusive bounds)", () => {
    expect(lengthVerdict(null, TITLE_RANGE)).toBe("missing");
    expect(lengthVerdict("", TITLE_RANGE)).toBe("missing");
    expect(lengthVerdict("x".repeat(29), TITLE_RANGE)).toBe("too_short");
    expect(lengthVerdict("x".repeat(30), TITLE_RANGE)).toBe("ok");
    expect(lengthVerdict("x".repeat(60), TITLE_RANGE)).toBe("ok");
    expect(lengthVerdict("x".repeat(61), TITLE_RANGE)).toBe("too_long");
  });

  it("classifies description lengths by band", () => {
    expect(lengthVerdict("x".repeat(69), DESCRIPTION_RANGE)).toBe("too_short");
    expect(lengthVerdict("x".repeat(70), DESCRIPTION_RANGE)).toBe("ok");
    expect(lengthVerdict("x".repeat(160), DESCRIPTION_RANGE)).toBe("ok");
    expect(lengthVerdict("x".repeat(161), DESCRIPTION_RANGE)).toBe("too_long");
  });

  it("counts code points, not UTF-16 units", () => {
    expect(lengthVerdict("😀".repeat(30), TITLE_RANGE)).toBe("ok");
  });
});

describe("analyzeMetaOg", () => {
  it("passes a fully tagged page", () => {
    const r = analyze(fixture("good.html"));
    expect(r.missing).toEqual([]);
    expect(r.title.verdict).toBe("ok");
    expect(r.description.verdict).toBe("ok");
    expect(r.findings).toEqual([]);
    expect(r.checks.every((c) => c.score === 1)).toBe(true);
  });

  it("lists everything missing on a bare page", () => {
    const r = analyze(fixture("bad.html"));
    expect(r.missing).toEqual([
      "title",
      "meta description",
      "og:title",
      "og:type",
      "og:image",
      "og:url",
      "og:description",
      "twitter:card",
    ]);
    expect(r.title.verdict).toBe("missing");
    // Length checks only exist when the tag exists.
    expect(r.checks.map((c) => c.id)).not.toContain("meta.title.length");
    expect(r.checks.find((c) => c.id === "og.required")?.score).toBe(0);
  });

  it("falls back to og:* for twitter title/description/image", () => {
    const r = analyze(
      html(
        "",
        `<meta property="og:title" content="OG Title">
         <meta property="og:description" content="OG desc">
         <meta property="og:image" content="https://example.com/i.png">
         <meta name="twitter:card" content="summary">
         <meta name="twitter:title" content="TW Title">`,
      ),
    );
    expect(r.twitterEffective).toEqual({
      card: "summary",
      title: "TW Title",
      description: "OG desc",
      image: "https://example.com/i.png",
    });
  });

  it("flags a relative og:image and suggests the absolute URL", () => {
    const r = analyze(html("", '<meta property="og:image" content="/img/cover.png">'));
    const c = r.checks.find((x) => x.id === "og.image.absolute");
    expect(c?.score).toBe(0);
    expect(c?.fix).toContain("https://example.com/img/cover.png");
  });

  it("gives partial credit for out-of-band lengths and partial OG", () => {
    const r = analyze(
      html("", '<title>Short</title><meta property="og:title" content="t"><meta property="og:type" content="website">'),
    );
    expect(r.title.verdict).toBe("too_short");
    expect(r.checks.find((c) => c.id === "meta.title.length")?.score).toBe(0.5);
    expect(r.checks.find((c) => c.id === "og.required")?.score).toBe(0.5);
  });
});

describe("analyzeMetaOg: page.og_url", () => {
  const ogUrl = (head: string) => analyze(html("", head)).checks.find((c) => c.id === "page.og_url");
  const canonical = (href: string) => `<link rel="canonical" href="${href}">`;
  const og = (href: string) => `<meta property="og:url" content="${href}">`;

  it("passes when og:url and the canonical URL identify the same document", () => {
    expect(ogUrl(canonical("https://example.com/a") + og("https://example.com/a/"))?.score).toBe(1);
    expect(ogUrl(canonical("/a") + og("https://example.com/a"))?.score).toBe(1);
  });

  it("gives half credit when they identify different documents", () => {
    const c = ogUrl(canonical("https://example.com/a") + og("https://www.example.com/a"));
    expect(c).toMatchObject({ score: 0.5, category: "seo", impact: "low" });
    expect(c?.fix).toContain("og:url");
    expect(ogUrl(canonical("https://example.com/a?x=1") + og("https://example.com/a"))?.message).toMatch(/identify different documents/);
    expect(ogUrl(canonical("https://example.com/a?x=1") + og("https://example.com/a"))?.score).toBe(0.5);
  });

  it("names the hosts when og:url and the canonical URL differ only in the www. prefix", () => {
    const c = ogUrl(canonical("https://www.example.com/en/privacy") + og("https://example.com/en/privacy"));
    expect(c).toMatchObject({
      score: 0.5,
      message: "og:url uses host example.com, the canonical URL uses www.example.com. Use the same URL in both.",
    });
  });

  it("names the schemes when og:url and the canonical URL differ only in http and https", () => {
    const c = ogUrl(canonical("https://example.com/a") + og("http://example.com/a"));
    expect(c).toMatchObject({ score: 0.5, message: "og:url uses http, the canonical URL uses https. Use the same URL in both." });
  });

  it("omits the check when og:url or the canonical URL is missing", () => {
    expect(ogUrl(og("https://example.com/a"))).toBeUndefined();
    expect(ogUrl(canonical("https://example.com/a"))).toBeUndefined();
  });

  it("keeps the order of the checks", () => {
    const r = analyze(fixture("good.html"));
    expect(r.checks.map((c) => c.id)).toEqual([
      "meta.title",
      "meta.title.length",
      "meta.title.repeat",
      "meta.description",
      "meta.description.length",
      "meta.placeholder",
      "og.required",
      "og.image.absolute",
      "og.description",
      "page.og_url",
      "twitter.card",
    ]);
  });
});

describe("analyzeMetaOg: title", () => {
  it("ignores an SVG <title> when it finds the document title", () => {
    const $ = loadHtml("<html><head></head><body><svg><title>Logo</title></svg><p>x</p></body></html>");
    expect(pageTitle($)).toBeNull();
    expect(analyzeMetaOg($, "https://a.dev").findings.map((f) => f.id)).toContain("meta.title");
    const $2 = loadHtml("<html><head><title>Real</title></head><body><svg><title>Logo</title></svg></body></html>");
    expect(pageTitle($2)).toBe("Real");
  });

  it("caps a hostile multi-MB <title> in tool output but measures its real length", () => {
    const r = analyzeMetaOg(loadHtml(`<html><head><title>${"x".repeat(100_000)}</title></head></html>`), "https://a.dev");
    expect(r.title.length).toBe(100_000);
    expect(r.title.value!.length).toBeLessThanOrEqual(300);
    expect(JSON.stringify(r).length).toBeLessThan(5_000);
  });
});

describe("analyzeMetaOg: a repeated brand in the title", () => {
  const titleCheck = (title: string, id = "meta.title.length") =>
    analyze(html("", `<title>${title}</title>`)).checks.find((c) => c.id === id);

  it.each([
    ["Definitive Edition Launch | Brand - Brand", "Brand"],
    ["Long term overhaul - WW3 Forums - Brand Community - Brand", "Brand"],
    ["Brand | Topic of the page | Brand", "Brand"],
  ])("finds the repeated segment in %j", (title, repeated) => {
    expect(repeatedTitleSegment(title)).toBe(repeated);
  });

  it.each(["Brand 1914 launch of the new season | Brand", "Resource Management - Brand", "One title without separators"])(
    "finds no repeat in %j",
    (title) => {
      expect(repeatedTitleSegment(title)).toBeNull();
    },
  );

  it("reports a repeated brand in its own check, also when the length is in the band", () => {
    const repeat = titleCheck("Definitive Edition Launch | Brand - Brand", "meta.title.repeat");
    expect(repeat?.score).toBe(0);
    expect(repeat?.message).toContain('The title repeats "Brand"');
    expect(repeat?.fix).toContain('Remove the repeated "Brand"');
    expect(titleCheck("Definitive Edition Launch | Brand - Brand")?.score).toBe(1);
  });

  it("gives the length fix and the repeat fix in separate checks for a long title", () => {
    const title = "Supremacy 1914 Definitive Edition Launch | Supremacy - Supremacy";
    expect(titleCheck(title)?.fix).toMatch(/^Shorten the title/);
    expect(titleCheck(title, "meta.title.repeat")?.score).toBe(0);
  });

  it("passes the repeat check for a title without a repeated segment", () => {
    expect(titleCheck("Resource Management - Brand", "meta.title.repeat")?.score).toBe(1);
  });

  it("reads a long title with many separators in linear time", () => {
    const dashes = (n: number) => `${" - ".repeat(n)}x`;
    const spaces = (n: number) => `${" ".repeat(n)}|`;
    expect(repeatedTitleSegment(dashes(200_000))).toBeNull();
    expect(repeatedTitleSegment(spaces(500_000))).toBeNull();
    expect(growthRatio(dashes, repeatedTitleSegment, 50_000)).toBeLessThan(LINEAR);
    expect(growthRatio(spaces, repeatedTitleSegment, 125_000)).toBeLessThan(LINEAR);
  });
});
