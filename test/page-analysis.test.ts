import { describe, expect, it } from "vitest";
import { loadHtml } from "../src/html/parse.js";
import { isNameLike, nameFromByline } from "../src/page/byline.js";
import { countInlineQuotes, isCallout } from "../src/page/evidence.js";
import { parseIso8601 } from "../src/iso8601.js";
import { PROSE_ARTICLE_MIN_WORDS, classifyPage } from "../src/page/page-type.js";
import { analyzePage, evidenceApplies } from "../src/tools/check-page.js";
import { fixture, growthRatio, html, LINEAR, ld, res } from "./helpers.js";

const byId = (r: ReturnType<typeof analyzePage>, id: string) => r.checks.find((c) => c.id === id);
/** The fixed reference time of the tests: 1 November 2026. */
const NOW = Date.UTC(2026, 10, 1);
const at = (page: ReturnType<typeof res>) => analyzePage(page, undefined, NOW);
const words = (n: number, prefix = "w") => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(" ");
const EVIDENCE_IDS = ["content.citations", "content.statistics", "content.quotations"];
const ARTICLE_IDS = ["content.freshness", "content.author"];
const ARTICLE_HEAD = '<meta property="og:type" content="article">';

describe("page type", () => {
  const typeOf = (body: string, url: string, head = "") => classifyPage(loadHtml(html(body, head)), url).type;

  it("classifies a docs page with one <article>, a <time datetime> and og:type=article as docs", () => {
    const r = at(res(fixture("docs-page.html"), { url: "https://example.com/docs/feature-toggles" }));
    expect(r.pageType).toBe("docs");
    expect(r.pageTypeReason).toContain("/docs");
    expect(r.pageType).not.toBe("article");
    for (const id of [...EVIDENCE_IDS, ...ARTICLE_IDS]) expect(byId(r, id)).toBeUndefined();
    // The structure checks still apply to documentation.
    expect(byId(r, "content.structure")?.score).toBe(1);
  });

  it.each([
    ["/docs/a", "docs"],
    ["/en/guide/setup", "docs"],
    ["/guides/x", "docs"],
    ["/reference/cli", "docs"],
    ["/api/v2/users", "docs"],
    ["/manual/intro", "docs"],
    ["/handbook/values", "docs"],
    ["/learn/basics", "docs"],
    ["/en-US/docs/Web/HTML", "docs"],
    ["/fr/guide/setup", "docs"],
    ["/tutorials/first-app", "article"],
    ["/blog/api-design", "article"],
    ["/blog/docs/tips", "article"],
    ["/web/api/fetch", "article"],
  ])("classifies the path %s of an og:type=article page as %s", (path, type) => {
    expect(typeOf("<p>x</p>", `https://example.com${path}`, ARTICLE_HEAD)).toBe(type);
  });

  it.each([
    ["https://docs.example.com/payments", "docs"],
    ["https://developer.example.com/x", "docs"],
    ["https://developers.example.com/x", "docs"],
    ["https://dev.example.com/x", "docs"],
    ["https://dev.to/jane/a-post", "article"],
    ["https://developer.example.com/blog/release", "article"],
    ["https://devices.example.com/x", "article"],
  ])("classifies the host of %s as %s", (url, type) => {
    expect(typeOf("<p>x</p>", url, ARTICLE_HEAD)).toBe(type);
  });

  it("reads the JSON-LD type: TechArticle is docs, NewsArticle is article, CollectionPage is index", () => {
    const url = "https://example.com/x";
    expect(typeOf("<p>x</p>", url, ld({ "@type": "TechArticle" }))).toBe("docs");
    expect(typeOf("<p>x</p>", url, ld({ "@type": "APIReference" }))).toBe("docs");
    expect(typeOf("<p>x</p>", url, ld({ "@type": "NewsArticle" }))).toBe("article");
    expect(typeOf("<p>x</p>", url, ld({ "@type": "CollectionPage" }))).toBe("index");
    expect(typeOf("<p>x</p>", url, ld({ "@graph": [{ "@type": "ItemList" }] }))).toBe("index");
    const two = ld([{ "@type": "BlogPosting" }, { "@type": "BlogPosting" }]);
    expect(typeOf("<p>x</p>", url, two)).toBe("index");
  });

  it("classifies the site root and a locale root as home", () => {
    expect(typeOf("<p>x</p>", "https://example.com/", ARTICLE_HEAD)).toBe("home");
    expect(typeOf("<p>x</p>", "https://www.example.co.uk/", ARTICLE_HEAD)).toBe("home");
    expect(classifyPage(loadHtml('<html lang="en"><body><p>x</p></body></html>'), "https://example.com/en").type).toBe("home");
  });

  it("does not classify the root of a subdomain as home: a list of posts there is an index", () => {
    expect(typeOf("<p>x</p>", "https://blog.example.com/", ARTICLE_HEAD)).toBe("article");
    const r = at(res(fixture("news-index.html"), { url: "https://blog.example.com/" }));
    expect(r.pageType).toBe("index");
    expect(r.linkList).toBe(true);
  });

  it("classifies a tutorial index as index, and a tutorial with a date and a byline as article", () => {
    const list = Array.from({ length: 12 }, (_, i) => `<li><a href="/tutorials/t${i}">Tutorial number ${i}</a></li>`).join("");
    expect(typeOf(`<main><h1>Tutorials</h1><ul>${list}</ul></main>`, "https://example.com/tutorials")).toBe("index");
    const post = `<main><h1>Set up tests</h1><p>By <a href="/community/profiles/7">Jane Doe</a></p><p>Oct 28, 2026</p><p>${words(320)}</p></main>`;
    const r = classifyPage(loadHtml(html(post)), "https://example.com/tutorials/set-up-tests");
    expect(r.type).toBe("article");
    expect(r.reason).toContain("byline");
  });

  it("classifies a page with a date, a byline and 300 words of prose as article, but not without one of them", () => {
    const url = "https://example.com/2026/my-post";
    const dated = '<p><time datetime="2026-10-28">28 October</time></p>';
    const byline = '<p class="byline">By Jane Doe</p>';
    const page = (...parts: string[]) => classifyPage(loadHtml(html(`<main><h1>Post</h1>${parts.join("")}</main>`)), url).type;
    expect(page(byline, dated, `<p>${words(320)}</p>`)).toBe("article");
    expect(page(dated, `<p>${words(320)}</p>`)).toBe("other");
    expect(page(byline, `<p>${words(320)}</p>`)).toBe("other");
    expect(page(byline, dated, `<p>${words(250)}</p>`)).toBe("other");
    // A <meta name="author"> is often the site name, so it is not a byline for this rule.
    const metaOnly = classifyPage(loadHtml(html(`<main>${dated}<p>${words(320)}</p></main>`, '<meta name="author" content="Acme Inc">')), url);
    expect(metaOnly.type).toBe("other");
    // Link text of a quarter of the words or more is not prose.
    const links = Array.from({ length: 15 }, (_, i) => `<a href="/p${i}">${words(10, `l${i}`)}</a>`).join(" ");
    expect(page(byline, dated, `<p>${words(300)} ${links}</p>`)).toBe("other");
  });

  it("names the minimum number of prose words in the reason of the prose rule", () => {
    const body = `<main><h1>Post</h1><p class="byline">By Jane Doe</p><p><time datetime="2026-10-28">28 October</time></p><p>${words(320)}</p></main>`;
    const r = classifyPage(loadHtml(html(body)), "https://example.com/2026/my-post");
    expect(r.reason).toContain(`at least ${PROSE_ARTICLE_MIN_WORDS} words of prose`);
  });

  it("classifies a product page from JSON-LD Product or Offer, or og:type product", () => {
    const url = "https://shop.example.com/products/shoe";
    expect(typeOf("<p>x</p>", url, ld({ "@type": "Product", name: "Shoe" }))).toBe("product");
    expect(typeOf("<p>x</p>", url, ld({ "@graph": [{ "@type": "BreadcrumbList" }, { "@type": "ProductGroup" }] }))).toBe("product");
    expect(typeOf("<p>x</p>", url, ld({ "@type": "Offer", price: "75" }))).toBe("product");
    expect(typeOf("<p>x</p>", url, '<meta property="og:type" content="product">')).toBe("product");
    expect(typeOf("<p>x</p>", url, '<meta property="og:type" content="product.item">')).toBe("product");
    // A nested Product (the subject of a review) does not make the page a product page.
    expect(typeOf("<p>x</p>", url, ld({ "@type": "Review", itemReviewed: { "@type": "Product" } }))).toBe("other");
  });

  it("does not apply the evidence, date and byline checks to a product page", () => {
    const body = `<main><h1>Shoe</h1><p class="byline">By Jane Doe</p><p>Oct 28, 2026</p><p>${words(400)}</p></main>`;
    const r = at(res(html(body, ld({ "@type": "Product", name: "Shoe" })), { url: "https://shop.example.com/products/shoe" }));
    expect(r.pageType).toBe("product");
    for (const id of [...EVIDENCE_IDS, ...ARTICLE_IDS]) expect(byId(r, id)).toBeUndefined();
  });

  it("returns the link density of the main content", () => {
    const c = classifyPage(loadHtml(html('<main><p>one two <a href="/x">three four</a></p></main>')), "https://example.com/a");
    expect(c.density).toEqual({ links: 1, linkWords: 2, words: 4 });
  });

  it("marks a NewsArticle as news, and a news story has no content.structure check", () => {
    const news = at(res(html(`<main><p>${words(400)}</p></main>`, ld({ "@type": "NewsArticle" })), { url: "https://example.com/n/1" }));
    expect(news.pageType).toBe("article");
    expect(byId(news, "content.structure")).toBeUndefined();
    expect(classifyPage(loadHtml(html("<p>x</p>", ld({ "@type": "ReportageNewsArticle" }))), null).news).toBe(true);
    const blog = at(res(html(`<main><p>${words(400)}</p></main>`, ld({ "@type": "BlogPosting" })), { url: "https://example.com/b/1" }));
    expect(byId(blog, "content.structure")).toBeDefined();
  });

  it("classifies a link aggregator page as index, and the relative times and comment counts do not count", () => {
    const r = at(res(fixture("news-index.html"), { url: "https://news.example.com/news?p=2" }));
    expect(r.pageType).toBe("index");
    expect(r.pageTypeReason).toContain("links");
    for (const id of [...EVIDENCE_IDS, ...ARTICLE_IDS]) expect(byId(r, id)).toBeUndefined();
    expect(r.evidence.statistics).toBe(0);
  });

  it("does not ask a list of links for depth, sections or a list", () => {
    const index = at(res(fixture("news-index.html"), { url: "https://news.example.com/news?p=2" }));
    expect(index.linkList).toBe(true);
    expect(byId(index, "content.sections")).toBeUndefined();
    expect(byId(index, "content.structure")).toBeUndefined();
    expect(byId(index, "content.depth")).toBeUndefined();
    const home = at(res(fixture("news-index.html"), { url: "https://www.example.com/" }));
    expect(home.pageType).toBe("home");
    expect(home.linkList).toBe(true);
    expect(byId(home, "content.sections")).toBeUndefined();
    expect(byId(home, "content.depth")).toBeUndefined();
  });

  it("classifies a blog index of link cards in one <article> with a <time> as index", () => {
    const r = at(res(fixture("blog-cards.html"), { url: "https://example.com/blog" }));
    expect(r.pageType).toBe("index");
    expect(r.pageType).not.toBe("article");
  });

  it("classifies the blog index fixture with CollectionPage markup as index", () => {
    expect(at(res(fixture("blog-index.html"), { url: "https://example.com/blog/" })).pageType).toBe("index");
  });

  it("classifies a page without signals as other, and an article fixture as article", () => {
    expect(typeOf(`<p>${words(50)}</p>`, "https://example.com/products/x")).toBe("other");
    expect(at(res(fixture("good.html"))).pageType).toBe("article");
  });

  it("applies the evidence checks to an article with 150 words only", () => {
    expect(evidenceApplies("article", 150)).toBe(true);
    expect(evidenceApplies("article", 149)).toBe(false);
    for (const t of ["docs", "product", "index", "home", "other"] as const) expect(evidenceApplies(t, 5_000)).toBe(false);
    const other = at(res(html(`<main><p>${words(320)}</p></main>`), { url: "https://example.com/pricing" }));
    expect(other.pageType).toBe("other");
    for (const id of [...EVIDENCE_IDS, ...ARTICLE_IDS]) expect(byId(other, id)).toBeUndefined();
  });
});

describe("evidence extraction", () => {
  const news = () => at(res(fixture("news-article.html"), { url: "https://www.example.co.uk/news/night-bus" }));

  it("counts external registrable domains only, and ignores own subdomains, social profiles and links outside prose", () => {
    const r = news();
    expect(r.evidence.sourceHosts).toEqual(["example-city.org", "example-lab.net"]);
    expect(r.evidence.externalSources).toBe(2);
    expect(byId(r, "content.citations")?.score).toBe(1);
  });

  it("counts inline attributed quotes, and ignores embedded posts and callouts", () => {
    const r = news();
    expect(r.evidence.quotations).toBe(2);
    expect(byId(r, "content.quotations")).toMatchObject({ score: 1, impact: "medium" });
  });

  it("reads the author names from the JSON-LD Article when the page has no other byline markup", () => {
    const r = news();
    expect(r).toMatchObject({ pageType: "article", author: "Jane Doe, John Roe", authorSource: "jsonld" });
  });

  it.each([
    ["https://www.facebook.com/example", true],
    ["https://x.com/example/status/1", true],
    ["https://www.instagram.com/example", true],
    ["https://www.tiktok.com/@example", true],
    ["https://www.threads.net/@example", true],
    ["https://www.youtube.com/@example", true],
    ["https://www.youtube.com/channel/UC1", true],
    ["https://mastodon.example/share?text=x", true],
    ["https://www.youtube.com/watch?v=abc", false],
    ["https://github.com/example/repo", false],
  ])("treats a link to %s as a non-source: %s", (href, excluded) => {
    const r = at(res(html(`<main><p>${words(160)}</p><p><a href="${href}">link</a></p></main>`, ARTICLE_HEAD)));
    expect(r.evidence.externalSources).toBe(excluded ? 0 : 1);
  });

  const sourcesOn = (pageUrl: string, hrefs: string[]) => {
    const links = hrefs.map((h) => `<p><a href="${h}">link</a></p>`).join("");
    return at(res(html(`<main><p>${words(160)}</p>${links}</main>`, ARTICLE_HEAD), { url: pageUrl })).evidence;
  };

  it("counts a site of a different owner with the same label as an external source", () => {
    expect(sourcesOn("https://www.cancer.org/a", ["https://www.cancer.gov/x"]).sourceHosts).toEqual(["cancer.gov"]);
    expect(sourcesOn("https://www.nature.com/a", ["https://www.nature.org/x"]).externalSources).toBe(1);
    expect(sourcesOn("https://mysite.vercel.app/a", ["https://mysite.com/x"]).externalSources).toBe(1);
    expect(sourcesOn("https://www.news.com.au/a", ["https://www.news.com/x"]).externalSources).toBe(1);
  });

  it("does not count a country site of the same brand as an external source", () => {
    expect(sourcesOn("https://www.bbc.co.uk/news/a", ["https://www.bbc.com/x"]).externalSources).toBe(0);
  });

  it("counts the Wikimedia sites as one source, and not as a source on a Wikimedia page", () => {
    const wiki = ["https://en.wikipedia.org/wiki/A", "https://en.wiktionary.org/wiki/b", "https://commons.wikimedia.org/x"];
    expect(sourcesOn("https://example.com/a", wiki)).toMatchObject({ externalSources: 1, sourceHosts: ["wikipedia.org"] });
    expect(sourcesOn("https://en.wikibooks.org/wiki/A", wiki).externalSources).toBe(0);
  });

  it("counts links in list items, table cells and captions, but not in a plain <div>", () => {
    const cells =
      '<ul><li><a href="https://a.example-a.org/">a</a></li></ul><table><tr><td><a href="https://b.example-b.net/">b</a></td></tr></table>' +
      '<figure><figcaption><a href="https://c.example-c.edu/">c</a></figcaption></figure><div><a href="https://d.example-d.info/">d</a></div>';
    const r = at(res(html(`<main><p>${words(160)}</p>${cells}</main>`, ARTICLE_HEAD)));
    expect(r.evidence.sourceHosts).toEqual(["example-a.org", "example-b.net", "example-c.edu"]);
  });

  it("counts an inline quote with an attribution before or after it, and ignores a short or unattributed quote", () => {
    expect(countInlineQuotes('"We will open the new line in the spring of next year," said the director.')).toBe(1);
    expect(countInlineQuotes("According to the report, “most riders use the service at least twice a week”.")).toBe(1);
    expect(countInlineQuotes("She told reporters: «the plan has the support of all the members here».")).toBe(1);
    expect(countInlineQuotes('"Too short," she said.')).toBe(0);
    expect(countInlineQuotes('The sign read "No entry for vehicles after eight in the evening, all week".')).toBe(0);
  });

  it("finds inline quotes in linear time", () => {
    const opens = (n: number) => `said ${"“".repeat(n)}`;
    const pairs = (n: number) => `${'"a" '.repeat(n)} said`;
    expect(growthRatio(opens, countInlineQuotes, 50_000)).toBeLessThan(LINEAR);
    expect(growthRatio(pairs, countInlineQuotes, 50_000)).toBeLessThan(LINEAR);
  });

  it.each([
    ['<blockquote class="twitter-tweet">', true],
    ['<blockquote class="instagram-media">', true],
    ['<blockquote class="markdown-alert markdown-alert-warning">', true],
    ['<blockquote class="admonition tip">', true],
    ['<blockquote role="note">', true],
    ['<blockquote class="pull-quote">', false],
    ["<blockquote>", false],
  ])("isCallout(%j) is %s", (tag, callout) => {
    const $ = loadHtml(`${tag}<p>x</p></blockquote>`);
    expect(isCallout($("blockquote").get(0) as never)).toBe(callout);
  });
});

describe("byline", () => {
  it.each([
    ["<p>Posted by Ann Lee</p>", "Ann Lee"],
    ["<p>Written by Maria Garcia, 3 May 2026</p>", "Maria Garcia"],
    ["<p>By Ludwig van Beethoven</p>", "Ludwig van Beethoven"],
    ["<p>Story by the newsroom</p>", null],
  ])("reads the header line %j", (line, author) => {
    const r = at(res(html(`<article><h1>Post</h1>${line}<p>Body.</p></article>`, ARTICLE_HEAD)));
    expect(r.author).toBe(author);
  });

  it("does not take a call to action in an author-sidebar class as the byline", () => {
    const body = '<div class="author-sidebar">Subscribe Now</div><div class="author">Follow Us</div><article><h1>Post</h1><p>x</p></article>';
    expect(at(res(html(body, ARTICLE_HEAD))).author).toBeNull();
  });

  it("takes a name from a byline class token", () => {
    const body = '<article><h1>Post</h1><span class="c-byline__name">By <a href="/x">Ann Lee</a></span><p>x</p></article>';
    expect(at(res(html(body, ARTICLE_HEAD)))).toMatchObject({ author: "Ann Lee", authorSource: "class" });
  });

  it("reads a JSON-LD author as a string, as a Person and as an array, and ignores an Organization", () => {
    const page = (author: unknown) =>
      at(res(html("<article><h1>Post</h1><p>x</p></article>", ld({ "@type": "BlogPosting", author })))).author;
    expect(page("Ann Lee")).toBe("Ann Lee");
    expect(page({ "@type": "Person", name: "Bo Chen" })).toBe("Bo Chen");
    expect(page([{ "@type": "Person", name: "Cy Diaz" }, "Di Eze"])).toBe("Cy Diaz, Di Eze");
    expect(page({ "@type": "Organization", name: "Example News" })).toBeNull();
    expect(page("https://example.com/profile/ann")).toBeNull();
  });

  it.each([
    ["Jane Doe", true],
    ["Juan de la Cruz", true],
    ["Subscribe Now", false],
    ["jane doe", false],
    ["Jane", false],
    ["Jane Doe 5 min", false],
    ["One Two Three Four Five Six", false],
  ])("isNameLike(%j) is %s", (text, expected) => {
    expect(isNameLike(text)).toBe(expected);
  });

  it("cuts the name at a stop word and removes the prefix", () => {
    expect(nameFromByline("By Jane Doe Updated Oct 28, 2026")).toBe("Jane Doe");
    expect(nameFromByline("Author: Jane Doe")).toBe("Jane Doe");
  });
});

describe("dates", () => {
  const articleWith = (line: string) => at(res(html(`<article><h1>Post</h1>${line}<p>Body.</p></article>`, ARTICLE_HEAD)));

  it.each([
    ["31st December 2024", "2024-12-31"],
    ["December 31st, 2024", "2024-12-31"],
    ["2nd Feb 2026", "2026-02-02"],
    ["Updated 2026-10-28T10:00:00Z", "2026-10-28"],
  ])("reads the visible date %j", (text, day) => {
    expect(articleWith(`<p>${text}</p>`).dates.published).toBe(`${day}T00:00:00.000Z`);
  });

  it("reads a date line after the article header, for example a post footer", () => {
    const filler = Array.from({ length: 10 }, (_, i) => `<p>Paragraph ${i}.</p>`).join("");
    const r = articleWith(`${filler}<div class="entryFooter">Posted 1st October 2026 at 4:49 pm</div>`);
    expect(r.dates).toMatchObject({ published: "2026-10-01T00:00:00.000Z", source: "text" });
  });

  it("does not count a date in the future as fresh", () => {
    const r = articleWith('<time datetime="2027-06-01">1 June 2027</time>');
    expect(byId(r, "content.freshness")?.score).toBe(0);
    expect(byId(r, "content.freshness")?.message).toContain("future");
    const mixed = articleWith('<time datetime="2026-10-01">1 Oct</time> <time datetime="2027-06-01">1 June 2027</time>');
    expect(byId(mixed, "content.freshness")?.score).toBe(1);
    expect(byId(mixed, "content.freshness")?.message).toContain("does not count");
    // The tolerance is one day, for time zones.
    expect(byId(articleWith('<time datetime="2026-11-01T20:00:00Z">x</time>'), "content.freshness")?.score).toBe(1);
  });

  it("ignores a <time datetime> value that is not strict ISO 8601", () => {
    expect(articleWith('<time datetime="12">x</time>').dates.published).toBeNull();
    expect(articleWith('<time datetime="May 2026">x</time>').dates.published).toBeNull();
  });

  it.each([
    ["2026", Date.UTC(2026, 0, 1)],
    ["2026-05", Date.UTC(2026, 4, 1)],
    ["2026-05-03", Date.UTC(2026, 4, 3)],
    ["2026-05-03T10:20", Date.UTC(2026, 4, 3, 10, 20)],
    ["2026-05-03T10:20:30.5Z", Date.UTC(2026, 4, 3, 10, 20, 30, 500)],
    ["2026-05-03T10:20:00+02:00", Date.UTC(2026, 4, 3, 8, 20)],
    ["2026-05-03T10:20:00-0530", Date.UTC(2026, 4, 3, 15, 50)],
    ["12", null],
    ["2026-02-30", null],
    ["2026-05-03 10:20", null],
    ["2026/05/03", null],
    ["2026-05-03T25:00", null],
    ["2026-05-03T10:20:00+23:59", Date.UTC(2026, 4, 2, 10, 21)],
    ["2026-05-03T10:20:00+24:00", null],
    ["2026-05-03T10:20:00+99", null],
    ["2026-05-03T10:20:00+05:60", null],
    ["2026-05-03T10:20:00-0099", null],
    ["1850-01-01", null],
    ["", null],
  ])("parseIso8601(%j) is %s", (value, ms) => {
    expect(parseIso8601(value)).toBe(ms);
  });

  it("reads a date-time without an offset as UTC, on any host time zone", () => {
    expect(parseIso8601("2026-01-15T09:00:00")).toBe(Date.UTC(2026, 0, 15, 9));
  });
});

describe("content.rendering gate", () => {
  const rendering = (body: string, head = "") => byId(analyzePage(res(html(body, head))), "content.rendering");
  const scripts = '<script src="/a.js"></script>'.repeat(6);

  it("fails an empty app root with few words", () => {
    expect(rendering('<div id="__next"></div>')).toMatchObject({ score: 0 });
    expect(rendering("<div data-reactroot></div><p>Short.</p>")?.score).toBe(0);
  });

  it("fails a noscript message that asks for JavaScript, with few words", () => {
    expect(rendering("<noscript>Please enable JavaScript.</noscript><p>Short.</p>")?.score).toBe(0);
  });

  it("gives full credit to many scripts and few words, because only a strong signal decreases the gate", () => {
    expect(rendering(`<p>Short page.</p>${scripts}`)?.score).toBe(1);
    expect(rendering(`<p>${words(60)}</p>${scripts}<div id="root"></div>`)?.score).toBe(1);
  });

  it("passes an app root that the server filled", () => {
    expect(rendering('<div id="root"><p>Server text.</p></div>')?.score).toBe(1);
  });
});

describe("analyzePage on a very deep DOM", () => {
  // Each element search must not climb the ancestors for each match: that is O(matches × depth).
  const deep = (n: number) => {
    const body = `${"<div>".repeat(n)}<p><a href="https://source.example-lab.org/">link</a> 10% <q>one two three four five</q></p>${"</div>".repeat(n)}`;
    const page = res(html(body, ARTICLE_HEAD));
    return { page, $: loadHtml(page.body) };
  };

  it("analyzes the body scope in linear time", () => {
    const run = ({ page, $ }: ReturnType<typeof deep>) => analyzePage(page, $, NOW);
    expect(growthRatio(deep, run, 5_000)).toBeLessThan(LINEAR);
    // Below the depth limit, the structure stays, so the link is in a paragraph.
    expect(run(deep(400)).evidence).toMatchObject({ externalSources: 1, statistics: 1, quotations: 1 });
    // Above the depth limit, the deep elements become siblings, but the text stays in the main content.
    expect(run(deep(2_000)).evidence.statistics).toBe(1);
  }, 60_000);

  it("analyzes nested lists, tables and headings in linear time", () => {
    const nested = (n: number) => {
      const body = `<main>${"<ul><li>item<h2>Q?</h2>".repeat(n)}${"</li></ul>".repeat(n)}</main>`;
      const page = res(html(body));
      return { page, $: loadHtml(page.body) };
    };
    const run = ({ page, $ }: ReturnType<typeof nested>) => analyzePage(page, $, NOW);
    expect(growthRatio(nested, run, 2_000)).toBeLessThan(LINEAR);
  }, 60_000);
});

describe("page type: og:type article", () => {
  const OG = '<meta property="og:type" content="article">';
  const prose = (n: number) => Array.from({ length: n }, (_, i) => `word${i % 40}`).join(" ");

  it("does not make a page an article from og:type alone, because many sites set it on every page", () => {
    const r = at(res(html(`<main><h1>Thanks</h1><p>We received your request.</p></main>`, OG), { url: "https://example.com/thanks" }));
    expect(r.pageType).not.toBe("article");
    expect(r.checks.map((c) => c.id)).not.toContain("content.freshness");
  });

  it("makes a page an article from og:type together with a date or a byline", () => {
    const dated = at(res(html(`<main><h1>Post</h1><p>${prose(200)}</p></main>`, OG + '<meta property="article:modified_time" content="2026-10-01T00:00:00Z">'), { url: "https://example.com/post" }));
    expect(dated.pageType).toBe("article");
    expect(dated.pageTypeReason).toContain("date or a byline");
    const signed = at(res(html(`<main><h1>Post</h1><p class="byline">By Ann Lee</p><p>${prose(200)}</p></main>`, OG), { url: "https://example.com/post" }));
    expect(signed.pageType).toBe("article");
  });
});

describe("page type: subdomain roots", () => {
  const prose = Array.from({ length: 200 }, (_, i) => `word${i % 40}`).join(" ");

  it("makes the root of a product subdomain a home page", () => {
    const r = at(res(html(`<main><h1>Silent seats</h1><p>${prose}</p></main>`), { url: "https://silent.example.dev/" }));
    expect(r.pageType).toBe("home");
    expect(r.pageTypeReason).toContain("subdomain");
  });

  it("keeps a subdomain root that lists posts an index page", () => {
    const posts = Array.from({ length: 15 }, (_, i) => `<li><a href="/p/${i}">A post about topic ${i}</a></li>`).join("");
    const r = at(res(html(`<main><ul>${posts}</ul></main>`), { url: "https://blog.example.com/" }));
    expect(r.pageType).toBe("index");
  });

  it("does not make an inner page of a subdomain a home page", () => {
    const r = at(res(html(`<main><h1>Pricing</h1><p>${prose}</p></main>`), { url: "https://app.example.com/pricing" }));
    expect(r.pageType).not.toBe("home");
  });
});
