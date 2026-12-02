import { describe, expect, it } from "vitest";
import { loadHtml } from "../src/html/parse.js";
import { MAX_LOCAL_TEXT, localBusinessFacts } from "../src/local-business.js";
import type { PageType } from "../src/page/page-type.js";
import { problemText } from "../src/schema-rules.js";
import { analyzeStructuredData } from "../src/tools/check-structured-data.js";
import { growthRatio, html, LINEAR, ld } from "./helpers.js";

const CTX = "https://schema.org";
const NOW = Date.parse("2026-06-01T00:00:00Z");
// The other agent adds the page types `event`, `podcast` and `changelog`. A cast keeps this file valid before and after that change.
const analyze = (doc: string, url: string, type?: string) =>
  analyzeStructuredData(loadHtml(doc), url, NOW, type as PageType | undefined);
const missingTypes = (r: ReturnType<typeof analyze>) => r.missingRecommended.map((m) => m.type);
const byId = (r: ReturnType<typeof analyze>, id: string) => r.checks.find((c) => c.id === id);
const crumbs = {
  "@context": CTX,
  "@type": "BreadcrumbList",
  itemListElement: [
    { "@type": "ListItem", position: 1, name: "Home", item: "https://example.com/" },
    { "@type": "ListItem", position: 2, name: "Page" },
  ],
};

const EVENT = {
  "@context": CTX,
  "@type": "EducationEvent",
  name: "A lecture",
  startDate: "2026-11-03T18:30:00-08:00",
  location: { "@type": "Place", name: "Hall", address: { "@type": "PostalAddress", addressLocality: "Springfield" } },
  offers: [{ "@type": "AggregateOffer", lowPrice: "39.19", priceCurrency: "USD", availability: "InStock", url: "https://example.com/e/1" }],
};

describe("event pages", () => {
  const url = "https://example.com/e/lecture-1";

  it("recommends Event markup on an event page without it", () => {
    const r = analyze(html("<p>x</p>", ld(crumbs)), url, "event");
    expect(missingTypes(r)).toContain("Event");
    expect(byId(r, "schema.event")).toMatchObject({ score: 0, category: "seo", impact: "medium" });
    expect(byId(r, "schema.event")?.fix).toMatch(/startDate, location/);
  });

  it("gives full credit to a complete event", () => {
    const r = analyze(html("<p>x</p>", ld(EVENT) + ld(crumbs)), url, "event");
    expect(missingTypes(r)).not.toContain("Event");
    expect(r.event).toEqual({ type: "EducationEvent", problems: [], score: 1 });
    expect(byId(r, "schema.event.props")).toMatchObject({ score: 1, category: "geo" });
  });

  it("names each missing event property in plain words, with partial credit", () => {
    const partial = { ...EVENT, startDate: undefined, location: { "@type": "Place", name: "Hall" }, offers: { "@type": "Offer", price: "0" } };
    const r = analyze(html("<p>x</p>", ld(partial)), url, "event");
    const c = byId(r, "schema.event.props");
    expect(c?.message).toBe("EducationEvent: no startDate, location has no address, offers have no priceCurrency, availability, url.");
    // name 1, startDate 0, location 0, offers 1/4.
    expect(c?.score).toBeCloseTo(0.31, 2);
  });

  it("accepts a VirtualLocation with a url, and rejects a text location", () => {
    const online = { ...EVENT, location: { "@type": "VirtualLocation", url: "https://example.com/live" } };
    expect(analyze(html("", ld(online)), url, "event").event?.problems).toEqual([]);
    const text = { ...EVENT, location: "Springfield" };
    expect(analyze(html("", ld(text)), url, "event").event?.problems).toEqual(["location is text, not a Place with an address"]);
  });

  it("rejects a startDate that is not an ISO 8601 date", () => {
    const r = analyze(html("", ld({ ...EVENT, startDate: "next Friday" })), url, "event");
    expect(r.event?.problems).toEqual(["startDate is not an ISO 8601 date"]);
  });

  it("checks a top-level Event on a page of another type, but not a nested one", () => {
    expect(analyze(html("", ld(EVENT)), "https://example.com/x", "other").event?.type).toBe("EducationEvent");
    const nested = { "@context": CTX, "@type": "WebPage", about: { ...EVENT, "@context": undefined } };
    expect(analyze(html("", ld(nested)), "https://example.com/x", "other").event).toBeNull();
  });

  it("does not ask for Event markup when microdata gives it", () => {
    const doc = html('<div itemscope itemtype="https://schema.org/MusicEvent"><span itemprop="name">Gig</span></div>');
    expect(missingTypes(analyze(doc, url, "event"))).not.toContain("Event");
  });
});

describe("podcast pages", () => {
  const url = "https://example.com/episodes/1/new-beginnings";

  it("recommends PodcastEpisode markup on a podcast page without it", () => {
    const r = analyze(html("<p>x</p>", ld(crumbs)), url, "podcast");
    expect(missingTypes(r)).toContain("PodcastEpisode");
    expect(byId(r, "schema.podcastepisode")).toMatchObject({ score: 0, impact: "low" });
    expect(byId(r, "schema.podcastepisode")?.fix).toMatch(/associatedMedia/);
  });

  it("names PodcastEpisode in the schema.present fix of a page without structured data", () => {
    const r = analyze(html("<p>x</p>"), url, "podcast");
    expect(byId(r, "schema.present")?.fix).toMatch(/PodcastEpisode/);
  });

  it("accepts PodcastEpisode markup", () => {
    const ep = { "@context": CTX, "@type": "PodcastEpisode", name: "E1", url };
    expect(missingTypes(analyze(html("", ld(ep) + ld(crumbs)), url, "podcast"))).not.toContain("PodcastEpisode");
  });
});

describe("changelog pages", () => {
  const url = "https://example.com/en/news/game/patchnotes-2610-14";

  it("does not ask for NewsArticle or Article on a changelog in a news section", () => {
    const r = analyze(html("<h2>Fixes</h2><ul><li>a</li></ul>", ld(crumbs)), url, "changelog");
    expect(missingTypes(r)).not.toContain("NewsArticle");
    expect(missingTypes(r)).not.toContain("Article");
    expect(byId(r, "schema.article")).toBeUndefined();
  });

  it("suggests BreadcrumbList and not NewsArticle when the changelog has no structured data", () => {
    const r = analyze(html("<p>x</p>"), url, "changelog");
    expect(missingTypes(r)).toEqual(["BreadcrumbList"]);
    expect(byId(r, "schema.present")?.fix).toMatch(/BreadcrumbList\. TechArticle is optional\. NewsArticle does not fit release notes\./);
  });
});

describe("local business pages", () => {
  const home = "https://bakery.example/";
  const fix = "Add LocalBusiness JSON-LD (or a subtype such as Bakery or Restaurant) with name, address, telephone, openingHoursSpecification, geo and url.";

  it("recommends LocalBusiness when the title names a bakery and the page shows a street address", () => {
    const doc = html("<p>Pick-up at 600 Guerrero St. in the city.</p>", "<title>Example Bakery – Bread</title>");
    const r = analyze(doc, home, "home");
    expect(missingTypes(r)).toEqual(["LocalBusiness"]);
    expect(byId(r, "schema.present")?.fix).toMatch(/LocalBusiness \(or a subtype such as Bakery or Restaurant\)/);
  });

  it("recommends LocalBusiness in place of Organization when the page has other markup", () => {
    const site = { "@context": CTX, "@type": "WebSite", name: "Shop", url: home };
    const doc = html(
      '<p>Visit us at 12 High Street.</p><a href="tel:+15550100">Call</a><p>Opening hours: 8 to 17.</p>',
      `<title>Example</title>${ld(site)}`,
    );
    const r = analyze(doc, home, "home");
    expect(byId(r, "schema.localbusiness")).toMatchObject({ score: 0, category: "seo", impact: "medium", fix });
    expect(byId(r, "schema.organization")).toBeUndefined();
  });

  it("recommends LocalBusiness for Organization markup with an address and opening hours", () => {
    const org = { "@context": CTX, "@type": "Organization", name: "Cafe", url: home, address: "1 Main Rd", openingHours: "Mo-Fr 08:00-17:00" };
    const r = analyze(html("<p>x</p>", ld(org)), home, "home");
    expect(missingTypes(r)).toContain("LocalBusiness");
  });

  it("recommends LocalBusiness on a contact page with a Google Maps embed and a phone link", () => {
    const doc = html('<iframe src="https://www.google.com/maps/embed?pb=1"></iframe><a href="tel:+15550100">Call</a>', ld(crumbs));
    const r = analyze(doc, "https://shop.example/contact-us", "other");
    expect(missingTypes(r)).toContain("LocalBusiness");
  });

  it.each([
    ["a company home page with Organization markup and an address only", { "@context": CTX, "@type": "Organization", name: "Corp", url: home, address: "1 Main Rd" }, "<p>We make games.</p>"],
    ["a home page with a phone link only", null, '<a href="tel:+15550100">Call</a>'],
    ["a home page with a street address only", null, "<p>Our office is at 5 Market Street.</p>"],
  ])("does not recommend LocalBusiness on %s", (_name, markup, body) => {
    const r = analyze(html(body, `<title>Example</title>${markup ? ld(markup) : ""}`), home, "home");
    expect(missingTypes(r)).not.toContain("LocalBusiness");
  });

  it("does not recommend LocalBusiness when a subtype is present", () => {
    const bakery = { "@context": CTX, "@type": "Bakery", name: "B", url: home, address: "600 Guerrero St" };
    const doc = html("<p>Pick-up at 600 Guerrero St.</p>", `<title>Example Bakery</title>${ld(bakery)}`);
    const r = analyze(doc, home, "home");
    expect(missingTypes(r)).not.toContain("LocalBusiness");
    expect(missingTypes(r)).not.toContain("Organization");
  });

  it("does not examine an article page", () => {
    const doc = html("<p>Pick-up at 600 Guerrero St.</p>", "<title>Example Bakery</title>");
    expect(missingTypes(analyze(doc, "https://bakery.example/blog/bread", "article"))).not.toContain("LocalBusiness");
  });

  it("finds the facts in linear time on hostile text", () => {
    const make = (n: number) => loadHtml(html(`<p>${"1 aaaa bbbb cccc ".repeat(n)}${"mon - ".repeat(n)}</p>`));
    expect(growthRatio(make, localBusinessFacts, 2_000)).toBeLessThan(LINEAR);
    const huge = loadHtml(html(`<p>${"x".repeat(MAX_LOCAL_TEXT)} 600 Guerrero St.</p>`));
    expect(localBusinessFacts(huge).street).toBe(false);
  });
});

describe("microdata", () => {
  it("says that microdata is valid and gives half credit", () => {
    const doc = html('<div itemscope itemtype="http://schema.org/DiscussionForumPosting"><span itemprop="headline">X</span></div>');
    const r = analyze(doc, "https://forum.example/t/topic/1", "discussion");
    const c = byId(r, "schema.present");
    expect(c?.score).toBe(0.5);
    expect(c?.message).toBe(
      "The page uses microdata (DiscussionForumPosting). Microdata is valid. JSON-LD is easier to maintain, and Google recommends it.",
    );
    expect(missingTypes(r)).not.toContain("DiscussionForumPosting");
  });

  it("reads schema.org types with the www host", () => {
    const doc = html('<div itemscope itemtype="https://www.schema.org/Recipe"></div>');
    expect(analyze(doc, "https://example.com/r/1", "recipe").microdataTypes).toEqual(["Recipe"]);
  });
});

describe("breadcrumb items with a relative URL", () => {
  const url = "https://example.com/e/1";
  const list = (item: unknown) => ({
    "@context": CTX,
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Events", item },
      { "@type": "ListItem", position: 2, name: "This event" },
    ],
  });

  it.each([
    ["a relative item string", "/d/events/"],
    ["a relative item @id", { "@id": "/d/events/", name: "Events" }],
    ["a relative @id reference", { "@id": "/d/events/" }],
  ])("gives a warning, not an error, for %s", (_name, item) => {
    const r = analyze(html("", ld(list(item))), url, "event");
    const issue = r.validation.find((v) => v.path.endsWith(".item"));
    expect(issue).toMatchObject({ severity: "warning" });
    expect(issue?.issue).toContain("relative URL. Google resolves it against the page URL, but absolute URLs are safer.");
    expect(byId(r, "schema.props")?.score).toBe(0.5);
    expect(byId(r, "schema.props")?.message).toContain("BreadcrumbList: item is a relative URL.");
  });

  it("keeps an error for an item that is not a URL", () => {
    const r = analyze(html("", ld(list("mailto:a@example.com"))), url, "event");
    expect(r.validation.find((v) => v.path.endsWith(".item"))).toMatchObject({ severity: "error" });
  });
});

describe("plain problem text", () => {
  it("names the property and the problem of an incomplete author", () => {
    const post = {
      "@context": CTX,
      "@type": "DiscussionForumPosting",
      headline: "Bug",
      text: "t",
      datePublished: "2026-01-01T00:00:00Z",
      author: { "@type": "Person", name: "A" },
    };
    const r = analyze(html("", ld(post)), "https://forum.example/t/1", "discussion");
    expect(byId(r, "schema.props")?.message).toContain("DiscussionForumPosting: author has no url or sameAs.");
    expect(byId(r, "schema.props")?.message).not.toMatch(/incomplete|not valid/);
  });

  it.each([
    ["logo", "The logo is missing. Add a logo.", "no logo"],
    ["author", "The author has no url or sameAs. Add a link.", "author has no url or sameAs"],
    ["datePublished", "The datePublished is not an ISO 8601 date. Use the format 2026-01-15T09:00:00Z.", "datePublished is not an ISO 8601 date"],
    ["x", "Something odd.", "x: Something odd"],
  ])("describes a %s issue", (prop, issue, expected) => {
    expect(problemText(prop, issue)).toBe(expected);
  });
});
