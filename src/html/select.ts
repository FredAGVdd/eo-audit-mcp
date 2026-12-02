/**
 * Linear element queries. Use these functions in place of the cheerio `find` function and `$("selector")`.
 * They walk the tree once and keep an index of the elements. Thus a query on a hostile page stays linear.
 */
import type { MainContent } from "./content.js";
import { isBoilerplate, isElement, wrap, type Doc, type DomNode } from "./dom.js";

/**
 * A CSS selector, or a test for one element. A test is much faster than a selector: use a test for a query
 * that reads the full document (see `isTag`, `hasAttrToken` and `attrContains`).
 */
export type Selector = string | ((n: DomNode) => boolean);

/** A test for the elements with one of the tag names (lower case). */
export function isTag(...names: string[]): (n: DomNode) => boolean {
  const set = new Set(names);
  return (n) => n.name !== undefined && set.has(n.name);
}

/** A test for the elements whose attribute has the token (the CSS form `[attr~="token"]`). */
export function hasAttrToken(attr: string, token: string): (n: DomNode) => boolean {
  return (n) => {
    const v = n.attribs?.[attr];
    return v !== undefined && v.split(/[ \t\n\f\r]+/).includes(token);
  };
}

/** A test for the elements whose attribute contains one of the parts in any case (the CSS form `[attr*="part" i]`). */
export function attrContains(attr: string, parts: readonly string[]): (n: DomNode) => boolean {
  const lower = parts.map((p) => p.toLowerCase());
  return (n) => {
    const v = n.attribs?.[attr]?.toLowerCase();
    return v !== undefined && lower.some((p) => v.includes(p));
  };
}

/** The options of `selectBelow`. */
export interface SelectOptions {
  /** The maximum number of elements in the result. The walk stops when it has this number. */
  limit?: number;
  /** True when the roots are also candidates. By default, only their descendants are candidates. */
  self?: boolean;
  /** A node for which `skip` gives true is not a candidate, and the walk does not go into it. */
  skip?: (n: DomNode) => boolean;
}

/** The number of candidates that `selectBelow` gives to the first selector test. The number doubles for each test. */
const SELECT_FIRST_CHUNK = 64;
/** The maximum number of candidates in one selector test. */
const SELECT_MAX_CHUNK = 8_192;

/**
 * Collect the elements that match the selector, in the order of `add`. `add` gives true when the result is full.
 * A selector string goes to the cheerio `filter` function in chunks, because one call per element is slow.
 */
function matcher($: Doc, selector: Selector, limit: number) {
  const found: DomNode[] = [];
  let chunk: DomNode[] = [];
  let chunkSize = SELECT_FIRST_CHUNK;
  const test = () => {
    for (const el of wrap($, chunk).filter(selector as string).toArray()) {
      if (found.length >= limit) break;
      found.push(el);
    }
    chunk = [];
    chunkSize = Math.min(chunkSize * 2, SELECT_MAX_CHUNK);
  };
  return {
    add(n: DomNode): boolean {
      if (typeof selector === "function") {
        if (selector(n)) found.push(n);
      } else {
        chunk.push(n);
        if (chunk.length >= chunkSize) test();
      }
      return found.length >= limit;
    },
    result(): DomNode[] {
      if (chunk.length && found.length < limit) test();
      return found;
    },
  };
}

/**
 * The elements below the roots that match the selector, in document order and without duplicates.
 * Use this function in place of the cheerio `find` function. The `find` function is quadratic in the number of
 * children of the context element, because css-select compares each pair of context elements.
 * Also, a `find` with a selector list sorts the result with a quadratic sibling search.
 * This function walks the tree once, iteratively, and tests the elements in chunks with the cheerio `filter`
 * function, which is linear. The walk stops when the result has `limit` elements.
 */
export function selectBelow($: Doc, roots: readonly DomNode[], selector: Selector, opts: SelectOptions = {}): DomNode[] {
  const limit = opts.limit ?? Infinity;
  if (limit <= 0) return [];
  const m = matcher($, selector, limit);
  walkElements(roots, opts.self ?? false, opts.skip, (n) => m.add(n));
  return m.result();
}

/**
 * Walk the elements below the roots in document order, iteratively, without duplicates. When `self` is true, the
 * roots are also visited. The walk does not go into a node for which `skip` gives true. It stops when `visit` gives true.
 */
function walkElements(
  roots: readonly DomNode[],
  self: boolean,
  skip: ((n: DomNode) => boolean) | undefined,
  visit: (n: DomNode) => boolean,
): void {
  const seen = roots.length > 1 ? new Set<DomNode>() : null;
  // Two parallel stacks. A stack of pairs makes one array for each node.
  const nodes: DomNode[] = [];
  const candidates: boolean[] = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    nodes.push(roots[i]!);
    candidates.push(self);
  }
  while (nodes.length) {
    const n = nodes.pop()!;
    const candidate = candidates.pop()!;
    if (seen) {
      if (seen.has(n)) continue;
      seen.add(n);
    }
    if (candidate && skip?.(n)) continue;
    if (candidate && isElement(n) && visit(n)) return;
    const children = n.children;
    if (!children) continue;
    for (let i = children.length - 1; i >= 0; i--) {
      nodes.push(children[i]!);
      candidates.push(true);
    }
  }
}

/** The elements of a document or of a main content, in document order. The key is the root node or the main content. */
const elementLists = new WeakMap<object, readonly DomNode[]>();

function cachedElements(key: object, make: () => DomNode[]): readonly DomNode[] {
  let list = elementLists.get(key);
  if (!list) {
    list = make();
    elementLists.set(key, list);
  }
  return list;
}

function collectElements(roots: readonly DomNode[], self: boolean, skip?: (n: DomNode) => boolean): DomNode[] {
  const list: DomNode[] = [];
  walkElements(roots, self, skip, (n) => {
    list.push(n);
    return false;
  });
  return list;
}

/** The elements of the list that match the selector, at most `limit`. */
function selectIn($: Doc, list: readonly DomNode[], selector: Selector, limit = Infinity): DomNode[] {
  if (limit <= 0) return [];
  const m = matcher($, selector, limit);
  for (const n of list) if (m.add(n)) break;
  return m.result();
}

/**
 * The elements that match the selector and are in the main content, in document order. The first call for
 * a main content makes a list of its elements, and the next calls read the list. Thus each query is fast.
 */
export function findInMainContent($: Doc, mc: MainContent, selector: Selector, limit?: number): DomNode[] {
  const list = cachedElements(mc, () =>
    mc.scope === "body" ? collectElements(mc.roots, true, isBoilerplate) : collectElements(mc.roots, false),
  );
  return selectIn($, list, selector, limit);
}

/** The elements of the document that match the selector, in document order, at most `limit`. */
export function selectInDocument($: Doc, selector: Selector, limit?: number): DomNode[] {
  const root: DomNode | undefined = $.root().get(0);
  if (!root) return [];
  return selectIn($, documentElements(root), selector, limit);
}

const namedElements = new WeakMap<object, Map<string, DomNode[]>>();

/**
 * The elements of the document with the tag name (lower case), in document order. The first call makes an index
 * of all elements by name, so each call is fast. Use it in place of `$("name")`: each `$("name")` reads the full document.
 */
export function elementsNamed($: Doc, name: string): readonly DomNode[] {
  const root: DomNode | undefined = $.root().get(0);
  if (!root) return [];
  let index = namedElements.get(root);
  if (!index) {
    index = new Map();
    for (const el of documentElements(root)) {
      if (!el.name) continue;
      const list = index.get(el.name);
      if (list) list.push(el);
      else index.set(el.name, [el]);
    }
    namedElements.set(root, index);
  }
  return index.get(name) ?? [];
}

function documentElements(root: DomNode): readonly DomNode[] {
  return cachedElements(root, () => collectElements([root], false));
}

/** The first element of the document that matches the selector, or undefined. */
export function selectFirst($: Doc, selector: Selector): DomNode | undefined {
  return selectInDocument($, selector, 1)[0];
}

/**
 * The first element below `el` (in document order) that passes `test`. The walk stops after `maxNodes`
 * nodes and then gives undefined. Use it in place of a `find(selector)` on many subtrees.
 */
export function findFirstBounded(el: DomNode | null | undefined, test: (n: DomNode) => boolean, maxNodes: number): DomNode | undefined {
  if (!el) return undefined;
  const stack: DomNode[] = [...(el.children ?? [])].reverse();
  let nodes = 0;
  while (stack.length && nodes++ < maxNodes) {
    const n = stack.pop()!;
    if (n.type !== "tag") continue;
    if (test(n)) return n;
    if (n.children) for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]!);
  }
  return undefined;
}
