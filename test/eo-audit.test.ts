/**
 * The EO audit: the SEO crawl and the GEO checks of a sample of the crawled pages, on a small stub site.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { geoSample, runEoAudit } from "../src/crawl/eo-audit.js";
import { compactEoAudit, renderEoMarkdown } from "../src/tools/eo-audit.js";
import { record } from "./crawl-fixture.js";
import { stubFetch } from "./helpers.js";

const SITE = "https://example.com";
const SECTIONS = ["blog", "docs", "pricing"];

function page(title: string, links: string[]): string {
  const body = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");
  return `<!doctype html><html lang="en"><head><title>${title} page of the example site</title><meta name="description" content="The ${title} page of the example site, with facts."><link rel="canonical" href="${SITE}/${title === "Home" ? "" : title}"></head><body><main><h1>${title}</h1><p>${body}</p>${links.map((h) => `<a href="${h}">${h}</a>`).join(" ")}</main></body></html>`;
}

/** A site of 13 pages: the home page, 3 sections with 4 pages each, and one noindex page. */
function site(u: URL): Response {
  const html = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
  if (u.hostname !== "example.com") return new Response("no host", { status: 599 });
  const p = u.pathname;
  if (p === "/robots.txt") return new Response("User-agent: *\nAllow: /\n", { headers: { "content-type": "text/plain" } });
  if (p === "/llms.txt" || p === "/llms-full.txt" || p === "/sitemap.xml") return new Response("not found", { status: 404 });
  if (p === "/") return html(page("Home", [...SECTIONS.flatMap((s) => [1, 2, 3, 4].map((n) => `/${s}/${n}`)), "/hidden"]));
  if (p === "/hidden") return html(page("hidden", []).replace("<head>", '<head><meta name="robots" content="noindex">'));
  const m = /^\/(blog|docs|pricing)\/(\d)$/.exec(p);
  if (m) return html(page(`${m[1]}/${m[2]}`, ["/"]));
  return html("missing", 404);
}

afterEach(() => vi.unstubAllGlobals());

describe("geoSample", () => {
  const records = [
    record({ url: `${SITE}/` }),
    record({ url: `${SITE}/old`, status: 301, indexable: false }),
    ...["a/1", "a/2", "a/3", "b/1", "b/2", "c/1"].map((x) => record({ url: `${SITE}/${x}` })),
    record({ url: `${SITE}/file.pdf`, contentType: "application/pdf" }),
    record({ url: "https://other.example/", internal: false }),
  ];

  it("takes the start page first, then pages from all sections in turn", () => {
    const s = geoSample({ records }, 4);
    expect(s.urls).toEqual([`${SITE}/`, `${SITE}/a/1`, `${SITE}/b/1`, `${SITE}/c/1`]);
    expect(s.truncated).toBe(true);
  });

  it("keeps only internal indexable HTML pages with status 200", () => {
    const s = geoSample({ records }, 50);
    expect(s.urls).toHaveLength(7);
    expect(s.urls).not.toContain(`${SITE}/old`);
    expect(s.urls).not.toContain(`${SITE}/file.pdf`);
    expect(s.urls).not.toContain("https://other.example/");
    expect(s.truncated).toBe(false);
  });

  it("returns no pages when the crawl has no candidate", () => {
    expect(geoSample({ records: [record({ status: 404, indexable: false })] }, 5).urls).toEqual([]);
  });
});

describe("runEoAudit", () => {
  it("runs the crawl and the GEO checks of a sample of the crawled pages", async () => {
    stubFetch(site);
    const audit = await runEoAudit(SITE, { maxPages: 50, geoPages: 4 });
    expect(audit.seoOnly).toBe(false);
    expect(audit.geoError).toBeNull();
    expect(audit.crawl.pagesCrawled).toBeGreaterThanOrEqual(13);
    const geo = audit.geo!;
    expect(geo.site.site.source).toBe("crawl");
    expect(geo.site.site.pagesAudited).toBe(4);
    expect(geo.site.pages[0]!.url).toBe(`${SITE}/`);
    expect(new Set(geo.site.pages.slice(1).map((p) => new URL(p.url).pathname.split("/")[1]))).toEqual(new Set(SECTIONS));
    expect(geo.site.pages.map((p) => p.url)).not.toContain(`${SITE}/hidden`);
    expect(geo.site.whatIf).toBeDefined();
    expect(geo.model.kind).toBe("site");
    expect(geo.model.pages).toHaveLength(4);

    const compact = compactEoAudit(audit);
    expect(compact.geo?.pagesAudited).toBe(4);
    expect(compact.geo?.topFixes.length).toBeLessThanOrEqual(10);
    const md = renderEoMarkdown(compact);
    expect(md).toContain("# EO audit of example.com");
    expect(md).toContain("## SEO");
    expect(md).toContain("## GEO");
  });

  it("does only the crawl with seoOnly and sends no GEO request", async () => {
    const fetch = stubFetch(site);
    const audit = await runEoAudit(SITE, { maxPages: 50, seoOnly: true });
    expect(audit.seoOnly).toBe(true);
    expect(audit.geo).toBeNull();
    expect(audit.geoError).toBeNull();
    const asked = fetch.mock.calls.map((c) => new URL(String(c[0] instanceof Request ? c[0].url : c[0])).pathname);
    expect(asked).not.toContain("/llms.txt");
    const md = renderEoMarkdown(compactEoAudit(audit));
    expect(md).toContain("(SEO only)");
    expect(md).not.toContain("## GEO");
  });

  it("keeps the crawl and gives a reason when no page can get the GEO checks", async () => {
    stubFetch((u) => (u.pathname === "/robots.txt" ? new Response("", { status: 404 }) : new Response("gone", { status: 410, headers: { "content-type": "text/html" } })));
    const audit = await runEoAudit(SITE, { maxPages: 5 });
    expect(audit.geo).toBeNull();
    expect(audit.geoError).toContain("no indexable HTML page");
  });
});
