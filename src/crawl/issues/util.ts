/**
 * The shared parts of the issue rules: the crawl context, the page sets that the rules read
 * and the function that makes an issue.
 */

import { scopedDirective } from "../../tools/check-page.js";
import type { CrawlIssue, CrawlRecord, IssueSeverity } from "../types.js";

/** The maximum number of URLs that one issue lists. The count is always the full number. */
export const MAX_ISSUE_URLS = 200;

export interface IssueContext {
  startUrl: string;
  includeExternal: boolean;
}

/** What each rule module reads. */
export interface Crawl {
  ctx: IssueContext;
  records: CrawlRecord[];
  /** The records on the site that the crawl audits. */
  internal: CrawlRecord[];
  /** The internal records with an HTML body and the final status 200. */
  pages: CrawlRecord[];
  /** The pages that search engines can index. */
  indexable: CrawlRecord[];
  /** True when at least one record is in a sitemap. */
  hasSitemap: boolean;
  /** Find the record of a URL (also the record that redirects to the URL). */
  find: (url: string | null | undefined) => CrawlRecord | undefined;
}

export type Rule = (crawl: Crawl) => Array<CrawlIssue | null>;

const AREAS: Readonly<Record<string, string>> = {
  title: "titles",
  description: "descriptions",
  h1: "headings",
  h2: "headings",
  headings: "headings",
  canonical: "canonicals",
  directive: "directives",
  schema: "structured data",
};

/** Make an issue. Returns null when no URL is affected. */
export function issue(id: string, severity: IssueSeverity, title: string, description: string, fix: string, urls: string[]): CrawlIssue | null {
  const unique = [...new Set(urls)];
  if (unique.length === 0) return null;
  const prefix = id.split(".")[0] ?? id;
  return {
    id,
    area: AREAS[prefix] ?? prefix,
    severity,
    title,
    description,
    fix,
    urls: unique.slice(0, MAX_ISSUE_URLS),
    count: unique.length,
  };
}

function key(url: string): string {
  const i = url.indexOf("#");
  return i === -1 ? url : url.slice(0, i);
}

/** True when the record has an HTML body and the final status 200. */
export function isHtmlPage(r: CrawlRecord): boolean {
  return r.internal && r.status === 200 && r.error === null && /html/i.test(r.contentType ?? "");
}

/** True when the answer for this URL is a redirect. */
export function isRedirect(r: CrawlRecord): boolean {
  return (r.status !== null && r.status >= 300 && r.status < 400) || r.redirectChain.length > 0;
}

/** True when a redirect for this record does not end (the engine can also report a loop in `error`). */
export function isRedirectLoop(r: CrawlRecord): boolean {
  if (r.error !== null && /loop|too many redirects/i.test(r.error)) return true;
  const seen = new Set<string>();
  for (const hop of r.redirectChain) {
    if (seen.has(key(hop.url))) return true;
    seen.add(key(hop.url));
  }
  return r.redirectChain.some((h) => key(h.url) === key(r.finalUrl));
}

/**
 * The robots directives of the record for search crawlers: meta robots and `X-Robots-Tag`, without the UA scope.
 * A directive with a value (`max-image-preview: none`) stays one directive. It is not `none`.
 */
function directives(r: CrawlRecord): string[] {
  const all = [...r.metaRobots, ...(r.xRobotsTag ?? "").split(",")];
  return all.map((d) => scopedDirective(d)).filter((d): d is string => d !== null && d !== "");
}

export function hasNoindex(r: CrawlRecord): boolean {
  return directives(r).some((d) => d === "noindex" || d === "none");
}

export function hasNofollow(r: CrawlRecord): boolean {
  return directives(r).some((d) => d === "nofollow" || d === "none");
}

export function buildCrawl(records: CrawlRecord[], ctx: IssueContext): Crawl {
  const byUrl = new Map<string, CrawlRecord>();
  for (const r of records) byUrl.set(key(r.url), r);
  for (const r of records) if (!byUrl.has(key(r.finalUrl))) byUrl.set(key(r.finalUrl), r);
  const find = (url: string | null | undefined): CrawlRecord | undefined => {
    if (!url) return undefined;
    const k = key(url);
    return byUrl.get(k) ?? byUrl.get(k.endsWith("/") ? k.slice(0, -1) : `${k}/`);
  };
  const internal = records.filter((r) => r.internal);
  const pages = internal.filter(isHtmlPage);
  return { ctx, records, internal, pages, indexable: pages.filter((r) => r.indexable), hasSitemap: records.some((r) => r.inSitemap), find };
}

/** The URLs of all records that share a key with at least one other record. */
export function sharedBy(records: CrawlRecord[], keyOf: (r: CrawlRecord) => string | null): string[] {
  const groups = new Map<string, string[]>();
  for (const r of records) {
    const k = keyOf(r);
    if (k) groups.set(k, [...(groups.get(k) ?? []), r.url]);
  }
  return [...groups.values()].filter((g) => g.length > 1).flat();
}

/** The URLs of the records that match. */
export function urlsWhere(records: CrawlRecord[], test: (r: CrawlRecord) => boolean): string[] {
  return records.filter(test).map((r) => r.url);
}
