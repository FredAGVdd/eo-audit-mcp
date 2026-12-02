import { isValidHreflang } from "../../page/hreflang-check.js";
import type { CrawlRecord } from "../types.js";
import { isRedirect, issue, urlsWhere, type Crawl, type Rule } from "./util.js";

function bare(url: string): string {
  const i = url.indexOf("#");
  const text = i === -1 ? url : url.slice(0, i);
  return text.replace(/\/+$/, "").toLowerCase();
}

function isSelf(r: CrawlRecord, url: string): boolean {
  const key = bare(url);
  return [r.url, r.finalUrl, r.canonical].some((u) => !!u && bare(u) === key);
}

/** The pages that one page lists as alternates, and that the crawl fetched. */
function alternates(r: CrawlRecord, find: Crawl["find"]): Array<{ target: CrawlRecord }> {
  const found: Array<{ target: CrawlRecord }> = [];
  for (const h of r.hreflang) {
    const target = find(h.url);
    if (h.url && target && !isSelf(r, h.url)) found.push({ target });
  }
  return found;
}

export const hreflangRules: Rule = ({ pages, find }) => {
  const withHreflang = pages.filter((r) => r.hreflang.length > 0);
  return [
    issue("hreflang.invalid_code", "warning", "Invalid hreflang code", "These pages have a hreflang code that is not valid. Search engines ignore it.", "Use an ISO 639-1 language code with an optional ISO 3166-1 region, for example en-GB, or x-default.",
      urlsWhere(withHreflang, (r) => r.hreflang.some((h) => !isValidHreflang(h.code).valid))),
    issue("hreflang.missing_return", "warning", "Hreflang return link missing", "These pages list an alternate page that does not list them back. Search engines can ignore the pair.", "Add the return link to each alternate page.",
      urlsWhere(withHreflang, (r) =>
        alternates(r, find).some(({ target }) => target.hreflang.length > 0 && !target.hreflang.some((h) => !!h.url && isSelf(r, h.url))))),
    issue("hreflang.to_non_200", "warning", "Hreflang to a URL that fails", "These pages list an alternate URL that does not answer with status 200.", "Point each hreflang link to a live page that does not redirect.",
      urlsWhere(withHreflang, (r) => alternates(r, find).some(({ target }) => isRedirect(target) || (!target.blockedByRobots && target.status !== 200)))),
    issue("hreflang.missing_self", "warning", "Hreflang without a self link", "These pages have hreflang links, but none of them points to the page itself.", "Add a hreflang link that points to the page itself.",
      urlsWhere(withHreflang, (r) => !r.hreflang.some((h) => !!h.url && isSelf(r, h.url)))),
  ];
};
