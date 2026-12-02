/**
 * The JSON-LD functions that the checkers share: the script blocks, the comment and CDATA wrappers,
 * the top-level entities (with `@graph`) and the nested entities.
 *
 * All walks have a depth limit, so a hostile, deeply nested block cannot stall them.
 */
import type { Doc } from "./html/dom.js";
import { elementsNamed } from "./html/select.js";
import { isObject, type JsonObject } from "./json.js";
import { ARTICLE_TYPES, schemaPrefixes, typesOf } from "./schema-rules.js";

/** One `<script type="application/ld+json">` block. */
export interface JsonLdScript {
  /** The position of the script among all JSON-LD scripts of the page. */
  index: number;
  /** The parsed value. Undefined when the block does not parse. */
  parsed?: unknown;
  /** The parse error. Present when the block does not parse. */
  error?: string;
  /** The compact IRI prefixes of the block that map to schema.org. */
  prefixes: ReadonlySet<string>;
}

export interface JsonLdLimits {
  /** The maximum number of scripts to read. */
  maxBlocks?: number;
  /** A script with more characters than this is not parsed. */
  maxChars?: number;
}

/** The limits for the page analysis (dates, byline, page type). The structured-data audit reads all blocks. */
export const PAGE_JSONLD_LIMITS: Required<JsonLdLimits> = { maxBlocks: 20, maxChars: 500_000 };

const MAX_GRAPH_DEPTH = 10;
const MAX_WALK_DEPTH = 20;

const LEADING_WRAPPERS = ["<!--", "//<![CDATA[", "/*<![CDATA[*/", "<![CDATA["];
const TRAILING_WRAPPERS = ["-->", "//]]>", "/*]]>*/", "]]>"];

/** A block can have a comment wrapper and a CDATA wrapper. The removal stops after this number of passes. */
const WRAPPER_PASSES = 2;

/**
 * Remove the HTML comment and CDATA wrappers that some CMSes put around a JSON-LD block.
 * The function uses only `startsWith`, `endsWith` and `trim`, and a fixed number of passes, so it is linear.
 */
export function stripJsonNoise(raw: string): string {
  let s = raw.trim();
  for (let pass = 0, changed = true; changed && pass < WRAPPER_PASSES; pass++) {
    changed = false;
    for (const w of LEADING_WRAPPERS) {
      const compact = s.startsWith("//") ? `//${s.slice(2).trimStart()}` : s;
      if (compact.startsWith(w)) {
        s = compact.slice(w.length).trim();
        changed = true;
      }
    }
    for (const w of TRAILING_WRAPPERS) {
      if (s.endsWith(w)) {
        s = s.slice(0, -w.length).trim();
        if (w === "]]>" && s.endsWith("//")) s = s.slice(0, -2).trim();
        changed = true;
      }
    }
  }
  return s;
}

/** Read and parse the JSON-LD scripts of a page. An empty script gives no entry. */
export function readJsonLd($: Doc, limits: JsonLdLimits = {}): JsonLdScript[] {
  const out: JsonLdScript[] = [];
  // The tag index of the document, not a selector: a selector reads the whole document each time.
  const scripts = elementsNamed($, "script").filter(
    (el) => (el.attribs?.["type"] ?? "").trim().toLowerCase() === "application/ld+json",
  );
  const count = Math.min(scripts.length, limits.maxBlocks ?? Infinity);
  for (let index = 0; index < count; index++) {
    // A script element holds raw text only: its children are text nodes.
    const text = (scripts[index]?.children ?? []).map((c) => c.data ?? "").join("");
    if (limits.maxChars !== undefined && text.length > limits.maxChars) continue;
    const raw = stripJsonNoise(text);
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      // Each block has its own @context, so it has its own compact IRI prefixes (for example "schema:Article").
      out.push({ index, parsed, prefixes: schemaPrefixes(parsed) });
    } catch (err) {
      out.push({ index, error: (err as Error).message, prefixes: new Set() });
    }
  }
  return out;
}

const pageCache = new WeakMap<Doc, JsonLdScript[]>();

/** The JSON-LD scripts of a page with `PAGE_JSONLD_LIMITS`. The module keeps the result for each document. */
export function pageJsonLd($: Doc): JsonLdScript[] {
  let blocks = pageCache.get($);
  if (!blocks) {
    blocks = readJsonLd($, PAGE_JSONLD_LIMITS);
    pageCache.set($, blocks);
  }
  return blocks;
}

/** The top-level objects of a parsed block, with the members of `@graph` containers (also nested graphs). */
export function topLevelEntities(parsed: unknown): JsonObject[] {
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.filter(isObject).flatMap((e) => flattenGraph(e));
}

/** Expand `@graph` containers. A container without `@type` is not an entity. */
function flattenGraph(e: JsonObject, depth = 0): JsonObject[] {
  const graph = e["@graph"];
  if (!Array.isArray(graph) || depth > MAX_GRAPH_DEPTH) return [e];
  const members = graph.filter(isObject).flatMap((m) => flattenGraph(m, depth + 1));
  if (typesOf(e).length) members.unshift(e);
  return members;
}

/** Every object that has an `@type`, at any depth. */
export function deepEntities(v: unknown, depth = 0): JsonObject[] {
  if (depth > MAX_WALK_DEPTH) return [];
  if (Array.isArray(v)) return v.flatMap((x) => deepEntities(x, depth + 1));
  if (!isObject(v)) return [];
  const self = typesOf(v).length ? [v] : [];
  return [...self, ...Object.values(v).flatMap((x) => deepEntities(x, depth + 1))];
}

/** Every `@type` at any depth, with duplicates. */
export function deepTypes(v: unknown, px: ReadonlySet<string>, depth = 0): string[] {
  if (depth > MAX_WALK_DEPTH) return [];
  if (Array.isArray(v)) return v.flatMap((x) => deepTypes(x, px, depth + 1));
  if (!isObject(v)) return [];
  return [...typesOf(v, px), ...Object.values(v).flatMap((x) => deepTypes(x, px, depth + 1))];
}

/** The `@type`s of the top-level entities of the blocks that parse. */
export function topLevelTypes(blocks: JsonLdScript[]): string[] {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.parsed === undefined) continue;
    for (const e of topLevelEntities(b.parsed)) for (const t of typesOf(e, b.prefixes)) out.push(t);
  }
  return out;
}

/**
 * The top-level entities of the blocks that parse, with their expanded types. One entity with many types
 * (`"@type": ["NewsArticle", "Article"]`) is one item. Two entities with the same `@id` are one item.
 */
export function topLevelTypedEntities(blocks: JsonLdScript[]): MainEntity[] {
  const out: MainEntity[] = [];
  const ids = new Set<string>();
  for (const b of blocks) {
    if (b.parsed === undefined) continue;
    for (const e of topLevelEntities(b.parsed)) {
      const types = typesOf(e, b.prefixes);
      if (!types.length) continue;
      const id = typeof e["@id"] === "string" ? e["@id"] : undefined;
      if (id !== undefined) {
        if (ids.has(id)) continue;
        ids.add(id);
      }
      out.push({ entity: e, types });
    }
  }
  return out;
}

/** The first Article entity at any depth (for example WebPage.mainEntity → Article), and the prefixes of its block. */
export function findArticleEntity(blocks: JsonLdScript[]): JsonObject | undefined {
  for (const b of blocks) {
    if (b.parsed === undefined) continue;
    for (const top of topLevelEntities(b.parsed)) {
      const found = deepEntities(top).find((x) => typesOf(x, b.prefixes).some((t) => ARTICLE_TYPES.has(t)));
      if (found) return found;
    }
  }
  return undefined;
}

/** A top-level entity, or the `mainEntity` of a top-level entity, with its expanded types. */
export interface MainEntity {
  entity: JsonObject;
  types: string[];
}

/** The maximum number of main entities that `mainEntities` returns. */
const MAX_MAIN_ENTITIES = 100;

/**
 * The top-level entities of the blocks that parse, and the `mainEntity` values of these entities
 * (one level, for example WebPage.mainEntity → Recipe). The result is in document order, and the main entity
 * of an entity comes right after it.
 */
export function mainEntities(blocks: JsonLdScript[]): MainEntity[] {
  const out: MainEntity[] = [];
  for (const b of blocks) {
    if (b.parsed === undefined) continue;
    for (const top of topLevelEntities(b.parsed)) {
      if (out.length >= MAX_MAIN_ENTITIES) return out;
      out.push({ entity: top, types: typesOf(top, b.prefixes) });
      const main = top.mainEntity;
      for (const m of Array.isArray(main) ? main : [main]) {
        if (isObject(m) && out.length < MAX_MAIN_ENTITIES) out.push({ entity: m, types: typesOf(m, b.prefixes) });
      }
    }
  }
  return out;
}

/** The expanded types of all main entities (see `mainEntities`). */
export function mainEntityTypes(blocks: JsonLdScript[]): string[] {
  return mainEntities(blocks).flatMap((e) => e.types);
}

/**
 * The JSON-LD types of a page content that is not an Article: a forum post, a social post, a question and a recipe.
 * Their author and their dates are the byline and the dates of the page.
 */
export const CONTENT_ENTITY_TYPES: ReadonlySet<string> = new Set([
  "DiscussionForumPosting",
  "SocialMediaPosting",
  "Question",
  "Recipe",
  "HowTo",
]);

/**
 * The entity that the page is about, for the byline and the dates. The first Article entity at any depth
 * comes first (see `findArticleEntity`). Else the first main entity with a type in `CONTENT_ENTITY_TYPES`.
 */
export function findContentEntity(blocks: JsonLdScript[]): JsonObject | undefined {
  return findArticleEntity(blocks) ?? mainEntities(blocks).find((e) => e.types.some((t) => CONTENT_ENTITY_TYPES.has(t)))?.entity;
}

/** The maximum number of author names that `authorNames` returns. */
const MAX_AUTHOR_NAMES = 3;

/**
 * The names in the `author` value of an entity: a string, a Person with a `name`, or an array of them.
 * An Organization is not a byline, so the function ignores it.
 */
export function authorNames(entity: JsonObject): string[] {
  const raw = entity.author;
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  const names: string[] = [];
  for (const a of list) {
    if (names.length >= MAX_AUTHOR_NAMES) break;
    if (typeof a === "string") {
      // Some sites put the URL of the profile page in a string author. A URL is not a name.
      if (a.trim() && !a.includes("://")) names.push(a.trim());
      continue;
    }
    if (!isObject(a)) continue;
    const types = typesOf(a);
    if (types.length && !types.includes("Person")) continue;
    if (typeof a.name === "string" && a.name.trim()) names.push(a.name.trim());
  }
  return names;
}
