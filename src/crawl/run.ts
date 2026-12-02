/**
 * The full SEO crawl: the crawl of the engine, then the issue rules and the health score.
 * The MCP tool and the CLI call `runCrawl`.
 */

import { crawlSite, type CrawlRun } from "./engine.js";
import { crawlHealth } from "./health.js";
import { buildIssues } from "./issues/index.js";
import type { CrawlOptions, CrawlResult } from "./types.js";

/** A crawl with its issues and the health score (0 to 100) in the summary. */
export interface CrawlReport extends CrawlRun {
  summary: CrawlResult["summary"] & { health: number };
}

export async function runCrawl(url: string, opts: CrawlOptions): Promise<CrawlReport> {
  const run = await crawlSite(url, opts);
  const issues = buildIssues(run.records, { startUrl: run.startUrl, includeExternal: opts.includeExternal === true });
  return { ...run, issues, summary: { ...run.summary, health: crawlHealth(run.records, issues) } };
}
