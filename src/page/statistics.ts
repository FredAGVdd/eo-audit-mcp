/**
 * Numeric facts in a plain text, for example a percentage, an amount of money or a number with a unit.
 * A ratio, a change in points and a count of people or things are also facts. An age is not a fact.
 * A number in a name or a label is not a fact: "COVID-19", "Windows 11", "Section 2", "page 3 of 10".
 *
 * One regex finds each number and the currency before it. Fixed-size windows before and after the
 * number then decide if the number is a fact. Each window test has an anchor and bounded repeats,
 * so the search is linear in the length of the text.
 */
import { cap } from "../text.js";

/** The maximum number of statistics that `findStatistics` counts. */
export const MAX_STATISTICS = 50;
/** The maximum number of examples that `findStatistics` returns. */
export const MAX_STATISTIC_EXAMPLES = 3;
/** The maximum length of one example in the tool output. */
export const CAP_STATISTIC = 60;
/** The number of characters after a number that the tests read. */
const AFTER_WINDOW = 48;
/** The number of characters before a number that the tests read. */
const BEFORE_WINDOW = 24;

/** The ISO 4217 codes that the search knows. */
const CURRENCY_CODES = "USD|EUR|GBP|JPY|CHF|CAD|AUD|NZD|INR|CNY|SEK|NOK|DKK|PLN|BRL|MXN|ZAR|SGD|HKD|KRW";
/** The letters of the scripts that do not put spaces between words: Han, Hiragana, Katakana and Hangul. */
const CJK_LETTER = "[\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Hangul}]";
/**
 * A number, with an optional currency sign or ISO code before it. The number does not continue a
 * word or another number ("v2", "1.2.3" after the first part). A CJK letter can come right before the number,
 * because these scripts do not put a space before a number ("約4万人"). Each repeat has a bound, so the regex is linear.
 */
const CANDIDATE = new RegExp(
  `(?:([$€£¥₹])\\s?|\\b(${CURRENCY_CODES})\\s)?(?<![\\p{N}_.,])(?<!(?!${CJK_LETTER})\\p{L})(\\d{1,12}(?:[.,]\\d{1,12}){0,4})`,
  "gu",
);

const SCALE = "(?:thousand|million|billion|trillion|k|m|mn|bn|tn)\\b";
const CURRENCY_WORDS =
  "(?:euros?|dollars?|pounds?|pence|cents?|yen|yuan|francs?|rupees?|krona|kronor|krone|kroner|reais|pesos?|rand|usd|eur|gbp|jpy|chf)\\b";
const UNITS = [
  "°\\s?[cf]\\b",
  "°",
  "%",
  "×",
  "x\\b",
  "(?:percent|per\\s?cent|pc|pp|prozent|pour\\s?cent|por\\s?ciento|procent|per\\s?cento)\\b",
  "(?:km\\/h|kph|mph|kwh|mwh|gwh|twh|kw|mw|gw|ghz|mhz|khz|hz|tb|gb|mb|kb|ms|μs|ns|km|cm|mm|mi|kg|mg|lbs?|oz|ml|kcal|cal|ft|sq\\s?ft|m2|m²|m3|m³)\\b",
  // The CJK compatibility units have no word boundary after them: "120㎞로", "25℃".
  "[㎞㎏㎎㎡㎝㎜㏄㎖㎗㎘ℓ℃㎾㎿㎐㎒㎓㎳㎈㎉]",
  "(?:kilometres?|kilometers?|metres?|meters?|miles?|kilograms?|grams?|tonnes?|tons?|litres?|liters?|gallons?|degrees?|feet|foot|inches|acres?|hectares?|calories|watts?|volts?|bytes?|megabytes?|gigabytes?|terabytes?|pixels?|px)\\b",
].join("|");
/** A duration, a relative time or a reading time. It is page furniture, not a fact: "30 seconds", "4 hours ago", "5 min read". */
const DURATION = /^[\s-]{0,3}(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|yrs?)\b|^\s{0,3}(?:ago|left|remaining|read)\b/i;
/**
 * A CJK date, time, duration or age: "2026年", "11月", "3日", "16時", "12时", "2カ月", "50歳", and the Korean "2026년",
 * "11월", "3일", "5시", "2시간", "3개월", "50세". It is not a fact. A number before these counters is often part of a date.
 */
const CJK_DURATION = /^\s?(?:年|か月|カ月|ヶ月|ケ月|个月|個月|月|日|時|时|分|秒|歳|岁|歲|週|周|天|号|號|년|개월|월|일|시간|시|분|초|주|세|살)/u;
/**
 * The CJK scale characters: ten thousand, a hundred million, a thousand, a hundred. The Korean scales are
 * 조 (a trillion), 억 (a hundred million), 만 (ten thousand), 천 (a thousand) and 백 (a hundred).
 */
const CJK_SCALE = "[万萬億亿千百조억만천백]";
/**
 * The CJK counters and units after a number: percent, yen, yuan, people, cases, items, dollars, … The Korean 도 is degrees
 * ("15도"), and 곳 counts places.
 */
const CJK_COUNTER =
  "(?:%|円|元|人|件|名|个|個|道|家|台|倍|ドル|ユーロ|美元|欧元|新元|港元|英镑|ポンド|ウォン|トン|吨|公里|キロ|명|원|건|개|도|곳|배|가구|퍼센트|달러|톤)";
/**
 * A CJK amount after the number: scale characters with more digits ("万6千", "4만 6천"), an optional "more than" mark
 * (多, 余), and a counter ("人"). A scale without a counter is also an amount ("4万"). The repeats have a bound.
 */
const CJK_AMOUNT = new RegExp(`^(?:${CJK_SCALE}\\s?\\d{0,4}\\s?){0,3}[多余餘]?${CJK_COUNTER}|^(?:${CJK_SCALE}\\d{0,4}){1,3}`, "u");
/**
 * A range after the first number: "0∼9", "1.5～3.5", "5-8", "10 – 15". The fact is the range with the unit
 * after the second number ("0∼9도", "1.5∼3.5m"). The signs are the tilde, the tilde operator, the wave dash, the hyphen and the dash.
 */
const RANGE = /^\s?[~∼〜–—-]\s?\d{1,12}(?:[.,]\d{1,12}){0,4}/u;
/** The nouns that a small number counts: "40 people", "300 new users". */
const COUNTED_NOUNS =
  "(?:people|persons|adults|children|kids|men|women|users|members|votes|voters|customers|clients|companies|firms|businesses|countries|cities|states|employees|staff|workers|jobs|patients|students|teachers|doctors|nurses|deaths|cases|infections|participants|respondents|visitors|viewers|readers|subscribers|followers|downloads|installs|developers|organi[sz]ations|schools|hospitals|homes|households|families|species|languages|stores|shops|products|apps|projects|websites|sites|sources|studies|papers|experts|scientists|researchers|soldiers|troops|refugees|migrants|passengers|flights|cars|vehicles|units|copies|tickets|seats|lives)\\b";

/** A percentage, a multiplier, a scale, a currency word or a unit right after the number. */
const SUFFIX = new RegExp(`^\\s?(?:${SCALE}(?:\\s{1,3}${CURRENCY_WORDS})?|${CURRENCY_WORDS}|${UNITS})`, "iu");
/** A scale word, for the amount after a currency sign: "$1.9 trillion". */
const SCALE_ONLY = new RegExp(`^\\s?${SCALE}`, "i");
/** A number right after a word and a hyphen is part of a name: "COVID-19", "A-10", "Boeing 737-800". */
const AFTER_HYPHEN = /[\p{L}\p{N}][-‐‑]$/u;
/**
 * A label word before the number. Then the number is a reference, not a fact.
 * Examples: "Section 2", "page 3 of 10 sources", "Chapter 2 in 3 parts". The optional part reads a second number after "of", "in" or "to".
 */
const LABEL_BEFORE =
  /(?:^|[^\p{L}])(?:sections?|chapters?|pages?|parts?|versions?|steps?|levels?|episodes?|seasons?|volumes?|figures?|tables?|fig|vol|pp?|no|nr)\.?\s{0,3}(?:\d{1,6}\s{1,3}(?:of|in|to)\s{1,3})?$/iu;
/** The word right before the number. */
const WORD_BEFORE = /(\p{L}[\p{L}\p{N}'’]{0,30})\s{1,3}$/u;
/**
 * The words with a capital letter that can come before a count at the start of a sentence: "About 40 people",
 * "The 300 users". Another word with a capital letter before a count is a name: "Windows 11 users", "iPhone 15 apps".
 */
const COMMON_WORDS = new Set([
  ...["a", "an", "the", "and", "but", "or", "so", "yet", "of", "in", "on", "at", "by", "for", "from", "to", "with", "into"],
  ...["about", "around", "almost", "nearly", "over", "under", "above", "below", "more", "fewer", "less", "than", "some"],
  ...["only", "just", "all", "up", "down", "roughly", "approximately", "exactly", "another", "these", "those", "this"],
  ...["that", "its", "their", "our", "his", "her", "my", "your", "we", "they", "it", "he", "she", "i", "each", "every"],
  ...["now", "today", "since", "after", "before", "when", "while", "many", "most", "least", "still", "already", "also"],
  ...["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"],
]);
/** A dimension or a product: "3 x 4", "2 × 2". */
const DIMENSION = /^\s?[x×]\s?\d/i;
/** The numbers that, with an upper-case "K", give a video resolution ("4K video"), not a thousand. */
const RESOLUTIONS = new Set(["1", "2", "4", "5", "6", "8", "10", "12", "16"]);
/** A ratio: "1 in 3", "one in 3" does not count (the number comes first). */
const RATIO = /^\s{1,3}in\s{1,3}\d{1,6}\b/i;
/** A change in points or percent, with "up", "down", "rose by" or "fell by" before the number. */
const CHANGE_BEFORE = /\b(?:up|down|by|rose|fell|gained|lost|dropped|climbed)\s{1,3}$/i;
const POINTS_AFTER = /^\s{1,3}(?:percentage\s{1,3})?(?:points?|pts)\b/i;
/**
 * A number and a counted noun, with at most one lower-case word between them. The test is case-sensitive,
 * so a title such as "2025 Giving Users" does not count.
 */
const COUNTED = new RegExp(`^\\s{1,3}(?:\\p{Ll}{2,15}\\s{1,3})?${COUNTED_NOUNS}`, "u");
/** A number with the shape of a year. A year and a noun is not a count: "2025 users" is often "in 2025, users …". */
const YEAR_LIKE = /^(?:19|20)\d{2}$/;
/**
 * A number of 1,000 or more with thousands separators and a noun after it: "6,000 members".
 * Spanish, German and other languages use a period as the separator: "30.000 vecinos".
 */
const THOUSANDS = /^\d{1,3}(?:,\d{3}){1,4}(?:\.\d{1,12})?$|^\d{1,3}(?:\.\d{3}){1,4}(?:,\d{1,12})?$/;
const NOUN_AFTER = /^\s{1,3}(\p{Ll}{3,20})\b/u;
/** The words after a number that are not a counted noun. */
const NOT_NOUNS = new Set([
  "and",
  "the",
  "for",
  "with",
  "from",
  "that",
  "this",
  "are",
  "were",
  "was",
  "has",
  "have",
  "had",
  "will",
  "more",
  "than",
  "but",
  "into",
  "over",
  "under",
  "about",
  "times",
]);

export interface Statistics {
  /** The number of different numeric facts found, at most `MAX_STATISTICS`. */
  count: number;
  /** The first numeric facts, at most `MAX_STATISTIC_EXAMPLES`, each capped. */
  examples: string[];
}

/**
 * The text of the numeric fact that starts at the number, or null when the number is not a fact.
 * `currency` is the currency sign or code before the number, if any.
 */
function factAt(text: string, start: number, number: string, currency: string): string | null {
  const end = start + number.length;
  const after = text.slice(end, end + AFTER_WINDOW);
  const suffix = SUFFIX.exec(after)?.[0];
  if (currency) return currency + number + (suffix && SCALE_ONLY.test(suffix) ? suffix : "");
  const before = text.slice(Math.max(0, start - BEFORE_WINDOW), start);
  if (AFTER_HYPHEN.test(before) || LABEL_BEFORE.test(before) || DIMENSION.test(after)) return null;
  // Ages ("65-year-old", "40 years old") are durations for this test.
  if (DURATION.test(after) || CJK_DURATION.test(after)) return null;
  const range = RANGE.exec(after)?.[0];
  if (range) {
    const rest = after.slice(range.length);
    if (DURATION.test(rest) || CJK_DURATION.test(rest)) return null;
    const unit = CJK_AMOUNT.exec(rest)?.[0] ?? SUFFIX.exec(rest)?.[0];
    if (unit) return number + range + unit;
  }
  const cjk = CJK_AMOUNT.exec(after)?.[0];
  if (cjk) return number + cjk;
  if (suffix) return isResolution(number, suffix, after) ? null : number + suffix;
  const points = POINTS_AFTER.exec(after)?.[0];
  if (points && CHANGE_BEFORE.test(before)) return number + points;
  // A count, a ratio or a number with a noun after a name is a version or a model: "Windows 11 users".
  if (isNameBefore(before)) return null;
  const ratio = RATIO.exec(after)?.[0];
  if (ratio) return number + ratio;
  const counted = YEAR_LIKE.test(number) ? undefined : COUNTED.exec(after)?.[0];
  if (counted) return number + counted;
  if (THOUSANDS.test(number)) {
    const noun = NOUN_AFTER.exec(after);
    if (noun?.[1] && !NOT_NOUNS.has(noun[1])) return number + noun[0];
  }
  return null;
}

/** True for "4K", "8K video": an upper-case "K" right after a resolution number, without a counted noun after it ("8K followers"). */
function isResolution(number: string, suffix: string, after: string): boolean {
  return suffix === "K" && RESOLUTIONS.has(number) && !COUNTED.test(after.slice(suffix.length));
}

/** True when the word right before the number has a capital letter and is not a common word (see `COMMON_WORDS`). */
function isNameBefore(before: string): boolean {
  const word = WORD_BEFORE.exec(before)?.[1];
  return word !== undefined && /\p{Lu}/u.test(word) && !COMMON_WORDS.has(word.toLowerCase());
}

/** The offset from a full-width form (U+FF01 to U+FF5E) to the ASCII form. */
const FULL_WIDTH_OFFSET = 0xfee0;

/**
 * The text with full-width digits, letters, percent signs, commas, periods and tildes changed to ASCII
 * ("４万人" → "4万人", "３ｋｍ" → "3km"). Each character keeps its position, because the result has the same length.
 */
function halfWidth(text: string): string {
  return text.replace(/[０-９Ａ-Ｚａ-ｚ％，．～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - FULL_WIDTH_OFFSET));
}

/**
 * The numeric facts in a plain text. A fact is one of these:
 * - a percentage, a multiplier or a change in points ("42%", "3x", "up 12 points")
 * - an amount of money ("$1.9 trillion", "USD 500", "500 euros")
 * - a number with a scale or a unit ("1.2 trillion", "2.4bn", "120 km", "7°C")
 * - a ratio ("1 in 3 adults")
 * - a count: a number and a counted noun ("40 people"), or a number of 1,000 or more and a noun ("50,000 votes").
 * - a CJK amount: a number with CJK scale characters or a counter ("4万6千人", "133道", "100円", "30％", "15도", "3억 원")
 * - a range with a unit ("0∼9도", "1.5∼3.5ｍ", "5-8%")
 *
 * These numbers do not count:
 * - durations, relative times, reading times and ages, for example "30 seconds", "5 min read" or "65-year-old"
 * - CJK dates, times and durations ("2026年", "11月3日", "16時", "2カ月", "2026년", "3일")
 * - a number in a name: after a word and a hyphen ("COVID-19"), or a count after a name ("Windows 11 users")
 * - a reference after a label word ("Section 2", "page 3 of 10 sources", "Chapter 2 in 3 parts")
 * - a dimension ("3 x 4") and a video resolution ("4K")
 * The same fact counts once, so a price that the page repeats counts once.
 */
export function findStatistics(input: string): Statistics {
  const text = halfWidth(input);
  const seen = new Set<string>();
  const examples: string[] = [];
  // The end of the last fact. A number inside it (the "3" of "1 in 3 adults") is part of that fact.
  let factEnd = 0;
  for (const m of text.matchAll(CANDIDATE)) {
    const number = m[3] ?? "";
    const currency = m[1] ?? (m[2] ? `${m[2]} ` : "");
    const start = m.index + m[0].length - number.length;
    if (start < factEnd) continue;
    const fact = factAt(text, start, number, currency);
    if (fact === null) continue;
    const offset = fact.indexOf(number);
    factEnd = offset >= 0 ? start - offset + fact.length : start + number.length;
    const key = fact.toLowerCase().replace(/\s+/g, "");
    if (seen.has(key)) continue;
    seen.add(key);
    if (examples.length < MAX_STATISTIC_EXAMPLES) examples.push(cap(fact.replace(/\s+/g, " ").trim(), CAP_STATISTIC));
    if (seen.size >= MAX_STATISTICS) break;
  }
  return { count: seen.size, examples };
}
