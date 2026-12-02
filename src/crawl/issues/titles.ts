import { repeatedTitleSegment } from "../../tools/check-meta-og.js";
import { issue, sharedBy, urlsWhere, type Rule } from "./util.js";

const MAX_PIXELS = 580;
const MIN_CHARS = 30;
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

export const titleRules: Rule = ({ indexable }) => [
  issue("title.missing", "error", "Title missing", "These pages have no <title> or an empty one. The title is the main label of the page in search results.", "Add a unique, descriptive <title> to each page.",
    urlsWhere(indexable, (r) => !r.title?.trim())),
  issue("title.duplicate", "warning", "Duplicate title", "These pages share a title with another page. Search engines cannot tell the pages apart.", "Write a unique title for each page.",
    sharedBy(indexable, (r) => r.title?.trim().toLowerCase() || null)),
  issue("title.too_long", "warning", "Title too long", `The title of these pages is wider than ${MAX_PIXELS} pixels. Search results cut it.`, "Shorten the title. Put the main words first.",
    urlsWhere(indexable, (r) => !!r.title && r.titlePixels > MAX_PIXELS)),
  issue("title.too_short", "notice", "Title too short", `The title of these pages has fewer than ${MIN_CHARS} characters. It can miss useful words.`, "Expand the title with the main topic and a qualifier.",
    urlsWhere(indexable, (r) => !!r.title?.trim() && r.titleLength < MIN_CHARS)),
  issue("title.multiple", "warning", "More than one title", "These pages have more than one <title> element. Search engines can pick the wrong one.", "Keep one <title> element in the <head>.",
    urlsWhere(indexable, (r) => r.titleCount > 1)),
  issue("title.same_as_h1", "notice", "Title equals the H1", "The title of these pages is the same as the first H1. The title can add more words that match a search.", "Change the title or the H1, so that the two give different information.",
    urlsWhere(indexable, (r) => !!r.title && !!r.h1[0] && same(r.title, r.h1[0]))),
  issue("title.repeated_segment", "warning", "Title repeats a segment", "The title of these pages repeats a part, for example the brand name. A template often adds the brand to a title that already has it.", "Remove the repeated part from the title.",
    urlsWhere(indexable, (r) => !!r.title && repeatedTitleSegment(r.title) !== null)),
];
