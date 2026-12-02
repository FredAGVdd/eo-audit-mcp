import { isRedirect, issue, urlsWhere, type Rule } from "./util.js";

export const sitemapRules: Rule = ({ records }) => {
  const listed = records.filter((r) => r.inSitemap && !r.blockedByRobots);
  return [
    issue("sitemap.non_200", "error", "Sitemap URL that fails", "These URLs are in a sitemap, but they do not answer with status 200.", "Remove the URLs from the sitemap, or repair the pages.",
      urlsWhere(listed, (r) => !isRedirect(r) && r.status !== 200)),
    issue("sitemap.non_indexable", "warning", "Non-indexable URL in the sitemap", "These URLs are in a sitemap, but search engines cannot index them.", "Remove the URLs from the sitemap, or make the pages indexable.",
      urlsWhere(listed, (r) => !isRedirect(r) && r.status === 200 && !r.indexable)),
    issue("sitemap.redirect", "warning", "Redirect in the sitemap", "These URLs are in a sitemap, but they redirect to another URL.", "Put the final URLs in the sitemap.",
      urlsWhere(listed, isRedirect)),
  ];
};
