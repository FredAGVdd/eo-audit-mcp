/**
 * Replay a recorded run offline. `startReplay` replaces the global fetch with a function that gives the
 * recorded responses (see `format.ts`). A request without a recorded response gets a network error, so a
 * replay does not use the network and gives the same result each time.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  INDEX_FILE,
  META_FILE,
  NULL_BODY_STATUSES,
  RECORDING_FORMAT,
  requestFacts,
  requestKey,
  scrubUrl,
  urlKey,
  type RecordedEntry,
  type RecordedIndex,
  type RecordedMeta,
} from "./format.js";

/** The `cause.code` of the network error for a request without a recorded response. */
export const NOT_RECORDED = "NOT_RECORDED";

/** The maximum number of redirects that the replay follows for a request with `redirect: "follow"`. */
const MAX_REPLAY_REDIRECTS = 20;

/** A recorded run that cannot be read: a missing directory, a missing file or an incorrect format. */
export class ReplayLoadError extends Error {
  override name = "ReplayLoadError";
}

export interface Replay {
  /** Put the original fetch back. */
  stop(): void;
  /** The data of `meta.json`, or null when the directory has no `meta.json`. */
  readonly meta: RecordedMeta | null;
  /** The requests that had no recorded response, in the sequence of the calls. */
  readonly misses: readonly string[];
}

interface LoadedEntry {
  entry: RecordedEntry;
  body: Uint8Array | null;
}

/** Read `index.json`, `meta.json` and the body files of a recorded run. */
export async function loadRecording(dir: string): Promise<{ entries: LoadedEntry[]; meta: RecordedMeta | null }> {
  let index: RecordedIndex;
  try {
    index = JSON.parse(await readFile(join(dir, INDEX_FILE), "utf8")) as RecordedIndex;
  } catch (err) {
    throw new ReplayLoadError(`Cannot read ${join(dir, INDEX_FILE)}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (index?.format !== RECORDING_FORMAT || !Array.isArray(index.entries)) {
    throw new ReplayLoadError(`${join(dir, INDEX_FILE)} is not a recorded run of format ${RECORDING_FORMAT}.`);
  }
  const entries: LoadedEntry[] = [];
  for (const entry of index.entries) {
    let body: Uint8Array | null = null;
    if (entry.body !== null && !entry.error && !entry.skipped) {
      // Only a plain file name: a name with a path separator could read a file outside the directory.
      if (/[\\/]|^\.\.?$/.test(entry.body)) throw new ReplayLoadError(`The body file name is not a plain file name: ${entry.body}`);
      try {
        body = new Uint8Array(await readFile(join(dir, entry.body)));
      } catch (err) {
        throw new ReplayLoadError(`Cannot read the body file ${entry.body}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    entries.push({ entry, body });
  }
  let meta: RecordedMeta | null = null;
  try {
    meta = JSON.parse(await readFile(join(dir, META_FILE), "utf8")) as RecordedMeta;
  } catch {
    meta = null;
  }
  return { entries, meta };
}

/**
 * Replace the global fetch with the recorded responses of `dir`. The lookup uses the request key first
 * (the method, the URL, the user agent and the range). When no entry has that key, it uses the method and the URL.
 * When many entries have the same key, the replay gives them in the recorded sequence, and then the last one again.
 */
export async function startReplay(dir: string): Promise<Replay> {
  const { entries, meta } = await loadRecording(dir);
  const byKey = group(entries, (e) => e.entry.key);
  const byUrl = group(entries, (e) => urlKey(e.entry.method, e.entry.url));
  const used = new Map<string, number>();
  const misses: string[] = [];

  const take = (map: Map<string, LoadedEntry[]>, key: string): LoadedEntry | undefined => {
    const list = map.get(key);
    if (!list || list.length === 0) return undefined;
    const n = used.get(key) ?? 0;
    used.set(key, n + 1);
    return list[Math.min(n, list.length - 1)];
  };

  // The recorder removed the credentials from the URLs. Remove them from the request URL in the same way.
  const lookup = (method: string, url: string, keyHeaders: Record<string, string>): LoadedEntry | undefined => {
    const clean = scrubUrl(url);
    return take(byKey, requestKey(method, clean, keyHeaders)) ?? take(byUrl, urlKey(method, clean));
  };

  const original = globalThis.fetch;
  const replay = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = requestFacts(input, init);
    if (req.signal?.aborted) throw req.signal.reason;
    let url = req.url;
    for (let hop = 0; ; hop++) {
      const found = lookup(req.method, url, req.keyHeaders);
      if (!found) {
        misses.push(requestKey(req.method, scrubUrl(url), req.keyHeaders));
        throw notRecorded(req.method, scrubUrl(url));
      }
      const { entry } = found;
      // The recorder did not keep the response of an API host.
      if (entry.skipped) throw notRecorded(req.method, scrubUrl(url));
      if (entry.error) throw recordedError(entry.error);
      const location = entry.headers["location"];
      // The recorder saw each redirect hop when the audit followed the redirects itself (redirect: "manual").
      // A request with redirect: "follow" gets the target of the redirect.
      if (req.redirect === "follow" && location !== undefined && entry.status >= 300 && entry.status < 400 && hop < MAX_REPLAY_REDIRECTS) {
        url = new URL(location, url).href;
        continue;
      }
      return toResponse(found, hop > 0 ? url : null);
    }
  };

  globalThis.fetch = replay as typeof fetch;
  return {
    meta,
    misses,
    stop() {
      if (globalThis.fetch === replay) globalThis.fetch = original;
    },
  };
}

function group(entries: LoadedEntry[], keyOf: (e: LoadedEntry) => string): Map<string, LoadedEntry[]> {
  const map = new Map<string, LoadedEntry[]>();
  for (const e of entries) {
    const key = keyOf(e);
    const list = map.get(key);
    if (list) list.push(e);
    else map.set(key, [e]);
  }
  return map;
}

/** Make a Response from an entry. `redirectedTo` is the URL after the redirects that the replay followed. */
function toResponse({ entry, body }: LoadedEntry, redirectedTo: string | null): Response {
  const nullBody = NULL_BODY_STATUSES.has(entry.status);
  const bytes = nullBody ? null : (body ?? new Uint8Array());
  const res = new Response(bytes, { status: entry.status, statusText: entry.statusText, headers: entry.headers });
  // A Response from the constructor has an empty `url`. The audit reads `url` as the URL after redirects.
  Object.defineProperty(res, "url", { value: redirectedTo ?? entry.finalUrl });
  Object.defineProperty(res, "redirected", { value: redirectedTo !== null || entry.redirected });
  return res;
}

/** The same error shape as a failed fetch of Node: a TypeError with a cause. */
function notRecorded(method: string, url: string): TypeError {
  const cause = Object.assign(new Error(`the replay has no recorded response for ${method} ${url}`), { code: NOT_RECORDED });
  return new TypeError("fetch failed", { cause });
}

function recordedError(e: NonNullable<RecordedEntry["error"]>): Error {
  if (e.name === "TimeoutError" || e.name === "AbortError") return new DOMException(e.message, e.name);
  const cause = e.causeCode ? Object.assign(new Error(e.message), { code: e.causeCode }) : undefined;
  const err = e.name === "TypeError" ? new TypeError(e.message, cause ? { cause } : undefined) : new Error(e.message, cause ? { cause } : undefined);
  if (e.name !== "TypeError") err.name = e.name;
  return err;
}
