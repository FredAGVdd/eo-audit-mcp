import { createReadStream, opendirSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, pipeline } from "node:stream";
import { createGunzip } from "node:zlib";
import type { LogQuery, LogRecord, LogSource } from "../types.js";
import { MAX_LINE_LENGTH, createW3cState, parseLogLine } from "./parse.js";

/**
 * Log sources that read local files or one stream, for example stdin.
 * They read line by line and never keep a full file in memory. They decompress gzip data.
 *
 * Privacy: the label of a source contains a count only. It never contains a path.
 */

export interface FileSourceOptions {
  /** The source stops after this number of lines in total. The default is 5,000,000. */
  maxLines?: number;
  /** The source reads a maximum of this number of files. The default is 200. */
  maxFiles?: number;
  /**
   * The source stops after this number of bytes in total. For gzip data, the source counts the
   * bytes after decompression. The default is 2 GiB.
   */
  maxBytes?: number;
}

export interface LogSourceStats {
  /** The number of lines that the source read, with the lines that are not requests and the lines that are too long. */
  linesRead: number;
  /** The number of bytes that the source read. For gzip data, this is the number after decompression. */
  bytesRead: number;
  /** The number of files or streams that the source opened. */
  filesRead: number;
  /** The number of files that the source did not read: too old, not readable, or more than the limit. */
  filesSkipped: number;
  /** The number of files that the source could not read. These files are also in `filesSkipped`. */
  filesUnreadable: number;
  /** True when the source stopped at a limit: `maxLines`, `maxFiles` or `maxBytes`. */
  truncated: boolean;
}

export type StatsLogSource = LogSource & { stats(): LogSourceStats };

export const DEFAULT_MAX_LINES = 5_000_000;
export const DEFAULT_MAX_FILES = 200;
export const DEFAULT_MAX_BYTES = 2 * 1024 ** 3;

/** For each directory, the source examines a maximum of this number of log files for each file in `maxFiles`. */
const CANDIDATES_PER_FILE = 10;

const LOG_EXTENSIONS = [".log", ".json", ".jsonl", ".ndjson", ".txt"];

/**
 * True when the name of a file in a directory looks like a log file: `*.log`, `*.log.N`,
 * `*.json`, `*.jsonl`, `*.ndjson`, `*.txt` or `access*`. Each name can also have a `.gz` suffix.
 */
export function looksLikeLogFile(name: string): boolean {
  if (name.startsWith(".")) return false;
  let base = name.toLowerCase();
  if (base.endsWith(".gz")) base = base.slice(0, -3);
  if (base.startsWith("access")) return true;
  // A rotated log, for example `access.log.3` or `error.log.12`.
  const dot = base.lastIndexOf(".");
  if (dot > 0 && /^\d+$/.test(base.slice(dot + 1))) base = base.slice(0, dot);
  return LOG_EXTENSIONS.some((ext) => base.endsWith(ext) && base.length > ext.length);
}

function emptyStats(): LogSourceStats {
  return { linesRead: 0, bytesRead: 0, filesRead: 0, filesSkipped: 0, filesUnreadable: 0, truncated: false };
}

/** Return the names of the log files in a directory. The function stops at `limit` names. */
function logNamesIn(dir: string, limit: number): { names: string[]; more: boolean } {
  const names: string[] = [];
  const handle = opendirSync(dir);
  try {
    for (;;) {
      const entry = handle.readSync();
      if (!entry) return { names, more: false };
      if (!looksLikeLogFile(entry.name)) continue;
      if (names.length >= limit) return { names, more: true };
      names.push(entry.name);
    }
  } finally {
    handle.closeSync();
  }
}

/**
 * Make the list of files. A directory gives the log files directly in it, sorted by name.
 * A large directory gives the first `limit` log files that the system lists.
 */
function expandPaths(paths: string[], limit: number): { files: string[]; unreadable: number; more: boolean } {
  const files: string[] = [];
  let unreadable = 0;
  let more = false;
  for (const p of paths) {
    try {
      const st = statSync(p);
      if (st.isFile()) {
        files.push(p);
        continue;
      }
      if (!st.isDirectory()) {
        unreadable++;
        continue;
      }
      const found = logNamesIn(p, limit);
      if (found.more) more = true;
      for (const name of found.names.sort()) {
        const full = join(p, name);
        try {
          if (statSync(full).isFile()) files.push(full);
        } catch {
          unreadable++;
        }
      }
    } catch {
      unreadable++;
    }
  }
  return { files, unreadable, more };
}

/**
 * Make a log source over local files. Each path is a file or a directory.
 * For a directory, the source reads the log files directly in it. It does not read subdirectories.
 */
export function fileLogSource(paths: string[], opts: FileSourceOptions = {}): StatsLogSource {
  const maxLines = opts.maxLines ?? DEFAULT_MAX_LINES;
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const { files, unreadable, more } = expandPaths(paths, maxFiles * CANDIDATES_PER_FILE);
  let stats = emptyStats();

  return {
    kind: "file",
    label: `${files.length} ${files.length === 1 ? "file" : "files"}`,
    stats: () => ({ ...stats }),
    async *records(query: LogQuery): AsyncIterable<LogRecord> {
      stats = emptyStats();
      stats.filesSkipped = unreadable;
      stats.filesUnreadable = unreadable;
      stats.truncated = more;
      const since = query.since.getTime();
      for (let i = 0; i < files.length; i++) {
        const file = files[i] as string;
        if (query.signal?.aborted) return;
        if (stats.filesRead >= maxFiles) {
          stats.truncated = true;
          stats.filesSkipped += files.length - i;
          return;
        }
        // A file that changed last before `since` has no new records.
        let mtime: number;
        try {
          mtime = (await stat(file)).mtimeMs;
        } catch {
          stats.filesSkipped++;
          stats.filesUnreadable++;
          continue;
        }
        if (mtime < since) {
          stats.filesSkipped++;
          continue;
        }
        stats.filesRead++;
        try {
          const done = yield* readStream(createReadStream(file), { stats, maxLines, maxBytes, signal: query.signal }, true);
          if (done) return;
        } catch {
          stats.filesUnreadable++;
        }
      }
    },
  };
}

/**
 * Make a log source over one stream, for example stdin. The source can read the stream one time only.
 */
export function streamLogSource(input: NodeJS.ReadableStream, kind = "stdin", opts: FileSourceOptions = {}): StatsLogSource {
  const limits = { maxLines: opts.maxLines ?? DEFAULT_MAX_LINES, maxBytes: opts.maxBytes ?? DEFAULT_MAX_BYTES };
  const stats = emptyStats();
  let used = false;

  return {
    kind,
    label: kind,
    stats: () => ({ ...stats }),
    async *records(query: LogQuery): AsyncIterable<LogRecord> {
      if (used) return;
      used = true;
      stats.filesRead++;
      try {
        yield* readStream(input, { ...limits, stats, signal: query.signal }, false);
      } catch {
        stats.filesUnreadable++;
      }
    },
  };
}

/** The counters and the limits of one read. */
interface ReadContext {
  stats: LogSourceStats;
  maxLines: number;
  maxBytes: number;
  signal: AbortSignal | undefined;
  /** True when the read must stop: a limit or the abort signal. */
  stop?: boolean;
}

/**
 * Read the records of one stream. The return value is true when the source must stop:
 * a limit or the abort signal. When `own` is true, the function closes the stream at the end.
 */
async function* readStream(input: NodeJS.ReadableStream, ctx: ReadContext, own: boolean): AsyncGenerator<LogRecord, boolean> {
  const state = createW3cState();
  try {
    for await (const line of lines(gunzipIfNeeded(input as AsyncIterable<unknown>), ctx)) {
      // A line that is too long is null. It counts as a line, but the parser does not get it.
      if (line === null) continue;
      const record = parseLogLine(line, state);
      if (record) yield record;
    }
    return ctx.stop === true;
  } finally {
    if (own && input instanceof Readable) input.destroy();
  }
}

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === "string") return Buffer.from(chunk, "utf8");
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.alloc(0);
}

/** Decompress the data when it starts with the gzip magic bytes 1f 8b. Otherwise return the data as it is. */
async function* gunzipIfNeeded(source: AsyncIterable<unknown>): AsyncGenerator<Buffer> {
  const it = source[Symbol.asyncIterator]();
  let head = Buffer.alloc(0);
  // Get at least two bytes to compare with the magic bytes.
  while (head.length < 2) {
    const next = await it.next();
    if (next.done) break;
    head = Buffer.concat([head, toBuffer(next.value)]);
  }
  if (head.length === 0) return;
  async function* all(): AsyncGenerator<Buffer> {
    yield head;
    for (;;) {
      const next = await it.next();
      if (next.done) return;
      yield toBuffer(next.value);
    }
  }
  if (head[0] === 0x1f && head[1] === 0x8b) {
    const gunzip = pipeline(Readable.from(all()), createGunzip(), () => {
      // The loop below gets the error from the gunzip stream.
    });
    for await (const chunk of gunzip) yield toBuffer(chunk);
  } else {
    yield* all();
  }
}

/**
 * Split bytes into lines. The function does not keep a line that is longer than the limit in
 * memory: it drops the line and gives null. It splits at the byte 0x0a, so a UTF-8 character never breaks.
 * The function examines the limits and the abort signal for each chunk and for each line.
 */
async function* lines(chunks: AsyncIterable<Buffer>, ctx: ReadContext): AsyncGenerator<string | null> {
  const byteLimit = MAX_LINE_LENGTH * 4;
  const { stats } = ctx;
  let parts: Buffer[] = [];
  let size = 0;
  let dropping = false;
  // Count one line. The result is false when the read must stop.
  const countLine = (): boolean => {
    if (ctx.signal?.aborted) {
      ctx.stop = true;
      return false;
    }
    if (stats.linesRead >= ctx.maxLines) {
      stats.truncated = true;
      ctx.stop = true;
      return false;
    }
    stats.linesRead++;
    return true;
  };
  for await (const chunk of chunks) {
    if (ctx.signal?.aborted) {
      ctx.stop = true;
      return;
    }
    if (stats.bytesRead + chunk.length > ctx.maxBytes) {
      stats.truncated = true;
      ctx.stop = true;
      return;
    }
    stats.bytesRead += chunk.length;
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, start);
      const end = nl < 0 ? chunk.length : nl;
      if (!dropping) {
        if (size + (end - start) > byteLimit) {
          dropping = true;
          parts = [];
          size = 0;
        } else if (end > start) {
          parts.push(chunk.subarray(start, end));
          size += end - start;
        }
      }
      if (nl < 0) break;
      if (!countLine()) return;
      yield dropping ? null : Buffer.concat(parts, size).toString("utf8");
      parts = [];
      size = 0;
      dropping = false;
      start = nl + 1;
    }
  }
  if (dropping || size > 0) {
    if (!countLine()) return;
    yield dropping ? null : Buffer.concat(parts, size).toString("utf8");
  }
}
