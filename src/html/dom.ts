/**
 * The node model of a parsed document. It has the node type, the conversion to a cheerio selection
 * and the tests for one node (element, boilerplate, quote box).
 */
import type { Cheerio, CheerioAPI } from "cheerio";

/** A parsed document. */
export type Doc = CheerioAPI;

/** A node of the parsed document. The nodes are the domhandler nodes of cheerio, and this type has the fields that the code reads. */
export type DomNode = {
  type: string;
  data?: string;
  name?: string;
  attribs?: Record<string, string>;
  children?: DomNode[];
  parent?: DomNode | null;
  prev?: DomNode | null;
  next?: DomNode | null;
};

/** A node in the type of cheerio (the domhandler `AnyNode`). Cheerio does not export this type by name. */
type CheerioNode = Parameters<CheerioAPI["contains"]>[0];

/**
 * The cheerio selection of one node or of a list of nodes. A `DomNode` is a cheerio node with a smaller type,
 * so this conversion is safe. The conversion in the other direction needs no function.
 */
export function wrap($: Doc, nodes: DomNode | readonly DomNode[]): Cheerio<CheerioNode> {
  return $(nodes as CheerioNode | CheerioNode[]);
}

/** The elements that show no text. The page analysis does not read their content. */
export const NON_CONTENT: ReadonlySet<string> = new Set(["script", "style", "noscript", "template", "svg", "iframe", "head"]);

/** The page parts that are not main content, when the page has no `<main>` and no single `<article>`. */
export const BOILERPLATE_TAGS: ReadonlySet<string> = new Set(["nav", "header", "footer", "aside", "form"]);
const BOILERPLATE_ROLES: ReadonlySet<string> = new Set(["navigation", "banner", "contentinfo"]);

/**
 * True for a boilerplate element. A quote box of a forum post (`<aside class="quote">`, the Discourse markup)
 * is not boilerplate: it is a part of the post.
 */
export function isBoilerplate(n: DomNode): boolean {
  if (n.type !== "tag") return false;
  if (n.name === "aside" && isQuoteBox(n)) return false;
  if (n.name && BOILERPLATE_TAGS.has(n.name)) return true;
  const role = n.attribs?.["role"]?.trim().toLowerCase();
  return role !== undefined && BOILERPLATE_ROLES.has(role);
}

/** True when the element has the class token `quote`: the quote box of a forum post. */
export function isQuoteBox(n: { attribs?: Record<string, string> }): boolean {
  const c = n.attribs?.["class"];
  return c !== undefined && c.toLowerCase().split(/[ \t\n\f\r]+/).includes("quote");
}

/** True for an element node. The type of a script element is "script", and the type of a style element is "style". */
export function isElement(n: DomNode): boolean {
  return n.type === "tag" || n.type === "script" || n.type === "style";
}

/** True when an ancestor of the node passes the test. */
export function hasAncestor(n: DomNode, test: (a: DomNode) => boolean): boolean {
  for (let a = n.parent; a; a = a.parent) if (test(a)) return true;
  return false;
}

/** The next sibling of a node that is an element, or null. */
export function nextElement(n: DomNode): DomNode | null {
  let s = n.next ?? null;
  while (s && !isElement(s)) s = s.next ?? null;
  return s;
}

/** The first `max` child elements of a node. */
export function childElements(n: DomNode, max: number): DomNode[] {
  const out: DomNode[] = [];
  for (const c of n.children ?? []) {
    if (out.length >= max) break;
    if (isElement(c)) out.push(c);
  }
  return out;
}

/** The tokens of the `class` attribute, lower-cased. */
export function classTokens(n: DomNode): string[] {
  const c = n.attribs?.["class"];
  return c ? c.toLowerCase().split(/[ \t\n\f\r]+/).filter(Boolean) : [];
}
