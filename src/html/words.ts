/**
 * The word count of a text. For the scripts with spaces, the count uses the Unicode word rules. For the scripts
 * without spaces (see `DICTIONARY_SCRIPT`), it uses ICU word segmentation.
 */

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

/**
 * Count words with ICU word segmentation, so that a script without spaces (Chinese, Japanese,
 * Thai, …) counts per word, not per paragraph. `1,000` and `don't` count as one word.
 */
export function countWords(text: string): number {
  let n = 0;
  for (const chunk of segmentChunks(text)) n += countWordsInChunk(chunk);
  return n;
}

/**
 * Intl.Segmenter iteration is quadratic in the length of the string in current V8 versions
 * (40k words: about 1 s; a 5 MB page: minutes). Segment the text in chunks of about
 * SEGMENT_CHUNK characters. A chunk ends at whitespace, so no word is cut. Text without
 * whitespace (for example Chinese) is cut at the chunk length, which can split one word per chunk.
 */
const SEGMENT_CHUNK = 2000;

function* segmentChunks(text: string): Generator<string> {
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + SEGMENT_CHUNK, text.length);
    if (end < text.length) {
      // Look back (at most half a chunk) for whitespace, so that the cut falls between words.
      let cut = end;
      while (cut > start + SEGMENT_CHUNK / 2 && !isSpace(text.charCodeAt(cut))) cut--;
      if (cut > start + SEGMENT_CHUNK / 2) end = cut;
    }
    yield text.slice(start, end);
    start = end;
  }
}

function isSpace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13) || code === 160 || code === 0x3000;
}

/**
 * The scripts that ICU segments with a dictionary: Thai, Lao, Myanmar, Khmer, CJK, Hiragana and Katakana.
 * The range also has all other characters from U+2E80, for example Hangul and the surrogate pairs.
 * A chunk with one of them goes to Intl.Segmenter.
 */
const DICTIONARY_SCRIPT = /[\u0e00-\u109f\u1780-\u17ff\u2e80-\uffff]/;

function countWordsInChunk(text: string): number {
  return DICTIONARY_SCRIPT.test(text) ? countWordsIcu(text) : countWordsRuleBased(text);
}

const LETTER = /\p{L}/u;
const DIGIT = /\p{N}/u;
const MARK = /\p{M}/u;
/** The character classes of the rule-based count. */
const enum CharClass {
  Other,
  Letter,
  Digit,
  /** A combining mark. It belongs to the character before it. */
  Mark,
}

function charClass(c: number, ch: string): CharClass {
  if (c >= 48 && c <= 57) return CharClass.Digit;
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) return CharClass.Letter;
  if (c < 128) return CharClass.Other;
  if (DIGIT.test(ch)) return CharClass.Digit;
  if (LETTER.test(ch)) return CharClass.Letter;
  return MARK.test(ch) ? CharClass.Mark : CharClass.Other;
}

/**
 * The word count of the Unicode word boundary rules (UAX #29) for the scripts that separate words with spaces.
 * For these scripts, it gives the same result as `Intl.Segmenter` on usual text, and it is much faster.
 * These characters do not end a word:
 * - `.`, `'` and `’` between two letters or two digits ("e.g", "don't", "1.5")
 * - `:` and `·` between two letters
 * - `,` and `;` between two digits ("1,000")
 * - `_` in a word
 *
 * Rare sequences, for example an underscore alone or a combining mark after a punctuation mark, can give a different count.
 * A hyphen between two words joins them into one word ("well-known", "COVID-19"), as in `countWordsIcu`.
 */
function countWordsRuleBased(text: string): number {
  let n = 0;
  let prev = CharClass.Other;
  /** True when the word before the current position ended with a hyphen right after it. */
  let joined = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    const cls = charClass(c, text[i]!);
    if (cls === CharClass.Mark) {
      if (prev !== CharClass.Other) continue;
      joined = false;
      continue;
    }
    if (cls !== CharClass.Other) {
      if (prev === CharClass.Other && !joined) n++;
      joined = false;
      prev = cls;
      continue;
    }
    if (prev !== CharClass.Other && i + 1 < text.length) {
      const nextCls = charClass(text.charCodeAt(i + 1), text[i + 1]!);
      if (c === 95 /* _ */ && nextCls !== CharClass.Other) continue;
      if (nextCls !== CharClass.Other && joinsWord(c, prev, nextCls)) {
        // The next character continues the same word.
        prev = nextCls;
        i++;
        continue;
      }
      if (nextCls !== CharClass.Other && (c === 45 || c === 0x2011)) {
        joined = true;
        prev = CharClass.Other;
        continue;
      }
    }
    joined = false;
    prev = CharClass.Other;
  }
  return n;
}

/** True when the character `c` between two word characters keeps them in one word (see `countWordsRuleBased`). */
function joinsWord(c: number, before: CharClass, after: CharClass): boolean {
  if (before !== after) return false;
  // "." and the apostrophes join two letters or two digits.
  if (c === 46 || c === 39 || c === 0x2019 || c === 0x2018 || c === 0x2024 || c === 0xfe52 || c === 0xff07 || c === 0xff0e) return true;
  // ":" and "·" join two letters.
  if (before === CharClass.Letter) return c === 58 || c === 0xb7 || c === 0x387 || c === 0x5f4 || c === 0x2027 || c === 0xfe13 || c === 0xfe55 || c === 0xff1a;
  // "," and ";" join two digits.
  return c === 44 || c === 59 || c === 0x37e || c === 0x589 || c === 0x60c || c === 0x60d || c === 0x66c || c === 0x7f8 || c === 0x2044 || c === 0xfe10 || c === 0xfe14 || c === 0xfe50 || c === 0xfe54 || c === 0xff0c || c === 0xff1b;
}

function countWordsIcu(text: string): number {
  let n = 0;
  // ICU splits words at hyphens. Join `well-known`, `COVID-19` and `e-mail` again into one word.
  let prev: "word" | "hyphen-after-word" | "other" = "other";
  for (const seg of segmenter.segment(text)) {
    if (seg.isWordLike) {
      if (prev !== "hyphen-after-word") n++;
      prev = "word";
    } else {
      prev = prev === "word" && (seg.segment === "-" || seg.segment === "‑") ? "hyphen-after-word" : "other";
    }
  }
  return n;
}
