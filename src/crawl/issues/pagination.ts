import { isRedirect, issue, urlsWhere, type Rule } from "./util.js";

export const paginationRules: Rule = ({ pages, find }) => [
  issue("pagination.broken_next_prev", "warning", "Broken next or prev link", "The rel=next or rel=prev link of these pages points to a URL that does not answer with status 200.", "Point the link to a live page, or remove it.",
    urlsWhere(pages, (r) =>
      [r.pagination.next, r.pagination.prev].some((u) => {
        const t = find(u);
        return !!t && !t.blockedByRobots && (isRedirect(t) || t.status !== 200);
      }))),
];
