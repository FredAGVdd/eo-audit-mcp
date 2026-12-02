import { describe, expect, it } from "vitest";
import { crawlJson, csvField, ISSUE_COLUMNS, issuesCsv, URL_COLUMNS, urlsCsv } from "../src/crawl/export.js";
import { fixtureReport, record } from "./crawl-fixture.js";

describe("csvField", () => {
  it("quotes fields with a comma, a quote or a line break (RFC 4180)", () => {
    expect(csvField("a,b")).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField("line\nbreak")).toBe('"line\nbreak"');
    expect(csvField("plain")).toBe("plain");
  });

  it("writes empty values for null and undefined", () => {
    expect(csvField(null)).toBe("");
    expect(csvField(undefined)).toBe("");
  });

  it("puts a quote before a text that starts with a formula character", () => {
    for (const bad of ["=1+1", "+1", "-1+2", "@SUM(A1)", "\tcmd", "\rcmd"]) {
      expect(csvField(bad).replace(/^"/, "").startsWith("'")).toBe(true);
    }
    expect(csvField('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
  });

  it("does not change numbers", () => {
    expect(csvField(-5)).toBe("-5");
    expect(csvField(0)).toBe("0");
  });
});

describe("urlsCsv", () => {
  const report = fixtureReport();
  const lines = urlsCsv(report.records).split("\r\n");

  it("has the documented column set and one row for each URL", () => {
    expect(lines[0]).toBe(URL_COLUMNS.join(","));
    expect(URL_COLUMNS).toEqual(expect.arrayContaining(["url", "status", "indexable", "title", "wordCount", "depth", "inlinks", "responseMs", "canonical"]));
    expect(lines.length).toBe(report.records.length + 2);
    expect(lines.at(-1)).toBe("");
  });

  it("makes a title that looks like a formula safe", () => {
    const row = lines.find((l) => l.includes("HYPERLINK"));
    expect(row).toContain(`"'=HYPERLINK(""http://evil"")"`);
  });

  it("writes the error text when a URL has no status", () => {
    expect(urlsCsv([record({ status: null, error: "timeout" })])).toContain(",,timeout,");
  });
});

describe("issuesCsv", () => {
  const csv = issuesCsv(fixtureReport()).split("\r\n");

  it("has the issue columns", () => {
    expect(csv[0]).toBe(ISSUE_COLUMNS.join(","));
    expect(csv[0]).toBe("id,severity,area,title,url");
  });

  it("writes one row for each issue and URL, and one row for an issue without URLs", () => {
    expect(csv.filter((l) => l.startsWith("titles.missing,")).length).toBe(3);
    expect(csv).toContain("site.none,notice,Sitemaps,Site-wide note,");
  });

  it("quotes the URL when needed", () => {
    expect(csv.some((l) => l.includes('"https://example.com/a?x=""><script>'))).toBe(true);
  });
});

describe("crawlJson", () => {
  it("gives parseable JSON with the records and the issues", () => {
    const parsed = JSON.parse(crawlJson(fixtureReport())) as { records: unknown[]; issues: unknown[] };
    expect(parsed.records).toHaveLength(6);
    expect(parsed.issues).toHaveLength(5);
  });
});
