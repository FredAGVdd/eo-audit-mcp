import { describe, expect, it } from "vitest";
import { mainContent } from "../src/html/content.js";
import { headerRegion, headerRegionLines } from "../src/html/header-region.js";
import { loadHtml } from "../src/html/parse.js";
import { findInMainContent, isTag } from "../src/html/select.js";
import { countWords } from "../src/html/words.js";
import { articleDates } from "../src/page/dates.js";
import { analyzePage } from "../src/tools/check-page.js";
import { growthRatio, html, LINEAR, res } from "./helpers.js";

/** A fixed reference time for the age of the article dates: 1 November 2026. */
const NOW = Date.UTC(2026, 10, 1);

/** A page and its parsed document, so that the growth test measures the analysis and not the parser. */
const parsed = (body: string) => {
  const page = res(html(body));
  return { page, $: loadHtml(page.body) };
};
const analyze = ({ page, $ }: ReturnType<typeof parsed>) => analyzePage(page, $, NOW);

/*
 * Each size below is large enough that a quadratic step gives a ratio of about 16.
 * Before the correction, these shapes took seconds to minutes at 50 000 elements.
 */
describe("analyzePage on hostile page shapes", () => {
  it.each([
    ["sibling paragraphs after the H1", (n: number) => `<main><h1>T</h1>${"<p>word 5% </p>".repeat(n)}</main>`],
    ["sibling paragraphs in the body scope", (n: number) => `<h1>T</h1>${"<p>word 5% </p>".repeat(n)}`],
    [
      "paragraphs with external links",
      (n: number) =>
        `<main><h1>T</h1>${Array.from({ length: n }, (_, i) => `<p><a href="https://s${i}.example${i % 50}.org/x">t</a> 1,000 things</p>`).join("")}</main>`,
    ],
    ["H2 and H3 headings", (n: number) => `<main><h1>T</h1>${"<h2>What?</h2><h3>Why?</h3><p>yes</p>".repeat(n)}</main>`],
    ["time elements", (n: number) => `<main><h1>T</h1>${'<time datetime="2025-01-01">x</time>'.repeat(n)}</main>`],
    ["blockquotes", (n: number) => `<main><h1>T</h1>${"<blockquote>“Hi” said Bob</blockquote>".repeat(n)}</main>`],
    ["author links after the H1", (n: number) => `<main><h1>T</h1>${'<a href="/author/x" class="author">Jane Doe</a>'.repeat(n)}</main>`],
  ])("stays linear on %s", (_, make) => {
    expect(growthRatio((n: number) => parsed(make(n)), analyze, 2_500)).toBeLessThan(LINEAR);
  });

  it("stays linear on list items after the H1", () => {
    const make = (n: number) => parsed(`<main><h1>T</h1><ul>${"<li>item 3</li>".repeat(n)}</ul></main>`);
    expect(growthRatio(make, analyze, 5_000)).toBeLessThan(LINEAR);
  });

  it("stays linear on one long paragraph", () => {
    expect(growthRatio((n: number) => parsed(`<main><h1>T</h1><p>${"word 12% ".repeat(n)}</p></main>`), analyze, 20_000)).toBeLessThan(
      LINEAR,
    );
  });
});

describe("header region and article dates", () => {
  it("read a bounded number of siblings after the H1 in linear time", () => {
    const make = (n: number) => loadHtml(html(`<main><h1>T</h1>${"<p>word</p>".repeat(n)}</main>`));
    const run = ($: ReturnType<typeof loadHtml>) => {
      const main = mainContent($);
      const region = headerRegion($, main);
      return articleDates($, main, headerRegionLines(region), region);
    };
    expect(growthRatio(make, run, 5_000)).toBeLessThan(LINEAR);
  });

  it("keep the header and at most 8 elements after the H1", () => {
    const $ = loadHtml(html(`<main><header><h1>T</h1>${"<p>x</p>".repeat(20)}</header></main>`));
    const region = headerRegion($, mainContent($));
    expect(region).toHaveLength(9);
    expect((region[0] as { name: string }).name).toBe("header");
  });
});

describe("findInMainContent", () => {
  it("runs in linear time on a main element with many children", () => {
    const make = (n: number) => loadHtml(html(`<main>${"<p>x</p>".repeat(n)}<h1>T</h1></main>`));
    const run = ($: ReturnType<typeof loadHtml>) => findInMainContent($, mainContent($), "h1, h2").length;
    expect(run(make(10))).toBe(1);
    expect(growthRatio(make, run, 5_000)).toBeLessThan(LINEAR);
  });

  it("gives the matches in document order and stops at the limit", () => {
    const $ = loadHtml(html("<main><h3>a</h3><div><h2>b</h2></div><h2>c</h2></main>"));
    const text = (els: Array<{ children?: Array<{ data?: string }> }>) => els.map((e) => e.children?.[0]?.data);
    expect(text(findInMainContent($, mainContent($), "h2, h3") as never)).toEqual(["a", "b", "c"]);
    expect(text(findInMainContent($, mainContent($), isTag("h2", "h3"), 2) as never)).toEqual(["a", "b"]);
  });
});

describe("countWords", () => {
  const segmenter = new Intl.Segmenter("en", { granularity: "word" });
  /** The count of Intl.Segmenter, with the same hyphen rule as countWords. */
  const icuCount = (text: string) => {
    let n = 0;
    let prev = "other";
    for (const seg of segmenter.segment(text)) {
      if (seg.isWordLike) {
        if (prev !== "hyphen") n++;
        prev = "word";
      } else prev = prev === "word" && (seg.segment === "-" || seg.segment === "‑") ? "hyphen" : "other";
    }
    return n;
  };

  it.each([
    "It costs 1,000 dollars, don't it?",
    "A well-known COVID-19 e-mail, and pages - like this.",
    "The U.S. economy grew 3.5% in Q2; e.g. a:b, 1:2, 1;2, a;b, snake_case and _x.",
    "L’été à Zürich: Ångström, naïve café, Straße, Москва и Київ, Αθήνα.",
    "Prices: $5, €1.5bn, 10:30 am, 2026-10-28, v2.1.3 and 4K.",
    "Combining marks: e\u0301te\u0301 and Hebrew שלום עולם and Arabic مرحبا ١٢٣.",
  ])("gives the same count as Intl.Segmenter for %s", (text) => {
    expect(countWords(text)).toBe(icuCount(text));
  });

  it("uses Intl.Segmenter for Chinese, Japanese and Thai text", () => {
    for (const text of ["我们正在构建一个产品分析平台", "これは日本語の文です", "ภาษาไทยไม่มีการเว้นวรรค"]) {
      expect(countWords(text)).toBe(icuCount(text));
    }
  });
});
