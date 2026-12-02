/**
 * The visible text and the main content of a page. The walks are iterative, so a hostile, deeply nested page
 * cannot overflow the call stack.
 */
import { clean } from "../text.js";
import { isBoilerplate, NON_CONTENT, type Doc, type DomNode } from "./dom.js";
import { elementsNamed } from "./select.js";

interface TextWalk {
  /** All the visible text of the roots. */
  text: string;
  /** The part of `text` that is in an element with the `data-nosnippet` attribute. */
  nosnippetText: string;
}

/**
 * Collect the visible text of the roots. A space replaces each block boundary, because
 * the cheerio `.text()` function joins `<p>a</p><p>b</p>` into "ab".
 * The walk is iterative and pre-order, so a hostile, deeply nested DOM cannot overflow the call stack.
 */
function walkText(roots: DomNode[], skip?: (n: DomNode) => boolean): TextWalk {
  const parts: string[] = [];
  const nosnippet: string[] = [];
  // Two parallel stacks. A stack of pairs makes one array for each node.
  const nodes: DomNode[] = [];
  const flags: boolean[] = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    nodes.push(roots[i]!);
    flags.push(false);
  }
  while (nodes.length) {
    const n = nodes.pop()!;
    const inNosnippet = flags.pop()!;
    if (n.type === "text" && n.data) {
      parts.push(n.data);
      if (inNosnippet) nosnippet.push(n.data);
    } else if (n.type === "tag" && n.name && !NON_CONTENT.has(n.name) && n.children && !skip?.(n)) {
      const flag = inNosnippet || (n.attribs !== undefined && "data-nosnippet" in n.attribs);
      for (let i = n.children.length - 1; i >= 0; i--) {
        nodes.push(n.children[i]!);
        flags.push(flag);
      }
    }
  }
  return {
    text: clean(decodeEntitiesLeftovers(parts.join(" "))),
    nosnippetText: clean(decodeEntitiesLeftovers(nosnippet.join(" "))),
  };
}

function bodyRoots($: Doc): DomNode[] {
  const body = elementsNamed($, "body")[0];
  const root: DomNode | undefined = $.root().get(0);
  return body?.children ?? root?.children ?? [];
}

/** The approximate visible text of the full body. */
export function visibleText($: Doc): string {
  return walkText(bodyRoots($)).text;
}

/** The source of the main content of the page. */
export type MainScope = "main" | "article" | "body";

export interface MainContent extends TextWalk {
  scope: MainScope;
  /** The root nodes of the main content. */
  roots: DomNode[];
}

/**
 * The main content of the page. This is the first item that the page has:
 * 1. the first `<main>` without the `hidden` attribute
 * 2. exactly one `<article>`
 * 3. the body without `nav`, `header`, `footer`, `aside`, `form` and the elements
 *    with the role `navigation`, `banner` or `contentinfo`.
 */
export function mainContent($: Doc): MainContent {
  const main = elementsNamed($, "main").find((el) => el.attribs?.["hidden"] === undefined);
  if (main) return { scope: "main", roots: [main], ...walkText([main]) };
  const articles = elementsNamed($, "article");
  if (articles.length === 1) {
    const article = articles[0]!;
    return { scope: "article", roots: [article], ...walkText([article]) };
  }
  const roots = bodyRoots($);
  return { scope: "body", roots, ...walkText(roots, isBoilerplate) };
}

/**
 * Walk the main content in pre-order, without a recursion. The walk skips comments, the non-content
 * elements (`script`, `style`, `template` and the other elements that show no text) and, for the body
 * scope, the boilerplate. Text nodes have no children, so the return value of `visit` for them has no effect. `visit` gets each node and the state of its parent. It returns the state for the
 * children of the node, or `false` to skip the children.
 */
export function walkMain<S>(mc: MainContent, initial: S, visit: (n: DomNode, state: S) => S | false): void {
  // Two parallel stacks. A stack of pairs makes one array for each node.
  const nodes: DomNode[] = [];
  const states: S[] = [];
  for (let i = mc.roots.length - 1; i >= 0; i--) {
    nodes.push(mc.roots[i]!);
    states.push(initial);
  }
  while (nodes.length) {
    const n = nodes.pop()!;
    const state = states.pop()!;
    if (n.type === "text") {
      visit(n, state);
      continue;
    }
    // Comments, scripts and styles have no visible text.
    if (n.type !== "tag" || (n.name && NON_CONTENT.has(n.name))) continue;
    if (mc.scope === "body" && isBoilerplate(n)) continue;
    const next = visit(n, state);
    if (next === false || !n.children) continue;
    for (let i = n.children.length - 1; i >= 0; i--) {
      nodes.push(n.children[i]!);
      states.push(next);
    }
  }
}

/**
 * The text of an element, but the walk stops after `maxChars` characters or `MAX_BOUNDED_NODES` nodes.
 * Use it when the code reads the text of many elements. The walk skips the non-content elements.
 * `separator` goes between the text nodes: "" gives the result of the cheerio `.text()` function,
 * and " " gives a space at each element boundary. Null or undefined gives "".
 */
export function boundedText(el: DomNode | null | undefined, maxChars: number, separator = ""): string {
  if (!el) return "";
  const parts: string[] = [];
  let chars = 0;
  let nodes = 0;
  const stack: DomNode[] = [el];
  while (stack.length && chars < maxChars && nodes < MAX_BOUNDED_NODES) {
    const n = stack.pop()!;
    nodes++;
    if (n.type === "text" && n.data) {
      parts.push(n.data);
      chars += n.data.length + separator.length;
    } else if (n.children && !(n.name && NON_CONTENT.has(n.name))) {
      for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]!);
    }
  }
  return parts.join(separator).slice(0, maxChars);
}

/** The maximum number of nodes that `boundedText` visits. */
const MAX_BOUNDED_NODES = 5_000;

function decodeEntitiesLeftovers(s: string): string {
  // Cheerio already decodes entities in text nodes; this only normalizes NBSPs.
  return s.replace(/ /g, " ");
}

/** The visible text of one element, with a space at each block boundary. */
export function elementText(el: DomNode): string {
  return walkText([el]).text;
}
