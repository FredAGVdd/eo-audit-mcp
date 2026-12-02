/**
 * The parse of an HTML page. Before the parse, `limitNesting` removes the tags below a nesting limit. After the parse,
 * `limitDepth` makes the element tree flat below a depth limit. Thus a hostile, deeply nested page cannot make the parse
 * or a selector query quadratic.
 */
import * as cheerio from "cheerio";
import { BOILERPLATE_TAGS, isBoilerplate, NON_CONTENT, type Doc, type DomNode } from "./dom.js";

/**
 * The maximum depth of the element tree. The HTML parser of Chromium has the same limit: it adds the
 * elements below this depth as children of the element at this depth. The CSS selector engine walks the
 * tree in O(nodes × depth), so a hostile page with 100 000 nested elements makes each query quadratic.
 * With the limit, each query is linear.
 */
export const MAX_DOM_DEPTH = 512;

export function loadHtml(html: string): Doc {
  const $ = cheerio.load(limitNesting(html, MAX_PARSE_DEPTH));
  const root: DomNode | undefined = $.root().get(0);
  if (root) limitDepth(root, MAX_DOM_DEPTH);
  return $;
}

/** Set the `prev` and `next` links of a list of sibling nodes, and return the list. */
function linkSiblings(nodes: DomNode[]): DomNode[] {
  nodes.forEach((c, i) => {
    c.prev = nodes[i - 1] ?? null;
    c.next = nodes[i + 1] ?? null;
  });
  return nodes;
}

/**
 * The maximum nesting depth of the elements that the HTML parser gets. The tree construction of parse5
 * reads the stack of open elements for many start tags (for example, to close an open `<p>`). Thus the
 * parse time is O(tags × depth), and 20 000 nested elements take seconds. Real pages are less than 100 levels deep.
 */
export const MAX_PARSE_DEPTH = 256;

/** The elements that have no end tag. They do not change the depth. */
const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
/**
 * The elements that have an optional end tag, and the document elements. The parser closes them when the next
 * element of the same kind starts, so they do not make the tree deeper. `limitNesting` does not count them.
 */
const UNCOUNTED_ELEMENTS = new Set([
  "html",
  "head",
  "body",
  "p",
  "li",
  "dt",
  "dd",
  "option",
  "optgroup",
  "tr",
  "td",
  "th",
  "tbody",
  "thead",
  "tfoot",
  "colgroup",
  "caption",
  "rb",
  "rt",
  "rtc",
  "rp",
]);
/** The elements with raw text or escapable raw text. Their content has no tags, so the scan goes to their end tag. */
const RAW_TEXT_ELEMENTS = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript"]);
/**
 * The elements that hide their content. Below the depth limit, `limitNesting` keeps such an element and removes
 * the tags in it, so that its content does not become visible text.
 */
const HIDING_ELEMENTS = new Set(["template", "svg", "math"]);
/**
 * The elements that the page analysis reads. Below the depth limit, `limitNesting` keeps them for
 * `NESTING_SLACK` more levels, and removes the other elements (for example `div` and `span` wrappers).
 */
const SEMANTIC_ELEMENTS = new Set([
  "a",
  "q",
  "blockquote",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "time",
  "ul",
  "ol",
  "dl",
  "table",
  "main",
  "article",
  "figure",
  "figcaption",
  "details",
  "summary",
]);
/** The number of levels below `MAX_PARSE_DEPTH` in which `limitNesting` keeps the elements in `SEMANTIC_ELEMENTS`. */
const NESTING_SLACK = 64;

/**
 * The formatting elements of the HTML parser, without `a` and `nobr` (a new `<a>` closes the open `<a>`).
 * The parser opens an unclosed formatting element again in each new block. With many unclosed formatting
 * elements, it makes copies of all of them for each text, and the memory use is quadratic.
 */
const FORMATTING_ELEMENTS = new Set(["b", "big", "code", "em", "font", "i", "s", "small", "strike", "strong", "tt", "u"]);
/** The maximum number of formatting elements that are open or unclosed at one time. `limitNesting` removes more of them. */
export const MAX_FORMATTING_ELEMENTS = 4;

/** A boilerplate role in the text of a start tag. */
const BOILERPLATE_ROLE = /\srole\s*=\s*["']?\s*(?:navigation|banner|contentinfo)\b/i;

/**
 * Remove the start and end tags below the nesting depth `maxDepth` from an HTML string. The text stays.
 * The function counts the open elements, but not the elements in `UNCOUNTED_ELEMENTS`.
 * Below the limit, it keeps the elements in `SEMANTIC_ELEMENTS` for `NESTING_SLACK` more levels.
 * It also keeps one boilerplate element there (`nav`, `header`, `footer`, `aside`, `form`, a landmark role).
 * Or it keeps one element that hides its content (`template`, `svg`, `math`).
 * In that element, it removes all the tags except the links.
 * Thus the links of a deep `<nav>` stay out of the main content (see `limitDepth`).
 * The function also removes a formatting element (`<b>`, `<i>`, `<font>`, …) when `MAX_FORMATTING_ELEMENTS` of them
 * are open or were not closed. Such tags change no text.
 * The scan reads each character a fixed number of times, so it is linear. A string without deep nesting does not change.
 */
export function limitNesting(html: string, maxDepth: number): string {
  const open: string[] = [];
  const openCount = new Map<string, number>();
  const removed = new Map<string, number>();
  /** The formatting elements that an end tag of a different element closed. The parser can open them again. */
  const unclosed = new Map<string, number>();
  /** The formatting elements that are open or unclosed. */
  let formatting = 0;
  const parts: string[] = [];
  let kept = 0;
  /** The index in `open` of the element that the scan kept below the limit, or -1. */
  let box = -1;
  let i = 0;
  const remove = (from: number, to: number) => {
    parts.push(html.slice(kept, from));
    kept = to;
  };
  const add = (map: Map<string, number>, name: string, n: number) => map.set(name, (map.get(name) ?? 0) + n);
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    const c = html.charCodeAt(lt + 1);
    if (c === 33 /* ! */ || c === 63 /* ? */) {
      const comment = html.startsWith("<!--", lt);
      const end = comment ? html.indexOf("-->", lt + 4) : html.indexOf(">", lt + 2);
      if (end < 0) break;
      i = end + (comment ? 3 : 1);
      continue;
    }
    const closing = c === 47; /* the character "/" */
    const nameStart = closing ? lt + 2 : lt + 1;
    if (!isAsciiLetter(html.charCodeAt(nameStart))) {
      i = lt + 1;
      continue;
    }
    let nameEnd = nameStart + 1;
    while (nameEnd < html.length && !isTagNameEnd(html.charCodeAt(nameEnd))) nameEnd++;
    const name = html.slice(nameStart, nameEnd).toLowerCase();
    const end = tagEnd(html, nameEnd);
    if (end < 0) break;
    i = end + 1;
    if (closing) {
      const r = removed.get(name) ?? 0;
      if (r > 0) {
        removed.set(name, r - 1);
        remove(lt, i);
      } else if ((openCount.get(name) ?? 0) > 0) {
        // The end tag closes the element and all the elements that are open in it.
        let top: string;
        do {
          top = open.pop()!;
          add(openCount, top, -1);
          if (FORMATTING_ELEMENTS.has(top)) {
            if (top === name) formatting--;
            else add(unclosed, top, 1);
          }
        } while (top !== name);
        if (box >= open.length) box = -1;
      } else if ((unclosed.get(name) ?? 0) > 0) {
        // The end tag removes the unclosed element from the list of the parser.
        add(unclosed, name, -1);
        formatting--;
      }
      continue;
    }
    if (RAW_TEXT_ELEMENTS.has(name)) {
      // The content is text up to the end tag. The scan keeps the element at all depths.
      const close = findEndTag(html, name, i);
      if (close < 0) break;
      i = close;
      continue;
    }
    if (name === "plaintext") break;
    if (VOID_ELEMENTS.has(name) || UNCOUNTED_ELEMENTS.has(name) || html.charCodeAt(end - 1) === 47) continue;
    const isFormatting = FORMATTING_ELEMENTS.has(name);
    const depthLimit = SEMANTIC_ELEMENTS.has(name) ? maxDepth + NESTING_SLACK : maxDepth;
    const inLimits = open.length < depthLimit && !(isFormatting && formatting >= MAX_FORMATTING_ELEMENTS);
    const asBox =
      !inLimits && open.length >= maxDepth && (isBoilerplateTag(name, html.slice(nameEnd, end)) || HIDING_ELEMENTS.has(name));
    // In a kept boilerplate element, the links stay. A new `<a>` closes the open `<a>`, so links do not nest.
    if (box >= 0 && name === "a") continue;
    if (box >= 0 || !(inLimits || asBox)) {
      add(removed, name, 1);
      remove(lt, i);
      continue;
    }
    if (asBox) box = open.length;
    open.push(name);
    add(openCount, name, 1);
    if (isFormatting) formatting++;
  }
  if (parts.length === 0) return html;
  parts.push(html.slice(kept));
  return parts.join("");
}

function isAsciiLetter(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

/** True for the characters that end a tag name: whitespace, "/" and ">". */
function isTagNameEnd(c: number): boolean {
  return c === 47 || c === 62 || c === 32 || (c >= 9 && c <= 13);
}

function isSpaceCode(c: number): boolean {
  return c === 32 || (c >= 9 && c <= 13);
}

/** The index of the ">" that ends a tag, or -1. A ">" in a quoted attribute value does not end the tag. */
function tagEnd(html: string, from: number): number {
  let i = from;
  while (i < html.length) {
    const c = html.charCodeAt(i);
    if (c === 62 /* > */) return i;
    i++;
    if (c !== 61 /* = */) continue;
    while (i < html.length && isSpaceCode(html.charCodeAt(i))) i++;
    const q = html.charCodeAt(i);
    if (q === 34 || q === 39) {
      // A quoted attribute value.
      const close = html.indexOf(q === 34 ? '"' : "'", i + 1);
      if (close < 0) return -1;
      i = close + 1;
    }
  }
  return -1;
}

/** The index of the end tag `</name` (in any case) at or after `from`, or -1. */
function findEndTag(html: string, name: string, from: number): number {
  let i = from;
  for (;;) {
    const at = html.indexOf("</", i);
    if (at < 0) return -1;
    const after = at + 2 + name.length;
    if (html.slice(at + 2, after).toLowerCase() === name && (after >= html.length || isTagNameEnd(html.charCodeAt(after))))
      return at;
    i = at + 2;
  }
}

function isBoilerplateTag(name: string, attributes: string): boolean {
  return BOILERPLATE_TAGS.has(name) || BOILERPLATE_ROLE.test(attributes);
}

/**
 * Make the tree at most `maxDepth` levels deep. The descendants of an element at that depth become
 * its direct children, in document order. Two kinds of elements keep a part of their structure:
 * - A non-content element (`script`, `style`, `template`, `noscript`, …) loses its children, so its text
 *   does not become visible text.
 * - A boilerplate element (`nav`, `header`, `footer`, `aside`, `form`, a landmark role) keeps its descendants
 *   as its own direct children. Thus its links do not move into the main content.
 *   Thus the tree can be one level deeper than `maxDepth` there.
 *
 * The walk is iterative, and it visits each node once, so it is linear.
 */
export function limitDepth(root: DomNode, maxDepth: number): void {
  const stack: Array<[DomNode, number]> = [[root, 0]];
  while (stack.length) {
    const [n, depth] = stack.pop()!;
    if (!n.children?.length) continue;
    if (depth < maxDepth) {
      for (const c of n.children) stack.push([c, depth + 1]);
      continue;
    }
    const boxes: DomNode[] = [];
    flattenInto(n, boxes);
    // A boilerplate element below the limit gets its own descendants. In it, the walk does not box again.
    for (const box of boxes) flattenInto(box, null);
  }
}

/**
 * Make all descendants of `n` its direct children, in document order. A non-content element loses its
 * children. When `boxes` is not null, a boilerplate element keeps its descendants. The function then adds
 * it to `boxes`, and the caller flattens it later.
 */
function flattenInto(n: DomNode, boxes: DomNode[] | null): void {
  const flat: DomNode[] = [];
  const pending = [...(n.children ?? [])].reverse();
  while (pending.length) {
    const c = pending.pop()!;
    flat.push(c);
    if (!c.children?.length) continue;
    // The type of a script or a style element is "script" or "style", not "tag", so the test reads the name.
    if (c.name && NON_CONTENT.has(c.name)) {
      c.children = [];
      continue;
    }
    if (boxes !== null && isBoilerplate(c)) {
      boxes.push(c);
      continue;
    }
    for (let i = c.children.length - 1; i >= 0; i--) pending.push(c.children[i]!);
    c.children = [];
  }
  for (const c of flat) c.parent = n;
  n.children = linkSiblings(flat);
}
