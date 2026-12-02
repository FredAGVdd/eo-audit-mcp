import { fetchPage, type FetchContext } from "../http.js";
import type { Doc } from "../html/dom.js";
import { documentBase, linkHref, meta, pageTitle } from "../html/head.js";
import { loadHtml } from "../html/parse.js";
import { ogImageFor, type OgImageFacts } from "../page/og-image.js";
import { placeholderCheck } from "../page/placeholder.js";
import { CAP_META, CAP_QUOTE, CAP_URL, cap, clean } from "../text.js";
import { check, findingsFrom, type Check, type Finding } from "../types.js";
import { absolutize, sameDocument, siteKey } from "../url.js";

/**
 * Most SEO tools use these length bands. Google sets no hard limit and truncates by pixel width,
 * so a length outside a band gets only a low-impact check.
 */
export const TITLE_RANGE = { min: 30, max: 60 } as const;
export const DESCRIPTION_RANGE = { min: 70, max: 160 } as const;

/** The tags that ogp.me lists as necessary. */
export const OG_REQUIRED = ["og:title", "og:type", "og:image", "og:url"] as const;

export type LengthVerdict = "missing" | "too_short" | "ok" | "too_long";

type TwitterEffective = { card: string | null; title: string | null; description: string | null; image: string | null };

export interface MetaOgReport {
  url: string;
  title: { value: string | null; length: number; verdict: LengthVerdict };
  description: { value: string | null; length: number; verdict: LengthVerdict };
  openGraph: Record<string, string>;
  twitter: Record<string, string>;
  /** twitter:* values. When a twitter:* value is absent, use the og:* value, as X does. */
  twitterEffective: TwitterEffective;
  missing: string[];
  checks: Check[];
  findings: Finding[];
  /** The facts of the og:image request. Only `checkMetaOg` sets this field, because it sends a request. */
  ogImage?: OgImageFacts;
}

export function lengthVerdict(value: string | null, range: { min: number; max: number }): LengthVerdict {
  if (!value) return "missing";
  const len = [...value].length;
  if (len < range.min) return "too_short";
  if (len > range.max) return "too_long";
  return "ok";
}

export function analyzeMetaOg($: Doc, pageUrl: string): MetaOgReport {
  // Measure the lengths on the real values. Cap all text that goes back into the output (untrusted input).
  const title = pageTitle($);
  const description = meta($, "description");

  const openGraph = collect($, "og:");
  const twitter = collect($, "twitter:");
  const twitterEffective: TwitterEffective = {
    card: twitter["twitter:card"] ?? null,
    title: twitter["twitter:title"] ?? openGraph["og:title"] ?? null,
    description: twitter["twitter:description"] ?? openGraph["og:description"] ?? null,
    image: twitter["twitter:image"] ?? openGraph["og:image"] ?? null,
  };

  const missingOg = OG_REQUIRED.filter((k) => !openGraph[k]);
  const missing = [
    ...(title ? [] : ["title"]),
    ...(description ? [] : ["meta description"]),
    ...missingOg,
    ...(openGraph["og:description"] ? [] : ["og:description"]),
    ...(twitterEffective.card ? [] : ["twitter:card"]),
  ];

  const tv = lengthVerdict(title, TITLE_RANGE);
  const dv = lengthVerdict(description, DESCRIPTION_RANGE);

  const placeholder = placeholderCheck($);
  const checks: Check[] = [
    ...titleChecks(title, tv),
    ...descriptionChecks(description, dv),
    ...(placeholder ? [placeholder] : []),
    ...ogChecks($, pageUrl, openGraph, missingOg),
    ...twitterChecks(twitterEffective),
  ];

  return {
    url: pageUrl,
    title: { value: title && cap(title), length: title ? [...title].length : 0, verdict: tv },
    description: {
      value: description && cap(description, CAP_META),
      length: description ? [...description].length : 0,
      verdict: dv,
    },
    openGraph,
    twitter,
    twitterEffective,
    missing,
    checks,
    findings: findingsFrom(checks),
  };
}

/** The title separators between a topic and a brand: "Topic | Brand", "Topic - Brand". */
const TITLE_SEPARATOR = / (?:\||-|–|—|·|»|::) /;
/** The repeat test reads only this many characters of the title. A longer title is too long anyway. */
const MAX_TITLE_SCAN = 300;
/** The maximum length of a repeated segment in the message. The value comes from the page. */
const MAX_REPEAT_SHOWN = 60;

/**
 * The brand or segment that the title repeats, or null. These titles repeat "Brand":
 * - "Topic | Brand - Brand": a segment occurs two times.
 * - "Topic - Section Brand - Brand": the last segment (the brand) is a word group in a middle segment.
 * The first segment is the topic, so the brand can be in it ("Brand 1914 launch | Brand").
 */
export function repeatedTitleSegment(title: string): string | null {
  const t = title.slice(0, MAX_TITLE_SCAN).replace(/\s+/g, " ").trim();
  // A segment without a letter or a digit is not a brand.
  const segments = t.split(TITLE_SEPARATOR).map((x) => x.trim()).filter((x) => /[\p{L}\p{N}]/u.test(x));
  if (segments.length < 2) return null;
  const keys = segments.map((x) => x.toLowerCase());
  const seen = new Set<string>();
  for (let i = 0; i < keys.length; i++) {
    if (seen.has(keys[i]!)) return segments[i]!;
    seen.add(keys[i]!);
  }
  const brand = keys[keys.length - 1]!;
  for (let i = 1; i < keys.length - 1; i++) if (` ${keys[i]} `.includes(` ${brand} `)) return segments[segments.length - 1]!;
  return null;
}

function titleChecks(title: string | null, tv: LengthVerdict): Check[] {
  const present = check(
    "meta.title",
    Boolean(title),
    title ? `Title present: "${cap(title, CAP_QUOTE)}".` : "No <title>.",
    "Add a unique, descriptive <title>. Search and answer engines show it as the main label for the page.",
  );
  if (!title) return [present];
  const repeated = repeatedTitleSegment(title);
  const lengthFix =
    tv === "ok"
      ? ""
      : tv === "too_long"
        ? `Shorten the title to ≤ ${TITLE_RANGE.max} characters, so that results show the full title.`
        : `Expand the title to ${TITLE_RANGE.min}–${TITLE_RANGE.max} characters with the main topic and a qualifier.`;
  return [
    present,
    check(
      "meta.title.length",
      tv === "ok" ? 1 : 0.5,
      `Title is ${[...title].length} characters (${tv.replace("_", " ")}).`,
      lengthFix || "No change is necessary.",
    ),
    // A repeated segment is often a template bug: the page title already ends with the brand, and the
    // layout adds the brand again ("Rules | Supremacy - Supremacy").
    check(
      "meta.title.repeat",
      !repeated,
      repeated
        ? `The title repeats "${cap(repeated, MAX_REPEAT_SHOWN)}": "${cap(title, CAP_QUOTE)}". This is often a template that adds the brand to a title that already has it.`
        : "The title does not repeat a segment.",
      repeated
        ? `Remove the repeated "${cap(repeated, MAX_REPEAT_SHOWN)}". When the site uses a title template (for example "%s | Brand"), do not put the brand in the page title too.`
        : "No change is necessary.",
    ),
  ];
}

function descriptionChecks(description: string | null, dv: LengthVerdict): Check[] {
  const present = check(
    "meta.description",
    Boolean(description),
    description ? "Meta description present." : "No meta description.",
    "Add a meta description that answers “what is this page?” in one or two sentences. Engines use it as a summary.",
  );
  if (!description) return [present];
  return [
    present,
    check(
      "meta.description.length",
      dv === "ok" ? 1 : 0.5,
      `Meta description is ${[...description].length} characters (${dv.replace("_", " ")}).`,
      dv === "too_long"
        ? `Shorten the description to ≤ ${DESCRIPTION_RANGE.max} characters.`
        : `Expand the description to ${DESCRIPTION_RANGE.min}–${DESCRIPTION_RANGE.max} characters.`,
    ),
  ];
}

function ogChecks($: Doc, pageUrl: string, openGraph: Record<string, string>, missingOg: string[]): Check[] {
  const ogImage = openGraph["og:image"];
  const ogImageAbsolute = ogImage ? /^https?:\/\//i.test(ogImage) : false;
  const ogUrl = ogUrlCheck($, pageUrl);
  return [
    check(
      "og.required",
      (OG_REQUIRED.length - missingOg.length) / OG_REQUIRED.length,
      missingOg.length ? `Missing Open Graph tags: ${missingOg.join(", ")}.` : "All necessary Open Graph tags are present.",
      `Add ${missingOg.join(", ")}. Chat apps, social networks and AI assistants use these tags for link previews.`,
    ),
    ...(ogImage
      ? [
          check(
            "og.image.absolute",
            ogImageAbsolute,
            ogImageAbsolute ? "og:image is an absolute URL." : `og:image is relative: ${ogImage}.`,
            `Use an absolute URL for og:image (for example ${cap(absolutize(ogImage, documentBase($, pageUrl)) ?? "https://…", CAP_URL)}). Most scrapers do not resolve relative paths.`,
          ),
        ]
      : []),
    check(
      "og.description",
      Boolean(openGraph["og:description"]),
      openGraph["og:description"] ? "og:description present." : "No og:description.",
      "Add og:description. It can have the same text as the meta description.",
    ),
    ...(ogUrl ? [ogUrl] : []),
  ];
}

/**
 * `page.og_url`: og:url and the canonical URL must identify the same document.
 * Null when one of the two is missing.
 */
function ogUrlCheck($: Doc, pageUrl: string): Check | null {
  const canonical = linkHref($, "canonical", pageUrl);
  const rawOgUrl = meta($, "og:url");
  const ogUrl = rawOgUrl ? absolutize(rawOgUrl, documentBase($, pageUrl)) : null;
  if (!canonical || !ogUrl) return null;
  const same = sameDocument(canonical, ogUrl);
  const variant = same ? schemeDiff(ogUrl, canonical) : hostDiff(ogUrl, canonical);
  return check(
    "page.og_url",
    same && !variant ? 1 : 0.5,
    variant
      ? `${variant} Use the same URL in both.`
      : same
        ? "og:url and the canonical URL identify the same document."
        : `og:url (${cap(ogUrl, CAP_URL)}) and the canonical URL (${cap(canonical, CAP_URL)}) identify different documents.`,
    "Use the same URL in og:url and in the canonical link. Then link previews and search results point to one URL.",
  );
}

/** The maximum length of a host or a scheme in the page.og_url message. */
const MAX_HOST_SHOWN = 100;

/** A sentence when the two URLs differ only in the scheme (http and https), or null. */
function schemeDiff(ogUrl: string, canonical: string): string | null {
  const a = parse(ogUrl);
  const b = parse(canonical);
  if (!a || !b || a.protocol === b.protocol) return null;
  return `og:url uses ${a.protocol.replace(":", "")}, the canonical URL uses ${b.protocol.replace(":", "")}.`;
}

/** A sentence when the two URLs differ only in the `www.` prefix of the host, or null. */
function hostDiff(ogUrl: string, canonical: string): string | null {
  const a = parse(ogUrl);
  const b = parse(canonical);
  if (!a || !b || a.host === b.host || siteKey(a.host) !== siteKey(b.host)) return null;
  if (!sameDocument(`https://${b.host}${a.pathname}${a.search}`, `https://${b.host}${b.pathname}${b.search}`)) return null;
  return `og:url uses host ${cap(a.host, MAX_HOST_SHOWN)}, the canonical URL uses ${cap(b.host, MAX_HOST_SHOWN)}.`;
}

function parse(u: string): URL | null {
  try {
    return new URL(u);
  } catch {
    return null;
  }
}

function twitterChecks(twitterEffective: TwitterEffective): Check[] {
  return [
    check(
      "twitter.card",
      Boolean(twitterEffective.card),
      twitterEffective.card ? `twitter:card = ${twitterEffective.card}.` : "No twitter:card.",
      'Add `<meta name="twitter:card" content="summary_large_image">`. When twitter:title, twitter:description or twitter:image is absent, X uses the og:* value.',
    ),
  ];
}

function collect($: Doc, prefix: string): Record<string, string> {
  const out: Record<string, string> = {};
  $("meta").each((_, el) => {
    const key = ($(el).attr("property") ?? $(el).attr("name") ?? "").toLowerCase();
    const content = clean($(el).attr("content"));
    if (key.startsWith(prefix) && content && !(key in out)) out[key] = cap(content, CAP_META);
  });
  return out;
}

export async function checkMetaOg(url: string, ctx: FetchContext = {}): Promise<MetaOgReport> {
  const res = await fetchPage(url, ctx);
  const $ = loadHtml(res.body);
  const report = analyzeMetaOg($, res.finalUrl);
  const image = await ogImageFor($, res.finalUrl, ctx);
  if (!image) return report;
  const checks = [...report.checks, image.check];
  return { ...report, checks, findings: findingsFrom(checks), ogImage: image.facts };
}
