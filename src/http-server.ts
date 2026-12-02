/**
 * Streamable HTTP transport for the MCP server, in stateless mode, with node:http only.
 *
 * Each POST /mcp request gets a new `McpServer` and a new transport. The server keeps no session state.
 * Safety measures for a server on the network:
 * - The default bind address is 127.0.0.1.
 * - Host and Origin checks block DNS-rebinding attacks.
 * - The request body has a 1 MB limit.
 * - A limit applies to the number of POST /mcp requests at the same time, and to the connections.
 * - Timeouts apply to the headers and to the full request.
 * - Outgoing audit requests cannot go to private networks, unless the operator permits it.
 * - A bearer token (EO_AUDIT_TOKEN) protects POST /mcp. A bind address that is not loopback needs the token,
 *   and it cannot have --allow-private-networks.
 * - The server sends no CORS headers. A script on a web page cannot call it (see docs/SECURITY.md).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer as createHttpServer } from "node:http";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FetchContext } from "./http.js";
import { isLoopbackAddress } from "./net-guard.js";
import { HTTP_MAX_SITE_PAGES, VERSION, createServer } from "./server.js";
import { HTTP_MAX_CRAWL_PAGES } from "./tools/eo-audit.js";

export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 3333;
export const MAX_BODY_BYTES = 1024 * 1024;
export const MCP_PATH = "/mcp";
/** The default maximum number of POST /mcp requests at the same time. Env: EO_AUDIT_MAX_CONCURRENT. */
export const DEFAULT_MAX_CONCURRENT = 4;
export const MAX_CONNECTIONS = 256;
export const HEADERS_TIMEOUT_MS = 10_000;
export const REQUEST_TIMEOUT_MS = 30_000;
export const KEEP_ALIVE_TIMEOUT_MS = 5_000;

export interface HttpServerOptions {
  /** TCP port. Use 0 to get a free port from the operating system. Default: 3333. */
  port?: number;
  /** Bind address. Default: 127.0.0.1. */
  host?: string;
  /** Let audits reach loopback, private and link-local addresses. Default: false. */
  allowPrivateNetworks?: boolean;
  /** Permitted values of the Origin header. Default: the list in EO_AUDIT_ALLOWED_ORIGINS. */
  allowedOrigins?: string[];
  /** Log function for human-readable lines. Default: write to stderr. */
  log?: (line: string) => void;
  /** The maximum number of POST /mcp requests at the same time. Default: EO_AUDIT_MAX_CONCURRENT, else 4. */
  maxConcurrent?: number;
  /**
   * The bearer token for POST /mcp, with a minimum of MIN_TOKEN_LENGTH characters. Default: EO_AUDIT_TOKEN.
   * A bind address that is not loopback needs a token.
   */
  token?: string;
}

/** The minimum length of EO_AUDIT_TOKEN. `openssl rand -hex 32` gives 64 characters. */
export const MIN_TOKEN_LENGTH = 32;

/** An incorrect server configuration. The CLI shows the message and stops with exit code 2. */
export class HttpConfigError extends Error {
  override name = "HttpConfigError";
}

/** Read EO_AUDIT_TOKEN. Returns undefined for an empty value. */
export function tokenFromEnv(value = process.env.EO_AUDIT_TOKEN): string | undefined {
  const token = value?.trim();
  return token ? token : undefined;
}

/** Compare the Authorization header with the token in constant time. */
function hasValidToken(header: string | undefined, digest: Buffer): boolean {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  if (!match) return false;
  return timingSafeEqual(createHash("sha256").update(match[1]!).digest(), digest);
}

export interface RunningHttpServer {
  /** The URL of the MCP endpoint, for example http://127.0.0.1:3333/mcp. */
  url: string;
  /** The node:http server. Tests use it to examine the limits and the listeners. */
  server: Server;
  close(): Promise<void>;
}

/** Parse the comma-separated EO_AUDIT_ALLOWED_ORIGINS value. */
export function originsFromEnv(value = process.env.EO_AUDIT_ALLOWED_ORIGINS): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Parse the EO_AUDIT_MAX_CONCURRENT value. Returns undefined for an empty value.
 * Throws `RangeError` when the value is not a positive integer.
 */
export function maxConcurrentFromEnv(value = process.env.EO_AUDIT_MAX_CONCURRENT): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new RangeError(`EO_AUDIT_MAX_CONCURRENT must be a positive integer: ${value}`);
  }
  return n;
}

/**
 * The canonical form of a host name or an IP address, without a port.
 * The function changes letters to lowercase and removes one dot at the end.
 * The WHATWG URL parser normalizes IP addresses: "127.1" becomes "127.0.0.1" and "0:0:0:0:0:0:0:1" becomes "[::1]".
 * Returns null when the text is not a valid host.
 */
export function canonicalHost(host: string): string | null {
  let h = host.trim().toLowerCase();
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (h === "") return null;
  // The URL parser needs brackets around an IPv6 address.
  if (isIP(h) === 6) h = `[${h}]`;
  if (hasUrlDelimiter(h)) return null;
  try {
    return new URL(`http://${h}/`).hostname;
  } catch {
    return null;
  }
}

/** True when `host` is a loopback name or address in any notation (see `canonicalHost`). */
export function isLoopbackHost(host: string): boolean {
  const h = canonicalHost(host);
  if (h === null) return false;
  return h === "localhost" || isLoopbackAddress(h);
}

/**
 * True when a Host header names a loopback host and the given port.
 * The function accepts each loopback form. Case, a dot at the end and brackets do not change the result.
 */
export function isLoopbackHostHeader(header: string, port: number): boolean {
  if (header === "" || hasUrlDelimiter(header)) return false;
  let url: URL;
  try {
    url = new URL(`http://${header}/`);
  } catch {
    return false;
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return false;
  // The URL parser removes the default port 80.
  const headerPort = url.port === "" ? 80 : Number(url.port);
  return headerPort === port && isLoopbackHost(url.hostname);
}

/** True when the text contains a character that ends the host part of a URL, or white space. */
function hasUrlDelimiter(text: string): boolean {
  for (const ch of text) {
    if (ch === "@" || ch === "/" || ch === "\\" || ch === "?" || ch === "#" || ch.trim() === "") return true;
  }
  return false;
}

function formatHost(host: string): string {
  return isIP(host) === 6 ? `[${host}]` : host;
}

/** The address for `listen`: the canonical IP address without brackets, or the host as given. */
function bindAddress(host: string): string {
  const h = canonicalHost(host);
  if (h === null) return host;
  const bare = h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
  return isIP(bare) !== 0 ? bare : host;
}

function sendJson(res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(body)),
    ...headers,
  });
  res.end(body);
}

/** A JSON-RPC error response with no request id. */
function rpcError(res: ServerResponse, status: number, code: number, message: string, headers?: Record<string, string>) {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);
}

class BodyTooLarge extends Error {}

/** Read the request body up to `limit` bytes. Throws `BodyTooLarge` when the body is larger. */
async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) throw new BodyTooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new BodyTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function startHttpServer(opts: HttpServerOptions = {}): Promise<RunningHttpServer> {
  if (opts.host !== undefined && opts.host.trim() === "") throw new TypeError("The host must not be empty.");
  const host = bindAddress(opts.host ?? DEFAULT_HTTP_HOST);
  const requestedPort = opts.port ?? DEFAULT_HTTP_PORT;
  const log = opts.log ?? ((line: string) => console.error(line));
  const allowedOrigins = new Set(opts.allowedOrigins ?? originsFromEnv());
  const maxConcurrent = opts.maxConcurrent ?? maxConcurrentFromEnv() ?? DEFAULT_MAX_CONCURRENT;
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new RangeError(`maxConcurrent must be a positive integer: ${maxConcurrent}`);
  }
  const loopback = isLoopbackHost(host);
  const token = opts.token !== undefined ? opts.token.trim() || undefined : tokenFromEnv();
  if (token !== undefined && token.length < MIN_TOKEN_LENGTH) {
    throw new HttpConfigError(`EO_AUDIT_TOKEN must have a minimum of ${MIN_TOKEN_LENGTH} characters. Make one with: openssl rand -hex 32`);
  }
  if (!loopback && token === undefined) {
    throw new HttpConfigError(
      `The bind address ${host} is not loopback. Set EO_AUDIT_TOKEN, because without a token any computer that can reach the port can use the server.`,
    );
  }
  if (!loopback && opts.allowPrivateNetworks === true) {
    throw new HttpConfigError(
      `--allow-private-networks works only with a loopback bind address. With ${host}, a remote client could use the server to read your internal network.`,
    );
  }
  const tokenDigest = token !== undefined ? createHash("sha256").update(token).digest() : null;

  // Each request gets a server with this context. There is no process-wide network policy.
  const network: FetchContext = { blockPrivateNetworks: opts.allowPrivateNetworks !== true };

  // The value is set after `listen`, because port 0 gets its real port only then.
  let boundPort = -1;
  let active = 0;

  /** Return an error text when the request fails the DNS-rebinding checks, or null when it passes. */
  function rejectReason(req: IncomingMessage): string | null {
    if (loopback && !isLoopbackHostHeader(req.headers.host ?? "", boundPort)) {
      return "The Host header is not permitted.";
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin)) return "The Origin header is not permitted.";
    return null;
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw: string;
    try {
      raw = await readBody(req, MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        rpcError(res, 413, -32600, `The request body is larger than the limit of ${MAX_BODY_BYTES} bytes.`, {
          connection: "close",
        });
        // Stop the upload. Close the socket after the response is sent.
        res.on("finish", () => req.destroy());
        return;
      }
      throw err;
    }

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      rpcError(res, 400, -32700, "Parse error: the request body is not valid JSON.");
      return;
    }

    const server = createServer({ network, maxSitePages: HTTP_MAX_SITE_PAGES, maxCrawlPages: HTTP_MAX_CRAWL_PAGES });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reason = rejectReason(req);
    if (reason) {
      rpcError(res, 403, -32000, `Forbidden: ${reason}`);
      return;
    }

    let path: string;
    try {
      path = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      sendJson(res, 400, { error: "Bad request" });
      return;
    }
    if (path === "/healthz") {
      if (req.method === "GET" || req.method === "HEAD") {
        sendJson(res, 200, { status: "ok", version: VERSION });
      } else {
        sendJson(res, 405, { error: "Method not allowed" }, { allow: "GET, HEAD" });
      }
      return;
    }
    if (path === MCP_PATH) {
      if (tokenDigest !== null && !hasValidToken(req.headers.authorization, tokenDigest)) {
        rpcError(res, 401, -32001, "Unauthorized: send the header Authorization: Bearer <EO_AUDIT_TOKEN>.", {
          "www-authenticate": 'Bearer realm="eo-audit"',
        });
        return;
      }
      if (req.method === "POST") {
        if (active >= maxConcurrent) {
          rpcError(res, 503, -32000, "The server is busy. Try again.", { "retry-after": "1" });
          return;
        }
        active++;
        // The "close" event comes after the response is sent, and also when the connection stops.
        res.once("close", () => {
          active--;
        });
        await handleMcp(req, res);
      } else {
        // Stateless mode has no SSE stream (GET) and no session to end (DELETE).
        rpcError(res, 405, -32000, "Method not allowed. This server accepts only POST.", { allow: "POST" });
      }
      return;
    }
    sendJson(res, 404, { error: "Not found" });
  }

  const httpServer = createHttpServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      log(`eo-audit HTTP request failed: ${err instanceof Error ? err.message : String(err)}`);
      rpcError(res, 500, -32603, "Internal server error.");
    });
  });

  httpServer.maxConnections = MAX_CONNECTIONS;
  httpServer.headersTimeout = HEADERS_TIMEOUT_MS;
  httpServer.requestTimeout = REQUEST_TIMEOUT_MS;
  httpServer.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  httpServer.on("clientError", (err: NodeJS.ErrnoException, socket: Duplex) => {
    if (err.code === "ECONNRESET" || !socket.writable) {
      socket.destroy();
      return;
    }
    const status = err.code === "ERR_HTTP_REQUEST_TIMEOUT" ? "408 Request Timeout" : "400 Bad Request";
    socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(requestedPort, host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
  // A permanent listener. Without it, an error such as EMFILE stops the process.
  httpServer.on("error", (err: Error) => log(`eo-audit HTTP server error: ${err.message}`));

  const address = httpServer.address();
  const port = typeof address === "object" && address ? address.port : requestedPort;
  boundPort = port;
  const url = `http://${formatHost(host)}:${port}${MCP_PATH}`;

  log(`eo-audit MCP server v${VERSION} is ready on ${url}`);
  log(
    network.blockPrivateNetworks
      ? "Network policy: audits cannot reach private, loopback or link-local addresses."
      : "Network policy: audits can reach private, loopback and link-local addresses (--allow-private-networks).",
  );
  if (tokenDigest !== null) log("Authentication: POST /mcp needs the bearer token of EO_AUDIT_TOKEN.");
  if (!loopback) {
    log(`Warning: the server listens on ${host}, not on loopback. The server does not check the Host header. Use HTTPS in front of it, because the token is in each request.`);
  }
  if (allowedOrigins.size > 0) log(`Permitted Origin values: ${[...allowedOrigins].join(", ")}`);

  return {
    url,
    server: httpServer,
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
        httpServer.closeAllConnections();
      }),
  };
}
