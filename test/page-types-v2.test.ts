import { describe, expect, it } from "vitest";
import { loadHtml } from "../src/html/parse.js";
import { PAGE_TYPES, PAGE_TYPE_CHECKS, classifyPage, isLegalPath, legalSegment } from "../src/page/page-type.js";
import { analyzePage, depthTarget, structureApplies } from "../src/tools/check-page.js";
import { analyzeStructuredData } from "../src/tools/check-structured-data.js";
import { html, ld, res } from "./helpers.js";

/** The fixed reference time of the tests: 1 November 2026. */
const NOW = Date.UTC(2026, 10, 1);
const SITE = "https://game.example";
const page = (path: string, body: string, head = "") => analyzePage(res(html(body, head), { url: `${SITE}${path}` }), undefined, NOW);
const schema = (path: string, body: string, head = "") => analyzeStructuredData(loadHtml(html(body, head)), `${SITE}${path}`, NOW);
const byId = (r: { checks: Array<{ id: string; score: number; message: string; fix?: string }> }, id: string) =>
  r.checks.find((c) => c.id === id);
const ids = (r: { checks: Array<{ id: string }> }) => r.checks.map((c) => c.id);

/** Plain sentences of `n` words. */
const WORDS = "the alliance moved its armies to the northern front before the winter season began and the players voted on the new map rules".split(" ");
const sentences = (n: number) =>
  Array.from({ length: n }, (_, i) => `${WORDS[i % WORDS.length]}${i % 12 === 11 ? "." : ""}`).join(" ");

const ARTICLE_ONLY = ["content.freshness", "content.author", "content.citations", "content.statistics", "content.quotations"];

// ---------- forum category listing ----------

const CATEGORY = "/forums/general-discussion";
const threadRows = (n: number) =>
  Array.from(
    { length: n },
    (_, i) =>
      `<tr><td><a href="${CATEGORY}/thread-${i}-strategy-question">Strategy question about the map number ${i}</a></td>` +
      `<td>by <a href="/members/player${i}">player${i}</a></td><td>${i + 3} replies</td><td>${i * 10 + 40} views</td></tr>`,
  ).join("");
const categoryBody = `<main><h1>General Discussion</h1><p>Talk about the game with other players.</p><table>${threadRows(20)}</table></main>`;
const categoryMarkup = ld({
  "@context": "https://schema.org",
  "@type": "DiscussionForumPosting",
  headline: "General Discussion",
  url: `${SITE}${CATEGORY}`,
  author: { "@type": "Organization", name: "Game Studio" },
  datePublished: "2020-01-01",
});

describe("page type: a forum category that lists threads", () => {
  it("classifies a category page with DiscussionForumPosting markup as an index, with a schema mismatch", () => {
    const r = page(CATEGORY, categoryBody, categoryMarkup);
    expect(r.pageType).toBe("index");
    expect(r.pageTypeReason).toContain("a list of threads");
    expect(r.schemaMismatch).toEqual({ declared: "DiscussionForumPosting", page: "index" });
  });

  it("does not run the thread checks or the depth check on the category page", () => {
    const r = page(CATEGORY, categoryBody, categoryMarkup);
    for (const id of [...ARTICLE_ONLY, "content.depth", "content.sections", "content.structure"]) expect(ids(r)).not.toContain(id);
  });

  it("reports the mismatch in schema.article and does not score the thread properties", () => {
    const r = schema(CATEGORY, categoryBody, categoryMarkup);
    const c = byId(r, "schema.article");
    expect(c?.score).toBe(0);
    expect(c?.message).toBe("The markup says DiscussionForumPosting, but the page is a list of threads.");
    expect(c?.fix).toContain("Use CollectionPage or ItemList");
    expect(ids(r)).not.toContain("schema.article.props");
    expect(r.missingRecommended.map((m) => m.type)).not.toContain("DiscussionForumPosting");
  });

  it("classifies an ItemList of DiscussionForumPosting items as an index without a mismatch", () => {
    const list = ld({
      "@context": "https://schema.org",
      "@type": "ItemList",
      itemListElement: [0, 1].map((i) => ({
        "@type": "ListItem",
        position: i + 1,
        item: { "@type": "DiscussionForumPosting", headline: `Thread ${i}`, url: `${SITE}${CATEGORY}/thread-${i}` },
      })),
    });
    const r = page(CATEGORY, categoryBody, list);
    expect(r.pageType).toBe("index");
    expect(r.pageTypeReason).toContain("ItemList");
    expect(r.schemaMismatch).toBeNull();
    expect(ids(schema(CATEGORY, categoryBody, list))).not.toContain("schema.article");
  });

  it("classifies two DiscussionForumPosting entities for other pages as an index", () => {
    const two = [0, 1].map((i) => ld({ "@context": "https://schema.org", "@type": "DiscussionForumPosting", headline: `T${i}`, url: `${CATEGORY}/thread-${i}` }));
    const r = page(CATEGORY, `<main><h1>General Discussion</h1><p>${sentences(400)}</p></main>`, two.join(""));
    expect(r.pageType).toBe("index");
    expect(r.pageTypeReason).toContain("2 DiscussionForumPosting entities");
  });
});

// ---------- forum thread ----------

const THREAD = `${CATEGORY}/thread-7-best-opening-strategy`;
const posts = (n: number, words: number) =>
  Array.from(
    { length: n },
    (_, i) =>
      `<div class="post" id="post-${i}"><a href="/members/player${i}">player${i}</a> <span>2 hours ago</span>` +
      `<p>${sentences(words)}</p><a href="${THREAD}#post-${i}">Quote</a> <a href="/report/post/${100 + i}">Report this post</a></div>`,
  ).join("");
const threadMarkup = ld({
  "@context": "https://schema.org",
  "@type": "DiscussionForumPosting",
  headline: "Best opening strategy",
  url: `${SITE}${THREAD}`,
  author: { "@type": "Person", name: "player0" },
  datePublished: "2026-10-20",
  text: "Which opening works best?",
  comment: [{ "@type": "Comment", text: "Expand early.", author: { "@type": "Person", name: "player1" } }],
});

describe("page type: a forum thread", () => {
  it("classifies a thread with replies as a discussion", () => {
    const r = page(THREAD, `<main><h1>Best opening strategy</h1>${posts(8, 40)}</main>`, threadMarkup);
    expect(r.pageType).toBe("discussion");
    expect(r.schemaMismatch).toBeNull();
    expect(ids(r)).toContain("content.author");
    expect(ids(r)).toContain("content.freshness");
  });

  it("keeps a thread with many short replies as a discussion", () => {
    const r = page(THREAD, `<main><h1>Best opening strategy</h1>${posts(20, 8)}</main>`, threadMarkup);
    expect(r.pageType).toBe("discussion");
  });

  it("keeps the thread property check on a thread", () => {
    const r = schema(THREAD, `<main><h1>Best opening strategy</h1>${posts(8, 40)}</main>`, threadMarkup);
    expect(byId(r, "schema.article.props")?.score).toBe(1);
    expect(ids(r)).not.toContain("schema.article");
  });
});

// ---------- short news post ----------

const newsBody = (words: number) =>
  `<main><h1>Patch 2.14 is live</h1><p class="meta"><time datetime="2026-10-28">28 October 2026</time> · By <a rel="author" href="/authors/jane-doe">Jane Doe</a></p>` +
  `<p>${sentences(words)}</p></main>`;

describe("page type: a short news post", () => {
  it("classifies a dated news post of 120 words with a byline as an article", () => {
    const r = page("/en/news/patch-2-14-is-live", newsBody(120));
    expect(r.pageType).toBe("article");
    expect(r.pageTypeReason).toContain("/news");
    expect(byId(r, "content.freshness")?.score).toBe(1);
    expect(byId(r, "content.author")?.score).toBe(1);
  });

  it("does not run the evidence checks below 150 words", () => {
    const r = page("/en/news/patch-2-14-is-live", newsBody(120));
    for (const id of ["content.citations", "content.statistics", "content.quotations"]) expect(ids(r)).not.toContain(id);
  });

  it.each(["/nl/nieuws/patch-2-14", "/de/neuigkeiten/patch-2-14", "/es/noticias/patch-2-14", "/fr/actualites/patch-2-14"])(
    "classifies the short post %s below a localized news segment as an article",
    (path) => {
      expect(page(path, newsBody(120)).pageType).toBe("article");
    },
  );

  it("keeps a short post without a date and without a byline as other", () => {
    expect(page("/en/news/patch-2-14-is-live", `<main><h1>Patch 2.14</h1><p>${sentences(120)}</p></main>`).pageType).toBe("other");
  });

  it("keeps a post of fewer than 60 words as other", () => {
    expect(page("/en/news/patch-2-14-is-live", newsBody(30)).pageType).toBe("other");
  });

  it("keeps a list of dated short posts as other, not as an article", () => {
    const cards = Array.from({ length: 4 }, (_, i) => `<article><h2>Post ${i}</h2><time datetime="2026-10-2${i}">Oct ${i}</time><p>${sentences(30)}</p></article>`).join("");
    expect(page("/en/news/archive", `<main><h1>News archive</h1>${cards}</main>`).pageType).not.toBe("article");
  });

  it("recommends NewsArticle on a short post below a localized news segment", () => {
    const r = schema("/nl/nieuws/patch-2-14", newsBody(120));
    expect(r.missingRecommended.map((m) => m.type)).toContain("NewsArticle");
  });
});

// ---------- video page ----------

const YOUTUBE = '<iframe src="https://www.youtube.com/embed/abc123" title="Season 12 trailer" allowfullscreen></iframe>';
const videoBody = (extra = "") => `<main><h1>Season 12 trailer</h1>${YOUTUBE}<p>${sentences(40)}</p>${extra}</main>`;

describe("page type: a video page", () => {
  it("is in the list of page types, with a lower depth target and no sections, structure or article checks", () => {
    expect(PAGE_TYPES).toContain("video");
    expect(PAGE_TYPE_CHECKS.video).toEqual({ depth: 50, sections: false, structure: false, evidence: false, freshness: false, author: false });
  });

  it("classifies a page with a title, a 40-word description and a YouTube player as a video", () => {
    const r = page("/videos/season-12-trailer", videoBody());
    expect(r.pageType).toBe("video");
    expect(r.pageTypeReason).toContain("one video player");
  });

  it("uses the depth target of 50 words and runs no sections, structure or article checks", () => {
    const r = page("/videos/season-12-trailer", videoBody());
    const depth = byId(r, "content.depth");
    expect(depth?.message).toContain("fewer than 50");
    expect(depth?.score).toBeCloseTo(r.wordCount / 50);
    for (const id of [...ARTICLE_ONLY, "content.sections", "content.structure"]) expect(ids(r)).not.toContain(id);
  });

  it("keeps a video page with a list of related videos as a video", () => {
    const related = `<ul>${Array.from({ length: 12 }, (_, i) => `<li><a href="/videos/clip-${i}">Clip number ${i}</a></li>`).join("")}</ul>`;
    expect(page("/videos/season-12-trailer", videoBody(related)).pageType).toBe("video");
  });

  it("classifies a page with VideoObject markup and no player in the HTML as a video", () => {
    const markup = ld({ "@context": "https://schema.org", "@type": "VideoObject", name: "Season 12 trailer", uploadDate: "2026-10-01" });
    const r = page("/videos/season-12-trailer", `<main><h1>Season 12 trailer</h1><p>${sentences(40)}</p></main>`, markup);
    expect(r.pageType).toBe("video");
    expect(r.pageTypeReason).toContain("VideoObject");
  });

  it("does not classify a page with two players or a long text as a video", () => {
    expect(page("/videos/all", videoBody(YOUTUBE.replace("abc123", "def456"))).pageType).not.toBe("video");
    expect(page("/guides-x/trailer", `<main><h1>Trailer</h1>${YOUTUBE}<p>${sentences(400)}</p></main>`).pageType).not.toBe("video");
  });

  it("classifies a dated news post with a video player as an article", () => {
    expect(page("/en/news/season-12-trailer", newsBody(120).replace("</h1>", `</h1>${YOUTUBE}`)).pageType).toBe("article");
  });

  it("recommends VideoObject on a video page without it", () => {
    const crumbs = ld({ "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [] });
    const r = schema("/videos/season-12-trailer", videoBody(), crumbs);
    expect(r.missingRecommended.map((m) => m.type)).toContain("VideoObject");
    expect(byId(r, "schema.videoobject")?.score).toBe(0);
  });

  it("names VideoObject in the schema.present fix of a video page without structured data", () => {
    const r = schema("/videos/season-12-trailer", videoBody());
    expect(byId(r, "schema.present")?.fix).toContain("On a video page, use VideoObject");
  });
});

// ---------- legal pages ----------

const legalBody = `<main><h1>Privacy policy</h1>${Array.from({ length: 6 }, (_, i) => `<h2>Part ${i}</h2><p>${sentences(250)}</p>`).join("")}</main>`;

describe("page type: legal pages", () => {
  it.each(["/privacy-policy", "/en/terms", "/en/legal/terms-of-service", "/de/impressum", "/fr/cgu", "/about/privacy", "/es/aviso-legal"])(
    "marks %s as a legal page without depth, structure or sections checks",
    (path) => {
      const r = page(path, legalBody);
      expect(r.legal).toBe(true);
      expect(r.pageType).toBe("other");
      for (const id of ["content.depth", "content.structure", "content.sections"]) expect(ids(r)).not.toContain(id);
    },
  );

  it("does not classify a legal page with og:type article and a date as an article", () => {
    const r = page("/privacy-policy", legalBody.replace("</h1>", '</h1><p>Last updated <time datetime="2026-01-02">2 January 2026</time></p>'), '<meta property="og:type" content="article">');
    expect(r.pageType).toBe("other");
    expect(r.pageTypeReason).toContain("legal segment /privacy-policy");
    for (const id of ARTICLE_ONLY) expect(ids(r)).not.toContain(id);
  });

  it("does not mark a recipe for cookies or a news post about privacy as legal", () => {
    expect(isLegalPath(["recipes", "cookies"])).toBe(false);
    expect(isLegalPath(["news", "privacy-update-2026"])).toBe(false);
    expect(legalSegment(["en", "privacy"])).toBe("privacy");
    expect(legalSegment(["policies", "cookie-policy"])).toBe("cookie-policy");
  });

  it("does not ask a legal page for FAQPage markup", () => {
    const questions = Array.from({ length: 4 }, (_, i) => `<h2>What data do we keep, part ${i}?</h2><p>${sentences(30)}</p>`).join("");
    const r = schema("/privacy-policy", `<main><h1>Privacy</h1>${questions}</main>`);
    expect(r.missingRecommended.map((m) => m.type)).not.toContain("FAQPage");
  });
});

// ---------- support pages ----------

describe("content.depth on support pages", () => {
  it("keeps the 300-word depth target on a support page of 80 words", () => {
    const r = page("/support/reset-your-password", `<main><h1>Reset your password</h1><p>${sentences(77)}</p></main>`);
    expect(r.legal).toBe(false);
    const depth = byId(r, "content.depth");
    expect(depth?.message).toContain("fewer than 300");
    expect(depth?.score).toBeCloseTo(80 / 300);
  });
});

describe("check applicability helpers", () => {
  it("gives no depth target to a list of links or a legal page", () => {
    expect(depthTarget({ pageType: "index", linkList: true, legal: false })).toBeNull();
    expect(depthTarget({ pageType: "other", linkList: false, legal: true })).toBeNull();
    expect(depthTarget({ pageType: "video", linkList: false, legal: false })).toBe(50);
    expect(depthTarget({ pageType: "docs", linkList: false, legal: false })).toBe(300);
  });

  it("does not apply content.structure to a legal page", () => {
    expect(structureApplies({ wordCount: 2000, linkList: false, news: false, pageType: "other", legal: true })).toBe(false);
    expect(structureApplies({ wordCount: 2000, linkList: false, news: false, pageType: "other" })).toBe(true);
  });

  it("gives a schema mismatch only to an index page", () => {
    const c = classifyPage(loadHtml(html(`<main><h1>T</h1><p>${sentences(400)}</p></main>`, threadMarkup)), `${SITE}${THREAD}`);
    expect(c.type).toBe("discussion");
    expect(c.schemaMismatch).toBeNull();
  });
});

// ---------- review corrections ----------

describe("page type: legal path depth", () => {
  it("does not mark a page below a legal word as a legal page", () => {
    expect(legalSegment(["cookies", "chocolate-chip"])).toBeUndefined();
    expect(legalSegment(["legal", "case-study-acme"])).toBeUndefined();
    expect(legalSegment(["privacy", "new-article-about-tracking"])).toBeUndefined();
    expect(legalSegment(["en", "cookies", "oat-cookies"])).toBeUndefined();
  });

  it("marks a legal word at depth 1, after a locale or below a legal section as a legal page", () => {
    expect(legalSegment(["cookies"])).toBe("cookies");
    expect(legalSegment(["legal", "privacy"])).toBe("privacy");
    expect(legalSegment(["de", "impressum"])).toBe("impressum");
    expect(legalSegment(["policies", "terms"])).toBe("terms");
    expect(legalSegment(["en", "legal", "terms-of-service"])).toBe("terms-of-service");
  });
});

describe("page type: a thread in a CollectionPage", () => {
  it("keeps a thread that is wrapped in a CollectionPage as a discussion, without a mismatch", () => {
    const path = "/forums/general/thread-7";
    const markup = ld({
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      mainEntity: { "@type": "DiscussionForumPosting", headline: "Best opening move", url: `${SITE}${path}`, author: { "@type": "Person", name: "Ana" } },
    });
    const r = page(path, `<main><h1>Best opening move</h1><p>${sentences(200)}</p></main>`, markup);
    expect(r.pageType).toBe("discussion");
    expect(r.schemaMismatch).toBeNull();
  });
});

describe("page type: a short thread with user name links", () => {
  it("keeps a thread with 10 short replies and user name links as a discussion", () => {
    const path = "/forums/general/thread-8";
    const replies = Array.from(
      { length: 10 },
      (_, i) => `<div class="reply"><a href="/members/player-${i}">Player ${i}</a><p>I agree with this plan for the map ${i}.</p></div>`,
    ).join("");
    const markup = ld({ "@context": "https://schema.org", "@type": "DiscussionForumPosting", headline: "Map plan", url: `${SITE}${path}` });
    const r = page(path, `<main><h1>Map plan</h1>${replies}</main>`, markup);
    expect(r.pageType).toBe("discussion");
  });
});

describe("page type: a list of videos with one player", () => {
  it("classifies a list of videos with one featured player as an index", () => {
    const links = Array.from({ length: 20 }, (_, i) => `<li><a href="/videos/clip-${i}">Clip number ${i} of the new season</a></li>`).join("");
    const r = page("/videos", `<main><h1>Videos</h1>${YOUTUBE}<ul>${links}</ul></main>`);
    expect(r.pageType).toBe("index");
  });
});

describe("page type: a news front page with one NewsArticle", () => {
  const links = Array.from({ length: 15 }, (_, i) => `<li><a href="/news/story-${i}">Story number ${i} about the new season</a></li>`).join("");
  const story = (headline: string) =>
    ld({ "@context": "https://schema.org", "@type": "NewsArticle", headline, url: `${SITE}/news/story-0`, datePublished: "2026-10-30" });

  it("classifies a list of links with the markup of one other story as an index", () => {
    const r = page("/news", `<main><h1>Latest news</h1><ul>${links}</ul></main>`, story("Story number 0 about the new season"));
    expect(r.pageType).toBe("index");
  });

  it("keeps the page as an article when the headline matches the H1", () => {
    const r = page("/news/story-0", `<main><h1>Story number 0 about the new season</h1><ul>${links}</ul></main>`, story("Story number 0 about the new season"));
    expect(r.pageType).toBe("article");
  });
});
