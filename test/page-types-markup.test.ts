import { describe, expect, it } from "vitest";
import { mainContent } from "../src/html/content.js";
import { loadHtml } from "../src/html/parse.js";
import { pageJsonLd, topLevelTypedEntities } from "../src/jsonld.js";
import { itemTypes, microdataItems } from "../src/page/microdata.js";
import { PAGE_TYPES, PAGE_TYPE_CHECKS, classifyPage } from "../src/page/page-type.js";
import { boldLabels } from "../src/page/structure.js";
import { analyzePage } from "../src/tools/check-page.js";
import { growthRatio, html, ld, LINEAR, res } from "./helpers.js";

/** The fixed reference time of the tests: 1 November 2026. */
const NOW = Date.UTC(2026, 10, 1);
const at = (page: ReturnType<typeof res>) => analyzePage(page, undefined, NOW);
const byId = (r: ReturnType<typeof analyzePage>, id: string) => r.checks.find((c) => c.id === id);
const ids = (r: ReturnType<typeof analyzePage>) => r.checks.map((c) => c.id);
/** Prose of `n` words with a period after each 10 words. */
const prose = (n: number) => Array.from({ length: n }, (_, i) => `word${i}${i % 10 === 9 ? "." : ""}`).join(" ");
const typeOf = (body: string, head = "", url = "https://example.com/a/page") => classifyPage(loadHtml(html(body, head)), url);
const EVIDENCE_IDS = ["content.citations", "content.statistics", "content.quotations"];

describe("page type: one entity with many Article types", () => {
  const multi = { "@type": ["NewsArticle", "Article", "ReportageNewsArticle"], headline: "A story" };

  it("counts one entity with three Article types as one article", () => {
    const c = typeOf(`<main><p>${prose(400)}</p></main>`, ld(multi));
    expect(c.type).toBe("article");
    expect(c.news).toBe(true);
    expect(c.reason).toBe("The JSON-LD type is NewsArticle/Article/ReportageNewsArticle.");
  });

  it("gives the article checks to the page", () => {
    const r = at(res(html(`<main><h1>A story</h1><p>${prose(400)}</p></main>`, ld(multi))));
    expect(ids(r)).toEqual(expect.arrayContaining([...EVIDENCE_IDS, "content.freshness", "content.author"]));
  });

  it("counts two Article entities as an index, and two copies of one @id as one entity", () => {
    const a = { "@type": "BlogPosting", "@id": "#a" };
    expect(typeOf("<main><p>x</p></main>", ld(a) + ld({ "@type": "BlogPosting", "@id": "#b" })).type).toBe("index");
    expect(typeOf("<main><p>x</p></main>", ld(a) + ld(a)).type).toBe("article");
  });

  it("returns each top-level entity once with all its types", () => {
    const $ = loadHtml(html("", ld({ "@graph": [multi, { "@type": "WebPage" }] })));
    expect(topLevelTypedEntities(pageJsonLd($)).map((e) => e.types)).toEqual([["NewsArticle", "Article", "ReportageNewsArticle"], ["WebPage"]]);
  });
});

describe("page type: microdata", () => {
  const item = (type: string, inner = "") => `<div itemscope itemtype="http://schema.org/${type}">${inner}</div>`;

  it("reads the schema.org types of the top-level items only", () => {
    const $ = loadHtml(html(item("DiscussionForumPosting", `<div itemprop="comment" itemscope itemtype="https://schema.org/Comment"></div>`)));
    expect(microdataItems($)).toEqual([["DiscussionForumPosting"]]);
    expect(itemTypes("https://schema.org/Recipe http://example.com/Other https://www.schema.org/Event/")).toEqual(["Recipe", "Event"]);
  });

  it("classifies a forum thread with microdata as a discussion, before the article:published_time rule", () => {
    const c = typeOf(item("DiscussionForumPosting", `<p>${prose(400)}</p>`), '<meta property="article:published_time" content="2026-08-23T21:45:43Z">');
    expect(c.type).toBe("discussion");
    expect(c.reason).toBe("The microdata type is DiscussionForumPosting.");
  });

  it.each([
    ["QAPage", "discussion"],
    ["Question", "discussion"],
    ["Recipe", "recipe"],
    ["Product", "product"],
    ["MusicEvent", "event"],
    ["PodcastEpisode", "podcast"],
  ])("classifies a page with the microdata type %s as %s", (type, expected) => {
    expect(typeOf(item(type, "<p>Text</p>")).type).toBe(expected);
  });

  it("counts a Discourse quote box once and keeps its text in the main content", () => {
    const quote = `<aside class="quote no-group" data-username="ann"><div class="title">ann:</div><blockquote><p>${prose(12)}</p></blockquote></aside>`;
    const r = at(res(html(`<div>${item("DiscussionForumPosting", `<p>${prose(50)}</p>${quote}`)}</div><aside class="sidebar">Menu text</aside>`)));
    expect(r.evidence.quotations).toBe(1);
    expect(r.wordCount).toBeGreaterThan(60);
    const boxOnly = at(res(html(`<div><p>${prose(50)}</p><aside class="quote"><p>${prose(12)}</p></aside></div>`)));
    expect(boxOnly.evidence.quotations).toBe(1);
  });
});

describe("page type: event and podcast", () => {
  it("classifies a JSON-LD Event subtype as an event, also with an offer", () => {
    const c = typeOf("<main><p>Tickets</p></main>", ld({ "@type": "EducationEvent", name: "Talk", offers: { "@type": "AggregateOffer" } }));
    expect(c.type).toBe("event");
    expect(c.reason).toBe("The JSON-LD type is EducationEvent.");
  });

  it("keeps a news story with an Event entity as an article", () => {
    expect(typeOf("<main><p>x</p></main>", ld({ "@type": "NewsArticle" }) + ld({ "@type": "SportsEvent" })).type).toBe("article");
  });

  it("gives an event page only content.depth of the content checks", () => {
    const r = at(res(html(`<main><h1>Talk</h1><p>${prose(400)}</p></main>`, ld({ "@type": "Event" }))));
    expect(ids(r).filter((id) => id.startsWith("content.")).sort()).toEqual(["content.depth", "content.rendering"]);
  });

  it("classifies a JSON-LD PodcastEpisode as a podcast", () => {
    expect(typeOf("<main><p>x</p></main>", ld({ "@type": "PodcastEpisode" })).type).toBe("podcast");
  });

  it("classifies an episode page with an audio link and an episode class as a podcast, before the link-list rule", () => {
    const links = Array.from({ length: 40 }, (_, i) => `<li><a href="/e/${i}">Episode ${i}</a></li>`).join("");
    const body = `<article class="node node-episode"><h1>New Beginnings</h1><p>${prose(200)}</p><a href="/files/1.mp3">Download</a><ul>${links}</ul></article>`;
    const c = typeOf(body, '<meta property="og:type" content="article">', "https://example.com/1/new-beginnings");
    expect(c.type).toBe("podcast");
    expect(c.reason).toContain("episode class");
  });

  it("classifies an audio element on an episode path as a podcast, but not an audio link without an episode signal", () => {
    expect(typeOf(`<main><audio src="/a.m4a"></audio><p>${prose(100)}</p></main>`, "", "https://example.com/podcast/42").type).toBe("podcast");
    expect(typeOf(`<main><a href="/a.mp3">Listen</a><p>${prose(100)}</p></main>`, "", "https://example.com/a/42").type).toBe("other");
  });

  it("gives a podcast the depth check only: an old episode is not stale", () => {
    const r = at(res(html(`<main><h1>Episode</h1><p>${prose(400)}</p></main>`, ld({ "@type": "PodcastEpisode", datePublished: "1995-11-17" }))));
    expect(r.pageType).toBe("podcast");
    expect(byId(r, "content.depth")?.score).toBe(1);
    for (const id of [...EVIDENCE_IDS, "content.freshness", "content.author", "content.sections", "content.structure"]) expect(ids(r)).not.toContain(id);
  });
});

describe("page type: changelog", () => {
  const dated = (words: number) => `<main><h1>Patch notes</h1><p>October 14, 2026</p><p>${prose(words)}</p></main>`;
  const page = (url: string, body = dated(400), head = "") => at(res(html(body, head), { url }));

  it.each([
    "https://example.com/en/news/world/patchnotes-2610-14",
    "https://example.com/changelog",
    "https://example.com/docs-site/release-notes",
    "https://example.com/product/whats-new",
  ])("classifies %s as a changelog", (url) => {
    expect(page(url).pageType).toBe("changelog");
  });

  it("reads the title together with version headings or a release path, but not on a news story", () => {
    const head = "<title>Release notes for version 4.2</title>";
    const versions = `<main><h1>Release notes</h1><h2>Version 4.2</h2><p>${prose(200)}</p><h2>Version 4.1</h2><p>${prose(200)}</p></main>`;
    expect(page("https://example.com/a/b", versions, head).pageType).toBe("changelog");
    expect(page("https://example.com/releases/4-2", dated(400), head).pageType).toBe("changelog");
    expect(page("https://example.com/a/b", dated(400), head).pageType).not.toBe("changelog");
    expect(page("https://example.com/a/b", versions, head + ld({ "@type": "NewsArticle" })).pageType).toBe("article");
  });

  it("does not classify a blog post with a release-notes phrase in the title as a changelog", () => {
    // The title has a typographic apostrophe, which the release-notes phrase also matches.
    const title = "What\u2019s New in Python 3.14";
    const head = `<title>${title}</title>`;
    const versions = `<main><h1>${title}</h1><h2>Python 3.14</h2><p>${prose(200)}</p><h2>Python 3.13</h2><p>${prose(200)}</p></main>`;
    expect(page("https://example.com/blog/python-314", versions, head + ld({ "@type": "BlogPosting", headline: title })).pageType).toBe("article");
    expect(page("https://example.com/a/python-314", versions, head).pageType).toBe("changelog");
  });

  it("classifies a changelog with Article markup as a changelog", () => {
    expect(page("https://example.com/blog/changelog", dated(400), ld({ "@type": "BlogPosting" })).pageType).toBe("changelog");
  });

  it("keeps a changelog page that is mostly link text as an index", () => {
    const links = Array.from({ length: 30 }, (_, i) => `<li><a href="/changelog/${i}">Version ${i} release with many changes</a></li>`).join("");
    expect(page("https://example.com/changelog", `<main><ul>${links}</ul></main>`).pageType).toBe("index");
  });

  it("gives a changelog freshness and sections, but no evidence and no author checks", () => {
    const r = page("https://example.com/changelog");
    expect(ids(r)).toEqual(expect.arrayContaining(["content.freshness", "content.sections"]));
    for (const id of [...EVIDENCE_IDS, "content.author"]) expect(ids(r)).not.toContain(id);
    expect(byId(r, "content.freshness")?.score).toBe(1);
  });

  it("tells to use H2 headings in place of bold paragraphs, and gives no credit for them", () => {
    const body = `<main><h1>Patch notes</h1><p><strong>Hello players,</strong></p><p><strong>Changes</strong></p><p>${prose(200)}</p><p><b>Fixes</b></p><p>${prose(200)}</p></main>`;
    const c = byId(page("https://example.com/changelog", body), "content.sections");
    expect(c?.score).toBe(0);
    expect(c?.message).toContain('2 bold paragraph(s) as section labels (for example "Changes")');
    expect(c?.fix).toContain("Use H2 headings instead of bold paragraphs");
  });

  it("does not count a bold sentence, a long bold text or a paragraph with more text as a label", () => {
    const $ = loadHtml(
      html(`<main><p><strong>${prose(9)}</strong></p><p><strong>Bold</strong> and more text</p><p><b>A sentence.</b></p><p><strong>Label</strong><br></p></main>`),
    );
    expect(boldLabels($, mainContent($))).toEqual({ count: 1, example: "Label" });
  });

  it("finds bold labels in linear time", () => {
    const make = (n: number) => loadHtml(html(`<main>${"<p><strong>Changes</strong></p><p>Text here.</p>".repeat(n)}</main>`));
    expect(growthRatio(make, ($) => boldLabels($, mainContent($)), 100)).toBeLessThan(LINEAR);
  });
});

describe("page type: home page checks", () => {
  it("does not apply content.structure to a home page", () => {
    const r = at(res(html(`<main><h1>Bakery</h1><h2>Bread</h2><p>${prose(200)}</p><h2>Cakes</h2><p>${prose(200)}</p></main>`), { url: "https://example.com/" }));
    expect(r.pageType).toBe("home");
    expect(ids(r)).toContain("content.sections");
    expect(ids(r)).not.toContain("content.structure");
  });
});

describe("page type list: new types", () => {
  it("contains the event, podcast and changelog types with their check rules", () => {
    expect(PAGE_TYPES).toEqual(expect.arrayContaining(["event", "podcast", "changelog"]));
    expect(PAGE_TYPE_CHECKS.event).toEqual({ depth: 300, sections: false, structure: false, evidence: false, freshness: false, author: false });
    expect(PAGE_TYPE_CHECKS.podcast).toEqual({ depth: 300, sections: false, structure: false, evidence: false, freshness: false, author: false });
    expect(PAGE_TYPE_CHECKS.changelog).toEqual({ depth: 300, sections: true, structure: true, evidence: false, freshness: true, author: false });
    expect(PAGE_TYPE_CHECKS.home.structure).toBe(false);
  });
});
