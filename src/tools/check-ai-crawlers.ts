import { AuditError, BROWSER_USER_AGENT, fetchText, looksLikeHtml, normalizeUrl, type FetchContext, type FetchResult } from "../http.js";
import { check, findingsFrom, type Check, type Finding } from "../types.js";
import { ANSWER_CRAWLERS, BOTS, USER_FETCHERS_NOTE, answerSurface, answerWeight, type Bot, type BotPurpose } from "../crawlers/bots.js";
import { MAX_MATCH_PATH, MAX_PATTERN_LENGTH, MAX_RULES, ROBOTS_FETCH, parseRobotsFile, pathCut, robotsAccess, type ContentSignals, type RobotsFile } from "../crawlers/robots.js";
import { analyzeBotProbe, probeBotAccess, type BotProbe, type ProbeOptions } from "../crawlers/firewall.js";

/**
 * The `check_ai_crawlers` tool: robots.txt access for search engines and AI crawlers, and a
 * user-agent probe for bot blocks in a firewall or CDN.
 * The bot registry is in `crawlers/bots.ts`, the robots.txt parser in `crawlers/robots.ts` and the
 * probe in `crawlers/firewall.ts`. This module assembles the report and the checks.
 */


export const MAX_SITEMAPS_REPORTED = 10;

export interface CrawlerAccess extends Bot {
  /** false = blocked, true = allowed, null = unknown (the server refused robots.txt to the tool). */
  allowed: boolean | null;
  /** The weight of the bot in the `crawlers.answer` score (see `ANSWER_CRAWLERS`). 0 for a bot that the score does not include. */
  weight: number;
}

export interface AiCrawlersReport {
  robotsUrl: string;
  /**
   * - `found`: the tool parsed the rules.
   * - `none`: 4xx, for example 404 or 410. Crawlers can then fetch all paths.
   * - `refused`: 401, 403 or 418 to the tool and to a browser user agent. Bot protection often
   *   sends these statuses to unknown clients, so the rules for real crawlers are unknown.
   * - `unreachable`: 5xx, 429 or a network error. Crawlers wait, or assume that robots.txt
   *   disallows all paths (Google does this for 429).
   */
  robotsTxt: "found" | "none" | "refused" | "unreachable";
  /** The HTTP status of robots.txt for the tool's user agent, or null after a network error. */
  robotsStatus: number | null;
  /**
   * "browser" when the server refused robots.txt to the tool, and a second request with a
   * browser user agent got the file. The report then uses that file.
   */
  robotsFetchedAs?: "browser";
  path: string;
  crawlers: CrawlerAccess[];
  blocked: { search: string[]; answer: string[]; user: string[]; training: string[] };
  /** The `Sitemap:` URLs in robots.txt, a maximum of `MAX_SITEMAPS_REPORTED`. */
  sitemaps: string[];
  /** The number of valid `Sitemap:` URLs (without duplicates). It can be larger than `sitemaps.length`. */
  sitemapCount: number;
  /** The `Content-Signal` lines of robots.txt. Only `ai-input=no` for an answer crawler adds a check. */
  contentSignals: ContentSignals | null;
  /**
   * The number of robots.txt rules that the parser dropped (see `MAX_RULES` and `MAX_PATTERN_LENGTH`).
   * The report has this field only when the number is more than 0.
   */
  robotsRulesDropped?: number;
  /** The result of the user-agent probe, when the caller ran it (see `probeBotAccess`). */
  firewall?: BotProbe;
  note: string;
  checks: Check[];
  findings: Finding[];
}

/** The credit of `crawlers.content_signal` when robots.txt sets `ai-input=no` for an answer crawler. */
export const AI_INPUT_NO_SCORE = 0.5;

/**
 * The statuses with which bot protection often refuses an unknown client. RFC 9309 calls a 4xx
 * robots.txt "unavailable" (all paths allowed), but these statuses go to this tool, not to real
 * crawlers. Thus they do not tell the rules for real crawlers. 429 is not in the list: RFC 9309
 * and Google treat it as "unreachable", the same as 5xx.
 */
export const REFUSED_STATUSES: ReadonlySet<number> = new Set([401, 403, 418]);

/**
 * The credit of `crawlers.search` and `crawlers.answer` when the server refuses robots.txt to
 * the tool. The access is unknown, not proven blocked, so the credit is partial.
 */
export const REFUSED_SCORE = 0.75;

/** A robots.txt response. `retriedFrom` is the first status when a second request with a browser user agent got the file. */
export type RobotsResponse = FetchResult & { retriedFrom?: number };

export function analyzeAiCrawlers(pageUrl: string, res: RobotsResponse | AuditError, probe?: BotProbe): AiCrawlersReport {
  const u = normalizeUrl(pageUrl);
  const robotsUrl = `${u.origin}/robots.txt`;
  const path = `${u.pathname}${u.search}`;

  const state = robotsState(res);
  const file: RobotsFile =
    state === "found" && !(res instanceof AuditError)
      ? parseRobotsFile(res.body)
      : { groups: [], droppedRules: 0, sitemaps: [], contentSignals: null };
  const status = res instanceof AuditError ? null : (res.retriedFrom ?? res.status);
  const retried = !(res instanceof AuditError) && res.retriedFrom !== undefined;

  const allows = robotsAccess(file.groups, path);
  const crawlers: CrawlerAccess[] = BOTS.map((b) => ({
    ...b,
    allowed: state === "unreachable" ? false : state === "refused" ? null : allows(b.token),
    weight: answerWeight(b),
  }));
  const blockedOf = (p: BotPurpose) => crawlers.filter((c) => c.purpose === p && c.allowed === false).map((c) => c.token);
  const blocked = {
    search: blockedOf("search"),
    answer: blockedOf("answer"),
    user: blockedOf("user"),
    training: blockedOf("training"),
  };
  const total = (p: BotPurpose) => BOTS.filter((b) => b.purpose === p).length;
  const sitemaps = file.sitemaps.filter(isHttpUrl);

  const checks: Check[] =
    state === "unreachable"
      ? [
          check(
            "crawlers.robots_reachable",
            false,
            `robots.txt is unreachable (${res instanceof AuditError ? res.code : `HTTP ${res.status}`}).`,
            "Make /robots.txt return 200 (or 404). RFC 9309 tells crawlers to treat a 5xx robots.txt as “disallow everything”.",
          ),
          check(
            "crawlers.answer",
            false,
            "While robots.txt is unreachable, search and AI answer-engine crawlers must assume that robots.txt disallows the whole site.",
            "Make /robots.txt available (see above). Then Googlebot, Bingbot, OAI-SearchBot, Claude-SearchBot, PerplexityBot and the other answer crawlers can fetch and cite this page.",
          ),
        ]
      : state === "refused"
        ? refusedChecks(status ?? 0)
        : [
            check(
              "crawlers.search",
              1 - blocked.search.length / total("search"),
              blocked.search.length ? `robots.txt blocks ${blocked.search.join(", ")}.` : "robots.txt allows all search crawlers.",
              searchFix(blocked.search),
            ),
            answerCheck(crawlers),
            check(
              "crawlers.sitemap",
              sitemaps.length > 0,
              sitemapMessage(state, sitemaps.length, file.sitemaps.length, isSoft404(res)),
              isSoft404(res)
                ? "Serve a plain-text /robots.txt (Content-Type: text/plain) with a line such as `Sitemap: https://example.com/sitemap.xml`. Use an absolute URL."
                : "Add a line such as `Sitemap: https://example.com/sitemap.xml` to robots.txt. Use an absolute URL. All crawlers that read robots.txt can then find the sitemap.",
            ),
          ];

  if (state === "found") {
    const signal = contentSignalCheck(file.contentSignals);
    if (signal) checks.push(signal);
  }
  if (probe) checks.push(analyzeBotProbe(probe));

  return {
    robotsUrl,
    robotsTxt: state,
    robotsStatus: status,
    ...(retried ? { robotsFetchedAs: "browser" as const } : {}),
    path,
    crawlers,
    blocked,
    sitemaps: sitemaps.slice(0, MAX_SITEMAPS_REPORTED),
    sitemapCount: sitemaps.length,
    contentSignals: file.contentSignals,
    ...(file.droppedRules > 0 ? { robotsRulesDropped: file.droppedRules } : {}),
    ...(probe ? { firewall: probe } : {}),
    note: [
      ...(retried ? [retriedNote(status ?? 0)] : []),
      ...(state === "refused" ? [REFUSED_NOTE] : []),
      ...(file.droppedRules > 0 ? [droppedRulesNote(file.droppedRules)] : []),
      ...(state === "found" && pathCut(path) ? [LONG_PATH_NOTE] : []),
      USER_FETCHERS_NOTE,
    ].join(" "),
    checks,
    findings: findingsFrom(checks),
  };
}

/**
 * The state of robots.txt (RFC 9309, section 2.3.1):
 * - 2xx: `found`.
 * - 401, 403 and 418: `refused` (see `REFUSED_STATUSES`).
 * - 429, 5xx and network errors: `unreachable`.
 * - Other 4xx, for example 404 and 410: `none`.
 */
export function robotsState(res: RobotsResponse | AuditError): AiCrawlersReport["robotsTxt"] {
  if (res instanceof AuditError || res.status >= 500 || res.status === 429) return "unreachable";
  if (REFUSED_STATUSES.has(res.status)) return "refused";
  if (res.status >= 400 || isSoft404(res)) return "none";
  return "found";
}

/**
 * True when the server sends an HTML page with HTTP 200 for /robots.txt, for example the catch-all
 * route of a single-page app. Crawlers find no rules in it, so the site has no robots.txt.
 */
export function isSoft404(res: RobotsResponse | AuditError): boolean {
  return !(res instanceof AuditError) && res.status < 400 && looksLikeHtml(res.body);
}

/** The checks when the server refuses robots.txt to the tool. The access of real crawlers is unknown. */
function refusedChecks(status: number): Check[] {
  const refused = `The server refused robots.txt to this tool (HTTP ${status}). The rules for real crawlers are unknown.`;
  const fix =
    "Make sure that /robots.txt returns 200 to Googlebot, Bingbot and the AI answer crawlers. " +
    "Test it with the robots.txt report in Google Search Console. Bot protection that refuses unknown clients can also refuse real crawlers.";
  return [
    check("crawlers.search", REFUSED_SCORE, `${refused} The tool cannot tell if search crawlers have access.`, fix),
    check("crawlers.answer", REFUSED_SCORE, `${refused} The tool cannot tell if AI answer-engine crawlers have access.`, fix),
  ];
}

/** Why the crawler list shows no rules when the server refused robots.txt. */
export const REFUSED_NOTE =
  "The server refused robots.txt to the tool and to a browser user agent. The crawler list shows no rules, " +
  "but the real rules can block some crawlers.";

/** The note when a second request with a browser user agent got robots.txt. */
export function retriedNote(status: number): string {
  return (
    `The server refused robots.txt to this tool (HTTP ${status}). A second request with a browser user agent got the file, ` +
    "and the report uses it. Real crawlers can get different rules."
  );
}

/** Why the result can be incorrect when the path is longer than the part that the matcher reads. */
export const LONG_PATH_NOTE =
  `The URL path and query have more than ${MAX_MATCH_PATH} characters. The tool compared the robots.txt rules ` +
  `with the first ${MAX_MATCH_PATH} characters only, so the access results can be incorrect for this URL.`;

/** Why the result can be incomplete when the parser dropped rules. */
export function droppedRulesNote(dropped: number): string {
  return (
    `The tool ignored ${dropped} robots.txt rule${dropped === 1 ? "" : "s"}: it keeps a maximum of ${MAX_RULES} rules ` +
    `with a maximum of ${MAX_PATTERN_LENGTH} characters each. The access results can be incorrect for these rules.`
  );
}

/**
 * The weighted share of answer crawlers that robots.txt allows. The share includes each crawler
 * with a weight above 0: the `answer` group, and Googlebot and Bingbot (see `ANSWER_CRAWLERS`).
 */
export function answerShare(crawlers: ReadonlyArray<Pick<CrawlerAccess, "allowed" | "weight">>): number {
  let total = 0;
  let allowed = 0;
  for (const c of crawlers) {
    if (c.weight <= 0) continue;
    total += c.weight;
    if (c.allowed) allowed += c.weight;
  }
  return total === 0 ? 1 : allowed / total;
}

/** "A", "A and B", "A, B and C". */
function listText(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** The `crawlers.answer` check, for a robots.txt that is `found` or `none`. */
function answerCheck(crawlers: readonly CrawlerAccess[]): Check {
  const weighted = crawlers.filter((c) => c.weight > 0);
  const lost = weighted.filter((c) => c.allowed === false);
  const totalWeight = weighted.reduce((s, c) => s + c.weight, 0);
  const lostWeight = lost.reduce((s, c) => s + c.weight, 0);
  const tokens = lost.map((c) => c.token);
  const surfaces = listText(lost.map((c) => answerSurface(c.token)));
  const message = lost.length
    ? `robots.txt blocks ${listText(tokens)}: ${lostWeight} of ${totalWeight} answer-crawler weight. ` +
      `These answer surfaces then cannot use the page: ${surfaces}. The weights are a judgement of the reach of each answer surface.`
    : "robots.txt allows all search and AI answer-engine crawlers.";
  return check(
    "crawlers.answer",
    answerShare(crawlers),
    message,
    `Allow ${tokens.join(", ")} in robots.txt. These crawlers fetch pages for ${surfaces}. ` +
      "If the block is a licensing decision, keep it: the score only shows the reach that the block costs. " +
      "You can keep the block on training crawlers, for example GPTBot.",
  );
}

/**
 * The places in robots.txt where `Content-Signal` sets `ai-input=no` for an answer crawler.
 * A place is `global`, `*` or the lowercase token of an answer crawler (see `ANSWER_CRAWLERS`).
 */
export function aiInputDenials(signals: ContentSignals | null): string[] {
  if (!signals) return [];
  const answerTokens = new Set(
    BOTS.filter((b) => b.purpose === "answer" || Object.hasOwn(ANSWER_CRAWLERS, b.token)).map((b) => b.token.toLowerCase()),
  );
  const where = new Set<string>();
  if (signals.global?.["ai-input"] === "no") where.add("global");
  for (const g of signals.groups) {
    if (g.signals["ai-input"] !== "no") continue;
    for (const a of g.agents) if (a === "*" || answerTokens.has(a)) where.add(a);
  }
  return [...where];
}

/**
 * The `crawlers.content_signal` check, only when robots.txt sets `ai-input=no` for answer crawlers.
 * The function gives null for `ai-input=yes` or no value. The value `ai-train=no` is a valid choice, so it gives no check.
 * The score is `AI_INPUT_NO_SCORE`, not 0: no answer engine has said that it obeys `Content-Signal`.
 */
function contentSignalCheck(signals: ContentSignals | null): Check | null {
  const where = aiInputDenials(signals);
  if (where.length === 0) return null;
  const places = where.map((w) => (w === "global" ? "all agents" : w === "*" ? "the * group" : w)).join(", ");
  return check(
    "crawlers.content_signal",
    AI_INPUT_NO_SCORE,
    `The robots.txt Content-Signal line sets ai-input=no (${places}). The site tells AI systems not to use its content as input for answers. ` +
      `No answer engine has said that it obeys Content-Signal, so the credit is ${AI_INPUT_NO_SCORE}, not 0.`,
    "Remove ai-input=no from the Content-Signal lines in robots.txt if the site must appear in AI answers. You can keep ai-train=no.",
  );
}

function searchFix(blocked: string[]): string {
  const base = `Allow ${blocked.join(", ")} in robots.txt. A block on search crawlers also removes the site from AI Overviews and Copilot.`;
  return blocked.includes("Bingbot") ? `${base} The Bing index supplies Microsoft Copilot and other answer engines.` : base;
}

function sitemapMessage(state: AiCrawlersReport["robotsTxt"], valid: number, lines: number, soft404: boolean): string {
  if (valid > 0) return `robots.txt declares ${valid} sitemap URL${valid === 1 ? "" : "s"}.`;
  if (soft404) return "/robots.txt returns an HTML page with HTTP 200 (probably a soft 404), so the site has no robots.txt and no file declares a sitemap.";
  if (state === "none") return "The site has no robots.txt, so no file declares a sitemap.";
  if (lines > 0) return "The Sitemap lines in robots.txt do not contain an absolute http(s) URL.";
  return "robots.txt has no Sitemap line.";
}

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Fetch robots.txt for `origin`. When the server refuses the tool's user agent (see `REFUSED_STATUSES`),
 * send the request again with BROWSER_USER_AGENT. The function uses the second response only when it is
 * a 200 plain-text file. Otherwise it gives the first response. It gives an `AuditError` for a network error.
 */
export async function fetchRobotsTxt(origin: string, ctx: FetchContext = {}): Promise<RobotsResponse | AuditError> {
  const url = `${origin}/robots.txt`;
  const first = await fetchText(url, { ...ROBOTS_FETCH, ...ctx }).catch(auditErrorOnly);
  if (first instanceof AuditError || !REFUSED_STATUSES.has(first.status)) return first;
  const second = await fetchText(url, { ...ROBOTS_FETCH, ...ctx, userAgent: BROWSER_USER_AGENT }).catch(auditErrorOnly);
  if (second instanceof AuditError || second.status !== 200 || !isPlainText(second)) return first;
  return { ...second, retriedFrom: first.status };
}

function auditErrorOnly(e: unknown): AuditError {
  if (e instanceof AuditError) return e;
  throw e;
}

/** A text/plain response, or a response without a content type that is not HTML. A bot challenge page is HTML. */
function isPlainText(r: FetchResult): boolean {
  const ct = r.contentType.toLowerCase();
  if (ct === "") return !looksLikeHtml(r.body);
  return ct.startsWith("text/plain");
}

export async function checkAiCrawlers(url: string, ctx: FetchContext = {}, probeOptions: ProbeOptions = {}): Promise<AiCrawlersReport> {
  const origin = normalizeUrl(url).origin;
  const [res, probe] = await Promise.all([fetchRobotsTxt(origin, ctx), probeBotAccess(url, ctx, probeOptions)]);
  return analyzeAiCrawlers(url, res, probe);
}
