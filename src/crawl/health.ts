/**
 * The crawl health score, from 0 to 100. Each internal URL counts with the weight of its worst
 * issue: error 3, warning 1, notice 0. The score is 100 minus the share of the maximum weight
 * (3 for each URL). The score is separate from the page score.
 */

import type { CrawlIssue, CrawlRecord } from "./types.js";

const WEIGHT = { error: 3, warning: 1, notice: 0 } as const;

export function crawlHealth(records: CrawlRecord[], issues: CrawlIssue[]): number {
  const internal = new Set(records.filter((r) => r.internal).map((r) => r.url));
  if (internal.size === 0) return 100;
  const worst = new Map<string, number>();
  let overflow = 0;
  for (const i of issues) {
    const w = WEIGHT[i.severity];
    if (w === 0 || i.id === "response.external_broken") continue;
    for (const u of i.urls) if (internal.has(u)) worst.set(u, Math.max(worst.get(u) ?? 0, w));
    // The issue lists only some URLs. Count the others with the weight of the issue.
    overflow += Math.max(0, i.count - i.urls.length) * w;
  }
  const weighted = Math.min([...worst.values()].reduce((a, b) => a + b, 0) + overflow, internal.size * WEIGHT.error);
  return Math.round(100 * (1 - weighted / (internal.size * WEIGHT.error)));
}
