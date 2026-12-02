/**
 * The site audit (geo_score_site) against a stub site. The tests examine the site files, the firewall
 * probe, the aggregation, page errors, concurrency and the Markdown report.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROBE_USER_AGENTS } from "../src/crawlers/firewall.js";
import { geoScoreSiteOutput } from "../src/schemas.js";
import { discoverPages } from "../src/site/discover.js";
import { geoScore } from "../src/tools/geo-score.js";
import { geoScoreSite, pool, recurringFixes, renderSiteMarkdown, type SitePage } from "../src/tools/geo-score-site.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { HTTP_MAX_SITE_PAGES, createServer } from "../src/server.js";
import { compileUrlRules } from "../src/crawl/url-rules.js";
import { auditError, fixture, html, stubFetch } from "./helpers.js";

const SITE = "https://example.com";
const BOT_UAS = new Set(PROBE_USER_AGENTS.map((b) => b.userAgent));

afterEach(() => {
  vi.unstubAllGlobals();
});

interface SiteSpec {
  /** Page paths in the sitemap, after the start page. */
  paths: string[];
  /** The robots.txt body. Default: permit all, with the sitemap. */
  robots?: string;
  /** The HTML for a path. Default: good.html for "/", a thin page for other paths. */
  page?: (path: string) => Response | Promise<Response>;
  /** The delay of a page response in ms. */
  delay?: (path: string) => number;
}

const THIN = (title: string) => html(`<h1>${title}</h1><p>Short text about ${title}.</p>`, `<title>${title}</title>`);

/** A stub site. It counts the requests by path and by user agent, and the page requests in flight. */
function stubSite(spec: SiteSpec) {
  const requests: Array<{ path: string; ua: string; redirect?: RequestInit["redirect"] }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const text = (body: string, type = "text/plain") => new Response(body, { headers: { "content-type": type } });
  const fetchFn = stubFetch(async (u, init) => {
    const ua = String(new Headers(init?.headers).get("user-agent") ?? "");
    requests.push({ path: u.pathname, ua, redirect: init?.redirect });
    if (u.pathname === "/robots.txt") return text(spec.robots ?? `User-agent: *\nAllow: /\n\nSitemap: ${SITE}/sitemap.xml\n`);
    if (u.pathname === "/llms.txt" || u.pathname === "/llms-full.txt") return new Response("Not found", { status: 404 });
    if (u.pathname === "/sitemap.xml") {
      const locs = ["/", ...spec.paths].map((p) => `<url><loc>${SITE}${p}</loc></url>`).join("");
      return text(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs}</urlset>`, "application/xml");
    }
    const isBot = BOT_UAS.has(ua);
    if (!isBot) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
    }
    try {
      const ms = spec.delay?.(u.pathname) ?? 0;
      if (ms) await new Promise((r) => setTimeout(r, ms));
      if (spec.page) return await spec.page(u.pathname);
      return text(u.pathname === "/" ? fixture("good.html") : THIN(u.pathname), "text/html; charset=utf-8");
    } finally {
      if (!isBot) inFlight--;
    }
  });
  return {
    fetchFn,
    requests,
    count: (path: string) => requests.filter((r) => r.path === path).length,
    botRequests: () => requests.filter((r) => BOT_UAS.has(r.ua)),
    maxInFlight: () => maxInFlight,
  };
}

describe("geo_score_site: shared site work", () => {
  it("gets robots.txt, llms.txt and llms-full.txt one time for the site", async () => {
    const site = stubSite({ paths: ["/a", "/b", "/c"] });
    const r = await geoScoreSite(`${SITE}/`);
    expect(r.site.pagesAudited).toBe(4);
    expect(site.count("/robots.txt")).toBe(1);
    expect(site.count("/llms.txt")).toBe(1);
    expect(site.count("/llms-full.txt")).toBe(1);
  });

  it("sends the firewall probe for the start page only", async () => {
    const site = stubSite({ paths: ["/a", "/b"] });
    await geoScoreSite(`${SITE}/`);
    const bots = site.botRequests();
    expect(bots).toHaveLength(PROBE_USER_AGENTS.length);
    expect(new Set(bots.map((b) => b.path))).toEqual(new Set(["/"]));
  });

  it("gets the start page one time with the normal user agent, apart from the requests of the root redirect check", async () => {
    const site = stubSite({ paths: ["/a"] });
    await geoScoreSite(`${SITE}/`);
    expect(site.requests.filter((r) => r.path === "/" && !BOT_UAS.has(r.ua) && r.redirect !== "manual")).toHaveLength(1);
    // The root redirect check sends one request for the https root and one for the http root.
    expect(site.requests.filter((r) => r.path === "/" && r.redirect === "manual")).toHaveLength(2);
  });

  it("gives each page the same scores as geo_score, except for the firewall check", async () => {
    stubSite({ paths: ["/a"] });
    const r = await geoScoreSite(`${SITE}/`);
    const single = await geoScore(`${SITE}/a`);
    const page = r.pages.find((p) => p.url === `${SITE}/a`);
    expect(page?.score).toBe(single.score);
    expect(page?.geo).toBe(single.breakdown?.geo);
    expect(page?.seo).toBe(single.breakdown?.seo);
  });
});

describe("geo_score_site: pages", () => {
  it("gets at most two pages at the same time", async () => {
    const site = stubSite({ paths: ["/a", "/b", "/c", "/d", "/e"], delay: () => 15 });
    await geoScoreSite(`${SITE}/`);
    expect(site.maxInFlight()).toBeLessThanOrEqual(2);
    expect(site.maxInFlight()).toBe(2);
  });

  it("keeps the discovery order when the pages finish in a different order", async () => {
    const paths = ["/a", "/b", "/c", "/d"];
    stubSite({ paths, delay: (p) => (p === "/a" ? 40 : p === "/b" ? 25 : 1) });
    const expected = (await discoverPages(`${SITE}/`, {}, { maxPages: 10 })).urls;
    const r = await geoScoreSite(`${SITE}/`);
    expect(r.pages.map((p) => p.url)).toEqual(expected);
    expect(r.site.startUrl).toBe(`${SITE}/`);
    expect(r.pages[0]?.url).toBe(`${SITE}/`);
  });

  it("records a page error and scores the other pages", async () => {
    stubSite({
      paths: ["/a", "/broken", "/down", "/b"],
      page: (p) => {
        if (p === "/broken") return new Response("error", { status: 500, headers: { "content-type": "text/html" } });
        if (p === "/down") throw new TypeError("fetch failed");
        return new Response(p === "/" ? fixture("good.html") : THIN(p), { headers: { "content-type": "text/html" } });
      },
    });
    const r = await geoScoreSite(`${SITE}/`);
    const byPath = new Map(r.pages.map((p) => [new URL(p.url).pathname, p]));
    expect(byPath.get("/broken")?.error).toMatchObject({ code: "HTTP_ERROR", status: 500, partial: true });
    expect(byPath.get("/broken")?.score).toBeNull();
    expect(byPath.get("/down")?.error).toMatchObject({ code: "NETWORK_ERROR", partial: false });
    expect(byPath.get("/a")?.score).toBeTypeOf("number");
    expect(byPath.get("/b")?.score).toBeTypeOf("number");
    expect(r.site.pagesAudited).toBe(5);
    expect(r.site.pagesFailed).toBe(2);
    expect(geoScoreSiteOutput.safeParse(r).success).toBe(true);
  });

  it("clamps maxPages to 1 or more and has no maximum", async () => {
    const paths = Array.from({ length: 60 }, (_, i) => `/p${i}`);
    stubSite({ paths });
    const one = await geoScoreSite(`${SITE}/`, {}, { maxPages: 0 });
    expect(one.pages.map((p) => p.url)).toEqual([`${SITE}/`]);
    expect(one.site.truncated).toBe(true);
    const many = await geoScoreSite(`${SITE}/`, {}, { maxPages: 500, deadlineMs: 60_000 });
    expect(many.pages).toHaveLength(61);
  }, 30_000);

  it("never audits a page of the deny list and audits the priority pages first", async () => {
    const paths = [...Array.from({ length: 10 }, (_, i) => `/blog/p${i}`), "/docs/a", "/docs/b"];
    const site = stubSite({ paths });
    const rules = compileUrlRules({ deny: ["/blog/p1", "/blog/p2"], priority: ["/docs/*"] });
    const r = await geoScoreSite(`${SITE}/`, {}, { maxPages: 3, rules });
    expect(r.pages.map((p) => p.url)).toEqual([`${SITE}/`, `${SITE}/docs/a`, `${SITE}/docs/b`]);
    const all = await geoScoreSite(`${SITE}/`, {}, { maxPages: 50, rules });
    expect(all.pages.map((p) => p.url)).not.toContain(`${SITE}/blog/p1`);
    expect(all.pages).toHaveLength(11);
    expect(site.count("/blog/p1")).toBe(0);
    expect(site.count("/blog/p2")).toBe(0);
    expect(all.site.notes.join(" ")).toContain("skipped 2 URLs that the deny list matches");
  });

  it("gives DENIED_URL when the deny list matches the start URL, without a request", async () => {
    const site = stubSite({ paths: ["/a"] });
    const err = await auditError(geoScoreSite(`${SITE}/`, {}, { rules: compileUrlRules({ deny: ["/"] }) }));
    expect(err.code).toBe("DENIED_URL");
    expect(site.requests).toHaveLength(0);
  });

  it("uses 10 pages when maxPages is not given", async () => {
    stubSite({ paths: Array.from({ length: 20 }, (_, i) => `/p${i}`) });
    const r = await geoScoreSite(`${SITE}/`);
    expect(r.pages).toHaveLength(10);
    expect(r.site.source).toBe("sitemap");
  });
});

describe("geo_score_site: aggregation", () => {
  it("gives the average scores and the grade distribution of the scored pages", async () => {
    stubSite({
      paths: ["/a", "/b", "/broken"],
      page: (p) =>
        p === "/broken"
          ? new Response("gone", { status: 404, headers: { "content-type": "text/html" } })
          : new Response(p === "/" ? fixture("good.html") : THIN(p), { headers: { "content-type": "text/html" } }),
    });
    const r = await geoScoreSite(`${SITE}/`);
    const scored = r.pages.filter((p) => p.score !== null);
    expect(scored).toHaveLength(3);
    const raw = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
    const normal = scored.filter((p) => p.geoConfidence !== "low");
    const geoPages = normal.length ? normal : scored;
    const geo = raw(geoPages.map((p) => p.geo ?? 0));
    const seo = raw(scored.map((p) => p.seo ?? 0));
    expect(r.averages.geo).toBe(Math.round(geo));
    expect(r.averages.seo).toBe(Math.round(seo));
    expect(r.averages.overall).toBe(Math.round((geo + seo) / 2));
    expect(r.averages.geoAllPages).toBe(Math.round(raw(scored.map((p) => p.geo ?? 0))));
    expect(r.averages.geoBasis).toBe(normal.length ? "normal-confidence" : "all");
    const grades = { A: 0, B: 0, C: 0, D: 0, F: 0 };
    for (const p of scored) if (p.grade) grades[p.grade]++;
    expect(r.averages.grades).toEqual(grades);
    expect(r.averages.lowConfidencePages).toBe(scored.filter((p) => p.geoConfidence === "low").length);
  });

  it("gives null averages when no page has a score", async () => {
    stubSite({ paths: [], page: () => new Response("gone", { status: 404, headers: { "content-type": "text/html" } }) });
    const r = await geoScoreSite(`${SITE}/`);
    expect(r.averages).toMatchObject({ geo: null, seo: null, overall: null, lowConfidencePages: 0 });
    expect(r.recurringFixes).toEqual([]);
    expect(renderSiteMarkdown(r)).toMatch(/^# Site GEO readiness: not scored \(1 page\)/);
  });

  it("lists the site checks one time, with the robots.txt patch, and not as page fixes", async () => {
    stubSite({ paths: ["/a", "/b"], robots: `User-agent: OAI-SearchBot\nDisallow: /\n\nSitemap: ${SITE}/sitemap.xml\n` });
    const r = await geoScoreSite(`${SITE}/`);
    const ids = r.siteFixes.map((f) => f.id);
    expect(ids).toContain("crawlers.answer");
    expect(ids).toContain("llms.present");
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => id.startsWith("crawlers.") || id.startsWith("llms."))).toBe(true);
    expect(r.siteFixes.find((f) => f.id === "crawlers.answer")?.patch?.kind).toBe("robots.txt");
    for (const p of r.pages) expect(p.topFixes.some((f) => f.id.startsWith("crawlers.") || f.id.startsWith("llms."))).toBe(false);
    expect(r.recurringFixes.some((f) => f.id.startsWith("crawlers.") || f.id.startsWith("llms."))).toBe(false);
    const md = renderSiteMarkdown(r);
    expect(md).toContain("## Site-wide fixes");
    expect(md).toMatch(/```text\n[\s\S]*OAI-SearchBot/);
  });

  const HOME = html("<h1>Home</h1><p>Welcome.</p>", '<title>Example | Tools for the web</title><meta name="description" content="The example site.">');

  it("gives an llms.txt draft from the scored pages, grouped by the first path segment", async () => {
    stubSite({
      paths: ["/docs/a", "/blog/x", "/gone/page", "/docs/b"],
      page: (p) =>
        p === "/gone/page"
          ? new Response("Not found", { status: 404, headers: { "content-type": "text/html" } })
          : new Response(p === "/" ? HOME : THIN(`Title ${p}`), { headers: { "content-type": "text/html; charset=utf-8" } }),
    });
    const r = await geoScoreSite(`${SITE}/`);
    const patch = r.siteFixes.find((f) => f.id === "llms.present")?.patch;
    expect(patch?.kind).toBe("llms.txt");
    const lines = patch!.content.split("\n");
    expect(lines.slice(0, 3)).toEqual(["# Example", "", "> The example site."]);
    // The sections follow the order of the pages in the report.
    const order = r.pages.map((p) => new URL(p.url).pathname.split("/")[1]).filter((s) => s === "docs" || s === "blog");
    expect(lines.filter((l) => l.startsWith("## "))).toEqual(["## Pages", ...[...new Set(order)].map((s) => `## ${s}`)]);
    const links = lines.filter((l) => l.startsWith("- "));
    expect(links).toHaveLength(4);
    for (const l of links) expect(l).toMatch(/^- \[(?:[^\\\]]|\\.)+\]\(https?:\/\/[^\s()]+\)(?:: .+)?$/);
    expect(patch!.content).not.toContain("/gone/page");
    expect(patch!.content.indexOf("/docs/a")).toBeLessThan(patch!.content.indexOf("/docs/b"));
    expect(geoScoreSiteOutput.safeParse(r).success).toBe(true);
    expect(renderSiteMarkdown(r)).toContain("```markdown\n");
  });

  it("finds the fixes that fail on two or more pages", async () => {
    stubSite({ paths: ["/a", "/b", "/c"] });
    const r = await geoScoreSite(`${SITE}/`);
    expect(r.recurringFixes.length).toBeGreaterThan(0);
    for (const f of r.recurringFixes) {
      expect(f.pages).toBeGreaterThanOrEqual(2);
      expect(f.share).toBeCloseTo(f.pages / 4, 2);
      expect(f.examples.length).toBe(Math.min(3, f.pages));
    }
    const md = renderSiteMarkdown(r);
    expect(md).toContain("## Fixes on many pages");
    expect(md).toMatch(/of 4 pages/);
    expect(geoScoreSiteOutput.safeParse(r).success).toBe(true);
  });
});

describe("recurringFixes", () => {
  const page = (url: string): SitePage => ({
    url,
    pageType: "other",
    geo: 50,
    seo: 50,
    score: 50,
    grade: "D",
    geoConfidence: "normal",
    topFixes: [],
    error: null,
  });
  const fail = (id: string, gain: number, message = `${id} failed`) => ({ id, category: "seo" as const, gain, message, fix: `Repair ${id}.` });

  it("counts the pages, the share and the average gain, and sorts by pages × average gain", () => {
    const results = [
      { page: page("https://x.test/1"), failed: [fail("a", 2, "first a"), fail("b", 10), fail("c", 1)] },
      { page: page("https://x.test/2"), failed: [fail("a", 4, "second a"), fail("b", 10)] },
      { page: page("https://x.test/3"), failed: [fail("a", 3), fail("d", 9)] },
      { page: page("https://x.test/4"), failed: [fail("a", 3)] },
      { page: page("https://x.test/5"), failed: [fail("a", 3)] },
    ];
    const r = recurringFixes(results, 5);
    // b: 2 × 10 = 20; a: 5 × 3 = 15. c and d fail on one page only.
    expect(r.map((f) => f.id)).toEqual(["b", "a"]);
    // The message comes from the largest variant: "a failed" is on 3 pages.
    expect(r[1]).toMatchObject({ pages: 5, share: 1, averageGain: 3, siteGain: 3, message: "a failed", fix: "Repair a." });
    expect(r[1]?.variants?.map((v) => [v.message, v.pages])).toEqual([
      ["a failed", 3],
      ["first a", 1],
      ["second a", 1],
    ]);
    expect(r[1]?.examples).toEqual(["https://x.test/1", "https://x.test/2", "https://x.test/3"]);
    expect(r[0]).toMatchObject({ pages: 2, share: 0.4, averageGain: 10, siteGain: 4 });
  });

  it("sorts equal products by the page count, then by the id", () => {
    const results = [
      { page: page("https://x.test/1"), failed: [fail("z", 2), fail("y", 4), fail("x", 2)] },
      { page: page("https://x.test/2"), failed: [fail("z", 2), fail("y", 0), fail("x", 2)] },
      { page: page("https://x.test/3"), failed: [fail("z", 2), fail("x", 2)] },
    ];
    // z and x: 3 × 2 = 6. y: 2 × 2 = 4.
    expect(recurringFixes(results, 3).map((f) => f.id)).toEqual(["x", "z", "y"]);
  });
});

describe("pool", () => {
  it("keeps the order of the items and runs at most `limit` calls at the same time", async () => {
    let active = 0;
    let most = 0;
    const out = await pool([30, 5, 20, 1, 10], 2, async (ms, i) => {
      active++;
      most = Math.max(most, active);
      await new Promise((r) => setTimeout(r, ms));
      active--;
      return i;
    });
    expect(out).toEqual([0, 1, 2, 3, 4]);
    expect(most).toBe(2);
  });

  it("gives an empty list for no items", async () => {
    expect(await pool([], 2, async () => 1)).toEqual([]);
  });
});

describe("renderSiteMarkdown", () => {
  it("leads with the average GEO score and lists each page in a table", async () => {
    stubSite({ paths: ["/a", "/b"] });
    const r = await geoScoreSite(`${SITE}/`);
    const md = renderSiteMarkdown(r);
    expect(md).toMatch(/^# Site GEO readiness: \d+\/100 \(3 pages\)$/m);
    expect(md).toContain("| URL | Type | GEO | SEO | Overall | Top fix |");
    for (const p of r.pages) expect(md).toContain(`| ${p.url} |`);
    expect(r.note).toContain("from the sitemap");
  });
});

const htmlRes = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
const page = (p: string) => htmlRes(p === "/" ? fixture("good.html") : THIN(p));

/**
 * A stub site where each page other than the start page waits until the audit aborts its request.
 * The test does not depend on the speed of the machine: only the abort ends a page request.
 */
function stubHangingSite(paths: string[], onPage?: (path: string) => void) {
  const aborted: string[] = [];
  stubFetch((u, init) => {
    const text = (body: string, type = "text/plain") => new Response(body, { headers: { "content-type": type } });
    if (u.pathname === "/robots.txt") return text(`User-agent: *\nAllow: /\nSitemap: ${SITE}/sitemap.xml\n`);
    if (u.pathname.startsWith("/llms")) return new Response("Not found", { status: 404 });
    if (u.pathname === "/sitemap.xml") {
      const locs = ["/", ...paths].map((p) => `<url><loc>${SITE}${p}</loc></url>`).join("");
      return text(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs}</urlset>`, "application/xml");
    }
    if (u.pathname === "/") return page("/");
    if (!paths.includes(u.pathname)) return new Response("Not found", { status: 404 });
    onPage?.(u.pathname);
    return new Promise<Response>((_, reject) => {
      const signal = init?.signal;
      const end = () => {
        aborted.push(u.pathname);
        reject(signal?.reason);
      };
      if (signal?.aborted) end();
      else signal?.addEventListener("abort", end);
    });
  });
  return aborted;
}

describe("geo_score_site: time limit and cancellation", () => {
  it("stops the pages in progress at the time limit and gives the pages that did not finish the error code DEADLINE", async () => {
    const aborted = stubHangingSite(["/a", "/b", "/c", "/d", "/e"]);
    const r = await geoScoreSite(`${SITE}/`, {}, { deadlineMs: 200 });
    expect(r.pages).toHaveLength(6);
    expect(r.pages[0]?.score).toBeTypeOf("number");
    const late = r.pages.slice(1);
    for (const p of late) expect(p.error).toMatchObject({ code: "DEADLINE", partial: false });
    expect(late[0]?.error?.message).toContain("time limit of 0.2 s");
    // Two workers: the two page requests in progress get the abort. The other pages do not start.
    expect(aborted).toHaveLength(2);
    expect(r.note).toContain("The audit stopped after 1 of 6 pages at the time limit of 0.2 s.");
    expect(r.site.pagesFailed).toBe(5);
    expect(geoScoreSiteOutput.safeParse(r).success).toBe(true);
  });

  it("has no time-limit note when every page finished in time", async () => {
    stubSite({ paths: ["/a"] });
    const r = await geoScoreSite(`${SITE}/`);
    expect(r.note).not.toContain("stopped");
    expect(r.pages.every((p) => p.error === null)).toBe(true);
  });

  it("stops the pages in progress when the client cancels, and gives them the error code CANCELLED", async () => {
    const controller = new AbortController();
    const aborted = stubHangingSite(["/a", "/b", "/c"], (p) => {
      if (p === "/a") controller.abort();
    });
    const r = await geoScoreSite(`${SITE}/`, {}, { signal: controller.signal, deadlineMs: 60_000 });
    // The start page can finish before or after the cancellation. The other pages cannot finish.
    for (const p of r.pages.slice(1)) expect(p.error?.code).toBe("CANCELLED");
    expect(aborted).toContain("/a");
    expect(r.note).toContain("because the client cancelled the request");
  });
});

describe("geo_score_site: hosts and robots.txt", () => {
  it("records a page that redirects to another host as OTHER_HOST and does not get the site files of that host", async () => {
    const site = stubSite({
      paths: ["/a", "/moved"],
      page: (p) => {
        const r = page(p);
        if (p === "/moved") Object.defineProperty(r, "url", { value: "https://other.test/landing" });
        return r;
      },
    });
    const r = await geoScoreSite(`${SITE}/`);
    const moved = r.pages.find((p) => p.url === `${SITE}/moved`);
    expect(moved?.error).toMatchObject({ code: "OTHER_HOST", partial: false });
    expect(moved?.error?.message).toContain("other.test");
    expect(moved?.score).toBeNull();
    expect(r.pages.find((p) => p.url === `${SITE}/a`)?.score).toBeTypeOf("number");
    expect(site.fetchFn.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith("https://other.test/") && !u.endsWith("/landing"))).toEqual([]);
  });

  it("does not count a redirect that changes only the case of the host or adds a trailing dot as another host", async () => {
    stubSite({
      paths: ["/a"],
      page: (p) => {
        const r = page(p);
        if (p === "/a") Object.defineProperty(r, "url", { value: "https://EXAMPLE.com./a2" });
        return r;
      },
    });
    const r = await geoScoreSite(`${SITE}/`);
    expect(r.pages.find((p) => p.url === `${SITE}/a`)?.error?.code).not.toBe("OTHER_HOST");
  });

  it("does not audit a sitemap URL that robots.txt disallows for Googlebot, and gets robots.txt one time", async () => {
    const site = stubSite({
      paths: ["/a", "/private/x", "/b"],
      robots: `User-agent: *\nDisallow: /private/\n\nSitemap: ${SITE}/sitemap.xml\n`,
    });
    const r = await geoScoreSite(`${SITE}/`);
    expect(r.pages.map((p) => new URL(p.url).pathname)).not.toContain("/private/x");
    expect(r.pages).toHaveLength(3);
    expect(r.site.notes.join(" ")).toContain("robots.txt disallows for Googlebot");
    expect(site.count("/robots.txt")).toBe(1);
  });

  it("lets discovery get robots.txt again when the first robots.txt fetch failed", async () => {
    let robotsCalls = 0;
    stubFetch((u) => {
      if (u.pathname === "/robots.txt") {
        robotsCalls++;
        if (robotsCalls === 1) throw new TypeError("fetch failed");
        return new Response(`User-agent: *\nAllow: /\nSitemap: ${SITE}/custom.xml\n`, { headers: { "content-type": "text/plain" } });
      }
      if (u.pathname === "/custom.xml") {
        return new Response(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${SITE}/from-robots</loc></url></urlset>`, {
          headers: { "content-type": "application/xml" },
        });
      }
      if (u.pathname.startsWith("/llms")) return new Response("Not found", { status: 404 });
      if (u.pathname === "/sitemap.xml") return new Response("Not found", { status: 404 });
      return page(u.pathname);
    });
    const r = await geoScoreSite(`${SITE}/`);
    expect(robotsCalls).toBe(2);
    expect(r.site.sitemaps).toEqual([`${SITE}/custom.xml`]);
    expect(r.pages.map((p) => p.url)).toEqual([`${SITE}/`, `${SITE}/from-robots`]);
  });

  it("gets the site files of the final origin only, when the start page redirects to another host", async () => {
    const WWW = "https://www.example.com";
    const fn = stubFetch((u) => {
      if (u.pathname === "/robots.txt") return new Response(`User-agent: *\nAllow: /\nSitemap: ${WWW}/sitemap.xml\n`, { headers: { "content-type": "text/plain" } });
      if (u.pathname.startsWith("/llms")) return new Response("Not found", { status: 404 });
      if (u.pathname === "/sitemap.xml") {
        return new Response(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${WWW}/a</loc></url></urlset>`, {
          headers: { "content-type": "application/xml" },
        });
      }
      const r = page(u.pathname);
      if (u.hostname === "example.com") Object.defineProperty(r, "url", { value: `${WWW}${u.pathname}` });
      return r;
    });
    const r = await geoScoreSite(`${SITE}/`);
    const urls = fn.mock.calls.map((c) => String(c[0]));
    // The og:image of the fixture is on the old host. That request is for the image, not for a site file.
    expect(urls.filter((u) => u.startsWith(`${SITE}/`) && !u.includes("/images/"))).toEqual([`${SITE}/`]);
    expect(urls.filter((u) => u === `${WWW}/robots.txt`)).toHaveLength(1);
    expect(r.site.origin).toBe(WWW);
    expect(r.pages.map((p) => p.url)).toEqual([`${WWW}/`, `${WWW}/a`]);
    expect(r.pages.every((p) => p.error === null)).toBe(true);
  });
});

describe("geo_score_site through the MCP server", () => {
  async function connect(maxSitePages?: number) {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(maxSitePages === undefined ? {} : { maxSitePages }).connect(a);
    const client = new Client({ name: "site-test", version: "0" });
    await client.connect(b);
    return client;
  }

  it("limits a server on HTTP to HTTP_MAX_SITE_PAGES pages and says so in the description", async () => {
    stubSite({ paths: Array.from({ length: 30 }, (_, i) => `/p${i}`) });
    const client = await connect(HTTP_MAX_SITE_PAGES);
    try {
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === "geo_score_site");
      expect(tool?.description).toContain(`a maximum of ${HTTP_MAX_SITE_PAGES} pages`);
      expect(tool?.description).toContain("because it is a shared HTTP server");
      // The cap applies before the confirmation rule, so a large value needs no confirmation here.
      const r = await client.callTool({ name: "geo_score_site", arguments: { url: `${SITE}/`, maxPages: 5000 } });
      expect(r.isError).toBeFalsy();
      expect((r.structuredContent as { pages: unknown[] }).pages).toHaveLength(HTTP_MAX_SITE_PAGES);
    } finally {
      await client.close();
    }
  });

  it("has no page cap on a local server", async () => {
    stubSite({ paths: Array.from({ length: 30 }, (_, i) => `/p${i}`) });
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      expect(tools.find((t) => t.name === "geo_score_site")?.description).toContain("There is no page cap");
      const r = await client.callTool({ name: "geo_score_site", arguments: { url: `${SITE}/`, maxPages: 60 } });
      expect((r.structuredContent as { pages: unknown[] }).pages).toHaveLength(31);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("asks for a confirmation above 1000 pages, then runs with confirmLargeCrawl", async () => {
    const site = stubSite({ paths: ["/a", "/b"] });
    const client = await connect();
    try {
      const ask = await client.callTool({ name: "geo_score_site", arguments: { url: `${SITE}/`, maxPages: 2000 } });
      expect(ask.isError).toBeFalsy();
      expect(site.requests).toHaveLength(0);
      const parsed = geoScoreSiteOutput.safeParse(ask.structuredContent);
      expect(parsed.success).toBe(true);
      expect((ask.structuredContent as { needsConfirmation?: { maxPages: number } }).needsConfirmation?.maxPages).toBe(2000);
      expect(JSON.stringify(ask.content)).toContain("confirmLargeCrawl: true");
      const run = await client.callTool({ name: "geo_score_site", arguments: { url: `${SITE}/`, maxPages: 2000, confirmLargeCrawl: true } });
      expect(run.isError).toBeFalsy();
      expect((run.structuredContent as { needsConfirmation?: unknown }).needsConfirmation).toBeUndefined();
      expect((run.structuredContent as { pages: unknown[] }).pages).toHaveLength(3);
    } finally {
      await client.close();
    }
  });

  it("gives INVALID_PATTERN for an incorrect regular expression", async () => {
    stubSite({ paths: [] });
    const client = await connect();
    try {
      const r = await client.callTool({ name: "geo_score_site", arguments: { url: `${SITE}/`, deny: ["/(a+)+$/"] } });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toContain("INVALID_PATTERN");
    } finally {
      await client.close();
    }
  });
});
