/**
 * The shared vocabulary for all checkers.
 *
 * Each checker returns all its `Check`s, both pass *and* fail, so `geo_score` scores
 * the same rules that the individual tools report.
 * A `Finding` is a check that did not fully pass.
 */
import { specOf, type CheckId } from "./checks.js";

export type Impact = "high" | "medium" | "low";

/** `seo` = classic search hygiene, `geo` = AI answer-engine readiness. */
export type Category = "seo" | "geo";

/** The score weight for each impact level. The weights are simple on purpose. docs/TOOLS.md documents them. */
export const IMPACT_WEIGHT: Record<Impact, number> = {
  high: 10,
  medium: 5,
  low: 2,
};

export interface Check {
  /** A stable machine id from the registry in checks.ts, for example `meta.title.length`. */
  id: CheckId;
  category: Category;
  impact: Impact;
  /** 1 = pass, 0 = fail, values in between = partial credit. */
  score: number;
  /** What the checker found, in one sentence. */
  message: string;
  /** What to do about the problem. This field is present when `score < 1`. */
  fix?: string;
}

export type Finding = Required<Pick<Check, "fix">> & Check;

export function findingsFrom(checks: Check[]): Finding[] {
  return checks
    .filter((c): c is Finding => c.score < 1 && typeof c.fix === "string")
    .sort(byPriority);
}

const IMPACT_RANK: Record<Impact, number> = { high: 0, medium: 1, low: 2 };

/** High impact first; within an impact level, the worst score first. */
export function byPriority(a: Check, b: Check): number {
  return IMPACT_RANK[a.impact] - IMPACT_RANK[b.impact] || a.score - b.score;
}

/**
 * A small helper that lets a checker declare each check in one call.
 * The category and the impact come from the registry in checks.ts.
 *
 * A check that can fail must have a fix. The fix list (findingsFrom) uses only failed checks with a
 * fix, so a failed check without a fix is not in the list. The overloads make that a type error.
 * Only a check that always passes (`true` or `1`) can omit the fix.
 */
export function check(id: CheckId, passed: true | 1, message: string): Check;
export function check(id: CheckId, passed: boolean | number, message: string, fix: string): Check;
export function check(id: CheckId, passed: boolean | number, message: string, fix?: string): Check {
  const { category, impact } = specOf(id);
  const score = typeof passed === "number" ? clamp01(passed) : passed ? 1 : 0;
  return score < 1 && fix ? { id, category, impact, score, message, fix } : { id, category, impact, score, message };
}

function clamp01(n: number): number {
  return Math.round(Math.min(1, Math.max(0, n)) * 100) / 100;
}
