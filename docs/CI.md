# CI mode

The `check` subcommand audits one or more URLs from the command line and gives an exit code.
Use it in a CI pipeline to stop a deployment when the GEO or SEO score is too low.
The `geo_score` tool makes the reports, so the scores are the same as in the MCP server.
With `--crawl`, the `geo_score_site` tool audits many pages of each site (see [Site audit](#site-audit)).

The `crawl` subcommand runs the EO audit of one site and writes the data to files (see [Crawl command](#crawl-command)).
The repository also has a GitHub Action (`action.yml`) that runs the `check` subcommand.

## Command line

```bash
npx eo-audit-mcp check https://example.com/ --min-geo 50
npx eo-audit-mcp check https://example.com/ https://example.com/blog/ --min-geo 50 --min-seo 70 --json
npx eo-audit-mcp check http://localhost:3000/ --min-score 60
npx eo-audit-mcp check https://example.com/ --crawl 20 --min-geo 40
```

The command audits the URLs one at a time, so that it does not send many requests to a site at the same time.

| Option | Effect |
|---|---|
| `--crawl <n>` | Audit a maximum of this number of pages of the site of each URL, the URL included. See [Site audit](#site-audit). |
| `-y`, `--yes` | Do not ask for a confirmation when the `--crawl` value is more than 1000. See [Large runs](#large-runs). |
| `--deny <pattern>`, `--priority <pattern>` | With `--crawl` only. Never audit the pages that match a deny pattern. Choose the pages that match a priority pattern first. You can give each option more than one time. See [URL patterns](#url-patterns). |
| `--deny-file <file>`, `--priority-file <file>` | With `--crawl` only. Read the patterns from a file, one pattern on each line. |
| `--min-geo <0-100>` | Minimum GEO sub-score. |
| `--min-seo <0-100>` | Minimum SEO sub-score. |
| `--min-score <0-100>` | Minimum overall score (the mean of the GEO and SEO sub-scores). |
| `--allow-partial` | Let a partial report pass. See [Partial reports](#partial-reports). |
| `--json` | Write a JSON array of the reports to stdout. Without it, the command writes the Markdown reports. |
| `--summary <file>` | Append a Markdown summary to the file. See [Summary file](#summary-file). |
| `--html <dir>` | Write an interactive HTML report for each URL into the directory. See [HTML report](#html-report). |
| `--what-if` | Also give the score that each page gets with the suggested patches. The tool scores a copy of the page in memory and changes nothing on the site. See [What-if mode](TOOLS.md#what-if-mode). |
| `--firewall-controls` | Also send two control requests, from a browser and from a made-up bot name, and assess each firewall block of an AI crawler. See [Control requests](TOOLS.md#control-requests). |
| `--save-html <dir>` | Record each response that the audit gets into the directory. See [Record and replay](#record-and-replay). |
| `--from-html <dir>` | Replay the responses that `--save-html` recorded. The audit does not use the network. See [Record and replay](#record-and-replay). |
| `--block-private-networks` | Do not let audits reach private, loopback and link-local addresses. |
| `--allow-private-networks` | Let audits reach private, loopback and link-local addresses. This is the default. |
| `-h`, `--help` | Show the help. |

Without a minimum, a URL passes when its report has a score.
Put `--` before the URLs if a URL starts with `-`.

### Output

- stdout: the full reports, as Markdown (one `---` line between two reports) or as JSON with `--json`.
  The JSON array has the reports in the order of the URLs. A URL with an error has no report in the array.
- stderr: one result line for each URL, and a last line with the number of URLs that passed.
  The CI log shows these lines also with `--json`.

The result lines have this format:

```text
PASS https://app.example.org GEO 90 (min 50) (low confidence) SEO 70 Overall 80
PASS https://www.example.com GEO 50 (min 50) (low confidence) SEO 97 Overall 74
FAIL https://www.example.com/blog/categories/news GEO 45 (min 50) (low confidence) SEO 83 Overall 64 - GEO 45 is below 50
FAIL https://www.example.com/this-page-does-not-exist not scored (partial report: HTTP_ERROR 404)
ERROR https://down.example.invalid/ NETWORK_ERROR: Could not fetch https://down.example.invalid/: ENOTFOUND
eo-audit check: 2 of 5 URLs passed.
```

The sample comes from a real run with `--min-geo 50` on 2026-11-08. The host names are replaced.

Sometimes only the layout checks give the GEO score (see [Low confidence](TOOLS.md#how-the-score-works)). Then the line and the summary table add "(low confidence)" after the GEO minimum.

### Exit codes

| Code | Description |
|---|---|
| `0` | All URLs passed. |
| `1` | One or more URLs have a score below a minimum, or a partial report. |
| `2` | An option or a URL is incorrect, an audit did not run (for example `NETWORK_ERROR`, `TIMEOUT`, `BLOCKED_ADDRESS`), or the summary file is not writable. Also, the command cannot write to the `--save-html` directory or read the `--from-html` directory. |

When code `2` and code `1` both apply, the command gives `2`.
After an error, the command continues with the next URL.

### Site audit

With `--crawl <n>`, the command runs `geo_score_site` on each URL. The tool audits a maximum of `n` pages of that site, the URL included. It gets the pages from the sitemap, or from the links of the URL (see [`geo_score_site`](TOOLS.md#geo_score_site)). The value must be a whole number of 1 or more. There is no maximum, but a value above 1000 needs a confirmation (see [Large runs](#large-runs)). The deny list removes pages from the sample, and the pages of the priority list come first (see [URL patterns](#url-patterns)).

Each page must pass:

- The minimums apply to each page, not to the averages of the site.
- A page with a partial report fails, unless you give `--allow-partial`.
- A page that the audit could not do fails, also with `--allow-partial`. Examples are `TIMEOUT`, `NETWORK_ERROR`, `OTHER_HOST` (a redirect to another host) and `DEADLINE`. The result line has this format: `FAIL <url> not audited (CODE: message)`.
- stderr has one result line for each page. The last line counts the pages that passed.
- The summary table has one row for each page. Each site has one `<details>` block with the Markdown report of `geo_score_site`.
- With `--json`, stdout has a JSON array of the site reports, one for each URL.

The exit codes have these meanings with `--crawl`:

| Code | Description |
|---|---|
| `0` | All pages passed. |
| `1` | One or more pages have a score below a minimum, have a partial report, or were not audited. |
| `2` | An option or a pattern is incorrect, a large run has no confirmation, or the summary file is not writable. Also, the audit could not get the start page of a site, for example after `TIMEOUT`, or the deny list matches the start page (`DENIED_URL`). Also, the command cannot use the `--save-html` or `--from-html` directory. |

The command audits one site at a time. The site audit gets 2 pages at the same time.

In the command, the site audit has a time limit of 15 s for each page, with a maximum of 10 minutes for each site. For example, `--crawl 20` gives 300 s. The MCP tool has a limit of 45 s. At the limit, the audit stops the requests in progress. The pages that it did not complete fail with `DEADLINE`.

**Caution:** A sitemap can contain pages that you do not want to check, for example an error page or a page with `noindex`. Such a page can fail. To check only the important pages, give their URLs without `--crawl`.

### Partial reports

A partial report has no score. The audit makes a partial report when it gets the site but cannot analyze the page.
Examples are HTTP 404, HTTP 403 from bot protection, a page that is not HTML, and an interstitial page.

By default, a partial report fails, because a page without a score can hide a broken deployment.
With `--allow-partial`, a partial report passes, and the minimums do not apply to it.

### Private networks

By default, the `check` subcommand can reach every address, also `localhost`.
This is the same policy as the stdio server. Thus you can audit a local build, for example `http://localhost:3000/`, in CI.

With `--block-private-networks`, the audit cannot reach private, loopback, link-local and other non-public addresses.
Use this option when the URLs come from a source that you do not trust.

### Summary file

With `--summary <file>`, the command appends this content to the file:

1. A table with one row for each URL: URL, GEO, SEO, Overall and Result. With `--crawl`, the table has one row for each page.
2. The full report of each URL, in a collapsible `<details>` block. With `--crawl`, each site has one block with the site report.

In GitHub Actions, give `"$GITHUB_STEP_SUMMARY"`. The summary then shows on the page of the workflow run.

### HTML report

With `--html <dir>`, the command writes one interactive HTML report for each URL into the directory. With `--crawl`, it writes one report for each site. The command makes the directory when necessary, and it writes the path of each file to stderr.

The report is one HTML file without external resources. Open it in a browser, attach it to a pull request, or print it to PDF. See [HTML report](TOOLS.md#html-report).

### Record and replay

With `--save-html <dir>`, the command records each response that the audit gets. This includes the page, `robots.txt`, `llms.txt`, the sitemaps, the AI crawler requests and the share image. With `--from-html <dir>`, the command replays these responses and does not use the network.

Use a recorded run to repeat an audit with the same input. For example, compare the scores of two versions of the tool, or make a test case from a real site.

```bash
npx eo-audit-mcp check https://example.com/blog/post --save-html rec/post
npx eo-audit-mcp check https://example.com/blog/post --from-html rec/post --json
npx eo-audit-mcp check https://example.com/ --crawl 10 --save-html rec/site
```

The two options work with and without `--crawl`. You cannot use them together.

The directory contains these files:

- `index.json`: one entry for each response. An entry has these fields:
  - `key`, `method`, `url` and `requestHeaders` (the user agent and the range of the request)
  - `status`, `statusText` and `headers` (a set of response headers)
  - `finalUrl` (the URL after redirects) and `redirected`
  - `body` (the name of the body file), `bodyBytes` and `truncated`
  - `error`, for a request that failed with a network error
  - `skipped`: `true` for a request to an API host. The recorder keeps no part of the response (see below).
- `meta.json`: the tool version, the date of the run and the command-line arguments.
- One body file for each response: `.html` for HTML, `.txt` for other text, `.bin` for binary data such as images. The file has the bytes that the audit read, with no change of the character encoding. The limit is 5 MB for each body.

The recorder keeps only the response headers that the audit reads. These are `content-type`, `location`, `x-robots-tag`, `link`, `cf-mitigated`, `content-range`, `content-length`, `server` and `via`. It also keeps the headers of CDNs and bot protection services, for example `cf-ray`, `x-vercel-id` and `x-amz-cf-id`. It does not keep `set-cookie`. Of the request headers, it keeps only `user-agent` and `range`. It never keeps `authorization` or `cookie`.

The recording does not contain credentials:

- The recorder removes the user name and the password. It also removes the values of the query parameters `key`, `api_key`, `apikey`, `access_token`, `token`, `sig` and `signature`. The comparison of the parameter names ignores upper and lower case. This applies to `url`, `finalUrl`, `key`, the `location` header and the command-line arguments in `meta.json`. The removed value becomes `[REDACTED]`.
- The recorder removes the same values from the text body files and from the error messages. It also removes the values of `EO_AUDIT_CRUX_API_KEY`, `EO_AUDIT_CLOUDFLARE_API_TOKEN` and `EO_AUDIT_ANTHROPIC_API_KEY`.
- The recorder does not keep the responses of the API hosts: `chromeuxreport.googleapis.com`, `searchconsole.googleapis.com`, `oauth2.googleapis.com`, `api.anthropic.com` and `api.cloudflare.com`. The entry has `skipped: true`. In a replay, a request to these hosts gets a network error (`NOT_RECORDED`).

The replay finds a response by the method, the URL, the user agent and the range of the request. Before the lookup, the replay removes the credentials from the request URL in the same way as the recorder. When no entry agrees, it uses the entry with the same method and URL. A request without a recorded response gets a network error (`NETWORK_ERROR` with the reason `NOT_RECORDED`), so a replay never sends a request. When the run recorded each redirect hop (with `--block-private-networks`), the replay follows the hops.

> The date checks (for example `content.freshness`) use the current date, not the date of the recorded run. A replay at a later date can give a different freshness result.

## Crawl command

The `crawl` subcommand runs the EO audit of one site (see [`eo_audit`](TOOLS.md#eo_audit)). It does a technical SEO crawl, then the GEO checks on a sample of the crawled pages. It is separate from `check`: it has no minimum score.

```bash
npx eo-audit-mcp crawl https://example.com/
npx eo-audit-mcp crawl https://example.com/ --max-pages 2000 --csv out/ --json out/crawl.json --html out/
```

The command writes a Markdown summary to stdout. The summary has the crawl health, the GEO score, the counts, the issues with some URLs and the top GEO fixes. The files have all URLs and all issues.

| Option | Effect |
|---|---|
| `--max-pages <n>` | The maximum number of internal URLs to crawl. The default is 50000. This value is a default, not a maximum: the command accepts any whole number of 1 or more. A value above 1000 needs a confirmation (see [Large runs](#large-runs)). |
| `-y`, `--yes` | Do not ask for a confirmation. |
| `--deny <pattern>` | Never fetch the URLs that match the pattern. Give the option more than one time for more patterns. See [URL patterns](#url-patterns). |
| `--priority <pattern>` | Fetch the URLs that match the pattern before the other URLs. Give the option more than one time for more patterns. |
| `--deny-file <file>`, `--priority-file <file>` | Read the patterns from a file: one pattern on each line. The command ignores blank lines and lines that start with `#`. |
| `--concurrency <1-16>` | The number of requests at the same time. The default is 4. |
| `--delay <ms>` | The minimum time between the starts of two requests, from 0 to 60000 ms. The default is 0. |
| `--include-external` | Also send one request to each external link, to find broken external links. |
| `--geo-pages <n>` | The number of crawled pages for the GEO part, the start page included. The default is 20. There is no maximum, but the GEO part cannot audit more pages than the crawl got. |
| `--seo-only` | Do the crawl only, without the GEO part. |
| `--json <file>` | Write the complete crawl (all URLs and all issues) and the GEO site audit as JSON to the file. |
| `--csv <dir>` | Write `urls.csv` (one row for each URL) and `issues.csv` (one row for each issue and URL) into the directory. The command makes the directory when necessary. |
| `--html <dir>` | Write the [EO audit report](TOOLS.md#eo-audit-report) (`<host>-eo-audit.html`) into the directory. |
| `--block-private-networks` | Do not let the crawl reach private, loopback and link-local addresses. |
| `-h`, `--help` | Show the help. |

The crawl obeys `robots.txt` (the rules for Googlebot). The crawl has no time limit. The GEO part has a time limit of 180 s. The limits against crawl traps are the same as for the tool (see [Crawl behavior](TOOLS.md#crawl-behavior)).

A CSV text field that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading quote. A spreadsheet then does not run the text as a formula.

A record keeps the number of links of a page, not the full link list. The crawl keeps the internal link targets as numbers until it counts the inlinks. Thus a crawl of 50000 pages does not keep millions of link objects in memory. The JSON export has `linkStats` (`total`, `internalNofollow`, `genericAnchors`) for each record, and an empty `outlinks` list.

### Large runs

The commands have no page maximum. A page limit above 1000 needs a confirmation, because such a run sends many requests to the site:

- In a terminal, the command asks on stderr: `This run can fetch up to N pages. Continue? [y/N]`. Only `y` or `yes` starts the run.
- `--yes` (or `-y`) starts the run without the question.
- Without a terminal (for example in CI), the command stops with exit code 2 and tells you to add `--yes`.

The default of `--max-pages` is 50000. Only a value that you give needs a confirmation. Thus a `crawl` command without `--max-pages` does not ask for a confirmation. The GitHub Action gives `--yes` with its `crawl` input, because the value in the workflow file is the confirmation.

### URL patterns

The deny list and the priority list use the same pattern syntax:

| Pattern | Matches |
|---|---|
| `/blog/*` | A glob on the path. `*` matches any characters except `/`. Thus `/blog/post`, but not `/blog/2024/post`. |
| `/blog/**` | `**` matches any characters, also `/`. Thus all URLs below `/blog/`. |
| `changelog/**` | A glob without a leading `/` gets one. |
| `/search?q=*` | A glob with `?` applies to the path and the query. A glob without `?` applies to the path only. |
| `https://cdn.example.com/**` | A glob that starts with `http://` or `https://` applies to the full URL, also to an external URL. |
| `/^\/docs\/v[0-9]+\//i` | A regular expression on the path and the query, when the text between the slashes has one of `\ ^ $ ( ) [ ] { } \| +`. You can add the flags `i`, `m`, `s` and `u`. The expression does not need to match the full value. |

A path pattern applies only to the URLs of the crawled site. These rules apply to the patterns:

- A list has a maximum of 100 patterns, and a pattern has a maximum of 200 characters.
- The command refuses an incorrect regular expression. It also refuses these regular expressions, because they can be very slow on a long URL:
  - a repeated group with a quantifier or an alternation in it, for example `(a+)+`, `(a|b)*` or `((a|b)c)*`
  - more than one unbounded quantifier (`*`, `+`, `{n,}` or `{n,m}` with m above 16), or more than two when the expression starts with `^`. For example, the command refuses `/.*foo.*bar$/`, but it accepts `/^.*foo.*bar$/`.

The crawl never fetches a URL of the deny list. This applies to links, sitemap URLs and redirect targets. When the deny list matches the start URL, the command stops with the error `DENIED_URL` and sends no request. The summary gives the number of denied URLs, and `skipped.denied` in the JSON has the same number.

The crawl fetches the URLs of the priority list before the other URLs. Inside each group, the crawl keeps the breadth-first order. The sitemap URLs of the priority list go into the queue after the start page, not after all links.

### Crawl exit codes

| Code | Description |
|---|---|
| `0` | The crawl is complete. Issues in the crawl do not change the code. |
| `2` | An option or a pattern is incorrect, or a large run has no confirmation. Also, the crawl cannot get the start URL, the deny list matches the start URL, or a file is not writable. |

## GitHub Action

The action installs Node.js, builds eo-audit-mcp from the action's own source, and runs the `check` subcommand.
It writes the summary to the job summary.

### Inputs

| Input | Necessary | Default | Description |
|---|---|---|---|
| `urls` | yes | | The URLs to audit. Put a space or a line break between two URLs. |
| `min-geo` | no | (none) | Minimum GEO sub-score, 0-100. |
| `min-seo` | no | (none) | Minimum SEO sub-score, 0-100. |
| `min-score` | no | (none) | Minimum overall score, 0-100. |
| `crawl` | no | (none) | Audit a maximum of this number of pages (1 or more) of the site of each URL. The action gives the value to the command as `--crawl`, with `--yes`. Each page must pass. Empty: the action audits only the given URLs. |
| `allow-partial` | no | `false` | Set to `true` to let a partial report pass. |
| `html-report` | no | `false` | Set to `true` to write an HTML report for each URL (or each site with `crawl`). The action uploads the reports as the build artifact `eo-audit-report`, also when the audit fails. |
| `node-version` | no | `22` | The Node.js version that runs the audit. |

### Outputs

| Output | Values |
|---|---|
| `result` | `pass` (exit code 0), `fail` (exit code 1) or `error` (exit code 2). |

The step fails when the result is `fail` or `error`.

### Example: audit a preview deployment

```yaml
name: GEO check

on:
  deployment_status:

permissions:
  contents: read

jobs:
  geo:
    # Audit each successful preview deployment.
    if: github.event.deployment_status.state == 'success'
    runs-on: ubuntu-latest
    steps:
      - uses: FredAGVdd/eo-audit-mcp@v0.1.0
        with:
          urls: |
            ${{ github.event.deployment_status.environment_url }}
            ${{ github.event.deployment_status.environment_url }}/blog/
          min-geo: "50"
          min-seo: "70"
```

The example uses the release tag `v0.1.0`. Use a release tag or a commit SHA, not `@main`. Then a change in this repository does not change your pipeline.
The file `.github/workflows/geo-check-example.yml` in this repository is an example that you start manually.

### Requirements and limits

- To use the action from another repository (`uses: FredAGVdd/eo-audit-mcp@<ref>`), this repository must be public.
- The action runs `actions/setup-node`. Thus, the Node.js version that you set in `node-version` applies also to the steps after it in the same job.
- The action installs and builds the tool in its own folder (`github.action_path`). With `uses: ./` in this repository, that folder is the checkout of the workspace, so the step writes `node_modules` and `dist` there.
- The audit needs the network. The runner must be able to reach each URL.
- A site with bot protection can refuse the runner. Then the report is partial, and the step fails unless `allow-partial` is `true`.
- The action gives the inputs to the script through environment variables. Thus, a URL list cannot inject shell commands.
