import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { AuditError, normalizeUrl, type FetchContext } from "./http.js";
import {
  aiCrawlersOutput,
  geoCompareOutput,
  geoScoreOutput,
  geoScoreSiteOutput,
  llmsTxtOutput,
  metaOgOutput,
  pageOutput,
  eoAuditOutput,
  structuredDataOutput,
  verifyOutput,
  webVitalsOutput,
} from "./schemas.js";
import { checkAiCrawlers } from "./tools/check-ai-crawlers.js";
import { checkLlmsTxt } from "./tools/check-llms-txt.js";
import { checkMetaOg } from "./tools/check-meta-og.js";
import { checkStructuredData } from "./tools/check-structured-data.js";
import { checkPage } from "./tools/check-page.js";
import { geoScore, renderMarkdown } from "./tools/geo-score.js";
import { MAX_COMPETITORS, geoCompare, renderCompareMarkdown } from "./tools/geo-compare.js";
import { SITE_DEADLINE_MS, geoScoreSite, renderSiteMarkdown } from "./tools/geo-score-site.js";
import { DEFAULT_SITE_PAGES } from "./site/types.js";
import { siteHostKey } from "./site/links.js";
import { registerPrompts } from "./prompts.js";
import type { CruxConfig } from "./perf/config.js";
import { checkWebVitals, renderWebVitalsMarkdown } from "./tools/check-web-vitals.js";
import { compactEoAudit, CRAWL_DEADLINE_MS, DEFAULT_CRAWL_PAGES, eoAuditFull, renderEoMarkdown } from "./tools/eo-audit.js";
import { DEFAULT_GEO_PAGES, GEO_DEADLINE_MS } from "./crawl/eo-audit.js";
import { compileUrlRules, emptyRules, LARGE_CRAWL_PAGES, MAX_PATTERN_LENGTH, MAX_PATTERNS, UrlPatternError } from "./crawl/url-rules.js";
import { buildPageModel, buildSiteModel, compactPageReport } from "./report/build.js";
import { eoReportFileName, renderEoAuditHtml } from "./report/eo-html.js";
import { renderHtmlReport } from "./report/html.js";
import { getReport, REPORT_URI_PREFIX, storeReport } from "./report/store.js";
import { reportFileName } from "./report/write.js";
import type { GeoScoreReport } from "./tools/geo-score.js";
import { DEFAULT_LOG_DAYS, MAX_LOG_DAYS, renderVerifyMarkdown, verifyCrawlerAccess } from "./tools/verify-crawler-access.js";
import type { ProbeOptions } from "./crawlers/firewall.js";
import { controlsSkippedReason, hasVerifiedSource, type VerifyConfig } from "./verify/config.js";

export { VERSION } from "./version.js";
import { VERSION } from "./version.js";

// No `.min(1)`: an empty string goes to normalizeUrl, which returns our own INVALID_URL error.
// With `.min(1)`, the SDK returns its generic schema-validation text.
const urlInput = {
  url: z
    .string()
    .describe(
      "The URL of the page to audit, for example https://example.com/blog/post. If the URL has no scheme, the server uses https:// (http:// for localhost).",
    ),
};

const annotations = {
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/** Remove the full pass/fail list from the tool output. Agents use `findings`, and the context window has a limited budget. */
function compact<T extends { checks?: unknown }>(report: T): Omit<T, "checks"> {
  const { checks: _checks, ...rest } = report;
  return rest;
}

/**
 * `structuredContent` contains the data. The text block contains a human-readable rendering
 * (geo_score), or the same JSON in minified form for clients that ignore structured content.
 */
function ok(data: object, text?: string): CallToolResult {
  return {
    content: [{ type: "text", text: text ?? JSON.stringify(data) }],
    structuredContent: data as Record<string, unknown>,
  };
}

/**
 * Put errors in the text block only. Each tool's `outputSchema` then describes success results,
 * and does not have to accept an `{ error }` shape.
 */
export function toolError(err: unknown): CallToolResult {
  const error =
    err instanceof AuditError
      ? err.toJSON()
      : err instanceof UrlPatternError
        ? { code: "INVALID_PATTERN", message: err.message }
        : { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error }) }],
  };
}

/** Wrap a tool body so that each failure becomes a structured MCP tool error, not a protocol error. */
function safe<A, E>(fn: (args: A, extra: E) => Promise<CallToolResult>): (args: A, extra: E) => Promise<CallToolResult> {
  return async (args, extra) => {
    try {
      return await fn(args, extra);
    } catch (err) {
      return toolError(err);
    }
  };
}

/** The opt-in input for the what-if projection. */
const whatIfInput = {
  whatIf: z
    .boolean()
    .optional()
    .describe(
      "Default false. True: also score a copy of each page with the suggested patches pasted in, in memory. The result then has `whatIf`: the projected score, the patches, the TODO values to fill and the fixes that stay open. The tool changes nothing on the site. Use it to show the user what the patches are worth before anyone edits the site.",
    ),
};

/** The opt-in input for the HTML report. */
const htmlReportInput = {
  htmlReport: z
    .boolean()
    .optional()
    .describe(
      "Default false. True: also make an interactive HTML report for people (scores, fix plan with patches, pages, crawlers). The result then has a resource_link to eo-audit://report/<id>. Give the link to the user; do not read the resource yourself. The report stays available for 60 minutes.",
    ),
};

/** The tool result with a link to a stored HTML report, after the normal content. */
function withReportLink(result: CallToolResult, html: string, name: string, description: string): CallToolResult {
  const uri = storeReport(html, name);
  return {
    ...result,
    content: [
      ...result.content,
      { type: "resource_link", uri, name, title: name, mimeType: "text/html", description },
      { type: "text", text: `HTML report: ${uri} (text/html, available for 60 minutes). Open it in the client to see the interactive report.` },
    ],
  };
}

/** The deny list and the priority list of a crawl or a site audit. */
function ruleInputs(what: "crawl" | "audit") {
  const patterns = z.array(z.string().max(MAX_PATTERN_LENGTH)).max(MAX_PATTERNS).optional();
  const syntax =
    "Pattern syntax: a glob on the path, for example /blog/** or /tag/*. * matches any characters except /, ** matches any characters. A glob with ? also reads the query. A glob that starts with http:// or https:// applies to the full URL. /text/flags is a regular expression on the path and the query when the text has one of \\ ^ $ ( ) [ ] { } | +.";
  return {
    deny: patterns.describe(
      `Up to ${MAX_PATTERNS} URL patterns that the ${what} never fetches, for example ["/changelog/**", "/tag/*"]. The ${what} gives an error when a pattern matches the start URL. ${syntax}`,
    ),
    priority: patterns.describe(`Up to ${MAX_PATTERNS} URL patterns that the ${what} fetches before the other URLs, for example ["/docs/**"]. Same syntax as deny.`),
  };
}

/** The input that confirms a run above LARGE_CRAWL_PAGES pages. */
const confirmInput = {
  confirmLargeCrawl: z
    .boolean()
    .optional()
    .describe(
      `Default false. A maxPages value above ${LARGE_CRAWL_PAGES} needs true; the default page limit does not. Without it, the tool fetches nothing and tells you to ask the user. Set it only after the user confirms the page limit.`,
    ),
};

/** The text of a result that asks for a confirmation of a large run. */
function confirmationText(tool: string, pages: number): string {
  return `The tool did not run. This run can fetch up to ${pages} pages, more than ${LARGE_CRAWL_PAGES}. Ask the user to confirm this page limit. If the user confirms, call ${tool} again with confirmLargeCrawl: true. Else call it again with a lower maxPages.`;
}

/** The structured part of a result that asks for a confirmation. */
function confirmationPart(tool: string, pages: number) {
  return { needsConfirmation: { maxPages: pages, threshold: LARGE_CRAWL_PAGES, message: confirmationText(tool, pages) } };
}

/** The start URL of a result without a fetch. It throws INVALID_URL for an incorrect URL, as the normal run does. */
function startOf(url: string): { href: string; origin: string } {
  const u = normalizeUrl(url);
  return { href: u.href, origin: u.origin };
}

/** The opt-in input for the control requests of the firewall probe. */
const firewallControlsInput = {
  firewallControls: z
    .boolean()
    .optional()
    .describe(
      "Default false. True: also send two control requests, a normal browser and a made-up bot name. Each crawler then gets an assessment: likely-blocked, possibly-blocked, likely-false-alarm, likely-ok or inconclusive. Set it only when the user asks for it. When the server has a verified source (access logs or a vendor fetch), the control requests do not run; use verify_crawler_access.",
    ),
};

export interface ServerOptions {
  /** Network policy for every fetch that the tools make (for example, block private networks). */
  network?: FetchContext;
  /**
   * The page cap of `geo_score_site` and of the GEO part of `eo_audit`. Default: no cap (stdio). The HTTP
   * transport uses HTTP_MAX_SITE_PAGES, so that one request cannot make a shared server send many requests to a site.
   */
  maxSitePages?: number;
  /**
   * The verified crawler access sources (access logs, vendor fetch), from environment variables.
   * The stdio transport reads them. The HTTP transport does not, because a remote client must not read the logs of the operator.
   */
  verify?: VerifyConfig;
  /**
   * The page cap of the crawl of `eo_audit`. Default: no cap (stdio). The HTTP transport uses
   * HTTP_MAX_CRAWL_PAGES, so that one request cannot make a shared server send many requests to a site.
   */
  maxCrawlPages?: number;
  /** The CrUX API key for Core Web Vitals. Only the stdio transport reads it, for the same reason as `verify`. */
  crux?: CruxConfig;
}

/** The page limit of `geo_score_site` on the HTTP transport. */
export const HTTP_MAX_SITE_PAGES = 10;

export function createServer(opts: ServerOptions = {}): McpServer {
  const ctx: FetchContext = { ...opts.network };
  const verify = opts.verify;
  const probeOptions = (controls: boolean | undefined): ProbeOptions => ({
    controls: controls === true,
    ...(hasVerifiedSource(verify) && verify ? { skipControlsReason: controlsSkippedReason(verify) } : {}),
  });
  // A cap only on a shared server (HTTP). Infinity: no cap; a run above LARGE_CRAWL_PAGES needs a confirmation.
  const cap = (n: number | undefined) => (n === undefined ? Infinity : Math.max(1, Math.floor(n)));
  const siteLimit = cap(opts.maxSitePages);
  const crawlLimit = cap(opts.maxCrawlPages);
  const capText = (limit: number, verb: string) =>
    Number.isFinite(limit)
      ? `This server ${verb} a maximum of ${limit} pages, because it is a shared HTTP server; it uses ${limit} for a larger value. A local (stdio) server has no page cap.`
      : `There is no page cap. A maxPages value above ${LARGE_CRAWL_PAGES} needs confirmLargeCrawl: true, after the user confirms it.`;
  const server = new McpServer(
    { name: "eo-audit", version: VERSION },
    {
      instructions:
        "Audit web pages for AI answer-engine readiness (GEO) and classic SEO. Start with `geo_score` to get a prioritized list of fixes. Use the other tools to examine one area in more detail. Use `geo_score_site` to audit many pages of one site. Use `geo_compare` to compare a page with competitor pages. Use `eo_audit` for a full EO audit of a site. It does a technical SEO crawl (status codes, redirects, titles, canonicals, duplicates) and the GEO checks on some crawled pages. The server also has prompts for guided workflows: `audit-and-fix`, `beat-competitor`, `robots-ai-access` and `llms-txt`. All tools are read-only and take a `url`. The score is a checklist of basics, not a prediction of AI citations. Do not tell the user that a higher score gives more citations.",
    },
  );

  server.registerTool(
    "check_page",
    {
      title: "Check page",
      description:
        "Check one page. Reports the HTTP status, indexability and snippet controls (nosnippet, max-snippet, data-nosnippet). Detects content that probably needs JavaScript. Also reports the canonical, language, H1–H3 outline and main-content word count. On article pages, it checks for a visible date and author. Returns facts and findings, not the body text. For the title and meta description, use check_meta_og.",
      inputSchema: urlInput,
      outputSchema: pageOutput,
      annotations,
    },
    safe(async ({ url }) => {
      const { metaDescription: _owned, ...page } = compact(await checkPage(url, ctx));
      return ok(page);
    }),
  );

  server.registerTool(
    "check_meta_og",
    {
      title: "Check meta & Open Graph",
      description:
        "Check the <title>, meta description, Open Graph and Twitter/X card tags. Flags missing tags, titles or descriptions outside the usual length bands, and a canonical that does not match og:url.",
      inputSchema: urlInput,
      outputSchema: metaOgOutput,
      annotations,
    },
    safe(async ({ url }) => ok(compact(await checkMetaOg(url, ctx)))),
  );

  server.registerTool(
    "check_structured_data",
    {
      title: "Check structured data",
      description:
        "Extract JSON-LD / schema.org blocks and microdata types. List every @type and report parse errors. Validate the properties of each entity. Flag recommended types that fit the page: Organization on the home page, Article on articles, BreadcrumbList and FAQPage.",
      inputSchema: urlInput,
      outputSchema: structuredDataOutput,
      annotations,
    },
    safe(async ({ url }) => ok(compact(await checkStructuredData(url, ctx)))),
  );

  server.registerTool(
    "check_llms_txt",
    {
      title: "Check llms.txt",
      description:
        "Check /llms.txt (llmstxt.org) and /llms-full.txt for the site of this URL: presence, soft-404 detection, size and a parsed summary. Also validates the llms.txt v2 links of the page itself (markdown alternate, rel=describedby). llms.txt is read by coding agents; there is no confirmed use by AI answer engines.",
      inputSchema: urlInput,
      outputSchema: llmsTxtOutput,
      annotations,
    },
    safe(async ({ url }) => ok(compact(await checkLlmsTxt(url, ctx)))),
  );

  server.registerTool(
    "check_ai_crawlers",
    {
      title: "Check AI crawler access",
      description:
        "Check whether search and AI crawlers can reach this URL. Scores the robots.txt rules for search crawlers (Googlebot, Bingbot) and AI answer-engine crawlers (OAI-SearchBot, Claude-SearchBot, PerplexityBot, …). Reports user-initiated fetchers (ChatGPT-User, …) and training crawlers (GPTBot, ClaudeBot, Google-Extended, …) without a score. Requests the page with AI crawler user agents to detect firewall or CDN blocking. Lists sitemaps and Content-Signal lines.",
      inputSchema: { ...urlInput, ...firewallControlsInput },
      outputSchema: aiCrawlersOutput,
      annotations,
    },
    safe(async ({ url, firewallControls }) => ok(compact(await checkAiCrawlers(url, ctx, probeOptions(firewallControls))))),
  );

  server.registerTool(
    "geo_score",
    {
      title: "GEO readiness score",
      description:
        "Start here. Runs all other checks in one call: page, meta/OG, structured data, llms.txt, AI crawler access and the firewall probe. Returns a GEO sub-score, an SEO sub-score and an overall 0–100 score with a letter grade. Also returns a prioritized list of fixes. Each fix has a high, medium or low impact tag. You do not need to call the other tools after this one, unless you want the raw details of one area.",
      inputSchema: { ...urlInput, ...firewallControlsInput, ...htmlReportInput, ...whatIfInput },
      outputSchema: geoScoreOutput,
      annotations,
    },
    safe(async ({ url, firewallControls, htmlReport, whatIf }) => {
      const report = await geoScore(url, ctx, probeOptions(firewallControls), {
        ...(opts.crux ? { crux: opts.crux } : {}),
        ...(whatIf || htmlReport ? { whatIf: true } : {}),
      });
      // Keep only the ids of the checks that passed. The failed checks are already in `fixes`.
      const { checks, ...rest } = report;
      const structured = { ...rest, passedChecks: checks.filter((c) => c.score >= 1).map((c) => c.id) };
      const result = ok(structured, renderMarkdown(report));
      if (!htmlReport) return result;
      const model = buildPageModel(report);
      return withReportLink(result, renderHtmlReport(model), reportFileName(model), `GEO report for ${model.url}`);
    }),
  );

  server.registerTool(
    "geo_score_site",
    {
      title: "GEO readiness of a site",
      description: `Audit up to maxPages pages of one site with the geo_score checks. The tool gets the pages from the sitemap. If the site has no sitemap, it uses the links of the start page. It gets robots.txt and llms.txt one time and sends the firewall probe for the start page only. Returns the average scores, the fixes that fail on many pages and the site-wide fixes with their patches. It also returns one row for each page. It takes longer than geo_score: about 0.5–2 seconds for each page. The audit stops at a time limit of ${SITE_DEADLINE_MS / 1000} seconds. ${capText(siteLimit, "audits")} Use deny and priority to choose the pages. Then call geo_score on one page to get its full report and patches.`,
      inputSchema: {
        ...urlInput,
        ...htmlReportInput,
        ...whatIfInput,
        maxPages: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(`The maximum number of pages to audit, the start page included. Default ${Math.min(DEFAULT_SITE_PAGES, siteLimit)}. ${capText(siteLimit, "audits")}`),
        ...ruleInputs("audit"),
        ...confirmInput,
      },
      outputSchema: geoScoreSiteOutput,
      annotations,
    },
    safe(async ({ url, maxPages, htmlReport, whatIf, deny, priority, confirmLargeCrawl }, extra) => {
      const pages = Math.min(maxPages ?? DEFAULT_SITE_PAGES, siteLimit);
      const rules = compileUrlRules({ deny: deny ?? [], priority: priority ?? [] });
      if (maxPages !== undefined && pages > LARGE_CRAWL_PAGES && confirmLargeCrawl !== true) {
        const start = startOf(url);
        const message = confirmationText("geo_score_site", pages);
        const empty = {
          site: { origin: start.origin, startUrl: start.href, pagesAudited: 0, pagesFailed: 0, source: "start", sitemaps: [], truncated: false, notes: [message] },
          averages: { geo: null, seo: null, overall: null, lowConfidencePages: 0, grades: { A: 0, B: 0, C: 0, D: 0, F: 0 } },
          siteFixes: [],
          recurringFixes: [],
          pages: [],
          note: message,
          ...confirmationPart("geo_score_site", pages),
        };
        return ok(empty, message);
      }
      const pageReports = new Map<number, GeoScoreReport>();
      const report = await geoScoreSite(url, ctx, {
        maxPages: pages,
        ...(emptyRules(rules) ? {} : { rules }),
        signal: extra.signal,
        ...(whatIf || htmlReport ? { whatIf: true } : {}),
        ...(htmlReport ? { onPageReport: (r: GeoScoreReport, i: number) => void pageReports.set(i, compactPageReport(r)) } : {}),
      });
      const result = ok(report, renderSiteMarkdown(report));
      if (!htmlReport) return result;
      const model = buildSiteModel(report, pageReports);
      return withReportLink(result, renderHtmlReport(model), reportFileName(model), `GEO site report for ${model.host}`);
    }),
  );

  server.registerTool(
    "geo_compare",
    {
      title: "Compare with competitors",
      description: `Compare one page with up to ${MAX_COMPETITORS} competitor pages, for example a page about the same topic on another site. Returns the geo_score scores side by side. Also returns the checks that fail on your page but pass on a competitor, with your fix and patch, highest gain first. It also returns the checks where your page is ahead, and the answer crawlers that robots.txt blocks for each page. It takes about 1–3 seconds for each page. The tool compares checks; it does not measure which page AI engines cite. Compare pages of the same type, because some checks apply to some page types only.`,
      inputSchema: {
        url: z
          .string()
          .describe("The URL of your page, for example https://example.com/blog/post. If the URL has no scheme, the server uses https:// (http:// for localhost)."),
        competitors: z
          .array(z.string())
          .describe(
            `1 to ${MAX_COMPETITORS} competitor page URLs, for example the page about the same topic on another site. Each URL must be different from url and from the other competitors.`,
          ),
      },
      outputSchema: geoCompareOutput,
      annotations,
    },
    safe(async ({ url, competitors }, extra) => {
      const report = await geoCompare(url, competitors, ctx, { signal: extra.signal });
      return ok(report, renderCompareMarkdown(report));
    }),
  );

  server.registerTool(
    "verify_crawler_access",
    {
      title: "Verify real crawler access",
      description:
        "Check what REAL search and AI crawlers got from this site, not a copied user agent. Uses the sources that the user configured on the server machine. Access logs: local files or Cloudflare, with each crawler request verified against the IP lists of the vendor. Vendor fetches: Anthropic web fetch from Anthropic's network, Google URL Inspection. Returns for each crawler the verified requests, the statuses and a verdict (ok, blocked, partly-blocked, only-spoofed, not-seen). When no source is configured, returns the setup steps. Use it after a firewall block in check_ai_crawlers or geo_score. Also use it when the user asks if real crawlers reach the site. A vendor fetch costs the user one short API request.",
      inputSchema: {
        ...urlInput,
        days: z
          .number()
          .int()
          .min(1)
          .max(MAX_LOG_DAYS)
          .optional()
          .describe(`The number of days of logs to examine. Default ${DEFAULT_LOG_DAYS}.`),
        pathPrefix: z.string().optional().describe("Examine only the log requests whose path starts with this prefix, for example /blog/."),
      },
      outputSchema: verifyOutput,
      annotations,
    },
    safe(async ({ url, days, pathPrefix }, extra) => {
      const report = await verifyCrawlerAccess(url, ctx, verify, {
        ...(days !== undefined ? { days } : {}),
        ...(pathPrefix ? { pathPrefix } : {}),
        signal: extra.signal,
      });
      return ok(report, renderVerifyMarkdown(report));
    }),
  );

  server.registerTool(
    "check_web_vitals",
    {
      title: "Check Core Web Vitals",
      description:
        "Get the Core Web Vitals of real Chrome users from the Chrome UX Report (CrUX). It gives LCP, INP, CLS, FCP and TTFB at the 75th percentile, for phone and desktop. When the page has too little traffic, it uses the data of the whole site. Needs a CrUX API key in EO_AUDIT_CRUX_API_KEY on the server machine; without it, it returns the setup steps. The result is reported, not scored: Core Web Vitals are a search ranking signal, but there is no evidence that they change AI citations.",
      inputSchema: urlInput,
      outputSchema: webVitalsOutput,
      annotations,
    },
    safe(async ({ url }, extra) => {
      const report = await checkWebVitals(url, opts.crux, { signal: extra.signal });
      return ok(report, renderWebVitalsMarkdown(report));
    }),
  );

  server.registerTool(
    "eo_audit",
    {
      title: "EO audit of a site (SEO and GEO)",
      description: `Make an EO audit of one site: SEO and GEO in one run. The SEO part crawls the site like a desktop SEO spider, without a browser (no JavaScript). The crawl follows the internal links from the start URL, then the sitemap URLs that the links did not give. It obeys robots.txt (Googlebot rules). It returns a crawl health score (0–100, separate from geo_score) and the counts by HTTP status. It also returns the issues by area, for example response codes, redirects, titles, canonicals, duplicate content and sitemaps. Each issue has a fix and some affected URLs. The GEO part then audits a sample of the indexable crawled pages (geoPages, default ${DEFAULT_GEO_PAGES}) with the geo_score_site checks. It returns the GEO averages and the top GEO fixes. Set seoOnly to skip the GEO part. The crawl takes about 0.2–1 seconds for each page and stops at a time limit of ${CRAWL_DEADLINE_MS / 1000} seconds; the GEO part stops at ${GEO_DEADLINE_MS / 1000} seconds. ${capText(crawlLimit, "crawls")} Use deny to skip parts of the site and priority to crawl the important parts first. For long crawls and CSV or JSON files, use the CLI: eo-audit-mcp crawl.`,
      inputSchema: {
        url: z
          .string()
          .describe("The start URL of the crawl, for example https://example.com/. If the URL has no scheme, the server uses https:// (http:// for localhost)."),
        maxPages: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            `The maximum number of internal URLs to crawl, the start URL included. Default ${Math.min(DEFAULT_CRAWL_PAGES, crawlLimit)}. ${capText(crawlLimit, "crawls")} Give ${LARGE_CRAWL_PAGES} or less to crawl without a confirmation.`,
          ),
        ...ruleInputs("crawl"),
        ...confirmInput,
        includeExternal: z
          .boolean()
          .optional()
          .describe("Default false. True: also send one request to each external link to find broken external links. The crawl does not follow the links of external pages."),
        seoOnly: z.boolean().optional().describe("Default false. True: do the SEO crawl only, without the GEO checks of the crawled pages."),
        geoPages: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            `The number of crawled pages for the GEO checks, the start page included. Default ${Math.min(DEFAULT_GEO_PAGES, siteLimit)}. ${Number.isFinite(siteLimit) ? `This server audits a maximum of ${siteLimit} pages, because it is a shared HTTP server; it uses ${siteLimit} for a larger value.` : "There is no cap, but the GEO part cannot audit more pages than the crawl got."}`,
          ),
        htmlReport: z
          .boolean()
          .optional()
          .describe(
            "Default false. True: also make an interactive HTML report for people (an overview, an SEO section with the issue tree and a sortable URL table, and a GEO section with scores, fix plan and patches). The result then has a resource_link to eo-audit://report/<id>. Give the link to the user; do not read the resource yourself. The report stays available for 60 minutes.",
          ),
      },
      outputSchema: eoAuditOutput,
      annotations,
    },
    safe(async ({ url, maxPages, includeExternal, seoOnly, geoPages, htmlReport, deny, priority, confirmLargeCrawl }, extra) => {
      const pages = Math.min(maxPages ?? DEFAULT_CRAWL_PAGES, crawlLimit);
      const rules = compileUrlRules({ deny: deny ?? [], priority: priority ?? [] });
      if (maxPages !== undefined && pages > LARGE_CRAWL_PAGES && confirmLargeCrawl !== true) {
        const start = startOf(url);
        const message = confirmationText("eo_audit", pages);
        return ok({ startUrl: start.href, siteHost: siteHostKey(new URL(start.href)), seoOnly: seoOnly === true, seo: null, geo: null, geoError: null, ...confirmationPart("eo_audit", pages) }, message);
      }
      const full = await eoAuditFull(
        {
          url,
          maxPages: pages,
          ...(emptyRules(rules) ? {} : { rules }),
          includeExternal: includeExternal === true,
          seoOnly: seoOnly === true,
          geoPages: Math.min(geoPages ?? DEFAULT_GEO_PAGES, siteLimit),
          signal: extra.signal,
        },
        ctx,
      );
      const report = compactEoAudit(full);
      const result = ok(report, renderEoMarkdown(report));
      if (!htmlReport) return result;
      return withReportLink(result, renderEoAuditHtml(full), eoReportFileName(full), `EO audit report for ${full.crawl.siteHost}`);
    }),
  );

  server.registerResource(
    "html-report",
    new ResourceTemplate(`${REPORT_URI_PREFIX}{id}`, { list: undefined }),
    {
      title: "HTML report",
      description: "An interactive HTML report from geo_score, geo_score_site or eo_audit with htmlReport: true. Available for 60 minutes.",
      mimeType: "text/html",
    },
    async (uri, { id }) => {
      const report = getReport(String(id));
      if (!report) throw new Error("The report is not available. Reports stay available for 60 minutes. Run the audit again with htmlReport: true.");
      return { contents: [{ uri: uri.href, mimeType: "text/html", text: report.html }] };
    },
  );

  registerPrompts(server);
  return server;
}
