import { hasNoindex, isRedirect, issue, urlsWhere, type Rule } from "./util.js";

// The rule canonical.mismatch_og_url is not in this module: the crawl record does not keep og:url.

export const canonicalRules: Rule = ({ pages, indexable, find }) => {
  const other = pages.filter((r) => r.canonicalStatus === "other" && r.canonical);
  const target = (r: (typeof other)[number]) => find(r.canonical);
  return [
    issue("canonical.missing", "notice", "Canonical link missing", "These pages have no canonical link. A canonical link tells search engines which URL to index.", "Add a self-referencing canonical link to each page.",
      urlsWhere(indexable, (r) => r.canonicalStatus === "missing")),
    issue("canonical.to_non_200", "error", "Canonical to a URL that fails", "The canonical link of these pages points to a URL that does not answer with status 200.", "Point the canonical link to a live page.",
      urlsWhere(other, (r) => {
        const t = target(r);
        return !!t && !isRedirect(t) && !t.blockedByRobots && t.status !== 200;
      })),
    issue("canonical.to_redirect", "warning", "Canonical to a redirect", "The canonical link of these pages points to a URL that redirects.", "Point the canonical link to the final URL.",
      urlsWhere(other, (r) => {
        const t = target(r);
        return !!t && isRedirect(t);
      })),
    issue("canonical.to_noindex", "error", "Canonical to a noindex page", "The canonical link of these pages points to a page with a noindex directive. The two signals conflict.", "Point the canonical link to an indexable page, or remove the noindex directive.",
      urlsWhere(other, (r) => {
        const t = target(r);
        return !!t && !isRedirect(t) && t.status === 200 && hasNoindex(t);
      })),
    issue("canonical.chain", "warning", "Canonical chain", "The canonical link of these pages points to a page that has a different canonical link.", "Point the canonical link directly to the final canonical URL.",
      urlsWhere(other, (r) => {
        const t = target(r);
        return !!t && !isRedirect(t) && t.status === 200 && t.canonicalStatus === "other";
      })),
  ];
};
