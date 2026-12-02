/**
 * The golden corpus: hand-written pages with the expected page type and some expected check results (test/golden/labels.json).
 * Each page goes through the page analysis, the meta and Open Graph analysis and the structured data analysis.
 * When a page does not agree with its labels, the test writes a confusion summary and a list of the check differences.
 *
 * To also run an external corpus, set GEO_GOLDEN_DIR to a directory with the same labels.json layout.
 * For example, use pages that `check --save-html` recorded from real sites.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { FetchResult } from "../src/http.js";
import { loadHtml } from "../src/html/parse.js";
import { analyzePage } from "../src/tools/check-page.js";
import { analyzeMetaOg } from "../src/tools/check-meta-og.js";
import { analyzeStructuredData } from "../src/tools/check-structured-data.js";
import type { Check } from "../src/types.js";

/** The expected result of one check: a full score, a score below 1, present with any score, or not present. */
type Expected = "pass" | "fail" | "applies" | "absent";

interface PageLabel {
  /** The HTML file, relative to the directory of labels.json. */
  file: string;
  /** The URL of the page. The URL rules of the classifier read it. */
  url: string;
  pageType: string;
  /** The expected results of some checks, by check id. */
  checks?: Record<string, Expected>;
  /** The content type of the response. Default: text/html; charset=utf-8. */
  contentType?: string;
  /** The X-Robots-Tag header of the response. */
  xRobotsTag?: string;
  /** The Link header of the response. */
  linkHeader?: string;
  /** Why the label is correct, in one sentence. The test does not read it. */
  note?: string;
  /** Set when the analysis does not agree with the label yet, because the change is not complete. The reason in one sentence. */
  pending?: string;
}

interface Labels {
  /** The reference time for the date checks (ISO 8601). Default: 2026-11-01T12:00:00Z. */
  now?: string;
  pages: PageLabel[];
}

interface Outcome {
  corpus: string;
  file: string;
  expectedType: string;
  actualType: string;
  /** The checks that do not agree with the labels, for example `content.depth: expected absent, got 0.4`. */
  checkDiffs: string[];
  pending: boolean;
}

const DEFAULT_NOW = "2026-11-01T12:00:00Z";
const outcomes: Outcome[] = [];

function loadLabels(dir: string): Labels {
  const labels = JSON.parse(readFileSync(join(dir, "labels.json"), "utf8")) as Labels;
  if (!Array.isArray(labels.pages)) throw new Error(`${join(dir, "labels.json")} has no "pages" array.`);
  return labels;
}

/** Analyze one page with the analyzers of a page audit that do not use the network. */
function analyze(dir: string, label: PageLabel, now: number): { pageType: string; checks: Check[] } {
  const body = readFileSync(resolve(dir, label.file), "utf8");
  const res: FetchResult = {
    url: label.url,
    finalUrl: label.url,
    status: 200,
    contentType: label.contentType ?? "text/html; charset=utf-8",
    xRobotsTag: label.xRobotsTag ?? null,
    linkHeader: label.linkHeader ?? null,
    cfMitigated: null,
    body,
  };
  const $ = loadHtml(body);
  const page = analyzePage(res, $, now);
  const metaOg = analyzeMetaOg($, label.url);
  const schema = analyzeStructuredData($, label.url, now, page.pageType);
  return { pageType: page.pageType, checks: [...page.checks, ...metaOg.checks, ...schema.checks] };
}

function compareChecks(checks: Check[], expected: Record<string, Expected>): string[] {
  const diffs: string[] = [];
  for (const [id, want] of Object.entries(expected)) {
    const found = checks.filter((c) => c.id === id);
    const score = found.length ? Math.min(...found.map((c) => c.score)) : null;
    const got = score === null ? "absent" : String(Math.round(score * 100) / 100);
    const ok =
      want === "absent" ? score === null
      : want === "applies" ? score !== null
      : want === "pass" ? score === 1
      : score !== null && score < 1;
    if (!ok) diffs.push(`${id}: expected ${want}, got ${got}`);
  }
  return diffs;
}

/** A table with one row for each expected page type and one column for each type that the classifier gave. */
function confusionSummary(list: Outcome[]): string {
  const expected = [...new Set(list.map((o) => o.expectedType))].sort();
  const actual = [...new Set(list.map((o) => o.actualType))].sort();
  const width = Math.max(10, ...expected.map((t) => t.length), ...actual.map((t) => t.length)) + 2;
  const pad = (s: string) => s.padEnd(width);
  const lines = ["Page types (rows: label, columns: classifier):", pad("") + actual.map(pad).join("")];
  for (const e of expected) {
    const cells = actual.map((a) => {
      const n = list.filter((o) => o.expectedType === e && o.actualType === a).length;
      return pad(n ? String(n) : ".");
    });
    lines.push(pad(e) + cells.join(""));
  }
  const wrong = list.filter((o) => o.expectedType !== o.actualType || o.checkDiffs.length);
  if (wrong.length) {
    lines.push("", "Differences:");
    for (const o of wrong) {
      const type = o.expectedType === o.actualType ? "" : ` type: expected ${o.expectedType}, got ${o.actualType}.`;
      const tag = o.pending ? " (pending)" : "";
      lines.push(`- [${o.corpus}] ${o.file}${tag}:${type}${o.checkDiffs.map((d) => ` ${d}.`).join("")}`);
    }
  }
  return lines.join("\n");
}

function outcomeOf(name: string, dir: string, label: PageLabel, now: number): Outcome {
  const { pageType, checks } = analyze(dir, label, now);
  const checkDiffs = compareChecks(checks, label.checks ?? {});
  return { corpus: name, file: label.file, expectedType: label.pageType, actualType: pageType, checkDiffs, pending: Boolean(label.pending) };
}

const differs = (o: Outcome) => o.expectedType !== o.actualType || o.checkDiffs.length > 0;

/**
 * One test for each page, and one test for the full corpus. A page with a `pending` label must fail (it.fails),
 * so that the label shows when the change is complete. The corpus test fails with the confusion summary
 * when a page without a `pending` label does not agree with its labels.
 */
function runCorpus(name: string, dir: string): void {
  const labels = loadLabels(dir);
  const now = Date.parse(labels.now ?? DEFAULT_NOW);
  for (const label of labels.pages) {
    const test = label.pending ? it.fails : it;
    test(`gives the labelled page type and check results for ${label.file}`, () => {
      const o = outcomeOf(name, dir, label, now);
      expect({ pageType: o.actualType, checkDiffs: o.checkDiffs }).toEqual({ pageType: label.pageType, checkDiffs: [] });
    });
  }
  it(`agrees with the labels of all ${labels.pages.length} pages of the ${name} corpus`, () => {
    const all = labels.pages.map((label) => outcomeOf(name, dir, label, now));
    outcomes.push(...all);
    const failed = all.filter((o) => differs(o) && !o.pending);
    if (failed.length) expect.fail(`${failed.length} page(s) do not agree with labels.json.\n\n${confusionSummary(all)}`);
  });
}

afterAll(() => {
  // The console output shows only when the reporter shows it. The corpus test also puts the summary in its failure message.
  if (outcomes.some(differs)) console.log(confusionSummary(outcomes));
});

const GOLDEN_DIR = dirname(fileURLToPath(new URL("./golden/labels.json", import.meta.url)));

describe("golden corpus", () => {
  runCorpus("golden", GOLDEN_DIR);
});

const externalDir = process.env["GEO_GOLDEN_DIR"];

describe.skipIf(!externalDir)("external golden corpus (GEO_GOLDEN_DIR)", () => {
  if (!externalDir) return;
  if (!existsSync(join(externalDir, "labels.json"))) {
    it("finds labels.json in GEO_GOLDEN_DIR", () => {
      expect.fail(`${join(externalDir, "labels.json")} does not exist.`);
    });
    return;
  }
  runCorpus("external", resolve(externalDir));
});
