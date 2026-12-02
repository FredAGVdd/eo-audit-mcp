#!/usr/bin/env node
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_PORT,
  DEFAULT_MAX_CONCURRENT,
  HttpConfigError,
  maxConcurrentFromEnv,
  startHttpServer,
} from "./http-server.js";
import { VERSION, createServer } from "./server.js";
import { loadVerifyConfig } from "./verify/config.js";
import { loadCruxConfig } from "./perf/config.js";

const USAGE = `eo-audit-mcp v${VERSION}

Usage:
  eo-audit-mcp                 Serve MCP on stdio (default).
  eo-audit-mcp --http [options]
                                Serve MCP over Streamable HTTP at POST /mcp.
  eo-audit-mcp check <url> [<url> ...] [options]
                                Audit URLs and give an exit code for CI.
                                For the options, run: eo-audit-mcp check --help
  eo-audit-mcp crawl <url> [options]
                                Crawl a site for classic SEO issues (status codes, redirects, titles, ...).
                                For the options, run: eo-audit-mcp crawl --help
  eo-audit-mcp verify <url> [options]
                                Show what real crawlers got, from access logs and vendor fetches.
                                For the options, run: eo-audit-mcp verify --help

Options:
  --http                        Use the Streamable HTTP transport (stateless).
  --port <n>                    TCP port for --http. Env: PORT. Default: ${DEFAULT_HTTP_PORT}.
  --host <addr>                 Bind address for --http. Env: HOST. Default: ${DEFAULT_HTTP_HOST}.
  --allow-private-networks      Let audits reach private, loopback and link-local addresses.
  -h, --help                    Show this help.

Environment variables (only with --http):
  PORT                          TCP port. The --port option overrides it.
  HOST                          Bind address. The --host option overrides it.
  EO_AUDIT_TOKEN               Bearer token for POST /mcp (32 characters or more). A bind address
                                that is not loopback needs it.
  EO_AUDIT_ALLOWED_ORIGINS     Comma-separated list of permitted Origin header values, for clients
                                that are not browsers. The server sends no CORS headers.
                                Default: none (requests with an Origin header get 403).
  EO_AUDIT_MAX_CONCURRENT      Maximum number of POST /mcp requests at the same time.
                                Default: ${DEFAULT_MAX_CONCURRENT}.

Verified crawler access (only with stdio and the verify command):
  EO_AUDIT_LOG_FILES           Access log files or directories, separated by commas.
  EO_AUDIT_CLOUDFLARE_API_TOKEN, EO_AUDIT_CLOUDFLARE_ZONE_ID
                                Cloudflare GraphQL Analytics (token with Analytics Read).
  EO_AUDIT_ANTHROPIC_API_KEY, EO_AUDIT_ANTHROPIC_MODEL
                                A fetch from Anthropic's network. Your key pays for it.
  EO_AUDIT_GOOGLE_CREDENTIALS, EO_AUDIT_GSC_PROPERTY
                                Google Search Console URL Inspection (service account).
  EO_AUDIT_CRUX_API_KEY        Core Web Vitals of real Chrome users (Chrome UX Report API).
  The values stay on this machine. Reports never contain them.

Network policy:
  stdio                         Audits can reach every address, also localhost.
  --http                        Audits cannot reach private, loopback or link-local addresses,
                                unless you give --allow-private-networks.
`;

function fail(message: string): never {
  console.error(`eo-audit: ${message}\n`);
  console.error(USAGE);
  process.exit(2);
}

// stdout is the MCP channel in stdio mode. Write all human-readable text to stderr.
async function main(): Promise<void> {
  // The `check` subcommand is not a server. It writes its reports to stdout and sets the exit code.
  if (process.argv[2] === "check") {
    const { runCheck } = await import("./cli/check.js");
    process.exitCode = await runCheck(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === "crawl") {
    const { runCrawlCli } = await import("./cli/crawl.js");
    process.exitCode = await runCrawlCli(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === "verify") {
    const { runVerify } = await import("./cli/verify.js");
    process.exitCode = await runVerify(process.argv.slice(3));
    return;
  }

  let values;
  try {
    ({ values } = parseArgs({
      options: {
        http: { type: "boolean", default: false },
        port: { type: "string" },
        host: { type: "string" },
        "allow-private-networks": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  if (values.help) {
    console.error(USAGE);
    return;
  }

  if (!values.http) {
    if (values.port !== undefined || values.host !== undefined || values["allow-private-networks"]) {
      fail("The options --port, --host and --allow-private-networks work only with --http.");
    }
    // Only the stdio transport reads the verified sources: the user runs it on the user's own machine.
    const crux = loadCruxConfig();
    const server = createServer({ verify: loadVerifyConfig(), ...(crux ? { crux } : {}) });
    await server.connect(new StdioServerTransport());
    console.error(`eo-audit MCP server v${VERSION} is ready on stdio`);
    return;
  }

  const portText = values.port ?? process.env.PORT ?? String(DEFAULT_HTTP_PORT);
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port > 65535) fail(`The port must be an integer from 0 to 65535: ${portText}`);
  // An empty --host or HOST is an error. Do not replace it with the default.
  let host = DEFAULT_HTTP_HOST;
  if (values.host !== undefined) host = values.host;
  else if (process.env.HOST !== undefined) host = process.env.HOST;
  if (host.trim() === "") fail("The host must not be empty. Give a bind address, for example 127.0.0.1.");

  let maxConcurrent: number | undefined;
  try {
    maxConcurrent = maxConcurrentFromEnv();
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  let running;
  try {
    running = await startHttpServer({
      port,
      host,
      allowPrivateNetworks: values["allow-private-networks"],
      ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
    });
  } catch (err) {
    if (err instanceof HttpConfigError) fail(err.message);
    throw err;
  }

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.error(`eo-audit received ${signal}. The server stops.`);
    running.close().then(
      () => process.exit(0),
      (err: unknown) => {
        console.error("eo-audit could not stop the server cleanly:", err);
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}

main().catch((err: unknown) => {
  console.error("eo-audit failed to start:", err);
  process.exit(1);
});
