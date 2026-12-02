import { FALLBACK_AGENT } from "./bots.js";

/**
 * The robots.txt parser and matcher (RFC 9309), with the `Content-Signal` lines.
 *
 * robots.txt comes from the audited site, so the text is not trusted. The parser does one pass over
 * the lines. It uses `indexOf` and `slice` to find comments and keys. The other regexes have an
 * anchor or match one character class. Thus the time is linear in the size of the file.
 *
 * The parser keeps a maximum of `MAX_RULES` rules, each with a maximum of `MAX_PATTERN_LENGTH`
 * characters. It splits each pattern one time, when it reads the rule. The matcher is linear in
 * the length of the path and the pattern, and it examines each group one time for each path.
 * The matcher reads a maximum of `MAX_MATCH_PATH` characters of the path. Thus the match time
 * also has a limit, also when the site sends a redirect to a very long URL.
 */

/** RFC 9309 §2.5: parse at least the first 500 KiB. Truncate a larger file; do not reject it. */
export const ROBOTS_FETCH = { accept: "text/plain,*/*;q=0.1", maxBytes: 500 * 1024, truncate: true } as const;

export interface Rule {
  allow: boolean;
  /** The normalized pattern, as robots.txt gives it. */
  pattern: string;
  /** The pattern without the end `$`, split at each `*`. The parser makes this one time for each rule. */
  pieces: readonly string[];
  /** true when the pattern ends with `$`. */
  anchored: boolean;
}

export interface Group {
  agents: string[];
  rules: Rule[];
}

/** The values of `Content-Signal` lines, for example `{ search: "yes", "ai-train": "no" }`. */
export type ContentSignalValues = Record<string, string>;

/**
 * The `Content-Signal` lines of robots.txt (the Cloudflare Content Signals Policy, also an IETF draft).
 * A line in a user-agent group applies to the agents of that group. A line before the first
 * user-agent line applies to all agents.
 */
export interface ContentSignals {
  global: ContentSignalValues | null;
  groups: { agents: string[]; signals: ContentSignalValues }[];
}

/**
 * The maximum number of Allow and Disallow rules that the parser keeps from one file.
 * Large real sites use some hundred rules. A 500 KiB file can contain about 40,000 short rules.
 * The match time is about rules × path length. On a laptop (Node.js 20), 5,000 hostile rules
 * took 670 ms for a path of 32,000 characters before the `MAX_MATCH_PATH` limit. With the limit,
 * they take less than 50 ms for a path of any length.
 */
export const MAX_RULES = 5_000;

/** The maximum length of a rule pattern, after normalization. The parser drops a longer rule. */
export const MAX_PATTERN_LENGTH = 1_024;

/**
 * The maximum number of path characters that the matcher reads, after normalization.
 * The path comes from the final URL of the page, query included, so a hostile site can make it
 * very long with a redirect. The sitemaps protocol limits a URL to less than 2,048 characters, and
 * Google uses the same limit. Thus a real crawl path is shorter than this limit.
 * For a longer path, the matcher uses the first `MAX_MATCH_PATH` characters as the full path.
 * Thus a `$` rule compares with the end of these characters. A rule that must find a part
 * of the pattern after the limit does not match. The report tells the user about this (see `pathCut`).
 */
export const MAX_MATCH_PATH = 2_048;

export interface RobotsFile {
  groups: Group[];
  /** The number of rules that the parser dropped because of `MAX_RULES` or `MAX_PATTERN_LENGTH`. */
  droppedRules: number;
  /** The values of all `Sitemap:` lines, in file order, without duplicates. */
  sitemaps: string[];
  /** null when robots.txt has no `Content-Signal` line. */
  contentSignals: ContentSignals | null;
}

/** Limits for `Content-Signal` lines. They keep the report small for a hostile robots.txt. */
const MAX_SIGNAL_GROUPS = 50;
const MAX_SIGNALS_PER_GROUP = 20;
const SIGNAL_TOKEN = /^[a-z0-9_-]{1,64}$/;
const KEY = /^[a-z-]+$/i;

/**
 * RFC 9309 §2.2: a line ends with CR, LF or CR LF. U+2028 and U+2029 are ordinary characters.
 * A split on a fixed alternation of literal characters is linear.
 */
const LINE_END = /\r\n|\r|\n/;

/** Parse robots.txt into groups (RFC 9309). Consecutive user-agent lines share a group. */
export function parseRobots(text: string): Group[] {
  return parseRobotsFile(text).groups;
}

/**
 * Split one robots.txt line into a lowercase key and a value. The function removes the comment
 * (from the first `#`) and the whitespace around the key and the value.
 * It gives null when the line has no `key:` part.
 */
export function parseRobotsLine(rawLine: string): { key: string; value: string } | null {
  const hash = rawLine.indexOf("#");
  const line = hash < 0 ? rawLine : rawLine.slice(0, hash);
  const colon = line.indexOf(":");
  if (colon < 0) return null;
  const key = line.slice(0, colon).trim();
  if (!KEY.test(key)) return null;
  return { key: key.toLowerCase(), value: line.slice(colon + 1).trim() };
}

/** Parse robots.txt into groups, sitemap URLs and content signals, in one pass over the lines. */
export function parseRobotsFile(text: string): RobotsFile {
  const groups: Group[] = [];
  const sitemaps = new Set<string>();
  const signalsByGroup = new Map<Group, ContentSignalValues>();
  let global: ContentSignalValues | null = null;
  let current: Group | null = null;
  let lastWasAgent = false;
  let ruleCount = 0;
  let droppedRules = 0;

  for (const rawLine of text.split(LINE_END)) {
    const parsed = parseRobotsLine(rawLine);
    if (!parsed) continue;
    const { key, value } = parsed;

    if (key === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((key === "allow" || key === "disallow") && current) {
      if (value) {
        const pattern = normalizePath(value);
        if (ruleCount >= MAX_RULES || pattern.length > MAX_PATTERN_LENGTH) {
          droppedRules++;
        } else {
          current.rules.push(makeRule(key === "allow", pattern));
          ruleCount++;
        }
      }
      lastWasAgent = false;
    } else if (key === "sitemap") {
      if (value) sitemaps.add(value);
    } else if (key === "content-signal") {
      if (current) {
        let target = signalsByGroup.get(current);
        if (!target && signalsByGroup.size < MAX_SIGNAL_GROUPS) {
          target = emptySignals();
          signalsByGroup.set(current, target);
        }
        if (target) parseContentSignal(value, target);
      } else {
        global ??= emptySignals();
        parseContentSignal(value, global);
      }
    }
    // RFC 9309 tells the parser to ignore all other lines (Crawl-delay, Host, …).
    // Sitemap, Content-Signal and the ignored lines must not split consecutive User-agent lines into separate groups.
  }

  const signalGroups = [...signalsByGroup].map(([g, signals]) => ({ agents: [...g.agents], signals }));
  const contentSignals = global !== null || signalGroups.length > 0 ? { global, groups: signalGroups } : null;
  return { groups, droppedRules, sitemaps: [...sitemaps], contentSignals };
}

/**
 * Parse `search=yes, ai-train=no, ai-input=yes` into `target`. Keys and values become lowercase.
 * The function ignores a pair that is not `token=token`. A later value replaces an earlier value.
 */
export function parseContentSignal(value: string, target: ContentSignalValues = emptySignals()): ContentSignalValues {
  for (const part of value.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim().toLowerCase();
    const v = part.slice(eq + 1).trim().toLowerCase();
    if (!SIGNAL_TOKEN.test(k) || !SIGNAL_TOKEN.test(v)) continue;
    if (!Object.hasOwn(target, k) && Object.keys(target).length >= MAX_SIGNALS_PER_GROUP) continue;
    target[k] = v;
  }
  return target;
}

/** An object without a prototype, so that a key such as `constructor` is an ordinary key. */
function emptySignals(): ContentSignalValues {
  return Object.create(null) as ContentSignalValues;
}

/**
 * The groups that apply to `token`: the groups that name the token, else the groups of its
 * fallback agent (Applebot → Googlebot), else the `*` groups.
 */
function groupsFor(groups: Group[], token: string): Group[] {
  const t = token.toLowerCase();
  let matching = groups.filter((g) => g.agents.includes(t));
  const fallback = FALLBACK_AGENT.get(t);
  if (matching.length === 0 && fallback !== undefined) matching = groups.filter((g) => g.agents.includes(fallback));
  if (matching.length === 0) matching = groups.filter((g) => g.agents.includes("*"));
  return matching;
}

/** The longest rule of a group that matches a path. `length` is -1 when no rule matches. */
interface BestRule {
  length: number;
  allow: boolean;
}

function bestRule(rules: readonly Rule[], target: string): BestRule {
  const best: BestRule = { length: -1, allow: true };
  for (const r of rules) {
    const len = r.pattern.length;
    if (len < best.length || (len === best.length && best.allow)) continue;
    if (!piecesMatch(r.pieces, r.anchored, target)) continue;
    best.allow = len === best.length ? best.allow || r.allow : r.allow;
    best.length = len;
  }
  return best;
}

/**
 * Make a function that tells if robots.txt allows `path` for a token. The longest rule that
 * matches wins. Allow wins a tie. The function examines each group one time only.
 * Thus many tokens that use the same group (for example the `*` group) do not repeat the match.
 */
export function robotsAccess(groups: Group[], path: string): (token: string) => boolean {
  const target = normalizePath(path).slice(0, MAX_MATCH_PATH);
  const cache = new Map<Group, BestRule>();
  return (token) => {
    let length = -1;
    let allow = true;
    for (const g of groupsFor(groups, token)) {
      let b = cache.get(g);
      if (!b) {
        b = bestRule(g.rules, target);
        cache.set(g, b);
      }
      if (b.length > length || (b.length === length && b.allow)) {
        length = b.length;
        allow = b.allow;
      }
    }
    return length < 0 ? true : allow;
  };
}

/** true when the normalized path is longer than `MAX_MATCH_PATH`, so the matcher reads only a part of it. */
export function pathCut(path: string): boolean {
  return normalizePath(path).length > MAX_MATCH_PATH;
}

/** Do the rules allow `path` for `token`? The longest rule that matches wins. Allow wins a tie. */
export function isAllowed(groups: Group[], token: string, path: string): boolean {
  return robotsAccess(groups, path)(token);
}

/**
 * Normalize percent-encoding (RFC 9309 §2.2.2, RFC 3986 §6.2.2), so that `/Ħ`, `/%c4%a6`
 * and `/%C4%A6` compare equal (also `~` and `%7E`). Decode escapes of unreserved characters.
 * Change other escapes to upper case (`%2f` → `%2F`), and never decode them to a real `/`.
 * Encode raw non-ASCII and control characters as UTF-8. Do not change `*` and `$`.
 */
export function normalizePath(p: string): string {
  return p
    .replace(/%([0-9a-f]{2})/gi, (_, hex: string) => {
      const ch = String.fromCharCode(parseInt(hex, 16));
      return /[A-Za-z0-9\-._~]/.test(ch) ? ch : `%${hex.toUpperCase()}`;
    })
    .replace(/[^\x21-\x7e]+/g, (run) => {
      try {
        return encodeURIComponent(run);
      } catch {
        return run; // lone surrogate: keep it as it is
      }
    });
}

/** Make a rule. The function splits the pattern here, so the matcher does not split it again for each path. */
export function makeRule(allow: boolean, pattern: string): Rule {
  const anchored = pattern.endsWith("$");
  const pieces = (anchored ? pattern.slice(0, -1) : pattern).split("*");
  return { allow, pattern, pieces, anchored };
}

/**
 * robots.txt glob match: prefix match, `*` = any sequence, `$` at the end = end anchor.
 * The function splits the pattern at each `*`. The first piece must be a prefix of the path.
 * Each middle piece must occur in order, and the leftmost match is always the best match.
 * Without `$`, the last piece can occur anywhere after that. With `$`, it must be a suffix.
 * There is no regex and no backtracking. `indexOf` is linear in V8, so a hostile pattern cannot
 * make the match slow. The matcher uses the rules that the parser split (see `makeRule`).
 */
export function patternMatches(pattern: string, path: string): boolean {
  const r = makeRule(true, pattern);
  return piecesMatch(r.pieces, r.anchored, path);
}

function piecesMatch(pieces: readonly string[], anchored: boolean, path: string): boolean {
  const first = pieces[0] ?? "";
  if (pieces.length === 1) return anchored ? path === first : path.startsWith(first);
  if (!path.startsWith(first)) return false;
  let pos = first.length;
  for (let i = 1; i < pieces.length - 1; i++) {
    const piece = pieces[i] ?? "";
    if (piece === "") continue;
    const at = path.indexOf(piece, pos);
    if (at < 0) return false;
    pos = at + piece.length;
  }
  const last = pieces[pieces.length - 1] ?? "";
  if (anchored) return path.length - last.length >= pos && path.endsWith(last);
  return last === "" || path.indexOf(last, pos) >= 0;
}
