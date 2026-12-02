import { describe, expect, it } from "vitest";
import { mainContent, visibleText } from "../src/html/content.js";
import { documentBase } from "../src/html/head.js";
import { MAX_DOM_DEPTH, MAX_FORMATTING_ELEMENTS, MAX_PARSE_DEPTH, limitNesting, loadHtml } from "../src/html/parse.js";
import { findInMainContent } from "../src/html/select.js";
import { countWords } from "../src/html/words.js";
import { findStatistics } from "../src/page/statistics.js";
import { findTextDates } from "../src/page/dates.js";
import { growthRatio, html, LINEAR } from "./helpers.js";

describe("findTextDates", () => {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

  it("reads the month-day-year, day-month-year and ISO formats in text order", () => {
    const text = "Published 2026-01-02, updated Feb 3rd, 2026 and 4 March 2026, then September 5 2026.";
    expect(findTextDates(text).map(day)).toEqual(["2026-01-02", "2026-02-03", "2026-03-04", "2026-09-05"]);
  });

  it("reads ordinal dates and the date part of a visible ISO timestamp", () => {
    const text = "Posted 31st December 2024, edited December 30th, 2024, synced 2026-10-28T10:00:00Z.";
    expect(findTextDates(text).map(day)).toEqual(["2024-12-31", "2024-12-30", "2026-10-28"]);
    expect(findTextDates("build 12026-10-28 and 2026-10-281")).toEqual([]);
  });

  it("ignores slash dates, impossible dates and years out of range", () => {
    expect(findTextDates("28/10/2026 10/28/2026 Feb 30, 2026 2026-13-01 Oct 28, 1850")).toEqual([]);
  });

  it.each([
    ["digits and spaces", (n: number) => "1 ".repeat(n)],
    ["month names", (n: number) => "Oct ".repeat(n)],
    ["day and month without a year", (n: number) => "28 Oct ".repeat(n)],
    ["whitespace after a month", (n: number) => `Oct${" ".repeat(n)}28`],
    ["ISO timestamps", (n: number) => "2026-10-28T10:00:00Z ".repeat(n)],
    ["digit runs with dashes", (n: number) => "1234-".repeat(n)],
  ])("runs in linear time on %s", (_, make) => {
    expect(growthRatio(make, findTextDates, 20_000)).toBeLessThan(LINEAR);
  });
});

describe("findStatistics", () => {
  const found = (text: string) => findStatistics(text).examples;

  it("finds numbers with a unit, a scale or a currency sign", () => {
    expect(found("Up 42%")).toEqual(["42%"]);
    expect(found("3x faster")).toEqual(["3x"]);
    expect(found("costs $1,200")).toEqual(["$1,200"]);
    expect(found("£5bn deal")).toEqual(["£5bn"]);
    expect(found("12 percent of 2 million users")).toEqual(["12 percent", "2 million"]);
    expect(found("8 GB of disk")).toEqual(["8 GB"]);
  });

  it("ignores durations, relative times and reading times", () => {
    expect(found("4 hours ago, 3 days ago, 5 minutes read, 2 days left and 10 seconds remaining")).toEqual([]);
    expect(found("120 points by user 2 hours ago | 45 comments")).toEqual([]);
    expect(found("The job takes 3 hours, in 30 days.")).toEqual([]);
  });

  it("ignores years, plain numbers and units inside words", () => {
    expect(findStatistics("In 2026, 3 teams moved to v2 in room 101.")).toEqual({ count: 0, examples: [] });
    expect(found("4 xylophones and 10 msgs")).toEqual([]);
  });

  it.each([
    ["digits", (n: number) => "1".repeat(n)],
    ["digits and spaces before a percent sign", (n: number) => `${"1 ".repeat(n)}%`],
    ["digit groups", (n: number) => "1,".repeat(n)],
    ["decimals", (n: number) => "1.1 ".repeat(n)],
    ["currency signs", (n: number) => "$".repeat(n)],
    ["currency signs and spaces", (n: number) => "$ ".repeat(n)],
    ["durations before spaces", (n: number) => `${"1 hours ".repeat(n)}`],
    ["durations and long whitespace", (n: number) => `1 hours${" ".repeat(n)}ago`],
  ])("runs in linear time on %s", (_, make) => {
    expect(growthRatio(make, (t: string) => findStatistics(t), 20_000)).toBeLessThan(LINEAR);
  });
});

describe("countWords", () => {
  // Intl.Segmenter iteration is quadratic in V8; countWords segments in chunks to stay linear.
  it("stays linear on long text with and without spaces", () => {
    expect(growthRatio((n) => "word ".repeat(n), countWords, 10_000)).toBeLessThan(LINEAR);
    expect(growthRatio((n) => "我们正在构建".repeat(n), countWords, 2_000)).toBeLessThan(LINEAR);
  });

  it("gives the same count across chunk boundaries", () => {
    expect(countWords("word ".repeat(10_000))).toBe(10_000);
    expect(countWords("well-known ".repeat(3_000))).toBe(3_000);
  });

  it("counts CJK / Thai words instead of whole runs", () => {
    expect(countWords("我们正在构建一个产品分析平台")).toBeGreaterThan(3);
    expect(countWords("ภาษาไทยไม่มีการเว้นวรรคระหว่างคำ")).toBeGreaterThan(3);
  });

  it("treats numbers and contractions as single words", () => {
    // Six words: the number and the contraction each count as one word.
    expect(countWords("It costs 1,000 dollars, don't it?")).toBe(6);
  });

  it("counts hyphenated compounds as one word", () => {
    expect(countWords("A well-known COVID-19 e-mail")).toBe(4);
    expect(countWords("pages - like this")).toBe(3); // spaced dash is not a join
  });
});

describe("documentBase", () => {
  it("falls back to the page URL and resolves relative bases", () => {
    expect(documentBase(loadHtml(html("")), "https://a.dev/x/y")).toBe("https://a.dev/x/y");
    expect(documentBase(loadHtml(html("", '<base href="/root/">')), "https://a.dev/x/y")).toBe("https://a.dev/root/");
  });
});

describe("loadHtml depth limit", () => {
  it("keeps the text and the order of the elements below the depth limit", () => {
    const n = MAX_DOM_DEPTH + 100;
    const $ = loadHtml(html(`${"<div>".repeat(n)}<p>one</p><p>two <a href="/x">three</a></p>${"</div>".repeat(n)}`));
    expect(visibleText($)).toBe("one two three");
    expect($("a").length).toBe(1);
    expect($("p").first().next().is("p")).toBe(true);
  });

  it("drops the children of a script, a style and a template below the limit, so their text is not visible", () => {
    const n = MAX_DOM_DEPTH + 10;
    const inner = "<p>shown</p><script>var hidden = 1;</script><style>.x{}</style><template><p>tpl</p></template>";
    const $ = loadHtml(html(`${"<div>".repeat(n)}${inner}${"</div>".repeat(n)}`));
    expect(visibleText($)).toBe("shown");
    expect($("script").length).toBe(1);
  });

  it("keeps the links of a deep nav, footer, aside or header out of the main content", () => {
    const n = MAX_DOM_DEPTH + 10;
    const boiler = ["nav", "footer", "aside", "header"].map((t) => `<${t}><ul><li><a href="/${t}">${t} link</a></li></ul></${t}>`).join("");
    const $ = loadHtml(html(`${"<div>".repeat(n)}${boiler}<p><a href="/in">main link</a></p>${"</div>".repeat(n)}`));
    const mc = mainContent($);
    expect(mc.scope).toBe("body");
    expect(mc.text).toBe("main link");
    expect(findInMainContent($, mc, "a[href]").map((a) => a.attribs?.["href"])).toEqual(["/in"]);
    // The nav keeps its links.
    expect($("nav a").length).toBe(1);
  });

  it("flattens a deep DOM with boilerplate and script elements in linear time", () => {
    const make = (k: number) =>
      html(`${"<div>".repeat(MAX_DOM_DEPTH + 2)}${"<nav><div><a href='/x'>x</a><script>s</script></div></nav><p>t</p>".repeat(k)}${"</div>".repeat(MAX_DOM_DEPTH + 2)}`);
    expect(growthRatio(make, (h: string) => loadHtml(h), 2_000)).toBeLessThan(LINEAR);
  }, 60_000);

  it("does not change a document below the limit", () => {
    const $ = loadHtml(html("<main><p>a <a href='/x'>b</a></p></main>"));
    expect($("main > p > a").length).toBe(1);
  });

  it("finds elements in the body scope of a very deep DOM in linear time", () => {
    const make = (n: number) => loadHtml(html(`${"<div>".repeat(n)}<a href="/x">link</a>${"</div>".repeat(n)}<nav><a href="/y">y</a></nav>`));
    const run = ($: ReturnType<typeof loadHtml>) => findInMainContent($, mainContent($), "a[href]").length;
    expect(run(make(1_000))).toBe(1);
    expect(growthRatio(make, run, 5_000)).toBeLessThan(LINEAR);
  }, 60_000);
});

describe("limitNesting", () => {
  const deep = MAX_PARSE_DEPTH + 50;

  it("does not change a document that is not deep", () => {
    const doc = html('<main><div class="a>b"><p>One <b>two</b></p><script>if (a < b) "<div>";</script></div></main>');
    expect(limitNesting(doc, MAX_PARSE_DEPTH)).toBe(doc);
  });

  it("removes the wrapper tags below the limit and keeps the text, the links and the quotations", () => {
    const doc = html(`${"<div>".repeat(deep)}<p><a href="https://example.org/">link</a> <q>quote</q></p>${"</div>".repeat(deep)}`);
    const out = limitNesting(doc, MAX_PARSE_DEPTH);
    expect(out.split("<div>").length - 1).toBe(MAX_PARSE_DEPTH);
    expect(out.split("</div>").length - 1).toBe(MAX_PARSE_DEPTH);
    const $ = loadHtml(doc);
    expect(visibleText($)).toBe("link quote");
    expect($("p > a").length).toBe(1);
    expect($("p > q").length).toBe(1);
  });

  it("does not count the tags in a script, a comment or a quoted attribute value", () => {
    const hidden = `<script>${"<div>".repeat(deep)}</script><!--${"<div>".repeat(deep)}--><p title="${"<div>".repeat(deep)}">x</p>`;
    const doc = html(`${hidden}${"<div>".repeat(10)}y${"</div>".repeat(10)}`);
    expect(limitNesting(doc, MAX_PARSE_DEPTH)).toBe(doc);
  });

  it("keeps a deep script element, so that its text does not become visible text", () => {
    const $ = loadHtml(html(`${"<div>".repeat(deep)}<script>var hidden = 1;</script>shown${"</div>".repeat(deep)}`));
    expect(visibleText($)).toBe("shown");
  });

  it("removes the formatting tags above the limit of unclosed formatting elements, and keeps the text", () => {
    const doc = html(`<main>${Array.from({ length: 20 }, (_, i) => `<div><b id="${i}">t${i}</div>`).join("")}</main>`);
    const out = limitNesting(doc, MAX_PARSE_DEPTH);
    expect(out.split("<b ").length - 1).toBe(MAX_FORMATTING_ELEMENTS);
    expect(visibleText(loadHtml(doc))).toBe(Array.from({ length: 20 }, (_, i) => `t${i}`).join(" "));
    // Formatting elements that close normally do not count.
    const closed = html(`<p>${"<b>x</b> ".repeat(50)}</p>`);
    expect(limitNesting(closed, MAX_PARSE_DEPTH)).toBe(closed);
  });

  it.each([
    ["nested div and nav elements", (n: number) => html(`${"<div><nav>".repeat(n)}x${"</nav></div>".repeat(n)}`)],
    ["nested div and p elements", (n: number) => html("<div><p>1 people ".repeat(n))],
    ["unclosed formatting elements in blocks", (n: number) => html(Array.from({ length: n }, (_, i) => `<div><b id=${i}>x</div>`).join(""))],
    ["unclosed formatting elements", (n: number) => html(Array.from({ length: n }, (_, i) => `<i id=${i}>x`).join(""))],
  ])("makes loadHtml linear on %s", (_, make) => {
    expect(growthRatio(make, (h: string) => loadHtml(h), 5_000)).toBeLessThan(LINEAR);
  });
});

describe("visibleText", () => {
  // A recursive walk overflows the stack at this depth.
  const DEPTH = 15_000;

  it("walks a very deep DOM without a stack overflow", () => {
    const deep = `${"<div>".repeat(DEPTH)}deep text${"</div>".repeat(DEPTH)}`;
    expect(visibleText(loadHtml(html(deep)))).toBe("deep text");
  }, 20_000); // parse5 is slow on deep documents, and slower with coverage instrumentation.
});
