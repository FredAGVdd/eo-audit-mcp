import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditError } from "../src/http.js";
import {
  MAX_SECTIONS,
  analyzeLlmsTxt,
  atxHeading,
  checkLlmsTxt,
  countLinks,
  fileStatus,
  parseLlmsTxt,
} from "../src/tools/check-llms-txt.js";
import { fixture, growthRatio, LINEAR, res, stubFetch } from "./helpers.js";

const ORIGIN = "https://example.com";
const txt = (body: string, over = {}) =>
  res(body, { url: `${ORIGIN}/llms.txt`, contentType: "text/plain; charset=utf-8", ...over });
const notFound = (path: string) => res("Not found", { url: `${ORIGIN}${path}`, status: 404, contentType: "text/plain" });

describe("parseLlmsTxt", () => {
  it("parses H1, blockquote summary, H2 sections and links", () => {
    const p = parseLlmsTxt(fixture("llms.txt"));
    expect(p.title).toBe("Example Co");
    expect(p.summary).toMatch(/^Example Co publishes practical guides/);
    expect(p.sections).toEqual([
      { name: "Guides", links: 2 },
      { name: "Docs", links: 1 },
      { name: "Optional", links: 1 },
    ]);
    expect(p.sectionCount).toBe(3);
    expect(p.linkCount).toBe(4);
    expect(p.hasOptionalSection).toBe(true);
  });

  it("handles a BOM, CRLF and a file with only an H1", () => {
    const p = parseLlmsTxt("﻿# Only Title\r\n");
    expect(p.title).toBe("Only Title");
    expect(p.summary).toBeNull();
    expect(p.sections).toEqual([]);
    expect(p.linkCount).toBe(0);
  });

  it("caps sections at MAX_SECTIONS but reports the full count", () => {
    const body = ["# Big"].concat(Array.from({ length: 30 }, (_, i) => `## S${i}\n- [x](https://e.com/${i})`)).join("\n");
    const p = parseLlmsTxt(body);
    expect(p.sections).toHaveLength(MAX_SECTIONS);
    expect(p.sectionCount).toBe(30);
    expect(p.linkCount).toBe(30);
  });
});

describe("fileStatus", () => {
  it("treats an HTML soft-404 (200 + text/html) as absent", () => {
    const s = fileStatus(txt("<!doctype html><html><body>App</body></html>", { contentType: "text/html" }));
    expect(s.present).toBe(false);
    expect(s.bytes).toBe(0);
    expect(s.note).toMatch(/soft 404/);
  });

  it("sniffs HTML even when served as text/plain", () => {
    expect(fileStatus(txt("<html><body>x</body></html>")).present).toBe(false);
  });

  it("treats 404 and empty files as absent", () => {
    const s = fileStatus(notFound("/llms.txt"));
    expect(s).toMatchObject({ present: false, status: 404, bytes: 0, note: "HTTP 404" });
    expect(fileStatus(txt("   \n")).present).toBe(false);
  });

  it("accepts an AuditError as absent", () => {
    const s = fileStatus(new AuditError("TIMEOUT", "Timed out", { url: `${ORIGIN}/llms.txt` }));
    expect(s).toMatchObject({ present: false, status: null, bytes: 0, url: `${ORIGIN}/llms.txt`, note: "Timed out" });
  });

  it("reports byte length for a present file", () => {
    const s = fileStatus(txt("# Ä"));
    expect(s.present).toBe(true);
    expect(s.bytes).toBe(4);
  });
});

describe("analyzeLlmsTxt", () => {
  it("names a locale redirect that leads to a 404", () => {
    const redirected = res("Not found", {
      url: `${ORIGIN}/llms.txt`,
      finalUrl: `${ORIGIN}/en/llms.txt`,
      status: 404,
      contentType: "text/html",
    });
    const present = analyzeLlmsTxt(ORIGIN, redirected, notFound("/llms-full.txt")).checks.find((c) => c.id === "llms.present");
    expect(present?.message).toContain("after a redirect to /en/llms.txt");
    expect(present?.message).toContain("without a redirect");
  });

  it("says that the site refused the request, not that the file is missing, after HTTP 401 or 403", () => {
    const refused = res("Forbidden", { url: `${ORIGIN}/llms.txt`, status: 403, contentType: "text/html" });
    const r = analyzeLlmsTxt(ORIGIN, refused, notFound("/llms-full.txt"));
    const present = r.checks.find((c) => c.id === "llms.present");
    expect(present?.message).toContain("refused the request");
    expect(present?.message).not.toContain("No llms.txt");
  });

  it("passes every check for a well-formed llms.txt", () => {
    const r = analyzeLlmsTxt(ORIGIN, txt(fixture("llms.txt")), notFound("/llms-full.txt"));
    expect(r.llmsTxt.present).toBe(true);
    expect(r.llmsTxt.parsed?.title).toBe("Example Co");
    expect(r.checks.map((c) => c.id)).toEqual(["llms.present", "llms.h1", "llms.summary", "llms.links"]);
    expect(r.findings).toEqual([]);
    expect(r.links).toBeNull();
  });

  it("gives every llms.txt check a low GEO impact", () => {
    const r = analyzeLlmsTxt(ORIGIN, txt("no heading here"), notFound("/llms-full.txt"));
    for (const c of r.checks) expect(c).toMatchObject({ category: "geo", impact: "low" });
    expect(r.checks.map((c) => c.id)).toEqual(["llms.present", "llms.h1", "llms.summary", "llms.links"]);
  });

  it("states who reads llms.txt and cites the spec when the file is absent", () => {
    const c = analyzeLlmsTxt(ORIGIN, notFound("/llms.txt"), notFound("/llms-full.txt")).checks[0];
    expect(c).toMatchObject({ id: "llms.present", category: "geo", impact: "low", score: 0 });
    expect(c?.message).toMatch(/coding agents and IDE assistants/);
    expect(c?.message).toMatch(/no confirmed use by AI answer engines or Google Search/);
    expect(c?.fix).toContain("https://llmstxt.org");
  });

  it("adds the llms.txt v2 link checks and the links summary when the caller passes them", () => {
    const linkCheck = { id: "llms.describedby" as const, category: "geo" as const, impact: "low" as const, score: 1, message: "ok" };
    const links = {
      markdownAlternate: null,
      describedBy: { url: `${ORIGIN}/llms.txt`, status: 200, title: "Example Co", ok: true },
      checks: [linkCheck],
    };
    const r = analyzeLlmsTxt(ORIGIN, txt(fixture("llms.txt")), notFound("/llms-full.txt"), links);
    expect(r.links).toEqual({ markdownAlternate: null, describedBy: links.describedBy });
    expect(r.checks.at(-1)).toEqual(linkCheck);
  });

  it("fails only llms.present when absent and skips the parse checks", () => {
    const r = analyzeLlmsTxt(ORIGIN, notFound("/llms.txt"), notFound("/llms-full.txt"));
    expect(r.llmsTxt.parsed).toBeNull();
    expect(r.checks.map((c) => c.id)).toEqual(["llms.present"]);
    expect(r.checks[0]?.score).toBe(0);
  });

  it("falls back to the origin URL when an AuditError carries none", () => {
    const err = new AuditError("NETWORK_ERROR", "boom");
    const r = analyzeLlmsTxt(ORIGIN, err, err);
    expect(r.llmsTxt.url).toBe(`${ORIGIN}/llms.txt`);
    expect(r.llmsFullTxt.url).toBe(`${ORIGIN}/llms-full.txt`);
  });

  it("treats llms-full.txt as informational only", () => {
    const withFull = analyzeLlmsTxt(
      ORIGIN,
      txt(fixture("llms.txt")),
      txt("one two three", { url: `${ORIGIN}/llms-full.txt` }),
    );
    const withoutFull = analyzeLlmsTxt(ORIGIN, txt(fixture("llms.txt")), notFound("/llms-full.txt"));
    expect(withFull.llmsFullTxt).toMatchObject({ present: true, words: 3 });
    expect(withoutFull.llmsFullTxt).toMatchObject({ present: false, words: 0 });
    expect(withoutFull.checks).toEqual(withFull.checks);
    expect(withoutFull.findings).toEqual([]);
    expect(withoutFull.checks.some((c) => /full/i.test(c.id))).toBe(false);
  });
});

describe("llms-full.txt", () => {
  const full = (body: string, over = {}) =>
    res(body, { url: `${ORIGIN}/llms-full.txt`, contentType: "text/markdown; charset=utf-8", ...over });
  const analyzeFull = (f: Parameters<typeof analyzeLlmsTxt>[2]) => analyzeLlmsTxt(ORIGIN, txt(fixture("llms.txt")), f);

  it("reports presence, bytes and word count for a real llms-full.txt", () => {
    const r = analyzeFull(full(fixture("llms-full.txt")));
    expect(r.llmsFullTxt).toEqual({
      url: `${ORIGIN}/llms-full.txt`,
      status: 200,
      present: true,
      bytes: 1059,
      words: 155,
    });
  });

  it("treats an HTML soft-404 llms-full.txt as absent", () => {
    const r = analyzeFull(full("<!DOCTYPE html><html><body>Not here</body></html>", { contentType: "text/html" }));
    expect(r.llmsFullTxt).toMatchObject({ present: false, bytes: 0, words: 0, note: expect.stringMatching(/soft 404/) });
  });

  it("treats an empty llms-full.txt and a network error as absent", () => {
    expect(analyzeFull(full("\n\n")).llmsFullTxt).toMatchObject({ present: false, note: "Empty file" });
    const err = new AuditError("TIMEOUT", "Timed out", { url: `${ORIGIN}/llms-full.txt` });
    expect(analyzeFull(err).llmsFullTxt).toMatchObject({ present: false, status: null, note: "Timed out" });
  });

  it("flags a truncated (> 5 MB) file but still counts it as present", () => {
    const r = analyzeFull(full("word ".repeat(10), { truncated: true }));
    expect(r.llmsFullTxt).toMatchObject({ present: true, truncated: true, words: 10, note: expect.stringMatching(/5 MB/) });
  });

  it("never adds or fails a check, whatever its state", () => {
    const states = [
      full(fixture("llms-full.txt")),
      full("<html></html>", { contentType: "text/html" }),
      notFound("/llms-full.txt"),
      new AuditError("NETWORK_ERROR", "boom"),
    ];
    const checkSets = states.map((s) => analyzeFull(s).checks);
    for (const c of checkSets) expect(c).toEqual(checkSets[0]);
  });
});

describe("checkLlmsTxt (end-to-end over stubbed fetch)", () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubSite(files: Record<string, () => Response>) {
    return stubFetch((u) => files[u.pathname]?.() ?? new Response("Not found", { status: 404 }));
  }

  it("fetches both files from the origin of any page URL", async () => {
    const fn = stubSite({
      "/llms.txt": () => new Response(fixture("llms.txt"), { headers: { "content-type": "text/plain" } }),
      "/llms-full.txt": () => new Response(fixture("llms-full.txt"), { headers: { "content-type": "text/markdown" } }),
    });
    const r = await checkLlmsTxt("https://example.com/deep/page?q=1");
    expect(fn.mock.calls.map(([u]) => String(u)).sort()).toEqual([
      "https://example.com/deep/page?q=1",
      "https://example.com/llms-full.txt",
      "https://example.com/llms.txt",
    ]);
    expect(r.origin).toBe("https://example.com");
    expect(r.llmsTxt.parsed?.title).toBe("Example Co");
    expect(r.llmsFullTxt).toMatchObject({ present: true, words: 155 });
    expect(r.findings).toEqual([]);
    // The page returned 404, so the tool skipped the link validation.
    expect(r.links).toBeNull();
  });

  const page = (head: string) =>
    new Response(`<!doctype html><html><head>${head}</head><body><p>Short page text.</p></body></html>`, {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  const llmsFile = () => new Response(fixture("llms.txt"), { headers: { "content-type": "text/plain" } });

  it("validates the llms.txt v2 links of the page", async () => {
    stubSite({
      "/docs/page": () =>
        page('<link rel="describedby" href="/llms.txt"><link rel="alternate" type="text/markdown" href="/docs/page.md">'),
      "/docs/page.md": () => new Response("# Page\n\nShort page text.", { headers: { "content-type": "text/markdown" } }),
      "/llms.txt": llmsFile,
    });
    const r = await checkLlmsTxt("https://example.com/docs/page");
    expect(r.links?.describedBy).toMatchObject({ url: "https://example.com/llms.txt", ok: true, title: "Example Co" });
    expect(r.links?.markdownAlternate).toMatchObject({ url: "https://example.com/docs/page.md", ok: true });
    expect(r.checks.map((c) => c.id)).toEqual(
      expect.arrayContaining(["llms.present", "llms.markdown_alternate.valid", "llms.describedby"]),
    );
    expect(r.findings).toEqual([]);
  });

  it("reports a broken markdown alternate as a finding", async () => {
    stubSite({
      "/docs/page": () => page('<link rel="alternate" type="text/markdown" href="/docs/missing.md">'),
      "/llms.txt": llmsFile,
    });
    const r = await checkLlmsTxt("https://example.com/docs/page");
    expect(r.links).toMatchObject({ markdownAlternate: { ok: false, status: 404 }, describedBy: null });
    expect(r.findings.map((f) => f.id)).toEqual(["llms.markdown_alternate.valid"]);
  });

  it("sets links to null when the page advertises no links", async () => {
    stubSite({ "/docs/page": () => page(""), "/llms.txt": llmsFile });
    const r = await checkLlmsTxt("https://example.com/docs/page");
    expect(r.links).toBeNull();
    expect(r.checks.map((c) => c.id)).toEqual(["llms.present", "llms.h1", "llms.summary", "llms.links"]);
  });

  it.each([
    ["an HTTP error", () => new Response("Gone", { status: 410 })],
    ["a page that is not HTML", () => new Response("{}", { headers: { "content-type": "application/json" } })],
  ])("skips the link validation quietly after %s", async (_, pageResponse) => {
    stubSite({ "/docs/page": pageResponse, "/llms.txt": llmsFile });
    const r = await checkLlmsTxt("https://example.com/docs/page");
    expect(r.links).toBeNull();
    expect(r.llmsTxt.present).toBe(true);
    expect(r.findings).toEqual([]);
  });

  it("skips the link validation quietly after a network error on the page", async () => {
    stubFetch((u) => {
      if (u.pathname === "/llms.txt") return llmsFile();
      if (u.pathname === "/docs/page") throw new TypeError("fetch failed");
      return new Response("Not found", { status: 404 });
    });
    const r = await checkLlmsTxt("https://example.com/docs/page");
    expect(r.links).toBeNull();
    expect(r.llmsTxt.present).toBe(true);
  });

  it("reads only the first 5 MB of a huge llms-full.txt and does not fail", async () => {
    const big = "lorem ".repeat(1_000_000); // 6 MB
    stubSite({
      "/llms.txt": () => new Response(fixture("llms.txt"), { headers: { "content-type": "text/plain" } }),
      "/llms-full.txt": () => new Response(big, { headers: { "content-type": "text/plain" } }),
    });
    const r = await checkLlmsTxt("https://example.com");
    expect(r.llmsFullTxt).toMatchObject({ present: true, truncated: true, bytes: 5 * 1024 * 1024 });
  });

  it("reports both files absent when the site has neither", async () => {
    stubSite({});
    const r = await checkLlmsTxt("example.com");
    expect(r.llmsTxt.present).toBe(false);
    expect(r.llmsFullTxt.present).toBe(false);
    expect(r.findings.map((f) => f.id)).toEqual(["llms.present"]);
  });
});

describe("parseLlmsTxt: hostile input", () => {
  it("parses a heading followed by a long run of spaces in linear time", () => {
    const doc = (n: number) => `# A${" ".repeat(n)}B\n## S${" ".repeat(n)}x`;
    expect(growthRatio(doc, parseLlmsTxt, 12_500)).toBeLessThan(LINEAR);
  });

  it("counts links on a line of unmatched brackets in linear time", () => {
    const lines = (n: number) => ["[".repeat(n), "[a](".repeat(n / 4), "[]".repeat(n / 2)];
    const countAll = (inputs: string[]) => inputs.map(countLinks);
    expect(growthRatio(lines, countAll, 50_000)).toBeLessThan(LINEAR);
    expect(countAll(lines(200_000))).toEqual([0, 0, 0]);
  });

  it("caps echoed title/summary length", () => {
    const p = parseLlmsTxt(`# ${"T".repeat(10_000)}\n> ${"S".repeat(10_000)}`);
    expect(p.title!.length).toBeLessThanOrEqual(200);
    expect(p.summary!.length).toBeLessThanOrEqual(500);
  });
});

describe("parseLlmsTxt: markdown rules", () => {
  it("keeps a literal trailing # in a heading (C#) but removes a closing sequence", () => {
    expect(atxHeading("# C#")?.text).toBe("C#");
    expect(atxHeading("## Languages: C# ##")?.text).toBe("Languages: C#");
    expect(atxHeading("#NoSpace")).toBeNull();
    expect(atxHeading("####### seven")).toBeNull();
  });

  it("ignores headings inside fenced code blocks", () => {
    const p = parseLlmsTxt("# Acme\n> Sum\n```\n# not a title\n## not a section\n```\n## Docs\n- [a](https://a.dev)");
    expect(p.title).toBe("Acme");
    expect(p.sections).toEqual([{ name: "Docs", links: 1 }]);
  });

  it("needs the H1 to be the first element", () => {
    expect(parseLlmsTxt("Welcome!\n# Acme").title).toBeNull();
    expect(parseLlmsTxt("\n\n# Acme").title).toBe("Acme");
  });

  it("accepts a setext H1", () => {
    const p = parseLlmsTxt("Acme Docs\n=========\n> The summary\n## Pages\n- [x](https://x.dev)");
    expect(p.title).toBe("Acme Docs");
    expect(p.summary).toBe("The summary");
    expect(p.linkCount).toBe(1);
  });

  it("counts well-formed links only", () => {
    expect(countLinks("- [A](https://a.dev): x and [B](https://b.dev)")).toBe(2);
    expect(countLinks("[](https://a.dev) [x]() [y](has space)")).toBe(0);
  });
});

describe("fileStatus: soft-404 detection judges the body", () => {
  it("keeps a markdown llms.txt mis-served as text/html", () => {
    const s = fileStatus(res("# Acme\n> s\n- [x](https://x.dev)", { contentType: "text/html" }));
    expect(s.present).toBe(true);
  });

  it("rejects an HTML fragment served as text/html", () => {
    expect(fileStatus(res("<div>Not found</div>", { contentType: "text/html" })).present).toBe(false);
  });

  it("reports llms.h1 failure when the file does not start with an H1", () => {
    const r = analyzeLlmsTxt(
      "https://x.dev",
      res("Intro text\n# Late title", { contentType: "text/plain" }),
      new AuditError("NETWORK_ERROR", "x"),
    );
    expect(r.findings.map((f) => f.id)).toContain("llms.h1");
  });
});
