import { describe, expect, it } from "vitest";
import { loadHtml } from "../src/html/parse.js";
import { authorNames, readJsonLd, stripJsonNoise, topLevelEntities } from "../src/jsonld.js";
import { growthRatio, html, LINEAR } from "./helpers.js";

const script = (body: string) => `<script type="application/ld+json">${body}</script>`;

describe("stripJsonNoise", () => {
  it.each([
    ['<!-- {"a":1} -->', '{"a":1}'],
    ['//<![CDATA[\n{"a":1}\n//]]>', '{"a":1}'],
    ['// <![CDATA[\n{"a":1}\n// ]]>', '{"a":1}'],
    ['/*<![CDATA[*/{"a":1}/*]]>*/', '{"a":1}'],
    ['<![CDATA[{"a":1}]]>', '{"a":1}'],
    ['<!--//<![CDATA[\n{"a":1}\n//]]>-->', '{"a":1}'],
    ['{"a":1}', '{"a":1}'],
  ])("removes the wrappers of %j", (raw, clean) => {
    expect(stripJsonNoise(raw)).toBe(clean);
  });

  it.each([
    ["comment markers", (n: number) => "<!--".repeat(n)],
    ["closing markers", (n: number) => "-->".repeat(n)],
    ["slashes and spaces", (n: number) => `${"// ".repeat(n)}]]>`],
  ])("runs in linear time on %s", (_, make) => {
    expect(growthRatio(make, stripJsonNoise, 20_000)).toBeLessThan(LINEAR);
  });
});

describe("readJsonLd", () => {
  it("parses each block, keeps the script index and reports a parse error", () => {
    const $ = loadHtml(html("", script('{"@type":"Thing"}') + script("") + script("{broken") + script('<!--{"@type":"Event"}-->')));
    const blocks = readJsonLd($);
    expect(blocks.map((b) => b.index)).toEqual([0, 2, 3]);
    expect(blocks[1]?.error).toBeDefined();
    expect(blocks[2]?.parsed).toEqual({ "@type": "Event" });
  });

  it("applies the block count and size limits", () => {
    const $ = loadHtml(html("", script('{"@type":"A"}') + script(`{"x":"${"y".repeat(100)}"}`) + script('{"@type":"C"}')));
    expect(readJsonLd($, { maxBlocks: 2 }).map((b) => b.index)).toEqual([0, 1]);
    expect(readJsonLd($, { maxChars: 50 }).map((b) => b.index)).toEqual([0, 2]);
  });
});

describe("topLevelEntities and authorNames", () => {
  it("expands nested @graph containers", () => {
    const parsed = { "@graph": [{ "@type": "A" }, { "@graph": [{ "@type": "B" }] }] };
    expect(topLevelEntities(parsed).map((e) => e["@type"])).toEqual(["A", "B"]);
  });

  it("reads at most 3 Person names and skips URLs and organizations", () => {
    const author = [
      "Ann Lee",
      { "@type": "Organization", name: "Example News" },
      "https://example.com/profile/x",
      { "@type": "Person", name: "Bo Chen" },
      { name: "Cy Diaz" },
      { "@type": "Person", name: "Di Eze" },
    ];
    expect(authorNames({ author })).toEqual(["Ann Lee", "Bo Chen", "Cy Diaz"]);
    expect(authorNames({})).toEqual([]);
  });
});
