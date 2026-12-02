/**
 * The hreflang return links of a site audit. When page A lists page B as an alternate, page B must list
 * page A too. Otherwise search engines can ignore the pair. The check applies only to pairs of audited pages.
 */
import { isBrokenFailure, pageIndex, pageKey, siteHostKey, type LinkPage } from "./links.js";

/** The maximum number of items in `missingReturn` and `brokenTargets`. */
export const MAX_HREFLANG_ITEMS = 20;

/** One hreflang alternate with an absolute URL. */
export interface HreflangAlternate {
  code: string;
  url: string;
}

/** The hreflang facts of one audited page. */
export interface HreflangPage extends Pick<LinkPage, "url" | "finalUrl" | "failure"> {
  /** The alternates of the page. `null` when the audit did not parse the page. */
  alternates: HreflangAlternate[] | null;
}

export interface HreflangReport {
  /** The audited pages with one or more alternates. */
  pagesWithHreflang: number;
  /** The pairs (page, alternate) in which the alternate is another audited page with parsed alternates. */
  pairsChecked: number;
  /** Alternates that do not list the source page back. */
  missingReturn: Array<{ from: string; to: string; code: string }>;
  /** Alternates that point to an audited page that failed. */
  brokenTargets: Array<{ from: string; to: string; code: string }>;
}

/**
 * Keep only the alternates on the same site as the page, because the site audit audits no other site.
 * The audit keeps this compact list for each page.
 */
export function sameSiteAlternates(alternates: ReadonlyArray<{ code: string; url: string | null }>, pageUrl: string): HreflangAlternate[] {
  let site: string;
  try {
    site = siteHostKey(new URL(pageUrl));
  } catch {
    return [];
  }
  const out: HreflangAlternate[] = [];
  for (const a of alternates) {
    if (!a.url) continue;
    try {
      if (siteHostKey(new URL(a.url)) === site) out.push({ code: a.code, url: a.url });
    } catch {
      // An alternate that does not parse is not a pair.
    }
  }
  return out;
}

/** The URL without the fragment, for an exact comparison. `null` when it does not parse. */
function exactKey(url: string): string | null {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
}

/** Check the return links between the audited pages. `null` when no audited page has hreflang alternates. */
export function checkHreflangPairs(pages: readonly HreflangPage[]): HreflangReport | null {
  const pagesWithHreflang = pages.filter((p) => p.alternates && p.alternates.length > 0).length;
  if (pagesWithHreflang === 0) return null;
  const index = pageIndex(pages);
  // The keys of the alternates of each page, for the return link test.
  // Google compares the exact URLs: www and a trailing slash count. The page index uses the loose key to find the page.
  const listed = pages.map((p) => new Set((p.alternates ?? []).map((a) => exactKey(a.url)).filter((k): k is string => k !== null)));
  const report: HreflangReport = { pagesWithHreflang, pairsChecked: 0, missingReturn: [], brokenTargets: [] };
  const seen = new Set<string>();
  pages.forEach((page, from) => {
    const ownKeys = [exactKey(page.url), exactKey(page.finalUrl)].filter((k): k is string => k !== null);
    for (const alt of page.alternates ?? []) {
      const key = pageKey(alt.url);
      const target = key === null ? undefined : index.get(key);
      if (target === undefined || target === from) continue;
      const t = pages[target];
      if (!t) continue;
      const id = `${from} ${target}`;
      if (seen.has(id)) continue;
      seen.add(id);
      if (isBrokenFailure(t.failure)) {
        if (report.brokenTargets.length < MAX_HREFLANG_ITEMS) report.brokenTargets.push({ from: page.url, to: alt.url, code: alt.code });
        continue;
      }
      if (!t.alternates) continue;
      report.pairsChecked++;
      const back = listed[target];
      if (!ownKeys.some((k) => back?.has(k)) && report.missingReturn.length < MAX_HREFLANG_ITEMS) {
        report.missingReturn.push({ from: page.url, to: alt.url, code: alt.code });
      }
    }
  });
  return report;
}
