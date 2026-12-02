import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildReport, type GeoScoreReport } from "../src/tools/geo-score.js";
import type { GeoScoreSiteReport } from "../src/tools/geo-score-site.js";
import { buildPageModel, buildSiteModel, patchFilename } from "../src/report/build.js";
import { CHECK_TITLES } from "../src/report/model.js";
import { CHECKS } from "../src/checks.js";
import { clearReports, getReport, MAX_STORED_REPORTS, REPORT_TTL_MS, storeReport } from "../src/report/store.js";
import { reportFileName, writeHtmlReport } from "../src/report/write.js";
import { runCheck } from "../src/cli/check.js";
import { fixture, res } from "./helpers.js";

const site = "https://example.com";
const missing = (p: string) => res("Not found", { url: `${site}${p}`, status: 404, contentType: "text/plain" });
const blockedSide = {
  llms: missing("/llms.txt"),
  llmsFull: missing("/llms-full.txt"),
  robots: res("User-agent: OAI-SearchBot\nDisallow: /", { url: `${site}/robots.txt`, contentType: "text/plain" }),
};

function pageReport(p = "/blog/geo-guide", file = "good.html"): GeoScoreReport {
  return buildReport(res(fixture(file), { url: `${site}${p}` }), blockedSide);
}

function siteReport(pages: GeoScoreReport[]): GeoScoreSiteReport {
  return {
    site: { origin: site, startUrl: `${site}/`, pagesAudited: pages.length, pagesFailed: 0, source: "sitemap", sitemaps: [], truncated: false, notes: ["A note."] },
    averages: { geo: 50, seo: 70, overall: 60, lowConfidencePages: 0, grades: { A: 0, B: 0, C: pages.length, D: 0, F: 0 } },
    siteFixes: [
      { id: "crawlers.answer", category: "geo", impact: "high", score: 0.8, message: "robots.txt blocks OAI-SearchBot.", fix: "Allow it.", gain: 9.4, patch: { kind: "robots.txt", apply: "Add these lines.", content: "User-agent: OAI-SearchBot\nAllow: /", placeholders: [] } },
      { id: "llms.present", category: "geo", impact: "low", score: 0, message: "No llms.txt.", fix: "Add one.", gain: 0 },
    ],
    recurringFixes: [
      { id: "content.citations", category: "geo", pages: 2, share: 1, averageGain: 4, message: "No sources.", fix: "Cite sources.", examples: pages.map((p) => p.url) },
    ],
    pages: pages.map((p) => ({ url: p.url, pageType: p.page.pageType, geo: p.breakdown?.geo ?? null, seo: p.breakdown?.seo ?? null, score: p.score, grade: p.grade, geoConfidence: p.geoConfidence, topFixes: [], error: null })),
    note: "",
  };
}

describe("report model", () => {
  it("has a human title for every check", () => {
    expect(Object.keys(CHECKS).filter((id) => !CHECK_TITLES[id])).toEqual([]);
  });

  it("makes a page model with gates, fixes and crawlers", () => {
    const m = buildPageModel(pageReport(), { generatedAt: new Date("2026-11-05T10:00:00Z") });
    expect(m.kind).toBe("page");
    expect(m.host).toBe("example.com");
    expect(m.generatedAt).toBe("2026-11-05T10:00:00.000Z");
    expect(m.gates.find((g) => g.id === "crawlers.answer")?.status).toBe("partial");
    expect(m.crawlers.find((c) => c.token === "OAI-SearchBot")?.robots).toBe("blocked");
    expect(m.crawlers.find((c) => c.token === "Googlebot")?.robots).toBe("allowed");
    expect(m.crawlers.find((c) => c.token === "Googlebot")?.firewall).toBe("not-tested");
    const fix = m.fixes.find((f) => f.id === "crawlers.answer");
    expect(fix?.title).toBe("Allow AI answer crawlers");
    expect(fix?.patch?.filename).toBe("robots.txt");
    expect(m.stats.potentialScore).toBeGreaterThan(0);
    expect((m.scores.overall ?? 0) + (m.stats.potentialScore ?? 0)).toBeLessThanOrEqual(100);
    expect(m.gates.find((g) => g.id === "crawlers.robots_reachable")?.status).toBe("pass");
    expect(m.gates.find((g) => g.id === "crawlers.content_signal")?.status).toBe("pass");
  });

  it("makes a site model with recurring fixes, pages and an unscored group", () => {
    const reports = [pageReport("/a"), pageReport("/b", "bad.html")];
    const m = buildSiteModel(siteReport(reports), new Map(reports.map((r, i) => [i, r])));
    expect(m.kind).toBe("site");
    expect(m.scores.grade).toBe("C");
    expect(m.fixes[0]?.id).toBe("crawlers.answer");
    const rec = m.fixes.find((f) => f.scope === "recurring");
    expect(rec?.pagesAffected).toBe(2);
    expect(rec?.examples?.length).toBe(2);
    expect(m.fixes.find((f) => f.id === "llms.present")?.unscored).toBe(true);
    expect(m.pages.map((p) => p.path)).toEqual(["/a", "/b"]);
    expect(m.pages[1]?.fixes.length).toBeGreaterThan(0);
    expect(m.notes).toContain("A note.");
  });

  it("names patch files by kind", () => {
    expect(patchFilename("schema.organization", "json-ld")).toBe("schema-organization.jsonld");
    expect(patchFilename("meta.description", "html-head")).toBe("meta-description-head.html");
    expect(patchFilename("llms.present", "llms.txt")).toBe("llms.txt");
  });
});

describe("report store", () => {
  it("keeps a report under a random URI and forgets it after the time limit", () => {
    clearReports();
    const uri = storeReport("<html></html>", "r.html", 1000);
    const id = uri.split("/").pop() ?? "";
    expect(uri).toMatch(/^eo-audit:\/\/report\/[0-9a-f-]{36}$/);
    expect(getReport(id, 2000)?.html).toBe("<html></html>");
    expect(getReport(id, 1000 + REPORT_TTL_MS + 1)).toBeUndefined();
  });

  it("keeps a maximum number of reports", () => {
    clearReports();
    const first = storeReport("1", "a", 0).split("/").pop() ?? "";
    for (let i = 0; i < MAX_STORED_REPORTS; i++) storeReport("x", "b", 0);
    expect(getReport(first, 0)).toBeUndefined();
  });
});

describe("report files", () => {
  it("makes a safe file name", () => {
    const m = buildPageModel(pageReport("/blog/../../etc/passwd?x=<script>"));
    expect(reportFileName(m)).toMatch(/^[a-z0-9.-]+\.html$/);
    expect(reportFileName(m)).not.toContain("..");
  });

  it("writes one file per report and numbers a repeated name", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "geo-report-"));
    const m = buildPageModel(pageReport());
    const used = new Set<string>();
    const a = await writeHtmlReport(dir, m, used);
    const b = await writeHtmlReport(dir, m, used);
    expect(a).not.toBe(b);
    expect(readFileSync(a, "utf8")).toMatch(/^<!doctype html/i);
  });

  it("keeps the audit result when the HTML report cannot be written", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "geo-report-bad-"));
    const blocker = path.join(dir, "file");
    writeFileSync(blocker, "not a directory");
    let out = "";
    let err = "";
    const code = await runCheck(["https://example.com/blog/geo-guide", "--html", path.join(blocker, "sub")], {
      stdout: async (t) => void (out += t),
      stderr: async (t) => void (err += t),
      audit: async () => pageReport(),
    });
    expect(code).toBe(0);
    expect(err).toContain("could not write the HTML report");
    expect(out.match(/example\.com\/blog\/geo-guide/g)?.length ?? 0).toBeGreaterThan(0);
  });

  it("writes an HTML report from the check command", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "geo-report-cli-"));
    let err = "";
    const code = await runCheck(["https://example.com/blog/geo-guide", "--html", dir], {
      stdout: async () => {},
      stderr: async (t) => void (err += t),
      audit: async () => pageReport(),
    });
    expect(code).toBe(0);
    expect(err).toMatch(/HTML report: .*example\.com-blog-geo-guide\.html/);
  });
});
