/**
 * Core Web Vitals field data from the Chrome UX Report (CrUX) API.
 *
 * API reference: https://developer.chrome.com/docs/crux/api
 * - Request: `POST https://chromeuxreport.googleapis.com/v1/records:queryRecord?key=API_KEY` with
 *   `{ url | origin, formFactor?, metrics? }`.
 * - Response: `record.metrics.<name>.percentiles.p75` and `record.collectionPeriod.{firstDate,lastDate}`.
 *   The p75 of `cumulative_layout_shift` is a string (for example "0.05"). The other p75 values are integers in ms.
 * - When CrUX has not enough data for the URL or origin, the API sends 404 NOT_FOUND
 *   ("chrome ux report data not found").
 *
 * Thresholds (75th percentile; a value equal to the "good" limit is good, a value above the "poor" limit is poor):
 * - https://web.dev/articles/defining-core-web-vitals-thresholds (LCP, INP, CLS)
 * - https://web.dev/articles/fcp (FCP)
 * - https://web.dev/articles/ttfb (TTFB)
 *
 * The API key must not leave this module. All the text that this module returns goes through `redact`.
 */

import { check, type Check } from "../types.js";
import type { CruxConfig } from "./config.js";

export const CRUX_ENDPOINT = "https://chromeuxreport.googleapis.com/v1/records:queryRecord";
export const CRUX_TIMEOUT_MS = 10_000;

export type FormFactor = "PHONE" | "DESKTOP";
export type MetricKey = "lcp" | "inp" | "cls" | "fcp" | "ttfb";
export type Rating = "good" | "needs-improvement" | "poor";

export interface CruxMetric {
  p75: number;
  rating: Rating;
}

export interface CruxOk {
  ok: true;
  /** `url` = data for this page only. `origin` = data for all pages of the site. */
  level: "url" | "origin";
  /** The URL or the origin of the record. */
  target: string;
  formFactor: FormFactor;
  /** The dates of the 28-day collection period, as `YYYY-MM-DD`. */
  collectionPeriod: { first: string; last: string } | null;
  metrics: Record<MetricKey, CruxMetric | undefined>;
  /** A note about the data, for example that the page had no data and the result is for the origin. */
  note?: string;
}

export interface CruxError {
  ok: false;
  reason: "NO_DATA" | "AUTH" | "QUOTA" | "HTTP" | "NETWORK";
  message: string;
}

export type CruxResult = CruxOk | CruxError;

export interface CruxOptions {
  formFactor?: FormFactor;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** The time limit of one request. The default is 10 s. */
  timeoutMs?: number;
}

/** The CrUX metric names. */
const API_METRIC: Record<MetricKey, string> = {
  lcp: "largest_contentful_paint",
  inp: "interaction_to_next_paint",
  cls: "cumulative_layout_shift",
  fcp: "first_contentful_paint",
  ttfb: "experimental_time_to_first_byte",
};

/** The "good" and the "poor" limits at the 75th percentile. LCP, INP, FCP and TTFB in ms; CLS has no unit. */
export const THRESHOLDS: Record<MetricKey, { good: number; poor: number }> = {
  lcp: { good: 2500, poor: 4000 },
  inp: { good: 200, poor: 500 },
  cls: { good: 0.1, poor: 0.25 },
  fcp: { good: 1800, poor: 3000 },
  ttfb: { good: 800, poor: 1800 },
};

export const METRIC_LABEL: Record<MetricKey, string> = {
  lcp: "LCP",
  inp: "INP",
  cls: "CLS",
  fcp: "FCP",
  ttfb: "TTFB",
};

const METRIC_KEYS = Object.keys(API_METRIC) as MetricKey[];

/** Gives the rating of a p75 value. A value equal to the "good" limit is good. */
export function rate(metric: MetricKey, p75: number): Rating {
  const t = THRESHOLDS[metric];
  if (p75 <= t.good) return "good";
  if (p75 <= t.poor) return "needs-improvement";
  return "poor";
}

/** Removes the API key from a text. Google error bodies can contain the request URL with `key=`. */
export function redact(text: string, apiKey: string): string {
  let out = apiKey ? text.split(apiKey).join("[REDACTED]") : text;
  out = out.replace(/([?&]key=)[^&\s"'<>]+/gi, "$1[REDACTED]");
  return out;
}

/** Queries one CrUX record for a URL or an origin. The function does not throw. */
export async function queryCrux(
  cfg: CruxConfig,
  target: { url?: string; origin?: string },
  opts: CruxOptions = {},
): Promise<CruxResult> {
  const formFactor = opts.formFactor ?? "PHONE";
  const level = target.url ? "url" : "origin";
  const key = target.url ?? target.origin;
  if (!key) return fail("HTTP", "Give a URL or an origin.", cfg);

  const body = {
    [level]: key,
    formFactor,
    metrics: METRIC_KEYS.map((k) => API_METRIC[k]),
  };

  const timeout = AbortSignal.timeout(opts.timeoutMs ?? CRUX_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  const doFetch = opts.fetchImpl ?? fetch;

  let res: Response;
  let text: string;
  try {
    res = await doFetch(`${CRUX_ENDPOINT}?key=${encodeURIComponent(cfg.apiKey)}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    text = await res.text();
  } catch (err) {
    if (opts.signal?.aborted) return fail("NETWORK", "The caller cancelled the CrUX request.", cfg);
    if (timeout.aborted) {
      return fail("NETWORK", `The CrUX API did not respond in ${Math.round((opts.timeoutMs ?? CRUX_TIMEOUT_MS) / 1000)} s.`, cfg);
    }
    return fail("NETWORK", `The CrUX request failed: ${errorText(err)}`, cfg);
  }

  if (!res.ok) return httpError(res.status, text, cfg, level);

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return fail("HTTP", "The CrUX API sent a response that is not valid JSON.", cfg);
  }
  const record = (json as { record?: unknown } | null)?.record;
  if (!isObject(record)) return fail("HTTP", "The CrUX response has no record.", cfg);

  const metrics = {} as Record<MetricKey, CruxMetric | undefined>;
  const raw = isObject(record.metrics) ? record.metrics : {};
  for (const k of METRIC_KEYS) {
    const m = raw[API_METRIC[k]];
    const p75 = isObject(m) && isObject(m.percentiles) ? toNumber(m.percentiles.p75) : undefined;
    metrics[k] = p75 === undefined ? undefined : { p75, rating: rate(k, p75) };
  }

  const recordKey = isObject(record.key) ? record.key : {};
  const recordTarget = typeof recordKey[level] === "string" ? (recordKey[level] as string) : key;
  return {
    ok: true,
    level,
    target: redact(recordTarget, cfg.apiKey),
    formFactor,
    collectionPeriod: periodOf(record.collectionPeriod),
    metrics,
  };
}

/**
 * Gets the field data of a page. The function queries the URL first.
 * When CrUX has no data for the URL, the function queries the origin and adds a note.
 */
export async function cruxForPage(cfg: CruxConfig, pageUrl: string, opts: CruxOptions = {}): Promise<CruxResult> {
  const page = await queryCrux(cfg, { url: pageUrl }, opts);
  if (page.ok || page.reason !== "NO_DATA") return page;

  let origin: string;
  try {
    origin = new URL(pageUrl).origin;
  } catch {
    return page;
  }
  const site = await queryCrux(cfg, { origin }, opts);
  if (!site.ok) {
    return site.reason === "NO_DATA"
      ? fail("NO_DATA", `CrUX has not enough field data for this page or for its origin ${origin}.`, cfg)
      : site;
  }
  return {
    ...site,
    note: `CrUX has not enough field data for this page. The values are for the whole origin ${origin}.`,
  };
}

/** The pointers for each metric that is not good. */
const METRIC_FIX: Partial<Record<MetricKey, string>> = {
  lcp: "LCP: make the server response faster (caching, a CDN), make the main image smaller (modern formats, correct dimensions), give it fetchpriority=\"high\" and do not lazy-load it, and remove render-blocking CSS and scripts.",
  inp: "INP: break long tasks into smaller tasks and make event handlers do less work. Defer or remove heavy third-party JavaScript.",
  cls: "CLS: set width and height (or aspect-ratio) on images, videos, ads and embeds, and reserve space for late content. Use font-display with matched fallback fonts.",
};

/** The three Core Web Vitals that give the score. */
const CORE: MetricKey[] = ["lcp", "inp", "cls"];

const RATING_SCORE: Record<Rating, number> = { good: 1, "needs-improvement": 0.5, poor: 0 };

/**
 * Makes the `perf.cwv` check from a CrUX result.
 * Score: 1 when LCP, INP and CLS are good; 0.5 when the worst is "needs improvement"; 0 when one is poor.
 * A metric without data has no effect. Gives `null` when there is no field data or the query failed.
 */
export function cwvCheck(result: CruxResult): Check | null {
  if (!result.ok) return null;
  const present = CORE.filter((k) => result.metrics[k] !== undefined);
  if (present.length === 0) return null;

  const score = Math.min(...present.map((k) => RATING_SCORE[result.metrics[k]!.rating]));
  const message = describeCrux(result);
  if (score === 1) return check("perf.cwv", 1, message);

  const failing = present.filter((k) => result.metrics[k]!.rating !== "good");
  const fix = [
    ...failing.map((k) => METRIC_FIX[k]).filter((s): s is string => Boolean(s)),
    "Field data covers the last 28 days, so a change shows fully in CrUX after about four weeks.",
  ].join(" ");
  return check("perf.cwv", score, message, fix);
}

/** One sentence with the p75 values, the ratings, the level, the form factor and the collection period. */
export function describeCrux(result: CruxOk): string {
  const values = METRIC_KEYS.filter((k) => result.metrics[k] !== undefined)
    .map((k) => {
      const m = result.metrics[k]!;
      return `${METRIC_LABEL[k]} ${formatValue(k, m.p75)} (${m.rating})`;
    })
    .join(", ");
  const scope = result.level === "url" ? "this page" : "the whole site (origin)";
  const device = result.formFactor === "PHONE" ? "phone" : "desktop";
  const period = result.collectionPeriod
    ? `${result.collectionPeriod.first} to ${result.collectionPeriod.last}`
    : "an unknown period";
  return `Chrome UX Report field data (p75) for ${scope} on ${device}, ${period}: ${values || "no metrics"}.`;
}

/** Formats a p75 value: CLS without a unit, LCP, FCP and TTFB in seconds when 1 s or more, INP in ms. */
export function formatValue(metric: MetricKey, p75: number): string {
  if (metric === "cls") return p75.toFixed(2);
  if (metric !== "inp" && p75 >= 1000) return `${(p75 / 1000).toFixed(1)} s`;
  return `${Math.round(p75)} ms`;
}

function httpError(status: number, body: string, cfg: CruxConfig, level: "url" | "origin"): CruxError {
  const detail = googleMessage(body);
  const suffix = detail ? ` Google says: ${detail}` : "";
  if (status === 404) {
    return fail("NO_DATA", `CrUX has not enough field data for this ${level === "url" ? "page" : "origin"}.`, cfg);
  }
  if (status === 429) {
    return fail("QUOTA", `The project has no CrUX API quota left (HTTP 429). The limit is 150 queries per minute for each Google Cloud project.${suffix}`, cfg);
  }
  const keyProblem = /API_KEY_INVALID|API key not valid|API_KEY_SERVICE_BLOCKED|SERVICE_DISABLED/i.test(body);
  if (status === 401 || status === 403 || (status === 400 && keyProblem)) {
    return fail(
      "AUTH",
      `The CrUX API did not accept the API key (HTTP ${status}). Make sure that the key is correct. Enable the Chrome UX Report API in the Google Cloud project of the key.${suffix}`,
      cfg,
    );
  }
  return fail("HTTP", `The CrUX API sent HTTP ${status}.${suffix}`, cfg);
}

/** The `error.message` of a Google error body, shortened. */
function googleMessage(body: string): string {
  let msg: unknown;
  try {
    msg = (JSON.parse(body) as { error?: { message?: unknown } } | null)?.error?.message;
  } catch {
    msg = body;
  }
  if (typeof msg !== "string") return "";
  const clean = msg.replace(/\s+/g, " ").trim();
  return clean.length > 200 ? `${clean.slice(0, 200)}...` : clean;
}

function fail(reason: CruxError["reason"], message: string, cfg: CruxConfig): CruxError {
  return { ok: false, reason, message: redact(message, cfg.apiKey) };
}

function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause instanceof Error ? ` (${err.cause.message})` : "";
  return `${err.message}${cause}`;
}

function toNumber(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

function periodOf(v: unknown): { first: string; last: string } | null {
  if (!isObject(v)) return null;
  const first = dateOf(v.firstDate);
  const last = dateOf(v.lastDate);
  return first && last ? { first, last } : null;
}

function dateOf(v: unknown): string | null {
  if (!isObject(v)) return null;
  const { year, month, day } = v;
  if (typeof year !== "number" || typeof month !== "number" || typeof day !== "number") return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
