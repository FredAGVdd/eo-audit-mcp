import { describe, expect, it } from "vitest";
import { loadHtml } from "../src/html/parse.js";
import { parseIso8601 } from "../src/iso8601.js";
import { isSchemaOrgContext, MAX_ENTITIES, MAX_VALIDATION, SCHEMA_DATE } from "../src/schema-rules.js";
import { analyzeStructuredData } from "../src/tools/check-structured-data.js";
import { fixture, growthRatio, html, LINEAR, ld } from "./helpers.js";

const PAGE = "https://example.com/blog/post";
const NOW = Date.parse("2026-06-01T00:00:00Z");
const CTX = "https://schema.org";

const analyze = (...objs: unknown[]) =>
  analyzeStructuredData(loadHtml(html("", objs.map(ld).join(""))), PAGE, NOW);
const byId = (r: ReturnType<typeof analyze>, id: string) => r.checks.find((c) => c.id === id);
const issuesFor = (r: ReturnType<typeof analyze>, property: string) => r.validation.filter((v) => v.property === property);

const ARTICLE = {
  "@context": CTX,
  "@type": "BlogPosting",
  headline: "A short headline",
  image: "https://example.com/a.png",
  datePublished: "2026-01-15T09:00:00Z",
  dateModified: "2026-03-02T12:00:00Z",
  author: { "@type": "Person", name: "Jane Doe", url: "https://example.com/jane" },
};
const ORG = {
  "@context": CTX,
  "@type": "Organization",
  name: "Example Co",
  url: "https://example.com/",
  logo: { "@type": "ImageObject", url: "https://example.com/logo.png" },
  sameAs: ["https://www.linkedin.com/company/example", "https://github.com/example"],
};
const CRUMBS = {
  "@context": CTX,
  "@type": "BreadcrumbList",
  itemListElement: [
    { "@type": "ListItem", position: 1, name: "Home", item: "https://example.com/" },
    { "@type": "ListItem", position: 2, name: "Blog", item: "https://example.com/blog/" },
    { "@type": "ListItem", position: 3, name: "Post" },
  ],
};
const FAQ = {
  "@context": CTX,
  "@type": "FAQPage",
  mainEntity: [
    { "@type": "Question", name: "What is GEO?", acceptedAnswer: { "@type": "Answer", text: "An answer." } },
  ],
};
const SITE = { "@context": CTX, "@type": "WebSite", name: "Example", url: "https://example.com/" };

describe("schema property rules: valid entities", () => {
  it("keeps the good fixture fully valid", () => {
    const r = analyzeStructuredData(loadHtml(fixture("good.html")), "https://example.com/blog/geo-guide", NOW);
    expect(r.validation).toEqual([]);
    expect(r.validationTotal).toBe(0);
    expect(byId(r, "schema.props")?.score).toBe(1);
    expect(byId(r, "schema.sameas")?.score).toBe(1);
    expect(byId(r, "schema.context")).toBeUndefined();
  });

  it.each([
    ["Article family", ARTICLE],
    ["Organization", ORG],
    ["BreadcrumbList", CRUMBS],
    ["FAQPage", FAQ],
    ["WebSite", SITE],
  ])("accepts a complete %s", (_, obj) => {
    const r = analyze(obj);
    expect(r.validation).toEqual([]);
    expect(byId(r, "schema.props")?.score).toBe(1);
  });

  it("accepts an author that is an @id reference to a Person in the @graph", () => {
    const r = analyze({
      "@context": CTX,
      "@graph": [
        { "@type": "Person", "@id": "#jane", name: "Jane", sameAs: "https://github.com/jane" },
        { ...ARTICLE, "@context": undefined, author: { "@id": "#jane" } },
      ],
    });
    expect(r.validation).toEqual([]);
  });

  it("does not create a schema.props check when no entity has a rule", () => {
    const r = analyze({ "@context": CTX, "@type": "Thing", name: "x" });
    expect(byId(r, "schema.props")).toBeUndefined();
  });
});

describe("schema property rules: Article", () => {
  it("reports a missing image and a long headline under schema.props", () => {
    const { image: _image, ...rest } = ARTICLE;
    const r = analyze({ ...rest, headline: "x".repeat(111) });
    expect(issuesFor(r, "image")[0]).toMatchObject({ severity: "warning", path: "$[0].image" });
    expect(issuesFor(r, "headline")[0]?.issue).toMatch(/111 characters/);
    expect(byId(r, "schema.props")?.score).toBe(0.5);
  });

  it("does not score the four presence properties again (schema.article.props scores them)", () => {
    const r = analyze({ "@context": CTX, "@type": "Article", image: "https://example.com/a.png" });
    expect(issuesFor(r, "headline")).toHaveLength(1);
    expect(issuesFor(r, "datePublished")).toHaveLength(1);
    expect(byId(r, "schema.article.props")?.score).toBe(0);
    expect(byId(r, "schema.props")?.score).toBe(1);
  });

  it("flags a bare string author as weaker and an author without a name as an error", () => {
    expect(issuesFor(analyze({ ...ARTICLE, author: "Jane" }), "author")[0]?.severity).toBe("warning");
    const r = analyze({ ...ARTICLE, author: [{ "@type": "Person", url: "https://x.dev" }] });
    expect(issuesFor(r, "author")[0]).toMatchObject({ severity: "error", path: "$[0].author[0]" });
    expect(byId(r, "schema.props")?.score).toBe(0);
  });

  it("flags an author with the wrong type and without url or sameAs", () => {
    const r = analyze({ ...ARTICLE, author: { "@type": "Thing", name: "Jane" } });
    expect(issuesFor(r, "author").map((i) => i.issue)).toEqual([
      expect.stringMatching(/Person or Organization/),
      expect.stringMatching(/no url or sameAs/),
    ]);
  });

  it.each(["15/01/2026", "2026-02-30", "2026-01-15T25:00:00Z", "yesterday"])("rejects the date %j", (d) => {
    const r = analyze({ ...ARTICLE, datePublished: d });
    expect(issuesFor(r, "datePublished")[0]).toMatchObject({ severity: "error", path: "$[0].datePublished" });
  });

  it("compares only the calendar dates when one date has no time", () => {
    expect(analyze({ ...ARTICLE, dateModified: "2026-01-15" }).validation).toEqual([]);
    expect(analyze({ ...ARTICLE, datePublished: "2026-03-02", dateModified: "2026-03-02T00:00:00+05:00" }).validation).toEqual([]);
    expect(issuesFor(analyze({ ...ARTICLE, dateModified: "2026-01-14" }), "dateModified")[0]?.issue).toMatch(/earlier than/);
  });

  it("does not flag a date-only value of today as a date in the future", () => {
    expect(analyze({ ...ARTICLE, dateModified: "2026-06-01" }).validation).toEqual([]);
    expect(issuesFor(analyze({ ...ARTICLE, dateModified: "2026-06-03" }), "dateModified")[0]?.issue).toMatch(/future/);
  });

  it("reads a date-time without a time zone as UTC and gives a warning", () => {
    expect(parseIso8601("2026-01-15T10:30:00", SCHEMA_DATE)).toBe(Date.UTC(2026, 0, 15, 10, 30));
    expect(parseIso8601("2026-01-15 10:30", SCHEMA_DATE)).toBe(Date.UTC(2026, 0, 15, 10, 30));
    const r = analyze({ ...ARTICLE, datePublished: "2026-01-15T10:30:00" });
    expect(issuesFor(r, "datePublished")).toEqual([
      expect.objectContaining({ severity: "warning", issue: expect.stringMatching(/Add a time zone offset/) }),
    ]);
  });

  it("gives a warning, not a name error, for an author @id that is not on the page", () => {
    const r = analyze({ ...ARTICLE, author: { "@id": "#ghost" } });
    expect(issuesFor(r, "author")).toEqual([
      expect.objectContaining({ severity: "warning", issue: expect.stringMatching(/refers to @id "#ghost", which is not on this page/) }),
    ]);
  });

  it("resolves an author @id that is after the entity cap", () => {
    const things = Array.from({ length: MAX_ENTITIES + 100 }, () => ({ "@type": "Thing" }));
    const r = analyze({
      "@context": CTX,
      "@graph": [
        { ...ARTICLE, "@context": undefined, author: { "@id": "#late" } },
        ...things,
        { "@type": "Person", "@id": "#late", name: "Late", url: "https://example.com/late" },
      ],
    });
    expect(issuesFor(r, "author")).toEqual([]);
  });

  it("rejects a dateModified before the datePublished", () => {
    const r = analyze({ ...ARTICLE, dateModified: "2025-12-31" });
    expect(issuesFor(r, "dateModified")[0]?.issue).toMatch(/earlier than/);
  });

  it("rejects a date in the future", () => {
    const r = analyze({ ...ARTICLE, dateModified: "2026-07-01T00:00:00Z" });
    expect(issuesFor(r, "dateModified")[0]?.issue).toMatch(/future/);
  });

  it("parses ISO 8601 forms", () => {
    expect(parseIso8601("2026-01-15", SCHEMA_DATE)).toBe(Date.UTC(2026, 0, 15));
    expect(parseIso8601("2026-01-15T09:00:00+02:00", SCHEMA_DATE)).toBe(Date.UTC(2026, 0, 15, 7));
    expect(parseIso8601("2026-01-15T09:00:00.123Z", SCHEMA_DATE)).toBe(Date.UTC(2026, 0, 15, 9, 0, 0, 123));
    expect(parseIso8601(20260115, SCHEMA_DATE)).toBeNull();
  });

  it("validates an Article nested under WebPage.mainEntity with the nested path", () => {
    const r = analyze({ "@context": CTX, "@type": "WebPage", mainEntity: { ...ARTICLE, "@context": undefined, image: "" } });
    expect(issuesFor(r, "image")[0]?.path).toBe("$[0].mainEntity.image");
  });
});

describe("schema property rules: Organization and WebSite", () => {
  it("reports missing recommended properties as warnings", () => {
    const r = analyze({ "@context": CTX, "@type": "Corporation" });
    expect(r.validation.map((v) => [v.property, v.severity])).toEqual([
      ["name", "warning"],
      ["url", "warning"],
      ["logo", "warning"],
      ["sameAs", "warning"],
    ]);
    expect(byId(r, "schema.props")?.score).toBe(0.5);
  });

  it("rejects a relative url and a relative logo", () => {
    const r = analyze({ ...ORG, url: "/", logo: "/logo.png" });
    expect(issuesFor(r, "url")[0]?.severity).toBe("error");
    expect(issuesFor(r, "logo")[0]?.severity).toBe("error");
  });

  it("runs each rule family one time for an entity with two types of the same family", () => {
    const r = analyze({ "@context": CTX, "@type": ["Organization", "Corporation"], name: "X" });
    expect(r.validation.map((v) => v.property)).toEqual(["url", "logo", "sameAs"]);
    expect(r.validationTotal).toBe(3);
    expect(r.validation[0]?.type).toBe("Organization,Corporation");
  });

  it("resolves a logo @id reference and gives a warning for an unknown @id", () => {
    const logo = { "@type": "ImageObject", "@id": "#logo", url: "https://example.com/logo.png" };
    const graph = { "@context": CTX, "@graph": [logo, { ...ORG, "@context": undefined, logo: { "@id": "#logo" } }] };
    expect(analyze(graph).validation).toEqual([]);
    const r = analyze({ ...ORG, logo: { "@id": "#missing" } });
    expect(issuesFor(r, "logo")).toEqual([expect.objectContaining({ severity: "warning", issue: expect.stringMatching(/not on this page/) })]);
  });

  it("limits the length of the type field", () => {
    const types = Array.from({ length: 50 }, (_, i) => `Organization${"x".repeat(100)}${i}`);
    const r = analyze({ "@context": CTX, "@type": ["Organization", ...types] });
    expect(r.validation[0]?.type.length).toBeLessThanOrEqual(120);
  });

  it("accepts a logo as a string URL", () => {
    expect(analyze({ ...ORG, logo: "https://example.com/logo.png" }).validation).toEqual([]);
  });

  it("does not apply Organization rules to an author Organization", () => {
    const r = analyze({ ...ARTICLE, author: { "@type": "Organization", name: "Team", url: "https://example.com/" } });
    expect(r.validation).toEqual([]);
  });

  it("checks WebSite name and url", () => {
    const r = analyze({ "@context": CTX, "@type": "WebSite", url: "example.com" });
    expect(issuesFor(r, "name")[0]?.severity).toBe("warning");
    expect(issuesFor(r, "url")[0]?.severity).toBe("error");
  });
});

describe("schema property rules: BreadcrumbList", () => {
  const list = (items: unknown[]) => analyze({ "@context": CTX, "@type": "BreadcrumbList", itemListElement: items });

  it("needs at least 2 ListItems", () => {
    const r = list([{ "@type": "ListItem", position: 1, name: "Home", item: "https://example.com/" }]);
    expect(r.validation[0]).toMatchObject({ property: "itemListElement", severity: "error", path: "$[0].itemListElement" });
  });

  it("rejects positions that are not 1..n in order", () => {
    const r = list([
      { "@type": "ListItem", position: 1, name: "A", item: "https://example.com/" },
      { "@type": "ListItem", position: 3, name: "B", item: "https://example.com/b" },
    ]);
    expect(r.validation[0]).toMatchObject({ path: "$[0].itemListElement[1].position", severity: "error" });
    expect(r.validation[0]?.issue).toMatch(/is 3, not 2/);
  });

  it("gives a warning for a numeric string position and an error for a text position", () => {
    const item = (position: unknown, i: number) => ({ "@type": "ListItem", position, name: "A", item: `https://example.com/${i}` });
    const numeric = list([item("1", 1), item(2, 2)]);
    expect(numeric.validation).toEqual([
      expect.objectContaining({ path: "$[0].itemListElement[0].position", severity: "warning", issue: expect.stringMatching(/integer/) }),
    ]);
    expect(list([item("one", 1), item(2, 2)]).validation[0]).toMatchObject({ severity: "error" });
    expect(list([item("5", 1), item(2, 2)]).validation[0]).toMatchObject({ severity: "error" });
  });

  it("limits the length of a long position value in the message", () => {
    const r = list([
      { "@type": "ListItem", position: "x".repeat(10_000), name: "A", item: "https://example.com/" },
      { "@type": "ListItem", position: 2, name: "B", item: "https://example.com/b" },
    ]);
    expect(r.validation[0]?.issue.length).toBeLessThan(120);
  });

  it("resolves an item @id reference and gives a warning for an unknown relative @id", () => {
    const r = analyze({
      "@context": CTX,
      "@graph": [
        { "@type": "WebPage", "@id": "#home", url: "https://example.com/", name: "Home" },
        {
          "@type": "BreadcrumbList",
          itemListElement: [
            { "@type": "ListItem", position: 1, item: { "@id": "#home" } },
            { "@type": "ListItem", position: 2, name: "B", item: { "@id": "https://example.com/b" } },
            { "@type": "ListItem", position: 3, name: "C", item: { "@id": "#nowhere" } },
          ],
        },
      ],
    });
    expect(r.validation).toEqual([
      expect.objectContaining({
        path: "$[0].@graph[1].itemListElement[2].item",
        severity: "warning",
        issue: expect.stringMatching(/not on this page/),
      }),
    ]);
  });

  it("needs a name (or item.name) and an absolute item except on the last element", () => {
    const r = list([
      { "@type": "ListItem", position: 1, item: { "@id": "https://example.com/", name: "Home" } },
      { "@type": "ListItem", position: 2, name: "B" },
      { "@type": "ListItem", position: 3, item: "/c" },
    ]);
    expect(r.validation.map((v) => v.path)).toEqual([
      "$[0].itemListElement[1].item",
      "$[0].itemListElement[2].name",
      "$[0].itemListElement[2].item",
    ]);
  });
});

describe("schema property rules: FAQPage", () => {
  it("needs at least one Question", () => {
    const r = analyze({ "@context": CTX, "@type": "FAQPage", mainEntity: [] });
    expect(r.validation[0]).toMatchObject({ property: "mainEntity", severity: "error" });
  });

  it("resolves Question @id references and gives a warning for an unknown @id", () => {
    const r = analyze({
      "@context": CTX,
      "@graph": [
        { "@type": "Question", "@id": "#q1", name: "Why?", acceptedAnswer: { "@id": "#a1" } },
        { "@type": "Answer", "@id": "#a1", text: "Because." },
        { "@type": "FAQPage", mainEntity: [{ "@id": "#q1" }, { "@id": "#q2" }] },
      ],
    });
    expect(r.validation).toEqual([
      expect.objectContaining({
        path: "$[0].@graph[2].mainEntity[1]",
        severity: "warning",
        issue: expect.stringMatching(/"#q2", which is not on this page/),
      }),
    ]);
  });

  it("needs name and acceptedAnswer.text on each Question", () => {
    const r = analyze({
      "@context": CTX,
      "@type": "FAQPage",
      mainEntity: [{ "@type": "Question", acceptedAnswer: { "@type": "Answer" } }, { "@type": "Answer", text: "x" }],
    });
    expect(r.validation.map((v) => v.path)).toEqual([
      "$[0].mainEntity[0].name",
      "$[0].mainEntity[0].acceptedAnswer",
      "$[0].mainEntity[1]",
    ]);
  });
});

describe("schema @context", () => {
  it.each(["https://schema.org", "http://schema.org", "https://schema.org/", "http://schema.org/"])("accepts %s", (c) => {
    expect(isSchemaOrgContext(c)).toBe(true);
    expect(byId(analyze({ ...SITE, "@context": c }), "schema.context")).toBeUndefined();
  });

  it("accepts an array context and an @vocab object", () => {
    expect(isSchemaOrgContext([CTX, { "@language": "en" }])).toBe(true);
    expect(isSchemaOrgContext({ "@vocab": "https://schema.org/" })).toBe(true);
  });

  it.each([
    ["an http @vocab without the end slash", { "@vocab": "http://schema.org" }],
    ["a prefix", { schema: "https://schema.org/" }],
    ["a prefix with @id", { s: { "@id": "http://schema.org/" } }],
    ["an array with a prefix object", ["https://example.org/ctx", { sdo: "https://schema.org/" }]],
    ["the published context document", "https://schema.org/version/latest/schemaorg-current-https.jsonld"],
    ["the docs context document", "https://schema.org/docs/jsonldcontext.jsonld"],
  ])("accepts %s", (_, c) => {
    expect(isSchemaOrgContext(c)).toBe(true);
  });

  it.each([
    ["a prefix to another vocabulary", { ex: "https://example.org/" }],
    ["a schema.org page that is not a vocabulary", { "@vocab": "https://schema.org/Article" }],
    ["a look-alike context document", "https://schema.org.evil.dev/x.jsonld"],
  ])("rejects %s", (_, c) => {
    expect(isSchemaOrgContext(c)).toBe(false);
  });

  it("expands a compact IRI @type with a prefix from the context", () => {
    const r = analyze({ "@context": { s: "https://schema.org/" }, "@type": "s:Organization", name: "X" });
    expect(r.validation.map((v) => v.property)).toEqual(["url", "logo", "sameAs"]);
    expect(byId(r, "schema.context")).toBeUndefined();
    expect(analyze({ "@context": CTX, "@type": "ex:Organization" }).validation).toEqual([]);
  });

  it.each([
    ["missing", undefined],
    ["another vocabulary", "https://example.org/vocab"],
    ["a look-alike host", "https://schema.org.evil.dev/"],
  ])("flags a block with a %s context (high impact)", (_, c) => {
    const r = analyze(SITE, { ...SITE, "@context": c });
    const check = byId(r, "schema.context");
    expect(check).toMatchObject({ impact: "high", score: 0.5 });
    expect(check?.message).toMatch(/1 of 2/);
    expect(r.validation[0]).toMatchObject({ property: "@context", path: "$[1]", severity: "error" });
  });
});

describe("schema sameAs", () => {
  const org = (sameAs: unknown) => analyze({ ...ORG, sameAs });

  it("passes clean external https profiles", () => {
    expect(byId(org(["https://x.com/example"]), "schema.sameas")?.score).toBe(1);
  });

  it.each([
    ["http", "http://twitter.com/example", "warning", /uses http/],
    ["own host", "https://www.example.com/about", "warning", /this site/],
    ["own subdomain", "https://blog.example.com/about", "warning", /this site/],
    ["localhost", "https://localhost/profile", "error", /local host/],
    ["IPv4", "https://10.0.0.1/profile", "error", /IP address/],
    ["IPv6", "https://[2001:db8::1]/profile", "error", /IP address/],
    ["*.localhost", "https://app.localhost/profile", "error", /local host/],
    ["no dot", "https://intranet/profile", "error", /local host/],
    ["relative", "/about", "error", /not a valid URL/],
    ["other protocol", "mailto:hi@example.org", "error", /mailto/],
    ["non-string", 42, "error", /not a URL string/],
  ])("flags %s", (_, url, severity, re) => {
    const r = org(["https://github.com/example", url]);
    const issue = issuesFor(r, "sameAs")[0];
    expect(issue).toMatchObject({ severity, path: "$[0].sameAs[1]" });
    expect(issue?.issue).toMatch(re);
    expect(byId(r, "schema.sameas")).toMatchObject({ category: "seo", impact: "low", score: 0.5 });
  });

  it("flags duplicates (case, www and an end slash do not matter)", () => {
    const r = org(["https://github.com/example", "https://www.GitHub.com/example/"]);
    expect(issuesFor(r, "sameAs")[0]?.issue).toMatch(/duplicate/);
  });

  it("does not create the check when no entity has sameAs", () => {
    expect(byId(analyze(SITE), "schema.sameas")).toBeUndefined();
  });

  it("does not let sameAs issues lower schema.props", () => {
    expect(byId(org(["http://x.com/a"]), "schema.props")?.score).toBe(1);
  });
});

describe("schema validation output and caps", () => {
  it("names the worst entities in the schema.props message", () => {
    const r = analyze({ "@context": CTX, "@graph": [SITE, { "@type": "FAQPage" }, { "@type": "Organization" }] });
    const c = byId(r, "schema.props");
    expect(c?.score).toBeCloseTo(0.5, 2);
    expect(c?.message).toMatch(/^1 of 3 entities have all the recommended properties; 1 has errors and 1 has only warnings \(partial credit\)\. FAQPage: mainEntity has no Question\. Organization: no name, no url, no logo, no sameAs\./);
    expect(c?.message).not.toMatch(/\$\[|errors,|warnings\)/);
  });

  it("limits the length of the worst entities in the schema.props message", () => {
    const longType = `Organization${"x".repeat(5_000)}`;
    const r = analyze({ "@context": CTX, "@graph": [{ "@type": ["Organization", longType], ["k".repeat(5_000)]: { "@type": "FAQPage" } }] });
    expect(byId(r, "schema.props")?.message.length).toBeLessThan(800);
  });

  it("puts errors before warnings", () => {
    const r = analyze({ "@context": CTX, "@type": "Organization", url: "/" });
    expect(r.validation[0]?.severity).toBe("error");
  });

  it("caps the validation list at 50 entries and reports the total", () => {
    const orgs = Array.from({ length: 30 }, () => ({ "@type": "Organization" }));
    const r = analyze({ "@context": CTX, "@graph": orgs });
    expect(r.validation).toHaveLength(MAX_VALIDATION);
    expect(r.validationTotal).toBe(120);
  });

  it("stops at the entity cap and grows linearly on a huge block", () => {
    const graph = (n: number) => ({ "@context": CTX, "@graph": Array.from({ length: n }, () => ({ "@type": "Organization" })) });
    expect(growthRatio(graph, analyze, 1_000)).toBeLessThan(LINEAR);
    const r = analyze(graph(10_000));
    expect(r.validationTotal).toBe(MAX_ENTITIES * 4);
    expect(byId(r, "schema.props")?.message).toMatch(/first 500 entities/);
  });
});
