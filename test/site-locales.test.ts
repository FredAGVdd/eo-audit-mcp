/**
 * The locales of the site audit: the locale of a URL, the sample across languages and the languages in the report.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { pickBySection } from "../src/site/discover.js";
import { confirmedLocales, countLocales, htmlLang, localeOf, restPath } from "../src/site/locales.js";
import { geoScoreSite, renderSiteMarkdown } from "../src/tools/geo-score-site.js";
import { html, stubFetch } from "./helpers.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const S = "https://example.com";
const u = (p: string) => `${S}${p}`;

describe("localeOf", () => {
  it.each([
    ["/en/", "en"],
    ["/de-DE/news", "de-de"],
    ["/pt_BR/a", "pt-br"],
    ["/es-419/", "es-419"],
    ["/zh-hant/", "zh-hant"],
  ])("finds the locale of %s", (path, locale) => {
    expect(localeOf(u(path))).toBe(locale);
  });

  it.each(["/", "/news/a", "/go/", "/faq", "/xx/", "/blog/en/"])("finds no locale in %s", (path) => {
    expect(localeOf(u(path))).toBeNull();
  });

  it("gives the path after the locale segment", () => {
    expect(restPath(u("/de/News/a/"))).toBe("news/a");
    expect(restPath(u("/news/a"))).toBe("news/a");
  });

  it("counts the pages for each locale, and the pages without a locale as the default locale", () => {
    expect(countLocales([u("/"), u("/de/"), u("/de/a"), u("/fr/a")])).toEqual([
      { locale: "de", pages: 2 },
      { locale: "default", pages: 1 },
      { locale: "fr", pages: 1 },
    ]);
    expect(countLocales([u("/"), u("/news")])).toEqual([]);
  });
});

describe("confirmedLocales", () => {
  it("does not read country folders on a site in one language as locales", () => {
    const urls = ["/", "/about", "/ca/toronto-office", "/ca/", "/be/brussels-office", "/be/"].map(u);
    expect(confirmedLocales(urls).size).toBe(0);
    expect(countLocales(urls)).toEqual([]);
    expect(localeOf(u("/ca/toronto-office"), confirmedLocales(urls))).toBeNull();
  });

  it("finds two locales when /en/ and /de/ have parallel paths", () => {
    const urls = ["/en/", "/en/news/a", "/en/shop", "/de/", "/de/news/a"].map(u);
    expect([...confirmedLocales(urls)].sort()).toEqual(["de", "en"]);
    expect(countLocales(urls).map((l) => l.locale)).toEqual(["en", "de"]);
  });

  it("finds a locale when the two folders have only the same section", () => {
    expect([...confirmedLocales(["/en/blog/a", "/de/blog/b"].map(u))].sort()).toEqual(["de", "en"]);
  });

  it("accepts a locale segment with a region without confirmation", () => {
    expect(countLocales([u("/de-de/a"), u("/b")]).map((l) => l.locale).sort()).toEqual(["de-de", "default"]);
  });

  it("confirms a bare code that is the language of the start page", () => {
    const urls = ["/", "/it/", "/it/pasta"].map(u);
    expect(countLocales(urls)).toEqual([]);
    expect(countLocales(urls, "it-IT").map((l) => l.locale).sort()).toEqual(["default", "it"]);
  });

  it("reads the lang attribute of the html element", () => {
    expect(htmlLang('<!doctype html><html class="x" lang="de-DE"><head>')).toBe("de-DE");
    expect(htmlLang("<html lang=fr>")).toBe("fr");
    expect(htmlLang("<html><body lang='en'>")).toBeNull();
  });
});

describe("pickBySection: locales", () => {
  it("does not keep a share of the sample for country folders on a site in one language", () => {
    const urls = ["/blog/1", "/blog/2", "/docs/1", "/shop/1", "/ca/toronto-office", "/be/brussels-office"].map(u);
    expect(pickBySection(urls, 3, u("/"))).toEqual([u("/blog/1"), u("/docs/1"), u("/shop/1")]);
  });

  const sections = ["news", "wiki", "forum", "shop", "help", "guides"];
  const urls = ["en", "de", "fr", "es"].flatMap((l) => sections.flatMap((s) => [u(`/${l}/${s}`), u(`/${l}/${s}/1`)]));

  it("keeps about 30% of the sample for the other locales and gives each other locale one page", () => {
    const picked = pickBySection(urls, 9, u("/en/"));
    expect(picked).toHaveLength(9);
    const byLocale = countLocales([u("/en/"), ...picked]);
    expect(byLocale.find((l) => l.locale === "en")?.pages).toBe(7);
    for (const l of ["de", "fr", "es"]) expect(byLocale.find((x) => x.locale === l)?.pages).toBe(1);
  });

  it("chooses the translations of the chosen pages in the other locales", () => {
    const picked = pickBySection(urls, 9, u("/en/"));
    const own = new Set(picked.filter((p) => localeOf(p) === "en").map((p) => restPath(p)));
    for (const p of picked.filter((x) => localeOf(x) !== "en")) expect(own.has(restPath(p))).toBe(true);
  });

  it("treats the pages without a locale segment as the locale of a root start URL", () => {
    const mixed = [u("/a"), u("/b"), u("/c"), u("/d"), u("/de/a"), u("/de/b"), u("/fr/a")];
    const picked = pickBySection(mixed, 4, u("/"));
    expect(picked.slice(0, 2)).toEqual([u("/a"), u("/b")]);
    expect(picked.slice(2)).toEqual([u("/de/a"), u("/fr/a")]);
  });

  it("keeps the old order for a site with one locale", () => {
    const one = ["/en/blog/1", "/en/blog/2", "/en/docs/1", "/en/shop/1"].map(u);
    expect(pickBySection(one, 3, u("/en/"))).toEqual([u("/en/blog/1"), u("/en/docs/1"), u("/en/shop/1")]);
  });
});

describe("geo_score_site: languages", () => {
  it("reports the audited languages and adds a note when no audited page has hreflang links", async () => {
    const paths = ["/en/", "/en/news", "/en/wiki", "/en/forum", "/de/", "/de/news", "/fr/", "/fr/news"];
    stubFetch((url) => {
      const text = (body: string, type: string, status = 200) => new Response(body, { status, headers: { "content-type": type } });
      if (url.pathname === "/robots.txt") return text(`User-agent: *\nAllow: /\nSitemap: ${S}/sitemap.xml\n`, "text/plain");
      if (url.pathname === "/sitemap.xml") {
        const locs = paths.map((p) => `<url><loc>${S}${p}</loc></url>`).join("");
        return text(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs}</urlset>`, "application/xml");
      }
      if (paths.includes(url.pathname)) return text(html(`<h1>${url.pathname}</h1><p>Text.</p>`, `<title>${url.pathname}</title>`), "text/html");
      return text("Not found", "text/plain", 404);
    });
    const r = await geoScoreSite(u("/en/"), {}, { maxPages: 5 });
    expect(r.locales?.map((l) => l.locale).sort()).toEqual(["de", "en", "fr"]);
    expect(r.locales?.find((l) => l.locale === "en")?.pages).toBe(3);
    expect(r.site.notes).toContain(
      "The site has 3 languages but no audited page has hreflang links. Add hreflang links (with x-default) to each language version, so search engines show the correct language.",
    );
    expect(renderSiteMarkdown(r)).toContain("## Languages");
  });
});
