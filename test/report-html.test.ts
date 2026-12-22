import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { escapeHtml, jsonForScript, renderHtmlReport, safeHref } from "../src/report/html.js";
import type { ReportModel } from "../src/report/model.js";

const fixture = (name: string): ReportModel =>
  JSON.parse(readFileSync(new URL(`./fixtures/report-model-${name}.json`, import.meta.url), "utf8")) as ReportModel;

/** The inline scripts that the browser runs (not the JSON data block). */
function inlineScripts(html: string): string[] {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((m) => m[1] ?? "");
}

function cspOf(html: string): string {
  const m = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html);
  return m?.[1] ?? "";
}

function dataOf(html: string): unknown {
  const m = /<script type="application\/json" id="data">([\s\S]*?)<\/script>/.exec(html);
  return JSON.parse(m?.[1] ?? "null");
}

describe("renderHtmlReport: site report", () => {
  const model = fixture("site");
  const html = renderHtmlReport(model);

  it("makes one HTML document with all sections", () => {
    expect(html.startsWith("<!doctype html>")).toBe(true);
    for (const id of ["overview", "fixes", "share", "pages", "health", "crawlers", "about"]) {
      expect(html).toContain(`<section id="${id}"`);
      expect(html).toContain(`href="#${id}"`);
    }
  });

  it("stays below the size budget", () => {
    expect(Buffer.byteLength(html)).toBeLessThan(195 * 1024);
  });

  it("makes one card with a unique id for each fix", () => {
    const ids = [...html.matchAll(/<article class="fix card" id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids).toHaveLength(model.fixes.length);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("fix-site-crawlers-answer");
  });

  it("puts the top fixes first, in order of gain", () => {
    const keys = [...html.matchAll(/data-key="([^"]+)"/g)].map((m) => m[1]);
    expect(keys.slice(0, 3)).toEqual(["site:crawlers.answer", "recurring:content.citations", "site:schema.organization"]);
  });

  it("puts small fixes in a closed group and unscored fixes in a separate group", () => {
    expect(html).toMatch(/<details class="fix-group group"><summary>[\s\S]*?Also worth fixing/);
    expect(html).toContain("Reported, not scored");
    const unscored = html.indexOf("Reported, not scored");
    expect(html.indexOf('data-key="site:llms.present"')).toBeGreaterThan(unscored);
  });

  it("keeps all patches closed and shows the placeholder count", () => {
    expect(html).toContain('<details class="patch">');
    expect(html).not.toMatch(/<details class="patch" open/);
    expect(html).toContain("2 placeholders to fill");
    expect(html).toContain('<mark class="todo">TODO: the absolute URL of the logo</mark>');
    for (const kind of ["robots.txt", "html-head", "json-ld", "llms.txt"]) {
      expect(html).toContain(`Show patch · <span class="mono">${kind}</span>`);
    }
  });

  it("shows the first fix of the plan in the hero, with a link to its card", () => {
    const hero = html.slice(html.indexOf('<section id="overview"'), html.indexOf('<section id="fixes"'));
    expect(hero).toContain("Start here");
    expect(hero).toContain('<a class="next-title" href="#fix-site-crawlers-answer">Allow AI answer crawlers');
    expect(hero).toContain(`See all ${model.fixes.length} fixes`);
  });

  it("uses the same fix counts in the tiles, the hero and the fix plan", () => {
    const total = model.fixes.length;
    const unscored = model.fixes.filter((f) => f.unscored).length;
    const onePage = model.fixes.filter((f) => !f.unscored && f.scope === "page").length;
    const top = model.fixes.filter((f) => !f.unscored && f.scope !== "page" && f.gain >= 1).length;
    const small = total - unscored - top - onePage;
    const breakdown = `${top} top fixes · ${onePage} on one page · ${small} small · ${unscored} not scored`;
    expect(html).toContain(`<div class="label">Fixes to do</div><div class="value">${total}</div><div class="hint">${breakdown}</div>`);
    expect(html).toContain(`<b>${total} fixes</b>: ${breakdown}.`);
    expect(html).toContain(`0 of ${total} done`);
    const noSim = renderHtmlReport({ ...model, whatIf: undefined });
    expect(noSim).toContain(`if you do all ${total - unscored} scored fixes`);
    expect(html).not.toContain("worth 1 point or more</div>");
  });

  it("shows the low-confidence note as neutral information with the page count", () => {
    const low = model.pages.filter((p) => p.lowConfidence).length;
    expect(html).toMatch(new RegExp(`<div class="callout" role="note">[\\s\\S]*?GEO is an estimate here\\.</b> ${low} of ${model.pages.length} pages have little text`));
    expect(html.slice(0, html.indexOf('<section id="fixes"'))).not.toContain('class="callout warn"');
  });

  it("puts the access gates that need attention before the gates that pass", () => {
    const statuses = [...html.matchAll(/<details class="gate (\w+)">/g)].map((m) => m[1]);
    expect(statuses[0]).toBe("fail");
    expect(statuses.lastIndexOf("pass")).toBe(statuses.length - 1);
    expect(html).toMatch(/\d of \d need attention/);
  });

  it("counts the page fixes with fixCount and tells how many the row does not show", () => {
    const first = model.pages[0];
    expect(first && first.fixCount > first.fixes.length).toBe(true);
    expect(html).toContain(`data-fixes="${first?.fixCount}"`);
    expect(html).toContain(`+${(first?.fixCount ?? 0) - (first?.fixes.length ?? 0)} more, with a smaller gain`);
  });

  it("shows the failed pages with their error", () => {
    expect(html).toContain("The page answered with HTTP 503 (Service Unavailable) three times.");
    expect(html).toContain('data-failed="1"');
  });

  it("shows every crawler cell state as text, not only as color", () => {
    for (const text of ["Allowed", "Blocked", "Unknown", "Not tested"]) expect(html).toContain(`${text}</span>`);
  });

  it("gives the client data for the done state and the patches", () => {
    const data = dataOf(html) as { storageKey: string; overall: number; fixes: Record<string, { patch: { filename: string } | null }> };
    expect(data.storageKey).toBe(`${model.url}|${model.generatedAt}`);
    expect(data.overall).toBe(62);
    expect(data.fixes["site:crawlers.answer"]?.patch?.filename).toBe("robots.txt");
  });
});

describe("renderHtmlReport: share previews", () => {
  const model = fixture("site");
  const html = renderHtmlReport(model);
  const share = html.slice(html.indexOf('<section id="share"'), html.indexOf('<section id="pages"'));

  it("puts the share section after the fix plan and adds it to the nav", () => {
    expect(html.indexOf('<section id="share"')).toBeGreaterThan(html.indexOf('<section id="fixes"'));
    expect(html).toContain('<a href="#share">Sharing</a>');
    expect(share).toContain("How links look when shared");
  });

  it("loads no image at render time and permits https images in the CSP", () => {
    expect(html).not.toMatch(/<img[^>]*\ssrc=/i);
    const imgs = [...share.matchAll(/<img [^>]*>/g)].map((m) => m[0]);
    expect(imgs.length).toBeGreaterThan(3);
    for (const img of imgs) {
      expect(img).toMatch(/data-src="https:\/\//);
      expect(img).toContain('referrerpolicy="no-referrer"');
      expect(img).toContain('loading="lazy"');
      expect(img).toContain('decoding="async"');
    }
    expect(cspOf(html)).toContain("img-src data: https:;");
  });

  it("gives no data-src to an http image and tells why", () => {
    expect(share).not.toContain('data-src="http:');
    expect(share).toContain("http image — not loaded, also insecure for social networks");
  });

  it("shows one button that loads the images and says that it contacts the image host", () => {
    expect(share.match(/id="img-btn"/g)).toHaveLength(1);
    expect(share).toContain("Load preview images");
    expect(share).toContain("Loading them contacts the servers that host them");
  });

  it("shows a page switcher for many pages, with one tab and one panel for each page", () => {
    expect(share).toContain('role="tablist"');
    expect(share.match(/role="tab"/g)).toHaveLength(model.share.length);
    expect(share.match(/role="tabpanel"/g)).toHaveLength(model.share.length);
  });

  it("uses the card type of X and the status of the og:image check", () => {
    expect(share).toContain('<div class="xl">');
    expect(share).toContain('<div class="xs">');
    expect(share).toContain("X uses twitter:image");
    expect(share).toContain("og:image · Partial");
    expect(share).toContain("og:image not checked");
    expect(share).toContain("No og:image");
  });

  it("shows one panel without a switcher for a page report", () => {
    const page = renderHtmlReport(fixture("page"));
    expect(page).toContain('<section id="share"');
    expect(page).not.toContain('role="tablist"');
  });

  it("has no share section and no nav item when no page has share data", () => {
    const none = renderHtmlReport({ ...model, share: [] });
    expect(none).not.toContain('<section id="share"');
    expect(none).not.toContain('href="#share"');
  });
});

describe("renderHtmlReport: site health and Web Vitals", () => {
  const model = fixture("site");
  const html = renderHtmlReport(model);
  const health = html.slice(html.indexOf('<section id="health"'), html.indexOf('<section id="crawlers"'));

  it("shows the duplicates with the og:image group last", () => {
    expect(health).toContain("Duplicate metadata");
    expect(health.indexOf(">og:image <small>")).toBeGreaterThan(health.indexOf(">Description <small>"));
    expect(health).toContain('<div class="dups weak">');
    expect(health).toContain("4 pages</span>");
  });

  it("shows the internal links of the sample", () => {
    expect(health).toContain(`in this sample of ${model.links?.pagesAnalyzed} pages`);
    for (const label of ["Internal links", "Not linked in sample", "Generic anchors", "Empty anchors", "Broken targets", "Redirects"]) {
      expect(health).toContain(`<div class="l">${label}</div>`);
    }
    expect(health).toContain("<q>Mehr erfahren</q>");
    expect(health).toContain("Most linked pages");
  });

  it("shows the missing hreflang return links, or a good state when there are none", () => {
    const missing = renderHtmlReport({
      ...model,
      hreflang: { pagesWithHreflang: 2, pairsChecked: 2, missingReturn: [{ from: model.url, to: `${model.url}de`, code: "de" }], brokenTargets: [] },
    });
    expect(missing).toContain("1 missing return link");
    expect(missing).not.toContain("All return links present");
    const good = renderHtmlReport({ ...model, hreflang: { pagesWithHreflang: 2, pairsChecked: 2, missingReturn: [], brokenTargets: [] } });
    expect(good).toContain("All return links present");
  });

  it("has no site health section without data and none in a page report", () => {
    const none = renderHtmlReport({ ...model, duplicates: undefined, links: undefined, hreflang: undefined, locales: undefined, rootRedirect: undefined });
    expect(none).not.toContain('<section id="health"');
    expect(none).not.toContain('href="#health"');
    expect(renderHtmlReport(fixture("page"))).not.toContain('<section id="health"');
  });

  it("shows the Core Web Vitals with a text rating and the level note", () => {
    expect(html).toContain("Core Web Vitals");
    expect(html).toContain("Reported, not scored");
    expect(html).toContain("This page has too little traffic for its own data");
    for (const text of ["Good", "Needs improvement", "Poor"]) expect(html).toContain(`${text}</span></div>`);
    const page = renderHtmlReport(fixture("page"));
    expect(page).toContain("Core Web Vitals");
    expect(page).not.toContain("too little traffic");
    expect(renderHtmlReport({ ...model, webVitals: undefined })).not.toContain("Core Web Vitals");
  });
});

describe("renderHtmlReport: fix cards of a site report", () => {
  const model = fixture("site");
  const html = renderHtmlReport(model);
  const fixes = html.slice(html.indexOf('<section id="fixes"'), html.indexOf('<section id="share"'));
  const cardOf = (key: string) => {
    const at = fixes.indexOf(`data-key="${key}"`);
    return fixes.slice(at, fixes.indexOf("</article>", at));
  };

  it("shows the check weight as a secondary pill with a tooltip, not as a severity", () => {
    expect(fixes).not.toContain("severity");
    expect(fixes).not.toContain(">Severity<");
    expect(cardOf("site:crawlers.answer")).toContain("Check weight: high");
    expect(fixes).toContain('title="How much this check counts on one page. The points show the real effect on this report."');
    expect(fixes).toContain('aria-label="Check weight"');
  });

  it("shows the site gain and the mean gain on the affected pages", () => {
    expect(cardOf("recurring:content.citations")).toContain("<b>+6.2</b><span>site pts · avg +9.8 on 8 pages</span>");
    expect(cardOf("page:page.h1")).toContain("<b>+0.2</b><span>site pts · +2.6 on this page</span>");
    expect(cardOf("site:crawlers.answer")).toContain("<b>+18</b><span>pts</span>");
  });

  it("shows each variant of a fix with its own message, fix and pages", () => {
    const card = cardOf("recurring:content.author");
    expect(card).toContain("2 different findings on these pages");
    expect(card).toContain("The blog post shows no author name.");
    expect(card).toContain("The guide names a team");
    expect(card.match(/<li class="var">/g)).toHaveLength(2);
    expect(card).toContain("2 pages</summary>");
    expect(card).not.toContain("Example pages");
    expect(card).not.toContain("4 pages do not name a person");
  });

  it("puts the single-page fixes in a closed group after the top fixes, with the page link", () => {
    const group = fixes.indexOf("Fixes on one page");
    expect(group).toBeGreaterThan(fixes.indexOf("Top fixes"));
    expect(group).toBeLessThan(fixes.indexOf("Also worth fixing"));
    expect(fixes).toMatch(/<details class="fix-group group"><summary>[\s\S]{0,200}Fixes on one page/);
    const card = cardOf("page:schema.localbusiness");
    expect(fixes.indexOf('data-key="page:schema.localbusiness"')).toBeGreaterThan(group);
    expect(card).toContain('<span class="pill">1 page</span>');
    expect(card).toContain(">/stores/berlin</a>");
  });

  it("shows the owner of each fix and a filter for it, and counts the template fixes", () => {
    expect(cardOf("site:crawlers.answer")).toContain('data-owner="server"');
    expect(cardOf("site:crawlers.answer")).toMatch(/<span class="pill own"[^>]*>.*?Server<\/span>/);
    expect(cardOf("recurring:schema.article")).toContain("Templates</span>");
    expect(cardOf("recurring:content.citations")).toContain("Content</span>");
    for (const o of ["content", "template", "server"]) expect(fixes).toContain(`data-filter-owner="${o}"`);
    const templates = model.fixes.filter((f) => f.owner === "template").length;
    expect(fixes).toContain(`${templates} of them are template fixes`);
  });

  it("links every failed check in the Pages table to a fix card", () => {
    const pages = html.slice(html.indexOf('<section id="pages"'), html.indexOf('<section id="health"'));
    const ids = new Set([...html.matchAll(/<article class="fix card" id="([^"]+)"/g)].map((m) => m[1]));
    const items = [...pages.matchAll(/<ul class="pfixes"[\s\S]*?<\/ul>/g)].map((m) => m[0]).join("");
    const rows = items.match(/<li><span>/g) ?? [];
    const links = [...items.matchAll(/<li><span><a href="#([^"]+)">/g)].map((m) => m[1]);
    expect(rows.length).toBeGreaterThan(10);
    expect(links).toHaveLength(rows.length);
    for (const id of links) expect(ids.has(id)).toBe(true);
    expect(pages).toContain('<a href="#fix-page-page-lang">Declare the page language</a>');
    expect(pages).toContain('<a href="#fix-page-page-h1">Use one clear H1 heading</a>');
  });

  it("softens the grade when the score has low confidence", () => {
    const ring = html.slice(html.indexOf('<div class="ring"'), html.indexOf('<div class="hero-main"'));
    expect(ring).toContain('class="grade gc est"');
    expect(ring).toContain("≈ C");
    expect(ring).toContain('<span class="est-cap">estimate</span>');
    const sure = renderHtmlReport({ ...model, scores: { ...model.scores, lowConfidence: false } });
    expect(sure).not.toContain("grade gc est");
    expect(sure).not.toContain('<span class="est-cap">');
  });
});

describe("renderHtmlReport: crawler groups, languages and root redirect", () => {
  const model = fixture("site");
  const html = renderHtmlReport(model);
  const crawlers = html.slice(html.indexOf('<section id="crawlers"'), html.indexOf('<section id="about"'));
  const health = html.slice(html.indexOf('<section id="health"'), html.indexOf('<section id="crawlers"'));

  it("groups the crawlers by purpose in a fixed order", () => {
    const titles = [...crawlers.matchAll(/<span class="cg-t">([^<]+)<\/span>/g)].map((m) => m[1]);
    expect(titles).toEqual(["Search engines", "AI answer engines", "AI fetchers started by a person", "AI training crawlers"]);
    expect(crawlers).toContain("Blocking them does not remove you from AI answers.");
    expect(crawlers.indexOf(">GPTBot<")).toBeGreaterThan(crawlers.indexOf("AI training crawlers"));
    expect(crawlers.indexOf(">ChatGPT-User<")).toBeGreaterThan(crawlers.indexOf("AI fetchers started by a person"));
  });

  it("shows weight dots only for the scored groups", () => {
    const scored = model.crawlers.filter((c) => c.purpose === "search" || c.purpose === "answer").length;
    expect(crawlers.match(/<span class="weight" role="img"/g)).toHaveLength(scored);
    expect(crawlers.match(/Not scored<\/span>/g)).toHaveLength(model.crawlers.length - scored);
  });

  it("shows the languages of the sample and the root redirect chain", () => {
    expect(health).toContain("Languages and root URL");
    expect(health).toContain("<b>en</b>9 pages");
    expect(health).toContain("<b>fr</b>1 page");
    expect(health).toMatch(/<span class="hop">\/<\/span><span class="arrow" aria-hidden="true">→<\/span><span class="code-tag warn">307<\/span><span class="arrow" aria-hidden="true">→<\/span><span class="hop">\/en<\/span>/);
    expect(health).toContain("Check</span>");
    expect(health).toContain("temporary 307");
  });

  it("always shows the hreflang block and warns when many languages have no hreflang links", () => {
    expect(health).toContain("hreflang return links");
    expect(health).toContain("No audited page has hreflang links.");
    expect(health).toContain("The audit found 3 languages (en, de, fr) but no hreflang links.");
    const one = renderHtmlReport({ ...model, locales: [{ locale: "en", pages: 13 }] });
    expect(one).toContain("No audited page has hreflang links.");
    expect(one).not.toContain("but no hreflang links");
    const outside = renderHtmlReport({ ...model, hreflang: { pagesWithHreflang: 3, pairsChecked: 0, missingReturn: [], brokenTargets: [] } });
    expect(outside).toContain("No pair could be checked");
  });

  it("shows the orphan pages in an amber tone, relative to the sample", () => {
    expect(health).toContain("Not linked from other sampled pages");
    expect(health).toContain("(navigation links excluded)");
    expect(health).not.toContain('<span class="cnt bad">2</span>');
  });
});

describe("renderHtmlReport: page report", () => {
  const html = renderHtmlReport(fixture("page"));

  it("has no Pages section and shows the page type with its reason", () => {
    expect(html).not.toContain('<section id="pages"');
    expect(html).not.toContain('href="#pages"');
    expect(html).toContain("<b>article</b>");
    expect(html).toContain("The page has an h1, a long main text with sections and a byline area.");
  });
});

describe("renderHtmlReport: empty states", () => {
  const base = fixture("page");

  it("shows a message when there are no fixes and no crawler data", () => {
    const html = renderHtmlReport({ ...base, fixes: [], crawlers: [], notes: [] });
    expect(html).toContain("Nothing to fix, nice.");
    expect(html).toContain("No crawler data");
  });

  it("renders a report without scores", () => {
    const html = renderHtmlReport({
      ...base,
      scores: { overall: null, geo: null, seo: null, grade: null, lowConfidence: false },
      stats: { pagesAudited: 0, pagesFailed: 1, fixes: 0, potentialScore: null },
    });
    expect(html).toContain("No overall score");
    expect((dataOf(html) as { overall: unknown }).overall).toBeNull();
  });
});

describe("renderHtmlReport: security", () => {
  const evil = '</script><img src=x onerror=alert(1)><script>alert(2)</script>"\'&\u2028\u2029';
  const site = fixture("site");
  const hostile: ReportModel = {
    ...site,
    host: evil,
    url: "javascript:alert(1)",
    generatedAt: evil,
    toolVersion: evil,
    gates: site.gates.map((g) => ({ ...g, label: evil, detail: evil })),
    fixes: site.fixes.map((f) => ({
      ...f,
      key: `${f.key}${evil}`,
      title: evil,
      message: evil,
      fix: evil,
      together: [evil],
      examples: ["javascript:alert(1)", "data:text/html,<b>x</b>", evil],
      owner: evil as ReportModel["fixes"][number]["owner"],
      impact: evil as ReportModel["fixes"][number]["impact"],
      pageGain: 1,
      variants: [
        { message: evil, fix: evil, pages: ["javascript:alert(1)", evil] },
        { message: evil, fix: evil, pages: [`https://x.test/${evil}`] },
      ],
      patch: f.patch ? { ...f.patch, apply: evil, filename: evil, content: `${evil}\nTODO: ${evil}`, placeholders: [`TODO: ${evil}`] } : undefined,
    })),
    pages: site.pages.map((p) => ({ ...p, url: "javascript:alert(1)", path: evil, title: evil, pageType: evil, error: evil, fixes: p.fixes.map((x) => ({ ...x, title: evil })) })),
    crawlers: site.crawlers.map((c, i) => ({
      ...c,
      purpose: (i === 0 ? evil : c.purpose) as ReportModel["crawlers"][number]["purpose"],
      token: evil,
      vendor: evil,
      surface: evil,
      firewallAssessment: evil,
      verified: evil,
    })),
    rootRedirect: {
      chain: [{ url: evil, status: 307 }, { url: "javascript:alert(1)", status: 301 }],
      finalUrl: evil,
      verdict: evil as "warn",
      note: evil,
    },
    locales: [{ locale: evil, pages: 2 }, { locale: "de", pages: 1 }],
    pageType: { type: evil, reason: evil },
    share: [
      { url: "javascript:alert(1)", path: evil, title: evil, description: evil, image: "javascript:alert(1)", twitterImage: `https://x.test/${evil}`, twitterCard: evil, siteName: evil, imageNote: evil, imageStatus: "partial" },
      { url: `https://x.test/${evil}`, path: evil, title: null, description: null, image: "data:image/svg+xml,<svg onload=alert(1)>", twitterImage: null, twitterCard: "summary_large_image", siteName: null, imageNote: null, imageStatus: null },
    ],
    duplicates: [{ field: evil, label: evil, value: evil, pages: ["javascript:alert(1)", evil] }],
    links: {
      pagesAnalyzed: 2,
      internalLinks: 3,
      orphans: ["javascript:alert(1)"],
      genericAnchors: [{ text: evil, count: 2, examples: [{ from: "javascript:alert(1)", to: evil }] }],
      emptyAnchors: 1,
      brokenTargets: [{ to: "javascript:alert(1)", status: evil, from: [evil] }],
      redirectTargets: [{ to: evil, finalUrl: "javascript:alert(1)", from: [evil] }],
      topInlinks: [{ url: "javascript:alert(1)", count: 2 }],
    },
    hreflang: { pagesWithHreflang: 1, pairsChecked: 1, missingReturn: [{ from: evil, to: "javascript:alert(1)", code: evil }], brokenTargets: [] },
    webVitals: { level: "origin", formFactor: evil, period: evil, metrics: [{ name: evil, label: evil, p75: evil, rating: "poor" }] },
    notes: [evil],
    methodology: [evil],
  };
  const html = renderHtmlReport(hostile);

  it("escapes every hostile string", () => {
    // The only img elements are the share image boxes of the renderer, without a src attribute.
    expect(html).not.toMatch(/<img(?! data-src="https:\/\/[^"<>]*" alt="" referrerpolicy="no-referrer" loading="lazy" decoding="async">)/);
    expect(html).not.toContain("onerror=alert(1)>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    // Only the two own scripts and the JSON data block open a script element.
    expect(html.match(/<script/g)).toHaveLength(3);
    expect(html.match(/<\/script>/g)).toHaveLength(3);
  });

  it("uses only known values for the owner, the check weight and the crawler group", () => {
    for (const m of html.matchAll(/data-owner="([^"]*)"/g)) expect(["content", "template", "server"]).toContain(m[1]);
    for (const m of html.matchAll(/data-impact="([^"]*)"/g)) expect(["high", "medium", "low"]).toContain(m[1]);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html.match(/<span class="cg-t">/g)?.length).toBeLessThanOrEqual(4);
  });

  it("loads no image from a hostile share image URL", () => {
    expect(html).not.toMatch(/data-src="(?!https:\/\/)/);
    expect(html).not.toMatch(/data-src="[^"]*[<>]/);
    expect(html).toContain("The image URL is not http or https");
  });

  it("makes no link for a URL that is not http or https", () => {
    expect(html).not.toMatch(/href="\s*javascript:/i);
    expect(html).not.toMatch(/href="\s*data:/i);
    for (const m of html.matchAll(/href="([^"]*)"/g)) expect(m[1]).toMatch(/^(#|https?:)/);
  });

  it("gives each external link the safe rel and target values", () => {
    const links = [...renderHtmlReport(site).matchAll(/<a [^>]*href="https?:[^>]*>/g)].map((m) => m[0]);
    expect(links.length).toBeGreaterThan(5);
    for (const a of links) {
      expect(a).toContain('rel="noopener noreferrer nofollow"');
      expect(a).toContain('target="_blank"');
    }
  });

  it("escapes the JSON data block and keeps the data intact", () => {
    const block = /<script type="application\/json" id="data">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    expect(block).not.toMatch(/[<>&\u2028\u2029]/);
    const data = dataOf(html) as { storageKey: string };
    expect(data.storageKey).toBe(`javascript:alert(1)|${evil}`);
  });

  it("permits only the inline scripts, by their sha256 hash", () => {
    const csp = cspOf(html);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    const scripts = inlineScripts(html);
    expect(scripts).toHaveLength(2);
    for (const s of scripts) {
      const hash = createHash("sha256").update(s, "utf8").digest("base64");
      expect(csp).toContain(`'sha256-${hash}'`);
    }
  });

  it("has no inline event handlers and no external resources", () => {
    const own = renderHtmlReport(site);
    expect(own).not.toMatch(/\son[a-z]+\s*=/i);
    expect(own).not.toMatch(/<link\b/i);
    expect(own).not.toMatch(/\ssrc=/i);
    expect(own).not.toMatch(/url\(\s*['"]?https?:/i);
  });
});

describe("escape helpers", () => {
  it("escapes the HTML special characters", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  });

  it("accepts only http and https URLs", () => {
    expect(safeHref("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(safeHref("http://example.com")).toBe("http://example.com/");
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref(" JavaScript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html,x")).toBeNull();
    expect(safeHref("/relative")).toBeNull();
  });

  it("escapes the characters that can close a script or break a JS parser", () => {
    const out = jsonForScript({ a: "</script>&\u2028\u2029" });
    expect(out).toBe('{"a":"\\u003c/script\\u003e\\u0026\\u2028\\u2029"}');
    expect(JSON.parse(out)).toEqual({ a: "</script>&\u2028\u2029" });
  });
});

describe("renderHtmlReport: what-if simulation", () => {
  const overviewOf = (html: string) => html.slice(html.indexOf('<section id="overview"'), html.indexOf('<section id="fixes"'));
  const cardOf = (html: string) => {
    const start = html.indexOf('<div class="whatif card"');
    return start < 0 ? "" : html.slice(start, html.indexOf('<div class="kpis">', start));
  };

  it("shows no card and keeps the potential tile when the model has no what-if data", () => {
    for (const name of ["page", "site"]) {
      const html = renderHtmlReport({ ...fixture(name), whatIf: undefined });
      expect(html).not.toContain('id="whatif"');
      expect(html).not.toContain("Simulation · nothing changed");
      expect(html).toContain('<div class="label">Potential score</div>');
      expect(html).not.toContain("With the suggested patches");
    }
  });

  it("shows the page card with the scores, the patches and the open writing work", () => {
    const model = fixture("page");
    const w = model.whatIf;
    if (!w) throw new Error("The page fixture has no what-if data");
    const card = cardOf(renderHtmlReport(model));
    expect(card).toContain("What if you paste the patches");
    expect(card).toContain('<span class="pill sim">Simulation · nothing changed</span>');
    expect(card).toContain(`<span class="wi-score now">${model.scores.overall}`);
    expect(card).toContain(`<span class="wi-score after">${w.score}`);
    expect(card).toContain(`+${(w.score ?? 0) - (model.scores.overall ?? 0)} pts`);
    expect(card).toContain(`GEO ${model.scores.geo} → <b>${w.geo}</b>`);
    expect(card).toContain(`SEO ${model.scores.seo} → <b>${w.seo}</b>`);
    expect(card).toContain(`<b>${w.applied.length} patches</b> · <b>${w.placeholders} values</b> to fill`);
    for (const t of w.applied) expect(card).toContain(t);
    expect(card).toContain("Still needs a person:");
    expect(card).toContain("Cite your sources</span><span class=\"gain\">+5.4 pts</span>");
    expect(card).toContain(escapeHtml(w.note));
    expect(card).not.toContain("wi-more");
  });

  it("puts the card in the overview, after the hero and before the tiles", () => {
    const ov = overviewOf(renderHtmlReport(fixture("page")));
    expect(ov.indexOf('id="whatif"')).toBeGreaterThan(ov.indexOf('class="hero card"'));
    expect(ov.indexOf('id="whatif"')).toBeLessThan(ov.indexOf('<div class="kpis">'));
  });

  it("collapses the patch titles after the first five", () => {
    const model = fixture("page");
    const applied = ["P1", "P2", "P3", "P4", "P5", "P6", "P7"];
    const card = cardOf(renderHtmlReport({ ...model, whatIf: { ...model.whatIf!, applied } }));
    expect(card).toContain('<details class="wi-more"><summary>Show 2 more</summary>');
    expect(card.indexOf("P5")).toBeLessThan(card.indexOf("wi-more"));
    expect(card.indexOf("P6")).toBeGreaterThan(card.indexOf("wi-more"));
  });

  it("escapes the patch titles, the open titles and the note", () => {
    const model = fixture("page");
    const bad = '<img src=x onerror="alert(1)">';
    const html = renderHtmlReport({
      ...model,
      whatIf: { ...model.whatIf!, applied: [bad], stillOpen: [{ title: bad, gain: 2 }], note: `${bad} & "note"` },
    });
    const card = cardOf(html);
    expect(card).not.toContain("<img");
    expect(card).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(card).toContain("&amp; &quot;note&quot;");
  });

  it("shows the site card with the page count and the fixes that have no patch", () => {
    const model = fixture("site");
    const card = cardOf(renderHtmlReport(model));
    const open = model.fixes.filter((f) => !f.unscored && !f.patch).length;
    expect(card).toContain(`Over <b>${model.whatIf?.pages} pages</b>`);
    expect(card).toContain(`${open} scored fixes have no patch`);
    expect(card).not.toContain("values</b> to fill");
    expect(card).toContain(escapeHtml(model.whatIf?.note ?? ""));
  });

  it("makes the potential tile show the simulated score, so the overview has one projection", () => {
    for (const name of ["page", "site"]) {
      const model = fixture(name);
      const ov = overviewOf(renderHtmlReport(model));
      const potential = Math.min(100, Math.round((model.scores.overall ?? 0) + (model.stats.potentialScore ?? 0)));
      expect(ov).toContain('With the suggested patches <span class="sim-tag">(simulated)</span>');
      expect(ov).toContain(`<div class="value">${model.whatIf?.score}<small>/ 100</small></div><div class="hint">Nothing changed · about ${potential} with all fixes</div>`);
      expect(ov).not.toContain("Potential score");
    }
  });

  it("labels the fix plan estimate as the result of the ticked fixes", () => {
    const html = renderHtmlReport(fixture("page"));
    expect(html).toContain("Projected from ticked fixes</div>");
    expect(html).not.toContain(">Projected score<");
  });
});
