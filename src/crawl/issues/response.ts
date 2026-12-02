import { isHtmlPage, isRedirect, isRedirectLoop, issue, urlsWhere, type Rule } from "./util.js";

const SLOW_MS = 1000;
const LARGE_BYTES = 1024 * 1024;

export const responseRules: Rule = ({ internal, records, ctx }) => [
  issue("response.4xx", "error", "Client error (4xx)", "These URLs answer with a 4xx status. Visitors and search engines get no page.", "Restore the page, redirect it to the best match or remove the links to it.",
    urlsWhere(internal, (r) => r.status !== null && r.status >= 400 && r.status < 500)),
  issue("response.5xx", "error", "Server error (5xx)", "These URLs answer with a 5xx status. The server cannot deliver the page.", "Find the cause in the server log and correct it. Check that the server handles the crawl load.",
    urlsWhere(internal, (r) => r.status !== null && r.status >= 500)),
  issue("response.timeout_or_error", "error", "No response", "The crawler got no response from these URLs: a timeout, a network error or a blocked connection.", "Check that the server answers these URLs and that the DNS, the TLS certificate and the firewall are correct.",
    urlsWhere(internal, (r) => r.error !== null && r.status === null && !isRedirectLoop(r))),
  issue("response.redirect_internal", "warning", "Internal link to a redirect", "These URLs redirect to another URL (3xx). Internal links to them cost a request and dilute link signals.", "Change each internal link to the final URL.",
    // The start URL and a URL that only a sitemap gives have no internal link. sitemap.redirect reports the second.
    urlsWhere(internal, (r) => isRedirect(r) && !isRedirectLoop(r) && r.source !== "start" && !(r.source === "sitemap" && r.inlinks === 0))),
  issue("response.redirect_chain", "warning", "Redirect chain", "These URLs pass more than one redirect before the final URL. Each hop adds delay.", "Redirect each URL directly to the final URL.",
    urlsWhere(internal, (r) => r.redirectChain.length > 1 && !isRedirectLoop(r))),
  issue("response.redirect_loop", "error", "Redirect loop", "These URLs redirect in a circle and never reach a page.", "Break the loop. Make the last redirect point to a page that answers with status 200.",
    urlsWhere(internal, isRedirectLoop)),
  ctx.includeExternal
    ? issue("response.external_broken", "warning", "Broken external link", "These external URLs answer with an error status or do not answer.", "Update or remove the links to them.",
        urlsWhere(records, (r) => !r.internal && ((r.status !== null && r.status >= 400) || (r.error !== null && r.status === null))))
    : null,
  issue("response.slow", "notice", "Slow response", `These URLs need more than ${SLOW_MS} ms to answer.`, "Reduce the server time: use caching, a faster database query or a CDN.",
    urlsWhere(internal, (r) => r.responseMs !== null && r.responseMs > SLOW_MS)),
  issue("response.large_html", "notice", "Large HTML", "The HTML of these pages is larger than 1 MB. Large documents load and parse slowly.", "Remove inline data and unused markup. Load long lists on demand.",
    urlsWhere(internal, (r) => isHtmlPage(r) && r.bytes !== null && r.bytes > LARGE_BYTES)),
];
