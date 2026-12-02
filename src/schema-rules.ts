/**
 * Property rules for schema.org JSON-LD entities.
 *
 * The rules follow the Google Search Central structured-data documents and schema.org.
 * Google lists no mandatory properties for Article and Organization, so a missing property
 * is a "warning" and a malformed value is an "error".
 *
 * All functions are linear in the size of the input. The rules examine only the first `MAX_ENTITIES` typed entities.
 */

import { cap } from "./text.js";
import { parseIso8601, type IsoOptions } from "./iso8601.js";
import { isObject, type JsonObject } from "./json.js";
import { hostOf, isLocalOrIpHost, registrableDomain, siteKey } from "./url.js";

/**
 * schema.org types that satisfy each recommendation (subtypes included).
 * ARTICLE_TYPES is Article and all its schema.org subtypes, also SocialMediaPosting and DiscussionForumPosting.
 */
export const ARTICLE_TYPES: ReadonlySet<string> = new Set([
  "Article",
  "AdvertiserContentArticle",
  "NewsArticle",
  "AnalysisNewsArticle",
  "AskPublicNewsArticle",
  "BackgroundNewsArticle",
  "OpinionNewsArticle",
  "ReportageNewsArticle",
  "ReviewNewsArticle",
  "Report",
  "SatiricalArticle",
  "ScholarlyArticle",
  "MedicalScholarlyArticle",
  "SocialMediaPosting",
  "BlogPosting",
  "LiveBlogPosting",
  "DiscussionForumPosting",
  "TechArticle",
  "APIReference",
]);
/** The Article subtypes of a forum thread. Google reads author, datePublished and text, not an image. */
export const DISCUSSION_TYPES: ReadonlySet<string> = new Set(["DiscussionForumPosting"]);
/**
 * LocalBusiness and the schema.org subtypes that small sites use most. The list is not complete,
 * but each type in it is a LocalBusiness.
 */
export const LOCAL_BUSINESS_TYPES: ReadonlySet<string> = new Set([
  "LocalBusiness",
  "AnimalShelter",
  "AutomotiveBusiness",
  "AutoRepair",
  "Bakery",
  "BarOrPub",
  "BeautySalon",
  "BookStore",
  "Brewery",
  "CafeOrCoffeeShop",
  "ChildCare",
  "ClothingStore",
  "Dentist",
  "DryCleaningOrLaundry",
  "EntertainmentBusiness",
  "FastFoodRestaurant",
  "FinancialService",
  "Florist",
  "FoodEstablishment",
  "GroceryStore",
  "HairSalon",
  "HealthAndBeautyBusiness",
  "HealthClub",
  "HomeAndConstructionBusiness",
  "Hotel",
  "IceCreamShop",
  "LegalService",
  "LodgingBusiness",
  "MedicalBusiness",
  "MedicalClinic",
  "Optician",
  "Pharmacy",
  "Physician",
  "ProfessionalService",
  "RealEstateAgent",
  "Restaurant",
  "SportsActivityLocation",
  "Store",
  "TravelAgency",
  "Winery",
]);
export const ORGANIZATION_TYPES: ReadonlySet<string> = new Set([
  "Organization",
  "Corporation",
  "NewsMediaOrganization",
  "OnlineStore",
  "OnlineBusiness",
  "EducationalOrganization",
  "NGO",
  "GovernmentOrganization",
  ...LOCAL_BUSINESS_TYPES,
]);
const AUTHOR_TYPES = new Set(["Person", ...ORGANIZATION_TYPES]);

/** The maximum number of typed entities that the rules examine. */
export const MAX_ENTITIES = 500;
/** The maximum number of validation entries in a report. */
export const MAX_VALIDATION = 50;
/** The maximum headline length that Google recommends. */
export const MAX_HEADLINE = 110;
const MAX_DEPTH = 20;
/** Clock tolerance for "date in the future" (time zones). */
const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;

export interface ValidationIssue {
  type: string;
  path: string;
  property: string;
  issue: string;
  severity: "error" | "warning";
}

/** An issue with a tag for the check that scores it. `scope` tells which check scores the issue. */
interface ScoredIssue extends ValidationIssue {
  /** `props` = schema.props, `article` = schema.article.props (not scored again), `sameas` = schema.sameas. */
  scope: "props" | "article" | "sameas";
}

export interface ParsedBlock {
  /** The index of the script element (the same as `JsonLdBlock.index`). */
  index: number;
  parsed: unknown;
}

export interface EntityResult {
  type: string;
  path: string;
  /** The property that holds the entity, for example "publisher", or "" at the top level and in an @graph. */
  role: string;
  errors: number;
  warnings: number;
  /** Short descriptions of the scored issues, one for each property, for example "no logo". */
  problems: string[];
}

export interface SchemaValidation {
  /** The issues, errors first, capped at `MAX_VALIDATION`. */
  validation: ValidationIssue[];
  validationTotal: number;
  /** Blocks that have a schema.org `@context`, and all parsed blocks. */
  context: { ok: number; total: number; bad: number[] };
  /** Entities that have a rule (Article family, Organization family, BreadcrumbList, FAQPage, WebSite). */
  entities: EntityResult[];
  /** The mean entity score for schema.props, or null when no entity has a rule. */
  propsScore: number | null;
  /** sameAs URLs that pass, and all sameAs URLs. */
  sameAs: { ok: number; total: number };
  /** True when the walk stopped at `MAX_ENTITIES`. */
  capped: boolean;
}

interface Node {
  obj: JsonObject;
  path: string;
  types: string[];
  /** The property name that holds this object, or "" at the top level. */
  key: string;
  /** The compact IRI prefixes that map to schema.org in the block of this object. */
  px: ReadonlySet<string>;
}

/** The data that the rules share for one page. */
interface Ctx {
  byId: Map<string, JsonObject>;
  now: number;
  px: ReadonlySet<string>;
  /** The URL of the page. A relative URL resolves against it. */
  pageUrl: string;
}

/** The maximum number of `@type` values in the `type` field of an issue. */
const MAX_TYPES_SHOWN = 5;
/** The maximum length of the `type` field of an issue. */
const MAX_TYPE_LABEL = 120;

/** A short label for a list of types. The values come from the page, so the label has a length limit. */
export function typeLabel(types: string[]): string {
  const more = types.length > MAX_TYPES_SHOWN ? ",…" : "";
  return cap(types.slice(0, MAX_TYPES_SHOWN).join(",") + more, MAX_TYPE_LABEL);
}

type Family = "article" | "organization" | "breadcrumb" | "faq" | "website";

/** The rule families for a node. Each family occurs one time, also when two types match it. */
function familiesOf(n: Node): Set<Family> {
  const out = new Set<Family>();
  for (const t of n.types) {
    if (ARTICLE_TYPES.has(t)) out.add("article");
    else if (ORGANIZATION_TYPES.has(t) && n.key !== "author") out.add("organization");
    else if (t === "BreadcrumbList") out.add("breadcrumb");
    else if (t === "FAQPage") out.add("faq");
    else if (t === "WebSite") out.add("website");
  }
  return out;
}

export function validateSchema(blocks: ParsedBlock[], pageUrl: string, now = Date.now()): SchemaValidation {
  const issues: ScoredIssue[] = [];
  const context = { ok: 0, total: 0, bad: [] as number[] };
  for (const b of blocks) {
    context.total++;
    if (blockHasContext(b.parsed)) context.ok++;
    else {
      context.bad.push(b.index);
      issues.push({
        type: "(block)",
        path: `$[${b.index}]`,
        property: "@context",
        issue: 'The block has no schema.org @context. Set "@context" to "https://schema.org". Consumers ignore the block otherwise.',
        severity: "error",
        scope: "props",
      });
    }
  }

  const { nodes, capped, byId } = collect(blocks);
  const pageHost = registrableDomain(hostOf(pageUrl) ?? "");
  const entities: EntityResult[] = [];
  let scoreSum = 0;
  const sameAs = { ok: 0, total: 0 };

  for (const n of nodes) {
    if (isReference(n.obj)) continue;
    const local: ScoredIssue[] = [];
    const type = typeLabel(n.types);
    const add = (property: string, issue: string, severity: ScoredIssue["severity"], scope: ScoredIssue["scope"] = "props", sub = "") =>
      local.push({ type, path: `${n.path}.${property}${sub}`, property, issue, severity, scope });
    const ctx: Ctx = { byId, now, px: n.px, pageUrl };

    const families = familiesOf(n);
    if (families.has("article")) articleRules(n.obj, add, ctx, n.types.some((t) => DISCUSSION_TYPES.has(t)));
    if (families.has("organization")) organizationRules(n.obj, add, ctx);
    if (families.has("breadcrumb")) breadcrumbRules(n.obj, add, ctx);
    if (families.has("faq")) faqRules(n.obj, add, ctx);
    if (families.has("website")) websiteRules(n.obj, add);
    if (n.obj.sameAs !== undefined) {
      const r = sameAsRules(n.obj.sameAs, pageHost, add);
      sameAs.ok += r.ok;
      sameAs.total += r.total;
    }
    for (const i of local) issues.push(i);
    if (!families.size) continue;
    const scored = local.filter((i) => i.scope === "props");
    const errors = scored.filter((i) => i.severity === "error").length;
    const warnings = scored.length - errors;
    // 1 = clean, 0.5 = only warnings (recommended properties), 0 = at least one error.
    scoreSum += errors ? 0 : warnings ? 0.5 : 1;
    entities.push({ type, path: n.path, role: roleOf(n.key), errors, warnings, problems: problemsOf(scored) });
  }

  // Errors first. The sort is stable, so the walk order stays the same inside each severity.
  const sorted = issues.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1));
  return {
    validation: sorted.slice(0, MAX_VALIDATION).map(({ scope: _scope, ...rest }) => rest),
    validationTotal: sorted.length,
    context,
    entities,
    propsScore: entities.length ? scoreSum / entities.length : null,
    sameAs,
    capped,
  };
}

/** The maximum number of problems for one entity in `EntityResult.problems`. */
const MAX_PROBLEMS = 5;
/** The maximum length of a role label. The property name comes from the page. */
const MAX_ROLE = 40;

/** The property that holds an entity. A top-level entity and an @graph member have no role. */
function roleOf(key: string): string {
  return key === "" || key === "@graph" ? "" : cap(key, MAX_ROLE);
}

/** The maximum length of one problem description. */
const MAX_PROBLEM = 120;

/**
 * One short description for each property with a scored issue. An error wins over a warning.
 * The description names the property and the problem:
 * - "no logo": a recommended property is missing.
 * - "author has no url or sameAs": the first sentence of the issue, without "The" at the start.
 */
function problemsOf(issues: ScoredIssue[]): string[] {
  const byProp = new Map<string, { text: string; error: boolean }>();
  for (const i of issues) {
    const prop = cap(i.property, MAX_ROLE);
    const prev = byProp.get(prop);
    const error = i.severity === "error";
    if (prev !== undefined && (prev.error || !error)) continue;
    byProp.set(prop, { text: problemText(prop, i.issue), error });
  }
  return [...byProp.values()].map((p) => p.text).slice(0, MAX_PROBLEMS);
}

/** "The author has no url or sameAs. Add a link." becomes "author has no url or sameAs". */
export function problemText(prop: string, issue: string): string {
  const end = issue.indexOf(". ");
  const first = (end < 0 ? issue : issue.slice(0, end)).replace(/\.$/, "");
  if (/^The \S+ is missing$/.test(first)) return `no ${prop}`;
  const text = first.startsWith("The ") ? first.slice(4) : `${prop}: ${first}`;
  return cap(text, MAX_PROBLEM);
}

// ---------- walk ----------

const DEFAULT_PREFIXES: ReadonlySet<string> = new Set(["schema"]);

/** One `@type` value without the schema.org namespace: `https://schema.org/Article` and `schema:Article` become `Article`. */
function expandType(t: string, px: ReadonlySet<string>): string {
  const full = t.replace(/^https?:\/\/schema\.org\//i, "");
  if (full !== t) return full;
  const colon = t.indexOf(":");
  if (colon > 0 && px.has(t.slice(0, colon))) return t.slice(colon + 1);
  return t;
}

/** The `@type` values of an object. `px` holds the compact IRI prefixes that map to schema.org. */
export function typesOf(e: JsonObject, px: ReadonlySet<string> = DEFAULT_PREFIXES): string[] {
  const t = e["@type"];
  const list = Array.isArray(t) ? t : t === undefined ? [] : [t];
  return list.filter((x): x is string => typeof x === "string").map((x) => expandType(x, px));
}

/** The compact IRI prefixes that map to schema.org in the top-level contexts of a block. `schema` is always one. */
export function schemaPrefixes(parsed: unknown): Set<string> {
  const out = new Set(DEFAULT_PREFIXES);
  for (const x of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!isObject(x)) continue;
    const c = x["@context"];
    for (const item of Array.isArray(c) ? c : [c]) {
      if (!isObject(item)) continue;
      for (const k of Object.keys(item)) if (!k.startsWith("@") && isSchemaOrgVocab(termIri(item[k]))) out.add(k);
    }
  }
  return out;
}

/** The IRI of a context term: a string, or an object with `@id`. */
function termIri(v: unknown): unknown {
  return isObject(v) ? v["@id"] : v;
}

/**
 * Collect typed objects at any depth, with a JSONPath-like path. The walk is iterative, so a deep
 * block cannot overflow the stack. After `MAX_ENTITIES` typed objects, the walk collects no more
 * nodes, but it still registers `@id` values, so a reference to a late entity resolves.
 */
function collect(blocks: ParsedBlock[]): { nodes: Node[]; capped: boolean; byId: Map<string, JsonObject> } {
  const nodes: Node[] = [];
  const byId = new Map<string, JsonObject>();
  let capped = false;
  for (const b of blocks) {
    const px = schemaPrefixes(b.parsed);
    const stack: Array<{ v: unknown; path: string; key: string; depth: number }> = [
      { v: b.parsed, path: `$[${b.index}]`, key: "", depth: 0 },
    ];
    while (stack.length) {
      const { v, path, key, depth } = stack.pop()!;
      if (depth > MAX_DEPTH) continue;
      if (Array.isArray(v)) {
        // Push in reverse, so the pop order is the document order. After the cap, the walk does not build paths.
        for (let i = v.length - 1; i >= 0; i--) stack.push({ v: v[i], path: capped ? "" : `${path}[${i}]`, key, depth: depth + 1 });
        continue;
      }
      if (!isObject(v)) continue;
      const id = v["@id"];
      if (typeof id === "string" && !isReference(v) && !byId.has(id)) byId.set(id, v);
      if (!capped) {
        const types = typesOf(v, px);
        if (types.length) {
          if (nodes.length >= MAX_ENTITIES) capped = true;
          else nodes.push({ obj: v, path, types, key, px });
        }
      }
      const keys = Object.keys(v);
      for (let i = keys.length - 1; i >= 0; i--) {
        const k = keys[i]!;
        if (k === "@context") continue;
        stack.push({ v: v[k], path: capped ? "" : `${path}.${k}`, key: k, depth: depth + 1 });
      }
    }
  }
  return { nodes, capped, byId };
}

/** An object with only `@id` (and `@type`) points to an entity elsewhere. */
function isReference(o: JsonObject): boolean {
  if (typeof o["@id"] !== "string") return false;
  for (const k in o) if (k !== "@id" && k !== "@type") return false;
  return true;
}

/** The entity that a reference points to. `missing` is the `@id` when the page does not contain that entity. */
function resolve(v: unknown, byId: Map<string, JsonObject>): { value: unknown; missing: string | null } {
  if (!isObject(v) || !isReference(v)) return { value: v, missing: null };
  const id = v["@id"] as string;
  const hit = byId.get(id);
  return hit ? { value: hit, missing: null } : { value: v, missing: id };
}

function missingRef(what: string, id: string): string {
  return `The ${what} refers to @id ${JSON.stringify(cap(id, 100))}, which is not on this page. Add that entity to the page.`;
}

// ---------- @context ----------

function schemaOrgUrl(v: unknown): URL | null {
  if (typeof v !== "string") return null;
  try {
    const u = new URL(v);
    const ok = (u.protocol === "https:" || u.protocol === "http:") && u.hostname.toLowerCase() === "schema.org" && !u.search;
    return ok ? u : null;
  } catch {
    return null;
  }
}

/** `https://schema.org/` as a vocabulary IRI (http or https, with or without the end slash). */
function isSchemaOrgVocab(v: unknown): boolean {
  const u = schemaOrgUrl(v);
  return u !== null && !u.hash && (u.pathname === "/" || u.pathname === "");
}

/**
 * These values are schema.org contexts:
 * - the vocabulary IRI, or a published context document (a `.jsonld` file on schema.org)
 * - an object with an `@vocab` or a prefix that maps to schema.org
 * - an array that contains one of these values
 */
export function isSchemaOrgContext(c: unknown): boolean {
  if (typeof c === "string") {
    const u = schemaOrgUrl(c);
    if (!u) return false;
    const path = u.pathname.toLowerCase();
    return path === "/" || path === "" || path === "/docs/jsonldcontext.json" || path.endsWith(".jsonld");
  }
  if (Array.isArray(c)) return c.some(isSchemaOrgContext);
  if (isObject(c)) {
    if (isSchemaOrgVocab(c["@vocab"])) return true;
    for (const k of Object.keys(c)) if (!k.startsWith("@") && isSchemaOrgVocab(termIri(c[k]))) return true;
  }
  return false;
}

/** A block passes when each top-level object has a schema.org `@context`. */
function blockHasContext(parsed: unknown): boolean {
  const list = Array.isArray(parsed) ? parsed : [parsed];
  let any = false;
  for (const x of list) {
    if (!isObject(x)) continue;
    any = true;
    if (!isSchemaOrgContext(x["@context"])) return false;
  }
  return any;
}

// ---------- values ----------

type Add = (property: string, issue: string, severity: "error" | "warning", scope?: ScoredIssue["scope"], sub?: string) => void;

function text(v: unknown): string | undefined {
  if (typeof v === "string") return v.trim() || undefined;
  if (typeof v === "number") return String(v);
  return undefined;
}

function present(v: unknown): boolean {
  if (typeof v === "string") return v.trim().length > 0;
  if (typeof v === "number") return true;
  if (Array.isArray(v)) return v.some(present);
  if (isObject(v)) return Object.keys(v).some((k) => k !== "@type" && k !== "@context" && present(v[k]));
  return false;
}

function asList(v: unknown): unknown[] {
  return Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
}

export function isAbsoluteHttpUrl(v: unknown): boolean {
  if (typeof v !== "string") return false;
  try {
    const u = new URL(v.trim());
    return (u.protocol === "https:" || u.protocol === "http:") && u.hostname.length > 0;
  } catch {
    return false;
  }
}

/** The URL of a string, an ImageObject (`url` or `contentUrl`) or a node with `@id`. */
function urlOf(v: unknown): unknown {
  if (isObject(v)) return v.url ?? v.contentUrl ?? v["@id"];
  return v;
}

/**
 * The ISO 8601 forms that the schema.org rules accept: a full date, optionally with a time. A space can separate
 * the date and the time. A zone has minutes (`+02:00` or `+0200`). The time `24:00` is valid, and all four-digit years are valid.
 */
export const SCHEMA_DATE: IsoOptions = {
  minPrecision: "day",
  allowSpace: true,
  allowHourZone: false,
  allowEndOfDay: true,
  minYear: 0,
  maxYear: 9999,
};

interface IsoDate {
  /** Milliseconds since the epoch. A date-time without a time zone is read as UTC. */
  ms: number;
  /** The calendar date as written (YYYY-MM-DD). */
  day: string;
  dateOnly: boolean;
  /** False for a date-time without a time zone. */
  zoned: boolean;
}

function readIsoDate(v: unknown): IsoDate | null {
  const ms = parseIso8601(v, SCHEMA_DATE);
  if (ms === null || typeof v !== "string") return null;
  const s = v.trim();
  const dateOnly = s.length === 10;
  // The time part starts at index 11. A zone is "Z" or a "+" or "-" offset.
  const zoned = dateOnly || /[Z+-]/.test(s.slice(11));
  return { ms, day: s.slice(0, 10), dateOnly, zoned };
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

// ---------- rules per type ----------

/** `discussion` is true for a forum post. A forum post often has no image, so the rule does not ask for one. */
function articleRules(o: JsonObject, add: Add, ctx: Ctx, discussion = false): void {
  const headline = text(o.headline);
  if (!headline && !text(o.name)) add("headline", "The headline is missing. Add a headline.", "warning", "article");
  else if (headline && headline.length > MAX_HEADLINE)
    add("headline", `The headline has ${headline.length} characters. Keep it at ${MAX_HEADLINE} characters or fewer.`, "warning");
  if (!discussion && !present(o.image)) add("image", "The image is missing. Add an image URL or an ImageObject.", "warning");

  if (!present(o.author)) add("author", "The author is missing. Add a Person or Organization with a name.", "warning", "article");
  else {
    const authors = asList(o.author);
    authors.forEach((raw, i) => {
      const sub = Array.isArray(o.author) ? `[${i}]` : "";
      const { value: a, missing } = resolve(raw, ctx.byId);
      if (missing !== null) {
        add("author", missingRef("author", missing), "warning", "props", sub);
        return;
      }
      if (typeof a === "string") {
        add("author", "The author is a plain string. Use a Person or Organization object with a name and a url.", "warning", "props", sub);
        return;
      }
      if (!isObject(a)) {
        add("author", "The author is not an object. Use a Person or Organization with a name.", "error", "props", sub);
        return;
      }
      const types = typesOf(a, ctx.px);
      if (!types.some((t) => AUTHOR_TYPES.has(t)))
        add("author", 'The author "@type" is not Person or Organization. Set it to Person or Organization.', "warning", "props", sub);
      if (!text(a.name)) add("author", "The author has no name. Add the name of the person or organization.", "error", "props", sub);
      if (!present(a.url) && !present(a.sameAs))
        add("author", "The author has no url or sameAs. Add a link to a profile page.", "warning", "props", sub);
    });
  }

  const published = dateRule(o, "datePublished", add, ctx.now);
  const modified = dateRule(o, "dateModified", add, ctx.now);
  if (published && modified) {
    // A date-only value has no time. Then compare only the calendar dates.
    const earlier =
      published.dateOnly || modified.dateOnly ? modified.day < published.day : modified.ms < published.ms;
    if (earlier) add("dateModified", "The dateModified is earlier than the datePublished. Correct one of the two dates.", "error");
  }
}

function dateRule(o: JsonObject, prop: "datePublished" | "dateModified", add: Add, now: number): IsoDate | null {
  const v = o[prop];
  if (!present(v)) {
    add(prop, `The ${prop} is missing. Add an ISO 8601 date with a time zone.`, "warning", "article");
    return null;
  }
  const d = readIsoDate(v);
  if (!d) {
    add(prop, `The ${prop} is not an ISO 8601 date. Use the format 2026-01-15T09:00:00Z.`, "error");
    return null;
  }
  if (!d.zoned)
    add(prop, `The ${prop} has no time zone. Add a time zone offset, for example Z or +02:00. The audit reads it as UTC.`, "warning");
  // The slack accepts a date that is "today" in a time zone ahead of UTC.
  const future = d.dateOnly ? d.day > utcDay(now + FUTURE_SLACK_MS) : d.ms > now + FUTURE_SLACK_MS;
  if (future) add(prop, `The ${prop} is in the future. Correct the date.`, "error");
  return d;
}

function organizationRules(o: JsonObject, add: Add, ctx: Ctx): void {
  if (!text(o.name)) add("name", "The name is missing. Add the official name of the organization.", "warning");
  urlRule(o, "url", "the homepage of the organization", add);
  if (!present(o.logo)) add("logo", "The logo is missing. Add an absolute logo URL or an ImageObject.", "warning");
  else {
    let relative = false;
    for (const l of asList(o.logo)) {
      const { value, missing } = resolve(l, ctx.byId);
      if (missing !== null) add("logo", missingRef("logo", missing), "warning");
      else if (!isAbsoluteHttpUrl(urlOf(value))) relative = true;
    }
    if (relative) add("logo", "The logo is not an absolute URL. Use a full https URL or an ImageObject with a url.", "error");
  }
  if (!present(o.sameAs)) add("sameAs", "The sameAs is missing. Add links to the official external profiles.", "warning");
}

function websiteRules(o: JsonObject, add: Add): void {
  if (!text(o.name)) add("name", "The name is missing. Add the name of the site.", "warning");
  urlRule(o, "url", "the homepage of the site", add);
}

function urlRule(o: JsonObject, prop: string, what: string, add: Add): void {
  if (!present(o[prop])) add(prop, `The ${prop} is missing. Add the absolute URL of ${what}.`, "warning");
  else if (!isAbsoluteHttpUrl(o[prop])) add(prop, `The ${prop} is not an absolute URL. Use a full https URL.`, "error");
}

/** A string of 1 to 9 digits, for example "2". */
const DIGITS = /^\d{1,9}$/;

function breadcrumbRules(o: JsonObject, add: Add, ctx: Ctx): void {
  const items = asList(o.itemListElement);
  if (items.length < 2) {
    add("itemListElement", "The breadcrumb has fewer than 2 ListItems. Add a ListItem for each level of the path.", "error");
    if (!items.length) return;
  }
  const sub = (i: number) => (Array.isArray(o.itemListElement) ? `[${i}]` : "");
  let positionsOk = true;
  let stringPosition = false;
  items.forEach((el, i) => {
    const { value: raw, missing: missingEl } = resolve(el, ctx.byId);
    if (missingEl !== null) {
      add("itemListElement", missingRef("element", missingEl), "warning", "props", sub(i));
      return;
    }
    if (!isObject(raw)) {
      add("itemListElement", "The element is not a ListItem object. Use a ListItem with position, name and item.", "error", "props", sub(i));
      return;
    }
    if (!typesOf(raw, ctx.px).includes("ListItem"))
      add("itemListElement", 'The element "@type" is not ListItem. Set it to ListItem.', "warning", "props", sub(i));
    const pos = raw.position;
    const numeric = typeof pos === "string" && DIGITS.test(pos.trim());
    const n = typeof pos === "number" ? pos : numeric ? Number(pos) : NaN;
    if (positionsOk && (!Number.isInteger(n) || n !== i + 1)) {
      positionsOk = false;
      const shown =
        typeof pos === "number" || typeof pos === "string" ? `${cap(JSON.stringify(pos), 40)}, not ${i + 1}` : pos === undefined ? "missing" : "not an integer";
      add("itemListElement", `The position is ${shown}. Number the items 1 to n in order.`, "error", "props", `${sub(i)}.position`);
    } else if (numeric && !stringPosition) {
      stringPosition = true;
      add("itemListElement", "The position is a string. Use an integer, not a string.", "warning", "props", `${sub(i)}.position`);
    }
    const { value: item, missing } = resolve(raw.item, ctx.byId);
    const itemName = isObject(item) ? text(item.name) : undefined;
    if (!text(raw.name) && !itemName)
      add("itemListElement", "The element has no name. Add the name of the page.", "error", "props", `${sub(i)}.name`);
    const last = i === items.length - 1;
    if (item === undefined || item === null) {
      if (!last) add("itemListElement", "The element has no item. Add the absolute URL of the page.", "error", "props", `${sub(i)}.item`);
    } else if (missing !== null) {
      // An absolute @id is the URL of the page. Google accepts that form. A relative @id is a relative URL.
      if (isRelativeHttpUrl(missing, ctx.pageUrl)) add("itemListElement", RELATIVE_ITEM, "warning", "props", `${sub(i)}.item`);
      else if (!isAbsoluteHttpUrl(missing)) add("itemListElement", missingRef("item", missing), "warning", "props", `${sub(i)}.item`);
    } else if (!isAbsoluteHttpUrl(urlOf(item))) {
      if (isRelativeHttpUrl(urlOf(item), ctx.pageUrl)) add("itemListElement", RELATIVE_ITEM, "warning", "props", `${sub(i)}.item`);
      else add("itemListElement", "The item is not a valid URL. Use a full https URL.", "error", "props", `${sub(i)}.item`);
    }
  });
}

/** The issue for a relative breadcrumb item. Google resolves it, so it is a warning, not an error. */
const RELATIVE_ITEM =
  "The item is a relative URL. Google resolves it against the page URL, but absolute URLs are safer. Use a full https URL.";

/** A relative URL, for example `/shop/`, that resolves to an http(s) URL against the page URL. */
function isRelativeHttpUrl(v: unknown, pageUrl: string): boolean {
  if (typeof v !== "string") return false;
  const s = v.trim();
  // A fragment (`#home`) is the @id of a node on the page, not the URL of another page.
  if (!s || s.startsWith("#") || /^[a-z][a-z\d+.-]*:/i.test(s)) return false;
  try {
    const u = new URL(s, pageUrl);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

function faqRules(o: JsonObject, add: Add, ctx: Ctx): void {
  const questions = asList(o.mainEntity);
  if (!questions.length) {
    add("mainEntity", "The mainEntity has no Question. Add a Question for each question on the page.", "error");
    return;
  }
  const sub = (i: number) => (Array.isArray(o.mainEntity) ? `[${i}]` : "");
  questions.forEach((raw, i) => {
    const { value: q, missing } = resolve(raw, ctx.byId);
    if (missing !== null) {
      add("mainEntity", missingRef("Question", missing), "warning", "props", sub(i));
      return;
    }
    if (!isObject(q) || !typesOf(q, ctx.px).includes("Question")) {
      add("mainEntity", 'The element is not a Question. Set "@type" to Question.', "error", "props", sub(i));
      return;
    }
    if (!text(q.name)) add("mainEntity", "The Question has no name. Add the question text as name.", "error", "props", `${sub(i)}.name`);
    const answers = asList(q.acceptedAnswer).map((a) => resolve(a, ctx.byId));
    const unresolved = answers.find((a) => a.missing !== null)?.missing;
    if (answers.some((a) => isObject(a.value) && text(a.value.text))) return;
    if (unresolved) add("mainEntity", missingRef("acceptedAnswer", unresolved), "warning", "props", `${sub(i)}.acceptedAnswer`);
    else
      add("mainEntity", "The Question has no acceptedAnswer with text. Add an Answer with the answer text.", "error", "props", `${sub(i)}.acceptedAnswer`);
  });
}

// ---------- sameAs ----------

function sameAsRules(v: unknown, pageHost: string, add: Add): { ok: number; total: number } {
  const list = asList(v);
  const seen = new Set<string>();
  let ok = 0;
  list.forEach((raw, i) => {
    const sub = Array.isArray(v) ? `[${i}]` : "";
    const bad = (issue: string, severity: "error" | "warning") => add("sameAs", issue, severity, "sameas", sub);
    if (typeof raw !== "string") return bad("The sameAs value is not a URL string. Use an absolute https URL.", "error");
    let u: URL;
    try {
      u = new URL(raw.trim());
    } catch {
      return bad("The sameAs value is not a valid URL. Use an absolute https URL.", "error");
    }
    const host = u.hostname.toLowerCase();
    if (u.protocol !== "https:" && u.protocol !== "http:")
      return bad(`The sameAs URL uses ${u.protocol}. Use an absolute https URL.`, "error");
    if (!host.includes(".") || isLocalOrIpHost(host))
      return bad("The sameAs URL points to a local host or an IP address. Link to a public profile.", "error");
    const key = `${siteKey(host)}${u.pathname.replace(/\/$/, "")}${u.search}`.toLowerCase();
    if (seen.has(key)) return bad("The sameAs URL is a duplicate. Remove the second copy.", "warning");
    seen.add(key);
    if (pageHost && registrableDomain(host) === pageHost)
      return bad("The sameAs URL points to this site. Use sameAs only for external profiles.", "warning");
    if (u.protocol === "http:") return bad("The sameAs URL uses http. Use https.", "warning");
    ok++;
  });
  return { ok, total: list.length };
}
