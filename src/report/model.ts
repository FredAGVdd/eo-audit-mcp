/**
 * The view model of the HTML report. The adapter (`report/build.ts`) makes it from a page audit or
 * a site audit. The renderer (`report/html.ts`) makes the HTML from it. The renderer does not
 * read the audit reports directly, so the two parts stay independent.
 *
 * All strings can come from the audited site (titles, URLs, patch text). The renderer must
 * escape each one.
 */

import type { Impact, Category } from "../types.js";
import type { Grade } from "../scoring.js";
import type { PatchKind } from "../patches/types.js";

export type GateStatus = "pass" | "partial" | "fail" | "unknown";

export interface ReportGate {
  /** The check id, for example `crawlers.answer`. */
  id: string;
  /** A short human label, for example "AI answer crawlers allowed". */
  label: string;
  status: GateStatus;
  /** The access credit of the gate, 0–1. Null when unknown. */
  credit: number | null;
  /** The finding in one or two sentences. */
  detail: string;
}

export interface ReportPatch {
  kind: PatchKind;
  /** How to apply the text, in one sentence. */
  apply: string;
  content: string;
  /** The placeholders in `content` ("TODO: …"). The renderer highlights them. */
  placeholders: string[];
  /** A file name for the download button, for example `robots.txt` or `organization.jsonld`. */
  filename: string;
}

export interface ReportFix {
  /** A stable key for the "done" state in the browser, for example `site:crawlers.answer`. */
  key: string;
  /** The check id. */
  id: string;
  /** A short human title, for example "Allow AI answer crawlers". */
  title: string;
  category: Category;
  impact: Impact;
  /**
   * The points that the overall score gains. 0 for an unscored check. Recurring fixes: the mean gain on the
   * affected pages times their share. Site-wide fixes: the gain on the start page.
   */
  gain: number;
  /** `site`: one fix for the whole site. `page`: one page (a page report). `recurring`: the same fix on many pages. */
  scope: "site" | "page" | "recurring";
  /** The number of affected pages (recurring fixes only). */
  pagesAffected?: number;
  /** The share of the scored pages, 0–1 (recurring fixes only). */
  share?: number;
  /** Example page URLs (recurring fixes only), a maximum of 5. */
  examples?: string[];
  /**
   * Who usually makes the fix: `content` (writers, marketing), `template` (the page templates, a developer)
   * or `server` (robots.txt, headers, hosting).
   */
  owner: "content" | "template" | "server";
  /** The mean gain on the affected pages (recurring and single-page fixes of a site). `gain` is the gain for the site. */
  pageGain?: number;
  /**
   * The different findings behind one recurring fix, for example a missing date on articles and a missing
   * byline on threads. Each item has its own message, fix text and pages. Absent when all pages have the same finding.
   */
  variants?: Array<{ message: string; fix: string; pages: string[] }>;
  /** What the audit found. */
  message: string;
  /** What to do. */
  fix: string;
  /** Other access checks that must pass too before the gain is possible. */
  together?: string[];
  patch?: ReportPatch;
  /** True when the score does not include the check (llms.*, crawlers.firewall). */
  unscored: boolean;
}

export interface ReportPage {
  url: string;
  /** The path and query, for compact display. */
  path: string;
  pageType: string | null;
  title: string | null;
  score: number | null;
  geo: number | null;
  seo: number | null;
  grade: Grade | null;
  lowConfidence: boolean;
  wordCount: number | null;
  /** Why the page has no score, when it has none. */
  error: string | null;
  /** The failed scored checks of the page, highest gain first. A maximum of 8. */
  fixes: Array<{ id: string; title: string; gain: number; category: Category }>;
  /** The number of failed scored checks of the page, also those that `fixes` does not contain. */
  fixCount: number;
}

export type CrawlerCell = "allowed" | "blocked" | "unknown" | "not-tested";

export interface ReportCrawler {
  token: string;
  vendor: string;
  /** `search`, `answer` (scored), `user` (fetches that a person starts) or `training` (reported, a business decision). */
  purpose: "search" | "answer" | "user" | "training";
  /** The answer surface, for example "ChatGPT search". */
  surface: string;
  /** The weight in the answer-crawler score (0–3). */
  weight: number;
  /** robots.txt access. */
  robots: CrawlerCell;
  /** The firewall probe (user agent only). `not-tested` for crawlers that the probe does not send. */
  firewall: CrawlerCell;
  /** The assessment of the control requests, when they ran. */
  firewallAssessment?: string;
  /** The verdict from access logs (verify_crawler_access), when it ran. */
  verified?: string;
}

/** The share preview data of one page: what a social network or a chat app shows for a link. */
export interface ReportShare {
  url: string;
  /** The path, for compact display. */
  path: string;
  /** og:title, else the page title. */
  title: string | null;
  /** og:description, else the meta description. */
  description: string | null;
  /** The absolute og:image URL (only http/https), or null. */
  image: string | null;
  /** twitter:image when it is different from og:image. */
  twitterImage: string | null;
  /** twitter:card, for example `summary_large_image`. */
  twitterCard: string | null;
  siteName: string | null;
  /** The result of the og:image check, when it ran: for example "1200 × 630, image/png". */
  imageNote: string | null;
  /** The status of the og:image check: pass, partial or fail. Null when it did not run. */
  imageStatus: GateStatus | null;
}

/** A group of pages with the same metadata value. */
export interface ReportDuplicate {
  /** For example `title`, `description`, `ogImage`. */
  field: string;
  /** A human label, for example "Title". */
  label: string;
  value: string;
  pages: string[];
}

/** The internal links of the audited pages (site reports only). */
export interface ReportLinks {
  pagesAnalyzed: number;
  internalLinks: number;
  /** Audited pages without links from the other audited pages. */
  orphans: string[];
  genericAnchors: Array<{ text: string; count: number; examples: Array<{ from: string; to: string }> }>;
  emptyAnchors: number;
  brokenTargets: Array<{ to: string; status: string; from: string[] }>;
  redirectTargets: Array<{ to: string; finalUrl: string; from: string[] }>;
  /** The audited pages with the most links from other audited pages. */
  topInlinks: Array<{ url: string; count: number }>;
}

/** The hreflang return links of the audited pages (site reports only). */
export interface ReportHreflang {
  pagesWithHreflang: number;
  pairsChecked: number;
  missingReturn: Array<{ from: string; to: string; code: string }>;
  brokenTargets: Array<{ from: string; to: string; code: string }>;
}

/** Core Web Vitals of real Chrome users (CrUX), when an API key is configured. */
export interface ReportWebVitals {
  /** `url`: data for this page. `origin`: data for the whole site, because the page has too little traffic. */
  level: "url" | "origin";
  formFactor: string;
  period: string | null;
  metrics: Array<{ name: string; label: string; p75: string; rating: "good" | "needs-improvement" | "poor" }>;
}

/** The redirect chain of the root URL of a site. */
export interface ReportRootRedirect {
  chain: Array<{ url: string; status: number }>;
  finalUrl: string;
  /** `ok`: no redirect or a permanent one. `warn`: a temporary redirect, a long chain or a loop. */
  verdict: "ok" | "warn";
  note: string;
}

export interface ReportModel {
  kind: "page" | "site";
  /** The host of the site, for the title. */
  host: string;
  /** The audited URL (page) or the start URL (site). */
  url: string;
  /** ISO 8601. */
  generatedAt: string;
  toolVersion: string;
  scores: {
    overall: number | null;
    geo: number | null;
    seo: number | null;
    grade: Grade | null;
    /** Page: the GEO score has low confidence. Site: more than half of the pages have low confidence. */
    lowConfidence: boolean;
    /** Site only: the number of pages for each grade. */
    grades?: Record<Grade, number>;
  };
  stats: {
    pagesAudited: number;
    pagesFailed: number;
    /** The number of fixes with a gain of 1 point or more. */
    fixes: number;
    /** The gain in points of all scored fixes: their sum, a maximum of 100 − overall. The hero shows overall + this value. */
    potentialScore: number | null;
  };
  gates: ReportGate[];
  fixes: ReportFix[];
  /** Site reports only. */
  pages: ReportPage[];
  crawlers: ReportCrawler[];
  /** Page type and its reason (page reports only). */
  pageType?: { type: string; reason: string | null };
  /** Share previews: one for a page report, up to 6 pages for a site report. Empty when no page has share data. */
  share: ReportShare[];
  /** Site reports only: metadata values that several pages share. */
  duplicates?: ReportDuplicate[];
  /** Site reports only: the internal links of the audited pages. Absent when the audit did not collect them. */
  links?: ReportLinks;
  /** Site reports only: hreflang return links. Absent when no audited page has hreflang links. */
  hreflang?: ReportHreflang;
  /** Core Web Vitals, when a CrUX API key is configured and Google has data. */
  webVitals?: ReportWebVitals;
  /**
   * The projected score with the suggested patches pasted into a copy of the page (site: of each page).
   * Nothing on the site changed. Present only when the audit ran in what-if mode.
   */
  whatIf?: {
    score: number | null;
    grade: Grade | null;
    geo: number | null;
    seo: number | null;
    /** The titles of the patched checks (page reports). */
    applied: string[];
    /** The TODO values that the person must fill (page reports). */
    placeholders: number;
    /** The fixes that stay open, highest gain first (page reports): mostly writing work. */
    stillOpen: Array<{ title: string; gain: number }>;
    /** The number of pages with a projection (site reports). */
    pages?: number;
    note: string;
  };
  /** Site reports only: the redirects of the root URL (`/`), for example to a language folder. */
  rootRedirect?: ReportRootRedirect;
  /** Site reports only: the languages of the audited pages, with the number of pages for each. */
  locales?: Array<{ locale: string; pages: number }>;
  /** Facts and warnings about the audit, for example "The audit stopped at the time limit". */
  notes: string[];
  /** The text that explains the score, a few short paragraphs. */
  methodology: string[];
}

/** Human titles for the check ids. A title tells what to do, so it can head a fix card. */
export const CHECK_TITLES: Readonly<Record<string, string>> = {
  "page.reachable": "Make the page load",
  "page.indexable": "Let search engines index the page",
  "page.snippet": "Allow snippets and quotes",
  "page.canonical": "Set a correct canonical URL",
  "page.h1": "Use one clear H1 heading",
  "page.lang": "Declare the page language",
  "llms.h1": "Start llms.txt with an H1 title",
  "page.og_url": "Match og:url to the canonical",
  "page.hreflang": "Fix the hreflang links",
  "content.image_alt": "Add alt text to images",
  "meta.placeholder": "Replace the placeholder text",
  "og.image.valid": "Use a 1200 × 630 share image",
  "perf.cwv": "Improve the Core Web Vitals",
  "content.rendering": "Render the content on the server",
  "content.depth": "Add more substance",
  "content.sections": "Break the text into sections",
  "content.structure": "Add lists or tables",
  "content.citations": "Cite your sources",
  "content.statistics": "Add concrete numbers",
  "content.quotations": "Quote an expert",
  "content.freshness": "Show a recent date",
  "content.author": "Show the author",
  "meta.title": "Add a title",
  "meta.title.length": "Fix the title length",
  "meta.title.repeat": "Remove the repeated brand from the title",
  "meta.description": "Add a meta description",
  "meta.description.length": "Fix the description length",
  "og.required": "Add the Open Graph tags",
  "og.image.absolute": "Use an absolute og:image URL",
  "og.description": "Add og:description",
  "twitter.card": "Add an X card",
  "schema.present": "Add structured data",
  "schema.valid": "Fix the JSON-LD errors",
  "schema.context": "Use the schema.org context",
  "schema.props": "Complete the structured data",
  "schema.sameas": "Link your profiles with sameAs",
  "schema.organization": "Add Organization markup",
  "schema.article": "Add Article markup",
  "schema.product": "Add Product markup",
  "schema.videoobject": "Add VideoObject markup",
  "schema.event": "Add Event markup",
  "schema.podcastepisode": "Add PodcastEpisode markup",
  "schema.localbusiness": "Add LocalBusiness markup",
  "schema.breadcrumblist": "Add breadcrumbs markup",
  "schema.faqpage": "Add FAQPage markup",
  "schema.article.props": "Complete the Article markup",
  "schema.product.props": "Complete the Product markup",
  "schema.event.props": "Complete the Event markup",
  "crawlers.robots_reachable": "Make robots.txt reachable",
  "crawlers.search": "Allow search crawlers",
  "crawlers.answer": "Allow AI answer crawlers",
  "crawlers.content_signal": "Allow AI input in Content-Signal",
  "crawlers.sitemap": "List your sitemap in robots.txt",
  "crawlers.firewall": "Let AI crawlers through the firewall",
  "llms.present": "Add an llms.txt",
  "llms.summary": "Add a summary to llms.txt",
  "llms.links": "Add links to llms.txt",
  "llms.markdown_alternate.valid": "Fix the Markdown alternate link",
  "llms.describedby": "Fix the describedby link",
};

/** Human labels for the access gates, as a status ("… allowed"), not as an instruction. */
export const GATE_LABELS: Readonly<Record<string, string>> = {
  "page.indexable": "Indexable",
  "page.snippet": "Snippets allowed",
  "content.rendering": "Server-rendered",
  "crawlers.robots_reachable": "robots.txt reachable",
  "crawlers.search": "Search crawlers allowed",
  "crawlers.answer": "AI answer crawlers allowed",
  "crawlers.content_signal": "AI input allowed",
};

export function checkTitle(id: string): string {
  return CHECK_TITLES[id] ?? id;
}
