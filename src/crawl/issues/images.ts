import { issue, urlsWhere, type Rule } from "./util.js";

export const imageRules: Rule = ({ pages }) => [
  issue("images.missing_alt", "warning", "Image without alt text", "These pages have images with no alt attribute. Screen readers and search engines cannot describe them.", "Add a short alt text to each image. Use alt=\"\" for a decorative image.",
    urlsWhere(pages, (r) => r.images.missingAlt > 0)),
  issue("images.missing_dimensions", "notice", "Image without dimensions", "These pages have images with no width and height. The layout shifts when the images load.", "Add width and height attributes to each image.",
    urlsWhere(pages, (r) => r.images.missingDimensions > 0)),
];
