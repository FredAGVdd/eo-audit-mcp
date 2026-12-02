import { issue, sharedBy, urlsWhere, type Rule } from "./util.js";

export const headingRules: Rule = ({ indexable }) => [
  issue("h1.missing", "warning", "H1 missing", "These pages have no H1. The H1 tells visitors and search engines the main topic.", "Add one H1 that names the topic of the page.",
    urlsWhere(indexable, (r) => r.h1.every((h) => !h.trim()))),
  issue("h1.multiple", "notice", "More than one H1", "These pages have more than one H1. The outline of the page is then unclear.", "Keep one H1. Change the other H1 elements to H2 or lower.",
    urlsWhere(indexable, (r) => r.h1.length > 1)),
  issue("h1.duplicate", "warning", "Duplicate H1", "These pages share the first H1 with another page.", "Write a unique H1 for each page.",
    sharedBy(indexable, (r) => r.h1[0]?.trim().toLowerCase() || null)),
  issue("h2.missing", "notice", "H2 missing", "These pages have no H2. Subheadings help visitors and search engines scan the content.", "Divide the content in sections with H2 headings.",
    urlsWhere(indexable, (r) => r.h2Count === 0)),
  issue("headings.non_sequential", "notice", "Headings skip a level", "The heading levels of these pages skip a level, for example an H4 after an H2.", "Use the heading levels in order, with no skipped level.",
    urlsWhere(indexable, (r) => !r.headingOrderOk)),
];
