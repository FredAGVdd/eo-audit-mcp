/**
 * The file exports of a crawl. urls.csv has one row for each URL. issues.csv has one row for each issue
 * and affected URL. The JSON export has the whole crawl.
 */

import type { CrawlRecord } from "./types.js";
import type { CrawlReport } from "./run.js";

/** The columns of urls.csv, in order. */
export const URL_COLUMNS = [
  "url",
  "finalUrl",
  "status",
  "error",
  "indexable",
  "indexabilityReason",
  "depth",
  "inlinks",
  "uniqueInlinks",
  "contentType",
  "bytes",
  "responseMs",
  "redirectHops",
  "title",
  "titleLength",
  "description",
  "descriptionLength",
  "h1",
  "h1Count",
  "h2Count",
  "wordCount",
  "canonical",
  "canonicalStatus",
  "metaRobots",
  "lang",
  "inSitemap",
] as const;

/** The columns of issues.csv, in order. */
export const ISSUE_COLUMNS = ["id", "severity", "area", "title", "url"] as const;

/**
 * One CSV field (RFC 4180). A text can start with =, +, - or @ (or a tab or a carriage return). Then the
 * field gets a leading quote character. This stops a spreadsheet from running the text as a formula.
 * Numbers and booleans do not change.
 */
export function csvField(value: unknown): string {
  let s = value === null || value === undefined ? "" : String(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csv(header: readonly string[], rows: unknown[][]): string {
  const lines = [header.join(","), ...rows.map((row) => row.map(csvField).join(","))];
  return `${lines.join("\r\n")}\r\n`;
}

/** urls.csv: one row for each crawled URL. */
export function urlsCsv(records: readonly CrawlRecord[]): string {
  return csv(
    URL_COLUMNS,
    records.map((r) => [
      r.url,
      r.finalUrl,
      r.status,
      r.error,
      r.indexable ? "yes" : "no",
      r.indexabilityReason,
      r.depth,
      r.inlinks,
      r.uniqueInlinks,
      r.contentType,
      r.bytes,
      r.responseMs,
      r.redirectChain.length,
      r.title,
      r.titleLength,
      r.description,
      r.descriptionLength,
      r.h1[0] ?? "",
      r.h1.length,
      r.h2Count,
      r.wordCount,
      r.canonical,
      r.canonicalStatus,
      r.metaRobots.join(" "),
      r.lang,
      r.inSitemap ? "yes" : "no",
    ]),
  );
}

/** issues.csv: one row for each issue and affected URL. An issue without URLs has one row with an empty URL. */
export function issuesCsv(report: Pick<CrawlReport, "issues">): string {
  const rows: unknown[][] = [];
  for (const i of report.issues) {
    const urls = i.urls.length > 0 ? i.urls : [""];
    for (const url of urls) rows.push([i.id, i.severity, i.area, i.title, url]);
  }
  return csv(ISSUE_COLUMNS, rows);
}

/** The JSON of the whole crawl. With `geo`, the JSON also has the GEO site audit of the EO audit in the field `geo`. */
export function crawlJson(report: CrawlReport, geo?: unknown): string {
  return `${JSON.stringify(geo === undefined ? report : { ...report, geo }, null, 2)}\n`;
}
