# Tool reference

[← README](../README.md) · Each tool, with its input, a sample output and the rules that it applies. The page also lists every check id, the prompts and the error codes.

The server has 11 tools: `geo_score`, `geo_score_site`, `geo_compare`, `check_page`, `check_meta_og`, `check_structured_data`, `check_llms_txt`, `check_ai_crawlers`, `verify_crawler_access`, `check_web_vitals` and `eo_audit`. All tools are read-only and take a `url`: `{ "url": "…" }`. `geo_score_site` also takes an optional `maxPages`, `deny`, `priority` and `confirmLargeCrawl`. `geo_compare` takes a list of `competitors`. `eo_audit` also takes `maxPages`, `confirmLargeCrawl`, `deny`, `priority`, `includeExternal`, `seoOnly` and `geoPages`.

The server also has four [prompts](#prompts) for guided workflows. The samples come from real runs on public sites on 2026-11-08, with neutral names, titles and URLs in place of the real ones. In the shortened samples, `…` marks removed text.

## Checks

Each check has a stable id, a category and an impact. The category is `seo` (classic search) or `geo` (AI answer engines). A check that does not apply to the page is not in the report, so it does not change the score.

The **Score** column shows how `geo_score` uses each check (see [How the score works](#how-the-score-works)):

- **points**: the check adds weighted points to the sub-score of its category.
- **gate**: an [access gate](#access-gates). A `geo` gate adds no points. Its credit multiplies the GEO sub-score. A `seo` gate adds points to the SEO sub-score and also multiplies the GEO sub-score.
- **none**: the report shows the check, but the score ignores it (see [Unscored checks](#unscored-checks)).

| Id | Category | Impact | Score | Tool | Passes when |
|---|---|---|---|---|---|
| `page.indexable` | seo | high | gate | `check_page` | No `noindex` or `none` directive applies to Googlebot, Bingbot or all crawlers. An [internal search page](#internal-search-pages) with `noindex` passes. |
| `page.snippet` | geo | high | gate | `check_page` | No `nosnippet`, no `max-snippet` below 50 characters, and `data-nosnippet` hides less than half of the main content. No `noarchive` or `nocache` applies to Bingbot (see [Snippet controls](#snippet-controls)). |
| `content.rendering` | geo | high | gate | `check_page` | The HTML from the server has no strong sign of client rendering. Weak signs pass with a message (see [Client rendering](#client-rendering)). |
| `page.canonical` | seo | medium | points | `check_page` | The canonical URL points to this page. The comparison ignores [tracking parameters](#tracking-parameters). A canonical URL to another page gets half credit. |
| `page.h1` | seo | medium | points | `check_page` | The page has exactly one H1. More than one H1 gets half credit. |
| `content.freshness` | geo | medium | points | `check_page` | Article, discussion, recipe and changelog pages only: the newest valid date is 2 years old or less. An older date gets half credit (see [Dates](#dates)). |
| `content.author` | geo | low | points | `check_page` | Article and discussion pages only: the page has a byline (see [Byline](#byline)). |
| `content.depth` | geo | low | points | `check_page` | The main content has 300 words or more (50 words on a [video page](#page-types)). Fewer words get partial credit. An article behind a [paywall](#paywalls) gets full credit. The check does not apply to a list of links or a [legal page](#legal-pages). |
| `content.sections` | geo | low | points | `check_page` | Pages with 300 words or more, but not a list of links or a [legal page](#legal-pages) (see [page types](#page-types)). The main content has two or more H2 headings. Without an H2, the extra H1 headings in the main content count as sections. Bold paragraphs do not count (see [Sections](#sections)). |
| `content.structure` | geo | low | points | `check_page` | Pages with 150 words or more, on the [page types](#page-types) where it applies. Not a list of links, a news article or a [legal page](#legal-pages). The main content has a list, a table or a question heading with an answer (see [Content structure](#content-structure)). |
| `content.citations` | geo | medium | points | `check_page` | [Article pages](#page-types) with 150 words or more only: the prose of the main content links to external sources. 2 or more distinct sites get full credit, 1 gets half (see [Evidence](#evidence)). |
| `content.statistics` | geo | medium | points | `check_page` | Article pages with 150 words or more only: numeric facts, for example a percentage, an amount of money or a count. 3 or more get full credit, 1–2 get half (see [Evidence](#evidence)). |
| `content.quotations` | geo | medium | points | `check_page` | Article pages with 150 words or more only: a `<blockquote>` or `<q>` with 5 words or more, or an attributed quote in a paragraph. |
| `page.lang` | seo | low | points | `check_page` | `<html>` has a `lang` attribute. |
| `page.hreflang` | seo | low | points | `check_page` | When the page has hreflang links: the codes are valid, the URLs are absolute, and one link points to the page itself (see [hreflang](#hreflang)). |
| `content.image_alt` | seo | low | points | `check_page` | When the main content has 3 or more images: 90% or more of them have an `alt` attribute. An empty `alt` on a decorative image counts. |
| `meta.title` | seo | high | points | `check_meta_og` | The page has a `<title>`. |
| `meta.title.length` | seo | low | points | `check_meta_og` | The title has 30–60 characters. |
| `meta.title.repeat` | seo | low | points | `check_meta_og` | The title does not repeat a segment, for example the brand: "Rules \| Brand - Brand" fails (see [`check_meta_og`](#check_meta_og)). |
| `meta.description` | seo | medium | points | `check_meta_og` | The page has a meta description. |
| `meta.description.length` | seo | low | points | `check_meta_og` | The description has 70–160 characters. |
| `og.required` | seo | medium | points | `check_meta_og` | `og:title`, `og:type`, `og:image` and `og:url` are present. |
| `og.image.absolute` | seo | low | points | `check_meta_og` | When `og:image` is present: it is an absolute URL. |
| `og.description` | seo | low | points | `check_meta_og` | `og:description` is present. |
| `page.og_url` | seo | low | points | `check_meta_og` | When `og:url` and a canonical URL are present: they identify the same document with the same scheme. The comparison ignores [tracking parameters](#tracking-parameters). |
| `twitter.card` | seo | low | points | `check_meta_og` | `twitter:card` is present. |
| `meta.placeholder` | seo | medium | points | `check_meta_og` | The title, the description, the H1 and the Open Graph text contain no placeholder text, for example "Lorem ipsum", "TODO" or "Untitled" (see [Placeholder text](#placeholder-text)). |
| `og.image.valid` | seo | low | points | `check_meta_og` | When `og:image` is present: the image loads, is an image type, is 1200 × 630 pixels or larger, and has a ratio near 1.91:1. A smaller image or another ratio gets half credit (see [Open Graph image](#open-graph-image)). |
| `perf.cwv` | seo | low | none | `geo_score` | Present only with a CrUX API key: LCP, INP and CLS of real Chrome users are good (see [Core Web Vitals](#core-web-vitals)). |
| `schema.present` | seo | medium | points | `check_structured_data` | The page has JSON-LD. Microdata only gets half credit. |
| `schema.valid` | seo | high | points | `check_structured_data` | When the page has JSON-LD: each block parses. |
| `schema.context` | seo | high | points | `check_structured_data` | Each block has a schema.org `@context`. |
| `schema.props` | seo | medium | points | `check_structured_data` | The entities pass the [property rules](#property-validation). |
| `schema.sameas` | seo | low | points | `check_structured_data` | When the page has `sameAs` values: they are clean external profile URLs. |
| `schema.organization` | seo | medium | points | `check_structured_data` | Home page only: the page has an Organization entity. A local-business page gets `schema.localbusiness` instead. |
| `schema.article` | seo | medium | points | `check_structured_data` | Article pages only: the page has Article markup. On a discussion page: DiscussionForumPosting or QAPage markup. A list of threads can have DiscussionForumPosting or QAPage markup for itself. Then the check fails, because the type does not fit a list (see [Forum lists](#forum-lists)). |
| `schema.product` | seo | medium | points | `check_structured_data` | Product pages only: the page has Product markup. Game and app types count. |
| `schema.videoobject` | seo | low | points | `check_structured_data` | When the main content embeds a video player or a `<video>`, and on a [video page](#page-types): the page has VideoObject markup. |
| `schema.event` | seo | medium | points | `check_structured_data` | Event pages only: the page has Event markup (Event or a subtype). |
| `schema.podcastepisode` | seo | low | points | `check_structured_data` | Podcast pages only: the page has PodcastEpisode markup. A series or a radio episode also counts. |
| `schema.localbusiness` | seo | medium | points | `check_structured_data` | The home, contact or about page of a [local business](#local-business-pages) only: the page has LocalBusiness markup. |
| `schema.breadcrumblist` | seo | low | points | `check_structured_data` | Inner pages only, not the home page and not a root URL: the page has a BreadcrumbList. |
| `schema.faqpage` | seo | low | points | `check_structured_data` | Pages with three or more question-style headings: the page has FAQPage markup. The check does not apply to home, index, product, recipe, discussion, event, podcast, video, changelog or legal pages. |
| `schema.article.props` | geo | medium | points | `check_structured_data` | When an Article entity is present: it has `headline`, `author`, `datePublished` and `dateModified`. A forum post needs `author`, `datePublished` and `text`. The check does not apply to docs pages with TechArticle or APIReference markup, and not to the forum markup of a list of threads. |
| `schema.product.props` | geo | medium | points | `check_structured_data` | Product pages with product markup only. Product or ProductGroup: `name`, `image`, `price`, `priceCurrency` and `availability`. A game or an app: `name`, `description`, and offers or a platform or category (see [Product properties](#product-properties)). |
| `schema.event.props` | geo | medium | points | `check_structured_data` | When an Event entity is on an event page, or at the top level: it has `name`, `startDate`, `location` and `offers` (see [Event properties](#event-properties)). |
| `llms.present` | geo | low | none | `check_llms_txt` | The site has a real `/llms.txt`. |
| `llms.h1` | geo | low | none | `check_llms_txt` | `llms.txt` starts with an H1. |
| `llms.summary` | geo | low | none | `check_llms_txt` | `llms.txt` has a blockquote summary after the H1. |
| `llms.links` | geo | low | none | `check_llms_txt` | `llms.txt` contains one or more markdown links. |
| `llms.markdown_alternate.valid` | geo | low | none | `check_llms_txt` | When the page advertises a markdown version: see [llms.txt v2 links](#llmstxt-v2-links). |
| `llms.describedby` | geo | low | none | `check_llms_txt` | When the page advertises a `describedby` link: see [llms.txt v2 links](#llmstxt-v2-links). |
| `crawlers.search` | seo | high | gate | `check_ai_crawlers` | `robots.txt` allows Googlebot and Bingbot. When the server [refuses](#refused-robotstxt) `robots.txt` to the tool, the credit is 0.75. |
| `crawlers.answer` | geo | high | gate | `check_ai_crawlers` | `robots.txt` allows all crawlers of AI answers, Googlebot and Bingbot included. The credit is the [weighted share](#answer-crawler-weights) of the permitted crawlers. When the server refuses `robots.txt` to the tool, the credit is 0.75. |
| `crawlers.content_signal` | geo | medium | gate | `check_ai_crawlers` | Present only when a `Content-Signal` line sets `ai-input=no` for answer engines. It then gets a credit of 0.5 (see [Content signals](#content-signals)). |
| `crawlers.sitemap` | seo | low | points | `check_ai_crawlers` | `robots.txt` has a `Sitemap:` line with an absolute http(s) URL. Not present when the server refuses `robots.txt` to the tool. |
| `crawlers.robots_reachable` | seo | high | gate | `check_ai_crawlers` | Present only when `robots.txt` is unreachable. It then replaces `crawlers.search` and `crawlers.sitemap`, and `crawlers.answer` fails. |
| `crawlers.firewall` | geo | high | none | `check_ai_crawlers` | The page gives AI crawler user agents the same response as a normal visitor (see [Firewall probe](#firewall-probe)). |
| `page.reachable` | seo | high | points | `geo_score` | Present only in a [partial report](#partial-report) after a page error or an interstitial. It always fails. |

`schema.present` and the per-type schema recommendations have a low or medium impact on purpose. Search engines use JSON-LD, but there is little public evidence that AI answer engines use it directly.

## `geo_score`

**Input:** `{ "url": "https://example.com" }`. Optional: `firewallControls` (see [Control requests](#control-requests)), `htmlReport` (see [HTML report](#html-report)) and `whatIf` (see [What-if mode](#what-if-mode)).

`geo_score` runs every other check in one call. It fetches and parses the page one time, and all page checks use that analysis. The result has two parts:

- One text block with a Markdown report, for agents that relay it to a person. The report starts with the GEO sub-score. The text block of the other tools contains their JSON result.
- `structuredContent` contains the data for agents that act on it.

The report fields are:

| Field | Content |
|---|---|
| `url`, `finalUrl` | The URL that the agent sent, and the URL after redirects. |
| `score`, `grade`, `breakdown` | The overall score, its grade and the `seo` and `geo` sub-scores (see [How the score works](#how-the-score-works)). |
| `access` | `credit` is the access credit, from 0 to 1. `blockers` gives the ids of the access gates that did not fully pass. |
| `geoBasis`, `geoConfidence` | `geoBasis` gives the ids of the scored content checks behind the GEO sub-score. `geoConfidence` is `low` when all of them have a low impact, and `normal` otherwise. It is `null` in a partial report (see [Low confidence](#how-the-score-works)). |
| `fetchedAs` | `default`, or `browser` when the server got the page only with a [browser user agent](#browser-user-agent). |
| `note` | A fixed text about the limits of the score. The score is a heuristic, and nobody has calibrated it against AI citation data. When no evidence check ran, one more sentence gives the reason. The reason is a short article, an article behind a [paywall](#paywalls) or a page type that is not `article`. |
| `summary` | The counts of passed, failed and all checks. |
| `fixes` | The failed checks, with the fields of a finding (`id`, `category`, `impact`, `score`, `message`, `fix`), a `gain` and a `rank`. An access gate can also have `together`. A fix can have a `patch` (see [Patches](#patches)). |
| `page` | Short facts about the page: `title`, `wordCount`, `schemaTypes`, `llmsTxt`, `answerBotsBlocked`, `botsBlocked`, `firewallBlocked`, `firewall`, `meta`, `clientRendered`, `pageType` and `pageTypeReason` (see [Page types](#page-types)). `answerBotsBlocked` lists each blocked crawler with an [answer weight](#answer-crawler-weights), Googlebot and Bingbot included. `botsBlocked` gives the blocked crawlers for each purpose, as in [`check_ai_crawlers`](#check_ai_crawlers). It is `null` when `robots.txt` was refused or unreachable. `firewall` gives the `token` and the `outcome` of each probed crawler, and the `assessment` when the [control requests](#control-requests) ran. `meta` has the meta description, the canonical URL, the Open Graph and X values and the site name. It is `null` in a partial report. `clientRendered` has the same meaning as in [`check_page`](#check_page): `true` only for a strong [rendering](#client-rendering) signal. `pageType` and `pageTypeReason` are `null` when the page did not load as HTML. |
| `pageError`, `llmsLinks` | The page error of a [partial report](#partial-report), and the [llms.txt v2 links](#llmstxt-v2-links). Each is `null` when it does not apply. |
| `passedChecks` | The ids of the passed checks only, so the output never sends the same check twice. |

`gain` gives the points that the overall score would recover if the check passed. The server sorts `fixes` by `gain`, highest first, so rank 1 is the fix with the largest effect on the score. When two fixes have the same `gain`, an access gate comes first. The other fixes with the same `gain` stay in impact order. A fix for an unscored check has a `gain` of 0. In a [partial report](#partial-report), every `gain` is 0.

The worst access gate sets the access credit. Thus the `gain` of an access gate is the points that it adds after the repair of the failed gates with a lower credit. Failed gates with the same credit must pass together. Their `gain` includes all of them, and `together` names the other gates. The field is not there when the list is empty.

For example, `crawlers.answer` has a credit of 0.71 and `page.snippet` a credit of 0.94. The `gain` of `crawlers.answer` is the increase of the access credit from 0.71 to 0.94. The `gain` of `page.snippet` is the increase from 0.94 to 1, after the repair of `crawlers.answer`. Thus the worst gate usually gets the larger `gain` and the first rank.

A failed access gate can also cause a failed content check. Client rendering makes the HTML from the server thin, so `content.depth` also fails. For this reason, the `gain` of `content.rendering` also includes `content.depth`, and `together` names it.

```json
{
  "url": "https://app.example.org/",
  "finalUrl": "https://app.example.org/",
  "score": 80,
  "grade": "B",
  "breakdown": { "seo": 70, "geo": 90 },
  "access": { "credit": 1, "blockers": [] },
  "geoBasis": ["content.depth", "content.sections"],
  "geoConfidence": "low",
  "fetchedAs": "default",
  "note": "A heuristic score. Access checks (search and AI crawlers in robots.txt, Content-Signal, snippet controls, rendering, indexing) are prerequisites: the worst one multiplies the GEO score. The firewall probe and llms.txt checks are reported but not scored. The score is a checklist of basics. In a first test, the score did not predict which pages an AI engine cites. Reachability and enough content did. The page type is home, and the evidence, date and byline checks apply to articles only.",
  "summary": { "passed": 15, "failed": 8, "checks": 23 },
  "fixes": [
    {
      "rank": 1,
      "id": "page.canonical",
      "category": "seo",
      "impact": "medium",
      "score": 0,
      "message": "No canonical URL declared.",
      "fix": "Add `<link rel=\"canonical\" href=\"…\">` so that engines combine the signals on one URL.",
      "gain": 4,
      "patch": {
        "kind": "html-head",
        "apply": "Add this tag to the <head> of the page.",
        "content": "<link rel=\"canonical\" href=\"https://app.example.org/\">",
        "placeholders": []
      }
    },
    { "rank": 2, "id": "og.required", "category": "seo", "impact": "medium", "score": 0, "message": "Missing Open Graph tags: og:title, og:type, og:image, og:url.", "fix": "…", "gain": 4, "patch": "…" },
    "…",
    { "rank": 7, "id": "meta.description.length", "category": "seo", "impact": "low", "score": 0.5, "message": "Meta description is 172 characters (too long).", "fix": "…", "gain": 1 },
    { "rank": 8, "id": "llms.present", "category": "geo", "impact": "low", "score": 0, "message": "No llms.txt (The server returned an HTML page (probably a soft 404)). …", "fix": "…", "gain": 0, "patch": "…" }
  ],
  "page": {
    "title": "Quiet Theater — fixed multi-language sound for town halls",
    "wordCount": 720,
    "schemaTypes": [],
    "llmsTxt": false,
    "answerBotsBlocked": [],
    "botsBlocked": { "search": [], "answer": [], "user": [], "training": [] },
    "firewallBlocked": [],
    "firewall": [
      { "token": "OAI-SearchBot", "outcome": "ok" },
      { "token": "Claude-SearchBot", "outcome": "ok" },
      { "token": "PerplexityBot", "outcome": "ok" }
    ],
    "meta": {
      "description": "Quiet Theater is a fixed, wireless sound system that gives each seat in your hall its own language — set up one time, in sync across the room, run from the control screen.",
      "canonical": null,
      "ogTitle": null,
      "ogDescription": null,
      "ogImage": null,
      "twitterImage": null,
      "twitterCard": null,
      "siteName": null
    },
    "clientRendered": false,
    "pageType": "home",
    "pageTypeReason": "The URL is the root of a subdomain, and the page is not a list of links."
  },
  "pageError": null,
  "llmsLinks": null,
  "passedChecks": [
    "page.indexable",
    "page.snippet",
    "page.h1",
    "content.rendering",
    "content.depth",
    "content.sections",
    "page.lang",
    "meta.title",
    "meta.title.length",
    "meta.title.repeat",
    "meta.description",
    "meta.placeholder",
    "crawlers.search",
    "crawlers.answer",
    "crawlers.firewall"
  ]
}
```

In this sample, `content.depth` and `content.sections` are the scored GEO content checks, and both pass. Their weight (2 + 2 = 4) is less than the minimum weight, so the GEO sub-score is (2 × 1 + 2 × 1 + 0.5 × 1) / 5 = 90. `llms.present` is an [unscored check](#unscored-checks), so its `gain` is 0. Thus the Markdown report puts it in the section `## Reported, not scored`.

### How the score works

Each check gives a credit from 0 to 1. Some checks give partial credit, for example 0.5. A group of checks gets a weighted score:

```
weighted score = Σ(weight × credit) / Σ(weight) × 100        weights: high = 10, medium = 5, low = 2
```

An empty group gets 100.

**Minimum weight of the GEO content.** When the scored content checks weigh less than 5 (one medium check), one low check would set the GEO score to 0 or 100 alone. The missing weight up to 5 then counts as neutral, with a credit of 0.5:

```
content score = (Σ(weight × credit) + 0.5 × (5 − Σ(weight))) / 5 × 100        when Σ(weight) < 5
```

A page with no scored content check gets 50, not 100. A page with only `content.depth` gets a value from 30 to 70. Such a page also has `geoConfidence: low`.

The report has these numbers:

| Number | Formula |
|---|---|
| `access.credit` | The lowest credit of the access gates in the report. With no gate in the report, the credit is 1. |
| `breakdown.geo` | The content score of the scored content checks (`geoBasis`), with the minimum weight above, multiplied by `access.credit`. These are the `geo` checks that are not access gates and not unscored. |
| `breakdown.seo` | The weighted score of the `seo` checks that are not unscored. The `seo` access gates are in this group. `perf.cwv` is not. When no scored `seo` check applies, the value is `null` and the text reports show "n/a". |
| `score` | The mean of `breakdown.geo` and `breakdown.seo`. When `breakdown.seo` is `null`, `score` is `breakdown.geo`. |
| `grade` | From `score`: A ≥ 90, B ≥ 75, C ≥ 60, D ≥ 40, and F below 40. |

The server rounds each number to an integer. For example, if `robots.txt` blocks only OAI-SearchBot, `crawlers.answer` has a credit of 1 − 3/17 = 0.82. The GEO sub-score is then 82% of the content score.

The checks and the weights encode SEO practice and the GEO signals with the best public evidence. No answer engine publishes its ranking signals, so the impact levels are opinions. Read the score as a prioritized checklist, not as a prediction of AI citations.

**Low confidence.** The low-impact content checks (`content.depth`, `content.sections` and `content.structure`) measure only the length and the layout of the page. When no medium-impact or high-impact content check applies, `geoConfidence` is `low`. Facts, sources, freshness and markup properties are then not part of the GEO sub-score. A high score then tells only that engines can get and read the page. The first heading of the Markdown report then adds "(low confidence)", and a short note follows.

### Access gates

An access gate is a prerequisite for AI answers. If an engine cannot fetch, render, index or quote the page, the content checks do not matter. These checks are the access gates:

| Gate | What it stops |
|---|---|
| `page.indexable` | A `noindex` directive keeps the page out of the index. |
| `crawlers.robots_reachable` | Crawlers do not fetch any path when `robots.txt` is unreachable. |
| `crawlers.search` | `robots.txt` blocks Googlebot or Bingbot. Google AI Overviews and AI Mode use the Google index. Microsoft Copilot uses the Bing index. |
| `crawlers.answer` | `robots.txt` blocks crawlers of AI answers, for example OAI-SearchBot, or Googlebot for Google AI Overviews. |
| `crawlers.content_signal` | A `Content-Signal` line tells AI systems not to use the content as input for answers. |
| `page.snippet` | Snippet controls stop engines from quoting the page. |
| `content.rendering` | Crawlers that do not run JavaScript do not see the main content. |

Most sites pass all of these checks. As points, they would make the GEO sub-score of almost any page high. A gate therefore adds no GEO points: the worst gate multiplies the GEO sub-score. For example, example.com, a placeholder page with 25 words, gets a GEO sub-score of 33.

`page.indexable`, `crawlers.robots_reachable` and `crawlers.search` are in the `seo` category. They also add points to the SEO sub-score, because they also stop classic search.

### Unscored checks

The report shows these checks, but the score does not include them:

- **`llms.*`**: `llms.txt` is a proposed standard that coding agents read. No AI answer engine has confirmed that it uses the file. As points, these checks could decide up to a third of the GEO sub-score of a page with few other content checks.
- **`crawlers.firewall`**: the probe changes only the user agent. Real crawlers often get verification by their IP address, so the probe can be wrong in both directions. The report keeps the check for its message and its fix text.

### Browser user agent

The page tools first request the page with the user agent of the server. If the page returns HTTP 401 or 403, the server sends one more request with the user agent of a desktop Chrome browser. If that request gets the page, the tool analyzes it. `geo_score` and `check_page` then set `fetchedAs` to `browser`, and the Markdown report adds a note. If the second request also fails, the tool uses the first error. `geo_score` then gives a [partial report](#partial-report) for the first response.

The retry applies to the page in `geo_score`, `check_page`, `check_meta_og`, `check_structured_data` and `check_llms_txt` (the page that advertises the llms.txt v2 links). `robots.txt` has its own retry after HTTP 401, 403 or 418 (see [Refused robots.txt](#refused-robotstxt)). The llms files and the firewall probe do not retry. In `geo_score`, the browser response is also the baseline of the firewall probe. The [network policy](SECURITY.md#private-networks) applies to the retry too.

### Partial report

Sometimes `geo_score` cannot score the page. Then it does not fail. It returns the site-level checks (AI crawlers, firewall probe, llms.txt) and sets `pageError`. These are the cases (`pageError.code` in brackets):

| Case | `pageError.code` | Page fix |
|---|---|---|
| The page returns HTTP 4xx/5xx, is not HTML or is larger than 5 MB. | `HTTP_ERROR`, `NOT_HTML` or `TOO_LARGE` | A high-impact `page.reachable` fix. `status` or `contentType` gives the detail, for example `{ "code": "HTTP_ERROR", "status": 404, … }`. |
| The server sent a bot challenge or a consent page in place of the page (see [Interstitials](#interstitials)). | `INTERSTITIAL` | A high-impact `page.reachable` fix. |
| The page is an [internal search page](#internal-search-pages) with `noindex`. | `INTERNAL_SEARCH` | None. Sites keep their search results out of the index on purpose, so a GEO score has no meaning. |

In a partial report, `score`, `grade` and `breakdown` are `null`. The site-level checks alone would give a dead page a good grade, so the server does not score the page. `access` is still in the report, because the site-level access gates ran.

The fixes of a partial report have no points:

- Every `gain` is 0, and no fix has `together`.
- The `page.reachable` fix has rank 1. The other fixes follow in impact order.
- The Markdown report starts with `# GEO readiness: not scored` and a "Partial report" note. For `INTERSTITIAL` and `INTERNAL_SEARCH`, the note gives the `pageError` message. The fix list has the heading `## Fixes` and no points. The "AI access is limited" note does not give a multiplier.

The `page.reachable` fix depends on the error:

- HTTP 404 or 410: if the page must exist, make it return HTTP 200. If you removed it on purpose, redirect it (301) to the closest page, or keep the status and remove the links to it.
- Other HTTP errors: make the URL return HTTP 200.
- HTTP 401 or 403, and an interstitial: see below.

After HTTP 401 or 403, the `page.reachable` message says that the site refused the tool, also with a browser user agent. Bot protection can refuse the tool but let verified search crawlers through. For this reason, the fix gives these steps:

1. Check what Googlebot gets with URL Inspection in Google Search Console.
2. Check what Bingbot gets with URL Inspection in Bing Webmaster Tools.
3. If the crawlers get HTTP 200, the block applies to this tool only. Then run the audit from a network that the site permits.

After an interstitial, the fix tells you to check what Googlebot gets with URL Inspection. If the crawlers get the real page, run the audit from a network or a session that gets the real page.

### Patches

A fix can have a `patch`: the exact text that repairs the check. An agent can apply it without a second tool call.

| Field | Content |
|---|---|
| `kind` | `robots.txt`, `html-head`, `json-ld` or `llms.txt`. |
| `apply` | Where and how to put the text, in one or two sentences. |
| `content` | The text to paste. A JSON-LD patch is a complete `<script type="application/ld+json">` element, or a JSON object with the missing properties of an entity that the page has. |
| `placeholders` | The values that the tool does not know. Each one starts with `TODO:`. Replace each one before you use the patch. |

A patch contains only values that the tool found on the page or in the site files. The tool does not invent a logo URL, a price, a date or a name. These checks can have a patch:

| Kind | Check ids | Content |
|---|---|---|
| `robots.txt` | `crawlers.answer`, `crawlers.search` | One group for each blocked answer or search crawler, with `Allow: /`. The group copies the other rules and the `Content-Signal` line of the current group of the crawler. Thus a rule such as `Disallow: /admin` stays in force. When a copied rule still blocks the page, the patch leaves that crawler out, and `apply` names the rule. Training crawlers stay blocked. |
| `robots.txt` | `crawlers.content_signal` | The `Content-Signal` line with `ai-input=yes`. The other signals of the line do not change. |
| `robots.txt` | `crawlers.sitemap` | A `Sitemap:` line. When the site has no `robots.txt`, a complete minimal file. |
| `html-head` | `page.canonical`, `og.required`, `og.description`, `twitter.card`, `page.og_url`, `meta.title`, `meta.description`, `page.lang` | The missing tags, with the values of the page: the title, the description, the canonical URL and an absolute image URL. |
| `json-ld` | `schema.present`, `schema.organization`, `schema.localbusiness`, `schema.article`, `schema.product`, `schema.event`, `schema.podcastepisode`, `schema.videoobject`, `schema.breadcrumblist` | The markup for the type that the tool recommends, with the values of the page: headline, URL, dates, byline, image and site name. A breadcrumb has the real URL of the home page and of the page. The section names and the section URLs are placeholders, because a page at a section path can be absent. |
| `json-ld` | `schema.article.props`, `schema.product.props`, `schema.event.props` | Only the missing properties. Add them to the entity that the page has. |
| `llms.txt` | `llms.present` | A draft of `/llms.txt`, only when the file is missing (not when the server refused the request). It has an H1 with the site name and a `>` summary from the meta description of the home page. Each link has the title and the description of a page. `geo_score` gives the link of the page and a placeholder for the other pages. `geo_score_site` gives the links of all scored pages (a maximum of 50), in H2 sections by the first path segment. |

The other checks have no patch, because their repair is a change to the server, to the content or to existing markup.

The Markdown report shows each patch as a code block below its fix.

### Markdown report

The Markdown report starts with the GEO sub-score. When `geoConfidence` is `low`, the heading adds "(low confidence)". Then the report gives the overall score, the grade, the SEO sub-score and the `note`. These notes follow when they apply:

- "AI access is limited": the value of `access.credit` is below 1. The note names the blockers and, in a scored report, the multiplier.
- "Low confidence": `geoConfidence` is `low`. The note tells that the GEO sub-score checks only access and the layout of the page.
- A browser note: `fetchedAs` is `browser`.
- "Partial report": `pageError` is set.

Each line of the fix list starts with a label in this form: `**[GEO · +12 points, together with content.depth]**`. The label gives the category and the `gain`. The `together` part is there only when the fix has `together`. The label does not show the impact level, because on a page with few checks, a low-impact check can recover many points.

In a scored report, a fix with a `gain` of 0 is not in the numbered list. It is in a separate section, `## Also worth fixing (less than 1 point)`, with only the category in its label, for example `**[SEO]**`. One line at the start of the section tells why the points are below 1:

- The access credit is 0: a GEO fix adds no points until the access problems are repaired.
- Other cases: the checks have a low weight, or the page has many other checks. The checks still affect how engines read the page.

Thus an agent does not ignore these fixes. In a partial report, all fixes have a `gain` of 0, so they all stay in the `## Fixes` list.

The [unscored checks](#unscored-checks) (`crawlers.firewall` and `llms.*`) are not in the fix list. They are in a separate section, `## Reported, not scored`. The unscored checks have the last ranks, so the numbers in the fix list are continuous.

<details>
<summary>Sample report for <code>https://app.example.org</code> (shortened)</summary>

````markdown
# GEO readiness: 90/100 (low confidence)

**URL:** https://app.example.org/  
**Overall:** 80/100 (B) · **SEO:** 70/100 · 15/23 checks passed

_A heuristic score. Access checks (search and AI crawlers in robots.txt, Content-Signal, snippet controls, rendering, indexing) are prerequisites: the worst one multiplies the GEO score. The firewall probe and llms.txt checks are reported but not scored. The score is a checklist of basics. In a first test, the score did not predict which pages an AI engine cites. Reachability and enough content did. The page type is home, and the evidence, date and byline checks apply to articles only._

> **Low confidence:** for this page, the GEO score checks only access and the layout of the page. It does not check facts, sources or freshness.

## Prioritized fixes (by points recovered)

1. **[SEO · +4 points]** No canonical URL declared.  
   → Add `<link rel="canonical" href="…">` so that engines combine the signals on one URL.

   Add this tag to the <head> of the page.

   ```html
   <link rel="canonical" href="https://app.example.org/">
   ```

2. **[SEO · +4 points]** Missing Open Graph tags: og:title, og:type, og:image, og:url.  
   → Add og:title, og:type, og:image, og:url. Chat apps, social networks and AI assistants use these tags for link previews.

   Add these tags to the <head> of the page. Replace the 1 TODO value(s) first.

   ```html
   <meta property="og:title" content="Quiet Theater — fixed multi-language sound for town halls">
   <meta property="og:type" content="website">
   <meta property="og:image" content="TODO: the absolute URL of an image for link previews, for example 1200 x 630 pixels">
   <meta property="og:url" content="https://app.example.org/">
   ```

…

7. **[SEO · +1 point]** Meta description is 172 characters (too long).  
   → Shorten the description to ≤ 160 characters.

## Reported, not scored

- No llms.txt (The server returned an HTML page (probably a soft 404)). llms.txt is a proposed standard that coding agents and IDE assistants read. There is no confirmed use by AI answer engines or Google Search.  
  → Publish /llms.txt if coding agents or IDE assistants use your site (spec: https://llmstxt.org). Start it with an H1 that contains the site name, then a one-paragraph `>` summary. Add H2 sections that list your key pages as `- [Title](url): note`.

   Create /llms.txt as a plain-text Markdown file (Content-Type: text/plain or text/markdown) with this content. Replace the 1 TODO value(s) first.

   ```markdown
   # Quiet Theater

   > Quiet Theater is a fixed, wireless sound system that gives each seat in your hall its own language — set up one time, in sync across the room, run from the control screen.

   ## Pages

   - [Quiet Theater — fixed multi-language sound for town halls](https://app.example.org/): Quiet Theater is a fixed, wireless sound system that gives each seat in your hall its own language — set up one time, in sync across the room, run from the control screen.
   - TODO: one line for each other key page of the site, with its title, its absolute URL and a short note
   ```
````

</details>

## `geo_score_site`

**Input:** `{ "url": "https://example.com", "maxPages": 10 }`. Optional: `htmlReport` and `whatIf` (see [What-if mode](#what-if-mode)), `deny`, `priority` and `confirmLargeCrawl`.

`geo_score_site` audits a sample of pages of one site with the page audit of `geo_score`. `url` is the start page.

`maxPages` is optional. It is the maximum number of pages, the start page included. The default is 10. A local (stdio) server has no maximum. The HTTP server has a maximum of 10, because it is a shared server. For a larger value, the HTTP server uses 10.

`deny` and `priority` are optional lists of URL patterns, each with a maximum of 100 patterns of 200 characters. The tool never audits a page of the deny list, and it chooses the pages of the priority list first. The syntax is the same as for the `crawl` command (see [URL patterns](CI.md#url-patterns)). When the deny list matches the start URL, the tool gives the error `DENIED_URL`. An incorrect pattern gives the error `INVALID_PATTERN`.

A page limit above 1000 needs `confirmLargeCrawl: true`. Without it, the tool sends no request. It gives a normal result with `needsConfirmation` (`maxPages`, `threshold` and `message`), no pages, and a text that tells the agent to ask the user. After the user confirms the page limit, the agent calls the tool again with `confirmLargeCrawl: true`. On the HTTP server, the cap applies first, so this rule does not apply there.

The result has the same two parts as `geo_score`: a Markdown report in the text block, and the data in `structuredContent`. The output is compact: one row for each page, and each fix one time for the site. For the full report and the patches of one page, call `geo_score` on that page.

A site audit takes longer than `geo_score`. Expect about 0.5 to 2 s for each page. On 2026-11-08, 10 pages of a public site took 3,775 ms.

A site audit has a time limit of 45 s. At the limit, the tool stops the requests in progress, starts no more pages and returns the pages that it completed. A cancellation by the MCP client has the same effect. A page that the tool did not complete has the error code `DEADLINE` or `CANCELLED`, and `note` tells where the audit stopped. If the tool stops during the request for the start page, the call fails with the error `ABORTED`.

### Page discovery

The tool gets the page URLs from the first source in this list that gives one or more URLs:

1. The sitemaps in the `Sitemap:` lines of `robots.txt`. The tool reads a maximum of 10 of these sitemaps.
2. `/sitemap.xml` on the origin of the start page.
3. The `<a href>` links of the start page. The tool reads a maximum of 5,000 links.
4. The start page only.

`site.source` gives the source: `sitemap`, `links` or `start`. `site.sitemaps` lists the sitemap files that the tool read.

These limits apply to the sitemaps:

| Limit | Value |
|---|---|
| Sitemaps from the `Sitemap:` lines of `robots.txt` | 10 |
| Sitemap files that the tool fetches for one audit | 15 |
| Levels of sitemap indexes | 1. The tool does not read a sitemap index in a sitemap index. |
| Child sitemaps that the tool reads from one sitemap index | 5 |
| Bytes of one sitemap file | 5 MB. The tool reads the start of a larger file. |
| Page and sitemap URLs (`<loc>` in `<url>` or `<sitemap>`) in all sitemap files together. Other `<loc>` elements, for example `<image:loc>`, do not count. | 50,000 |
| Candidate page URLs | 10,000 |
| Length of one URL | 2,048 characters. The tool ignores a longer URL. |

The tool reads all the sitemaps from `robots.txt` first. Then it reads the child sitemaps of the sitemap indexes, one child of each index in turn.

The tool does not read compressed sitemaps (a `.gz` file or gzip content). It ignores a sitemap that returns an HTTP error, an HTML page (a soft 404) or a file without a `<urlset>` or `<sitemapindex>` root element. Each of these problems and each limit that applies gets a line in `site.notes`. A sitemap problem never stops the audit.

The tool applies these filters to each URL from a sitemap or a link:

- The URL must use http or https, and it must not contain a user name or a password.
- The URL must be on the same host as the start page after redirects. The comparison ignores case and one trailing dot, so `example.com.` and `example.com` are the same host. The tool also skips sitemaps on other hosts, in `robots.txt` and in a sitemap index.
- The URL must use the scheme of the start page. An `http` URL on an `https` site usually redirects, so the tool skips it.
- The URL must not end with the file extension of a document that is not HTML, for example `.pdf`, `.jpg`, `.xml`, `.json`, `.css` or `.js`.
- The tool removes the fragment and the [tracking parameters](#tracking-parameters), and then it removes the duplicates.

`www.example.com` and `example.com` are different hosts. If a sitemap lists URLs on the other host, the tool skips them, and a note gives their number.

The tool skips the URLs that `robots.txt` disallows for Googlebot. It uses the same rule matcher as `check_ai_crawlers`, and it never skips the start URL. It examines a maximum of 2,000 URLs against the rules. A note gives the number of skipped URLs, for example "The tool skipped 4 URLs that robots.txt disallows for Googlebot."

The tool also skips the URLs of utility pages, for example thank-you, error, login, cart, search, preview, test and staging pages. These pages are not content, and they lower the averages of a site. `UTILITY_PATH_RULES` in `src/site/discover.ts` has the rules. A rule compares path segments and ignores case:

- The last segment is equal to a word, for example `thanks`, `login`, `cart`, `search`, `confirm` or `confirmation`. Thus `/success-stories`, `/search-engine-optimization` and `/forum/thread/confirmation-of-the-new-alliance-rules` stay in the list.
- The last segment starts with a word and a hyphen, for example `thank-you-for-your-order` or `test-note`. Only clear utility words have this rule. The rest of the slug must have a maximum of 3 words and no digits. Thus the forum thread `/forum/test-of-strength-in-season-12` stays in the list.
- A segment of the path is equal to a word, for example `admin`, `staging` or `preview`.

The tool does not examine the query, and it never skips the start URL. A note gives the number of skipped URLs and a maximum of 3 examples.

The tool does not remove pages with `noindex` before the audit. Thus a sitemap can give a page that is not for the index, for example an error page. That page then gets a low score or a [partial report](#partial-report).

### Page selection

The first page is always the start page after redirects. The tool selects the other pages from the candidate URLs, in the order of the sitemap or of the links:

1. The tool puts the URLs in groups by the first path segment. If all URLs have the same first segment, it uses the first two segments.
2. The tool takes one URL from each group in turn (round-robin). The groups are in the order of their first URL.

Thus a sample of 10 pages is not 10 blog posts when the sitemap lists the blog first.

The tool finds the locale of a URL in the first path segment, for example `/en/`, `/de-de/` or `/pt_BR/`. The language part must be a language code that `Intl.DisplayNames` knows. The URLs without a locale segment are one more locale (`default`).

A segment with a region or a script, for example `de-de`, `pt_BR` or `zh-hant`, is always a locale. A bare code of two letters can also be a country or a site section, for example `/ca/`, `/be/`, `/no/` or `/id/`. Thus a bare code is a locale only when one of these conditions is true:

- The candidate URLs have two or more different locale segments. Also, a URL under the code has the same section, or the same path after the locale segment, as a URL under a different locale. An empty path (the folder root, for example `/de/`) does not count.
- The code is the language of the `<html lang>` attribute of the start page.

Thus `/en/news/a` and `/de/news/a` give two locales. On a site in one language, the country folders `/ca/toronto-office` and `/be/brussels-office` are not locales, and the sample does not keep a share for them.

When the candidate URLs have two or more locales, the tool divides the sample:

1. About 70% of the sample, the start page included, has the locale of the start URL.
2. The other 30% goes to the other locales in turn.
3. From 5 pages, each other locale gets a minimum of one page. The other locales get a maximum of half of the sample, without the start page.
4. In each other locale, the tool prefers the translations of the selected pages (the same path after the locale segment). Then it prefers the same sections. Thus `/de/news` pairs with `/en/news`, and the [hreflang return links](#hreflang-return-links) check can examine the pair.

If the other locales have too few pages, the locale of the start URL fills the sample.

The selection is deterministic: the same sitemap gives the same sample. `site.truncated` is `true` when there are more candidate URLs than `maxPages`.

### Shared requests

The tool sends some requests one time for the site, not one time for each page:

- The tool fetches the start page one time. The discovery reads its links, and the page audit uses the same response.
- The tool fetches `robots.txt`, `llms.txt` and `llms-full.txt` one time for each origin on the host of the start page. The discovery uses the `Sitemap:` lines and the Googlebot rules of the same `robots.txt` response. If that request fails or returns HTTP 5xx, the discovery requests `robots.txt` one more time.
- The tool sends the [firewall probe](#firewall-probe) for the start page only. The other pages have no `crawlers.firewall` check.

The tool audits 2 pages at the same time. `pages` stays in the order of the discovery.

### Errors of a page

An error on the start page that stops `geo_score` also stops the site audit, for example `TIMEOUT`, `NETWORK_ERROR` or `BLOCKED_ADDRESS`. The tool then returns that [error](#errors). After an HTTP error on the start page, the discovery still reads the sitemaps, but it has no links.

An error on another page has an effect on that page only. The row of the page then has an `error` object with `code`, `message`, an optional `status` and `partial`:

- `partial: true`: the server got a response, and the site-level checks ran, as in a [partial report](#partial-report). The codes are `HTTP_ERROR`, `NOT_HTML`, `TOO_LARGE`, `INTERSTITIAL` and `INTERNAL_SEARCH`.
- `partial: false`: the page audit did not run or did not complete. The codes are the [errors](#errors) of a page fetch (for example `TIMEOUT` or `NETWORK_ERROR`) and these codes:
  - `OTHER_HOST`: the page redirects to another host. The tool does not audit pages on other hosts.
  - `DEADLINE`: the audit reached its time limit before the page was complete.
  - `CANCELLED`: the MCP client cancelled the request before the page was complete.

A page with an error has no score. `site.pagesAudited` counts each row, also a row with an error. `site.pagesFailed` counts the rows without a score, and the averages do not include them.

### Duplicate metadata

The tool compares the metadata of the pages with a full report. It does not use a partial report. The fields are the title, the meta description, `og:title`, `og:description`, `og:image` and the canonical URL.

- For text fields, the comparison ignores case and extra spaces.
- For `og:image`, the comparison uses the absolute URL without the fragment.
- For the canonical URL, the comparison uses only the pages with a canonical URL to a different page. Thus a page with a canonical URL to itself is not in a group.

Each group of 2 or more pages with the same value is an item in `duplicates`. An item has `field`, `value` (as written on the first page), `count`, `pages` (a maximum of 10 page URLs) and `level`:

- `warning`: a probable problem. Two pages with the same title or description are hard to tell apart for search engines and AI answers.
- `info`: often intended. One `og:image` on all pages is a normal site default. A canonical cluster (pages that declare the same other page as canonical) is normal for variants of a page.

The canonical group of the home page is a `warning` when 3 or more pages declare the home page as canonical. Search engines can then drop these pages from the index.

The list has a maximum of 20 groups. The `warning` groups come first, then the `info` groups. In each level, the largest group comes first. `duplicatesSummary` has `pagesCompared`, the number of pages without a value for each field (`missing`), and a short `text`.

The duplicates are reported, not scored.

### Internal links

The tool reads the same-site links of each audited HTML page. A same-site link has the host of the page, with or without `www.`. The tool ignores these links:

- links to a fragment of the page (`#…`)
- links that are not http(s), for example `mailto:`, `tel:` and `javascript:`
- links to files, for example `.pdf` or `.jpg`, and links with the `download` attribute
- links to other sites

The tool removes the fragment and the tracking parameters from each link. It keeps a maximum of 200 links for each page. The anchor text is the text of the link, else the `alt` text of its images, else `aria-label`. The tool keeps a maximum of 80 characters of each anchor text.

The tool marks the links in `<nav>` and in elements with `role="navigation"` as navigation links. It also marks the links in `<header>` and `<footer>` as navigation links, but only outside `<main>`, `<article>` and the elements with `role="main"`. The header and the footer of an article contain content links, for example the author link and the tag links. These links are on almost each page. Thus they do not count for `inlinks` and `orphans`. They count for `internalLinks`, `genericAnchors`, `emptyAnchors`, `brokenTargets` and `redirectTargets`.

The tool then compares the links with the audited pages. Two URLs identify the same page when these parts are equal:

- the protocol
- the host, with or without `www.`
- the path, without trailing slashes
- the query, without tracking parameters

**Caution:** The values apply only to the audited sample, not to the full site. An orphan in the sample can have links from pages that the tool did not audit.

The `links` object has these fields:

| Field | Content |
|---|---|
| `pagesAnalyzed` | The audited pages with parsed links. |
| `internalLinks` | The number of same-site links on these pages. |
| `navLinks` | The links of `internalLinks` in the navigation, or in a header or a footer outside the main content. |
| `orphans` | The audited pages, except the start page, without a content link from another audited page. A navigation link does not count. A page that failed is not in the list. |
| `inlinks` | `{ url, count }` for each audited page. `count` is the number of other audited pages with a content link to the page (not a navigation link). Highest first. |
| `genericAnchors` | Anchor texts that do not tell what the target page is about. Examples: "click here", "read more", "mehr", "en savoir plus", "leer más", "lees meer". Each item has `text`, `count` and `examples` (a maximum of 5 `{ from, to }`). A maximum of 10 items, highest `count` first. |
| `emptyAnchors` | `count` and `examples` (a maximum of 5 `{ from, to }`) of the links without text, `alt` text or `aria-label`. |
| `brokenTargets` | Links to audited pages that failed (HTTP 4xx or 5xx, or a network error). Each item has `to`, `status` (or `code` without an HTTP status) and `from` (a maximum of 10 source pages). A maximum of 20 items. |
| `redirectTargets` | Links to audited pages that redirect to a different URL. Each item has `to`, `finalUrl` and `from` (a maximum of 10 source pages). A maximum of 20 items. |

The links are reported, not scored.

### hreflang return links

The tool reads the hreflang alternates of each audited HTML page, from the head and from the HTTP `Link` header. It keeps only the alternates with an absolute URL on the same site.

Page A can list page B as an alternate. If the tool audited both pages, page B must list page A back, with any language code. Otherwise search engines can ignore the pair. The check does not look at alternates that the tool did not audit.

The `hreflang` object is `null` when no audited page has hreflang alternates. Else it has these fields:

| Field | Content |
|---|---|
| `pagesWithHreflang` | The audited pages with one or more alternates. |
| `pairsChecked` | The pairs (page, alternate) in which the alternate is another audited page with parsed alternates. |
| `missingReturn` | `{ from, to, code }` for each alternate that does not list the source page back. A maximum of 20 items. |
| `brokenTargets` | `{ from, to, code }` for each alternate to an audited page that failed. A maximum of 20 items. |

The return links are reported, not scored.

### Languages

The tool counts the audited pages for each locale of the first path segment. A bare code of two letters counts only when the audited URLs confirm it with the same rule (see above). `locales` has `{ locale, pages }` for each locale, largest first. The pages without a locale segment have the locale `default`. `locales` is empty when no audited URL has a locale segment.

The audited pages can have two or more locales, and no audited page has hreflang links. Then a note gives the number of languages. An example is "The site has 3 languages but no audited page has hreflang links".

The number of languages comes from the candidate URLs of the discovery, or from the audited pages if that number is larger.

The languages are reported, not scored.

### Root redirect

The tool requests the root URL of the site (`/` on the origin of the start page) without automatic redirects. It follows each redirect itself and records the URL and the HTTP status of each hop. The network policy applies to each hop. The tool follows a maximum of 6 redirects, and the time limit of the check is 8 s. For an https site, the tool also requests `http://host/` and examines if the first hop goes to https.

The tool runs this check during the discovery, before the page audits.

Two setups are correct for a root that sends users to a language folder:

- A locale-adaptive root: a temporary redirect (302) that depends on the language of the user. The pages have hreflang links with `x-default`.
- One default language: a permanent redirect (301 or 308) to the folder of that language.

`rootRedirect.verdict` is `warn` for these problems:

- The root redirects temporarily (302, 303 or 307) to a language folder. The audit did not see an `x-default` hreflang link on the target page. The tool reads the hreflang links of the audited page at the final URL.
- The root has a chain of more than 2 redirects, or more than 6 redirects.
- The redirects go in a loop.
- The redirect target did not answer. These are examples:
  - The request failed: a blocked address, a DNS error, a timeout or a network error.
  - A redirect has no `Location` header, or an incorrect one.
  - The `Location` goes to a URL that is not http or https.
  - The target sends a status of 400 or more.

  Then `finalUrl` is the URL where the chain stops, and `reached` is `false`.
- The root does not redirect and sends a status of 500 or more.
- The http root does not redirect to https.

Else the verdict is `ok`. A temporary redirect with an `x-default` link on the target page is `ok`. When the verdict is `warn`, a note in `site.notes` starts with "Root redirect:".

`rootRedirect` is `null` when the first request of the root fails.

The root redirect is reported, not scored.

### Output fields

| Field | Content |
|---|---|
| `site` | `origin`, `startUrl` (the start page after redirects), `pagesAudited`, `pagesFailed` (the pages without a score), `source`, `sitemaps`, `truncated` and `notes`. |
| `averages` | The means over the pages with a score, rounded to an integer. A mean is `null` when no page has a score. `geo` leaves out the pages with `geoConfidence` `low` when one or more pages have a normal confidence. When all pages have a low confidence, `geo` uses all pages, and a note tells that the GEO average is an estimate. `geoAllPages` is the mean GEO score of all pages with a score. `geoBasis` is `normal-confidence` or `all`. `seo` leaves out the pages with an SEO sub-score of `null`. `overall` is the mean of `geo` and `seo`, or `geo` when `seo` is `null`. `lowConfidencePages` counts the pages with `geoConfidence` `low`. `grades` counts the pages with each grade. |
| `siteFixes` | The failed site-level checks (`crawlers.*` and `llms.*`), one time for the site. They come from the first page with a report, normally the start page. Each fix has the fields of a `geo_score` fix without `rank` and `together`, and a fix can have a `patch`. |
| `recurringFixes` | The page-level checks that fail on 2 or more pages with a score. Each item has `id`, `category`, `pages`, `share`, `averageGain`, `siteGain`, `message`, `fix`, `examples` (a maximum of 3 page URLs) and `variants`. An item can have `patch` and `patchFrom`. `share` is `pages` divided by the number of pages with a score. `averageGain` is the mean gain on the affected pages. `siteGain` is `averageGain` × `share`: the points that the site average gets. The list is in `pages` × `averageGain` order, highest first. |
| `pageFixes` | The page-level checks that fail on one page with a score only. The items have the fields of `recurringFixes`, with `pages` 1. The list is in `averageGain` order, highest first. A maximum of 30 items. |
| `pages` | One row for each page, in the order of the discovery: `url`, `pageType`, `geo`, `seo`, `score`, `grade`, `geoConfidence`, `topFixes` and `error`. `topFixes` has a maximum of 3 scored page fixes with a `gain` of 1 or more, highest `gain` first, as `{ id, gain }`. |
| `duplicates` | Groups of 2 or more pages with the same title, meta description, `og:title`, `og:description`, `og:image` or canonical URL. Each item has `field`, `value`, `count`, `pages` (a maximum of 10) and `level` (`warning` or `info`). A maximum of 20 groups. See [Duplicate metadata](#duplicate-metadata). |
| `duplicatesSummary` | `pagesCompared`, `missing` (the pages without a value for each field) and a short `text`. |
| `links` | The internal links between the audited pages: `pagesAnalyzed`, `internalLinks`, `navLinks`, `orphans`, `inlinks`, `genericAnchors`, `emptyAnchors`, `brokenTargets` and `redirectTargets`. The values apply only to this sample. See [Internal links](#internal-links). |
| `hreflang` | The hreflang return links between the audited pages: `pagesWithHreflang`, `pairsChecked`, `missingReturn` and `brokenTargets`. `null` when no audited page has hreflang. See [hreflang return links](#hreflang-return-links). |
| `locales` | `{ locale, pages }` for each locale of the audited URLs, largest first. See [Languages](#languages). |
| `rootRedirect` | The redirects of the root URL: `chain` (`{ url, status }` for each hop), `finalUrl`, `reached`, `verdict` (`ok` or `warn`), `note` and `https`. `reached` is `false` when the audit did not get a correct page from `finalUrl`. `https` is `ok`, `missing`, `unknown`, or `null` for an http site. `rootRedirect` is `null` when the request of the root failed. See [Root redirect](#root-redirect). |
| `note` | The score note of `geo_score`, then how the tool chose the pages. |

Sub-fields of a fix in `recurringFixes` and `pageFixes`:

| Field | Content |
|---|---|
| `variants` | The different messages of the check, a maximum of 5, the largest first. Two messages are one variant when they differ only in numbers, quoted values or URLs. Each variant has `message`, `fix`, `pages` and `examples` (a maximum of 5 page URLs). |
| `message`, `fix` | The message and the fix of the largest variant. |
| `patch` | The patch of the check from the first affected page with a patch. The values in the patch apply to that page. Adapt them for each page. |
| `patchFrom` | The URL of the page that gave `patch`. |

`message` and `fix` of a recurring fix come from the largest variant. A number in the message, for example a word count, applies to the first page of that variant only. `variants` gives the other messages. `patch` is an example from the page in `patchFrom`. Adapt its values for each page, or call `geo_score` on a page to get the patch of that page.

**Caution:** The `crawlers.*` checks of the pages after the start page are not in the output. A `robots.txt` rule that blocks a crawler on some paths only decreases the score of those pages, but `siteFixes` does not show the rule. If the score of a page is low and `topFixes` gives no reason, call `geo_score` on that page.

A shortened sample for `https://www.example.com` (2026-11-08):

```json
{
  "site": {
    "origin": "https://www.example.com",
    "startUrl": "https://www.example.com/",
    "pagesAudited": 10,
    "pagesFailed": 0,
    "source": "sitemap",
    "sitemaps": [
      "https://www.example.com/sitemap/sitemap-index.xml",
      "https://www.example.com/sitemap/sitemap-0.xml"
    ],
    "truncated": true,
    "notes": ["…"]
  },
  "averages": {
    "geo": 100,
    "seo": 90,
    "overall": 95,
    "lowConfidencePages": 9,
    "geoAllPages": 73,
    "geoBasis": "normal-confidence",
    "grades": { "A": 5, "B": 0, "C": 5, "D": 0, "F": 0 }
  },
  "siteFixes": [],
  "recurringFixes": [
    {
      "id": "content.depth",
      "category": "geo",
      "pages": 2,
      "share": 0.2,
      "averageGain": 14.5,
      "message": "The main content has 115 words, fewer than 300.",
      "fix": "Add substantive answers to the questions that the page is about. The target of this check is 300 words of main content.",
      "examples": ["https://www.example.com/blog/categories/news", "https://www.example.com/library/all"],
      "siteGain": 2.9,
      "variants": [
        {
          "message": "The main content has 115 words, fewer than 300.",
          "fix": "Add substantive answers to the questions that the page is about. The target of this check is 300 words of main content.",
          "pages": 2,
          "examples": ["https://www.example.com/blog/categories/news", "https://www.example.com/library/all"]
        }
      ]
    },
    {
      "id": "schema.present",
      "category": "seo",
      "pages": 8,
      "share": 0.8,
      "averageGain": 3,
      "message": "No structured data. JSON-LD helps search engines understand entities and makes the page eligible for rich results. Evidence that LLM answer engines use it directly is limited.",
      "fix": "Add schema.org JSON-LD that describes the page. Types that fit this page: BreadcrumbList. Use WebPage, or a more specific type for the main entity of the page, and BreadcrumbList.",
      "examples": [
        "https://www.example.com/teams/data-platform",
        "https://www.example.com/faq",
        "https://www.example.com/compare-analytics-tools"
      ],
      "patch": {
        "kind": "json-ld",
        "apply": "Add this script to the <head> of the page. It adds WebPage and BreadcrumbList.",
        "content": "…",
        "placeholders": [
          "TODO: the name of the section /teams",
          "TODO: the URL of the section page, for example https://www.example.com/teams. Remove this item if there is no such page"
        ]
      },
      "patchFrom": "https://www.example.com/teams/data-platform",
      "siteGain": 2.4,
      "variants": [
        {
          "message": "No structured data. JSON-LD helps search engines understand entities and makes the page eligible for rich results. Evidence that LLM answer engines use it directly is limited.",
          "fix": "Add schema.org JSON-LD that describes the page. Types that fit this page: BreadcrumbList. Use WebPage, or a more specific type for the main entity of the page, and BreadcrumbList.",
          "pages": 8,
          "examples": ["https://www.example.com/teams/data-platform", "https://www.example.com/faq", "…"]
        }
      ]
    },
    "…",
    {
      "id": "meta.description.length",
      "category": "seo",
      "pages": 7,
      "share": 0.7,
      "averageGain": 0.6,
      "message": "Meta description is 163 characters (too long).",
      "fix": "Shorten the description to ≤ 160 characters.",
      "examples": [
        "https://www.example.com/teams/data-platform",
        "https://www.example.com/startup-lab",
        "https://www.example.com/compare-analytics-tools"
      ],
      "siteGain": 0.4,
      "variants": [
        {
          "message": "Meta description is 163 characters (too long).",
          "fix": "Shorten the description to ≤ 160 characters.",
          "pages": 6,
          "examples": [
            "https://www.example.com/startup-lab",
            "https://www.example.com/compare-analytics-tools",
            "…"
          ]
        },
        {
          "message": "Meta description is 52 characters (too short).",
          "fix": "Expand the description to 70–160 characters.",
          "pages": 1,
          "examples": ["https://www.example.com/teams/data-platform"]
        }
      ]
    },
    "…"
  ],
  "pageFixes": [
    {
      "id": "schema.breadcrumblist",
      "category": "seo",
      "pages": 1,
      "share": 0.1,
      "averageGain": 1,
      "message": "The inner page has no BreadcrumbList.",
      "fix": "Add BreadcrumbList JSON-LD (≥ 2 ListItems with name, item, position) that shows the site hierarchy.",
      "examples": ["https://www.example.com/startup-lab"],
      "patch": "…",
      "patchFrom": "https://www.example.com/startup-lab",
      "siteGain": 0.1,
      "variants": [
        {
          "message": "The inner page has no BreadcrumbList.",
          "fix": "Add BreadcrumbList JSON-LD (≥ 2 ListItems with name, item, position) that shows the site hierarchy.",
          "pages": 1,
          "examples": ["https://www.example.com/startup-lab"]
        }
      ]
    }
  ],
  "pages": [
    {
      "url": "https://www.example.com/",
      "pageType": "home",
      "geo": 50,
      "seo": 97,
      "score": 74,
      "grade": "C",
      "geoConfidence": "low",
      "topFixes": [{"id": "schema.props", "gain": 1}, {"id": "og.image.valid", "gain": 1}],
      "error": null
    },
    "…"
  ],
  "duplicates": [
    {
      "field": "description",
      "value": "One platform for product teams to plan, build, test, and release new features. Usage reports, dashboards, alerts, release toggles, tests, data pipelines, and more.",
      "count": 5,
      "pages": [
        "https://www.example.com/compare-analytics-tools",
        "https://www.example.com/blog/categories/news",
        "…"
      ],
      "level": "warning"
    },
    "…"
  ],
  "duplicatesSummary": {
    "pagesCompared": 10,
    "missing": { "title": 0, "description": 0, "ogTitle": 0, "ogDescription": 0, "ogImage": 0, "canonical": 0 },
    "text": "The audit found 2 groups of pages with the same meta description, og:description."
  },
  "links": {
    "pagesAnalyzed": 10,
    "internalLinks": 714,
    "navLinks": 385,
    "orphans": ["https://www.example.com/teams/data-platform", "https://www.example.com/faq", "…"],
    "genericAnchors": [],
    "emptyAnchors": {
      "count": 16,
      "examples": [
        { "from": "https://www.example.com/", "to": "https://www.example.com/" },
        "…"
      ]
    },
    "brokenTargets": [],
    "redirectTargets": [],
    "inlinks": [
      { "url": "https://www.example.com/", "count": 9 },
      { "url": "https://www.example.com/teams/data-platform", "count": 0 },
      "…"
    ]
  },
  "hreflang": null,
  "locales": [],
  "rootRedirect": {
    "chain": [
      { "url": "https://www.example.com/", "status": 200 }
    ],
    "finalUrl": "https://www.example.com/",
    "reached": true,
    "verdict": "ok",
    "note": "The root does not redirect.",
    "https": "ok"
  },
  "note": "A heuristic score. … The tool audited 10 pages from the sitemap. The site has more pages than the limit, so the tool chose pages from all sections in turn (by the first segment of the path). The averages include only the pages with a score."
}
```

The Markdown report starts with the average GEO sub-score and the number of pages. Then it gives these parts:

1. The averages. When the GEO average leaves out pages or is an estimate, a `**GEO:**` line tells which pages give it. Example: `**GEO:** 100 (from 1 page with enough checks; 73 over all pages)`.
2. A table with one row for each page. A page without a score shows its error code in the column `Top fix`.
3. `## Fixes on many pages`: the recurring fixes. The gain of a fix shows the site points and the mean gain on the affected pages, for example `**[GEO · 2 of 10 pages · +2.9 site points (avg +14.5 on the 2 affected pages)]**`. The HTML report uses the same `siteGain`. A fix with two or more variants has one sub-item for each variant, for example `  - 6 pages: Meta description is 163 characters (too long). (for example https://…)`. A fix with a patch has the line "Example patch from <url>; adapt the values for each page." and the patch.
4. `## Fixes on one page`: the `pageFixes`, with the page URL and the gain. A fix with a patch has a line that points to the page report.
5. `## Site-wide fixes`, with their patches.
6. The duplicate metadata, the internal links and the hreflang return links. The line of `## Internal links (in this sample)` gives the number of navigation links, when there are some.
7. `## Languages`: the audited pages for each locale, when there are two or more locales.
8. `## Root redirect`, when the root redirects or the verdict is `warn`: the chain, for example `https://example.com/ (302) → https://example.com/en/ (200)`, and the note. The note starts with "**Warning:**" when the verdict is `warn`.
9. `## Notes`.

<details>
<summary>Sample report for <code>https://www.example.com</code> (shortened)</summary>

````markdown
# Site GEO readiness: 100/100 (10 pages)

**Site:** https://www.example.com  
**Average overall:** 95/100 · **SEO:** 90/100 · **Grades:** 5 A, 5 C  
**GEO:** 100 (from 1 page with enough checks; 73 over all pages)  
**Low-confidence GEO scores:** 9 of 10 pages  

_A heuristic score. … The tool audited 10 pages from the sitemap. The site has more pages than the limit, so the tool chose pages from all sections in turn (by the first segment of the path). The averages include only the pages with a score._

| URL | Type | GEO | SEO | Overall | Top fix |
|---|---|---|---|---|---|
| https://www.example.com/ | home | 50 (low) | 97 | 74 (C) | schema.props (+1) |
| https://www.example.com/teams/data-platform | other | 100 (low) | 84 | 92 (A) | page.h1 (+3) |
| https://www.example.com/faq | other | 100 (low) | 91 | 96 (A) | schema.present (+3) |
| https://www.example.com/startup-lab | product | 100 | 95 | 98 (A) | schema.breadcrumblist (+1) |
| https://www.example.com/compare-analytics-tools | other | 100 (low) | 90 | 95 (A) | schema.present (+3) |
| https://www.example.com/pricing/usage-estimates | other | 100 (low) | 93 | 97 (A) | schema.present (+3) |
| https://www.example.com/blog/categories/news | other | 45 (low) | 83 | 64 (C) | content.depth (+13) |
…

## Fixes on many pages

The page report (`geo_score`) of each page has the patch with the values of that page.

- **[GEO · 2 of 10 pages · +2.9 site points (avg +14.5 on the 2 affected pages)]** `content.depth`: The main content has 115 words, fewer than 300.  
  → Add substantive answers to the questions that the page is about. The target of this check is 300 words of main content.
- **[SEO · 8 of 10 pages · +2.4 site points (avg +3 on the 8 affected pages)]** `schema.present`: No structured data. JSON-LD helps search engines understand entities and makes the page eligible for rich results. Evidence that LLM answer engines use it directly is limited.  
  → Add schema.org JSON-LD that describes the page. Types that fit this page: BreadcrumbList. Use WebPage, or a more specific type for the main entity of the page, and BreadcrumbList.
  Example patch from https://www.example.com/teams/data-platform; adapt the values for each page.

   Add this script to the <head> of the page. It adds WebPage and BreadcrumbList. Replace the 2 TODO value(s) first.

   ```html
   <script type="application/ld+json">
   {
     "@context": "https://schema.org",
     "@graph": [
       {
         "@type": "WebPage",
         "name": "Data Platform - Example",
         "url": "https://www.example.com/teams/data-platform",
         "description": "We work in small teams with people from many fields."
       },
       …
     ]
   }
   </script>
   ```

…
- **[SEO · 7 of 10 pages · +0.4 site points (avg +0.6 on the 7 affected pages)]** `meta.description.length`: Meta description is 163 characters (too long).  
  → Shorten the description to ≤ 160 characters.
  - 6 pages: Meta description is 163 characters (too long). (for example https://www.example.com/startup-lab)
  - 1 page: Meta description is 52 characters (too short). (for example https://www.example.com/teams/data-platform)
…

## Fixes on one page

- **[SEO · https://www.example.com/startup-lab · +0.1 site points (avg +1 on the 1 affected page)]** `schema.breadcrumblist`: The inner page has no BreadcrumbList.  
  → Add BreadcrumbList JSON-LD (≥ 2 ListItems with name, item, position) that shows the site hierarchy.
  The page report (`geo_score`) of this page has a patch.

## Duplicate metadata

The audit found 2 groups of pages with the same meta description, og:description.

- **meta description**, 5 pages: "One platform for product teams to plan, build, test, and release new features. Usage reports, dashboards, alerts, release toggles, tests, data pipelines, and more."  
  https://www.example.com/compare-analytics-tools, https://www.example.com/blog/categories/news, …
…
- **og:image** (often intended), 9 pages: "https://www.example.com/images/og/default.png"  
  https://www.example.com/, https://www.example.com/faq, …

## Internal links (in this sample)

The audit read 714 internal links on 10 pages (385 of them in the navigation, the header or the footer; the inlinks do not count them). The values apply only to the audited pages, not to the full site.

- **No inlinks from other audited pages:** https://www.example.com/teams/data-platform, https://www.example.com/faq, …
- **Links without an anchor text:** 16

## Notes

- The tool skipped 3 URLs from the sitemap to files that are not HTML pages (for example PDF or images).
- …
````

</details>

## `geo_compare`

**Input:** `{ "url": "https://example.com/blog/post", "competitors": ["https://other.example/blog/post"] }`

`geo_compare` audits your page and 1 to 3 competitor pages with the page audit of `geo_score`. It shows the scores side by side. It also shows the checks where a competitor is ahead of your page, and the checks where your page is ahead.

The tool compares the results of the checks. It does not measure which page the answer engines cite. A competitor page that passes more checks can still get fewer citations.

Compare pages of the same type, for example two blog posts about the same topic. Each [page type](#page-types) has its own content checks. Thus an article and a product page do not have the same list of checks. The gaps then show the difference in type, not in quality.

The result has the same two parts as `geo_score`: a Markdown report in the text block, and the data in `structuredContent`. Expect about 1 to 3 s for each page. The tool audits 2 pages at the same time, so the total time is often less. On 2026-11-08, 2 home pages took 698 ms.

### Input and validation

| Field | Content |
|---|---|
| `url` | Your page. The rules of the `url` of the other tools apply. If the URL has no scheme, the server uses `https://` (`http://` for `localhost`). |
| `competitors` | An array of 1 to 3 competitor page URLs. The same URL rules apply to each one. |

The tool examines the input before it sends a request. Each problem gives the error `INVALID_URL`:

| Problem | `message` |
|---|---|
| `url` is not a valid http(s) URL. | The message of the [`INVALID_URL` error](#errors) of the other tools, for example `Only http(s) URLs work. This URL uses ftp:`. |
| `competitors` has 0 or more than 3 URLs. | `Give 1 to 3 competitor URLs in competitors. The request has 4.` |
| A competitor URL is not a valid http(s) URL. | `Competitor URL: ` and the message of the URL error, for example `Competitor URL: Not a valid URL: http://`. |
| A competitor URL is the same page as `url`. | `The competitor URL https://example.com/blog/post/ is the same page as url. Give a different page.` |
| A competitor URL is two or more times in `competitors`. | `The competitor URL https://other.example/a is in competitors more than one time. Give each page one time.` |

Two URLs are the same page when they are equal after the tool removes the fragment and one trailing slash. The comparison does not follow redirects. Most of these errors also have `input`, the URL as you sent it. An error for a URL with embedded credentials does not echo the URL.

### How the tool runs

1. The tool runs the page audit of `geo_score` (`geoScorePage`) on each page. Thus each page gets the same checks and the same score model as in `geo_score`.
2. The tool audits 2 pages at the same time. `pages` stays in the order of the input: your page first, then the competitors.
3. The tool fetches `robots.txt`, `llms.txt` and `llms-full.txt` one time for each origin. Two pages on the same origin use the same side files.
4. The tool sends the [firewall probe](#firewall-probe) for each page.

The [network policy](SECURITY.md#private-networks) of the server applies to each request. A cancellation by the MCP client stops the requests in progress. The tool has no time limit of its own. Each request has the timeout of 10 s.

### Errors of a page

An error on your page and an error on a competitor page have different effects:

- **Your page, the audit stops.** An error that stops `geo_score` also stops `geo_compare`, for example `TIMEOUT`, `NETWORK_ERROR` or `BLOCKED_ADDRESS`. The tool stops the competitor audits in progress and returns that [error](#errors) as a tool error.
- **Your page, a [partial report](#partial-report).** The tool returns a result. `gaps` and `leads` are empty, because your page has no score. The `summary` tells you to repair your page first, for example: `Your page has no score (HTTP_ERROR 404), so the tool cannot compare the checks. Repair your page first, then compare again.`
- **A competitor page, an error or a partial report.** The row of the page has an `error` object, and its scores are `null`. The tool does not use the page for `gaps` and `leads`. A partial report has only the site-level checks, so it would give wrong leads. `note` gives the number of these pages.

The `error` object has `code`, `message`, an optional `status` and `partial`:

- `partial: true`: the server got a response, and the site-level checks ran, as in a partial report. The codes are `HTTP_ERROR`, `NOT_HTML`, `TOO_LARGE`, `INTERSTITIAL` and `INTERNAL_SEARCH`.
- `partial: false`: the page audit did not run. The codes are the [errors](#errors) of a page fetch, for example `TIMEOUT` or `NETWORK_ERROR`.

When no competitor has a score, the `summary` says so, and `gaps` and `leads` are empty.

### Output fields

| Field | Content |
|---|---|
| `summary` | One or two sentences. They give the GEO sub-score of your page and of the best competitor. They also give a maximum of 2 gaps with a `gain` of 1 or more, as `id (+gain)`. |
| `pages` | One row for each page: your page first, then the competitors in the order of the input. Each row has `url`, `finalUrl` (after redirects), `role` (`page` or `competitor`), `pageType`, `geo`, `seo`, `score`, `grade`, `geoConfidence`, `access` and `error`. `access` has the `credit` and the `blockers` of the page, as in `geo_score`. The scores are `null` for a page without a score. |
| `gaps` | The checks that fail on your page and pass on one or more competitors. |
| `leads` | The checks that pass on your page and fail on each competitor that has the check. |
| `access` | `pages` has one row for each page, in the order of `pages`, with `url`, `role`, `answerBotsBlocked` and `firewallBlocked`. These two fields have the meaning of the same fields in `page` of `geo_score`. They are `null` when the page audit did not run. `blockedOnlyOnYourPage` and `blockedOnlyOnCompetitors` compare the `robots.txt` blocks (see below). |
| `note` | The score note of `geo_score` and the limits of the comparison. One more sentence follows for each competitor with a different page type, and one for the competitors without a score. |

A gap is a check that fails on your page (a credit below 1). It gets full credit on one or more competitors with a score. The check comes from the `fixes` of your page, so a check that does not apply to your page is never a gap. Each gap has these fields:

- `id`, `category`, `impact`, `message`, `fix` and `patch` (optional): the fields of the fix of your page.
- `yourScore`: the credit of the check on your page, from 0 to 1.
- `gain` and `together` (optional): as in the fix of your page. A gap for an [unscored check](#unscored-checks) has a `gain` of 0.
- `competitorsPassing`: the competitor URLs on which the check passes.

The tool sorts `gaps` by these keys, in this order:

1. `gain`, highest first.
2. The number of competitors that pass the check, highest first.
3. `impact`: `high`, then `medium`, then `low`.
4. `id`, in alphabetical order.

A lead is a check that passes on your page and fails on each competitor that has the check. One or more competitors with a score must have the check. A competitor without the check (for example a competitor of a different page type) does not count. Each lead has `id`, `category`, `impact` and `competitorsFailing`. The tool sorts `leads` by `impact` (`high` first), then by the number of competitors in `competitorsFailing` (highest first), then by `id`.

The comparison of the `robots.txt` blocks uses `answerBotsBlocked`, so it includes Googlebot and Bingbot. It uses only the competitors with a page audit, also the competitors with a partial report:

- `blockedOnlyOnYourPage`: the crawlers that `robots.txt` blocks for your page but permits for one or more competitors. The order is the order of `answerBotsBlocked` of your page.
- `blockedOnlyOnCompetitors`: the crawlers that `robots.txt` blocks for one or more competitors but permits for your page, in alphabetical order.

### Markdown report

The Markdown report starts with `# GEO comparison` and the `summary`. These parts follow:

1. A table with one row for each page. The columns are the URL without the scheme, the page type, the three scores and the blocked answer crawlers. Your page has the label `**You:**`. A GEO sub-score with low confidence has `(low)`. A page without a score shows `not scored` and its error code.
2. A note "Crawler access", when `blockedOnlyOnYourPage` is not empty.
3. `## Where competitors are ahead`: the gaps in a numbered list. The label gives the category and, for a `gain` of 1 or more, the points. Each gap has the message and the fix of your page, and the patch as a code block.
4. `## Where you are ahead`: the leads, with the category and the impact in the label.
5. The `note`, in italics.

<details>
<summary>Sample report for <code>https://app.example.org</code> and one competitor home page (shortened)</summary>

````markdown
# GEO comparison

Your page scores GEO 90; the best competitor (www.example.com/) scores GEO 50. The largest gaps: og.required (+4), page.canonical (+4).

| Page | Type | GEO | SEO | Overall | Answer crawlers blocked |
|---|---|---|---|---|---|
| **You:** app.example.org/ | home | 90 (low) | 70 | 80 (B) | none |
| www.example.com/ | home | 50 (low) | 99 | 75 (B) | none |

## Where competitors are ahead

1. **[SEO · +4 points]** `og.required` passes on www.example.com/. Your page: Missing Open Graph tags: og:title, og:type, og:image, og:url.  
   → Add og:title, og:type, og:image, og:url. Chat apps, social networks and AI assistants use these tags for link previews.

   Add these tags to the <head> of the page. Replace the 1 TODO value(s) first.

   ```html
   <meta property="og:title" content="Quiet Theater — fixed multi-language sound for town halls">
   <meta property="og:type" content="website">
   <meta property="og:image" content="TODO: the absolute URL of an image for link previews, for example 1200 x 630 pixels">
   <meta property="og:url" content="https://app.example.org/">
   ```

2. **[SEO · +4 points]** `page.canonical` passes on www.example.com/. Your page: No canonical URL declared.  
   → Add `<link rel="canonical" href="…">` so that engines combine the signals on one URL.

   Add this tag to the <head> of the page.

   ```html
   <link rel="canonical" href="https://app.example.org/">
   ```

…

7. **[SEO · +1 point]** `meta.description.length` passes on www.example.com/. Your page: Meta description is 172 characters (too long).  
   → Shorten the description to ≤ 160 characters.

_A heuristic score. … The tool compares checks. It does not measure which page the answer engines cite. Pages of different types have different checks, so compare similar pages._
````

</details>

## `check_page`

**Input:** `{ "url": "https://example.com" }`

`check_page` reports the facts of one page and the `check_page` checks in the [table](#checks). The output fields are:

| Field | Content |
|---|---|
| `url`, `finalUrl`, `status`, `contentType` | The request and the response. `finalUrl` is the URL after redirects. |
| `title`, `canonical`, `lang` | The page title, the canonical URL and the `<html lang>` value. For the meta description, use `check_meta_og`. |
| `robots`, `indexable` | `robots` merges `<meta name="robots">`, `<meta name="googlebot">`, `<meta name="bingbot">` and the `X-Robots-Tag` header. |
| `snippetControls` | `nosnippet`, `maxSnippet` (the smallest value, -1 = no limit, `null` = not set), `dataNosnippetElements`, `noarchive` and `nocache`. `noarchive` and `nocache` show the directives for Bingbot (see [Snippet controls](#snippet-controls)). |
| `rendering` | `clientRendered`, `signalStrength` (`none`, `weak` or `strong`) and the `signals` that the tool found (see [Client rendering](#client-rendering)). `clientRendered` is `true` only for a strong signal. `signalStrength` also reports a weak signal. |
| `pageType`, `pageTypeReason`, `linkList` | The page type (`article`, `discussion`, `recipe`, `event`, `podcast`, `video`, `changelog`, `docs`, `product`, `index`, `home` or `other`) and the signal that set it. `linkList` tells if the page is a list of links (see [Page types](#page-types)). |
| `legal`, `schemaMismatch` | `legal` is `true` for a [legal page](#legal-pages). `schemaMismatch` is `{ "declared", "page" }` when the markup declares a type that does not fit the page, else `null`. For example, a forum category page with DiscussionForumPosting markup for itself gives `{ "declared": "DiscussionForumPosting", "page": "index" }` (see [Forum lists](#forum-lists)). |
| `interstitial` | `{ "kind", "reason" }` when the server sent a bot challenge or a consent page in place of the page, else `null`. `kind` is `bot-challenge` or `consent` (see [Interstitials](#interstitials)). |
| `paywall` | `{ "reason" }` when an article marks its text as paid, else `null` (see [Paywalls](#paywalls)). |
| `internalSearch` | `true` for an [internal search page](#internal-search-pages) with a `noindex` directive. |
| `fetchedAs` | `default`, or `browser` when the server got the page only with a [browser user agent](#browser-user-agent). |
| `dates` | The `published` and `modified` dates (ISO 8601) with their `source` (see [Dates](#dates)). |
| `author`, `authorSource` | The byline, and where the tool found it (see [Byline](#byline)). |
| `structure` | The `lists`, `tables` and `questionHeadings` in the main content (see [Content structure](#content-structure)). |
| `evidence` | `externalSources`, `sourceHosts`, `statistics`, `statisticExamples` and `quotations` (see [Evidence](#evidence)). |
| `hreflang` | The hreflang links of the page (see [hreflang](#hreflang)). |
| `images` | `total`, `missingAlt` and `fileNameAlt`: the counts of the images in the main content (see [Image alt text](#image-alt-text)). |
| `markdownAlternate` | The URL of `<link rel="alternate" type="text/markdown">`, or `null`. |
| `headings`, `headingCounts` | The H1–H3 outline in document order, as `{ "level": 2, "text": "…" }`, with a maximum of 100 entries. |
| `wordCount`, `totalWordCount` | The words of the main content, and the words of the full body. |
| `findings` | The checks that did not fully pass, highest impact first. |

```json
{
  "url": "https://app.example.org/",
  "finalUrl": "https://app.example.org/",
  "status": 200,
  "contentType": "text/html",
  "title": "Quiet Theater — fixed multi-language sound for town halls",
  "canonical": null,
  "lang": "en",
  "hreflang": [],
  "images": {
    "total": 1,
    "missingAlt": 0,
    "fileNameAlt": 0
  },
  "robots": [],
  "indexable": true,
  "snippetControls": {
    "nosnippet": false,
    "maxSnippet": null,
    "dataNosnippetElements": 0,
    "noarchive": false,
    "nocache": false
  },
  "markdownAlternate": null,
  "headings": [
    {
      "level": 1,
      "text": "One room.Their language.Every chair."
    },
    {
      "level": 2,
      "text": "Mixed audiences are common. Most sound systems do not serve them."
    },
    "…"
  ],
  "headingCounts": {
    "h1": 1,
    "h2": 6,
    "h3": 6
  },
  "wordCount": 720,
  "totalWordCount": 742,
  "rendering": {
    "clientRendered": false,
    "signalStrength": "none",
    "signals": []
  },
  "pageType": "home",
  "pageTypeReason": "The URL is the root of a subdomain, and the page is not a list of links.",
  "linkList": false,
  "legal": false,
  "schemaMismatch": null,
  "dates": {
    "published": null,
    "modified": null,
    "source": null
  },
  "author": null,
  "authorSource": null,
  "structure": {
    "lists": 1,
    "tables": 0,
    "questionHeadings": 0
  },
  "evidence": {
    "externalSources": 0,
    "sourceHosts": [],
    "statistics": 0,
    "statisticExamples": [],
    "quotations": 0
  },
  "interstitial": null,
  "paywall": null,
  "internalSearch": false,
  "findings": [
    {
      "id": "page.canonical",
      "category": "seo",
      "impact": "medium",
      "score": 0,
      "message": "No canonical URL declared.",
      "fix": "Add `<link rel=\"canonical\" href=\"…\">` so that engines combine the signals on one URL."
    }
  ],
  "fetchedAs": "default"
}
```

**Main content.** The word counts, the date search, the structure count and the evidence search use the main content of the page. The main content is the first item that the page has:

1. the first `<main>` without the `hidden` attribute
2. exactly one `<article>`
3. the body without `nav`, `header`, `footer`, `aside`, `form` and the elements with the role `navigation`, `banner` or `contentinfo`

For scripts that put spaces between words, a rule-based counter follows the Unicode word boundary rules. For Chinese, Japanese, Thai and the other scripts without spaces, the tool counts words with `Intl.Segmenter`. Thus the tool does not flag these pages as thin.

### hreflang

hreflang links tell search engines which page to show for each language. The tool reads `<link rel="alternate" hreflang="…">` in the head and the same links in the HTTP `Link` header. `check_page` returns them in `hreflang`.

`page.hreflang` applies only when the page has hreflang links. It examines these items:

- **Codes.** Each code must be `x-default` or an ISO 639-1 language code. An ISO 15924 script and an ISO 3166-1 alpha-2 region are optional. Examples: `en`, `en-GB`, `zh-Hant` and `pt-BR`. The tool gives a correction for frequent mistakes. Examples: a country code in the place of a language (`jp` → `ja`), `en-UK` → `en-GB`, and an underscore (`en_US` → `en-US`). A region that is not a country, for example `EU` or `419`, is not valid.
- **URLs.** Each URL must be absolute.
- **Self-reference.** One link must point to the page itself. The tool compares with the canonical URL and with the URL of the page. It ignores a trailing slash and the fragment.
- **Conflicts.** One code must not point to two different URLs.

A missing `x-default` link gives a note, but it does not fail the check. A set with some problems gets half credit. When most codes are not valid, or no URL is absolute, the check fails.

### Image alt text

`content.image_alt` applies when the main content has 3 or more images. The tool ignores tracking pixels (1 or 2 pixels wide or high) and images with `aria-hidden="true"` or `role="presentation"`.

An empty `alt=""` is correct: it marks a decorative image. An alt text that is only a file name (`IMG_1234.jpg`) or a generic word (`image`, `photo`, `Bild`, `foto`) counts as half missing. The check passes when 90% or more of the images have a correct alt attribute. Below 90%, the credit is the share of correct images. `check_page` returns the counts in `images`.

### Client rendering

Many AI crawlers do not run JavaScript. They read only the HTML that the server sends. The tool examines a page only when its main content has fewer than 50 words. It then looks for these signals:

| Strength | Signal |
|---|---|
| strong | An empty app root: `#root`, `#app`, `#__next`, `#__nuxt`, `#svelte`, `#___gatsby`, `#q-app`, `[data-reactroot]` or `app-root`. |
| strong | A `<noscript>` message that asks the visitor to enable JavaScript. |
| weak | Five or more `<script>` elements (JSON data blocks do not count), or more than ten times more script text than visible text. |

`rendering.signalStrength` gives the strongest signal: `none`, `weak` or `strong`. Only a strong signal sets `clientRendered` to `true`, in `check_page` and in `geo_score`. A strong signal gives `content.rendering` a credit of 0.

Weak signals alone do not decrease the credit, because a short page that the server renders can have many scripts too. The check then passes, and its message says that the page possibly needs JavaScript. `content.depth` scores the low word count. The tool does not run the page in a browser, so it cannot show what the rendered page contains.

### Snippet controls

`page.snippet` reads the robots directives that apply to all crawlers, to Googlebot or to Bingbot. A `nosnippet` or `max-snippet:0` directive fails the check, because Google then does not use the page in AI Overviews or AI Mode. A `max-snippet` value from 1 to 49 gets half credit. If elements with `data-nosnippet` contain half of the main content or more, the check also gets half credit.

Bing also reads `noarchive` and `nocache` for its AI answers ([Bing Webmaster Blog, September 2023](https://blogs.bing.com/webmaster/september-2023/Announcing-new-options-for-webmasters-to-control-usage-of-their-content-in-Bing-Chat)). The tool reads these two directives from the robots meta tag, the bingbot meta tag and the `X-Robots-Tag` header. A directive counts when it has no user-agent scope, or the scope `bingbot:` or `*:`. A `googlebot` meta tag does not apply to Bingbot.

| Directive | What Bing does | `page.snippet` credit |
|---|---|---|
| `noarchive` | Bing does not include the content in Bing Chat (Copilot) answers and does not link to the page there. | 1 − the Bing share of the [answer weight](#answer-crawler-weights): 1 − 2/17 = 0.88 |
| `nocache` | The answers show only the URL, the title and the snippet of the page. | 1 − half the Bing share: 0.94 |
| both | Bing applies `nocache`. | 0.94 |

When another snippet rule also applies, the check gets the lower credit. When only the Bing directives decrease the credit, the `page.snippet` message starts with them and with what they cost. The message names the Bing directives and their scope:

- "for all robots (Bing applies it)": the directive is in the robots meta tag or in an `X-Robots-Tag` header without a user-agent scope.
- "for Bingbot": the directive is only in the bingbot meta tag or has the scope `bingbot:` or `*:`.

The fix tells you to remove the directives if the page must show in Copilot answers.

### Page types

`check_page` gives each page a type in `pageType`, and the signal that set it in `pageTypeReason`. The rules apply in this order, and the first rule that matches sets the type:

1. `home`: the URL is `/`, or a locale root such as `/en` that `<html lang>` or `hreflang` confirms. The host must be the apex host or the `www.` host. The root of a subdomain, for example `blog.example.com/`, goes on to the next rules.
2. `docs`: a top-level JSON-LD type is TechArticle or APIReference. Or the URL path has a documentation segment: `docs`, `doc`, `documentation`, `guide`, `guides`, `reference`, `api`, `manual`, `handbook` or `learn`. The segment must be the first segment of the path, or the segment after a locale segment (`/en-us/docs/…`). Thus `/tutorials` and `/blog/api-news` are not documentation paths.
3. `index`: a list of threads. The page has discussion markup (rule 4), and one of these conditions is true (see [Forum lists](#forum-lists)):
   - A top-level JSON-LD list type (CollectionPage, ItemList, SearchResultsPage or Blog) holds DiscussionForumPosting entities that name other pages. A thread in a CollectionPage of its own is not a list.
   - The JSON-LD has two or more DiscussionForumPosting entities that name other pages.
   - The main content is a list of thread links.
4. `discussion`: a JSON-LD type is DiscussionForumPosting or QAPage. A SocialMediaPosting also counts when it has comments, or when the main content has fewer than 300 words. A top-level microdata item of the type DiscussionForumPosting, QAPage or Question also counts.
5. `recipe`: a JSON-LD or microdata type is Recipe.
6. `other`: a [legal page](#legal-pages), for example a privacy policy, terms or an imprint. This rule comes before the article rules. Thus a legal page with `og:type` `article` and a "last updated" date is not an article.
7. `changelog`: the page has a [release-notes signal](#release-notes). The JSON-LD has one top-level Article entity or none, and link text is less than half of the words of the main content.
8. `article`: the JSON-LD has exactly one top-level Article entity (Article, NewsArticle, BlogPosting or a different subtype). TechArticle and APIReference do not count here. When the page is a [list of links](#list-of-links) and the entity does not describe this page, the page is an `index`. The entity describes the page when its `url`, `@id` or `mainEntityOfPage` is the page URL, or when its headline matches the H1 or the title. Thus a news front page with the markup of one story is an index page.
9. `index`: the JSON-LD has two or more top-level Article entities.
10. `event`: a JSON-LD or microdata type is Event or a subtype of Event, for example MusicEvent, EducationEvent, Festival or CourseInstance.
11. `podcast`: a JSON-LD or microdata type is PodcastEpisode, PodcastSeries or PodcastSeason.
12. `article`: a long SocialMediaPosting without comments, for example a post on a blog platform.
13. `product`: a JSON-LD or microdata type is Product, ProductGroup, ProductModel, IndividualProduct, SomeProducts, Offer, AggregateOffer, VideoGame, SoftwareApplication, MobileApplication or WebApplication. Or `og:type` is `product`, `product.item`, `product.group` or `og:product`. Or the URL is a shop product path: `/dp/<ASIN>`, `/<slug>/dp/<ASIN>` or `/gp/product/<ASIN>`.
14. `index`: a top-level JSON-LD type is CollectionPage, ItemList, SearchResultsPage or Blog.
15. `docs`: the host starts with `docs.`, `doc.`, `developer.` or `developers.`, or `dev.` is a subdomain label (thus `dev.to` does not count). The path must not have a blog or news segment, for example `/blog` or `/news`.
16. `podcast`: the main content has an `<audio>` element or a link to an MP3 or M4A file. Also, the URL path has the segment `episode`, `episodes`, `podcast` or `podcasts`, or the page has an [episode class](#episode-class).
17. `video`: the page has a [video signal](#video-pages), and the main content has fewer than 150 words outside links. A dated post below a post segment is an article (rule 22), also when it has a video player.
18. `index`: the page is a list of links (see below).
19. `article`: one of these: `og:type` `article` with a date or a byline; an `article:published_time` meta tag; exactly one `<article>` with a `<time datetime>` element. `og:type` is a tag for link previews. Many sites set `article` on every page through a template, and no search or answer engine documents it as the type of the page. Thus `og:type` `article` alone does not make a page an article.
20. `article`: a prose article. The page has a visible date (a `<time datetime>` or a date in the text) and a byline that names the author of the page. The main content has 300 words or more outside links, and link text is less than 25% of its words.
21. `article`: a post without a byline. The URL path has a post segment, and the page has a date from any source. The main content has 300 words or more outside links. Rule 20 has more conditions. These do not apply here: a byline, a visible date, and a link text share below 25%.
22. `article`: a short post. The URL path has a post segment, and the page has a visible date or a byline. The main content has 60 words or more outside links. The page has a maximum of one `<article>` element, and link text is less than half of the words. Many news posts are short, and a list of short posts is not an article.
23. `home`: the URL is `/` or a locale root on a subdomain, and no rule above matches. Many products have their own subdomain, for example `app.example.com`, and its root is the home page of the product. A subdomain root that lists posts, for example `blog.example.com/`, is an `index` page (rule 18).
24. `other`: all other pages, for example a landing page or a pricing page.

The JSON-LD rules 4, 5, 10, 11, 12, 13 and 17 read the top-level entities and their `mainEntity` values, for example WebPage → Recipe. The other JSON-LD rules read the top-level entities only.

**Entities, not types.** Rules 7, 8 and 9 count entities. One entity with many types, for example `"@type": ["NewsArticle", "Article"]`, is one Article entity. Two entities with the same `@id` are also one entity.

**Microdata.** Some sites, for example Discourse forums, use microdata and no JSON-LD. The microdata rules read the top-level items: elements with `itemscope` and a schema.org `itemtype`, without `itemprop`. An item with `itemprop` is a property of another item. The tool reads a maximum of 100 items. A Question counts only in microdata, because in JSON-LD a Question is often the main entity of an FAQPage.

#### Release notes

A page has a release-notes signal when one of these conditions is true:

- A path segment is `changelog`, `changelogs`, `change-log`, `release-notes`, `releasenotes`, `patch-notes`, `patchnotes`, `whats-new`, `what-s-new`, `whatsnew`, `version-history` or `versions`.
- A path segment starts with `changelog-`, `release-notes-` or `patch-notes-`, or ends with `-changelog`, `-release-notes` or `-patch-notes`. The hyphen in `release-notes` and `patch-notes` is optional, so `/en/news/patchnotes-2610-14` has the signal.
- The title has the phrase "patch notes", "changelog", "release notes" or "what's new". Also, the JSON-LD has no Article entity, for example Article, BlogPosting or NewsArticle. A post can be about the release notes of a product, for example "What's new in Python 3.14". The title also needs a second signal. The signal is a path segment `releases`, `release`, `updates` or `update`. Or it is two or more headings in the main content with a version number, for example `v2.4` or `1.12.0`.

A changelog links to many issues and pull requests. For this reason, the changelog rule reads only the link text share, not the number of links.

#### Episode class

A class token of the `<body>` or of a root element of the main content has one of these parts: `episode`, `episodes`, `podcast` or `podcasts`. Examples are `node-type-episode` and `podcast-player`. The tool splits the token at `-` and `_`.

#### Post segment

The post segments are `blog`, `blogs`, `news`, `newsroom`, `press`, `press-releases`, `posts`, `post`, `articles`, `article`, `stories`, `story`, `updates` and `insights`. The news segments in other languages also count: `nieuws`, `neuigkeiten`, `nachrichten`, `aktuelles`, `noticias`, `novedades`, `noticia`, `actualites`, `actualite`, `nouvelles`, `notizie`, `novita`, `nyheter`, `nyheder` and `uutiset`. The segment must be the first segment of the path, or the segment after a locale segment. At least one more segment must follow it. For example, `/news/2026/launch`, `/en/blog/launch` and `/nl/nieuws/launch` are post paths, but `/news` and `/en/blog` are not.

#### List of links

A page is a list of links when the main content has 10 or more links with text, and one of these conditions is true:

- The link text is half of the words of the main content or more.
- The main content has fewer than 12 words outside the links for each link.

`linkList` is `true` for an index page, and for a home page that is a list of links.

#### Forum lists

A forum category page lists threads. Some forum software puts DiscussionForumPosting markup on it, but the page is not a thread. Thus the discussion rule (rule 4) does not apply when the page is a list of threads (rule 3).

The main content is a list of thread links when these conditions are true:

- The main content has 10 or more links with text.
- The link text is half of the words of the main content or more.
- The main content has 10 or more thread links.

A thread link has these properties:

- Its text has two words or more. A user name, "Reply" or a page number does not count.
- It goes to a different page. A link to an anchor on the same page does not count.
- It does not go to a user profile or an author page: a path with `/user/`, `/users/`, `/profile/`, `/profiles/`, `/member/`, `/members/`, `/u/`, `/author/` or `/authors/`.
- Its text and its target are different from those of the other thread links. Thus the "Report this post" link below each reply counts one time.

A thread has replies in prose, so it does not pass the test, also when the replies are short.

When a list of threads has DiscussionForumPosting or QAPage markup for itself, `schemaMismatch` gives the type. Markup for itself is exactly one entity that names no other page. Then:

- `check_structured_data` gives a failed `schema.article` check: "The markup says DiscussionForumPosting, but the page is a list of threads."
- The fix of that check tells you to use CollectionPage or ItemList on the list. DiscussionForumPosting goes only on the page of each thread.
- `schema.article.props` does not score the thread properties.
- The page gets no DiscussionForumPosting recommendation.
- `content.freshness`, `content.author` and `content.depth` do not apply, because the page is an index page.

#### Video pages

A video page has one embedded video as its main content. The page has one of these video signals:

- A JSON-LD VideoObject at the top level or as a main entity.
- An `og:type` that starts with `video.`, for example `video.other` or `video.episode`.
- One [video player](#check_structured_data) in the main content: a `<video>` element or an `iframe` from a video player host, for example YouTube or Vimeo.

The main content must have a maximum of one video player and fewer than 150 words outside links. The page must not be a list of links, because a list of videos is an index page. For a page with one player, the link text must also be half of the words or more. Thus a list of videos with one featured player is an index page. A video page with a short list of related videos stays a video page.

#### Legal pages

A legal page is a privacy policy, terms, a cookie policy or an imprint. The last segment of the URL path is a legal segment. After an optional locale segment, the legal segment is the only segment, for example `/privacy` or `/de/impressum`. Or it comes below a legal section or a different legal segment.

The legal sections are `legal`, `policies`, `policy`, `about`, `company`, `info`, `pages`, `page`, `site`, `help` and `support`. For example, `/legal/privacy`, `/en/legal/terms`, `/policies/terms` and `/about/privacy` are legal paths. `/recipes/cookies`, `/cookies/chocolate-chip`, `/legal/case-study` and `/privacy/new-article` are not.

The legal segments are:

- English: `privacy`, `privacy-policy`, `privacypolicy`, `terms`, `terms-of-service`, `terms-of-use`, `terms-and-conditions`, `tos`, `eula`, `imprint`, `cookies`, `cookie-policy`, `legal`, `legal-notice` and `gdpr`.
- German: `impressum`, `agb`, `datenschutz`, `datenschutzerklaerung`, `datenschutzerklarung` and `nutzungsbedingungen`.
- French: `cgu`, `cgv`, `mentions-legales`, `confidentialite` and `politique-de-confidentialite`.
- Spanish: `aviso-legal`, `avisos-legales`, `privacidad`, `politica-de-privacidad`, `terminos-y-condiciones` and `condiciones-de-uso`.
- Dutch: `privacybeleid`, `privacyverklaring`, `algemene-voorwaarden` and `gebruiksvoorwaarden`.
- Italian: `informativa-privacy` and `termini-e-condizioni`.
- Segments of these forms: `privacy-notice`, `privacy-statement`, `privacy-center`, `privacy-centre`, `privacy-settings`, `terms-of-…` (for example `terms-of-sale`), `terms-conditions`, `cookie-notice`, `cookie-statement`, `cookie-settings`, `cookie-declaration` (also with `cookies-`), `legal-notices`, `legal-information` and `legal-terms`.

A legal page has the type `other` (rule 6), and `legal` is `true`. `content.depth`, `content.sections` and `content.structure` do not apply to it. More words, more headings or lists do not make a privacy policy or terms better, and answer engines rarely cite them. The FAQ rule of `check_structured_data` also does not apply to a legal page.

#### Checks for each page type

The page type sets which content checks apply. In this table, "evidence" is `content.citations`, `content.statistics` and `content.quotations`. The `content.depth` column gives the word target of the check:

| Page type | `content.depth` | `content.sections` | `content.structure` | evidence | `content.freshness` | `content.author` |
|---|---|---|---|---|---|---|
| `article` | 300 | yes | yes | yes | yes | yes |
| `discussion` | 300 | no | no | no | yes | yes |
| `recipe` | 300 | yes | yes | no | yes | no |
| `event` | 300 | no | no | no | no | no |
| `podcast` | 300 | no | no | no | no | no |
| `video` | 50 | no | no | no | no | no |
| `changelog` | 300 | yes | yes | no | yes | no |
| `docs` | 300 | yes | yes | no | no | no |
| `product` | 300 | yes | yes | no | no | no |
| `index` | no | no | no | no | no | no |
| `home` | 300 | yes | no | no | no | no |
| `other` | 300 | yes | yes | no | no | no |

These limits also apply:

- `content.depth`: the check does not apply when `linkList` is `true`, or on a [legal page](#legal-pages).
- `content.sections`: 300 words or more, `linkList` is `false`, and the page is not a legal page. The limit is 300 words also on a video page.
- `content.structure`: 150 words or more, `linkList` is `false`, and the page is not a news article or a legal page. A news article has the JSON-LD type NewsArticle or one of its subtypes.
- Evidence: 150 words or more. Thus a short news post (rule 22) gets the freshness and byline checks, but no evidence checks below 150 words.

On an article behind a [paywall](#paywalls), `content.sections`, `content.structure` and the evidence checks do not apply.

These are the reasons for the table:

- A list of links has little text of its own. The text of each linked page is on that page, so `content.depth` does not apply.
- A video page shows one video. A short description of the video is enough, so the depth target is 50 words.
- Help, support, academy and documentation pages keep the full depth target of 300 words. Answer engines often cite help text, and a short help page often does not answer the question.
- The users write the text of a discussion, so the page owner cannot add sections, structure or evidence to it.
- A recipe has ingredient lists and steps, but no sources and no quotes, and often no named author.
- An event page gives the facts of the event: the date, the place and the tickets. The date of the event is not the date of the page.
- A podcast page has the audio and show notes. The date of an episode is the date it aired, and an old episode is not stale, so the freshness check does not apply. The page has no sources and often no byline. A video page is the same.
- A changelog lists changes by version and date. It has no sources and no quotes, and a team writes it.
- A home page introduces the site, so lists, tables and question headings do not fit it.
- A reference page, a product page, a pricing page or a list of links does not usually cite studies or quote experts.
- A news article tells events in prose, so lists and question headings do not fit it.
- A legal page states legal terms. More words, headings or lists are not a content goal for it.

When no evidence check runs, the `geo_score` `note` says why, and names the content checks behind the GEO sub-score.

The page type also sets the structured-data recommendations (see [`check_structured_data`](#check_structured_data)).

### Sections

**Sections with H1 headings.** Some pages use H1 headings as section headings. When the page has no H2 and the main content has two or more H1 headings, `content.sections` counts the H1 headings minus 1 as sections. One H1 is the title of the page. The fix then tells you to change the section H1 headings to H2. `page.h1` gives the only penalty for the extra H1 headings.

**Bold labels.** Some pages use a bold paragraph as a section label, for example `<p><strong>Changes</strong></p>`. Engines do not read a bold paragraph as a heading, so a bold label gives no credit. When the page has fewer than 2 H2 headings, the `content.sections` message gives the number of bold labels and the first one. The fix then tells you to use H2 headings instead of bold paragraphs. A bold label is a paragraph in the main content with these properties:

- It contains one `<strong>` or `<b>` element and no other text. A `<br>` does not count.
- The bold text has 1 to 8 words and 200 characters or fewer.
- The bold text does not end with ".", "," or ";". Such a text is a sentence or a salutation ("Dear players,").

The tool reads a maximum of 500 paragraphs.

### Paywalls

Google asks publishers to mark paid content with the JSON-LD property `isAccessibleForFree: false`. Google can then read the full text. Other crawlers see only the free part. `check_page` looks for a paywall on article pages only. An event or a product with `isAccessibleForFree: false` has a price, not a paywall. The signals are:

- The Article entity, a top-level entity or a main entity has `isAccessibleForFree: false` (also the string `"false"`).
- A `hasPart` value of such an entity has `isAccessibleForFree: false`. The `reason` then gives its `cssSelector`. The tool reads a maximum of 20 `hasPart` values.
- The main content has fewer than 300 words and a paywall box: an element with the class token `paywall`, `paywalled`, `paywall-content`, `paywalled-content` or `article-paywall`. The tool compares full tokens, so `paywall-cta` does not count. Some sites put the paywall box in the HTML of free articles too, so the box counts only on a short page.

When the article has a paywall, `paywall` gives the `reason`, and these rules apply:

- `content.depth` gets full credit. Its message says that the full text is behind a paywall. It also says that only the engines that read the paywall markup can read the full text.
- `content.sections`, `content.structure` and the evidence checks do not apply, because the main content is the free part only.
- `content.freshness` and `content.author` still apply.
- The `geo_score` `note` says that the article text is behind a paywall, so the evidence checks do not apply.

### Interstitials

Some servers send a bot challenge or a consent page with HTTP 200 in place of the real page. The analysis of such a page does not describe the real page. `check_page` reports it in `interstitial`, with a `kind` and a `reason`:

| `kind` | When |
|---|---|
| `bot-challenge` | The body has fewer than 150 words, and the page has a challenge title or a challenge marker in the HTML. The tool knows the challenge pages of Cloudflare, DataDome, PerimeterX, Akamai, Imperva, DDoS-Guard and AWS WAF. It also knows a JavaScript proof-of-work form (`name="js_challenge"`), for example on Reddit. |
| `consent` | The final URL is on `consent.google.com` or `consent.youtube.com`. Or the body has fewer than 150 words, and the title starts with "Before you continue". Or the body has fewer than 150 words, and the title is only "YouTube" or "Google". The HTML must then link to a Google consent host. |

The tool compares the markers as substrings, so the cost is linear in the size of the page. A marker counts only on a page with few words, because some systems also put their scripts on normal pages.

When `check_page` finds an interstitial, the `content.depth` message names it. The message also says that the result does not describe the real page. `geo_score` then gives a [partial report](#partial-report) with `pageError.code` `INTERSTITIAL`.

### Internal search pages

A site often keeps its internal search results out of the index with `noindex`, and that is correct. `page.indexable` passes on a page with `noindex` when the page is an internal search page. `check_page` then sets `internalSearch` to `true`. A page is an internal search page when one of these conditions is true:

- A top-level JSON-LD type is SearchResultsPage.
- The first path segment is a search segment, or the segment after a locale segment. The URL also has a query, or a longer path below the search segment, for example `/search?q=shoes`, `/en/search/all?keywords=x` or `/search/shoes`.

The search segments are `search`, `suche`, `recherche`, `buscar`, `zoeken`, `cerca` and `busca`. A search page without `noindex` is not an internal search page for this check. `geo_score` gives an internal search page with `noindex` a [partial report](#partial-report) with `pageError.code` `INTERNAL_SEARCH`, because a GEO score has no meaning for it.

### Tracking parameters

`page.canonical` and `page.og_url` compare two URLs. The URLs identify the same document when they have the same host, the same path and the same query. Trailing slashes do not count. The comparison ignores these tracking parameters: `utm_*`, `gi`, `ref`, `source`, `fbclid`, `gclid`, `msclkid`, `mc_cid` and `mc_eid`. Thus a canonical URL without `?utm_source=x` points to the page `/post?utm_source=x`. `www.example.com` and `example.com` are different documents.

### Dates

The publication date is the first date that the tool finds in this list (`source` in brackets):

1. the `article:published_time` meta tag (`meta`)
2. the `datePublished` of the main JSON-LD entity (`jsonld`, see below)
3. the oldest `<time datetime>` in the main content or in the article header (`time`)
4. the oldest `data-date-time` attribute on the page (`time`)

The update date is the newest date from `article:modified_time`, the JSON-LD `dateModified` and the `data-modify-date-time` attributes. It must be newer than the publication date.

Some news sites, for example Naver, put the dates in the attributes `data-date-time` (the publication) and `data-modify-date-time` (the update), for example `data-date-time="2026-11-02 17:13:07"`. The value has no zone, so the tool reads it as UTC. The tool reads a maximum of 10 elements with these attributes.

The main JSON-LD entity is the first entity in this list that has a `datePublished` or a `dateModified`:

1. The content entity: the first Article entity at any depth. If the page has none, the first top-level entity or `mainEntity` with the type DiscussionForumPosting, SocialMediaPosting, Question, Recipe or HowTo.
2. Another top-level entity or `mainEntity` with a date, for example a Product or a VideoObject. A VideoObject without `datePublished` gives its `uploadDate`. The site, the publisher, a person, the breadcrumbs, an image and a search action do not count.
3. A web page entity with a date, for example WebPage, CollectionPage or QAPage.

The article header is the `<header>` that contains the H1, for example the `entry-header` of WordPress. A site header does not count: a `<header>` with the role `banner` or with a `<nav>` in it. A `<time>` in a `<nav>` also does not count.

These machine-readable values must be strict ISO 8601: `YYYY`, `YYYY-MM` or `YYYY-MM-DD`, with an optional time and zone. A date-time without a zone is UTC. A zone offset has 23 hours or fewer and 59 minutes or fewer. The tool ignores all other values, for example "May 2026", the impossible date "2026-02-30" or the offset `+24:00`.

If the page has no machine-readable date, the tool reads the visible text (`text`):

1. The article header: the `<header>` that contains the H1, and up to 8 elements after the H1.
2. If the header has no date: the short date lines of the main content. These are elements of 300 characters or fewer with a class that contains `date`, `posted`, `published`, `timestamp`, `byline`, `footer` or `meta`.

In the text, the tool finds dates in these forms:

- "Oct 28, 2026", "December 31st, 2024", "28 October 2026" and "31st December 2024"
- "2026-10-28", and the date part of a visible ISO timestamp such as "2026-10-28T10:00:00Z"
- the dotted date of Korean and other sites: "2026.11.02.", "2026. 11. 2." and "2026.11.02. 오후 5:13"
- the CJK date: "2026年11月2日" (Japanese and Chinese) and "2026년 11월 2일" (Korean)

A version number can have the form of a dotted date, but the tool reads only the header lines and the date lines. It ignores slash dates such as 28/10/2026, because their order is ambiguous.

`content.freshness` gives full credit when the newest valid date is 2 years old or less. An older date gets half credit. A date more than 1 day after the time of the audit is in the future, so it does not count. A page with no valid date gets 0.

### Byline

The tool uses the first byline that it finds, in this order (`authorSource` in brackets):

1. a link with `rel="author"` (`rel-author`)
2. an element with `itemprop="author"` (`itemprop`)
3. `<meta name="author">` (`meta`)
4. the `author` of the JSON-LD content entity (see [Dates](#dates)): a name, a Person or a list of them (`jsonld`). On a forum page, this is the author of the forum post.
5. an element with a byline class that contains a name (`class`)
6. a "By Jane Doe", "Posted by Jane Doe" or "Written by Jane Doe" line in the article header (`by-text`)
7. a link in the article header to an author page, for example `/author/jane` or `/team/jane` (`author-link`)
8. a [CJK byline](#cjk-bylines) in the first 1,500 characters of the main content (`by-text`)

A byline class has a class token with the part `author`, `authors`, `byline`, `writer` or `contributor`, for example `post-author` or `c-byline__name`. The tool compares whole parts of the token, not substrings. Some parts, for example `bio`, `sidebar`, `avatar`, `list`, `social` and `card`, mark an author box or a widget. A token with such a part does not count. The element must have 3 links or fewer.

For the `author-link` source, the tool reads only the links to an author page, a maximum of 50. Thus a header with a long menu of other links cannot hide the byline.

For the `class`, `by-text` and `author-link` sources, the text must look like a name. A name has 2 to 5 words, 60 characters or fewer and no digit. The words start with a capital letter, except particles such as "van" or "de". A call to action such as "Follow" or "Subscribe" is not a name.

#### CJK bylines

Korean, Japanese and Chinese news pages put the title of the reporter next to the name. The tool knows these forms:

- Korean: "이재영 기자" and "이재영 특파원", also with 선임, 수석, 객원 or 전문 before the title ("선임기자"). The title must not be part of a longer word, so "기자회견" does not count.
- Japanese: "山田太郎記者" and "山田 太郎 記者".
- Chinese: "记者 张三", "新华社记者张三报道" and "张三 记者". Without a space after 记者, a sign or a word such as 报道 must end the name, so "记者会" (a press conference) does not count.

A Korean name has 2 to 4 Hangul syllables. A Chinese or Japanese name has 2 to 4 Han characters, with an optional space between the family name and the given name. The tool reads these bylines in the lines of the article header (`by-text`), and in a byline class. If no other source gives a byline, it also reads the first 1,500 characters of the main content. Captions do not count there: a `<figcaption>`, or a class with the part `caption`, `desc`, `credit`, `photo`, `img` or `image`. A byline in a caption names the photographer, not the author.

### Content structure

Answer engines often quote a list, a table row or the answer under a question heading. `content.structure` counts these parts in the main content:

- `lists`: `ul` and `ol` lists with 2 or more items. A list where each item is only a link does not count, because it is usually navigation or a tag list.
- `tables`: tables with 2 or more rows.
- `questionHeadings`: H2 and H3 headings that end with `?` and have a paragraph after them.

The check passes when one of the counts is more than 0. It applies only to pages with 150 or more words of main content. A [list of links](#page-types), a news article and a [legal page](#legal-pages) do not get it. It does not apply to discussion, event, podcast, video, index and home pages, or to an article behind a [paywall](#paywalls).

### Evidence

Three content checks come from the benchmark of Aggarwal et al., *GEO: Generative Engine Optimization*, KDD 2024 ([arXiv:2311.09735](https://arxiv.org/abs/2311.09735)). In that benchmark, an LLM rewrote source texts. Rewrites that added quotations, statistics or cited sources increased the visibility of the source in the generated answers.

Table 1 gives the Overall value of the position-adjusted word count. It was 27.2 for quotations, 25.2 for statistics and 24.6 for cited sources, against a baseline of 19.3. Fluency optimization (24.7) had about the same effect as cited sources. Keyword stuffing did not help.

The benchmark measured the visibility of a source among the sources that the engine had already retrieved. It did not measure retrieval or ranking, and it did not test HTML markup or links.

The effect also depended on the search rank of the source. In Table 2, the three methods decreased the visibility of sources at rank 1: cited sources by 30.3%, quotations by 22.9% and statistics by 20.6%. The large gains were for sources at lower ranks. The tool uses the three methods as heuristics. Their medium impact is a judgement.

The evidence checks apply only to articles with 150 words or more of main content (see [Page types](#page-types)).

- `content.citations` counts the distinct external sites that the main content links to. The tool compares registrable domains: the public suffix and one more label, from the Public Suffix List. Thus `news.bbc.co.uk` and `www.bbc.co.uk` are one site. The tool removes `www.` before the lookup, so `www.gov.uk` gives `gov.uk`. Private suffixes count too, so `alice.github.io` and `bob.github.io` are two sites. More rules apply:
  - Only links in `p`, `li`, `td`, `blockquote` and `figcaption` elements of the main content count. The tool reads a maximum of 5,000 of these links.
  - The tool keeps a maximum of 500 external links in paragraphs and 500 in the other elements. The links in paragraphs come first, so a long list or a table of contents cannot fill the limit.
  - A site of the same brand as the page is the own site, not a source. For example, `bbc.com` is not a source on `bbc.co.uk`. A site on a different suffix has the same brand only when all these conditions are true:
    - The label before the suffix is the same and has 3 characters or more.
    - The label is not a generic word, for example `news`, `blog`, `shop` or `health`.
    - Each public suffix is `com`, `net` or an ICANN country-code suffix (`de`, `co.uk`, `com.au`).
    - No suffix is a government, education, military or non-profit suffix (`gov`, `edu`, `ac`, `mil`, `org`, `int`, `gov.uk`, `ac.uk` and similar).

    Thus `cancer.org` and `cancer.gov`, `x.co` and `x.com`, `news.com` and `news.com.au`, and `mysite.vercel.app` and `mysite.com` are different sites. A private suffix such as `vercel.app` or `github.io` is never a brand suffix.
  - The Wikimedia sites (`wikipedia.org`, `wiktionary.org`, `wikimedia.org` and the other sites of the Wikimedia Foundation) count as one site.
  - These links do not count: links to social networks, share links, YouTube channel pages, links without text and links that are not http(s).
  - Catalogues and search engines do not count: `wikidata.org`, `worldcat.org`, `duckduckgo.com`, and the apex and `www.` hosts of Google and Bing. A subdomain such as `developers.google.com` counts. `doi.org` and `archive.org` count as sources.
- `content.statistics` counts numeric facts in the main text. The same fact counts one time, so a price that the page repeats counts once. A numeric fact is one of these:
  - a percentage, a multiplier or a change in points ("42%", "3x", "up 12 points")
  - an amount of money with a currency sign, an ISO code or a currency word ("$1.9 trillion", "USD 500", "500 euros")
  - a number with a scale or a unit ("2.4bn", "120 km", "7°C")
  - a ratio ("1 in 3")
  - a count: a number and a counted noun ("40 people"), or a number of 1,000 or more with a separator and a noun ("50,000 votes"). The separator can also be a period, as in Spanish and German ("30.000 vecinos").
  - a CJK amount: a number with CJK scale characters or a counter after it ("4万6千人", "133道", "100円", "30％", "5명", "15도", "3억 원")
  - a range with a unit after the second number ("0∼9도", "1.5～3.5m", "5-8%"). The range sign is `~`, `∼`, `～`, `〜`, a hyphen or a dash. A range of durations or dates is not a fact.

  The search also reads percentages in other languages ("12 Prozent", "12 pour cent", "12 por ciento", "12 procent", "12 per cento"). In Chinese, Japanese and Korean text, these rules apply:
  - A CJK letter can come right before the number ("約4万人"), because these scripts do not put a space before a number.
  - Full-width digits, letters, commas, periods, the full-width `％` and the full-width `～` count as their ASCII forms ("４万人" is "4万人", "３ｋｍ" is "3km").
  - The scale characters are `万`, `萬`, `億`, `亿`, `千` and `百`, and the Korean `조` (a trillion), `억`, `만`, `천` and `백`. More digits can follow a scale character ("4万6千", "4만 6천"), and a scale without a counter is also an amount ("4万").
  - These are some of the counters: `%`, `円`, `元`, `人`, `件`, `名`, `個`, `倍`, `道`, `명`, `원`, `개`, `도` (degrees), `곳` (places) and `가구` (households). Currency words such as `ドル`, `美元` and `달러` are also counters. The marks `多`, `余` and `餘` ("more than") can come before the counter.
  - The CJK compatibility units count as units, also with no space or word boundary after them ("120㎞로", "25℃"). Examples are `㎞`, `㎏`, `㎎`, `㎡`, `㎝`, `㎜`, `㏄`, `㎖`, `ℓ`, `℃`, `㎾` and `㎒`.

  These numbers are not facts:
  - a year alone
  - durations, relative times, read times and ages ("30 seconds", "4 hours ago", "5 min read", "65-year-old")
  - a number after a word and a hyphen, because it is part of a name ("COVID-19", "A-10")
  - a count, a ratio or a number with a noun after a word with a capital letter. The number is then a version or a model ("Windows 11 users", "iPhone 15 apps", "Top 10 tips"). Common words at the start of a sentence, for example "About", "The" or a month name, do not count as names.
  - a number after a label word. The label words are `section`, `chapter`, `page`, `part`, `version`, `step`, `level`, `episode`, `season`, `volume`, `figure` and `table`, also in the plural. The short forms `fig`, `vol`, `p`, `pp`, `no` and `nr` are also label words. A second number after "of", "in" or "to" is also a reference ("page 3 of 10 sources").
  - a dimension ("3 x 4", "2 × 2")
  - a video resolution with an upper-case "K" ("4K", "8K video"), when no counted noun follows ("8K followers" is a count)
  - a CJK date, time, duration or age: a number before `年`, `月`, `日`, `時`, `歳`, `カ月` and similar ("2026年", "16時", "50歳"). The Korean forms also do not count: `년`, `월`, `일`, `시`, `시간`, `분`, `초`, `주`, `개월`, `세` and `살` ("2026년", "3일", "50세").
- `content.quotations` counts `<blockquote>` and `<q>` elements with 5 words or more. The quote box of a forum post (`<aside class="quote">`, the Discourse markup) also counts, as one quotation with the `<blockquote>` in it. Such an `aside` is part of the main content, not boilerplate. A callout or an embedded post does not count: a `blockquote` with `role="note"`, or with a class such as `note`, `tip`, `warning`, `callout` or `twitter-tweet`. The check also counts attributed quotes in a paragraph. Such a quote has these properties:
  - It is in quotation marks: `"…"`, `“…”`, `„…“`, `„…”`, `«…»`, `「…」` or `『…』`.
  - It has 8 words or more. A quote in Chinese, Japanese or Korean has 15 CJK letters or more, because these scripts do not put spaces between words.
  - An attribution verb is in the 80 characters before or after it. The tool knows attribution verbs in English, German, French, Spanish, Dutch, Italian, Japanese, Chinese and Korean. Examples are "said", "according to", "sagte", "selon", "según", "volgens", "と語った", "表示" and "말했다". In Spanish, the present and the perfect forms also count, for example "afirma", "sostiene" and "ha asegurado". The German form ", so Müller" after a quote also counts.

The report shows the counts in `evidence` (`externalSources`, `sourceHosts`, `statistics`, `statisticExamples`, `quotations`). `sourceHosts` gives the registrable domains. These checks measure the presence of the signals, not their quality.

## `check_meta_og`

**Input:** `{ "url": "https://www.example.com/handbook" }`

```json
{
  "url": "https://www.example.com/handbook",
  "title": { "value": "Handbook - Example", "length": 18, "verdict": "too_short" },
  "description": { "value": "One platform for product teams to plan, build, test, and release new features. …", "length": 163, "verdict": "too_long" },
  "openGraph": { "og:url": "https://www.example.com/handbook", "og:type": "website", "og:title": "Handbook - Example", "og:description": "…", "og:image": "https://www.example.com/images/handbook.png" },
  "twitter": { "twitter:card": "summary_large_image", "twitter:site": "@Example", "…": "…" },
  "twitterEffective": { "card": "summary_large_image", "title": "Handbook - Example", "description": "…", "image": "https://www.example.com/images/handbook.png" },
  "missing": [],
  "findings": [
    { "id": "meta.title.length", "category": "seo", "impact": "low", "score": 0.5, "message": "Title is 18 characters (too short).", "fix": "Expand the title to 30–60 characters with the main topic and a qualifier." },
    { "id": "meta.description.length", "category": "seo", "impact": "low", "score": 0.5, "message": "Meta description is 163 characters (too long).", "fix": "Shorten the description to ≤ 160 characters." }
  ],
  "ogImage": {
    "url": "https://www.example.com/images/handbook.png",
    "status": 206,
    "contentType": "image/png",
    "bytes": 105665,
    "type": "png",
    "width": 1200,
    "height": 630,
    "twitterImageSame": true
  }
}
```

`verdict` is one of `missing`, `too_short`, `ok` or `too_long`. The bands are 30–60 characters for titles and 70–160 for descriptions. Google sets no hard limit and truncates by pixel width, so a length outside the band gets only a *low*-impact finding. `twitterEffective` shows what X renders after it uses the og:\* tags as a fallback.

**Repeated brand.** `meta.title.length` also gets half credit when the title repeats a segment. The tool splits the title at separators such as ` | `, ` - ` and ` · `. A title repeats a segment in these cases:

- Two segments are the same, for example "Topic | Brand - Brand".
- The last segment (the brand) is a word group in a middle segment, for example "Topic - Section Brand - Brand".

The message then says `The title repeats "Brand".`, and the fix tells you to remove the repeated brand. The first segment is the topic, so the brand can be in it.

`page.og_url` compares `og:url` with the canonical URL (see [Tracking parameters](#tracking-parameters)). `www.example.com` and `example.com` are different documents for this check. When the two URLs differ only in the `www.` prefix, the message names both hosts. When the two URLs differ only in the scheme (`http` and `https`), the check also gets half credit, and the message names both schemes.

### Placeholder text

Check id: `meta.placeholder` (seo, medium). `check_meta_og` and `geo_score` run this check. The check does not send a request.

The check examines these fields:

- the `<title>`
- the meta description
- `og:title` and `og:description`
- `twitter:title` and `twitter:description`
- the first five H1 elements

The check applies when the page has one or more of these fields. The score is 0 when one field has placeholder text. The message gives each field and its value. The value is a maximum of 60 characters.

These values are placeholder text:

| Kind | Examples |
|---|---|
| Filler text | `Lorem ipsum`, `dolor sit amet` |
| Developer markers | `TODO` and `FIXME` as uppercase tokens; `todo:`, `tbd:`, `xxx:` before a colon; `TBD` or `XXX` as the full value |
| Instructions in a template | `Your title here`, `Description goes here`, `Insert your text here` |
| Template syntax that did not render | `{{ title }}`, `{% block %}`, `${title}`, `[[title]]`, `%s`, `[object Object]` |
| Values from absent data | `undefined`, `null`, `NaN` as the full value or as one title segment (`undefined \| Acme`) |
| Default values of editors and starters | `Untitled`, `New page`, `Page title`, `Default title`, `Generated by create next app`, the default WordPress tagline |
| Translations of "untitled" and "new page" | `Ohne Titel`, `Sans titre`, `Sin título`, `Senza titolo`, `Zonder titel`, `Sem título` |
| Generic full titles (title fields only) | `Home`, `Index`, `Welcome`, `Page`, `Document`, `React App`, `Vite App`, `Next.js`, `Create Next App`, `My WordPress Blog`, `Startseite`, `Accueil` |

The rules keep false positives low:

- A generic word counts only when it is the full title. `Home | Acme` is a real title.
- A generic word in an H1 or in a description does not count.
- A default value counts when it is the full value or one segment of a title (`Untitled | Acme`).
- A lowercase `todo` counts only before a colon. `Todo list app` is real text.

### Open Graph image

Check id: `og.image.valid` (seo, low). `check_meta_og` and `geo_score` run this check. It sends one more request for each page with an `og:image`.

The checker resolves a relative `og:image` against the page URL. It ignores a `data:` URL. A page without `og:image` gets no check, because `og.required` reports the absent tag.

The request is a GET with `Range: bytes=0-65535`. The checker reads a maximum of 64 KB and stops after 8 seconds. The image header gives the format and the dimensions. The checker reads PNG, JPEG, GIF, WebP and AVIF headers. The full size comes from `Content-Range` or `Content-Length`. When the server blocks private networks, the request uses the same network guard as the page request.

| Result | Score |
|---|---|
| HTTP 2xx, an image, 1200×630 or larger, ratio 1.91:1 ± 0.1 | 1 |
| The image loads, but the checker cannot read the dimensions | 0.75 |
| The image loads, but it is smaller than 1200×630 or the ratio is not 1.91:1 | 0.5 |
| No response, HTTP 4xx or 5xx, not an image, or larger than 8 MB | 0 |

The message gives the facts: the HTTP status, the content type, the dimensions, the ratio and the size. When the image is larger than 5 MB, the message tells that X does not show it.

`check_meta_og` also returns the facts in the `ogImage` field:

| Field | Value |
|---|---|
| `url` | The absolute image URL. |
| `status` | The HTTP status, or `null` when there was no response. |
| `contentType` | The `Content-Type` header, or `null`. |
| `type` | `png`, `jpeg`, `gif`, `webp` or `avif`, from the image header. |
| `width`, `height` | The dimensions in pixels, from the image header. |
| `bytes` | The full size in bytes, or `null` when unknown. |
| `error` | The reason when the request failed. |
| `twitterImageSame` | `true` when `twitter:image` is absent or has the same URL. Then X shows the same image. |

## `check_structured_data`

**Input:** `{ "url": "https://www.example.com" }`

```json
{
  "url": "https://www.example.com/",
  "jsonLd": [{"index": 0, "valid": true, "types": ["SoftwareApplication"]}, {"index": 1, "valid": true, "types": ["Organization"]}],
  "typesFound": ["SoftwareApplication", "Offer", "Organization", "PostalAddress"],
  "microdataTypes": [],
  "missingRecommended": [],
  "article": null,
  "product": null,
  "event": null,
  "validation": [
    {
      "type": "Organization",
      "path": "$[0].publisher.logo",
      "property": "logo",
      "issue": "The logo is missing. Add an absolute logo URL or an ImageObject.",
      "severity": "warning"
    },
    {
      "type": "Organization",
      "path": "$[0].publisher.sameAs",
      "property": "sameAs",
      "issue": "The sameAs is missing. Add links to the official external profiles.",
      "severity": "warning"
    }
  ],
  "validationTotal": 2,
  "findings": [
    {
      "id": "schema.props",
      "category": "seo",
      "impact": "medium",
      "score": 0.75,
      "message": "1 of 2 entities have all the recommended properties; 1 has only warnings (partial credit). Organization (publisher): no logo, no sameAs.",
      "fix": "Add the recommended properties that the message names. The validation list shows where each one goes."
    }
  ]
}
```

The recommendations depend on the type of page. The tool never recommends markup that does not fit the page:

| Type | Recommended when | Check | Impact |
|---|---|---|---|
| `Organization` (or a subtype) | a [home page](#page-types) (see rules 1 and 23). Not on a local-business page. | `schema.organization` | medium |
| `LocalBusiness` (or a subtype) | the home, contact or about page of a [local business](#local-business-pages) | `schema.localbusiness` | medium |
| `NewsArticle` | an [article page](#page-types) in a news section | `schema.article` | medium |
| `BlogPosting` | an article page in a blog section | `schema.article` | medium |
| `Article` | another article page | `schema.article` | medium |
| `DiscussionForumPosting` | a [discussion page](#page-types) without DiscussionForumPosting, FAQPage or QAPage markup | `schema.article` | medium |
| `Product` | a [product page](#page-types) | `schema.product` | medium |
| `Event` (or a subtype) | an [event page](#page-types) without Event markup | `schema.event` | medium |
| `PodcastEpisode` | a [podcast page](#page-types) without PodcastEpisode, RadioEpisode, Episode, PodcastSeries or RadioSeries markup | `schema.podcastepisode` | low |
| `VideoObject` | a page whose main content embeds a video, and a [video page](#video-pages) | `schema.videoobject` | low |
| `BreadcrumbList` | every page except the home page | `schema.breadcrumblist` | low |
| `FAQPage` (or `QAPage`) | a page with three or more headings (`h2`, `h3`, `summary`, `dt`) that end with `?`. Not a home, index, product, recipe, discussion, event, podcast, video, changelog or legal page. | `schema.faqpage` | low. Google stopped FAQ rich results on 7 May 2026, so this type helps only machine readability. |

More rules apply to the recommendations:

- Any Article type satisfies the Article recommendations: Article and all its schema.org subtypes, SocialMediaPosting and DiscussionForumPosting included.
- The section comes from the post-path rule of the page types (see [Post segment](#post-segment)). A news section has the segment `news`, `newsroom`, `press` or `press-releases`, or a news segment in another language, for example `nieuws` or `noticias`. All other post segments give a blog section.
- A page with Recipe markup is a recipe, and a page with DiscussionForumPosting markup is a discussion, also when the classifier gives a different type. A list of threads (an index page) stays an index page. A recipe and a discussion never get an Article recommendation.
- A changelog never gets an Article recommendation, because release notes are not news. The `schema.present` fix names BreadcrumbList for it, and TechArticle as an option.
- The recommendations also read the microdata types. Thus the tool does not ask for a type that the microdata already gives.
- Product, ProductGroup, ProductModel, IndividualProduct, SomeProducts, Offer, AggregateOffer, VideoGame, SoftwareApplication, MobileApplication and WebApplication count as product markup.
- A video is a `<video>` element or an `iframe` from a video player, for example YouTube, Vimeo, Wistia, Loom or Dailymotion, in the main content. A muted `<video>` that plays in a loop or starts automatically, without controls, is decoration and does not count.
- The FAQ rule does not apply to [legal pages](#legal-pages). On a home page or an index page, the headings are often the titles of other pages. A product, a recipe, a discussion, an event, a podcast, a video and a changelog have their own main type.
- A list of threads can have DiscussionForumPosting or QAPage markup for itself. Then `schema.article` fails, and `schema.article.props` does not apply (see [Forum lists](#forum-lists)).

When the page has no structured data, these per-type checks do not run. The `schema.present` fix names the types that fit the page, so the page does not lose points twice for the same gap. The fix also names the usual types for the page type, for example Product with an Offer on a product page. For an embedded video, it also names VideoObject. On a video page, it names VideoObject with name, description, thumbnailUrl, uploadDate and embedUrl or contentUrl.

When the page has microdata and no JSON-LD, `schema.present` gets a credit of 0.5. The message says: "Microdata is valid. JSON-LD is easier to maintain, and Google recommends it." The fix tells you to add the same entities as JSON-LD. You can keep the microdata.

`schema.article.props` scores the first Article entity at any depth. These properties state who wrote the article and when:

- An Article entity: `headline`, `author`, `datePublished` and `dateModified`.
- A DiscussionForumPosting, or an Article entity on a discussion page: `author`, `datePublished` and `text` (or `articleBody`). These are the properties that Google needs for a forum post. A `headline` also counts for `text`.
- A docs page with TechArticle or APIReference markup: the check does not apply. Documentation often has no author and no publication date.

If a JSON-LD block fails to parse, `schema.valid` gives it *high* impact, because every consumer ignores an invalid block and shows no warning.

### Product properties

On a product page, `schema.product.props` scores the first product entity at any depth (Product, ProductGroup, ProductModel, IndividualProduct, or a game or app type). The result is in `product`, with the `type` and the result for each property in `props`. The credit is the share of the properties that the entity has:

| Entity | Properties |
|---|---|
| Product, ProductGroup, ProductModel, IndividualProduct | `name`, `image`, `price`, `priceCurrency`, `availability` |
| VideoGame, SoftwareApplication, MobileApplication, WebApplication | `name`, `description`, and offers with a price or a platform or category (`applicationCategory`, `operatingSystem` or `gamePlatform`) |

The tool reads `price`, `priceCurrency` and `availability` from `offers`: an Offer, an AggregateOffer (`lowPrice` counts as a price) or a list. A `priceSpecification` also counts. A ProductGroup often has its offers on its variants, so the tool also reads `hasVariant`. It reads a maximum of 50 offers and variants. `product` is `null` when the check does not apply.

### Event properties

`schema.event.props` scores the first Event entity. The check applies on an event page, or when the Event entity is a top-level entity (also in `@graph`). The result is in `event`, with the `type`, the `problems` in plain words and the `score`. `event` is `null` when the check does not apply.

The score has four equal parts:

| Part | Passes when |
|---|---|
| `name` | The entity has a name. |
| `startDate` | The entity has a `startDate` in ISO 8601. |
| `location` | One location is a Place with an `address`, or a VirtualLocation with a `url`. A location in plain text does not pass. The tool reads a maximum of 20 locations. |
| `offers` | The share of `price`, `priceCurrency`, `availability` and `url` in the offers. `lowPrice` and `priceSpecification` also count for the price. |

The message names the problems, for example `MusicEvent: no startDate, location has no address.` The fix tells you to add the missing properties. For a free event, use price 0.

### Local-business pages

A shop, a restaurant or a practice that customers visit needs LocalBusiness markup, not only Organization markup. The `schema.localbusiness` recommendation applies to the home page and to the contact and about pages. On such a page, the last path segment is one of these: `contact`, `contact-us`, `contactus`, `about`, `about-us`, `aboutus`, `visit`, `visit-us`, `find-us`, `location`, `locations` or `hours`. It replaces the Organization recommendation, because a LocalBusiness is an Organization.

The test is conservative, so one weak signal is not sufficient. The page is a local-business page when one of these combinations is true:

- JSON-LD Organization markup with an `address`, and opening hours in the markup (`openingHours` or `openingHoursSpecification`) or in the text.
- A Google Maps embed (an `iframe`), and a `tel:` link, a street address or opening hours.
- A `tel:` link, a street address and opening hours.
- A business word in the title, in `og:site_name` or in `application-name`, for example "Bakery", "Restaurant" or "Dentist". Also a `tel:` link, a street address or opening hours.

A street address has a house number and a street word, for example "600 Guerrero St." or "12 High Street". Opening hours are words such as "opening hours" or a day range such as "Mon - Fri". The tool reads a maximum of 200,000 characters of visible text and 50 iframes.

LocalBusiness and its common subtypes, for example Bakery, Restaurant, Dentist, Store and Hotel, count as Organization markup too. A page with one of these types gets no recommendation.

### Property validation

The tool also validates the properties of each entity, at the top level, in `@graph` and in nested objects such as `mainEntity`. The rules come from the Google Search Central structured-data documentation and schema.org. Google lists no mandatory properties for Article and Organization, so the tool reports their missing properties as warnings, not errors.

| Type | The tool checks |
|---|---|
| Article family | `headline` (110 characters or fewer), `image` (not on a DiscussionForumPosting) and `author` (a Person or Organization with a `name`). `datePublished` and `dateModified` must be ISO 8601 dates with a time zone, not in the future, in the correct order. |
| Organization | `name`, `url`, `logo` (an absolute URL), `sameAs` |
| BreadcrumbList | two or more `ListItem`s, with `position` 1…n in sequence, `name`, and an absolute `item` URL (optional on the last item). A relative `item` URL is a warning, not an error, because Google resolves it against the page URL. |
| FAQPage | each `Question` has a `name` and an `acceptedAnswer.text` |
| WebSite | `name`, `url` |
| every block | an `@context` for schema.org (`http` or `https`, with or without a slash) |
| `sameAs` | absolute `https` URLs to external profiles: no duplicates, no link to the page's own host, no IP address or `localhost` |

The result has a `validation` list (`type`, `path`, `property`, `issue`, `severity`), with errors first and a maximum of 50 entries. `validationTotal` gives the full count. Three checks use the results:

- `schema.context`: the share of blocks with a schema.org context.
- `schema.props`: partial credit for each entity. An entity with no problems gets 1, with warnings only 0.5, with an error 0. This check does not score the four properties that `schema.article.props` already scores. The message names a maximum of 3 entities with the most problems, in plain words. It gives the type, the property that holds the entity, and one short phrase for each property. The phrase is "no logo" for a missing property. For another problem, it is the first sentence of the issue, for example "author has no url or sameAs". An error wins over a warning for the same property. An example is `Organization (publisher): no logo, no sameAs.` The `validation` list gives the JSON paths.
- `schema.sameas`: present only when the page has `sameAs` values.

## `check_llms_txt`

**Input:** `{ "url": "https://www.example.com" }`

`check_llms_txt` reads `/llms.txt` and `/llms-full.txt` at the origin of the URL. It also fetches the page itself and validates its [llms.txt v2 links](#llmstxt-v2-links). The result is in `links`. `links` is `null` when the page advertises no links or does not load as HTML.

```json
{
  "origin": "https://www.example.com",
  "llmsTxt": {
    "url": "https://www.example.com/llms.txt",
    "status": 200,
    "bytes": 495958,
    "present": true,
    "parsed": {
      "title": "Example",
      "summary": "Example is the platform for data-driven product teams. …",
      "sections": [
        { "name": "Instructions for AI Coding Assistants", "links": 8 },
        { "name": "Products and tools", "links": 21 },
        "… first 20 sections …"
      ],
      "sectionCount": 68,
      "linkCount": 4708,
      "hasOptionalSection": true
    }
  },
  "llmsFullTxt": { "url": "https://www.example.com/llms-full.txt", "status": 404, "bytes": 0, "present": false, "note": "HTTP 404", "words": 0 },
  "links": null,
  "findings": []
}
```

If `/llms.txt` returns HTTP 401 or 403, the `llms.present` message says that the site refused the request. The tool then cannot tell if the file exists. Other errors give the message "No llms.txt".

If a redirect moves the request to another path before the error, the note names that path. An example is `HTTP 404 after a redirect to /en/llms.txt. Serve the file at /llms.txt without a redirect`. A locale redirect often causes this.

If a file returns `200` with HTML, the tool reports the file as **absent** with the note `"The server returned an HTML page (probably a soft 404)"`. This catches SPA catch-all routes. In [the spec](https://llmstxt.org), the H1 is the only necessary element. The spec recommends the blockquote summary and the link sections.

`llms-full.txt` is a community convention, not part of the spec, so the tool reports it but never scores it. The report tells if the file exists, its size in bytes and its word count. These files are often whole documentation sites, so the tool reads only the first 5 MB. If the file is larger, the tool sets `truncated: true`, and `bytes`/`words` describe only the part that it read.

### llms.txt v2 links

A page can advertise a markdown version of itself (`rel="alternate" type="text/markdown"`) and the llms.txt that describes it (`rel="describedby"`). It can do this with an HTML `<link>` or an HTTP `Link` header. When both advertise the same relation, the HTML `<link>` wins. `check_llms_txt` and `geo_score` fetch each advertised target and report the result (`links` and `llmsLinks`):

| Check | Passes when |
|---|---|
| `llms.markdown_alternate.valid` | The target returns 2xx with `text/markdown` or `text/plain`, is not HTML, and has at least 50% of the words of the HTML page. |
| `llms.describedby` | The target is a real llms.txt (it starts with an H1) in the directory of the page or in a parent directory. |

Both checks are low impact and unscored. The server adds them only when the page advertises the link.

The server fetches a target only when it is on the same site as the page. The `www.` host and the apex domain count as the same site. The server checks the URL again after redirects, so a page under audit cannot make the server request another host.

## `check_ai_crawlers`

**Input:** `{ "url": "https://www.example.com" }`

`check_ai_crawlers` reads `robots.txt` for the path of the URL and sends the [firewall probe](#firewall-probe) to the page. The output fields are:

| Field | Content |
|---|---|
| `robotsUrl`, `robotsTxt`, `path` | `robotsTxt` is `found`, `none` (404, 410, another 4xx, or a soft 404), `refused` (401, 403, 418) or `unreachable` (5xx, 429, a network error). A soft 404 is an HTML page with HTTP 200. See [Refused robots.txt](#refused-robotstxt). |
| `robotsStatus` | The HTTP status of `robots.txt` for the user agent of the tool, or `null` after a network error. |
| `robotsFetchedAs` | `browser` when the server refused `robots.txt` to the tool, and a second request with a browser user agent got the file. The field is there only in that case. |
| `crawlers` | Each bot, with `token`, `vendor`, `purpose`, `respectsRobots`, `allowed`, `weight` and an optional `note`. `respectsRobots` is `true` only when the vendor says that the bot obeys `robots.txt`. `weight` is the [answer weight](#answer-crawler-weights), and 0 for a bot that `crawlers.answer` does not include. |
| `blocked` | The tokens that `robots.txt` blocks, for each purpose (`search`, `answer`, `user`, `training`). |
| `sitemaps`, `sitemapCount` | The `Sitemap:` URLs (a maximum of 10) and their full count. |
| `robotsRulesDropped` | The number of `robots.txt` rules that the tool ignored because of its [limits](#robotstxt-rules). The field is there only when the number is more than 0. |
| `contentSignals` | The `Content-Signal` lines (see [Content signals](#content-signals)), or `null`. |
| `firewall` | The result of the firewall probe. `edge` is the CDN or the bot protection service in front of the site, or `null`. With `firewallControls: true`, it also has `controls` and an `assessment` for each bot (see [Control requests](#control-requests)). |
| `note` | Why the score does not include user-initiated fetchers. When the server refused `robots.txt`, or the tool ignored rules, the note first says so. When the path and query have more than 2,048 characters, the note also says that the access results can be incorrect (see [robots.txt rules](#robotstxt-rules)). |

```json
{
  "robotsUrl": "https://www.example.com/robots.txt",
  "robotsTxt": "found",
  "robotsStatus": 200,
  "path": "/",
  "crawlers": [
    { "token": "Googlebot", "vendor": "Google", "purpose": "search", "respectsRobots": true, "allowed": true, "weight": 3 },
    { "token": "Bingbot", "vendor": "Microsoft", "purpose": "search", "respectsRobots": true, "note": "The Bing index supplies Microsoft Copilot and other answer engines.", "allowed": true, "weight": 2 },
    { "token": "OAI-SearchBot", "vendor": "OpenAI", "purpose": "answer", "respectsRobots": true, "allowed": true, "weight": 3 },
    { "token": "Claude-SearchBot", "vendor": "Anthropic", "purpose": "answer", "respectsRobots": true, "allowed": true, "weight": 2 },
    "… 22 crawlers in total …"
  ],
  "blocked": { "search": [], "answer": [], "user": [], "training": [] },
  "sitemaps": ["https://www.example.com/sitemap/sitemap-index.xml"],
  "sitemapCount": 1,
  "contentSignals": null,
  "firewall": {
    "url": "https://www.example.com",
    "baseline": { "status": 200 },
    "edge": "vercel",
    "bots": [
      {
        "token": "OAI-SearchBot",
        "userAgent": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot",
        "status": 200,
        "outcome": "ok",
        "reason": "HTTP 200."
      },
      "… Claude-SearchBot and PerplexityBot: also ok …"
    ],
    "note": "This test changes only the user agent. Real crawlers often get verification by IP address, so a real crawler can get a different result in both directions."
  },
  "note": "The report shows user-initiated fetchers (purpose `user`), but the score does not include them. They fetch a page only when a user asks for it. OpenAI says that robots.txt rules may not apply to ChatGPT-User. Perplexity says that Perplexity-User generally ignores robots.txt, and Meta says that Meta-ExternalFetcher can bypass it. Amazon says that Amzn-User may not obey all robots.txt rules. Anthropic says that Claude-User obeys robots.txt. Mistral does not say clearly how MistralAI-User uses robots.txt.",
  "findings": []
}
```

The tool puts crawlers into groups by **what you lose if you block them**:

| Purpose | Tokens | Scored? |
|---|---|---|
| `search` | Googlebot, Bingbot | **yes**, `crawlers.search` (an [access gate](#access-gates)). They also have a weight in `crawlers.answer`, because Google AI Overviews, AI Mode and Microsoft Copilot use their indexes. |
| `answer` | OAI-SearchBot, Claude-SearchBot, PerplexityBot, DuckAssistBot, Meta-WebIndexer, Amzn-SearchBot, Applebot | **yes**, `crawlers.answer` (an [access gate](#access-gates), weighted) |
| `user` | ChatGPT-User, Claude-User, Perplexity-User, MistralAI-User, Meta-ExternalFetcher, Amzn-User | **no**. These fetchers get a page only when a person asks for it in a chat. The vendors do not agree about `robots.txt` (see below). |
| `training` | GPTBot, ClaudeBot, Google-Extended, Applebot-Extended, CCBot, meta-externalagent, Amazonbot | **no**. If you block training crawlers, you stay in AI answers. This is a legitimate business choice. |

The `user` fetchers stay out of the score, because the vendors give different rules for them:

- OpenAI says that `robots.txt` rules may not apply to ChatGPT-User.
- Perplexity says that Perplexity-User generally ignores `robots.txt`.
- Meta says that Meta-ExternalFetcher can bypass `robots.txt`.
- Amazon says that Amzn-User may not obey all `robots.txt` rules.
- Anthropic says that Claude-User obeys `robots.txt`, so its `respectsRobots` is `true`.
- Mistral does not say clearly how MistralAI-User uses `robots.txt`.

Meta tells site owners to use `robots.txt` for Meta-WebIndexer and meta-externalagent, but it does not say clearly that these crawlers obey it. For this reason, their `respectsRobots` is `false`. Amazon says that it does not use Amzn-SearchBot to train AI models. Amazon says that it can use the data of Amazonbot to train AI models.

### Answer crawler weights

The credit of `crawlers.answer` is the weighted share of the answer crawlers that `robots.txt` permits:

```
crawlers.answer = Σ(weight of the permitted answer crawlers) / Σ(weight of all answer crawlers)
```

| Crawler | Weight | Answer surface |
|---|---|---|
| Googlebot | 3 | Google AI Overviews and AI Mode |
| OAI-SearchBot | 3 | ChatGPT search |
| Bingbot | 2 | Microsoft Copilot. The Bing index also supplies other answer engines. |
| PerplexityBot | 2 | Perplexity |
| Claude-SearchBot | 2 | Claude search |
| Applebot | 2 | Siri, Spotlight and Apple Intelligence |
| Meta-WebIndexer | 1 | Meta AI |
| DuckAssistBot | 1 | DuckDuckGo DuckAssist |
| Amzn-SearchBot | 1 | Alexa and Amazon search |

The weights are a judgement of the approximate reach of each answer surface in 2026, not measured data. The total weight is 17, so a block on OAI-SearchBot alone gives a credit of 14/17 = 0.82. The `crawlers.answer` message names the blocked crawlers, their weight and the answer surfaces that the site loses. A block can be a licensing decision of the publisher. The fix then tells you to keep the block, because the score shows only the reach that the block costs.

A block on Googlebot or Bingbot also fails `crawlers.search`. The two gates do not add up: the worst gate sets the access credit.

### robots.txt rules

The tool matches rules as RFC 9309 specifies:

- A specific user-agent group overrides `*`.
- When `robots.txt` has no Applebot group, Applebot uses the Googlebot group, as Apple documents. Only after that does it use `*`.
- The longest rule that matches wins. If two rules tie, `Allow` wins.
- The matcher supports the `*` and `$` wildcards. It does not use regexes and does not backtrack. The parser splits each pattern at each `*` one time, when it reads the rule. The matcher finds the pieces in order, so the time is linear.
- The matcher reads a maximum of 2,048 characters of the path and the query. The sitemaps protocol limits a URL to less than 2,048 characters, so a real crawl path is shorter. For a longer path, the matcher uses the first 2,048 characters as the full path. The `note` then says that the access results can be incorrect. With this limit, 5,000 hostile rules take less than 50 ms for one path.
- The tool normalizes percent-encoding before it compares paths, so `/Ħ`, `/%c4%a6` and `/%C4%A6` match each other.
- A line ends with CR, LF or CR LF. Other line separators, for example U+2028, are ordinary characters.
- Lines such as `Crawl-delay`, `Sitemap` and `Content-Signal` do not split a user-agent group.
- The parser reads the file in one linear pass.
- If a file is larger than 500 KiB, the tool cuts it and parses the first part. It does not reject the file.
- The parser keeps a maximum of 5,000 `Allow` and `Disallow` rules, each with a maximum of 1,024 characters. It ignores the other rules. `robotsRulesDropped` and the `note` then give the number of ignored rules, because the access results can be incorrect for them.
- A 4xx `robots.txt`, for example 404 or 410, means that crawlers can fetch all paths. HTTP 401, 403 and 418 are different (see [Refused robots.txt](#refused-robotstxt)).
- A 5xx, 429 or unreachable `robots.txt` is a high-impact finding, because crawlers then assume that they cannot fetch any path.

### Refused robots.txt

Bot protection often sends HTTP 401, 403 or 418 to an unknown client. RFC 9309 treats a 4xx `robots.txt` as unavailable, so crawlers can fetch all paths. But these statuses go to this tool, not to the real crawlers, so they do not tell the rules for real crawlers. For this reason, the tool does these steps:

1. It requests `robots.txt` one more time with the user agent of a desktop Chrome browser.
2. If the second request gets HTTP 200 with `text/plain` (or no content type and a body that is not HTML), the tool parses that file. `robotsTxt` is then `found`, `robotsFetchedAs` is `browser`, and the `note` says that real crawlers can get different rules. A bot challenge page is HTML, so it does not count.
3. If not, `robotsTxt` is `refused`, and these rules apply:
   - `crawlers.search` and `crawlers.answer` get a credit of 0.75. Their message says that the rules for real crawlers are unknown. The access is unknown, not blocked, so the credit is partial.
   - `crawlers.robots_reachable`, `crawlers.sitemap` and `crawlers.content_signal` are not in the report.
   - In the crawler list, `allowed` is `null` (unknown) for each crawler, and the `blocked` lists are empty. The `note` says that the real rules can block some crawlers.
   - The fix tells you to make sure that `robots.txt` returns HTTP 200 to Googlebot, Bingbot and the AI answer crawlers. Test it with the robots.txt report in Google Search Console.

`robotsStatus` always gives the status of the first request. HTTP 429 is not a refusal: RFC 9309 and Google treat it as unreachable, the same as 5xx. `geo_score` uses the same `robots.txt` request as `check_ai_crawlers`.

### Content signals

The tool reads `Content-Signal` lines (for example `Content-Signal: search=yes, ai-train=no`). A line in a user-agent group applies to that group. A line before the first `User-agent` line applies to all agents. The report shows the values in `contentSignals`.

Only `ai-input=no` changes the score. A line can set `ai-input=no` for all agents, for the `*` group or for a crawler with an [answer weight](#answer-crawler-weights), Googlebot and Bingbot included. The report then adds `crawlers.content_signal` with a credit of 0.5. The site asks AI systems not to use its content in answers, but no answer engine has said that it obeys `Content-Signal`. For this reason, the credit is 0.5 and not 0. This check is an access gate, so the GEO sub-score becomes half or less of the content score.

The value `ai-train=no` is a valid business choice and adds no check. The tool reads the lines only when `robots.txt` is `found`.

### Firewall probe

A firewall or CDN can block AI crawlers before `robots.txt` matters. The probe requests the page once with the normal user agent of the server. At the same time, it requests the page with the documented user agents of OAI-SearchBot, Claude-SearchBot and PerplexityBot. It reads only the first 64 KB of each response.

The probe does not send a Googlebot user agent. A firewall correctly blocks a Googlebot user agent that does not come from a Google IP address, so that block is not a problem.

| Outcome | When |
|---|---|
| `blocked` | The bot gets HTTP 401, 402 or 403, or a `cf-mitigated: challenge` header. HTTP 402 is the response of Cloudflare Pay Per Crawl. A challenge text ("just a moment", "attention required", "captcha") also counts, when the normal response does not contain it. |
| `ok` | The bot gets a 2xx response that is not a challenge page. |
| `unknown` | The request failed, the normal response is not a 2xx page, or the normal response is also a challenge page. HTTP 429 and an HTTP 503 without a challenge page are also `unknown`. The probe sends its requests at the same time, so a rate limit or a busy server is no proof of a bot block. |

`crawlers.firewall` gives credit for each probed bot that the site does not block. The score does not include this check (see [Unscored checks](#unscored-checks)). `geo_score` lists the blocked tokens in `page.firewallBlocked`.

**Caution:** The probe changes only the user agent. Many sites verify real crawlers by their IP address, so a real crawler can get a different result in both directions.

### Control requests

The control requests are optional. To use them, set `firewallControls: true` on `geo_score` or `check_ai_crawlers`. You can also give `--firewall-controls` to the `check` command, but not with `--crawl`. The probe then sends two more requests:

- `browser`: a normal browser user agent.
- `unknownBot`: a bot name that no site knows (`AuditControlBot`).

The probe also reads the response headers to find the CDN or bot protection service in front of the site (`edge`). It knows Cloudflare, Vercel, Akamai, Fastly, Amazon CloudFront, DataDome, Imperva, Sucuri, Netlify and Azure Front Door.

Some sites block the user agent of the tool, but give the page to the browser request. Then the probe compares each crawler with the browser response. The report then has `baselineFrom: "browser"`.

Each probed crawler gets an `assessment`:

| Assessment | When |
|---|---|
| `likely-blocked` | Only the crawler name gets a block. The made-up bot name gets the page, and the tool found no known bot protection service. A rule against the crawler name usually also blocks the real crawler. |
| `possibly-blocked` | Only the crawler name gets a block, and a bot protection service is in front of the site. The service can block the copied user agent and let the real crawler through, because it checks the IP address. |
| `likely-false-alarm` | The made-up bot name also gets a block. The site blocks all clients that call themselves bots. This protection usually lets real crawlers through after it checks their IP address. |
| `likely-ok` | The crawler name gets the page. |
| `inconclusive` | The browser request is also blocked, or a request gave no conclusion. The site can block the network of the tool. |

When the server has a verified source (see [`verify_crawler_access`](#verify_crawler_access)), the control requests do not run. The `controlsSkipped` field tells why. The verified sources give better results than the control requests.

## `verify_crawler_access`

**Input:** `{ "url": "https://example.com/", "days": 7, "pathPrefix": "/blog/" }`. Only `url` is necessary.

The firewall probe can only copy the user agent of a crawler. This tool uses data from the real crawlers. It uses the sources that the user configured on the server machine:

| Source | Environment variables | What the tool gets |
|---|---|---|
| Access log files | `EO_AUDIT_LOG_FILES`: files or directories, separated by commas | The requests in the logs. Formats: nginx and Apache (combined, common, virtual host), Caddy JSON, IIS and CloudFront (W3C). Also Cloudflare Logpush, Vercel log drains and other JSON lines. It also reads `.gz` files. |
| Cloudflare | `EO_AUDIT_CLOUDFLARE_API_TOKEN` (Analytics Read), optional `EO_AUDIT_CLOUDFLARE_ZONE_ID` | The crawler requests from the GraphQL Analytics API (`httpRequestsAdaptiveGroups`), a maximum of 31 days. |
| Anthropic web fetch | `EO_AUDIT_ANTHROPIC_API_KEY`, optional `EO_AUDIT_ANTHROPIC_MODEL` (default `claude-opus-5-5`) | One fetch of the page from Anthropic's network, with the web fetch tool of the Claude API. |
| Google URL Inspection | `EO_AUDIT_GOOGLE_CREDENTIALS` (a service account key file), `EO_AUDIT_GSC_PROPERTY` | The result of the last Googlebot crawl from Search Console. This is not a live test. |

The `verify` command adds two sources: `--log-file <path>` and `--stdin`. With `--stdin`, you can send the logs of any host to the command. For example: `vercel logs --json | eo-audit-mcp verify https://example.com --stdin`.

The tool does not use `ANTHROPIC_API_KEY`. A vendor fetch costs money, so the user must give a key for this server. The fetch allows one request to the host of the page only. It limits the page content to 1,500 tokens. The server keeps each result for 10 minutes, so a repeated call does not cost money again. One server process does a maximum of 50 Anthropic fetches.

#### Verification by IP address

For each request with the user agent of a crawler, the tool examines the IP address:

- The IP lists of the vendors: OpenAI (GPTBot, OAI-SearchBot, ChatGPT-User), Anthropic (one list for all its crawlers), Perplexity, Google, Bing, Apple and DuckDuckGo. The tool gets each list at most one time a day.
- Reverse DNS with a forward check, for Googlebot (`googlebot.com`, `google.com`), Bingbot (`search.msn.com`) and Applebot (`applebot.apple.com`).

The result of each request is `verified`, `spoofed` (another network used the user agent) or `unverified`. Amazon and Meta publish no method, so their requests are always `unverified`.

#### Verdicts

| Verdict | When |
|---|---|
| `ok` | The verified crawler got the pages. |
| `blocked` | 50% or more of the verified requests got 401, 402 or 403. |
| `partly-blocked` | Some verified requests got 401, 402 or 403: 5% or more, or 3 or more requests. |
| `server-errors` | 20% or more of the verified requests got 5xx or 429. |
| `only-spoofed` | All requests with the user agent came from other networks. The real crawler did not come. |
| `unverified` | The tool could not verify the requests. The statuses then include all requests with the user agent. |
| `not-seen` | No request with the user agent in the time window. |

The `summary` lists the blocks of verified crawlers first. The `verify` command exits with 1 when a verified crawler is blocked, or when a vendor fetch found a block.

#### Privacy and trust

- The server reads the configuration one time at start, from its environment. Only the stdio transport and the `verify` command read it. The HTTP transport does not, because a remote client must not read the logs of the operator.
- Log files stay on the machine. The server sends requests only to the configured services, with the credentials of the user. It also gets the public IP lists of the vendors.
- The report contains counts, status groups, times and site paths only. The tool removes the query from each path, because a query can contain a token or an e-mail address. It contains no IP addresses, no user agent strings and no configuration values. The tool removes the secrets from all error text of a service.
- When no source is configured, the tool returns the setup steps in `setup`.

### Core Web Vitals

The `perf.cwv` check uses field data from the Chrome UX Report (CrUX) API. Field data comes from real Chrome users over the last 28 days. The check uses the 75th percentile (p75) of each metric.

The check is opt-in. Set `EO_AUDIT_CRUX_API_KEY` in the `env` block of the server in the MCP client configuration. The server does not read other Google keys. When the variable is absent, the server does not send requests to the CrUX API. No report, error message or log line contains the key.

To get a key:

1. Open the Google Cloud console and select or create a project.
2. Enable the "Chrome UX Report API" in APIs & Services > Library.
3. Create an API key in APIs & Services > Credentials. Restrict the key to the Chrome UX Report API.

The API is free. The limit is 150 queries per minute for each Google Cloud project.

**Page or origin.** The server queries the page URL first. CrUX has data only for pages with sufficient Chrome traffic. When the page has no data (HTTP 404 from the API), the server queries the origin. The origin data is for all the pages of the site, and the report says so. When the origin also has no data, the check has no result.

**Thresholds.** The server rates each p75 value with the Google thresholds. A value equal to the "good" limit is good. A value above the "poor" limit is poor.

| Metric | Good | Poor |
|---|---|---|
| Largest Contentful Paint (LCP) | 2500 ms or less | more than 4000 ms |
| Interaction to Next Paint (INP) | 200 ms or less | more than 500 ms |
| Cumulative Layout Shift (CLS) | 0.1 or less | more than 0.25 |
| First Contentful Paint (FCP) | 1800 ms or less | more than 3000 ms |
| Time to First Byte (TTFB) | 800 ms or less | more than 1800 ms |

**Check score.** Only LCP, INP and CLS give the score. FCP and TTFB are in the report for diagnosis. A metric without data has no effect.

- 1: LCP, INP and CLS are good.
- 0.5: the worst of the three needs improvement.
- 0: one of the three is poor.

The fix text gives pointers for each metric that is not good.

**Why the check is not scored.** Google uses Core Web Vitals as a ranking signal for search. There is no evidence that AI answer engines use them to select the pages that they cite. Thus the check is in the report, but it does not change the GEO score or the SEO score.

## `check_web_vitals`

Gets the Core Web Vitals field data of a page from the Chrome UX Report API. The tool queries the phone data and the desktop data in parallel. For each form factor, it uses the page data or, when the page has no data, the origin data. The `perf.cwv` check uses the phone data, because Google indexes the mobile version of a page. When there is no phone data, the check uses the desktop data.

The tool needs `EO_AUDIT_CRUX_API_KEY`. See [Core Web Vitals](#core-web-vitals).

Input:

```json
{ "url": "https://example.com/blog/post" }
```

Output fields:

| Field | Description |
|---|---|
| `url` | The normalized URL. |
| `configured` | `false` when the key is not set. The report then has only `setup`. |
| `setup` | The steps to get a key and set the variable. Only when `configured` is `false`. |
| `phone`, `desktop` | The CrUX result for each form factor. See below. |
| `check` | The `perf.cwv` check, or `null` when there is no field data. |
| `note` | How to read the data. |

A CrUX result with data has `ok: true` and these fields:

- `level`: `url` (data for the page) or `origin` (data for the whole site).
- `target`: the URL or the origin of the record.
- `formFactor`: `PHONE` or `DESKTOP`.
- `collectionPeriod`: `{ first, last }` as `YYYY-MM-DD`, or `null`.
- `metrics`: `lcp`, `inp`, `cls`, `fcp` and `ttfb`. Each one is `{ p75, rating }` or absent. The `rating` is `good`, `needs-improvement` or `poor`. LCP, INP, FCP and TTFB are in ms.
- `note`: present when the server used the origin data because the page had no data.

A CrUX result without data has `ok: false`, a `reason` and a `message`:

| `reason` | Cause |
|---|---|
| `NO_DATA` | CrUX has not enough data for the page and for the origin. |
| `AUTH` | The API did not accept the key, or the Chrome UX Report API is not enabled in the project. |
| `QUOTA` | The project used all of its quota (HTTP 429). |
| `HTTP` | The API sent a different error status or a response that is not valid. |
| `NETWORK` | The request failed, the caller cancelled it, or the API did not respond in 10 seconds. |

## `eo_audit`

The EO audit of one site, with two parts:

1. **SEO.** A classic technical SEO crawl, close to a desktop SEO spider. The tool follows the internal links from the start URL, fetches each page, and then applies 67 issue rules to the records.
2. **GEO.** The `geo_score` checks on a sample of the crawled pages (see [GEO part](#geo-part)).

The crawl does not use a browser, so it does not run JavaScript. It does not check spelling or readability. It does not use data from Google Search Console or any other search engine API. The tool is read-only: it only sends GET requests.

The crawl has its own health score and its own issues. The crawl health does not change the GEO scores, and the GEO scores do not change the crawl health.

**Input:** `{ "url": "https://example.com/", "maxPages": 1000, "includeExternal": false, "seoOnly": false, "geoPages": 20 }`. Only `url` is necessary.

| Field | Type | Description |
|---|---|---|
| `url` | string | The start URL of the crawl. Without a scheme, the server uses `https://` (`http://` for `localhost`). |
| `maxPages` | integer, 1 or more | The maximum number of internal URLs to crawl, the start URL included. The default is 50000. This value is a default, not a maximum. A value above 1000 needs `confirmLargeCrawl`. |
| `confirmLargeCrawl` | boolean | The default is `false`. A page limit above 1000 needs `true`. Set it only after the user confirms the page limit. |
| `deny` | string array | Up to 100 URL patterns (200 characters each) that the crawl never fetches. See [URL patterns](CI.md#url-patterns). |
| `priority` | string array | Up to 100 URL patterns that the crawl fetches before the other URLs. |
| `includeExternal` | boolean | The default is `false`. With `true`, the crawl sends one request to each external link, to find broken external links. It does not follow the links of external pages. |
| `seoOnly` | boolean | The default is `false`. With `true`, the tool does the crawl only, without the GEO part. |
| `geoPages` | integer, 1 or more | The number of crawled pages for the GEO part, the start page included. The default is 20. The HTTP server uses a maximum of 10. |
| `htmlReport` | boolean | The default is `false`. With `true`, the tool also makes an [EO audit report](#eo-audit-report). |

### Confirmation of a large crawl

The default page limit is 50000. Only a `maxPages` value that you give needs a confirmation, so a call without `maxPages` crawls immediately. A call with a page limit above 1000 and without `confirmLargeCrawl: true` does not crawl. The tool sends no request and gives a normal result (not an error):

- `seo`, `geo` and `geoError` are `null`.
- `needsConfirmation` has `maxPages`, `threshold` (1000) and `message`.
- The text tells the agent to ask the user to confirm the page limit, and then to call the tool again with `confirmLargeCrawl: true`.

Give a `maxPages` of 1000 or less, or no `maxPages`, to crawl without a confirmation.

### Limits

| Limit | Value |
|---|---|
| Pages, local (stdio) server | Default 50000. No maximum. Above 1000, the tool needs `confirmLargeCrawl: true`. |
| Pages, HTTP server | Maximum 25, because the HTTP server is a shared server. For a larger `maxPages`, the server uses 25. Thus a call on the HTTP server never needs a confirmation. |
| Time | 120 s for the crawl. At the limit, the crawl stops and `stoppedReason` is `deadline`. The GEO part has a separate limit of 60 s. |
| Concurrent requests | 4 |
| Redirect hops for one URL | 10 |
| HTML read for one page | 5 MB |
| Links read for one page | 500. The record keeps the counts (`linkStats`), not the link list. |
| Sitemap files read | 15 |
| Sitemap URLs kept | 50,000 |
| URLs for each issue in the tool result | 20 |
| GEO fixes in the tool result | 10 |

The tool result has a maximum of 20 URLs for each issue, because the context window of an agent has a limited budget. The `count` field always has the full number. The command `eo-audit-mcp crawl` has higher limits and writes all data to files (see [Crawl command](CI.md#crawl-command)).

### Crawl behavior

- **Start.** The crawl starts at the start URL. `www` and the apex domain are one site. If the start URL redirects to another host of the same site, that host becomes the site host.
- **Order.** The crawl is breadth-first. `depth` is the number of clicks from the start URL. The URLs of the `priority` list come before the other URLs. Inside each group, the order stays breadth-first. The sitemap URLs of the `priority` list go into the queue after the start page.
- **Deny list.** The crawl never fetches a URL of the `deny` list: not from a link, not from a sitemap and not as a redirect target. `skipped.denied` counts these URLs. When the deny list matches the start URL, the tool gives the error `DENIED_URL`.
- **What the crawl follows.** It follows the `<a href>` links of each internal HTML page with a status below 300. It also follows `rel=canonical`, hreflang and `rel=next` or `rel=prev` URLs. It follows links with `rel=nofollow`, and the `links.nofollow_internal` issue reports them.
- **Sitemaps.** The crawl reads the sitemaps from the `Sitemap:` lines of `robots.txt`, or `/sitemap.xml` when there is no such line. It reads one level of sitemap indexes. When the links give no more URLs, the crawl fetches the sitemap URLs that it did not find. A URL that only a sitemap lists has `source` `sitemap` and no inlinks.
- **robots.txt.** The crawl obeys the rules for Googlebot. It does not request a blocked URL. The record of that URL has `blockedByRobots: true`, and the URL uses one page of the limit. The `directive.blocked_by_robots` issue reports blocked URLs that pages link to. If the site has no `robots.txt`, or the request fails, all URLs are allowed.
- **Redirects.** The crawl follows each redirect (301, 302, 303, 307 and 308) one hop at a time. The record of the first URL has the status of the first hop, the `redirectChain` and the `finalUrl`. The target gets its own record from the same response. A loop, or more than 10 hops, is an error in the record. For internal URLs, each hop passes the rules of `robots.txt`.
- **Normalization.** The crawl removes the fragment and the [tracking parameters](#tracking-parameters) from each URL. It does not change the path or the trailing slash. Thus `/a` and `/a/` are two URLs, and the `url.trailing_slash_duplicate` issue reports a pair that both answer with status 200.
- **What the crawl skips.** The crawl does not queue a URL when:
  - it has more than 1,024 characters;
  - it is more than 20 clicks deep;
  - its path ends in a file extension that is not an HTML page, for example `.pdf` or `.jpg`;
  - it is external, and `includeExternal` is `false`.
- **Crawl traps.** The crawl allows a maximum of 20 different query strings for one path. It also allows a maximum of 3 repeats of one path segment (for example `/a/b/a/b/a/b`). It keeps a maximum of 10,000 to 100,000 discovered URLs, depending on `maxPages`. The `skipped` field counts the URLs that these rules removed.
- **Non-HTML responses.** The crawl does not read the body of a response that is not HTML. The record has the status, the content type and the headers only.
- **Indexability.** A URL is `indexable` when all of these are true:
  - `robots.txt` does not block it;
  - its status is 200;
  - it has no `noindex` or `none` directive in meta robots or `X-Robots-Tag`, for all crawlers, Googlebot or Bingbot (`max-image-preview: none` is not `none`);
  - its canonical link does not point to another URL.

  `indexabilityReason` gives the cause when it is not: `robots`, `non-200`, `noindex` or `canonicalised`.
- **Memory.** The crawl does not keep page bodies. A record has the facts of the page and a content fingerprint for the duplicate rules.
- **Network policy.** The network guard of the server applies to each request and each redirect hop (see [Private networks](SECURITY.md#private-networks)).

### GEO part

After the crawl, the tool chooses the pages for the GEO part from the crawl records. A page is a candidate when it is internal, indexable, HTML and has status 200. The first candidate in the crawl order (normally the start page) comes first. The other pages come from all sections of the site in turn, as in the page sample of [`geo_score_site`](#geo_score_site).

The tool then runs the site audit of `geo_score_site` on these pages, in what-if mode. It does not read the sitemap again. It requests each page again, with the same network policy. It gets `robots.txt` and `llms.txt` one time for each origin, and it sends the [firewall probe](#firewall-probe) for the start page only. Thus the GEO scores, fixes and report sections are the same as in a `geo_score_site` report of the same pages.

If no page is a candidate, or the GEO part fails, the result keeps the crawl and `geoError` gives the cause.

### Health score

`summary.health` is a number from 0 to 100. Each internal URL counts with the weight of its worst issue: error 3, warning 1, notice 0. The score is 100 minus the share of the maximum weight (3 for each URL). Issues about external URLs do not count. The score shows the share of URLs that have errors and warnings. It does not predict rankings.

### Output fields

| Field | Description |
|---|---|
| `startUrl`, `siteHost` | The start URL, and the host of the crawled site. |
| `seoOnly` | `true` when the caller asked for the crawl only. |
| `seo` | The SEO part. It has the fields of the next table. |
| `geo` | The GEO part, or `null` with `seoOnly` or when the GEO part did not run. It has the fields of the GEO table below. |
| `geoError` | The cause when `geo` is `null` without `seoOnly`. Otherwise `null`. |

The fields of `seo`:

| Field | Description |
|---|---|
| `startUrl`, `siteHost` | The start URL, and the host of the crawled site. |
| `pagesCrawled` | The URLs that got a request, internal and external. URLs that `robots.txt` blocks do not count. |
| `urlsDiscovered` | The unique URLs that the crawl found, also the ones that it did not crawl. |
| `truncated`, `stoppedReason` | `truncated` is `true` when the crawl stopped before it crawled all URLs that it found. `stoppedReason` is `maxPages`, `deadline` or `aborted`, or `null` when the crawl is complete. |
| `durationMs` | The duration of the crawl. |
| `summary.byStatus` | The number of URLs for each HTTP status. It also has `blocked` (`robots.txt`) and `error` (no response). |
| `summary.indexable`, `summary.nonIndexable` | The number of URLs that search engines can and cannot index. |
| `summary.avgResponseMs`, `summary.maxDepth` | The average response time, and the largest depth. |
| `summary.health` | The crawl health score, 0 to 100. |
| `issueCounts` | The number of issue types for each severity: `error`, `warning` and `notice`. |
| `issues` | The issues, errors first, then the highest count. Each issue has `id`, `area`, `severity`, `title`, `description`, `fix`, `count` and `urls` (a maximum of 20). |
| `sitemaps` | The sitemap files that the crawl read. |
| `robotsApplied` | `true` when the crawl obeyed `robots.txt` rules. |
| `skipped` | The URLs that the crawl did not queue, by reason: `urlTooLong`, `tooDeep`, `queryVariants`, `repeatedSegments`, `nonHtmlExtension`, `external`, `discoveryLimit` and `denied`. |

The fields of `geo`:

| Field | Description |
|---|---|
| `pagesAudited`, `pagesFailed` | The number of audited pages, and the pages without a score. |
| `averages` | The averages of the scored pages, as in [`geo_score_site`](#geo_score_site). `averages.geo` is the GEO site score. |
| `whatIf` | The projected averages with the patches pasted in: `overall`, `geo`, `seo` and `pages` (see [What-if mode](#what-if-mode)). |
| `topFixes` | The GEO fixes with the highest gain, a maximum of 10. Each fix has `id`, `title`, `scope` (`site`, `recurring` or `page`), `gain`, `pagesAffected` (when it applies), `message`, `fix` and `hasPatch`. |
| `pages` | One row for each audited page: `url`, `score`, `geo`, `seo`, `grade`, and `error` (an error code) when the page has no score. |
| `notes` | The notes of the site audit. |

The tool also returns a short Markdown summary. It has the crawl health, the GEO score, the crawl counts, the issues with some URLs and the top GEO fixes.

### Export files

The `crawl` command writes the full data. With `--csv <dir>`, it writes `urls.csv` (one row for each URL) and `issues.csv` (one row for each issue and URL) to the directory. With `--json <file>`, it writes the complete result as JSON. The field `geo` of the JSON has the full site audit of the GEO part. See [Crawl command](CI.md#crawl-command).

### EO audit report

The EO audit report is one HTML file, `<host>-eo-audit.html`. It has no external resources. Request it with `htmlReport: true` in the tool, or with `--html <dir>` in the `crawl` command. In the tool, the result has a resource link, like the report of [`geo_score`](#html-report). It has these sections:

- **Overview**: the crawl health and the GEO site score, the key numbers, the top SEO issues and the top GEO fixes. Each item links to its place in the report.
- **SEO**: the issue tree by area with the counts, and a sortable table of URLs with filters.
- **GEO**: the sections of the [HTML report](#html-report) of a site. These are the scores, the what-if card, the fix plan with the patches, the sharing previews, the pages, the site health and the crawlers.
- **About**: how the two parts work, and the notes of the audit.

Without the GEO part, the report has no GEO section, and its title ends with "EO audit — SEO only".

### Issue catalogue

Each issue has a stable id. The area is the prefix of the id, except `structured data` (`schema.*`). Rules that read page content apply to the **indexable pages**: internal HTML pages with status 200 that search engines can index. Other rules apply to the **pages** (all internal HTML pages with status 200) or to all internal URLs. The `url.*` rules do not apply to a URL that redirects or that `robots.txt` blocks.

When no URL matches, the issue is not in the result. The crawl does not make a `canonical.mismatch_og_url` issue, because the crawl record does not keep `og:url`.

| Id | Area | Severity | Triggers when |
|---|---|---|---|
| `response.4xx` | response | error | An internal URL answers with a status from 400 to 499. |
| `response.5xx` | response | error | An internal URL answers with a status of 500 or more. |
| `response.timeout_or_error` | response | error | An internal URL gives no response: a timeout, a network error or a blocked connection. |
| `response.redirect_internal` | response | warning | An internal URL redirects (3xx), so internal links point to a redirect. The start URL does not count. A URL that only a sitemap gives does not count (see `sitemap.redirect`). |
| `response.redirect_chain` | response | warning | An internal URL passes more than one redirect before the final URL. |
| `response.redirect_loop` | response | error | The redirects of an internal URL go in a circle, or exceed 10 hops. |
| `response.external_broken` | response | warning | Only with `includeExternal`: an external URL answers with 400 or more, or does not answer. |
| `response.slow` | response | notice | An internal URL needs more than 1,000 ms to answer. |
| `response.large_html` | response | notice | The HTML of an internal page is larger than 1 MB. |
| `url.uppercase` | url | notice | The path of an internal URL has upper case letters. |
| `url.underscores` | url | notice | The path of an internal URL has an underscore. |
| `url.parameters` | url | notice | An internal URL has a query string. |
| `url.too_long` | url | notice | An internal URL has more than 115 characters. |
| `url.non_ascii` | url | notice | An internal URL has characters outside the ASCII set, after decoding. |
| `url.multiple_slashes` | url | notice | The path of an internal URL has two or more slashes in a row. |
| `url.trailing_slash_duplicate` | url | warning | A URL and the same URL with a trailing slash both answer with status 200. The root path does not count. |
| `title.missing` | titles | error | An indexable page has no `<title>`, or an empty one. |
| `title.duplicate` | titles | warning | An indexable page has the same title as another indexable page (not case-sensitive). |
| `title.too_long` | titles | warning | The title is wider than 580 pixels. |
| `title.too_short` | titles | notice | The title has fewer than 30 characters. |
| `title.multiple` | titles | warning | The page has more than one `<title>` element. |
| `title.same_as_h1` | titles | notice | The title is the same as the first H1. |
| `title.repeated_segment` | titles | warning | The title repeats a segment, for example the brand name (the rule of `meta.title.repeat`). |
| `description.missing` | descriptions | warning | An indexable page has no meta description. |
| `description.duplicate` | descriptions | warning | An indexable page has the same description as another indexable page. |
| `description.too_long` | descriptions | notice | The description has more than 160 characters. |
| `description.too_short` | descriptions | notice | The description has fewer than 70 characters. |
| `description.multiple` | descriptions | warning | The page has more than one meta description. |
| `h1.missing` | headings | warning | An indexable page has no H1. |
| `h1.multiple` | headings | notice | An indexable page has more than one H1. |
| `h1.duplicate` | headings | warning | An indexable page has the same first H1 as another indexable page. |
| `h2.missing` | headings | notice | An indexable page has no H2. |
| `headings.non_sequential` | headings | notice | The heading levels skip a level, for example an H4 after an H2. |
| `content.low_word_count` | content | warning | An indexable page has fewer than 200 words. |
| `content.exact_duplicate` | content | error | Two indexable pages have the same main text (the same content hash). |
| `content.near_duplicate` | content | warning | Two indexable pages have almost the same main text: fingerprints (simhash) that differ by 3 bits or less. Pages with fewer than 50 words do not count. The search reads a maximum of 10,000 pages. |
| `canonical.missing` | canonicals | notice | An indexable page has no canonical link. |
| `canonical.to_non_200` | canonicals | error | The canonical link points to a crawled URL that does not answer with status 200. |
| `canonical.to_redirect` | canonicals | warning | The canonical link points to a URL that redirects. |
| `canonical.to_noindex` | canonicals | error | The canonical link points to a page with a `noindex` directive. |
| `canonical.chain` | canonicals | warning | The canonical link points to a page that has a different canonical link. |
| `directive.noindex` | directives | notice | An internal URL has a `noindex` directive (meta robots or `X-Robots-Tag`). |
| `directive.nofollow` | directives | notice | An internal URL has a `nofollow` directive. |
| `directive.blocked_by_robots` | directives | warning | `robots.txt` blocks an internal URL, and at least one crawled page links to it. |
| `directive.noindex_in_sitemap` | directives | error | A URL in a sitemap has a `noindex` directive. |
| `links.orphan` | links | warning | The crawl got a URL only from a sitemap, and no crawled page links to it. A sitemap URL that a link reaches through a redirect is not an orphan. |
| `links.not_in_sitemap` | links | notice | Only when the site has a sitemap: an indexable page is not in it. |
| `links.deep` | links | notice | A page is more than 3 clicks from the start URL. |
| `links.nofollow_internal` | links | notice | A page has an internal link with `rel=nofollow`. |
| `links.no_outlinks` | links | notice | An indexable page has no links. |
| `links.generic_anchor` | links | notice | A page has a link with a generic anchor text, such as "click here" or "read more". |
| `links.high_outlinks` | links | notice | A page has more than 300 links. |
| `images.missing_alt` | images | warning | A page has an image without an `alt` attribute. |
| `images.missing_dimensions` | images | notice | A page has an image without `width` and `height`. |
| `hreflang.invalid_code` | hreflang | warning | A page has a hreflang code that is not valid. |
| `hreflang.missing_return` | hreflang | warning | A page lists a crawled alternate page that has hreflang links but does not list the page back. |
| `hreflang.to_non_200` | hreflang | warning | A page lists a crawled alternate URL that redirects or does not answer with status 200. |
| `hreflang.missing_self` | hreflang | warning | A page has hreflang links, but none points to the page itself. |
| `security.http_pages` | security | error | A page loads over HTTP. |
| `security.mixed_content` | security | warning | An HTTPS page loads a resource over HTTP. |
| `security.no_hsts` | security | notice | An HTTPS page does not send `Strict-Transport-Security`. |
| `security.missing_headers` | security | notice | An HTTPS page misses `Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options` or `Referrer-Policy`. |
| `sitemap.non_200` | sitemap | error | A URL in a sitemap does not answer with status 200, and does not redirect. |
| `sitemap.non_indexable` | sitemap | warning | A URL in a sitemap answers with status 200, but search engines cannot index it. |
| `sitemap.redirect` | sitemap | warning | A URL in a sitemap redirects. |
| `pagination.broken_next_prev` | pagination | warning | The `rel=next` or `rel=prev` link points to a crawled URL that redirects or does not answer with status 200. |
| `schema.missing_on_indexable` | structured data | notice | An indexable page has no structured data (JSON-LD or microdata). |

## What-if mode

`geo_score` and `geo_score_site` take an optional `whatIf: true`. The `check` command takes `--what-if`. The HTML report always uses the what-if mode.

The what-if mode tells the score that the page gets with the patches of the report. The tool does not change the site. It pastes its own patches into a copy of the page and of the site files in memory. Then it scores the copy with the same checks:

- **Head tags and JSON-LD.** The tool adds them to the `<head>` of the copy. A `lang` patch changes the `<html>` tag. A JSON-LD patch that gives properties for markup that the page has already is not pasted: a person must merge it.
- **robots.txt.** The tool removes the groups that the patch tells to remove, and adds the new lines.
- **llms.txt.** The draft becomes the file of the copy.
- **Placeholders.** Each `TODO:` value gets a stand-in value of the correct form. Examples: a URL on the site, the date of the audit, the name of the site. A JSON-LD property without a stand-in value, for example `sameAs`, is removed. The estimate is correct only when you fill in real values.

The copy is never fetched. Thus the checks that need a request keep their current result: `og.image.valid` and `perf.cwv`. A fix without a patch stays open, for example sources and quotations in the text.

The `whatIf` object of `geo_score` has these fields:

| Field | Content |
|---|---|
| `score`, `grade`, `geo`, `seo` | The projected scores. |
| `applied` | The check ids of the patches that the tool pasted. |
| `skipped` | The patches that the tool could not paste, each with `id` and `reason`. |
| `placeholders` | The number of `TODO` values that got a stand-in value. You must fill these. |
| `stillOpen` | The fixes that stay open, each with `id` and `gain`, highest gain first. Most of them need a person. |
| `note` | Tells that the result is an estimate and that the site did not change. |

`geo_score_site` adds `whatIf` to each page row (`score`, `grade`, `geo`, `seo`) and a site object `whatIf` with `overall`, `geo`, `seo`, `grade`, `pages` and `note`. The site averages use the same rules as `averages`. The result line of `check --what-if` ends with `→ what-if 83 (B)`.

`npm run demo` shows the estimate first. Then it pastes the patches into a copy of a demo site and audits again, to compare the estimate with the real result.

## HTML report

`geo_score`, `geo_score_site` and `eo_audit` take an optional `htmlReport: true` (for `eo_audit`, see [EO audit report](#eo-audit-report)). The `check` command takes `--html <dir>`, and the GitHub Action takes `html-report: true`.

The report is one HTML file for people, not for agents. It has no external resources and works without a network. It has these sections:

- **Overview**: the score, the GEO and SEO sub-scores, the potential score and the access gates. A site report also shows the grade distribution.
- **Fix plan**: one card for each fix, highest gain first, with filters and a search. Each patch is collapsed, with Copy and Download buttons, and the `TODO` placeholders are highlighted. You can mark a fix as done. The browser keeps that state, and the report shows a projected score.
- **Pages** (site reports only): a table that you can sort and filter. Each row opens the failed checks of the page.
- **Crawlers**: robots.txt, the firewall probe and the verified log results for each answer crawler.
- **About**: how the score works, and the notes of the audit.

The report has a light and a dark theme and a print layout. You can use it with the keyboard: `/` focuses the search, `e` expands the patches and Escape closes a popup.

All text in the report comes from the audited site, so the report escapes all of it. A Content Security Policy permits only the scripts of the report itself, by their hash.

### The report in an MCP client

The tool does not put the HTML in its result, because that would fill the context window of the agent. The result has a `resource_link` to `eo-audit://report/<id>` with the type `text/html`. The client reads the resource when the user opens it. The server keeps a maximum of 20 reports in memory, each for 60 minutes. The id is random, so another client cannot guess it.

The store is in the memory of one server process. If you run the HTTP server as more than one process or instance, a link from one instance does not work on another. Then use the `check --html` command for reports.

## Prompts

The server also has four MCP prompts. A prompt is a guided workflow that a person selects in the prompt menu of the MCP client. The client sends `prompts/get` with the arguments of the prompt. The server returns one user message. The message tells the agent which tools to call, in which order, and which result fields to use.

The agent then does the work in the chat. The tools stay read-only: the agent, not the server, changes the files of the site.

An argument without "(optional)" is necessary. MCP sends prompt arguments as strings. For this reason, `competitors` is one string with a list, and `maxPages` is a string with an integer.

| Name | Title | Arguments | Validation |
|---|---|---|---|
| `audit-and-fix` | Audit and fix a page or site | `url`, `scope` (optional), `maxPages` (optional) | `url` is not empty after the server removes the spaces at the two ends. `scope` is `page` or `site`. The default is `page`. `maxPages` is a whole number of 1 or more. |
| `beat-competitor` | Compare with competitors | `url`, `competitors` | `url` as above. Commas and whitespace separate the URLs in `competitors`. After the server removes equal URLs, 1 to 3 URLs must stay. |
| `robots-ai-access` | AI crawler access (robots.txt) | `url` | `url` as above. |
| `llms-txt` | Draft llms.txt | `url` | `url` as above. |

The prompts do not examine the URL itself. The tool that the agent calls does that (see [Errors](#errors)). For example, a competitor URL that is the same page as `url` gives an `INVALID_URL` error from `geo_compare`.

### `audit-and-fix`

The agent audits a page or a site, and then repairs it with you, in the order of the score.

With `scope` `page` (the default), the message tells the agent to do these steps:

1. Call `geo_score` with `url`.
2. Explain the result in a maximum of 3 lines. Start with access, and then give the GEO, SEO and overall scores. Tell you when `geoConfidence` is `low`.
3. Process `fixes` in `rank` order, that is, in `gain` order. Use the [shared rules](#shared-rules) for each fix.
4. Call `geo_score` again with the same URL. Report the scores before and after.

With `scope` `site`, the message tells the agent to do these steps:

1. Call `geo_score_site` with `url`, and with `maxPages` when you give it.
2. Explain the result in a maximum of 3 lines: the crawler `siteFixes` first, then the averages and `lowConfidencePages`.
3. Process `siteFixes` first, then `recurringFixes`, highest first.
4. Call `geo_score` on the 3 pages with the lowest `score`, and process their `fixes` in `rank` order.
5. Call `geo_score_site` again. Report the averages before and after.

The prompt uses `maxPages` only with `scope` `site`. The server still examines a `maxPages` value with `scope` `page`. On the HTTP server, `geo_score_site` uses a maximum of 10 pages, also for a larger `maxPages`.

### `beat-competitor`

The agent compares your page with 1 to 3 competitor pages and proposes the 3 changes with the largest effect:

1. Call `geo_compare` with `url` and the list of `competitors`.
2. Show where a competitor is ahead: access, structured data, evidence, freshness and meta tags. Tell in one sentence why each gap is important for AI answers.
3. Select the 3 changes with the largest `gain` of the fixes of your page.
4. If the result has no patches, call `geo_score` on your page to get them.
5. Show the `patch` of each change, or tell the change in one or two sentences.
6. Tell you that the score is a heuristic, and that a higher score does not guarantee more citations.

### `robots-ai-access`

The agent examines which crawlers can get a page, and what each block costs:

1. Call `check_ai_crawlers` with `url`.
2. Explain the four groups of `crawlers` by `purpose`: `search`, `answer`, `user` and `training`.
3. Show the blocked tokens in `blocked` for each group, and the reach that each block costs. Tell you that a block of training crawlers does not remove the page from AI answers.
4. Show the `firewall` result and the `contentSignals` lines. A firewall or CDN block is not in `robots.txt`, so a change to `robots.txt` does not repair it.
5. Ask you if answer engines and search crawlers must get the page.
6. If you agree, call `geo_score` with `url`, and show the `robots.txt` patch of the `crawlers.answer` or `crawlers.search` fix.

### `llms-txt`

The agent makes a draft of `/llms.txt` for the site:

1. Tell you first that `llms.txt` is a proposal. Coding agents read it, but no AI answer engine has confirmed that it uses the file. The file does not change the score.
2. Call `check_llms_txt` with `url`. If the site has the file, show its summary, and stop unless you want a new version.
3. Call `geo_score_site` with `url`.
4. Show `patch.content` of the `llms.present` item in `siteFixes`. If that item has no `patch`, the server refused the request for the file. The agent then tells you and stops.
5. Ask you for each `TODO:` value, and for the pages to remove and to add.

### Shared rules

The messages contain these rules. Each rule is in the prompts that need it.

- **Facts only.** The agent replaces a `TODO:` value of a patch only with a fact that you confirm. It never invents a name, a date, a logo URL or a price. (`audit-and-fix`, `beat-competitor`, `llms-txt`)
- **Deliberate blocks.** A block of training crawlers for licensing, or `noindex`, can be a deliberate choice. The agent asks you before it changes one. `robots-ai-access` keeps a block of training crawlers unless you ask the agent to remove it. (`audit-and-fix`, `robots-ai-access`)
- **No copies.** The agent never copies text, data, claims or markup values from a competitor page. It uses a competitor only as an example of structure. (`beat-competitor`)
- **Scored fixes first.** The agent skips the items under "Reported, not scored" (`crawlers.firewall` and `llms.*`), unless you ask for them. (`audit-and-fix`)
- **Before and after.** At the end, the agent runs the audit again and reports the scores before and after. Changes that are not deployed do not show in the new result. (`audit-and-fix`)
- **Patch or repository.** When the agent has the repository of the site open, it applies the patch to the code. `audit-and-fix` and `robots-ai-access` first need your agreement. Without the repository, the agent gives you the patch or the file. (`audit-and-fix`, `robots-ai-access`, `llms-txt`)

### Errors of a prompt

A bad prompt argument does not give a tool error. The server rejects the `prompts/get` request with the JSON-RPC error `InvalidParams` (code -32602). The message names the prompt and the argument, for example:

```text
MCP error -32602: Invalid arguments for prompt beat-competitor: Give 1 to 3 competitor URLs, separated by commas. at competitors
```

The other messages are `Give the URL of a page, for example https://example.com/blog/post.` (an empty `url`) and `maxPages must be a whole number of 1 or more.`

## Errors

The tools return failures as MCP tool results with `isError: true`, so the agent can recover. For example, the agent can correct the URL, try again or go to the next task. The text block contains a JSON error with a stable code:

```json
{ "error": { "code": "INVALID_URL", "message": "Only http(s) URLs work. This URL uses ftp:", "input": "ftp://nope" } }
```

The MCP SDK rejects input that does not match the schema at all (no `url`, or a number instead of a string). The SDK does this before the input gets to the tool. This rejection is also an `isError` result, but its text is the SDK message `MCP error -32602: Input validation error…`.

| Code | When |
|---|---|
| `INVALID_URL` | Empty or unparsable URL, a scheme other than http(s), or a URL with embedded credentials. For `geo_compare`, also a wrong list of `competitors` (see [Input and validation](#input-and-validation)). |
| `TIMEOUT` | The page took longer than 10 s |
| `NETWORK_ERROR` | DNS failure, connection refused, TLS error, more than 5 redirects … (the cause is in `reason`) |
| `HTTP_ERROR` | The page returned 4xx/5xx (`status` included) |
| `NOT_HTML` | The page tools got a non-HTML content type, for example a PDF or JSON (`contentType` included) |
| `TOO_LARGE` | The response is over 5 MB |
| `BLOCKED_ADDRESS` | The URL, or a redirect hop, has an IP address on a private network, and the [policy](SECURITY.md#private-networks) blocks it. A blocked DNS *name* gives `NETWORK_ERROR`, the same as a name that does not resolve, so the error does not show which internal names exist. |
| `ABORTED` | The caller stopped the request, for example at the time limit of [`geo_score_site`](#geo_score_site) or after a cancellation by the MCP client. A timeout of one request stays `TIMEOUT`. |
| `DENIED_URL` | The `deny` list of [`eo_audit`](#eo_audit) or [`geo_score_site`](#geo_score_site) matches the start URL. The tool sends no request. |
| `INVALID_PATTERN` | A pattern of `deny` or `priority` is not valid. Examples: an incorrect regular expression, a nested quantifier such as `(a+)+`, or too many unbounded quantifiers (see [URL patterns](CI.md#url-patterns)). |
| `INTERNAL_ERROR` | An unexpected error in the server |

The side files (`robots.txt`, `llms.txt`) and the firewall probe never make the whole audit fail. If a side file is missing or unreachable, the tool reports this as a finding. For `HTTP_ERROR`, `NOT_HTML` and `TOO_LARGE` on the page itself, `geo_score` returns a [partial report](#partial-report), not an error. `INTERSTITIAL` and `INTERNAL_SEARCH` are not error codes. They occur only in the `pageError` of a partial report.
