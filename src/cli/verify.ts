/**
 * The `verify` subcommand: what real crawlers got from a site.
 *
 * It uses the same sources as the `verify_crawler_access` tool (environment variables), and two
 * more sources for the command line: `--log-file` and `--stdin`. With `--stdin`, a user can pipe
 * the logs of any host into the command, for example from a CLI of the host or over SSH.
 */

import { parseArgs } from "node:util";
import { normalizeUrl } from "../http.js";
import { VERSION } from "../version.js";
import { loadVerifyConfig, type VerifyConfig } from "../verify/config.js";
import { streamLogSource } from "../verify/logs/file-source.js";
import type { LogSource } from "../verify/types.js";
import { DEFAULT_LOG_DAYS, MAX_LOG_DAYS, renderVerifyMarkdown, verifyCrawlerAccess, type VerifyReport } from "../tools/verify-crawler-access.js";

export const VERIFY_USAGE = `eo-audit-mcp verify v${VERSION}

Show what real search and AI crawlers got from a site. The command verifies each crawler request
by the IP lists of the vendor. It can also ask a vendor to fetch the page from its own network.

Usage:
  eo-audit-mcp verify <url> [options]

Options:
  --log-file <path>             An access log file or directory. You can give it more than one time.
                                Formats: nginx, Apache, Caddy, IIS, CloudFront, Cloudflare Logpush,
                                Vercel log drains, JSON lines. Gzip files are OK.
  --stdin                       Read access log lines from standard input, for example:
                                  ssh web1 cat /var/log/nginx/access.log | eo-audit-mcp verify <url> --stdin
                                  vercel logs --json | eo-audit-mcp verify <url> --stdin
  --days <1-${MAX_LOG_DAYS}>                  The number of days to examine. Default: ${DEFAULT_LOG_DAYS}.
  --path-prefix <path>          Examine only the paths that start with this prefix.
  --json                        Write the report as JSON.
  -h, --help                    Show this help.

The environment variables of the MCP server also apply (EO_AUDIT_LOG_FILES,
EO_AUDIT_CLOUDFLARE_API_TOKEN, EO_AUDIT_ANTHROPIC_API_KEY, EO_AUDIT_GOOGLE_CREDENTIALS, ...).
Run eo-audit-mcp --help for the list. The values stay on this machine.

Exit codes:
  0  No verified crawler is blocked.
  1  A verified crawler is blocked, or a vendor fetch found a block.
  2  Incorrect arguments.
`;

export interface VerifyIo {
  stdout: (text: string) => Promise<void>;
  stderr: (text: string) => Promise<void>;
  stdin?: NodeJS.ReadableStream;
  env?: NodeJS.ProcessEnv;
}

function writer(stream: NodeJS.WriteStream): (text: string) => Promise<void> {
  return (text) => new Promise((resolve, reject) => stream.write(text, (err) => (err ? reject(err) : resolve())));
}

const defaultIo = (): VerifyIo => ({ stdout: writer(process.stdout), stderr: writer(process.stderr), stdin: process.stdin });

/** True when the report shows a block of a real crawler. */
export function hasVerifiedBlock(r: VerifyReport): boolean {
  const logBlock = r.logs.some((l) => l.report?.crawlers.some((c) => c.verdict === "blocked" || c.verdict === "partly-blocked"));
  const anthropic = r.vendorFetch.anthropic?.outcome === "http-error";
  const g = r.vendorFetch.google;
  const google = g !== undefined && "interpretation" in g && g.interpretation === "blocked-access";
  return logBlock || anthropic || google;
}

/** Run the `verify` subcommand. Returns the exit code. */
export async function runVerify(argv: string[], io: VerifyIo = defaultIo()): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        "log-file": { type: "string", multiple: true },
        stdin: { type: "boolean", default: false },
        days: { type: "string" },
        "path-prefix": { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (err) {
    await io.stderr(`eo-audit verify: ${err instanceof Error ? err.message : String(err)}\n\n${VERIFY_USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    await io.stdout(VERIFY_USAGE);
    return 0;
  }
  const url = positionals[0]?.trim();
  if (!url || positionals.length > 1) {
    await io.stderr(`eo-audit verify: Give one URL.\n\n${VERIFY_USAGE}`);
    return 2;
  }
  // An incorrect URL is an incorrect argument (exit 2). Exit 1 is only for a verified block.
  try {
    normalizeUrl(url);
  } catch (err) {
    await io.stderr(`eo-audit verify: ${err instanceof Error ? err.message : String(err)}\n\n${VERIFY_USAGE}`);
    return 2;
  }
  let days: number | undefined;
  if (values.days !== undefined) {
    days = Number(values.days);
    if (!/^\d{1,2}$/.test(values.days.trim()) || days < 1 || days > MAX_LOG_DAYS) {
      await io.stderr(`eo-audit verify: The value of --days must be a whole number from 1 to ${MAX_LOG_DAYS}.\n`);
      return 2;
    }
  }

  const config: VerifyConfig = loadVerifyConfig(io.env ?? process.env);
  const files = values["log-file"] ?? [];
  if (files.length > 0) config.logFiles = [...(config.logFiles ?? []), ...files];
  const extraSources: LogSource[] = [];
  if (values.stdin) {
    if (!io.stdin) {
      await io.stderr("eo-audit verify: Standard input is not available.\n");
      return 2;
    }
    extraSources.push(streamLogSource(io.stdin, "stdin"));
  }

  const report = await verifyCrawlerAccess(url, {}, config, {
    ...(days !== undefined ? { days } : {}),
    ...(values["path-prefix"] ? { pathPrefix: values["path-prefix"] } : {}),
    extraSources,
  });
  await io.stdout(values.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderVerifyMarkdown(report)}\n`);
  return hasVerifiedBlock(report) ? 1 : 0;
}
