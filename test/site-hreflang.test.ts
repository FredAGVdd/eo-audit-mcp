/**
 * The hreflang return links of the site audit.
 */
import { describe, expect, it } from "vitest";
import { checkHreflangPairs, sameSiteAlternates, type HreflangPage } from "../src/site/hreflang-pairs.js";

const S = "https://example.com";

function page(path: string, alternates: Array<[string, string]> | null, over: Partial<HreflangPage> = {}): HreflangPage {
  const url = `${S}${path}`;
  return { url, finalUrl: url, failure: null, alternates: alternates?.map(([code, p]) => ({ code, url: `${S}${p}` })) ?? null, ...over };
}

describe("checkHreflangPairs", () => {
  it("gives null when no audited page has hreflang", () => {
    expect(checkHreflangPairs([page("/", []), page("/a", null)])).toBeNull();
  });

  it("accepts pairs with return links and reports a missing return link", () => {
    const r = checkHreflangPairs([
      page("/en/", [["en", "/en/"], ["de", "/de/"], ["fr", "/fr/"]]),
      page("/de/", [["de", "/de/"], ["en", "/en/"]]),
      page("/fr/", [["fr", "/fr/"]]),
    ]);
    expect(r).toEqual({
      pagesWithHreflang: 3,
      pairsChecked: 3,
      missingReturn: [{ from: `${S}/en/`, to: `${S}/fr/`, code: "fr" }],
      brokenTargets: [],
    });
  });

  it("compares return links by the exact URL, as Google does", () => {
    const r = checkHreflangPairs([page("/en/", [["en", "/en/"], ["de", "/de/"]]), page("/de/", [["de", "/de/"], ["en", "/en"]])]);
    expect(r?.missingReturn).toEqual([{ from: `${S}/en/`, to: `${S}/de/`, code: "de" }]);
  });

  it("reports alternates to failed pages and skips alternates that the audit did not get", () => {
    const r = checkHreflangPairs([
      page("/en/", [["de", "/de/"], ["es", "/es/"]]),
      page("/de/", null, { failure: { code: "HTTP_ERROR", status: 404 } }),
    ]);
    expect(r?.brokenTargets).toEqual([{ from: `${S}/en/`, to: `${S}/de/`, code: "de" }]);
    expect(r?.pairsChecked).toBe(0);
  });
});

describe("sameSiteAlternates", () => {
  it("keeps absolute alternates on the same site, with or without www", () => {
    const alts = sameSiteAlternates(
      [
        { code: "de", url: "https://www.example.com/de/" },
        { code: "fr", url: "https://example.fr/" },
        { code: "es", url: null },
      ],
      `${S}/`,
    );
    expect(alts).toEqual([{ code: "de", url: "https://www.example.com/de/" }]);
  });
});
