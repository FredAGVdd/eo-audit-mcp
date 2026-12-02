/**
 * The internal link graph of the site audit: the link extraction of one page and the analysis of the audited sample.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadHtml } from "../src/html/parse.js";
import { MAX_PAGE_LINKS, analyzeLinks, extractPageLinks, isGenericAnchor, pageKey, type LinkPage } from "../src/site/links.js";
import { geoScoreSite, renderSiteMarkdown } from "../src/tools/geo-score-site.js";
import { html, stubFetch } from "./helpers.js";

const S = "https://example.com";

describe("extractPageLinks", () => {
  it("keeps same-site links and ignores fragments, other schemes, files and other sites", () => {
    const $ = loadHtml(
      html(
        [
          `<a href="/a?utm_source=x#top">A page</a>`,
          `<a href="https://www.example.com/b/">B</a>`,
          `<a href="#section">Jump</a>`,
          `<a href="mailto:x@example.com">Mail</a>`,
          `<a href="tel:+123">Call</a>`,
          `<a href="javascript:void(0)">JS</a>`,
          `<a href="/file.pdf">PDF</a>`,
          `<a href="/photo.JPG">Photo</a>`,
          `<a href="https://other.com/">Other</a>`,
          `<a href="/c"><img src="x.png" alt="Logo of C"></a>`,
          `<a href="/d" aria-label="Open D"><svg></svg></a>`,
          `<a href="/e"><img src="x.png"></a>`,
        ].join(""),
      ),
    );
    expect(extractPageLinks($, `${S}/`)).toEqual([
      { to: `${S}/a`, text: "A page" },
      { to: "https://www.example.com/b/", text: "B" },
      { to: `${S}/c`, text: "Logo of C" },
      { to: `${S}/d`, text: "Open D" },
      { to: `${S}/e`, text: "" },
    ]);
  });

  it("marks the links in the navigation, the header and the footer", () => {
    const $ = loadHtml(
      html(
        `<header><a href="/h">H</a></header><nav><ul><li><a href="/n">N</a></li></ul></nav><div role="navigation"><a href="/r">R</a></div>` +
          `<main><a href="/m">M</a></main><footer><a href="/f">F</a></footer>`,
      ),
    );
    const links = extractPageLinks($, `${S}/`);
    expect(links.map((l) => [new URL(l.to).pathname, l.nav === true])).toEqual([
      ["/h", true],
      ["/n", true],
      ["/r", true],
      ["/m", false],
      ["/f", true],
    ]);
  });

  it("does not mark the links in the header or the footer of an article or of main as navigation links", () => {
    const $ = loadHtml(
      html(
        `<header><a href="/site">Site</a></header><main><article><header><a href="/team/ana">Ana</a></header><p>Text.</p>` +
          `<footer><a href="/tags/maps">Maps</a><nav><a href="/next">Next</a></nav></footer></article>` +
          `<footer><a href="/related">Related</a></footer></main><div role="main"><header><a href="/r">R</a></header></div>`,
      ),
    );
    const links = extractPageLinks($, `${S}/`);
    expect(links.map((l) => [new URL(l.to).pathname, l.nav === true])).toEqual([
      ["/site", true],
      ["/team/ana", false],
      ["/tags/maps", false],
      ["/next", true],
      ["/related", false],
      ["/r", false],
    ]);
  });

  it("caps the links of a page and the length of an anchor text", () => {
    const long = "x".repeat(200);
    const body = Array.from({ length: MAX_PAGE_LINKS + 50 }, (_, i) => `<a href="/p${i}">${long}</a>`).join("");
    const links = extractPageLinks(loadHtml(html(body)), `${S}/`);
    expect(links).toHaveLength(MAX_PAGE_LINKS);
    expect(links[0]?.text).toHaveLength(80);
  });
});

describe("generic anchors", () => {
  it("finds generic texts in many languages, without case and end punctuation", () => {
    for (const t of ["Click here", "Read more »", "mehr…", "En savoir plus", "Leer más", "leggi di più", "Lees meer", "Saiba mais"]) {
      expect(isGenericAnchor(t), t).toBe(true);
    }
    expect(isGenericAnchor("Pricing plans")).toBe(false);
  });
});

describe("pageKey", () => {
  it("ignores www, trailing slashes, fragments and tracking parameters", () => {
    expect(pageKey("https://www.example.com/a/?utm_medium=x#y")).toBe(pageKey(`${S}/a`));
    expect(pageKey("http://example.com/a")).not.toBe(pageKey(`${S}/a`));
  });
});

describe("analyzeLinks", () => {
  const page = (url: string, links: Array<[string, string]> | null, over: Partial<LinkPage> = {}): LinkPage => ({
    url,
    finalUrl: url,
    failure: null,
    links: links?.map(([to, text]) => ({ to, text })) ?? null,
    ...over,
  });

  it("counts inlinks from other pages and finds orphans in the sample, but not the start page", () => {
    const r = analyzeLinks([
      page(`${S}/`, [[`${S}/a`, "A"], [`${S}/`, "Home"]]),
      page(`${S}/a`, [[`${S}/a`, "Self"]]),
      page(`${S}/b`, [[`${S}/`, "Home"]]),
    ]);
    expect(r.pagesAnalyzed).toBe(3);
    expect(r.internalLinks).toBe(4);
    expect(r.orphans).toEqual([`${S}/b`]);
    expect(r.inlinks).toEqual([
      { url: `${S}/`, count: 1 },
      { url: `${S}/a`, count: 1 },
      { url: `${S}/b`, count: 0 },
    ]);
  });

  it("does not count navigation links for the inlinks and the orphans, but counts them as internal links", () => {
    const r = analyzeLinks([
      { url: `${S}/`, finalUrl: `${S}/`, failure: null, links: [{ to: `${S}/a`, text: "A", nav: true }, { to: `${S}/b`, text: "B" }] },
      { url: `${S}/a`, finalUrl: `${S}/a`, failure: null, links: [{ to: `${S}/b`, text: "B", nav: true }] },
      { url: `${S}/b`, finalUrl: `${S}/b`, failure: null, links: [] },
    ]);
    expect(r.internalLinks).toBe(3);
    expect(r.navLinks).toBe(2);
    expect(r.orphans).toEqual([`${S}/a`]);
    expect(r.inlinks.find((i) => i.url === `${S}/b`)?.count).toBe(1);
  });

  it("groups generic anchors and counts empty anchors", () => {
    const r = analyzeLinks([page(`${S}/`, [[`${S}/a`, "Read more"], [`${S}/b`, "read more!"], [`${S}/c`, ""], [`${S}/d`, "Docs"]])]);
    expect(r.genericAnchors).toEqual([
      { text: "read more", count: 2, examples: [{ from: `${S}/`, to: `${S}/a` }, { from: `${S}/`, to: `${S}/b` }] },
    ]);
    expect(r.emptyAnchors).toEqual({ count: 1, examples: [{ from: `${S}/`, to: `${S}/c` }] });
  });

  it("finds links to failed pages and to pages that redirect", () => {
    const r = analyzeLinks([
      page(`${S}/`, [[`${S}/gone`, "Gone"], [`${S}/old`, "Old"], [`${S}/new`, "New"]]),
      page(`${S}/gone`, null, { failure: { code: "HTTP_ERROR", status: 404 } }),
      page(`${S}/old`, null, { finalUrl: `${S}/new` }),
    ]);
    expect(r.brokenTargets).toEqual([{ to: `${S}/gone`, status: 404, from: [`${S}/`] }]);
    expect(r.redirectTargets).toEqual([{ to: `${S}/old`, finalUrl: `${S}/new`, from: [`${S}/`] }]);
    expect(r.orphans).toEqual([]);
  });

  it("does not count a page that did not finish as an orphan or a broken target", () => {
    const r = analyzeLinks([page(`${S}/`, [[`${S}/a`, "A"]]), page(`${S}/a`, null, { failure: { code: "DEADLINE" } })]);
    expect(r.orphans).toEqual([]);
    expect(r.brokenTargets).toEqual([]);
  });
});

describe("geo_score_site: duplicate, link and hreflang analyses", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const PAGES: Record<string, string> = {
    "/": html(`<h1>Home</h1><p>Welcome.</p><a href="/a">Read more</a><a href="/en/">English</a><a href="/de/">Deutsch</a>`, `<title>Home</title>`),
    "/a": html(`<h1>A</h1><p>Text.</p><a href="/">Home</a>`, `<title>Same title</title><meta name="description" content="Same text">`),
    "/b": html(`<h1>B</h1><p>Text.</p><a href="/">Home</a>`, `<title>Same Title</title><meta name="description" content="same text">`),
    "/en/": html(
      `<h1>EN</h1><p>Text.</p>`,
      `<title>English</title><link rel="alternate" hreflang="en" href="${S}/en/"><link rel="alternate" hreflang="de" href="${S}/de/">`,
    ),
    "/de/": html(`<h1>DE</h1><p>Text.</p>`, `<title>Deutsch</title><link rel="alternate" hreflang="de" href="${S}/de/">`),
  };

  function stub() {
    stubFetch((u) => {
      const text = (body: string, type: string, status = 200) => new Response(body, { status, headers: { "content-type": type } });
      if (u.pathname === "/robots.txt") return text(`User-agent: *\nAllow: /\n\nSitemap: ${S}/sitemap.xml\n`, "text/plain");
      if (u.pathname === "/sitemap.xml") {
        const locs = Object.keys(PAGES).map((p) => `<url><loc>${S}${p}</loc></url>`).join("");
        return text(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs}</urlset>`, "application/xml");
      }
      const page = PAGES[u.pathname];
      return page ? text(page, "text/html; charset=utf-8") : text("Not found", "text/plain", 404);
    });
  }

  it("reports duplicates, an orphan, a generic anchor and a missing hreflang return link", async () => {
    stub();
    const r = await geoScoreSite(`${S}/`);
    expect(r.pages).toHaveLength(5);
    expect(r.duplicates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "title", count: 2, pages: [`${S}/a`, `${S}/b`], level: "warning" }),
        expect.objectContaining({ field: "description", count: 2, level: "warning" }),
      ]),
    );
    expect(r.links?.orphans).toEqual([`${S}/b`]);
    expect(r.links?.genericAnchors).toEqual([{ text: "read more", count: 1, examples: [{ from: `${S}/`, to: `${S}/a` }] }]);
    expect(r.hreflang).toEqual({
      pagesWithHreflang: 2,
      pairsChecked: 1,
      missingReturn: [{ from: `${S}/en/`, to: `${S}/de/`, code: "de" }],
      brokenTargets: [],
    });
    expect(r.site.notes.join(" ")).toContain("do not link back");
    const md = renderSiteMarkdown(r);
    expect(md).toContain("## Duplicate metadata");
    expect(md).toContain("## Internal links (in this sample)");
    expect(md).toContain("## hreflang return links");
  });
});
