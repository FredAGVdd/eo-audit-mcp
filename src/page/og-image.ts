/**
 * `og.image.valid`: the og:image URL must load and give an image of a size that link previews can use.
 *
 * The checker sends one GET request with `Range: bytes=0-65535` and reads a maximum of 64 KB.
 * The image header gives the dimensions, so the checker does not download the full image.
 * Facebook, LinkedIn and X recommend 1200×630 pixels (ratio 1.91:1). X refuses images larger than 5 MB.
 */
import type { Doc } from "../html/dom.js";
import { documentBase, meta } from "../html/head.js";
import { AuditError, USER_AGENT, fetchGuarded, type FetchContext } from "../http.js";
import { CAP_URL, cap } from "../text.js";
import { check, type Check } from "../types.js";
import { absolutize } from "../url.js";

export type ImageType = "png" | "jpeg" | "gif" | "webp" | "avif";

export interface ImageSize {
  type?: ImageType;
  width: number;
  height: number;
}

/** The facts about one og:image request. */
export interface OgImageInfo {
  /** The absolute og:image URL. */
  url: string;
  /** The URL after redirects. Absent when the request failed before a response. */
  finalUrl?: string;
  /** The HTTP status, or null when there was no response. */
  status: number | null;
  /** The `Content-Type` response header, or null. */
  contentType: string | null;
  /** The full size of the image in bytes, from `Content-Range` or `Content-Length`. Null when unknown. */
  bytes: number | null;
  /** The format from the image header. */
  type?: ImageType;
  width?: number;
  height?: number;
  /** The reason when the request failed before a response (network error, timeout, network policy). */
  error?: string;
}

/** The number of bytes that the checker reads. The header of each supported format is in the first bytes. */
export const OG_IMAGE_READ_BYTES = 64 * 1024;
export const OG_IMAGE_TIMEOUT_MS = 8_000;
/** The shorter time limit in a site audit (a call with a shared cache), so that a slow image does not hold a page slot. */
export const SITE_OG_IMAGE_TIMEOUT_MS = 3_000;
/** Above this size, the check fails. Facebook accepts a maximum of 8 MB. */
export const OG_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
/** X refuses a card image larger than 5 MB. */
export const X_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** The recommended size for a large link preview. */
export const OG_IMAGE_RECOMMENDED = { width: 1200, height: 630 } as const;
/** The minimum size for a large link preview. A smaller image gets a small preview or no preview. */
export const OG_IMAGE_MINIMUM = { width: 600, height: 315 } as const;
export const OG_IMAGE_RATIO = 1.91;
export const OG_IMAGE_RATIO_TOLERANCE = 0.1;

/*
 * Image header parsers. Each parser reads only inside the array bounds, never throws,
 * and reads each byte a maximum of one time.
 */

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u24le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) >>> 0) + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!);

function ascii(b: Uint8Array, i: number, s: string): boolean {
  if (i < 0 || i + s.length > b.length) return false;
  for (let k = 0; k < s.length; k++) if (b[i + k] !== s.charCodeAt(k)) return false;
  return true;
}

function sized(type: ImageType, width: number, height: number): ImageSize | null {
  return width > 0 && height > 0 ? { type, width, height } : null;
}

/** The format and the dimensions from the header bytes of a PNG, JPEG, GIF, WebP or AVIF image. Null when unknown. */
export function readImageSize(bytes: Uint8Array): ImageSize | null {
  try {
    if (ascii(bytes, 0, "\x89PNG\r\n\x1a\n")) return png(bytes);
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return jpeg(bytes);
    if (ascii(bytes, 0, "GIF87a") || ascii(bytes, 0, "GIF89a")) return bytes.length >= 10 ? sized("gif", u16le(bytes, 6), u16le(bytes, 8)) : null;
    if (ascii(bytes, 0, "RIFF") && ascii(bytes, 8, "WEBP")) return webp(bytes);
    if (ascii(bytes, 4, "ftyp")) return avif(bytes);
  } catch {
    // The parsers check the bounds. This catch is a second protection for hostile input.
  }
  return null;
}

function png(b: Uint8Array): ImageSize | null {
  if (b.length < 24 || !ascii(b, 12, "IHDR")) return null;
  return sized("png", u32be(b, 16), u32be(b, 20));
}

/** SOFn markers that have the frame dimensions. C4 (DHT), C8 (JPG) and CC (DAC) are not frames. */
function isSof(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function jpeg(b: Uint8Array): ImageSize | null {
  let i = 2;
  while (i < b.length) {
    if (b[i] !== 0xff) return null;
    // Fill bytes: a marker can have more than one 0xFF before it.
    while (i < b.length && b[i] === 0xff) i++;
    if (i >= b.length) return null;
    const marker = b[i]!;
    i++;
    // Markers without a segment: TEM, RST0–RST7, SOI.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    // End of image or start of scan before a frame header.
    if (marker === 0xd9 || marker === 0xda) return null;
    if (i + 2 > b.length) return null;
    const length = u16be(b, i);
    if (length < 2) return null;
    if (isSof(marker)) {
      if (i + 7 > b.length) return null;
      return sized("jpeg", u16be(b, i + 5), u16be(b, i + 3));
    }
    i += length;
  }
  return null;
}

function webp(b: Uint8Array): ImageSize | null {
  if (ascii(b, 12, "VP8 ")) {
    // Lossy: a key frame has the start code 9D 01 2A, then 14-bit width and height.
    if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return sized("webp", u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff);
  }
  if (ascii(b, 12, "VP8L")) {
    // Lossless: signature 0x2F, then 14-bit width − 1 and 14-bit height − 1.
    if (b.length < 25 || b[20] !== 0x2f) return null;
    const b0 = b[21]!;
    const b1 = b[22]!;
    const b2 = b[23]!;
    const b3 = b[24]!;
    return sized("webp", 1 + (((b1 & 0x3f) << 8) | b0), 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)));
  }
  if (ascii(b, 12, "VP8X")) {
    // Extended: 24-bit canvas width − 1 and height − 1.
    if (b.length < 30) return null;
    return sized("webp", 1 + u24le(b, 24), 1 + u24le(b, 27));
  }
  return null;
}

/** The AVIF brands in the `ftyp` box. */
const AVIF_BRANDS = ["avif", "avis"];

function avif(b: Uint8Array): ImageSize | null {
  if (b.length < 16) return null;
  const ftypSize = Math.min(u32be(b, 0), b.length);
  let isAvif = false;
  // Major brand at 8, compatible brands from 16.
  for (let i = 8; i + 4 <= ftypSize; i += 4) {
    if (i === 12) continue; // minor version
    if (AVIF_BRANDS.some((brand) => ascii(b, i, brand))) isAvif = true;
  }
  if (!isAvif) return null;
  // The first `ispe` (image spatial extents) property: 4 bytes version and flags, then width and height.
  for (let i = ftypSize; i + 16 <= b.length; i++) {
    if (b[i] === 0x69 && ascii(b, i, "ispe")) return sized("avif", u32be(b, i + 8), u32be(b, i + 12));
  }
  return null;
}

/*
 * The request.
 */

/**
 * Fetch the first 64 KB of an image. The function does not throw: a failure becomes `error` in the result.
 * With `ctx.blockPrivateNetworks`, the function uses the same guard as `fetchText`.
 * It checks the host of each redirect hop, and the guarded dispatcher checks each connected address.
 */
export async function fetchOgImage(url: string, ctx: FetchContext = {}, timeoutMs: number = OG_IMAGE_TIMEOUT_MS): Promise<OgImageInfo> {
  const base: OgImageInfo = { url, status: null, contentType: null, bytes: null };
  let start: URL;
  try {
    start = new URL(url);
  } catch {
    return { ...base, error: "The URL is not valid." };
  }
  if (start.protocol !== "http:" && start.protocol !== "https:") return { ...base, error: `The URL uses ${start.protocol}. Only http(s) URLs work.` };
  if (start.username || start.password) return { ...base, error: "The URL contains credentials." };

  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  const headers = { "user-agent": USER_AGENT, accept: "image/avif,image/webp,image/*;q=0.9,*/*;q=0.5", range: `bytes=0-${OG_IMAGE_READ_BYTES - 1}` };

  let res: Response;
  let hop = start;
  try {
    if (ctx.blockPrivateNetworks === true) {
      const guarded = await fetchGuardedImage(start, signal, headers);
      if ("error" in guarded) return { ...base, error: guarded.error };
      ({ res, hop } = guarded);
    } else {
      res = await fetch(start, { redirect: "follow", signal, headers });
    }
  } catch (err) {
    return { ...base, error: failure(err, ctx.signal) };
  }

  const contentType = res.headers.get("content-type");
  const info: OgImageInfo = {
    url,
    finalUrl: res.url || hop.href,
    status: res.status,
    contentType,
    bytes: totalBytes(res),
  };
  if (res.status < 200 || res.status >= 300) {
    await res.body?.cancel().catch(() => {});
    return info;
  }
  let head: Uint8Array;
  try {
    head = await readHead(res, OG_IMAGE_READ_BYTES);
  } catch (err) {
    return { ...info, error: failure(err, ctx.signal) };
  }
  const size = readImageSize(head);
  return size ? { ...info, ...size } : info;
}

type GuardedResult = { res: Response; hop: URL } | { error: string };

async function fetchGuardedImage(start: URL, signal: AbortSignal, headers: Record<string, string>): Promise<GuardedResult> {
  try {
    const { res, lastUrl } = await fetchGuarded(start, signal, headers);
    return { res, hop: lastUrl };
  } catch (err) {
    if (err instanceof AuditError) return { error: err.message };
    throw err;
  }
}

/** The full size: the total in `Content-Range` (206), else `Content-Length` (200). */
function totalBytes(res: Response): number | null {
  const range = res.headers.get("content-range");
  const total = range ? /\/\s*(\d{1,15})\s*$/.exec(range)?.[1] : undefined;
  if (total !== undefined) return Number(total);
  if (res.status === 206) return null;
  const length = res.headers.get("content-length");
  return length !== null && /^\d{1,15}$/.test(length.trim()) ? Number(length) : null;
}

/** Read a maximum of `max` bytes of the body, then cancel the rest. */
async function readHead(res: Response, max: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const out = new Uint8Array(max);
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const take = Math.min(value.byteLength, max - total);
    out.set(value.subarray(0, take), total);
    total += take;
    if (total >= max) {
      await reader.cancel().catch(() => {});
      break;
    }
  }
  return out.subarray(0, total);
}

function failure(err: unknown, caller?: AbortSignal): string {
  if (caller?.aborted) return "The caller cancelled the request.";
  const name = (err as { name?: string })?.name;
  if (name === "TimeoutError" || name === "AbortError") return `The request timed out after ${OG_IMAGE_TIMEOUT_MS} ms.`;
  const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
  return cap(String(cause?.code ?? cause?.message ?? (err as Error)?.message ?? err), CAP_URL);
}

/*
 * The check.
 */

export interface OgImageCheckOptions {
  /** Above this size, the check fails. Default: `OG_IMAGE_MAX_BYTES`. */
  maxBytes?: number;
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} bytes`;
}

const isImageType = (ct: string | null) => (ct ?? "").trim().toLowerCase().startsWith("image/");

/** `og.image.valid`, from the facts of one request. */
export function ogImageCheck(info: OgImageInfo, opts: OgImageCheckOptions = {}): Check {
  const maxBytes = opts.maxBytes ?? OG_IMAGE_MAX_BYTES;
  const shownUrl = cap(info.url, CAP_URL);
  const loadFix = `Make sure that ${shownUrl} gives HTTP 200 and a PNG, JPEG, GIF or WebP image of ${OG_IMAGE_RECOMMENDED.width}×${OG_IMAGE_RECOMMENDED.height} pixels.`;

  if (info.status === null) {
    // A timeout or a network error can be temporary, so it gets half credit, not 0.
    return check("og.image.valid", 0.5, `The tool could not get og:image: ${info.error ?? "no response"}. Examine it again later.`, loadFix);
  }
  const facts: string[] = [`HTTP ${info.status}`];
  if (info.contentType) facts.push(cap(info.contentType, 100));
  if (info.width !== undefined && info.height !== undefined) {
    facts.push(`${info.width}×${info.height}`, `ratio ${(info.width / info.height).toFixed(2)}:1`);
  }
  if (info.bytes !== null) facts.push(formatBytes(info.bytes));
  const factText = facts.join(", ");
  const overX = info.bytes !== null && info.bytes > X_IMAGE_MAX_BYTES;
  const xNote = overX ? " The image is larger than 5 MB, so X does not show it." : "";
  const xFix = overX ? " Make the file smaller than 5 MB." : "";

  if (info.status < 200 || info.status >= 300) {
    return check("og.image.valid", 0, `og:image does not load (${factText}).`, loadFix);
  }
  const sniffed = info.width !== undefined && info.height !== undefined;
  if (!isImageType(info.contentType) && !sniffed) {
    return check("og.image.valid", 0, `og:image is not an image (${factText}).`, loadFix);
  }
  if (info.bytes !== null && info.bytes > maxBytes) {
    return check(
      "og.image.valid",
      0,
      `og:image is too large (${factText}). The limit is ${formatBytes(maxBytes)}.${xNote}`,
      `Compress the image or make it smaller. Keep it below 5 MB, so that all networks show it.`,
    );
  }
  if (info.error) {
    return check("og.image.valid", 0.75, `og:image loads, but the body did not read completely (${factText}): ${info.error}`, `Make sure that ${shownUrl} gives the image quickly and completely.${xFix}`);
  }
  if (info.width === undefined || info.height === undefined) {
    return check(
      "og.image.valid",
      0.75,
      `og:image loads (${factText}), but the checker could not read the dimensions.${xNote}`,
      `Use a PNG, JPEG, GIF or WebP image of ${OG_IMAGE_RECOMMENDED.width}×${OG_IMAGE_RECOMMENDED.height} pixels.${xFix}`,
    );
  }

  const ratio = info.width / info.height;
  const ratioOk = Math.abs(ratio - OG_IMAGE_RATIO) <= OG_IMAGE_RATIO_TOLERANCE;
  const large = info.width >= OG_IMAGE_RECOMMENDED.width && info.height >= OG_IMAGE_RECOMMENDED.height;
  const minimum = info.width >= OG_IMAGE_MINIMUM.width && info.height >= OG_IMAGE_MINIMUM.height;
  if (large && ratioOk) {
    return check("og.image.valid", 1, `og:image is valid (${factText}).${xNote}`);
  }
  const problems = [
    large ? "" : minimum ? "smaller than the recommended 1200×630" : "smaller than the minimum 600×315",
    ratioOk ? "" : `the ratio is not 1.91:1`,
  ].filter(Boolean);
  return check(
    "og.image.valid",
    0.5,
    `og:image loads, but ${problems.join(" and ")} (${factText}).${xNote}`,
    `Use an image of ${OG_IMAGE_RECOMMENDED.width}×${OG_IMAGE_RECOMMENDED.height} pixels (ratio 1.91:1). Link previews crop or shrink other sizes.${xFix}`,
  );
}

/*
 * The integration with a page.
 */

/** The og:image facts for a report. */
export interface OgImageFacts {
  url: string;
  status: number | null;
  contentType: string | null;
  type?: ImageType;
  width?: number;
  height?: number;
  bytes: number | null;
  error?: string;
  /** True when twitter:image is absent or resolves to the same URL as og:image. Then X shows the same image. */
  twitterImageSame: boolean;
}

/** The absolute og:image URL of a page, or null (no og:image, or a `data:` URL). An invalid URL gives "". */
export function ogImageUrl($: Doc, finalUrl: string): string | null {
  const raw = meta($, "og:image") ?? meta($, "og:image:url") ?? meta($, "og:image:secure_url");
  if (!raw || /^\s*data:/i.test(raw)) return null;
  return absolutize(raw, documentBase($, finalUrl)) ?? "";
}

/**
 * The og.image.valid check and the facts for a page. Null when the page has no og:image or a `data:` og:image.
 * `cache` maps an absolute image URL to its request, so that a site audit fetches each image one time.
 */
export async function ogImageFor(
  $: Doc,
  finalUrl: string,
  ctx: FetchContext = {},
  cache?: Map<string, Promise<OgImageInfo>>,
): Promise<{ check: Check; facts: OgImageFacts } | null> {
  const url = ogImageUrl($, finalUrl);
  if (url === null) return null;
  let info: OgImageInfo;
  if (url === "") {
    info = { url: cap(meta($, "og:image") ?? "", CAP_URL), status: null, contentType: null, bytes: null, error: "The URL is not valid." };
  } else {
    let pending = cache?.get(url);
    if (!pending) {
      pending = fetchOgImage(url, ctx, cache ? SITE_OG_IMAGE_TIMEOUT_MS : OG_IMAGE_TIMEOUT_MS);
      cache?.set(url, pending);
    }
    info = await pending;
  }
  const rawTwitter = meta($, "twitter:image") ?? meta($, "twitter:image:src");
  const twitterUrl = rawTwitter ? absolutize(rawTwitter, documentBase($, finalUrl)) : null;
  const facts: OgImageFacts = {
    url: cap(info.url, CAP_URL),
    status: info.status,
    contentType: info.contentType && cap(info.contentType, 100),
    bytes: info.bytes,
    ...(info.type ? { type: info.type } : {}),
    ...(info.width !== undefined ? { width: info.width } : {}),
    ...(info.height !== undefined ? { height: info.height } : {}),
    ...(info.error ? { error: info.error } : {}),
    twitterImageSame: rawTwitter === null || twitterUrl === url,
  };
  return { check: ogImageCheck(info), facts };
}

/** `og.image.valid` for a page, or null when the page has no og:image (or a `data:` og:image). */
export async function ogImageCheckFor(
  $: Doc,
  finalUrl: string,
  ctx: FetchContext = {},
  cache?: Map<string, Promise<OgImageInfo>>,
): Promise<Check | null> {
  return (await ogImageFor($, finalUrl, ctx, cache))?.check ?? null;
}
