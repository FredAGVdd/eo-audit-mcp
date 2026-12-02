/**
 * The locale of a page URL, from the first path segment (for example `/en/`, `/de-de/` or `/pt_BR/`).
 * The site audit uses it to sample pages in more than one language and to report the audited languages.
 *
 * A bare code of two letters can also be a country or a site section (`/ca/`, `/be/`, `/no/`, `/id/`).
 * Thus, for a set of URLs, a bare code is a locale only when `confirmedLocales` confirms it.
 * A segment with a region or a script (`de-de`, `pt_BR`, `zh-hant`) is always a locale.
 */

/** The key of the pages without a locale segment, for example the root pages of a site with `/de/` and `/fr/` folders. */
export const DEFAULT_LOCALE = "default";

/** A language code (two letters), with an optional region (two letters or three digits) or script (four letters). */
const LOCALE_SEGMENT = /^([a-z]{2})(?:[-_]([a-z]{2}|[0-9]{3}|[a-z]{4}))?$/;

let names: Intl.DisplayNames | null | undefined;

/** The language names of Intl, or null when the runtime has no data for them. */
function displayNames(): Intl.DisplayNames | null {
  if (names === undefined) {
    try {
      names = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });
    } catch {
      names = null;
    }
  }
  return names;
}

const known = new Map<string, boolean>();

/** True when Intl knows the language code. Without Intl data, every code of two letters is a language. */
function isLanguage(code: string): boolean {
  const cached = known.get(code);
  if (cached !== undefined) return cached;
  const dn = displayNames();
  let ok = true;
  if (dn) {
    try {
      ok = dn.of(code) !== undefined;
    } catch {
      ok = false;
    }
  }
  known.set(code, ok);
  return ok;
}

/**
 * The locale of a URL path segment in lower case with "-", or null. `de-DE` and `de_de` give `de-de`.
 * The language part must be a language code that Intl knows.
 * When `confirmed` is given, a bare code of two letters is a locale only when the set contains it.
 */
export function localeOfSegment(segment: string, confirmed?: ReadonlySet<string>): string | null {
  const m = LOCALE_SEGMENT.exec(segment.toLowerCase());
  if (!m || !m[1] || !isLanguage(m[1])) return null;
  if (m[2]) return `${m[1]}-${m[2]}`;
  return confirmed === undefined || confirmed.has(m[1]) ? m[1] : null;
}

/** The first path segment of a URL, or undefined. */
function firstSegment(url: string): string | undefined {
  try {
    return new URL(url).pathname.split("/").find(Boolean);
  } catch {
    return undefined;
  }
}

/**
 * The locale of a URL from its first path segment, or null when the URL has no locale segment.
 * Without `confirmed`, each bare language code is a locale. Give the result of `confirmedLocales` for a set of URLs.
 */
export function localeOf(url: string, confirmed?: ReadonlySet<string>): string | null {
  const first = firstSegment(url);
  return first === undefined ? null : localeOfSegment(first, confirmed);
}

/** The locale key of a URL: its locale, or `DEFAULT_LOCALE` for a URL without a locale segment. */
export function localeKey(url: string, confirmed?: ReadonlySet<string>): string {
  return localeOf(url, confirmed) ?? DEFAULT_LOCALE;
}

/**
 * The bare codes of two letters that are locales in a set of URLs. A bare code is a locale when one of these
 * conditions is true:
 * - The URLs have two or more different locale segments. Also, a URL under the code has the same rest path or
 *   the same section as a URL under a different locale segment. The rest path and the section must not be empty.
 * - The code is the language of `lang`, for example the `<html lang>` of the start page.
 */
export function confirmedLocales(urls: readonly string[], lang?: string | null): Set<string> {
  const paths = new Map<string, Set<string>>();
  const sections = new Map<string, Set<string>>();
  for (const u of urls) {
    const first = firstSegment(u);
    if (first === undefined) continue;
    const locale = localeOfSegment(first);
    if (locale === null) continue;
    const rest = restPath(u, locale);
    if (!paths.has(locale)) {
      paths.set(locale, new Set());
      sections.set(locale, new Set());
    }
    if (rest === "") continue;
    paths.get(locale)?.add(rest);
    sections.get(locale)?.add(rest.split("/")[0] ?? "");
  }
  const out = new Set<string>();
  const primary = lang?.trim().toLowerCase().split(/[-_]/)[0];
  if (primary && /^[a-z]{2}$/.test(primary) && paths.has(primary)) out.add(primary);
  if (paths.size < 2) return out;
  const shares = (a: ReadonlySet<string> | undefined, b: ReadonlySet<string> | undefined): boolean => {
    if (!a || !b) return false;
    for (const x of a) if (b.has(x)) return true;
    return false;
  };
  for (const code of paths.keys()) {
    if (code.includes("-")) continue;
    for (const other of paths.keys()) {
      if (other === code) continue;
      if (shares(paths.get(code), paths.get(other)) || shares(sections.get(code), sections.get(other))) {
        out.add(code);
        break;
      }
    }
  }
  return out;
}

/** The value of the `lang` attribute of the `<html>` element of a page, or null. */
export function htmlLang(body: string): string | null {
  const tag = /<html\b[^>]*>/i.exec(body.slice(0, 20_000))?.[0];
  if (!tag) return null;
  const m = /\slang\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
  const value = (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
  return value || null;
}

/**
 * The path of a URL after the locale segment, in lower case and without trailing slashes. `/de/news/a/` gives `news/a`.
 * Two URLs in different locales with the same rest path are probably translations of the same page.
 */
export function restPath(url: string, confirmed?: ReadonlySet<string> | string): string {
  let parts: string[];
  try {
    parts = new URL(url).pathname.toLowerCase().split("/").filter(Boolean);
  } catch {
    return "";
  }
  // A string is the locale of the first segment, which the caller knows already.
  const locale = typeof confirmed === "string" ? confirmed : parts[0] !== undefined ? localeOfSegment(parts[0], confirmed) : null;
  if (parts[0] !== undefined && locale !== null) parts = parts.slice(1);
  return parts.join("/");
}

/**
 * The number of audited pages for each locale, largest first. The list is empty when no URL has a locale segment.
 * The pages without a locale segment have the locale `DEFAULT_LOCALE`. A bare code of two letters is a locale
 * only when `confirmedLocales` confirms it for the URLs and `lang`.
 */
export function countLocales(urls: readonly string[], lang?: string | null): Array<{ locale: string; pages: number }> {
  const confirmed = confirmedLocales(urls, lang);
  const counts = new Map<string, number>();
  let prefixed = false;
  for (const u of urls) {
    const l = localeOf(u, confirmed);
    if (l !== null) prefixed = true;
    const key = l ?? DEFAULT_LOCALE;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (!prefixed) return [];
  return [...counts.entries()].map(([locale, pages]) => ({ locale, pages })).sort((a, b) => b.pages - a.pages || a.locale.localeCompare(b.locale));
}
