/**
 * The signs of a page that needs JavaScript to show its main content.
 */
import { boundedText } from "../html/content.js";
import { wrap, type Doc } from "../html/dom.js";
import { elementsNamed, selectInDocument } from "../html/select.js";
import { cap } from "../text.js";

/**
 * - `none`: the main content has enough words, or the page has no client-rendering signal.
 * - `weak`: few words and many scripts (or much more script text than visible text). A server-rendered
 *   page with little text can show the same signals, so this is not proof.
 * - `strong`: few words and an empty app root (`#root`, `#app`, `#__next`, …), or few words and a
 *   `<noscript>` message that asks to enable JavaScript.
 */
export const RENDERING_STRENGTHS = ["none", "weak", "strong"] as const;
export type RenderingSignalStrength = (typeof RENDERING_STRENGTHS)[number];

export interface RenderingFacts {
  /**
   * True when the main content probably needs JavaScript: the page has a strong client-rendering signal.
   * A weak signal does not set it. `signalStrength` also reports a weak signal.
   */
  clientRendered: boolean;
  /** The strength of the client-rendering signals. */
  signalStrength: RenderingSignalStrength;
  /** The client-rendering signals found. Empty when the main content has enough words. */
  signals: string[];
}

/** Below this number of main-content words, the page can be a client-rendered shell. */
export const CLIENT_RENDERED_MAX_WORDS = 50;
const MANY_SCRIPTS = 5;
const SCRIPT_TEXT_RATIO = 10;
/** The empty mount points of the common client-side frameworks. */
const APP_ROOT_SELECTOR = [
  "#root",
  "#app",
  "#__next",
  "#__nuxt",
  "#svelte",
  "#___gatsby",
  "#q-app",
  "[data-reactroot]",
  "app-root",
].join(", ");
/** The maximum number of app roots and `<noscript>` elements that the search reads. */
const MAX_ROOTS = 20;
/** The `<noscript>` test reads at most this number of characters. */
const NOSCRIPT_CHARS = 2_000;
const ASKS_FOR_JS = /\b(enable|turn on|activate|switch on|requires?|needs?|must)\b/;

/**
 * Look for the signs of a page that needs JavaScript to show its content.
 * The test applies only when the main content has fewer than `CLIENT_RENDERED_MAX_WORDS` words.
 */
export function renderingFacts($: Doc, mainWords: number, visibleChars: number): RenderingFacts {
  if (mainWords >= CLIENT_RENDERED_MAX_WORDS) return { clientRendered: false, signalStrength: "none", signals: [] };
  const strong: string[] = [];
  const weak: string[] = [];

  const emptyRoot = selectInDocument($, APP_ROOT_SELECTOR, MAX_ROOTS).find((el) => boundedText(el, 200).trim() === "");
  if (emptyRoot) {
    const id = emptyRoot.attribs?.["id"];
    strong.push(`an empty app root (${cap(id ? `#${id}` : (emptyRoot as { name: string }).name, 20)})`);
  }

  const asksForJs = elementsNamed($, "noscript")
    .slice(0, MAX_ROOTS)
    .some((el) => {
      const t = wrap($, el).text().slice(0, NOSCRIPT_CHARS).toLowerCase();
      return t.includes("javascript") && ASKS_FOR_JS.test(t);
    });
  if (asksForJs) strong.push("a <noscript> message that asks to enable JavaScript");

  // JSON data blocks (JSON-LD, framework state) are not code.
  const scripts = elementsNamed($, "script").filter((el) => !(el.attribs?.["type"] ?? "").toLowerCase().includes("json"));
  const scriptChars = scripts.reduce((sum, el) => sum + wrap($, el).text().length, 0);
  if (scripts.length >= MANY_SCRIPTS) weak.push(`${scripts.length} script elements`);
  else if (scriptChars > SCRIPT_TEXT_RATIO * Math.max(visibleChars, 1))
    weak.push(`more than ${SCRIPT_TEXT_RATIO} times more script text than visible text`);

  const signalStrength: RenderingSignalStrength = strong.length ? "strong" : weak.length ? "weak" : "none";
  return { clientRendered: signalStrength === "strong", signalStrength, signals: [...strong, ...weak] };
}
