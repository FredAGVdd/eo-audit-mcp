/**
 * The shared parts of the CLI commands that fetch many pages (`crawl` and `check --crawl`).
 * They are the page-limit value, the confirmation of a large run, and the deny and priority options.
 */

import { createInterface } from "node:readline/promises";
import { compileUrlRules, LARGE_CRAWL_PAGES, largeRunQuestion, readPatternFile, type UrlRules } from "../crawl/url-rules.js";

/** The deps of the confirmation. Tests give their own values, so that no test reads the terminal. */
export interface ConfirmDeps {
  /** Ask the question and give true for a "yes" answer. Default: a prompt on stderr that reads stdin. */
  confirm?: (question: string) => Promise<boolean>;
  /** True when a person can answer the prompt. Default: stdin is a TTY. */
  interactive?: boolean;
}

/** The parse options of the deny and priority options, for `parseArgs`. */
export const RULE_OPTIONS = {
  deny: { type: "string", multiple: true },
  priority: { type: "string", multiple: true },
  "deny-file": { type: "string", multiple: true },
  "priority-file": { type: "string", multiple: true },
} as const;

/** The help lines of the deny and priority options. */
export const RULE_USAGE = `  --deny <pattern>              Never fetch the URLs that match the pattern. Repeat it for more patterns.
  --priority <pattern>          Fetch the URLs that match the pattern before the other URLs. Repeat it for more patterns.
  --deny-file <file>            Read deny patterns from a file: one pattern on each line. The command
                                ignores blank lines and lines that start with #.
  --priority-file <file>        Read priority patterns from a file, with the same format.
  Pattern syntax: a glob on the path, for example /blog/** or /tag/*. * matches any characters
  except /, ** matches any characters. A glob with ? also reads the query. A glob that starts
  with http:// or https:// applies to the full URL. /text/ is a regular expression when the text
  has one of \\ ^ $ ( ) [ ] { } | +, for example /^\\/docs\\/v[0-9]+\\//i.`;

/** The help line of the --yes option. */
export const YES_USAGE = `  -y, --yes                     Do not ask for a confirmation when the page limit is more than ${LARGE_CRAWL_PAGES}.`;

/** Parse a whole number of 1 or more, or give an error message. There is no maximum. */
export function positiveWholeNumber(name: string, raw: string | undefined): number | string | undefined {
  if (raw === undefined) return undefined;
  const text = raw.trim();
  const value = Number(text);
  if (!/^\d{1,15}$/.test(text) || value < 1 || !Number.isSafeInteger(value)) return `The value of --${name} must be a whole number of 1 or more: ${raw}`;
  return value;
}

/** Make the deny and priority rules from the parsed options. Throws UrlPatternError for an incorrect pattern or file. */
export async function rulesFromOptions(values: {
  deny?: string[] | undefined;
  priority?: string[] | undefined;
  "deny-file"?: string[] | undefined;
  "priority-file"?: string[] | undefined;
}): Promise<UrlRules> {
  const deny = [...(values.deny ?? [])];
  const priority = [...(values.priority ?? [])];
  for (const f of values["deny-file"] ?? []) deny.push(...(await readPatternFile(f)));
  for (const f of values["priority-file"] ?? []) priority.push(...(await readPatternFile(f)));
  return compileUrlRules({ deny, priority });
}

/** Ask on stderr and read one line from stdin. */
async function promptTerminal(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(question);
    return /^\s*y(es)?\s*$/i.test(answer);
  } finally {
    rl.close();
  }
}

/**
 * Confirm a run that can fetch more than LARGE_CRAWL_PAGES pages. Gives null when the run can start,
 * or an error message when it must not start.
 */
export async function confirmLargeRun(pages: number, yes: boolean, deps: ConfirmDeps = {}): Promise<string | null> {
  if (pages <= LARGE_CRAWL_PAGES || yes) return null;
  const interactive = deps.interactive ?? process.stdin.isTTY === true;
  if (!interactive) {
    return `This run can fetch up to ${pages} pages, more than ${LARGE_CRAWL_PAGES}. Add --yes to confirm it, or set a lower page limit.`;
  }
  const ok = await (deps.confirm ?? promptTerminal)(largeRunQuestion(pages));
  return ok ? null : "The run did not start, because you did not confirm it.";
}
