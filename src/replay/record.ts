/**
 * Record each response that the audit gets. `startRecording` replaces the global fetch with a wrapper.
 * The wrapper sends the request with the original fetch and copies the body bytes while the audit reads them.
 * `stop` puts the original fetch back and writes the files (see `format.ts`).
 *
 * The recording must not contain a credential. The recorder removes credentials from the URLs, the
 * `location` header, the text bodies and the CLI arguments (see `scrubUrl` and `scrubSecrets`).
 * It does not keep the responses of the API hosts (see `API_HOSTS`).
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fetchForAgent } from "../net-guard.js";
import { CRUX_ENV } from "../perf/config.js";
import { VERIFY_ENV } from "../verify/config.js";
import { VERSION } from "../version.js";
import {
  INDEX_FILE,
  MAX_RECORDED_BODY_BYTES,
  META_FILE,
  NULL_BODY_STATUSES,
  RECORDED_RESPONSE_HEADERS,
  RECORDING_FORMAT,
  bodyExtension,
  isApiHost,
  requestFacts,
  requestKey,
  type RecordedEntry,
  type RecordedIndex,
  type RecordedMeta,
  scrubSecrets,
  scrubUrl,
} from "./format.js";

/** The environment variables of this server that contain a credential. The recorder removes their values. */
const SECRET_ENV: readonly string[] = [CRUX_ENV, VERIFY_ENV.cloudflareToken, VERIFY_ENV.anthropicKey];

export interface Recording {
  /** Put the original fetch back, and write the body files, `index.json` and `meta.json`. */
  stop(): Promise<void>;
  /** The entries that the recorder has now. */
  readonly entries: readonly RecordedEntry[];
}

export interface RecordOptions {
  /** The CLI arguments of the run, for `meta.json`. */
  args: string[];
  /** The start time of the run. Default: the current time. */
  now?: Date;
  /** The credential values that the recorder removes. Default: the values of the credential variables of this server. */
  secrets?: string[];
}

/** The body bytes of one response, while the audit reads them. */
interface BodyCapture {
  entry: RecordedEntry;
  chunks: Uint8Array[];
  bytes: number;
  done: boolean;
  /** True when the body has more bytes than the recorder keeps. */
  overLimit: boolean;
  written: boolean;
}

/**
 * Replace the global fetch with a recorder. Create the directory first, so that an incorrect
 * directory stops the run before the first request.
 */
export async function startRecording(dir: string, opts: RecordOptions): Promise<Recording> {
  await mkdir(dir, { recursive: true });
  // `original` restores the global fetch at the end. `send` sends the requests: a request can have the
  // guarded dispatcher, an undici `Agent`, and the native fetch of Node cannot use it (see net-guard.ts).
  const original = globalThis.fetch;
  const send = fetchForAgent(original);
  const entries: RecordedEntry[] = [];
  const captures: BodyCapture[] = [];
  const writes: Promise<void>[] = [];
  const recordedAt = (opts.now ?? new Date()).toISOString();
  let count = 0;
  let writeError: unknown = undefined;
  const secrets = new Set<string>((opts.secrets ?? SECRET_ENV.map((n) => process.env[n]?.trim() ?? "")).filter(Boolean));
  const scrub = (url: string): string => scrubUrl(url, secrets);

  const writeBody = (c: BodyCapture): void => {
    if (c.written || c.entry.body === null) return;
    c.written = true;
    c.entry.bodyBytes = c.bytes;
    c.entry.truncated = !c.done || c.overLimit;
    let bytes = concat(c.chunks, c.bytes);
    if (!c.entry.body.endsWith(".bin")) {
      // A text body can contain the request URL with a credential, for example an error message.
      const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      const clean = scrubSecrets(text, secrets);
      if (clean !== text) {
        bytes = new TextEncoder().encode(clean);
        c.entry.bodyBytes = bytes.byteLength;
      }
    }
    // Keep the first write error for `stop()`. A rejection without a handler stops the process.
    writes.push(
      writeFile(join(dir, c.entry.body), bytes).catch((err: unknown) => {
        writeError ??= err;
      }),
    );
    c.chunks = [];
  };

  const recorder = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = requestFacts(input, init);
    const url = scrub(req.url);
    const base = {
      key: requestKey(req.method, url, req.keyHeaders),
      method: req.method,
      url,
      requestHeaders: req.keyHeaders,
    };
    if (isApiHost(req.url)) {
      // Send the request, but keep no part of the response: it can contain a credential or a token.
      entries.push({ ...base, ...emptyResponse(url), skipped: true });
      return original(input, init);
    }
    let res: Response;
    try {
      const hasDispatcher = (init as { dispatcher?: unknown } | undefined)?.dispatcher !== undefined;
      res = await (hasDispatcher ? send : original)(input, init);
    } catch (err) {
      const error = errorFacts(err);
      if (error) error.message = scrubSecrets(error.message, secrets);
      entries.push({ ...base, ...emptyResponse(url), error });
      throw err;
    }
    const headers: Record<string, string> = {};
    for (const name of RECORDED_RESPONSE_HEADERS) {
      const value = res.headers.get(name);
      if (value !== null) headers[name] = name === "location" ? scrubSecrets(scrub(value), secrets) : value;
    }
    const hasBody = res.body !== null && !NULL_BODY_STATUSES.has(res.status);
    count++;
    const entry: RecordedEntry = {
      ...base,
      status: res.status,
      statusText: res.statusText,
      headers,
      finalUrl: res.url ? scrub(res.url) : url,
      redirected: res.redirected,
      body: hasBody ? `${String(count).padStart(4, "0")}${bodyExtension(headers["content-type"] ?? "")}` : null,
      bodyBytes: 0,
      truncated: false,
    };
    entries.push(entry);
    if (!hasBody || !res.body) return res;

    const capture: BodyCapture = { entry, chunks: [], bytes: 0, done: false, overLimit: false, written: false };
    captures.push(capture);
    const reader = res.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (err) {
          writeBody(capture);
          controller.error(err);
          return;
        }
        if (chunk.done) {
          capture.done = true;
          writeBody(capture);
          controller.close();
          return;
        }
        keep(capture, chunk.value);
        controller.enqueue(chunk.value);
      },
      async cancel(reason) {
        writeBody(capture);
        await reader.cancel(reason).catch(() => {});
      },
    });
    const copy = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    // A Response from the constructor has an empty `url` and `redirected: false`. The audit reads the two fields.
    Object.defineProperty(copy, "url", { value: res.url });
    Object.defineProperty(copy, "redirected", { value: res.redirected });
    return copy;
  };

  globalThis.fetch = recorder as typeof fetch;
  let stopped = false;
  return {
    entries,
    async stop() {
      if (stopped) return;
      stopped = true;
      if (globalThis.fetch === recorder) globalThis.fetch = original;
      // A body that the audit did not read to the end gets the bytes that it read.
      for (const c of captures) writeBody(c);
      await Promise.all(writes);
      if (writeError !== undefined) throw writeError;
      // A secret that a later URL showed can be in an earlier text: scrub the index text one more time.
      for (const e of entries) {
        if (e.error) e.error.message = scrubSecrets(e.error.message, secrets);
        if (e.headers["location"] !== undefined) e.headers["location"] = scrubSecrets(e.headers["location"], secrets);
      }
      const index: RecordedIndex = { format: RECORDING_FORMAT, entries };
      const meta: RecordedMeta = { format: RECORDING_FORMAT, tool: "eo-audit-mcp", version: VERSION, recordedAt, args: opts.args.map((a) => scrubSecrets(scrub(a), secrets)) };
      await writeFile(join(dir, INDEX_FILE), `${JSON.stringify(index, null, 2)}\n`);
      await writeFile(join(dir, META_FILE), `${JSON.stringify(meta, null, 2)}\n`);
    },
  };
}

/** Keep the bytes of a chunk, up to `MAX_RECORDED_BODY_BYTES` for each body. */
function keep(c: BodyCapture, value: Uint8Array): void {
  const room = MAX_RECORDED_BODY_BYTES - c.bytes;
  if (room <= 0) {
    c.overLimit = true;
    return;
  }
  const part = value.byteLength > room ? value.slice(0, room) : value.slice();
  if (part.byteLength < value.byteLength) c.overLimit = true;
  c.chunks.push(part);
  c.bytes += part.byteLength;
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function emptyResponse(url: string): Omit<RecordedEntry, "key" | "method" | "url" | "requestHeaders"> {
  return { status: 0, statusText: "", headers: {}, finalUrl: url, redirected: false, body: null, bodyBytes: 0, truncated: false };
}

function errorFacts(err: unknown): RecordedEntry["error"] {
  const e = err as { name?: unknown; message?: unknown; cause?: { code?: unknown } };
  const code = e?.cause?.code;
  return {
    name: typeof e?.name === "string" ? e.name : "Error",
    message: typeof e?.message === "string" ? e.message : String(err),
    ...(typeof code === "string" ? { causeCode: code } : {}),
  };
}
