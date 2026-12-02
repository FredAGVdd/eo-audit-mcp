import { specOf, type CheckId } from "../checks.js";
import { fetchPage, type FetchContext } from "../http.js";
import { mainContent } from "../html/content.js";
import type { Doc } from "../html/dom.js";
import { loadHtml } from "../html/parse.js";
import { isTag, selectInDocument } from "../html/select.js";
import { CAP_TEXT, cap } from "../text.js";
import { parseIso8601 } from "../iso8601.js";
import { isObject, type JsonObject } from "../json.js";
import { deepEntities, deepTypes, readJsonLd, topLevelEntities } from "../jsonld.js";
import {
  EVENT_TYPES,
  LOCALIZED_NEWS_SEGMENTS,
  PODCAST_TYPES,
  PRODUCT_TYPES,
  classifyPage,
  forumSchemaMismatch,
  isLegalPath,
  postSegment,
  videoPlayers,
  type PageType,
  type SchemaMismatch,
} from "../page/page-type.js";
import { itemTypes } from "../page/microdata.js";
import { headingText, isQuestionText } from "../page/structure.js";
import { looksLikeLocalBusiness } from "../local-business.js";
import { pathSegments } from "../url.js";
import { check, findingsFrom, type Check, type Finding, type Impact } from "../types.js";

import {
  ARTICLE_TYPES,
  DISCUSSION_TYPES,
  LOCAL_BUSINESS_TYPES,
  MAX_ENTITIES,
  ORGANIZATION_TYPES,
  SCHEMA_DATE,
  typesOf,
  validateSchema,
  type ParsedBlock,
  type ValidationIssue,
} from "../schema-rules.js";

/** Event and its schema.org subtypes. */

/** The types that count as podcast markup: an episode, or the series on a series page. */

export interface JsonLdBlock {
  index: number;
  valid: boolean;
  /** Top-level `@type`s in this block (also `@graph` members). */
  types: string[];
  error?: string;
}

export interface MissingType {
  type:
    | "Article"
    | "NewsArticle"
    | "BlogPosting"
    | "DiscussionForumPosting"
    | "Organization"
    | "LocalBusiness"
    | "Product"
    | "Event"
    | "PodcastEpisode"
    | "VideoObject"
    | "BreadcrumbList"
    | "FAQPage";
  impact: Impact;
  reason: string;
}

/** A missing type and the fix for this page. */
interface Recommendation extends MissingType {
  fix: string;
}

export interface ArticleProps {
  present: boolean;
  /** The schema.org type of the entity, for example BlogPosting. */
  type: string;
  headline: boolean;
  author: boolean;
  datePublished: boolean;
  dateModified: boolean;
  /** The body text (`text` or `articleBody`). Google needs it on a DiscussionForumPosting. */
  text: boolean;
}

export interface ProductProps {
  /** The schema.org type of the entity, for example Product or VideoGame. */
  type: string;
  /** The properties that the check scores, with the result for each. */
  props: Record<string, boolean>;
}

export interface EventProps {
  /** The schema.org type of the entity, for example MusicEvent. */
  type: string;
  /** The problems in plain words, for example "no startDate" or "location has no address". Empty when the event is complete. */
  problems: string[];
  /** The share of the scored properties that are present and valid, from 0 to 1. */
  score: number;
}

export interface StructuredDataReport {
  url: string;
  jsonLd: JsonLdBlock[];
  /** Every `@type` at any level, also nested types (author → Person, …). */
  typesFound: string[];
  microdataTypes: string[];
  /**
   * The recommended types that apply to the page and that it does not have. When the page has
   * no structured data, the `schema.present` fix names these types, and the per-type checks do not run.
   */
  missingRecommended: MissingType[];
  article: ArticleProps | null;
  /** The product properties on a product page, or null when the check does not apply. */
  product: ProductProps | null;
  /** The event properties on an event page, or null when the check does not apply. */
  event: EventProps | null;
  /** Property-rule issues per entity, errors first, capped at `MAX_VALIDATION` entries. */
  validation: ValidationIssue[];
  /** The number of issues before the cap. */
  validationTotal: number;
  checks: Check[];
  findings: Finding[];
}

/** The number of types that the `schema.present` message lists. */
const MAX_TYPES_LISTED = 20;
/** The number of worst entities that the `schema.props` message names. */
const MAX_WORST_LISTED = 3;
/** The maximum length of one entity label. The type and the path come from the page. */
const MAX_ENTITY_LABEL = 200;
/** The number of script indexes that the `schema.context` message lists. */
const MAX_CONTEXT_INDEXES = 5;
/** The depth limit for `hasValue`. A hostile, deeply nested JSON-LD block cannot stall it. */
const MAX_VALUE_DEPTH = 10;
/** A page needs this many question-style headings before FAQPage markup is suggested. */
const MIN_FAQ_QUESTIONS = 3;

const BREADCRUMB_TYPES: ReadonlySet<string> = new Set(["BreadcrumbList"]);
const FAQ_TYPES: ReadonlySet<string> = new Set(["FAQPage", "QAPage"]);
const RECIPE_TYPES: ReadonlySet<string> = new Set(["Recipe"]);
const VIDEO_TYPES: ReadonlySet<string> = new Set(["VideoObject"]);
/** The types of a game or an app. They describe a product, and Google shows them as software rich results. */
const SOFTWARE_TYPES: ReadonlySet<string> = new Set(["SoftwareApplication", "MobileApplication", "WebApplication", "VideoGame"]);
/** The types that count as product markup: the PRODUCT_TYPES of the classifier, and games and apps. */
const PRODUCT_MARKUP: ReadonlySet<string> = new Set([...PRODUCT_TYPES, ...SOFTWARE_TYPES]);
/** The product types that `schema.product.props` examines. */
const PRODUCT_ENTITY_TYPES: ReadonlySet<string> = new Set(["Product", "ProductGroup", "ProductModel", "IndividualProduct", ...SOFTWARE_TYPES]);
/** The documentation types. A docs page with these types gets no `schema.article.props` check. */
const DOCS_ARTICLE_TYPES: ReadonlySet<string> = new Set(["TechArticle", "APIReference"]);

/** The path segments of a news section and of a blog section. */
const NEWS_SEGMENTS: ReadonlySet<string> = new Set(["news", "press", "press-releases", "newsroom", ...LOCALIZED_NEWS_SEGMENTS]);
/**
 * The page types on which the FAQ rule does not apply. A product, a recipe, a thread, an event, a podcast or a video has its own main type.
 */
const NO_FAQ_PAGE_TYPES: ReadonlySet<string> = new Set(["home", "index", "product", "recipe", "discussion", "event", "podcast", "video", "changelog"]);
/**
 * The path segments of a contact page or an about page. The LocalBusiness rule examines these pages and the home page.
 * A segment matches when it is equal to one of these values.
 */
const CONTACT_SEGMENTS: ReadonlySet<string> = new Set([
  "contact",
  "contact-us",
  "contactus",
  "about",
  "about-us",
  "aboutus",
  "visit",
  "visit-us",
  "find-us",
  "location",
  "locations",
  "hours",
]);

/** The JSON-LD content of a page. */
interface JsonLdScan {
  blocks: JsonLdBlock[];
  parsedBlocks: ParsedBlock[];
  /** The number of top-level entities in the valid blocks. */
  entityCount: number;
  /** Every `@type` at any depth, with duplicates. */
  deepTypes: string[];
  /** The first Article entity at any depth (for example WebPage.mainEntity → Article). */
  articleEntity: JsonObject | undefined;
  articlePrefixes: ReadonlySet<string>;
  /** The first product, game or app entity at any depth. */
  productEntity: JsonObject | undefined;
  productPrefixes: ReadonlySet<string>;
  /** The first Event entity at any depth, and true when it is a top-level entity (also an @graph member). */
  eventEntity: JsonObject | undefined;
  eventPrefixes: ReadonlySet<string>;
  eventTopLevel: boolean;
  /** An Organization entity (at any depth, not an author) has an address. */
  orgAddress: boolean;
  /** An Organization entity has openingHours or openingHoursSpecification. */
  orgHours: boolean;
}

/** The page facts that select the recommendations. */
interface PageContext {
  pageType: PageType;
  /**
   * The kind of page for the recommendations. It is the page type, with one change:
   * a page with Recipe or DiscussionForumPosting markup is "recipe" or "discussion". A list of threads stays "index".
   */
  kind: string;
  /** "news" or "blog" when the URL is a post in a news or a blog section. */
  section: "news" | "blog" | null;
  /** True when the URL path is the root (`/`). A root URL has no breadcrumb trail. */
  root: boolean;
  questionHeadings: number;
  legal: boolean;
  /** True when the main content embeds a video player or a <video> element. */
  video: boolean;
  /** True when the page is the home, contact or about page of a local business without LocalBusiness markup. */
  localBusiness: boolean;
  /** The markup type that does not fit the page, or null. For example, DiscussionForumPosting on a list of threads. */
  mismatch: SchemaMismatch | null;
}

/**
 * `now` is the reference time for the "date in the future" rule (tests set it).
 * `pageType` is the type from `classifyPage`, when the caller has it. Without it, the function classifies the page.
 */
export function analyzeStructuredData($: Doc, pageUrl: string, now = Date.now(), pageType?: PageType): StructuredDataReport {
  const scan = scanJsonLd($);
  const allTypes = uniq(scan.deepTypes);
  const microdataTypes = scanMicrodata($);
  const has = (set: ReadonlySet<string>) => allTypes.some((t) => set.has(t)) || microdataTypes.some((t) => set.has(t));
  const anyStructured = scan.entityCount > 0 || microdataTypes.length > 0;

  const page = pageContext($, pageUrl, has, scan, pageType);
  const recs = missingTypes(page, has);
  const article = scan.articleEntity ? articleProps(scan.articleEntity, scan.articlePrefixes) : null;
  const product = page.pageType === "product" && scan.productEntity ? productProps(scan.productEntity, scan.productPrefixes) : null;
  const event =
    scan.eventEntity && (page.kind === "event" || scan.eventTopLevel) ? eventProps(scan.eventEntity, scan.eventPrefixes) : null;
  const v = validateSchema(scan.parsedBlocks, pageUrl, now);

  const checks: Check[] = [
    presentCheck(scan.entityCount, allTypes, microdataTypes, recs, page),
    ...validCheck(scan.blocks),
    // Without structured data, `schema.present` covers the missing types. Do not penalize them twice.
    ...(anyStructured ? recs.map(missingCheck) : []),
    ...(page.mismatch ? [mismatchCheck(page.mismatch)] : []),
    ...(article && articlePropsApply(article, page) ? [articlePropsCheck(article, page)] : []),
    ...(product ? [productPropsCheck(product)] : []),
    ...(event ? [eventPropsCheck(event)] : []),
    ...schemaRuleChecks(v),
  ];

  return {
    url: pageUrl,
    jsonLd: scan.blocks,
    typesFound: allTypes,
    microdataTypes,
    missingRecommended: recs.map(({ fix: _fix, ...m }) => m),
    article,
    product,
    event,
    validation: v.validation,
    validationTotal: v.validationTotal,
    checks,
    findings: findingsFrom(checks),
  };
}

function scanJsonLd($: Doc): JsonLdScan {
  const scan: JsonLdScan = {
    blocks: [],
    parsedBlocks: [],
    entityCount: 0,
    deepTypes: [],
    articleEntity: undefined,
    articlePrefixes: new Set(),
    productEntity: undefined,
    productPrefixes: new Set(),
    eventEntity: undefined,
    eventPrefixes: new Set(),
    eventTopLevel: false,
    orgAddress: false,
    orgHours: false,
  };
  const isEvent = (x: JsonObject, px: ReadonlySet<string>) => typesOf(x, px).some((t) => EVENT_TYPES.has(t));
  for (const { index, parsed, error, prefixes: px } of readJsonLd($)) {
    if (error !== undefined) {
      scan.blocks.push({ index, valid: false, types: [], error });
      continue;
    }
    const top = topLevelEntities(parsed);
    scan.parsedBlocks.push({ index, parsed });
    scan.entityCount += top.length;
    // No spread: 100k+ entities would exceed the argument limit of V8.
    for (const e of top) {
      for (const t of deepTypes(e, px)) scan.deepTypes.push(t);
      if (!scan.eventTopLevel && isEvent(e, px)) {
        scan.eventEntity = e;
        scan.eventPrefixes = px;
        scan.eventTopLevel = true;
      }
      if (!scan.articleEntity || !scan.productEntity || !scan.eventEntity || !scan.orgAddress) {
        const deep = deepEntities(e);
        if (!scan.articleEntity) {
          scan.articleEntity = deep.find((x) => typesOf(x, px).some((t) => ARTICLE_TYPES.has(t)));
          if (scan.articleEntity) scan.articlePrefixes = px;
        }
        if (!scan.productEntity) {
          scan.productEntity = deep.find((x) => typesOf(x, px).some((t) => PRODUCT_ENTITY_TYPES.has(t)));
          if (scan.productEntity) scan.productPrefixes = px;
        }
        if (!scan.eventEntity) {
          scan.eventEntity = deep.find((x) => isEvent(x, px));
          if (scan.eventEntity) scan.eventPrefixes = px;
        }
        if (!scan.orgAddress) {
          const org = deep.find((x) => typesOf(x, px).some((t) => ORGANIZATION_TYPES.has(t)) && hasValue(x.address));
          if (org) {
            scan.orgAddress = true;
            scan.orgHours = hasValue(org.openingHours) || hasValue(org.openingHoursSpecification);
          }
        }
      }
    }
    scan.blocks.push({ index, valid: true, types: uniq(top.flatMap((e) => typesOf(e, px))) });
  }
  return scan;
}

/** The schema.org types of all microdata items, nested items included (`https://schema.org/Recipe` → `Recipe`). */
function scanMicrodata($: Doc): string[] {
  return uniq(
    $("[itemtype]")
      .map((_, el) => itemTypes($(el).attr("itemtype") ?? ""))
      .get(),
  );
}

/** The maximum number of headings that the FAQ test reads. */
const MAX_QUESTION_ELEMENTS = 500;

/** The page types that list other pages. Their headings are often the titles of other pages, so the FAQ rule does not apply. */
const LIST_PAGE_TYPES: ReadonlySet<string> = new Set(["home", "index"]);

function pageContext(
  $: Doc,
  pageUrl: string,
  has: (set: ReadonlySet<string>) => boolean,
  scan: Pick<JsonLdScan, "orgAddress" | "orgHours">,
  pageType?: PageType,
): PageContext {
  const classified = pageType === undefined ? classifyPage($, pageUrl) : undefined;
  const type = pageType ?? classified?.type ?? "other";
  const mismatch = classified ? classified.schemaMismatch : forumSchemaMismatch($, pageUrl, type);
  const segments = pathSegments(pageUrl) ?? [];
  const section = postSection(segments);
  const kind = pageKind(type, has);
  const legal = isLegalPath(segments);
  const questionHeadings =
    NO_FAQ_PAGE_TYPES.has(kind) || legal
      ? 0
      : selectInDocument($, isTag("h2", "h3", "summary", "dt"), MAX_QUESTION_ELEMENTS).filter((el) => isQuestionText(headingText(el))).length;
  // The last path segment tells a contact or an about page, for example `/en/contact-us`.
  const contactPage = CONTACT_SEGMENTS.has(segments[segments.length - 1] ?? "");
  const localBusiness =
    (type === "home" || contactPage) && !has(LOCAL_BUSINESS_TYPES) && looksLikeLocalBusiness($, scan);
  const video = videoPlayers($, mainContent($)).length > 0;
  return { pageType: type, kind, section, root: segments.length === 0, questionHeadings, legal, video, localBusiness, mismatch };
}

/**
 * The kind of page for the recommendations (see `PageContext.kind`).
 * The markup wins over the classifier: a recipe or a forum thread is not an article.
 * The forum markup does not change an index page: a list of threads is not a thread.
 */
function pageKind(type: PageType, has: (set: ReadonlySet<string>) => boolean): string {
  const t: string = type;
  if (t === "recipe" || has(RECIPE_TYPES)) return "recipe";
  if (t === "discussion" || (t !== "index" && has(DISCUSSION_TYPES))) return "discussion";
  return t;
}

/**
 * "news" or "blog" when the URL is a post below a news or a blog section, for example `/en/news/1914/launch`.
 * The section root (`/news`) is not a post.
 */
function postSection(segments: string[]): PageContext["section"] {
  // The same post-path rule as the page classifier (see postSegment).
  const segment = postSegment(segments);
  if (segment === undefined) return null;
  return NEWS_SEGMENTS.has(segment) ? "news" : "blog";
}

/** The video player test of the classifier. Other modules and the tests import it from here. */
export { isVideoPlayerUrl } from "../page/page-type.js";

/**
 * The recommended types that apply to the page and that it does not have.
 * - Organization: Google recommends it on the home page, so the rule asks for it only there.
 *   The home page is the root of the apex or the `www.` host (see `classifyPage`), not the root of a subdomain.
 * - Article: on an article. A post in a news section gets NewsArticle, a post in a blog section gets BlogPosting.
 *   A recipe or a forum thread never gets an Article recommendation.
 * - DiscussionForumPosting: on a forum thread.
 * - Product: on a product page. VideoGame and SoftwareApplication count as product markup.
 * - LocalBusiness: on the home, contact or about page of a local business (see `looksLikeLocalBusiness`).
 *   It replaces the Organization recommendation, because LocalBusiness is an Organization.
 * - Event: on an event page. PodcastEpisode: on a podcast page.
 * - A changelog gets no Article recommendation. Release notes are not news.
 * - VideoObject: when the main content embeds a video, and on a video page.
 * - FAQPage: not on a legal page, and not on the page types in `NO_FAQ_PAGE_TYPES`.
 *
 * `has` also reads the microdata types. Thus the rules do not ask for a type that the microdata gives.
 */
function missingTypes(page: PageContext, has: (set: ReadonlySet<string>) => boolean): Recommendation[] {
  const out: Recommendation[] = [];
  const add = (type: MissingType["type"], reason: string, fix: string) =>
    out.push({ type, impact: MISSING_IMPACT[type], reason, fix });
  const isHome = page.pageType === "home";
  if (page.localBusiness)
    add(
      "LocalBusiness",
      `The ${isHome ? "home page" : "page"} looks like the page of a local business (an address, a phone number or opening hours), but it has no LocalBusiness markup.`,
      FIX_FOR.LocalBusiness,
    );
  else if (isHome && !has(ORGANIZATION_TYPES)) add("Organization", "The home page has no Organization entity.", FIX_FOR.Organization);
  if (page.kind === "event" && !has(EVENT_TYPES))
    add("Event", "The page looks like an event page, but it has no Event markup.", FIX_FOR.Event);
  if (page.kind === "podcast" && !has(PODCAST_TYPES))
    add("PodcastEpisode", "The page looks like a podcast episode, but it has no PodcastEpisode markup.", FIX_FOR.PodcastEpisode);
  if (page.kind === "article" && !has(ARTICLE_TYPES)) {
    if (page.section === "news")
      add("NewsArticle", "The page is a news post, but it has no NewsArticle markup.", FIX_FOR.NewsArticle);
    else if (page.section === "blog")
      add("BlogPosting", "The page is a blog post, but it has no BlogPosting markup.", FIX_FOR.BlogPosting);
    else add("Article", "The page looks like an article, but it has no Article markup.", FIX_FOR.Article);
  }
  if (page.kind === "discussion" && !has(DISCUSSION_TYPES) && !has(FAQ_TYPES))
    add("DiscussionForumPosting", "The page is a forum thread, but it has no DiscussionForumPosting markup.", FIX_FOR.DiscussionForumPosting);
  if (page.kind === "product" && !has(PRODUCT_MARKUP))
    add("Product", "The page looks like a product page, but it has no Product markup.", FIX_FOR.Product);
  if ((page.video || page.kind === "video") && !has(VIDEO_TYPES))
    add(
      "VideoObject",
      page.kind === "video"
        ? "The page is a video page, but it has no VideoObject markup."
        : "The main content embeds a video, but the page has no VideoObject markup.",
      FIX_FOR.VideoObject,
    );
  if (!isHome && !page.root && !has(BREADCRUMB_TYPES)) add("BreadcrumbList", "The inner page has no BreadcrumbList.", FIX_FOR.BreadcrumbList);
  if (!LIST_PAGE_TYPES.has(page.kind) && page.questionHeadings >= MIN_FAQ_QUESTIONS && !has(FAQ_TYPES))
    add(
      "FAQPage",
      `${page.questionHeadings} question-style headings but no FAQPage markup. Google stopped FAQ rich results on 7 May 2026. The markup can still help machine readability.`,
      FIX_FOR.FAQPage,
    );
  return out;
}

function articleProps(e: JsonObject, px: ReadonlySet<string>): ArticleProps {
  const types = typesOf(e, px);
  return {
    present: true,
    type: cap(types.find((t) => ARTICLE_TYPES.has(t)) ?? types[0] ?? "Article", CAP_TYPE),
    headline: hasValue(e.headline) || hasValue(e.name),
    author: hasValue(e.author),
    datePublished: hasValue(e.datePublished),
    dateModified: hasValue(e.dateModified),
    text: hasValue(e.text) || hasValue(e.articleBody),
  };
}

/** The maximum length of a type name in the report. The value comes from the page. */
const CAP_TYPE = 80;

/**
 * `schema.article.props` does not apply to a documentation page with TechArticle or APIReference markup.
 * Google lists no necessary properties for TechArticle. Documentation is often not signed and has no publication date,
 * and the freshness and byline checks also do not apply to documentation.
 * It also does not apply to the thread markup of a list of threads. The thread properties do not fit a list,
 * and `schema.article` tells about the wrong type (see `mismatchCheck`).
 */
function articlePropsApply(a: ArticleProps, page: PageContext): boolean {
  if (page.pageType === "docs" && DOCS_ARTICLE_TYPES.has(a.type)) return false;
  return !(page.pageType === "index" && (page.mismatch !== null || DISCUSSION_TYPES.has(a.type)));
}

/** `schema.article` for a page whose markup declares a type that does not fit the page (see `SchemaMismatch`). */
function mismatchCheck(m: SchemaMismatch): Check {
  return check(
    "schema.article",
    false,
    `The markup says ${m.declared}, but the page is a list of threads.`,
    `Use CollectionPage or ItemList on the list of threads. Use ${m.declared} only on the page of each thread.`,
  );
}

const SCHEMA_BENEFIT =
  "JSON-LD helps search engines understand entities and makes the page eligible for rich results. Evidence that LLM answer engines use it directly is limited.";

/** The types that fit each kind of page, for the fix of `schema.present`. */
const TYPES_FOR_PAGE: Record<string, string> = {
  article: "On an article, use Article, BlogPosting or NewsArticle with the author and the dates.",
  news: "On a news post, use NewsArticle with headline, datePublished, dateModified, author and publisher.",
  blog: "On a blog post, use BlogPosting with headline, datePublished, dateModified, author and publisher.",
  discussion: "On a forum thread, use DiscussionForumPosting with author, datePublished, text and comment.",
  recipe: "On a recipe page, use Recipe with name, image, recipeIngredient, recipeInstructions and the times.",
  docs: "On a documentation page, use TechArticle or BreadcrumbList.",
  changelog: "On a changelog or release notes, use BreadcrumbList. TechArticle is optional. NewsArticle does not fit release notes.",
  event:
    "On an event page, use Event or a subtype such as MusicEvent. Give it name, startDate, location (a Place with an address) and offers.",
  video: "On a video page, use VideoObject with name, description, thumbnailUrl, uploadDate and embedUrl or contentUrl, and BreadcrumbList.",
  podcast:
    "On a podcast episode, use PodcastEpisode with name, url, datePublished, associatedMedia (an AudioObject with contentUrl) and partOfSeries.",
  localbusiness:
    "On the page of a local business, use LocalBusiness (or a subtype such as Bakery or Restaurant) with name, address, telephone, openingHoursSpecification, geo and url.",
  product:
    "On a product page, use Product with an Offer (price, currency and availability). For a game or an app, use VideoGame or SoftwareApplication.",
  index: "On an index page, use CollectionPage or ItemList, and BreadcrumbList.",
  home: "On the home page, use Organization (name, url, logo and sameAs) and WebSite.",
  other: "Use WebPage, or a more specific type for the main entity of the page, and BreadcrumbList.",
};

function typesForPage(page: PageContext): string {
  const key = page.localBusiness ? "localbusiness" : page.kind === "article" && page.section ? page.section : page.kind;
  const text = TYPES_FOR_PAGE[key] ?? TYPES_FOR_PAGE["other"]!;
  // A root URL has no breadcrumb trail, so the text does not ask for a BreadcrumbList there.
  const base = page.root ? text.replace(/,? and BreadcrumbList\./, ".") : text;
  return page.video && page.kind !== "video" ? `${base} Add VideoObject for the embedded video.` : base;
}

function presentCheck(entityCount: number, allTypes: string[], microdataTypes: string[], missing: MissingType[], page: PageContext): Check {
  const more = allTypes.length > MAX_TYPES_LISTED ? ` (+${allTypes.length - MAX_TYPES_LISTED} more)` : "";
  const listed = cap(allTypes.slice(0, MAX_TYPES_LISTED).join(", "), CAP_TEXT) || "(no @type)";
  const fits = missing.length ? ` Types that fit this page: ${missing.map((m) => m.type).join(", ")}.` : "";
  return check(
    "schema.present",
    entityCount > 0 ? 1 : microdataTypes.length > 0 ? 0.5 : 0,
    entityCount > 0
      ? `JSON-LD found: ${listed}${more}.`
      : microdataTypes.length > 0
        ? `The page uses microdata (${cap(microdataTypes.slice(0, MAX_TYPES_LISTED).join(", "), CAP_TEXT)}). Microdata is valid. JSON-LD is easier to maintain, and Google recommends it.`
        : `No structured data. ${SCHEMA_BENEFIT}`,
    microdataTypes.length > 0
      ? "Add the same entities as JSON-LD. You can keep the microdata, or remove it when the JSON-LD is live."
      : `Add schema.org JSON-LD that describes the page.${fits} ${typesForPage(page)}`,
  );
}

function validCheck(blocks: JsonLdBlock[]): Check[] {
  const invalid = blocks.filter((b) => !b.valid);
  if (!invalid.length) return [];
  return [
    check(
      "schema.valid",
      false,
      `${invalid.length} JSON-LD block(s) fail to parse: ${invalid.map((b) => b.error).join("; ")}.`,
      "Correct the JSON syntax. All consumers ignore invalid blocks and show no warning.",
    ),
  ];
}

const MISSING_ID = {
  Article: "schema.article",
  NewsArticle: "schema.article",
  BlogPosting: "schema.article",
  DiscussionForumPosting: "schema.article",
  Organization: "schema.organization",
  LocalBusiness: "schema.localbusiness",
  Product: "schema.product",
  Event: "schema.event",
  PodcastEpisode: "schema.podcastepisode",
  VideoObject: "schema.videoobject",
  BreadcrumbList: "schema.breadcrumblist",
  FAQPage: "schema.faqpage",
} as const satisfies Record<MissingType["type"], CheckId>;

/** The impact of each missing type comes from the check registry. */
const MISSING_IMPACT = Object.fromEntries(
  Object.entries(MISSING_ID).map(([type, id]) => [type, specOf(id).impact]),
) as Record<MissingType["type"], Impact>;

function missingCheck(m: Recommendation): Check {
  return check(MISSING_ID[m.type], false, m.reason, m.fix);
}

/**
 * Authorship and freshness: the properties that tell who wrote the article and when.
 * A forum post (DiscussionForumPosting) gets the properties that Google needs for it: author, datePublished and text.
 */
function articlePropsCheck(a: ArticleProps, page: PageContext): Check {
  if (DISCUSSION_TYPES.has(a.type) || page.kind === "discussion") {
    const items = { author: a.author, datePublished: a.datePublished, text: a.text || a.headline };
    return check(
      "schema.article.props",
      Object.values(items).filter(Boolean).length / 3,
      `${a.type} properties: author ${yn(items.author)}, datePublished ${yn(items.datePublished)}, text ${yn(items.text)}.`,
      `Add author (a Person with name and url), datePublished and text to the ${a.type}. Add each reply as a Comment with author, datePublished and text.`,
    );
  }
  return check(
    "schema.article.props",
    [a.headline, a.author, a.datePublished, a.dateModified].filter(Boolean).length / 4,
    `${a.type} properties: headline ${yn(a.headline)}, author ${yn(a.author)}, datePublished ${yn(a.datePublished)}, dateModified ${yn(a.dateModified)}.`,
    "Add headline, author (a Person with name and url or sameAs), datePublished and dateModified. These properties state the authorship and the freshness of the article.",
  );
}

// ---------- product properties ----------

/** The value of a property, or of the first offer that has it. `offers` can be an Offer, an AggregateOffer or an array. */
function offersOf(e: JsonObject): JsonObject[] {
  const out: JsonObject[] = [];
  const push = (v: unknown) => {
    for (const x of Array.isArray(v) ? v.slice(0, MAX_OFFERS) : [v]) if (isObject(x)) out.push(x);
  };
  push(e.offers);
  // A ProductGroup often has the offers on its variants.
  if (!out.length && Array.isArray(e.hasVariant)) for (const v of e.hasVariant.slice(0, MAX_OFFERS)) if (isObject(v)) push(v.offers);
  return out.slice(0, MAX_OFFERS);
}

/** The maximum number of offers and variants that `schema.product.props` reads. */
const MAX_OFFERS = 50;

function productProps(e: JsonObject, px: ReadonlySet<string>): ProductProps {
  const types = typesOf(e, px);
  const type = cap(types.find((t) => PRODUCT_ENTITY_TYPES.has(t)) ?? types[0] ?? "Product", CAP_TYPE);
  const offers = offersOf(e);
  const anyOffer = (f: (o: JsonObject) => boolean) => offers.some(f);
  const price = anyOffer((o) => hasValue(o.price) || hasValue(o.lowPrice) || hasValue(o.priceSpecification));
  if (SOFTWARE_TYPES.has(type)) {
    const platform = hasValue(e.applicationCategory) || hasValue(e.operatingSystem) || hasValue(e.gamePlatform);
    return {
      type,
      props: { name: hasValue(e.name), description: hasValue(e.description), "offers or platform": price || platform },
    };
  }
  return {
    type,
    props: {
      name: hasValue(e.name),
      image: hasValue(e.image),
      price,
      priceCurrency: anyOffer((o) => hasValue(o.priceCurrency) || (isObject(o.priceSpecification) && hasValue(o.priceSpecification.priceCurrency))),
      availability: anyOffer((o) => hasValue(o.availability)),
    },
  };
}

/** `schema.product.props`: the properties that answer and shopping engines read from product markup. */
function productPropsCheck(p: ProductProps): Check {
  const entries = Object.entries(p.props);
  const missing = entries.filter(([, ok]) => !ok).map(([k]) => (k === "offers or platform" ? "no offers and no applicationCategory or operatingSystem" : `no ${k}`));
  const software = SOFTWARE_TYPES.has(p.type);
  return check(
    "schema.product.props",
    (entries.length - missing.length) / entries.length,
    missing.length
      ? `${p.type}: ${missing.join(", ")}.`
      : `${p.type} has the properties that answer and shopping engines read.`,
    software
      ? `Add name, description, and offers with price and priceCurrency to the ${p.type}, or add applicationCategory and operatingSystem. For a free game, use price 0. Add aggregateRating when the page shows ratings.`
      : `Add name, image and offers with price, priceCurrency and availability to the ${p.type}. Answer and shopping engines read the price and the availability from it.`,
  );
}

// ---------- event properties ----------

/** The maximum number of locations that `schema.event.props` reads. */
const MAX_LOCATIONS = 20;

/**
 * The event properties that Google reads for event rich results, and that answer engines need to
 * answer "when", "where" and "how much". The score has four equal parts: name, startDate, location and offers.
 * The offers part is the share of price, priceCurrency, availability and url.
 */
function eventProps(e: JsonObject, px: ReadonlySet<string>): EventProps {
  const types = typesOf(e, px);
  const type = cap(types.find((t) => EVENT_TYPES.has(t)) ?? types[0] ?? "Event", CAP_TYPE);
  const problems: string[] = [];
  let points = 0;

  if (hasValue(e.name)) points++;
  else problems.push("no name");

  if (!hasValue(e.startDate)) problems.push("no startDate");
  else if (parseIso8601(e.startDate, SCHEMA_DATE) === null) problems.push("startDate is not an ISO 8601 date");
  else points++;

  const location = locationProblem(e.location, px);
  if (location) problems.push(location);
  else points++;

  const offers = offersOf(e);
  if (!offers.length) problems.push("no offers");
  else {
    const parts: Record<string, boolean> = {
      price: offers.some((o) => hasValue(o.price) || hasValue(o.lowPrice) || hasValue(o.priceSpecification)),
      priceCurrency: offers.some(
        (o) => hasValue(o.priceCurrency) || (isObject(o.priceSpecification) && hasValue(o.priceSpecification.priceCurrency)),
      ),
      availability: offers.some((o) => hasValue(o.availability)),
      url: offers.some((o) => hasValue(o.url)),
    };
    const missing = Object.keys(parts).filter((k) => !parts[k]);
    points += 1 - missing.length / 4;
    if (missing.length) problems.push(`offers have no ${missing.join(", ")}`);
  }
  return { type, problems, score: points / 4 };
}

/**
 * The problem of the event location, or null when one location is complete:
 * a Place with an address, or a VirtualLocation with a url.
 */
function locationProblem(v: unknown, px: ReadonlySet<string>): string | null {
  const list = (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]).slice(0, MAX_LOCATIONS);
  if (!list.some((x) => hasValue(x))) return "no location";
  let problem = "location is not a Place or a VirtualLocation";
  for (const l of list) {
    if (typeof l === "string") {
      problem = "location is text, not a Place with an address";
      continue;
    }
    if (!isObject(l)) continue;
    const types = typesOf(l, px);
    if (types.includes("VirtualLocation")) {
      if (hasValue(l.url)) return null;
      problem = "VirtualLocation has no url";
    } else {
      if (hasValue(l.address)) return null;
      problem = "location has no address";
    }
  }
  return problem;
}

/** `schema.event.props`: the facts of the event that answer engines and event rich results read. */
function eventPropsCheck(ev: EventProps): Check {
  return check(
    "schema.event.props",
    ev.score,
    ev.problems.length
      ? `${ev.type}: ${ev.problems.join(", ")}.`
      : `${ev.type} has name, startDate, location and offers with price, priceCurrency, availability and url.`,
    `Add the missing properties to the ${ev.type}. The event needs name, startDate (ISO 8601 with a time zone) and location. ` +
      "The location is a Place with an address, or a VirtualLocation with a url. " +
      "Add offers with price, priceCurrency, availability and url. For a free event, use price 0. You can also add eventStatus and eventAttendanceMode.",
  );
}

/**
 * The checks from the property rules.
 * schema.props does not score the four Article properties that schema.article.props scores.
 * It scores the other Article rules (image, headline length, author shape, date format and order).
 * The message names the entities and their problems in plain words. The `validation` list has the JSON paths.
 */
function schemaRuleChecks(v: ReturnType<typeof validateSchema>): Check[] {
  const out: Check[] = [];
  const { context, entities, sameAs } = v;
  if (context.bad.length)
    out.push(
      check(
        "schema.context",
        context.ok / context.total,
        `${context.bad.length} of ${context.total} JSON-LD block(s) have no schema.org @context (script index ${context.bad.slice(0, MAX_CONTEXT_INDEXES).join(", ")}).`,
        'Add "@context": "https://schema.org" to each JSON-LD block. Consumers ignore a block without it.',
      ),
    );
  if (v.propsScore !== null) {
    const clean = entities.filter((e) => !e.errors && !e.warnings).length;
    const withErrors = entities.filter((e) => e.errors).length;
    const withWarnings = entities.length - clean - withErrors;
    const worst = entities
      .filter((e) => e.errors || e.warnings)
      .sort((a, b) => b.errors - a.errors || b.warnings - a.warnings)
      .slice(0, MAX_WORST_LISTED)
      .map((e) => cap(`${e.role ? `${e.type} (${e.role})` : e.type}: ${e.problems.join(", ")}.`, MAX_ENTITY_LABEL));
    const capNote = v.capped ? ` The audit examined only the first ${MAX_ENTITIES} entities.` : "";
    const counts = [
      withErrors ? `${withErrors} ${withErrors === 1 ? "has" : "have"} errors` : "",
      withWarnings ? `${withWarnings} ${withWarnings === 1 ? "has" : "have"} only warnings (partial credit)` : "",
    ].filter(Boolean);
    out.push(
      check(
        "schema.props",
        v.propsScore,
        worst.length
          ? `${clean} of ${entities.length} entities have all the recommended properties; ${counts.join(" and ")}. ${worst.join(" ")}${capNote}`
          : `All ${entities.length} entities pass the schema.org property rules.${capNote}`,
        withErrors
          ? "Correct the errors in the validation list first, then add the recommended properties. Rich results need valid properties."
          : "Add the recommended properties that the message names. The validation list shows where each one goes.",
      ),
    );
  }
  if (sameAs.total)
    out.push(
      check(
        "schema.sameas",
        sameAs.ok / sameAs.total,
        `${sameAs.ok} of ${sameAs.total} sameAs URLs are clean external https profiles.`,
        "Use absolute https URLs of external profiles in sameAs. Remove duplicates and links to this site.",
      ),
    );
  return out;
}

const FIX_FOR = {
  Organization: "Add Organization JSON-LD on the home page (name, url, logo, sameAs).",
  Article: "Add Article or BlogPosting JSON-LD with headline, author, datePublished, dateModified and image.",
  NewsArticle: "Add NewsArticle JSON-LD with headline, image, datePublished, dateModified, author and publisher.",
  BlogPosting: "Add BlogPosting JSON-LD with headline, image, datePublished, dateModified, author and publisher.",
  DiscussionForumPosting:
    "Add DiscussionForumPosting JSON-LD with headline, author, datePublished and text. Add each reply as a Comment with author, datePublished and text.",
  LocalBusiness:
    "Add LocalBusiness JSON-LD (or a subtype such as Bakery or Restaurant) with name, address, telephone, openingHoursSpecification, geo and url.",
  Product:
    "Add Product JSON-LD with name, image, brand and offers (price, priceCurrency, availability). Shopping and answer engines read price and availability from it.",
  Event:
    "Add Event JSON-LD (or a subtype such as MusicEvent or EducationEvent) with name, startDate, location and offers. " +
    "The location is a Place with an address, or a VirtualLocation with a url. The offers have price, priceCurrency, availability and url.",
  PodcastEpisode:
    "Add PodcastEpisode JSON-LD with name, url, datePublished, associatedMedia (an AudioObject with contentUrl) and partOfSeries (the PodcastSeries).",
  VideoObject: "Add VideoObject JSON-LD with name, description, thumbnailUrl, uploadDate and embedUrl or contentUrl.",
  BreadcrumbList: "Add BreadcrumbList JSON-LD (≥ 2 ListItems with name, item, position) that shows the site hierarchy.",
  FAQPage:
    "Add FAQPage JSON-LD to the question and answer pairs. Google stopped FAQ rich results on 7 May 2026, but the markup can still help machine readability.",
} as const satisfies Record<MissingType["type"], string>;

// ---------- JSON-LD helpers ----------

/** A non-empty string, or an array or object that contains one (so `author: {}` does not count). */
function hasValue(v: unknown, depth = 0): boolean {
  if (depth > MAX_VALUE_DEPTH) return false;
  if (typeof v === "string") return v.trim().length > 0;
  if (typeof v === "number") return true;
  if (Array.isArray(v)) return v.some((x) => hasValue(x, depth + 1));
  if (isObject(v))
    return Object.entries(v).some(([k, x]) => k !== "@type" && k !== "@context" && hasValue(x, depth + 1));
  return false;
}

function uniq<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

function yn(b: boolean): string {
  return b ? "yes" : "no";
}

export async function checkStructuredData(url: string, ctx: FetchContext = {}): Promise<StructuredDataReport> {
  const res = await fetchPage(url, ctx);
  return analyzeStructuredData(loadHtml(res.body), res.finalUrl);
}
