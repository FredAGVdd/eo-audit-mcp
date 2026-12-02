import { afterEach, describe, expect, it, vi } from "vitest";
import { loadHtml } from "../src/html/parse.js";
import {
  fetchOgImage,
  ogImageCheck,
  ogImageCheckFor,
  readImageSize,
  type OgImageInfo,
} from "../src/page/og-image.js";
import { checkMetaOg } from "../src/tools/check-meta-og.js";
import { growthRatio, html, LINEAR, stubFetch } from "./helpers.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const bytes = (...parts: Array<string | number[]>) =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p)));
const be32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const be16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const le16 = (n: number) => [n & 0xff, (n >> 8) & 0xff];
const le24 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff];

const png = (w: number, h: number) => bytes("\x89PNG\r\n\x1a\n", be32(13), "IHDR", be32(w), be32(h), [8, 6, 0, 0, 0]);
const jpeg = (w: number, h: number) =>
  bytes([0xff, 0xd8], [0xff, 0xe0], be16(16), "JFIF\0", new Array<number>(9).fill(0), [0xff, 0xff, 0xc2], be16(17), [8], be16(h), be16(w), [3]);
const gif = (w: number, h: number) => bytes("GIF89a", le16(w), le16(h), [0, 0, 0]);
const webpLossy = (w: number, h: number) => bytes("RIFF", [0, 0, 0, 0], "WEBP", "VP8 ", [0, 0, 0, 0], [0, 0, 0], [0x9d, 0x01, 0x2a], le16(w), le16(h));
const webpLossless = (w: number, h: number) => {
  const bits = (w - 1) | ((h - 1) << 14);
  return bytes("RIFF", [0, 0, 0, 0], "WEBP", "VP8L", [0, 0, 0, 0], [0x2f], [bits & 0xff, (bits >>> 8) & 0xff, (bits >>> 16) & 0xff, (bits >>> 24) & 0xff]);
};
const webpExtended = (w: number, h: number) => bytes("RIFF", [0, 0, 0, 0], "WEBP", "VP8X", [0, 0, 0, 0], [0, 0, 0, 0], le24(w - 1), le24(h - 1));
const avif = (w: number, h: number) =>
  bytes(be32(20), "ftyp", "avif", [0, 0, 0, 0], "mif1", be32(8), "meta", be32(20), "ispe", [0, 0, 0, 0], be32(w), be32(h));

describe("readImageSize", () => {
  it.each([
    ["png", png(1200, 630)],
    ["jpeg", jpeg(1200, 630)],
    ["gif", gif(1200, 630)],
    ["webp", webpLossy(1200, 630)],
    ["webp", webpLossless(1200, 630)],
    ["webp", webpExtended(1200, 630)],
    ["avif", avif(1200, 630)],
  ] as const)("reads the %s header", (type, b) => {
    expect(readImageSize(b)).toEqual({ type, width: 1200, height: 630 });
  });

  it("reads large dimensions without sign errors", () => {
    expect(readImageSize(png(0x80000001, 2))).toEqual({ type: "png", width: 0x80000001, height: 2 });
    expect(readImageSize(webpExtended(16_777_216, 10))).toEqual({ type: "webp", width: 16_777_216, height: 10 });
  });

  it("returns null or the correct size for each truncated header, and does not throw", () => {
    for (const b of [png(1200, 630), jpeg(1200, 630), gif(1200, 630), webpLossy(1200, 630), webpLossless(1200, 630), webpExtended(1200, 630), avif(1200, 630)]) {
      const full = readImageSize(b);
      for (let n = 0; n < b.length; n++) {
        const r = readImageSize(b.subarray(0, n));
        if (n < 10) expect(r).toBeNull();
        else if (r !== null) expect(r).toEqual(full);
      }
    }
    expect(readImageSize(png(1200, 630).subarray(0, 23))).toBeNull();
    expect(readImageSize(jpeg(1200, 630).subarray(0, 29))).toBeNull();
    expect(readImageSize(gif(1200, 630).subarray(0, 9))).toBeNull();
    expect(readImageSize(webpExtended(1200, 630).subarray(0, 29))).toBeNull();
    expect(readImageSize(avif(1200, 630).subarray(0, 47))).toBeNull();
  });

  it("returns null for unknown or hostile bytes", () => {
    expect(readImageSize(new Uint8Array())).toBeNull();
    expect(readImageSize(bytes("<!doctype html><html>"))).toBeNull();
    expect(readImageSize(png(0, 630))).toBeNull();
    // A JPEG segment with a length below 2 would keep the scan at one position.
    expect(readImageSize(bytes([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xc0]))).toBeNull();
    // A segment length that points past the end of the data.
    expect(readImageSize(bytes([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 1, 2, 3]))).toBeNull();
    // Start of scan before a frame header.
    expect(readImageSize(bytes([0xff, 0xd8, 0xff, 0xda, 0, 8, 0, 0, 0, 0, 0, 0]))).toBeNull();
    // A byte that is not a marker where a marker must be.
    expect(readImageSize(bytes([0xff, 0xd8, 0x00, 0xc0]))).toBeNull();
    // A WebP lossy frame without the start code.
    expect(readImageSize(bytes("RIFF", [0, 0, 0, 0], "WEBP", "VP8 ", new Array<number>(14).fill(0)))).toBeNull();
    // An ftyp box that is not AVIF.
    expect(readImageSize(bytes(be32(16), "ftyp", "isom", [0, 0, 0, 0], "ispe", new Array<number>(12).fill(1)))).toBeNull();
    // A JPEG with only fill bytes.
    expect(readImageSize(Uint8Array.from([0xff, 0xd8, ...new Array<number>(1000).fill(0xff)]))).toBeNull();
  });

  it("stays linear on a JPEG with many small segments", () => {
    const make = (n: number) => {
      const out = new Uint8Array(2 + n * 4);
      out.set([0xff, 0xd8]);
      for (let i = 0; i < n; i++) out.set([0xff, 0xe1, 0, 2], 2 + i * 4);
      return out;
    };
    expect(growthRatio(make, readImageSize, 50_000)).toBeLessThan(LINEAR);
  });
});

const info = (over: Partial<OgImageInfo> = {}): OgImageInfo => ({
  url: "https://example.com/og.png",
  status: 200,
  contentType: "image/png",
  bytes: 120_000,
  type: "png",
  width: 1200,
  height: 630,
  ...over,
});

describe("ogImageCheck", () => {
  it("passes a 1200×630 image and gives the facts", () => {
    const c = ogImageCheck(info());
    expect(c.score).toBe(1);
    expect(c.message).toContain("HTTP 200");
    expect(c.message).toContain("image/png");
    expect(c.message).toContain("1200×630");
    expect(c.message).toContain("ratio 1.90:1");
    expect(c.message).toContain("117 KB");
  });

  it("accepts a ratio within 1.91 ± 0.1", () => {
    expect(ogImageCheck(info({ width: 1260, height: 630 })).score).toBe(1);
    expect(ogImageCheck(info({ width: 1300, height: 630 })).score).toBe(0.5);
  });

  it("gives half credit to a small image", () => {
    const c = ogImageCheck(info({ width: 600, height: 315 }));
    expect(c.score).toBe(0.5);
    expect(c.message).toContain("smaller than the recommended 1200×630");
    expect(c.fix).toContain("1200×630");
  });

  it("gives half credit to an image below the minimum", () => {
    const c = ogImageCheck(info({ width: 200, height: 100 }));
    expect(c.score).toBe(0.5);
    expect(c.message).toContain("smaller than the minimum 600×315");
  });

  it("gives half credit to a square image", () => {
    const c = ogImageCheck(info({ width: 1200, height: 1200 }));
    expect(c.score).toBe(0.5);
    expect(c.message).toContain("the ratio is not 1.91:1");
  });

  it("fails an image that does not load", () => {
    expect(ogImageCheck(info({ status: 404, width: undefined, height: undefined, type: undefined })).score).toBe(0);
    expect(ogImageCheck(info({ status: 500 })).message).toContain("HTTP 500");
    const net = ogImageCheck({ url: "https://example.com/og.png", status: null, contentType: null, bytes: null, error: "ECONNREFUSED" });
    // A network error can be temporary, so it gets half credit.
    expect(net.score).toBe(0.5);
    expect(net.message).toContain("ECONNREFUSED");
  });

  it("fails a response that is not an image", () => {
    const c = ogImageCheck(info({ contentType: "text/html", width: undefined, height: undefined, type: undefined }));
    expect(c.score).toBe(0);
    expect(c.message).toContain("not an image");
  });

  it("accepts image bytes with a wrong content type", () => {
    expect(ogImageCheck(info({ contentType: "application/octet-stream" })).score).toBe(1);
  });

  it("fails an image larger than 8 MB and mentions the 5 MB limit of X", () => {
    const c = ogImageCheck(info({ bytes: 9 * 1024 * 1024 }));
    expect(c.score).toBe(0);
    expect(c.message).toContain("9.0 MB");
    expect(c.message).toContain("5 MB");
  });

  it("mentions the 5 MB limit of X without a lower score", () => {
    const c = ogImageCheck(info({ bytes: 6 * 1024 * 1024 }));
    expect(c.score).toBe(1);
    expect(c.message).toContain("X does not show it");
  });

  it("gives 0.75 when the image loads but the dimensions are unknown", () => {
    const c = ogImageCheck(info({ contentType: "image/svg+xml", width: undefined, height: undefined, type: undefined }));
    expect(c.score).toBe(0.75);
    expect(c.message).toContain("could not read the dimensions");
  });
});

const PAGE = "https://example.com/blog/post";
const imageResponse = (b: Uint8Array, total: number, type = "image/png") =>
  new Response(b, { status: 206, headers: { "content-type": type, "content-range": `bytes 0-${b.length - 1}/${total}` } });
const pageResponse = (head: string) => new Response(html("<p>x</p>", head), { headers: { "content-type": "text/html" } });

describe("fetchOgImage", () => {
  it("sends a Range request and reads the size from Content-Range", async () => {
    const fn = stubFetch(() => imageResponse(png(1200, 630), 250_000));
    const r = await fetchOgImage("https://cdn.example.com/og.png");
    expect(r).toMatchObject({ status: 206, contentType: "image/png", bytes: 250_000, type: "png", width: 1200, height: 630 });
    const headers = fn.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers["range"]).toBe("bytes=0-65535");
  });

  it("reads Content-Length from a 200 response", async () => {
    stubFetch(() => new Response(gif(800, 400), { headers: { "content-type": "image/gif", "content-length": "13" } }));
    expect(await fetchOgImage("https://cdn.example.com/og.gif")).toMatchObject({ status: 200, bytes: 13, width: 800 });
  });

  it("reads a maximum of 64 KB of a large body", async () => {
    const big = new Uint8Array(1024 * 1024);
    big.set(png(1200, 630));
    stubFetch(() => new Response(big, { headers: { "content-type": "image/png" } }));
    expect(await fetchOgImage("https://cdn.example.com/og.png")).toMatchObject({ width: 1200, height: 630 });
  });

  it("gives an error for a network failure and does not throw", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    });
    expect(await fetchOgImage("https://cdn.example.com/og.png")).toMatchObject({ status: null, error: "ECONNREFUSED" });
  });

  it("refuses a URL that is not http(s)", async () => {
    const fn = stubFetch(() => imageResponse(png(1, 1), 1));
    expect((await fetchOgImage("ftp://example.com/a.png")).error).toContain("ftp:");
    expect(fn).not.toHaveBeenCalled();
  });

  it("blocks a private address when the context blocks private networks", async () => {
    const fn = stubFetch(() => imageResponse(png(1200, 630), 1000));
    const r = await fetchOgImage("http://127.0.0.1/og.png", { blockPrivateNetworks: true });
    expect(r.status).toBeNull();
    expect(r.error).toContain("network policy");
    expect(fn).not.toHaveBeenCalled();
  });

  it("blocks a redirect to a private address", async () => {
    const fn = stubFetch((url) =>
      url.hostname === "cdn.example.com"
        ? new Response(null, { status: 302, headers: { location: "http://10.0.0.1/og.png" } })
        : imageResponse(png(1200, 630), 1000),
    );
    const r = await fetchOgImage("https://cdn.example.com/og.png", { blockPrivateNetworks: true });
    expect(r.error).toContain("10.0.0.1");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("follows a public redirect with the guard", async () => {
    stubFetch((url) =>
      url.pathname === "/old.png"
        ? new Response(null, { status: 301, headers: { location: "/new.png" } })
        : imageResponse(png(1200, 630), 1000),
    );
    const r = await fetchOgImage("https://cdn.example.com/old.png", { blockPrivateNetworks: true });
    expect(r).toMatchObject({ status: 206, finalUrl: "https://cdn.example.com/new.png", width: 1200 });
  });

  it("can reach a private address when the context permits it", async () => {
    stubFetch(() => imageResponse(png(1200, 630), 1000));
    expect((await fetchOgImage("http://127.0.0.1/og.png")).status).toBe(206);
  });
});

describe("ogImageCheckFor", () => {
  it("is null when the page has no og:image or a data: og:image", async () => {
    const fn = stubFetch(() => imageResponse(png(1200, 630), 1000));
    expect(await ogImageCheckFor(loadHtml(html("", "")), PAGE)).toBeNull();
    expect(await ogImageCheckFor(loadHtml(html("", '<meta property="og:image" content="data:image/png;base64,AAAA">')), PAGE)).toBeNull();
    expect(fn).not.toHaveBeenCalled();
  });

  it("resolves a relative og:image against the page URL", async () => {
    const fn = stubFetch(() => imageResponse(png(1200, 630), 1000));
    const c = await ogImageCheckFor(loadHtml(html("", '<meta property="og:image" content="../img/cover.png">')), PAGE);
    expect(c?.score).toBe(1);
    expect(String(fn.mock.calls[0]?.[0])).toBe("https://example.com/img/cover.png");
  });

  it("fetches each image one time with a shared cache", async () => {
    const fn = stubFetch(() => imageResponse(png(1200, 630), 1000));
    const cache = new Map<string, Promise<OgImageInfo>>();
    const $ = loadHtml(html("", '<meta property="og:image" content="https://cdn.example.com/og.png">'));
    await Promise.all([ogImageCheckFor($, PAGE, {}, cache), ogImageCheckFor($, "https://example.com/other", {}, cache)]);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
  });
});

describe("checkMetaOg with og.image.valid", () => {
  it("adds the check and the facts for a relative og:image", async () => {
    stubFetch((url) =>
      url.pathname === "/blog/post"
        ? pageResponse('<meta property="og:image" content="/img/cover.jpg"><meta name="twitter:image" content="https://example.com/img/cover.jpg">')
        : imageResponse(jpeg(1200, 630), 300_000, "image/jpeg"),
    );
    const r = await checkMetaOg(PAGE);
    expect(r.checks.find((c) => c.id === "og.image.valid")?.score).toBe(1);
    expect(r.ogImage).toEqual({
      url: "https://example.com/img/cover.jpg",
      status: 206,
      contentType: "image/jpeg",
      type: "jpeg",
      width: 1200,
      height: 630,
      bytes: 300_000,
      twitterImageSame: true,
    });
  });

  it("fails a 404 image and puts it in the findings", async () => {
    stubFetch((url) =>
      url.pathname === "/blog/post"
        ? pageResponse('<meta property="og:image" content="https://example.com/missing.png"><meta name="twitter:image" content="https://example.com/x.png">')
        : new Response("not found", { status: 404, headers: { "content-type": "text/html" } }),
    );
    const r = await checkMetaOg(PAGE);
    const c = r.findings.find((f) => f.id === "og.image.valid");
    expect(c?.score).toBe(0);
    expect(c?.message).toContain("HTTP 404");
    expect(r.ogImage).toMatchObject({ status: 404, twitterImageSame: false });
  });

  it("has no og.image.valid check and no facts without og:image", async () => {
    stubFetch(() => pageResponse("<title>A page</title>"));
    const r = await checkMetaOg(PAGE);
    expect(r.checks.map((c) => c.id)).not.toContain("og.image.valid");
    expect(r.ogImage).toBeUndefined();
  });
});
