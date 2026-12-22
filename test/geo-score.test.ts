import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCESS_GATES, UNSCORED } from "../src/checks.js";
import { accessOf, geoConfidence, geoContentScore, geoSubScore, grade, overallOf, rankFixes, scoreChecks, scoreText, seoSubScore } from "../src/scoring.js";
import { buildReport, geoScore, patchLines, renderMarkdown } from "../src/tools/geo-score.js";
import type { Check } from "../src/types.js";
import { fakeCheck, fixture, html, res, stubFetch, urlOf } from "./helpers.js";

const notFound = (url: string) => res("Not found", { url, status: 404, contentType: "text/plain" });
const ok = (url: string, body: string) => res(body, { url, contentType: "text/plain; charset=utf-8" });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("scoreChecks", () => {
  it("returns null (n/a) when there are no checks", () => {
    expect(scoreChecks([])).toBeNull();
  });

  it("gives an SEO sub-score of null and an overall score equal to GEO when no SEO check applies", () => {
    const geoOnly = [{ id: "content.depth", category: "geo", impact: "medium", score: 0.6 }] as unknown as Parameters<typeof seoSubScore>[0];
    expect(seoSubScore(geoOnly)).toBeNull();
    expect(overallOf(geoOnly)).toBe(geoSubScore(geoOnly));
    expect(scoreText(seoSubScore(geoOnly))).toBe("n/a");
    expect(scoreText(72)).toBe("72/100");
  });

  it("weights high=10, medium=5, low=2", () => {
    const checks: Check[] = [
      fakeCheck("a", "seo", "high", true, ""),
      fakeCheck("b", "seo", "medium", false, ""),
      fakeCheck("c", "geo", "low", false, ""),
    ];
    // 10 / 17
    expect(scoreChecks(checks)).toBe(Math.round((10 / 17) * 100));
    expect(scoreChecks([fakeCheck("a", "seo", "low", true, ""), fakeCheck("b", "seo", "high", false, "")])).toBe(17);
  });

  it("applies partial credit and clamps out-of-range scores", () => {
    expect(scoreChecks([fakeCheck("a", "geo", "medium", 0.5, "")])).toBe(50);
    expect(scoreChecks([fakeCheck("a", "geo", "medium", 2, ""), fakeCheck("b", "geo", "medium", -1, "")])).toBe(50);
  });
});

describe("access gates", () => {
  // One medium content check, so that the GEO score has its minimum weight (MIN_GEO_WEIGHT).
  const content = [fakeCheck("content.depth", "geo", "low", 1, "ok"), fakeCheck("content.citations", "geo", "medium", 1, "ok"), fakeCheck("llms.present", "geo", "low", 1, "ok")];

  it("gives full access credit when every gate passes", () => {
    const checks = [...content, fakeCheck("crawlers.answer", "geo", "high", 1, "ok"), fakeCheck("page.snippet", "geo", "high", 1, "ok")];
    expect(accessOf(checks)).toEqual({ credit: 1, blockers: [] });
    expect(geoSubScore(checks)).toBe(100);
  });

  it("does not add gate points to the GEO score", () => {
    // A thin page that every crawler can reach must not score high on GEO.
    // One low check is less than the minimum weight, so the missing weight counts as neutral: (0.2 + 1.5) / 5 = 34.
    const thin = [fakeCheck("content.depth", "geo", "low", 0.1, "thin"), fakeCheck("crawlers.answer", "geo", "high", 1, "ok")];
    expect(geoSubScore(thin)).toBe(34);
  });

  it("multiplies the GEO score by the worst gate credit", () => {
    const checks = [
      ...content,
      fakeCheck("crawlers.answer", "geo", "high", 0.5, "half blocked"),
      fakeCheck("page.snippet", "geo", "high", 0.75, "max-snippet small"),
    ];
    expect(accessOf(checks)).toEqual({ credit: 0.5, blockers: ["crawlers.answer", "page.snippet"] });
    expect(geoSubScore(checks)).toBe(50);
  });

  it("reports llms.txt checks but leaves them out of the GEO score", () => {
    const depth = fakeCheck("content.depth", "geo", "low", 1, "ok");
    const withLlms = [depth, fakeCheck("llms.present", "geo", "low", 0, "no llms.txt", "Publish one.")];
    expect(geoSubScore(withLlms)).toBe(geoSubScore([depth]));
  });

  it("drops the GEO score to 0 for a noindex page", () => {
    const checks = [...content, fakeCheck("page.indexable", "seo", "high", 0, "noindex")];
    expect(geoSubScore(checks)).toBe(0);
  });

  it("reports limited access in the Markdown report", () => {
    const site = "https://example.com";
    const missing = (path: string) => res("Not found", { url: `${site}${path}`, status: 404, contentType: "text/plain" });
    const blockedSide = {
      llms: missing("/llms.txt"),
      llmsFull: missing("/llms-full.txt"),
      robots: res("User-agent: OAI-SearchBot\nDisallow: /", { url: `${site}/robots.txt`, contentType: "text/plain" }),
    };
    const r = buildReport(res(fixture("good.html"), { url: `${site}/blog/geo-guide` }), blockedSide);
    expect(r.access.blockers).toContain("crawlers.answer");
    expect(renderMarkdown(r)).toContain("AI access is limited");
  });
});

describe("grade", () => {
  it.each([
    [100, "A"],
    [90, "A"],
    [89, "B"],
    [75, "B"],
    [74, "C"],
    [60, "C"],
    [59, "D"],
    [40, "D"],
    [39, "F"],
    [0, "F"],
  ] as const)("%i → %s", (score, g) => {
    expect(grade(score)).toBe(g);
  });
});

describe("buildReport", () => {
  const origin = "https://example.com";
  const goodSide = {
    llms: ok(`${origin}/llms.txt`, fixture("llms.txt")),
    llmsFull: notFound(`${origin}/llms-full.txt`),
    robots: ok(`${origin}/robots.txt`, "User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /"),
  };
  const missingSide = {
    llms: notFound(`${origin}/llms.txt`),
    llmsFull: notFound(`${origin}/llms-full.txt`),
    robots: notFound(`${origin}/robots.txt`),
  };

  it("scores the good fixture highly", () => {
    const r = buildReport(res(fixture("good.html"), { url: `${origin}/blog/geo-guide` }), goodSide);
    expect(r.score).toBeGreaterThanOrEqual(85);
    expect(r.grade).toBe(grade(r.score!));
    expect(r.page.title).toBe("A Practical Guide to Generative Engine Optimization");
    expect(r.page.llmsTxt).toBe(true);
    expect(r.page.answerBotsBlocked).toEqual([]);
    expect(r.page.schemaTypes).toEqual(expect.arrayContaining(["Organization", "BlogPosting", "BreadcrumbList"]));
    expect(r.summary.checks).toBe(r.checks.length);
    expect(r.summary.passed + r.summary.failed).toBe(r.summary.checks);
  });

  it("scores the bad fixture poorly with prioritized fixes", () => {
    const r = buildReport(res(fixture("bad.html"), { url: `${origin}/products` }), missingSide);
    expect(r.score).toBeLessThanOrEqual(50);
    expect(r.grade).toMatch(/^[DF]$/);
    expect(r.fixes.length).toBeGreaterThan(5);
    expect(r.fixes.map((f) => f.rank)).toEqual(r.fixes.map((_, i) => i + 1));
    const order = { high: 0, medium: 1, low: 2 } as const;
    const ranks = r.fixes.map((f) => order[f.impact]);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(r.fixes.map((f) => f.impact)).toEqual(expect.arrayContaining(["high", "medium", "low"]));
    expect(r.fixes.map((f) => f.id)).toEqual(expect.arrayContaining(["page.indexable", "meta.title", "schema.present"]));
  });

  it("computes SEO as weighted checks, GEO as content checks times access, overall as their mean", () => {
    const r = buildReport(res(fixture("bad.html"), { url: `${origin}/products` }), missingSide);
    const seo = scoreChecks(r.checks.filter((c) => c.category === "seo"));
    const content = r.checks.filter((c) => c.category === "geo" && !ACCESS_GATES.has(c.id) && !UNSCORED.has(c.id));
    expect(r.breakdown?.seo).toBe(seo);
    expect(r.breakdown?.geo).toBe(Math.round(geoContentScore(content) * r.access.credit));
    expect(r.score).toBe(Math.round((r.breakdown!.geo + seo!) / 2));
  });

  it("renders markdown that contains the score and fixes", () => {
    const r = buildReport(res(fixture("bad.html"), { url: `${origin}/products` }), missingSide);
    const md = renderMarkdown(r);
    expect(md).toContain(`# GEO readiness: ${r.breakdown?.geo}/100`);
    expect(md).toContain(`**Overall:** ${r.score}/100 (${r.grade})`);
    expect(md).toContain("did not predict which pages an AI engine cites");
    expect(md).toContain("## Prioritized fixes");
    expect(md).toMatch(/1\. \*\*\[(GEO|SEO) · \+\d+ points/);
    expect(md).not.toMatch(/\[(HIGH|MED|LOW)/);
  });

  it("renders a no-issues message when there are no fixes", () => {
    const r = buildReport(res(fixture("good.html"), { url: `${origin}/blog/geo-guide` }), goodSide);
    const md = renderMarkdown({ ...r, fixes: [] });
    expect(md).toContain("No issues found.");
  });
});

describe("geoScore (fetching)", () => {
  const GOOD = fixture("good.html");
  const plain = (body: string) => new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" } });

  const stub = stubFetch;
  const fetched = (fn: ReturnType<typeof stub>) => fn.mock.calls.map(([input]) => urlOf(input));

  it("refetches side files from the final origin after a cross-origin redirect", async () => {
    const fn = stub((url) => {
      const site = url.hostname === "www.apex.test";
      if (url.pathname === "/robots.txt") return site ? plain("User-agent: *\nAllow: /\n") : new Response("", { status: 404 });
      if (url.pathname === "/llms.txt") return site ? plain(fixture("llms.txt")) : new Response("", { status: 404 });
      if (url.pathname === "/llms-full.txt") return new Response("", { status: 404 });
      const r = new Response(GOOD, { headers: { "content-type": "text/html; charset=utf-8" } });
      // Simulate a `redirect: "follow"` that ends on the www host.
      if (!site) Object.defineProperty(r, "url", { value: `https://www.apex.test${url.pathname}` });
      return r;
    });
    const report = await geoScore("https://apex.test/");
    expect(report.url).toBe("https://apex.test/");
    expect(report.finalUrl).toBe("https://www.apex.test/");
    const urls = fetched(fn);
    for (const f of ["/llms.txt", "/llms-full.txt", "/robots.txt"]) {
      expect(urls).toContain(`https://apex.test${f}`);
      expect(urls).toContain(`https://www.apex.test${f}`);
    }
    // The score uses the www side files (present), not the apex 404s.
    expect(report.page.llmsTxt).toBe(true);
    expect(report.fixes.map((f) => f.id)).not.toContain("llms.present");
    expect(report.fixes.map((f) => f.id)).not.toContain("crawlers.robots_reachable");
  });

  it("does not refetch side files for a same-origin redirect", async () => {
    const fn = stub((url) => {
      if (url.pathname !== "/") return new Response("", { status: 404 });
      const r = new Response(GOOD, { headers: { "content-type": "text/html" } });
      Object.defineProperty(r, "url", { value: "https://example.com/home" });
      return r;
    });
    const report = await geoScore("https://example.com/");
    expect(report.finalUrl).toBe("https://example.com/home");
    // Page + llms.txt + llms-full.txt + robots.txt, and the markdown alternate that good.html advertises.
    // Page, llms.txt, llms-full.txt, robots.txt, the markdown alternate of good.html, 3 firewall-probe requests
    // and the og:image of good.html.
    expect(fn).toHaveBeenCalledTimes(9);
  });

  it("still scores the page when robots.txt and llms.txt fetches fail at the network level", async () => {
    stub((url) => {
      if (url.pathname === "/") return new Response(GOOD, { headers: { "content-type": "text/html" } });
      throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    });
    const report = await geoScore("https://example.com/");
    expect(report.score).toBeGreaterThanOrEqual(0);
    expect(report.score).toBeLessThanOrEqual(100);
    expect(report.page.llmsTxt).toBe(false);
    const ids = report.fixes.map((f) => f.id);
    expect(ids).toEqual(expect.arrayContaining(["crawlers.robots_reachable", "crawlers.answer", "llms.present"]));
    const reach = report.fixes.find((f) => f.id === "crawlers.robots_reachable");
    expect(reach?.message).toContain("NETWORK_ERROR");
  });

  it("gives a partial report with site-level checks when the page returns HTTP 503", async () => {
    stub(() => new Response("boom", { status: 503, headers: { "content-type": "text/html" } }));
    const r = await geoScore("https://example.com/");
    expect(r.pageError).toMatchObject({ code: "HTTP_ERROR", status: 503 });
    expect(r.fixes[0]).toMatchObject({ id: "page.reachable", impact: "high" });
    expect(r.checks.some((c) => c.id.startsWith("crawlers."))).toBe(true);
    expect(r.checks.some((c) => c.id.startsWith("llms."))).toBe(true);
    expect(r.checks.some((c) => c.id.startsWith("meta.") || c.id.startsWith("schema."))).toBe(false);
    expect(renderMarkdown(r)).toContain("Partial report");
    // A dead page must not get a grade from the site-level checks alone.
    expect(r.score).toBeNull();
    expect(r.grade).toBeNull();
    expect(r.breakdown).toBeNull();
    expect(renderMarkdown(r)).toContain("not scored");
  });

  it("gives no points in a partial report, and says that the site refused the tool after a 403", async () => {
    stub(() => new Response("Forbidden", { status: 403, headers: { "content-type": "text/html" } }));
    const r = await geoScore("https://example.com/");
    expect(r.score).toBeNull();
    expect(r.fixes[0]?.id).toBe("page.reachable");
    expect(r.fixes[0]?.message).toContain("refused this tool");
    expect(r.fixes[0]?.fix).toContain("URL Inspection");
    expect(r.fixes[0]?.fix).not.toContain("return HTTP 200");
    for (const f of r.fixes) expect(f.gain).toBe(0);
    const md = renderMarkdown(r);
    expect(md).not.toContain("multiplied");
    expect(md).not.toMatch(/\+\d+ points?/);
  });

  it("does not tell the owner of a removed page to return HTTP 200 after a 404", async () => {
    stub(() => new Response("gone", { status: 404, headers: { "content-type": "text/html" } }));
    const r = await geoScore("https://example.com/old");
    expect(r.fixes[0]?.fix).toContain("redirect it (301)");
  });

  it("gives a partial report for a non-HTML page and still evaluates robots.txt", async () => {
    stub((u) =>
      u.pathname === "/robots.txt"
        ? new Response("User-agent: OAI-SearchBot\nDisallow: /", { headers: { "content-type": "text/plain" } })
        : u.pathname === "/doc.pdf"
          ? new Response("%PDF-1.7", { headers: { "content-type": "application/pdf" } })
          : new Response("nope", { status: 404 }),
    );
    const r = await geoScore("https://example.com/doc.pdf");
    expect(r.pageError).toMatchObject({ code: "NOT_HTML", contentType: "application/pdf" });
    expect(r.page.answerBotsBlocked).toEqual(["OAI-SearchBot"]);
    expect(r.page.title).toBeNull();
  });

  it("still stops the audit for errors that make the whole site unreachable", async () => {
    stub(() => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    });
    await expect(geoScore("https://example.com/")).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    await expect(geoScore("ftp://example.com/")).rejects.toMatchObject({ code: "INVALID_URL" });
  });
});

describe("geoScore: llms.txt v2 links", () => {
  const PAGE = "https://example.com/blog/geo-guide";
  const text = (body: string, type: string, status = 200) =>
    new Response(body, { status, headers: { "content-type": type } });

  function stubSite(markdown: () => Response, pageLinkHeader?: string) {
    const calls: string[] = [];
    stubFetch((u) => {
      calls.push(u.pathname);
      if (u.pathname === "/robots.txt") return text("User-agent: *\nAllow: /", "text/plain");
      if (u.pathname === "/llms.txt") return text(fixture("llms.txt"), "text/plain");
      if (u.pathname === "/llms-full.txt") return text("", "text/plain", 404);
      if (u.pathname === "/blog/geo-guide.md") return markdown();
      return new Response(fixture("good.html"), {
        headers: { "content-type": "text/html", ...(pageLinkHeader ? { link: pageLinkHeader } : {}) },
      });
    });
    return calls;
  }

  it("validates a working markdown alternate and passes the check", async () => {
    const words = "word ".repeat(2000);
    const calls = stubSite(() => text(`# GEO guide\n\n${words}`, "text/markdown"));
    const r = await geoScore(PAGE);
    expect(calls).toContain("/blog/geo-guide.md");
    expect(r.llmsLinks?.markdownAlternate).toMatchObject({ ok: true, status: 200 });
    expect(r.fixes.map((f) => f.id)).not.toContain("llms.markdown_alternate.valid");
  });

  it("reports a markdown alternate that returns 404 as a fix", async () => {
    stubSite(() => text("Not found", "text/plain", 404));
    const r = await geoScore(PAGE);
    expect(r.llmsLinks?.markdownAlternate).toMatchObject({ ok: false, status: 404 });
    expect(r.fixes.map((f) => f.id)).toContain("llms.markdown_alternate.valid");
  });

  it("validates a describedby link from the HTTP Link header", async () => {
    stubSite(() => text("# x\n\n" + "word ".repeat(2000), "text/markdown"), '</llms.txt>; rel="describedby"');
    const r = await geoScore(PAGE);
    expect(r.llmsLinks?.describedBy).toMatchObject({ ok: true, title: "Example Co" });
    expect(r.checks.find((c) => c.id === "llms.describedby")?.score).toBe(1);
  });

  it("sets llmsLinks to null and adds no v2 checks when the page advertises no links", async () => {
    stubFetch((u) =>
      u.pathname === "/"
        ? text("<html><head><title>Plain page title for tests</title></head><body><h1>x</h1></body></html>", "text/html")
        : text("", "text/plain", 404),
    );
    const r = await geoScore("https://example.com/");
    expect(r.llmsLinks).toBeNull();
    expect(r.checks.some((c) => c.id.startsWith("llms.markdown_alternate.") || c.id === "llms.describedby")).toBe(false);
  });
});

describe("geo_score ranking, confidence and fetch fallback", () => {
  const site = "https://example.com";
  const missing = (path: string) => res("Not found", { url: `${site}${path}`, status: 404, contentType: "text/plain" });
  const side = { llms: missing("/llms.txt"), llmsFull: missing("/llms-full.txt"), robots: missing("/robots.txt") };

  it("ranks fixes by the points they recover, and the gains agree with the score", () => {
    const r = buildReport(res(fixture("bad.html"), { url: `${site}/products` }), side);
    const gains = r.fixes.map((f) => f.gain);
    expect([...gains].sort((a, b) => b - a)).toEqual(gains);
    expect(r.fixes[0]?.gain).toBeGreaterThan(0);
    expect(r.fixes.map((f) => f.rank)).toEqual(r.fixes.map((_, i) => i + 1));
  });

  it("gives two access checks with the same worst score a joint gain", () => {
    const content = fakeCheck("content.depth", "geo", "high", true, "ok");
    const seo = fakeCheck("meta.title", "seo", "high", true, "ok");
    const snippet = fakeCheck("page.snippet", "geo", "high", false, "nosnippet", "Remove nosnippet.");
    const rendering = fakeCheck("content.rendering", "geo", "high", false, "empty root", "Render on the server.");
    const fixes = rankFixes([content, seo, snippet, rendering]);
    for (const f of fixes) expect(f.gain).toBe(50);
    expect(fixes.find((f) => f.id === "page.snippet")?.together).toEqual(["content.rendering"]);
    expect(fixes.find((f) => f.id === "content.rendering")?.together).toEqual(["page.snippet"]);
  });

  it("gives the worst access check its own gain when the next one is better", () => {
    const content = fakeCheck("content.depth", "geo", "high", true, "ok");
    const seo = fakeCheck("meta.title", "seo", "high", true, "ok");
    const blocked = fakeCheck("page.snippet", "geo", "high", false, "nosnippet", "Remove nosnippet.");
    const half = fakeCheck("content.rendering", "geo", "high", 0.5, "few words", "Render on the server.");
    const fixes = rankFixes([content, seo, blocked, half]);
    const worst = fixes.find((f) => f.id === "page.snippet");
    expect(worst?.gain).toBe(25);
    expect(worst?.together).toBeUndefined();
    // After the repair of the worse gate, this gate adds the other 25 points.
    const better = fixes.find((f) => f.id === "content.rendering");
    expect(better).toMatchObject({ gain: 25 });
    expect(better?.together).toBeUndefined();
  });

  it("says in the note that the GEO score of a page that is not an article has a smaller scope", () => {
    const docs = buildReport(res(fixture("docs-page.html"), { url: `${site}/docs/start` }), side);
    expect(docs.page.pageType).toBe("docs");
    expect(docs.note).toContain("The page type is docs");
    const article = buildReport(res(fixture("article.html"), { url: `${site}/blog/post` }), side);
    expect(article.page.pageType).toBe("article");
    expect(article.note).not.toContain("The page type");
  });

  it("gives each access check the points that it adds after the repair of the worse ones, across three gates", () => {
    const content = fakeCheck("content.depth", "geo", "high", true, "ok");
    const seo = fakeCheck("meta.title", "seo", "high", true, "ok");
    const a = fakeCheck("page.snippet", "geo", "high", 0, "a", "Repair a.");
    const b = fakeCheck("crawlers.answer", "geo", "high", 0.5, "b", "Repair b.");
    const c = fakeCheck("crawlers.content_signal", "geo", "medium", 0.5, "c", "Repair c.");
    const fixes = rankFixes([content, seo, a, b, c]);
    expect(fixes.find((f) => f.id === "page.snippet")).toMatchObject({ gain: 25 });
    expect(fixes.find((f) => f.id === "page.snippet")?.together).toBeUndefined();
    expect(fixes.find((f) => f.id === "crawlers.answer")).toMatchObject({
      gain: 25,
      together: ["crawlers.content_signal"],
    });
  });

  it("puts the worst access check first when a milder one fails too", () => {
    const content = fakeCheck("content.depth", "geo", "high", true, "ok");
    const title = fakeCheck("meta.title", "seo", "high", true, "ok");
    const answer = fakeCheck("crawlers.answer", "geo", "high", 0.71, "blocks", "Allow them.");
    const snippet = fakeCheck("page.snippet", "geo", "high", 0.94, "nocache", "Remove nocache.");
    const fixes = rankFixes([content, title, answer, snippet]);
    expect(fixes.map((f) => f.id)).toEqual(["crawlers.answer", "page.snippet"]);
    expect(fixes[0]?.gain).toBeGreaterThan(fixes[1]?.gain ?? 0);
    expect(fixes[1]?.together).toBeUndefined();
  });

  it("counts the SEO points of an SEO access gate in its gain", () => {
    const content = fakeCheck("content.depth", "geo", "high", true, "ok");
    const search = fakeCheck("crawlers.search", "seo", "high", false, "blocked", "Allow Googlebot.");
    const title = fakeCheck("meta.title", "seo", "high", true, "ok");
    const [fix] = rankFixes([content, search, title]);
    // GEO goes from 0 to 100 and SEO from 50 to 100: the overall score goes from 25 to 100.
    expect(fix).toMatchObject({ id: "crawlers.search", gain: 75 });
  });

  it("puts the rendering gate before content.depth, and repairs both together", () => {
    const rendering = fakeCheck("content.rendering", "geo", "high", 0, "empty app root", "Render on the server.");
    const depth = fakeCheck("content.depth", "geo", "low", 0.1, "9 words", "Add content.");
    const title = fakeCheck("meta.title", "seo", "high", true, "ok");
    const fixes = rankFixes([rendering, depth, title]);
    expect(fixes[0]).toMatchObject({ id: "content.rendering", together: ["content.depth"] });
    expect(fixes[0]?.gain).toBeGreaterThan(0);
    expect(fixes[1]).toMatchObject({ id: "content.depth", gain: 0 });
  });

  it("puts an access gate before a content check with the same gain", () => {
    const sections = fakeCheck("content.sections", "geo", "low", 0, "no H2", "Add H2.");
    const depth = fakeCheck("content.depth", "geo", "low", 1, "ok");
    const snippet = fakeCheck("page.snippet", "geo", "high", 0.5, "max-snippet", "Increase it.");
    const fixes = rankFixes([sections, snippet, depth]);
    expect(fixes[0]?.id).toBe("page.snippet");
    expect(fixes[0]!.gain).toBeGreaterThanOrEqual(fixes[1]!.gain);
  });

  it("puts fixes that recover no points in a separate section, and marks a low-confidence GEO score", () => {
    const thin = res(html("<h1>Hi</h1><p>Short page.</p>", "<title>A short page for the test</title>"), { url: `${site}/` });
    const r = buildReport(thin, side);
    expect(r.geoBasis.length).toBeLessThan(2);
    const md = renderMarkdown(r);
    expect(md.split("\n")[0]).toContain("(low confidence)");
    const [prioritized, rest] = md.split("## Also worth fixing");
    for (const f of r.fixes.filter((x) => x.gain <= 0 && !UNSCORED.has(x.id))) {
      expect(rest).toContain(f.message);
      expect(prioritized).not.toContain(f.message);
    }
  });

  it("names the page type and the reason in the page facts", () => {
    const r = buildReport(res(fixture("docs-page.html"), { url: `${site}/docs/start` }), side);
    expect(r.page.pageType).toBe("docs");
    expect(r.page.pageTypeReason).toContain("/docs");
  });

  it("gives a partial report without a score when the server sends a bot challenge in place of the page", () => {
    const challenge = res(
      '<!doctype html><html><head><title>Just a moment...</title></head><body><p>Checking the connection.</p><script>window._cf_chl_opt={};</script></body></html>',
      { url: `${site}/post` },
    );
    const r = buildReport(challenge, side);
    expect(r.score).toBeNull();
    expect(r.pageError?.code).toBe("INTERSTITIAL");
    expect(r.fixes[0]).toMatchObject({ id: "page.reachable" });
    expect(r.fixes[0]?.message).toContain("bot challenge");
    expect(r.checks.some((c) => c.id.startsWith("meta."))).toBe(false);
  });

  it("gives no score to an internal search result page with noindex", () => {
    const search = res(
      html("<h1>Search results</h1><p>12 results for passport.</p>", '<title>Search - Example</title><meta name="robots" content="noindex">'),
      { url: `${site}/search?q=passport` },
    );
    const r = buildReport(search, side);
    expect(r.score).toBeNull();
    expect(r.pageError?.code).toBe("INTERNAL_SEARCH");
    expect(renderMarkdown(r)).toContain("internal search result page");
  });

  it("gives low confidence when only low-impact content checks apply, also with three of them", () => {
    const layout = [
      fakeCheck("content.depth", "geo", "low", true, "720 words"),
      fakeCheck("content.sections", "geo", "low", true, "6 H2"),
      fakeCheck("content.structure", "geo", "low", true, "1 list"),
    ];
    expect(geoConfidence(layout)).toBe("low");
    const withEvidence = [...layout, fakeCheck("content.citations", "geo", "medium", false, "no sources", "Cite sources.")];
    expect(geoConfidence(withEvidence)).toBe("normal");
  });

  it("marks the GEO score of a docs page as low confidence, and of an article with evidence checks as normal", () => {
    const docs = buildReport(res(fixture("docs-page.html"), { url: `${site}/docs/start` }), side);
    expect(docs.geoConfidence).toBe("low");
    const md = renderMarkdown(docs);
    expect(md.split("\n")[0]).toContain("(low confidence)");
    expect(md).toContain("checks only access and the layout of the page");
    const article = buildReport(res(fixture("article.html"), { url: `${site}/blog/post` }), side);
    expect(article.geoConfidence).toBe("normal");
    expect(renderMarkdown(article).split("\n")[0]).not.toContain("low confidence");
  });

  it("attaches ready-to-paste patches to the fixes, with placeholders for unknown values", () => {
    const r = buildReport(res(fixture("bad.html"), { url: `${site}/products` }), side);
    const withPatch = r.fixes.filter((f) => f.patch);
    expect(withPatch.length).toBeGreaterThan(0);
    for (const f of withPatch) {
      expect(f.patch?.content.length).toBeGreaterThan(0);
      for (const p of f.patch?.placeholders ?? []) expect(f.patch?.content).toContain(p);
    }
    // robots.txt is missing (404): the sitemap fix is a complete minimal robots.txt.
    const sitemap = r.fixes.find((f) => f.id === "crawlers.sitemap");
    expect(sitemap?.patch).toMatchObject({ kind: "robots.txt" });
    expect(sitemap?.patch?.content).toContain("User-agent: *");
    // A JSON-LD patch is valid JSON inside its script element.
    const jsonld = withPatch.find((f) => f.patch?.kind === "json-ld" && f.patch.content.startsWith("<script"));
    if (jsonld?.patch) {
      const inner = jsonld.patch.content.replace(/^<script[^>]*>/i, "").replace(/<\/script>\s*$/i, "");
      expect(() => JSON.parse(inner)).not.toThrow();
    }
  });

  it("shows each patch as a code block under its fix in the Markdown report", () => {
    const r = buildReport(res(fixture("bad.html"), { url: `${site}/products` }), side);
    const md = renderMarkdown(r);
    expect(md).toMatch(/\n {3}```(text|html)\n/);
    expect(md).toContain("Replace the");
  });

  it("ends a patch code block without an empty line", () => {
    const lines = patchLines({ kind: "robots.txt", apply: "Add this.", content: "User-agent: *\nAllow: /\n\n", placeholders: [] });
    const fence = lines.lastIndexOf("   ```");
    expect(lines[fence - 1]).toBe("   Allow: /");
  });

  it("makes a code fence longer than any run of backticks in the patch", () => {
    const lines = patchLines({ kind: "html-head", apply: "Add this.", content: "<title>a ```` b</title>", placeholders: [] });
    expect(lines.some((l) => l.trim() === "`````html")).toBe(true);
  });

  it("lists the unscored checks in a separate Markdown section", () => {
    const r = buildReport(res(fixture("bad.html"), { url: `${site}/products` }), side);
    const md = renderMarkdown(r);
    const [scored, reported] = md.split("## Reported, not scored");
    expect(reported).toContain("llms.txt");
    expect(scored).not.toMatch(/\[GEO\]\*\* .*llms\.txt/);
  });

  it("gives unscored checks a gain of 0", () => {
    const r = buildReport(res(fixture("bad.html"), { url: `${site}/products` }), side);
    const llms = r.fixes.find((f) => f.id === "llms.present");
    expect(llms?.gain).toBe(0);
  });

  it("lists the GEO basis and flags low confidence when fewer than 2 content checks apply", () => {
    const thin = res(html("<h1>Hi</h1><p>Short page.</p>", "<title>A short page for the test</title>"), { url: `${site}/` });
    const r = buildReport(thin, side);
    expect(r.geoBasis.length).toBeLessThan(2);
    expect(renderMarkdown(r)).toContain("Low confidence");
  });

  it("does not let the firewall probe change the score", () => {
    expect(ACCESS_GATES.has("crawlers.firewall")).toBe(false);
    expect(UNSCORED.has("crawlers.firewall")).toBe(true);
    const depth = fakeCheck("content.depth", "geo", "low", 1, "ok");
    const blocked = [depth, fakeCheck("crawlers.firewall", "geo", "high", 0, "blocked", "Allow.")];
    expect(geoSubScore(blocked)).toBe(geoSubScore([depth]));
  });

  it("treats blocked search crawlers as an access gate", () => {
    expect(ACCESS_GATES.has("crawlers.search")).toBe(true);
    const checks = [fakeCheck("content.depth", "geo", "low", 1, "ok"), fakeCheck("crawlers.search", "seo", "high", 0, "blocked", "Allow.")];
    expect(geoSubScore(checks)).toBe(0);
  });

  it("fetches the page again with a browser user agent after a 403", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(input instanceof Request ? input.url : String(input));
      const ua = String(new Headers(init?.headers).get("user-agent") ?? "");
      if (u.pathname === "/") {
        seen.push(ua);
        return ua.includes("Chrome/")
          ? new Response(fixture("good.html"), { headers: { "content-type": "text/html" } })
          : new Response("Forbidden", { status: 403, headers: { "content-type": "text/html" } });
      }
      return new Response("Not found", { status: 404 });
    });
    const r = await geoScore(`${site}/`);
    expect(r.pageError).toBeNull();
    expect(r.fetchedAs).toBe("browser");
    expect(seen.some((ua) => ua.includes("Chrome/"))).toBe(true);
    expect(renderMarkdown(r)).toContain("browser user agent");
  });

  it("reports the refused tool status in the firewall probe baseline after browser retry", async () => {
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(input instanceof Request ? input.url : String(input));
      const ua = String(new Headers(init?.headers).get("user-agent") ?? "");
      if (u.pathname === "/") {
        if (ua.includes("Chrome/")) return new Response(fixture("good.html"), { headers: { "content-type": "text/html" } });
        if (ua.includes("OAI-SearchBot")) return new Response("Blocked", { status: 403, headers: { "content-type": "text/html" } });
        if (ua.includes("eo-audit-mcp")) return new Response("Forbidden", { status: 403, headers: { "content-type": "text/html" } });
        return new Response(fixture("good.html"), { headers: { "content-type": "text/html" } });
      }
      return new Response("Not found", { status: 404 });
    });
    const r = await geoScore(`${site}/`, {}, { controls: true });
    expect(r.fetchedAs).toBe("browser");
    expect(r.page.firewallBlocked).toEqual(["OAI-SearchBot"]);
    expect(r.page.firewall.find((b) => b.token === "Claude-SearchBot")?.outcome).toBe("ok");
  });
});
