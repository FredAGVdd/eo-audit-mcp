import { isRedirect, issue, urlsWhere, type Rule } from "./util.js";

const MAX_URL_LENGTH = 115;

function parts(url: string): { path: string; search: string } {
  try {
    const u = new URL(url);
    return { path: u.pathname, search: u.search };
  } catch {
    return { path: "", search: "" };
  }
}

function nonAscii(url: string): boolean {
  let text = url;
  try {
    text = decodeURI(url);
  } catch {
    // Keep the raw URL.
  }
  return /[^\x20-\x7e]/.test(text);
}

export const urlRules: Rule = ({ internal: all }) => {
  // A URL that redirects already sends visitors to another URL (often the correction), and a blocked URL has no response.
  const internal = all.filter((r) => !isRedirect(r) && !r.blockedByRobots);
  const ok = new Set(internal.filter((r) => r.status === 200).map((r) => r.url));
  const slashPairs = internal
    .filter((r) => r.url.endsWith("/") && ok.has(r.url) && ok.has(r.url.slice(0, -1)) && parts(r.url).path !== "/")
    .flatMap((r) => [r.url, r.url.slice(0, -1)]);
  return [
    issue("url.uppercase", "notice", "Upper case in the URL", "The path of these URLs contains upper case letters. URL paths are case-sensitive, so a second spelling can create a duplicate.", "Use lower case in URL paths and redirect the other spellings.",
      urlsWhere(internal, (r) => /[A-Z]/.test(parts(r.url).path))),
    issue("url.underscores", "notice", "Underscores in the URL", "The path of these URLs contains underscores. Search engines read a hyphen as a word separator, but not an underscore.", "Use hyphens in URL paths.",
      urlsWhere(internal, (r) => parts(r.url).path.includes("_"))),
    issue("url.parameters", "notice", "Query parameters in the URL", "These URLs contain query parameters. Parameters can create many URLs for the same content.", "Use clean URLs for content. Where parameters are necessary, add a canonical link to the main URL.",
      urlsWhere(internal, (r) => parts(r.url).search !== "")),
    issue("url.too_long", "notice", "URL too long", `These URLs have more than ${MAX_URL_LENGTH} characters. Long URLs are hard to read and share.`, "Shorten the URL. Keep only the words that describe the page.",
      urlsWhere(internal, (r) => r.url.length > MAX_URL_LENGTH)),
    issue("url.non_ascii", "notice", "Non-ASCII characters in the URL", "These URLs contain characters outside the ASCII set. Some tools and links handle them badly.", "Use ASCII letters, digits and hyphens in URL paths.",
      urlsWhere(internal, (r) => nonAscii(r.url))),
    issue("url.multiple_slashes", "notice", "Repeated slashes in the URL", "The path of these URLs contains two or more slashes in a row. This is often a template error.", "Remove the repeated slashes and redirect the old URLs.",
      urlsWhere(internal, (r) => parts(r.url).path.includes("//"))),
    issue("url.trailing_slash_duplicate", "warning", "Trailing slash duplicate", "These URLs answer with status 200 both with and without a trailing slash. Search engines can see two pages.", "Choose one form. Redirect the other form to it and add a canonical link.",
      slashPairs),
  ];
};
