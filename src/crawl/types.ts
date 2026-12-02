/**
 * The types of the SEO crawl. The engine (engine.ts) makes CrawlRecord objects, the issue rules
 * (issues/) read them, and the tool and the exports show them.
 */

import type { FetchContext } from "../http.js";
import type { UrlRules } from "./url-rules.js";

export interface CrawlOptions {
  maxPages: number; concurrency?: number; delayMs?: number; includeExternal?: boolean; respectRobots?: boolean /* default true */; userAgent?: string; signal?: AbortSignal; ctx?: FetchContext; deadlineMs?: number;
  /** The deny list (never fetched) and the priority list (fetched before the other URLs). See url-rules.ts. */
  rules?: UrlRules;
}
/** The link facts of a page that the issue rules need. The engine keeps these counts, not the full link list. */
export interface LinkStats { total: number; internalNofollow: number; genericAnchors: number }
export interface CrawlRecord {
  url: string; finalUrl: string; status: number | null; error: string | null;
  contentType: string | null; bytes: number | null; responseMs: number | null;
  redirectChain: Array<{ url: string; status: number }>;   // hops before finalUrl
  internal: boolean; depth: number; source: "start" | "link" | "sitemap"; inSitemap: boolean;
  blockedByRobots: boolean; indexable: boolean; indexabilityReason: string | null; // noindex, canonicalised, non-200, robots
  metaRobots: string[]; xRobotsTag: string | null;
  canonical: string | null; canonicalStatus: "self" | "other" | "missing" | "invalid";
  title: string | null; titleCount: number; titleLength: number; titlePixels: number;
  description: string | null; descriptionCount: number; descriptionLength: number;
  h1: string[]; h2Count: number; headingOrderOk: boolean;
  wordCount: number; contentHash: string | null; simhash: string | null; // hex, near-duplicate fingerprint
  lang: string | null; hreflang: Array<{ code: string; url: string | null }>;
  images: { total: number; missingAlt: number; missingDimensions: number };
  outlinks: Array<{ url: string; anchor: string; nofollow: boolean; internal: boolean; nav: boolean }>;  // capped 500; the engine empties it after it sets linkStats
  /** The link counts. The engine sets them and empties `outlinks`, so a large crawl does not keep all links in memory. */
  linkStats?: LinkStats;
  inlinks: number; uniqueInlinks: number;               // filled by engine after crawl
  security: { https: boolean; hsts: boolean; mixedContent: number; headers: Record<"csp"|"xFrameOptions"|"xContentTypeOptions"|"referrerPolicy", boolean> };
  pagination: { next: string | null; prev: string | null };
  structuredDataTypes: string[]; ogTitle: string | null; ogImage: string | null;
  lastModified: string | null;
}
export type IssueSeverity = "error" | "warning" | "notice";
export interface CrawlIssue { id: string; area: string; severity: IssueSeverity; title: string; description: string; fix: string; urls: string[] /* capped 200 */; count: number }
export interface CrawlResult { startUrl: string; pagesCrawled: number; urlsDiscovered: number; truncated: boolean; stoppedReason: string | null; records: CrawlRecord[]; issues: CrawlIssue[]; summary: { byStatus: Record<string, number>; indexable: number; nonIndexable: number; avgResponseMs: number | null; maxDepth: number }; startedAt: string; durationMs: number }
