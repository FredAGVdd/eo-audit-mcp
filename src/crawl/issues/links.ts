import { linkStatsOf } from "../record.js";
import { issue, urlsWhere, type Rule } from "./util.js";

const MAX_DEPTH = 3;
const MAX_OUTLINKS = 300;

export const linkRules: Rule = ({ internal, indexable, pages, hasSitemap }) => [
  issue("links.orphan", "warning", "Orphan page", "These URLs are in a sitemap, but no crawled page links to them or to a redirect to them.", "Link to each page from a related page or from the navigation.",
    // Only a URL that the crawl got from the sitemap alone. A redirect target has no direct inlinks, but a link reaches it.
    urlsWhere(internal, (r) => r.inSitemap && r.source === "sitemap" && r.inlinks === 0 && r.uniqueInlinks === 0)),
  hasSitemap
    ? issue("links.not_in_sitemap", "notice", "Indexable page not in the sitemap", "These indexable pages are not in a sitemap.", "Add the pages to the sitemap.",
        urlsWhere(indexable, (r) => !r.inSitemap))
    : null,
  issue("links.deep", "notice", "Page too deep", `These pages are more than ${MAX_DEPTH} clicks from the start page. Deep pages get less attention from crawlers.`, "Link to these pages from a page that is closer to the start page.",
    urlsWhere(pages, (r) => r.depth > MAX_DEPTH)),
  issue("links.nofollow_internal", "notice", "Nofollow internal link", "These pages contain internal links with rel=nofollow. Such links hold back link signals inside the site.", "Remove rel=nofollow from internal links, unless the target must stay out of the crawl.",
    urlsWhere(pages, (r) => linkStatsOf(r).internalNofollow > 0)),
  issue("links.no_outlinks", "notice", "Page without links", "These pages have no links. Visitors and crawlers reach a dead end.", "Add links to related pages.",
    urlsWhere(indexable, (r) => linkStatsOf(r).total === 0)),
  issue("links.generic_anchor", "notice", "Generic anchor text", "These pages contain links with an anchor text such as \"click here\" or \"read more\". Such text does not describe the target page.", "Write an anchor text that names the target page.",
    urlsWhere(pages, (r) => linkStatsOf(r).genericAnchors > 0)),
  issue("links.high_outlinks", "notice", "Many links on one page", `These pages have more than ${MAX_OUTLINKS} links. Link signals spread thin and visitors find less.`, "Reduce the links to the most useful targets.",
    urlsWhere(pages, (r) => linkStatsOf(r).total > MAX_OUTLINKS)),
];
