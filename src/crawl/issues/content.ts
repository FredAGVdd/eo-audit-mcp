import type { CrawlRecord } from "../types.js";
import { issue, sharedBy, urlsWhere, type Rule } from "./util.js";

const MIN_WORDS = 200;
/** Pages with fewer words give a fingerprint that is not reliable. */
const MIN_WORDS_FINGERPRINT = 50;
/** The maximum Hamming distance (in bits) of two near-duplicate fingerprints. */
export const MAX_DISTANCE = 3;
/** The maximum number of pages that the near-duplicate search reads. */
export const MAX_FINGERPRINTS = 10000;
/** The maximum number of comparisons for each page inside one bucket. */
const MAX_BUCKET_PEERS = 200;
const BANDS = 4;

const POPCOUNT = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

/** The number of different bits of two hex strings. Returns Infinity when the lengths differ. */
export function hammingHex(a: string, b: string): number {
  if (a.length !== b.length) return Infinity;
  let bits = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number.parseInt(a[i]!, 16) ^ Number.parseInt(b[i]!, 16);
    if (Number.isNaN(x)) return Infinity;
    bits += POPCOUNT[x]!;
  }
  return bits;
}

/**
 * The URLs of pages with a near-identical fingerprint. A distance of 3 bits or less means that at
 * least one of 4 equal parts of the two fingerprints is the same. Thus the search compares only the
 * pages that share a part.
 */
export function nearDuplicateUrls(pages: CrawlRecord[]): string[] {
  const items = pages.filter((r) => r.simhash && r.wordCount >= MIN_WORDS_FINGERPRINT).slice(0, MAX_FINGERPRINTS);
  const buckets = new Map<string, number[]>();
  items.forEach((r, i) => {
    const hash = r.simhash!;
    const size = Math.ceil(hash.length / BANDS);
    for (let b = 0; b < BANDS; b++) {
      const k = `${b}:${hash.length}:${hash.slice(b * size, (b + 1) * size)}`;
      const list = buckets.get(k);
      if (list) list.push(i);
      else buckets.set(k, [i]);
    }
  });
  const near = new Set<number>();
  for (const list of buckets.values()) {
    for (let x = 0; x < list.length; x++) {
      const a = items[list[x]!]!;
      for (let y = x + 1; y < Math.min(list.length, x + 1 + MAX_BUCKET_PEERS); y++) {
        const b = items[list[y]!]!;
        if (a.contentHash && a.contentHash === b.contentHash) continue; // An exact duplicate has its own issue.
        if (hammingHex(a.simhash!, b.simhash!) <= MAX_DISTANCE) {
          near.add(list[x]!);
          near.add(list[y]!);
        }
      }
    }
  }
  return [...near].sort((x, y) => x - y).map((i) => items[i]!.url);
}

export const contentRules: Rule = ({ indexable }) => [
  issue("content.low_word_count", "warning", "Low word count", `These pages have fewer than ${MIN_WORDS} words. Thin pages seldom answer a search well.`, "Add useful content, or merge the page with a related page.",
    urlsWhere(indexable, (r) => r.wordCount < MIN_WORDS)),
  issue("content.exact_duplicate", "error", "Exact duplicate content", "These pages have the same main text as another page.", "Keep one page. Redirect the others to it, or add a canonical link to it.",
    sharedBy(indexable, (r) => r.contentHash)),
  issue("content.near_duplicate", "warning", "Near-duplicate content", `These pages have a main text that is almost the same as another page (fingerprints that differ by ${MAX_DISTANCE} bits or less).`, "Make the text of each page unique, or merge the pages.",
    nearDuplicateUrls(indexable)),
];
