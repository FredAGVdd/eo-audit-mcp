import { describe, expect, it } from "vitest";
import { loadHtml } from "../src/html/parse.js";
import { extractHreflang } from "../src/page/hreflang.js";
import { hreflangCheck, isValidHreflang } from "../src/page/hreflang-check.js";
import { analyzePage } from "../src/tools/check-page.js";
import { html, res } from "./helpers.js";

const page = "https://example.com/en/guide";
const link = (code: string, href: string) => `<link rel="alternate" hreflang="${code}" href="${href}">`;
const links = (head: string, linkHeader: string | null = null) => extractHreflang(loadHtml(html("", head)), linkHeader);

describe("hreflang codes", () => {
  it("accepts languages, scripts, regions and x-default", () => {
    for (const c of ["en", "en-GB", "pt-BR", "zh-Hans", "zh-Hant-TW", "x-default", "DE-at"]) expect(isValidHreflang(c).valid).toBe(true);
  });

  it("rejects country codes as languages and suggests the language", () => {
    expect(isValidHreflang("jp")).toEqual({ valid: false, suggestion: "ja" });
    expect(isValidHreflang("cn").suggestion).toBe("zh");
  });

  it("rejects en-UK and suggests en-GB", () => {
    expect(isValidHreflang("en-UK")).toEqual({ valid: false, suggestion: "en-GB" });
  });

  it("rejects an underscore and suggests a hyphen", () => {
    expect(isValidHreflang("en_US")).toEqual({ valid: false, suggestion: "en-US" });
  });

  it("rejects an unknown region and a region that is not a country", () => {
    expect(isValidHreflang("en-XX").valid).toBe(false);
    expect(isValidHreflang("en-EU").valid).toBe(false);
    expect(isValidHreflang("es-419").valid).toBe(false);
  });
});

describe("page.hreflang", () => {
  it("does not apply without hreflang links", () => {
    expect(hreflangCheck([], page, null)).toBeNull();
  });

  it("passes a valid set and notes a missing x-default", () => {
    const c = hreflangCheck(links(link("en", page) + link("de", "https://example.com/de/guide")), page, null);
    expect(c?.score).toBe(1);
    expect(c?.message).toContain("x-default");
  });

  it("finds the page itself through the canonical URL and ignores a trailing slash", () => {
    const c = hreflangCheck(links(link("en", "https://example.com/en/guide/") + link("x-default", "https://example.com/")), "https://example.com/en/guide?utm=1", page);
    expect(c?.score).toBe(1);
  });

  it("gives half credit without a link to the page itself", () => {
    const c = hreflangCheck(links(link("de", "https://example.com/de/guide") + link("fr", "https://example.com/fr/guide")), page, null);
    expect(c?.score).toBe(0.5);
    expect(c?.message).toContain("itself");
  });

  it("fails when all URLs are relative", () => {
    const c = hreflangCheck(links(link("en", "/en/guide") + link("de", "/de/guide")), page, null);
    expect(c?.score).toBe(0);
    expect(c?.fix).toContain("absolute");
  });

  it("reports a code with two URLs", () => {
    const c = hreflangCheck(links(link("en", page) + link("en", "https://example.com/en/other")), page, null);
    expect(c?.message).toContain("more than one URL");
  });

  it("reads alternates from the Link header", () => {
    const l = links("", '<https://example.com/de/guide>; rel="alternate"; hreflang="de", <https://example.com/en/guide>; rel="alternate"; hreflang="en"');
    expect(l.map((x) => x.code)).toEqual(["de", "en"]);
    expect(hreflangCheck(l, page, null)?.score).toBe(1);
  });

  it("caps hostile codes in the message", () => {
    const c = hreflangCheck(links(link("x".repeat(500), page)), page, null);
    expect(c?.message.length).toBeLessThan(400);
  });
});

describe("content.image_alt", () => {
  const imgs = (n: number, attrs: string) => Array.from({ length: n }, (_, i) => `<img src="/i${i}.jpg" ${attrs}>`).join("");
  const analyze = (body: string) => analyzePage(res(html(`<main><p>${"Word ".repeat(80)}</p>${body}</main>`), { url: page }));
  const altCheck = (body: string) => analyze(body).checks.find((c) => c.id === "content.image_alt");

  it("does not apply with fewer than 3 images", () => {
    expect(altCheck(imgs(2, ""))).toBeUndefined();
  });

  it("passes when all images have alt, also an empty alt", () => {
    expect(altCheck(imgs(2, 'alt="A red tank"') + imgs(2, 'alt=""'))?.score).toBe(1);
  });

  it("fails when images have no alt and gives examples", () => {
    const c = altCheck(imgs(4, ""));
    expect(c?.score).toBe(0);
    expect(c?.message).toContain("4 of 4");
    expect(c?.message).toContain("/i0.jpg");
  });

  it("counts a file name as alt text as half missing", () => {
    const c = altCheck(imgs(2, 'alt="IMG_1234.jpg"') + imgs(2, 'alt="A map"'));
    expect(c?.score).toBe(0.75);
  });

  it("ignores tracking pixels and hidden images", () => {
    expect(altCheck(imgs(3, 'width="1" height="1"') + imgs(1, 'aria-hidden="true"'))).toBeUndefined();
  });

  it("puts the facts in the page report", () => {
    const r = analyze(imgs(3, ""));
    expect(r.images).toEqual({ total: 3, missingAlt: 3, fileNameAlt: 0 });
    expect(r.hreflang).toEqual([]);
  });
});
