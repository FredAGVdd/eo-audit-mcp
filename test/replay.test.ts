/**
 * Record and replay: `check --save-html` records each response of the audit, and `check --from-html`
 * replays the recorded responses offline. The tests use a stub fetch in place of the network.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CheckUsageError, parseCheckArgs, runCheck } from "../src/cli/check.js";
import { fetchText } from "../src/http.js";
import { INDEX_FILE, META_FILE, type RecordedIndex, type RecordedMeta } from "../src/replay/format.js";
import { startRecording } from "../src/replay/record.js";
import { startReplay } from "../src/replay/replay.js";
import { VERSION } from "../src/version.js";
import { auditError, html, ld, stubFetch } from "./helpers.js";

const SITE = "https://example.com";

/** The bytes of a small PNG header (an image of 1200 x 630 pixels) and all byte values from 0 to 255. */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0x04, 0xb0, 0, 0, 0x02, 0x76, 8, 6, 0, 0, 0,
  ...Array.from({ length: 256 }, (_, i) => i),
]);

const article = (path: string) =>
  html(
    `<main><article><h1>Guide ${path}</h1><p>By <a rel="author" href="/team/ana">Ana Ruiz</a>. <time datetime="2026-10-20">20 October 2026</time></p>` +
      `<h2>What is it</h2><p>${"The guide explains each step of the process with clear words. ".repeat(30)}</p>` +
      `<h2>How to start</h2><p>${"Read the list, then do the steps in sequence. ".repeat(20)}</p>` +
      `<p><a href="/blog/a">Post A</a> <a href="/blog/b">Post B</a></p></article></main>`,
    `<title>Guide ${path} - Example</title><meta name="description" content="A guide that explains each step of the process with clear words and examples.">` +
      `<link rel="canonical" href="${SITE}${path}"><meta property="og:title" content="Guide"><meta property="og:image" content="${SITE}/img/share.png">` +
      ld({ "@context": "https://schema.org", "@type": "BlogPosting", headline: `Guide ${path}`, datePublished: "2026-10-20", author: { "@type": "Person", name: "Ana Ruiz" } }),
  ).replace("<html>", '<html lang="en">');

/** A small site: robots.txt, a sitemap, two pages, a share image and no llms.txt. */
function stubSite() {
  return stubFetch((u) => {
    const text = (body: string, type = "text/plain") =>
      new Response(body, { headers: { "content-type": type, "set-cookie": "session=secret", server: "cloudflare", "cf-ray": "8f0-AMS" } });
    if (u.pathname === "/robots.txt") return text(`User-agent: *\nAllow: /\n\nSitemap: ${SITE}/sitemap.xml\n`);
    if (u.pathname.startsWith("/llms")) return new Response("Not found", { status: 404 });
    if (u.pathname === "/sitemap.xml") {
      const locs = ["/blog/one", "/blog/two"].map((p) => `<url><loc>${SITE}${p}</loc></url>`).join("");
      return text(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs}</urlset>`, "application/xml");
    }
    if (u.pathname === "/img/share.png") return new Response(PNG, { headers: { "content-type": "image/png", "content-length": String(PNG.byteLength) } });
    if (u.pathname.startsWith("/blog/")) return text(article(u.pathname), "text/html; charset=utf-8");
    return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
  });
}

function capture() {
  const out = { stdout: "", stderr: "" };
  const io = {
    stdout: async (t: string) => void (out.stdout += t),
    stderr: async (t: string) => void (out.stderr += t),
  };
  return { out, io };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "geo-replay-"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const readIndex = () => JSON.parse(readFileSync(join(dir, INDEX_FILE), "utf8")) as RecordedIndex;

describe("check --save-html and --from-html", () => {
  it("gives the same report from the replay as from the recorded run, without the network", async () => {
    const live = stubSite();
    const rec = capture();
    const code = await runCheck([`${SITE}/blog/one`, "--json", "--save-html", dir], rec.io);
    expect(code).toBe(0);
    const calls = live.mock.calls.length;
    expect(calls).toBeGreaterThan(3);
    expect(globalThis.fetch).toBe(live);

    const index = readIndex();
    expect(index.entries.length).toBe(calls);
    const meta = JSON.parse(readFileSync(join(dir, META_FILE), "utf8")) as RecordedMeta;
    expect(meta).toMatchObject({ tool: "eo-audit-mcp", version: VERSION, args: [`${SITE}/blog/one`, "--json", "--save-html", dir] });
    expect(readdirSync(dir).some((f) => f.endsWith(".html"))).toBe(true);
    expect(readdirSync(dir).some((f) => f.endsWith(".bin"))).toBe(true);

    const play = capture();
    expect(await runCheck([`${SITE}/blog/one`, "--json", "--from-html", dir], play.io)).toBe(0);
    expect(live.mock.calls.length).toBe(calls);
    expect(globalThis.fetch).toBe(live);
    const [recorded] = JSON.parse(rec.out.stdout) as Array<{ score: number; breakdown: unknown; checks: unknown }>;
    const [replayed] = JSON.parse(play.out.stdout) as Array<{ score: number; breakdown: unknown; checks: unknown }>;
    expect(recorded?.score).toBeGreaterThan(0);
    expect(replayed).toEqual(recorded);
  });

  it("gives the same site report from the replay with --crawl", async () => {
    const live = stubSite();
    const rec = capture();
    await runCheck([`${SITE}/blog/one`, "--crawl", "2", "--json", "--save-html", dir], rec.io);
    const calls = live.mock.calls.length;
    const play = capture();
    await runCheck([`${SITE}/blog/one`, "--crawl", "2", "--json", "--from-html", dir], play.io);
    expect(live.mock.calls.length).toBe(calls);
    const scores = (out: string) =>
      (JSON.parse(out) as Array<{ pages: Array<{ url: string; score: number | null }> }>).flatMap((s) => s.pages.map((p) => [p.url, p.score]));
    expect(scores(rec.out.stdout).length).toBe(2);
    expect(scores(play.out.stdout)).toEqual(scores(rec.out.stdout));
    expect(play.out.stderr).toBe(rec.out.stderr.replace(/--save-html/g, "--from-html"));
  });

  it("gives a network error for a URL that the run did not record", async () => {
    stubSite();
    await runCheck([`${SITE}/blog/one`, "--json", "--save-html", dir], capture().io);
    const play = capture();
    const code = await runCheck([`${SITE}/blog/two`, "--from-html", dir], play.io);
    expect(code).toBe(2);
    expect(play.out.stderr).toMatch(/ERROR https:\/\/example\.com\/blog\/two NETWORK_ERROR/);
  });

  it("exits with code 2 when the --from-html directory has no recorded run", async () => {
    const play = capture();
    expect(await runCheck([`${SITE}/`, "--from-html", join(dir, "missing")], play.io)).toBe(2);
    expect(play.out.stderr).toMatch(/cannot replay --from-html/);
  });

  it("does not accept --save-html and --from-html together", () => {
    expect(() => parseCheckArgs([`${SITE}/`, "--save-html", "a", "--from-html", "b"])).toThrow(CheckUsageError);
    expect(() => parseCheckArgs([`${SITE}/`, "--save-html", " "])).toThrow(/--save-html must be a directory/);
    expect(() => parseCheckArgs([`${SITE}/`, "--from-html", ""])).toThrow(/--from-html must be a directory/);
  });

  it("accepts --save-html and --from-html with and without --crawl", () => {
    expect(parseCheckArgs([`${SITE}/`, "--save-html", "rec"])).toMatchObject({ options: { saveHtmlDir: "rec" } });
    expect(parseCheckArgs([`${SITE}/`, "--crawl", "3", "--from-html", "rec"])).toMatchObject({ options: { fromHtmlDir: "rec", crawl: 3 } });
  });
});

describe("recorder and replay", () => {
  it("keeps only the key request headers and the listed response headers", async () => {
    stubFetch(() => new Response("<p>hi</p>", { headers: { "content-type": "text/html", "set-cookie": "id=1", "x-robots-tag": "noindex", "x-other": "1" } }));
    const rec = await startRecording(dir, { args: [] });
    const res = await fetch(`${SITE}/a`, {
      headers: { authorization: "Bearer token", cookie: "id=1", "user-agent": "GPTBot/1.2", range: "bytes=0-99", accept: "text/html" },
    });
    expect(await res.text()).toBe("<p>hi</p>");
    await rec.stop();
    const [entry] = readIndex().entries;
    expect(entry?.requestHeaders).toEqual({ "user-agent": "GPTBot/1.2", range: "bytes=0-99" });
    expect(entry?.key).toBe(`GET ${SITE}/a user-agent=GPTBot/1.2 range=bytes=0-99`);
    expect(entry?.headers).toEqual({ "content-type": "text/html", "x-robots-tag": "noindex" });
    const raw = readFileSync(join(dir, INDEX_FILE), "utf8");
    expect(raw).not.toMatch(/Bearer|set-cookie|id=1/);
  });

  it("gives a body write error to stop() and does not cause an unhandled rejection", async () => {
    stubFetch(() => new Response("<p>hi</p>", { headers: { "content-type": "text/html" } }));
    const rec = await startRecording(dir, { args: [] });
    rmSync(dir, { recursive: true, force: true });
    expect(await (await fetch(`${SITE}/a`)).text()).toBe("<p>hi</p>");
    await new Promise((r) => setTimeout(r, 20));
    await expect(rec.stop()).rejects.toThrow(/ENOENT/);
  });

  it("gives the same bytes of a binary body after the replay", async () => {
    stubFetch(() => new Response(PNG, { headers: { "content-type": "image/png" } }));
    const rec = await startRecording(dir, { args: [] });
    const recorded = new Uint8Array(await (await fetch(`${SITE}/img.png`)).arrayBuffer());
    await rec.stop();
    expect(recorded).toEqual(PNG);
    const [entry] = readIndex().entries;
    expect(entry?.body).toMatch(/\.bin$/);
    expect(entry).toMatchObject({ bodyBytes: PNG.byteLength, truncated: false });

    const replay = await startReplay(dir);
    try {
      const res = await fetch(`${SITE}/img.png`);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    } finally {
      replay.stop();
    }
  });

  it("marks a body as truncated when the reader stops before the end", async () => {
    const chunks = [new Uint8Array(100_000), new Uint8Array(100_000)];
    const body = () =>
      new ReadableStream<Uint8Array>({
        pull: (c) => {
          const next = chunks.shift();
          if (next) c.enqueue(next);
          else c.close();
        },
      });
    stubFetch(() => new Response(body(), { headers: { "content-type": "text/plain" } }));
    const rec = await startRecording(dir, { args: [] });
    const res = await fetch(`${SITE}/big.txt`);
    const reader = res.body?.getReader();
    await reader?.read();
    await reader?.cancel();
    await rec.stop();
    const [entry] = readIndex().entries;
    expect(entry?.truncated).toBe(true);
    expect(entry?.bodyBytes).toBeLessThan(200_000);
  });

  it("uses the URL without the headers when no entry has the same key", async () => {
    stubFetch(() => new Response("robots", { headers: { "content-type": "text/plain" } }));
    const rec = await startRecording(dir, { args: [] });
    await (await fetch(`${SITE}/robots.txt`, { headers: { "user-agent": "eo-audit-mcp" } })).text();
    await rec.stop();
    const replay = await startReplay(dir);
    try {
      expect(await (await fetch(`${SITE}/robots.txt`, { headers: { "user-agent": "Other/1.0" } })).text()).toBe("robots");
      await expect(fetch(`${SITE}/robots.txt`, { method: "HEAD" })).rejects.toThrow("fetch failed");
      expect(replay.misses).toEqual([`HEAD ${SITE}/robots.txt`]);
    } finally {
      replay.stop();
    }
  });

  it("follows recorded redirect hops for a request that follows redirects", async () => {
    stubFetch((u) =>
      u.pathname === "/old"
        ? new Response(null, { status: 301, headers: { location: "/new" } })
        : new Response("<p>new</p>", { headers: { "content-type": "text/html" } }),
    );
    const rec = await startRecording(dir, { args: [] });
    expect((await fetch(`${SITE}/old`, { redirect: "manual" })).status).toBe(301);
    await (await fetch(`${SITE}/new`, { redirect: "manual" })).text();
    await rec.stop();
    const replay = await startReplay(dir);
    try {
      const res = await fetchText(`${SITE}/old`);
      expect(res).toMatchObject({ status: 200, finalUrl: `${SITE}/new`, body: "<p>new</p>" });
    } finally {
      replay.stop();
    }
  });

  it("gives NETWORK_ERROR from fetchText for a request that the run did not record", async () => {
    stubFetch(() => new Response("x"));
    const rec = await startRecording(dir, { args: [] });
    await rec.stop();
    const replay = await startReplay(dir);
    try {
      const err = await auditError(fetchText(`${SITE}/unknown`));
      expect(err.code).toBe("NETWORK_ERROR");
      expect(err.message).toMatch(/NOT_RECORDED/);
    } finally {
      replay.stop();
    }
  });

  it("replays a recorded network error", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }) });
    });
    const rec = await startRecording(dir, { args: [] });
    await expect(fetch(`${SITE}/`)).rejects.toThrow();
    await rec.stop();
    const replay = await startReplay(dir);
    try {
      const err = await auditError(fetchText(`${SITE}/`));
      expect(err.details.reason).toBe("ENOTFOUND");
    } finally {
      replay.stop();
    }
  });

  it("keeps no credential in the recording directory and still replays the page", async () => {
    const secret = "AIzaSyTESTSECRET0123456789";
    stubFetch((u) => {
      if (u.hostname === "chromeuxreport.googleapis.com") {
        return new Response(JSON.stringify({ error: { message: `Bad key for ${u.href}` } }), { status: 400, headers: { "content-type": "application/json" } });
      }
      if (u.pathname === "/go") return new Response(null, { status: 302, headers: { location: `${SITE}/page?token=${secret}&a=1` } });
      return new Response(`<p>hi</p><a href="${SITE}/x?key=${secret}">x</a> ${secret}`, { headers: { "content-type": "text/html" } });
    });
    const rec = await startRecording(dir, { args: [`${SITE}/page?api_key=${secret}`, "--json"], secrets: [] });
    const crux = await fetch(`https://chromeuxreport.googleapis.com/v1/records:queryRecord?key=${secret}`, { method: "POST" });
    expect(await crux.text()).toContain(secret);
    expect((await fetch(`${SITE}/go`, { redirect: "manual" })).status).toBe(302);
    expect(await (await fetch(`https://user:${secret}@example.com/page?key=${secret}&a=1`)).text()).toContain("<p>hi</p>");
    await rec.stop();

    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f), "utf8")).not.toContain(secret);
    const entries = readIndex().entries;
    expect(entries[0]).toMatchObject({ skipped: true, body: null });
    expect(entries[2]?.url).toBe(`${SITE}/page?key=[REDACTED]&a=1`);

    const replay = await startReplay(dir);
    try {
      expect(await (await fetch(`${SITE}/page?key=${secret}&a=1`)).text()).toContain("<p>hi</p>");
      await expect(fetch(`https://chromeuxreport.googleapis.com/v1/records:queryRecord?key=${secret}`, { method: "POST" })).rejects.toThrow("fetch failed");
    } finally {
      replay.stop();
    }
  });
});
