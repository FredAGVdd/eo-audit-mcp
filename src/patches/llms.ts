/**
 * The llms.txt patch: a draft of /llms.txt when the site has no such file (the `llms.present` check).
 *
 * The draft follows the structure of https://llmstxt.org: an H1 with the site name, a `>` summary
 * and H2 sections with `- [Title](url): note` links. All values come from the audited pages: the
 * og:site_name, the title, the H1, the meta description and the URL. When a value is not known,
 * the draft has a placeholder.
 *
 * There is no patch when llms.txt exists but fails `llms.h1`, `llms.summary` or `llms.links`,
 * because the owner must edit the file that is there. There is also no patch when the server
 * refused the request (HTTP 401 or 403), because then the file can exist.
 */
import type { MetaOgReport } from "../tools/check-meta-og.js";
import type { PageReport } from "../tools/check-page.js";
import type { LlmsTxtReport } from "../tools/check-llms-txt.js";
import { CAP_META, CAP_NAME, CAP_TEXT, clean } from "../text.js";
import { withoutTracking } from "./head.js";
import { placeholdersIn, todo, type Patch, type PatchMap } from "./types.js";

/** The placeholder values of the llms.txt patch. */
export const LLMS_TODO = {
  summary: todo("a summary of the site in one or two sentences"),
  note: todo("a short note about the page"),
  more: todo("one line for each other key page of the site, with its title, its absolute URL and a short note"),
} as const;

/** The maximum number of links in the draft. */
export const MAX_LLMS_LINKS = 50;
/** The maximum length of a link title. */
export const MAX_LINK_TITLE = 120;
/** The maximum length of the note after a link. */
const MAX_NOTE = 300;

/** The heading of the section with the pages that are not in a folder (for example the home page). */
export const ROOT_SECTION = "Pages";
/** The heading of the section with the placeholder for the pages that the site audit did not read. */
export const MORE_SECTION = "More pages";

const APPLY = "Create /llms.txt as a plain-text Markdown file (Content-Type: text/plain or text/markdown) with this content.";
const APPLY_SITE = `${APPLY} The names of the H2 sections are the first path segments of the pages. Change the names if necessary.`;

/** Separators between the page name and the site name in a title, for example "Pricing | Example". */
const TITLE_SEPARATORS = [" | ", " - ", " – ", " — ", " · ", " :: ", " // "];

/** The facts of one page for an llms.txt draft. */
export interface LlmsPage {
  /** The absolute URL of the link: the canonical URL, else the final URL without tracking parameters. */
  url: string;
  /** The title of the page, else its first H1, else null. */
  title: string | null;
  /** The meta description, or null. */
  description: string | null;
  /** The og:site_name value, or null. */
  siteName: string | null;
  /**
   * The site name in the title, or null when the title has no separator. On a home page, it is the
   * part before the first separator ("Example — Tools for the web"). On other pages, it is the part
   * after the last separator ("Pricing | Example").
   */
  titleSiteName: string | null;
  /** True for a home page (the root of the site or of a language version). */
  home: boolean;
  /** False when a robots directive keeps the page out of the index. */
  indexable: boolean;
}

/** The value, or null when it is empty or cut by the report (it then ends with "…"). */
function whole(value: string | null | undefined, max: number): string | null {
  const v = clean(value);
  if (!v) return null;
  if (v.length >= max - 1 && v.endsWith("…")) return null;
  return v;
}

/** An absolute http(s) URL without the fragment, or null. */
function httpUrl(value: string | null | undefined): string | null {
  if (!value || !/^https?:\/\//i.test(value)) return null;
  try {
    const u = new URL(value);
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
}

/**
 * The site name in a title, or null when the title has no separator. `home` true: the part before
 * the first separator. `home` false: the part after the last separator.
 */
export function titleSiteName(title: string | null, home = false): string | null {
  if (!title) return null;
  let at = home ? Infinity : -1;
  let sep = "";
  for (const s of TITLE_SEPARATORS) {
    const i = home ? title.indexOf(s) : title.lastIndexOf(s);
    if (i > 0 && (home ? i < at : i > at)) {
      at = i;
      sep = s;
    }
  }
  if (!sep) return null;
  return clean(home ? title.slice(0, at) : title.slice(at + sep.length)) || null;
}

/** The facts of a page for the llms.txt draft. */
export function llmsPageFacts(page: PageReport, metaOg: MetaOgReport): LlmsPage {
  const title = whole(page.title, CAP_TEXT);
  const h1 = page.headings.find((h) => h.level === 1)?.text;
  let path = "/";
  try {
    path = new URL(page.finalUrl).pathname;
  } catch {
    // Keep the root path.
  }
  const home = page.pageType === "home" || path === "/";
  return {
    url: httpUrl(page.canonical) ?? withoutTracking(page.finalUrl),
    title: title ?? whole(h1, CAP_TEXT),
    description: whole(metaOg.description.value, CAP_META),
    siteName: whole(metaOg.openGraph["og:site_name"], CAP_META),
    titleSiteName: titleSiteName(title, home),
    home,
    indexable: page.indexable,
  };
}

/** Text on one line, not longer than `max` characters. */
function oneLine(text: string, max: number): string {
  const t = clean(text);
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** Text on one line for a link title or a note, with the Markdown characters `\ [ ] ( )` escaped. */
export function escapeLinkText(text: string, max = MAX_LINK_TITLE): string {
  return oneLine(text, max).replace(/[\\[\]()]/g, (ch) => `\\${ch}`);
}

/** A URL for a Markdown link. The function percent-encodes the parentheses and the spaces. */
function linkUrl(url: string): string {
  return url.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/\s/g, "%20");
}

/** One link line. Without a title, the link text is the URL. */
function linkLine(page: LlmsPage, note: string | null): string {
  const text = escapeLinkText(page.title ?? page.url);
  const tail = note === null ? "" : `: ${note}`;
  return `- [${text}](${linkUrl(page.url)})${tail}`;
}

function noteOf(page: LlmsPage): string | null {
  return page.description ? escapeLinkText(page.description, MAX_NOTE) : null;
}

function patch(apply: string, content: string): Patch {
  return { kind: "llms.txt", apply, content, placeholders: placeholdersIn(content) };
}

/**
 * The site name, from the first source that has one:
 * 1. the og:site_name of a page
 * 2. a site name that the titles of two or more pages other than the home page have in common
 * 3. the site name in the title of a home page
 * 4. the site name in the title of a page
 * 5. the host.
 */
function siteNameOf(pages: LlmsPage[], origin: string): string {
  const counts = new Map<string, number>();
  for (const p of pages) if (!p.home && p.titleSiteName) counts.set(p.titleSiteName, (counts.get(p.titleSiteName) ?? 0) + 1);
  const common = [...counts].find(([, n]) => n >= 2)?.[0];
  const name =
    pages.find((p) => p.siteName)?.siteName ??
    common ??
    pages.find((p) => p.home && p.titleSiteName)?.titleSiteName ??
    pages.find((p) => p.titleSiteName)?.titleSiteName;
  if (name) return oneLine(name, CAP_NAME);
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

/** True when the report says that the site has no llms.txt. A refused request (HTTP 401 or 403) does not count. */
export function llmsTxtMissing(llms: Pick<LlmsTxtReport["llmsTxt"], "present" | "status">): boolean {
  return !llms.present && llms.status !== 401 && llms.status !== 403;
}

/** The llms.txt patch of a page report: a draft with the site name, the summary and this page. */
export function llmsPatches(llms: LlmsTxtReport, page: LlmsPage): PatchMap {
  if (!llmsTxtMissing(llms.llmsTxt)) return {};
  const summary = page.home && page.description ? oneLine(page.description, CAP_META) : LLMS_TODO.summary;
  const lines = [
    `# ${siteNameOf([page], llms.origin)}`,
    "",
    `> ${summary}`,
    "",
    `## ${ROOT_SECTION}`,
    "",
    linkLine(page, noteOf(page) ?? LLMS_TODO.note),
    `- ${LLMS_TODO.more}`,
  ];
  return { "llms.present": patch(APPLY, lines.join("\n")) };
}

/** The segments of the path of a URL. */
function segments(url: string): string[] {
  try {
    return new URL(url).pathname.split("/").filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * The first segment of the path of a page in a folder, or null for a page that is not in a folder.
 * The function ignores the first segment when it is `root`.
 */
function sectionOf(url: string, root: string | null): string | null {
  let parts = segments(url);
  if (root !== null && parts[0] === root) parts = parts.slice(1);
  if (parts.length < 2) return null;
  let name = parts[0]!;
  try {
    name = decodeURIComponent(name);
  } catch {
    // Keep the raw segment when it is not valid percent-encoding.
  }
  return oneLine(name, CAP_NAME) || null;
}

/**
 * The llms.txt draft of a site audit. `pages` are the facts of the scored pages, in discovery order.
 * The function skips pages with a noindex directive and duplicate URLs, and keeps at most
 * `MAX_LLMS_LINKS` links. The pages that are not in a folder go in the first section. The other
 * pages go in one section for each first path segment, in the order of the first page of each section.
 * The path of a home page can have one segment, for example the language root /en. Then the
 * function ignores that segment in the paths of the other pages.
 * `more` is true when the site has more pages than the audit read. Then the draft has a placeholder line for them.
 * Returns null when no page is left.
 */
export function siteLlmsPatch(origin: string, pages: LlmsPage[], more = false): Patch | null {
  const seen = new Set<string>();
  const kept: LlmsPage[] = [];
  for (const p of pages) {
    if (kept.length >= MAX_LLMS_LINKS) break;
    if (!p.indexable || seen.has(p.url)) continue;
    seen.add(p.url);
    kept.push(p);
  }
  if (kept.length === 0) return null;

  // The key "" is the section of the pages that are not in a folder.
  const homePath = segments(kept.find((p) => p.home)?.url ?? "");
  const root = homePath.length === 1 ? homePath[0]! : null;
  const sections = new Map<string, string[]>([["", []]]);
  for (const p of kept) {
    const name = sectionOf(p.url, root) ?? "";
    let list = sections.get(name);
    if (!list) {
      list = [];
      sections.set(name, list);
    }
    list.push(linkLine(p, noteOf(p)));
  }
  const home = kept.find((p) => p.home && p.description);
  const lines = [`# ${siteNameOf(pages, origin)}`, "", `> ${home ? oneLine(home.description!, CAP_META) : LLMS_TODO.summary}`];
  for (const [name, links] of sections) {
    if (links.length === 0) continue;
    lines.push("", `## ${name || ROOT_SECTION}`, "", ...links);
  }
  if (more) lines.push("", `## ${MORE_SECTION}`, "", `- ${LLMS_TODO.more}`);
  return patch(APPLY_SITE, lines.join("\n"));
}
