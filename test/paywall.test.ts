import { describe, expect, it } from "vitest";
import { analyzePage } from "../src/tools/check-page.js";
import { html, ld, res } from "./helpers.js";

const NOW = Date.UTC(2026, 10, 1);
const at = (body: string, head = "") => analyzePage(res(html(body, head), { url: "https://example.com/news/a-story" }), undefined, NOW);
const byId = (r: ReturnType<typeof analyzePage>, id: string) => r.checks.find((c) => c.id === id);
const ids = (r: ReturnType<typeof analyzePage>) => r.checks.map((c) => c.id);
const prose = (n: number) => Array.from({ length: n }, (_, i) => `word${i}${i % 10 === 9 ? "." : ""}`).join(" ");
const story = (n: number) => `<main><h1>A story</h1><p>${prose(n)}</p></main>`;

describe("paywall", () => {
  it("reads isAccessibleForFree false and the paid part of hasPart", () => {
    const r = at(
      story(200),
      ld({ "@type": "NewsArticle", isAccessibleForFree: false, hasPart: { "@type": "WebPageElement", isAccessibleForFree: false, cssSelector: ".paid" } }),
    );
    expect(r.paywall?.reason).toBe("The JSON-LD marks a part of the page as not free (isAccessibleForFree: false, cssSelector .paid).");
  });

  it.each([false, "False", "false"])("reads isAccessibleForFree %j on the article", (value) => {
    expect(at(story(200), ld({ "@type": "Article", isAccessibleForFree: value })).paywall?.reason).toBe(
      "The JSON-LD marks the page as not free (isAccessibleForFree: false).",
    );
  });

  it("reads the article in a WebPage main entity", () => {
    const head = '<meta property="og:type" content="article">' + '<meta property="article:published_time" content="2026-10-01T00:00:00Z">' + ld({ "@type": "WebPage", mainEntity: { "@type": "NewsArticle", isAccessibleForFree: "False" } });
    const r = at(story(200), head);
    expect(r.paywall).not.toBeNull();
  });

  it("gives content.depth full credit and skips the checks of the full text", () => {
    const r = at(story(120), ld({ "@type": "NewsArticle", isAccessibleForFree: false }));
    const depth = byId(r, "content.depth");
    expect(depth?.score).toBe(1);
    expect(depth?.message).toContain("The full text is behind a paywall.");
    for (const id of ["content.citations", "content.statistics", "content.quotations", "content.sections", "content.structure"])
      expect(ids(r)).not.toContain(id);
    expect(ids(r)).toEqual(expect.arrayContaining(["content.freshness", "content.author"]));
  });

  it("finds no paywall on a free article", () => {
    expect(at(story(400), ld({ "@type": "NewsArticle", isAccessibleForFree: true })).paywall).toBeNull();
  });

  it("reads a paywall box in the main content of a short article only", () => {
    const box = '<div class="paywall">Subscribe to read more</div>';
    const head = ld({ "@type": "NewsArticle" });
    expect(at(`<main><h1>A story</h1><p>${prose(100)}</p>${box}</main>`, head).paywall?.reason).toContain("paywall box");
    expect(at(`<main><h1>A story</h1><p>${prose(500)}</p>${box}</main>`, head).paywall).toBeNull();
    expect(at(`<main><h1>A story</h1><p>${prose(100)}</p><div class="paywall-cta">Subscribe</div></main>`, head).paywall).toBeNull();
  });

  it("finds no paywall on an event: a ticket price is not a paywall", () => {
    expect(at(story(100), ld({ "@type": "Event", isAccessibleForFree: false })).paywall).toBeNull();
  });
});
