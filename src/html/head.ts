/**
 * The document data in the `<head>`: the meta tags, the base URL, the `<link>` hrefs and the title.
 */
import { clean } from "../text.js";
import { absolutize } from "../url.js";
import { hasAncestor, wrap, type Doc } from "./dom.js";
import { elementsNamed } from "./select.js";

/** `<meta name="…">` or `<meta property="…">`, case-insensitive. The first non-empty value wins. */
export function meta($: Doc, key: string): string | null {
  return metaAll($, key)[0] ?? null;
}

/** All non-empty `<meta name|property="…">` values, case-insensitive (for example, several robots tags). */
export function metaAll($: Doc, key: string): string[] {
  const k = key.toLowerCase();
  return elementsNamed($, "meta")
    .filter((el) => (el.attribs?.["name"] ?? el.attribs?.["property"] ?? "").toLowerCase() === k)
    .map((el) => clean(el.attribs?.["content"]))
    .filter(Boolean);
}

/**
 * The document base URL. This is the first `<base href>` (resolved against the page URL).
 * If there is no `<base href>`, it is the page URL. Relative canonical, og:image and alternate
 * hrefs resolve against this base.
 */
export function documentBase($: Doc, pageUrl: string): string {
  const href = elementsNamed($, "base").find((el) => el.attribs?.["href"] !== undefined)?.attribs?.["href"];
  return (href && absolutize(href, pageUrl)) || pageUrl;
}

/** First `<link rel~="…">` href, resolved against the document base. */
export function linkHref($: Doc, rel: string, pageUrl: string, type?: string): string | null {
  const base = documentBase($, pageUrl);
  for (const el of elementsNamed($, "link")) {
    const href = el.attribs?.["href"];
    if (href === undefined) continue;
    const rels = (el.attribs?.["rel"] ?? "").toLowerCase().split(/\s+/);
    const t = (el.attribs?.["type"] ?? "").toLowerCase();
    if (rels.includes(rel) && (!type || t === type)) return absolutize(href, base);
  }
  return null;
}

/**
 * The document title: the first HTML `<title>` that is not inside `<svg>`/`<math>`
 * (inline icons have their own `<title>`). A `<title>` in `<head>` has priority.
 */
export function pageTitle($: Doc): string | null {
  const titles = elementsNamed($, "title");
  const inHead = titles.find((t) => t.parent?.name === "head");
  const head = inHead ? clean(wrap($, inHead).text()) : "";
  if (head) return head;
  const el = titles.find((t) => !hasAncestor(t, (a) => a.name === "svg" || a.name === "math"));
  return (el && clean(wrap($, el).text())) || null;
}
