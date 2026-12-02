/**
 * `check_web_vitals`: Core Web Vitals field data of a page from the Chrome UX Report (CrUX) API.
 *
 * The tool queries the phone and the desktop records in parallel. For each form factor it tries
 * the page URL first and the origin when the page has not enough data. The `perf.cwv` check uses
 * the phone data, because Google indexes the mobile version of a page. It uses the desktop data
 * when there is no phone data. The check is not scored.
 */

import { normalizeUrl } from "../http.js";
import { CRUX_ENV, type CruxConfig } from "../perf/config.js";
import {
  METRIC_LABEL,
  cruxForPage,
  cwvCheck,
  formatValue,
  type CruxResult,
  type MetricKey,
} from "../perf/crux.js";
import type { Check } from "../types.js";

export interface WebVitalsOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface WebVitalsConfigured {
  url: string;
  configured: true;
  phone: CruxResult;
  desktop: CruxResult;
  /** The `perf.cwv` check, or `null` when there is no field data. */
  check: Check | null;
  note: string;
}

export interface WebVitalsNotConfigured {
  url: string;
  configured: false;
  setup: string;
}

export type WebVitalsReport = WebVitalsConfigured | WebVitalsNotConfigured;

export const WEB_VITALS_SETUP = [
  "The Core Web Vitals check needs a Chrome UX Report API key. The key is free.",
  "1. Open the Google Cloud console (https://console.cloud.google.com) and select or create a project.",
  "2. Go to APIs & Services > Library and enable the \"Chrome UX Report API\".",
  "3. Go to APIs & Services > Credentials and create an API key. Restrict the key to the Chrome UX Report API.",
  `4. In the MCP client configuration, set ${CRUX_ENV} to the key in the "env" block of this server. Then restart the client.`,
].join("\n");

const NOTE =
  "Field data from real Chrome users over the last 28 days, at the 75th percentile. Google uses Core Web Vitals as a search ranking signal. There is no evidence that AI answer engines use them to select citations, so the check is not scored.";

/** Gets the Core Web Vitals field data for a URL. Without `cfg`, gives the setup steps. */
export async function checkWebVitals(
  url: string,
  cfg: CruxConfig | undefined,
  opts: WebVitalsOptions = {},
): Promise<WebVitalsReport> {
  const pageUrl = normalizeUrl(url).href;
  if (!cfg) return { url: pageUrl, configured: false, setup: WEB_VITALS_SETUP };

  const [phone, desktop] = await Promise.all([
    cruxForPage(cfg, pageUrl, { ...opts, formFactor: "PHONE" }),
    cruxForPage(cfg, pageUrl, { ...opts, formFactor: "DESKTOP" }),
  ]);
  const check = cwvCheck(phone) ?? cwvCheck(desktop);
  return { url: pageUrl, configured: true, phone, desktop, check, note: NOTE };
}

const ORDER: MetricKey[] = ["lcp", "inp", "cls", "fcp", "ttfb"];

/** Writes the report as Markdown. */
export function renderWebVitalsMarkdown(report: WebVitalsReport): string {
  const lines = [`# Core Web Vitals: ${report.url}`, ""];
  if (!report.configured) {
    lines.push("Not configured.", "", report.setup);
    return lines.join("\n");
  }

  const phone = report.phone;
  const desktop = report.desktop;
  if (phone.ok || desktop.ok) {
    lines.push("| Metric (p75) | Phone | Desktop |", "|---|---|---|");
    for (const k of ORDER) {
      lines.push(`| ${METRIC_LABEL[k]} | ${cell(phone, k)} | ${cell(desktop, k)} |`);
    }
    lines.push("");
  }
  for (const [name, r] of [["Phone", phone], ["Desktop", desktop]] as const) {
    lines.push(`- ${name}: ${summary(r)}`);
  }
  lines.push("");

  if (report.check) {
    const pct = Math.round(report.check.score * 100);
    lines.push(`**perf.cwv** (not scored): ${pct}%. ${report.check.message}`);
    if (report.check.fix) lines.push("", `Fix: ${report.check.fix}`);
  } else {
    lines.push("**perf.cwv**: no result, because there is no field data.");
  }
  lines.push("", `_${report.note}_`);
  return lines.join("\n");
}

function cell(r: CruxResult, k: MetricKey): string {
  if (!r.ok) return "-";
  const m = r.metrics[k];
  return m ? `${formatValue(k, m.p75)} (${m.rating})` : "-";
}

function summary(r: CruxResult): string {
  if (!r.ok) return `no data (${r.reason}): ${r.message}`;
  const scope = r.level === "url" ? "page data" : "origin data";
  const period = r.collectionPeriod ? `, ${r.collectionPeriod.first} to ${r.collectionPeriod.last}` : "";
  return `${scope}${period}${r.note ? `. ${r.note}` : ""}`;
}
