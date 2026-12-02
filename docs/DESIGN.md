# Design notes

[← README](../README.md) · Why the server works the way it does, what it does not do, and where the code is.

The main user of this server is an **agent**, not a person. These design choices follow from that:

- **Prioritized and actionable.** Every finding has an `impact`, an observed `message` and a concrete `fix`. The server sorts the results, so the agent can work from the top down. `geo_score` adds a `gain` and a `rank` to each fix. `gain` is the number of points that the overall score would recover, and the fixes are in `gain` order. The list then agrees with the score. The worst access gate sets the access credit. For this reason, the `gain` of an access gate is the points that it adds after the repair of the gates with a lower credit. Gates with the same credit must pass together, and `together` names them. The `gain` of `content.rendering` also includes `content.depth`, because client rendering is the cause of the thin HTML. For equal `gain`, the access gates come first.
- **Patches with facts only.** A fix can have a `patch`: the text that repairs the check (see [Patches](TOOLS.md#patches)). The patch builders in `src/patches/` use only values that the tool found on the page or in the site files. An unknown value is a `TODO:` placeholder, and `placeholders` names it. A wrong value in the markup of a site does more harm than a missing value. A robots.txt patch copies the current rules of the crawler, so it opens only what the blanket block closed.
- **A command line for CI.** `eo-audit-mcp check <url>` runs `geo_score` (or `geo_score_site` with `--crawl`) and gives exit code 1 when a score is below a threshold (see [CI](CI.md)). The command uses the same code as the MCP tool, so the CI result and the agent result agree. `eo-audit-mcp crawl <url>` runs the EO audit of `eo_audit` and writes all data to files (see [Crawl command](CI.md#crawl-command)).
- **One check registry.** `src/checks.ts` gives each check id its category, its impact and its role in the score (`points`, `gate` or `none`). The checkers give only the id and the result. The `CheckId` type comes from the registry, so a check id that is not in the registry stops the type check. A test compares the registry with the check table in [TOOLS.md](TOOLS.md#checks).
- **Checks that fit the page.** The server classifies each page as `article`, `discussion`, `recipe`, `event`, `podcast`, `video`, `changelog`, `docs`, `product`, `index`, `home` or `other` (see [Page types](TOOLS.md#page-types)). The classifier reads JSON-LD and microdata, and it counts entities, not types. `PAGE_TYPE_CHECKS` in `src/page/page-type.ts` gives the content checks for each type:
  - The evidence checks apply to articles only.
  - The date check applies to articles, discussions, recipes and changelogs. It does not apply to podcasts: the date of an episode is the date it aired, and an old episode is not stale.
  - The byline check applies to articles and discussions.
  - An event page gets only `content.depth`, because the date of the event is not the date of the page.
  - A video page also gets only `content.depth`, with a target of 50 words. A short description of the video is enough.
  - A list of links and a legal page do not get `content.depth`.

  Thus a reference page, a product page or a list of links does not lose points for these checks. The structured-data recommendations also follow the page type, for example Event markup on an event page. When no evidence check ran, the `note` says why.
- **No penalty for a paywall.** On an article behind a paywall, the main content is the free part only. `content.depth` then gives full credit, and the checks of the full text do not apply (see [Paywalls](TOOLS.md#paywalls)).
- **No score for the wrong page.** Some servers send a bot challenge or a consent page with HTTP 200 in place of the page. The checks of such a page describe the wrong page, so `geo_score` gives a partial report with `pageError.code` `INTERSTITIAL`. An internal search page with `noindex` also gets a partial report (`INTERNAL_SEARCH`). Sites keep these pages out of the index on purpose, so a GEO score has no meaning for them.
- **Honest about the score.** The score is a weighted checklist, not a measurement of AI citations. Every `geo_score` result has a `note` that says so, and the Markdown report repeats it. The report leads with the GEO sub-score, because that part is the reason for the tool. More rules keep the score honest:
  - Access checks are gates, not points. Most sites pass them, so as points they would only make the score too high. The worst gate multiplies the GEO sub-score (see [Access gates](TOOLS.md#access-gates)).
  - The `llms.*` checks have no evidence of an effect on AI answers. The `crawlers.firewall` check can be wrong in both directions. The report shows these checks, but the score ignores them. The Markdown report puts them in a separate section, `Reported, not scored`.
  - `geoBasis` names the content checks behind the GEO sub-score. When all of them have a low impact (length and layout only), `geoConfidence` is `low`. The Markdown report then marks the GEO sub-score as low confidence in its first heading and in a note.
  - The Markdown report puts the fixes that recover less than 1 point in a separate section, `Also worth fixing (less than 1 point)`. Thus the numbered list contains only the fixes that change the score. One line in the section says why the points are below 1, so an agent does not ignore these fixes.
  - A `robots.txt` that the server refuses to the tool (HTTP 401, 403 or 418) does not prove a block. The crawler gates then get a partial credit of 0.75, not 0 and not 1 (see [Refused robots.txt](TOOLS.md#refused-robotstxt)).
  - Weak signs of client rendering (many scripts and few words) do not decrease the access credit. A short page from the server can show the same signs. Only strong signs fail `content.rendering`.
- **Compact output.** Agent context windows are a budget:
  - The individual tools return `findings` only, not every check that passed.
  - `geo_score` lists passed checks by id only.
  - `check_page` leaves out the meta description, because `check_meta_og` reports it.
  - The server minifies the JSON.
  - The server summarizes large `llms.txt` files: the first 20 sections plus `sectionCount`.
  - The heading outline drops the duplicate headings that responsive layouts render twice. The outline also has a maximum length.
- **Tool descriptions written for tool selection.** The server instructions tell the agent to start with `geo_score`, and the `geo_score` description says that it already runs every other check. Headless Claude Code runs (`claude -p` with only this server) tested this. A broad question led to one `geo_score` call. A narrow question led to `check_page` or `check_ai_crawlers` calls in parallel.
- **One fetch, many checks.** `geo_score` fetches and parses the page one time, and analyzes it one time. Every page check uses that analysis. For example, the structured-data checks get the page type from the page analysis. At the same time, it fetches `robots.txt` and both llms files and sends the firewall probe. The normal page response is also the baseline for the probe. If the page redirects to another origin, the server fetches the side files again from the final origin.
- **A site audit from the page audit.** `geo_score_site` runs the page audit of `geo_score` (`geoScorePage`) on each page. Thus a page gets the same checks and the same score model in the two tools. The site-level work occurs one time for each audit (see [`geo_score_site`](TOOLS.md#geo_score_site)):
  - The tool gets `robots.txt` and the llms files one time for each origin. Page discovery uses the `Sitemap:` lines of the same `robots.txt` response.
  - The tool sends the firewall probe for the start page only, because the probe sends 3 more requests for each page.
  - After each page audit, the tool keeps only a compact row and the failed page-level checks, not the full report. It keeps the site-level fixes of one page only. Thus the memory stays small for many pages.
  - The page selection and the order of `pages` are deterministic. The tool audits 2 pages at the same time, but `pages` keeps the order of the discovery.
  - A local (stdio) server has no page maximum, but a page limit above 1000 needs a confirmation. The HTTP server has a hard limit of 10 pages. Hard limits apply to the sitemap files (15). Other limits apply to the bytes of a sitemap (5 MB) and the sitemap URLs (50,000). The sitemap scan is linear, the same as the other parsers of untrusted text.
  - A time limit (45 s in the MCP tool) and a cancellation by the client stop the requests in progress with one abort signal. The result then contains the pages that the audit completed, so the agent gets a partial result, not a timeout.
  - The tool audits only pages on the host of the start page. Host comparisons ignore case and one trailing dot. Discovery skips the URLs that `robots.txt` disallows for Googlebot. A page that redirects to another host gets the error `OTHER_HOST`, because the site files of the start host do not apply to it.
- **A comparison from the page audit.** `geo_compare` runs the page audit of `geo_score` (`geoScorePage`) on your page and on 1 to 3 competitor pages (see [`geo_compare`](TOOLS.md#geo_compare)). Thus each page gets the same checks and the same score model as in `geo_score`. The tool then compares the results of the checks:
  - A gap is a fix of your page that passes on a competitor. It keeps the `gain` and the `patch` of the fix, so the gaps are in the same order as the score.
  - A lead is a check that passes on your page and fails on each competitor that has the check.
  - The comparison uses no LLM. The same pages give the same gaps and leads in the same order.
  - A competitor without a score is not in the gaps and leads, because a partial report has only the site-level checks.
  - The tool compares checks, not citations, and the `note` says so. It also names the competitors with a different page type, because each page type has different checks.
  - The tool audits 2 pages at the same time and fetches the side files one time for each origin. Each page gets the firewall probe, because the pages are usually on different sites.
- **An EO audit from a crawl and the site audit.** `eo_audit` and the `crawl` command call `runEoAudit` in `src/crawl/eo-audit.ts` (see [`eo_audit`](TOOLS.md#eo_audit)):
  - The SEO part is a breadth-first crawl without a browser (`src/crawl/engine.ts`). The engine makes one compact record for each URL and does not keep page bodies. The issue rules in `src/crawl/issues/` read only the records. Then `src/crawl/health.ts` calculates the crawl health score.
  - The GEO part selects a sample of the indexable crawled pages and gives it to the site audit of `geo_score_site`. Thus the GEO scores and fixes are the same as in a `geo_score_site` report of the same pages.
  - The crawl health and the GEO scores are separate. One score does not change the other.
  - There is no page maximum on a local server. The default page limit is 50000, and only a page limit above 1000 that the user gives needs a confirmation. The HTTP server keeps hard caps (25 crawled pages, 10 GEO pages), because it is a shared server.
  - The deny list and the priority list (`src/crawl/url-rules.ts`) are the same for the crawl, `geo_score_site` and the CLI. A pattern has a maximum length, and the parser refuses nested quantifiers, so a hostile pattern cannot make a slow regular expression.
  - The tool result is compact: a maximum of 20 URLs for each issue and 10 GEO fixes. The `crawl` command writes all records to CSV, JSON and the HTML report.
- **Guided workflows as MCP prompts.** `src/prompts.ts` registers four prompts: `audit-and-fix`, `beat-competitor`, `robots-ai-access` and `llms-txt` (see [Prompts](TOOLS.md#prompts)). Each prompt returns one user message with numbered steps: the tools to call, the order and the result fields to use. The agent does the edits in the repository of the site. The server stays read-only. The messages also contain safety rules: no invented `TODO:` values, no change to a deliberate block without a question and no copied competitor content.
- **One page fetch for all page tools.** `geo_score`, `check_page`, `check_meta_og` and `check_structured_data` get the page with `fetchPage` in `src/http.ts`. After HTTP 401 or 403, `fetchPage` requests the page one more time with a browser user agent (see [Browser user agent](TOOLS.md#browser-user-agent)). Thus the tools agree about the page. In the same way, `geo_score` and `check_ai_crawlers` get `robots.txt` with `fetchRobotsTxt` in `src/tools/check-ai-crawlers.ts`.
- **The server treats every fetched byte as hostile.** The server uses one thread, and it parses pages, `robots.txt`, `llms.txt` and `Link` headers that an attacker can control. For this reason:
  - The robots.txt glob matcher, the llms.txt and `Link` header parsers, the inline quotation search and `<meta charset>` detection are hand-written linear scans. They do not use regexes that backtrack.
  - The robots.txt parser splits lines only at CR and LF, and reads the file in one pass. It keeps a maximum of 5,000 rules with a maximum of 1,024 characters each. It splits each pattern at each `*` one time. The matcher finds the pieces in order with `indexOf`, so it does not backtrack. It reads a maximum of 2,048 characters of the path and the query, the URL limit of the sitemaps protocol. Thus 5,000 hostile rules take less than 50 ms for one path.
  - The regexes for page text use anchors or bounded repeats. Growth-ratio tests in `test/` give hostile inputs to the parsers, to the page analysis and to the regexes with the most risk. These tests check that the time grows linearly with the size of the input. In a measurement, `analyzePage` finished each hostile shape at the 5 MB limit in less than 1.5 s.
  - Before the parse, a linear scan of the HTML limits the nesting. The parser (parse5) reads its stack of open elements for many start tags, so deep nesting makes the parse quadratic. The scan does these steps:
    1. It removes the wrapper tags below 256 levels and keeps their text.
    2. It keeps the elements that the analysis reads (links, headings, lists, tables, quotations, `time`, `main`, `article` and similar) for 64 more levels.
    3. It keeps one boilerplate element below the limit (`nav`, `header`, `footer`, `aside`, `form` or a landmark role), with its links. Thus the links of a deep menu do not move into the main content. A `template`, `svg` or `math` element below the limit also stays, without the tags in it, so its content does not become visible text.
    4. It keeps raw-text elements such as `script` and `style` at all depths.
    5. It removes a formatting element (`b`, `i`, `font` and similar) when 4 of them are open or not closed. The parser opens each unclosed formatting element again in each new block, so many of them can use all the memory.
  - After the parse, the HTML tree has a maximum depth of 512 levels, the same limit as the HTML parser of Chromium. Elements that the scan does not count, for example `p`, `li` and `td`, can make the tree deeper. Deeper elements become children of the element at level 512. A non-content element (`script`, `style`, `template` and similar) then loses its children, so its text does not become visible text. A boilerplate element keeps its descendants together.
  - Each element search is a bounded walk or uses an index of the elements by tag name for each document. The analysis does not use the cheerio `find` function, because css-select is quadratic in the number of children of the context element. The walk after the H1 reads a maximum of 8 siblings.
  - DOM walks and JSON-LD walks are iterative or have a depth limit, so deeply nested input cannot overflow the stack.
  - The page analyzers read a maximum number of elements, links and characters, so the cost stays linear in the size of the page.
  - The server limits the length of echoed strings.
  - The server rejects URLs with embedded credentials, and it does not echo them back.
  - The server fetches llms.txt v2 targets only on the same site as the page, so a page cannot send the server to another host.
- **Pure analyzers, thin I/O.** Each module exports a pure `analyze*()` function and a thin async wrapper that does the fetch. The pure function is easy to unit-test against fixtures.
- **Network policy per server.** `createServer({ network })` takes the network policy and passes it to every tool call. There is no global state, so two servers in one process (or two tests) cannot change each other's policy.
- **Typed results.** Each tool declares a zod `outputSchema`, and the SDK validates every success result against it. The schemas are open: they accept new fields, so a later version does not break a client. `test/output-types.check.ts` compares the result type of each tool with its schema at compile time. `npm run typecheck` does this check. It is not a vitest file. The schema enums (page types, date sources, byline sources, rendering strengths) come from the modules that define them.
- **One version source.** The server version comes from `package.json`. The MCP handshake, the `User-Agent` header, `--help` and `/healthz` all use it.
- **Light dependencies.** There are six runtime dependencies: `@modelcontextprotocol/sdk`, `cheerio`, `zod`, `undici`, `tldts` and `@anthropic-ai/sdk`. `undici` does only the connect-time address check. `@anthropic-ai/sdk` does only the optional Anthropic vendor fetch. `tldts` gives the Public Suffix List, to compare the sites of cited sources. HTTP uses Node's built-in `fetch` with a timeout and a streamed 5 MB cap. The server gets the charset from the BOM, then from the header, then from `<meta charset>`. Word counts use a rule-based counter for scripts that put spaces between words, and `Intl.Segmenter` for Chinese, Japanese, Thai and the other scripts without spaces. Thus the tool does not flag these pages as thin. The rule-based counter is linear. The iteration of `Intl.Segmenter` is quadratic in the length of the string, so the tool gives it chunks of about 2,000 characters.

## Scope

These items are not in the server, on purpose:

- **Headless rendering.** A browser would make the server much larger and slower, and it would run untrusted JavaScript. Many AI crawlers also do not run JavaScript. The server reports what those crawlers see, and `content.rendering` flags pages that probably need JavaScript.
- **A full crawl in `geo_score_site`.** `geo_score_site` audits a sample of pages (a default of 10, a maximum of 10 on the HTTP server). The pages come from the sitemap or from the links of the start page. It does not follow links from page to page, and it does not audit all pages of a large site. A larger sample makes the call slower and sends more requests to the audited site. For a full crawl, use `eo_audit` or the `crawl` command.
- **Authentication for HTTP.** The HTTP transport has no login and no tokens. Authentication depends on the deployment, so a reverse proxy is the better place for it (see [SECURITY.md](SECURITY.md)).
- **Calibration against citation data.** The impact levels and the [answer crawler weights](TOOLS.md#answer-crawler-weights) are expert judgement, not values from citation data. A first small calibration found no clear relation between the score and AI citations yet (see the [README](../README.md#what-a-first-test-found)). For this reason, the `note` field says that the score is a heuristic.

The HTTP transport is for remote use. A remote caller must not reach the internal network of the host through the server. For this reason, the HTTP mode blocks private networks by default. The stdio mode does not block them, because there the caller is the local user, and `localhost` audits are a core use case.

## Project layout

Each module exports its own functions and types. There are no re-export modules, so each import names the module that defines the function.

```
src/
  index.ts                     # bin entry: CLI flags, stdio or --http, or the check, crawl and verify commands
  cli/
    check.ts                   # eo-audit-mcp check: geo_score (or geo_score_site with --crawl) from the command line, thresholds, exit codes, CI summary, HTML reports, record and replay
    crawl.ts                   # eo-audit-mcp crawl: the EO audit from the command line, CSV, JSON and HTML files
    large-run.ts               # the shared parts of crawl and check --crawl: page limit, confirmation of a large run, deny and priority options
    verify.ts                  # eo-audit-mcp verify: what real crawlers got from a site (access logs, vendor fetch)
  patches/
    types.ts                   # Patch, PatchMap, TODO placeholders
    index.ts                   # buildPatches: all patches of one geo_score report
    robots.ts                  # robots.txt patches: crawler groups, Content-Signal, Sitemap, minimal file
    head.ts                    # HTML head patches: canonical, Open Graph, X card, title, description, lang
    jsonld.ts                  # JSON-LD patches: the recommended types and the missing properties
    llms.ts                    # the draft of /llms.txt when the site has no such file
  http-server.ts               # Streamable HTTP transport (stateless) + Host/Origin checks
  server.ts                    # createServer({ network }): tool registration + error mapping
  prompts.ts                   # MCP prompts: audit-and-fix, beat-competitor, robots-ai-access, llms-txt
  schemas.ts                   # zod outputSchema for each tool
  http.ts                      # fetch with timeout, size cap, network policy, browser retry (fetchPage), AuditError
  net-guard.ts                 # private-network classifier + guarded DNS lookup
  url.ts                       # host, path, site and document URL helpers: safePath, pathSegments, registrableDomain, brandLabel, sameBrand, siteGroup, isApexHost, absolutize, sameDocument
  text.ts                      # whitespace cleanup (clean) and the length caps of untrusted text in the output (cap, CAP_*)
  iso8601.ts                   # the strict ISO 8601 parser, with options for the page dates and the schema.org dates
  html/
    parse.ts                   # loadHtml: nesting limit before the parse (limitNesting), depth limit after the parse (limitDepth)
    dom.ts                     # node type (DomNode), typed cheerio selection (wrap), node tests: element, boilerplate, quote box
    select.ts                  # linear element queries: selectBelow, findInMainContent, selectInDocument, elementsNamed, element tests
    content.ts                 # visible text, main content (main, article or body without boilerplate), walkMain, boundedText
    header-region.ts           # the article header region near the H1 and its short text lines
    head.ts                    # meta tags, base URL, link hrefs, document title
    words.ts                   # word count: Unicode word rules, ICU segmentation for scripts without spaces
  json.ts                      # JSON object helpers
  jsonld.ts                    # JSON-LD blocks, @graph, entities, main entities, the content entity (author and dates)
  schema-rules.ts              # per-type JSON-LD property rules, Organization and LocalBusiness types
  local-business.ts            # local-business signals: address, phone, opening hours, map embed, business words
  checks.ts                    # check registry: id → category, impact, scoring (points | gate | none)
  scoring.ts                   # score model: access credit, sub-scores, grade, fix ranking
  types.ts                     # Check / Finding / impact weights
  version.ts                   # the version from package.json
  page/
    page-type.ts               # page type (article, discussion, recipe, event, podcast, video, changelog, docs, product, index, home, other), legal pages, forum lists, checks per type, link density
    microdata.ts               # top-level schema.org microdata items and their types
    paywall.ts                 # paywall of an article: isAccessibleForFree, paywall box
    rendering.ts               # client-rendering signals and their strength
    interstitial.ts            # bot challenges and consent pages in place of the page
    dates.ts                   # text dates, article dates
    byline.ts                  # byline search, CJK bylines
    evidence.ts                # cited sources, quotations
    statistics.ts              # numeric facts: amounts, units, scales, ratios, changes in points, counts
    structure.ts               # lists, tables, question headings, bold labels
    og-image.ts                # og.image.valid: one range request for the og:image, image type, size and ratio
    placeholder.ts             # meta.placeholder: template text and default text in the title, the descriptions, the social tags and the H1
    hreflang.ts                # the hreflang alternates of a page, from the head and the HTTP Link header
    hreflang-check.ts          # page.hreflang: codes, absolute URLs, self-reference, conflicts
    images.ts                  # content.image_alt: the alt attributes of the images in the main content
  crawl/
    engine.ts                  # the SEO crawler: breadth-first crawl of one site, robots.txt, redirects, sitemaps, crawl-trap limits
    record.ts                  # one compact crawl record from one response
    types.ts                   # the types of the crawl: CrawlRecord, issues, summary
    issues/                    # the issue rules of the crawl, one module for each area (index.ts joins them)
    health.ts                  # the crawl health score
    run.ts                     # runCrawl: the crawl, the issue rules and the health score
    eo-audit.ts                # runEoAudit: the crawl, then the GEO checks on a sample of the crawled pages
    url-rules.ts               # the deny list and the priority list, the shared page limits (default, confirmation threshold)
    export.ts                  # urls.csv, issues.csv and the JSON export
  whatif/
    simulate.ts                # the what-if mode: the score of a copy of the page with the patches pasted in
  site/
    types.ts                   # the contract between page discovery and the site audit: DiscoveredPages, page limits
    discover.ts                # page discovery: sitemaps, sitemap index, link fallback, URL filters, page selection by section and locale
    locales.ts                 # the locale of a URL from the first path segment, the audited languages
    root-redirect.ts           # the redirect chain of the root URL, hop by hop, and the http to https redirect
    duplicates.ts              # duplicate metadata of the audited pages: title, description, Open Graph, canonical URL
    links.ts                   # internal links between the audited pages: inlinks, orphans, anchor texts, broken and redirected targets
    hreflang-pairs.ts          # hreflang return links between the audited pages
  crawlers/
    bots.ts                    # crawler registry, answer weights, user-fetcher note
    robots.ts                  # robots.txt parser and matcher, Content-Signal lines
    firewall.ts                # firewall probe with crawler user agents
    edge.ts                    # the CDN or bot protection service from the response headers, for the control requests
  verify/
    config.ts                  # the configuration of the verified crawler access checks
    types.ts                   # the shared types of the verified crawler access checks
    ip-ranges.ts               # verify by IP address that a crawler request came from the network of the vendor
    logs/
      parse.ts                 # access log parser: nginx, Apache and other line formats
      file-source.ts           # access logs from local files
      cloudflare.ts            # grouped request data from the Cloudflare GraphQL Analytics API
      analyze.ts               # the crawler requests in the logs, verified by IP address, and the result for each crawler
    vendor/
      anthropic.ts             # the Anthropic vendor fetch (web fetch tool of the Claude API)
      google.ts                # the Google URL Inspection check (Search Console API)
  perf/
    config.ts                  # the configuration of the Core Web Vitals check (the CrUX API key)
    crux.ts                    # Core Web Vitals field data from the Chrome UX Report (CrUX) API
  report/
    model.ts                   # the view model of the HTML report
    build.ts                   # the view model from a page audit or a site audit
    html.ts                    # the renderer: one self-contained HTML document from the view model
    eo-html.ts                 # the EO audit report (<host>-eo-audit.html): overview, SEO, GEO and about sections
    crawl-html.ts              # the SEO section of the EO audit report: issue tree and URL table
    store.ts                   # in-memory store of the HTML reports of the MCP tools (eo-audit://report/<id>)
    write.ts                   # write the HTML reports to a directory (check --html, the GitHub Action)
  replay/
    format.ts                  # the file format of a recorded run: index.json, meta.json, body files, request key, header lists
    record.ts                  # startRecording: wraps the global fetch and copies each response body while the audit reads it
    replay.ts                  # startReplay: a global fetch that serves the recorded responses, network error for other requests
  tools/
    check-page.ts              # check_page: indexability, internal search, snippets, rendering, outline, page type, content checks
    check-meta-og.ts           # check_meta_og
    check-structured-data.ts   # check_structured_data
    check-llms-txt.ts          # check_llms_txt
    check-llms-links.ts        # llms.txt v2: markdown alternate + describedby
    check-ai-crawlers.ts       # check_ai_crawlers: robots.txt fetch with browser retry, crawler report and checks
    geo-score.ts               # geo_score: all checks, report, Markdown report
    geo-score-site.ts          # geo_score_site: page audits of one site, averages, recurring fixes, site fixes, Markdown report
    geo-compare.ts             # geo_compare: page audits of your page and the competitors, gaps, leads, crawler access, Markdown report
    verify-crawler-access.ts   # verify_crawler_access: results from real crawlers (access logs, IP ranges, vendor fetch)
    check-web-vitals.ts        # check_web_vitals: Core Web Vitals field data from the CrUX API
    eo-audit.ts                # eo_audit: the compact result of the EO audit, Markdown summary
test/                          # vitest tests: unit tests, HTML fixtures, MCP integration tests (in-memory, stdio, HTTP)
  output-types.check.ts        # compile-time check: tool result types against the output schemas (npm run typecheck)
  golden/                      # the golden corpus: hand-written pages and their expected results (see Golden corpus)
  golden.test.ts               # the test of the golden corpus, and of an external corpus with GEO_GOLDEN_DIR
examples/client.mjs            # runnable stdio client
```

## Golden corpus

`test/golden/` contains 16 hand-written pages that have the structure of common real pages. The pages do not contain text from real sites. The corpus has these pages:

- two home pages: a marketing page, and a portal that is a list of links
- a long news story, a short news post and a news index
- a forum category and a forum thread
- a game product page, a documentation page and a short help article
- a privacy policy and terms of service
- a video page, an event, a recipe and a changelog

`test/golden/labels.json` gives the expected result for each page:

```json
{
  "now": "2026-11-01T12:00:00Z",
  "pages": [
    {
      "file": "pages/news-short-post.html",
      "url": "https://www.example.com/news/server-maintenance-moved-to-thursday",
      "pageType": "article",
      "checks": { "content.depth": "fail", "content.freshness": "pass", "content.structure": "absent" }
    }
  ]
}
```

- `pageType`: the expected page type.
- `checks`: the expected result of some checks, by check id. `pass` means the score 1. `fail` means a score below 1. `applies` means that the check is in the report. `absent` means that the check is not in the report.
- `pending` (optional): the reason why the analysis does not agree with the label yet. The test then expects the page to fail (`it.fails`). Remove the field when the change is complete.
- `contentType`, `xRobotsTag`, `linkHeader` (optional): the response headers of the page.

`test/golden.test.ts` analyzes each page with `analyzePage`, `analyzeMetaOg` and `analyzeStructuredData`, at the time `now`. It has one test for each page and one test for the full corpus. When a page does not agree with its labels, the corpus test fails. Its message has a confusion table of the page types and a list of the check differences.

To also run an external corpus, set `GEO_GOLDEN_DIR` to a directory with a `labels.json` in the same format. The file names are relative to that directory. For example, record real pages with `check --save-html`, then write the labels for the body files:

```bash
GEO_GOLDEN_DIR=~/geo-corpus npx vitest run test/golden.test.ts
```

Without `GEO_GOLDEN_DIR`, the external tests do not run.
