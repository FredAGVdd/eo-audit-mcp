/**
 * The deny list and the priority list of a crawl, and the page limits that all crawl surfaces share.
 *
 * Pattern syntax:
 * - A glob that starts with `/` (or with no scheme) applies to the path of an internal URL. `*` matches
 *   any characters except `/`. `**` matches any characters. A glob with `?` applies to the path and the
 *   query. A glob without `?` applies to the path only.
 * - A glob that starts with `http://` or `https://` applies to the full URL, also an external URL.
 * - A pattern of the form `/text/flags` is a regular expression when the text between the slashes has one
 *   of these characters: `\ ^ $ ( ) [ ] { } | +`. The flags are optional (i, m, s or u). The expression
 *   applies to the path and the query of an internal URL, and it does not need to match the full value.
 *   It can have a maximum of one unbounded quantifier (`*`, `+`, `{n,}`), or two when it starts with `^`.
 */

import { readFile } from "node:fs/promises";
import { AuditError } from "../http.js";

/** The page limit above which a run needs a confirmation (the CLI prompt, or `confirmLargeCrawl` of a tool). */
export const LARGE_CRAWL_PAGES = 1_000;
/** The default page limit of a crawl. It is a default, not a maximum. */
export const DEFAULT_CRAWL_MAX_PAGES = 50_000;
/** The maximum number of patterns in one list. */
export const MAX_PATTERNS = 100;
/** The maximum length of one pattern. A short pattern keeps the time of a regular expression low. */
export const MAX_PATTERN_LENGTH = 200;

/** An incorrect pattern or pattern file. The message tells the user what to change. */
export class UrlPatternError extends Error {
  override name = "UrlPatternError";
}

export interface UrlPattern {
  /** The pattern as the user wrote it. */
  source: string;
  /** "path": the path (and the query) of an internal URL. "url": the full URL. */
  scope: "path" | "url";
  /** True: the pattern also reads the query. */
  withQuery: boolean;
  test: (value: string) => boolean;
}

/** The deny list and the priority list, ready for use. */
export interface UrlRules {
  deny: UrlPattern[];
  priority: UrlPattern[];
}

export interface UrlRuleInput {
  deny?: readonly string[];
  priority?: readonly string[];
}

const REGEX_FORM = /^\/(.+)\/([imsu]*)$/s;
const REGEX_SIGNS = /[\\^$()[\]{}|+]/;
/**
 * The reason why a regular expression can take exponential time, or null.
 * A repeated group (`*`, `+` or `{n,m}` after it) must not have a quantifier or an alternation (`|`) in it,
 * at any depth. Examples: `(a+)+`, `(a|a)*`, `((a|b)c)*`.
 *
 * The time also grows as a power of the text length. Each unbounded quantifier adds one power.
 * An expression that does not start with `^` adds one more power. Thus a maximum of MAX_UNBOUNDED_QUANTIFIERS
 * applies, with one more for an expression that starts with `^`. These quantifiers are unbounded: `*`, `+`,
 * `{n,}` and `{n,m}` with m above LARGE_REPEAT.
 */
export function slowRegexReason(body: string): "nested-quantifier" | "repeated-alternation" | "too-many-quantifiers" | null {
  const stack: Array<{ quantifier: boolean; alternation: boolean }> = [];
  let unbounded = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "[") {
      // Go to the end of the character class. A `]` immediately after `[` or `[^` is a literal.
      let j = i + 1;
      if (body[j] === "^") j++;
      if (body[j] === "]") j++;
      while (j < body.length && body[j] !== "]") j += body[j] === "\\" ? 2 : 1;
      i = j;
      continue;
    }
    const top = stack[stack.length - 1];
    if (c === "(") {
      stack.push({ quantifier: false, alternation: false });
      if (body[i + 1] === "?") i++; // `(?:`, `(?=`, `(?<name>`: this `?` is not a quantifier.
      continue;
    }
    if (c === "|") {
      if (top) top.alternation = true;
      continue;
    }
    if (c === ")") {
      const group = stack.pop();
      if (!group) continue;
      const next = body[i + 1];
      // `{n}`, `{n,}` and `{n,m}` repeat the group, except `{0}`, `{1}`, `{0,1}` and `{1,1}`.
      const bounds = next === "{" ? /^\{\d+(?:,\d*)?\}/.exec(body.slice(i + 1))?.[0] : undefined;
      const repeated = next === "*" || next === "+" || (bounds !== undefined && !/^\{[01](?:,[01])?\}$/.test(bounds));
      if (repeated && group.quantifier) return "nested-quantifier";
      if (repeated && group.alternation) return "repeated-alternation";
      const parent = stack[stack.length - 1];
      if (parent) {
        parent.quantifier ||= group.quantifier || repeated || next === "?";
        parent.alternation ||= group.alternation;
      }
      continue;
    }
    if (c === "*" || c === "+") unbounded++;
    if (c === "{") {
      const max = /^\{\d+,(\d*)\}/.exec(body.slice(i))?.[1];
      if (max !== undefined && (max === "" || Number(max) > LARGE_REPEAT)) unbounded++;
    }
    if (top && (c === "*" || c === "+" || c === "?" || c === "{")) top.quantifier = true;
  }
  const limit = MAX_UNBOUNDED_QUANTIFIERS + (body.startsWith("^") ? 1 : 0);
  return unbounded > limit ? "too-many-quantifiers" : null;
}

/** The maximum number of unbounded quantifiers in an expression without `^` at the start. With `^`, one more. */
export const MAX_UNBOUNDED_QUANTIFIERS = 1;
/** A `{n,m}` quantifier with m above this value counts as unbounded. */
const LARGE_REPEAT = 16;

type GlobToken = { kind: "char"; ch: string } | { kind: "star" } | { kind: "any" };

/** The tokens of a glob: `**` = any characters, `*` = any characters except `/`. Repeated wildcards become one. */
function globTokens(glob: string): GlobToken[] {
  const out: GlobToken[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c !== "*") {
      out.push({ kind: "char", ch: c });
      continue;
    }
    const kind = glob[i + 1] === "*" ? "any" : "star";
    if (kind === "any") i++;
    const last = out[out.length - 1];
    if (last?.kind === "any") continue;
    if (last?.kind === "star") {
      if (kind === "any") out[out.length - 1] = { kind: "any" };
      continue;
    }
    out.push({ kind });
  }
  return out;
}

/**
 * A matcher for a glob that does not backtrack. It keeps the set of glob positions that the text read so far
 * can reach. Thus the time is linear in the text length × the glob length, also for a hostile URL.
 */
function globMatcher(glob: string): (value: string) => boolean {
  const tokens = globTokens(glob);
  const n = tokens.length;
  // Add position p and, through the wildcards that match no character, the positions after it.
  const reach = (set: Uint8Array, p: number): void => {
    while (p <= n && !set[p]) {
      set[p] = 1;
      if (p < n && tokens[p]!.kind !== "char") p++;
      else break;
    }
  };
  return (value: string): boolean => {
    let current = new Uint8Array(n + 1);
    let next = new Uint8Array(n + 1);
    reach(current, 0);
    for (const ch of value) {
      next.fill(0);
      let any = false;
      for (let p = 0; p < n; p++) {
        if (!current[p]) continue;
        const t = tokens[p]!;
        if (t.kind === "char") {
          if (t.ch === ch) {
            reach(next, p + 1);
            any = true;
          }
        } else if (t.kind === "any" || ch !== "/") {
          reach(next, p);
          any = true;
        }
      }
      if (!any) return false;
      [current, next] = [next, current];
    }
    return current[n] === 1;
  };
}

/** Parse one pattern. Throws UrlPatternError for an empty, too long or incorrect pattern. */
export function parseUrlPattern(raw: string): UrlPattern {
  const source = raw.trim();
  if (source === "") throw new UrlPatternError("A pattern is empty.");
  if (source.length > MAX_PATTERN_LENGTH) {
    throw new UrlPatternError(`The pattern is longer than ${MAX_PATTERN_LENGTH} characters: ${source.slice(0, 40)}…`);
  }
  const rx = REGEX_FORM.exec(source);
  if (rx && REGEX_SIGNS.test(rx[1]!)) {
    const [, body, flags] = rx as unknown as [string, string, string];
    const slow = slowRegexReason(body);
    if (slow === "nested-quantifier") {
      throw new UrlPatternError(`The regular expression has a quantifier on a group that has a quantifier, for example (a+)+. Such a pattern can be very slow: ${source}`);
    }
    if (slow === "repeated-alternation") {
      throw new UrlPatternError(`The regular expression has a quantifier on a group that has an alternation, for example (a|b)*. Such a pattern can be very slow. Use a character class, for example [ab]*: ${source}`);
    }
    if (slow === "too-many-quantifiers") {
      throw new UrlPatternError(
        `The regular expression has too many unbounded quantifiers (*, + or {n,}). Such a pattern can be very slow on a long URL. ` +
          `Use a maximum of ${MAX_UNBOUNDED_QUANTIFIERS}, or ${MAX_UNBOUNDED_QUANTIFIERS + 1} when the expression starts with ^ (for example ^.*foo.*bar). A glob can also do it: ${source}`,
      );
    }
    let re: RegExp;
    try {
      re = new RegExp(body, flags);
    } catch (err) {
      throw new UrlPatternError(`The regular expression is not valid: ${source} (${err instanceof Error ? err.message : String(err)})`);
    }
    return { source, scope: "path", withQuery: true, test: (v) => re.test(v) };
  }
  if (/^https?:\/\//i.test(source)) {
    return { source, scope: "url", withQuery: true, test: globMatcher(source) };
  }
  const glob = source.startsWith("/") || source.startsWith("*") ? source : `/${source}`;
  return { source, scope: "path", withQuery: glob.includes("?"), test: globMatcher(glob) };
}

/** Parse a list of patterns. `name` is the name of the list in an error message. */
function parseList(name: string, list: readonly string[] | undefined): UrlPattern[] {
  const patterns = (list ?? []).map((p) => p.trim()).filter((p) => p !== "");
  if (patterns.length > MAX_PATTERNS) throw new UrlPatternError(`The ${name} list has ${patterns.length} patterns. The maximum is ${MAX_PATTERNS}.`);
  return patterns.map(parseUrlPattern);
}

/** Make the rules from the two pattern lists. Throws UrlPatternError for an incorrect pattern. */
export function compileUrlRules(input: UrlRuleInput): UrlRules {
  return { deny: parseList("deny", input.deny), priority: parseList("priority", input.priority) };
}

/** True when the rules have no pattern. */
export function emptyRules(rules: UrlRules | undefined): boolean {
  return !rules || (rules.deny.length === 0 && rules.priority.length === 0);
}

function matches(patterns: readonly UrlPattern[], url: URL, internal: boolean): boolean {
  for (const p of patterns) {
    if (p.scope === "url") {
      if (p.test(url.href)) return true;
    } else if (internal && p.test(p.withQuery ? url.pathname + url.search : url.pathname)) {
      return true;
    }
  }
  return false;
}

/** True when the deny list matches the URL. A path pattern applies only to an internal URL. */
export function isDenied(rules: UrlRules | undefined, url: URL, internal: boolean): boolean {
  return rules !== undefined && rules.deny.length > 0 && matches(rules.deny, url, internal);
}

/** True when the priority list matches the URL. A path pattern applies only to an internal URL. */
export function isPriority(rules: UrlRules | undefined, url: URL, internal: boolean): boolean {
  return rules !== undefined && rules.priority.length > 0 && matches(rules.priority, url, internal);
}

/** The patterns of a pattern file: one pattern on each line. The function ignores blank lines and lines that start with `#`. */
export function parsePatternFile(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

/** Read a pattern file. Throws UrlPatternError when the file is not readable. */
export async function readPatternFile(path: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    throw new UrlPatternError(`Could not read the pattern file ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parsePatternFile(text);
}

/** The error for a start URL that the deny list matches. */
export function deniedStartError(url: string): AuditError {
  return new AuditError("DENIED_URL", `The deny list matches the start URL ${url}. Remove the pattern from the deny list, or give another start URL.`, { url });
}

/** The text that asks for a confirmation of a large run. */
export function largeRunQuestion(pages: number): string {
  return `This run can fetch up to ${pages} pages. Continue? [y/N] `;
}
