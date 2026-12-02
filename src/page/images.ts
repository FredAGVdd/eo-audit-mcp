/**
 * The `content.image_alt` check: the images in the main content need an `alt` attribute. An empty
 * `alt=""` marks a decorative image and counts as correct. An alt text that is only a file name or
 * a generic word ("image") helps nobody, so it counts as half missing.
 */

import type { Doc } from "../html/dom.js";
import type { MainContent } from "../html/content.js";
import { findInMainContent, isTag } from "../html/select.js";
import { check, type Check } from "../types.js";

/** The check applies only when the main content has this number of images or more. */
export const MIN_IMAGES = 3;
/** The share of images with a correct alt attribute that passes. */
export const PASS_SHARE = 0.9;
/** The maximum number of images that the tool examines. */
const MAX_IMAGES = 500;

const FILE_NAME = /^[\w\s().-]+\.(jpe?g|png|gif|webp|avif|svg|bmp|tiff?)$/i;
const GENERIC_ALT = new Set(["image", "img", "photo", "picture", "pic", "graphic", "bild", "foto", "imagen", "immagine", "afbeelding", "imagem", "untitled"]);

export interface ImageFacts {
  total: number;
  missingAlt: number;
  fileNameAlt: number;
}

interface ImgNode {
  attribs?: Record<string, string | undefined>;
}

/** True for an image that is only a tracking pixel or that the page hides from assistive technology. */
function ignored(img: ImgNode): boolean {
  const a = img.attribs ?? {};
  const w = Number(a["width"]);
  const h = Number(a["height"]);
  if ((Number.isFinite(w) && w > 0 && w <= 2) || (Number.isFinite(h) && h > 0 && h <= 2)) return true;
  if (a["aria-hidden"] === "true") return true;
  const role = (a["role"] ?? "").toLowerCase();
  return role === "presentation" || role === "none";
}

/** Count the images of the main content and their alt attributes. */
export function imageFacts($: Doc, main: MainContent): ImageFacts & { examples: string[] } {
  const imgs = (findInMainContent($, main, isTag("img"), MAX_IMAGES) as ImgNode[]).filter((img) => !ignored(img));
  let missingAlt = 0;
  let fileNameAlt = 0;
  const examples: string[] = [];
  for (const img of imgs) {
    const alt = img.attribs?.["alt"];
    if (alt === undefined) {
      missingAlt++;
      const src = (img.attribs?.["src"] ?? img.attribs?.["data-src"] ?? "").trim();
      if (src && examples.length < 3) examples.push(src.length > 80 ? `${src.slice(0, 80)}…` : src);
      continue;
    }
    const text = alt.trim().toLowerCase();
    if (text && (FILE_NAME.test(text) || GENERIC_ALT.has(text))) fileNameAlt++;
  }
  return { total: imgs.length, missingAlt, fileNameAlt, examples };
}

/** The `content.image_alt` check, or null when the main content has fewer than MIN_IMAGES images. */
export function imageAltCheck(facts: ImageFacts & { examples: string[] }): Check | null {
  if (facts.total < MIN_IMAGES) return null;
  const bad = facts.missingAlt + facts.fileNameAlt * 0.5;
  const share = 1 - bad / facts.total;
  const parts: string[] = [];
  if (facts.missingAlt > 0) {
    parts.push(
      `${facts.missingAlt} of ${facts.total} images have no alt attribute${facts.examples.length ? `, for example ${facts.examples.map((e) => `"${e}"`).join(", ")}` : ""}.`,
    );
  }
  if (facts.fileNameAlt > 0) parts.push(`${facts.fileNameAlt} images have a file name or a generic word as alt text.`);
  if (parts.length === 0) return check("content.image_alt", 1, `All ${facts.total} images in the main content have an alt attribute.`, "No change is necessary.");
  return check(
    "content.image_alt",
    share >= PASS_SHARE ? 1 : Math.max(0, Math.round(share * 100) / 100),
    parts.join(" "),
    'Add an alt attribute to each image. Describe what the image shows in a short sentence. Use alt="" for an image that is only decoration.',
  );
}
