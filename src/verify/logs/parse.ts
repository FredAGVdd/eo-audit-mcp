import { isIP } from "node:net";
import type { LogFormat, LogRecord } from "../types.js";

/**
 * The access log parser. It reads one line at a time and finds the format of each line:
 * - nginx and Apache `combined` or `common`, with an optional virtual host in front;
 * - JSON lines: Caddy, Cloudflare Logpush, Vercel log drains and generic keys;
 * - the W3C extended log format: AWS CloudFront and IIS.
 *
 * The input can come from an attacker, because each client controls its request line and user
 * agent. The parser ignores long lines, uses only linear scans and never throws.
 */

/** The parser ignores a line that is longer than this number of characters. */
export const MAX_LINE_LENGTH = 16 * 1024;

/** The tokenizer stops after this number of tokens. A combined line uses less than 20. */
const MAX_TOKENS = 64;

/**
 * The state of a W3C log. A `#Fields:` line sets the column order of the lines after it.
 * Use one state for each file or stream.
 */
export interface W3cState {
  fields: string[] | null;
}

export function createW3cState(): W3cState {
  return { fields: null };
}

/**
 * The columns of an AWS CloudFront standard log. The parser uses them for tab-separated lines
 * that start with a date when the log has no `#Fields:` line.
 */
export const CLOUDFRONT_FIELDS: readonly string[] = [
  "date",
  "time",
  "x-edge-location",
  "sc-bytes",
  "c-ip",
  "cs-method",
  "cs(host)",
  "cs-uri-stem",
  "sc-status",
  "cs(referer)",
  "cs(user-agent)",
  "cs-uri-query",
  "cs(cookie)",
  "x-edge-result-type",
  "x-edge-request-id",
  "x-host-header",
  "cs-protocol",
  "cs-bytes",
  "time-taken",
  "x-forwarded-for",
  "ssl-protocol",
  "ssl-cipher",
  "x-edge-response-result-type",
  "cs-protocol-version",
  "fle-status",
  "fle-encrypted-fields",
  "c-port",
  "time-to-first-byte",
  "x-edge-detailed-result-type",
  "sc-content-type",
  "sc-content-len",
  "sc-range-start",
  "sc-range-end",
];

/** Find the format of one line. The result is null for a blank line or a line that no format matches. */
export function detectFormat(line: string, state?: W3cState): LogFormat | null {
  const text = line.trim();
  if (text === "" || text.length > MAX_LINE_LENGTH) return null;
  const first = text.charCodeAt(0);
  if (first === 0x7b /* { */) return "json";
  if (first === 0x23 /* # */) return "w3c";
  if (state?.fields) return "w3c";
  if (text.includes("\t") && looksLikeIsoDate(text.slice(0, 10))) return "w3c";
  if (text.includes("[") && text.includes('"')) return "combined";
  return null;
}

/**
 * Parse one log line. The result is null for a line that is not a request.
 * Examples are a comment, a blank line and a malformed line.
 * A line without an IP address, a path or a valid status also gives null.
 * A `#Fields:` line changes the state.
 */
export function parseLogLine(line: string, state: W3cState): LogRecord | null {
  try {
    if (line.length > MAX_LINE_LENGTH) return null;
    const text = line.trim();
    const format = detectFormat(text, state);
    if (format === "json") return parseJsonLine(text);
    if (format === "w3c") return parseW3cLine(text, state);
    if (format === "combined") return parseCombinedLine(text);
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Shared helpers

/** Make the host lowercase. Remove the port and a dot at the end. The result is null for an empty value. */
export function normalizeHost(value: string | null | undefined): string | null {
  if (!value) return null;
  let host = value.trim().toLowerCase();
  if (host === "" || host === "-") return null;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    host = end > 0 ? host.slice(1, end) : host.slice(1);
  } else {
    const colon = host.indexOf(":");
    // A host with more than one colon is an IPv6 address without brackets. It has no port.
    if (colon >= 0 && host.indexOf(":", colon + 1) < 0) host = host.slice(0, colon);
  }
  while (host.endsWith(".")) host = host.slice(0, -1);
  return host === "" ? null : host;
}

/** Return the IP address, or null when the value is not an IP address. The function removes a port. */
function normalizeIp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ip = value.trim();
  if (ip === "" || ip.length > 64) return null;
  if (isIP(ip)) return ip;
  if (ip.startsWith("[")) {
    const end = ip.indexOf("]");
    const inner = end > 0 ? ip.slice(1, end) : "";
    return isIP(inner) ? inner : null;
  }
  const colon = ip.lastIndexOf(":");
  if (colon > 0) {
    const head = ip.slice(0, colon);
    if (isIP(head) === 4) return head;
  }
  return null;
}

/** Return the status when it is an integer from 100 to 599. Otherwise return null. */
function toStatus(value: unknown): number | null {
  let n: number;
  if (typeof value === "number") n = value;
  else if (typeof value === "string" && /^\d{3}$/.test(value.trim())) n = Number(value.trim());
  else return null;
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : null;
}

/**
 * Make a request path from a path or a full URL. The result starts with "/", or it is null.
 * For a full URL, the result also has the host of the URL.
 */
function toPath(value: unknown): { path: string; host: string | null } | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (raw === "" || raw === "-") return null;
  if (raw.startsWith("/")) return { path: raw, host: null };
  const lower = raw.slice(0, 8).toLowerCase();
  if (lower.startsWith("http://") || lower.startsWith("https://")) {
    try {
      const url = new URL(raw);
      return { path: `${url.pathname || "/"}${url.search}`, host: normalizeHost(url.host) };
    } catch {
      return null;
    }
  }
  return null;
}

/** Decode %XX sequences. A malformed sequence stays as it is. */
export function safeDecode(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    // Decode only the valid sequences that are ASCII. A byte above 0x7f is part of a UTF-8 sequence that is not complete.
    return value.replace(/%([0-7][0-9A-Fa-f])/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
}

function looksLikeIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** Make a date from a number. The function uses the size of the number to find the unit. */
function dateFromNumber(n: number): Date | null {
  if (!Number.isFinite(n) || n <= 0) return null;
  let ms: number;
  if (n >= 1e17) ms = n / 1e6; // nanoseconds
  else if (n >= 1e14) ms = n / 1e3; // microseconds
  else if (n >= 1e11) ms = n; // milliseconds
  else ms = n * 1000; // seconds
  return validDate(new Date(ms));
}

function validDate(d: Date): Date | null {
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Make a date from a JSON value. The value can be a number, a string of digits, an RFC 3339 string or a combined log date. */
function toDate(value: unknown): Date | null {
  if (typeof value === "number") return dateFromNumber(value);
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "" || text.length > 64) return null;
  if (/^\d+(\.\d+)?$/.test(text)) return dateFromNumber(Number(text));
  const clf = parseClfDate(text);
  if (clf) return clf;
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) return null;
  return validDate(new Date(text));
}

const MONTHS: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

/** Parse a combined log date, for example `10/Oct/2026:13:55:36 +0000`. */
export function parseClfDate(value: string): Date | null {
  const m = /^(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?: ([+-])(\d{2}):?(\d{2}))?$/.exec(value.trim());
  if (!m) return null;
  const month = MONTHS[(m[2] ?? "").toLowerCase()];
  if (month === undefined) return null;
  const utc = Date.UTC(Number(m[3]), month, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]));
  const offsetMinutes = m[7] ? (m[7] === "-" ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9])) : 0;
  return validDate(new Date(utc - offsetMinutes * 60_000));
}

/**
 * Split a request line, for example `GET /p?q=1 HTTP/1.1`. The result is null for a malformed
 * line, for example `-` or binary data.
 */
function parseRequestLine(value: string): { path: string; host: string | null } | null {
  const parts = value.split(" ");
  if (parts.length < 2 || parts.length > 3) return null;
  const [method = "", target = ""] = parts;
  if (!/^[A-Z]{3,10}$/.test(method)) return null;
  return toPath(target);
}

// ---------------------------------------------------------------------------------------------
// nginx and Apache: combined and common

type Token = { kind: "word" | "quoted" | "bracket"; text: string };

/**
 * Split a combined log line into tokens. A token is a word, a quoted string or a bracket group.
 * In a quoted string, a backslash escapes the next character. The result is null when a quote
 * or a bracket does not close.
 */
function tokenize(line: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  const n = line.length;
  while (i < n && tokens.length < MAX_TOKENS) {
    const c = line.charCodeAt(i);
    if (c === 0x20 || c === 0x09) {
      i++;
      continue;
    }
    if (c === 0x22 /* " */) {
      let out = "";
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const d = line.charCodeAt(j);
        if (d === 0x5c /* \ */ && j + 1 < n) {
          out += line[j + 1];
          j += 2;
          continue;
        }
        if (d === 0x22) {
          closed = true;
          break;
        }
        out += line[j];
        j++;
      }
      if (!closed) return null;
      tokens.push({ kind: "quoted", text: out });
      i = j + 1;
      continue;
    }
    if (c === 0x5b /* [ */) {
      const end = line.indexOf("]", i + 1);
      if (end < 0) return null;
      tokens.push({ kind: "bracket", text: line.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    let j = i;
    while (j < n) {
      const d = line.charCodeAt(j);
      if (d === 0x20 || d === 0x09) break;
      j++;
    }
    tokens.push({ kind: "word", text: line.slice(i, j) });
    i = j;
  }
  return tokens;
}

function parseCombinedLine(line: string): LogRecord | null {
  const tokens = tokenize(line);
  if (!tokens) return null;
  const at = tokens.findIndex((t) => t.kind === "bracket");
  // Before the date: "ip ident user" or "vhost ip ident user".
  if (at !== 3 && at !== 4) return null;
  if (tokens.slice(0, at).some((t) => t.kind !== "word")) return null;
  const vhost = at === 4 ? tokens[0]?.text : undefined;
  const ip = normalizeIp(tokens[at - 3]?.text);
  if (!ip) return null;
  const request = tokens[at + 1];
  const statusToken = tokens[at + 2];
  if (request?.kind !== "quoted" || statusToken?.kind !== "word") return null;
  const target = parseRequestLine(request.text);
  if (!target) return null;
  const status = toStatus(statusToken.text);
  if (status === null) return null;
  // combined: request status bytes "referer" "user agent". common: request status bytes.
  const ua = tokens[at + 5];
  const userAgent = ua?.kind === "quoted" && ua.text !== "-" ? ua.text : "";
  return {
    time: parseClfDate(tokens[at]?.text ?? ""),
    ip,
    host: normalizeHost(vhost) ?? target.host,
    path: target.path,
    status,
    userAgent,
  };
}

// ---------------------------------------------------------------------------------------------
// JSON lines

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Get a nested value, for example `get(o, "request", "host")`. */
function get(obj: Json, ...keys: string[]): unknown {
  let cur: unknown = obj;
  for (const key of keys) {
    if (!isObject(cur) || !Object.hasOwn(cur, key)) return undefined;
    cur = cur[key];
  }
  return cur;
}

/** Return the first string of a value that is a string or an array of strings. */
function firstString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const s = value.find((v) => typeof v === "string");
    return typeof s === "string" ? s : null;
  }
  return null;
}

/** Find a header in a headers object. The header name is not case-sensitive. */
function header(headers: unknown, name: string): string | null {
  if (!isObject(headers)) return null;
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return firstString(headers[key]);
  }
  return null;
}

function firstOf<T>(values: Array<() => unknown>, convert: (v: unknown) => T | null): T | null {
  for (const read of values) {
    const v = read();
    if (v === undefined || v === null) continue;
    const out = convert(v);
    if (out !== null) return out;
  }
  return null;
}

function parseJsonLine(line: string): LogRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const direct = recordFromObject(parsed);
  if (direct || isSummary(parsed)) return direct;
  // Some exporters put the record in a wrapper object. An example is `vercel logs --json`: `{"type":"request","data":{...}}`.
  // The parser opens one level only.
  for (const key of ["data", "log", "event"]) {
    const inner = parsed[key];
    if (isObject(inner)) return recordFromObject(inner);
  }
  return null;
}

/** True for a summary line of `vercel logs --json`. It is not a request. */
function isSummary(o: Json): boolean {
  return o.type === "summary";
}

function recordFromObject(o: Json): LogRecord | null {
  if (isSummary(o)) return null;
  const proxy = isObject(o.proxy) ? o.proxy : null;
  const request = isObject(o.request) ? o.request : null;

  const ip = firstOf(
    [
      () => proxy?.clientIp,
      () => request?.client_ip,
      () => request?.remote_ip,
      () => request?.remote_addr,
      () => o.ClientIP,
      () => o.client_ip,
      () => o.clientIp,
      () => o.remote_addr,
      () => o.remote_ip,
      () => o.ip,
    ],
    normalizeIp,
  );
  if (!ip) return null;

  let target = firstOf(
    [
      () => proxy?.path,
      () => request?.uri,
      () => o.ClientRequestURI,
      () => {
        const p = o.ClientRequestPath;
        const q = o.ClientRequestQuery;
        if (typeof p !== "string") return undefined;
        return typeof q === "string" && q !== "" ? `${p}${q.startsWith("?") ? "" : "?"}${q}` : p;
      },
      () => o.request_uri,
      () => o.uri,
      () => o.path,
      () => o.url,
      () => o.requestPath,
    ],
    toPath,
  );
  if (!target && typeof o.request === "string") target = parseRequestLine(o.request.trim());
  if (!target) return null;

  const status = firstOf(
    [
      () => proxy?.statusCode,
      () => o.EdgeResponseStatus,
      () => o.status,
      () => o.statusCode,
      () => o.status_code,
      () => o.httpStatus,
      () => o.responseStatusCode,
      () => get(o, "response", "status"),
    ],
    toStatus,
  );
  if (status === null) return null;

  const host =
    firstOf(
      [() => proxy?.host, () => request?.host, () => o.ClientRequestHost, () => target?.host, () => o.host, () => o.requestHostname, () => o.requestHost, () => o.http_host, () => o.hostname],
      (v) => (typeof v === "string" ? normalizeHost(v) : null),
    ) ?? null;

  const userAgent =
    firstOf(
      [
        () => proxy?.userAgent,
        () => header(request?.headers, "user-agent"),
        () => o.ClientRequestUserAgent,
        () => o.user_agent,
        () => o.http_user_agent,
        () => o.userAgent,
        () => o.ua,
        () => o.clientUserAgent,
        () => header(o.headers, "user-agent"),
      ],
      firstString,
    ) ?? "";

  const time = firstOf(
    [
      () => proxy?.timestamp,
      () => o.EdgeStartTimestamp,
      () => o.ts,
      () => o.timestamp,
      () => o["@timestamp"],
      () => o.time,
      () => o.time_iso8601,
      () => o.time_local,
    ],
    toDate,
  );

  return { time, ip, host, path: target.path, status, userAgent: userAgent === "-" ? "" : userAgent };
}

// ---------------------------------------------------------------------------------------------
// W3C extended log format: CloudFront and IIS

function parseW3cLine(line: string, state: W3cState): LogRecord | null {
  if (line.startsWith("#")) {
    if (line.slice(0, 8).toLowerCase() === "#fields:") {
      const fields = line
        .slice(8)
        .trim()
        .split(/[ \t]+/)
        .filter((f) => f !== "")
        .map((f) => f.toLowerCase());
      state.fields = fields.length > 0 ? fields : null;
    }
    return null;
  }
  const tabbed = line.includes("\t");
  const fields = state.fields ?? (tabbed ? CLOUDFRONT_FIELDS : null);
  if (!fields) return null;
  const values = tabbed ? line.split("\t") : line.split(" ");
  // IIS writes a space in a field as "+". CloudFront encodes the fields with %XX.
  const decode = (v: string) => safeDecode(tabbed ? v : v.replace(/\+/g, " "));
  const field = (...names: string[]): string | null => {
    for (const name of names) {
      const at = fields.indexOf(name);
      const v = at >= 0 ? values[at] : undefined;
      if (v !== undefined && v !== "" && v !== "-") return v;
    }
    return null;
  };

  const ip = normalizeIp(field("c-ip"));
  if (!ip) return null;
  const status = toStatus(field("sc-status"));
  if (status === null) return null;
  const stem = field("cs-uri-stem");
  const target = toPath(stem);
  if (!target) return null;
  const query = field("cs-uri-query");
  const path = query ? `${target.path}${query.startsWith("?") ? "" : "?"}${query}` : target.path;

  const date = field("date");
  const clock = field("time");
  let time: Date | null = null;
  if (date && clock && looksLikeIsoDate(date) && /^\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(clock)) {
    time = validDate(new Date(`${date}T${clock}Z`));
  }

  const ua = field("cs(user-agent)");
  return {
    time,
    ip,
    // CloudFront writes the domain of the distribution in cs(Host). x-host-header has the Host header of the viewer.
    host: normalizeHost(field("x-host-header", "cs-host", "cs(host)")) ?? target.host,
    path,
    status,
    userAgent: ua ? decode(ua) : "",
  };
}
