/**
 * The what-if mode: the score that the page would get with the patches of the report.
 *
 * The tool changes nothing on the site. It pastes its own patches into a copy of the HTML and of the
 * side files (robots.txt, llms.txt) that it already got, in memory. Each `TODO:` placeholder gets a
 * neutral stand-in value of the correct form. The person who applies the patch fills in the real value.
 * Then the tool scores the copy again with the same checks, without a request.
 *
 * The result is an estimate. A check that needs a request (the og:image check) keeps its result.
 * A fix that needs a person (for example sources in the text) has no patch and stays open.
 */

import type { FetchResult } from "../http.js";
import { escapeHtml } from "../patches/head.js";
import type { Patch } from "../patches/types.js";
import type { Grade } from "../scoring.js";
import type { Check } from "../types.js";
import type { BuildOptions, GeoScoreReport, SideFiles } from "../tools/geo-score.js";
import type { RobotsResponse } from "../tools/check-ai-crawlers.js";

export interface WhatIfResult {
  /** The projected scores. Null when the projected report is partial. */
  score: number | null;
  grade: Grade | null;
  geo: number | null;
  seo: number | null;
  /** The check ids whose patch the simulation pasted. */
  applied: string[];
  /** The check ids with a patch that the simulation could not paste, and why. */
  skipped: Array<{ id: string; reason: string }>;
  /** The placeholders that the simulation replaced with stand-in values: you must fill these. */
  placeholders: number;
  /** The fixes that stay open after the patches, highest gain first. Most need a person. */
  stillOpen: Array<{ id: string; gain: number }>;
  note: string;
}

export const WHAT_IF_NOTE =
  "An estimate. The tool pasted its own patches into a copy of the page in memory and scored the copy again. It changed nothing on the site. Each TODO placeholder got a stand-in value; the estimate is correct only when you fill in real values. Checks that need a request, for example the og:image check, keep their current result.";

/** The time of the audit as an ISO date, for date placeholders. */
function isoDate(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export interface FillContext {
  origin: string;
  siteName: string;
  title: string;
  now: number;
}

/** A stand-in value of the correct form for one placeholder. `undefined` removes the property (JSON-LD only). */
export function standIn(todo: string, ctx: FillContext): string | undefined {
  const t = todo.toLowerCase();
  if (/\bdate\b/.test(t)) return isoDate(ctx.now);
  if (/duration/.test(t)) return "PT30M";
  if (/\b(url|link)\b/.test(t)) {
    if (/image|logo|thumbnail|photo|preview/.test(t)) return `${ctx.origin}/stand-in-image.png`;
    if (/sitemap/.test(t)) return `${ctx.origin}/sitemap.xml`;
    if (/profile|another site/.test(t)) return undefined;
    return `${ctx.origin}/`;
  }
  if (/image|logo|thumbnail|photo/.test(t)) return `${ctx.origin}/stand-in-image.png`;
  if (/language code/.test(t)) return "en";
  if (/phone|latitude|longitude/.test(t)) return undefined;
  if (/name of the (site|organization|business|publisher|podcast)/.test(t)) return ctx.siteName;
  if (/title|headline|name of the/.test(t)) return ctx.title;
  if (/summary|description|text|note|sentence/.test(t)) {
    return "This sentence stands in for the text that you write: a clear summary of what this page offers to the reader.";
  }
  if (/ingredient|step/.test(t)) return undefined;
  return undefined;
}

const TODO_IN_TEXT = /TODO: [^"\n<>]*/g;

/**
 * Replace the placeholders in a text patch. A placeholder without a stand-in becomes a short neutral word.
 * With `html`, the function escapes the stand-in values, because some come from the page (the title, the site name).
 */
function fillText(text: string, ctx: FillContext, count: { n: number }, html = false): string {
  return text.replace(TODO_IN_TEXT, (todo) => {
    count.n++;
    const value = standIn(todo, ctx) ?? "value";
    return html ? escapeHtml(value) : value;
  });
}

/** Replace the placeholders in a JSON-LD script. A property without a stand-in goes, as a person would leave it out. */
function fillJsonLd(script: string, ctx: FillContext, count: { n: number }): string | null {
  let json: unknown;
  try {
    json = JSON.parse(script.replace(/^\s*<script[^>]*>|<\/script>\s*$/gi, ""));
  } catch {
    return null;
  }
  const isTodo = (v: unknown): v is string => typeof v === "string" && v.startsWith("TODO:");
  const walk = (node: unknown, depth: number): void => {
    if (depth > 20 || !node || typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    for (const [key, value] of Object.entries(obj)) {
      if (Array.isArray(value)) {
        const kept = value
          .map((v) => {
            if (!isTodo(v)) return v;
            count.n++;
            return standIn(v, ctx);
          })
          .filter((v) => v !== undefined);
        kept.forEach((v) => walk(v, depth + 1));
        if (kept.length === 0) delete obj[key];
        else obj[key] = kept;
        continue;
      }
      if (isTodo(value)) {
        count.n++;
        const filled = key === "dateModified" && typeof obj["datePublished"] === "string" ? obj["datePublished"] : standIn(value, ctx);
        if (filled === undefined) delete obj[key];
        else obj[key] = filled;
        continue;
      }
      walk(value, depth + 1);
    }
  };
  walk(json, 0);
  // `\u003c` for `<`: a page value with `</script>` must not close the script element.
  return `<script type="application/ld+json">\n${JSON.stringify(json, null, 2).replace(/</g, "\\u003c")}\n</script>`;
}

/** Remove the User-agent lines of the named crawlers, and a group that then has no User-agent line (RFC 9309 groups). */
export function removeAgents(robots: string, agents: string[]): string {
  const drop = new Set(agents.map((a) => a.toLowerCase()));
  const groups: Array<{ agents: Array<{ line: string; name: string }>; rules: string[] }> = [];
  let current: (typeof groups)[number] | null = null;
  for (const line of robots.split("\n")) {
    const agent = /^\s*user-agent\s*:\s*(.*?)\s*$/i.exec(line);
    if (agent && (!current || current.rules.length)) groups.push((current = { agents: [], rules: [] }));
    if (agent && current) current.agents.push({ line, name: (agent[1] ?? "").toLowerCase() });
    else if (current) current.rules.push(line);
    else groups.push({ agents: [], rules: [line] });
  }
  return groups
    .filter((g) => g.agents.length === 0 || g.agents.some((a) => !drop.has(a.name)))
    .flatMap((g) => [...g.agents.filter((a) => !drop.has(a.name)).map((a) => a.line), ...g.rules])
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
}

/** Paste a robots.txt patch into the current file text, as its `apply` text says. */
export function pasteRobots(current: string, patch: Patch, content: string): string {
  if (patch.apply.startsWith("Create ")) return content;
  let robots = current;
  // One match for each step. A step ends at the next step (", remove"), at ", then" or at " from".
  const agents = [...patch.apply.matchAll(/remove the (?:current group|User-agent line) of (.+?)(?=, remove |, then| from)/g)].flatMap((m) =>
    (m[1] ?? "").split(/, | and /),
  );
  if (agents.length) robots = removeAgents(robots, agents);
  if (patch.apply.startsWith("Replace the Sitemap lines")) robots = robots.replace(/^sitemap:.*\n?/gim, "");
  return `${robots.trimEnd()}\n\n${content}\n`;
}

/** Paste a head patch into the HTML. A `<html lang>` patch changes the opening tag. */
export function pasteHead(html: string, _patch: Patch, content: string): string | null {
  if (/^<html\b/i.test(content.trim())) {
    const lang = /lang="([^"]*)"/i.exec(content)?.[1];
    if (!lang) return null;
    return /<html\b[^>]*>/i.test(html)
      ? html.replace(/<html\b([^>]*)>/i, (_m, attrs: string) => `<html${attrs.replace(/\slang\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, "")} lang="${lang}">`)
      : `<html lang="${lang}">${html}`;
  }
  // A function replacer: a `$&` or `$'` in the page text must not change the result.
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, () => `${content.trim()}\n</head>`);
  if (/<head\b[^>]*>/i.test(html)) return html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${content.trim()}`);
  return `<head>${content.trim()}</head>${html}`;
}

function textResponse(url: string, body: string): FetchResult {
  return { url, finalUrl: url, status: 200, contentType: "text/plain; charset=utf-8", xRobotsTag: null, linkHeader: null, cfMitigated: null, body };
}

export interface SimulationInput {
  report: GeoScoreReport;
  pageRes: FetchResult;
  side: SideFiles;
  /** Builds a report from changed inputs, with the same options as the real report. */
  rebuild: (pageRes: FetchResult, side: SideFiles, opts: Partial<BuildOptions>) => GeoScoreReport;
  now: number;
}

/** Paste the patches into copies of the page and of the side files, and score the copies. Null for a partial report. */
export function simulateWhatIf(input: SimulationInput): WhatIfResult | null {
  const { report, pageRes } = input;
  if (report.pageError || report.score === null) return null;
  const origin = new URL(pageRes.finalUrl).origin;
  const ctx: FillContext = {
    origin,
    siteName: report.page.meta?.siteName ?? (report.page.title ?? "").split(/\s+[|\-–—·:]\s+/).pop() ?? "the site",
    title: report.page.title ?? "the page",
    now: input.now,
  };
  const count = { n: 0 };
  const applied: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  let html = pageRes.body;
  let robotsBody = input.side.robots instanceof Error || input.side.robots.status >= 400 ? "" : input.side.robots.body;
  let robotsChanged = false;
  let llms: FetchResult | null = null;

  for (const fix of report.fixes) {
    const patch = fix.patch;
    if (!patch) continue;
    if (patch.kind === "html-head") {
      const next = pasteHead(html, patch, fillText(patch.content, ctx, count, true));
      if (next === null) skipped.push({ id: fix.id, reason: "the patch has no value to paste" });
      else {
        html = next;
        applied.push(fix.id);
      }
    } else if (patch.kind === "json-ld") {
      if (!patch.content.trimStart().startsWith("<script")) {
        skipped.push({ id: fix.id, reason: "properties for markup that the page has: a person must merge them" });
        continue;
      }
      const script = fillJsonLd(patch.content, ctx, count);
      if (script === null) skipped.push({ id: fix.id, reason: "the JSON-LD of the patch does not parse" });
      else {
        html = pasteHead(html, patch, script) ?? html;
        applied.push(fix.id);
      }
    } else if (patch.kind === "robots.txt") {
      robotsBody = pasteRobots(robotsBody, patch, fillText(patch.content, ctx, count));
      robotsChanged = true;
      applied.push(fix.id);
    } else if (patch.kind === "llms.txt") {
      llms = textResponse(`${origin}/llms.txt`, fillText(patch.content, ctx, count));
      applied.push(fix.id);
    }
  }

  if (applied.length === 0) {
    return {
      score: report.score,
      grade: report.grade,
      geo: report.breakdown?.geo ?? null,
      seo: report.breakdown?.seo ?? null,
      applied,
      skipped,
      placeholders: 0,
      stillOpen: report.fixes.filter((f) => f.gain > 0).map((f) => ({ id: f.id, gain: f.gain })),
      note: `${WHAT_IF_NOTE} The report has no patch that the tool can paste.`,
    };
  }

  const side: SideFiles = {
    ...input.side,
    ...(robotsChanged ? { robots: textResponse(`${origin}/robots.txt`, robotsBody) as RobotsResponse } : {}),
    ...(llms ? { llms } : {}),
  };
  // The checks that need a request keep their result: the copy is never fetched.
  const kept: Check[] = report.checks.filter((c) => c.id === "og.image.valid" || c.id === "perf.cwv");
  const projected = input.rebuild({ ...pageRes, body: html }, side, { now: input.now, ...(kept.length ? { extraChecks: kept } : {}) });
  return {
    score: projected.score,
    grade: projected.grade,
    geo: projected.breakdown?.geo ?? null,
    seo: projected.breakdown?.seo ?? null,
    applied,
    skipped,
    placeholders: count.n,
    stillOpen: projected.fixes.filter((f) => f.gain > 0).map((f) => ({ id: f.id, gain: f.gain })),
    note: WHAT_IF_NOTE,
  };
}
