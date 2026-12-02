import { describe, expect, it } from "vitest";
import { geoScore } from "../src/tools/geo-score.js";
import { stubFetch } from "./helpers.js";

const ARTICLE = `<!doctype html><html lang="en"><head><title>A long article about trail running shoes</title>
<meta property="og:type" content="article"></head><body><main><article>
<h1>How to pick trail running shoes</h1>
<p class="byline">By <a rel="author" href="/team/ana">Ana Lopez</a> · <time datetime="2020-03-01">1 March 2020</time></p>
${"<p>Grip, drop and fit decide how a trail shoe feels on a long run, so test each one on a slope before you buy it.</p>".repeat(20)}
</article></main></body></html>`;

describe("the time of the audit", () => {
  it("uses the given time for the freshness check, so that a replay gives the same result later", async () => {
    stubFetch((url) =>
      url.pathname === "/blog/shoes"
        ? new Response(ARTICLE, { headers: { "content-type": "text/html" } })
        : new Response("Not found", { status: 404 }),
    );
    const then = await geoScore("https://example.com/blog/shoes", {}, {}, { now: Date.parse("2021-01-01T00:00:00Z") });
    const later = await geoScore("https://example.com/blog/shoes", {}, {}, { now: Date.parse("2026-11-01T00:00:00Z") });
    const fresh = (r: typeof then) => r.checks.find((c) => c.id === "content.freshness")?.score;
    expect(fresh(then)).toBe(1);
    expect(fresh(later)).toBeLessThan(1);
  });
});
