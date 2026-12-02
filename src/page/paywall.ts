/**
 * The paywall of an article. Google asks publishers to mark paywalled content with the JSON-LD property
 * `isAccessibleForFree: false`, and to name the paid part with `hasPart` and a `cssSelector`.
 * The search engines that read this markup can still read the full text. The other crawlers see only the free part.
 */
import type { MainContent } from "../html/content.js";
import { classTokens, type Doc, type DomNode } from "../html/dom.js";
import { findInMainContent } from "../html/select.js";
import { isObject, type JsonObject } from "../json.js";
import { findArticleEntity, mainEntities, pageJsonLd } from "../jsonld.js";

/** A paywall that the server HTML shows. */
export interface Paywall {
  /** The signal that shows the paywall, in one sentence. */
  reason: string;
}

/** The maximum number of `hasPart` values that the search reads for one entity. */
const MAX_PARTS = 20;
/** The maximum length of a CSS selector in the reason text. */
const CAP_SELECTOR = 100;
/**
 * A free part with fewer words than this is short. A paywall class in the main content counts only on a short page.
 * Some sites put the paywall box in the HTML of free articles too.
 */
export const PAYWALL_MAX_FREE_WORDS = 300;
/** The class tokens of a paywall box in the main content. The test reads full tokens only, so `paywall-cta` does not count. */
const PAYWALL_TOKENS = new Set(["paywall", "paywalled", "paywall-content", "paywalled-content", "article-paywall"]);

/** True for `false`, and for the strings "false" and "False". */
function isFalse(v: unknown): boolean {
  return v === false || (typeof v === "string" && v.trim().toLowerCase() === "false");
}

/** The JSON-LD reason for an entity: the entity, or a part of it, has `isAccessibleForFree: false`. */
function entityReason(e: JsonObject): string | undefined {
  const parts = Array.isArray(e.hasPart) ? e.hasPart.slice(0, MAX_PARTS) : [e.hasPart];
  const paid = parts.find((p): p is JsonObject => isObject(p) && isFalse(p.isAccessibleForFree));
  const selector = paid && typeof paid.cssSelector === "string" ? paid.cssSelector.trim().slice(0, CAP_SELECTOR) : "";
  if (paid) return `The JSON-LD marks a part of the page as not free (isAccessibleForFree: false${selector ? `, cssSelector ${selector}` : ""}).`;
  if (isFalse(e.isAccessibleForFree)) return "The JSON-LD marks the page as not free (isAccessibleForFree: false).";
  return undefined;
}

/**
 * The paywall of the page, or null. The signals are:
 * - the JSON-LD Article entity, a top-level entity or a main entity has `isAccessibleForFree: false`, or a `hasPart`
 *   value with `isAccessibleForFree: false`
 * - a paywall box in the main content (a class token such as `paywall`), when the main content has fewer than
 *   `PAYWALL_MAX_FREE_WORDS` words
 */
export function detectPaywall($: Doc, main: MainContent, words: number): Paywall | null {
  const blocks = pageJsonLd($);
  const article = findArticleEntity(blocks);
  for (const e of [...(article ? [article] : []), ...mainEntities(blocks).map((m) => m.entity)]) {
    const reason = entityReason(e);
    if (reason) return { reason };
  }
  if (words >= PAYWALL_MAX_FREE_WORDS) return null;
  const box = findInMainContent($, main, (n: DomNode) => classTokens(n).some((t) => PAYWALL_TOKENS.has(t)), 1);
  return box.length ? { reason: `The main content has a paywall box and only ${words} words.` } : null;
}
