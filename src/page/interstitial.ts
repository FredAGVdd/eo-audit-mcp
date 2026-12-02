/**
 * Interstitial pages: a bot challenge or a consent wall that a server sends with HTTP 200 in place of the real page.
 * The analysis of such a page does not describe the real page.
 *
 * The markers are specific strings of the common challenge and consent systems. A marker counts only on a page
 * with few words, because some systems also put their scripts on normal pages. Each test is a substring search,
 * so the cost is linear in the size of the page.
 */
import { hostOf } from "../url.js";

/** The kinds of interstitial page. */
export const INTERSTITIAL_KINDS = ["bot-challenge", "consent"] as const;
export type InterstitialKind = (typeof INTERSTITIAL_KINDS)[number];

export interface Interstitial {
  kind: InterstitialKind;
  /** The marker that the detection found, in one sentence. */
  reason: string;
}

/** An interstitial page has fewer words than this number in the body. */
export const INTERSTITIAL_MAX_WORDS = 150;

/** The title of a challenge page, lower-case, at the start of the title. */
const CHALLENGE_TITLES: ReadonlyArray<readonly [prefix: string, system: string]> = [
  ["just a moment", "Cloudflare"],
  ["attention required! | cloudflare", "Cloudflare"],
  ["checking your browser", "a bot protection service"],
  ["ddos-guard", "DDoS-Guard"],
  ["pardon our interruption", "Imperva"],
];

/** The HTML markers of a challenge page, and the system that sends it. */
const CHALLENGE_MARKERS: ReadonlyArray<readonly [marker: string, system: string]> = [
  ["window._cf_chl_opt", "Cloudflare"],
  ["/cdn-cgi/challenge-platform/h/", "Cloudflare"],
  ["cf-browser-verification", "Cloudflare"],
  ["captcha-delivery.com", "DataDome"],
  ['id="px-captcha"', "PerimeterX"],
  ["/_sec/cp_challenge/", "Akamai"],
  ["sec-if-cpt-container", "Akamai"],
  ['name="js_challenge"', "a JavaScript proof-of-work challenge"],
  ["awswafintegration", "AWS WAF"],
];

/** The hosts of a consent page. */
const CONSENT_HOSTS: ReadonlySet<string> = new Set(["consent.google.com", "consent.youtube.com"]);
/** The HTML markers of a link or a form to a consent page. */
const CONSENT_MARKERS = ["https://consent.youtube.com/", "https://consent.google.com/"];
/** The title of a Google consent page, lower-case, at the start of the title. */
const CONSENT_TITLE = "before you continue";
/** The title of a consent wall without the page title: the site name only, with or without a separator. */
const EMPTY_TITLE = /^\s*(?:[-–|·]\s*)?(?:youtube|google)\s*$/i;

/**
 * The interstitial that the server sent in place of the page, or null.
 * - `bot-challenge`: the title or the HTML of a challenge page (Cloudflare, DataDome, PerimeterX, Akamai, a
 *   proof-of-work form), and fewer than `INTERSTITIAL_MAX_WORDS` words.
 * - `consent`: the final URL is a Google consent host. Or the page has fewer than `INTERSTITIAL_MAX_WORDS` words,
 *   and the title is "Before you continue". Or the HTML links to a Google consent host, and the title is only the site name.
 */
export function detectInterstitial(body: string, title: string | null, finalUrl: string, words: number): Interstitial | null {
  const host = hostOf(finalUrl) ?? "";
  if (CONSENT_HOSTS.has(host)) return { kind: "consent", reason: `The server redirected to the consent page ${host}.` };
  if (words >= INTERSTITIAL_MAX_WORDS) return null;

  const t = (title ?? "").trim().toLowerCase();
  const challengeTitle = CHALLENGE_TITLES.find(([prefix]) => t.startsWith(prefix));
  if (challengeTitle)
    return { kind: "bot-challenge", reason: `The page title "${title?.trim()}" is the title of a ${challengeTitle[1]} challenge page.` };
  if (t.startsWith(CONSENT_TITLE)) return { kind: "consent", reason: `The page title "${title?.trim()}" is the title of a consent page.` };

  const lower = body.toLowerCase();
  const marker = CHALLENGE_MARKERS.find(([m]) => lower.includes(m.toLowerCase()));
  if (marker) return { kind: "bot-challenge", reason: `The HTML has the challenge marker ${marker[0]} (${marker[1]}).` };
  if (EMPTY_TITLE.test(t)) {
    const consent = CONSENT_MARKERS.find((m) => lower.includes(m));
    if (consent) return { kind: "consent", reason: `The title has no page name, and the HTML links to the consent page ${consent}.` };
  }
  return null;
}
