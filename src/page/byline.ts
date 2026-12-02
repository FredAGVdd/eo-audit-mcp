/**
 * The byline of a page. The sources are the explicit author markup, the JSON-LD author and an author
 * class with a name in it. A "By <Name>" line and a link to an author page are also sources.
 */
import { boundedText, walkMain, type MainContent } from "../html/content.js";
import { classTokens, type Doc, type DomNode } from "../html/dom.js";
import { meta } from "../html/head.js";
import { attrContains, hasAttrToken, isTag, selectBelow, selectFirst } from "../html/select.js";
import { CAP_NAME, cap, clean } from "../text.js";
import { authorNames, findContentEntity, pageJsonLd } from "../jsonld.js";

/** Where the byline comes from. */
export const AUTHOR_SOURCES = ["rel-author", "itemprop", "meta", "jsonld", "class", "by-text", "author-link"] as const;
export type AuthorSource = (typeof AUTHOR_SOURCES)[number];

export interface Byline {
  name: string;
  source: AuthorSource;
}

/** A byline has at least this number of characters. */
const BYLINE_MIN_CHARS = 2;
/** A name has at most this number of characters. */
const NAME_MAX_CHARS = 60;
/** A name has 2 to 5 words. */
const NAME_MIN_WORDS = 2;
const NAME_MAX_WORDS = 5;
/** An element with more links than this is a list of authors or a menu, not a byline. */
const BYLINE_MAX_LINKS = 3;
/** The maximum number of class elements that the author search reads. */
const MAX_CLASS_ELEMENTS = 100;
/** The class search reads at most this number of characters of an element. */
const CLASS_TEXT_CHARS = 200;
/** The maximum number of links in the header region that the author search reads. */
const MAX_HEADER_LINKS = 50;
/** The path parts of a link to an author page. */
const AUTHOR_PATHS = ["/author/", "/authors/", "/team/", "/people/", "/profile/", "/community/profiles/"];
const hasAuthorPath = attrContains("href", AUTHOR_PATHS);
/** A link to an author page: the lower-case href contains one of the `AUTHOR_PATHS`. */
const isAuthorLink = (n: DomNode) => n.name === "a" && hasAuthorPath(n);

/** The class-name parts that mark a byline. */
const BYLINE_PARTS = new Set(["author", "authors", "byline", "writer", "contributor"]);
/** The class-name parts that mark an author box, a list or a widget, not the byline. */
const NOT_BYLINE_PARTS = new Set([
  "bio",
  "biography",
  "sidebar",
  "avatar",
  "image",
  "img",
  "photo",
  "picture",
  "list",
  "description",
  "desc",
  "social",
  "links",
  "follow",
  "subscribe",
  "more",
  "posts",
  "articles",
  "card",
]);
/**
 * The prefilter for the class search. The final test reads the class tokens (see `isBylineClass`),
 * so a class such as "author-sidebar" does not count.
 */
const isClassCandidate = attrContains("class", ["author", "byline", "writer", "contributor"]);
const hasRelAuthor = hasAttrToken("rel", "author");
/** A link with the `rel` token `author`. */
const isRelAuthor = (n: DomNode) => n.name === "a" && hasRelAuthor(n);

/** The words that end a name in a byline ("By Jane Doe on 3 March", "Jane Doe · Updated …"). */
const NAME_STOP_WORDS = new Set([
  "on",
  "in",
  "at",
  "and",
  "for",
  "with",
  "from",
  "updated",
  "published",
  "posted",
  "last",
  "read",
  "min",
  "minutes",
  "ago",
  ...["jan", "january", "feb", "february", "mar", "march", "apr", "april", "may", "jun", "june", "jul", "july"],
  ...["aug", "august", "sep", "sept", "september", "oct", "october", "nov", "november", "dec", "december"],
]);
/** The words that show that a text is a call to action, not a name. */
const ACTION_WORDS = new Set([
  "subscribe",
  "follow",
  "share",
  "sign",
  "login",
  "log",
  "register",
  "read",
  "view",
  "see",
  "more",
  "contact",
  "about",
  "posts",
  "articles",
  "comments",
  "newsletter",
  "join",
  "click",
  "get",
]);
/** The lower-case parts of a name: "Ludwig van Beethoven", "Juan de la Cruz". */
const NAME_PARTICLES = new Set(["van", "von", "de", "der", "den", "la", "le", "du", "da", "di", "del", "bin", "al", "ter", "ten"]);
/** The prefix of a byline: "By", "Written by", "Posted by", "Author:". */
const BYLINE_PREFIX = /^(?:(?:written|posted|words|story|text|reported)\s{1,3})?by\s{1,3}|^authors?\s{0,3}:\s{0,3}/i;
/**
 * "By Jane Doe" after the start of the line, a space or a separator. This form also finds
 * "Posted by Jane Doe" and "Written by Jane Doe". The name starts with an upper-case letter.
 * The repeat has a limit, so the regex is linear.
 */
const BY_NAME = /(?:^|[\s|·•,(])[Bb]y\s{1,3}(\p{Lu}[^,|·•—–\d()]{1,59})/u;

/** A Korean name: 2 to 4 Hangul syllables. */
const HANGUL_NAME = /^[가-힣]{2,4}$/u;
/** A Chinese or Japanese name: 2 to 4 Han characters, with an optional space between the family name and the given name. */
const HAN_NAME = /^\p{sc=Han}{1,3} ?\p{sc=Han}{1,3}$/u;
/**
 * The CJK bylines. The repeats have a bound, so the regexes are linear.
 * - Korean: "이재영 기자", "이재영 특파원", "이재영 선임기자". The title word is not part of a longer word ("기자회견").
 * - Japanese: "山田太郎記者", "山田 太郎 記者".
 * - Chinese: "记者 张三", "新华社记者张三报道" (the name after 记者 or 記者), and "张三 记者" (the name before it).
 *   Without a space after 记者, a sign or a word ("报道") must end the name.
 */
const CJK_BYLINES: readonly RegExp[] = [
  /(?<![가-힣])([가-힣]{2,4}) ?(?:선임|수석|객원|전문)?(?:기자|특파원)(?![가-힣])/u,
  /(?<![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}])(\p{sc=Han}{1,3} ?\p{sc=Han}{1,3}) ?[記记]者(?![\p{sc=Han}])/u,
  // Without a space after 记者, a sign or a word must end the name, so "记者会" (a press conference) is not a byline.
  /[記记]者(?: (\p{sc=Han}{2,3})(?=$|[\s,，、。/／)）]|报道|報導|摄|攝)|(\p{sc=Han}{2,3})(?=[\s,，、。/／)）]|报道|報導|摄|攝))/u,
];
/** The CJK byline search reads at most this number of characters of the main content. */
const CJK_LEAD_CHARS = 1_500;
/** The class-name parts of a caption or a photo credit. A byline in a caption names the photographer, not the author. */
const CAPTION_PARTS = new Set(["caption", "desc", "credit", "photo", "img", "image"]);

/** The author name in a CJK byline ("이재영 기자", "山田太郎記者", "记者 张三"), or null. */
export function cjkBylineName(text: string): string | null {
  for (const re of CJK_BYLINES) {
    const m = re.exec(text);
    const name = m?.[1] ?? m?.[2];
    if (name && isCjkName(name)) return name;
  }
  return null;
}

/** True when a text is a Korean name (2 to 4 Hangul syllables) or a Chinese or Japanese name (2 to 4 Han characters). */
export function isCjkName(text: string): boolean {
  return HANGUL_NAME.test(text) || (HAN_NAME.test(text) && text.replace(" ", "").length <= 4);
}

/** True for a caption element: a `<figcaption>`, or a class with a caption part (`img_desc`, `photo-credit`). */
function isCaption(n: DomNode): boolean {
  return n.name === "figcaption" || classTokens(n).some((token) => token.split(/[-_]+/).some((p) => CAPTION_PARTS.has(p)));
}

/** The first `CJK_LEAD_CHARS` characters of the main content, without captions. */
function leadText(main: MainContent): string {
  let text = "";
  walkMain<0>(main, 0, (n) => {
    if (text.length >= CJK_LEAD_CHARS) return false;
    if (n.type === "text") {
      text += ` ${n.data ?? ""}`;
      return 0;
    }
    return isCaption(n) ? false : 0;
  });
  return text.slice(0, CJK_LEAD_CHARS);
}

/**
 * The name in a byline text: the text without a "By" prefix, cut at the first stop word.
 * Null when the result does not look like a person name (see `isNameLike`).
 */
export function nameFromByline(text: string): string | null {
  const cjk = cjkBylineName(text);
  if (cjk) return cjk;
  const stripped = clean(text).replace(BYLINE_PREFIX, "");
  const words: string[] = [];
  for (const w of stripped.split(" ")) {
    const bare = w.replace(/[.,;:]+$/, "");
    if (!bare || NAME_STOP_WORDS.has(bare.toLowerCase())) break;
    words.push(bare);
    if (bare !== w) break;
  }
  const name = words.join(" ");
  return isNameLike(name) ? name : null;
}

/**
 * True when a text looks like a person name. A name has 2 to 5 words, at most 60 characters and no digit.
 * Most words start with an upper-case letter, and no word is a call to action ("Subscribe", "Follow").
 */
export function isNameLike(text: string): boolean {
  if (text.length < BYLINE_MIN_CHARS || text.length > NAME_MAX_CHARS || /\d/.test(text)) return false;
  const words = text.split(" ").filter(Boolean);
  if (words.length < NAME_MIN_WORDS || words.length > NAME_MAX_WORDS) return false;
  if (words.some((w) => ACTION_WORDS.has(w.toLowerCase()))) return false;
  const named = words.filter((w) => /^\p{Lu}/u.test(w) || NAME_PARTICLES.has(w.toLowerCase())).length;
  const capitals = words.filter((w) => /^\p{Lu}/u.test(w)).length;
  return named === words.length && capitals >= Math.ceil(words.length / 2);
}

/** True when one class token marks a byline, for example `author`, `byline`, `post-author` or `c-byline__name`. */
function isBylineClass(n: DomNode): boolean {
  return classTokens(n).some((token) => {
    const parts = token.split(/[-_]+/);
    return parts.some((p) => BYLINE_PARTS.has(p)) && !parts.some((p) => NOT_BYLINE_PARTS.has(p));
  });
}

/** The maximum number of nodes that `countLinks` visits. */
const COUNT_LINKS_BUDGET = 2_000;

/**
 * The number of links in an element, at most `limit + 1`. The walk stops after `COUNT_LINKS_BUDGET` nodes,
 * and then the result is `limit + 1`: an element of that size is not a byline.
 */
export function countLinks(el: DomNode, limit: number): number {
  const stack: DomNode[] = [...(el.children ?? [])];
  let found = 0;
  let visited = 0;
  while (stack.length) {
    if (++visited > COUNT_LINKS_BUDGET) return limit + 1;
    const n = stack.pop()!;
    if (n.type !== "tag") continue;
    if (n.name === "a" && ++found > limit) return found;
    if (n.children) for (const c of n.children) stack.push(c);
  }
  return found;
}

/**
 * The first byline found, in this order:
 * 1. `rel="author"`, `itemprop="author"`, `<meta name="author">`
 * 2. the author of the JSON-LD Article, forum post, social post, question or recipe (a string, a Person or an array of them)
 * 3. an element with a byline class token (`author`, `byline`, `post-author`, …) that contains a name
 * 4. a "By <Name>" line in the article header ("By", "Posted by", "Written by")
 * 5. a link in the article header to an author page (for example `/author/jane`)
 * 6. a CJK byline at the start of the main content, outside captions ("이재영 기자", "山田太郎記者", "记者 张三")
 */
export function findAuthor($: Doc, region: readonly DomNode[], headerLines: string[], main?: MainContent): Byline | null {
  const found = (name: string, source: AuthorSource): Byline => ({ name: cap(name, CAP_NAME), source });

  const relAuthor = clean(boundedText(selectFirst($, isRelAuthor), CLASS_TEXT_CHARS));
  if (relAuthor) return found(relAuthor, "rel-author");

  const prop = selectFirst($, hasAttrToken("itemprop", "author"));
  const propNameEl = prop ? selectBelow($, [prop], hasAttrToken("itemprop", "name"), { limit: 1 })[0] : undefined;
  const propName =
    clean(propNameEl?.attribs?.["content"]) ||
    clean(boundedText(propNameEl, CLASS_TEXT_CHARS)) ||
    clean(prop?.attribs?.["content"]) ||
    clean(boundedText(prop, CLASS_TEXT_CHARS));
  if (propName) return found(propName, "itemprop");

  const metaAuthor = meta($, "author");
  if (metaAuthor && !metaAuthor.includes("://")) return found(metaAuthor, "meta");

  const content = findContentEntity(pageJsonLd($));
  const ldNames = content ? authorNames(content) : [];
  if (ldNames.length) return found(ldNames.join(", "), "jsonld");

  const body = selectFirst($, isTag("body"));
  for (const el of body ? selectBelow($, [body], isClassCandidate, { limit: MAX_CLASS_ELEMENTS }) : []) {
    if (!isBylineClass(el) || countLinks(el, BYLINE_MAX_LINKS) > BYLINE_MAX_LINKS) continue;
    const name = nameFromByline(boundedText(el, CLASS_TEXT_CHARS, " "));
    if (name) return found(name, "class");
  }

  for (const line of headerLines) {
    const m = BY_NAME.exec(line);
    const name = (m?.[1] ? nameFromByline(m[1]) : null) ?? cjkBylineName(line);
    if (name) return found(name, "by-text");
  }

  // The test keeps only the links to an author page. A header with a long menu of other links
  // (tags, sections) cannot fill the limit before the byline.
  const links = selectBelow($, region, isAuthorLink, { limit: MAX_HEADER_LINKS, self: true });
  for (const a of links) {
    const text = clean(boundedText(a, NAME_MAX_CHARS + 1, " "));
    if (isNameLike(text)) return found(text, "author-link");
  }

  const cjk = main ? cjkBylineName(leadText(main)) : null;
  if (cjk) return found(cjk, "by-text");
  return null;
}
