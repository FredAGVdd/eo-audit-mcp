/**
 * The HTML head patches: the tags that repair the failed title, meta, Open Graph, canonical and
 * language checks.
 *
 * The values come only from the page report and the meta report. When a value is not known, the
 * tag has a placeholder. The tool never writes a title, a description or an image URL.
 * There is no patch for `page.h1`: the H1 is in the body, not in the head.
 * There is no patch for a canonical URL that points to a different URL, because that can be intentional.
 */
import type { CheckId } from "../checks.js";
import type { PageReport } from "../tools/check-page.js";
import { OG_REQUIRED, type MetaOgReport } from "../tools/check-meta-og.js";
import { CAP_META, CAP_TEXT } from "../text.js";
import { isTrackingParam } from "../url.js";
import { placeholdersIn, todo, type Patch, type PatchMap } from "./types.js";

/** The placeholder values of the head patches. */
export const HEAD_TODO = {
  title: todo("a unique title that names the main topic of the page"),
  description: todo("a summary of the page in one or two sentences"),
  image: todo("the absolute URL of an image for link previews, for example 1200 x 630 pixels"),
  lang: todo("the language code of the page, for example en"),
} as const;

/** A language tag such as `en`, `en-US` or `zh-Hant-TW`. */
const LANG_TAG = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/i;

const ADD_TO_HEAD = "Add these tags to the <head> of the page.";

/** Escape a value for an HTML attribute or for the text of an element. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/**
 * The value, or null when the report cut it (see `cap` in text.ts). A cut value ends with "…" and
 * has the maximum length. The patch must not contain a cut value.
 */
function whole(value: string | null | undefined, max: number, length?: number): string | null {
  if (!value) return null;
  if (length !== undefined && [...value].length !== length) return null;
  if (value.length >= max && value.endsWith("…")) return null;
  return value;
}

/** An absolute http(s) URL, or null. */
function httpUrl(value: string | null | undefined): string | null {
  if (!value || !/^https?:\/\//i.test(value)) return null;
  try {
    return new URL(value).href;
  } catch {
    return null;
  }
}

/** The URL without the fragment and without tracking parameters. The other parameters keep their order and encoding. */
export function withoutTracking(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  u.hash = "";
  if (u.search.length > 1) {
    const kept = u.search
      .slice(1)
      .split("&")
      .filter((pair) => {
        const name = pair.split("=", 1)[0] ?? "";
        let decoded = name;
        try {
          decoded = decodeURIComponent(name.replace(/\+/g, " "));
        } catch {
          // Keep the raw name when it is not valid percent-encoding.
        }
        return pair !== "" && !isTrackingParam(decoded);
      });
    u.search = kept.length ? `?${kept.join("&")}` : "";
  }
  return u.href;
}

function patch(apply: string, content: string): Patch {
  return { kind: "html-head", apply, content, placeholders: placeholdersIn(content) };
}

const metaProperty = (property: string, content: string) =>
  `<meta property="${property}" content="${escapeHtml(content)}">`;

/** The patches for the failed checks of the page report and the meta report. */
export function headPatches(page: PageReport, metaOg: MetaOgReport): PatchMap {
  const failed = new Set<CheckId>([...page.checks, ...metaOg.checks].filter((c) => c.score < 1).map((c) => c.id));
  const out: PatchMap = {};

  const title = whole(metaOg.title.value, CAP_TEXT, metaOg.title.length);
  const description = whole(metaOg.description.value, CAP_META, metaOg.description.length);
  const pageUrl = withoutTracking(page.finalUrl);
  const canonical = page.canonical;
  const image =
    httpUrl(whole(metaOg.openGraph["og:image"], CAP_META)) ?? httpUrl(whole(metaOg.twitter["twitter:image"], CAP_META));

  if (failed.has("meta.title") && !title) {
    out["meta.title"] = patch("Add this tag to the <head> of the page.", `<title>${HEAD_TODO.title}</title>`);
  }
  if (failed.has("meta.description") && !description) {
    out["meta.description"] = patch(
      "Add this tag to the <head> of the page.",
      `<meta name="description" content="${HEAD_TODO.description}">`,
    );
  }
  if (failed.has("page.canonical") && !canonical) {
    out["page.canonical"] = patch(
      "Add this tag to the <head> of the page.",
      `<link rel="canonical" href="${escapeHtml(pageUrl)}">`,
    );
  }
  if (failed.has("og.required")) {
    const values: Record<(typeof OG_REQUIRED)[number], string> = {
      "og:title": title ?? HEAD_TODO.title,
      "og:type": page.pageType === "article" || page.pageType === "product" ? page.pageType : "website",
      "og:image": image ?? HEAD_TODO.image,
      "og:url": canonical ?? pageUrl,
    };
    const missing = OG_REQUIRED.filter((k) => !metaOg.openGraph[k]);
    if (missing.length > 0) out["og.required"] = patch(ADD_TO_HEAD, missing.map((k) => metaProperty(k, values[k])).join("\n"));
  }
  if (failed.has("og.description")) {
    out["og.description"] = patch(
      "Add this tag to the <head> of the page.",
      metaProperty("og:description", description ?? HEAD_TODO.description),
    );
  }
  if (failed.has("twitter.card")) {
    const card = metaOg.twitterEffective.image ? "summary_large_image" : "summary";
    out["twitter.card"] = patch("Add this tag to the <head> of the page.", `<meta name="twitter:card" content="${card}">`);
  }
  if (failed.has("page.og_url") && canonical) {
    out["page.og_url"] = patch(
      "Replace the og:url tag in the <head> of the page with this tag, so that it has the canonical URL.",
      metaProperty("og:url", canonical),
    );
  }
  if (failed.has("page.lang") && !page.lang) {
    const locale = metaOg.openGraph["og:locale"]?.replace(/_/g, "-") ?? "";
    const lang = LANG_TAG.test(locale) ? locale : HEAD_TODO.lang;
    out["page.lang"] = patch("Set this lang attribute on the <html> element of the page.", `<html lang="${escapeHtml(lang)}">`);
  }
  return out;
}
