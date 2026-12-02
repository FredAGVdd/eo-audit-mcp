/**
 * Output schemas for the MCP tools (`outputSchema` in tools/list).
 *
 * A client can use them to validate `structuredContent` and to know the fields before it calls a tool.
 * The SDK validates each successful result against its schema. Error results have no
 * `structuredContent`, so these schemas describe success results only.
 *
 * The objects are "loose": they declare every field that agents use, and they accept more fields.
 * A new field in a later version then does not break a client that validates the result.
 */
import { z } from "zod";
import { AUTHOR_SOURCES } from "./page/byline.js";
import { DATE_SOURCES } from "./page/dates.js";
import { PAGE_TYPES } from "./page/page-type.js";
import { INTERSTITIAL_KINDS } from "./page/interstitial.js";
import { RENDERING_STRENGTHS } from "./page/rendering.js";

const impact = z.enum(["high", "medium", "low"]).describe("Priority of the problem. high = do this first.");
const category = z.enum(["seo", "geo"]).describe("seo = classic search, geo = AI answer engines.");

export const findingSchema = z.looseObject({
  id: z.string().describe("Stable check id, for example `meta.title.length`."),
  category,
  impact,
  score: z.number().min(0).max(1).describe("Credit for this check: 0 = fail, 1 = pass, between = partial."),
  message: z.string().describe("What the check found."),
  fix: z.string().describe("What to do. Imperative sentences."),
});

const findings = z.array(findingSchema).describe("Failed or partial checks, highest impact first.");
const nullableString = z.string().nullable();

const RENDERED =
  "True when the main content probably needs JavaScript (a strong signal: an empty app root or a noscript message). signalStrength also reports weak signals.";

export const pageOutput = z.looseObject({
  url: z.string(),
  finalUrl: z.string().describe("The URL after redirects."),
  status: z.number().int(),
  contentType: z.string(),
  title: nullableString,
  canonical: nullableString,
  lang: nullableString,
  robots: z.array(z.string()).describe("Robots directives from meta tags and the X-Robots-Tag header."),
  indexable: z.boolean(),
  snippetControls: z
    .looseObject({
      nosnippet: z.boolean(),
      maxSnippet: z.number().int().nullable(),
      dataNosnippetElements: z.number().int(),
      noarchive: z.boolean().describe("Bing: the page is not in Copilot answers. page.snippet loses the Bing share of the answer weight."),
      nocache: z.boolean().describe("Bing: Copilot answers show only URL, title and snippet. page.snippet loses half of the Bing share."),
    })
    .describe("Directives that limit snippets and use in Google AI Overviews. maxSnippet -1 = no limit."),
  rendering: z
    .looseObject({
      clientRendered: z.boolean().describe(RENDERED),
      signalStrength: z.enum(RENDERING_STRENGTHS).describe("strong = empty app root or a noscript message (the gate fails). weak = many scripts and few words (the gate passes)."),
      signals: z.array(z.string()),
    })
    .describe("Whether the main content probably needs JavaScript. Many AI crawlers do not run JavaScript."),
  pageType: z
    .enum(PAGE_TYPES)
    .describe("The page type. The content checks that apply depend on it."),
  pageTypeReason: z.string().describe("The signal that set the page type."),
  interstitial: z
    .looseObject({ kind: z.enum(INTERSTITIAL_KINDS), reason: z.string() })
    .nullable()
    .describe("Set when the server sent a bot challenge or a consent page in place of the page. The checks then describe that page."),
  fetchedAs: z.enum(["default", "browser"]).optional().describe("browser: the page refused the tool user agent, so the server used a browser user agent."),
  paywall: z
    .looseObject({ reason: z.string() })
    .nullable()
    .describe("Set when an article marks its text as paywalled (JSON-LD isAccessibleForFree false, or a paywall box on a short page). content.depth then gives full credit, and the sections, structure and evidence checks do not apply."),
  internalSearch: z.boolean().describe("An internal search result page with noindex. geo_score gives it no score."),
  linkList: z.boolean().describe("An index page, or a home page that is mostly links. content.sections and content.structure do not apply."),
  dates: z
    .looseObject({
      published: nullableString,
      modified: nullableString,
      source: z.enum(DATE_SOURCES).nullable(),
    })
    .describe("Article dates (ISO) and where they were found."),
  author: nullableString.describe("The byline on the page, if any."),
  authorSource: z.enum(AUTHOR_SOURCES).nullable(),
  evidence: z
    .looseObject({
      externalSources: z.number().int(),
      sourceHosts: z.array(z.string()),
      statistics: z.number().int(),
      statisticExamples: z.array(z.string()),
      quotations: z.number().int(),
    })
    .describe("Citations, statistics and quotations in the main content (Aggarwal et al., GEO, KDD 2024)."),
  structure: z
    .looseObject({ lists: z.number().int(), tables: z.number().int(), questionHeadings: z.number().int() })
    .describe("Lists, tables and question headings in the main content."),
  markdownAlternate: nullableString,
  headings: z.array(z.looseObject({ level: z.number().int().min(1).max(3), text: z.string() })),
  headingCounts: z.looseObject({ h1: z.number().int(), h2: z.number().int(), h3: z.number().int() }),
  wordCount: z.number().int().describe("Words in the main content (main, article, or body without nav/header/footer)."),
  totalWordCount: z.number().int().describe("Words in the whole body."),
  findings,
});

const lengthVerdict = z.enum(["missing", "too_short", "ok", "too_long"]);

export const metaOgOutput = z.looseObject({
  url: z.string(),
  title: z.looseObject({ value: nullableString, length: z.number().int(), verdict: lengthVerdict }),
  description: z.looseObject({ value: nullableString, length: z.number().int(), verdict: lengthVerdict }),
  openGraph: z.record(z.string(), z.string()),
  twitter: z.record(z.string(), z.string()),
  twitterEffective: z.looseObject({
    card: nullableString,
    title: nullableString,
    description: nullableString,
    image: nullableString,
  }),
  missing: z.array(z.string()),
  findings,
});

export const structuredDataOutput = z.looseObject({
  url: z.string(),
  jsonLd: z.array(
    z.looseObject({ index: z.number().int(), valid: z.boolean(), types: z.array(z.string()), error: z.string().optional() }),
  ),
  typesFound: z.array(z.string()).describe("Every @type found, also nested types."),
  microdataTypes: z.array(z.string()),
  missingRecommended: z.array(z.looseObject({ type: z.string(), impact, reason: z.string() })),
  article: z
    .looseObject({
      present: z.boolean(),
      headline: z.boolean(),
      author: z.boolean(),
      datePublished: z.boolean(),
      dateModified: z.boolean(),
    })
    .nullable(),
  validation: z
    .array(
      z.looseObject({
        type: z.string(),
        path: z.string(),
        property: z.string(),
        issue: z.string(),
        severity: z.enum(["error", "warning"]),
      }),
    )
    .optional()
    .describe("Property-level problems in the JSON-LD entities (capped)."),
  validationTotal: z.number().int().optional(),
  findings,
});

const llmsFileStatus = {
  url: z.string(),
  present: z.boolean(),
  status: z.number().int().nullable(),
  bytes: z.number().int(),
  truncated: z.boolean().optional(),
  note: z.string().optional(),
};

/** llms.txt v2 (https://llmstxt.org): the markdown alternate and the describedby link of a page, validated. */
const llmsLinks = z.looseObject({
  markdownAlternate: z
    .looseObject({
      url: z.string(),
      status: z.number().int().nullable(),
      contentType: nullableString,
      words: z.number().int(),
      ok: z.boolean(),
      note: z.string().optional(),
    })
    .nullable(),
  describedBy: z
    .looseObject({
      url: z.string(),
      status: z.number().int().nullable(),
      title: nullableString,
      ok: z.boolean(),
      note: z.string().optional(),
    })
    .nullable(),
});

export const llmsTxtOutput = z.looseObject({
  origin: z.string(),
  llmsTxt: z.looseObject({
    ...llmsFileStatus,
    parsed: z
      .looseObject({
        title: nullableString,
        summary: nullableString,
        sections: z.array(z.looseObject({ name: z.string(), links: z.number().int() })),
        sectionCount: z.number().int(),
        linkCount: z.number().int(),
        hasOptionalSection: z.boolean(),
      })
      .nullable(),
  }),
  llmsFullTxt: z.looseObject({ ...llmsFileStatus, words: z.number().int() }),
  links: llmsLinks
    .nullable()
    .describe("The llms.txt v2 links that the page advertises, validated. null = none advertised, or the page did not load."),
  findings,
});

const firewall = z
  .looseObject({
    url: z.string(),
    bots: z.array(
      z.looseObject({
        token: z.string(),
        status: z.number().int().nullable(),
        outcome: z.enum(["ok", "blocked", "unknown"]),
        assessment: z
          .enum(["likely-blocked", "possibly-blocked", "likely-false-alarm", "likely-ok", "inconclusive"])
          .optional()
          .describe("The interpretation with the control requests. Present only when firewallControls was true."),
        assessmentReason: z.string().optional(),
      }),
    ),
    edge: z.string().nullable().optional().describe("The CDN or bot protection service from the response headers, for example cloudflare. null = unknown."),
    controls: z
      .looseObject({
        browser: z.looseObject({ status: z.number().int().nullable(), outcome: z.enum(["ok", "blocked", "unknown"]) }),
        unknownBot: z.looseObject({ status: z.number().int().nullable(), outcome: z.enum(["ok", "blocked", "unknown"]) }),
      })
      .optional()
      .describe("The control requests: a normal browser and a made-up bot name. Present only when firewallControls was true."),
    controlsSkipped: z.string().optional().describe("Why the control requests did not run, for example because a verified source is configured."),
  })
  .describe("A request with each AI crawler user agent, compared with a normal request. User-agent based only.");

export const aiCrawlersOutput = z.looseObject({
  robotsUrl: z.string(),
  robotsTxt: z.enum(["found", "none", "refused", "unreachable"]),
  robotsStatus: z.number().int().nullable().optional(),
  robotsFetchedAs: z.literal("browser").optional(),
  path: z.string(),
  crawlers: z.array(
    z.looseObject({
      token: z.string(),
      vendor: z.string(),
      purpose: z
        .enum(["search", "answer", "user", "training"])
        .describe("user = fetches that a person starts in a chat. robots.txt may not control them."),
      respectsRobots: z.boolean(),
      weight: z.number().describe("Weight in the answer-crawler score. 0 for a crawler that the score does not include. Googlebot and Bingbot have a weight."),
      allowed: z.boolean().nullable().describe("null: unknown, because the server refused robots.txt to the tool."),
    }),
  ),
  blocked: z.looseObject({
    search: z.array(z.string()),
    answer: z.array(z.string()),
    user: z.array(z.string()),
    training: z.array(z.string()),
  }),
  sitemaps: z.array(z.string()),
  sitemapCount: z.number().int(),
  robotsRulesDropped: z
    .number()
    .int()
    .optional()
    .describe("robots.txt rules that the tool ignored because of its limits (5000 rules, 1024 characters each)."),
  contentSignals: z.unknown().describe("Content-Signal lines from robots.txt (for example ai-train=no). Not scored."),
  firewall: firewall.optional(),
  findings,
});

export const geoScoreOutput = z.looseObject({
  url: z.string(),
  finalUrl: z.string(),
  score: z
    .number()
    .int()
    .min(0)
    .max(100)
    .nullable()
    .describe("The mean of the GEO and SEO sub-scores, 0–100. null for a partial report (see pageError)."),
  grade: z.enum(["A", "B", "C", "D", "F"]).nullable(),
  breakdown: z
    .looseObject({ seo: z.number().int().nullable(), geo: z.number().int() })
    .nullable()
    .describe(
      "geo: content checks multiplied by the access credit. seo: weighted SEO checks, or null (n/a) when no SEO check applies; then the overall score is the GEO sub-score.",
    ),
  geoBasis: z
    .array(z.string())
    .describe("The scored content checks behind the GEO score."),
  geoConfidence: z
    .enum(["low", "normal"])
    .nullable()
    .describe("low: only length and layout checks apply, so the GEO score does not check facts, sources or freshness. null in a partial report."),
  fetchedAs: z
    .enum(["default", "browser"])
    .describe("browser: the page refused the tool user agent, so the server used a browser user agent."),
  access: z
    .looseObject({ credit: z.number().min(0).max(1), blockers: z.array(z.string()) })
    .describe("Access prerequisites (crawlers, firewall, snippets, rendering, indexing). The GEO score is multiplied by credit."),
  note: z.string().describe("How to read the score: a checklist of basics, not a prediction of AI citations."),
  summary: z.looseObject({ passed: z.number().int(), failed: z.number().int(), checks: z.number().int() }),
  fixes: z
    .array(
      findingSchema.extend({
        rank: z.number().int().min(1),
        gain: z.number().int().describe("Points the overall score would gain if this check passed, together with the checks in together."),
        together: z
          .array(z.string())
          .optional()
          .describe("Other access checks that must pass too before the gain is possible."),
        patch: z
          .looseObject({
            kind: z.enum(["robots.txt", "html-head", "json-ld", "llms.txt"]),
            apply: z.string(),
            content: z.string(),
            placeholders: z.array(z.string()),
          })
          .optional()
          .describe("Ready-to-paste text that repairs the check. Replace each TODO placeholder with a real value before you use it."),
      }),
    )
    .describe("All failed checks, ranked. Do the lowest rank first."),
  page: z.looseObject({
    title: nullableString,
    wordCount: z.number().int(),
    schemaTypes: z.array(z.string()),
    llmsTxt: z.boolean(),
    answerBotsBlocked: z.array(z.string()).describe("Crawlers in the answer score (Googlebot and Bingbot included) that robots.txt blocks."),
    firewallBlocked: z.array(z.string()),
    clientRendered: z.boolean().describe(RENDERED),
    pageType: z.enum(PAGE_TYPES).nullable(),
    pageTypeReason: nullableString,
  }),
  pageError: z
    .looseObject({
      code: z.string(),
      message: z.string(),
      status: z.number().int().optional(),
      contentType: z.string().optional(),
    })
    .nullable()
    .describe("Set when only the site-level checks ran (page returned 4xx/5xx, was not HTML or was too large)."),
  llmsLinks: llmsLinks.nullable(),
  passedChecks: z.array(z.string()).describe("Ids of the checks that passed."),
});

const patchSchema = z
  .looseObject({
    kind: z.enum(["robots.txt", "html-head", "json-ld", "llms.txt"]),
    apply: z.string(),
    content: z.string(),
    placeholders: z.array(z.string()),
  })
  .describe("Ready-to-paste text that repairs the check. Replace each TODO placeholder with a real value before you use it.");

const nullableScore = z.number().int().min(0).max(100).nullable();

/** Set when the tool did not run, because the page limit is above the confirmation threshold. */
const needsConfirmation = z
  .looseObject({
    maxPages: z.number().int().min(1).describe("The page limit of the call."),
    threshold: z.number().int().min(1).describe("The page limit above which the tool needs confirmLargeCrawl: true."),
    message: z.string(),
  })
  .describe("Set only when the tool fetched nothing. Ask the user to confirm the page limit. Then call the tool again with confirmLargeCrawl: true.");

export const geoScoreSiteOutput = z.looseObject({
  site: z.looseObject({
    origin: z.string(),
    startUrl: z.string().describe("The first audited page: the start URL after redirects."),
    pagesAudited: z.number().int().min(0),
    pagesFailed: z.number().int().min(0).describe("The pages without a score (partial report or an audit error)."),
    source: z.enum(["sitemap", "links", "start", "crawl"]).describe("Where the page list came from. crawl: a sample of the pages of an EO audit crawl."),
    sitemaps: z.array(z.string()).describe("The sitemap files that the tool read."),
    truncated: z.boolean().describe("true: the site has more pages than maxPages."),
    notes: z.array(z.string()),
  }),
  averages: z
    .looseObject({
      geo: nullableScore,
      seo: nullableScore,
      overall: nullableScore,
      lowConfidencePages: z.number().int().min(0),
      grades: z.looseObject({ A: z.number().int(), B: z.number().int(), C: z.number().int(), D: z.number().int(), F: z.number().int() }),
    })
    .describe("Averages over the pages with a score. null when no page has a score."),
  siteFixes: z
    .array(findingSchema.extend({ gain: z.number().int(), patch: patchSchema.optional() }))
    .describe("Failed site-level checks (crawlers.* and llms.*), one time for the site, from the start page."),
  recurringFixes: z
    .array(
      z.looseObject({
        id: z.string(),
        category,
        pages: z.number().int().min(2).describe("The number of scored pages on which the check failed."),
        share: z.number().min(0).max(1).describe("pages divided by the number of scored pages."),
        averageGain: z.number().describe("The mean overall points that the repair gives on these pages."),
        message: z.string(),
        fix: z.string(),
        examples: z.array(z.string()).describe("Up to 3 page URLs where the check failed."),
      }),
    )
    .describe("Page-level fixes that fail on 2 or more pages, highest pages × averageGain first. Call geo_score on a page to get its patches."),
  pages: z
    .array(
      z.looseObject({
        url: z.string(),
        pageType: z.enum(PAGE_TYPES).nullable(),
        geo: nullableScore,
        seo: nullableScore,
        score: nullableScore,
        grade: z.enum(["A", "B", "C", "D", "F"]).nullable(),
        geoConfidence: z.enum(["low", "normal"]).nullable(),
        topFixes: z.array(z.looseObject({ id: z.string(), gain: z.number().int() })).describe("Up to 3 page fixes, highest gain first."),
        error: z
          .looseObject({
            code: z.string(),
            message: z.string(),
            status: z.number().int().optional(),
            partial: z.boolean().describe("true: only the site-level checks ran. false: the page audit did not run."),
          })
          .nullable(),
      }),
    )
    .describe("One entry for each page, in discovery order."),
  note: z.string().describe("How to read the scores, and how the tool chose the pages."),
  needsConfirmation: needsConfirmation.optional(),
});

const compareRole = z.enum(["page", "competitor"]).describe("page = your page, competitor = a competitor page.");

export const geoCompareOutput = z.looseObject({
  summary: z.string().describe("One or two sentences: your GEO score, the GEO score of the best competitor and the largest gaps."),
  pages: z
    .array(
      z.looseObject({
        url: z.string(),
        finalUrl: nullableString.describe("The URL after redirects. null when the page audit did not run."),
        role: compareRole,
        pageType: z.enum(PAGE_TYPES).nullable(),
        geo: nullableScore,
        seo: nullableScore,
        score: nullableScore,
        grade: z.enum(["A", "B", "C", "D", "F"]).nullable(),
        geoConfidence: z.enum(["low", "normal"]).nullable(),
        access: z
          .looseObject({ credit: z.number().min(0).max(1), blockers: z.array(z.string()) })
          .nullable()
          .describe("The access credit and the access checks that did not pass. null when the page audit did not run."),
        error: z
          .looseObject({
            code: z.string(),
            message: z.string(),
            status: z.number().int().optional(),
            partial: z.boolean().describe("true: only the site-level checks ran. false: the page audit did not run."),
          })
          .nullable(),
      }),
    )
    .describe("Your page first, then the competitors in the order of the input."),
  gaps: z
    .array(
      z.looseObject({
        id: z.string(),
        category,
        impact,
        yourScore: z.number().min(0).max(1).describe("The credit of the check on your page: 0 = fail, between 0 and 1 = partial."),
        gain: z.number().int().describe("The points that your overall score gets when the check passes."),
        together: z.array(z.string()).optional().describe("Other access checks that must pass too before the gain is possible."),
        competitorsPassing: z.array(z.string()).min(1).describe("The competitor URLs on which the check passes."),
        message: z.string().describe("What the check found on your page."),
        fix: z.string().describe("What to do on your page. Imperative sentences."),
        patch: patchSchema.optional(),
      }),
    )
    .describe("Checks that fail on your page and pass on at least one competitor, highest gain first."),
  leads: z
    .array(
      z.looseObject({
        id: z.string(),
        category,
        impact,
        competitorsFailing: z.array(z.string()).min(1).describe("The competitor URLs on which the check fails."),
      }),
    )
    .describe("Checks that pass on your page and fail on every competitor that has the check, highest impact first."),
  access: z
    .looseObject({
      pages: z.array(
        z.looseObject({
          url: z.string(),
          role: compareRole,
          answerBotsBlocked: z
            .array(z.string())
            .nullable()
            .describe("The answer crawlers (Googlebot and Bingbot included) that robots.txt blocks. null when the audit did not run."),
          firewallBlocked: z.array(z.string()).nullable().describe("The AI crawlers that the firewall probe found blocked. null when the audit did not run."),
        }),
      ),
      blockedOnlyOnYourPage: z
        .array(z.string())
        .describe("Answer crawlers that robots.txt blocks for your page but permits for at least one competitor."),
      blockedOnlyOnCompetitors: z
        .array(z.string())
        .describe("Answer crawlers that robots.txt permits for your page but blocks for at least one competitor."),
    })
    .describe("A comparison of the crawler access, in the order of pages."),
  note: z.string().describe("How to read the comparison: a heuristic comparison of checks, not a measurement of AI citations."),
});

const statusGroups = z.looseObject({
  ok: z.number(),
  redirect: z.number(),
  blocked: z.number().describe("401, 402 or 403."),
  rateLimited: z.number(),
  notFound: z.number(),
  otherClientError: z.number(),
  serverError: z.number(),
});

export const verifyOutput = z.looseObject({
  url: z.string(),
  host: z.string(),
  configured: z.looseObject({ logSources: z.array(z.string()), vendorFetches: z.array(z.string()) }),
  logs: z.array(
    z.looseObject({
      error: z.string().optional(),
      report: z
        .looseObject({
          since: z.string(),
          recordsForHost: z.number(),
          crawlers: z.array(
            z.looseObject({
              token: z.string(),
              requests: z.number(),
              verified: z.number().describe("Requests from the network of the vendor (IP list or reverse DNS)."),
              spoofed: z.number().describe("Requests with the user agent from other networks: not the real crawler."),
              unverified: z.number(),
              statuses: statusGroups,
              verdict: z.enum(["ok", "blocked", "partly-blocked", "server-errors", "only-spoofed", "unverified", "not-seen"]),
            }),
          ),
        })
        .optional(),
    }),
  ),
  vendorFetch: z.looseObject({}).describe("anthropic: the result of a fetch from Anthropic's network. google: the last Googlebot crawl from Search Console."),
  summary: z.array(z.string()).describe("The main results, most important first."),
  setup: z.string().optional().describe("How to configure a source. Present when no source is configured."),
  privacy: z.string(),
});

const cruxResult = z
  .looseObject({
    ok: z.boolean(),
    level: z.enum(["url", "origin"]).optional().describe("url: data for this page. origin: data for the whole site, because the page has too little traffic."),
    reason: z.enum(["NO_DATA", "AUTH", "QUOTA", "HTTP", "NETWORK"]).optional(),
    message: z.string().optional(),
  })
  .describe("The CrUX result for one form factor.");

export const webVitalsOutput = z.looseObject({
  url: z.string(),
  configured: z.boolean().describe("false: no CrUX API key is configured. Then `setup` has the steps."),
  phone: cruxResult.optional(),
  desktop: cruxResult.optional(),
  check: z.unknown().optional().describe("The perf.cwv check (reported, not scored), or null when there is no data."),
  setup: z.string().optional(),
  note: z.string().optional(),
});

const crawlSeverity = z.enum(["error", "warning", "notice"]).describe("error = correct first, warning = correct soon, notice = examine.");

const crawlPart = z.looseObject({
  startUrl: z.string(),
  siteHost: z.string().describe("The host of the crawled site. www and the apex domain count as one site."),
  pagesCrawled: z.number().int().min(0).describe("The URLs that got a request (internal and external). The URLs that robots.txt blocks do not count."),
  urlsDiscovered: z.number().int().min(0).describe("The unique URLs that the crawl found, also the URLs that it did not crawl."),
  truncated: z.boolean().describe("true: the crawl stopped before it crawled all URLs that it found."),
  stoppedReason: z.string().nullable().describe("maxPages, deadline or aborted. null when the crawl is complete."),
  durationMs: z.number().int().min(0),
  summary: z.looseObject({
    byStatus: z.record(z.string(), z.number().int()).describe('The number of URLs for each HTTP status. Also "blocked" (robots.txt) and "error" (no response).'),
    indexable: z.number().int().min(0),
    nonIndexable: z.number().int().min(0),
    avgResponseMs: z.number().nullable(),
    maxDepth: z.number().int().min(0),
    health: z.number().int().min(0).max(100).describe("The crawl health score. It is separate from the geo_score page score."),
  }),
  issueCounts: z
    .looseObject({ error: z.number().int(), warning: z.number().int(), notice: z.number().int() })
    .describe("The number of issue types for each severity."),
  issues: z
    .array(
      z.looseObject({
        id: z.string().describe("Stable issue id, for example `title.missing`."),
        area: z.string(),
        severity: crawlSeverity,
        title: z.string(),
        description: z.string(),
        fix: z.string(),
        count: z.number().int().min(1).describe("The number of affected URLs."),
        urls: z.array(z.string()).describe("Some affected URLs (a maximum of 20)."),
      }),
    )
    .describe("The issues, errors first, then the highest count."),
  sitemaps: z.array(z.string()).describe("The sitemap files that the crawl read."),
  robotsApplied: z.boolean().describe("true: the crawl obeyed the robots.txt rules for Googlebot."),
  skipped: z.record(z.string(), z.number().int()).describe("The URLs that the crawl did not queue, by reason (limits against crawl traps)."),
});

export const eoAuditOutput = z.looseObject({
  startUrl: z.string(),
  siteHost: z.string().describe("The host of the crawled site. www and the apex domain count as one site."),
  seoOnly: z.boolean().describe("true: the caller asked for the SEO crawl only. Then `geo` is null."),
  seo: crawlPart.nullable().describe("The SEO part: the crawl summary, the crawl health score and the issues. null when `needsConfirmation` is set."),
  needsConfirmation: needsConfirmation.optional(),
  geo: z
    .looseObject({
      pagesAudited: z.number().int().min(0).describe("The crawled pages that got the geo_score checks."),
      pagesFailed: z.number().int().min(0).describe("The audited pages without a score."),
      averages: z
        .looseObject({ geo: nullableScore, seo: nullableScore, overall: nullableScore, lowConfidencePages: z.number().int().min(0) })
        .describe("The averages of the scored pages, as in geo_score_site. `geo` is the GEO site score."),
      whatIf: z
        .looseObject({ overall: nullableScore, geo: nullableScore, seo: nullableScore, pages: z.number().int().min(0) })
        .optional()
        .describe("The projected averages with the suggested patches pasted into a copy of each page. Nothing on the site changed."),
      topFixes: z
        .array(
          z.looseObject({
            id: z.string(),
            title: z.string(),
            scope: z.enum(["site", "recurring", "page"]),
            gain: z.number().describe("The points that the overall site score gains."),
            pagesAffected: z.number().int().optional(),
            message: z.string(),
            fix: z.string(),
            hasPatch: z.boolean().describe("true: the HTML report and geo_score have a ready-to-paste patch for this fix."),
          }),
        )
        .describe("The GEO fixes with the highest gain, at most 10."),
      pages: z.array(z.looseObject({ url: z.string(), score: nullableScore, geo: nullableScore, seo: nullableScore, grade: z.string().nullable() })),
      notes: z.array(z.string()),
    })
    .nullable()
    .describe("The GEO part: the geo_score checks on a sample of the crawled pages. null with seoOnly or when the GEO checks could not run."),
  geoError: z.string().nullable().describe("Why the GEO part is missing. null when it is present or when the caller asked for seoOnly."),
});
