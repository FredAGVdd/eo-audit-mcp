/**
 * An in-memory store for the HTML reports of the MCP tools. A tool returns a link to the report
 * (`eo-audit://report/<id>`), not the HTML itself, so the report does not fill the context
 * window of the agent. The client reads the resource when the user opens it.
 *
 * The id is a random UUID, so another client cannot guess it. The store keeps a small number of
 * reports for a limited time.
 */

import { randomUUID } from "node:crypto";

export const REPORT_URI_PREFIX = "eo-audit://report/";
/** The maximum number of reports in memory. The oldest report goes first. */
export const MAX_STORED_REPORTS = 20;
/** The time that a report stays available. */
export const REPORT_TTL_MS = 60 * 60 * 1000;

interface Stored {
  html: string;
  name: string;
  at: number;
}

const reports = new Map<string, Stored>();

function prune(now: number): void {
  for (const [id, r] of reports) if (now - r.at > REPORT_TTL_MS) reports.delete(id);
  while (reports.size > MAX_STORED_REPORTS) {
    const oldest = reports.keys().next().value;
    if (oldest === undefined) break;
    reports.delete(oldest);
  }
}

/** Keep a report and return its URI. */
export function storeReport(html: string, name: string, now = Date.now()): string {
  const id = randomUUID();
  reports.set(id, { html, name, at: now });
  prune(now);
  return `${REPORT_URI_PREFIX}${id}`;
}

/** The report with this id, or undefined when it is unknown or too old. */
export function getReport(id: string, now = Date.now()): { html: string; name: string } | undefined {
  prune(now);
  const r = reports.get(id);
  return r ? { html: r.html, name: r.name } : undefined;
}

/** Remove all reports. For tests. */
export function clearReports(): void {
  reports.clear();
}
