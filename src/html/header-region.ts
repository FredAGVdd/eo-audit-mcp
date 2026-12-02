/**
 * The header region of an article: the elements near the H1 that usually show the byline and the date.
 */
import { clean } from "../text.js";
import { boundedText, type MainContent } from "./content.js";
import { childElements, isElement, nextElement, wrap, type Doc, type DomNode } from "./dom.js";
import { findInMainContent, isTag, selectFirst } from "./select.js";

/** The maximum number of elements after the H1 that the header region contains. */
export const HEADER_REGION_ELEMENTS = 8;
/** An element of the header region with more text than this is body text, not a byline or a date line. */
export const HEADER_REGION_MAX_CHARS = 300;
/** The number of levels that the search goes up from an H1 without a next sibling. */
const HEADER_REGION_CLIMB = 3;

/**
 * The header region of an article: the elements near the H1 that usually show the byline and the date.
 * The region contains these elements:
 * - the `<header>` that contains the H1, if there is one
 * - up to `HEADER_REGION_ELEMENTS` elements after the H1. If the H1 has no next sibling,
 *   the search uses the siblings of the parent, for at most `HEADER_REGION_CLIMB` levels.
 *
 * The H1 is the first H1 in the main content, else the first H1 of the page.
 */
export function headerRegion($: Doc, mc: MainContent): DomNode[] {
  const h1 = findInMainContent($, mc, isTag("h1"), 1)[0] ?? selectFirst($, isTag("h1"));
  if (!h1) return [];
  const region: DomNode[] = [];
  const header: DomNode | undefined = wrap($, h1).closest("header").get(0);
  if (header) region.push(header);
  // The walk reads the siblings one at a time and stops at the limit. A cheerio `nextAll` reads all siblings.
  let start: DomNode = h1;
  for (let i = 0; i < HEADER_REGION_CLIMB && nextElement(start) === null && isElementParent(start.parent); i++) {
    start = start.parent!;
  }
  for (let el = nextElement(start); el !== null && region.length < HEADER_REGION_ELEMENTS + (header ? 1 : 0); el = nextElement(el)) {
    region.push(el);
  }
  return region;
}

/** True when the parent is an element, not the document. */
function isElementParent(parent: DomNode | null | undefined): boolean {
  return parent !== null && parent !== undefined && isElement(parent);
}

/**
 * The short text lines of the header region. An element with long text gives the lines of its
 * child elements instead (one level only), so that the body text does not count.
 */
export function headerRegionLines(region: readonly DomNode[]): string[] {
  const lines: string[] = [];
  for (const el of region) {
    const text = shortText(el);
    if (text !== null) {
      if (text) lines.push(text);
      continue;
    }
    for (const child of childElements(el, HEADER_REGION_ELEMENTS)) {
      const t = shortText(child);
      if (t) lines.push(t);
    }
  }
  return lines;
}

/** The header region reads at most this number of characters of one element. The whitespace counts. */
const HEADER_REGION_READ_CHARS = HEADER_REGION_MAX_CHARS * 4;

/**
 * The visible text of an element with at most `HEADER_REGION_MAX_CHARS` characters, or null for a longer text.
 * The read has a bound, so an element with the full article in it costs little.
 */
function shortText(el: DomNode): string | null {
  const text = clean(boundedText(el, HEADER_REGION_READ_CHARS + 1, " "));
  return text.length <= HEADER_REGION_MAX_CHARS ? text : null;
}
