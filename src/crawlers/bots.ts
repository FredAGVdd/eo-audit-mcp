/**
 * The registry of search engines and AI crawlers: tokens, vendors, purposes, robots.txt behaviour
 * and the weights of the `crawlers.answer` score.
 *
 * The bot groups show the cost of a block:
 * - `search`   — classic search indexes. Google AI Overviews, AI Mode and Microsoft Copilot also use
 *                these indexes, so Googlebot and Bingbot also have a weight in `crawlers.answer`.
 * - `answer`   — AI answer engines that crawl pages to cite them in answers.
 * - `user`     — fetchers that get one page when a user asks for it. The report shows them, but the
 *                score does not include them. Some vendors say that robots.txt may not apply to them.
 * - `training` — crawlers that collect data to train models. A block on these crawlers
 *                is a valid business decision and does not remove the site from AI
 *                answers. The report shows them, but the score does not include them.
 */

export type BotPurpose = "search" | "answer" | "user" | "training";

export interface Bot {
  token: string;
  vendor: string;
  purpose: BotPurpose;
  /** True only when the vendor says that the bot obeys robots.txt. */
  respectsRobots: boolean;
  /** More information about the bot, if necessary. */
  note?: string;
}

/** An entry of `ANSWER_CRAWLERS`. */
export interface AnswerCrawler {
  /** The weight of the crawler in the `crawlers.answer` score. */
  weight: number;
  /** The AI answer surface that the site loses when robots.txt blocks the crawler. */
  surface: string;
  /** Why the crawler has this weight. */
  reason: string;
}

/**
 * The crawlers that the `crawlers.answer` score includes, with their weights.
 * The weights are a judgement of the approximate reach of each answer surface in 2026, not measured data.
 * The total weight is 17.
 */
export const ANSWER_CRAWLERS: Readonly<Record<string, AnswerCrawler>> = {
  Googlebot: {
    weight: 3,
    surface: "Google AI Overviews and AI Mode",
    reason: "Google AI Overviews and AI Mode use the Google Search index, which has the largest reach.",
  },
  Bingbot: {
    weight: 2,
    surface: "Microsoft Copilot",
    reason: "The Bing index supplies Microsoft Copilot and other answer engines.",
  },
  "OAI-SearchBot": {
    weight: 3,
    surface: "ChatGPT search",
    reason: "ChatGPT search has the largest share of referral traffic of the AI chat assistants.",
  },
  PerplexityBot: { weight: 2, surface: "Perplexity", reason: "Perplexity cites its sources in each answer." },
  "Claude-SearchBot": { weight: 2, surface: "Claude search", reason: "Claude uses this crawler for web search." },
  Applebot: {
    weight: 2,
    surface: "Siri, Spotlight and Apple Intelligence",
    reason: "Apple devices show these answers to many users.",
  },
  "Meta-WebIndexer": { weight: 1, surface: "Meta AI", reason: "Meta AI sends little referral traffic." },
  DuckAssistBot: { weight: 1, surface: "DuckDuckGo DuckAssist", reason: "DuckAssist has a small reach." },
  "Amzn-SearchBot": {
    weight: 1,
    surface: "Alexa and Amazon search",
    reason: "Alexa and other Amazon services show answers from this index. Their reach for web content is small.",
  },
};

/** The weight of each crawler in the `crawlers.answer` score (from `ANSWER_CRAWLERS`). */
export const ANSWER_BOT_WEIGHTS: Readonly<Record<string, number>> = Object.fromEntries(
  Object.entries(ANSWER_CRAWLERS).map(([token, a]) => [token, a.weight]),
);

/**
 * The weight of a bot in the `crawlers.answer` score. A bot of the `answer` group that is not in
 * `ANSWER_CRAWLERS` gets 1. A bot of another group that is not in `ANSWER_CRAWLERS` gets 0.
 */
export function answerWeight(bot: Pick<Bot, "token" | "purpose">): number {
  if (Object.hasOwn(ANSWER_CRAWLERS, bot.token)) return ANSWER_CRAWLERS[bot.token]?.weight ?? 0;
  return bot.purpose === "answer" ? 1 : 0;
}

/** The answer surface of a crawler, or the token when `ANSWER_CRAWLERS` has no entry for it. */
export function answerSurface(token: string): string {
  return Object.hasOwn(ANSWER_CRAWLERS, token) ? (ANSWER_CRAWLERS[token]?.surface ?? token) : token;
}

const USER_FETCH = "Fetches a page when a user asks for it.";

/** Meta names exceptions only for its user and link-preview fetchers. It makes no general statement. */
const META_ROBOTS =
  "Meta tells site owners to use robots.txt for this crawler, but does not say clearly that the crawler obeys it.";

export const BOTS: Bot[] = [
  { token: "Googlebot", vendor: "Google", purpose: "search", respectsRobots: true },
  {
    token: "Bingbot",
    vendor: "Microsoft",
    purpose: "search",
    respectsRobots: true,
    note: "The Bing index supplies Microsoft Copilot and other answer engines.",
  },
  { token: "OAI-SearchBot", vendor: "OpenAI", purpose: "answer", respectsRobots: true },
  { token: "Claude-SearchBot", vendor: "Anthropic", purpose: "answer", respectsRobots: true },
  { token: "PerplexityBot", vendor: "Perplexity", purpose: "answer", respectsRobots: true },
  { token: "DuckAssistBot", vendor: "DuckDuckGo", purpose: "answer", respectsRobots: true },
  {
    token: "Meta-WebIndexer",
    vendor: "Meta",
    purpose: "answer",
    respectsRobots: false,
    note: META_ROBOTS,
  },
  {
    token: "Amzn-SearchBot",
    vendor: "Amazon",
    purpose: "answer",
    respectsRobots: true,
    note:
      "Amazon says that it does not use this crawler to train AI models. " +
      "When robots.txt has no group for it, Amazon says that it obeys the rules for other search bots. The tool uses the * group.",
  },
  {
    token: "Applebot",
    vendor: "Apple",
    purpose: "answer",
    respectsRobots: true,
    note: "When robots.txt has no Applebot group, Applebot obeys the Googlebot group.",
  },
  {
    token: "ChatGPT-User",
    vendor: "OpenAI",
    purpose: "user",
    respectsRobots: false,
    note: `${USER_FETCH} OpenAI says that robots.txt rules may not apply to it.`,
  },
  {
    token: "Claude-User",
    vendor: "Anthropic",
    purpose: "user",
    respectsRobots: true,
    note: `${USER_FETCH} Anthropic says that it obeys robots.txt.`,
  },
  {
    token: "Perplexity-User",
    vendor: "Perplexity",
    purpose: "user",
    respectsRobots: false,
    note: `${USER_FETCH} Perplexity says that it generally ignores robots.txt.`,
  },
  {
    token: "MistralAI-User",
    vendor: "Mistral AI",
    purpose: "user",
    respectsRobots: false,
    note: `${USER_FETCH} Mistral lists the token for robots.txt, but does not say clearly that the fetcher obeys it.`,
  },
  {
    token: "Meta-ExternalFetcher",
    vendor: "Meta",
    purpose: "user",
    respectsRobots: false,
    note: `${USER_FETCH} Meta says that it can bypass robots.txt.`,
  },
  {
    token: "Amzn-User",
    vendor: "Amazon",
    purpose: "user",
    respectsRobots: false,
    note: `${USER_FETCH} Amazon says that it may not obey all robots.txt rules.`,
  },
  { token: "GPTBot", vendor: "OpenAI", purpose: "training", respectsRobots: true },
  { token: "ClaudeBot", vendor: "Anthropic", purpose: "training", respectsRobots: true },
  {
    token: "Google-Extended",
    vendor: "Google",
    purpose: "training",
    respectsRobots: true,
    note: "Gemini training and grounding. It does not change Google Search or AI Overviews.",
  },
  { token: "Applebot-Extended", vendor: "Apple", purpose: "training", respectsRobots: true },
  { token: "CCBot", vendor: "Common Crawl", purpose: "training", respectsRobots: true },
  { token: "meta-externalagent", vendor: "Meta", purpose: "training", respectsRobots: false, note: META_ROBOTS },
  {
    token: "Amazonbot",
    vendor: "Amazon",
    purpose: "training",
    respectsRobots: true,
    note: "Amazon says that it can use the data to train AI models and to improve its products.",
  },
];

/**
 * The group that a bot obeys when robots.txt has no group for the bot, before the `*` group.
 * Apple documents that Applebot follows the Googlebot rules in this case. Keys and values are lowercase.
 */
export const FALLBACK_AGENT: ReadonlyMap<string, string> = new Map([["applebot", "googlebot"]]);

/** Why the score does not include the user-initiated fetchers. The report gives this text in `note`. */
export const USER_FETCHERS_NOTE =
  "The report shows user-initiated fetchers (purpose `user`), but the score does not include them. " +
  "They fetch a page only when a user asks for it. " +
  "OpenAI says that robots.txt rules may not apply to ChatGPT-User. " +
  "Perplexity says that Perplexity-User generally ignores robots.txt, and Meta says that Meta-ExternalFetcher can bypass it. " +
  "Amazon says that Amzn-User may not obey all robots.txt rules. " +
  "Anthropic says that Claude-User obeys robots.txt. Mistral does not say clearly how MistralAI-User uses robots.txt.";
