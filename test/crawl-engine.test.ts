/**
 * The SEO crawl engine on a stub site of about 30 pages. The site has redirects, a redirect chain, a loop and errors.
 * It also has robots.txt rules, a sitemap-only page, external links, noindex, canonicals, near duplicates and crawl traps.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCrawlCli } from "../src/cli/crawl.js";
import { crawlSite, CRAWL_LIMITS } from "../src/crawl/engine.js";
import { URL_COLUMNS } from "../src/crawl/export.js";
import { hammingDistance, pageRecord } from "../src/crawl/record.js";
import { runCrawl } from "../src/crawl/run.js";
import type { CrawlRecord } from "../src/crawl/types.js";
import { auditError, stubFetch } from "./helpers.js";

const SITE = "https://example.com";

/** A text of `n` words that differs for each seed. */
function words(seed: number, n = 260): string {
  const out: string[] = [];
  let x = seed * 7919 + 13;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) % 2147483648;
    out.push(`w${x % 997}`);
  }
  return out.join(" ");
}

function page(title: string, body: string, head = ""): string {
  return `<!doctype html><html lang="en"><head><title>${title}</title>${head}</head><body><nav><a href="/">Home</a></nav><main><h1>${title}</h1><p>${body}</p></main></body></html>`;
}

const links = (...hrefs: string[]) => hrefs.map((h) => `<a href="${h}">${h}</a>`).join(" ");

const DUP_TEXT = words(999, 300);
const NEAR_DUP_TEXT = DUP_TEXT.replace(/^(\S+)/, "changed");

function html(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", ...headers } });
}

const redirect = (to: string, status = 301) => new Response(null, { status, headers: { location: to } });

/** The stub site. It returns null for an unknown URL. */
function site(u: URL): Response {
  if (u.hostname === "external.example") return html(page("External", links("https://external.example/other")));
  if (u.hostname === "broken.example") return html("gone", 404);
  if (u.hostname !== "example.com") return new Response("no host", { status: 599 });
  const p = u.pathname;
  const seed = p.length * 31 + [...p].reduce((a, c) => a + c.charCodeAt(0), 0);
  switch (p) {
    case "/robots.txt":
      return new Response(`User-agent: *\nDisallow: /private/\nSitemap: ${SITE}/sitemap.xml\n`, { headers: { "content-type": "text/plain" } });
    case "/sitemap.xml":
      return new Response(
        `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${["/", "/about", "/orphan", "/noindex-page", "/old"]
          .map((x) => `<url><loc>${SITE}${x}</loc></url>`)
          .join("")}</urlset>`,
        { headers: { "content-type": "application/xml" } },
      );
    case "/":
      return html(
        page(
          "Home page of the example site",
          `${words(1)} ${links(
            "/about",
            "/blog",
            "/products",
            "/contact",
            "/old",
            "/chain-a",
            "/loop-a",
            "/missing",
            "/server-error",
            "/private/secret",
            "/noindex-page",
            "/canon-dup",
            "/dup-1",
            "/dup-2",
            "/calendar?d=1",
            "/deep/1",
            "/to-local",
            "https://external.example/page",
            "https://broken.example/x",
            "/report.pdf",
            "/about#team",
            "/about?utm_source=x",
          )}`,
        ),
      );
    case "/about":
    case "/contact":
    case "/products/a":
    case "/products/b":
      return html(page(`Page ${p}`, words(seed)));
    case "/blog":
      return html(page("Blog", `${words(seed)} ${links("/blog/post-1", "/blog/post-2", "/blog/post-3", "/blog/post-4", "/blog/post-5")}`));
    case "/products":
      return html(page("Products", `${words(seed)} ${links("/products/a", "/products/b")}`));
    case "/old":
      return redirect("/about");
    case "/chain-a":
      return redirect("/chain-b", 302);
    case "/chain-b":
      return redirect("/contact");
    case "/loop-a":
      return redirect("/loop-b");
    case "/loop-b":
      return redirect("/loop-a");
    case "/to-local":
      return redirect("http://127.0.0.1/admin", 302);
    case "/missing":
      return html(page("Not found", "nothing"), 404);
    case "/server-error":
      return html("error", 500);
    case "/private/secret":
      return html(page("Secret", words(seed)));
    case "/noindex-page":
      return html(page("Hidden page", words(seed), '<meta name="robots" content="noindex, follow">'));
    case "/canon-dup":
      return html(page("Canonical page", words(seed), `<link rel="canonical" href="${SITE}/about#x">`));
    case "/dup-1":
      return html(page("Duplicate one", DUP_TEXT));
    case "/dup-2":
      return html(page("Duplicate two", NEAR_DUP_TEXT));
    case "/orphan":
      return html(page("Orphan page", words(seed)));
    case "/calendar": {
      const d = Number(u.searchParams.get("d") ?? "1");
      return html(page(`Day ${d}`, `${words(1000 + d)} ${links(...Array.from({ length: 30 }, (_, i) => `/calendar?d=${i + 1}`))}`));
    }
  }
  if (p.startsWith("/blog/post-")) return html(page(`Post ${p}`, words(seed)));
  const deep = /^\/deep\/(\d+)$/.exec(p);
  if (deep) {
    const n = Number(deep[1]);
    return html(page(`Deep ${n}`, `${words(2000 + n)} ${links(`/deep/${n + 1}`)}`));
  }
  return html(page("Unknown", "unknown"), 404);
}

afterEach(() => vi.unstubAllGlobals());

const byUrl = (records: CrawlRecord[], path: string) => records.find((r) => r.url === (path.startsWith("http") ? path : `${SITE}${path}`));

describe("crawlSite", () => {
  it("crawls the stub site and marks the start, sitemap and link sources", async () => {
    const fetch = stubFetch(site);
    const run = await crawlSite(SITE, { maxPages: 200, concurrency: 3 });
    const start = byUrl(run.records, "/");
    expect(start?.source).toBe("start");
    expect(start?.depth).toBe(0);
    expect(start?.inSitemap).toBe(true);
    expect(byUrl(run.records, "/about")?.source).toBe("link");
    expect(run.sitemaps).toEqual([`${SITE}/sitemap.xml`]);
    expect(run.robotsApplied).toBe(true);
    // Each URL gets one record. Only a redirect hop can request a URL a second time.
    expect(new Set(run.records.map((r) => r.url)).size).toBe(run.records.length);
    expect(fetch.mock.calls.filter(([input]) => String(input) === `${SITE}/blog`)).toHaveLength(1);
    // The fragment and the tracking parameter give no new URL.
    expect(run.records.some((r) => r.url.includes("#") || r.url.includes("utm_"))).toBe(false);
  });

  it("records a redirect with its chain and gives the target its own record", async () => {
    stubFetch(site);
    const { records } = await crawlSite(SITE, { maxPages: 200 });
    const old = byUrl(records, "/old");
    expect(old?.status).toBe(301);
    expect(old?.redirectChain).toEqual([{ url: `${SITE}/old`, status: 301 }]);
    expect(old?.finalUrl).toBe(`${SITE}/about`);
    expect(old?.indexable).toBe(false);
    const chain = byUrl(records, "/chain-a");
    expect(chain?.redirectChain.map((h) => h.status)).toEqual([302, 301]);
    expect(chain?.finalUrl).toBe(`${SITE}/contact`);
    expect(byUrl(records, "/contact")?.status).toBe(200);
  });

  it("stops a redirect loop and reports it in the error", async () => {
    stubFetch(site);
    const { records } = await crawlSite(SITE, { maxPages: 200 });
    const loop = byUrl(records, "/loop-a");
    expect(loop?.error).toMatch(/redirect loop/i);
    expect(loop?.redirectChain).toHaveLength(2);
  });

  it("records 4xx and 5xx statuses", async () => {
    stubFetch(site);
    const run = await crawlSite(SITE, { maxPages: 200 });
    expect(byUrl(run.records, "/missing")?.status).toBe(404);
    expect(byUrl(run.records, "/server-error")?.status).toBe(500);
    expect(run.summary.byStatus["404"]).toBeGreaterThanOrEqual(1);
  });

  it("does not request a URL that robots.txt blocks, and records it as blocked", async () => {
    const fetch = stubFetch(site);
    const { records } = await crawlSite(SITE, { maxPages: 200 });
    const blocked = byUrl(records, "/private/secret");
    expect(blocked?.blockedByRobots).toBe(true);
    expect(blocked?.status).toBeNull();
    expect(blocked?.indexabilityReason).toBe("robots");
    expect(fetch.mock.calls.some(([input]) => String(input).includes("/private/"))).toBe(false);
  });

  it("requests a blocked URL when respectRobots is false", async () => {
    stubFetch(site);
    const { records } = await crawlSite(SITE, { maxPages: 200, respectRobots: false });
    expect(byUrl(records, "/private/secret")?.status).toBe(200);
  });

  it("crawls a sitemap-only URL with the source sitemap and no inlinks", async () => {
    stubFetch(site);
    const { records } = await crawlSite(SITE, { maxPages: 200 });
    const orphan = byUrl(records, "/orphan");
    expect(orphan?.source).toBe("sitemap");
    expect(orphan?.inSitemap).toBe(true);
    expect(orphan?.inlinks).toBe(0);
    expect(byUrl(records, "/about")?.uniqueInlinks).toBeGreaterThanOrEqual(1);
    expect(records.every((r) => Number.isInteger(r.inlinks) && Number.isInteger(r.uniqueInlinks))).toBe(true);
  });

  it("checks external links only with includeExternal, and does not follow their links", async () => {
    stubFetch(site);
    const without = await crawlSite(SITE, { maxPages: 200 });
    expect(without.records.some((r) => !r.internal)).toBe(false);
    expect(without.skipped.external).toBeGreaterThan(0);

    const withExternal = await crawlSite(SITE, { maxPages: 200, includeExternal: true });
    const ext = byUrl(withExternal.records, "https://external.example/page");
    expect(ext?.internal).toBe(false);
    expect(ext?.status).toBe(200);
    expect(ext?.title).toBeNull();
    expect(byUrl(withExternal.records, "https://broken.example/x")?.status).toBe(404);
    expect(byUrl(withExternal.records, "https://external.example/other")).toBeUndefined();
  });

  it("reads noindex and a canonical to another page", async () => {
    stubFetch(site);
    const { records } = await crawlSite(SITE, { maxPages: 200 });
    const noindex = byUrl(records, "/noindex-page");
    expect(noindex?.indexable).toBe(false);
    expect(noindex?.indexabilityReason).toBe("noindex");
    expect(noindex?.metaRobots).toContain("noindex");
    const canon = byUrl(records, "/canon-dup");
    expect(canon?.canonical).toBe(`${SITE}/about`);
    expect(canon?.canonicalStatus).toBe("other");
    expect(canon?.indexabilityReason).toBe("canonicalised");
    expect(byUrl(records, "/about")?.indexable).toBe(true);
  });

  it("reads the structured data types of JSON-LD and of microdata", () => {
    const res = { url: `${SITE}/m`, finalUrl: `${SITE}/m`, status: 200, error: null, contentType: "text/html", bytes: 100, responseMs: 1, headers: null, redirectChain: [] };
    const crawl = { internal: true, depth: 1, source: "link" as const, inSitemap: false, blockedByRobots: false, siteHost: "example.com" };
    const body = `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization"}</script></head><body><div itemscope itemtype="https://schema.org/Recipe"><span itemprop="name">Soup</span></div></body></html>`;
    expect(pageRecord(res, crawl, body).structuredDataTypes).toEqual(["Organization", "Recipe"]);
  });

  it("gives near-duplicate pages close fingerprints and different content hashes", async () => {
    stubFetch(site);
    const { records } = await crawlSite(SITE, { maxPages: 200 });
    const a = byUrl(records, "/dup-1");
    const b = byUrl(records, "/dup-2");
    const other = byUrl(records, "/about");
    expect(a?.simhash).toMatch(/^[0-9a-f]{16}$/);
    expect(a?.contentHash).not.toBe(b?.contentHash);
    expect(hammingDistance(a!.simhash!, b!.simhash!)).toBeLessThanOrEqual(3);
    expect(hammingDistance(a!.simhash!, other!.simhash!)).toBeGreaterThan(3);
  });

  it("limits query variants of one path and the depth", async () => {
    stubFetch(site);
    const run = await crawlSite(SITE, { maxPages: 200 });
    const calendar = run.records.filter((r) => r.url.startsWith(`${SITE}/calendar?`));
    expect(calendar.length).toBe(CRAWL_LIMITS.maxQueryVariants);
    expect(run.skipped.queryVariants).toBeGreaterThan(0);
    expect(run.summary.maxDepth).toBeLessThanOrEqual(CRAWL_LIMITS.maxDepth);
    expect(run.skipped.tooDeep).toBeGreaterThan(0);
    expect(run.skipped.nonHtmlExtension).toBeGreaterThan(0);
  });

  it("stops at maxPages and reports the truncation", async () => {
    const fetch = stubFetch(site);
    const run = await crawlSite(SITE, { maxPages: 5 });
    expect(run.records.filter((r) => r.internal).length).toBeLessThanOrEqual(6);
    expect(run.truncated).toBe(true);
    expect(run.stoppedReason).toBe("maxPages");
    const pages = fetch.mock.calls.filter(([input]) => !/robots\.txt|sitemap\.xml/.test(String(input)));
    expect(pages.length).toBeLessThanOrEqual(6);
  });

  it("applies the network guard to each redirect hop", async () => {
    const fetch = stubFetch(site);
    const { records } = await crawlSite(SITE, { maxPages: 200, includeExternal: true, ctx: { blockPrivateNetworks: true } });
    const local = byUrl(records, "/to-local");
    expect(local?.error).toMatch(/BLOCKED_ADDRESS/);
    expect(fetch.mock.calls.some(([input]) => String(input).includes("127.0.0.1"))).toBe(false);
  });

  it("does not send a request to an external redirect target without includeExternal", async () => {
    const fetch = stubFetch(site);
    const { records } = await crawlSite(SITE, { maxPages: 200 });
    const local = byUrl(records, "/to-local");
    expect(local?.finalUrl).toContain("127.0.0.1");
    expect(local?.redirectChain).toHaveLength(1);
    expect(local?.error).toBeNull();
    expect(fetch.mock.calls.some(([input]) => String(input).includes("127.0.0.1"))).toBe(false);
  });

  it("throws the AuditError when the start URL is on a blocked network", async () => {
    stubFetch(site);
    const err = await auditError(crawlSite("http://10.0.0.1/", { maxPages: 5, ctx: { blockPrivateNetworks: true } }));
    expect(err.code).toBe("BLOCKED_ADDRESS");
  });

  it("follows a redirect of the start URL to www and keeps the www host as the site", async () => {
    stubFetch((u) => {
      if (u.hostname === "example.org") return u.pathname === "/" ? redirect("https://www.example.org/") : new Response("", { status: 404 });
      if (u.pathname === "/") return html(page("Home", `${words(5)} ${links("/a")}`));
      if (u.pathname === "/a") return html(page("A", words(6)));
      return new Response("", { status: 404 });
    });
    const run = await crawlSite("https://example.org/", { maxPages: 20 });
    expect(run.siteHost).toBe("example.org");
    expect(byUrl(run.records, "https://www.example.org/a")?.status).toBe(200);
    expect(byUrl(run.records, "https://example.org/")?.redirectChain).toHaveLength(1);
  });

  it("records the target page when maxPages is 1 and the start URL redirects", async () => {
    stubFetch((u) => {
      if (u.hostname === "example.org") return u.pathname === "/" ? redirect("https://www.example.org/") : new Response("", { status: 404 });
      if (u.pathname === "/") return html(page("Home", `${words(5)} ${links("/a")}`));
      return html(page("A", words(6)));
    });
    const run = await crawlSite("https://example.org/", { maxPages: 1 });
    expect(byUrl(run.records, "https://example.org/")?.status).toBe(301);
    const target = byUrl(run.records, "https://www.example.org/");
    expect(target?.status).toBe(200);
    expect(target?.indexable).toBe(true);
    expect(run.truncated).toBe(true);
    expect(run.stoppedReason).toBe("maxPages");
  });

  it("reloads robots.txt and sitemaps from the final origin when the start URL redirects", async () => {
    stubFetch((u) => {
      if (u.hostname === "example.org") return u.pathname === "/" ? redirect("https://www.example.org/") : new Response("", { status: 404 });
      if (u.pathname === "/robots.txt") {
        return new Response("User-agent: *\nDisallow: /private/\nSitemap: https://www.example.org/custom-map.xml\n", {
          headers: { "content-type": "text/plain" },
        });
      }
      if (u.pathname === "/custom-map.xml") {
        return new Response(
          '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://www.example.org/</loc></url><url><loc>https://www.example.org/from-map</loc></url></urlset>',
          { headers: { "content-type": "application/xml" } },
        );
      }
      if (u.pathname === "/") return html(page("Home", `${words(5)} ${links("/private/secret")}`));
      if (u.pathname === "/from-map") return html(page("From map", words(6)));
      return new Response("", { status: 404 });
    });
    const run = await crawlSite("https://example.org/", { maxPages: 20 });
    expect(run.robotsApplied).toBe(true);
    expect(run.sitemaps).toEqual(["https://www.example.org/custom-map.xml"]);
    expect(byUrl(run.records, "https://www.example.org/")?.inSitemap).toBe(true);
    expect(byUrl(run.records, "https://www.example.org/private/secret")?.blockedByRobots).toBe(true);
    expect(byUrl(run.records, "https://www.example.org/from-map")?.source).toBe("sitemap");
  });

  it("stops at the deadline", async () => {
    stubFetch(async (u, init) => {
      if (u.pathname === "/") return html(page("Home", links("/slow")));
      await new Promise((r, reject) => {
        if (init?.signal?.aborted) return reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        const t = setTimeout(r, 5_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
      return html(page("Slow", "slow"));
    });
    const run = await crawlSite(SITE, { maxPages: 10, deadlineMs: 300 });
    expect(run.stoppedReason).toBe("deadline");
    expect(run.truncated).toBe(true);
  });
});

describe("runCrawl", () => {
  it("adds the issues and the health score", async () => {
    stubFetch(site);
    const report = await runCrawl(SITE, { maxPages: 200 });
    const ids = report.issues.map((i) => i.id);
    expect(ids).toContain("response.4xx");
    expect(ids).toContain("response.redirect_loop");
    expect(ids).toContain("response.redirect_chain");
    expect(report.summary.health).toBeGreaterThanOrEqual(0);
    expect(report.summary.health).toBeLessThanOrEqual(100);
  });
});

describe("runCrawlCli", () => {
  const io = () => {
    const out = { stdout: "", stderr: "" };
    return {
      out,
      io: {
        stdout: async (t: string) => void (out.stdout += t),
        stderr: async (t: string) => void (out.stderr += t),
      },
    };
  };

  it("writes the summary, the JSON file and urls.csv", async () => {
    stubFetch(site);
    const dir = await mkdtemp(join(tmpdir(), "crawl-cli-"));
    try {
      const { out, io: cliIo } = io();
      const code = await runCrawlCli([SITE, "--max-pages", "30", "--geo-pages", "3", "--json", join(dir, "crawl.json"), "--csv", dir, "--html", dir], cliIo);
      expect(code).toBe(0);
      expect(out.stdout).toContain("# EO audit of example.com");
      expect(out.stdout).toContain("## GEO");
      const json = JSON.parse(await readFile(join(dir, "crawl.json"), "utf8")) as { records: unknown[]; issues: unknown[] };
      expect(json.records.length).toBeGreaterThan(5);
      const csv = await readFile(join(dir, "urls.csv"), "utf8");
      expect(csv.split("\r\n")[0]).toBe(URL_COLUMNS.join(","));
      expect(await readFile(join(dir, "example.com-eo-audit.html"), "utf8")).toContain('<section id="geo"');
      expect(await readFile(join(dir, "issues.csv"), "utf8")).toContain("id,severity,area,title,url");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes an SEO-only report with --seo-only", async () => {
    stubFetch(site);
    const dir = await mkdtemp(join(tmpdir(), "crawl-cli-"));
    try {
      const { out, io: cliIo } = io();
      expect(await runCrawlCli([SITE, "--max-pages", "10", "--seo-only", "--html", dir], cliIo)).toBe(0);
      expect(out.stdout).toContain("# EO audit of example.com (SEO only)");
      const html = await readFile(join(dir, "example.com-eo-audit.html"), "utf8");
      expect(html).toContain("EO audit — SEO only</title>");
      expect(html).not.toContain('<section id="geo"');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects an incorrect option value with exit code 2", async () => {
    const { out, io: cliIo } = io();
    expect(await runCrawlCli([SITE, "--max-pages", "0"], cliIo)).toBe(2);
    expect(out.stderr).toContain("--max-pages");
    expect(await runCrawlCli([], cliIo)).toBe(2);
  });
});
