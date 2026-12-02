import { describe, expect, it } from "vitest";
import { ANSWER_CRAWLERS } from "../src/crawlers/bots.js";
import { BING_ANSWER_SHARE, analyzePage, isNoindex } from "../src/tools/check-page.js";
import { trimTrailingSlashes } from "../src/url.js";
import { fixture, growthRatio, html, LINEAR, ld, res } from "./helpers.js";

const byId = (r: ReturnType<typeof analyzePage>, id: string) => r.checks.find((c) => c.id === id);
/** A fixed reference time for the age of the article dates: 1 November 2026. */
const NOW = Date.UTC(2026, 10, 1);
const at = (page: ReturnType<typeof res>) => analyzePage(page, undefined, NOW);

describe("analyzePage: outline", () => {
  it("reads the alt text of an image heading and an aria-label below a heading", () => {
    const r = at(res(html('<h1><img src="l.png" alt="Acme"></h1><h2><span aria-label="Plans"></span></h2>')));
    expect(r.headings).toEqual([
      { level: 1, text: "Acme" },
      { level: 2, text: "Plans" },
    ]);
  });

  it("reads image headings in nested headings in linear time", () => {
    const make = (n: number) => res(html(`${"<h2><div>".repeat(n)}<img alt="x">${"</div></h2>".repeat(n)}`));
    expect(growthRatio(make, (p: ReturnType<typeof res>) => analyzePage(p, undefined, NOW), 1_000)).toBeLessThan(LINEAR);
  }, 60_000);
});

describe("analyzePage", () => {
  it("extracts the outline and facts from a well-optimized page", () => {
    const r = at(res(fixture("good.html")));
    expect(r.title).toBe("A Practical Guide to Generative Engine Optimization");
    expect(r.lang).toBe("en");
    expect(r.headingCounts).toEqual({ h1: 1, h2: 3, h3: 0 });
    expect(r.headings[0]).toEqual({ level: 1, text: "A Practical Guide to Generative Engine Optimization" });
    expect(r.headings.slice(1).every((h) => h.level === 2)).toBe(true);
    expect(r.wordCount).toBeGreaterThan(300);
    expect(r.markdownAlternate).toBe("https://example.com/blog/geo-guide.md");
    expect(r.indexable).toBe(true);
    // good.html is article-like (og:type=article) and shows its byline and date on the page.
    expect(r.pageType).toBe("article");
    expect(r.author).toBe("Jane Doe");
    // good.html also has a list, so content.structure passes.
    expect(r.findings).toEqual([]);
  });

  it("has no findings for a complete article", () => {
    const evidence =
      '<p>In one study, 40% of answers cited <a href="https://arxiv.org/abs/2311.09735">a paper</a> or <a href="https://www.nature.com/x">a journal</a> in 3 countries, for $20.</p>' +
      "<blockquote>Measure the same questions every week.</blockquote>";
    const withList = fixture("article.html").replace(
      "<h2>Which tools",
      `<ul><li>Mentions</li><li>Links</li></ul>${evidence}<h2>Which tools`,
    );
    const r = at(res(withList));
    expect(r.findings).toEqual([]);
  });

  it("skips empty headings and keeps document order", () => {
    const r = analyzePage(res(html("<h2>B</h2><h1> </h1><h3>C</h3><h1>A</h1>")));
    expect(r.headings).toEqual([
      { level: 2, text: "B" },
      { level: 3, text: "C" },
      { level: 1, text: "A" },
    ]);
  });

  it("dedupes identical (level, text) headings but keeps same text at another level", () => {
    const r = analyzePage(
      res(html("<h1>Title</h1><h2>Intro</h2><h2> Intro </h2><h3>Intro</h3><h2>Next</h2><h2>Intro</h2><h1>Title</h1>")),
    );
    expect(r.headings).toEqual([
      { level: 1, text: "Title" },
      { level: 2, text: "Intro" },
      { level: 3, text: "Intro" },
      { level: 2, text: "Next" },
    ]);
    expect(r.headingCounts).toEqual({ h1: 1, h2: 2, h3: 1 });
    expect(byId(r, "page.h1")?.score).toBe(1);
  });

  it("counts words across block boundaries and ignores scripts/styles", () => {
    const r = analyzePage(
      res(html("<p>alpha</p><p>beta</p><div>gamma<span>delta</span></div><script>var x = 1;</script><style>p{}</style>")),
    );
    // "alpha beta gamma delta" — <p>a</p><p>b</p> must not glue into one word.
    expect(r.wordCount).toBe(4);
  });

  it("flags noindex from the robots meta tag", () => {
    const r = analyzePage(res(fixture("bad.html")));
    expect(r.indexable).toBe(false);
    expect(r.robots).toEqual(["noindex", "nofollow"]);
    expect(byId(r, "page.indexable")?.score).toBe(0);
    expect(r.headingCounts.h1).toBe(2);
    expect(byId(r, "page.h1")?.score).toBe(0.5);
  });

  it("flags noindex from the X-Robots-Tag header", () => {
    const r = analyzePage(res(html("<h1>x</h1>"), { xRobotsTag: "NoIndex" }));
    expect(r.indexable).toBe(false);
    expect(r.robots).toContain("noindex");
  });

  it("treats a 'none' directive and compact bot-scoped noindex as non-indexable", () => {
    expect(analyzePage(res(html("", '<meta name="robots" content="none">'))).indexable).toBe(false);
    expect(analyzePage(res(html(""), { xRobotsTag: "googlebot:noindex" })).indexable).toBe(false);
    expect(analyzePage(res(html(""), { xRobotsTag: "nofollow" })).indexable).toBe(true);
  });

  // Google documents the UA-scoped header form with a space: `X-Robots-Tag: googlebot: noindex`.
  it("treats UA-scoped `googlebot: noindex` / `googlebot: none` as non-indexable", () => {
    expect(analyzePage(res(html(""), { xRobotsTag: "googlebot: noindex" })).indexable).toBe(false);
    expect(analyzePage(res(html(""), { xRobotsTag: "googlebot: none" })).indexable).toBe(false);
    expect(analyzePage(res(html(""), { xRobotsTag: "googlebot: noindex, nofollow" })).indexable).toBe(false);
  });

  it("resolves a relative canonical against the final URL", () => {
    const r = analyzePage(
      res(html("<h1>x</h1>", '<link rel="canonical" href="/blog/geo-guide">'), {
        finalUrl: "https://example.com/blog/geo-guide",
      }),
    );
    expect(r.canonical).toBe("https://example.com/blog/geo-guide");
    expect(byId(r, "page.canonical")?.score).toBe(1);
  });

  it("gives half credit to a canonical that points to a different URL and no credit to a missing canonical", () => {
    const other = analyzePage(res(html("", '<link rel="canonical" href="https://other.com/x">')));
    expect(byId(other, "page.canonical")?.score).toBe(0.5);
    const none = analyzePage(res(html("")));
    expect(none.canonical).toBeNull();
    expect(byId(none, "page.canonical")?.score).toBe(0);
  });

  it("scores thin content proportionally with low impact", () => {
    const r = analyzePage(res(html(`<p>${words(150)}</p>`)));
    expect(r.wordCount).toBe(150);
    expect(byId(r, "content.depth")).toMatchObject({ score: 0.5, impact: "low", category: "geo" });
    expect(byId(r, "content.depth")?.message).toContain("150 words");
  });
});

const words = (n: number, prefix = "w") => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(" ");

describe("analyzePage: main-content word count", () => {
  it("counts <main> only, and reports the full body in totalWordCount", () => {
    const r = analyzePage(res(html(`<nav>${words(40, "n")}</nav><main><p>${words(10)}</p></main><footer>${words(20, "f")}</footer>`)));
    expect(r.wordCount).toBe(10);
    expect(r.totalWordCount).toBe(70);
  });

  it("uses a single <article> when there is no <main>", () => {
    const r = analyzePage(res(html(`<header>${words(5, "h")}</header><article>${words(12)}</article><aside>${words(8, "a")}</aside>`)));
    expect(r.wordCount).toBe(12);
  });

  it("removes navigation, header, footer, aside, form and landmark roles from the body", () => {
    const body = [
      `<header>${words(3, "h")}</header>`,
      `<nav>${words(3, "n")}</nav>`,
      `<div role="navigation">${words(3, "r")}</div>`,
      `<div role="banner">${words(3, "b")}</div>`,
      `<div role="contentinfo">${words(3, "c")}</div>`,
      `<form><label>${words(3, "l")}</label></form>`,
      `<aside>${words(3, "a")}</aside>`,
      `<article>one two</article><article>three four</article>`,
      `<p>${words(7)}</p>`,
      `<footer>${words(3, "f")}</footer>`,
    ].join("");
    const r = analyzePage(res(html(body)));
    expect(r.wordCount).toBe(11);
    expect(r.totalWordCount).toBe(35);
  });

  it("omits content.sections when the main content has fewer than 300 words", () => {
    const short = analyzePage(res(html(`<main><p>${words(299)}</p></main>`)));
    expect(byId(short, "content.sections")).toBeUndefined();
    const long = analyzePage(res(html(`<main><h2>A</h2><p>${words(300)}</p></main>`)));
    expect(byId(long, "content.sections")).toMatchObject({ score: 0.5, impact: "low", category: "geo" });
  });
});

describe("analyzePage: page.snippet", () => {
  const snippet = (r: ReturnType<typeof analyzePage>) => byId(r, "page.snippet");

  it("passes a page without snippet controls", () => {
    const r = analyzePage(res(html("<p>text</p>")));
    expect(snippet(r)).toMatchObject({ score: 1, category: "geo", impact: "high" });
    expect(r.snippetControls).toEqual({
      nosnippet: false,
      maxSnippet: null,
      dataNosnippetElements: 0,
      noarchive: false,
      nocache: false,
    });
  });

  it("fails nosnippet from the robots meta tag and from a UA-scoped X-Robots-Tag", () => {
    expect(snippet(analyzePage(res(html("<p>x</p>", '<meta name="robots" content="nosnippet">'))))?.score).toBe(0);
    const scoped = analyzePage(res(html("<p>x</p>"), { xRobotsTag: "googlebot: nosnippet" }));
    expect(scoped.snippetControls.nosnippet).toBe(true);
    expect(snippet(scoped)?.score).toBe(0);
    expect(snippet(scoped)?.message).toContain("AI Overviews");
  });

  it("ignores nosnippet that is scoped to another crawler", () => {
    const r = analyzePage(res(html("<p>x</p>"), { xRobotsTag: "otherbot: nosnippet" }));
    expect(r.snippetControls.nosnippet).toBe(false);
    expect(snippet(r)?.score).toBe(1);
  });

  it.each([
    ["max-snippet:0", 0, 0],
    ["max-snippet: 20", 20, 0.5],
    ["max-snippet:49", 49, 0.5],
    ["max-snippet:50", 50, 1],
    ["max-snippet:-1", -1, 1],
    ["max-snippet:-1, max-snippet:10", 10, 0.5],
    ["googlebot: max-snippet:0", 0, 0],
    ["max-snippet:abc", null, 1],
  ])("%j → maxSnippet %s, score %s", (content, max, score) => {
    const r = analyzePage(res(html("<p>x</p>", `<meta name="robots" content="${content}">`)));
    expect(r.snippetControls.maxSnippet).toBe(max);
    expect(snippet(r)?.score).toBe(score);
  });

  it("gives half credit when data-nosnippet hides at least half of the main text", () => {
    const most = analyzePage(res(html(`<main><div data-nosnippet>${words(6)}</div><p>${words(4, "v")}</p></main>`)));
    expect(most.snippetControls.dataNosnippetElements).toBe(1);
    expect(snippet(most)?.score).toBe(0.5);
    const some = analyzePage(res(html(`<main><span data-nosnippet>${words(2)}</span><p>${words(8, "v")}</p></main>`)));
    expect(snippet(some)?.score).toBe(1);
    expect(snippet(some)?.message).toContain("1 element(s)");
  });
});

describe("analyzePage: content.rendering", () => {
  const rendering = (r: ReturnType<typeof analyzePage>) => byId(r, "content.rendering");

  it("flags a client-rendered app shell", () => {
    const r = analyzePage(res(fixture("spa-shell.html")));
    expect(r.rendering.clientRendered).toBe(true);
    expect(rendering(r)).toMatchObject({ score: 0, category: "geo", impact: "high" });
    expect(rendering(r)?.message).toContain("probably");
    expect(rendering(r)?.message).toContain("#root");
    expect(rendering(r)?.message).toContain("noscript");
    expect(rendering(r)?.fix).toContain("server");
  });

  it("passes a short page with many scripts, reports the weak signal and does not mark it as client-rendered", () => {
    const scripts = '<script src="/a.js"></script>'.repeat(5);
    const r = analyzePage(res(html(`<div id="app">Loading</div>${scripts}`)));
    // Only a strong signal sets clientRendered. A short server-rendered page can have many scripts.
    expect(r.rendering).toEqual({ clientRendered: false, signalStrength: "weak", signals: ["5 script elements"] });
    expect(rendering(r)?.score).toBe(1);
    expect(rendering(r)?.message).toContain("possibly needs JavaScript");
    expect(rendering(r)?.message).toContain("not proof");
  });

  it("does not count JSON data blocks as scripts", () => {
    const json = '<script type="application/ld+json">{"@type":"Thing"}</script>'.repeat(6);
    expect(rendering(analyzePage(res(html(`<p>Short page.</p>${json}`))))?.score).toBe(1);
  });

  it("passes a server-rendered page with an app root and many scripts", () => {
    const scripts = '<script src="/a.js"></script>'.repeat(8);
    const r = analyzePage(res(html(`<div id="__next"><main><p>${words(80)}</p></main></div><div id="root"></div>${scripts}`)));
    expect(r.rendering).toEqual({ clientRendered: false, signalStrength: "none", signals: [] });
    expect(rendering(r)?.score).toBe(1);
  });

  it("passes a short page without client-rendering signals", () => {
    expect(rendering(analyzePage(res(fixture("bad.html"))))?.score).toBe(1);
  });
});

describe("analyzePage: article checks", () => {
  it("does not treat a blog index with one <article> without <time> as article-like", () => {
    const r = analyzePage(res(html(`<h1>Blog</h1><article><h2>Post</h2><p>Teaser</p></article>`)));
    expect(r.pageType).not.toBe("article");
    expect(byId(r, "content.freshness")).toBeUndefined();
    expect(byId(r, "content.author")).toBeUndefined();
  });

  it("treats a single <article> with <time datetime> as article-like", () => {
    const r = analyzePage(res(html('<article><h1>Post</h1><time datetime="2026-02-01">1 Feb</time><p>x</p></article>')));
    expect(r.pageType).toBe("article");
    expect(r.dates).toEqual({ published: "2026-02-01T00:00:00.000Z", modified: null, source: "time" });
    expect(byId(r, "content.freshness")).toMatchObject({ score: 1, category: "geo", impact: "medium" });
  });

  it("reads the dates and the author of a complete article, and ignores dates outside the main content", () => {
    const r = analyzePage(res(fixture("article.html")));
    expect(r.dates).toEqual({
      published: "2026-01-15T09:00:00.000Z",
      modified: "2026-03-02T00:00:00.000Z",
      source: "time",
    });
    expect(r.author).toBe("Jane Doe");
    expect(r.authorSource).toBe("rel-author");
    expect(byId(r, "content.author")).toMatchObject({ score: 1, category: "geo", impact: "low" });
  });

  it("reads the article meta tags", () => {
    const head =
      '<meta property="article:published_time" content="2026-01-01T10:00:00Z"><meta property="article:modified_time" content="2026-04-01T10:00:00Z">';
    const r = analyzePage(res(html("<p>x</p>", head)));
    expect(r.pageType).toBe("article");
    expect(r.dates).toEqual({
      published: "2026-01-01T10:00:00.000Z",
      modified: "2026-04-01T10:00:00.000Z",
      source: "meta",
    });
  });

  it("fails freshness and author for an article without a date and a byline", () => {
    const r = analyzePage(res(html("<p>x</p>", '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article"}</script>')));
    expect(byId(r, "content.freshness")?.score).toBe(0);
    expect(byId(r, "content.author")?.score).toBe(0);
    expect(r.dates).toEqual({ published: null, modified: null, source: null });
    expect(r.author).toBeNull();
    expect(r.authorSource).toBeNull();
  });

  it.each([
    ['<span itemprop="author"><span itemprop="name">Ann Lee</span></span>', "", "Ann Lee"],
    ["<p>x</p>", '<meta name="author" content="Bo Chen">', "Bo Chen"],
    ['<div class="post-byline">By Cy Diaz</div>', "", "Cy Diaz"],
    ['<div class="author-box"> </div>', "", null],
  ])("finds the byline in %j", (body, head, author) => {
    const r = analyzePage(res(html(body, `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article"}</script>${head}`)));
    expect(r.author).toBe(author);
  });

  it("caps a long author name", () => {
    const head = `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article"}</script><meta name="author" content="${"x".repeat(500)}">`;
    const r = analyzePage(res(html("<p>x</p>", head)));
    expect(r.author?.length).toBe(100);
  });
});

describe("analyzePage: robots directives", () => {
  it("reads every robots meta tag, not only the first", () => {
    const head = '<meta name="robots" content="max-image-preview:large"><meta name="robots" content="noindex">';
    expect(analyzePage(res(html("<h1>x</h1>", head))).indexable).toBe(false);
  });

  it.each([
    ["noindex", true],
    ["none", true],
    ["googlebot: noindex", true],
    ["bingbot:none", true],
    ["max-image-preview:none", false],
    ["max-image-preview: none", false],
    ["max-snippet:-1", false],
    ["otherbot: noindex", false],
    ["nofollow", false],
  ])("isNoindex(%j) → %s", (d, expected) => {
    expect(isNoindex(d)).toBe(expected);
  });

  it("keeps a page with max-image-preview:none indexable", () => {
    const head = '<meta name="robots" content="index, follow, max-image-preview:none">';
    expect(analyzePage(res(html("<h1>x</h1>", head))).indexable).toBe(true);
  });

  it("parses an X-Robots-Tag with a long whitespace run in linear time", () => {
    const page = (n: number) => res(html("<h1>x</h1>"), { xRobotsTag: `a${" ".repeat(n)}:${" ".repeat(n)}x` });
    expect(growthRatio(page, analyzePage, 12_500)).toBeLessThan(LINEAR);
    expect(analyzePage(res(html(""), { xRobotsTag: "noindex , nofollow" })).indexable).toBe(false);
  });
});

describe("analyzePage: canonical", () => {
  it("resolves canonical against <base href>", () => {
    const page = res(
      html("<h1>x</h1>", '<base href="https://example.com/"><link rel="canonical" href="blog/post">'),
      { finalUrl: "https://example.com/blog/post" },
    );
    const r = analyzePage(page);
    expect(r.canonical).toBe("https://example.com/blog/post");
    expect(byId(r, "page.canonical")?.score).toBe(1);
  });

  it("does not accept a www canonical as a self-reference for the apex host", () => {
    const page = res(html("<h1>x</h1>", '<link rel="canonical" href="https://www.example.com/a">'), {
      finalUrl: "https://example.com/a",
    });
    expect(byId(analyzePage(page), "page.canonical")?.score).toBe(0.5);
  });

  it("parses a canonical with a long run of slashes in linear time", () => {
    const page = (n: number) =>
      res(html("<h1>x</h1>", `<link rel="canonical" href="https://a.dev/${"/".repeat(n)}x">`), {
        finalUrl: "https://a.dev/x",
      });
    expect(growthRatio(page, analyzePage, 12_500)).toBeLessThan(LINEAR);
    expect(trimTrailingSlashes("/a/b///")).toBe("/a/b");
    expect(trimTrailingSlashes("///")).toBe("");
  });
});

describe("analyzePage: headings", () => {
  it("counts image-only headings with their alt text", () => {
    const r = analyzePage(res(html('<h1><img src="logo.svg" alt="Acme"></h1><h2 aria-label="Pricing"></h2>')));
    expect(r.headingCounts).toMatchObject({ h1: 1, h2: 1 });
    expect(r.headings[0]).toEqual({ level: 1, text: "Acme" });
  });
});

const ARTICLE_HEAD = '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article"}</script>';
/** An article page with an H1, the header lines and a body. */
const articlePage = (header: string, body = "<p>Body text.</p>") =>
  res(html(`<article><h1>Post title</h1>${header}${body}</article>`, ARTICLE_HEAD));

describe("analyzePage: dates and byline in the article header text", () => {
  it("finds the plain-text date and the profile-link byline of a common blog layout", () => {
    const r = at(res(fixture("blog-post-text-byline.html"), { url: "https://example.com/blog/benchmark-agents" }));
    expect(r.pageType).toBe("article");
    expect(r.dates).toEqual({ published: "2026-10-28T00:00:00.000Z", modified: null, source: "text" });
    expect(r.author).toBe("Jane Doe");
    expect(r.authorSource).toBe("author-link");
    expect(byId(r, "content.freshness")).toMatchObject({ score: 1, category: "geo", impact: "medium" });
    expect(byId(r, "content.freshness")?.message).toContain("article text");
    expect(byId(r, "content.author")?.score).toBe(1);
    expect(byId(r, "content.structure")?.score).toBe(1);
  });

  it.each([
    ["Oct 28, 2026", "2026-10-28"],
    ["October 28, 2026", "2026-10-28"],
    ["Sept. 3, 2026", "2026-09-03"],
    ["28 October 2026", "2026-10-28"],
    ["28 Oct 2026", "2026-10-28"],
    ["1st March 2026", "2026-03-01"],
    ["2026-10-28", "2026-10-28"],
  ])("reads the header date %j", (text, day) => {
    const r = at(articlePage(`<p class="meta">Published ${text}</p>`));
    expect(r.dates.published).toBe(`${day}T00:00:00.000Z`);
    expect(r.dates.source).toBe("text");
  });

  it("ignores an ambiguous slash date and an impossible date", () => {
    expect(at(articlePage("<p>28/10/2026</p>")).dates.published).toBeNull();
    expect(at(articlePage("<p>Feb 30, 2026</p>")).dates.published).toBeNull();
  });

  it("ignores a date in the body text after the header region", () => {
    const filler = Array.from({ length: 9 }, (_, i) => `<p>Paragraph ${i}.</p>`).join("");
    expect(at(articlePage(filler, "<p>Oct 28, 2026</p>")).dates.published).toBeNull();
  });

  it("reads the date and the byline in a <header> that contains the H1", () => {
    const body = "<article><header><div><h1>Post</h1></div><p>By Ann Lee · 3 May 2026</p></header><p>x</p></article>";
    const r = at(res(html(body, ARTICLE_HEAD)));
    expect(r.dates.published).toBe("2026-05-03T00:00:00.000Z");
    expect(r).toMatchObject({ author: "Ann Lee", authorSource: "by-text" });
  });

  it("gives half credit to a date that is more than 2 years old", () => {
    const r = at(articlePage("<p>Jan 5, 2024</p>"));
    expect(byId(r, "content.freshness")?.score).toBe(0.5);
    expect(byId(r, "content.freshness")?.message).toContain("more than 2 years old");
    expect(byId(r, "content.freshness")?.fix).toContain("Update content");
    expect(byId(r, "content.freshness")?.fix).toContain("Show the publication date");
    expect(byId(at(articlePage("<p>Dec 5, 2024</p>")), "content.freshness")?.score).toBe(1);
  });

  it("scores the newest date, so an old article with a recent update is fresh", () => {
    const r = at(articlePage("<p>Published 2020-01-01, updated 2026-06-01</p>"));
    expect(r.dates).toEqual({
      published: "2020-01-01T00:00:00.000Z",
      modified: "2026-06-01T00:00:00.000Z",
      source: "text",
    });
    expect(byId(r, "content.freshness")?.score).toBe(1);
  });

  it("reads the dates of a JSON-LD Article when the page shows no date", () => {
    const head = ld({
      "@context": "https://schema.org",
      "@graph": [
        { "@type": "WebSite", name: "x" },
        { "@type": "BlogPosting", datePublished: "2026-02-01", dateModified: "2026-05-01" },
      ],
    });
    const r = at(res(html("<h1>Post</h1><p>x</p>", head)));
    expect(r.dates).toEqual({
      published: "2026-02-01T00:00:00.000Z",
      modified: "2026-05-01T00:00:00.000Z",
      source: "jsonld",
    });
    expect(byId(r, "content.freshness")?.score).toBe(1);
  });

  it("ignores a broken JSON-LD block and the dates of a site or publisher entity", () => {
    const head = `<script type="application/ld+json">{broken</script>${ld({ "@type": "Organization", datePublished: "2026-02-01" })}`;
    expect(at(res(html("<h1>Post</h1>", ARTICLE_HEAD + head))).dates.source).toBeNull();
  });

  it("finds a 'By <Name>' line and stops the name at a word such as 'on'", () => {
    expect(at(articlePage("<p>By Maria Garcia on 3 May 2026</p>")).author).toBe("Maria Garcia");
    expect(at(articlePage("<p>Words by the team</p>")).author).toBeNull();
  });

  it.each(["/author/jane", "/authors/jane", "/team/jane", "/people/jane", "/profile/jane", "/community/profiles/7"])(
    "finds an author link to %s in the header region",
    (href) => {
      const r = at(articlePage(`<div><a href="${href}">Jane Doe</a></div>`));
      expect(r).toMatchObject({ author: "Jane Doe", authorSource: "author-link" });
    },
  );

  it("reads a <time datetime> in the header of the article, but not in a site-wide header or a nav", () => {
    const post = (header: string) =>
      at(res(html(`<header role="banner"><time datetime="2020-01-01">old</time></header>${header}<div class="post"><p>x</p></div><div class="post"><p>y</p></div>`, ARTICLE_HEAD)));
    const entry = post('<header class="entry-header"><h1>Post</h1><time datetime="2026-10-01T09:00:00Z">1 October</time></header>');
    expect(entry.dates).toEqual({ published: "2026-10-01T09:00:00.000Z", modified: null, source: "time" });
    const site = post('<header><nav><a href="/">Home</a><time datetime="2026-10-01">today</time></nav><h1>Post</h1></header>');
    expect(site.dates.published).toBeNull();
  });

  it("takes an author link only when its text looks like a person name", () => {
    expect(at(articlePage('<div><a href="/author/jane">More posts</a></div>')).author).toBeNull();
    expect(at(articlePage('<div><a href="/author/jane">jane</a></div>')).author).toBeNull();
    expect(at(articlePage('<div><a href="/author/jane"><bdi>Jane Doe</bdi></a></div>')).author).toBe("Jane Doe");
  });

  it("finds the author link after a long menu of other links in the article header", () => {
    const tags = Array.from({ length: 80 }, (_, i) => `<li><a href="/tag/t${i}/">Tag ${i}</a></li>`).join("");
    const page = `<main><header><ul>${tags}</ul><h1>Post</h1><p><a href="/author/jane-doe/">Jane Doe</a></p></header><p>x</p></main>`;
    expect(at(res(html(page, ARTICLE_HEAD)))).toMatchObject({ author: "Jane Doe", authorSource: "author-link" });
  });

  it("counts the links of a byline class element in linear time", () => {
    const make = (n: number) => res(html(`<div class="author">${"<span><a href='/x'>x</a></span>".repeat(n)}</div><article><h1>P</h1></article>`, ARTICLE_HEAD));
    expect(growthRatio(make, (p: ReturnType<typeof res>) => analyzePage(p, undefined, NOW), 4_000)).toBeLessThan(LINEAR);
  });

  it("does not take a navigation with an author class and many links as the byline", () => {
    const links = Array.from({ length: 8 }, (_, i) => `<a href="/blog/a${i}">Author ${i}</a>`).join("");
    const r = at(res(html(`<nav class="author-list">${links}</nav><article><h1>Post</h1><p>x</p></article>`, ARTICLE_HEAD)));
    expect(r.author).toBeNull();
    expect(byId(r, "content.author")?.score).toBe(0);
  });

  it("does not take a long text in an author class as the byline", () => {
    const r = at(res(html(`<div class="author-bio">${"word ".repeat(30)}</div>`, ARTICLE_HEAD)));
    expect(r.author).toBeNull();
  });

  it("reads the byline and the date from short header lines only", () => {
    const long = `<p>By Ann Lee, Oct 28, 2026. ${"word ".repeat(80)}</p>`;
    const r = at(articlePage(long));
    expect(r.author).toBeNull();
    expect(r.dates.published).toBeNull();
  });
});

describe("analyzePage: content.structure", () => {
  const structure = (r: ReturnType<typeof analyzePage>) => byId(r, "content.structure");

  it("passes main content with a list, a table or a question heading with an answer", () => {
    const list = at(res(html(`<main><p>${words(160)}</p><ul><li>One step</li><li>Two steps</li></ul></main>`)));
    expect(structure(list)).toMatchObject({ score: 1, category: "geo", impact: "low" });
    expect(structure(list)?.message).toContain("1 list(s)");
    expect(list.structure).toEqual({ lists: 1, tables: 0, questionHeadings: 0 });

    const table = at(res(html(`<main><p>${words(160)}</p><table><tr><td>a</td></tr><tr><td>b</td></tr></table></main>`)));
    expect(table.structure.tables).toBe(1);
    expect(structure(table)?.score).toBe(1);

    const faq = at(res(html(`<main><h2>What is GEO?</h2><p>${words(160)}</p></main>`)));
    expect(faq.structure.questionHeadings).toBe(1);
    expect(structure(faq)?.message).toContain("question heading");
  });

  it("fails main content without a list, a table or a question heading with an answer", () => {
    const links = '<ul><li><a href="/a">A</a></li><li><a href="/b">B</a></li></ul>';
    const r = at(res(html(`<main><h2>What is GEO?</h2><div>${words(160)}</div>${links}</main>`)));
    expect(r.structure).toEqual({ lists: 0, tables: 0, questionHeadings: 0 });
    expect(structure(r)?.score).toBe(0);
    expect(structure(r)?.fix).toContain("lists, tables");
  });

  it("does not apply to main content with fewer than 150 words", () => {
    expect(structure(at(res(html(`<main><p>${words(149)}</p></main>`))))).toBeUndefined();
  });
});

describe("analyzePage: evidence checks", () => {
  // An article page: the evidence checks apply to articles with at least 150 words.
  const page = (extra: string, url?: string) =>
    at(res(html(`<main><p>${words(160)}</p>${extra}</main>`, ARTICLE_HEAD), url ? { url } : {}));
  const score = (r: ReturnType<typeof analyzePage>, id: string) => byId(r, id)?.score;

  it("passes the good fixture on all three checks", () => {
    const r = at(res(fixture("good.html")));
    expect(r.evidence).toEqual({
      externalSources: 2,
      // The sources are registrable domains: developers.google.com counts as google.com.
      sourceHosts: ["arxiv.org", "google.com"],
      statistics: 3,
      statisticExamples: ["40%", "30%", "2 KB"],
      quotations: 1,
    });
    for (const id of ["content.citations", "content.statistics", "content.quotations"]) expect(score(r, id)).toBe(1);
  });

  it("scores content.citations by the number of external sites", () => {
    const one = page('<p><a href="https://arxiv.org/abs/1">study</a> <a href="https://arxiv.org/abs/2">again</a></p>');
    expect(one.evidence.externalSources).toBe(1);
    expect(byId(one, "content.citations")).toMatchObject({ score: 0.5, category: "geo", impact: "medium" });
    expect(byId(one, "content.citations")?.message).toContain("arxiv.org");
    const two = page('<p><a href="https://arxiv.org/abs/1">study</a> <a href="https://www.w3.org/TR/">spec</a></p>');
    expect(two.evidence.sourceHosts).toEqual(["arxiv.org", "w3.org"]);
    expect(score(two, "content.citations")).toBe(1);
    const none = page("<p>No links.</p>");
    expect(score(none, "content.citations")).toBe(0);
    expect(byId(none, "content.citations")?.fix).toContain("primary sources");
  });

  it("does not count share links, same-site links, links without text or links outside the main content", () => {
    const links = [
      '<a href="https://twitter.com/intent/tweet?url=x">Tweet</a>',
      '<a href="https://x.com/intent/post">Post</a>',
      '<a href="https://www.facebook.com/sharer/sharer.php?u=x">Share</a>',
      '<a href="https://www.linkedin.com/sharing/share-offsite/?url=x">Share</a>',
      '<a href="https://reddit.com/submit?url=x">Submit</a>',
      '<a href="mailto:a@b.org">Mail</a>',
      '<a href="tel:+356123">Call</a>',
      '<a href="javascript:void(0)">Run</a>',
      '<a href="https://www.example.com/other">Same site</a>',
      '<a href="/relative">Relative</a>',
      '<a href="https://arxiv.org/abs/1"><img src="a.png"></a>',
    ].join(" ");
    const r = at(
      res(html(`<nav><a href="https://w3.org/">W3C</a></nav><main><p>${words(160)}</p><p>${links}</p></main>`)),
    );
    expect(r.evidence.externalSources).toBe(0);
    expect(r.evidence.sourceHosts).toEqual([]);
  });

  it("lists at most 10 source hosts", () => {
    const links = Array.from({ length: 12 }, (_, i) => `<a href="https://s${i}.org/">s${i}</a>`).join(" ");
    const r = page(`<p>${links}</p>`);
    expect(r.evidence.externalSources).toBe(12);
    expect(r.evidence.sourceHosts).toHaveLength(10);
    expect(byId(r, "content.citations")?.message).toContain("s4.org.");
  });

  it("scores content.statistics by the number of numeric facts", () => {
    const two = page("<p>Revenue grew 12% to €4.5 million.</p>");
    expect(two.evidence.statistics).toBe(2);
    expect(two.evidence.statisticExamples).toEqual(["12%", "€4.5 million"]);
    expect(byId(two, "content.statistics")).toMatchObject({ score: 0.5, category: "geo", impact: "medium" });
    const three = page("<p>Pages load in 250 ms for 1,200 users and cost $20 a month.</p>");
    expect(three.evidence.statistics).toBe(3);
    expect(score(three, "content.statistics")).toBe(1);
    expect(byId(three, "content.statistics")?.message).toContain('"250 ms"');
  });

  it("does not count a year or a plain number as a statistic", () => {
    const r = page("<p>In 2026 we wrote 3 posts about version 2.0 in room 101.</p>");
    expect(r.evidence.statistics).toBe(0);
    expect(score(r, "content.statistics")).toBe(0);
    expect(byId(r, "content.statistics")?.fix).toContain("specific numbers");
  });

  it("caps the statistics count and the examples", () => {
    const r = page(`<p>${Array.from({ length: 80 }, (_, i) => `${i + 1}%`).join(" ")}</p>`);
    expect(r.evidence.statistics).toBe(50);
    expect(r.evidence.statisticExamples).toEqual(["1%", "2%", "3%"]);
    expect(byId(r, "content.statistics")?.message).toContain("50 or more");
  });

  it("scores content.quotations by quotations with at least 5 words", () => {
    const quote = page("<blockquote><p>Answer engines prefer sources they can attribute.</p></blockquote>");
    expect(quote.evidence.quotations).toBe(1);
    expect(byId(quote, "content.quotations")).toMatchObject({ score: 1, category: "geo", impact: "medium" });
    const nested = page("<blockquote>She said <q>cite the primary source every time</q> twice.</blockquote>");
    expect(nested.evidence.quotations).toBe(1);
    expect(page("<p><q>one two three four five</q></p>").evidence.quotations).toBe(1);
    const short = page("<blockquote>Too short.</blockquote><q>Four words only here</q>");
    expect(short.evidence.quotations).toBe(0);
    expect(score(short, "content.quotations")).toBe(0);
    expect(byId(short, "content.quotations")?.fix).toContain("<blockquote>");
  });

  it("does not apply to an article with fewer than 150 words", () => {
    const extra = '<p>40% of <a href="https://arxiv.org/">x</a></p><blockquote>one two three four five</blockquote>';
    const r = at(res(html(`<main><p>${words(140)}</p>${extra}</main>`, ARTICLE_HEAD)));
    for (const id of ["content.citations", "content.statistics", "content.quotations"]) expect(byId(r, id)).toBeUndefined();
    expect(r.evidence.externalSources).toBe(1);
  });
});

describe("analyzePage: Bing robots controls", () => {
  it("reads noindex and nosnippet from the bingbot meta tag and from a bingbot-scoped X-Robots-Tag", () => {
    const noindex = analyzePage(res(html("<p>x</p>", '<meta name="bingbot" content="noindex">')));
    expect(noindex.indexable).toBe(false);
    expect(noindex.robots).toContain("noindex");
    const nosnippet = analyzePage(res(html("<p>x</p>", '<meta name="BingBot" content="nosnippet">')));
    expect(nosnippet.snippetControls.nosnippet).toBe(true);
    expect(analyzePage(res(html("<p>x</p>"), { xRobotsTag: "bingbot: noindex" })).indexable).toBe(false);
  });

  const snippetOf = (head: string, over: Parameters<typeof res>[1] = {}) => {
    const r = analyzePage(res(html("<p>x</p>", head), over));
    return { controls: r.snippetControls, check: byId(r, "page.snippet") };
  };
  const bingWeight = ANSWER_CRAWLERS["Bingbot"]!.weight;
  const totalWeight = Object.values(ANSWER_CRAWLERS).reduce((sum, c) => sum + c.weight, 0);

  it("takes the share of Bing in the answer weights from the crawler table", () => {
    expect(BING_ANSWER_SHARE).toBeCloseTo(bingWeight / totalWeight);
    expect(BING_ANSWER_SHARE).toBeGreaterThan(0);
  });

  it("removes the full share of Bing for noarchive, for Bingbot or for all crawlers", () => {
    const expected = Math.round((1 - BING_ANSWER_SHARE) * 100) / 100;
    for (const head of ['<meta name="robots" content="noarchive">', '<meta name="bingbot" content="noarchive">']) {
      const { controls, check } = snippetOf(head);
      expect(controls.noarchive).toBe(true);
      expect(check?.score).toBe(expected);
      expect(check?.message).toContain("Copilot answers");
      expect(check?.fix).toContain("Remove noarchive");
      expect(check?.fix).toContain("Copilot answers");
    }
    expect(snippetOf("", { xRobotsTag: "bingbot: noarchive" }).check?.score).toBe(expected);
  });

  it("removes half the share of Bing for nocache, also with noarchive, because Bing then applies nocache", () => {
    const expected = Math.round((1 - BING_ANSWER_SHARE / 2) * 100) / 100;
    const nocache = snippetOf('<meta name="robots" content="nocache">');
    expect(nocache.check?.score).toBe(expected);
    expect(nocache.check?.message).toContain("limits Copilot answers to the URL, the title and the snippet");
    expect(nocache.check?.fix).toContain("Remove nocache");
    const both = snippetOf('<meta name="bingbot" content="noarchive"><meta name="robots" content="nocache">');
    expect(both.controls).toMatchObject({ noarchive: true, nocache: true });
    expect(both.check?.score).toBe(expected);
    expect(both.check?.message).toContain("noarchive for Bingbot and nocache for all robots (Bing applies it)");
    expect(both.check?.fix).toContain("Remove noarchive and nocache");
  });

  it("starts the message with the Bing directive that costs points", () => {
    const noarchive = snippetOf('<meta name="robots" content="noarchive">').check?.message ?? "";
    expect(noarchive.startsWith("The robots directive noarchive for all robots (Bing applies it) keeps the page out of Bing Copilot answers")).toBe(true);
    expect(noarchive).toContain("The other directives permit snippets.");
    expect(snippetOf('<meta name="robots" content="nocache">').check?.message.startsWith("The robots directive nocache")).toBe(true);
    expect(snippetOf("").check?.message).toBe("The robots directives permit snippets.");
  });

  it("ignores noarchive and nocache for Googlebot only", () => {
    for (const { controls, check } of [
      snippetOf('<meta name="googlebot" content="noarchive, nocache">'),
      snippetOf("", { xRobotsTag: "googlebot: noarchive" }),
    ]) {
      expect(controls).toMatchObject({ noarchive: false, nocache: false });
      expect(check?.score).toBe(1);
      expect(check?.message).not.toContain("Copilot");
    }
  });

  it("keeps the lower score of nosnippet, max-snippet and data-nosnippet", () => {
    expect(snippetOf('<meta name="robots" content="nosnippet, noarchive">').check?.score).toBe(0);
    const short = snippetOf('<meta name="robots" content="max-snippet:10, noarchive">').check;
    expect(short?.score).toBe(0.5);
    expect(short?.message).toContain("Copilot answers");
    expect(short?.fix).toContain("Remove noarchive");
  });

  it("does not name Copilot for a page without Bing directives", () => {
    const { check } = snippetOf("");
    expect(check?.score).toBe(1);
    expect(check?.message).not.toContain("Copilot");
  });
});

describe("analyzePage: content.rendering fix", () => {
  it("names the answer crawlers that do not run JavaScript and the crawlers that do", () => {
    const fix = byId(analyzePage(res(fixture("spa-shell.html"))), "content.rendering")?.fix ?? "";
    for (const bot of ["OAI-SearchBot", "Claude-SearchBot", "PerplexityBot", "Googlebot", "Applebot"]) {
      expect(fix).toContain(bot);
    }
    expect(fix).not.toContain("GPTBot");
    expect(fix).not.toContain("ClaudeBot");
  });
});
