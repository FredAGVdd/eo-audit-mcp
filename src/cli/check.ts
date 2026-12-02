/**
 * The `check` subcommand: audit one or more URLs from the command line and give an exit code
 * for CI. The MCP server does not use this module.
 */
import { appendFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { AuditError, type AuditErrorCode, type FetchContext } from "../http.js";
import { geoScore, renderMarkdown, type GeoScoreReport } from "../tools/geo-score.js";
import { buildPageModel, buildSiteModel, compactPageReport } from "../report/build.js";
import type { ReportModel } from "../report/model.js";
import { writeHtmlReport } from "../report/write.js";
import { loadCruxConfig } from "../perf/config.js";
import { geoScoreSite, renderSiteMarkdown, type GeoScoreSiteReport, type SitePage } from "../tools/geo-score-site.js";
import { LARGE_CRAWL_PAGES, UrlPatternError, type UrlRules } from "../crawl/url-rules.js";
import { confirmLargeRun, positiveWholeNumber, RULE_OPTIONS, RULE_USAGE, rulesFromOptions, type ConfirmDeps } from "./large-run.js";

/** The deny and priority options as the user gave them. */
export type RuleValues = Parameters<typeof rulesFromOptions>[0];
import { VERSION } from "../version.js";
import { startRecording } from "../replay/record.js";
import { ReplayLoadError, startReplay } from "../replay/replay.js";

export const CHECK_USAGE = `eo-audit-mcp check v${VERSION}

Usage:
  eo-audit-mcp check <url> [<url> ...] [options]

Audits each URL in sequence with the geo_score tool. Writes the reports to stdout and
one result line for each URL to stderr.

With --crawl, audits up to <n> pages of the site of each URL with the geo_score_site tool.
The thresholds apply to each page. The result lines and the summary table show each page.

Options:
  --crawl <n>                   Audit up to <n> pages of each site, the start URL included.
                                The pages come from the sitemap, or from the links of the start page.
                                There is no maximum. Above ${LARGE_CRAWL_PAGES}, the command asks for a
                                confirmation (see --yes).
  -y, --yes                     Do not ask for a confirmation. Without a terminal, a --crawl value
                                above ${LARGE_CRAWL_PAGES} needs --yes.
  With --crawl only:
${RULE_USAGE}
  --firewall-controls           Also send two control requests (a browser and a made-up bot name)
                                and assess each firewall block of an AI crawler.
  --what-if                     Also give the score that each page would get with the suggested
                                patches pasted in. The tool changes nothing on the site; it scores a
                                copy in memory. The TODO values of the patches are stand-ins.
  --html <dir>                  Write an interactive HTML report for each URL (with --crawl: for each
                                site) into <dir>. Open it in a browser, or send it to your team.
  --save-html <dir>             Record each response of the audit into <dir> (index.json, meta.json
                                and one body file for each response). Use it later with --from-html.
  --from-html <dir>             Replay the responses that --save-html recorded in <dir>. The audit does
                                not use the network: a request without a recorded response gets a
                                network error. The date checks use the current date, not the recorded date.
  --min-geo <0-100>             Minimum GEO sub-score.
  --min-seo <0-100>             Minimum SEO sub-score.
  --min-score <0-100>           Minimum overall score.
  --allow-partial               Let a partial report (no score, for example HTTP 404) pass.
                                Default: a partial report fails.
  --json                        Write a JSON array of the reports to stdout, not Markdown.
  --summary <file>              Append a Markdown summary table and the full reports to the file.
                                In GitHub Actions, give "$GITHUB_STEP_SUMMARY".
  --block-private-networks      Do not let audits reach private, loopback and link-local addresses.
  --allow-private-networks      Let audits reach private, loopback and link-local addresses (default).
  -h, --help                    Show this help.

Exit codes:
  0                             All URLs passed.
  1                             One or more URLs (or pages) are below a minimum, or have a partial report.
                                With --crawl, also a page that the audit could not do (for example
                                a timeout, a redirect to another host or the time limit).
  2                             Incorrect options, no confirmation for a large run, an incorrect URL, the summary file is not
                                writable, or the --save-html or --from-html directory is not usable. Without --crawl, also a network error. With --crawl,
                                only the start page of a site that the audit could not get.
`;

/** An incorrect option or value. The CLI shows the message and the help, and exits with code 2. */
export class CheckUsageError extends Error {
  override name = "CheckUsageError";
}

export interface Thresholds {
  minGeo?: number;
  minSeo?: number;
  minScore?: number;
}

export interface CheckOptions extends Thresholds {
  urls: string[];
  json: boolean;
  allowPartial: boolean;
  blockPrivateNetworks: boolean;
  summaryFile?: string;
  /** Audit up to this many pages of each site (the site audit). Not set: audit each URL as one page. */
  crawl?: number;
  /** True: do not ask for a confirmation when `crawl` is more than LARGE_CRAWL_PAGES. */
  yes?: boolean;
  /** The deny and priority options of the site audit, as the user gave them. `runCheck` reads the files. */
  rules?: RuleValues;
  /** Send the control requests of the firewall probe (a browser and a made-up bot name). */
  firewallControls?: boolean;
  /** Write an interactive HTML report for each URL (or each site) into this directory. */
  htmlDir?: string;
  /** Also give the projected score with the patches pasted into a copy of each page (nothing on the site changes). */
  whatIf?: boolean;
  /** Record each response of the audit into this directory (see src/replay/format.ts). */
  saveHtmlDir?: string;
  /** Replay the recorded responses of this directory. The audit does not use the network. */
  fromHtmlDir?: string;
  /** The time of the audit in ms. A replay sets it to the time of the recording, so that the freshness checks agree. */
  now?: number;
}

export type ParsedCheckArgs = { help: true } | { help: false; options: CheckOptions };

/** Parse a threshold value. It must be a number from 0 to 100. */
export function parseThreshold(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const text = raw.trim();
  const value = Number(text);
  // Only plain decimal numbers: Number() also accepts "0x10" and "1e1".
  if (!/^\d{1,3}(\.\d{1,6})?$/.test(text) || value > 100) {
    throw new CheckUsageError(`The value of --${name} must be a number from 0 to 100: ${raw}`);
  }
  return value;
}

/** Parse the value of --crawl. It must be a whole number of 1 or more. There is no maximum. */
export function parseCrawl(raw: string): number {
  const value = positiveWholeNumber("crawl", raw);
  if (typeof value === "string") throw new CheckUsageError(value);
  return value as number;
}

/** Parse the arguments after `check`. Throws CheckUsageError for an incorrect argument. */
export function parseCheckArgs(argv: string[]): ParsedCheckArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        "min-geo": { type: "string" },
        "min-seo": { type: "string" },
        "min-score": { type: "string" },
        "allow-partial": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        summary: { type: "string" },
        crawl: { type: "string" },
        yes: { type: "boolean", short: "y", default: false },
        ...RULE_OPTIONS,
        "firewall-controls": { type: "boolean", default: false },
        html: { type: "string" },
        "what-if": { type: "boolean", default: false },
        "save-html": { type: "string" },
        "from-html": { type: "string" },
        "allow-private-networks": { type: "boolean", default: false },
        "block-private-networks": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (err) {
    throw new CheckUsageError(err instanceof Error ? err.message : String(err));
  }
  const { values, positionals } = parsed;
  if (values.help) return { help: true };
  if (values["allow-private-networks"] && values["block-private-networks"]) {
    throw new CheckUsageError("Use --allow-private-networks or --block-private-networks, not the two together.");
  }
  if (values.summary !== undefined && values.summary.trim() === "") {
    throw new CheckUsageError("The value of --summary must be a file name.");
  }
  const urls = positionals.map((u) => u.trim()).filter((u) => u !== "");
  if (urls.length === 0) throw new CheckUsageError("Give one or more URLs to audit.");

  const options: CheckOptions = {
    urls,
    json: values.json,
    allowPartial: values["allow-partial"],
    blockPrivateNetworks: values["block-private-networks"],
  };
  const minGeo = parseThreshold("min-geo", values["min-geo"]);
  const minSeo = parseThreshold("min-seo", values["min-seo"]);
  const minScore = parseThreshold("min-score", values["min-score"]);
  if (minGeo !== undefined) options.minGeo = minGeo;
  if (minSeo !== undefined) options.minSeo = minSeo;
  if (minScore !== undefined) options.minScore = minScore;
  if (values.summary !== undefined) options.summaryFile = values.summary;
  if (values.crawl !== undefined) options.crawl = parseCrawl(values.crawl);
  if (values.yes) options.yes = true;
  const ruleValues: RuleValues = { deny: values.deny, priority: values.priority, "deny-file": values["deny-file"], "priority-file": values["priority-file"] };
  if (Object.values(ruleValues).some((v) => v !== undefined && v.length > 0)) {
    if (options.crawl === undefined) throw new CheckUsageError("--deny, --priority, --deny-file and --priority-file work only with --crawl.");
    options.rules = ruleValues;
  }
  if (values["what-if"]) options.whatIf = true;
  if (values.html !== undefined) {
    if (values.html.trim() === "") throw new CheckUsageError("The value of --html must be a directory.");
    options.htmlDir = values.html;
  }
  if (values["save-html"] !== undefined && values["from-html"] !== undefined) {
    throw new CheckUsageError("Use --save-html or --from-html, not the two together.");
  }
  if (values["save-html"] !== undefined) {
    if (values["save-html"].trim() === "") throw new CheckUsageError("The value of --save-html must be a directory.");
    options.saveHtmlDir = values["save-html"];
  }
  if (values["from-html"] !== undefined) {
    if (values["from-html"].trim() === "") throw new CheckUsageError("The value of --from-html must be a directory.");
    options.fromHtmlDir = values["from-html"];
  }
  if (values["firewall-controls"]) {
    if (options.crawl !== undefined) {
      throw new CheckUsageError("--firewall-controls works only without --crawl. Give the start URL without --crawl to probe it with the control requests.");
    }
    options.firewallControls = true;
  }
  return { help: false, options };
}

export type ScoredFields = Pick<GeoScoreReport, "score" | "breakdown" | "pageError">;

/** The fields of a report that the result line and the summary table show. */
export type PageScores = ScoredFields &
  Pick<GeoScoreReport, "grade" | "geoConfidence"> & { whatIf?: { score: number | null; grade: GeoScoreReport["grade"] } };

export interface Verdict {
  status: "PASS" | "FAIL";
  /** Why the URL failed. Empty when it passed. */
  reasons: string[];
}

/**
 * Compare a report with the thresholds. A partial report has no score: it fails, unless
 * `allowPartial` is true. With `allowPartial`, the thresholds do not apply to a partial report.
 */
export function evaluate(report: ScoredFields, t: Thresholds, allowPartial = false): Verdict {
  if (report.score === null || report.breakdown === null) {
    if (allowPartial) return { status: "PASS", reasons: [] };
    const code = report.pageError ? partialCode(report.pageError) : "no score";
    return { status: "FAIL", reasons: [`partial report (${code})`] };
  }
  const reasons: string[] = [];
  // An SEO sub-score of null ("n/a") has no SEO check to fail, so --min-seo does not apply to it.
  const below = (label: string, value: number | null, min: number | undefined) => {
    if (min !== undefined && value !== null && value < min) reasons.push(`${label} ${value} is below ${min}`);
  };
  below("GEO", report.breakdown.geo, t.minGeo);
  below("SEO", report.breakdown.seo, t.minSeo);
  below("Overall", report.score, t.minScore);
  return { status: reasons.length ? "FAIL" : "PASS", reasons };
}

function partialCode(e: { code: string; status?: number }): string {
  return e.status !== undefined ? `${e.code} ${e.status}` : e.code;
}

/** The result for one URL: a report with a verdict, or an error that stopped the audit. */
export type UrlOutcome =
  | { url: string; report: GeoScoreReport; verdict: Verdict }
  | { url: string; error: { code: string; message: string } };

/** The result for one page: the scores with a verdict, or an error that stopped the audit of the page. */
export type PageOutcome =
  | { url: string; report: PageScores; verdict: Verdict }
  | { url: string; error: { code: string; message: string } }
  /** A page of a site audit that the audit could not do (for example a timeout or the time limit). It fails. */
  | { url: string; notAudited: { code: string; message: string } };

/** One `<details>` block of the summary file. */
export interface DetailBlock {
  status: string;
  title: string;
  markdown: string;
}

function withMin(value: number | null, min: number | undefined): string {
  if (value === null) return "n/a";
  return min === undefined ? String(value) : `${value} (min ${min})`;
}

/** One line for the CI log, for example `PASS https://example.com/ GEO 72 (min 50) SEO 80 Overall 76`. */
export function summaryLine(o: PageOutcome, t: Thresholds): string {
  if ("error" in o) return `ERROR ${o.url} ${o.error.code}: ${o.error.message}`;
  if ("notAudited" in o) return `FAIL ${o.url} not audited (${o.notAudited.code}: ${o.notAudited.message})`;
  const { report: r, verdict: v } = o;
  const scores =
    r.score === null || r.breakdown === null
      ? `not scored (partial report${r.pageError ? `: ${partialCode(r.pageError)}` : ""})`
      : `GEO ${withMin(r.breakdown.geo, t.minGeo)}${lowConfidence(r)} SEO ${withMin(r.breakdown.seo, t.minSeo)} Overall ${withMin(r.score, t.minScore)}`;
  const why = v.reasons.length && r.score !== null ? ` - ${v.reasons.join("; ")}` : "";
  const projected = r.whatIf && r.whatIf.score !== null ? ` → what-if ${r.whatIf.score}${r.whatIf.grade ? ` (${r.whatIf.grade})` : ""}` : "";
  return `${v.status} ${o.url} ${scores}${projected}${why}`;
}

/** " (low confidence)" when the GEO score checks only access and layout (see geoConfidence). */
function lowConfidence(r: Pick<GeoScoreReport, "geoConfidence">): string {
  return r.geoConfidence === "low" ? " (low confidence)" : "";
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
}

/** The Markdown for --summary: a table with one row for each URL, then each full report in a `<details>` block. */
export function summaryMarkdown(outcomes: UrlOutcome[], t: Thresholds): string {
  return summaryWithDetails(outcomes, t, detailsOf(outcomes));
}

function detailsOf(outcomes: UrlOutcome[]): DetailBlock[] {
  return outcomes.map((o) => ({
    status: "error" in o ? "ERROR" : o.verdict.status,
    title: o.url,
    markdown: "error" in o ? notRun(o.error) : renderMarkdown(o.report),
  }));
}

function notRun(e: { code: string; message: string }): string {
  return `The audit did not run: ${e.code}: ${e.message}`;
}

/** The Markdown for --summary: a table with one row for each page, then the given `<details>` blocks. */
export function summaryWithDetails(outcomes: PageOutcome[], t: Thresholds, details: DetailBlock[]): string {
  const lines = ["## EO audit", "", "| URL | GEO | SEO | Overall | Result |", "|---|---|---|---|---|"];
  for (const o of outcomes) {
    if ("error" in o) {
      lines.push(`| ${cell(o.url)} | - | - | - | ERROR (${cell(o.error.code)}) |`);
      continue;
    }
    if ("notAudited" in o) {
      lines.push(`| ${cell(o.url)} | - | - | - | FAIL (not audited: ${cell(o.notAudited.code)}) |`);
      continue;
    }
    const r = o.report;
    const geo = r.breakdown ? `${withMin(r.breakdown.geo, t.minGeo)}${lowConfidence(r)}` : "-";
    const seo = r.breakdown ? withMin(r.breakdown.seo, t.minSeo) : "-";
    const overall = r.score !== null ? `${withMin(r.score, t.minScore)}${r.grade ? ` (${r.grade})` : ""}` : "-";
    const result = r.score === null ? `${o.verdict.status} (partial)` : o.verdict.status;
    lines.push(`| ${cell(o.url)} | ${geo} | ${seo} | ${overall} | ${result} |`);
  }
  lines.push("");
  for (const d of details) {
    // An empty line after <summary> is necessary: without it, GitHub does not render the Markdown in the block.
    lines.push(`<details><summary>${d.status} ${escapeHtml(d.title)}</summary>`, "", d.markdown, "", "</details>", "");
  }
  return lines.join("\n");
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The exit code: 2 if an audit did not run, 1 if a URL failed, 0 if all URLs passed. */
export function exitCodeOf(outcomes: PageOutcome[]): 0 | 1 | 2 {
  if (outcomes.some((o) => "error" in o)) return 2;
  if (outcomes.some((o) => "notAudited" in o || ("verdict" in o && o.verdict.status === "FAIL"))) return 1;
  return 0;
}

export interface CheckIo extends ConfirmDeps {
  stdout: (text: string) => Promise<void>;
  stderr: (text: string) => Promise<void>;
  audit?: (url: string, ctx: FetchContext) => Promise<GeoScoreReport>;
  auditSite?: (
    url: string,
    ctx: FetchContext,
    opts: { maxPages: number; deadlineMs: number; now?: number; whatIf?: boolean; rules?: UrlRules; onPageReport?: (report: GeoScoreReport, index: number) => void },
  ) => Promise<GeoScoreSiteReport>;
}

function writer(stream: NodeJS.WriteStream): (text: string) => Promise<void> {
  return (text) => new Promise((resolve, reject) => stream.write(text, (err) => (err ? reject(err) : resolve())));
}

const defaultIo = (): CheckIo => ({ stdout: writer(process.stdout), stderr: writer(process.stderr) });

/** Run the `check` subcommand. Returns the exit code. */
export async function runCheck(argv: string[], io: CheckIo = defaultIo()): Promise<number> {
  let parsed: ParsedCheckArgs;
  try {
    parsed = parseCheckArgs(argv);
  } catch (err) {
    if (!(err instanceof CheckUsageError)) throw err;
    await io.stderr(`eo-audit check: ${err.message}\n\n${CHECK_USAGE}`);
    return 2;
  }
  if (parsed.help) {
    await io.stdout(CHECK_USAGE);
    return 0;
  }
  const opts = parsed.options;
  const ctx: FetchContext = { blockPrivateNetworks: opts.blockPrivateNetworks };
  let rules: UrlRules | undefined;
  if (opts.crawl !== undefined) {
    try {
      if (opts.rules) rules = await rulesFromOptions(opts.rules);
    } catch (err) {
      if (!(err instanceof UrlPatternError)) throw err;
      await io.stderr(`eo-audit check: ${err.message}\n`);
      return 2;
    }
    const refusal = await confirmLargeRun(opts.crawl, opts.yes === true, io);
    if (refusal !== null) {
      await io.stderr(`eo-audit check: ${refusal}\n`);
      return 2;
    }
  }
  const audit = () => (opts.crawl !== undefined ? crawlSites(opts, opts.crawl, ctx, io, rules) : auditUrls(opts, ctx, io));
  let run: RunResult;
  try {
    run = await withRecordOrReplay(opts, argv, audit);
  } catch (err) {
    if (!(err instanceof RecordReplayError)) throw err;
    await io.stderr(`eo-audit check: ${err.message}\n`);
    return 2;
  }
  const { outcomes, details } = run;
  if (run.stdout) await io.stdout(run.stdout);

  let code = exitCodeOf(outcomes);
  if (opts.summaryFile !== undefined) {
    try {
      await appendFile(opts.summaryFile, `${summaryWithDetails(outcomes, opts, details)}\n`);
    } catch (err) {
      await io.stderr(`eo-audit check: cannot write the summary file: ${err instanceof Error ? err.message : String(err)}\n`);
      code = 2;
    }
  }
  const passed = outcomes.filter((o) => "verdict" in o && o.verdict.status === "PASS").length;
  const lines = outcomes.map((o) => summaryLine(o, opts));
  lines.push(`eo-audit check: ${passed} of ${outcomes.length} URLs passed.`);
  await io.stderr(`${lines.join("\n")}\n`);
  return code;
}

/** The command cannot write to the --save-html directory, or cannot read the --from-html directory. */
class RecordReplayError extends Error {
  override name = "RecordReplayError";
}

/**
 * Run the audit with the recorder (--save-html), with the replay (--from-html), or without the two.
 * The global fetch changes only during the audit. The function puts the original fetch back after the audit, also after an error.
 */
async function withRecordOrReplay(opts: CheckOptions, argv: string[], audit: () => Promise<RunResult>): Promise<RunResult> {
  if (opts.saveHtmlDir !== undefined) {
    const dir = opts.saveHtmlDir;
    const recording = await startRecording(dir, { args: argv }).catch((err: unknown) => {
      throw new RecordReplayError(`cannot use the --save-html directory: ${messageOf(err)}`);
    });
    let result: RunResult;
    try {
      result = await audit();
    } finally {
      await recording.stop().catch((err: unknown) => {
        throw new RecordReplayError(`cannot write the recorded run to ${dir}: ${messageOf(err)}`);
      });
    }
    return result;
  }
  if (opts.fromHtmlDir !== undefined) {
    const replay = await startReplay(opts.fromHtmlDir).catch((err: unknown) => {
      if (err instanceof ReplayLoadError) throw new RecordReplayError(`cannot replay --from-html: ${err.message}`);
      throw err;
    });
    // Use the time of the recording, so that a replay gives the same freshness results later.
    const recorded = replay.meta ? Date.parse(replay.meta.recordedAt) : NaN;
    if (Number.isFinite(recorded)) opts.now = recorded;
    try {
      return await audit();
    } finally {
      replay.stop();
    }
  }
  return audit();
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface RunResult {
  outcomes: PageOutcome[];
  details: DetailBlock[];
  /** The text for stdout: the Markdown reports, or the JSON array. Empty when there is no report. */
  stdout: string;
}

function errorOf(err: unknown): { code: string; message: string } {
  return err instanceof AuditError
    ? { code: err.code, message: err.message }
    : { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) };
}

function stdoutOf<R>(reports: R[], json: boolean, render: (r: R) => string): string {
  if (json) return `${JSON.stringify(reports, null, 2)}\n`;
  return reports.length ? `${reports.map(render).join("\n\n---\n\n")}\n` : "";
}

/**
 * Write an HTML report. A write error (for example a full disk) does not change the result of the
 * audit: the command writes a warning to stderr and continues.
 */
async function writeReportOrWarn(io: CheckIo, dir: string, model: () => ReportModel, used: Set<string>): Promise<void> {
  try {
    await io.stderr(`HTML report: ${await writeHtmlReport(dir, model(), used)}\n`);
  } catch (err) {
    await io.stderr(`eo-audit check: could not write the HTML report: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

/** Audit each URL as one page. */
async function auditUrls(opts: CheckOptions, ctx: FetchContext, io: CheckIo): Promise<RunResult> {
  const probeOptions = { controls: opts.firewallControls === true };
  const crux = loadCruxConfig();
  const audit =
    io.audit ??
    ((url: string, c: FetchContext) =>
      geoScore(url, c, probeOptions, {
        ...(crux ? { crux } : {}),
        ...(opts.now !== undefined ? { now: opts.now } : {}),
        ...(opts.whatIf || opts.htmlDir ? { whatIf: true } : {}),
      }));
  // One URL at a time, so the audit does not send many requests to a site at the same time.
  const outcomes: UrlOutcome[] = [];
  const used = new Set<string>();
  for (const url of opts.urls) {
    try {
      const report = await audit(url, ctx);
      outcomes.push({ url, report, verdict: evaluate(report, opts, opts.allowPartial) });
      if (opts.htmlDir) await writeReportOrWarn(io, opts.htmlDir, () => buildPageModel(report), used);
    } catch (err) {
      outcomes.push({ url, error: errorOf(err) });
    }
  }
  const reports = outcomes.flatMap((o) => ("report" in o ? [o.report] : []));
  return { outcomes, details: detailsOf(outcomes), stdout: stdoutOf(reports, opts.json, renderMarkdown) };
}

/** The scores of a site page in the shape of a page report, for evaluate() and the result line. */
export function pageScoresOf(p: SitePage): PageScores {
  const e = p.error;
  return {
    score: p.score,
    grade: p.grade,
    geoConfidence: p.geoConfidence,
    ...(p.whatIf ? { whatIf: { score: p.whatIf.score, grade: p.whatIf.grade } } : {}),
    breakdown: p.geo !== null && p.seo !== null ? { geo: p.geo, seo: p.seo } : null,
    pageError: e ? { code: e.code as AuditErrorCode, message: e.message, ...(e.status !== undefined ? { status: e.status } : {}) } : null,
  };
}

/**
 * The outcome of one page of a site audit. A partial report fails, as in the single-page mode. A page
 * that the audit could not do (for example a timeout) also fails. It is not an error, because the site audit ran.
 */
export function pageOutcomeOf(p: SitePage, t: Thresholds, allowPartial: boolean): PageOutcome {
  if (p.error && !p.error.partial) return { url: p.url, notAudited: { code: p.error.code, message: p.error.message } };
  const report = pageScoresOf(p);
  return { url: p.url, report, verdict: evaluate(report, t, allowPartial) };
}

/** The time limit for each page of a site audit from the CLI. The CLI has no client timeout, so the limit is longer than for the MCP tool. */
export const CLI_PAGE_DEADLINE_MS = 15_000;
/** The maximum time limit of one site audit from the CLI. */
export const CLI_MAX_SITE_DEADLINE_MS = 600_000;

/** The time limit of one site audit from the CLI: 15 s for each page, a maximum of 10 minutes. */
export function cliSiteDeadline(maxPages: number): number {
  return Math.min(CLI_PAGE_DEADLINE_MS * maxPages, CLI_MAX_SITE_DEADLINE_MS);
}

/** Audit up to `maxPages` pages of the site of each URL. */
async function crawlSites(opts: CheckOptions, maxPages: number, ctx: FetchContext, io: CheckIo, rules?: UrlRules): Promise<RunResult> {
  const auditSite = io.auditSite ?? geoScoreSite;
  const outcomes: PageOutcome[] = [];
  const details: DetailBlock[] = [];
  const reports: GeoScoreSiteReport[] = [];
  const used = new Set<string>();
  // One site at a time. The site audit itself gets at most two pages at the same time.
  for (const url of opts.urls) {
    let report: GeoScoreSiteReport;
    const pageReports = new Map<number, GeoScoreReport>();
    try {
      report = await auditSite(url, ctx, {
        maxPages,
        deadlineMs: cliSiteDeadline(maxPages),
        ...(rules ? { rules } : {}),
        ...(opts.now !== undefined ? { now: opts.now } : {}),
        ...(opts.whatIf || opts.htmlDir ? { whatIf: true } : {}),
        // Keep the full page reports only for the HTML report: they use more memory.
        ...(opts.htmlDir ? { onPageReport: (r: GeoScoreReport, i: number) => void pageReports.set(i, compactPageReport(r)) } : {}),
      });
    } catch (err) {
      const error = errorOf(err);
      outcomes.push({ url, error });
      details.push({ status: "ERROR", title: url, markdown: notRun(error) });
      continue;
    }
    reports.push(report);
    if (opts.htmlDir) await writeReportOrWarn(io, opts.htmlDir, () => buildSiteModel(report, pageReports), used);
    const pages = report.pages.map((p) => pageOutcomeOf(p, opts, opts.allowPartial));
    outcomes.push(...pages);
    const status = ["PASS", "FAIL", "ERROR"][exitCodeOf(pages)] ?? "FAIL";
    const count = `${report.pages.length} ${report.pages.length === 1 ? "page" : "pages"}`;
    details.push({ status, title: `${report.site.origin} (${count})`, markdown: renderSiteMarkdown(report) });
  }
  return { outcomes, details, stdout: stdoutOf(reports, opts.json, renderSiteMarkdown) };
}
