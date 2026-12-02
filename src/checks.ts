/**
 * The registry of all checks. Each check id has one category, one impact and one role in the score.
 * The checkers give only the id and the result; `check()` in types.ts gets the rest from here.
 * docs/TOOLS.md has the same table, and a test makes sure that the two agree.
 */
import type { Category, Impact } from "./types.js";

/**
 * - `points`: the check adds weighted points to its sub-score (SEO or GEO).
 * - `gate`: an access prerequisite. It adds no GEO points; the worst gate multiplies the GEO score.
 *   A gate in the `seo` category also adds points to the SEO score.
 * - `none`: the report shows the check, but the score ignores it.
 */
export type Scoring = "points" | "gate" | "none";

export interface CheckSpec {
  category: Category;
  impact: Impact;
  scoring: Scoring;
}

const spec = (category: Category, impact: Impact, scoring: Scoring = "points"): CheckSpec => ({ category, impact, scoring });

export const CHECKS = {
  // Page: indexing, snippets, outline
  "page.reachable": spec("seo", "high"),
  "page.indexable": spec("seo", "high", "gate"),
  "page.snippet": spec("geo", "high", "gate"),
  "page.canonical": spec("seo", "medium"),
  "page.h1": spec("seo", "medium"),
  "page.lang": spec("seo", "low"),
  "page.og_url": spec("seo", "low"),
  "page.hreflang": spec("seo", "low"),

  // Content: what an answer engine can extract and quote
  "content.rendering": spec("geo", "high", "gate"),
  "content.depth": spec("geo", "low"),
  "content.sections": spec("geo", "low"),
  "content.structure": spec("geo", "low"),
  "content.citations": spec("geo", "medium"),
  "content.statistics": spec("geo", "medium"),
  "content.quotations": spec("geo", "medium"),
  "content.freshness": spec("geo", "medium"),
  "content.author": spec("geo", "low"),
  "content.image_alt": spec("seo", "low"),

  // Meta tags and Open Graph
  "meta.title": spec("seo", "high"),
  "meta.title.length": spec("seo", "low"),
  "meta.title.repeat": spec("seo", "low"),
  "meta.description": spec("seo", "medium"),
  "meta.description.length": spec("seo", "low"),
  "og.required": spec("seo", "medium"),
  "og.image.absolute": spec("seo", "low"),
  "og.description": spec("seo", "low"),
  "twitter.card": spec("seo", "low"),
  "meta.placeholder": spec("seo", "medium"),
  // Needs one extra request for the image. Only geo_score and check_meta_og send it.
  "og.image.valid": spec("seo", "low"),

  // Field data from real Chrome users (CrUX). Present only with an API key. Core Web Vitals are a
  // ranking signal for search, but there is no evidence that they change AI citations.
  "perf.cwv": spec("seo", "low", "none"),

  // Structured data
  "schema.present": spec("seo", "medium"),
  "schema.valid": spec("seo", "high"),
  "schema.context": spec("seo", "high"),
  "schema.props": spec("seo", "medium"),
  "schema.sameas": spec("seo", "low"),
  "schema.organization": spec("seo", "medium"),
  "schema.article": spec("seo", "medium"),
  "schema.product": spec("seo", "medium"),
  "schema.videoobject": spec("seo", "low"),
  "schema.event": spec("seo", "medium"),
  "schema.podcastepisode": spec("seo", "low"),
  "schema.localbusiness": spec("seo", "medium"),
  "schema.breadcrumblist": spec("seo", "low"),
  "schema.faqpage": spec("seo", "low"),
  "schema.article.props": spec("geo", "medium"),
  "schema.product.props": spec("geo", "medium"),
  "schema.event.props": spec("geo", "medium"),

  // Crawlers and robots.txt
  "crawlers.robots_reachable": spec("seo", "high", "gate"),
  "crawlers.search": spec("seo", "high", "gate"),
  "crawlers.answer": spec("geo", "high", "gate"),
  "crawlers.content_signal": spec("geo", "medium", "gate"),
  "crawlers.sitemap": spec("seo", "low"),
  // The probe changes only the user agent; real crawlers are often verified by IP address.
  // It can be wrong in both directions, so the score ignores it.
  "crawlers.firewall": spec("geo", "high", "none"),

  // llms.txt: a proposed standard. No AI answer engine has said that it uses the file.
  "llms.present": spec("geo", "low", "none"),
  "llms.h1": spec("geo", "low", "none"),
  "llms.summary": spec("geo", "low", "none"),
  "llms.links": spec("geo", "low", "none"),
  "llms.markdown_alternate.valid": spec("geo", "low", "none"),
  "llms.describedby": spec("geo", "low", "none"),
} as const satisfies Record<string, CheckSpec>;

export type CheckId = keyof typeof CHECKS;

export function specOf(id: CheckId): CheckSpec {
  return CHECKS[id];
}

function idsWith(scoring: Scoring): ReadonlySet<CheckId> {
  return new Set((Object.keys(CHECKS) as CheckId[]).filter((id) => CHECKS[id].scoring === scoring));
}

/** Access prerequisites for AI answers: the worst one multiplies the GEO score. */
export const ACCESS_GATES = idsWith("gate");

/** Checks that the report shows but the score ignores. */
export const UNSCORED = idsWith("none");
