/**
 * The `crawl` subcommand: the EO audit of one site from the command line. It crawls the site (SEO) and
 * audits a sample of the crawled pages with the geo_score checks (GEO). It writes a Markdown summary to
 * stdout, and the full data to the files of --json, --csv and --html.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { AuditError } from "../http.js";
import { CRAWL_LIMITS, DEFAULT_CONCURRENCY } from "../crawl/engine.js";
import { crawlJson, issuesCsv, urlsCsv } from "../crawl/export.js";
import { DEFAULT_GEO_PAGES, runEoAudit, type EoAudit } from "../crawl/eo-audit.js";
import { DEFAULT_CRAWL_MAX_PAGES, LARGE_CRAWL_PAGES, UrlPatternError, type UrlRules } from "../crawl/url-rules.js";
import { eoReportFileName, renderEoAuditHtml } from "../report/eo-html.js";
import { compactEoAudit, renderEoMarkdown } from "../tools/eo-audit.js";
import { VERSION } from "../version.js";
import { confirmLargeRun, positiveWholeNumber, RULE_OPTIONS, RULE_USAGE, rulesFromOptions, type ConfirmDeps } from "./large-run.js";

/** The default page limit of the `crawl` command. It is a default, not a maximum. */
export const DEFAULT_CLI_CRAWL_PAGES = DEFAULT_CRAWL_MAX_PAGES;
/** The time limit of the GEO part on the command line. */
export const CLI_GEO_DEADLINE_MS = 180_000;

export const CRAWL_USAGE = `eo-audit-mcp crawl v${VERSION}

Make an EO audit of one site: SEO and GEO in one run. The SEO part crawls the site like a desktop
SEO spider, without a browser (no JavaScript). The crawl obeys robots.txt (Googlebot rules). The GEO
part audits a sample of the crawled pages with the geo_score checks. The command writes a summary
to stdout.

Usage:
  eo-audit-mcp crawl <url> [options]

Options:
  --max-pages <n>               The maximum number of internal URLs. Default: ${DEFAULT_CLI_CRAWL_PAGES}.
                                There is no maximum. When you give a value above ${LARGE_CRAWL_PAGES},
                                the command asks for a confirmation (see --yes).
  -y, --yes                     Do not ask for a confirmation. Without a terminal, a page limit
                                above ${LARGE_CRAWL_PAGES} needs --yes.
  --concurrency <1-${CRAWL_LIMITS.maxConcurrency}>        The number of requests at the same time. Default: ${DEFAULT_CONCURRENCY}.
  --delay <ms>                  The minimum time between the starts of two requests. Default: 0.
  --include-external            Also send one request to each external link (broken external links).
${RULE_USAGE}
  --geo-pages <n>               The number of crawled pages for the GEO checks. Default: ${DEFAULT_GEO_PAGES}.
  --seo-only                    Do the SEO crawl only, without the GEO checks.
  --json <file>                 Write the full crawl (all URLs and all issues) and the GEO checks as JSON.
  --csv <dir>                   Write CSV files (urls.csv and issues.csv) into the directory.
  --html <dir>                  Write the EO audit report (<host>-eo-audit.html) into the directory.
  --block-private-networks      Do not let the crawl reach private, loopback and link-local addresses.
  -h, --help                    Show this help.

Exit codes:
  0  The crawl is complete.
  2  Incorrect arguments, no confirmation for a large run, the start URL is not available
     or is on the deny list, or a file is not writable.
`;

export interface CrawlIo extends ConfirmDeps {
  stdout: (text: string) => Promise<void>;
  stderr: (text: string) => Promise<void>;
}

function writer(stream: NodeJS.WriteStream): (text: string) => Promise<void> {
  return (text) => new Promise((resolve, reject) => stream.write(text, (err) => (err ? reject(err) : resolve())));
}

const defaultIo = (): CrawlIo => ({ stdout: writer(process.stdout), stderr: writer(process.stderr) });

/** Parse a whole number from `min` to `max`, or give an error message. */
function wholeNumber(name: string, raw: string | undefined, min: number, max: number): number | string | undefined {
  if (raw === undefined) return undefined;
  const text = raw.trim();
  const value = Number(text);
  if (!/^\d{1,6}$/.test(text) || value < min || value > max) return `The value of --${name} must be a whole number from ${min} to ${max}: ${raw}`;
  return value;
}

/** Run the `crawl` subcommand. Returns the exit code. */
export async function runCrawlCli(argv: string[], io: CrawlIo = defaultIo()): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        "max-pages": { type: "string" },
        yes: { type: "boolean", short: "y", default: false },
        ...RULE_OPTIONS,
        concurrency: { type: "string" },
        delay: { type: "string" },
        "include-external": { type: "boolean", default: false },
        "geo-pages": { type: "string" },
        "seo-only": { type: "boolean", default: false },
        json: { type: "string" },
        csv: { type: "string" },
        html: { type: "string" },
        "block-private-networks": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (err) {
    await io.stderr(`eo-audit crawl: ${err instanceof Error ? err.message : String(err)}\n\n${CRAWL_USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    await io.stdout(CRAWL_USAGE);
    return 0;
  }
  const url = positionals[0]?.trim();
  if (!url || positionals.length > 1) {
    await io.stderr(`eo-audit crawl: Give one URL.\n\n${CRAWL_USAGE}`);
    return 2;
  }
  const maxPages = positiveWholeNumber("max-pages", values["max-pages"]);
  const concurrency = wholeNumber("concurrency", values.concurrency, 1, CRAWL_LIMITS.maxConcurrency);
  const delay = wholeNumber("delay", values.delay, 0, 60_000);
  const geoPages = positiveWholeNumber("geo-pages", values["geo-pages"]);
  for (const v of [maxPages, concurrency, delay, geoPages]) {
    if (typeof v === "string") {
      await io.stderr(`eo-audit crawl: ${v}\n`);
      return 2;
    }
  }
  let rules: UrlRules;
  try {
    rules = await rulesFromOptions(values);
  } catch (err) {
    if (!(err instanceof UrlPatternError)) throw err;
    await io.stderr(`eo-audit crawl: ${err.message}\n`);
    return 2;
  }
  const pageLimit = (maxPages as number | undefined) ?? DEFAULT_CLI_CRAWL_PAGES;
  // Only a page limit that the user gives needs a confirmation; the default does not.
  const refusal = maxPages === undefined ? null : await confirmLargeRun(pageLimit, values.yes, io);
  if (refusal !== null) {
    await io.stderr(`eo-audit crawl: ${refusal}\n`);
    return 2;
  }

  let audit: EoAudit;
  try {
    audit = await runEoAudit(url, {
      maxPages: pageLimit,
      rules,
      concurrency: (concurrency as number | undefined) ?? DEFAULT_CONCURRENCY,
      delayMs: (delay as number | undefined) ?? 0,
      includeExternal: values["include-external"],
      ctx: { blockPrivateNetworks: values["block-private-networks"] },
      seoOnly: values["seo-only"],
      geoPages: (geoPages as number | undefined) ?? DEFAULT_GEO_PAGES,
      geoDeadlineMs: CLI_GEO_DEADLINE_MS,
    });
  } catch (err) {
    const message = err instanceof AuditError ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : String(err);
    await io.stderr(`eo-audit crawl: The crawl could not start. ${message}\n`);
    return 2;
  }

  const report = audit.crawl;
  try {
    if (values.json) await writeFile(values.json, crawlJson(report, audit.geo ? audit.geo.site : undefined));
    if (values.csv) {
      await mkdir(values.csv, { recursive: true });
      await writeFile(join(values.csv, "urls.csv"), urlsCsv(report.records));
      await writeFile(join(values.csv, "issues.csv"), issuesCsv(report));
    }
    if (values.html) {
      await mkdir(values.html, { recursive: true });
      await writeFile(join(values.html, eoReportFileName(audit)), renderEoAuditHtml(audit));
    }
  } catch (err) {
    await io.stderr(`eo-audit crawl: Could not write a file. ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  await io.stdout(`${renderEoMarkdown(compactEoAudit(audit))}\n`);
  return 0;
}
