/**
 * The score model of `geo_score`. docs/TOOLS.md describes it for users.
 *
 * - SEO score: the weighted SEO checks.
 * - GEO score: the weighted content checks, multiplied by the access credit.
 * - Overall score: the mean of the two.
 */
import { ACCESS_GATES, UNSCORED, type CheckId } from "./checks.js";
import type { Patch } from "./patches/types.js";
import { IMPACT_WEIGHT, findingsFrom, type Category, type Check, type Impact } from "./types.js";

export type Grade = "A" | "B" | "C" | "D" | "F";

export interface Access {
  /** The lowest credit of the access checks: 1 = full access, 0 = blocked. */
  credit: number;
  /** The ids of the access checks that did not fully pass. */
  blockers: string[];
}

export function accessOf(checks: Check[]): Access {
  const gates = checks.filter((c) => ACCESS_GATES.has(c.id));
  const credit = gates.reduce((m, c) => Math.min(m, c.score), 1);
  return { credit, blockers: gates.filter((c) => c.score < 1).map((c) => c.id) };
}

/** The GEO checks that earn points: not an access gate, not unscored. */
export function scoredContentChecks(checks: Check[]): Check[] {
  return checks.filter((c) => c.category === "geo" && !ACCESS_GATES.has(c.id) && !UNSCORED.has(c.id));
}

export type Confidence = "low" | "normal";

/**
 * The confidence of the GEO sub-score. It is "low" when no medium-impact or high-impact content check
 * applies. The low-impact checks (depth, sections, structure) measure only the length and the layout
 * of the page. Without a check of facts, sources, freshness or markup properties, a high GEO score
 * says only that engines can get and read the page.
 */
export function geoConfidence(checks: Check[]): Confidence {
  return scoredContentChecks(checks).some((c) => c.impact !== "low") ? "normal" : "low";
}

/**
 * score = Σ(weight × credit) / Σ(weight) × 100, with weights high = 10, medium = 5, low = 2.
 * A check that does not apply to the page is not in the list, so it does not change the score.
 * With no check in the list, there is no score: the result is null ("n/a"), not 100.
 */
export function scoreChecks(checks: Check[]): number | null {
  const total = checks.reduce((s, c) => s + IMPACT_WEIGHT[c.impact], 0);
  if (total === 0) return null;
  const earned = checks.reduce((s, c) => s + IMPACT_WEIGHT[c.impact] * c.score, 0);
  return Math.round((earned / total) * 100);
}

/**
 * The minimum weight of the content checks for a full GEO score. One medium check (5) is enough.
 * With less weight, one low check would set the GEO score to 0 or 100 alone.
 */
export const MIN_GEO_WEIGHT = 5;
/** The neutral value that fills the missing weight below MIN_GEO_WEIGHT. */
const NEUTRAL_CREDIT = 0.5;

/**
 * The content part of the GEO score, 0–100. When the content checks weigh less than MIN_GEO_WEIGHT,
 * the missing weight counts as neutral (0.5). Thus a page with no content check gets 50, not 100, and a
 * page with only one low check gets 30–70.
 */
export function geoContentScore(content: Check[]): number {
  const total = content.reduce((s, c) => s + IMPACT_WEIGHT[c.impact], 0);
  const earned = content.reduce((s, c) => s + IMPACT_WEIGHT[c.impact] * c.score, 0);
  if (total >= MIN_GEO_WEIGHT) return Math.round((earned / total) * 100);
  return Math.round(((earned + NEUTRAL_CREDIT * (MIN_GEO_WEIGHT - total)) / MIN_GEO_WEIGHT) * 100);
}

/** GEO sub-score: the weighted content and structure checks, multiplied by the access credit. */
export function geoSubScore(checks: Check[], access: Access = accessOf(checks)): number {
  return Math.round(geoContentScore(scoredContentChecks(checks)) * access.credit);
}

/** SEO sub-score, or null ("n/a") when no scored SEO check applies to the page. */
export function seoSubScore(checks: Check[]): number | null {
  // An unscored check (perf.cwv) is in the seo category, but the score ignores it.
  return scoreChecks(checks.filter((c) => c.category === "seo" && !UNSCORED.has(c.id)));
}

/** Overall score: the mean of the GEO and SEO sub-scores. Without an SEO sub-score, the GEO sub-score alone. */
export function overallOf(checks: Check[]): number {
  const geo = geoSubScore(checks);
  const seo = seoSubScore(checks);
  return seo === null ? geo : Math.round((geo + seo) / 2);
}

/** A score for a text report: "72/100", or "n/a" when there is no score. */
export function scoreText(value: number | null): string {
  return value === null ? "n/a" : `${value}/100`;
}

export function grade(score: number): Grade {
  if (score >= 90) return "A";
  if (score >= 75) return "B";
  if (score >= 60) return "C";
  if (score >= 40) return "D";
  return "F";
}

/** A failed check with its rank. Same fields as a finding in the other tools. */
export interface Fix {
  rank: number;
  id: CheckId;
  category: Category;
  impact: Impact;
  score: number;
  message: string;
  fix: string;
  /** Points the overall score would gain if this check passed (together with `together`, if present). */
  gain: number;
  /** Other access checks that must pass too before `gain` is possible. Present only when not empty. */
  together?: string[];
  /** The ready-to-paste text that repairs the check, when the tool can make one (see src/patches). */
  patch?: Patch;
}

/**
 * A failed access check can be the cause of a failed content check. Client rendering makes the
 * server HTML thin, so `content.depth` fails too. A repair of the cause also repairs the symptom.
 */
const CAUSES: Readonly<Partial<Record<CheckId, readonly CheckId[]>>> = {
  "content.rendering": ["content.depth"],
};

/**
 * All failed checks, sorted by the points that each one recovers, so the list agrees with the score.
 * For equal points, access checks come first, because they are the cause. Then the impact order
 * of findingsFrom applies. Unscored checks come last, so the scored fixes have the first ranks.
 *
 * The worst access check sets the access credit. For this reason, an access check gets the points
 * that it adds after the repair of all access checks with a lower score.
 * Access checks with the same score must pass together, and `together` names them. The repair of
 * an access check also repairs the content checks that it causes (see CAUSES).
 */
export function rankFixes(checks: Check[]): Fix[] {
  const base = overallOf(checks);
  const repairedScore = (repaired: ReadonlySet<Check>) =>
    overallOf(checks.map((c) => (repaired.has(c) ? { ...c, score: 1 } : c)));
  const causedBy = (gate: Check) => checks.filter((c) => c.score < 1 && (CAUSES[gate.id]?.includes(c.id) ?? false));
  return findingsFrom(checks)
    .map((f) => {
      let gain: number;
      let same: Check[] = [];
      if (ACCESS_GATES.has(f.id)) {
        const failed = checks.filter((c) => c !== f && ACCESS_GATES.has(c.id) && c.score < 1);
        const lower = failed.filter((c) => c.score < f.score);
        same = failed.filter((c) => c.score === f.score);
        const before = new Set<Check>([...lower, ...lower.flatMap(causedBy)]);
        const after = new Set<Check>([...before, f, ...same, ...[f, ...same].flatMap(causedBy)]);
        gain = repairedScore(after) - (lower.length ? repairedScore(before) : base);
        same = [...same, ...[f, ...same].flatMap(causedBy)];
      } else {
        gain = repairedScore(new Set([f])) - base;
      }
      const fix: Fix = {
        rank: 0,
        id: f.id,
        category: f.category,
        impact: f.impact,
        score: f.score,
        message: f.message,
        fix: f.fix,
        gain,
      };
      if (same.length) fix.together = same.map((c) => c.id);
      return fix;
    })
    .sort(
      (a, b) =>
        Number(UNSCORED.has(a.id)) - Number(UNSCORED.has(b.id)) ||
        b.gain - a.gain ||
        Number(ACCESS_GATES.has(b.id)) - Number(ACCESS_GATES.has(a.id)),
    )
    .map((f, i) => ({ ...f, rank: i + 1 }));
}
