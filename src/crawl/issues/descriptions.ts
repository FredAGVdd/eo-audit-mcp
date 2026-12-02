import { issue, sharedBy, urlsWhere, type Rule } from "./util.js";

const MAX_CHARS = 160;
const MIN_CHARS = 70;

export const descriptionRules: Rule = ({ indexable }) => [
  issue("description.missing", "warning", "Meta description missing", "These pages have no meta description. Search engines then build a snippet from the page text.", "Add a unique meta description of 70 to 160 characters.",
    urlsWhere(indexable, (r) => !r.description?.trim())),
  issue("description.duplicate", "warning", "Duplicate meta description", "These pages share a meta description with another page.", "Write a unique meta description for each page.",
    sharedBy(indexable, (r) => r.description?.trim().toLowerCase() || null)),
  issue("description.too_long", "notice", "Meta description too long", `The meta description of these pages has more than ${MAX_CHARS} characters. Search results cut it.`, "Shorten the description. Put the key message first.",
    urlsWhere(indexable, (r) => r.descriptionLength > MAX_CHARS)),
  issue("description.too_short", "notice", "Meta description too short", `The meta description of these pages has fewer than ${MIN_CHARS} characters.`, "Expand the description to say what the page offers.",
    urlsWhere(indexable, (r) => !!r.description?.trim() && r.descriptionLength < MIN_CHARS)),
  issue("description.multiple", "warning", "More than one meta description", "These pages have more than one meta description. Search engines can pick the wrong one.", "Keep one meta description in the <head>.",
    urlsWhere(indexable, (r) => r.descriptionCount > 1)),
];
