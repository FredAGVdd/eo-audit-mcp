/**
 * The file format of a recorded run. `--save-html <dir>` writes it, and `--from-html <dir>` reads it.
 *
 * - `index.json`: one entry for each response (see `RecordedEntry`).
 * - `meta.json`: the tool version, the date and the CLI arguments of the run (see `RecordedMeta`).
 * - one body file for each response: `0001.html`, `0002.txt`, `0003.bin`. The file has the bytes that the
 *   audit read, without a change of the character encoding.
 */

/** The version of the format. A new version can change the fields. */
export const RECORDING_FORMAT = 1;

export const INDEX_FILE = "index.json";
export const META_FILE = "meta.json";

/** The maximum number of bytes that the recorder keeps of one body. */
export const MAX_RECORDED_BODY_BYTES = 5 * 1024 * 1024;

/**
 * The response headers that the recorder keeps. The audit reads these headers (the edge detection reads
 * the CDN headers). The recorder does not keep `set-cookie`, because it can contain a session value.
 */
export const RECORDED_RESPONSE_HEADERS: readonly string[] = [
  "content-type",
  "location",
  "x-robots-tag",
  "link",
  "cf-mitigated",
  "content-range",
  "content-length",
  "server",
  "cf-ray",
  "x-vercel-id",
  "via",
  "x-datadome",
  "x-datadome-cid",
  "x-iinfo",
  "x-cdn",
  "x-sucuri-id",
  "x-akamai-transformed",
  "akamai-grn",
  "x-amz-cf-id",
  "x-fastly-request-id",
  "x-served-by",
  "x-nf-request-id",
  "x-azure-ref",
];

/** The request headers that can change the response. They are part of the request key. */
export const KEY_REQUEST_HEADERS: readonly string[] = ["user-agent", "range"];

/** The request headers that the recorder never keeps, because they can contain credentials. */
export const SECRET_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "x-goog-api-key",
]);

/** A network error that the recorder saw in place of a response. The replay throws the same error. */
export interface RecordedError {
  /** The error name, for example `TypeError` or `TimeoutError`. */
  name: string;
  message: string;
  /** The `cause.code` of the error, for example `ENOTFOUND`. */
  causeCode?: string;
}

/** One request and its response (or its network error). */
export interface RecordedEntry {
  /** The request key (see `requestKey`). */
  key: string;
  method: string;
  url: string;
  /** The request headers of the key. The recorder keeps no other request headers. */
  requestHeaders: Record<string, string>;
  status: number;
  statusText: string;
  /** The response headers in `RECORDED_RESPONSE_HEADERS`, with lower-case names. */
  headers: Record<string, string>;
  /** The URL of the response after redirects. */
  finalUrl: string;
  redirected: boolean;
  /** The name of the body file, or null when the response has no body. */
  body: string | null;
  /** The number of bytes in the body file. */
  bodyBytes: number;
  /** True when the body file has fewer bytes than the response: the audit stopped the read, or the body is larger than the limit. */
  truncated: boolean;
  /** Set when the request failed with a network error. Then the response fields have no meaning. */
  error?: RecordedError;
  /**
   * True when the request went to an API host (see `API_HOSTS`). The recorder does not keep the response,
   * because it can contain a credential. The replay gives a network error for this entry.
   */
  skipped?: boolean;
}

export interface RecordedIndex {
  format: number;
  entries: RecordedEntry[];
}

export interface RecordedMeta {
  format: number;
  tool: string;
  version: string;
  /** The start time of the run (ISO 8601). */
  recordedAt: string;
  /** The CLI arguments of the run. */
  args: string[];
}

/**
 * The request key: the method, the URL and the request headers that can change the response.
 * Example: `GET https://example.com/ user-agent=GPTBot/1.0 range=bytes=0-65535`.
 */
export function requestKey(method: string, url: string, headers: Record<string, string>): string {
  const parts = [`${method.toUpperCase()} ${url}`];
  for (const name of KEY_REQUEST_HEADERS) {
    const value = headers[name];
    if (value !== undefined) parts.push(`${name}=${value}`);
  }
  return parts.join(" ");
}

/** The fallback key of a request: the method and the URL, without the headers. */
export function urlKey(method: string, url: string): string {
  return `${method.toUpperCase()} ${url}`;
}

/** The facts of a fetch call that the recorder and the replay need. */
export interface RequestFacts {
  method: string;
  url: string;
  /** The request headers in `KEY_REQUEST_HEADERS`, with lower-case names. */
  keyHeaders: Record<string, string>;
  redirect: NonNullable<RequestInit["redirect"]>;
  signal: AbortSignal | null;
}

/** Read the method, the URL and the key headers of a fetch call. */
export function requestFacts(input: string | URL | Request, init?: RequestInit): RequestFacts {
  const request = input instanceof Request ? input : null;
  const url = request ? request.url : String(input);
  const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
  const headers = new Headers(init?.headers ?? request?.headers);
  const keyHeaders: Record<string, string> = {};
  for (const name of KEY_REQUEST_HEADERS) {
    const value = headers.get(name);
    if (value !== null && !SECRET_REQUEST_HEADERS.has(name)) keyHeaders[name] = value;
  }
  return {
    method,
    url,
    keyHeaders,
    redirect: init?.redirect ?? request?.redirect ?? "follow",
    signal: init?.signal ?? request?.signal ?? null,
  };
}

/** The response statuses that cannot have a body (the Fetch standard). */
export const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 103, 204, 205, 304]);

/** The body file extension for a content type: `.html` for HTML, `.txt` for other text, `.bin` for binary data. */
export function bodyExtension(contentType: string): ".html" | ".txt" | ".bin" {
  const ct = contentType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (ct === "text/html" || ct === "application/xhtml+xml") return ".html";
  if (
    ct === "" ||
    ct.startsWith("text/") ||
    ct.endsWith("+xml") ||
    ct.endsWith("+json") ||
    ["application/json", "application/xml", "application/javascript", "application/ecmascript"].includes(ct)
  ) {
    return ".txt";
  }
  return ".bin";
}

/**
 * The API hosts that get credentials from the audit (CrUX, Search Console, OAuth, vendor and log APIs).
 * The recorder does not keep the responses of these hosts.
 */
export const API_HOSTS: ReadonlySet<string> = new Set([
  "chromeuxreport.googleapis.com",
  "searchconsole.googleapis.com",
  "oauth2.googleapis.com",
  "api.anthropic.com",
  "api.cloudflare.com",
]);

/** True when the URL goes to a host in `API_HOSTS`. */
export function isApiHost(url: string): boolean {
  try {
    return API_HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** The query parameters that can contain a credential. The names are lower case; the match ignores the case. */
export const SECRET_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "key",
  "api_key",
  "apikey",
  "access_token",
  "token",
  "sig",
  "signature",
]);

/** The text that replaces a removed credential. */
export const REDACTED = "[REDACTED]";

/**
 * Remove the credentials from a URL: the user name, the password and the values of the query parameters
 * in `SECRET_QUERY_PARAMS`. The function gives a text that is not a URL without a change.
 * When `found` is given, the function adds each removed value to it.
 */
export function scrubUrl(url: string, found?: Set<string>): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if (!/^https?:$/.test(u.protocol)) return url;
  let changed = false;
  if (u.username || u.password) {
    if (found) {
      if (u.username) found.add(decodeURIComponent(u.username));
      if (u.password) found.add(decodeURIComponent(u.password));
    }
    u.username = "";
    u.password = "";
    changed = true;
  }
  // Change the query text directly, so that the sequence and the encoding of the other parameters stay the same.
  if (u.search.length > 1) {
    const parts = u.search.slice(1).split("&").map((part) => {
      const eq = part.indexOf("=");
      const name = eq < 0 ? part : part.slice(0, eq);
      let decoded = name;
      try {
        decoded = decodeURIComponent(name.replace(/\+/g, " "));
      } catch {
        // Keep the raw name.
      }
      if (eq < 0 || !SECRET_QUERY_PARAMS.has(decoded.toLowerCase())) return part;
      const value = part.slice(eq + 1);
      if (value === REDACTED || value === encodeURIComponent(REDACTED)) return part;
      if (found && value) {
        found.add(value);
        try {
          found.add(decodeURIComponent(value.replace(/\+/g, " ")));
        } catch {
          // Keep only the raw value.
        }
      }
      changed = true;
      return `${name}=${REDACTED}`;
    });
    if (changed) u.search = `?${parts.join("&")}`;
  }
  return changed ? u.href.replace(encodeURIComponent(REDACTED), REDACTED) : url;
}

/**
 * Remove the credentials from a text. The function puts `[REDACTED]` in place of each value in `secrets`.
 * It applies `scrubUrl` to each URL, and it removes each `key=` or `token=` value.
 */
export function scrubSecrets(text: string, secrets: Iterable<string> = []): string {
  let out = text;
  for (const s of [...secrets].filter((v) => v.length >= 4).sort((a, b) => b.length - a.length)) {
    out = out.split(s).join(REDACTED);
  }
  out = out.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (m) => scrubUrl(m));
  out = out.replace(/([?&;](?:key|api_key|apikey|access_token|token|sig|signature)=)(?!\[REDACTED\])[^&\s"'<>]+/gi, `$1${REDACTED}`);
  return out;
}
