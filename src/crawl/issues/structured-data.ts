import { issue, urlsWhere, type Rule } from "./util.js";

export const structuredDataRules: Rule = ({ indexable }) => [
  issue("schema.missing_on_indexable", "notice", "No structured data", "These indexable pages have no structured data (JSON-LD or microdata).", "Add structured data that fits the page type, for example Article, Product or Organization.",
    urlsWhere(indexable, (r) => r.structuredDataTypes.length === 0)),
];
