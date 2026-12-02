/**
 * The issue rules of the SEO crawl. Each module reads the crawl records and returns the issues of
 * one area. `buildIssues` joins them in a fixed order: errors, warnings, notices, then by count.
 */

import type { CrawlIssue, CrawlRecord, IssueSeverity } from "../types.js";
import { canonicalRules } from "./canonicals.js";
import { contentRules } from "./content.js";
import { descriptionRules } from "./descriptions.js";
import { directiveRules } from "./directives.js";
import { headingRules } from "./headings.js";
import { hreflangRules } from "./hreflang.js";
import { imageRules } from "./images.js";
import { linkRules } from "./links.js";
import { paginationRules } from "./pagination.js";
import { responseRules } from "./response.js";
import { securityRules } from "./security.js";
import { sitemapRules } from "./sitemap.js";
import { structuredDataRules } from "./structured-data.js";
import { titleRules } from "./titles.js";
import { urlRules } from "./url.js";
import { buildCrawl, type IssueContext, type Rule } from "./util.js";

const RULES: readonly Rule[] = [
  responseRules, urlRules, titleRules, descriptionRules, headingRules, contentRules, canonicalRules, directiveRules,
  linkRules, imageRules, hreflangRules, securityRules, sitemapRules, paginationRules, structuredDataRules,
];

const ORDER: Readonly<Record<IssueSeverity, number>> = { error: 0, warning: 1, notice: 2 };

export function buildIssues(records: CrawlRecord[], ctx: IssueContext): CrawlIssue[] {
  const crawl = buildCrawl(records, ctx);
  return RULES.flatMap((rule) => rule(crawl))
    .filter((i): i is CrawlIssue => i !== null)
    .sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || b.count - a.count || a.id.localeCompare(b.id));
}
