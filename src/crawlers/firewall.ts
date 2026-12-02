import { AuditError, BROWSER_USER_AGENT, fetchText, looksLikeHtml, type FetchContext, type FetchResult, type PageResult } from "../http.js";
import { edgeInfo, type EdgeName } from "./edge.js";
import { check, type Check } from "../types.js";

/**
 * The firewall and CDN probe. It requests the page with the user agents of AI crawlers.
 * Then it compares each response with the response to the normal user agent of the server.
 */

/**
 * The user agents of the probe. Each string is the user agent that the vendor documents.
 * Anthropic documents the token of Claude-SearchBot, not a full string. The string here uses the
 * same format as the documented ClaudeBot string.
 *
 * The probe does not send Googlebot. A firewall correctly blocks a Googlebot user agent that does
 * not come from a Google IP address, so a Googlebot block is not a problem.
 */
export const PROBE_USER_AGENTS: ReadonlyArray<{ token: string; userAgent: string }> = [
  {
    token: "OAI-SearchBot",
    userAgent:
      "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot",
  },
  {
    token: "Claude-SearchBot",
    userAgent:
      "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +https://www.anthropic.com)",
  },
  {
    token: "PerplexityBot",
    userAgent:
      "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)",
  },
];

/** The probe reads only the start of the page. That is enough to find a challenge page. */
export const PROBE_FETCH = { maxBytes: 64 * 1024, truncate: true } as const;

/**
 * Status codes that a firewall or CDN gives to a bot that it blocks. HTTP 402 is the response of
 * Cloudflare Pay Per Crawl. HTTP 429 and 503 are not in the set. The probe sends its requests at
 * the same time, so a rate limit or an overloaded server is not proof of a bot block.
 * A 503 response is a block only when it is a challenge page.
 */
export const BLOCK_STATUSES: ReadonlySet<number> = new Set([401, 402, 403]);

/** The probe examines this many characters at the start of the body for challenge markers. */
const CHALLENGE_SCAN_CHARS = 2048;
const CHALLENGE_MARKERS = ["just a moment", "attention required", "captcha"];

export const FIREWALL_NOTE =
  "This test changes only the user agent. Real crawlers often get verification by IP address, " +
  "so a real crawler can get a different result in both directions.";

/** The probe uses only the user agent, so the GEO score does not include its result. */
export const FIREWALL_SCORE_NOTE =
  "The result is based on the user agent only. The report shows the result, but the GEO score does not include it.";

/** `ok` = the bot got the page, `blocked` = a block status or a challenge page, `unknown` = no conclusion. */
export type ProbeOutcome = "ok" | "blocked" | "unknown";

export interface BotProbeResult {
  token: string;
  userAgent: string;
  /** The HTTP status, or null after a network error. */
  status: number | null;
  outcome: ProbeOutcome;
  /** Why the probe gave this outcome. */
  reason: string;
  /** The interpretation of the outcome with the control requests. Present only when the control requests ran. */
  assessment?: Assessment;
  /** Why the assessment has this value. */
  assessmentReason?: string;
}

/**
 * The interpretation of a bot outcome with the control requests:
 * - `likely-blocked`: only the crawler name gets a block, and no known bot protection service is in front of the site.
 * - `possibly-blocked`: only the crawler name gets a block, but a bot protection service is in front of the site.
 *   The service can block the copied user agent and let the real crawler through.
 * - `likely-false-alarm`: a made-up bot name also gets a block. The site blocks all clients that call themselves bots.
 *   Such protection usually lets real crawlers through after it checks their IP address.
 * - `likely-ok`: the crawler name gets the page.
 * - `inconclusive`: the requests give no usable comparison.
 */
export type Assessment = "likely-blocked" | "possibly-blocked" | "likely-false-alarm" | "likely-ok" | "inconclusive";

/** The result of one control request. */
export interface ControlResult {
  userAgent: string;
  status: number | null;
  outcome: ProbeOutcome;
}

/** The two control requests: a normal browser and a bot name that no site knows. */
export interface ControlProbe {
  browser: ControlResult;
  unknownBot: ControlResult;
}

export interface BotProbe {
  url: string;
  /** The response to the normal user agent of the server. */
  baseline: { status: number | null; error?: string };
  bots: BotProbeResult[];
  /** The CDN or bot protection service in front of the site, from the response headers. Null when unknown. */
  edge?: EdgeName | null;
  /**
   * "browser" when the site blocked the normal user agent of this tool, and the control request with a browser
   * user agent got the page. The outcomes then compare each crawler with the browser response.
   */
  baselineFrom?: "browser";
  /** The control requests. Present only when the caller asked for them and they ran. */
  controls?: ControlProbe;
  /** Why the control requests did not run, when the caller asked for them. */
  controlsSkipped?: string;
  note: string;
}

/** The options of the probe. */
export interface ProbeOptions {
  /**
   * True: also send the two control requests (a browser and an unknown bot) and assess each result.
   * The user must ask for this. It adds two requests to the site.
   */
  controls?: boolean;
  /**
   * When it is set, the control requests do not run, and the report gives this text as the reason.
   * The server sets it when the user configured a verified source (access logs or a vendor fetch).
   */
  skipControlsReason?: string;
}

/** The user agent of the unknown-bot control request. The name is not on any known bot list. */
export const UNKNOWN_BOT_USER_AGENT = "Mozilla/5.0 (compatible; AuditControlBot/1.0; +https://example.com/bot)";

/** The control requests that `probeBotAccess` sends after the crawler requests, in this order. */
export const CONTROL_USER_AGENTS = { browser: BROWSER_USER_AGENT, unknownBot: UNKNOWN_BOT_USER_AGENT } as const;

/**
 * Fetch a page with a given user agent, for the bot probe. The function never throws. It
 * returns the error as a value.
 */
export async function fetchAsBot(
  url: string,
  userAgent: string | undefined,
  ctx: FetchContext = {},
): Promise<FetchResult | AuditError> {
  try {
    return await fetchText(url, { ...PROBE_FETCH, ...ctx, ...(userAgent !== undefined ? { userAgent } : {}) });
  } catch (err) {
    if (err instanceof AuditError) return err;
    const reason = err instanceof Error ? err.message : String(err);
    return new AuditError("NETWORK_ERROR", `Could not fetch ${url}: ${reason}`, { url, reason });
  }
}

/**
 * Fetch the page once with the normal user agent and once for each user agent in
 * `PROBE_USER_AGENTS`. All requests run at the same time. The function never throws.
 */
export async function probeBotAccess(pageUrl: string, ctx: FetchContext = {}, opts: ProbeOptions = {}): Promise<BotProbe> {
  const [baseline, ...bots] = await Promise.all([
    fetchAsBot(pageUrl, undefined, ctx),
    ...PROBE_USER_AGENTS.map((b) => fetchAsBot(pageUrl, b.userAgent, ctx)),
  ]);
  const probe = buildBotProbe(pageUrl, baseline as FetchResult | AuditError, bots);
  return withControls(probe, baseline as FetchResult | AuditError, bots, pageUrl, ctx, opts);
}

/**
 * Add the control requests to a probe, when the options ask for them. The control requests run
 * after the crawler requests, so that a rate limit on parallel requests has less effect.
 * The function never throws.
 */
export async function withControls(
  probe: BotProbe,
  baseline: FetchResult | AuditError,
  botResponses: ReadonlyArray<FetchResult | AuditError>,
  pageUrl: string,
  ctx: FetchContext,
  opts: ProbeOptions,
): Promise<BotProbe> {
  if (!opts.controls) return probe;
  if (opts.skipControlsReason) return { ...probe, controlsSkipped: opts.skipControlsReason };
  const [browser, unknownBot] = await Promise.all([
    fetchAsBot(pageUrl, CONTROL_USER_AGENTS.browser, ctx),
    fetchAsBot(pageUrl, CONTROL_USER_AGENTS.unknownBot, ctx),
  ]);
  return applyControls(probe, baseline, botResponses, browser, unknownBot);
}

/** Assess each bot result with the control responses. The function has no side effects, so tests can give fake responses. */
export function applyControls(
  probe: BotProbe,
  baseline: FetchResult | AuditError,
  botResponses: ReadonlyArray<FetchResult | AuditError>,
  browserRes: FetchResult | AuditError,
  unknownRes: FetchResult | AuditError,
): BotProbe {
  // Some sites block the user agent of this tool. Then the browser control is the baseline, when it got a normal page.
  const useBrowser = !isUsableBaseline(baseline) && isUsableBaseline(browserRes);
  const reference = useBrowser ? browserRes : baseline;
  if (useBrowser) probe = { ...buildBotProbe(probe.url, browserRes, botResponses), baseline: probe.baseline, baselineFrom: "browser" };
  const control = (userAgent: string, r: FetchResult | AuditError): ControlResult => ({
    userAgent,
    status: r instanceof AuditError ? null : r.status,
    outcome: r === reference ? "ok" : classifyBotResponse(reference, r).outcome,
  });
  const controls: ControlProbe = {
    browser: control(CONTROL_USER_AGENTS.browser, browserRes),
    unknownBot: control(CONTROL_USER_AGENTS.unknownBot, unknownRes),
  };
  const edge = probe.edge ?? edgeOf(browserRes) ?? edgeOf(unknownRes);
  return {
    ...probe,
    edge,
    controls,
    bots: probe.bots.map((b) => ({ ...b, ...assessBot(b, controls, edge) })),
  };
}

/** True when a response is a 2xx page that is not a challenge page, so the probe can compare other responses with it. */
function isUsableBaseline(r: FetchResult | AuditError): r is FetchResult {
  return !(r instanceof AuditError) && r.status >= 200 && r.status < 300 && !isCfChallenge(r) && challengeMarker(r.body) === null;
}

function edgeOf(r: FetchResult | AuditError): EdgeName | null {
  return r instanceof AuditError ? null : (r.edge ?? null);
}

/** Interpret one bot outcome with the control results. See `Assessment`. */
export function assessBot(
  bot: Pick<BotProbeResult, "outcome">,
  controls: ControlProbe,
  edge: EdgeName | null | undefined,
): { assessment: Assessment; assessmentReason: string } {
  const service = edge ? edgeInfo(edge) : null;
  if (bot.outcome === "unknown") {
    return { assessment: "inconclusive", assessmentReason: "The crawler request gave no conclusion." };
  }
  if (controls.browser.outcome !== "ok") {
    return {
      assessment: "inconclusive",
      assessmentReason: "The browser control request did not get the page. The site can block the network of this tool, not only bots.",
    };
  }
  if (bot.outcome === "ok") {
    return {
      assessment: "likely-ok",
      assessmentReason:
        "The crawler name gets the page. A block by IP address is still possible, but it is not frequent.",
    };
  }
  if (controls.unknownBot.outcome === "blocked") {
    return {
      assessment: "likely-false-alarm",
      assessmentReason: `A made-up bot name also gets a block, so the ${service ? `${service.label} ` : ""}bot protection blocks all clients that call themselves bots. Such protection usually lets real crawlers through after it checks their IP address, but this test cannot prove it. Use verify_crawler_access with your access logs to be sure.`,
    };
  }
  if (controls.unknownBot.outcome !== "ok") {
    return { assessment: "inconclusive", assessmentReason: "The unknown-bot control request gave no conclusion." };
  }
  if (service?.verifiesBots) {
    return {
      assessment: "possibly-blocked",
      assessmentReason: `Only the crawler name gets a block. ${service.label} can identify real crawlers by IP address. Thus the block can be a rule against this crawler, or a protection against a copied user agent that lets the real crawler through.`,
    };
  }
  return {
    assessment: "likely-blocked",
    assessmentReason:
      "Only the crawler name gets a block, and a made-up bot name gets the page. A rule against this crawler name usually also blocks the real crawler.",
  };
}

/** Classify the responses of a probe. The function has no side effects, so tests can give fake responses. */
export function buildBotProbe(
  pageUrl: string,
  baseline: PageResult | AuditError,
  bots: ReadonlyArray<FetchResult | AuditError>,
): BotProbe {
  const retriedFrom = !(baseline instanceof AuditError) ? baseline.retriedFrom : undefined;
  return {
    url: pageUrl,
    baseline: baseline instanceof AuditError ? { status: null, error: baseline.code } : { status: retriedFrom ?? baseline.status },
    edge: baseline instanceof AuditError ? null : (baseline.edge ?? null),
    ...(retriedFrom !== undefined ? { baselineFrom: "browser" as const } : {}),
    bots: PROBE_USER_AGENTS.map((b, i) => {
      const r = bots[i] ?? new AuditError("NETWORK_ERROR", "No response.");
      return {
        token: b.token,
        userAgent: b.userAgent,
        status: r instanceof AuditError ? null : r.status,
        ...classifyBotResponse(baseline, r),
      };
    }),
    note: FIREWALL_NOTE,
  };
}

function isCfChallenge(r: FetchResult): boolean {
  return (r.cfMitigated ?? "").trim().toLowerCase() === "challenge";
}

/** The first challenge marker in the first 2 KB of an HTML body, or null. */
function challengeMarker(body: string): string | null {
  if (!looksLikeHtml(body)) return null;
  const head = body.slice(0, CHALLENGE_SCAN_CHARS).toLowerCase();
  return CHALLENGE_MARKERS.find((m) => head.includes(m)) ?? null;
}

/** True when a response is a challenge page: `cf-mitigated: challenge`, or a known text in the first 2 KB of HTML. */
export function isChallengePage(r: FetchResult): boolean {
  return isCfChallenge(r) || challengeMarker(r.body) !== null;
}

/**
 * Compare the response to a bot user agent with the baseline response.
 * The probe can make a conclusion only when the baseline is a 2xx page that is not a challenge page.
 */
export function classifyBotResponse(
  baseline: FetchResult | AuditError,
  bot: FetchResult | AuditError,
): { outcome: ProbeOutcome; reason: string } {
  if (bot instanceof AuditError) return { outcome: "unknown", reason: `The request failed (${bot.code}).` };
  if (baseline instanceof AuditError) {
    return { outcome: "unknown", reason: `The request with the normal user agent failed (${baseline.code}).` };
  }
  if (baseline.status < 200 || baseline.status >= 300) {
    return { outcome: "unknown", reason: `The normal user agent got HTTP ${baseline.status}.` };
  }
  if (isCfChallenge(baseline)) {
    return { outcome: "unknown", reason: "The normal user agent also got a challenge page." };
  }
  if (bot.status === 429) {
    return { outcome: "unknown", reason: "HTTP 429: rate limit. The probe sends its requests at the same time." };
  }
  if (bot.status === 402) return { outcome: "blocked", reason: "HTTP 402: pay-per-crawl" };
  if (BLOCK_STATUSES.has(bot.status)) return { outcome: "blocked", reason: `HTTP ${bot.status}.` };
  if (isCfChallenge(bot)) return { outcome: "blocked", reason: "A challenge page (cf-mitigated: challenge)." };
  const marker = challengeMarker(bot.body);
  // A page can show the same text to all visitors, for example a CAPTCHA on a form.
  if (marker !== null && challengeMarker(baseline.body) === null) {
    return { outcome: "blocked", reason: `A challenge page (the page contains "${marker}").` };
  }
  if (bot.status === 503) {
    return {
      outcome: "unknown",
      reason: "HTTP 503 without a challenge page: the server can be busy. The probe sends its requests at the same time.",
    };
  }
  if (bot.status >= 200 && bot.status < 300) return { outcome: "ok", reason: `HTTP ${bot.status}.` };
  return { outcome: "unknown", reason: `HTTP ${bot.status}, but the normal user agent got HTTP ${baseline.status}.` };
}

/**
 * The `crawlers.firewall` check. The score is the share of probed bots that the site does not block.
 * An `unknown` outcome does not lower the score, because the probe has no proof of a block.
 * The GEO score does not include this check: the report shows it for its fix text.
 */
export function analyzeBotProbe(probe: BotProbe): Check {
  const total = probe.bots.length;
  const blocked = probe.bots.filter((b) => b.outcome === "blocked").map((b) => b.token);
  const unknown = probe.bots.filter((b) => b.outcome === "unknown").map((b) => b.token);
  const unknownText = unknown.length > 0 ? ` The probe has no conclusion for ${unknown.join(", ")}.` : "";
  let found: string;
  if (blocked.length > 0) {
    found = `A firewall or CDN blocks the user agent of ${blocked.join(", ")} (${blocked.length} of ${total}).`;
  } else if (unknown.length === total) {
    found = "The probe could not compare the crawler user agents with a normal visitor.";
  } else {
    found = "The crawler user agents get the same response as a normal visitor.";
  }
  found += controlsText(probe);
  return check(
    "crawlers.firewall",
    total === 0 ? 1 : 1 - blocked.length / total,
    `${found}${unknown.length === total ? "" : unknownText} ${FIREWALL_NOTE} ${FIREWALL_SCORE_NOTE}`,
    `Let ${blocked.join(", ")} through the bot protection of your firewall or CDN. A robots.txt Allow rule has no effect when the firewall blocks the request. Use the verified-bot settings of your CDN, which identify crawlers by IP address.`,
  );
}

/** The sentence about the control requests for the `crawlers.firewall` check. Empty when they did not run. */
function controlsText(probe: BotProbe): string {
  if (probe.controlsSkipped) return ` ${probe.controlsSkipped}`;
  if (!probe.controls) return "";
  const parts = probe.bots
    .filter((b) => b.assessment !== undefined && b.outcome === "blocked")
    .map((b) => `${b.token}: ${b.assessment}. ${b.assessmentReason}`);
  return parts.length > 0 ? ` Control requests: ${parts.join(" ")}` : " The control requests found no sign of a block.";
}
