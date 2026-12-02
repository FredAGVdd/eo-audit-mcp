/**
 * JSON-LD patches for the failed structured-data checks.
 *
 * A patch for a missing type is a complete `<script type="application/ld+json">` block. A patch for
 * missing properties (`schema.*.props`) is a JSON object with only the missing properties, to merge
 * into the existing entity. The values come only from the page: the title, the canonical URL, the
 * dates, the byline, the meta description, og:image and og:site_name. All other values are placeholders.
 */
import type { CheckId } from "../checks.js";
import { DISCUSSION_TYPES } from "../schema-rules.js";
import type { MissingType, StructuredDataReport } from "../tools/check-structured-data.js";
import type { PageReport } from "../tools/check-page.js";
import type { MetaOgReport } from "../tools/check-meta-og.js";
import { placeholdersIn, todo, type Patch, type PatchMap } from "./types.js";
import { withoutTracking } from "./head.js";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type Entity = { [key: string]: Json };

/** The maximum number of items in a BreadcrumbList patch. Each item has a URL prefix, so the cap keeps the output linear. */
const MAX_BREADCRUMB_ITEMS = 8;

/** The checks that get a patch for one missing type, and the default type for each. */
const TYPE_CHECKS = {
  "schema.organization": "Organization",
  "schema.localbusiness": "LocalBusiness",
  "schema.article": "Article",
  "schema.product": "Product",
  "schema.event": "Event",
  "schema.podcastepisode": "PodcastEpisode",
  "schema.videoobject": "VideoObject",
  "schema.breadcrumblist": "BreadcrumbList",
} as const satisfies Partial<Record<CheckId, MissingType["type"]>>;

/** The recommended types that the `schema.article` check can name. */
const ARTICLE_CHECK_TYPES: ReadonlySet<string> = new Set(["Article", "NewsArticle", "BlogPosting", "DiscussionForumPosting"]);

/** The page facts that a patch can use. A null value is not on the page. */
interface Facts {
  /** The canonical URL, else the final URL. */
  url: string;
  /** The root URL of the site, for example `https://example.com/`. Null when the URL does not parse. */
  root: string | null;
  title: string | null;
  h1: string | null;
  /** The headline of the content: the H1, then og:title, then <title>. A <title> often ends with the site name. */
  headline: string | null;
  description: string | null;
  /** An absolute http(s) og:image URL. */
  image: string | null;
  siteName: string | null;
  published: string | null;
  modified: string | null;
  author: string | null;
}

/**
 * The patches for the failed checks among the structured-data checks.
 * `schema.valid`, `schema.context`, `schema.props`, `schema.sameas` and `schema.faqpage` get no patch.
 * Their fix changes the existing markup, or it needs content that the tool cannot know.
 */
export function jsonLdPatches(page: PageReport, structured: StructuredDataReport, metaOg: MetaOgReport): PatchMap {
  const facts = factsOf(page, metaOg);
  const out: PatchMap = {};
  for (const c of structured.checks) {
    if (c.score >= 1) continue;
    const patch = patchFor(c.id, page, structured, facts);
    if (patch) out[c.id] = patch;
  }
  return out;
}

function patchFor(id: CheckId, page: PageReport, s: StructuredDataReport, f: Facts): Patch | null {
  switch (id) {
    case "schema.present":
      return presentPatch(page, s, f);
    case "schema.article.props":
      return s.article ? articlePropsPatch(s.article, page, f) : null;
    case "schema.product.props":
      return s.product ? productPropsPatch(s.product, f) : null;
    case "schema.event.props":
      return s.event ? eventPropsPatch(s.event, f) : null;
    default:
      break;
  }
  if (!(id in TYPE_CHECKS)) return null;
  const fallback = TYPE_CHECKS[id as keyof typeof TYPE_CHECKS];
  const type = id === "schema.article" ? (s.missingRecommended.find((m) => ARTICLE_CHECK_TYPES.has(m.type))?.type ?? fallback) : fallback;
  const entity = entityFor(type, f);
  return entity ? scriptPatch([entity], `Add this script to the <head> of the page. It adds the ${type} entity.`) : null;
}

// ---------- page facts ----------

function factsOf(page: PageReport, metaOg: MetaOgReport): Facts {
  // Without a canonical URL, use the final URL without tracking parameters, as the head patches do.
  const url = isHttpUrl(page.canonical) ? page.canonical : withoutTracking(page.finalUrl);
  let root: string | null = null;
  try {
    root = `${new URL(url).origin}/`;
  } catch {
    root = null;
  }
  const og = metaOg.openGraph;
  return {
    url,
    root,
    title: nonEmpty(page.title) ?? nonEmpty(og["og:title"]),
    h1: nonEmpty(page.headings.find((h) => h.level === 1)?.text),
    headline:
      nonEmpty(page.headings.find((h) => h.level === 1)?.text) ?? nonEmpty(og["og:title"]) ?? nonEmpty(page.title),
    description: nonEmpty(page.metaDescription) ?? nonEmpty(og["og:description"]),
    image: isHttpUrl(og["og:image"]) ? og["og:image"]!.trim() : null,
    siteName: nonEmpty(og["og:site_name"]),
    published: page.dates.published,
    modified: page.dates.modified,
    author: nonEmpty(page.author),
  };
}

function nonEmpty(s: string | null | undefined): string | null {
  const t = s?.trim();
  return t ? t : null;
}

function isHttpUrl(s: string | null | undefined): s is string {
  if (!s) return false;
  try {
    const u = new URL(s.trim());
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

// ---------- schema.present ----------

/**
 * One script with an @graph of the types that fit the page. Most types come from the recommendations
 * of the structured-data tool (`missingRecommended`). The tool does not recommend some types one by one
 * (WebSite, Recipe, TechArticle, CollectionPage, WebPage). These types come from the page type.
 * A page with microdata or with JSON-LD that does not parse gets no patch: the fix changes the existing markup.
 */
function presentPatch(page: PageReport, s: StructuredDataReport, f: Facts): Patch | null {
  if (s.microdataTypes.length > 0 || s.jsonLd.some((b) => !b.valid)) return null;
  const types: string[] = s.missingRecommended.map((m) => m.type).filter((t) => t !== "FAQPage");
  const main = MAIN_TYPE_FOR_PAGE[page.pageType];
  if (main && !types.includes(main)) types.splice(page.pageType === "home" ? types.length : 0, 0, main);
  const entities = types.map((t) => entityFor(t, f)).filter((e): e is Entity => e !== null);
  if (!entities.length) return null;
  // Name the types of the entities in the script: a type without an entity (for example a breadcrumb
  // for the root URL) is not in it.
  const added = entities.map((e) => String(e["@type"]));
  return scriptPatch(entities, `Add this script to the <head> of the page. It adds ${listOf(added)}.`);
}

/** The type that the tool does not recommend one by one, for each page type. The other types come from `missingRecommended`. */
const MAIN_TYPE_FOR_PAGE: Partial<Record<PageReport["pageType"], string>> = {
  home: "WebSite",
  video: "VideoObject",
  recipe: "Recipe",
  docs: "TechArticle",
  changelog: "TechArticle",
  index: "CollectionPage",
  other: "WebPage",
};

function listOf(types: string[]): string {
  if (types.length < 2) return types.join("");
  return `${types.slice(0, -1).join(", ")} and ${types[types.length - 1]}`;
}

// ---------- entity templates ----------

function entityFor(type: string, f: Facts): Entity | null {
  switch (type) {
    case "Organization":
      return organization(f);
    case "LocalBusiness":
      return localBusiness(f);
    case "WebSite":
      return { "@type": "WebSite", name: f.siteName ?? todo("the name of the site"), url: f.root ?? todo("the URL of the home page") };
    case "WebPage":
    case "CollectionPage":
      return { "@type": type, name: f.title ?? todo("the title of the page"), url: f.url, ...(f.description ? { description: f.description } : {}) };
    case "Article":
    case "NewsArticle":
    case "BlogPosting":
    case "TechArticle":
      return article(type, f);
    case "DiscussionForumPosting":
      return {
        "@type": type,
        headline: f.headline ?? todo("the title of the thread"),
        text: todo("the text of the first post"),
        url: f.url,
        datePublished: f.published ?? todo("the date of the first post (ISO 8601)"),
        author: person(f),
      };
    case "Recipe":
      return {
        "@type": "Recipe",
        name: f.h1 ?? f.title ?? todo("the name of the recipe"),
        image: f.image ?? todo("the URL of a photo of the dish"),
        recipeIngredient: [todo("one ingredient per item")],
        recipeInstructions: [{ "@type": "HowToStep", text: todo("one step per item") }],
        totalTime: todo("the total time (ISO 8601 duration, for example PT45M)"),
      };
    case "Product":
      return product(f);
    case "Event":
      return event(f);
    case "PodcastEpisode":
      return {
        "@type": "PodcastEpisode",
        name: f.h1 ?? f.title ?? todo("the title of the episode"),
        url: f.url,
        datePublished: f.published ?? todo("the publication date (ISO 8601)"),
        ...(f.description ? { description: f.description } : {}),
        associatedMedia: { "@type": "AudioObject", contentUrl: todo("the URL of the audio file") },
        partOfSeries: { "@type": "PodcastSeries", name: todo("the name of the podcast"), url: todo("the URL of the podcast") },
      };
    case "VideoObject":
      return {
        "@type": "VideoObject",
        name: todo("the title of the video"),
        description: todo("a description of the video"),
        thumbnailUrl: todo("the URL of the video thumbnail"),
        uploadDate: todo("the upload date (ISO 8601)"),
        embedUrl: todo("the URL of the video player (the src of the iframe)"),
      };
    case "BreadcrumbList":
      return breadcrumbs(f);
    default:
      return null;
  }
}

function organization(f: Facts): Entity {
  return {
    "@type": "Organization",
    name: f.siteName ?? todo("the name of the organization"),
    url: f.root ?? todo("the URL of the home page"),
    logo: todo("the URL of the logo (at least 112x112 pixels)"),
    sameAs: [todo("the URL of a profile of the organization on another site")],
  };
}

function localBusiness(f: Facts): Entity {
  return {
    "@type": "LocalBusiness",
    name: f.siteName ?? todo("the name of the business"),
    url: f.root ?? todo("the URL of the home page"),
    ...(f.image ? { image: f.image } : {}),
    telephone: todo("the phone number in international format"),
    address: postalAddress(),
    geo: { "@type": "GeoCoordinates", latitude: todo("the latitude"), longitude: todo("the longitude") },
    openingHoursSpecification: [
      {
        "@type": "OpeningHoursSpecification",
        dayOfWeek: [todo("the days, for example Monday")],
        opens: todo("the time when the business opens, for example 09:00"),
        closes: todo("the time when the business closes, for example 17:00"),
      },
    ],
  };
}

function postalAddress(): Entity {
  return {
    "@type": "PostalAddress",
    streetAddress: todo("the street and number"),
    addressLocality: todo("the city"),
    postalCode: todo("the postal code"),
    addressCountry: todo("the two-letter country code"),
  };
}

function person(f: Facts): Entity {
  return {
    "@type": "Person",
    name: f.author ?? todo("the name of the author"),
    url: todo("the URL of the author page or profile"),
  };
}

function article(type: string, f: Facts): Entity {
  return {
    "@type": type,
    headline: f.headline ?? todo("the headline of the article"),
    ...(f.description ? { description: f.description } : {}),
    image: f.image ?? todo("the URL of the main image"),
    datePublished: f.published ?? todo("the publication date (ISO 8601)"),
    dateModified: f.modified ?? todo("the date of the last change (ISO 8601). Use datePublished if the page did not change"),
    author: person(f),
    publisher: { "@type": "Organization", name: f.siteName ?? todo("the name of the publisher"), url: f.root ?? todo("the URL of the home page") },
    mainEntityOfPage: f.url,
  };
}

function product(f: Facts): Entity {
  return {
    "@type": "Product",
    name: f.h1 ?? f.title ?? todo("the name of the product"),
    image: f.image ?? todo("the URL of a product image"),
    description: f.description ?? todo("a description of the product"),
    brand: { "@type": "Brand", name: todo("the brand of the product") },
    offers: offer(f, ["price", "priceCurrency", "availability", "url"]),
  };
}

/** An Offer with the given properties. The price, the currency and the availability are never on the page as facts that the tool reads. */
function offer(f: Facts, props: string[]): Entity {
  const out: Entity = { "@type": "Offer" };
  for (const p of props) {
    if (p === "price") out.price = todo("the price as a number, for example 19.99 (0 when free)");
    else if (p === "priceCurrency") out.priceCurrency = todo("the ISO 4217 currency code, for example EUR");
    else if (p === "availability") out.availability = todo("https://schema.org/InStock or https://schema.org/OutOfStock");
    else if (p === "url") out.url = f.url;
  }
  return out;
}

function event(f: Facts): Entity {
  return {
    "@type": "Event",
    name: f.h1 ?? f.title ?? todo("the name of the event"),
    ...(f.description ? { description: f.description } : {}),
    ...(f.image ? { image: f.image } : {}),
    startDate: todo("the start date and time (ISO 8601 with a time zone)"),
    endDate: todo("the end date and time (ISO 8601 with a time zone)"),
    eventStatus: todo("https://schema.org/EventScheduled or another EventStatusType"),
    eventAttendanceMode: todo("https://schema.org/OfflineEventAttendanceMode, OnlineEventAttendanceMode or MixedEventAttendanceMode"),
    location: place(),
    offers: { ...offer(f, ["price", "priceCurrency", "availability"]), url: todo("the URL of the ticket page") },
    organizer: { "@type": "Organization", name: todo("the name of the organizer"), url: todo("the URL of the organizer") },
  };
}

function place(): Entity {
  return { "@type": "Place", name: todo("the name of the venue"), address: postalAddress() };
}

/**
 * A BreadcrumbList from the URL path: "Home", one item for each path segment, and the page.
 * The item URLs are the prefixes of the page URL. The names of the segments are placeholders, because a path segment is not a page name.
 * A deep path keeps the first segments and the page, so that the list has a maximum of MAX_BREADCRUMB_ITEMS items.
 */
function breadcrumbs(f: Facts): Entity | null {
  if (!f.root) return null;
  let u: URL;
  try {
    u = new URL(f.url);
  } catch {
    return null;
  }
  const slash = u.pathname.endsWith("/");
  const segments = u.pathname.split("/").filter(Boolean);
  if (!segments.length) return null;
  const parents = segments.slice(0, Math.min(segments.length - 1, MAX_BREADCRUMB_ITEMS - 2));
  const items: Entity[] = [{ name: "Home", item: f.root }];
  let path = "";
  for (const s of parents) {
    path += `/${s}`;
    // The tool does not know if a page exists at the section path, so the URL is a placeholder too.
    const guess = `${u.origin}${path}${slash ? "/" : ""}`;
    items.push({
      name: todo(`the name of the section ${path}`),
      item: todo(`the URL of the section page, for example ${guess}. Remove this item if there is no such page`),
    });
  }
  items.push({ name: f.h1 ?? f.title ?? todo("the name of this page"), item: f.url });
  return {
    "@type": "BreadcrumbList",
    itemListElement: items.map((it, i) => ({ "@type": "ListItem", position: i + 1, ...it })),
  };
}

// ---------- schema.*.props ----------

function articlePropsPatch(a: NonNullable<StructuredDataReport["article"]>, page: PageReport, f: Facts): Patch | null {
  const out: Entity = {};
  if (DISCUSSION_TYPES.has(a.type) || page.pageType === "discussion") {
    if (!a.author) out.author = person(f);
    if (!a.datePublished) out.datePublished = f.published ?? todo("the date of the first post (ISO 8601)");
    if (!a.text && !a.headline) out.text = todo("the text of the first post");
  } else {
    if (!a.headline) out.headline = f.headline ?? todo("the headline of the article");
    if (!a.author) out.author = person(f);
    if (!a.datePublished) out.datePublished = f.published ?? todo("the publication date (ISO 8601)");
    if (!a.dateModified) out.dateModified = f.modified ?? todo("the date of the last change (ISO 8601). Use datePublished if the page did not change");
  }
  return fragmentPatch(out, a.type);
}

function productPropsPatch(p: NonNullable<StructuredDataReport["product"]>, f: Facts): Patch | null {
  const missing = new Set(Object.keys(p.props).filter((k) => !p.props[k]));
  const out: Entity = {};
  if (missing.has("name")) out.name = f.h1 ?? f.title ?? todo("the name of the product");
  if (missing.has("image")) out.image = f.image ?? todo("the URL of a product image");
  if (missing.has("description")) out.description = f.description ?? todo("a description of the product");
  const offerProps = ["price", "priceCurrency", "availability"].filter((k) => missing.has(k));
  if (missing.has("offers or platform")) offerProps.push("price", "priceCurrency");
  if (offerProps.length) out.offers = offer(f, offerProps);
  return fragmentPatch(out, p.type, "offers");
}

/** The properties of the problems that `schema.event.props` names (see `eventProps` in the structured-data tool). */
function eventPropsPatch(ev: NonNullable<StructuredDataReport["event"]>, f: Facts): Patch | null {
  const out: Entity = {};
  for (const problem of ev.problems) {
    if (problem === "no name") out.name = f.h1 ?? f.title ?? todo("the name of the event");
    else if (problem.startsWith("startDate") || problem === "no startDate")
      out.startDate = todo("the start date and time (ISO 8601 with a time zone)");
    else if (problem === "VirtualLocation has no url") out.location = { "@type": "VirtualLocation", url: todo("the URL of the online event") };
    else if (problem === "no location" || problem.startsWith("location ")) out.location = place();
    else if (problem === "no offers") out.offers = { ...offer(f, ["price", "priceCurrency", "availability"]), url: todo("the URL of the ticket page") };
    else if (problem.startsWith("offers have no ")) {
      const props = problem.slice("offers have no ".length).split(", ");
      const o = offer(f, props.filter((p) => p !== "url"));
      if (props.includes("url")) o.url = todo("the URL of the ticket page");
      out.offers = o;
    }
  }
  return fragmentPatch(out, ev.type, "offers");
}

/** A JSON object with the missing properties of one entity. `nested` is a property whose object goes into the existing object of that name. */
function fragmentPatch(props: Entity, type: string, nested?: string): Patch | null {
  if (!Object.keys(props).length) return null;
  const merge = nested && nested in props ? ` If the ${type} already has ${nested}, add the properties of ${nested} to it.` : "";
  return patch(json(props), `Add these properties to the ${type} entity in the JSON-LD of the page.${merge}`);
}

// ---------- output ----------

function scriptPatch(entities: Entity[], apply: string): Patch {
  const body: Entity =
    entities.length === 1
      ? { "@context": "https://schema.org", ...entities[0]! }
      : { "@context": "https://schema.org", "@graph": entities };
  return patch(`<script type="application/ld+json">\n${json(body)}\n</script>`, apply);
}

function patch(content: string, apply: string): Patch {
  return { kind: "json-ld", apply, content, placeholders: placeholdersIn(content) };
}

/**
 * JSON with a 2-space indent. The function writes "</" as `<\/` and "<!--" as `<!--`.
 * Thus a value from the page cannot close the script element. The result is still valid JSON.
 */
function json(value: Json): string {
  return JSON.stringify(value, null, 2).replace(/<(\/|!--)/g, (_m, g: string) => (g === "/" ? "<\\/" : "\\u003c!--"));
}
