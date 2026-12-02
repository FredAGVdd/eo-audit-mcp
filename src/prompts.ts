import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GetPromptResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { MAX_COMPETITORS } from "./tools/geo-compare.js";

/**
 * MCP prompts: guided GEO workflows that a user selects in the prompt menu of the client.
 * Each prompt returns one user message. The message tells the agent which tools to call and in which order.
 * MCP sends prompt arguments as strings, so each schema here accepts a string.
 */

/** The maximum number of competitor URLs for `beat-competitor`. `geo_compare` accepts 1 to 3. */

/** Split a list of competitor URLs. Commas and whitespace separate the URLs. The function removes duplicates. */
export function parseCompetitors(value: string): string[] {
  const urls = value
    .split(/[\s,]+/)
    .map((u) => u.trim())
    .filter((u) => u.length > 0);
  return [...new Set(urls)];
}

/** Convert the `maxPages` argument to an integer, or return undefined when the argument is not there. */
export function parseMaxPages(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  return Number.parseInt(value.trim(), 10);
}

const urlArg = z
  .string()
  .trim()
  .min(1, "Give the URL of a page, for example https://example.com/blog/post.")
  .describe("The URL of the page, for example https://example.com/blog/post.");

const scopeArg = z
  .enum(["page", "site"])
  .optional()
  .describe('"page" audits one page with geo_score. "site" audits many pages with geo_score_site. Default: "page".');

const maxPagesArg = z
  .string()
  .optional()
  .refine((v) => {
    const n = parseMaxPages(v);
    return n === undefined || (/^\s*\d{1,15}\s*$/.test(v ?? "") && n >= 1 && Number.isSafeInteger(n));
  }, "maxPages must be a whole number of 1 or more.")
  .describe("Site scope only. The maximum number of pages to audit, 1 or more. Default: the server default.");

const competitorsArg = z
  .string()
  .refine((v) => {
    const n = parseCompetitors(v).length;
    return n >= 1 && n <= MAX_COMPETITORS;
  }, `Give 1 to ${MAX_COMPETITORS} competitor URLs, separated by commas.`)
  .describe(`1 to ${MAX_COMPETITORS} competitor page URLs, separated by commas.`);

const code = (s: string) => `\`${s}\``;

/** The steps that apply to each fix, for the page scope and for the site scope. */
const PATCH_RULES = () =>
  [
    `For each fix with a ${code("patch")}, show ${code("patch.apply")} and ${code("patch.content")}.`,
    `Replace each ${code("TODO:")} value of ${code("patch.placeholders")} only with a fact that I confirm. Never invent a name, a date, a logo URL or a price.`,
    `If you have the repository of the site open, apply the patch to the code after I agree. Find the layout or template file that writes the head tags and the JSON-LD. Find ${code("robots.txt")} in the public or static folder. If you do not have the repository, give me the patch.`,
    "For a fix without a patch, tell me the change in one or two sentences.",
    `Skip the items under "Reported, not scored" (${code("crawlers.firewall")} and ${code("llms.*")}), unless I ask for them.`,
    `Caution: a block of training crawlers for licensing, or ${code("noindex")}, can be a deliberate choice. Ask me before you change it.`,
  ];

function numbered(steps: string[]): string {
  return steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
}

export function auditAndFixText(url: string, scope: "page" | "site" = "page", maxPages?: number): string {
  if (scope === "site") {
    const call = `${code("geo_score_site")} with url ${code(url)}${maxPages === undefined ? "" : ` and maxPages ${maxPages}`}`;
    return [
      `Audit the site of ${url} for AI answer engines (GEO) and SEO. Then repair the site with me.`,
      "",
      numbered([
        `Call ${call}.`,
        `Explain the result in a maximum of 3 lines. Start with access: ${code("siteFixes")} for crawlers in robots.txt. Then give the averages and ${code("lowConfidencePages")}.`,
        `Process ${code("siteFixes")} first. They apply to all pages and can have a patch.`,
        `Then show ${code("recurringFixes")}, highest first. Each one fails on many pages.`,
        `Call ${code("geo_score")} on the 3 pages with the lowest ${code("score")}. Process their ${code("fixes")} in ${code("rank")} order.`,
        `If ${code("geoConfidence")} of a page is ${code("low")}, tell me. The GEO sub-score then measures only access and the page layout.`,
        ...PATCH_RULES(),
        `At the end, call ${call} again. Report the averages before and after. Changes that are not deployed do not show in the new result.`,
      ]),
    ].join("\n");
  }
  return [
    `Audit ${url} for AI answer engines (GEO) and SEO. Then repair the page with me.`,
    "",
    numbered([
      `Call ${code("geo_score")} with url ${code(url)}.`,
      "Explain the result in a maximum of 3 lines. Start with access: crawlers, snippet controls, rendering and indexing. Then give the GEO, SEO and overall scores.",
      `If ${code("geoConfidence")} is ${code("low")}, tell me. The GEO sub-score then measures only access and the page layout.`,
      `Process ${code("fixes")} in ${code("rank")} order. The order follows ${code("gain")}, the points that each fix recovers.`,
      ...PATCH_RULES(),
      `At the end, call ${code("geo_score")} with the same URL again. Report the scores before and after. Changes that are not deployed do not show in the new score.`,
    ]),
  ].join("\n");
}

export function beatCompetitorText(url: string, competitors: string[]): string {
  const list = competitors.map((c) => code(c)).join(", ");
  return [
    `Compare my page ${url} with these competitor pages: ${list}. Find the changes that make AI answer engines prefer my page.`,
    "",
    numbered([
      `Call ${code("geo_compare")} with url ${code(url)} and competitors [${list}].`,
      "Show where a competitor is ahead: access, structured data, evidence, freshness and meta tags. For each gap, tell in one sentence why it matters for AI answers.",
      `Select the 3 changes with the largest effect on my page. Use the ${code("gain")} of the fixes of my page.`,
      `If the ${code("geo_compare")} result has no patches, call ${code("geo_score")} with url ${code(url)} to get them.`,
      `For each change, show its ${code("patch")}, if it has one. Replace each ${code("TODO:")} value only with a fact that I confirm.`,
      "If a change has no patch, tell me the change in one or two sentences.",
      "Caution: never copy text, data, claims or markup values from a competitor page. Use a competitor only as an example of structure.",
      "Tell me that the score is a heuristic. A higher score does not guarantee more citations in AI answers.",
    ]),
  ].join("\n");
}

export function robotsAiAccessText(url: string): string {
  return [
    `Examine which search and AI crawlers can get ${url}, and what each block costs.`,
    "",
    numbered([
      `Call ${code("check_ai_crawlers")} with url ${code(url)}.`,
      [
        `Explain the four groups of ${code("crawlers")}, by ${code("purpose")}:`,
        `   - ${code("search")}: Googlebot and Bingbot. Their indexes also supply Google AI Overviews and Microsoft Copilot.`,
        `   - ${code("answer")}: the crawlers of answer engines, for example OAI-SearchBot, Claude-SearchBot and PerplexityBot.`,
        `   - ${code("user")}: fetchers that get a page only when a person asks for it in a chat. The score does not include them.`,
        `   - ${code("training")}: crawlers that collect data to train models, for example GPTBot, ClaudeBot and Google-Extended.`,
      ].join("\n"),
      `Show the tokens in ${code("blocked")} for each group. For each block, tell me the reach that it costs.`,
      "Tell me that a block of training crawlers does not remove the page from AI answers.",
      `Show the result of ${code("firewall")}. A firewall or CDN block is not in robots.txt, so a robots.txt change does not repair it.`,
      `Show the ${code("contentSignals")} lines, if there are some.`,
      "Ask me if I want answer engines and search crawlers to get the page.",
      `If I agree, call ${code("geo_score")} with url ${code(url)}. Show the ${code("robots.txt")} patch of the ${code("crawlers.answer")} or ${code("crawlers.search")} fix.`,
      "Caution: a block of training crawlers can be a licensing choice. Keep it, unless I ask you to remove it.",
      `If you have the repository of the site open, apply the patch to ${code("robots.txt")}. If you do not have the repository, give me the patch.`,
    ]),
  ].join("\n");
}

export function llmsTxtText(url: string): string {
  return [
    `Make a draft of ${code("/llms.txt")} for the site of ${url}.`,
    "",
    numbered([
      "Tell me first: llms.txt is a proposal (llmstxt.org). Coding agents read it. No AI answer engine has confirmed that it uses the file. The file does not change the score.",
      `Call ${code("check_llms_txt")} with url ${code(url)}. If the site has an llms.txt file, show its summary. Stop, unless I want a new version.`,
      `Call ${code("geo_score_site")} with url ${code(url)}.`,
      `Find the ${code("llms.present")} item in ${code("siteFixes")}. Show its ${code("patch.content")}.`,
      `If that item has no ${code("patch")}, the server refused the request for the file. Tell me, and stop.`,
      `Ask me for each ${code("TODO:")} value. Use only facts that I confirm.`,
      "Ask me which pages to remove, and which important pages to add.",
      `If you have the repository of the site open, write the file as ${code("llms.txt")} in the public or static folder. If you do not have the repository, give me the file.`,
    ]),
  ].join("\n");
}

const userMessage = (description: string, text: string): GetPromptResult => ({
  description,
  messages: [{ role: "user", content: { type: "text", text } }],
});

/** Register the GEO workflow prompts on the server. */
export function registerPrompts(server: McpServer): void {
  const auditDescription =
    "Audit a page or a site, then apply the fixes in score order. The agent asks you for each unknown value, and reports the score before and after.";
  server.registerPrompt(
    "audit-and-fix",
    {
      title: "Audit and fix a page or site",
      description: auditDescription,
      argsSchema: { url: urlArg, scope: scopeArg, maxPages: maxPagesArg },
    },
    ({ url, scope, maxPages }) =>
      userMessage(auditDescription, auditAndFixText(url, scope ?? "page", scope === "site" ? parseMaxPages(maxPages) : undefined)),
  );

  const competitorDescription =
    "Compare your page with 1 to 3 competitor pages. The agent shows where they are ahead and proposes the 3 changes with the largest effect.";
  server.registerPrompt(
    "beat-competitor",
    {
      title: "Compare with competitors",
      description: competitorDescription,
      argsSchema: { url: urlArg, competitors: competitorsArg },
    },
    ({ url, competitors }) => userMessage(competitorDescription, beatCompetitorText(url, parseCompetitors(competitors))),
  );

  const robotsDescription =
    "Examine which search, answer, user and training crawlers can get a page, and what each block costs. The agent keeps training blocks, unless you ask.";
  server.registerPrompt(
    "robots-ai-access",
    {
      title: "AI crawler access (robots.txt)",
      description: robotsDescription,
      argsSchema: { url: urlArg },
    },
    ({ url }) => userMessage(robotsDescription, robotsAiAccessText(url)),
  );

  const llmsDescription =
    "Make a draft of /llms.txt from the pages of a site. The agent asks you for each unknown value. No answer engine has confirmed that it uses the file.";
  server.registerPrompt(
    "llms-txt",
    {
      title: "Draft llms.txt",
      description: llmsDescription,
      argsSchema: { url: urlArg },
    },
    ({ url }) => userMessage(llmsDescription, llmsTxtText(url)),
  );
}
