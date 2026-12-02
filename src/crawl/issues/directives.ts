import { hasNofollow, hasNoindex, issue, urlsWhere, type Rule } from "./util.js";

export const directiveRules: Rule = ({ internal }) => [
  issue("directive.noindex", "notice", "Noindex directive", "These pages have a noindex directive in the meta robots tag or the X-Robots-Tag header. Search engines do not index them.", "Check that each page must stay out of the index.",
    urlsWhere(internal, hasNoindex)),
  issue("directive.nofollow", "notice", "Nofollow directive", "These pages have a nofollow directive. Search engines do not follow the links on them.", "Check that each page must stop link signals.",
    urlsWhere(internal, hasNofollow)),
  issue("directive.blocked_by_robots", "warning", "Blocked by robots.txt", "The robots.txt file blocks these URLs, but pages of the site link to them.", "Remove the links, or change the robots.txt rule to let the crawler read the URLs.",
    urlsWhere(internal, (r) => r.blockedByRobots && r.inlinks > 0)),
  issue("directive.noindex_in_sitemap", "error", "Noindex page in the sitemap", "These URLs are in a sitemap, but they have a noindex directive. The two signals conflict.", "Remove the URLs from the sitemap, or remove the noindex directive.",
    urlsWhere(internal, (r) => r.inSitemap && hasNoindex(r))),
];
