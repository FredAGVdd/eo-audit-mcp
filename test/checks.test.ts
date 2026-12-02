import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ACCESS_GATES, CHECKS, UNSCORED } from "../src/checks.js";

const ROW = /^\| `([a-z0-9_.]+)` \| (seo|geo) \| (high|medium|low) \| (gate|points|none) \|/;

describe("check registry", () => {
  it("agrees with the check table in docs/TOOLS.md", () => {
    const docs = readFileSync(new URL("../docs/TOOLS.md", import.meta.url), "utf8");
    const rows: Record<string, { category: string; impact: string; scoring: string }> = {};
    for (const line of docs.split("\n")) {
      const m = ROW.exec(line);
      if (m) rows[m[1]!] = { category: m[2]!, impact: m[3]!, scoring: m[4]! };
    }
    expect(rows).toEqual(CHECKS);
  });

  it("has these access gates and unscored checks", () => {
    expect([...ACCESS_GATES].sort()).toEqual([
      "content.rendering",
      "crawlers.answer",
      "crawlers.content_signal",
      "crawlers.robots_reachable",
      "crawlers.search",
      "page.indexable",
      "page.snippet",
    ]);
    expect([...UNSCORED].sort()).toEqual([
      "crawlers.firewall",
      "llms.describedby",
      "llms.h1",
      "llms.links",
      "llms.markdown_alternate.valid",
      "llms.present",
      "llms.summary",
      "perf.cwv",
    ]);
  });
});
