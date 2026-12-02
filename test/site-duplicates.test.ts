/**
 * The duplicate metadata of the site audit.
 */
import { describe, expect, it } from "vitest";
import { MAX_META_LENGTH, absoluteMeta, compactMeta, findDuplicates, type MetaPage } from "../src/site/duplicates.js";

const S = "https://example.com";

function meta(path: string, over: Partial<MetaPage> = {}): MetaPage {
  const url = `${S}${path}`;
  return {
    url,
    finalUrl: url,
    title: `Title ${path}`,
    description: `Description ${path}`,
    ogTitle: null,
    ogDescription: null,
    ogImage: null,
    canonical: url,
    ...over,
  };
}

describe("findDuplicates", () => {
  it("groups equal titles without case and extra spaces", () => {
    const { duplicates } = findDuplicates([meta("/a", { title: "Shop  " }), meta("/b", { title: "shop" }), meta("/c")]);
    expect(duplicates).toEqual([{ field: "title", value: "Shop  ", count: 2, pages: [`${S}/a`, `${S}/b`], level: "warning" }]);
  });

  it("puts a shared og:image after the text duplicates, as info", () => {
    const img = `${S}/share.png`;
    const pages = [meta("/a", { ogImage: img, description: "Same" }), meta("/b", { ogImage: img, description: "Same" }), meta("/c", { ogImage: img })];
    const { duplicates } = findDuplicates(pages);
    expect(duplicates.map((g) => [g.field, g.level, g.count])).toEqual([
      ["description", "warning", 2],
      ["ogImage", "info", 3],
    ]);
  });

  it("reports a canonical cluster as info and ignores self canonicals", () => {
    const target = `${S}/product`;
    const { duplicates } = findDuplicates([meta("/product"), meta("/product?color=red", { canonical: target }), meta("/product?color=blue", { canonical: target })]);
    expect(duplicates).toEqual([
      { field: "canonical", value: target, count: 2, pages: [`${S}/product?color=red`, `${S}/product?color=blue`], level: "info" },
    ]);
  });

  it("reports many canonical URLs to the home page as a warning", () => {
    const home = `${S}/`;
    const { duplicates } = findDuplicates(["/a", "/b", "/c"].map((p) => meta(p, { canonical: home })));
    expect(duplicates[0]).toMatchObject({ field: "canonical", level: "warning", count: 3 });
  });

  it("counts the missing values for each field and writes a summary", () => {
    const { summary } = findDuplicates([meta("/a", { description: null }), meta("/b", { description: null })]);
    expect(summary.pagesCompared).toBe(2);
    expect(summary.missing.description).toBe(2);
    expect(summary.missing.ogImage).toBe(2);
    expect(summary.text).toContain("meta description 2");
  });

  it("caps the example pages of a group", () => {
    const pages = Array.from({ length: 15 }, (_, i) => meta(`/p${i}`, { title: "Same" }));
    const { duplicates } = findDuplicates(pages);
    expect(duplicates[0]?.count).toBe(15);
    expect(duplicates[0]?.pages).toHaveLength(10);
  });
});

describe("metadata values", () => {
  it("caps a value and makes a relative URL absolute", () => {
    expect(compactMeta("x".repeat(500))).toHaveLength(MAX_META_LENGTH);
    expect(compactMeta("   ")).toBeNull();
    expect(absoluteMeta("/img.png", `${S}/a/b`)).toBe(`${S}/img.png`);
  });
});
