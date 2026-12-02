/**
 * The structure elements in the main content that an answer engine can quote: lists, tables and
 * question headings. The `isQuestionText` rule is the one definition of a question heading for all checkers.
 */
import { boundedText, type MainContent } from "../html/content.js";
import { childElements, nextElement, type Doc, type DomNode } from "../html/dom.js";
import { findInMainContent, isTag, type Selector } from "../html/select.js";
import { clean } from "../text.js";

/** The structure elements in the main content that an answer engine can quote. */
export interface ContentStructure {
  /** Lists (`ul`, `ol`) with 2 or more items. A list that contains only links (navigation, tags) does not count. */
  lists: number;
  /** Tables with 2 or more rows. */
  tables: number;
  /** H2 and H3 headings that end with "?" and have a paragraph after them. */
  questionHeadings: number;
}

/** The maximum number of elements of each kind that the structure search reads. */
const MAX_STRUCTURE_ELEMENTS = 200;
/** The maximum number of list items that the search reads in one list. */
const MAX_LIST_ITEMS = 50;
/** The maximum number of nodes that a bounded subtree test visits. */
const SUBTREE_BUDGET = 2_000;

/** True when a heading text is a question: it ends with "?" (also the full-width "？"). */
export function isQuestionText(text: string): boolean {
  const t = clean(text);
  return t.endsWith("?") || t.endsWith("？");
}

/** The question test reads at most this number of characters of a heading. */
const QUESTION_HEADING_CHARS = 500;

/** The text of a heading for the question test, read with a bound. */
export function headingText(el: DomNode): string {
  return boundedText(el, QUESTION_HEADING_CHARS, " ");
}

/** True when a paragraph follows the heading: the next sibling is a `<p>` or starts with one. */
export function hasAnswerAfter(el: DomNode): boolean {
  const next = nextElement(el);
  return next !== null && (next.name === "p" || childElements(next, 1)[0]?.name === "p");
}

/**
 * True when the subtree has a letter or a digit outside a link. The walk stops after
 * `SUBTREE_BUDGET` nodes, and then the result is true.
 */
function hasTextOutsideLinks(root: DomNode): boolean {
  const stack: Array<[DomNode, boolean]> = [[root, false]];
  let visited = 0;
  while (stack.length) {
    if (++visited > SUBTREE_BUDGET) return true;
    const [n, inLink] = stack.pop()!;
    if (n.type === "text") {
      if (!inLink && /[\p{L}\p{N}]/u.test(n.data ?? "")) return true;
      continue;
    }
    if (n.type !== "tag" || !n.children) continue;
    const link = inLink || n.name === "a";
    for (const c of n.children) stack.push([c, link]);
  }
  return false;
}

/** True when the subtree has at least `min` elements with the tag name. The walk has a node limit. */
function hasDescendants(root: DomNode, name: string, min: number): boolean {
  const stack: DomNode[] = [...(root.children ?? [])];
  let found = 0;
  let visited = 0;
  while (stack.length && visited++ < SUBTREE_BUDGET) {
    const n = stack.pop()!;
    if (n.type !== "tag") continue;
    if (n.name === name && ++found >= min) return true;
    if (n.children) for (const c of n.children) stack.push(c);
  }
  return false;
}

/** The first `max` `<li>` children of a list. */
function listItems(list: DomNode, max: number): DomNode[] {
  const items: DomNode[] = [];
  for (const c of list.children ?? []) {
    if (items.length >= max) break;
    if (c.type === "tag" && c.name === "li") items.push(c);
  }
  return items;
}

/** The lists, tables and question headings in the main content. */
export function contentStructure($: Doc, main: MainContent): ContentStructure {
  const first = (selector: Selector) => findInMainContent($, main, selector, MAX_STRUCTURE_ELEMENTS);
  const lists = first(isTag("ul", "ol")).filter((el) => {
    const items = listItems(el, MAX_LIST_ITEMS);
    if (items.length < 2) return false;
    // A list where each item is only a link is navigation, a tag list or a table of contents.
    return items.some((li) => hasTextOutsideLinks(li));
  }).length;
  const tables = first(isTag("table")).filter((el) => hasDescendants(el, "tr", 2)).length;
  const questionHeadings = first(isTag("h2", "h3")).filter((el) => isQuestionText(headingText(el)) && hasAnswerAfter(el)).length;
  return { lists, tables, questionHeadings };
}

/** The maximum number of paragraphs that the bold-label search reads. */
const MAX_LABEL_PARAGRAPHS = 500;
/** A bold label has at most this number of words. */
export const BOLD_LABEL_MAX_WORDS = 8;
/** The bold-label search reads at most this number of characters of one paragraph. */
const BOLD_LABEL_READ_CHARS = 200;
/** The end of a sentence or a salutation ("Dear players,"). A label does not end with these signs. */
const SENTENCE_END = /[.,;]$/;

/** The bold paragraphs that a page uses as section labels in place of headings. */
export interface BoldLabels {
  /** The number of bold labels, at most `MAX_LABEL_PARAGRAPHS`. */
  count: number;
  /** The text of the first bold label, or null. */
  example: string | null;
}

/** The one `<strong>` or `<b>` child of a paragraph that has no other text, or null. */
function onlyBoldChild(p: DomNode): DomNode | null {
  let bold: DomNode | null = null;
  for (const c of p.children ?? []) {
    if (c.type === "text") {
      if ((c.data ?? "").trim()) return null;
      continue;
    }
    if (c.type !== "tag" || c.name === "br") continue;
    if (bold !== null || (c.name !== "strong" && c.name !== "b")) return null;
    bold = c;
  }
  return bold;
}

/**
 * The paragraphs in the main content that contain only bold text with 1 to `BOLD_LABEL_MAX_WORDS` words, for example
 * `<p><strong>Changes</strong></p>`. Such a paragraph looks like a heading, but engines do not read it as a heading.
 * A text that ends with ".", "," or ";" is a sentence or a salutation, not a label.
 */
export function boldLabels($: Doc, main: MainContent): BoldLabels {
  let count = 0;
  let example: string | null = null;
  for (const p of findInMainContent($, main, isTag("p"), MAX_LABEL_PARAGRAPHS)) {
    const bold = onlyBoldChild(p);
    if (bold === null) continue;
    const text = clean(boundedText(bold, BOLD_LABEL_READ_CHARS + 1, " "));
    const words = text ? text.split(" ").length : 0;
    if (words === 0 || words > BOLD_LABEL_MAX_WORDS || text.length > BOLD_LABEL_READ_CHARS || SENTENCE_END.test(text)) continue;
    count++;
    example ??= text;
  }
  return { count, example };
}
