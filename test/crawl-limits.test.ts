/**
 * The page limits, the confirmation of a large run, and the deny and priority lists of the crawl.
 * The tests examine the pattern parser, the engine, the `crawl` command and the `eo_audit` tool. All tests use a stub fetch.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCrawlCli } from "../src/cli/crawl.js";
import { confirmLargeRun, positiveWholeNumber } from "../src/cli/large-run.js";
import { crawlSite } from "../src/crawl/engine.js";
import { runCrawl } from "../src/crawl/run.js";
import {
  compileUrlRules,
  DEFAULT_CRAWL_MAX_PAGES,
  isDenied,
  isPriority,
  LARGE_CRAWL_PAGES,
  MAX_PATTERN_LENGTH,
  MAX_PATTERNS,
  parsePatternFile,
  parseUrlPattern,
  readPatternFile,
  slowRegexReason,
  UrlPatternError,
} from "../src/crawl/url-rules.js";
import { eoAuditOutput } from "../src/schemas.js";
import { createServer } from "../src/server.js";
import { HTTP_MAX_CRAWL_PAGES } from "../src/tools/eo-audit.js";
import { auditError, stubFetch } from "./helpers.js";

const SITE = "https://example.com";

afterEach(() => vi.unstubAllGlobals());

function html(body: string): Response {
  return new Response(`<!doctype html><html lang="en"><head><title>Page</title></head><body><main>${body}</main></body></html>`, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

const links = (...hrefs: string[]) => hrefs.map((h) => `<a href="${h}">${h}</a>`).join(" ");

/**
 * A stub site. The home page links to /a, /b, /blog/1, /blog/2, /changelog/x and /docs/1.
 * The sitemap has /docs/2 (an orphan) and /changelog/y. Each fetched path goes into `fetched`.
 */
function stubSite(extraSitemap: string[] = []) {
  const fetched: string[] = [];
  const fn = stubFetch((u) => {
    fetched.push(u.pathname + u.search);
    if (u.pathname === "/robots.txt") return new Response(`User-agent: *\nAllow: /\nSitemap: ${SITE}/sitemap.xml\n`, { headers: { "content-type": "text/plain" } });
    if (u.pathname === "/sitemap.xml") {
      const locs = ["/docs/2", "/changelog/y", ...extraSitemap].map((p) => `<url><loc>${SITE}${p}</loc></url>`).join("");
      return new Response(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs}</urlset>`, {
        headers: { "content-type": "application/xml" },
      });
    }
    if (u.pathname === "/") return html(links("/a", "/b", "/blog/1", "/blog/2", "/changelog/x", "/docs/1"));
    if (u.pathname === "/old-docs") return new Response(null, { status: 301, headers: { location: `${SITE}/changelog/moved` } });
    return html(links("/"));
  });
  return { fn, fetched };
}

/** The paths of the page requests, without robots.txt and the sitemap. */
const pages = (fetched: string[]) => fetched.filter((p) => p !== "/robots.txt" && p !== "/sitemap.xml");

describe("URL patterns", () => {
  it("matches a glob on the path: * stops at /, ** does not", () => {
    const one = parseUrlPattern("/blog/*");
    expect(one.test("/blog/post")).toBe(true);
    expect(one.test("/blog/2024/post")).toBe(false);
    const all = parseUrlPattern("/blog/**");
    expect(all.test("/blog/2024/post")).toBe(true);
    expect(all.test("/blogs")).toBe(false);
  });

  it("adds a leading slash to a glob without one", () => {
    expect(parseUrlPattern("changelog/**").test("/changelog/v2")).toBe(true);
  });

  it("reads the query only when the glob has ?", () => {
    const rules = compileUrlRules({ deny: ["/search", "/list?page=*"] });
    expect(isDenied(rules, new URL(`${SITE}/search?q=x`), true)).toBe(true);
    expect(isDenied(rules, new URL(`${SITE}/list?page=2`), true)).toBe(true);
    expect(isDenied(rules, new URL(`${SITE}/list`), true)).toBe(false);
  });

  it("parses /text/flags as a regular expression when the text has a regex sign", () => {
    const rx = parseUrlPattern("/^\\/docs\\/v[0-9]+\\//i");
    expect(rx.test("/DOCS/v2/intro")).toBe(true);
    expect(rx.test("/docs/latest/")).toBe(false);
    // Without a regex sign, /docs/ is a glob for the path /docs/ only.
    const glob = parseUrlPattern("/docs/");
    expect(glob.test("/docs/")).toBe(true);
    expect(glob.test("/docs/intro")).toBe(false);
    // A glob such as /docs/sim is not a regular expression with the flags s, i and m.
    expect(parseUrlPattern("/docs/sim").test("/docs/sim")).toBe(true);
  });

  it("applies a glob with a scheme to the full URL, also to an external URL", () => {
    const rules = compileUrlRules({ deny: ["https://cdn.example/**"] });
    expect(isDenied(rules, new URL("https://cdn.example/a/b"), false)).toBe(true);
    // A path pattern does not apply to an external URL.
    const path = compileUrlRules({ deny: ["/a/**"] });
    expect(isDenied(path, new URL("https://other.example/a/b"), false)).toBe(false);
    expect(isPriority(compileUrlRules({ priority: ["/a/**"] }), new URL(`${SITE}/a/b`), true)).toBe(true);
  });

  it.each([
    ["an incorrect regular expression", "/[a-+/"],
    ["a nested quantifier", "/(a+)+$/"],
    ["a nested quantifier with braces", "/(\\w{2,})*x/"],
    ["a repeated alternation", "/(a|a)*b/"],
    ["a repeated alternation with a fixed count", "/(a|a){30}b/"],
    ["a repeated group with an alternation in an inner group", "/((a|b)c)*$/"],
    ["a repeated group with an optional inner part", "/(a?)+$/"],
    ["two unbounded quantifiers without ^", "/a*a*b$/"],
    ["three unbounded quantifiers with ^", "/^a*a*a*b/"],
    ["three escaped-class quantifiers", "/\\d+\\d+\\d+x/"],
    ["two open {n,} quantifiers without ^", "/x{2,}y{3,}/"],
    ["two large {n,m} quantifiers without ^", "/a{1,100}b{1,100}/"],
    ["an empty pattern", "   "],
    ["a too long pattern", `/${"a".repeat(MAX_PATTERN_LENGTH)}`],
  ])("refuses %s", (_label, raw) => {
    expect(() => parseUrlPattern(raw)).toThrow(UrlPatternError);
  });

  it.each([
    ["an optional group with an alternation", "/^\\/(en|de)?\\/docs/"],
    ["a group with an alternation and no quantifier", "/\\/(blog|news)\\//"],
    ["a character class with a pipe", "/[a|b]+$/"],
    ["a non-capturing group", "/(?:docs)+$/"],
    ["two unbounded quantifiers with ^", "/^.*foo.*bar/"],
    ["one unbounded quantifier without ^", "/\\?.*sort=/"],
    ["small {n,m} quantifiers", "/a{1,5}b{2,8}c+/"],
    ["a star in a character class", "/[*+]x+/"],
  ])("accepts %s", (_label, raw) => {
    expect(() => parseUrlPattern(raw)).not.toThrow();
  });

  it("gives the reason too-many-quantifiers and a message that suggests ^ or a glob", () => {
    expect(slowRegexReason("a*a*b")).toBe("too-many-quantifiers");
    expect(slowRegexReason("^a*a*b")).toBeNull();
    expect(() => parseUrlPattern("/.*foo.*bar$/")).toThrow(/starts with \^/);
  });

  it("matches the slowest permitted expression against a long hostile path quickly", () => {
    const rx = parseUrlPattern("/^a*a*b/");
    const start = performance.now();
    expect(rx.test("a".repeat(1024))).toBe(false);
    expect(performance.now() - start).toBeLessThan(100);
  });

  it("matches a glob with many wildcards against a long hostile path in linear time", () => {
    const glob = parseUrlPattern(`/${"*a".repeat(90)}*b`);
    const start = performance.now();
    expect(glob.test(`/${"a".repeat(1024)}`)).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
    expect(glob.test(`/${"a".repeat(100)}b`)).toBe(true);
  });

  it("keeps the glob semantics of * and **", () => {
    expect(parseUrlPattern("/a/*/c").test("/a/b/c")).toBe(true);
    expect(parseUrlPattern("/a/*/c").test("/a/b/x/c")).toBe(false);
    expect(parseUrlPattern("/a/**/c").test("/a/b/x/c")).toBe(true);
    expect(parseUrlPattern("/a/***").test("/a/b/c")).toBe(true);
    expect(parseUrlPattern("/a/*").test("/a/")).toBe(true);
    expect(parseUrlPattern("/a/*").test("/ab")).toBe(false);
  });

  it("refuses more than MAX_PATTERNS patterns in one list", () => {
    expect(() => compileUrlRules({ deny: Array.from({ length: MAX_PATTERNS + 1 }, (_, i) => `/p${i}`) })).toThrow(/maximum is/);
  });

  it("reads a pattern file without blank lines and comments", async () => {
    expect(parsePatternFile("# comment\n\n/blog/**\r\n  /tag/*  \n#/x\n")).toEqual(["/blog/**", "/tag/*"]);
    const dir = await mkdtemp(join(tmpdir(), "rules-"));
    try {
      await writeFile(join(dir, "p.txt"), "/docs/**\n");
      expect(await readPatternFile(join(dir, "p.txt"))).toEqual(["/docs/**"]);
      await expect(readPatternFile(join(dir, "missing.txt"))).rejects.toThrow(/Could not read the pattern file/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("page limit values", () => {
  it("accepts any whole number of 1 or more", () => {
    expect(positiveWholeNumber("max-pages", "2000")).toBe(2000);
    expect(positiveWholeNumber("max-pages", "50000")).toBe(50000);
    expect(positiveWholeNumber("max-pages", "0")).toMatch(/whole number of 1 or more/);
    expect(positiveWholeNumber("max-pages", "1.5")).toMatch(/whole number of 1 or more/);
  });

  it("has one shared threshold and a default that is above it", () => {
    expect(LARGE_CRAWL_PAGES).toBe(1000);
    expect(DEFAULT_CRAWL_MAX_PAGES).toBe(50_000);
  });

  it("confirms without a question for 1000 pages or less, or with yes", async () => {
    const confirm = vi.fn(async () => true);
    expect(await confirmLargeRun(1000, false, { interactive: true, confirm })).toBeNull();
    expect(await confirmLargeRun(5000, true, { interactive: false, confirm })).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("crawl engine: deny and priority lists", () => {
  it("never fetches a denied URL, from a link, the sitemap or a redirect, and counts each one time", async () => {
    const site = stubSite();
    const run = await crawlSite(SITE, { maxPages: 50, rules: compileUrlRules({ deny: ["/changelog/**", "/blog/2"] }) });
    expect(pages(site.fetched).some((p) => p.startsWith("/changelog/"))).toBe(false);
    expect(pages(site.fetched)).not.toContain("/blog/2");
    expect(run.records.map((r) => new URL(r.url).pathname)).not.toContain("/changelog/x");
    // /changelog/x and /blog/2 from links, /changelog/y from the sitemap.
    expect(run.skipped.denied).toBe(3);
  });

  it("stops a redirect chain before a denied target", async () => {
    const site = stubSite(["/old-docs"]);
    const run = await crawlSite(SITE, { maxPages: 50, rules: compileUrlRules({ deny: ["/changelog/**"] }) });
    expect(site.fetched).toContain("/old-docs");
    expect(site.fetched).not.toContain("/changelog/moved");
    const old = run.records.find((r) => r.url === `${SITE}/old-docs`);
    expect(old?.status).toBe(301);
    expect(old?.finalUrl).toBe(`${SITE}/changelog/moved`);
  });

  it("gives DENIED_URL when the deny list matches the start URL, before any request", async () => {
    const site = stubSite();
    const err = await auditError(crawlSite(SITE, { maxPages: 10, rules: compileUrlRules({ deny: ["/"] }) }));
    expect(err.code).toBe("DENIED_URL");
    expect(site.fn).not.toHaveBeenCalled();
  });

  it("fetches the priority URLs first, also from the sitemap, in breadth-first order", async () => {
    const site = stubSite();
    await crawlSite(SITE, { maxPages: 50, concurrency: 1, rules: compileUrlRules({ priority: ["/docs/**"] }) });
    const order = pages(site.fetched);
    expect(order.slice(0, 3)).toEqual(["/", "/docs/1", "/docs/2"]);
    expect(order.indexOf("/a")).toBeLessThan(order.indexOf("/b"));
  });

  it("keeps the priority URLs inside a small page limit", async () => {
    const site = stubSite();
    const run = await crawlSite(SITE, { maxPages: 3, concurrency: 1, rules: compileUrlRules({ priority: ["/docs/*"] }) });
    expect(pages(site.fetched)).toEqual(["/", "/docs/1", "/docs/2"]);
    expect(run.truncated).toBe(true);
  });

  it("keeps the orphan rule correct for a priority sitemap URL", async () => {
    stubSite();
    const report = await runCrawl(SITE, { maxPages: 50, rules: compileUrlRules({ priority: ["/docs/**"] }) });
    const orphan = report.issues.find((i) => i.id === "links.orphan");
    expect(orphan?.urls).toContain(`${SITE}/docs/2`);
    expect(orphan?.urls).not.toContain(`${SITE}/docs/1`);
  });
});

describe("crawl engine: memory of a large crawl", () => {
  it("keeps link counts, not link objects, and counts the inlinks correctly on 3000 pages", async () => {
    // A tree: each page links two times to the home page, to 20 shared navigation pages and to 10 child pages.
    const nav = Array.from({ length: 20 }, (_, i) => `/nav${i}`);
    stubFetch((u) => {
      if (u.pathname === "/robots.txt" || u.pathname === "/sitemap.xml") return new Response("no", { status: 404 });
      const n = Number(/^\/p(\d+)$/.exec(u.pathname)?.[1] ?? 0);
      const children = Array.from({ length: 10 }, (_, i) => `/p${n * 10 + i + 1}`);
      return html(links("/", "/", ...nav, ...children));
    });
    const run = await crawlSite(SITE, { maxPages: 3000, concurrency: 16 });
    expect(run.records.length).toBe(3000);
    expect(run.records.every((r) => r.outlinks.length === 0)).toBe(true);
    const home = run.records.find((r) => r.url === `${SITE}/`)!;
    // Every page except the home page links two times to the home page.
    expect(home.uniqueInlinks).toBe(2999);
    expect(home.inlinks).toBe(2 * 2999);
    expect(run.records.find((r) => r.url === `${SITE}/nav0`)?.linkStats?.total).toBe(32);
  }, 30_000);
});

describe("crawl command: page limit, confirmation and patterns", () => {
  const io = (extra: { interactive?: boolean; confirm?: (q: string) => Promise<boolean> } = {}) => {
    const out = { stdout: "", stderr: "" };
    return { out, io: { stdout: async (t: string) => void (out.stdout += t), stderr: async (t: string) => void (out.stderr += t), ...extra } };
  };

  it("accepts --max-pages 2000 with --yes, without a terminal", async () => {
    stubSite();
    const { out, io: cliIo } = io({ interactive: false });
    expect(await runCrawlCli([SITE, "--max-pages", "2000", "--yes", "--seo-only"], cliIo)).toBe(0);
    expect(out.stdout).toContain("# EO audit of example.com (SEO only)");
  });

  it("stops without a terminal and without --yes above 1000 pages, before any request", async () => {
    const site = stubSite();
    const { out, io: cliIo } = io({ interactive: false });
    expect(await runCrawlCli([SITE, "--max-pages", "2000", "--seo-only"], cliIo)).toBe(2);
    expect(out.stderr).toContain("This run can fetch up to 2000 pages, more than 1000. Add --yes to confirm it");
    expect(site.fn).not.toHaveBeenCalled();
  });

  it("does not ask for a confirmation for the default page limit", async () => {
    const site = stubSite();
    const { io: cliIo } = io({ interactive: false });
    expect(await runCrawlCli([SITE, "--seo-only"], cliIo)).toBe(0);
    expect(site.fn).toHaveBeenCalled();
  });

  it("asks in a terminal and crawls only after a yes answer", async () => {
    const site = stubSite();
    const questions: string[] = [];
    const yes = io({ interactive: true, confirm: async (q) => (questions.push(q), true) });
    expect(await runCrawlCli([SITE, "--max-pages", "1500", "--seo-only"], yes.io)).toBe(0);
    expect(questions).toEqual(["This run can fetch up to 1500 pages. Continue? [y/N] "]);
    site.fn.mockClear();
    const no = io({ interactive: true, confirm: async () => false });
    expect(await runCrawlCli([SITE, "--max-pages", "1500", "--seo-only"], no.io)).toBe(2);
    expect(no.out.stderr).toContain("did not confirm");
    expect(site.fn).not.toHaveBeenCalled();
  });

  it("applies --deny, --priority and the pattern files, and shows the denied count", async () => {
    const site = stubSite();
    const dir = await mkdtemp(join(tmpdir(), "crawl-rules-"));
    try {
      await writeFile(join(dir, "deny.txt"), "# no blog\n/blog/**\n");
      await writeFile(join(dir, "priority.txt"), "/docs/**\n");
      const { out, io: cliIo } = io();
      const args = [SITE, "--max-pages", "20", "--seo-only", "--concurrency", "1", "--deny", "/changelog/**", "-y"];
      expect(await runCrawlCli([...args, "--deny-file", join(dir, "deny.txt"), "--priority-file", join(dir, "priority.txt")], cliIo)).toBe(0);
      const order = pages(site.fetched);
      expect(order.slice(0, 3)).toEqual(["/", "/docs/1", "/docs/2"]);
      expect(order.some((p) => p.startsWith("/blog/") || p.startsWith("/changelog/"))).toBe(false);
      expect(out.stdout).toContain("- Deny list: 4 URLs not fetched");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("gives exit code 2 for an incorrect pattern, a missing file or a denied start URL", async () => {
    stubSite();
    const bad = io();
    expect(await runCrawlCli([SITE, "--max-pages", "5", "--deny", "/(x+)+/"], bad.io)).toBe(2);
    expect(bad.out.stderr).toContain("can be very slow");
    const missing = io();
    expect(await runCrawlCli([SITE, "--max-pages", "5", "--deny-file", "/no/such/file"], missing.io)).toBe(2);
    expect(missing.out.stderr).toContain("Could not read the pattern file");
    const start = io();
    expect(await runCrawlCli([SITE, "--max-pages", "5", "--deny", "/"], start.io)).toBe(2);
    expect(start.out.stderr).toContain("DENIED_URL");
  });
});

describe("eo_audit tool: confirmation, cap and patterns", () => {
  async function connect(maxCrawlPages?: number) {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(maxCrawlPages === undefined ? {} : { maxCrawlPages }).connect(a);
    const client = new Client({ name: "limits-test", version: "0" });
    await client.connect(b);
    return client;
  }

  it("does not crawl above 1000 pages without confirmLargeCrawl, and the result fits the output schema", async () => {
    const site = stubSite();
    const client = await connect();
    try {
      const r = await client.callTool({ name: "eo_audit", arguments: { url: SITE, maxPages: 2000, seoOnly: true } });
      expect(r.isError).toBeFalsy();
      expect(site.fn).not.toHaveBeenCalled();
      expect(eoAuditOutput.safeParse(r.structuredContent).success).toBe(true);
      const s = r.structuredContent as { seo: unknown; needsConfirmation: { maxPages: number; threshold: number } };
      expect(s.seo).toBeNull();
      expect(s.needsConfirmation).toMatchObject({ maxPages: 2000, threshold: 1000 });
      expect(JSON.stringify(r.content)).toContain("Ask the user to confirm this page limit");
    } finally {
      await client.close();
    }
  });

  it("does not ask for a confirmation without maxPages", async () => {
    stubSite();
    const client = await connect();
    try {
      const r = await client.callTool({ name: "eo_audit", arguments: { url: SITE, seoOnly: true } });
      expect(r.isError).toBeFalsy();
      expect((r.structuredContent as { needsConfirmation?: unknown }).needsConfirmation).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  it("crawls with confirmLargeCrawl: true", async () => {
    stubSite();
    const client = await connect();
    try {
      const r = await client.callTool({ name: "eo_audit", arguments: { url: SITE, maxPages: 2000, seoOnly: true, confirmLargeCrawl: true } });
      expect(r.isError).toBeFalsy();
      expect(eoAuditOutput.safeParse(r.structuredContent).success).toBe(true);
      const s = r.structuredContent as { seo: { pagesCrawled: number }; needsConfirmation?: unknown };
      expect(s.needsConfirmation).toBeUndefined();
      expect(s.seo.pagesCrawled).toBeGreaterThan(5);
    } finally {
      await client.close();
    }
  });

  it("keeps the cap of a shared HTTP server, without a confirmation", async () => {
    const site = stubSite();
    const client = await connect(HTTP_MAX_CRAWL_PAGES);
    try {
      const { tools } = await client.listTools();
      expect(tools.find((t) => t.name === "eo_audit")?.description).toContain(`a maximum of ${HTTP_MAX_CRAWL_PAGES} pages, because it is a shared HTTP server`);
      const many = Array.from({ length: 40 }, (_, i) => `/s${i}`);
      vi.unstubAllGlobals();
      const big = stubSite(many);
      const r = await client.callTool({ name: "eo_audit", arguments: { url: SITE, maxPages: 5000, seoOnly: true } });
      expect(r.isError).toBeFalsy();
      const s = r.structuredContent as { seo: { pagesCrawled: number; truncated: boolean }; needsConfirmation?: unknown };
      expect(s.needsConfirmation).toBeUndefined();
      expect(s.seo.truncated).toBe(true);
      expect(pages(big.fetched).length).toBeLessThanOrEqual(HTTP_MAX_CRAWL_PAGES);
      expect(site.fn).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it("applies deny and priority, and gives INVALID_PATTERN for an incorrect pattern", async () => {
    const site = stubSite();
    const client = await connect();
    try {
      const r = await client.callTool({ name: "eo_audit", arguments: { url: SITE, maxPages: 50, seoOnly: true, deny: ["/changelog/**"], priority: ["/docs/**"] } });
      expect(r.isError).toBeFalsy();
      expect(pages(site.fetched).some((p) => p.startsWith("/changelog/"))).toBe(false);
      expect((r.structuredContent as { seo: { skipped: { denied: number } } }).seo.skipped.denied).toBe(2);
      const bad = await client.callTool({ name: "eo_audit", arguments: { url: SITE, maxPages: 5, deny: ["/[/"] } });
      expect(bad.isError).toBe(true);
      expect(JSON.stringify(bad.content)).toContain("INVALID_PATTERN");
      const denied = await client.callTool({ name: "eo_audit", arguments: { url: SITE, maxPages: 5, deny: ["/"] } });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied.content)).toContain("DENIED_URL");
    } finally {
      await client.close();
    }
  });

  it("refuses a too long deny list in the input schema", async () => {
    stubSite();
    const client = await connect();
    try {
      const r = await client.callTool({ name: "eo_audit", arguments: { url: SITE, maxPages: 5, deny: Array.from({ length: MAX_PATTERNS + 1 }, (_, i) => `/p${i}`) } });
      expect(r.isError).toBe(true);
    } finally {
      await client.close();
    }
  });
});
