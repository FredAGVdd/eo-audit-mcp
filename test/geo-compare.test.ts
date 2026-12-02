/**
 * The comparison (geo_compare). The unit tests use reports from checks. The other tests use stub sites.
 * The tests examine the gaps, the leads, the access comparison, the errors, the input validation,
 * the concurrency, the output schema and the Markdown report.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CheckId } from "../src/checks.js";
import { PROBE_USER_AGENTS } from "../src/crawlers/firewall.js";
import { AuditError } from "../src/http.js";
import type { Patch } from "../src/patches/types.js";
import { geoCompareOutput } from "../src/schemas.js";
import { accessOf, geoConfidence, geoSubScore, grade, overallOf, rankFixes, seoSubScore } from "../src/scoring.js";
import { createServer } from "../src/server.js";
import { COMPARE_CONCURRENCY, compareReports, compareTargets, geoCompare, renderCompareMarkdown, type CompareOutcome } from "../src/tools/geo-compare.js";
import type { GeoScoreReport } from "../src/tools/geo-score.js";
import { check, type Check } from "../src/types.js";
import { auditError, fixture, html, stubFetch } from "./helpers.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const pass = (id: CheckId) => check(id, true, `${id} passes.`);
const fail = (id: CheckId, score: number | false = false) => check(id, score, `${id} fails here.`, `Repair ${id}.`);

interface FakeOptions {
  pageType?: NonNullable<GeoScoreReport["page"]["pageType"]>;
  answerBotsBlocked?: string[];
  pageError?: NonNullable<GeoScoreReport["pageError"]>;
  patches?: Partial<Record<string, Patch>>;
}

/** A report with the same scores and fixes as geo_score gives for these checks. */
function fakeReport(url: string, checks: Check[], o: FakeOptions = {}): GeoScoreReport {
  const access = accessOf(checks);
  const score = overallOf(checks);
  const partial = o.pageError !== undefined;
  const fixes = rankFixes(checks).map((f) => {
    const patch = o.patches?.[f.id];
    return patch ? { ...f, patch } : f;
  });
  return {
    url,
    finalUrl: url,
    score: partial ? null : score,
    grade: partial ? null : grade(score),
    breakdown: partial ? null : { geo: geoSubScore(checks, access), seo: seoSubScore(checks) },
    access,
    geoBasis: [],
    geoConfidence: partial ? null : geoConfidence(checks),
    fetchedAs: "default",
    note: "",
    summary: { passed: 0, failed: 0, checks: checks.length },
    fixes,
    page: {
      title: null,
      wordCount: 0,
      schemaTypes: [],
      llmsTxt: false,
      answerBotsBlocked: o.answerBotsBlocked ?? [],
      firewallBlocked: [],
      firewall: [],
      meta: null,
      botsBlocked: null,
      clientRendered: false,
      pageType: partial ? null : (o.pageType ?? "article"),
      pageTypeReason: null,
    },
    pageError: o.pageError ?? null,
    llmsLinks: null,
    checks,
  };
}

const ME = "https://me.example/guide";
const A = "https://a.example/guide";
const B = "https://b.example/guide";
const C = "https://c.example/guide";
const of = (url: string, report: GeoScoreReport): CompareOutcome => ({ url, report });

const PATCH: Patch = { kind: "json-ld", apply: "Put this in the head.", content: '<script type="application/ld+json">{}</script>', placeholders: [] };

describe("compareReports: gaps", () => {
  const mine = fakeReport(
    ME,
    [fail("content.citations"), fail("content.statistics"), fail("content.depth", 0.5), pass("page.h1"), pass("crawlers.answer"), fail("schema.article.props")],
    { patches: { "schema.article.props": PATCH } },
  );
  const a = fakeReport(A, [pass("content.citations"), fail("content.statistics"), pass("content.depth"), pass("page.h1"), pass("crawlers.answer")]);
  const b = fakeReport(B, [pass("content.citations"), pass("content.statistics", ), fail("content.depth", 0.9), pass("schema.article.props"), pass("crawlers.answer")]);
  const r = compareReports(mine, [of(A, a), of(B, b)]);

  it("lists the checks that fail on your page and pass on at least one competitor", () => {
    expect(r.gaps.map((g) => g.id).sort()).toEqual(["content.citations", "content.depth", "content.statistics", "schema.article.props"]);
    const citations = r.gaps.find((g) => g.id === "content.citations");
    expect(citations?.competitorsPassing).toEqual([A, B]);
    expect(r.gaps.find((g) => g.id === "content.statistics")?.competitorsPassing).toEqual([B]);
  });

  it("uses your message, fix, score and gain, not the values of the competitor", () => {
    const depth = r.gaps.find((g) => g.id === "content.depth");
    const fix = mine.fixes.find((f) => f.id === "content.depth");
    expect(depth).toMatchObject({ yourScore: 0.5, message: "content.depth fails here.", fix: "Repair content.depth.", gain: fix?.gain, category: "geo", impact: "low" });
  });

  it("sorts the gaps by gain, then by the number of competitors that pass", () => {
    for (let i = 1; i < r.gaps.length; i++) {
      const prev = r.gaps[i - 1]!;
      const cur = r.gaps[i]!;
      expect(prev.gain).toBeGreaterThanOrEqual(cur.gain);
      if (prev.gain === cur.gain) expect(prev.competitorsPassing.length).toBeGreaterThanOrEqual(cur.competitorsPassing.length);
    }
    // citations and statistics have the same gain; two competitors pass citations, one passes statistics.
    const ids = r.gaps.map((g) => g.id);
    expect(ids.indexOf("content.citations")).toBeLessThan(ids.indexOf("content.statistics"));
  });

  it("keeps the patch of your page on the gap", () => {
    expect(r.gaps.find((g) => g.id === "schema.article.props")?.patch).toEqual(PATCH);
    expect(r.gaps.find((g) => g.id === "content.citations")).not.toHaveProperty("patch");
  });

  it("does not count a partial pass or a missing check as a pass", () => {
    const me = fakeReport(ME, [fail("content.quotations"), fail("content.freshness")]);
    const other = fakeReport(A, [fail("content.quotations", 0.9)]);
    expect(compareReports(me, [of(A, other)]).gaps).toEqual([]);
  });
});

describe("compareReports: leads", () => {
  it("lists the checks that pass on your page and fail on every competitor that has the check", () => {
    const mine = fakeReport(ME, [pass("page.h1"), pass("content.depth"), pass("content.citations"), pass("crawlers.answer"), pass("meta.title")]);
    const a = fakeReport(A, [fail("page.h1"), fail("content.depth"), pass("content.citations"), fail("crawlers.answer"), pass("meta.title")]);
    const b = fakeReport(B, [pass("content.depth"), fail("content.citations", 0.5), fail("crawlers.answer")]);
    const r = compareReports(mine, [of(A, a), of(B, b)]);
    // page.h1: B has no such check. content.depth and content.citations pass on one competitor.
    expect(r.leads).toEqual([
      { id: "crawlers.answer", category: "geo", impact: "high", competitorsFailing: [A, B] },
      { id: "page.h1", category: "seo", impact: "medium", competitorsFailing: [A] },
    ]);
  });
});

describe("compareReports: errors and partial reports", () => {
  const mine = fakeReport(ME, [fail("content.citations"), pass("page.h1")]);
  const partial = fakeReport(B, [pass("crawlers.answer")], {
    pageError: { code: "HTTP_ERROR", message: "HTTP 500", status: 500 },
    answerBotsBlocked: ["PerplexityBot"],
  });
  const r = compareReports(mine, [
    of(A, fakeReport(A, [pass("content.citations"), fail("page.h1")])),
    of(B, partial),
    { url: C, error: { code: "NETWORK_ERROR", message: "Could not reach c.example.", partial: false } },
  ]);

  it("gives a row with a partial error to a competitor with a partial report", () => {
    expect(r.pages[2]).toMatchObject({ url: B, role: "competitor", score: null, geo: null, error: { code: "HTTP_ERROR", status: 500, partial: true } });
    expect(r.pages[2]?.access).toEqual({ credit: 1, blockers: [] });
    expect(r.access.pages[2]?.answerBotsBlocked).toEqual(["PerplexityBot"]);
  });

  it("gives a row with an error to a competitor whose audit did not run", () => {
    expect(r.pages[3]).toMatchObject({ url: C, finalUrl: null, score: null, access: null, error: { code: "NETWORK_ERROR", partial: false } });
    expect(r.access.pages[3]).toEqual({ url: C, role: "competitor", answerBotsBlocked: null, firewallBlocked: null });
  });

  it("uses only the competitors with a score for gaps and leads, and says so in the note", () => {
    expect(r.gaps.map((g) => [g.id, g.competitorsPassing])).toEqual([["content.citations", [A]]]);
    expect(r.leads.map((l) => [l.id, l.competitorsFailing])).toEqual([["page.h1", [A]]]);
    expect(r.note).toContain("2 competitor pages have no score, so the gaps and leads do not include them.");
  });

  it("puts your page first", () => {
    expect(r.pages.map((p) => p.role)).toEqual(["page", "competitor", "competitor", "competitor"]);
    expect(r.pages[0]?.url).toBe(ME);
  });

  it("gives no gaps and no leads when your page has no score", () => {
    const me = fakeReport(ME, [fail("crawlers.answer")], { pageError: { code: "HTTP_ERROR", message: "HTTP 404", status: 404 } });
    const res = compareReports(me, [of(A, fakeReport(A, [pass("crawlers.answer")]))]);
    expect(res.gaps).toEqual([]);
    expect(res.leads).toEqual([]);
    expect(res.summary).toBe("Your page has no score (HTTP_ERROR 404), so the tool cannot compare the checks. Repair your page first, then compare again.");
  });
});

describe("compareReports: access, summary and note", () => {
  it("names the answer crawlers that only your page blocks, and the crawlers that only a competitor blocks", () => {
    const mine = fakeReport(ME, [pass("page.h1")], { answerBotsBlocked: ["PerplexityBot", "OAI-SearchBot"] });
    const a = fakeReport(A, [pass("page.h1")], { answerBotsBlocked: ["OAI-SearchBot", "Claude-SearchBot"] });
    const b = fakeReport(B, [pass("page.h1")], { answerBotsBlocked: ["OAI-SearchBot"] });
    const r = compareReports(mine, [of(A, a), of(B, b)]);
    expect(r.access.blockedOnlyOnYourPage).toEqual(["PerplexityBot"]);
    expect(r.access.blockedOnlyOnCompetitors).toEqual(["Claude-SearchBot"]);
    expect(renderCompareMarkdown(r)).toContain("> **Crawler access:** robots.txt blocks PerplexityBot on your page, but at least one competitor lets it in.");
  });

  it("writes the summary from a fixed template", () => {
    const mine = fakeReport(ME, [fail("content.citations"), fail("content.statistics"), fail("content.depth"), pass("page.h1")]);
    const a = fakeReport(A, [pass("content.citations"), pass("content.statistics"), pass("content.depth"), pass("page.h1")]);
    const b = fakeReport(B, [pass("content.citations"), fail("content.statistics"), fail("content.depth"), pass("page.h1")]);
    const r = compareReports(mine, [of(A, a), of(B, b)]);
    const [g1, g2] = r.gaps;
    expect(r.summary).toBe(
      `Your page scores GEO ${r.pages[0]?.geo}; the best competitor (a.example/guide) scores GEO 100. The largest gaps: ${g1?.id} (+${g1?.gain}), ${g2?.id} (+${g2?.gain}).`,
    );
  });

  it("says when no check fails on your page and passes on a competitor", () => {
    const r = compareReports(fakeReport(ME, [pass("page.h1")]), [of(A, fakeReport(A, [fail("page.h1")]))]);
    // Without content checks, the GEO score is the neutral value 50 (see MIN_GEO_WEIGHT).
    expect(r.summary).toBe("Your page scores GEO 50; the best competitor (a.example/guide) scores GEO 50. No check fails on your page and passes on a competitor.");
  });

  it("leaves the unscored checks (llms.*, the firewall probe) out of the gaps and the leads", () => {
    const me = fakeReport(ME, [fail("llms.present"), pass("crawlers.firewall"), pass("page.h1")]);
    const other = fakeReport(A, [pass("llms.present"), fail("crawlers.firewall"), pass("page.h1")]);
    const r = compareReports(me, [of(A, other)]);
    expect(r.gaps.map((g) => g.id)).not.toContain("llms.present");
    expect(r.leads.map((l) => l.id)).not.toContain("crawlers.firewall");
  });

  it("warns in the note when the page types differ", () => {
    const r = compareReports(fakeReport(ME, [pass("page.h1")], { pageType: "docs" }), [
      of(A, fakeReport(A, [pass("page.h1")], { pageType: "article" })),
      of(B, fakeReport(B, [pass("page.h1")], { pageType: "docs" })),
    ]);
    expect(r.note).toContain("Your page has the type docs, and a.example/guide has the type article: some checks apply to only one of them.");
    expect(r.note).not.toContain("b.example");
    expect(r.note).toContain("It does not measure which page the answer engines cite.");
  });
});

describe("renderCompareMarkdown", () => {
  const mine = fakeReport(ME, [fail("content.citations"), fail("schema.article.props"), pass("page.h1")], {
    patches: { "schema.article.props": PATCH },
    answerBotsBlocked: ["PerplexityBot"],
  });
  const a = fakeReport(A, [pass("content.citations"), pass("schema.article.props"), fail("page.h1")]);
  const r = compareReports(mine, [of(A, a), { url: B, error: { code: "TIMEOUT", message: "Timeout.", partial: false } }]);
  const md = renderCompareMarkdown(r);

  it("has the heading, the summary and a side-by-side table", () => {
    const lines = md.split("\n");
    expect(lines[0]).toBe("# GEO comparison");
    expect(lines[2]).toBe(r.summary);
    expect(md).toContain("| Page | Type | GEO | SEO | Overall | Answer crawlers blocked |");
    const me = r.pages[0]!;
    expect(md).toContain(`| **You:** me.example/guide | article | ${me.geo} | ${me.seo} | ${me.score} (${me.grade}) | PerplexityBot |`);
    expect(md).toContain("| a.example/guide | article | 100 |");
    expect(md).toContain("| b.example/guide | - | - | - | not scored (TIMEOUT) | - |");
  });

  it("lists the gaps with your fix and patch, and the leads", () => {
    expect(md).toContain("## Where competitors are ahead");
    expect(md).toMatch(/1\. \*\*\[GEO · \+\d+ points\]\*\* `[a-z.]+` passes on a\.example\/guide\. Your page: /);
    expect(md).toContain("   → Repair schema.article.props.");
    expect(md).toContain("   ```html");
    expect(md).toContain("## Where you are ahead");
    expect(md).toContain("- **[SEO · medium]** `page.h1` passes on your page and fails on a.example/guide.");
    expect(md.trimEnd().endsWith(`_${r.note}_`)).toBe(true);
  });

  it("leaves out the sections that are empty", () => {
    const same = compareReports(fakeReport(ME, [pass("page.h1")]), [of(A, fakeReport(A, [pass("page.h1")]))]);
    const text = renderCompareMarkdown(same);
    expect(text).not.toContain("## Where competitors are ahead");
    expect(text).not.toContain("## Where you are ahead");
    expect(text).not.toContain("Crawler access");
  });
});

describe("compareTargets", () => {
  it("normalizes the URLs", () => {
    expect(compareTargets("me.example/guide", ["a.example", "http://b.example/x"])).toEqual({
      page: "https://me.example/guide",
      competitors: ["https://a.example/", "http://b.example/x"],
    });
  });

  it.each([
    [[], "Give 1 to 3 competitor URLs in competitors. The request has 0."],
    [[A, B, C, "https://d.example/"], "Give 1 to 3 competitor URLs in competitors. The request has 4."],
    [[`${ME}/`], "is the same page as url"],
    [[`${ME}#top`], "is the same page as url"],
    [[A, `${A}#x`], "is in competitors more than one time"],
    [["ftp://a.example/file"], "Competitor URL: Only http(s) URLs work."],
    [[""], "Competitor URL: URL is empty."],
  ])("rejects the competitors %j with INVALID_URL", (competitors, message) => {
    let err: unknown;
    try {
      compareTargets(ME, competitors);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AuditError);
    expect((err as AuditError).code).toBe("INVALID_URL");
    expect((err as AuditError).message).toContain(message);
  });
});

const BOT_UAS = new Set(PROBE_USER_AGENTS.map((b) => b.userAgent));

/** Stub sites for the hosts me.example, a.example, b.example and c.example. `page` gives the page response for a host. */
function stubSites(page: (host: string) => Response | Promise<Response>, delayMs = 0) {
  let inFlight = 0;
  let maxInFlight = 0;
  const requests: string[] = [];
  const text = (body: string, type = "text/plain") => new Response(body, { headers: { "content-type": type } });
  stubFetch(async (u, init) => {
    requests.push(u.href);
    if (u.pathname === "/robots.txt") return text("User-agent: *\nAllow: /\n");
    if (u.pathname === "/llms.txt" || u.pathname === "/llms-full.txt") return new Response("Not found", { status: 404 });
    const ua = String(new Headers(init?.headers).get("user-agent") ?? "");
    const counted = !BOT_UAS.has(ua);
    if (counted) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
    }
    try {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      return await page(u.hostname);
    } finally {
      if (counted) inFlight--;
    }
  });
  return { maxInFlight: () => maxInFlight, count: (href: string) => requests.filter((r) => r === href).length };
}

const GOOD = () => new Response(fixture("good.html"), { headers: { "content-type": "text/html; charset=utf-8" } });
const THIN = () => new Response(html("<h1>Guide</h1><p>Short text.</p>", "<title>Guide</title>"), { headers: { "content-type": "text/html" } });

describe("geoCompare against stub sites", () => {
  it("audits all pages with at most COMPARE_CONCURRENCY pages at the same time", async () => {
    const sites = stubSites((h) => (h === "me.example" ? THIN() : GOOD()), 20);
    const r = await geoCompare(ME, [A, B, C]);
    expect(COMPARE_CONCURRENCY).toBe(2);
    expect(sites.maxInFlight()).toBeLessThanOrEqual(COMPARE_CONCURRENCY);
    expect(sites.maxInFlight()).toBeGreaterThan(1);
    expect(r.pages.map((p) => p.url)).toEqual([ME, A, B, C]);
    expect(r.pages.every((p) => p.score !== null)).toBe(true);
    expect(r.gaps.length).toBeGreaterThan(0);
    expect(geoCompareOutput.safeParse(r).success).toBe(true);
  });

  it("gets the side files one time for each origin", async () => {
    const sites = stubSites(GOOD);
    await geoCompare(ME, ["https://me.example/other", A]);
    expect(sites.count("https://me.example/robots.txt")).toBe(1);
    expect(sites.count("https://a.example/robots.txt")).toBe(1);
  });

  it("gives a row with an error to a failed competitor and continues", async () => {
    stubSites((h) => {
      if (h === "a.example") throw new TypeError("fetch failed");
      if (h === "b.example") return new Response("Server error", { status: 500, headers: { "content-type": "text/html" } });
      return GOOD();
    });
    const r = await geoCompare(ME, [A, B]);
    expect(r.pages[1]?.error).toMatchObject({ code: "NETWORK_ERROR", partial: false });
    expect(r.pages[2]?.error).toMatchObject({ code: "HTTP_ERROR", status: 500, partial: true });
    expect(r.gaps).toEqual([]);
    expect(geoCompareOutput.safeParse(r).success).toBe(true);
  });

  it("throws the error of your page when your page audit does not run", async () => {
    stubSites((h) => {
      if (h === "me.example") throw new TypeError("fetch failed");
      return GOOD();
    });
    const err = await auditError(geoCompare(ME, [A]));
    expect(err.code).toBe("NETWORK_ERROR");
  });
});

describe("geo_compare through the MCP server", () => {
  async function connect() {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(a);
    const client = new Client({ name: "compare-test", version: "0" });
    await client.connect(b);
    return client;
  }

  const errorOf = (r: Awaited<ReturnType<Client["callTool"]>>) => {
    expect(r.isError).toBe(true);
    const content = r.content as Array<{ text: string }>;
    return (JSON.parse(content[0]?.text ?? "{}") as { error: { code: string; message: string } }).error;
  };

  it("returns the Markdown report and structuredContent that the schema accepts", async () => {
    stubSites((h) => (h === "me.example" ? THIN() : GOOD()));
    const client = await connect();
    try {
      const r = await client.callTool({ name: "geo_compare", arguments: { url: ME, competitors: [A] } });
      expect(r.isError).toBeFalsy();
      expect(geoCompareOutput.safeParse(r.structuredContent).success).toBe(true);
      const text = (r.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(text.startsWith("# GEO comparison")).toBe(true);
      expect(text).toContain("## Where competitors are ahead");
    } finally {
      await client.close();
    }
  });

  it("returns INVALID_URL as a tool error for wrong competitors", async () => {
    const client = await connect();
    try {
      const none = errorOf(await client.callTool({ name: "geo_compare", arguments: { url: ME, competitors: [] } }));
      expect(none.code).toBe("INVALID_URL");
      const same = errorOf(await client.callTool({ name: "geo_compare", arguments: { url: ME, competitors: [ME] } }));
      expect(same.code).toBe("INVALID_URL");
      expect(same.message).toContain("same page as url");
    } finally {
      await client.close();
    }
  });

  it("returns the error of your page as a tool error", async () => {
    stubSites((h) => {
      if (h === "me.example") throw new TypeError("fetch failed");
      return GOOD();
    });
    const client = await connect();
    try {
      const e = errorOf(await client.callTool({ name: "geo_compare", arguments: { url: ME, competitors: [A] } }));
      expect(e.code).toBe("NETWORK_ERROR");
    } finally {
      await client.close();
    }
  });

  it("applies the network policy of the server", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer({ network: { blockPrivateNetworks: true } }).connect(a);
    const client = new Client({ name: "compare-test", version: "0" });
    await client.connect(b);
    try {
      const e = errorOf(await client.callTool({ name: "geo_compare", arguments: { url: "http://127.0.0.1:9/", competitors: [A] } }));
      expect(e.code).toBe("BLOCKED_ADDRESS");
    } finally {
      await client.close();
    }
  });
});
