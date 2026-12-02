/**
 * The duplicate metadata of a site audit. The function compares the title, the meta description, the
 * Open Graph values and the canonical URL of the audited pages. It finds pages with the same value.
 */
import { sameDocument } from "../url.js";
import { pageKey } from "./links.js";

/** The maximum length of a metadata value that the audit keeps for each page. */
export const MAX_META_LENGTH = 300;
/** The maximum length of a URL value (og:image, canonical). It is longer than MAX_META_LENGTH. */
export const MAX_URL_KEY_LENGTH = 2048;
/** The maximum number of groups in the report. */
export const MAX_DUPLICATE_GROUPS = 20;
/** The maximum number of example pages for each group. */
export const MAX_GROUP_PAGES = 10;
/** The minimum number of pages with a canonical URL to the home page that makes a problem. */
export const HOME_CANONICAL_MIN = 3;

export type DuplicateField = "title" | "description" | "ogTitle" | "ogDescription" | "ogImage" | "canonical";

const FIELDS: readonly DuplicateField[] = ["title", "description", "ogTitle", "ogDescription", "ogImage", "canonical"];

/** The metadata of one page with a full report. URL values are absolute. The audit caps each value at MAX_META_LENGTH. */
export type MetaPage = { url: string; finalUrl: string } & Record<DuplicateField, string | null>;

export interface DuplicateGroup {
  field: DuplicateField;
  /** The value as written on the first page of the group. */
  value: string;
  /** The number of pages with this value. */
  count: number;
  /** Example pages, at most MAX_GROUP_PAGES. */
  pages: string[];
  /**
   * "warning": a probable problem. "info": often intended, for example one og:image for all pages or a
   * canonical cluster (pages that declare the same other page as canonical).
   */
  level: "warning" | "info";
}

export interface DuplicatesSummary {
  /** The pages with a full report that the function compared. */
  pagesCompared: number;
  /** The number of compared pages without a value, for each field. */
  missing: Record<DuplicateField, number>;
  /** One or two sentences about the result. */
  text: string;
}

/** A value with collapsed spaces, capped at MAX_META_LENGTH. `null` for an empty value. */
export function compactMeta(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const v = value.replace(/\s+/g, " ").trim();
  return v ? v.slice(0, MAX_META_LENGTH) : null;
}

/** The absolute URL of a value against the page URL, capped at MAX_META_LENGTH. `null` when it does not parse. */
export function absoluteMeta(value: string | null | undefined, pageUrl: string): string | null {
  const v = compactMeta(value);
  if (!v) return null;
  try {
    // Keep the full URL for the comparison: two long signed URLs can differ only at the end.
    return new URL(value!.trim(), pageUrl).href.slice(0, MAX_URL_KEY_LENGTH);
  } catch {
    return null;
  }
}

/** The comparison key of a value: text in lower case with collapsed spaces; a URL without the fragment. */
function valueKey(field: DuplicateField, value: string): string {
  if (field === "ogImage") return value.replace(/#.*$/, "");
  if (field === "canonical") return pageKey(value) ?? value;
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

/** The home page of an origin, as a key of `pageKey`. */
function homeKey(url: string): string | null {
  try {
    return pageKey(new URL(url).origin + "/");
  } catch {
    return null;
  }
}

/**
 * Find the groups of two or more pages with the same value. A page with a canonical URL to itself is not in a
 * canonical group. The function sorts warnings before info groups, then by the number of pages.
 */
export function findDuplicates(pages: readonly MetaPage[]): { duplicates: DuplicateGroup[]; summary: DuplicatesSummary } {
  const missing = Object.fromEntries(FIELDS.map((f) => [f, 0])) as Record<DuplicateField, number>;
  const groups: DuplicateGroup[] = [];
  for (const field of FIELDS) {
    const byKey = new Map<string, { value: string; pages: string[] }>();
    for (const p of pages) {
      const value = p[field];
      if (!value) {
        missing[field]++;
        continue;
      }
      if (field === "canonical" && (sameDocument(value, p.url) || sameDocument(value, p.finalUrl))) continue;
      const key = valueKey(field, value);
      const g = byKey.get(key);
      if (g) g.pages.push(p.url);
      else byKey.set(key, { value, pages: [p.url] });
    }
    for (const g of byKey.values()) {
      if (g.pages.length < 2) continue;
      groups.push({ field, value: g.value, count: g.pages.length, pages: g.pages.slice(0, MAX_GROUP_PAGES), level: levelOf(field, g) });
    }
  }
  groups.sort((a, b) => rank(a) - rank(b) || b.count - a.count || FIELDS.indexOf(a.field) - FIELDS.indexOf(b.field));
  const duplicates = groups.slice(0, MAX_DUPLICATE_GROUPS);
  return { duplicates, summary: { pagesCompared: pages.length, missing, text: summaryText(pages.length, groups, missing) } };
}

function levelOf(field: DuplicateField, g: { value: string; pages: string[] }): DuplicateGroup["level"] {
  if (field === "ogImage") return "info";
  if (field === "canonical") {
    const home = homeKey(g.value);
    return home !== null && pageKey(g.value) === home && g.pages.length >= HOME_CANONICAL_MIN ? "warning" : "info";
  }
  return "warning";
}

function rank(g: DuplicateGroup): number {
  return g.level === "warning" ? 0 : 1;
}

const LABEL: Record<DuplicateField, string> = {
  title: "title",
  description: "meta description",
  ogTitle: "og:title",
  ogDescription: "og:description",
  ogImage: "og:image",
  canonical: "canonical URL",
};

/** The plain-language name of a field. */
export function fieldLabel(field: DuplicateField): string {
  return LABEL[field];
}

function summaryText(compared: number, groups: readonly DuplicateGroup[], missing: Record<DuplicateField, number>): string {
  if (compared < 2) return "The audit compared fewer than two pages, so it did not look for duplicate metadata.";
  const warnings = groups.filter((g) => g.level === "warning");
  const found = warnings.length
    ? `The audit found ${warnings.length} ${warnings.length === 1 ? "group" : "groups"} of pages with the same ${unique(warnings.map((g) => LABEL[g.field])).join(", ")}.`
    : "The audit found no duplicate titles, descriptions or Open Graph texts.";
  const gaps = FIELDS.filter((f) => f !== "canonical" && missing[f] > 0).map((f) => `${LABEL[f]} ${missing[f]}`);
  const miss = gaps.length ? ` Pages without a value: ${gaps.join(", ")} (of ${compared}).` : "";
  return found + miss;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
