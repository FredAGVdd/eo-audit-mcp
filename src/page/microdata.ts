/**
 * The schema.org microdata items of a page (`itemscope` and `itemtype`). Some sites, for example Discourse forums,
 * use microdata and no JSON-LD. The page type rules read the types of the top-level items.
 */
import type { Doc, DomNode } from "../html/dom.js";
import { selectInDocument } from "../html/select.js";

/** The maximum number of top-level microdata items that the search reads. */
const MAX_ITEMS = 100;
/** The prefix of a schema.org type URL, without the scheme and the `www.` host. */
const SCHEMA_HOST = "schema.org/";

/** A top-level item: an element with `itemscope` and without `itemprop`. An item with `itemprop` is a property of another item. */
const isTopLevelItem = (n: DomNode) => n.attribs?.["itemscope"] !== undefined && n.attribs["itemprop"] === undefined && n.attribs["itemtype"] !== undefined;

/** The schema.org type names in an `itemtype` value, for example `https://schema.org/Recipe` → `Recipe`. */
export function itemTypes(itemtype: string): string[] {
  const out: string[] = [];
  for (const url of itemtype.trim().split(/[ \t\n\f\r]+/)) {
    const at = url.indexOf(SCHEMA_HOST);
    if (at < 0) continue;
    const name = url.slice(at + SCHEMA_HOST.length).replace(/\/+$/, "");
    if (/^[A-Za-z][A-Za-z\d]{0,63}$/.test(name)) out.push(name);
  }
  return out;
}

/**
 * The schema.org types of each top-level microdata item, in document order. One item with many types is one entry.
 * The search reads at most `MAX_ITEMS` items.
 */
export function microdataItems($: Doc): string[][] {
  return selectInDocument($, isTopLevelItem, MAX_ITEMS)
    .map((el) => itemTypes(el.attribs?.["itemtype"] ?? ""))
    .filter((types) => types.length > 0);
}
