/**
 * Ready-to-paste fixes. A patch is the exact text that repairs one failed check: a robots.txt
 * block, HTML head tags, a JSON-LD script or a draft of llms.txt.
 *
 * A patch contains only facts that the tool found on the page or in the site files. When a value
 * is not known (for example a logo URL or a price), the patch has a placeholder. The placeholder
 * has the form `TODO: <what to put here>`, and `placeholders` names it. The tool never invents a value.
 */
import type { CheckId } from "../checks.js";

/** Where the text goes. */
export type PatchKind = "robots.txt" | "html-head" | "json-ld" | "llms.txt";

export interface Patch {
  kind: PatchKind;
  /**
   * How to apply the text, in one sentence. For example "Add these lines to /robots.txt, above
   * the `User-agent: *` group." or "Add this script to the <head> of the page."
   */
  apply: string;
  /** The text to paste. It is complete and valid for its kind (JSON-LD is valid JSON). */
  content: string;
  /** The placeholders in `content`, in order of appearance (each one starts with "TODO:"). Empty when there are none. */
  placeholders: string[];
}

/** The patches for the failed checks of one report, by check id. A check without a patch has no entry. */
export type PatchMap = Partial<Record<CheckId, Patch>>;

/** The prefix of every placeholder value. */
export const PLACEHOLDER = "TODO:";

/** A placeholder value, for example `todo("the URL of the logo")` gives "TODO: the URL of the logo". */
export function todo(what: string): string {
  return `${PLACEHOLDER} ${what}`;
}

/** The placeholders in a text, in order of appearance, without duplicates. Linear in the size of the text. */
export function placeholdersIn(text: string): string[] {
  const out: string[] = [];
  let at = text.indexOf(PLACEHOLDER);
  while (at !== -1) {
    // A placeholder ends at a quote, a line end or the end of an HTML attribute.
    let end = at + PLACEHOLDER.length;
    while (end < text.length && !`"\n<>`.includes(text[end]!)) end++;
    const value = text.slice(at, end).trim();
    if (!out.includes(value)) out.push(value);
    at = text.indexOf(PLACEHOLDER, end);
  }
  return out;
}
