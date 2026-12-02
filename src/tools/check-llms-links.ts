import type { Doc } from "../html/dom.js";
import { documentBase } from "../html/head.js";
import { countWords } from "../html/words.js";
import { cap } from "../text.js";
import { AuditError, fetchText, type FetchResult, type FetchContext } from "../http.js";
import { check, type Check } from "../types.js";
import { absolutize, hostOf, sameSite } from "../url.js";
import { LLMS_FETCH, fileStatus, parseLlmsTxt } from "./check-llms-txt.js";

/**
 * llms.txt v2 (https://llmstxt.org, changes: https://llmstxt.org/changes.html) lets a page advertise two links:
 *
 * - its markdown version: `rel="alternate" type="text/markdown"`
 * - the llms.txt file that covers it: `rel="describedby"`
 *
 * Each link can be an HTML `<link>` or an HTTP `Link:` header (RFC 8288).
 * When both sources advertise the same relation, the HTML `<link>` wins.
 * The HTML is the document that the author edits, and a CDN can add stale headers.
 */

export type LinkSource = "html" | "header";

export interface AdvertisedLink {
  /** The absolute http(s) URL of the target. */
  url: string;
  source: LinkSource;
}

export interface LlmsLinks {
  /** The page that advertises the links. The same-site and coverage checks use it. */
  pageUrl: string;
  markdownAlternate: AdvertisedLink | null;
  describedBy: AdvertisedLink | null;
}

/** One link from a `Link:` header, with its target resolved against the page URL. */
export interface ParsedLink {
  url: string;
  /** The lowercase relation types (`rel="alternate describedby"` gives two entries). */
  rel: string[];
  /** The lowercase media type without parameters, or null. */
  type: string | null;
}

export interface MarkdownAlternateResult {
  url: string;
  status: number | null;
  contentType: string | null;
  words: number;
  ok: boolean;
  note?: string;
}

export interface DescribedByResult {
  url: string;
  status: number | null;
  title: string | null;
  ok: boolean;
  note?: string;
}

export interface LlmsLinksReport {
  markdownAlternate: MarkdownAlternateResult | null;
  describedBy: DescribedByResult | null;
  checks: Check[];
}

export interface LlmsLinksFetched {
  markdown?: FetchResult | AuditError;
  describedBy?: FetchResult | AuditError;
}

/** The parser reads only the first 8 KB of a `Link:` header. Real headers are much shorter. */
export const MAX_LINK_HEADER = 8 * 1024;

/** The markdown version must have at least this fraction of the words on the HTML page. */
export const MIN_MARKDOWN_RATIO = 0.5;

const MARKDOWN_FETCH = { accept: "text/markdown,text/plain;q=0.9,*/*;q=0.1", truncate: true } as const;
const MARKDOWN_TYPES = new Set(["text/markdown", "text/x-markdown", "text/plain"]);
const MAX_URL = 200;
/** The maximum length of a host name in a message. */
const MAX_HOST = 100;

/**
 * Parse an RFC 8288 `Link:` header in one linear pass. The parser does not use regexes,
 * because the header comes from an untrusted server. It ignores a malformed link and continues with the next link.
 * It reads only the first `MAX_LINK_HEADER` characters.
 */
export function parseLinkHeader(header: string | null | undefined, baseUrl: string): ParsedLink[] {
  if (!header) return [];
  const s = header.length > MAX_LINK_HEADER ? header.slice(0, MAX_LINK_HEADER) : header;
  const n = s.length;
  const out: ParsedLink[] = [];
  let i = 0;

  const skipSpace = () => {
    while (i < n && (s[i] === " " || s[i] === "\t")) i++;
  };
  /** Move to the next comma outside a quoted string. A malformed link ends there. */
  const skipToComma = () => {
    let quoted = false;
    while (i < n) {
      const c = s[i];
      if (quoted) {
        if (c === "\\") i++;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === ",") return;
      i++;
    }
  };

  while (i < n) {
    skipSpace();
    if (s[i] === ",") {
      i++;
      continue;
    }
    if (s[i] !== "<") {
      skipToComma();
      continue;
    }
    const close = s.indexOf(">", i + 1);
    if (close < 0) break; // no `>` after this `<`: the header has no more complete links
    const target = s.slice(i + 1, close).trim();
    i = close + 1;

    const params = new Map<string, string>();
    for (;;) {
      skipSpace();
      if (i >= n || s[i] === ",") break;
      if (s[i] !== ";") {
        skipToComma();
        break;
      }
      i++;
      skipSpace();
      const nameStart = i;
      while (i < n && s[i] !== "=" && s[i] !== ";" && s[i] !== "," && s[i] !== " " && s[i] !== "\t") i++;
      const name = s.slice(nameStart, i).toLowerCase();
      skipSpace();
      let value = "";
      if (s[i] === "=") {
        i++;
        skipSpace();
        if (s[i] === '"') {
          i++;
          let v = "";
          while (i < n && s[i] !== '"') {
            if (s[i] === "\\" && i + 1 < n) i++;
            v += s[i];
            i++;
          }
          i++; // the end quote
          value = v;
        } else {
          const valueStart = i;
          while (i < n && s[i] !== ";" && s[i] !== ",") i++;
          value = s.slice(valueStart, i).trim();
        }
      }
      // RFC 8288 §3: the parser ignores the second and later occurrences of a parameter.
      if (name && !params.has(name)) params.set(name, value);
    }

    const url = httpUrl(target, baseUrl);
    if (url) {
      const type = params.get("type");
      out.push({
        url,
        rel: splitRel(params.get("rel") ?? ""),
        type: type ? mediaType(type) : null,
      });
    }
  }
  return out;
}

/**
 * Find the markdown alternate and the `describedby` llms.txt of a page.
 * HTML `<link>` elements resolve against the document base. `Link:` header targets resolve against the page URL.
 * For each relation, the HTML `<link>` has priority over the header.
 */
export function discoverLlmsLinks($: Doc, pageUrl: string, linkHeader?: string | null): LlmsLinks {
  const base = documentBase($, pageUrl);
  let htmlMarkdown: string | null = null;
  let htmlDescribedBy: string | null = null;
  $("link[href]").each((_, el) => {
    const rel = splitRel($(el).attr("rel") ?? "");
    const href = $(el).attr("href") ?? "";
    if (!htmlMarkdown && rel.includes("alternate") && mediaType($(el).attr("type") ?? "") === "text/markdown")
      htmlMarkdown = httpUrl(href, base);
    if (!htmlDescribedBy && rel.includes("describedby")) htmlDescribedBy = httpUrl(href, base);
    return htmlMarkdown && htmlDescribedBy ? false : undefined;
  });

  const header = parseLinkHeader(linkHeader, pageUrl);
  const headerMarkdown = header.find((l) => l.rel.includes("alternate") && l.type === "text/markdown")?.url ?? null;
  const headerDescribedBy = header.find((l) => l.rel.includes("describedby"))?.url ?? null;

  const pick = (html: string | null, hdr: string | null): AdvertisedLink | null =>
    html ? { url: html, source: "html" } : hdr ? { url: hdr, source: "header" } : null;
  return {
    pageUrl,
    markdownAlternate: pick(htmlMarkdown, headerMarkdown),
    describedBy: pick(htmlDescribedBy, headerDescribedBy),
  };
}

/**
 * Fetch the advertised targets in parallel and validate them. This function does not throw
 * for a target that fails: the report shows the failure.
 *
 * The server fetches a target only when it is on the same site as the page. A page under audit
 * is untrusted. Without this rule, a page could make the server request any host, also a loopback
 * address. The report would then show the status and size of that response.
 */
export async function validateLlmsLinks(
  links: LlmsLinks,
  opts: { pageWordCount: number },
  ctx: FetchContext = {},
): Promise<LlmsLinksReport> {
  const get = (url: string, fetchOpts: typeof MARKDOWN_FETCH | typeof LLMS_FETCH) =>
    fetchText(url, { ...fetchOpts, ...ctx }).catch((e: unknown) => {
      if (e instanceof AuditError) return e;
      throw e;
    });
  const [markdown, describedBy] = await Promise.all([
    links.markdownAlternate && sameSite(links.markdownAlternate.url, links.pageUrl)
      ? get(links.markdownAlternate.url, MARKDOWN_FETCH)
      : undefined,
    links.describedBy && sameSite(links.describedBy.url, links.pageUrl) ? get(links.describedBy.url, LLMS_FETCH) : undefined,
  ]);
  return analyzeLlmsLinks(
    links,
    { ...(markdown ? { markdown } : {}), ...(describedBy ? { describedBy } : {}) },
    opts.pageWordCount,
  );
}

/** Validate the advertised targets from responses that the caller already has. This function does no network I/O. */
export function analyzeLlmsLinks(links: LlmsLinks, fetched: LlmsLinksFetched, pageWordCount: number): LlmsLinksReport {
  const checks: Check[] = [];
  let markdownAlternate: MarkdownAlternateResult | null = null;
  let describedBy: DescribedByResult | null = null;

  if (links.markdownAlternate) {
    const r = analyzeMarkdown(links.markdownAlternate.url, links.pageUrl, fetched.markdown, pageWordCount);
    markdownAlternate = r.result;
    checks.push(r.check);
  }
  if (links.describedBy) {
    const r = analyzeDescribedBy(links.describedBy.url, links.pageUrl, fetched.describedBy);
    describedBy = r.result;
    checks.push(r.check);
  }
  return { markdownAlternate, describedBy, checks };
}

function analyzeMarkdown(
  url: string,
  pageUrl: string,
  res: FetchResult | AuditError | undefined,
  pageWordCount: number,
): { result: MarkdownAlternateResult; check: Check } {
  const shown = cap(url, MAX_URL);
  const id = "llms.markdown_alternate.valid";
  const fail = (status: number | null, contentType: string | null, note: string, fix: string) => ({
    result: { url, status, contentType, words: 0, ok: false, note },
    check: check(id, false, `The markdown alternate ${shown} is not usable: ${note}.`, fix),
  });

  const pageHost = cap(hostOf(pageUrl) ?? "this host", MAX_HOST);
  if (!sameSite(url, pageUrl)) {
    return fail(
      null,
      null,
      `it points to another host (${cap(hostOf(url) ?? "unknown", MAX_HOST)})`,
      `Serve the markdown version on ${pageHost}, next to the HTML page.`,
    );
  }
  if (res && !(res instanceof AuditError) && !sameSite(res.finalUrl, pageUrl)) {
    return fail(
      null,
      null,
      `it redirects to another host (${cap(hostOf(res.finalUrl) ?? "unknown", MAX_HOST)})`,
      `Serve the markdown version on ${pageHost} without a redirect to another host.`,
    );
  }
  if (!res) {
    return fail(null, null, "the tool did not fetch it", "Run the audit again to fetch the advertised markdown URL.");
  }
  const status = fileStatus(res);
  const contentType = res instanceof AuditError ? null : res.contentType || null;
  const httpStatus = res instanceof AuditError ? null : res.status;
  if (!status.present) {
    const note = noteOf(status.note);
    const soft404 = note.includes("HTML page");
    return fail(
      httpStatus,
      contentType,
      note,
      soft404
        ? "Serve raw markdown at the advertised URL. Do not let a catch-all route return the HTML app for it."
        : "Serve the markdown file at the advertised URL with HTTP 200, or remove the alternate link.",
    );
  }

  const words = countWords(status.body);
  const type = mediaType(contentType ?? "");
  const notes: string[] = [];
  const fixes: string[] = [];
  let score = 1;
  if (!MARKDOWN_TYPES.has(type)) {
    score *= 0.5;
    notes.push(`the content type is "${cap(type || "missing", 60)}", not text/markdown`);
    fixes.push("Send the markdown file with `Content-Type: text/markdown; charset=utf-8`.");
  }
  if (pageWordCount > 0 && words < pageWordCount * MIN_MARKDOWN_RATIO) {
    score *= 0.5;
    notes.push(`markdown version looks incomplete (${words} words, the HTML page has ${pageWordCount})`);
    fixes.push("Put the full main content of the page in the markdown file, not only a summary.");
  }
  const note = notes.length ? notes.join("; ") : undefined;
  return {
    result: { url, status: httpStatus, contentType, words, ok: score === 1, ...(note ? { note } : {}) },
    check: check(
      id,
      score,
      note
        ? `The markdown alternate ${shown} loads, but ${note}.`
        : `The markdown alternate ${shown} returns ${words} words of ${type}.`,
      fixes.join(" "),
    ),
  };
}

function analyzeDescribedBy(
  url: string,
  pageUrl: string,
  res: FetchResult | AuditError | undefined,
): { result: DescribedByResult; check: Check } {
  const shown = cap(url, MAX_URL);
  const id = "llms.describedby";
  const fail = (status: number | null, title: string | null, note: string, fix: string, score = 0) => ({
    result: { url, status, title, ok: false, note },
    check: check(id, score, `The describedby link ${shown} is not valid: ${note}.`, fix),
  });

  if (!sameSite(url, pageUrl)) {
    const pageHost = hostOf(pageUrl) ?? "this host";
    return fail(
      null,
      null,
      `it points to another host (${cap(hostOf(url) ?? "unknown", MAX_HOST)})`,
      `Point rel="describedby" to an llms.txt file on ${cap(pageHost, MAX_HOST)}.`,
    );
  }
  if (!res) {
    return fail(null, null, "the tool did not fetch it", "Run the audit again to fetch the advertised llms.txt URL.");
  }
  // The verdict applies to the file that the server got, so check the URL after redirects too.
  const finalUrl = res instanceof AuditError ? url : res.finalUrl;
  if (!sameSite(finalUrl, pageUrl)) {
    return fail(
      null,
      null,
      `it redirects to another host (${cap(hostOf(finalUrl) ?? "unknown", MAX_HOST)})`,
      `Point rel="describedby" to an llms.txt file on ${cap(hostOf(pageUrl) ?? "this host", MAX_HOST)} without a redirect to another host.`,
    );
  }
  const status = fileStatus(res);
  const httpStatus = res instanceof AuditError ? null : res.status;
  if (!status.present) {
    return fail(
      httpStatus,
      null,
      noteOf(status.note),
      'Publish an llms.txt file at the advertised URL, or point rel="describedby" to your real llms.txt.',
    );
  }
  const title = parseLlmsTxt(status.body).title;
  if (!title) {
    return fail(httpStatus, null, "the file does not start with an H1", "Make the first line of the llms.txt file `# <Site or project name>`.");
  }
  if (!covers(finalUrl, pageUrl)) {
    return fail(
      httpStatus,
      title,
      "the llms.txt file is in a directory that does not contain this page",
      'Point rel="describedby" to the llms.txt file at the site root or in a parent directory of this page.',
      0.5,
    );
  }
  return {
    result: { url, status: httpStatus, title, ok: true },
    check: check(id, true, `The describedby link points to a valid llms.txt ("${title}").`),
  };
}

/** Split a `rel` value into lowercase relation types (linear, no regex). */
function splitRel(rel: string): string[] {
  const out: string[] = [];
  let start = -1;
  for (let i = 0; i <= rel.length; i++) {
    const c = rel[i];
    const space = c === undefined || c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
    if (space) {
      if (start >= 0) out.push(rel.slice(start, i).toLowerCase());
      start = -1;
    } else if (start < 0) start = i;
  }
  return out;
}

/** A note from `fileStatus` or `AuditError`, in a form that fits after a colon. */
function noteOf(note: string | undefined): string {
  const t = (note ?? "no content").replace(/\.$/, "");
  return t.startsWith("The ") ? `the ${t.slice(4)}` : t;
}

/** `text/markdown; charset=utf-8` → `text/markdown`. */
function mediaType(type: string): string {
  const semi = type.indexOf(";");
  return (semi < 0 ? type : type.slice(0, semi)).trim().toLowerCase();
}

/** Resolve a link target. Return null for a target that is not http(s), for example `javascript:`. */
function httpUrl(href: string, base: string): string | null {
  if (!href.trim()) return null;
  const abs = absolutize(href, base);
  return abs && (abs.startsWith("http://") || abs.startsWith("https://")) ? abs : null;
}

/** An llms.txt file covers the pages in its directory and in all directories below it. */
function covers(llmsUrl: string, pageUrl: string): boolean {
  try {
    const dir = new URL(".", llmsUrl).pathname;
    return new URL(pageUrl).pathname.startsWith(dir);
  } catch {
    return false;
  }
}
