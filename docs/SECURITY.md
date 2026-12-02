# HTTP transport and security

[← README](../README.md) · How to run the server over HTTP, how it protects the host network, the cost of a site audit, and the known limitations.

## Run it as an HTTP server

The server also speaks the MCP **Streamable HTTP** transport, in stateless mode:

```bash
npm run build
node dist/index.js --http --port 3333            # MCP endpoint: http://127.0.0.1:3333/mcp
curl http://127.0.0.1:3333/healthz               # {"status":"ok","version":"0.1.0"}
```

The `version` value comes from `package.json`.

| Option | Default | Effect |
|---|---|---|
| `--http` | off | Use HTTP, not stdio. |
| `--port` / `PORT` | 3333 | The TCP port. `0` selects a free port. |
| `--host` / `HOST` | `127.0.0.1` | The bind address. |
| `--allow-private-networks` | off | Let audits reach private and loopback addresses. |
| `EO_AUDIT_TOKEN` | none | The bearer token for `POST /mcp`, with a minimum of 32 characters. A bind address that is not loopback needs it. Make one with `openssl rand -hex 32`. |
| `EO_AUDIT_ALLOWED_ORIGINS` | none | A comma-separated list of permitted `Origin` values. Use it for clients that are not web pages but send an `Origin` header, for example a browser extension (`chrome-extension://<id>`). The server sends no CORS headers (see [Browser clients](#browser-clients)). |
| `EO_AUDIT_MAX_CONCURRENT` | 4 | The maximum number of MCP requests at the same time. More requests get HTTP 503 with `Retry-After: 1`. |

The options `--port`, `--host` and `--allow-private-networks` work only with `--http`. In stdio mode, the server stops with an error if you give one of them.

In HTTP mode, the server has these protections:

- It binds to loopback by default. On loopback, it accepts only a `Host` header for `localhost`, `127.0.0.1` or `[::1]` with its port. This blocks DNS-rebinding attacks.
- It rejects a request with an `Origin` header that is not in `EO_AUDIT_ALLOWED_ORIGINS` (HTTP 403).
- With `EO_AUDIT_TOKEN`, it rejects a `POST /mcp` request without the header `Authorization: Bearer <token>` (HTTP 401). The comparison takes the same time for each value. `/healthz` does not need the token.
- It does not start on a bind address that is not loopback without `EO_AUDIT_TOKEN`. It also does not start with that bind address and `--allow-private-networks`, because a remote client could then read your internal network.
- It rejects a request body larger than 1 MB (HTTP 413).
- It reads at most 5 MB of an audited page. Before the parse, a linear scan removes wrapper tags below 256 levels of nesting. It also keeps a maximum of 4 open formatting elements, for example `b` or `font`. After the parse, the tree has a maximum depth of 512 levels, the same limit as Chromium. Each element search is a bounded walk or uses an index of tag names. In a measurement, each hostile page shape at 5 MB took less than 1.5 s to analyze, and the time grows linearly with the size.
- It keeps a maximum of 5,000 `robots.txt` rules with a maximum of 1,024 characters each, and its rule matcher does not backtrack. The matcher reads a maximum of 2,048 characters of the path and the query. Thus 5,000 hostile rules take less than 50 ms for one path.
- It limits concurrent requests, open connections (256) and the time to receive a request (10 s for headers, 30 s in total).
- It **blocks private networks** for audits (see [Private networks](#private-networks)), so a remote caller cannot use the server to read your internal network.

To connect Claude Code to the HTTP server:

```bash
claude mcp add --transport http eo-audit http://127.0.0.1:3333/mcp
```

With a token, add the header:

```bash
claude mcp add --transport http eo-audit http://127.0.0.1:3333/mcp --header "Authorization: Bearer $EO_AUDIT_TOKEN"
```

**Caution:** If you bind to a public address (`--host 0.0.0.0`), the server does not check the `Host` header, and each request sends the token. Put the server behind a reverse proxy that uses HTTPS.

## Private networks

The server can block requests to non-public addresses. This protects against server-side request forgery (SSRF): a prompt-injected agent cannot use the server to read an internal service or a cloud metadata endpoint.

| Mode | Default |
|---|---|
| stdio | Off. Auditing your own dev server on `localhost` is a core use case. |
| `--http` | On. Use `--allow-private-networks` to turn it off. |
| library | Off. Pass `createServer({ network: { blockPrivateNetworks: true } })` to turn it on. |

The policy belongs to each server instance. There is no global option and no environment variable for it. Two servers in one process can have different policies.

When the policy is on, the server:

1. Blocks loopback, RFC 1918, CGNAT, link-local (with `169.254.169.254`), multicast, reserved and documentation ranges. For IPv6, it also extracts and checks the IPv4 address in mapped, NAT64, 6to4 and Teredo addresses.
2. Follows redirects itself (5 at most) and checks each hop before it sends the request.
3. Checks the address that the socket connects to, not an earlier DNS answer. This closes the DNS-rebinding gap. An undici dispatcher with a guarded DNS lookup does this check.

The policy applies to every request that a tool sends: the page, `robots.txt`, the llms files, the llms.txt v2 targets and the firewall probe. It also applies to the retries of the page and of `robots.txt` with a browser user agent. For `geo_score_site`, it also applies to each sitemap file and to each page of the site audit. For `eo_audit`, it also applies to each crawl request and to each redirect hop of the crawl. The server ignores proxy environment variables, so a proxy cannot bypass the check.

A sitemap comes from the audited site, so its content is not trusted. `geo_score_site` audits only URLs on the host of the start page. A sitemap that lists an internal address on another host thus cannot send the server there. The policy also checks each redirect of each page.

## Site audits

One `geo_score_site` call sends many more requests than one `geo_score` call. These limits apply to each call:

| Limit | Value |
|---|---|
| Pages | 10 on the HTTP server, because it is a shared server. A local (stdio) server has no maximum, but a value above 1000 needs `confirmLargeCrawl: true`. The default of `maxPages` is 10. |
| Time | 45 s. At this time, the tool stops the requests in progress and starts no more pages. |
| Pages at the same time | 2 |
| Sitemap files | 10, with a maximum of 3 from `robots.txt` and 5 from one sitemap index |
| Bytes of one sitemap file | 5 MB |
| Page and sitemap URLs in all sitemap files | 50,000 |
| Bytes of one page | 5 MB |

The HTTP server uses its limit of 10 pages also when a client asks for more. The crawl of `eo_audit` has a limit of 25 pages on the HTTP server, and its GEO part has a limit of 10 pages. No option changes these page limits, because they protect a shared server. A local (stdio) server has no page limits. There, a run above 1000 pages needs a confirmation from the user.

The crawl of `eo_audit` sends a maximum of 4 requests at the same time. It stops at 120 s, and the GEO part stops at 60 s.

Thus one `geo_score_site` call on the HTTP server can fetch 10 pages and 10 sitemap files of 5 MB each. Each page can also cause more requests:

- a retry with a browser user agent
- a maximum of 5 redirects
- the llms.txt v2 targets of the page

The site files (`robots.txt`, `llms.txt`, `llms-full.txt`) go one time to each origin, and the firewall probe goes to the start page only. The time limit and a cancellation by the MCP client stop the requests in progress. Thus a `geo_score_site` call takes about 45 s at most.

`EO_AUDIT_MAX_CONCURRENT` counts a site audit as one request, the same as a `geo_score` call. The 30 s limit of the HTTP server applies to the time to receive a request, not to the time of the tool call.

Before you expose the HTTP server to other people, consider these steps:

1. Set a low `EO_AUDIT_MAX_CONCURRENT`. With the default of 4, 4 site audits can send 8 page requests at the same time.
2. Set a rate limit for each client in the reverse proxy.
3. Set the response timeout of the reverse proxy to more than 180 s, the longest `eo_audit` call. A shorter timeout can close the connection before the result.
4. Monitor the outgoing traffic. A remote caller can point the server at a third-party site, and that site sees the requests from your address.

## Limitations

- **No JavaScript rendering.** The server sees the HTML that your server sends. It detects pages that probably need JavaScript (`content.rendering`), but it cannot show what the rendered page contains. Many AI crawlers also read only the HTML from the server.
- **Heuristics, not ground truth.** No answer engine publishes its ranking signals. The checks encode SEO practice and the GEO signals with the best public evidence. The impact levels and the answer crawler weights are expert judgement. A first small calibration against AI citation data found no clear relation yet. Every `geo_score` result says this in `note`.
- **The firewall probe uses crawler user agents.** To detect bot blocks, the server sends requests to the audited page with the user agents of OAI-SearchBot, Claude-SearchBot and PerplexityBot. The probe does not use the IP addresses of those crawlers. A site that verifies crawlers by IP address can give a different result. For this reason, the score does not include the probe result.
- **The page tools can use a browser user agent.** When the page returns HTTP 401 or 403, `geo_score`, `check_page`, `check_meta_og` and `check_structured_data` request the page one more time with a desktop Chrome user agent. The `geo_score` and `check_page` results then have `fetchedAs: "browser"`. The network policy applies to this request too. If the browser request also fails, the `geo_score` report is a partial report. Bot protection can let verified crawlers through. For this reason, the `page.reachable` fix tells you to check Googlebot with URL Inspection in Google Search Console. It also tells you to check Bingbot with URL Inspection in Bing Webmaster Tools. If the crawlers get HTTP 200, the block applies to this tool only. Then run the audit from a network that the site permits.
- **`robots.txt` can also use a browser user agent.** When `robots.txt` returns HTTP 401, 403 or 418, `geo_score` and `check_ai_crawlers` request it one more time with the same browser user agent. The tool uses the second response only when it is a plain-text file with HTTP 200. The result then has `robotsFetchedAs: "browser"`, because real crawlers can get different rules.
- **In stdio mode, it fetches every URL that it receives, and this includes `localhost` and private IPs.** That is on purpose: a coding agent often audits your dev server (`localhost:3000`) before you deploy. The HTTP transport blocks private networks by default (see [Private networks](#private-networks)).

## Browser clients

The server sends no CORS headers, and it does not answer a CORS preflight (`OPTIONS`). Thus a script on a web page cannot call the server. This is on purpose:

- CORS for an origin would let each script on that origin use the tools from your computer. A cross-site scripting bug on that site would be sufficient.
- On loopback, the token is optional, so the `Origin` check is the only gate against a web page.
- A web page that holds the token in a script can lose it to each script on that page.

These clients do not need CORS: Claude Code, Claude Desktop, IDEs, the MCP Inspector in its default proxy mode, and browser extensions. A browser extension sends `Origin: chrome-extension://<id>`, so add that value to `EO_AUDIT_ALLOWED_ORIGINS`. A web application must call the server from its own backend.
