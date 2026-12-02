import { afterEach, describe, expect, it, vi } from "vitest";
import { loadHtml } from "../src/html/parse.js";
import { AuditError } from "../src/http.js";
import {
  MAX_LINK_HEADER,
  analyzeLlmsLinks,
  discoverLlmsLinks,
  parseLinkHeader,
  validateLlmsLinks,
  type LlmsLinks,
} from "../src/tools/check-llms-links.js";
import { fixture, growthRatio, html, LINEAR, res } from "./helpers.js";

const PAGE = "https://example.com/blog/geo-guide";
const MD_URL = "https://example.com/blog/geo-guide.md";
const LLMS_URL = "https://example.com/llms.txt";
const MD = fixture("llms-links-page.md");
const LLMS = fixture("llms.txt");

const md = (body: string, over = {}) => res(body, { url: MD_URL, contentType: "text/markdown; charset=utf-8", ...over });
const txt = (body: string, over = {}) => res(body, { url: LLMS_URL, contentType: "text/plain", ...over });
const links = (over: Partial<LlmsLinks> = {}): LlmsLinks => ({
  pageUrl: PAGE,
  markdownAlternate: { url: MD_URL, source: "html" },
  describedBy: { url: LLMS_URL, source: "html" },
  ...over,
});

describe("parseLinkHeader", () => {
  it("parses several links with quoted and unquoted parameters", () => {
    const h = '<https://example.com/a.md>; rel="alternate"; type="text/markdown", </llms.txt>; rel=describedby';
    expect(parseLinkHeader(h, PAGE)).toEqual([
      { url: "https://example.com/a.md", rel: ["alternate"], type: "text/markdown" },
      { url: "https://example.com/llms.txt", rel: ["describedby"], type: null },
    ]);
  });

  it("splits a rel list and lowercases the relation types and the media type", () => {
    const [l] = parseLinkHeader('<x.md>; REL="Alternate  DescribedBy"; Type="Text/Markdown; charset=utf-8"', PAGE);
    expect(l).toEqual({ url: "https://example.com/blog/x.md", rel: ["alternate", "describedby"], type: "text/markdown" });
  });

  it("keeps a comma and a semicolon inside a quoted parameter", () => {
    const h = '<a.md>; title="one, two; three"; rel="alternate"; type="text/markdown", <b>; rel="next"';
    const out = parseLinkHeader(h, PAGE);
    expect(out).toHaveLength(2);
    expect(out[0]?.rel).toEqual(["alternate"]);
    expect(out[1]?.rel).toEqual(["next"]);
  });

  it("decodes backslash escapes in a quoted string", () => {
    const [l] = parseLinkHeader('<a>; title="say \\"hi\\""; rel="alternate"', PAGE);
    expect(l?.rel).toEqual(["alternate"]);
  });

  it("resolves relative URIs against the page URL", () => {
    const out = parseLinkHeader('<../llms.txt>; rel=describedby, <//cdn.example.net/x.md>; rel=alternate', PAGE);
    expect(out.map((l) => l.url)).toEqual(["https://example.com/llms.txt", "https://cdn.example.net/x.md"]);
  });

  it("uses the first occurrence of a repeated parameter", () => {
    const [l] = parseLinkHeader('<a>; rel="alternate"; rel="describedby"', PAGE);
    expect(l?.rel).toEqual(["alternate"]);
  });

  it("skips malformed links and continues with the next link", () => {
    const h = 'garbage; rel="alternate", <javascript:alert(1)>; rel=alternate, <>; rel=x, <ok>; rel=next; junk, <b>;;rel=prev';
    const out = parseLinkHeader(h, PAGE);
    expect(out.map((l) => l.url)).toEqual(["https://example.com/blog/ok", "https://example.com/blog/b"]);
    expect(out[1]?.rel).toEqual(["prev"]);
  });

  it("returns an empty list for an empty header, a null header and an unclosed bracket", () => {
    expect(parseLinkHeader("", PAGE)).toEqual([]);
    expect(parseLinkHeader(null, PAGE)).toEqual([]);
    expect(parseLinkHeader('<https://example.com/a.md; rel="alternate"', PAGE)).toEqual([]);
  });

  it("accepts an unterminated quoted value at the end of the header", () => {
    expect(parseLinkHeader('<a>; rel="alternate', PAGE)[0]?.rel).toEqual(["alternate"]);
  });

  it("reads only the first 8 KB of the header", () => {
    const filler = `<f>; title="${"x".repeat(MAX_LINK_HEADER)}"`;
    expect(parseLinkHeader(`${filler}, <late.md>; rel=alternate; type=text/markdown`, PAGE)).toEqual([
      { url: "https://example.com/blog/f", rel: [], type: null },
    ]);
  });

  it("parses hostile headers of up to 1 MB in linear time", () => {
    const hostile = (n: number) => [
      "<".repeat(n),
      `<a>${";".repeat(n)}`,
      `<a>; rel="${"\\".repeat(n)}`,
      ",".repeat(n),
      `<a>; rel=${"a ".repeat(n / 2)}`,
    ];
    const parseAll = (headers: string[]) => headers.map((h) => parseLinkHeader(h, PAGE));
    expect(growthRatio(hostile, parseAll, 1 << 18)).toBeLessThan(LINEAR);
  });
});

describe("discoverLlmsLinks", () => {
  it("finds both links in HTML and resolves them against the document base", () => {
    const $ = loadHtml(
      html(
        "",
        '<base href="https://example.com/docs/"><link rel="alternate" type="text/markdown; charset=utf-8" href="guide.md"><link rel="describedby" href="llms.txt">',
      ),
    );
    expect(discoverLlmsLinks($, PAGE, null)).toEqual({
      pageUrl: PAGE,
      markdownAlternate: { url: "https://example.com/docs/guide.md", source: "html" },
      describedBy: { url: "https://example.com/docs/llms.txt", source: "html" },
    });
  });

  it("finds both links in the Link header", () => {
    const $ = loadHtml(html("<p>x</p>"));
    const h = '<geo-guide.html.md>; rel="alternate"; type="text/markdown", </llms.txt>; rel="describedby"';
    expect(discoverLlmsLinks($, PAGE, h)).toMatchObject({
      markdownAlternate: { url: "https://example.com/blog/geo-guide.html.md", source: "header" },
      describedBy: { url: LLMS_URL, source: "header" },
    });
  });

  it("gives the HTML link priority over the header for each relation", () => {
    const $ = loadHtml(html("", '<link rel="alternate" type="text/markdown" href="/from-html.md">'));
    const h = '</from-header.md>; rel=alternate; type="text/markdown", </blog/llms.txt>; rel=describedby';
    const out = discoverLlmsLinks($, PAGE, h);
    expect(out.markdownAlternate).toEqual({ url: "https://example.com/from-html.md", source: "html" });
    expect(out.describedBy).toEqual({ url: "https://example.com/blog/llms.txt", source: "header" });
  });

  it("ignores alternates of another type and links that are not http(s)", () => {
    const $ = loadHtml(
      html(
        "",
        '<link rel="alternate" hreflang="de" href="/de/"><link rel="alternate" type="application/rss+xml" href="/feed"><link rel="describedby" href="javascript:void(0)">',
      ),
    );
    const out = discoverLlmsLinks($, PAGE, '</feed>; rel="alternate"; type="application/atom+xml"');
    expect(out.markdownAlternate).toBeNull();
    expect(out.describedBy).toBeNull();
  });
});

describe("analyzeLlmsLinks: markdown alternate", () => {
  const only = (fetched: Parameters<typeof analyzeLlmsLinks>[1], words = 90) =>
    analyzeLlmsLinks(links({ describedBy: null }), fetched, words);

  it("passes for full markdown with the type text/markdown", () => {
    const r = only({ markdown: md(MD) });
    expect(r.markdownAlternate).toMatchObject({ url: MD_URL, status: 200, ok: true, contentType: "text/markdown; charset=utf-8" });
    expect(r.markdownAlternate?.words).toBeGreaterThan(80);
    expect(r.checks).toEqual([expect.objectContaining({ id: "llms.markdown_alternate.valid", category: "geo", impact: "low", score: 1 })]);
    expect(r.describedBy).toBeNull();
  });

  it("accepts text/plain", () => {
    expect(only({ markdown: md(MD, { contentType: "text/plain" }) }).checks[0]?.score).toBe(1);
  });

  it("gives partial credit for another content type", () => {
    const r = only({ markdown: md(MD, { contentType: "application/octet-stream" }) });
    expect(r.checks[0]).toMatchObject({ score: 0.5, fix: expect.stringContaining("text/markdown") });
    expect(r.markdownAlternate?.ok).toBe(false);
  });

  it("gives partial credit when the markdown has less than half the words of the page", () => {
    const r = only({ markdown: md(MD) }, 1000);
    expect(r.markdownAlternate?.note).toMatch(/markdown version looks incomplete/);
    expect(r.checks[0]).toMatchObject({ score: 0.5, fix: expect.stringContaining("full main content") });
  });

  it("combines a wrong content type and incomplete content", () => {
    expect(only({ markdown: md(MD, { contentType: "application/json" }) }, 1000).checks[0]?.score).toBe(0.25);
  });

  it("skips the completeness rule when the page word count is zero", () => {
    expect(only({ markdown: md("# Short") }, 0).checks[0]?.score).toBe(1);
  });

  it("fails an HTML soft 404", () => {
    const r = only({ markdown: md("<!doctype html><html><body>App</body></html>", { contentType: "text/html" }) });
    expect(r.checks[0]).toMatchObject({ score: 0, fix: expect.stringContaining("catch-all route") });
    expect(r.markdownAlternate?.note).toMatch(/soft 404/);
  });

  it("fails a 404 and an empty file", () => {
    expect(only({ markdown: md("Not found", { status: 404 }) }).checks[0]).toMatchObject({
      score: 0,
      message: expect.stringContaining("HTTP 404"),
    });
    expect(only({ markdown: md("  \n") }).checks[0]?.score).toBe(0);
  });

  it("fails a target that throws an AuditError", () => {
    const err = new AuditError("TIMEOUT", "The request timed out.", { url: MD_URL });
    const r = only({ markdown: err });
    expect(r.markdownAlternate).toMatchObject({ url: MD_URL, status: null, ok: false, note: "the request timed out" });
    expect(r.checks[0]?.score).toBe(0);
  });

  it("fails a target that the caller did not fetch", () => {
    expect(only({}).checks[0]).toMatchObject({ score: 0, message: expect.stringContaining("did not fetch") });
  });
});

describe("analyzeLlmsLinks: describedby", () => {
  const only = (l: Partial<LlmsLinks>, fetched: Parameters<typeof analyzeLlmsLinks>[1]) =>
    analyzeLlmsLinks(links({ markdownAlternate: null, ...l }), fetched, 100);

  it("passes for a real llms.txt at the site root", () => {
    const r = only({}, { describedBy: txt(LLMS) });
    expect(r.describedBy).toEqual({ url: LLMS_URL, status: 200, title: "Example Co", ok: true });
    expect(r.checks).toEqual([expect.objectContaining({ id: "llms.describedby", impact: "low", score: 1 })]);
  });

  it("passes for a subpath llms.txt that covers the page", () => {
    const url = "https://example.com/blog/llms.txt";
    const r = only({ describedBy: { url, source: "header" } }, { describedBy: txt(LLMS, { url }) });
    expect(r.checks[0]?.score).toBe(1);
  });

  it("gives partial credit for a subpath llms.txt that does not cover the page", () => {
    const url = "https://example.com/docs/llms.txt";
    const r = only({ describedBy: { url, source: "html" } }, { describedBy: txt(LLMS, { url }) });
    expect(r.checks[0]).toMatchObject({ score: 0.5, fix: expect.stringContaining("parent directory") });
  });

  it("fails a file without an H1", () => {
    const r = only({}, { describedBy: txt("Some notes\n- [a](https://example.com/a)") });
    expect(r.describedBy).toMatchObject({ ok: false, title: null });
    expect(r.checks[0]).toMatchObject({ score: 0, fix: expect.stringContaining("# <Site or project name>") });
  });

  it("fails an HTML soft 404 and a 404", () => {
    expect(only({}, { describedBy: txt("<!doctype html><html></html>", { contentType: "text/html" }) }).checks[0]?.score).toBe(0);
    expect(only({}, { describedBy: txt("nope", { status: 404 }) }).describedBy).toMatchObject({ status: 404, ok: false });
  });

  it("fails a link to another host and accepts the www variant of the same host", () => {
    const other = only({ describedBy: { url: "https://evil.example.net/llms.txt", source: "header" } }, { describedBy: txt(LLMS) });
    expect(other.checks[0]).toMatchObject({ score: 0, message: expect.stringContaining("another host (evil.example.net)") });
    const www = only({ describedBy: { url: "https://www.example.com/llms.txt", source: "html" } }, { describedBy: txt(LLMS) });
    expect(www.checks[0]?.score).toBe(1);
  });

  it("fails a target that throws an AuditError", () => {
    const r = only({}, { describedBy: new AuditError("NETWORK_ERROR", "Could not fetch.", { url: LLMS_URL }) });
    expect(r.describedBy).toMatchObject({ status: null, ok: false, note: "Could not fetch" });
  });

  it("emits no check when the page advertises no links", () => {
    expect(analyzeLlmsLinks(links({ markdownAlternate: null, describedBy: null }), {}, 100)).toEqual({
      markdownAlternate: null,
      describedBy: null,
      checks: [],
    });
  });

  it("caps a hostile URL in the message", () => {
    const url = `https://evil.example.net/${"a".repeat(5000)}`;
    const r = only({ describedBy: { url, source: "header" } }, {});
    expect(r.checks[0]!.message.length).toBeLessThan(500);
  });
});

describe("validateLlmsLinks", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("fetches both targets in parallel and validates them", async () => {
    const fetchMock = vi.fn(async (url: URL | string, init?: RequestInit) => {
      const href = String(url);
      const accept = new Headers(init?.headers).get("accept") ?? "";
      if (href === MD_URL) {
        expect(accept).toMatch(/^text\/markdown/);
        return new Response(MD, { headers: { "content-type": "text/markdown" } });
      }
      if (href === LLMS_URL) return new Response(LLMS, { headers: { "content-type": "text/plain" } });
      return new Response("Not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const r = await validateLlmsLinks(links(), { pageWordCount: 100 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(r.checks.map((c) => [c.id, c.score])).toEqual([
      ["llms.markdown_alternate.valid", 1],
      ["llms.describedby", 1],
    ]);
  });

  it("reports a network failure as a failed target and does not throw", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
      }),
    );
    const r = await validateLlmsLinks(links(), { pageWordCount: 100 });
    expect(r.markdownAlternate).toMatchObject({ ok: false, note: expect.stringContaining("ECONNREFUSED") });
    expect(r.describedBy).toMatchObject({ ok: false });
    expect(r.checks.every((c) => c.score === 0)).toBe(true);
  });

  it("does not fetch a describedby target on another host", async () => {
    const fetchMock = vi.fn(async () => new Response(LLMS, { headers: { "content-type": "text/plain" } }));
    vi.stubGlobal("fetch", fetchMock);
    const r = await validateLlmsLinks(
      links({ markdownAlternate: null, describedBy: { url: "https://evil.example.net/llms.txt", source: "header" } }),
      { pageWordCount: 100 },
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r.checks[0]?.score).toBe(0);
  });

  it("makes no request when the page advertises no links", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const r = await validateLlmsLinks(links({ markdownAlternate: null, describedBy: null }), { pageWordCount: 100 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r.checks).toEqual([]);
  });
});

/** A Response whose `url` is a redirect target, as fetch reports it after it follows a redirect. */
function redirected(body: string, finalUrl: string, type = "text/markdown") {
  const r = new Response(body, { headers: { "content-type": type } });
  Object.defineProperty(r, "url", { value: finalUrl });
  return r;
}

// A page under audit is untrusted. It must not make the server request another host,
// before the fetch or after a redirect.
describe("validateLlmsLinks: same-site rule", () => {
  afterEach(() => vi.unstubAllGlobals());

  const PAGE_URL = "https://example.com/docs/page";
  const only = (over: Partial<LlmsLinks>): LlmsLinks => ({ pageUrl: PAGE_URL, markdownAlternate: null, describedBy: null, ...over });

  it("does not fetch a markdown alternate on another host, also not a loopback address", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    for (const url of ["https://other.example/x.md", "http://127.0.0.1:8080/x.md", "http://localhost/x.md"]) {
      const r = await validateLlmsLinks(only({ markdownAlternate: { url, source: "html" } }), { pageWordCount: 10 });
      expect(r.markdownAlternate).toMatchObject({ ok: false, status: null });
      expect(r.markdownAlternate?.note).toMatch(/another host/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fails a markdown alternate that redirects to another host", async () => {
    vi.stubGlobal("fetch", async () => redirected("# x\n" + "word ".repeat(50), "https://cdn.other.example/x.md"));
    const r = await validateLlmsLinks(
      only({ markdownAlternate: { url: "https://example.com/docs/page.md", source: "html" } }),
      { pageWordCount: 10 },
    );
    expect(r.markdownAlternate?.ok).toBe(false);
    expect(r.markdownAlternate?.note).toMatch(/redirects to another host/);
  });

  it("fails a describedby link that redirects to an llms.txt on another host", async () => {
    vi.stubGlobal("fetch", async () => redirected(fixture("llms.txt"), "https://b.example/llms.txt", "text/plain"));
    const r = await validateLlmsLinks(
      only({ describedBy: { url: "https://example.com/llms.txt", source: "header" } }),
      { pageWordCount: 10 },
    );
    expect(r.describedBy?.ok).toBe(false);
    expect(r.describedBy?.note).toMatch(/redirects to another host/);
  });

  it("accepts a same-site redirect (www and apex are the same site)", async () => {
    vi.stubGlobal("fetch", async () => redirected(fixture("llms.txt"), "https://www.example.com/llms.txt", "text/plain"));
    const r = await validateLlmsLinks(
      only({ describedBy: { url: "https://example.com/llms.txt", source: "html" } }),
      { pageWordCount: 10 },
    );
    expect(r.describedBy?.ok).toBe(true);
  });
});
