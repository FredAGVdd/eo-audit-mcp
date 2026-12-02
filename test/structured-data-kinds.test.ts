import { describe, expect, it } from "vitest";
import { loadHtml } from "../src/html/parse.js";
import type { PageType } from "../src/page/page-type.js";
import { ARTICLE_TYPES } from "../src/schema-rules.js";
import { analyzeStructuredData, isVideoPlayerUrl } from "../src/tools/check-structured-data.js";
import { growthRatio, html, LINEAR, ld } from "./helpers.js";

const CTX = "https://schema.org";
const analyze = (doc: string, url: string, type?: PageType) => analyzeStructuredData(loadHtml(doc), url, Date.now(), type);
const missingTypes = (r: ReturnType<typeof analyze>) => r.missingRecommended.map((m) => m.type);
const byId = (r: ReturnType<typeof analyze>, id: string) => r.checks.find((c) => c.id === id);
const crumbs = { "@context": CTX, "@type": "BreadcrumbList", itemListElement: [] };
const questions = "<h2>What is it?</h2><p>a</p><h2>How does it work?</h2><p>b</p><h2>Who uses it?</h2><p>c</p>";

describe("ARTICLE_TYPES", () => {
  it.each([
    "SocialMediaPosting",
    "DiscussionForumPosting",
    "Report",
    "ScholarlyArticle",
    "SatiricalArticle",
    "AdvertiserContentArticle",
    "AnalysisNewsArticle",
    "BackgroundNewsArticle",
    "OpinionNewsArticle",
    "ReportageNewsArticle",
    "ReviewNewsArticle",
    "AskPublicNewsArticle",
    "LiveBlogPosting",
    "BlogPosting",
    "TechArticle",
    "APIReference",
  ])("contains the Article subtype %s", (t) => {
    expect(ARTICLE_TYPES.has(t)).toBe(true);
  });

  it("counts SocialMediaPosting as Article markup on an article", () => {
    const post = { "@context": CTX, "@type": "SocialMediaPosting", headline: "H", author: { "@type": "Person", name: "A" }, datePublished: "2026-01-01" };
    const r = analyze(html("<p>x</p>", ld(post)), "https://medium.example/p/post-1", "article");
    expect(missingTypes(r)).not.toContain("Article");
    expect(byId(r, "schema.article.props")?.message).toMatch(/^SocialMediaPosting properties: headline yes, author yes/);
  });
});

describe("analyzeStructuredData: the article type for a news or a blog post", () => {
  it("recommends NewsArticle on a post in a news section", () => {
    const r = analyze(html("<p>x</p>", ld(crumbs)), "https://example.com/en/news/game/launch", "article");
    expect(missingTypes(r)).toEqual(["NewsArticle"]);
    expect(byId(r, "schema.article")?.fix).toMatch(/NewsArticle .*datePublished, dateModified, author and publisher/);
  });

  it("recommends BlogPosting on a post in a blog section", () => {
    const r = analyze(html("<p>x</p>", ld(crumbs)), "https://example.com/blog/launch", "article");
    expect(missingTypes(r)).toEqual(["BlogPosting"]);
  });

  it("follows the page classifier: a news post typed article gets NewsArticle, a page typed other or the section root does not", () => {
    expect(missingTypes(analyze(html("<p>x</p>", ld(crumbs)), "https://example.com/en/news/game/launch", "article"))).toEqual(["NewsArticle"]);
    expect(missingTypes(analyze(html("<p>x</p>", ld(crumbs)), "https://example.com/en/news/game/launch", "other"))).toEqual([]);
    expect(missingTypes(analyze(html("<p>x</p>", ld(crumbs)), "https://example.com/en/news", "other"))).toEqual([]);
    expect(missingTypes(analyze(html("<p>x</p>", ld(crumbs)), "https://example.com/blog/launch", "index"))).toEqual([]);
  });

  it("names NewsArticle in the schema.present fix of a news post without structured data", () => {
    const r = analyze(html("<p>x</p>"), "https://example.com/en/news/game/launch", "article");
    expect(byId(r, "schema.present")?.fix).toMatch(/Types that fit this page: NewsArticle, BreadcrumbList\. On a news post, use NewsArticle/);
  });
});

describe("analyzeStructuredData: recipes", () => {
  const recipe = { "@context": CTX, "@type": "Recipe", name: "Pancakes" };

  it("does not ask a recipe for Article or FAQPage markup, also when the classifier says article", () => {
    for (const type of ["article", "recipe"] as const) {
      const r = analyze(html(`<h1>Pancakes</h1>${questions}`, ld(recipe)), "https://example.com/recipes/pancakes", type);
      expect(missingTypes(r)).not.toContain("Article");
      expect(missingTypes(r)).not.toContain("FAQPage");
    }
  });
});

describe("analyzeStructuredData: forum threads", () => {
  const thread = {
    "@context": CTX,
    "@type": "DiscussionForumPosting",
    headline: "A question",
    text: "Body",
    author: { "@type": "Person", name: "A", url: "https://example.com/u/a" },
    datePublished: "2026-01-01T10:00:00Z",
  };

  it("does not ask a thread for FAQPage or Article markup", () => {
    const r = analyze(html(questions, ld(thread) + ld(crumbs)), "https://example.com/forums/a/b/thread-1", "other");
    expect(missingTypes(r)).toEqual([]);
  });

  it("scores author, datePublished and text, not dateModified, on a DiscussionForumPosting", () => {
    const r = analyze(html("<p>x</p>", ld(thread)), "https://example.com/forums/a/thread-1", "discussion");
    expect(byId(r, "schema.article.props")).toMatchObject({ score: 1 });
    const noText = analyze(html("<p>x</p>", ld({ ...thread, text: undefined, headline: undefined })), "https://example.com/forums/a/t", "discussion");
    expect(byId(noText, "schema.article.props")?.score).toBe(0.67);
  });

  it("does not ask a forum post for an image", () => {
    const r = analyze(html("<p>x</p>", ld(thread)), "https://example.com/forums/a/thread-1", "discussion");
    expect(r.validation.map((v) => v.property)).not.toContain("image");
  });

  it("recommends DiscussionForumPosting on a thread without markup", () => {
    const r = analyze(html(questions, ld(crumbs)), "https://example.com/forums/a/thread-1", "discussion");
    expect(missingTypes(r)).toEqual(["DiscussionForumPosting"]);
    expect(byId(r, "schema.article")?.fix).toMatch(/DiscussionForumPosting .*author, datePublished and text/);
  });
});

describe("analyzeStructuredData: legal pages", () => {
  it.each(["privacy-policy", "terms", "imprint", "impressum", "cookie-policy", "legal", "gdpr"])("does not ask /%s for FAQPage", (seg) => {
    const r = analyze(html(questions, ld(crumbs)), `https://example.com/en/${seg}`, "other");
    expect(missingTypes(r)).not.toContain("FAQPage");
  });

  it("asks a normal inner page with question headings for FAQPage", () => {
    expect(missingTypes(analyze(html(questions, ld(crumbs)), "https://example.com/en/help", "other"))).toContain("FAQPage");
  });
});

describe("analyzeStructuredData: VideoObject", () => {
  const url = "https://example.com/en/video/abc";
  const page = (body: string, head = ld(crumbs)) => analyze(html(`<main><h1>Video</h1>${body}</main>`, head), url, "other");

  it.each([
    '<iframe src="https://www.youtube.com/embed/abc"></iframe>',
    '<iframe src="https://www.youtube-nocookie.com/embed/abc"></iframe>',
    '<iframe src="https://player.vimeo.com/video/1"></iframe>',
    '<iframe data-src="https://fast.wistia.net/embed/iframe/x"></iframe>',
    '<video src="/a.mp4"></video>',
  ])("asks for VideoObject when the main content embeds %s", (embed) => {
    const r = page(embed);
    expect(missingTypes(r)).toContain("VideoObject");
    expect(byId(r, "schema.videoobject")).toMatchObject({
      category: "seo",
      impact: "low",
      score: 0,
      fix: "Add VideoObject JSON-LD with name, description, thumbnailUrl, uploadDate and embedUrl or contentUrl.",
    });
  });

  it("does not ask for VideoObject for a widget iframe or a video outside the main content", () => {
    expect(missingTypes(page('<iframe src="https://discord.com/widget?id=1"></iframe>'))).not.toContain("VideoObject");
    const footer = analyze(html('<main><h1>T</h1></main><footer><iframe src="https://www.youtube.com/embed/x"></iframe></footer>', ld(crumbs)), url, "other");
    expect(missingTypes(footer)).not.toContain("VideoObject");
  });

  it("does not ask for VideoObject for a muted background video without controls", () => {
    expect(missingTypes(page('<video src="/bg.mp4" muted loop autoplay playsinline></video>'))).not.toContain("VideoObject");
    expect(missingTypes(page('<video src="/a.mp4" muted loop controls></video>'))).toContain("VideoObject");
  });

  it("does not ask for VideoObject when the page has it", () => {
    const video = { "@context": CTX, "@type": "VideoObject", name: "V" };
    expect(missingTypes(page('<iframe src="https://www.youtube.com/embed/abc"></iframe>', ld(crumbs) + ld(video)))).toEqual([]);
  });

  it("reads the host of the player URL and not a substring", () => {
    expect(isVideoPlayerUrl("https://www.youtube.com/embed/x")).toBe(true);
    expect(isVideoPlayerUrl("https://notyoutube.com/embed/x")).toBe(false);
    expect(isVideoPlayerUrl("https://example.com/?u=youtube.com")).toBe(false);
    expect(isVideoPlayerUrl("::")).toBe(false);
  });
});

describe("analyzeStructuredData: product pages", () => {
  const url = "https://example.com/en/games/1914";

  it("counts VideoGame and SoftwareApplication as product markup", () => {
    for (const t of ["VideoGame", "SoftwareApplication"]) {
      const r = analyze(html("<p>x</p>", ld({ "@context": CTX, "@type": t, name: "G" }) + ld(crumbs)), url, "product");
      expect(missingTypes(r)).toEqual([]);
    }
  });

  it("does not ask a product page for FAQPage", () => {
    const r = analyze(html(questions, ld({ "@context": CTX, "@type": "Product", name: "P" }) + ld(crumbs)), url, "product");
    expect(missingTypes(r)).not.toContain("FAQPage");
  });

  it("scores the product properties by share and lists the missing ones in schema.product.props", () => {
    const product = { "@context": CTX, "@type": "Product", name: "Shelf", image: "https://example.com/a.jpg", offers: { "@type": "Offer", price: "70.00" } };
    const r = analyze(html("<p>x</p>", ld(product)), "https://example.com/p/shelf", "product");
    expect(byId(r, "schema.product.props")).toMatchObject({ category: "geo", impact: "medium", score: 0.6, message: "Product: no priceCurrency, no availability." });
    expect(byId(r, "schema.product.props")?.fix).toMatch(/price, priceCurrency and availability/);
  });

  it("passes a Product with name, image, price, currency and availability, also on the variants of a ProductGroup", () => {
    const offers = { "@type": "Offer", price: 70, priceCurrency: "EUR", availability: "https://schema.org/InStock" };
    const full = analyze(html("<p>x</p>", ld({ "@context": CTX, "@type": "Product", name: "S", image: "https://example.com/a.jpg", offers: [offers] })), "https://example.com/p/s", "product");
    expect(byId(full, "schema.product.props")?.score).toBe(1);
    const group = { "@context": CTX, "@type": "ProductGroup", name: "S", image: "https://example.com/a.jpg", hasVariant: [{ "@type": "Product", offers }] };
    expect(byId(analyze(html("<p>x</p>", ld(group)), "https://example.com/p/s", "product"), "schema.product.props")?.score).toBe(1);
  });

  it("checks name, description and offers or platform on a VideoGame", () => {
    const game = { "@context": CTX, "@type": "VideoGame", name: "G" };
    const r = analyze(html("<p>x</p>", ld(game)), url, "product");
    expect(byId(r, "schema.product.props")).toMatchObject({
      score: 0.33,
      message: "VideoGame: no description, no offers and no applicationCategory or operatingSystem.",
    });
    const full = analyze(html("<p>x</p>", ld({ ...game, description: "D", operatingSystem: "Web" })), url, "product");
    expect(byId(full, "schema.product.props")?.score).toBe(1);
  });

  it("does not add schema.product.props outside a product page", () => {
    const r = analyze(html("<p>x</p>", ld({ "@context": CTX, "@type": "Product", name: "P" })), "https://example.com/blog/p", "article");
    expect(byId(r, "schema.product.props")).toBeUndefined();
    expect(r.product).toBeNull();
  });
});

describe("analyzeStructuredData: documentation pages", () => {
  const tech = { "@context": CTX, "@type": "TechArticle", headline: "Functions", author: { "@type": "Organization", name: "V" } };

  it("does not score the article dates of a TechArticle on a docs page", () => {
    const r = analyze(html("<p>x</p>", ld(tech)), "https://example.com/docs/functions", "docs");
    expect(byId(r, "schema.article.props")).toBeUndefined();
    expect(r.article?.type).toBe("TechArticle");
  });

  it("still scores a BlogPosting on a docs page", () => {
    const post = { ...tech, "@type": "BlogPosting" };
    expect(byId(analyze(html("<p>x</p>", ld(post)), "https://example.com/docs/functions", "docs"), "schema.article.props")).toBeDefined();
  });
});

describe("analyzeStructuredData: the schema.props message", () => {
  it("names the entity, its role and the missing properties in plain words, without JSON paths", () => {
    const article = {
      "@context": CTX,
      "@type": "NewsArticle",
      headline: "H",
      image: "https://example.com/a.jpg",
      author: { "@type": "Person", name: "A", url: "https://example.com/a" },
      datePublished: "2026-01-01T10:00:00Z",
      publisher: { "@type": "Organization", name: "P", url: "https://example.com" },
    };
    const c = byId(analyze(html("<p>x</p>", ld(article)), "https://example.com/news/a", "article"), "schema.props");
    expect(c?.message).toBe(
      "1 of 2 entities have all the recommended properties; 1 has only warnings (partial credit). Organization (publisher): no logo, no sameAs.",
    );
    expect(c?.message).not.toMatch(/fail|\$\[/);
  });
});

describe("analyzeStructuredData: linear time", () => {
  it("handles many iframes and a long path in linear time", () => {
    // n iframes in the page and n / 10 segments in the path.
    const make = (n: number) => ({
      doc: html(`<main>${'<iframe src="https://example.com/x"></iframe>'.repeat(n)}</main>`),
      url: `https://example.com/${"news/".repeat(n / 10)}x`,
    });
    expect(growthRatio(make, ({ doc, url }) => analyze(doc, url, "article"), 5_000)).toBeLessThan(LINEAR);
  });
});
