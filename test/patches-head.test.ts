import { describe, expect, it } from "vitest";
import { escapeHtml, HEAD_TODO, headPatches, withoutTracking } from "../src/patches/head.js";
import { loadHtml } from "../src/html/parse.js";
import { analyzeMetaOg } from "../src/tools/check-meta-og.js";
import { analyzePage } from "../src/tools/check-page.js";
import { html, ld, res } from "./helpers.js";

const URL_ = "https://example.com/blog/geo-guide";

/** The head patches for a page, from the real analyzers. */
function patchesFor(doc: string, url = URL_) {
  const r = res(doc, { url });
  return headPatches(analyzePage(r), analyzeMetaOg(loadHtml(doc), r.finalUrl));
}

/** A page with all the head tags except the tags in `head`. */
const BODY = "<h1>Guide</h1><p>Text.</p>";
const TITLE = "<title>A guide to answer engines and search</title>";

describe("headPatches", () => {
  it.each([
    ["meta.title", html(BODY, ""), `<title>${HEAD_TODO.title}</title>`, [HEAD_TODO.title]],
    [
      "meta.description",
      html(BODY, TITLE),
      `<meta name="description" content="${HEAD_TODO.description}">`,
      [HEAD_TODO.description],
    ],
    ["page.canonical", html(BODY, TITLE), `<link rel="canonical" href="${URL_}">`, []],
    ["page.lang", html(BODY, TITLE), `<html lang="${HEAD_TODO.lang}">`, [HEAD_TODO.lang]],
    ["twitter.card", html(BODY, TITLE), '<meta name="twitter:card" content="summary">', []],
    [
      "og.description",
      html(BODY, `${TITLE}<meta name="description" content="Short summary.">`),
      '<meta property="og:description" content="Short summary.">',
      [],
    ],
  ] as const)("gives the patch for %s", (id, doc, content, placeholders) => {
    const p = patchesFor(doc)[id]!;
    expect(p.kind).toBe("html-head");
    expect(p.content).toBe(content);
    expect(p.placeholders).toEqual(placeholders);
  });

  it("gives only the missing Open Graph tags, with no invented image URL", () => {
    const doc = html(BODY, `${TITLE}<link rel="canonical" href="https://example.com/guide"><meta property="og:type" content="article">`);
    const p = patchesFor(doc)["og.required"]!;
    expect(p.apply).toBe("Add these tags to the <head> of the page.");
    expect(p.content).toBe(
      [
        '<meta property="og:title" content="A guide to answer engines and search">',
        `<meta property="og:image" content="${HEAD_TODO.image}">`,
        '<meta property="og:url" content="https://example.com/guide">',
      ].join("\n"),
    );
    expect(p.placeholders).toEqual([HEAD_TODO.image]);
  });

  it("uses the twitter:image for og:image and a large card", () => {
    const doc = html(BODY, `${TITLE}<meta name="twitter:image" content="https://cdn.example.com/a.png">`);
    const p = patchesFor(doc);
    expect(p["og.required"]!.content).toContain('<meta property="og:image" content="https://cdn.example.com/a.png">');
    expect(p["twitter.card"]!.content).toBe('<meta name="twitter:card" content="summary_large_image">');
  });

  it("does not use a relative twitter:image for og:image", () => {
    const doc = html(BODY, `${TITLE}<meta name="twitter:image" content="/a.png">`);
    expect(patchesFor(doc)["og.required"]!.content).toContain(`content="${HEAD_TODO.image}"`);
  });

  it("escapes the title in the og:title attribute", () => {
    const doc = html(BODY, `<title>Tom &amp; "Jerry" &lt;b&gt; 'x'</title>`);
    const p = patchesFor(doc)["og.required"]!;
    expect(p.content).toContain('<meta property="og:title" content="Tom &#38; &#34;Jerry&#34; &#60;b&#62; &#39;x&#39;">');
    expect(p.placeholders).toEqual([HEAD_TODO.image]);
  });

  it("uses a placeholder for a title that the report cut", () => {
    const doc = html(BODY, `<title>${"word ".repeat(100)}</title>`);
    expect(patchesFor(doc)["og.required"]!.content).toContain(`<meta property="og:title" content="${HEAD_TODO.title}">`);
  });

  it.each([
    ["article", ld({ "@type": "NewsArticle", headline: "A story" }), "https://example.com/a/page"],
    ["product", ld({ "@type": "Product", name: "Lamp" }), "https://example.com/a/page"],
    ["website", "", "https://example.com/"],
  ])("gives og:type %s from the page type", (type, head, url) => {
    const doc = html(`<main><h1>Guide</h1><p>${"word ".repeat(400)}</p></main>`, `${TITLE}${head}`);
    const r = res(doc, { url });
    const page = analyzePage(r);
    expect(page.pageType === "article" || page.pageType === "product" ? page.pageType : "website").toBe(type);
    expect(headPatches(page, analyzeMetaOg(loadHtml(doc), r.finalUrl))["og.required"]!.content).toContain(
      `<meta property="og:type" content="${type}">`,
    );
  });

  it("removes tracking parameters and the fragment from the URL", () => {
    const p = patchesFor(html(BODY, TITLE), "https://example.com/p?id=7&utm_source=x&gclid=1#top");
    expect(p["page.canonical"]!.content).toBe('<link rel="canonical" href="https://example.com/p?id=7">');
    expect(p["og.required"]!.content).toContain('<meta property="og:url" content="https://example.com/p?id=7">');
  });

  it("gives no canonical patch when the canonical URL points to a different URL", () => {
    const doc = html(BODY, `${TITLE}<link rel="canonical" href="https://example.com/other">`);
    expect(patchesFor(doc)["page.canonical"]).toBeUndefined();
  });

  it("gives og:url with the canonical value when the two URLs differ", () => {
    const doc = html(
      BODY,
      `${TITLE}<link rel="canonical" href="https://example.com/guide"><meta property="og:url" content="https://example.com/old">`,
    );
    const p = patchesFor(doc)["page.og_url"]!;
    expect(p.content).toBe('<meta property="og:url" content="https://example.com/guide">');
    expect(p.apply).toContain("Replace the og:url tag");
  });

  it("uses og:locale for the lang attribute", () => {
    const doc = html(BODY, `${TITLE}<meta property="og:locale" content="en_GB">`);
    expect(patchesFor(doc)["page.lang"]!).toMatchObject({ content: '<html lang="en-GB">', placeholders: [] });
  });

  it("does not use an og:locale that is not a language tag", () => {
    const doc = html(BODY, `${TITLE}<meta property="og:locale" content='en"><script>'>`);
    expect(patchesFor(doc)["page.lang"]!.content).toBe(`<html lang="${HEAD_TODO.lang}">`);
  });

  it("gives no patch for page.h1 and no patch for a check that passes", () => {
    const doc = html(
      "<p>No heading.</p>",
      `${TITLE}<meta name="description" content="Summary."><link rel="canonical" href="${URL_}">` +
        `<meta property="og:title" content="T"><meta property="og:type" content="website"><meta property="og:image" content="https://example.com/a.png">` +
        `<meta property="og:url" content="${URL_}"><meta property="og:description" content="D"><meta name="twitter:card" content="summary">`,
    ).replace("<html>", '<html lang="en">');
    expect(patchesFor(doc)).toEqual({});
  });
});

describe("escapeHtml", () => {
  it("escapes the five special characters", () => {
    expect(escapeHtml(`&<>"'`)).toBe("&#38;&#60;&#62;&#34;&#39;");
  });
});

describe("withoutTracking", () => {
  it("keeps the order and the encoding of the other parameters", () => {
    expect(withoutTracking("https://example.com/a?b=%20x&ref=y&c=1")).toBe("https://example.com/a?b=%20x&c=1");
    expect(withoutTracking("https://example.com/a?utm_medium=x")).toBe("https://example.com/a");
  });
});
