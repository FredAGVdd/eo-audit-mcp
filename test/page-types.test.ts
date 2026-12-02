import { afterEach, describe, expect, it, vi } from "vitest";
import { loadHtml } from "../src/html/parse.js";
import { BROWSER_USER_AGENT } from "../src/http.js";
import { PAGE_TYPES, PAGE_TYPE_CHECKS, classifyPage, isShopProductPath, postSegment } from "../src/page/page-type.js";
import { analyzePage, checkPage } from "../src/tools/check-page.js";
import { html, ld, res, stubFetch } from "./helpers.js";

/** The fixed reference time of the tests: 1 November 2026. */
const NOW = Date.UTC(2026, 10, 1);
const at = (page: ReturnType<typeof res>) => analyzePage(page, undefined, NOW);
const byId = (r: ReturnType<typeof analyzePage>, id: string) => r.checks.find((c) => c.id === id);
const ids = (r: ReturnType<typeof analyzePage>) => r.checks.map((c) => c.id);
/** Prose of `n` words with a period after each 10 words. */
const prose = (n: number) =>
  Array.from({ length: n }, (_, i) => `word${i}${i % 10 === 9 ? "." : ""}`).join(" ");
const EVIDENCE_IDS = ["content.citations", "content.statistics", "content.quotations"];

afterEach(() => vi.unstubAllGlobals());

describe("page type: a post below a post path segment", () => {
  const post = (path: string, body: string, head = "") => at(res(html(body, head), { url: `https://example.com${path}` }));
  const dated = (words: number) => `<main><h1>Release notes</h1><p>October 14, 2026</p><p>${prose(words)}</p></main>`;

  it("classifies a dated news post with enough prose and no byline as an article", () => {
    const r = post("/en/news/game/rollout-begins", dated(400));
    expect(r.pageType).toBe("article");
    expect(r.pageTypeReason).toContain("/news");
    expect(byId(r, "content.author")?.score).toBe(0);
    expect(byId(r, "content.freshness")?.score).toBe(1);
  });

  it.each(["/blog/a-post", "/posts/2026/a-post", "/fr/articles/a-post", "/stories/a-post"])("classifies the dated post %s as an article", (path) => {
    expect(post(path, dated(400)).pageType).toBe("article");
  });

  it("keeps a post without a date, a very short post and an index path as other", () => {
    expect(post("/en/news/game/no-date", `<main><h1>Notes</h1><p>${prose(400)}</p></main>`).pageType).toBe("other");
    expect(post("/en/news/game/very-short", dated(40)).pageType).toBe("other");
    expect(post("/en/news", dated(400)).pageType).toBe("other");
    expect(post("/en/games/x", dated(400)).pageType).toBe("other");
  });

  it("keeps a list of news links as an index", () => {
    const links = Array.from({ length: 20 }, (_, i) => `<li><a href="/en/news/game/p${i}">Post number ${i} title</a></li>`).join("");
    expect(post("/en/news/game", `<main><p>October 14, 2026</p><ul>${links}</ul></main>`).pageType).toBe("index");
  });

  it.each([
    [["news", "a"], "news"],
    [["en", "blog", "a"], "blog"],
    [["en-us", "stories", "a", "b"], "stories"],
    [["news"], undefined],
    [["en", "news"], undefined],
    [["shop", "news", "a"], undefined],
  ])("finds the post segment of %j", (segments, expected) => {
    expect(postSegment(segments)).toBe(expected);
  });
});

describe("page type: discussion", () => {
  const thread = (entity: Record<string, unknown>, body = `<main><h1>Thread</h1><p>${prose(500)}</p></main>`) =>
    at(res(html(body, ld({ "@context": "https://schema.org", ...entity })), { url: "https://example.com/forums/topic/thread-1" }));
  const forumPost = {
    "@type": "DiscussionForumPosting",
    headline: "A thread",
    datePublished: "2026-07-16T13:05:20Z",
    author: { "@type": "Person", name: "Jane Doe" },
    commentCount: 11,
  };

  it("classifies a DiscussionForumPosting as a discussion and uses its JSON-LD author as the byline", () => {
    const r = thread(forumPost);
    expect(r.pageType).toBe("discussion");
    expect(r.pageTypeReason).toContain("DiscussionForumPosting");
    expect(r).toMatchObject({ author: "Jane Doe", authorSource: "jsonld" });
    expect(r.dates).toMatchObject({ published: "2026-07-16T13:05:20.000Z", source: "jsonld" });
  });

  it("applies depth, freshness and author to a discussion, but no sections, structure or evidence", () => {
    const r = thread(forumPost);
    expect(ids(r)).toEqual(expect.arrayContaining(["content.depth", "content.freshness", "content.author"]));
    for (const id of ["content.sections", "content.structure", ...EVIDENCE_IDS]) expect(byId(r, id)).toBeUndefined();
    expect(byId(r, "content.author")?.score).toBe(1);
  });

  it("calls the page a thread in the messages of a discussion without a date or a byline", () => {
    const r = thread({ "@type": "DiscussionForumPosting", headline: "A thread" });
    expect(byId(r, "content.freshness")?.message).toBe("The thread has no visible or machine-readable date.");
    expect(byId(r, "content.author")?.message).toBe("The thread has no byline.");
  });

  it("classifies a QAPage as a discussion", () => {
    const r = thread({ "@type": "QAPage", mainEntity: { "@type": "Question", name: "How?", author: { "@type": "Person", name: "Jane Doe" } } });
    expect(r.pageType).toBe("discussion");
    expect(r.author).toBe("Jane Doe");
  });

  it("classifies a SocialMediaPosting with comments, or a short one, as a discussion", () => {
    expect(thread({ "@type": "SocialMediaPosting", comment: [{ "@type": "Comment", text: "Yes." }] }).pageType).toBe("discussion");
    const counted = { "@type": "SocialMediaPosting", interactionStatistic: { interactionType: "https://schema.org/CommentAction", userInteractionCount: 4 } };
    expect(thread(counted).pageType).toBe("discussion");
    expect(thread({ "@type": "SocialMediaPosting" }, "<main><p>A short post.</p></main>").pageType).toBe("discussion");
  });

  it("classifies a long SocialMediaPosting without comments as an article", () => {
    const r = thread({ "@type": "SocialMediaPosting", headline: "A long post", commentCount: 0 });
    expect(r.pageType).toBe("article");
    expect(r.pageTypeReason).toContain("SocialMediaPosting");
  });
});

describe("page type: recipe", () => {
  const recipe = { "@type": "Recipe", name: "Pancakes", datePublished: "2026-03-01", author: { "@type": "Organization", name: "Food Site" } };
  const video = { "@type": "VideoObject", name: "How to", uploadDate: "2015-02-16T14:23:57Z" };
  const page = (head: string) =>
    at(res(html(`<main><h1>Pancakes</h1><h2>Ingredients</h2><ul><li>Flour</li></ul><h2>Method</h2><p>${prose(400)}</p></main>`, head)));

  it("classifies a top-level Recipe and a WebPage with a Recipe main entity as a recipe", () => {
    expect(page(ld(recipe)).pageType).toBe("recipe");
    expect(page(ld({ "@type": "WebPage", mainEntity: recipe })).pageType).toBe("recipe");
  });

  it("reads the freshness from the Recipe, also after a VideoObject with an older date", () => {
    const r = page(ld(video) + ld(recipe));
    expect(r.dates).toMatchObject({ published: "2026-03-01T00:00:00.000Z", source: "jsonld" });
    expect(byId(r, "content.freshness")?.score).toBe(1);
  });

  it("applies freshness, sections and structure to a recipe, but no byline and no evidence", () => {
    const r = page(ld(recipe));
    expect(ids(r)).toEqual(expect.arrayContaining(["content.freshness", "content.sections", "content.structure"]));
    for (const id of ["content.author", ...EVIDENCE_IDS]) expect(byId(r, id)).toBeUndefined();
  });

  it("reads the dates of a main entity that is not an Article, and the upload date of a VideoObject", () => {
    const product = ld({ "@type": "Product", name: "A", dateModified: "2026-05-01" });
    expect(page(product).dates).toMatchObject({ published: null, modified: "2026-05-01T00:00:00.000Z", source: "jsonld" });
    expect(page(ld(video)).dates).toMatchObject({ published: "2015-02-16T14:23:57.000Z", source: "jsonld" });
  });
});

describe("page type: product", () => {
  const typeOf = (url: string, head = "") => classifyPage(loadHtml(html(`<main><p>${prose(60)}</p></main>`, head)), url).type;

  it.each(["VideoGame", "SoftwareApplication", "MobileApplication", "WebApplication"])("classifies a JSON-LD %s as a product", (type) => {
    expect(typeOf("https://example.com/en/games/1914", ld({ "@type": type, name: "A" }))).toBe("product");
  });

  it("does not classify a CollectionPage with a list of games as a product", () => {
    const list = { "@type": "CollectionPage", mainEntity: { "@type": "ItemList", itemListElement: [{ "@type": "ListItem", item: { "@type": "VideoGame" } }] } };
    expect(typeOf("https://example.com/en/games", ld(list))).toBe("index");
  });

  it.each([
    ["/dp/B0BSHF7WHW", true],
    ["/Some-Product-Name/dp/B0BSHF7WHW", true],
    ["/gp/product/B0BSHF7WHW", true],
    ["/dp/0306406152", true],
    ["/dp/not-an-asin", false],
    ["/a/b/dp/B0BSHF7WHW", false],
    ["/gp/help/B0BSHF7WHW", false],
  ])("treats the shop path %s as a product path: %s", (path, expected) => {
    expect(isShopProductPath(path.toLowerCase().split("/").filter(Boolean))).toBe(expected);
    expect(typeOf(`https://example.com${path}`) === "product").toBe(expected);
  });
});

describe("page type list", () => {
  it("contains the discussion and recipe types, and each type has a check rule", () => {
    expect(PAGE_TYPES).toEqual(expect.arrayContaining(["discussion", "recipe"]));
    expect(Object.keys(PAGE_TYPE_CHECKS).sort()).toEqual([...PAGE_TYPES].sort());
  });
});

describe("page.indexable on internal search results", () => {
  const noindex = '<meta name="robots" content="noindex, follow">';
  const indexable = (url: string, head = noindex) => byId(at(res(html("<main><p>Results</p></main>", head), { url })), "page.indexable");

  it.each(["https://example.com/search/all?keywords=passport", "https://example.com/search?q=x", "https://example.com/en/search/term"])(
    "passes a noindex search page at %s",
    (url) => {
      const c = indexable(url);
      expect(c?.score).toBe(1);
      expect(c?.message).toContain("noindex is normal for internal search results");
    },
  );

  it("passes a noindex page with a JSON-LD SearchResultsPage", () => {
    expect(indexable("https://example.com/find", noindex + ld({ "@type": "SearchResultsPage" }))?.score).toBe(1);
  });

  it.each(["https://example.com/search", "https://example.com/research/x?y=1", "https://example.com/blog/search?q=x"])(
    "fails a noindex page at %s",
    (url) => {
      expect(indexable(url)?.score).toBe(0);
    },
  );
});

describe("content.sections with H1 section headings", () => {
  const page = (body: string) => at(res(html(`<main>${body}</main>`), { url: "https://example.com/en/news/game/post" }));
  const section = (n: number) => `<h1>Section ${n}</h1><p>${prose(120)}</p>`;

  it("gives credit to H1 sections, and page.h1 gives the only penalty for the extra H1 headings", () => {
    const r = page(`<h1>Title</h1>${section(1)}${section(2)}${section(3)}`);
    const c = byId(r, "content.sections");
    expect(c?.score).toBe(1);
    expect(c?.message).toContain("3 H1 heading(s) as section headings");
    expect(byId(r, "page.h1")).toMatchObject({ score: 0.5, fix: expect.stringContaining("Change the other H1 headings to H2") });
  });

  it("tells to change the section H1 headings to H2 when the page has too few sections", () => {
    const c = byId(page(`<h1>Title</h1><h1>Section 1</h1><p>${prose(400)}</p>`), "content.sections");
    expect(c?.score).toBe(0.5);
    expect(c?.fix).toBe("Change the section H1 headings to H2. Keep one H1 for the title of the page.");
  });

  it("asks for H2 sections when the page has one H1", () => {
    const c = byId(page(`<h1>Title</h1><p>${prose(400)}</p>`), "content.sections");
    expect(c?.score).toBe(0);
    expect(c?.fix).toContain("Divide the content into H2 sections");
  });

  it("uses the H2 headings when the page has H2 headings", () => {
    const c = byId(page(`<h1>Title</h1><h1>Other</h1><h2>A</h2><p>${prose(400)}</p>`), "content.sections");
    expect(c?.message).toContain("1 H2 section heading(s)");
  });
});

describe("page.snippet: the scope of the Bing directives", () => {
  const snippet = (head: string, xRobotsTag: string | null = null) =>
    byId(at(res(html(`<p>${prose(50)}</p>`, head), { xRobotsTag })), "page.snippet")?.message ?? "";

  it("tells that noarchive in the general robots rules applies to all robots", () => {
    expect(snippet('<meta name="robots" content="noarchive">')).toContain("noarchive for all robots (Bing applies it)");
    expect(snippet("", "noarchive")).toContain("noarchive for all robots (Bing applies it)");
  });

  it("tells that noarchive in the bingbot rules applies to Bingbot", () => {
    expect(snippet('<meta name="bingbot" content="noarchive">')).toContain("noarchive for Bingbot");
    expect(snippet("", "bingbot: noarchive")).toContain("noarchive for Bingbot");
  });
});

describe("page.canonical with tracking parameters", () => {
  const canonical = (href: string, url = "https://example.com/post-1") =>
    byId(at(res(html("<p>x</p>", `<link rel="canonical" href="${href}">`), { url })), "page.canonical")?.score;

  it("treats a canonical URL that differs only by a tracking parameter as this page", () => {
    expect(canonical("https://example.com/post-1", "https://example.com/post-1?gi=6b0811a1c015")).toBe(1);
    expect(canonical("https://example.com/post-1?utm_source=feed&ref=home")).toBe(1);
    expect(canonical("https://example.com/post-1", "https://example.com/post-1?fbclid=a&gclid=b&source=rss")).toBe(1);
  });

  it("treats a canonical URL with a different content parameter as a different URL", () => {
    expect(canonical("https://example.com/post-1?page=2")).toBe(0.5);
    expect(canonical("https://example.com/post-1?page=2&utm_medium=x", "https://example.com/post-1?page=2")).toBe(1);
  });
});

describe("checkPage: the user agent of the request", () => {
  it("sends the request again with a browser user agent after HTTP 403, and reports it", async () => {
    stubFetch((_url, init) => {
      const ua = new Headers(init?.headers).get("user-agent") ?? "";
      if (ua !== BROWSER_USER_AGENT) return new Response("Forbidden", { status: 403 });
      return new Response(html("<main><h1>Page</h1></main>"), { headers: { "content-type": "text/html" } });
    });
    const r = await checkPage("https://example.com/page");
    expect(r.fetchedAs).toBe("browser");
    expect(r.status).toBe(200);
  });

  it("reports the default user agent when the first request succeeds", async () => {
    stubFetch(() => new Response(html("<main><h1>Page</h1></main>"), { headers: { "content-type": "text/html" } }));
    expect((await checkPage("https://example.com/page")).fetchedAs).toBe("default");
  });
});
