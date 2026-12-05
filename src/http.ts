/**
 * A thin HTTP layer on top of the built-in fetch of Node.
 *
 * Each failure mode becomes an `AuditError` with a stable `code`. The MCP layer
 * returns it as a structured tool error, and the server does not crash.
 */

import { findBlocked, findDnsFailure, guardedDispatcher, guardedFetch, isBlockedHost } from "./net-guard.js";
import { VERSION } from "./version.js";
import { detectEdge, type EdgeName } from "./crawlers/edge.js";

export const USER_AGENT = `eo-audit-mcp/${VERSION} (+https://github.com/FredAGVdd/eo-audit-mcp)`;

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

export type AuditErrorCode =
  | "INVALID_URL"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "HTTP_ERROR"
  | "NOT_HTML"
  | "TOO_LARGE"
  /**
   * The URL (or a redirect hop) has an IP-literal host on a private, loopback or link-local network,
   * and the context blocks private networks. A blocked DNS name gives NETWORK_ERROR (see `unreachableError`).
   */
  | "BLOCKED_ADDRESS"
  /** The caller stopped the request with `FetchContext.signal` (for example the time limit of a site audit). */
  | "ABORTED"
  /** The deny list of a crawl matches the start URL. The crawl does not fetch a URL of the deny list. */
  | "DENIED_URL";

/** The details of an AuditError. Each code sets the fields that apply to it. */
export interface AuditErrorDetails {
  /** The URL of the failed request, after redirects when the server sent some. */
  url?: string;
  /** The input that was not a valid URL (INVALID_URL). */
  input?: string;
  /** The host that the network policy blocked or that was unreachable. */
  host?: string;
  /** A machine-readable reason, for example TOO_MANY_REDIRECTS. */
  reason?: string;
  /** The HTTP status (HTTP_ERROR). */
  status?: number;
  /** The content type of the response (NOT_HTML). */
  contentType?: string;
  /** The size limit in bytes (TOO_LARGE). */
  maxBytes?: number;
  /** The timeout in ms (TIMEOUT). */
  timeoutMs?: number;
}

export class AuditError extends Error {
  constructor(
    public readonly code: AuditErrorCode,
    message: string,
    public readonly details: AuditErrorDetails = {},
  ) {
    super(message);
    this.name = "AuditError";
  }

  toJSON() {
    return { code: this.code, message: this.message, ...this.details };
  }
}

/**
 * Per-call network settings. The server creates one context and passes it to every tool, so
 * two servers in one process (or two tests) cannot change each other's policy.
 * There is no global policy: a call without a context can reach every address.
 */
export interface FetchContext {
  /**
   * Reject loopback, private (RFC 1918), link-local, CGNAT and other non-public targets at each
   * redirect hop. Default: false, because an audit of `localhost` is a core use case for stdio.
   * The HTTP transport sets it to true, unless the operator gives --allow-private-networks.
   */
  blockPrivateNetworks?: boolean;
  /** When this signal aborts, each request in progress stops with the error code ABORTED. */
  signal?: AbortSignal;
}

export interface FetchOptions extends FetchContext {
  timeoutMs?: number;
  maxBytes?: number;
  accept?: string;
  /** The User-Agent header. Default: `USER_AGENT`. The bot probe uses the user agents of crawlers. */
  userAgent?: string;
  /** Keep the first `maxBytes` and do not fail with TOO_LARGE (robots.txt, RFC 9309 §2.5). */
  truncate?: boolean;
}

export interface FetchResult {
  /** The requested URL (normalized). */
  url: string;
  /** The URL after redirects. */
  finalUrl: string;
  status: number;
  contentType: string;
  /** The `X-Robots-Tag` response header, if present. */
  xRobotsTag: string | null;
  /** The `Link` response header (RFC 8288), if present. llms.txt v2 uses it for `alternate` / `describedby`. */
  linkHeader: string | null;
  /** The `cf-mitigated` response header, if present. Cloudflare sets it to `challenge` for a challenge page. */
  cfMitigated: string | null;
  /** The CDN or bot protection service that the response headers identify (see `detectEdge`). Null or absent when unknown. */
  edge?: EdgeName | null;
  body: string;
  /** True when `truncate` is set and the response is larger than `maxBytes`. `body` then has only the first `maxBytes`. */
  truncated?: boolean;
}

/**
 * Normalize user or agent input to an absolute http(s) URL.
 * A bare host (`example.com/page`) gets https, or http for a loopback host.
 */
export function normalizeUrl(input: string): URL {
  const raw = input.trim();
  if (!raw) throw new AuditError("INVALID_URL", "URL is empty.");
  // `example.com:8443` / `localhost:3000` are host:port, not a scheme. Only `scheme://` or a
  // known opaque scheme counts as an explicit scheme.
  const hasScheme =
    /^[a-z][a-z\d+.-]*:\/\//i.test(raw) || /^(https?|mailto|javascript|data|file|tel|about|blob):/i.test(raw);
  // Local dev servers almost never use TLS. Use http for loopback hosts.
  const isLoopback = /^(localhost|[\w-]+\.localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0|\[::1\])(?=[:/?#]|$)/i.test(raw);
  const withScheme = hasScheme ? raw : `${isLoopback ? "http" : "https"}://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new AuditError("INVALID_URL", `Not a valid URL: ${input}`, { input });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AuditError("INVALID_URL", `Only http(s) URLs work. This URL uses ${url.protocol}`, { input });
  }
  if (!url.hostname) throw new AuditError("INVALID_URL", `URL has no host: ${input}`, { input });
  if (url.username || url.password) {
    // Do not echo the input: it contains a credential.
    throw new AuditError("INVALID_URL", "The server does not accept URLs with embedded credentials (user:pass@host).");
  }
  return url;
}

/** Fetch a URL as text with a timeout and a hard size limit. This function throws only `AuditError`. */
export async function fetchText(input: string | URL, opts: FetchOptions = {}): Promise<FetchResult> {
  const url = typeof input === "string" ? normalizeUrl(input) : input;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

  let res: Response;
  // The URL of the last request. A stub Response can have an empty `url`.
  let lastUrl = url;
  try {
    const headers = {
      "user-agent": opts.userAgent ?? USER_AGENT,
      accept: opts.accept ?? "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
    };
    if (opts.blockPrivateNetworks === true) {
      ({ res, lastUrl } = await fetchGuarded(url, signal, headers));
    } else {
      res = await fetch(url, { redirect: "follow", signal, headers });
    }
  } catch (err) {
    if (err instanceof AuditError) throw err;
    throw toNetworkError(err, url, timeoutMs, opts.signal);
  }

  const contentType = res.headers.get("content-type") ?? "";
  const declared = Number(res.headers.get("content-length"));
  if (!opts.truncate && Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    // `url` in the details is the URL after redirects, so that callers (geo_score) use the final origin.
    throw new AuditError("TOO_LARGE", `The response is ${declared} bytes. The limit is ${maxBytes} bytes.`, {
      url: res.url || lastUrl.href,
      maxBytes,
    });
  }

  let bytes: Uint8Array;
  let truncated = false;
  try {
    ({ bytes, truncated } = await readCapped(res, maxBytes, new URL(res.url || lastUrl.href), opts.truncate ?? false));
  } catch (err) {
    if (err instanceof AuditError) throw err;
    throw toNetworkError(err, url, timeoutMs, opts.signal);
  }

  return {
    url: url.href,
    finalUrl: res.url || lastUrl.href,
    status: res.status,
    contentType,
    xRobotsTag: res.headers.get("x-robots-tag"),
    linkHeader: res.headers.get("link"),
    cfMitigated: res.headers.get("cf-mitigated"),
    edge: detectEdge(res.headers),
    body: decode(bytes, contentType),
    ...(truncated ? { truncated } : {}),
  };
}

/** The maximum number of redirects that `fetchGuarded` follows. */
export const MAX_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetch with the private-network policy. The function follows redirects itself (a maximum of
 * `MAX_REDIRECTS`) and checks the host of each hop before the request. An IP-literal host gets a
 * check here. The guarded dispatcher checks the address of a DNS host when the socket connects.
 * One timeout signal applies to all hops and to the body.
 */
/**
 * Fetch with the network guard: the host of each redirect hop must not be a blocked address. Other
 * modules that need custom headers or raw bytes (the og:image check) use this function, so that
 * all requests share one guard. It throws an AuditError when the guard blocks a hop.
 */
export async function fetchGuarded(
  start: URL,
  signal: AbortSignal,
  headers: Record<string, string>,
): Promise<{ res: Response; lastUrl: URL }> {
  const init = {
    redirect: "manual" as const,
    signal,
    headers,
    // The undici package and the fetch of Node use different type declarations for the same class.
    dispatcher: guardedDispatcher() as unknown as RequestInit["dispatcher"],
  };
  let hop = start;
  for (let redirects = 0; ; redirects++) {
    if (isBlockedHost(hop.hostname)) throw blockedError(hop);
    let res: Response;
    try {
      res = await guardedFetch(hop, init);
    } catch (err) {
      // A blocked DNS name and a DNS name that does not resolve give the same error,
      // so the error does not tell which internal names exist.
      if (findBlocked(err) || findDnsFailure(err)) throw unreachableError(hop);
      throw err;
    }
    const location = res.headers.get("location");
    if (!REDIRECT_STATUSES.has(res.status) || location === null) return { res, lastUrl: hop };
    await res.body?.cancel().catch(() => {});
    if (redirects >= MAX_REDIRECTS) {
      throw new AuditError("NETWORK_ERROR", `Could not fetch ${start.href}: more than ${MAX_REDIRECTS} redirects.`, {
        url: start.href,
        reason: "TOO_MANY_REDIRECTS",
      });
    }
    let next: URL;
    try {
      next = new URL(location, hop);
    } catch {
      throw new AuditError("NETWORK_ERROR", `Could not fetch ${start.href}: the redirect target is not a valid URL.`, {
        url: start.href,
        reason: "INVALID_REDIRECT",
      });
    }
    if (next.protocol !== "http:" && next.protocol !== "https:") {
      throw new AuditError("NETWORK_ERROR", `Could not fetch ${start.href}: the redirect target is not http(s).`, {
        url: start.href,
        reason: "INVALID_REDIRECT",
      });
    }
    if (next.username || next.password) {
      // Do not echo the redirect target: it contains a credential.
      throw new AuditError(
        "INVALID_URL",
        "A redirect target contains credentials (user:pass@host). The server does not follow it.",
      );
    }
    hop = next;
  }
}

/** The message gives only the hostname of the hop. It does not give the resolved address. */
function blockedError(hop: URL): AuditError {
  return new AuditError(
    "BLOCKED_ADDRESS",
    `The network policy blocks private networks. The host ${hop.hostname} is on a private, loopback or reserved network.`,
    { url: hop.href, host: hop.hostname },
  );
}

/** The reason in the details of `unreachableError`. */
export const UNREACHABLE_REASON = "unreachable or blocked by the network policy";

/**
 * The error for a DNS name that does not resolve or that resolves to a blocked address.
 * The two cases give the same code, message and details.
 */
function unreachableError(hop: URL): AuditError {
  return new AuditError("NETWORK_ERROR", `Could not reach ${hop.hostname}.`, {
    url: hop.href,
    host: hop.hostname,
    reason: UNREACHABLE_REASON,
  });
}

/**
 * Fetch a page that must be a successful HTML document.
 * Throws `HTTP_ERROR` for 4xx/5xx and `NOT_HTML` for other content types.
 */
export async function fetchHtml(input: string, opts: FetchOptions = {}): Promise<FetchResult> {
  const res = await fetchText(input, opts);
  if (res.status >= 400) {
    throw new AuditError("HTTP_ERROR", `The server responded with HTTP ${res.status}.`, {
      url: res.finalUrl,
      status: res.status,
    });
  }
  if (!isHtml(res.contentType, res.body)) {
    throw new AuditError("NOT_HTML", `The URL did not return an HTML page. The content type is "${res.contentType || "unknown"}".`, {
      url: res.finalUrl,
      contentType: res.contentType,
    });
  }
  return res;
}

/** A current desktop Chrome user agent. Used only when a page refuses the tool's own user agent. */
export const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

/** Statuses after which a second request with a browser user agent makes sense. */
const RETRY_AS_BROWSER: ReadonlySet<number> = new Set([401, 403]);

/** A page response. `fetchedAs` is "browser" when the server used BROWSER_USER_AGENT. `retriedFrom` is the refused status. */
export type PageResult = FetchResult & { fetchedAs?: "default" | "browser"; retriedFrom?: number };

/**
 * Fetch an HTML page like `fetchHtml`. When the server refuses the tool's user agent (HTTP 401 or 403),
 * send the request again with BROWSER_USER_AGENT. All tools that read a page use this function, so
 * they agree about the page. When the second request also fails, the function throws the first error.
 */
export async function fetchPage(input: string, opts: FetchOptions = {}): Promise<PageResult> {
  try {
    return await fetchHtml(input, opts);
  } catch (first) {
    const status = first instanceof AuditError ? first.details.status : undefined;
    if (!(first instanceof AuditError) || first.code !== "HTTP_ERROR" || status === undefined || !RETRY_AS_BROWSER.has(status)) throw first;
    try {
      return { ...(await fetchHtml(input, { ...opts, userAgent: BROWSER_USER_AGENT })), fetchedAs: "browser", retriedFrom: status };
    } catch {
      throw first;
    }
  }
}

export function isHtml(contentType: string, body: string): boolean {
  const ct = contentType.toLowerCase();
  if (ct.includes("text/html") || ct.includes("application/xhtml+xml")) return true;
  // Some servers do not send the header. Examine the start of the body.
  return ct === "" && looksLikeHtml(body);
}

export function looksLikeHtml(body: string): boolean {
  return /^\s*(<!doctype html|<html[\s>]|<head[\s>])/i.test(body.slice(0, 1024));
}

async function readCapped(
  res: Response,
  maxBytes: number,
  url: URL,
  truncate: boolean,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > maxBytes) {
      await reader.cancel().catch(() => {});
      if (!truncate) {
        throw new AuditError("TOO_LARGE", `The response exceeded the ${maxBytes}-byte limit.`, {
          url: url.href,
          maxBytes,
        });
      }
      chunks.push(value.subarray(0, maxBytes - total));
      total = maxBytes;
      truncated = true;
      break;
    }
    total += value.byteLength;
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return { bytes: out, truncated };
}

/** Charset precedence (simplified WHATWG): BOM → Content-Type → `<meta charset>` in the first 1 KB → UTF-8. */
export function decode(bytes: Uint8Array, contentType: string): string {
  const charset = sniffBom(bytes) ?? headerCharset(contentType) ?? metaCharset(bytes) ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function sniffBom(b: Uint8Array): string | null {
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return "utf-8";
  if (b[0] === 0xfe && b[1] === 0xff) return "utf-16be";
  if (b[0] === 0xff && b[1] === 0xfe) return "utf-16le";
  return null;
}

function headerCharset(contentType: string): string | null {
  return /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? null;
}

/**
 * `<meta charset>` / `<meta http-equiv content="…; charset=…">` in the first 1 KB.
 * Find each `<meta …>` tag with indexOf, not with `/<meta[^>]+charset…/`. That regex
 * backtracks quadratically on runs of unclosed `<meta`.
 */
export function metaCharset(bytes: Uint8Array): string | null {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 1024)).toLowerCase();
  let from = 0;
  for (;;) {
    const start = head.indexOf("<meta", from);
    if (start < 0) return null;
    const end = head.indexOf(">", start);
    const tag = head.slice(start, end < 0 ? head.length : end);
    const at = tag.indexOf("charset");
    if (at >= 0) {
      const m = /^charset\s*=\s*["']?([\w-]+)/.exec(tag.slice(at));
      if (m?.[1]) return m[1];
    }
    if (end < 0) return null;
    from = end + 1;
  }
}

function toNetworkError(err: unknown, url: URL, timeoutMs: number, caller?: AbortSignal): AuditError {
  if (caller?.aborted) {
    return new AuditError("ABORTED", `The request to ${url.href} stopped, because the caller cancelled it.`, { url: url.href });
  }
  const name = (err as { name?: string })?.name;
  if (name === "TimeoutError" || name === "AbortError") {
    return new AuditError("TIMEOUT", `The request to ${url.href} timed out after ${timeoutMs} ms.`, {
      url: url.href,
      timeoutMs,
    });
  }
  const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
  const reason = cause?.code ?? cause?.message ?? (err as Error)?.message ?? String(err);
  return new AuditError("NETWORK_ERROR", `Could not fetch ${url.href}: ${reason}`, { url: url.href, reason });
}
