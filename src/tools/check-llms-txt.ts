import { mainContent } from "../html/content.js";
import { loadHtml } from "../html/parse.js";
import { countWords } from "../html/words.js";
import { cap } from "../text.js";
import {
  AuditError,
  DEFAULT_MAX_BYTES,
  fetchPage,
  fetchText,
  looksLikeHtml,
  normalizeUrl,
  type FetchContext,
  type FetchResult,
} from "../http.js";
import { check, findingsFrom, type Check, type Finding } from "../types.js";
import { discoverLlmsLinks, validateLlmsLinks, type LlmsLinksReport } from "./check-llms-links.js";

/**
 * llms.txt is a proposed standard (https://llmstxt.org): a markdown file at the site root that
 * gives LLMs a curated map of the site. Coding agents and IDE assistants read it. There is no
 * confirmed use by AI answer engines or Google Search, so the checks have a low impact.
 * In the spec, the H1 is the only necessary element. The spec recommends a blockquote summary
 * and H2 link sections. `llms-full.txt` is a community convention (not in the spec). The report
 * shows it for information only.
 *
 * llms.txt v2 (https://llmstxt.org, changes: https://llmstxt.org/changes.html) also lets a page
 * advertise its markdown version and its llms.txt file. `check-llms-links.ts` validates these links.
 */

export interface LlmsTxtSummary {
  title: string | null;
  summary: string | null;
  /** The first `MAX_SECTIONS` H2 sections (large sites have hundreds). See `sectionCount`. */
  sections: Array<{ name: string; links: number }>;
  sectionCount: number;
  linkCount: number;
  hasOptionalSection: boolean;
}

/** The read limit in a form for messages, for example "5 MB". */
const READ_LIMIT = `${DEFAULT_MAX_BYTES / (1024 * 1024)} MB`;

/**
 * llms-full.txt is often several MB (full docs sites). Read up to `DEFAULT_MAX_BYTES`, but never
 * fail because of the size. The parser uses only the start of the file.
 */
export const LLMS_FETCH = { accept: "text/plain,text/markdown;q=0.9,*/*;q=0.1", truncate: true } as const;

/** Keeps the tool output small enough for the context window of an agent. */
export const MAX_SECTIONS = 20;

export interface LlmsFileStatus {
  url: string;
  present: boolean;
  status: number | null;
  /** The number of bytes read (`DEFAULT_MAX_BYTES` maximum, see `truncated`). */
  bytes: number;
  /** True when the file is larger than the read limit. `bytes`/`words` then cover only the start of the file. */
  truncated?: boolean;
  /** The reason why the file counts as absent, when it is absent. */
  note?: string;
}

export interface LlmsTxtReport {
  origin: string;
  llmsTxt: LlmsFileStatus & { parsed: LlmsTxtSummary | null };
  llmsFullTxt: LlmsFileStatus & { words: number };
  /**
   * The llms.txt v2 links of the audited page, validated. Null when the tool could not fetch
   * the page as HTML, or when the page advertises no links.
   */
  links: Pick<LlmsLinksReport, "markdownAlternate" | "describedBy"> | null;
  checks: Check[];
  findings: Finding[];
}

/** Limit the length of echoed strings, so that a hostile file cannot flood the context of the agent. */
const MAX_TITLE = 200;
const MAX_SUMMARY = 500;

/**
 * Parse the llms.txt structure. Each step is linear-time (no regexes that backtrack). The
 * input is up to `DEFAULT_MAX_BYTES` of untrusted text, and the parser runs on the only thread of the server.
 *
 * Spec rules that apply: the H1 must be the first element (ATX `# Name` or setext
 * `Name` / `===`). The `>` summary follows the H1. Each H2 starts a link section.
 * The parser ignores headings inside fenced code blocks.
 */
export function parseLlmsTxt(text: string): LlmsTxtSummary {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  let title: string | null = null;
  let sawFirstElement = false;
  const summaryLines: string[] = [];
  const sections: LlmsTxtSummary["sections"] = [];
  let linkCount = 0;
  let fence: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fenceMark = fenceOpen(line);
    if (fence) {
      if (fenceMark && fenceMark[0] === fence[0] && fenceMark.length >= fence.length) fence = null;
      continue;
    }
    if (fenceMark) {
      fence = fenceMark;
      sawFirstElement = true;
      continue;
    }
    if (!line.trim()) continue;

    const heading = atxHeading(line);
    const setextH1 = !heading && isSetextH1Underline(lines[i + 1] ?? "") ? line.trim() : null;

    if (!sawFirstElement) {
      sawFirstElement = true;
      if (heading?.level === 1) {
        title = cap(heading.text, MAX_TITLE) || null;
        continue;
      }
      if (setextH1) {
        title = cap(setextH1, MAX_TITLE);
        i++; // skip the ==== underline
        continue;
      }
    }
    if (heading?.level === 2) {
      sections.push({ name: cap(heading.text, MAX_TITLE), links: 0 });
      continue;
    }
    if (sections.length === 0 && title && line.trimStart().startsWith(">")) {
      summaryLines.push(line.trimStart().slice(1).trim());
      continue;
    }
    const links = countLinks(line);
    if (links) {
      linkCount += links;
      const current = sections.at(-1);
      if (current) current.links += links;
    }
  }

  return {
    title,
    summary: cap(summaryLines.join(" ").trim(), MAX_SUMMARY) || null,
    sections: sections.slice(0, MAX_SECTIONS),
    sectionCount: sections.length,
    linkCount,
    hasOptionalSection: sections.some((s) => s.name.toLowerCase() === "optional"),
  };
}

/** CommonMark ATX heading: ≤3 spaces, 1–6 `#`, then a space or the end of the line. An optional run of `#` can follow at the end, after a space. */
export function atxHeading(line: string): { level: number; text: string } | null {
  let i = 0;
  while (i < 3 && line[i] === " ") i++;
  let level = 0;
  while (line[i + level] === "#") level++;
  if (level < 1 || level > 6) return null;
  const rest = line.slice(i + level);
  if (rest !== "" && rest[0] !== " " && rest[0] !== "\t") return null;
  let text = rest.trim();
  let j = text.length;
  while (j > 0 && text[j - 1] === "#") j--;
  if (j === 0) text = "";
  else if (j < text.length && (text[j - 1] === " " || text[j - 1] === "\t")) text = text.slice(0, j).trimEnd();
  return { level, text };
}

function isSetextH1Underline(line: string): boolean {
  const t = line.trim();
  if (!t || line.length - line.trimStart().length > 3) return false;
  for (const ch of t) if (ch !== "=") return false;
  return true;
}

/** The marker of a code fence that starts or ends a block (``` or ~~~, ≥ 3), or null. */
function fenceOpen(line: string): string | null {
  const t = line.trimStart();
  if (line.length - t.length > 3) return null;
  const ch = t[0];
  if (ch !== "`" && ch !== "~") return null;
  let n = 0;
  while (t[n] === ch) n++;
  return n >= 3 ? ch.repeat(n) : null;
}

/** Count `[text](url)` links in one pass (linear; a hostile line of `[[[[…` cannot stall it). */
export function countLinks(line: string): number {
  let count = 0;
  let pos = 0;
  for (;;) {
    const open = line.indexOf("[", pos);
    if (open < 0) return count;
    const close = line.indexOf("]", open + 1);
    if (close < 0) return count; // no `]` after this `[` → none after any later `[` either
    if (line[close + 1] === "(") {
      const end = line.indexOf(")", close + 2);
      if (end < 0) return count;
      const url = line.slice(close + 2, end);
      if (close > open + 1 && url.length > 0 && !/\s/.test(url)) count++;
      pos = end + 1;
    } else {
      pos = close + 1;
    }
  }
}

/**
 * A note when a redirect moved the request to another path, for example a locale redirect from
 * `/llms.txt` to `/en/llms.txt`. The file must be at the root path.
 */
function redirectNote(res: FetchResult): string {
  const from = new URL(res.url);
  const to = new URL(res.finalUrl);
  if (from.pathname === to.pathname) return "";
  return ` after a redirect to ${to.pathname}. Serve the file at ${from.pathname} without a redirect`;
}

/** A real llms.txt: 2xx, non-empty, and not an HTML soft-404 from a SPA catch-all route. */
export function fileStatus(res: FetchResult | AuditError): LlmsFileStatus & { body: string } {
  if (res instanceof AuditError) {
    return { url: res.details.url ?? "", present: false, status: null, bytes: 0, note: res.message, body: "" };
  }
  const absent = (note: string) => ({ url: res.finalUrl, status: res.status, bytes: 0, present: false, note, body: "" });
  if (res.status >= 400) return absent(`HTTP ${res.status}${redirectNote(res)}`);
  if (!res.body.trim()) return absent("Empty file");
  // Examine the body: a markdown file that the server sends as text/html is still a real llms.txt.
  const htmlType = res.contentType.toLowerCase().includes("text/html");
  if (looksLikeHtml(res.body) || (htmlType && res.body.trimStart().startsWith("<")))
    return absent("The server returned an HTML page (probably a soft 404)");
  return {
    url: res.finalUrl,
    status: res.status,
    bytes: Buffer.byteLength(res.body),
    present: true,
    ...(res.truncated ? { truncated: true, note: `The file is larger than ${READ_LIMIT}. The tool read only the first ${READ_LIMIT}.` } : {}),
    body: res.body,
  };
}

/**
 * Analyze the fetched files. This function does no network I/O.
 * `links` is the llms.txt v2 link validation of the page, if the caller has it. Its checks join the report.
 */
export function analyzeLlmsTxt(
  origin: string,
  llms: FetchResult | AuditError,
  full: FetchResult | AuditError,
  links: LlmsLinksReport | null = null,
): LlmsTxtReport {
  const { body: llmsBody, ...llmsStatus } = fileStatus(llms);
  const { body: fullBody, ...fullStatus } = fileStatus(full);
  llmsStatus.url ||= `${origin}/llms.txt`;
  fullStatus.url ||= `${origin}/llms-full.txt`;
  const parsed = llmsStatus.present ? parseLlmsTxt(llmsBody) : null;

  const checks: Check[] = [
    check(
      "llms.present",
      llmsStatus.present,
      llmsStatus.present
        ? `llms.txt found (${llmsStatus.bytes} bytes).`
        : `${llmsBlocked(llmsStatus.status) ? `The site refused the request for llms.txt (${llmsStatus.note}), so the tool cannot tell if the file exists` : `No llms.txt (${llmsStatus.note})`}. llms.txt is a proposed standard that coding agents and IDE assistants read. There is no confirmed use by AI answer engines or Google Search.`,
      "Publish /llms.txt if coding agents or IDE assistants use your site (spec: https://llmstxt.org). Start it with an H1 that contains the site name, then a one-paragraph `>` summary. Add H2 sections that list your key pages as `- [Title](url): note`.",
    ),
  ];
  if (parsed) {
    checks.push(
      check(
        "llms.h1",
        Boolean(parsed.title),
        parsed.title ? `H1: "${parsed.title}".` : "llms.txt does not start with an H1 (the only necessary element).",
        "Make the first line of llms.txt `# <Site or project name>`.",
      ),
      check(
        "llms.summary",
        Boolean(parsed.summary),
        parsed.summary ? "Blockquote summary present." : "No blockquote summary.",
        "Add a `> one-paragraph summary` immediately after the H1. The spec puts the summary there.",
      ),
      check(
        "llms.links",
        parsed.linkCount > 0,
        `${parsed.linkCount} link(s) in ${parsed.sectionCount} section(s).`,
        "List your most important pages under H2 sections as markdown links.",
      ),
    );
  }
  if (links) checks.push(...links.checks);

  return {
    origin,
    llmsTxt: { ...llmsStatus, parsed },
    llmsFullTxt: { ...fullStatus, words: fullStatus.present ? (fullBody.match(/\S+/g)?.length ?? 0) : 0 },
    links: links ? { markdownAlternate: links.markdownAlternate, describedBy: links.describedBy } : null,
    checks,
    findings: findingsFrom(checks),
  };
}

/**
 * Fetch `/llms.txt` and `/llms-full.txt` from the origin of `url`. Also fetch the page at `url`
 * and validate its llms.txt v2 links. If the page fetch fails, the report has `links: null`.
 */
export async function checkLlmsTxt(url: string, ctx: FetchContext = {}): Promise<LlmsTxtReport> {
  const target = normalizeUrl(url);
  const origin = target.origin;
  const get = (path: string) =>
    fetchText(`${origin}${path}`, { ...LLMS_FETCH, ...ctx }).catch((e: unknown) => {
      if (e instanceof AuditError) return e;
      throw e;
    });
  const [llms, full, links] = await Promise.all([get("/llms.txt"), get("/llms-full.txt"), pageLinks(target.href, ctx)]);
  return analyzeLlmsTxt(origin, llms, full, links);
}

/** The llms.txt v2 link validation of a page. Null when the page fetch fails or the page advertises no links. */
async function pageLinks(url: string, ctx: FetchContext): Promise<LlmsLinksReport | null> {
  let page: FetchResult;
  try {
    page = await fetchPage(url, ctx);
  } catch (e) {
    if (e instanceof AuditError) return null;
    throw e;
  }
  const doc = loadHtml(page.body);
  const links = discoverLlmsLinks(doc, page.finalUrl, page.linkHeader);
  if (!links.markdownAlternate && !links.describedBy) return null;
  return validateLlmsLinks(links, { pageWordCount: countWords(mainContent(doc).text) }, ctx);
}

/** HTTP 401 and 403 mean that the server refused the request, not that the file is missing. */
function llmsBlocked(status: number | null): boolean {
  return status === 401 || status === 403;
}
