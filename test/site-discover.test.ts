import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decodeXmlEntities,
  discoverPages,
  linkCandidates,
  MAX_CHILD_SITEMAPS,
  isUtilityPath,
  parseSitemapXml,
  pickBySection,
} from "../src/site/discover.js";
import { fixture, growthRatio, html, LINEAR, stubFetch } from "./helpers.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const SITE = "https://example.com";
const HOME = html('<main><h1>Home</h1><a href="/only-link">Only link</a></main>');

type Route = Response | (() => Response);

function xml(body: string, type = "application/xml"): Response {
  return new Response(body, { headers: { "content-type": type } });
}
function text(body: string, status = 200, type = "text/plain"): Response {
  return new Response(body, { status, headers: { "content-type": type } });
}
function page(body: string, finalUrl?: string): Response {
  const r = new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
  if (finalUrl) Object.defineProperty(r, "url", { value: finalUrl });
  return r;
}
const urlset = (locs: string[]) =>
  `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs
    .map((l) => `<url><loc>${l}</loc></url>`)
    .join("")}</urlset>`;

/** Stub a site. Each key is a path (or a full URL for other hosts). Other paths give 404. Returns the fetched URLs. */
function site(routes: Record<string, Route>): string[] {
  const calls: string[] = [];
  stubFetch((u) => {
    calls.push(u.href);
    const route = routes[u.href] ?? (u.origin === SITE ? routes[u.pathname + u.search] : undefined);
    if (route === undefined) return text("Not found", 404);
    return typeof route === "function" ? route() : route;
  });
  return calls;
}

describe("discoverPages: sitemaps", () => {
  it("reads the sitemap from the Sitemap line of robots.txt", async () => {
    const calls = site({
      "/": page(HOME),
      "/robots.txt": text("User-agent: *\nAllow: /\nSitemap: https://example.com/pages.xml\n"),
      "/pages.xml": xml(fixture("site/urlset.xml")),
    });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r.source).toBe("sitemap");
    expect(r.sitemaps).toEqual(["https://example.com/pages.xml"]);
    expect(r.urls).toEqual([
      "https://example.com/",
      "https://example.com/blog/first-post",
      "https://example.com/blog/second-post",
      "https://example.com/docs/getting-started",
      "https://example.com/about",
    ]);
    expect(r.truncated).toBe(false);
    expect(calls).not.toContain("https://example.com/sitemap.xml");
  });

  it("uses the robotsSitemaps option and does not fetch robots.txt", async () => {
    const calls = site({ "/": page(HOME), "/pages.xml": xml(fixture("site/urlset.xml")) });
    const r = await discoverPages(SITE, {}, { maxPages: 3, robotsSitemaps: ["https://example.com/pages.xml"] });
    expect(r.source).toBe("sitemap");
    expect(calls).not.toContain("https://example.com/robots.txt");
  });

  it("reads the first child sitemaps of a sitemap index and adds a note about the others", async () => {
    const routes: Record<string, Route> = { "/": page(HOME), "/sitemap.xml": xml(fixture("site/index.xml")) };
    for (let k = 1; k <= 7; k++) routes[`/sitemaps/${k}.xml`] = () => xml(urlset([`https://example.com/s${k}/page`]));
    const calls = site(routes);
    const r = await discoverPages(SITE, {}, { maxPages: 20 });
    expect(r.sitemaps).toHaveLength(1 + MAX_CHILD_SITEMAPS);
    expect(r.urls).toHaveLength(1 + MAX_CHILD_SITEMAPS);
    expect(calls).not.toContain("https://example.com/sitemaps/6.xml");
    expect(r.notes.join(" ")).toContain("has 7 sitemaps. The tool read the first 5.");
  });

  it("reads up to 10 sitemaps from robots.txt, before the child sitemaps of an index", async () => {
    const roots = Array.from({ length: 5 }, (_, k) => `https://example.com/sitemap-${k}.xml`);
    const routes: Record<string, Route> = { "/": page(HOME), "/robots.txt": text(roots.map((r) => `Sitemap: ${r}`).join("\n")) };
    // The first sitemap is an index with many children. The other sitemaps have one page each.
    const children = Array.from({ length: 5 }, (_, k) => `https://example.com/child-${k}.xml`);
    routes["/sitemap-0.xml"] = xml(`<sitemapindex>${children.map((c) => `<sitemap><loc>${c}</loc></sitemap>`).join("")}</sitemapindex>`);
    for (let k = 1; k < 5; k++) routes[`/sitemap-${k}.xml`] = () => xml(urlset([`https://example.com/root${k}/page`]));
    for (let k = 0; k < 5; k++) routes[`/child-${k}.xml`] = () => xml(urlset([`https://example.com/child${k}/page`]));
    site(routes);
    const r = await discoverPages(SITE, {}, { maxPages: 20 });
    expect(r.sitemaps.slice(0, 5)).toEqual(roots);
    for (let k = 1; k < 5; k++) expect(r.urls).toContain(`https://example.com/root${k}/page`);
    expect(r.notes.join(" ")).not.toContain("robots.txt declares");
  });

  it("does not read a sitemap index in a sitemap index", async () => {
    site({
      "/": page(HOME),
      "/sitemap.xml": xml('<sitemapindex><sitemap><loc>https://example.com/inner.xml</loc></sitemap></sitemapindex>'),
      "/inner.xml": xml('<sitemapindex><sitemap><loc>https://example.com/deep.xml</loc></sitemap></sitemapindex>'),
      "/deep.xml": xml(urlset(["https://example.com/deep/page"])),
    });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r.urls).not.toContain("https://example.com/deep/page");
    expect(r.notes.join(" ")).toContain("only one level of sitemap indexes");
  });

  it("falls back to /sitemap.xml when robots.txt has no Sitemap line", async () => {
    site({
      "/": page(HOME),
      "/robots.txt": text("User-agent: *\nAllow: /\n"),
      "/sitemap.xml": xml(urlset(["https://example.com/a"])),
    });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r.source).toBe("sitemap");
    expect(r.sitemaps).toEqual(["https://example.com/sitemap.xml"]);
    expect(r.urls).toEqual(["https://example.com/", "https://example.com/a"]);
  });

  it("falls back to /sitemap.xml when the robots.txt sitemap fails", async () => {
    site({
      "/": page(HOME),
      "/robots.txt": text("Sitemap: https://example.com/missing.xml\n"),
      "/sitemap.xml": xml(urlset(["https://example.com/a"])),
    });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r.urls).toEqual(["https://example.com/", "https://example.com/a"]);
    expect(r.notes.join(" ")).toContain("https://example.com/missing.xml returned HTTP 404");
  });

  it("skips a sitemap on another host and adds a note", async () => {
    const calls = site({
      "/": page(HOME),
      "/robots.txt": text("Sitemap: https://cdn.example.net/sitemap.xml\n"),
      "/sitemap.xml": xml(urlset(["https://example.com/a"])),
    });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(calls).not.toContain("https://cdn.example.net/sitemap.xml");
    expect(r.notes.join(" ")).toContain("skipped 1 sitemap from robots.txt on other hosts");
    expect(r.urls).toEqual(["https://example.com/", "https://example.com/a"]);
  });

  it("removes URLs on other hosts and URLs of files that are not HTML", async () => {
    site({
      "/": page(HOME),
      "/sitemap.xml": xml(
        urlset([
          "https://www.example.com/www-page",
          "https://other.example.org/page",
          "ftp://example.com/file",
          "https://example.com/report.PDF",
          "https://example.com/logo.png",
          "https://example.com/feed.xml",
          "https://example.com/kept",
        ]),
      ),
    });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r.urls).toEqual(["https://example.com/", "https://example.com/kept"]);
    const notes = r.notes.join(" ");
    expect(notes).toContain("skipped 2 URLs from the sitemap on other hosts");
    expect(notes).toContain('1 of them differ only in "www."');
    expect(notes).toContain("skipped 3 URLs from the sitemap to files that are not HTML pages");
  });

  it("removes fragments and tracking parameters and keeps the first form of a duplicate", async () => {
    site({
      "/": page(HOME),
      "/sitemap.xml": xml(
        urlset([
          "https://example.com/#intro",
          "https://example.com/a?utm_source=x&amp;id=1#part",
          "https://example.com/a?id=1",
          "https://example.com/b?fbclid=1",
          "https://example.com/b",
          "https://example.com/b/",
        ]),
      ),
    });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r.urls).toEqual(["https://example.com/", "https://example.com/a?id=1", "https://example.com/b", "https://example.com/b/"]);
  });

  it("chooses the pages round-robin by the first path segment", async () => {
    const blog = Array.from({ length: 20 }, (_, k) => `https://example.com/blog/post-${k}`);
    site({
      "/": page(HOME),
      "/sitemap.xml": xml(urlset([...blog, "https://example.com/docs/a", "https://example.com/docs/b", "https://example.com/pricing"])),
    });
    const r = await discoverPages(SITE, {}, { maxPages: 6 });
    expect(r.truncated).toBe(true);
    expect(r.urls).toEqual([
      "https://example.com/",
      "https://example.com/blog/post-0",
      "https://example.com/docs/a",
      "https://example.com/pricing",
      "https://example.com/blog/post-1",
      "https://example.com/docs/b",
    ]);
  });

  it("skips a compressed sitemap with a note", async () => {
    const calls = site({
      "/": page(HOME),
      "/robots.txt": text("Sitemap: https://example.com/sitemap.xml.gz\n"),
      "/sitemap.xml": new Response(new Uint8Array([0x1f, 0x8b, 0x08, 0x00]), { headers: { "content-type": "application/x-gzip" } }),
    });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(calls).not.toContain("https://example.com/sitemap.xml.gz");
    const notes = r.notes.filter((n) => n.includes("does not read compressed sitemaps"));
    expect(notes).toHaveLength(2);
    expect(r.sitemaps).toEqual([]);
  });

  it("ignores a sitemap URL that returns an HTML page (soft 404)", async () => {
    site({ "/": page(HOME), "/sitemap.xml": page(html("<h1>Page not found</h1>")) });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r.sitemaps).toEqual([]);
    expect(r.source).toBe("links");
    expect(r.notes.join(" ")).toContain("returned an HTML page, not XML");
  });

  it("adds a note for a file that is not a sitemap", async () => {
    site({ "/": page(HOME), "/sitemap.xml": xml("<rss><channel><link>https://example.com/a</link></channel></rss>") });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r.notes.join(" ")).toContain("is not a sitemap");
  });

  it("does not throw when a sitemap fetch fails", async () => {
    stubFetch((u) => {
      if (u.pathname === "/") return page(HOME);
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r.source).toBe("links");
    expect(r.notes.join(" ")).toContain("could not fetch the sitemap");
  });
});

describe("parseSitemapXml", () => {
  it("decodes entities and CDATA sections and ignores namespace prefixes", () => {
    const doc =
      '<?xml version="1.0"?><sm:urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9">' +
      "<sm:url><sm:loc> https://example.com/a?x=1&amp;y=2 </sm:loc></sm:url>" +
      "<sm:url><sm:loc><![CDATA[https://example.com/b?x=1&y=2]]></sm:loc></sm:url>" +
      "<sm:url><sm:loc>https://example.com/caf&#233;/&#x41;&lt;&gt;&quot;&apos;</sm:loc></sm:url>" +
      "<sm:url><sm:loc>https://example.com/&bogus;&#0;</sm:loc></sm:url>" +
      "</sm:urlset>";
    const r = parseSitemapXml(doc);
    expect(r.kind).toBe("urlset");
    expect(r.locs).toEqual([
      "https://example.com/a?x=1&y=2",
      "https://example.com/b?x=1&y=2",
      "https://example.com/café/A<>\"'",
      "https://example.com/&bogus;&#0;",
    ]);
  });

  it("reads only the loc elements of url and sitemap elements", () => {
    const r = parseSitemapXml(fixture("site/urlset.xml"));
    expect(r.locs).not.toContain("https://example.com/images/cover.png");
    expect(r.locs).toHaveLength(5);
    expect(parseSitemapXml(fixture("site/index.xml"))).toMatchObject({ kind: "sitemapindex" });
  });

  it("treats element names as case-sensitive and gives no kind for another root", () => {
    expect(parseSitemapXml("<URLSET><url><loc>https://example.com/a</loc></url></URLSET>").kind).toBeNull();
    expect(parseSitemapXml("<urlset><url><LOC>https://example.com/a</LOC></url></urlset>").locs).toEqual([]);
  });

  it("stops at the maximum number of loc elements", () => {
    const r = parseSitemapXml(urlset(["https://example.com/a", "https://example.com/b", "https://example.com/c"]), 2);
    expect(r).toMatchObject({ capped: true, scanned: 2, locs: ["https://example.com/a", "https://example.com/b"] });
  });

  it("ignores a loc that does not end", () => {
    expect(parseSitemapXml("<urlset><url><loc>https://example.com/a").locs).toEqual([]);
  });

  it("decodes entity references in linear time", () => {
    expect(decodeXmlEntities("a&amp;b&c&#x26;")).toBe("a&b&c&");
    const ratio = growthRatio((n) => "&".repeat(n) + "x", decodeXmlEntities, 50_000);
    expect(ratio).toBeLessThan(LINEAR);
  });

  it("scans a large urlset in linear time", () => {
    const make = (n: number) => urlset(Array.from({ length: n }, (_, k) => `https://example.com/p/${k}`));
    const ratio = growthRatio(make, (s) => parseSitemapXml(s, Infinity), 10_000);
    expect(ratio).toBeLessThan(LINEAR);
  });

  it("scans hostile markup in linear time", () => {
    const shapes = [
      (n: number) => "<urlset>" + "<a".repeat(n),
      (n: number) => "<urlset><url><loc>" + "<x>".repeat(n),
      (n: number) => "<urlset>" + "<url>".repeat(n) + "</nope>".repeat(n),
      (n: number) => '<urlset a="' + "<".repeat(n),
    ];
    for (const make of shapes) expect(growthRatio(make, (s) => parseSitemapXml(s, Infinity), 20_000)).toBeLessThan(LINEAR);
  });
});

describe("discoverPages: links and the start page", () => {
  it("uses the links of the start page when no sitemap gives URLs", async () => {
    site({ "/": page(fixture("site/links.html")) });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r.source).toBe("links");
    expect(r.sitemaps).toEqual([]);
    expect(r.urls).toEqual([
      "https://example.com/",
      "https://example.com/products/widget",
      "https://example.com/blog/",
      "https://example.com/blog/a-post",
      "https://example.com/contact",
    ]);
    expect(r.notes.join(" ")).toContain("skipped 1 URL from the start page on other hosts");
  });

  it("gives only the start URL when the site has no sitemap and no links", async () => {
    site({ "/": page(html("<h1>Alone</h1>")) });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r).toMatchObject({ source: "start", urls: ["https://example.com/"], truncated: false });
    expect(r.notes.join(" ")).toContain("found no other page URLs");
  });

  it("uses a start page from the caller and does not fetch it again", async () => {
    const calls = site({});
    const r = await discoverPages(SITE, {}, {
      maxPages: 10,
      startPage: { finalUrl: "https://example.com/", body: fixture("site/links.html") },
    });
    expect(calls).not.toContain("https://example.com/");
    expect(r.source).toBe("links");
  });

  it("uses the final URL and host after a redirect of the start page", async () => {
    stubFetch((u) => {
      if (u.href === "https://example.com/") return page(HOME, "https://www.example.com/en");
      if (u.href === "https://www.example.com/sitemap.xml") {
        return xml(urlset(["https://www.example.com/en/a", "https://example.com/apex-page"]));
      }
      return text("Not found", 404);
    });
    const r = await discoverPages("example.com", {}, { maxPages: 10 });
    expect(r.urls).toEqual(["https://www.example.com/en", "https://www.example.com/en/a"]);
    expect(r.sitemaps).toEqual(["https://www.example.com/sitemap.xml"]);
  });

  it("throws the error of the start page", async () => {
    site({});
    await expect(discoverPages(SITE, {}, { maxPages: 10 })).rejects.toMatchObject({ code: "HTTP_ERROR" });
  });

  it("has no page maximum, clamps a low maxPages and sets the truncated flag", async () => {
    const many = Array.from({ length: 80 }, (_, k) => `https://example.com/s${k}/page`);
    site({ "/": () => page(HOME), "/sitemap.xml": () => xml(urlset(many)) });
    const big = await discoverPages(SITE, {}, { maxPages: 500 });
    expect(big.urls).toHaveLength(81);
    expect(big.truncated).toBe(false);
    const part = await discoverPages(SITE, {}, { maxPages: 60 });
    expect(part.urls).toHaveLength(60);
    expect(part.truncated).toBe(true);
    const small = await discoverPages(SITE, {}, { maxPages: 0 });
    expect(small.urls).toEqual(["https://example.com/"]);
    expect(small.truncated).toBe(true);
    const fits = await discoverPages(SITE, {}, { maxPages: 2.7 });
    expect(fits.urls).toHaveLength(2);
  });

  it("extracts the links of a page with many links in linear time", () => {
    const make = (n: number) => html(Array.from({ length: n }, (_, k) => `<a href="/s${k % 50}/p${k}">x</a>`).join(""));
    const ratio = growthRatio(make, (body) => linkCandidates(body, "https://example.com/"), 1_000);
    expect(ratio).toBeLessThan(LINEAR);
  });
});

describe("pickBySection", () => {
  it("keeps the order when all URLs fit", () => {
    expect(pickBySection(["https://example.com/a/1", "https://example.com/a/2"], 5)).toEqual([
      "https://example.com/a/1",
      "https://example.com/a/2",
    ]);
  });

  it("groups by the first two segments when all URLs share the first segment", () => {
    const urls = ["/en/blog/1", "/en/blog/2", "/en/blog/3", "/en/docs/1", "/en/shop/1"].map((p) => `https://example.com${p}`);
    expect(pickBySection(urls, 3)).toEqual(["https://example.com/en/blog/1", "https://example.com/en/docs/1", "https://example.com/en/shop/1"]);
  });

  it("puts the URLs in the language of the start URL first and keeps a share for the other languages", () => {
    const urls = ["/de/a", "/fr/a", "/en/a", "/es/a", "/en/blog/1", "/en/docs/1"].map((p) => `https://example.com${p}`);
    // 5 pages with the start page: 3 in English, 2 in the other languages in turn.
    expect(pickBySection(urls, 4, "https://example.com/en")).toEqual([
      "https://example.com/en/a",
      "https://example.com/en/blog/1",
      "https://example.com/de/a",
      "https://example.com/fr/a",
    ]);
    expect(pickBySection(urls, 3)).toEqual(["https://example.com/de/a", "https://example.com/fr/a", "https://example.com/en/a"]);
  });
});

describe("discoverPages: scheme, host form and the URL budget", () => {
  it("keeps only the URLs with the scheme of the start page and adds a note", async () => {
    site({
      "/": page(HOME),
      "/sitemap.xml": xml(urlset(["http://example.com/", "http://example.com/a", "https://example.com/a", "https://example.com/b"])),
    });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r.urls).toEqual(["https://example.com/", "https://example.com/a", "https://example.com/b"]);
    expect(r.notes.join(" ")).toContain("skipped 2 URLs from the sitemap that do not use https, the scheme of the start page.");
  });

  it("compares hosts without one trailing dot", async () => {
    stubFetch((u) => {
      if (u.pathname === "/" && u.hostname === "example.com.") return page(HOME, "https://example.com./");
      if (u.pathname === "/sitemap.xml") return xml(urlset(["https://example.com/", "https://example.com/a", "https://example.com./b"]));
      return text("Not found", 404);
    });
    const r = await discoverPages("https://example.com./", {}, { maxPages: 10 });
    expect(r.source).toBe("sitemap");
    expect(r.urls).toEqual(["https://example.com./", "https://example.com/a", "https://example.com./b"]);
  });

  it("does not count image loc elements against the URL budget", async () => {
    const images = Array.from({ length: 50_001 }, (_, k) => `<image:image><image:loc>https://example.com/i/${k}.png</image:loc></image:image>`);
    const doc = `<urlset><url><loc>https://example.com/first</loc>${images.join("")}</url><url><loc>https://example.com/last</loc></url></urlset>`;
    const parsed = parseSitemapXml(doc);
    expect(parsed).toMatchObject({ capped: false, scanned: 2, locs: ["https://example.com/first", "https://example.com/last"] });

    site({ "/": page(HOME), "/sitemap.xml": xml(doc) });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r.urls).toEqual(["https://example.com/", "https://example.com/first", "https://example.com/last"]);
    expect(r.notes.join(" ")).not.toContain("page or sitemap URLs");
  });

  it("scans many image loc elements in linear time", () => {
    const make = (n: number) =>
      `<urlset><url><loc>https://example.com/a</loc>${"<image:image><image:loc>https://example.com/i.png</image:loc></image:image>".repeat(n)}</url></urlset>`;
    expect(growthRatio(make, (s) => parseSitemapXml(s), 10_000)).toBeLessThan(LINEAR);
  });
});

describe("discoverPages: robots.txt rules", () => {
  const pages = ["/hidden", "/promo", "/private/x", "/private/open", "/blog/a", "/docs/a?session=1", "/docs/b"].map(
    (p) => `https://example.com${p}`,
  );
  const rules = [
    "User-agent: *",
    "Disallow: /",
    "",
    "User-agent: Googlebot",
    "Disallow: /hidden",
    "Disallow: /promo",
    "Disallow: /private/",
    "Allow: /private/open",
    "Disallow: /*?session=",
    "Sitemap: https://example.com/pages.xml",
  ].join("\n");

  it("skips the URLs that robots.txt disallows for Googlebot and adds a note", async () => {
    site({ "/": page(HOME), "/robots.txt": text(rules), "/pages.xml": xml(urlset(pages)) });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r.urls).toEqual(["https://example.com/", "https://example.com/private/open", "https://example.com/blog/a", "https://example.com/docs/b"]);
    expect(r.truncated).toBe(false);
    expect(r.notes.join(" ")).toContain("skipped 4 URLs that robots.txt disallows for Googlebot.");
  });

  it("uses the robotsTxt option for the rules", async () => {
    const calls = site({ "/": page(HOME), "/pages.xml": xml(urlset(pages)) });
    const r = await discoverPages(SITE, {}, { maxPages: 2, robotsTxt: rules });
    expect(calls).not.toContain("https://example.com/robots.txt");
    // The first round takes one URL of each section. robots.txt disallows /hidden, /promo and /private/x.
    expect(r.urls).toEqual(["https://example.com/", "https://example.com/blog/a"]);
    expect(r.truncated).toBe(true);
  });

  it("never removes the start URL", async () => {
    site({ "/": page(HOME), "/pages.xml": xml(urlset(pages)) });
    const r = await discoverPages(SITE, {}, { maxPages: 10, robotsTxt: "User-agent: *\nDisallow: /\nSitemap: https://example.com/pages.xml" });
    expect(r.urls).toEqual(["https://example.com/"]);
    expect(r.source).toBe("sitemap");
    expect(r.truncated).toBe(false);
    expect(r.notes.join(" ")).toContain("skipped 7 URLs that robots.txt disallows for Googlebot.");
  });

  it("selects pages in linear time when robots.txt disallows most URLs", () => {
    const groups = (n: number) => Array.from({ length: n }, (_, k) => `https://example.com/s${k}/p`);
    const accept = (u: string) => u.endsWith("/never");
    expect(growthRatio(groups, (urls) => pickBySection(urls, 49, undefined, accept), 2_000)).toBeLessThan(LINEAR);
  });
});

describe("discoverPages: utility pages", () => {
  const posthog = [
    "/",
    "/product-analytics",
    "/thanks",
    "/request-received",
    "/blog/a-post",
    "/service-error",
    "/notes/test-note",
    "/docs/errors-and-warnings",
  ].map((p) => `https://example.com${p}`);

  it("skips the utility pages of a sitemap and adds one note with examples", async () => {
    site({ "/": page(HOME), "/robots.txt": text("Sitemap: https://example.com/pages.xml"), "/pages.xml": xml(urlset(posthog)) });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r.urls).toEqual([
      "https://example.com/",
      "https://example.com/product-analytics",
      "https://example.com/blog/a-post",
      "https://example.com/docs/errors-and-warnings",
    ]);
    expect(r.truncated).toBe(false);
    const notes = r.notes.filter((n) => n.includes("utility pages"));
    expect(notes).toEqual(["The tool skipped 4 URLs that look like utility pages, for example /thanks, /request-received, /service-error."]);
  });

  it("skips the utility pages of the start page links", async () => {
    const body = html('<main><a href="/login">Log in</a><a href="/pricing">Pricing</a><a href="/cart/">Cart</a></main>');
    site({ "/": page(body) });
    const r = await discoverPages(SITE, {}, { maxPages: 10 });
    expect(r.source).toBe("links");
    expect(r.urls).toEqual(["https://example.com/", "https://example.com/pricing"]);
    expect(r.notes).toContain("The tool skipped 2 URLs that look like utility pages, for example /login, /cart/.");
  });

  it("never skips the start URL", async () => {
    site({ "/thanks": page(HOME), "/pages.xml": xml(urlset(["https://example.com/thanks", "https://example.com/about"])) });
    const r = await discoverPages(`${SITE}/thanks`, {}, { maxPages: 10, robotsTxt: "Sitemap: https://example.com/pages.xml" });
    expect(r.urls).toEqual(["https://example.com/thanks", "https://example.com/about"]);
    expect(r.notes.join(" ")).not.toContain("utility pages");
  });

  it.each([
    "/thanks",
    "/thank-you-for-your-order",
    "/Request-Received/",
    "/notes/test-note",
    "/test",
    "/service-error",
    "/error",
    "/404",
    "/success",
    "/account",
    "/login.html",
    "/docs/search",
    "/admin/users",
    "/wp-admin/edit.php",
    "/staging/home",
    "/blog/preview/my-post",
    "/confirmation",
    "/order/confirm",
  ])("finds the utility page %s", (path) => {
    expect(isUtilityPath(path)).toBe(true);
  });

  it.each([
    "/",
    "/blog/testing-guide",
    "/docs/errors-and-warnings",
    "/error-handling",
    "/account-based-marketing",
    "/search-engine-optimization",
    "/search/results-page",
    "/success-stories",
    "/checkout-optimization",
    "/blog/thanksgiving-recipes",
    "/contest",
    "/forum/thread/confirmation-of-the-new-alliance-rules",
    "/forum/test-of-strength-in-season-12",
    "/thanks-to-all-players-for-a-great-first-season",
  ])("keeps the content page %s", (path) => {
    expect(isUtilityPath(path)).toBe(false);
  });
});
