import { describe, expect, it } from "vitest";
import {
  LLMS_TODO,
  MAX_LLMS_LINKS,
  MORE_SECTION,
  ROOT_SECTION,
  escapeLinkText,
  llmsPageFacts,
  siteLlmsPatch,
  titleSiteName,
  type LlmsPage,
} from "../src/patches/llms.js";
import { loadHtml } from "../src/html/parse.js";
import { analyzeMetaOg } from "../src/tools/check-meta-og.js";
import { analyzePage } from "../src/tools/check-page.js";
import { parseLlmsTxt } from "../src/tools/check-llms-txt.js";
import { buildReport } from "../src/tools/geo-score.js";
import { fixture, html, res } from "./helpers.js";

const SITE = "https://example.com";
const notFound = (url: string) => res("Not found", { url, status: 404, contentType: "text/plain" });
const ok = (url: string, body: string) => res(body, { url, contentType: "text/plain; charset=utf-8" });
const side = (llms = notFound(`${SITE}/llms.txt`)) => ({
  llms,
  llmsFull: notFound(`${SITE}/llms-full.txt`),
  robots: ok(`${SITE}/robots.txt`, "User-agent: *\nAllow: /"),
});

/** The llms.txt patch of the report of a page. */
function llmsPatch(doc: string, url = `${SITE}/blog/post`, s = side()) {
  return buildReport(res(doc, { url }), s).fixes.find((f) => f.id === "llms.present")?.patch;
}

/** A link line of the llms.txt format: `- [title](absolute URL)`, with an optional note. */
const LINK_LINE = /^- \[(?:[^\\\]]|\\.)+\]\(https?:\/\/[^\s()]+\)(?:: .+)?$/;

function page(over: Partial<LlmsPage> & { url: string }): LlmsPage {
  return { title: null, description: null, siteName: null, titleSiteName: null, home: false, indexable: true, ...over };
}

describe("llms.txt patch of a page report", () => {
  it("drafts llms.txt from the og:site_name, the title and the description of an inner page", () => {
    const doc = html(
      "<h1>Post</h1><p>Text.</p>",
      '<title>A post | Example Blog</title><meta name="description" content="About posts."><meta property="og:site_name" content="Example Inc">',
    );
    const p = llmsPatch(doc)!;
    expect(p.kind).toBe("llms.txt");
    expect(p.apply).toBe("Create /llms.txt as a plain-text Markdown file (Content-Type: text/plain or text/markdown) with this content.");
    expect(p.content).toBe(
      [
        "# Example Inc",
        "",
        `> ${LLMS_TODO.summary}`,
        "",
        `## ${ROOT_SECTION}`,
        "",
        `- [A post | Example Blog](${SITE}/blog/post): About posts.`,
        `- ${LLMS_TODO.more}`,
      ].join("\n"),
    );
    expect(p.placeholders).toEqual([LLMS_TODO.summary, LLMS_TODO.more]);
  });

  it("uses the part of the title after the last separator of an inner page when there is no og:site_name", () => {
    expect(llmsPatch(html("<p>x</p>", "<title>Guide - Tips | Example Blog</title>"))!.content).toMatch(/^# Example Blog\n/);
    expect(titleSiteName("Guide – Example")).toBe("Example");
    expect(titleSiteName("No separator")).toBeNull();
  });

  it("uses the part of the title before the first separator of a home page", () => {
    expect(llmsPatch(html("<p>x</p>", "<title>Example — Tools | for the web</title>"), `${SITE}/`)!.content).toMatch(/^# Example\n/);
    expect(titleSiteName("Example | Tools", true)).toBe("Example");
  });

  it("uses the host when the page has no site name", () => {
    expect(llmsPatch(html("<p>x</p>", "<title>Plain title</title>"))!.content).toMatch(/^# example\.com\n/);
  });

  it("uses the meta description of the home page as the summary", () => {
    const doc = html("<h1>Home</h1>", '<title>Example</title><meta name="description" content="Tools for the web.">');
    const p = llmsPatch(doc, `${SITE}/`)!;
    expect(p.content).toContain("\n> Tools for the web.\n");
    expect(p.placeholders).toEqual([LLMS_TODO.more]);
  });

  it("uses a placeholder for the note of a page without a description, and the H1 without a title", () => {
    const p = llmsPatch(html("<h1>Only a heading</h1><p>x</p>"))!;
    expect(p.content).toContain(`- [Only a heading](${SITE}/blog/post): ${LLMS_TODO.note}`);
    expect(p.placeholders).toEqual([LLMS_TODO.summary, LLMS_TODO.note, LLMS_TODO.more]);
  });

  it("escapes the Markdown characters in the link title and uses the canonical URL", () => {
    const doc = html(
      "<p>x</p>",
      `<title>Arrays [a] (b) \\ c</title><link rel="canonical" href="${SITE}/canonical(1)">`,
    );
    const line = llmsPatch(doc)!.content.split("\n").find((l) => l.startsWith("- ["))!;
    expect(line).toBe(`- [Arrays \\[a\\] \\(b\\) \\\\ c](${SITE}/canonical%281%29): ${LLMS_TODO.note}`);
    expect(line).toMatch(LINK_LINE);
  });

  it("gives a draft that the llms.txt parser reads as valid", () => {
    const doc = html("<h1>Home</h1>", '<title>Example — Tools for the web</title><meta name="description" content="Tools.">');
    const parsed = parseLlmsTxt(llmsPatch(doc, `${SITE}/`)!.content);
    expect(parsed.title).toBe("Example");
    expect(parsed.summary).toBe("Tools.");
    expect(parsed.linkCount).toBe(1);
  });

  it("gives no patch when llms.txt exists, also when it fails the other llms checks", () => {
    const s = side(ok(`${SITE}/llms.txt`, "Some text without a heading."));
    const r = buildReport(res(fixture("good.html"), { url: `${SITE}/blog/post` }), s);
    expect(r.fixes.map((f) => f.id)).toEqual(expect.arrayContaining(["llms.h1", "llms.summary", "llms.links"]));
    expect(r.fixes.filter((f) => f.id.startsWith("llms.") && f.patch)).toEqual([]);
  });

  it("gives no patch when the server refused the request for llms.txt", () => {
    const s = side(res("Forbidden", { url: `${SITE}/llms.txt`, status: 403, contentType: "text/plain" }));
    expect(llmsPatch(html("<p>x</p>", "<title>T</title>"), undefined, s)).toBeUndefined();
  });
});

describe("llmsPageFacts", () => {
  it("keeps the noindex state and the home state of the page", () => {
    const doc = html("<h1>Home</h1>", '<meta name="robots" content="noindex"><title>Home</title>');
    const r = res(doc, { url: `${SITE}/` });
    const facts = llmsPageFacts(analyzePage(r), analyzeMetaOg(loadHtml(doc), r.finalUrl));
    expect(facts).toMatchObject({ url: `${SITE}/`, title: "Home", home: true, indexable: false });
  });

  it("collapses new lines and caps the length of link text", () => {
    expect(escapeLinkText("a\n\nb")).toBe("a b");
    expect(escapeLinkText("x".repeat(500)).length).toBeLessThanOrEqual(120);
  });
});

describe("siteLlmsPatch", () => {
  it("groups the pages by the first path segment, in discovery order", () => {
    const pages = [
      page({ url: `${SITE}/`, title: "Home", description: "The site.", home: true, siteName: "Example" }),
      page({ url: `${SITE}/docs/start`, title: "Start", description: "How to start." }),
      page({ url: `${SITE}/blog/one`, title: "One" }),
      page({ url: `${SITE}/about`, title: "About" }),
      page({ url: `${SITE}/docs/api`, title: "API" }),
    ];
    const p = siteLlmsPatch(SITE, pages)!;
    expect(p.kind).toBe("llms.txt");
    expect(p.content).toBe(
      [
        "# Example",
        "",
        "> The site.",
        "",
        `## ${ROOT_SECTION}`,
        "",
        `- [Home](${SITE}/): The site.`,
        `- [About](${SITE}/about)`,
        "",
        "## docs",
        "",
        `- [Start](${SITE}/docs/start): How to start.`,
        `- [API](${SITE}/docs/api)`,
        "",
        "## blog",
        "",
        `- [One](${SITE}/blog/one)`,
      ].join("\n"),
    );
    expect(p.placeholders).toEqual([]);
    expect(p.apply).toContain("first path segments");
  });

  it("prefers a site name that the titles of two inner pages have in common to the name in the home page title", () => {
    const pages = [
      page({ url: `${SITE}/`, title: "Tagline | Brand", home: true, titleSiteName: "Tagline" }),
      page({ url: `${SITE}/a`, titleSiteName: "Brand" }),
      page({ url: `${SITE}/b`, titleSiteName: "Brand" }),
    ];
    expect(siteLlmsPatch(SITE, pages)!.content).toMatch(/^# Brand\n/);
    expect(siteLlmsPatch(SITE, pages.slice(0, 2))!.content).toMatch(/^# Tagline\n/);
  });

  it("ignores the language root of the home page in the section names", () => {
    const pages = [
      page({ url: `${SITE}/en`, title: "Home", home: true }),
      page({ url: `${SITE}/en/about`, title: "About" }),
      page({ url: `${SITE}/en/news/one`, title: "One" }),
      page({ url: `${SITE}/de/news/eins`, title: "Eins" }),
    ];
    const headings = siteLlmsPatch(SITE, pages)!.content.split("\n").filter((l) => l.startsWith("## "));
    expect(headings).toEqual([`## ${ROOT_SECTION}`, "## news", "## de"]);
  });

  it("skips noindex pages and duplicate URLs, and uses a placeholder summary without a home page", () => {
    const pages = [
      page({ url: `${SITE}/a/1`, title: "One" }),
      page({ url: `${SITE}/a/1`, title: "Again" }),
      page({ url: `${SITE}/a/2`, title: "Hidden", indexable: false }),
    ];
    const p = siteLlmsPatch(SITE, pages)!;
    expect(p.content).not.toContain("Again");
    expect(p.content).not.toContain("Hidden");
    expect(p.content).toContain(`> ${LLMS_TODO.summary}`);
    expect(p.content).toMatch(/^# example\.com\n/);
  });

  it("keeps at most the maximum number of links, all valid Markdown links", () => {
    const pages = Array.from({ length: MAX_LLMS_LINKS + 20 }, (_, i) => page({ url: `${SITE}/p/${i}`, title: `Page ] (${i})` }));
    const links = siteLlmsPatch(SITE, pages)!.content.split("\n").filter((l) => l.startsWith("- "));
    expect(links).toHaveLength(MAX_LLMS_LINKS);
    for (const l of links) expect(l).toMatch(LINK_LINE);
  });

  it("adds a placeholder line when the site has more pages than the audit read", () => {
    const p = siteLlmsPatch(SITE, [page({ url: `${SITE}/`, title: "Home" })], true)!;
    expect(p.content).toContain(`## ${MORE_SECTION}\n\n- ${LLMS_TODO.more}`);
  });

  it("gives null when no page is left", () => {
    expect(siteLlmsPatch(SITE, [page({ url: `${SITE}/x`, indexable: false })])).toBeNull();
  });
});
