/**
 * The robots.txt patches: the lines that repair the failed `crawlers.*` checks.
 *
 * The patches use only the crawler report and the robots.txt text. The tool does not know the
 * sitemap URL, so the sitemap line has a placeholder. A failed `crawlers.robots_reachable` check gets no patch.
 * The checks of a robots.txt that the server refused or did not send also get no patch.
 * For these checks, the repair is in the server configuration, not in the text of the file.
 *
 * Each function does one pass over the robots.txt groups, so the time is linear in the size of the file.
 */
import type { CheckId } from "../checks.js";
import { FALLBACK_AGENT } from "../crawlers/bots.js";
import {
  MAX_MATCH_PATH,
  normalizePath,
  parseContentSignal,
  parseRobotsFile,
  parseRobotsLine,
  patternMatches,
  type ContentSignalValues,
  type Group,
  type RobotsFile,
  type Rule,
} from "../crawlers/robots.js";
import type { AiCrawlersReport, CrawlerAccess } from "../tools/check-ai-crawlers.js";
import { placeholdersIn, todo, type Patch, type PatchMap } from "./types.js";

/** The comment line when robots.txt blocks a training crawler. The patch does not change these blocks. */
export const TRAINING_NOTE = "# Training crawlers stay blocked.";

/** The maximum number of Content-Signal places in one patch. */
export const MAX_SIGNAL_PLACES = 20;

/** The maximum number of rules that the patch copies into the new group of one crawler. */
export const MAX_COPIED_RULES = 100;

/** The maximum length of the page path or of a rule pattern in the `apply` text. */
const MAX_PATH_SHOWN = 200;

/** The maximum number of groups with Content-Signal lines that the patch reads. */
const MAX_SIGNAL_GROUPS_READ = 1_000;

/** The Google crawlers that obey the Googlebot group when robots.txt has no group for them. */
const GOOGLEBOT_FAMILY_NOTE =
  " A new Googlebot group is also the group of Googlebot-Image, Googlebot-News and Googlebot-Video when robots.txt has no group for them.";

/** The maximum number of user agents that a Content-Signal comment names for one group. */
const MAX_AGENTS_SHOWN = 10;

/** The maximum length of one user agent in a comment. The value comes from the audited site. */
const MAX_AGENT_LENGTH = 100;

/**
 * The robots.txt patches for the failed checks of `crawlers`.
 * `robotsBody` is the text of robots.txt, or null when the caller does not have it.
 * `origin` is the origin of the audited site, for example `https://example.com`.
 */
export function robotsPatches(crawlers: AiCrawlersReport, robotsBody: string | null, origin: string): PatchMap {
  const state = crawlers.robotsTxt;
  if (state !== "found" && state !== "none") return {};
  const failed = new Set<CheckId>(crawlers.checks.filter((c) => c.score < 1).map((c) => c.id));
  const file = state === "found" && robotsBody !== null ? parseRobotsFile(robotsBody) : null;
  const ctx: AllowContext = {
    known: state === "none" || file !== null,
    trainingBlocked: crawlers.blocked.training.length > 0,
    byAgent: file ? groupsByAgent(file) : new Map(),
    signals: file && robotsBody !== null ? groupSignals(robotsBody, file) : new Map(),
    path: normalizePath(crawlers.path).slice(0, MAX_MATCH_PATH),
    verdicts: new Map(),
  };
  const out: PatchMap = {};
  let signalsInGroups = false;

  for (const [id, keep] of [
    ["crawlers.answer", (c: CrawlerAccess) => c.purpose === "answer" && c.weight > 0],
    ["crawlers.search", (c: CrawlerAccess) => c.purpose === "search"],
  ] as const) {
    if (!failed.has(id)) continue;
    const tokens = blockedTokens(crawlers.crawlers, keep);
    const result = tokens.length > 0 ? allowPatch(tokens, ctx) : null;
    if (!result) continue;
    out[id] = result.patch;
    signalsInGroups ||= result.signalChanged;
  }
  if (failed.has("crawlers.sitemap")) out["crawlers.sitemap"] = sitemapPatch(state, file, origin);
  if (failed.has("crawlers.content_signal") && state === "found") {
    const patch = contentSignalPatch(crawlers, signalsInGroups);
    if (patch) out["crawlers.content_signal"] = patch;
  }
  return out;
}

function blockedTokens(crawlers: readonly CrawlerAccess[], keep: (c: CrawlerAccess) => boolean): string[] {
  return crawlers.filter((c) => c.allowed === false && keep(c)).map((c) => c.token);
}

/**
 * Control characters and the Unicode line separators, except the line feed of the patch itself.
 * Agent names and Content-Signal values come from the site. Some parsers split lines on these characters,
 * so a hostile robots.txt could otherwise put a live rule into a comment line of the patch.
 */
const UNSAFE_IN_ROBOTS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g;

function patch(apply: string, content: string): Patch {
  const clean = (s: string) => s.replace(UNSAFE_IN_ROBOTS, " ");
  const safe = clean(content);
  return { kind: "robots.txt", apply: clean(apply), content: safe, placeholders: placeholdersIn(safe) };
}

/** "A", "A and B", "A, B and C". */
function listText(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** The groups of each lowercase user agent, in file order. One pass over the groups. */
function groupsByAgent(file: RobotsFile): Map<string, Group[]> {
  const out = new Map<string, Group[]>();
  for (const g of file.groups) {
    for (const a of new Set(g.agents)) {
      const list = out.get(a);
      if (list) list.push(g);
      else out.set(a, [g]);
    }
  }
  return out;
}

/**
 * The groups that a crawler obeys now (RFC 9309). These are the groups that name it, else the groups
 * of its fallback agent, else the `*` groups. For example, Applebot obeys the Googlebot groups.
 */
function currentGroups(byAgent: ReadonlyMap<string, Group[]>, token: string): Group[] {
  const t = token.toLowerCase();
  const fallback = FALLBACK_AGENT.get(t);
  return byAgent.get(t) ?? (fallback !== undefined ? byAgent.get(fallback) : undefined) ?? byAgent.get("*") ?? [];
}

/**
 * The Content-Signal values of each group. The function reads the lines again and makes the groups
 * in the same way as `parseRobotsFile`. Thus a group has the same index in the two results.
 */
function groupSignals(body: string, file: RobotsFile): Map<Group, ContentSignalValues> {
  const out = new Map<Group, ContentSignalValues>();
  let index = -1;
  let lastWasAgent = false;
  for (const rawLine of body.split(/\r\n|\r|\n/)) {
    const parsed = parseRobotsLine(rawLine);
    if (!parsed) continue;
    if (parsed.key === "user-agent") {
      if (index < 0 || !lastWasAgent) index++;
      lastWasAgent = true;
    } else if (parsed.key === "allow" || parsed.key === "disallow") {
      if (index >= 0) lastWasAgent = false;
    } else if (parsed.key === "content-signal" && index >= 0) {
      const group = file.groups[index];
      if (!group) continue;
      let target = out.get(group);
      if (!target) {
        if (out.size >= MAX_SIGNAL_GROUPS_READ) continue;
        target = Object.create(null) as ContentSignalValues;
        out.set(group, target);
      }
      parseContentSignal(parsed.value, target);
    }
  }
  return out;
}

/**
 * A rule that the new group does not copy. These are the blanket blocks `Disallow: /`, `Disallow: /*`,
 * `Disallow: *` and `Disallow: /*$`, and `Allow: /`, which the new group already has.
 * `Disallow: /$` blocks only the root path, so it is not a blanket block.
 */
export function isBlanket(r: Pick<Rule, "allow" | "pattern">): boolean {
  if (r.pattern === "/") return true;
  return !r.allow && (r.pattern === "/*" || r.pattern === "*" || r.pattern === "/*$");
}

/** The result of the rules of one group without the blanket blocks, for the audited path. */
interface Verdict {
  /** The length of the longest rule that matches the path, or -1. */
  length: number;
  allow: boolean;
  /** The pattern of the Disallow rule that wins, or null. */
  blocker: string | null;
}

interface AllowContext {
  known: boolean;
  trainingBlocked: boolean;
  byAgent: ReadonlyMap<string, Group[]>;
  signals: ReadonlyMap<Group, ContentSignalValues>;
  /** The normalized page path. */
  path: string;
  /** The verdict of each group. The function examines each group one time only. */
  verdicts: Map<Group, Verdict>;
}

function groupVerdict(g: Group, ctx: AllowContext): Verdict {
  const cached = ctx.verdicts.get(g);
  if (cached) return cached;
  const v: Verdict = { length: -1, allow: true, blocker: null };
  for (const r of g.rules) {
    if (isBlanket(r)) continue;
    const len = r.pattern.length;
    if (len < v.length || (len === v.length && v.allow)) continue;
    if (!patternMatches(r.pattern, ctx.path)) continue;
    v.allow = len === v.length ? v.allow || r.allow : r.allow;
    v.length = len;
    v.blocker = v.allow ? null : r.pattern;
  }
  ctx.verdicts.set(g, v);
  return v;
}

/**
 * The rule that blocks the path in the new group of a crawler, or null when the new group lets the
 * crawler read the path. The new group has `Allow: /`, so only a longer Disallow rule can block the path.
 */
function remainingBlocker(groups: readonly Group[], ctx: AllowContext): string | null {
  let length = 1;
  let allow = true;
  let blocker: string | null = null;
  for (const g of groups) {
    const v = groupVerdict(g, ctx);
    if (v.length > length) {
      length = v.length;
      allow = v.allow;
      blocker = v.blocker;
    } else if (v.length === length && v.allow) {
      allow = true;
      blocker = null;
    }
  }
  return allow ? null : blocker;
}

/** The merged Content-Signal values of the groups, with `ai-input=yes` in place of `ai-input=no`. */
function newGroupSignals(groups: readonly Group[], ctx: AllowContext): { values: ContentSignalValues | null; changed: boolean } {
  let values: ContentSignalValues | null = null;
  for (const g of groups) {
    const s = ctx.signals.get(g);
    if (!s) continue;
    values ??= Object.create(null) as ContentSignalValues;
    Object.assign(values, s);
  }
  return { values, changed: values?.["ai-input"] === "no" };
}

/**
 * The new group of one crawler. It has `Allow: /` and the Content-Signal values of its current groups.
 * It also has a copy of the rules that the crawler obeys now, without the blanket blocks. The longest rule wins, so a rule such
 * as `Disallow: /admin` stays in force.
 */
function allowGroup(token: string, groups: readonly Group[], ctx: AllowContext): { text: string; copied: number; signalChanged: boolean } {
  const copy: Rule[] = [];
  let truncated = false;
  for (const g of groups) {
    for (const r of g.rules) {
      if (isBlanket(r)) continue;
      if (copy.length >= MAX_COPIED_RULES) {
        truncated = true;
        break;
      }
      copy.push(r);
    }
    if (truncated) break;
  }
  const signals = newGroupSignals(groups, ctx);
  const lines = [`User-agent: ${token}`];
  if (signals.values) lines.push(signalLine(signals.values));
  lines.push("Allow: /");
  for (const r of copy) lines.push(`${r.allow ? "Allow" : "Disallow"}: ${r.pattern}`);
  if (truncated) lines.push(`# The patch copies only the first ${MAX_COPIED_RULES} rules of the current group.`);
  return { text: lines.join("\n"), copied: copy.length, signalChanged: signals.changed };
}

function shorten(text: string): string {
  return text.length > MAX_PATH_SHOWN ? `${text.slice(0, MAX_PATH_SHOWN - 1)}…` : text;
}

/**
 * One group for each token. The group has `Allow: /` and a copy of the rules that the crawler obeys now,
 * without the blanket blocks. A crawler obeys the group that names it, so the new group replaces the
 * `*` group for this crawler. When robots.txt already names a token, the patch tells the user to
 * replace that group, because two groups for one crawler merge their rules.
 * The patch leaves out a crawler when a copied rule still blocks the page. The site must decide about that rule.
 * The function gives null when it leaves out all crawlers.
 */
function allowPatch(tokens: string[], ctx: AllowContext): { patch: Patch; signalChanged: boolean } | null {
  let copied = 0;
  let signalChanged = false;
  const kept: string[] = [];
  const groups: string[] = [];
  const leftOut: string[] = [];
  for (const t of tokens) {
    const current = currentGroups(ctx.byAgent, t);
    const blocker = remainingBlocker(current, ctx);
    if (blocker !== null) {
      leftOut.push(
        `The patch leaves out ${t}, because the rule \`Disallow: ${shorten(blocker)}\` blocks ${shorten(ctx.path)}. Edit that rule if ${t} must read the page.`,
      );
      continue;
    }
    const g = allowGroup(t, current, ctx);
    copied += g.copied;
    signalChanged ||= g.signalChanged;
    kept.push(t);
    groups.push(g.text);
  }
  if (kept.length === 0) return null;
  const content = `${ctx.trainingBlocked ? `${TRAINING_NOTE}\n` : ""}${groups.join("\n\n")}\n`;
  const notes = [
    ...(copied > 0 ? ["The new groups copy the current rules of each crawler, so examine them before you publish the file."] : []),
    ...(signalChanged ? ["The Content-Signal line of each new group has ai-input=yes in place of ai-input=no."] : []),
    ...leftOut,
  ];
  const tail = `${notes.map((n) => ` ${n}`).join("")}${kept.includes("Googlebot") ? GOOGLEBOT_FAMILY_NOTE : ""}`;
  return { patch: patch(`${firstStep(kept, ctx)}${tail}`, content), signalChanged };
}

/** The first sentence of the `apply` text: where the groups go, and which current groups to remove. */
function firstStep(tokens: readonly string[], ctx: AllowContext): string {
  if (!ctx.known) return "Add these groups to /robots.txt, and remove the old group of each crawler if the file has one.";
  const sharedOf = (t: string) => ctx.byAgent.get(t.toLowerCase())?.some((g) => new Set(g.agents).size > 1);
  const alone = tokens.filter((t) => sharedOf(t) === false);
  const shared = tokens.filter((t) => sharedOf(t) === true);
  if (alone.length === 0 && shared.length === 0) return "Add these groups to /robots.txt.";
  const steps = [
    ...(alone.length ? [`remove the current group of ${listText(alone)}`] : []),
    ...(shared.length ? [`remove the User-agent line of ${listText(shared)} from the group that names more crawlers`] : []),
  ];
  return `In /robots.txt, ${steps.join(", ")}, then add these groups.`;
}

/** The origin as `https://host[:port]`, or null when the value is not an http(s) origin. */
function cleanOrigin(origin: string): string | null {
  try {
    const u = new URL(origin);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
}

function sitemapPlaceholder(origin: string): string {
  const o = cleanOrigin(origin);
  return todo(o ? `the absolute URL of your sitemap, for example ${o}/sitemap.xml` : "the absolute URL of your sitemap");
}

/**
 * A `Sitemap:` line with a placeholder. When the site has no robots.txt (`none`, also a soft 404),
 * the patch is a full minimal robots.txt that allows all crawlers.
 */
function sitemapPatch(state: "found" | "none", file: RobotsFile | null, origin: string): Patch {
  const line = `Sitemap: ${sitemapPlaceholder(origin)}\n`;
  if (state === "none") {
    return patch(
      "Create /robots.txt as a plain-text file (Content-Type: text/plain) with this content.",
      `User-agent: *\nAllow: /\n\n${line}`,
    );
  }
  if (file && file.sitemaps.length > 0) {
    return patch("Replace the Sitemap lines in /robots.txt with this line, and use an absolute URL.", line);
  }
  return patch("Add this line to /robots.txt.", line);
}

/** The signals in their original order, with `ai-input=yes`. */
function signalLine(values: ContentSignalValues): string {
  const pairs = Object.keys(values).map((k) => `${k}=${k === "ai-input" ? "yes" : values[k]}`);
  return `Content-Signal: ${pairs.join(", ")}`;
}

/** The user agents of a group for a comment line, with the token spelling of the registry. */
function agentsText(agents: readonly string[], spelling: ReadonlyMap<string, string>): string {
  const shown = agents.slice(0, MAX_AGENTS_SHOWN).map((a) => spelling.get(a) ?? a.slice(0, MAX_AGENT_LENGTH));
  return agents.length > MAX_AGENTS_SHOWN ? `${shown.join(", ")} and ${agents.length - MAX_AGENTS_SHOWN} more` : shown.join(", ");
}

/**
 * The Content-Signal lines that replace each line with `ai-input=no` for an answer crawler.
 * Each line keeps the other signals of its place, for example `ai-train=no`.
 */
function contentSignalPatch(crawlers: AiCrawlersReport, signalsInGroups: boolean): Patch | null {
  const signals = crawlers.contentSignals;
  if (!signals) return null;
  const spelling = new Map(crawlers.crawlers.map((c) => [c.token.toLowerCase(), c.token]));
  const answerAgents = new Set(
    crawlers.crawlers.filter((c) => c.purpose === "answer" || c.weight > 0).map((c) => c.token.toLowerCase()),
  );
  const parts: string[] = [];
  if (signals.global?.["ai-input"] === "no") {
    parts.push(`# Above the first User-agent line:\n${signalLine(signals.global)}`);
  }
  for (const g of signals.groups) {
    if (parts.length >= MAX_SIGNAL_PLACES) break;
    if (g.signals["ai-input"] !== "no") continue;
    if (!g.agents.some((a) => a === "*" || answerAgents.has(a))) continue;
    parts.push(`# In the group for ${agentsText(g.agents, spelling)}:\n${signalLine(g.signals)}`);
  }
  if (parts.length === 0) return null;
  return patch(
    "In /robots.txt, replace the Content-Signal lines at each place below with the line under its comment." +
      (signalsInGroups ? " The new groups of the crawlers.answer and crawlers.search patches already have ai-input=yes." : ""),
    `${parts.join("\n\n")}\n`,
  );
}
