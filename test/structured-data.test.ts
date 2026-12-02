import { describe, expect, it } from "vitest";
import { loadHtml } from "../src/html/parse.js";
import { isHomePath } from "../src/page/page-type.js";
import { analyzeStructuredData } from "../src/tools/check-structured-data.js";
import { fixture, html, ld } from "./helpers.js";

/** An inner page outside a news or a blog section. */
const INNER = "https://example.com/team/post";
const PAGE = INNER;
const HOME = "https://example.com/";

const analyze = (doc: string, url = INNER) => analyzeStructuredData(loadHtml(doc), url);
const missingTypes = (r: ReturnType<typeof analyze>) => r.missingRecommended.map((m) => m.type);
const byId = (r: ReturnType<typeof analyze>, id: string) => r.checks.find((c) => c.id === id);

describe("analyzeStructuredData", () => {
  it("reads an @graph with Organization, BlogPosting and BreadcrumbList", () => {
    const r = analyze(fixture("good.html"));
    expect(r.jsonLd).toHaveLength(1);
    expect(r.jsonLd[0]?.valid).toBe(true);
    expect(r.jsonLd[0]?.types).toEqual(expect.arrayContaining(["Organization", "BlogPosting", "BreadcrumbList"]));
    expect(r.missingRecommended).toEqual([]);
    expect(r.article).toEqual({ present: true, type: "BlogPosting", headline: true, author: true, datePublished: true, dateModified: true, text: false });
    expect(r.findings).toEqual([]);
  });

  it("collects nested types (author → Person, ListItem)", () => {
    const r = analyze(fixture("good.html"));
    expect(r.typesFound).toEqual(expect.arrayContaining(["Person", "ListItem"]));
  });

  it("handles a top-level array of entities and schema.org URL types", () => {
    const r = analyze(
      html(
        "",
        ld([
          { "@context": "https://schema.org", "@type": "https://schema.org/Organization", name: "X" },
          { "@context": "https://schema.org", "@type": ["WebPage", "BreadcrumbList"] },
        ]),
      ),
    );
    expect(r.jsonLd[0]?.types).toEqual(["Organization", "WebPage", "BreadcrumbList"]);
    expect(missingTypes(r)).toEqual([]);
  });

  it("finds an Article with a compact IRI @type (schema:Article)", () => {
    const r = analyze(
      html(
        '<meta property="og:type" content="article">',
        ld({ "@context": { schema: "https://schema.org/" }, "@type": "schema:Article", headline: "H" }),
      ),
    );
    expect(r.jsonLd[0]?.types).toEqual(["Article"]);
    expect(r.typesFound).toContain("Article");
    expect(r.article?.present).toBe(true);
    expect(missingTypes(r)).not.toContain("Article");
  });

  it("flags an invalid JSON-LD block but still uses the valid one", () => {
    const r = analyze(fixture("broken-jsonld.html"));
    expect(r.jsonLd.map((b) => b.valid)).toEqual([false, true]);
    expect(r.jsonLd[0]?.error).toBeTruthy();
    expect(byId(r, "schema.valid")?.score).toBe(0);
    expect(byId(r, "schema.valid")?.impact).toBe("high");
    expect(byId(r, "schema.present")?.score).toBe(1);
    expect(missingTypes(r)).not.toContain("Organization");
  });

  it("gives partial credit for microdata only", () => {
    const r = analyze(
      html('<div itemscope itemtype="https://schema.org/Organization"><span itemprop="name">X</span></div>'),
    );
    expect(r.microdataTypes).toEqual(["Organization"]);
    expect(byId(r, "schema.present")?.score).toBe(0.5);
    expect(missingTypes(r)).not.toContain("Organization");
  });

  it("scores Article properties proportionally", () => {
    const r = analyze(html("", ld({ "@type": "NewsArticle", headline: "H", author: { "@type": "Person", name: "A" } })));
    expect(r.article).toMatchObject({ present: true, type: "NewsArticle", headline: true, author: true, datePublished: false, dateModified: false });
    expect(byId(r, "schema.article.props")?.score).toBe(0.5);
  });

  it("detects FAQ-like pages without FAQPage markup", () => {
    const r = analyze(fixture("faq.html"));
    const faq = r.missingRecommended.find((m) => m.type === "FAQPage");
    expect(faq?.impact).toBe("low");
    expect(faq?.reason).toMatch(/^3 question-style headings/);
  });

  it("does not suggest FAQPage on a home page", () => {
    expect(missingTypes(analyze(fixture("faq.html"), "https://example.com/"))).not.toContain("FAQPage");
  });

  it("does not suggest FAQPage for only two question headings", () => {
    const two = html("<h1>Help</h1><h2>What is GEO?</h2><p>a</p><h2>Is it new?</h2><p>b</p>", ld({ "@type": "Organization", name: "X" }));
    expect(missingTypes(analyze(two))).not.toContain("FAQPage");
  });

  it("does not ask for FAQPage when it is present", () => {
    const doc = fixture("faq.html").replace("</head>", `${ld({ "@type": "FAQPage", mainEntity: [] })}</head>`);
    expect(missingTypes(analyze(doc))).not.toContain("FAQPage");
  });

  it("does not ask for BreadcrumbList on the homepage", () => {
    const doc = html("", ld({ "@type": "Organization", name: "X" }));
    expect(missingTypes(analyze(doc, HOME))).toEqual([]);
    expect(missingTypes(analyze(doc, INNER))).toEqual(["BreadcrumbList"]);
  });

  it("asks for Article markup on a page with one <article> that has a <time datetime>", () => {
    const body = '<article><h1>Post</h1><time datetime="2026-01-02">2 January</time></article>';
    const r = analyze(html(body, ld({ "@context": "https://schema.org", "@type": "WebPage", name: "Post" })), PAGE);
    expect(missingTypes(r)).toContain("Article");
    expect(r.missingRecommended.find((m) => m.type === "Article")?.impact).toBe("medium");
    expect(byId(r, "schema.article")).toMatchObject({ category: "seo", impact: "medium", score: 0 });
  });

  it("does not treat one <article> without a <time datetime> as article-like", () => {
    const r = analyze(html("<article><h1>Post</h1></article>"));
    expect(missingTypes(r)).not.toContain("Article");
  });

  it("does not treat a blog index (og:type=website, one layout <article>, no <time>) as article-like", () => {
    const r = analyze(fixture("blog-index.html"), "https://example.com/blog/");
    expect(missingTypes(r)).not.toContain("Article");
    expect(byId(r, "schema.article")).toBeUndefined();
    expect(r.article).toBeNull();
  });

  it("does not treat a list page with many <article> cards as article-like", () => {
    const cards = Array.from({ length: 5 }, (_, i) => `<article><h2>Post ${i}</h2></article>`).join("");
    const r = analyze(html(cards));
    expect(missingTypes(r)).not.toContain("Article");
  });

  it("does not ask for Article markup on a docs page with one <article> and a <time datetime>", () => {
    const r = analyze(fixture("docs-page.html"), "https://example.com/docs/feature-toggles");
    expect(missingTypes(r)).not.toContain("Article");
  });

  it("counts question headings with the shared rule, also with a full-width question mark", () => {
    const qs = "<h2>What is it？</h2><p>a</p><h3>How does it work?</h3><p>b</p><summary>Who uses it?</summary>";
    const r = analyze(html(qs, ld({ "@type": "WebPage" })));
    expect(r.missingRecommended.find((m) => m.type === "FAQPage")?.reason).toMatch(/^3 question-style headings/);
  });

  it("parses a JSON-LD block in CDATA and comment wrappers", () => {
    const wrapped = '<script type="application/ld+json">//<![CDATA[\n{"@type":"Organization","name":"X"}\n//]]></script>';
    const r = analyze(html("", wrapped), HOME);
    expect(r.jsonLd).toEqual([{ index: 0, valid: true, types: ["Organization"] }]);
  });

  it("treats og:type=article as article-like", () => {
    const r = analyze(html("", '<meta property="og:type" content="article">'), PAGE);
    expect(missingTypes(r)).toContain("Article");
  });

  it("reports no structured data at all with one check and names the types that fit", () => {
    const r = analyze(fixture("bad.html"));
    expect(r.jsonLd).toEqual([]);
    const present = byId(r, "schema.present");
    expect(present).toMatchObject({ category: "seo", impact: "medium", score: 0 });
    expect(present?.message).toMatch(/evidence that LLM answer engines use it directly is limited/i);
    expect(present?.fix).toMatch(/Types that fit this page: BreadcrumbList/);
    expect(missingTypes(r)).toEqual(["BreadcrumbList"]);
  });

  it("does not add the per-type checks when the page has no structured data", () => {
    const faqBody = "<h2>What is GEO?</h2><p>a</p><h2>Is it new?</h2><p>b</p>";
    const page = html(`<article><h1>Post</h1><time datetime="2026-01-02">x</time>${faqBody}</article>`);
    for (const url of [HOME, INNER]) {
      const r = analyze(page, url);
      expect(r.missingRecommended.length).toBeGreaterThan(0);
      const perType = ["schema.article", "schema.organization", "schema.breadcrumblist", "schema.faqpage"];
      expect(r.checks.map((c) => c.id).filter((id) => perType.includes(id))).toEqual([]);
      expect(r.findings.map((f) => f.id)).toEqual(["schema.present"]);
    }
  });

  it("asks for Organization only on the home page or a locale root", () => {
    const doc = html("", ld({ "@context": "https://schema.org", "@type": "WebSite", name: "X", url: HOME }));
    expect(missingTypes(analyze(doc, INNER))).not.toContain("Organization");
    expect(byId(analyze(doc, INNER), "schema.organization")).toBeUndefined();
    const home = byId(analyze(doc, HOME), "schema.organization");
    expect(home).toMatchObject({ category: "seo", impact: "medium", score: 0 });
    expect(home?.fix).toBe("Add Organization JSON-LD on the home page (name, url, logo, sameAs).");
    const localeRoot = html("", ld({ "@context": "https://schema.org", "@type": "WebSite", name: "X" })).replace(
      "<html>",
      '<html lang="fr">',
    );
    expect(missingTypes(analyze(localeRoot, "https://example.com/fr/"))).toContain("Organization");
  });

  it("does not ask a subdomain root that lists posts for Organization", () => {
    const posts = Array.from({ length: 12 }, (_, i) => `<li><a href="/post-${i}">Post number ${i}</a></li>`).join("");
    const doc = html(`<main><ul>${posts}</ul></main>`, ld({ "@context": "https://schema.org", "@type": "WebSite", name: "X" }));
    expect(missingTypes(analyze(doc, "https://blog.example.com/"))).not.toContain("Organization");
    expect(missingTypes(analyze(doc, "https://www.example.com/"))).toContain("Organization");
  });

  it("asks the root of a product subdomain for Organization: it is the home page of the product", () => {
    const doc = html(`<main><h1>A product</h1><p>${"A sentence about the product. ".repeat(40)}</p></main>`, ld({ "@context": "https://schema.org", "@type": "WebSite", name: "X" }));
    expect(missingTypes(analyze(doc, "https://app.example.com/"))).toContain("Organization");
  });

  it("does not suggest FAQPage on an index page: headlines that end with a question mark are not an FAQ", () => {
    const cards = Array.from({ length: 12 }, (_, i) => `<h3><a href="/news/${i}">Is story ${i} true?</a></h3>`).join("");
    const r = analyze(html(`<main>${cards}</main>`), "https://example.com/news");
    expect(missingTypes(r)).not.toContain("FAQPage");
    expect(missingTypes(analyze(fixture("faq.html"), "https://example.com/news"))).toContain("FAQPage");
    expect(missingTypes(analyzeStructuredData(loadHtml(fixture("faq.html")), INNER, Date.now(), "index"))).not.toContain("FAQPage");
  });

  it.each([
    ["article", /Article, BlogPosting or NewsArticle/],
    ["docs", /TechArticle or BreadcrumbList/],
    ["product", /Product with an Offer/],
    ["home", /Organization/],
    ["index", /CollectionPage or ItemList/],
    ["other", /WebPage/],
  ] as const)("gives the schema.present fix of a page without structured data the types for the page type %s", (type, text) => {
    const r = analyzeStructuredData(loadHtml(html("<p>x</p>")), PAGE, Date.now(), type);
    expect(byId(r, "schema.present")?.fix).toMatch(text);
    expect(byId(r, "schema.present")?.fix).not.toContain("Article on articles");
  });

  it("classifies the page itself when the caller gives no page type", () => {
    const doc = html("<p>x</p>", ld({ "@context": "https://schema.org", "@type": "Product", name: "Shoe" }));
    expect(byId(analyze(doc, "https://shop.example.com/p/shoe"), "schema.present")?.score).toBe(1);
    expect(byId(analyzeStructuredData(loadHtml(html("<p>x</p>")), "https://shop.example.com/p/shoe"), "schema.present")?.fix).toMatch(/WebPage/);
    const product = loadHtml(html("<p>x</p>", '<meta property="og:type" content="product">'));
    expect(byId(analyzeStructuredData(product, "https://shop.example.com/p/shoe"), "schema.present")?.fix).toMatch(/Product with an Offer/);
  });

  it("gives FAQPage a low SEO impact and states when Google stopped FAQ rich results", () => {
    const c = byId(analyze(fixture("faq.html")), "schema.faqpage");
    expect(c).toMatchObject({ category: "seo", impact: "low" });
    expect(c?.message).toMatch(/stopped FAQ rich results on 7 May 2026/);
    expect(`${c?.message} ${c?.fix}`).not.toMatch(/rank/i);
  });

  it("puts the rule checks in the right category and impact", () => {
    const doc = html(
      "",
      ld({ "@type": "Organization", name: "X", sameAs: ["http://x.example/a"] }) +
        ld({ "@context": "https://schema.org", "@type": "NewsArticle", headline: "H" }),
    );
    const r = analyze(doc);
    expect(byId(r, "schema.context")).toMatchObject({ category: "seo", impact: "high" });
    expect(byId(r, "schema.props")).toMatchObject({ category: "seo", impact: "medium" });
    expect(byId(r, "schema.article.props")).toMatchObject({ category: "geo", impact: "medium" });
    expect(byId(r, "schema.sameas")).toMatchObject({ category: "seo", impact: "low" });
    expect(byId(r, "schema.article.props")?.fix).not.toMatch(/citation/i);
  });
});

describe("analyzeStructuredData: nested entities", () => {
  const analyzeLd = (obj: unknown) => analyze(html("<article>…</article>", ld(obj)));

  it("finds an Article nested under WebPage.mainEntity and scores its props", () => {
    const r = analyzeLd({
      "@context": "https://schema.org",
      "@type": "WebPage",
      mainEntity: { "@type": "BlogPosting", headline: "Hi", author: { "@type": "Person", name: "Fred" } },
    });
    expect(r.article).toMatchObject({ present: true, headline: true, author: true, datePublished: false });
    expect(r.checks.find((c) => c.id === "schema.article.props")?.score).toBe(0.5);
  });

  it("expands nested @graph containers", () => {
    const r = analyzeLd({
      "@context": "https://schema.org",
      "@graph": [{ "@graph": [{ "@type": "Article", headline: "Deep", datePublished: "2026-01-01" }] }],
    });
    expect(r.article).toMatchObject({ headline: true, datePublished: true });
  });

  it("does not count an empty object as an author", () => {
    const r = analyzeLd({ "@context": "https://schema.org", "@type": "Article", headline: "x", author: {} });
    expect(r.article?.author).toBe(false);
  });
});

describe("analyzeStructuredData: home pages", () => {
  it.each([
    ["/", "", true],
    ["/en", 'lang="en"', true],
    ["/en/", 'lang="en-US"', true],
    ["/en-gb", 'lang="en"', true],
    ["/fr", 'lang="en"><head><link rel="alternate" hreflang="fr" href="/fr"></head', true],
    ["/en", "", false], // no language evidence
    ["/ai", 'lang="en"', false], // locale-shaped but not a language of this page
    ["/en/blog", 'lang="en"', false],
  ])("isHomePath(%j, %s) → %s", (path, attrs, expected) => {
    const $ = loadHtml(`<html ${attrs}><body></body></html>`);
    expect(isHomePath(path, $)).toBe(expected);
  });

  it("does not ask a locale root (/en) for BreadcrumbList", () => {
    const r = analyzeStructuredData(
      loadHtml('<html lang="en"><head></head><body><h1>Home</h1></body></html>'),
      "http://localhost:3000/en",
    );
    expect(r.missingRecommended.map((m) => m.type)).not.toContain("BreadcrumbList");
  });
});

describe("analyzeStructuredData: large blocks", () => {
  it("handles a 120k-entity JSON-LD array and does not mark it invalid", () => {
    const big = `[${Array.from({ length: 120_000 }, () => '{"@type":"Thing"}').join(",")}]`;
    const r = analyzeStructuredData(
      loadHtml(html("", `<script type="application/ld+json">${big}</script>`)),
      "https://a.dev/",
    );
    expect(r.jsonLd[0]?.valid).toBe(true);
    expect(r.typesFound).toEqual(["Thing"]);
  });
});

describe("analyzeStructuredData: product pages", () => {
  const PRODUCT_HEAD = '<meta property="og:type" content="product">';
  const product = html("<h1>Trail shoe</h1><p>A light shoe.</p>", PRODUCT_HEAD) + ld({ "@context": "https://schema.org", "@type": "Organization", name: "Shop" });

  it("recommends Product markup on a product page without it", () => {
    const r = analyze(product, "https://shop.example.com/p/trail-shoe");
    expect(missingTypes(r)).toContain("Product");
    expect(byId(r, "schema.product")?.fix).toContain("offers");
  });

  it("does not recommend Product markup when the page has it", () => {
    const withProduct = html("<h1>Trail shoe</h1>", PRODUCT_HEAD) + ld({ "@context": "https://schema.org", "@type": "Product", name: "Trail shoe" });
    expect(missingTypes(analyze(withProduct, "https://shop.example.com/p/trail-shoe"))).not.toContain("Product");
  });
});

describe("analyzeStructuredData: root URLs", () => {
  it("does not recommend a BreadcrumbList for the root URL of a site that is not a home page", () => {
    const doc = html(`<main><h1>A product for venues</h1><p>${"word ".repeat(400)}</p></main>`, "<title>A product for venues</title>");
    const root = analyzeStructuredData(loadHtml(doc), "https://app.example.com/");
    expect(root.missingRecommended.map((m) => m.type)).not.toContain("BreadcrumbList");
    expect(root.checks.find((c) => c.id === "schema.present")?.fix).not.toContain("BreadcrumbList");
    const inner = analyzeStructuredData(loadHtml(doc), "https://app.example.com/pricing");
    expect(inner.missingRecommended.map((m) => m.type)).toContain("BreadcrumbList");
  });
});
