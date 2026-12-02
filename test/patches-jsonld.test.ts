import { describe, expect, it } from "vitest";
import { loadHtml } from "../src/html/parse.js";
import { jsonLdPatches } from "../src/patches/jsonld.js";
import type { Patch } from "../src/patches/types.js";
import { analyzeMetaOg } from "../src/tools/check-meta-og.js";
import { analyzePage } from "../src/tools/check-page.js";
import { analyzeStructuredData } from "../src/tools/check-structured-data.js";
import { growthRatio, html, LINEAR, ld, res } from "./helpers.js";

/** A fixed reference time: 1 November 2026. */
const NOW = Date.UTC(2026, 10, 1);
const BLOG = "https://example.com/blog/geo-guide";

/** Runs the three analyzers on one HTML page and returns the JSON-LD patches. */
function audit(doc: string, url = BLOG) {
  const r = res(doc, { url });
  const page = analyzePage(r, loadHtml(doc), NOW);
  const structured = analyzeStructuredData(loadHtml(doc), r.finalUrl, NOW, page.pageType);
  const metaOg = analyzeMetaOg(loadHtml(doc), r.finalUrl);
  return { page, structured, patches: jsonLdPatches(page, structured, metaOg) };
}

/** The JSON in a patch: the text between the script tags, or the full content of a properties patch. */
function jsonOf(p: Patch | undefined): Record<string, unknown> {
  expect(p).toBeDefined();
  const m = /^<script type="application\/ld\+json">\n([\s\S]*)\n<\/script>$/.exec(p!.content);
  return JSON.parse(m ? m[1]! : p!.content) as Record<string, unknown>;
}

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i % 50}`).join(" ");

const ARTICLE_HEAD =
  "<title>How answer engines read a page</title>" +
  '<link rel="canonical" href="https://example.com/blog/geo-guide">' +
  '<meta name="description" content="A short guide to answer engines.">' +
  '<meta property="og:type" content="article">' +
  '<meta property="og:site_name" content="Example Blog">' +
  '<meta property="og:image" content="https://example.com/img/cover.png">' +
  '<meta property="article:published_time" content="2026-01-01T10:00:00Z">';
const ARTICLE_BODY = `<article><h1>How answer engines read a page</h1><div class="post-byline">By Cy Diaz</div><p>${words(400)}</p></article>`;

describe("jsonLdPatches: a page without structured data", () => {
  const { page, patches } = audit(html(ARTICLE_BODY, ARTICLE_HEAD));
  const p = patches["schema.present"];

  it("gives one script for schema.present with the types that fit a blog post", () => {
    expect(page.pageType).toBe("article");
    expect(p?.kind).toBe("json-ld");
    const graph = jsonOf(p)["@graph"] as Record<string, unknown>[];
    expect(graph.map((e) => e["@type"])).toEqual(["BlogPosting", "BreadcrumbList"]);
    expect(jsonOf(p)["@context"]).toBe("https://schema.org");
  });

  it("fills the article values from the page facts", () => {
    const post = (jsonOf(p)["@graph"] as Record<string, unknown>[])[0]!;
    expect(post.headline).toBe(page.title);
    expect(post.datePublished).toBe(page.dates.published);
    expect(post.author).toEqual({ "@type": "Person", name: "Cy Diaz", url: expect.stringMatching(/^TODO: /) });
    expect(post.mainEntityOfPage).toBe(page.canonical);
    expect(post.image).toBe("https://example.com/img/cover.png");
    expect(post.description).toBe("A short guide to answer engines.");
    expect(post.publisher).toEqual({ "@type": "Organization", name: "Example Blog", url: "https://example.com/" });
  });

  it("lists each placeholder of the content in placeholders", () => {
    expect(p!.placeholders.length).toBeGreaterThan(0);
    for (const ph of p!.placeholders) {
      expect(ph.startsWith("TODO: ")).toBe(true);
      expect(p!.content).toContain(ph);
    }
    expect(p!.content.split('"TODO: ').length - 1).toBeGreaterThanOrEqual(p!.placeholders.length);
  });

  it("gives no separate patch for the per-type checks", () => {
    expect(patches["schema.article"]).toBeUndefined();
    expect(patches["schema.breadcrumblist"]).toBeUndefined();
  });

  it("gives Organization and WebSite on a home page, with the site name from og:site_name", () => {
    const home = audit(html("<h1>Acme</h1><p>Welcome.</p>", '<title>Acme</title><meta property="og:site_name" content="Acme">'), "https://example.com/");
    const graph = jsonOf(home.patches["schema.present"])["@graph"] as Record<string, unknown>[];
    expect(graph.map((e) => e["@type"])).toEqual(["Organization", "WebSite"]);
    expect(graph[0]).toMatchObject({ name: "Acme", url: "https://example.com/" });
    expect(graph[0]!.logo).toMatch(/^TODO: /);
    expect(graph[1]).toEqual({ "@type": "WebSite", name: "Acme", url: "https://example.com/" });
  });

  it("gives no patch for schema.present when the page has microdata", () => {
    const r = audit(html('<div itemscope itemtype="https://schema.org/Organization"><span itemprop="name">Acme</span></div>'));
    expect(r.patches["schema.present"]).toBeUndefined();
  });
});

describe("jsonLdPatches: missing types next to other structured data", () => {
  const org = ld({ "@context": "https://schema.org", "@type": "Organization", name: "Example" });

  it("gives a BlogPosting and a BreadcrumbList patch on a blog post", () => {
    const { patches, page } = audit(html(ARTICLE_BODY, ARTICLE_HEAD + org));
    const post = jsonOf(patches["schema.article"]);
    expect(post["@type"]).toBe("BlogPosting");
    expect(post.headline).toBe(page.title);
    expect(patches["schema.article"]!.apply).toContain("BlogPosting");
    const crumbs = jsonOf(patches["schema.breadcrumblist"]);
    expect(crumbs["@type"]).toBe("BreadcrumbList");
  });

  it("gives breadcrumb positions 1 to n: real URLs for the home page and the page, placeholders for the sections", () => {
    const url = "https://example.com/docs/guides/setup/";
    const { patches } = audit(html(`<h1>Setup</h1><p>${words(50)}</p>`, `<title>Setup</title>${org}`), url);
    const items = jsonOf(patches["schema.breadcrumblist"]).itemListElement as Record<string, unknown>[];
    expect(items.map((i) => i.position)).toEqual([1, 2, 3, 4]);
    expect(items[0]!.item).toBe("https://example.com/");
    expect(items[3]!.item).toBe(url);
    // The tool does not know if a page exists at a section path, so the section URL is a placeholder.
    expect(items[1]!.item).toMatch(/^TODO: .*https:\/\/example\.com\/docs\//);
    expect(items[2]!.item).toMatch(/^TODO: .*https:\/\/example\.com\/docs\/guides\//);
    expect(items[0]!.name).toBe("Home");
    expect(items[1]!.name).toMatch(/^TODO: /);
    expect(items[3]!.name).toBe("Setup");
  });

  it("gives a Product patch without an invented price or brand", () => {
    const doc = html(
      '<h1>Blue Mug</h1><p>A blue mug.</p><button>Add to cart</button><span class="price">€12</span>',
      `<title>Blue Mug | Shop</title><meta property="og:type" content="product">${org}`,
    );
    const { patches, page } = audit(doc, "https://example.com/product/blue-mug");
    expect(page.pageType).toBe("product");
    const p = jsonOf(patches["schema.product"]);
    expect(p.name).toBe("Blue Mug");
    const offers = p.offers as Record<string, unknown>;
    expect(offers.price).toMatch(/^TODO: /);
    expect(offers.priceCurrency).toMatch(/^TODO: /);
    expect(offers.url).toBe("https://example.com/product/blue-mug");
    expect((p.brand as Record<string, unknown>).name).toMatch(/^TODO: /);
    expect(patches["schema.product"]!.content).not.toContain("€12");
  });

  it("gives an Organization patch on a home page with other markup", () => {
    const site = ld({ "@context": "https://schema.org", "@type": "WebSite", name: "Acme", url: "https://example.com/" });
    const { patches } = audit(html("<h1>Acme</h1>", `<title>Acme</title>${site}`), "https://example.com/");
    const o = jsonOf(patches["schema.organization"]);
    expect(o).toMatchObject({ "@type": "Organization", url: "https://example.com/" });
    expect(o.name).toMatch(/^TODO: /);
    expect(patches["schema.organization"]!.placeholders).toContain(o.name);
  });
});

describe("jsonLdPatches: missing properties", () => {
  it("gives only the missing article properties, filled from the page", () => {
    const partial = ld({ "@context": "https://schema.org", "@type": "BlogPosting", headline: "How answer engines read a page" });
    const { patches, page } = audit(html(ARTICLE_BODY, ARTICLE_HEAD + partial));
    const props = jsonOf(patches["schema.article.props"]);
    expect(Object.keys(props).sort()).toEqual(["author", "dateModified", "datePublished"]);
    expect(props.datePublished).toBe(page.dates.published);
    expect((props.author as Record<string, unknown>).name).toBe("Cy Diaz");
    expect(patches["schema.article.props"]!.apply).toContain("BlogPosting");
  });

  it("gives only the missing product properties", () => {
    const partial = ld({ "@context": "https://schema.org", "@type": "Product", name: "Blue Mug", image: "https://example.com/m.png" });
    const doc = html("<h1>Blue Mug</h1><button>Add to cart</button>", `<title>Blue Mug</title><meta property="og:type" content="product">${partial}`);
    const { patches } = audit(doc, "https://example.com/product/blue-mug");
    const props = jsonOf(patches["schema.product.props"]);
    expect(Object.keys(props)).toEqual(["offers"]);
    expect(Object.keys(props.offers as object).sort()).toEqual(["@type", "availability", "price", "priceCurrency"]);
  });

  it("gives only the missing event properties", () => {
    const partial = ld({ "@context": "https://schema.org", "@type": "Event", name: "Jazz Night", startDate: "2026-12-01T20:00:00+01:00" });
    const { patches } = audit(html("<h1>Jazz Night</h1>", `<title>Jazz Night</title>${partial}`), "https://example.com/events/jazz");
    const props = jsonOf(patches["schema.event.props"]);
    expect(Object.keys(props).sort()).toEqual(["location", "offers"]);
    expect((props.location as Record<string, unknown>)["@type"]).toBe("Place");
  });

  it("gives no patch for checks that change the existing markup", () => {
    const bad = '<script type="application/ld+json">{ not json</script>';
    const noContext = ld({ "@type": "Organization", name: "X" });
    const { patches, structured } = audit(html("<p>x</p>", bad + noContext));
    expect(structured.checks.find((c) => c.id === "schema.valid")?.score).toBe(0);
    expect(patches["schema.valid"]).toBeUndefined();
    expect(patches["schema.context"]).toBeUndefined();
    expect(patches["schema.props"]).toBeUndefined();
  });
});

describe("jsonLdPatches: safety", () => {
  it("escapes </script> in a page value, so that the value cannot close the script element", () => {
    const head = "<title>Hi &lt;!-- &lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;</title>" + '<meta property="og:type" content="article">' + '<meta property="article:published_time" content="2026-10-01T00:00:00Z">';
    const { patches, page } = audit(html(`<article><p>${words(400)}</p></article>`, head));
    const p = patches["schema.present"]!;
    expect(page.title).toContain("</script>");
    expect(p.content.indexOf("</script>")).toBe(p.content.length - "</script>".length);
    expect(p.content).not.toContain("<!--");
    const graph = jsonOf(p)["@graph"] as Record<string, unknown>[];
    expect(graph[0]!.headline).toBe(page.title);
  });

  it("uses only an absolute og:image", () => {
    const head = ARTICLE_HEAD.replace("https://example.com/img/cover.png", "/img/cover.png");
    const { patches } = audit(html(ARTICLE_BODY, head));
    const post = (jsonOf(patches["schema.present"])["@graph"] as Record<string, unknown>[])[0]!;
    expect(post.image).toMatch(/^TODO: /);
  });

  it("builds the patches in linear time for a long path and a long title", () => {
    const make = (n: number) => {
      const doc = html(`<h1>${"t".repeat(n)}</h1><p>${words(50)}</p>`, `<title>${"t".repeat(n)}</title>`);
      const url = `https://example.com/${"a/".repeat(n / 10)}page`;
      const r = res(doc, { url });
      const page = analyzePage(r, loadHtml(doc), NOW);
      return { page, structured: analyzeStructuredData(loadHtml(doc), url, NOW, page.pageType), metaOg: analyzeMetaOg(loadHtml(doc), url) };
    };
    const run = ({ page, structured, metaOg }: ReturnType<typeof make>) => jsonLdPatches(page, structured, metaOg);
    expect(growthRatio(make, run, 20_000)).toBeLessThan(LINEAR);
    const big = run(make(20_000))["schema.present"]!;
    const items = (jsonOf(big)["@graph"] as Record<string, unknown>[]).find((e) => e["@type"] === "BreadcrumbList")!.itemListElement as unknown[];
    expect(items.length).toBeLessThanOrEqual(8);
  }, 60_000);
});

describe("jsonLdPatches: apply text", () => {
  it("names only the types that the script contains", () => {
    const doc = html(`<main><h1>A product for venues</h1><p>${words(400)}</p></main>`, "<title>A product for venues</title>");
    const p = audit(doc, "https://shop.example.com/").patches["schema.present"];
    const json = jsonOf(p);
    const graph = json["@graph"] as { "@type": string }[] | undefined;
    const types = graph ? graph.map((e) => e["@type"]) : [String(json["@type"])];
    for (const t of ["WebPage", "BreadcrumbList", "Organization", "WebSite"]) {
      expect(p?.apply.includes(t)).toBe(types.includes(t));
    }
  });
});

describe("jsonLdPatches: headline", () => {
  it("takes the headline from the H1, not from a <title> that ends with the site name", () => {
    const head = ARTICLE_HEAD.replace("<title>How answer engines read a page</title>", "<title>How answer engines read a page | Example Blog</title>");
    const p = audit(html(ARTICLE_BODY, head)).patches["schema.article"] ?? audit(html(ARTICLE_BODY, head)).patches["schema.present"];
    expect(p?.content).toContain('"headline": "How answer engines read a page"');
    expect(p?.content).not.toContain("| Example Blog");
  });
});
