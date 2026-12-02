/**
 * Read the hreflang alternates of a page: `<link rel="alternate" hreflang="…" href="…">` in the head,
 * and the same links in the HTTP `Link` header. The page check (`page.hreflang`) and the
 * reciprocity check of the site audit use this function.
 */

import type { Doc } from "../html/dom.js";

/** The maximum number of alternates that the tool reads. A larger set is not normal. */
export const MAX_HREFLANG = 300;

export interface HreflangLink {
  /** The hreflang value as written, trimmed. */
  code: string;
  /** The href as written, trimmed. */
  href: string;
  /** The absolute URL, or null when the href is not a valid absolute http(s) URL. */
  url: string | null;
}

/** True when an href is an absolute http(s) URL. Google needs absolute URLs in hreflang links. */
function absoluteUrl(href: string): string | null {
  if (!/^https?:\/\//i.test(href)) return null;
  try {
    return new URL(href).href;
  } catch {
    return null;
  }
}

/** The hreflang links of the head, in document order. */
export function extractHreflang($: Doc, linkHeader: string | null = null): HreflangLink[] {
  const out: HreflangLink[] = [];
  $('link[rel~="alternate" i][hreflang]').each((_, el) => {
    if (out.length >= MAX_HREFLANG) return false;
    const code = String($(el).attr("hreflang") ?? "").trim();
    const href = String($(el).attr("href") ?? "").trim();
    if (code && href) out.push({ code, href, url: absoluteUrl(href) });
    return undefined;
  });
  if (linkHeader) {
    // Link: <https://example.com/de/>; rel="alternate"; hreflang="de", <…>; …
    for (const part of linkHeader.split(/,(?=\s*<)/).slice(0, MAX_HREFLANG)) {
      const href = /<([^>]*)>/.exec(part)?.[1]?.trim();
      const code = /hreflang\s*=\s*"?([^";,\s]+)"?/i.exec(part)?.[1]?.trim();
      const alternate = /rel\s*=\s*"?[^";]*\balternate\b/i.test(part);
      if (href && code && alternate && out.length < MAX_HREFLANG) out.push({ code, href, url: absoluteUrl(href) });
    }
  }
  return out;
}
