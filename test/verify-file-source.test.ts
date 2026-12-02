import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileLogSource, looksLikeLogFile, streamLogSource } from "../src/verify/logs/file-source.js";
import type { LogQuery, LogRecord, LogSource } from "../src/verify/types.js";

const GPTBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.1; +https://openai.com/gptbot";
const line = (ip: string, p = "/") => `${ip} - - [10/Oct/2026:13:55:36 +0000] "GET ${p} HTTP/1.1" 200 10 "-" "${GPTBOT}"`;
const OLD = new Date("2020-01-01T00:00:00Z");
const query = (over: Partial<LogQuery> = {}): LogQuery => ({ host: "example.com", since: OLD, ...over });

async function collect(source: LogSource, q: LogQuery = query()): Promise<LogRecord[]> {
  const out: LogRecord[] = [];
  for await (const r of source.records(q)) out.push(r);
  return out;
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-verify-logs-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const write = (name: string, data: string | Buffer, mtime?: Date) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  if (mtime) fs.utimesSync(file, mtime, mtime);
  return file;
};

describe("fileLogSource", () => {
  it("reads a plain file and a gzip file, and the label has no path", async () => {
    const a = write("access.log", `${line("1.1.1.1")}\n${line("2.2.2.2")}\r\n`);
    const b = write("access.log.2.gz", gzipSync(`${line("3.3.3.3")}\n`));
    const src = fileLogSource([a, b]);
    expect(src.kind).toBe("file");
    expect(src.label).toBe("2 files");
    expect(src.label).not.toContain(dir);
    const ips = (await collect(src)).map((r) => r.ip);
    expect(ips).toEqual(["1.1.1.1", "2.2.2.2", "3.3.3.3"]);
    expect(src.stats()).toMatchObject({ linesRead: 3, filesRead: 2, filesSkipped: 0, truncated: false });
  });

  it("finds gzip data by the magic bytes when the name has no .gz suffix", async () => {
    const a = write("site.log", gzipSync(`${line("4.4.4.4")}\n`));
    expect((await collect(fileLogSource([a]))).map((r) => r.ip)).toEqual(["4.4.4.4"]);
  });

  it("reads only the log files directly in a directory", async () => {
    write("access.log", `${line("1.1.1.1")}\n`);
    write("error.log.1", `${line("2.2.2.2")}\n`);
    write("events.ndjson.gz", gzipSync(`{"ip":"3.3.3.3","path":"/x","status":200}\n`));
    write("notes.md", `${line("9.9.9.9")}\n`);
    write("image.png", "x");
    write(".hidden.log", `${line("9.9.9.9")}\n`);
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "sub", "access.log"), `${line("8.8.8.8")}\n`);
    const src = fileLogSource([dir]);
    expect(src.label).toBe("3 files");
    const ips = (await collect(src)).map((r) => r.ip).sort();
    expect(ips).toEqual(["1.1.1.1", "2.2.2.2", "3.3.3.3"]);
  });

  it("skips a file that changed last before the start of the window", async () => {
    const old = write("old.log", `${line("1.1.1.1")}\n`, new Date("2026-01-01T00:00:00Z"));
    const recent = write("new.log", `${line("2.2.2.2")}\n`, new Date("2026-10-30T00:00:00Z"));
    const src = fileLogSource([old, recent]);
    const records = await collect(src, query({ since: new Date("2026-10-01T00:00:00Z") }));
    expect(records.map((r) => r.ip)).toEqual(["2.2.2.2"]);
    expect(src.stats()).toMatchObject({ filesRead: 1, filesSkipped: 1 });
  });

  it("stops at maxLines and sets truncated", async () => {
    const body = Array.from({ length: 50 }, (_, i) => line(`10.0.0.${i}`)).join("\n");
    const src = fileLogSource([write("access.log", body)], { maxLines: 10 });
    expect(await collect(src)).toHaveLength(10);
    expect(src.stats()).toMatchObject({ linesRead: 10, truncated: true });
  });

  it("stops at maxFiles and counts the other files as skipped", async () => {
    const files = ["a.log", "b.log", "c.log"].map((n) => write(n, `${line("1.1.1.1")}\n`));
    const src = fileLogSource(files, { maxFiles: 2 });
    expect(await collect(src)).toHaveLength(2);
    expect(src.stats()).toMatchObject({ filesRead: 2, filesSkipped: 1, truncated: true });
  });

  it("counts a path that does not exist and a corrupt gzip file as unreadable", async () => {
    const bad = write("broken.log.gz", Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02, 0x03]));
    const good = write("access.log", `${line("1.1.1.1")}\n`);
    const src = fileLogSource([path.join(dir, "missing.log"), bad, good]);
    expect(src.label).toBe("2 files");
    expect((await collect(src)).map((r) => r.ip)).toEqual(["1.1.1.1"]);
    expect(src.stats()).toMatchObject({ filesUnreadable: 2 });
  });

  it("stops when the signal aborts", async () => {
    const body = Array.from({ length: 100 }, (_, i) => line(`10.0.0.${i}`)).join("\n");
    const src = fileLogSource([write("access.log", body)]);
    const controller = new AbortController();
    const out: LogRecord[] = [];
    for await (const r of src.records(query({ signal: controller.signal }))) {
      out.push(r);
      if (out.length === 5) controller.abort();
    }
    expect(out).toHaveLength(5);
  });

  it("applies the W3C fields of each file to that file only", async () => {
    const cf = write(
      "cf.log",
      "#Version: 1.0\n#Fields: date time c-ip cs-method cs-uri-stem sc-status cs(User-Agent)\n2026-10-10\t13:55:36\t1.1.1.1\tGET\t/a\t200\tGPTBot%2F1.1\n",
    );
    const other = write("other.log", "2026-10-10\t13:55:36\t2.2.2.2\tGET\t/b\t200\tx\n");
    const records = await collect(fileLogSource([cf, other]));
    expect(records[0]).toMatchObject({ ip: "1.1.1.1", path: "/a", userAgent: "GPTBot/1.1" });
    // The second file has no header, so the parser uses the CloudFront columns. The line does not match them.
    expect(records).toHaveLength(1);
  });

  it("drops a line that is longer than the limit and reads the next line", async () => {
    const body = `${"x".repeat(200_000)}\n${line("1.1.1.1")}\n`;
    const src = fileLogSource([write("access.log", body)]);
    const records = await collect(src);
    expect(records.map((r) => r.ip)).toEqual(["1.1.1.1"]);
    expect(src.stats().linesRead).toBe(2);
  });

  it("counts a line that is too long toward maxLines", async () => {
    const body = `${"x".repeat(200_000)}\n${line("1.1.1.1")}\n`;
    const src = fileLogSource([write("access.log", body)], { maxLines: 1 });
    expect(await collect(src)).toEqual([]);
    expect(src.stats()).toMatchObject({ linesRead: 1, truncated: true });
  });

  it("stops in a line that is too long when the signal aborts", async () => {
    const body = `${line("1.1.1.1")}\n${"x".repeat(8 * 1024 * 1024)}\n${line("2.2.2.2")}\n`;
    const src = fileLogSource([write("access.log", body)]);
    const controller = new AbortController();
    const out: LogRecord[] = [];
    for await (const r of src.records(query({ signal: controller.signal }))) {
      out.push(r);
      controller.abort();
    }
    expect(out.map((r) => r.ip)).toEqual(["1.1.1.1"]);
    expect(src.stats().bytesRead).toBeLessThan(1024 * 1024);
  });

  it("stops at maxBytes and sets truncated", async () => {
    const body = Array.from({ length: 1000 }, (_, i) => line(`10.0.${i % 250}.1`)).join("\n");
    const src = fileLogSource([write("access.log", body)], { maxBytes: 64 * 1024 });
    const records = await collect(src);
    expect(records.length).toBeLessThan(1000);
    expect(src.stats().bytesRead).toBeLessThanOrEqual(64 * 1024);
    expect(src.stats().truncated).toBe(true);
  });

  it("counts the decompressed bytes of a gzip file toward maxBytes", async () => {
    const bomb = gzipSync(Buffer.alloc(64 * 1024 * 1024, 0x78));
    const src = fileLogSource([write("bomb.log.gz", bomb)], { maxBytes: 1024 * 1024 });
    expect(await collect(src)).toEqual([]);
    expect(src.stats().bytesRead).toBeLessThanOrEqual(1024 * 1024);
    expect(src.stats().truncated).toBe(true);
  });

  it("examines a limited number of files in a large directory", async () => {
    for (let i = 0; i < 30; i++) write(`site-${String(i).padStart(2, "0")}.log`, `${line("1.1.1.1")}\n`);
    const src = fileLogSource([dir], { maxFiles: 1 });
    expect(src.label).toBe("10 files");
    expect(await collect(src)).toHaveLength(1);
    expect(src.stats()).toMatchObject({ filesRead: 1, filesSkipped: 9, truncated: true });
  });
});

describe("streamLogSource", () => {
  it("reads a plain stream", async () => {
    const text = `${line("1.1.1.1")}\n${line("2.2.2.2")}`;
    // The second chunk starts in the middle of a line. The last line has no newline.
    const src = streamLogSource(Readable.from([text.slice(0, 120), text.slice(120)]));
    expect(src.kind).toBe("stdin");
    expect(src.label).toBe("stdin");
    expect((await collect(src)).map((r) => r.ip)).toEqual(["1.1.1.1", "2.2.2.2"]);
    expect(src.stats()).toMatchObject({ linesRead: 2, filesRead: 1 });
  });

  it("reads a gzip stream", async () => {
    const gz = gzipSync(`${line("5.5.5.5")}\n`);
    const src = streamLogSource(Readable.from([gz.subarray(0, 1), gz.subarray(1)]));
    expect((await collect(src)).map((r) => r.ip)).toEqual(["5.5.5.5"]);
  });

  it("reads an empty stream", async () => {
    expect(await collect(streamLogSource(Readable.from([])))).toEqual([]);
  });
});

describe("looksLikeLogFile", () => {
  it.each(["access.log", "access.log.3", "access.log.3.gz", "error.log", "x.json", "x.jsonl", "x.ndjson.gz", "x.txt", "access_ssl", "ACCESS.LOG"])(
    "accepts %s",
    (name) => expect(looksLikeLogFile(name)).toBe(true),
  );
  it.each(["notes.md", "image.png", ".log", ".hidden.log", "archive.tar.gz", "log"])("rejects %s", (name) =>
    expect(looksLikeLogFile(name)).toBe(false),
  );
});
