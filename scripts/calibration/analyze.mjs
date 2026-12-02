#!/usr/bin/env node
// Calibration, step 3: does a higher score go with a higher chance to be cited?
//
//   node scripts/calibration/analyze.mjs <answers-dir> <audits.json> [<report.md>]
//
// The unit is one (question, retrieved page) pair. A pair is positive when the answer cites the page.
// The script reports:
// - AUC of the overall, GEO and SEO scores: the probability that a cited page scores higher than a
//   page that was retrieved but not cited (0.5 = no signal). Also within each question, which takes
//   out the differences between questions.
// - The AUC of the search rank alone, as a baseline, and a logistic regression with score and rank.
// - For each check: the citation rate when the check passes and when it fails, and the lift.
// Pages without a score (blocked, errors) are counted separately: a page that the tool cannot get,
// an engine can often not get either.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [answersDir, auditsFile, reportFile] = process.argv.slice(2);
if (!answersDir || !auditsFile) {
  console.error("Usage: node scripts/calibration/analyze.mjs <answers-dir> <audits.json> [<report.md>]");
  process.exit(2);
}
const audits = JSON.parse(readFileSync(auditsFile, "utf8"));
const norm = (u) => u.replace(/#.*$/, "").replace(/\/$/, "");

const pairs = []; // { qid, url, cited, rank, audit }
for (const f of readdirSync(answersDir).filter((f) => f.endsWith(".json"))) {
  const a = JSON.parse(readFileSync(join(answersDir, f), "utf8"));
  const cited = new Set(a.cited.map(norm));
  const seen = new Set();
  for (const r of a.retrieved) {
    const key = norm(r.url);
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push({ qid: a.id, url: r.url, cited: cited.has(key), rank: r.rank, audit: audits[r.url] });
  }
}

/** AUC by the Mann-Whitney U statistic. Ties count half. */
function auc(pos, neg) {
  if (!pos.length || !neg.length) return null;
  let wins = 0;
  for (const p of pos) for (const n of neg) wins += p > n ? 1 : p === n ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}

/** The mean AUC over the questions that have both cited and other pages, weighted by the pair count. */
function aucWithin(get) {
  const byQ = new Map();
  for (const p of pairs) {
    const v = get(p);
    if (v === null || v === undefined) continue;
    if (!byQ.has(p.qid)) byQ.set(p.qid, { pos: [], neg: [] });
    byQ.get(p.qid)[p.cited ? "pos" : "neg"].push(v);
  }
  let sum = 0;
  let weight = 0;
  for (const { pos, neg } of byQ.values()) {
    const a = auc(pos, neg);
    if (a === null) continue;
    const w = pos.length * neg.length;
    sum += a * w;
    weight += w;
  }
  return weight ? sum / weight : null;
}

const scored = pairs.filter((p) => p.audit && p.audit.score !== null);
const unscored = pairs.filter((p) => !p.audit || p.audit.score === null);
const rate = (xs) => (xs.length ? xs.filter((p) => p.cited).length / xs.length : null);
const metric = (name, get) => {
  const pos = scored.filter((p) => p.cited).map(get).filter((v) => v !== null && v !== undefined);
  const neg = scored.filter((p) => !p.cited).map(get).filter((v) => v !== null && v !== undefined);
  return { name, auc: auc(pos, neg), within: aucWithin((p) => (p.audit && p.audit.score !== null ? get(p) : null)) };
};

const metrics = [
  metric("Overall score", (p) => p.audit.score),
  metric("GEO score", (p) => p.audit.geo),
  metric("SEO score", (p) => p.audit.seo),
  // A better rank is a smaller number, so the negative rank is the signal.
  metric("Search rank (baseline)", (p) => -p.rank),
];

/** Logistic regression with gradient descent on standardized features. Returns the coefficients. */
function logistic(rows, features) {
  const X = rows.map((r) => features.map((f) => f(r)));
  const mean = features.map((_, j) => X.reduce((s, x) => s + x[j], 0) / X.length);
  const sd = features.map((_, j) => Math.sqrt(X.reduce((s, x) => s + (x[j] - mean[j]) ** 2, 0) / X.length) || 1);
  const Z = X.map((x) => x.map((v, j) => (v - mean[j]) / sd[j]));
  const y = rows.map((r) => (r.cited ? 1 : 0));
  const w = new Array(features.length + 1).fill(0);
  for (let it = 0; it < 3000; it++) {
    const g = new Array(w.length).fill(0);
    Z.forEach((z, i) => {
      const p = 1 / (1 + Math.exp(-(w[0] + z.reduce((s, v, j) => s + v * w[j + 1], 0))));
      g[0] += p - y[i];
      z.forEach((v, j) => (g[j + 1] += (p - y[i]) * v));
    });
    for (let j = 0; j < w.length; j++) w[j] -= (0.5 * g[j]) / Z.length;
  }
  return w;
}
const coef = scored.length > 20 ? logistic(scored, [(p) => p.audit.score, (p) => -p.rank]) : null;

// Per check: citation rate when the check passes (credit 1) and when it fails (credit < 1).
const checkIds = [...new Set(scored.flatMap((p) => Object.keys(p.audit.checks ?? {})))].sort();
const checkRows = checkIds
  .map((id) => {
    const pass = scored.filter((p) => p.audit.checks?.[id] === 1);
    const fail = scored.filter((p) => p.audit.checks?.[id] !== undefined && p.audit.checks[id] < 1);
    const rp = rate(pass);
    const rf = rate(fail);
    return { id, pass: pass.length, fail: fail.length, rp, rf, lift: rp !== null && rf ? rp / rf : null };
  })
  .filter((r) => r.pass >= 10 && r.fail >= 10)
  .sort((a, b) => (b.lift ?? 0) - (a.lift ?? 0));

const pctS = (v) => (v === null ? "-" : `${(v * 100).toFixed(1)}%`);
const f2 = (v) => (v === null ? "-" : v.toFixed(2));
const lines = [
  "# Calibration results",
  "",
  `Questions: ${new Set(pairs.map((p) => p.qid)).size}. Pairs (question, retrieved page): ${pairs.length}. Cited pairs: ${pairs.filter((p) => p.cited).length} (${pctS(rate(pairs))}).`,
  `Pairs with a score: ${scored.length}. Pairs without a score (blocked, errors, not HTML): ${unscored.length}, cited rate ${pctS(rate(unscored))}.`,
  "",
  "## Does the score separate cited from not-cited pages?",
  "",
  "AUC: 0.5 = no signal, 1.0 = perfect. \"Within questions\" compares only pages of the same question.",
  "",
  "| Signal | AUC (all pairs) | AUC (within questions) |",
  "|---|---|---|",
  ...metrics.map((m) => `| ${m.name} | ${f2(m.auc)} | ${f2(m.within)} |`),
  "",
  coef
    ? `Logistic regression on standardized features (cited ~ score + rank): intercept ${f2(coef[0])}, score ${f2(coef[1])}, rank ${f2(coef[2])}. A positive score coefficient means a higher score goes with more citations at the same rank.`
    : "Too few pairs for the regression.",
  "",
  "## Checks",
  "",
  "Citation rate of the pairs where the check passes and where it fails (checks with 10 or more pairs on each side). Lift = pass rate / fail rate.",
  "",
  "| Check | Pass pairs | Fail pairs | Cited when pass | Cited when fail | Lift |",
  "|---|---|---|---|---|---|",
  ...checkRows.map((r) => `| ${r.id} | ${r.pass} | ${r.fail} | ${pctS(r.rp)} | ${pctS(r.rf)} | ${f2(r.lift)} |`),
  "",
  "Caveats: one engine (Claude with Anthropic web search), one topic area, about 50 questions. Correlation, not cause: a lift can come from the kind of site that passes a check (for example official or large sites), not from the check itself.",
];
const report = lines.join("\n");
if (reportFile) writeFileSync(reportFile, report);
console.log(report);
