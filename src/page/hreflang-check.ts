/**
 * The `page.hreflang` check. Google reads hreflang links to show the correct language version of a
 * page. A code must be `x-default` or an ISO 639-1 language, with an optional ISO 15924 script and
 * an optional ISO 3166-1 alpha-2 region. Each URL must be absolute, and the set must contain the
 * page itself.
 */

import { check, type Check } from "../types.js";
import type { HreflangLink } from "./hreflang.js";

const LANGUAGE_NAMES = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });
const REGION_NAMES = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });

/**
 * Frequent mistakes: a country code in the place of a language code. The tool suggests the
 * correct language only when the written code is not a valid language.
 */
const COUNTRY_AS_LANGUAGE: Readonly<Record<string, string>> = {
  jp: "ja",
  cn: "zh",
  kr: "ko",
  gr: "el",
  ua: "uk",
  dk: "da",
  cz: "cs",
  us: "en",
  gb: "en",
  vn: "vi",
  il: "he",
  rs: "sr",
  at: "de",
  ch: "de",
  mx: "es",
  br: "pt-BR",
};

/** Region codes that Intl accepts but that are not ISO 3166-1 alpha-2 country codes for hreflang. */
const NOT_COUNTRIES: Readonly<Record<string, string>> = { UK: "GB", EU: "", UN: "", EZ: "" };

/** The maximum number of problems that a message lists. */
const MAX_LISTED = 5;

export interface HreflangVerdict {
  valid: boolean;
  /** A corrected code, when the tool knows one. */
  suggestion?: string;
}

/** Validate one hreflang code. */
export function isValidHreflang(raw: string): HreflangVerdict {
  const code = raw.trim();
  if (code.toLowerCase() === "x-default") return { valid: true };
  if (code.includes("_")) {
    const fixed = code.replace(/_/g, "-");
    return { valid: false, ...(isValidHreflang(fixed).valid ? { suggestion: fixed } : {}) };
  }
  const parts = code.split("-");
  const lang = parts[0]?.toLowerCase() ?? "";
  if (!/^[a-z]{2}$/.test(lang) || LANGUAGE_NAMES.of(lang) === undefined) {
    const suggestion = Object.hasOwn(COUNTRY_AS_LANGUAGE, lang) ? COUNTRY_AS_LANGUAGE[lang] : undefined;
    return { valid: false, ...(suggestion ? { suggestion } : {}) };
  }
  let rest = parts.slice(1);
  // An optional script: zh-Hans, sr-Latn.
  if (rest[0] && /^[a-z]{4}$/i.test(rest[0])) rest = rest.slice(1);
  if (rest.length === 0) return { valid: true };
  if (rest.length > 1) return { valid: false };
  const region = rest[0]!.toUpperCase();
  if (Object.hasOwn(NOT_COUNTRIES, region)) {
    const fix = NOT_COUNTRIES[region];
    return { valid: false, ...(fix ? { suggestion: `${lang}-${fix}` } : {}) };
  }
  if (!/^[A-Z]{2}$/.test(region) || REGION_NAMES.of(region) === undefined) return { valid: false };
  return { valid: true };
}

/** A URL for comparison: no fragment, no trailing slash, lower-case host. */
function comparable(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    const path = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.protocol}//${u.host.toLowerCase()}${path}${u.search}`;
  } catch {
    return url;
  }
}

function cut(text: string, max = 60): string {
  const chars = [...text.replace(/\s+/g, " ")];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join("");
}

function listed(items: string[]): string {
  const shown = items.slice(0, MAX_LISTED).join(", ");
  return items.length > MAX_LISTED ? `${shown} and ${items.length - MAX_LISTED} more` : shown;
}

/** The `page.hreflang` check, or null when the page has no hreflang links. */
export function hreflangCheck(links: readonly HreflangLink[], pageUrl: string, canonical: string | null): Check | null {
  if (links.length === 0) return null;
  const problems: string[] = [];
  const fixes: string[] = [];

  const invalid = links.map((l) => ({ l, v: isValidHreflang(l.code) })).filter((x) => !x.v.valid);
  if (invalid.length > 0) {
    const shown = invalid.map((x) => `"${cut(x.l.code, 20)}"${x.v.suggestion ? ` (use "${x.v.suggestion}")` : ""}`);
    problems.push(`${invalid.length} of ${links.length} codes are not valid: ${listed(shown)}.`);
    fixes.push("Use an ISO 639-1 language code. To add a region, write a hyphen and an ISO 3166-1 code, for example en-GB or pt-BR. Use x-default for the fallback page.");
  }

  const relative = links.filter((l) => l.url === null);
  if (relative.length > 0) {
    problems.push(`${relative.length} of ${links.length} URLs are not absolute: ${listed(relative.map((l) => `"${cut(l.href)}"`))}.`);
    fixes.push("Write each hreflang URL as an absolute URL with https://.");
  }

  const byCode = new Map<string, Set<string>>();
  for (const l of links) {
    if (!l.url) continue;
    const key = l.code.toLowerCase();
    const set = byCode.get(key) ?? new Set<string>();
    set.add(comparable(l.url));
    byCode.set(key, set);
  }
  const conflicts = [...byCode.entries()].filter(([, urls]) => urls.size > 1).map(([code]) => code);
  if (conflicts.length > 0) {
    problems.push(`These codes point to more than one URL: ${listed(conflicts.map((c) => `"${cut(c, 20)}"`))}.`);
    fixes.push("Give each code one URL.");
  }

  const self = new Set([comparable(pageUrl), ...(canonical ? [comparable(canonical)] : [])]);
  const hasSelf = links.some((l) => l.url !== null && self.has(comparable(l.url)));
  if (!hasSelf) {
    problems.push("No hreflang link points to this page itself.");
    fixes.push("Add a hreflang link for the language of this page that points to this page.");
  }

  const hasDefault = links.some((l) => l.code.trim().toLowerCase() === "x-default");
  const defaultNote = hasDefault ? "" : " There is no x-default link. Google recommends one for the fallback page.";

  if (problems.length === 0) {
    return check("page.hreflang", 1, `${links.length} hreflang links are valid.${defaultNote}`, "No change is necessary.");
  }
  const badShare = (invalid.length + relative.length) / links.length;
  const score = badShare > 0.5 || relative.length === links.length ? 0 : 0.5;
  return check("page.hreflang", score, `${problems.join(" ")}${defaultNote}`, fixes.join(" "));
}
