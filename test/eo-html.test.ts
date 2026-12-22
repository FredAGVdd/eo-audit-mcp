import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { EoAudit } from "../src/crawl/eo-audit.js";
import { MAX_TABLE_ROWS } from "../src/report/crawl-html.js";
import { eoReportCsp, eoReportFileName, renderEoAuditHtml } from "../src/report/eo-html.js";
import type { ReportModel } from "../src/report/model.js";
import type { GeoScoreSiteReport } from "../src/tools/geo-score-site.js";
import { fixtureReport, record } from "./crawl-fixture.js";

const siteModel = (): ReportModel =>
  JSON.parse(readFileSync(new URL("./fixtures/report-model-site.json", import.meta.url), "utf8")) as ReportModel;

/** A small GEO site audit. The renderer reads only these fields of it. */
function siteReport(): GeoScoreSiteReport {
  return {
    site: { origin: "https://example.com", startUrl: "https://example.com/", pagesAudited: 4, pagesFailed: 1, source: "crawl", sitemaps: [], truncated: false, notes: [] },
    averages: { geo: 64, seo: 80, overall: 72, lowConfidencePages: 0, grades: { A: 0, B: 1, C: 2, D: 0, F: 0 } },
    whatIf: { overall: 81, geo: 77, seo: 85, grade: "B", pages: 3, note: "An estimate." },
  } as unknown as GeoScoreSiteReport;
}

function seoOnly(): EoAudit {
  return { crawl: fixtureReport(), seoOnly: true, geo: null, geoError: null };
}

function combined(): EoAudit {
  return { crawl: fixtureReport(), seoOnly: false, geo: { site: siteReport(), model: siteModel() }, geoError: null };
}

function scripts(doc: string): string[] {
  return [...doc.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((m) => m[1]!);
}

function cspOf(doc: string): string {
  return /Content-Security-Policy" content="([^"]+)"/.exec(doc)![1]!;
}

describe("renderEoAuditHtml: SEO and GEO", () => {
  const html = renderEoAuditHtml(combined());

  it("has the top-level sections Overview, SEO, GEO and About in the navigation", () => {
    for (const id of ["summary", "seo", "geo", "about"]) {
      expect(html).toContain(`<section id="${id}"`);
      expect(html).toContain(`href="#${id}"`);
    }
    expect(html).toContain(">Overview</a>");
    expect(html.indexOf('<section id="seo"')).toBeLessThan(html.indexOf('<section id="geo"'));
  });

  it("puts the crawl in the SEO section and the site report in the GEO section", () => {
    const seo = html.slice(html.indexOf('<section id="seo"'), html.indexOf('<section id="geo"'));
    const geo = html.slice(html.indexOf('<section id="geo"'), html.indexOf('<section id="about"'));
    expect(seo).toContain('<section id="seo-issues"');
    expect(seo).toContain('<table id="urls">');
    for (const id of ["overview", "fixes", "pages", "crawlers"]) expect(geo).toContain(`<section id="${id}"`);
    expect(geo).toContain('id="whatif"');
    expect(geo).not.toContain('<table id="urls">');
  });

  it("shows the crawl health and the GEO site score in the overview, with top lists", () => {
    const summary = html.slice(html.indexOf('<section id="summary"'), html.indexOf('<section id="seo"'));
    expect(summary).toContain("EO audit of example.com");
    expect(summary).toContain('aria-label="Crawl health 72 of 100');
    expect(summary).toContain('aria-label="GEO score 64 of 100');
    expect(summary).toContain("About 77 with the suggested patches");
    expect(summary).toContain("Top SEO issues");
    expect(summary).toContain('href="#issue-response-4xx"');
    expect(summary).toContain("Top GEO fixes");
    expect(summary).toMatch(/href="#fix-[^"]+"/);
  });

  it("names the title and the file after the EO audit", () => {
    expect(html).toContain("<title>example.com · crawl health 72/100 · GEO 64/100 · EO audit</title>");
    expect(eoReportFileName({ crawl: { siteHost: "Example.com" } })).toBe("example.com-eo-audit.html");
    expect(eoReportFileName({ crawl: { siteHost: "../../x/y" } })).toBe("x-y-eo-audit.html");
  });

  it("has one CSP whose script hashes match the three inline scripts", () => {
    const csp = cspOf(html);
    expect(csp).toBe(eoReportCsp());
    const found = scripts(html);
    expect(found).toHaveLength(3);
    for (const s of found) expect(csp).toContain(`'sha256-${createHash("sha256").update(s, "utf8").digest("base64")}'`);
    expect(csp).toContain("default-src 'none'");
    expect(html.match(/http-equiv="Content-Security-Policy"/g)).toHaveLength(1);
  });

  it("uses each element id one time only", () => {
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!);
    const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
    expect(dup).toEqual([]);
  });

  it("has a data block that the GEO client script can read", () => {
    const m = /<script type="application\/json" id="data">([\s\S]*?)<\/script>/.exec(html);
    const data = JSON.parse(m![1]!) as { fixes: Record<string, unknown> };
    expect(Object.keys(data.fixes).length).toBeGreaterThan(0);
  });
});

describe("renderEoAuditHtml: SEO only", () => {
  const html = renderEoAuditHtml(seoOnly());

  it("leaves out the GEO section and says so in the title", () => {
    expect(html).not.toContain('<section id="geo"');
    expect(html).not.toContain('href="#geo"');
    expect(html).toContain("EO audit — SEO only</title>");
    expect(html).toContain("This run is SEO only.");
    expect(html).not.toContain('id="expand-btn"');
  });

  it("shows the reason when the GEO checks could not run", () => {
    const out = renderEoAuditHtml({ ...seoOnly(), seoOnly: false, geoError: "The GEO checks failed: timeout" });
    expect(out).toContain("The GEO checks failed: timeout");
    expect(out).not.toContain('<section id="geo"');
  });

  it("escapes hostile titles, URLs and issue text", () => {
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<b>x</b>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&quot;quoted&quot; &amp;");
    expect(html).toContain("Title too long &lt;b&gt;x&lt;/b&gt;");
    expect(html).toContain("x=&quot;&gt;&lt;script&gt;alert(3)");
  });

  it("links only http and https URLs", () => {
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain("javascript:alert(4)");
    expect(html).toContain('href="https://example.com/about" target="_blank" rel="noopener noreferrer nofollow"');
  });

  it("escapes the host name in the title and the header", () => {
    const audit = seoOnly();
    audit.crawl.siteHost = "<i>host</i>";
    const out = renderEoAuditHtml(audit);
    expect(out).not.toContain("<i>host</i>");
    expect(out).toContain("&lt;i&gt;host&lt;/i&gt;");
  });

  it("has a CSP whose script hashes match the inline scripts", () => {
    const csp = cspOf(html);
    for (const s of scripts(html)) expect(csp).toContain(`'sha256-${createHash("sha256").update(s, "utf8").digest("base64")}'`);
  });

  it("loads nothing from the network", () => {
    expect(html).not.toMatch(/<(link|img|iframe)\b/i);
    expect(html).not.toMatch(/<(script|style)\s[^>]*src=/i);
  });

  it("renders the crawl health, the issue tree and the URL table", () => {
    expect(html).toContain('aria-label="Crawl health 72 of 100');
    expect(html).toContain("URLs crawled");
    expect(html).toContain("4xx Client error: 1");
    expect(html).toContain('<span class="name">Response codes</span>');
    expect(html).toContain('data-sev="error"');
    expect(html).toContain("and 204 more");
    expect(html).toContain('<table id="urls">');
    expect((html.match(/<tr data-q=/g) ?? []).length).toBe(6);
    for (const k of ["url", "status", "title", "words", "depth", "in", "ms"]) expect(html).toContain(`data-k="${k}"`);
    expect(html).toContain('id="q"');
  });

  it("shows a URL that robots.txt blocks as blocked, not as no response", () => {
    const audit = seoOnly();
    audit.crawl.records = [record({ url: "https://example.com/private/x", status: null, blockedByRobots: true, indexable: false })];
    const out = renderEoAuditHtml(audit);
    expect(out).toContain("Blocked by robots.txt: 1");
    expect(out).toContain('data-g="blocked"');
    expect(out).not.toContain("No response:");
  });

  it("shows a message when there are no issues", () => {
    const audit = seoOnly();
    audit.crawl.issues = [];
    expect(renderEoAuditHtml(audit)).toContain("No issues found.");
  });

  it("caps the table rows and says so", () => {
    const audit = seoOnly();
    audit.crawl.records = Array.from({ length: MAX_TABLE_ROWS + 3 }, (_, i) => record({ url: `https://example.com/p${i}` }));
    const out = renderEoAuditHtml(audit);
    expect((out.match(/<tr data-q=/g) ?? []).length).toBe(MAX_TABLE_ROWS);
    expect(out).toContain(`first ${MAX_TABLE_ROWS.toLocaleString("en-US")} of ${(MAX_TABLE_ROWS + 3).toLocaleString("en-US")}`);
  });
});
