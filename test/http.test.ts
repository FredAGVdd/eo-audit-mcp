import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { AuditError, fetchHtml, fetchText, isHtml, metaCharset, normalizeUrl, USER_AGENT } from "../src/http.js";
import { VERSION } from "../src/version.js";
import { auditError, growthRatio, LINEAR, stubFetch } from "./helpers.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("normalizeUrl", () => {
  it("upgrades a bare host to https", () => {
    expect(normalizeUrl("example.com/page").href).toBe("https://example.com/page");
    expect(normalizeUrl("  http://example.com  ").href).toBe("http://example.com/");
  });

  it("rejects non-http schemes", () => {
    expect(() => normalizeUrl("ftp://example.com")).toThrow(AuditError);
    try {
      normalizeUrl("ftp://example.com");
    } catch (e) {
      expect((e as AuditError).code).toBe("INVALID_URL");
    }
  });

  it("rejects empty and unparsable input", () => {
    expect(() => normalizeUrl("   ")).toThrow(/empty/);
    expect(() => normalizeUrl("http://")).toThrow(AuditError);
  });
});

describe("isHtml", () => {
  it("accepts html content types and sniffs headerless bodies", () => {
    expect(isHtml("text/html; charset=utf-8", "")).toBe(true);
    expect(isHtml("application/xhtml+xml", "")).toBe(true);
    expect(isHtml("", "  <!DOCTYPE html><html>")).toBe(true);
    expect(isHtml("", "{}")).toBe(false);
    expect(isHtml("application/json", "<html>")).toBe(false);
  });
});

describe("fetchText / fetchHtml", () => {
  it("returns body, status, content type and X-Robots-Tag, and sends our User-Agent", async () => {
    const fn = stubFetch(
      () =>
        new Response("<!doctype html><p>hi</p>", {
          headers: { "content-type": "text/html", "x-robots-tag": "noindex" },
        }),
    );
    const r = await fetchHtml("example.com");
    expect(r).toMatchObject({
      url: "https://example.com/",
      finalUrl: "https://example.com/",
      status: 200,
      contentType: "text/html",
      xRobotsTag: "noindex",
      body: "<!doctype html><p>hi</p>",
    });
    const init = fn.mock.calls[0]?.[1];
    expect((init?.headers as Record<string, string>)["user-agent"]).toBe(USER_AGENT);
  });

  it("maps application/json to NOT_HTML", async () => {
    stubFetch(() => new Response("{}", { headers: { "content-type": "application/json" } }));
    const e = await auditError(fetchHtml("https://example.com/api"));
    expect(e.code).toBe("NOT_HTML");
    expect(e.details.contentType).toBe("application/json");
  });

  it("maps 404 to HTTP_ERROR in fetchHtml but not in fetchText", async () => {
    stubFetch(() => new Response("nope", { status: 404, headers: { "content-type": "text/html" } }));
    const e = await auditError(fetchHtml("https://example.com/missing"));
    expect(e.code).toBe("HTTP_ERROR");
    expect(e.details.status).toBe(404);
    expect((await fetchText("https://example.com/missing")).status).toBe(404);
  });

  it("maps a TimeoutError to TIMEOUT", async () => {
    stubFetch(() => {
      const err = new Error("The operation was aborted due to timeout");
      err.name = "TimeoutError";
      throw err;
    });
    const e = await auditError(fetchText("https://example.com", { timeoutMs: 1234 }));
    expect(e.code).toBe("TIMEOUT");
    expect(e.details.timeoutMs).toBe(1234);
  });

  it("maps other fetch failures to NETWORK_ERROR with the cause code", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    });
    const e = await auditError(fetchText("https://nope.invalid"));
    expect(e.code).toBe("NETWORK_ERROR");
    expect(e.details.reason).toBe("ENOTFOUND");
    expect(e.toJSON()).toMatchObject({ code: "NETWORK_ERROR", url: "https://nope.invalid/" });
  });

  it("rejects an oversized declared content-length with TOO_LARGE", async () => {
    stubFetch(() => new Response("small", { headers: { "content-type": "text/html", "content-length": "999999" } }));
    const e = await auditError(fetchText("https://example.com", { maxBytes: 1000 }));
    expect(e.code).toBe("TOO_LARGE");
    expect(e.details.maxBytes).toBe(1000);
  });

  it("rejects an oversized streamed body with TOO_LARGE", async () => {
    const chunk = new Uint8Array(400).fill(97);
    stubFetch(() => {
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent++ < 10) controller.enqueue(chunk);
          else controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/html" } });
    });
    const e = await auditError(fetchText("https://example.com", { maxBytes: 1000 }));
    expect(e.code).toBe("TOO_LARGE");
    expect(e.message).toMatch(/exceeded/);
  });

  it("maps a body stream error mid-read to NETWORK_ERROR", async () => {
    stubFetch(() => {
      let n = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (n++ === 0) controller.enqueue(new TextEncoder().encode("<!doctype html>"));
          else controller.error(new TypeError("terminated", { cause: { code: "ECONNRESET" } }));
        },
      });
      return new Response(body, { headers: { "content-type": "text/html" } });
    });
    const e = await auditError(fetchText("https://example.com"));
    expect(e.code).toBe("NETWORK_ERROR");
    expect(e.details.reason).toBe("ECONNRESET");
  });

  it("maps a TimeoutError during the body read to TIMEOUT", async () => {
    stubFetch(() => {
      let n = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (n++ === 0) controller.enqueue(new Uint8Array([97]));
          else controller.error(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
        },
      });
      return new Response(body, { headers: { "content-type": "text/plain" } });
    });
    const e = await auditError(fetchText("https://example.com", { timeoutMs: 50 }));
    expect(e.code).toBe("TIMEOUT");
    expect(e.details.timeoutMs).toBe(50);
  });

  it("truncate keeps the first maxBytes and sets truncated", async () => {
    const chunk = new Uint8Array(400).fill(97);
    stubFetch(() => {
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent++ < 10) controller.enqueue(chunk);
          else controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/plain", "content-length": "4000" } });
    });
    const r = await fetchText("https://example.com/robots.txt", { maxBytes: 1000, truncate: true });
    expect(r.truncated).toBe(true);
    expect(r.body).toHaveLength(1000);
  });

  it("does not set truncated when the body is exactly maxBytes", async () => {
    stubFetch(() => new Response("a".repeat(1000), { headers: { "content-type": "text/plain" } }));
    const r = await fetchText("https://example.com/robots.txt", { maxBytes: 1000, truncate: true });
    expect(r.body).toHaveLength(1000);
    expect(r).not.toHaveProperty("truncated");
    const strict = await fetchText("https://example.com/robots.txt", { maxBytes: 1000 });
    expect(strict).not.toHaveProperty("truncated");
  });

  it("returns an empty body for a bodiless response and uses finalUrl from redirects", async () => {
    stubFetch(() => {
      const r = new Response(null, { status: 204 });
      Object.defineProperty(r, "url", { value: "https://example.com/moved" });
      return r;
    });
    const r = await fetchText("https://example.com/");
    expect(r.body).toBe("");
    expect(r.finalUrl).toBe("https://example.com/moved");
  });

  it("decodes the body with the declared charset", async () => {
    const latin1 = Uint8Array.from([0x63, 0x61, 0x66, 0xe9]); // "café" in ISO-8859-1
    stubFetch(() => new Response(latin1, { headers: { "content-type": "text/html; charset=ISO-8859-1" } }));
    expect((await fetchText("https://example.com")).body).toBe("café");
  });

  it("falls back to UTF-8 for an unknown charset", async () => {
    stubFetch(
      () => new Response(new TextEncoder().encode("café"), { headers: { "content-type": "text/html; charset=bogus" } }),
    );
    expect((await fetchText("https://example.com")).body).toBe("café");
  });

  it("throws INVALID_URL before it fetches", async () => {
    const fn = stubFetch(() => new Response(""));
    const e = await auditError(fetchText("ftp://x"));
    expect(e.code).toBe("INVALID_URL");
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("version and user agent", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

  it("reads VERSION from package.json", () => {
    expect(VERSION).toBe(pkg.version);
  });

  it("puts the package version in USER_AGENT", () => {
    expect(USER_AGENT).toBe(`eo-audit-mcp/${pkg.version} (+https://github.com/FredAGVdd/eo-audit-mcp)`);
  });

  it("sends a different user agent when the caller gives one, and reports cf-mitigated", async () => {
    const fn = vi.fn(async () => new Response("<html></html>", { headers: { "cf-mitigated": "challenge" } }));
    vi.stubGlobal("fetch", fn);
    try {
      const r = await fetchText("https://example.com/", { userAgent: "TestBot/1.0" });
      const init = (fn.mock.calls[0] as unknown[] | undefined)?.[1] as RequestInit | undefined;
      expect((init?.headers as Record<string, string>)["user-agent"]).toBe("TestBot/1.0");
      expect(r.cfMitigated).toBe("challenge");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("normalizeUrl: host and port", () => {
  it.each([
    ["example.com:8443/path", "https://example.com:8443/path"],
    ["https:example.com", "https://example.com/"],
    // Loopback hosts use http as the default (local dev servers usually do not use TLS).
    ["localhost:3000", "http://localhost:3000/"],
    ["localhost", "http://localhost/"],
    ["127.0.0.1:8080/x", "http://127.0.0.1:8080/x"],
    ["[::1]:3000", "http://[::1]:3000/"],
    ["app.localhost:5173", "http://app.localhost:5173/"],
    ["https://localhost:3000", "https://localhost:3000/"],
    ["localhost.example.com", "https://localhost.example.com/"],
  ])("%s → %s", (input, expected) => {
    expect(normalizeUrl(input).href).toBe(expected);
  });

  it("rejects explicit non-http schemes", () => {
    expect(() => normalizeUrl("javascript:alert(1)")).toThrow(/Only http/);
    expect(() => normalizeUrl("file:///etc/passwd")).toThrow(/Only http/);
  });

  it("rejects URLs with credentials and does not echo them", () => {
    try {
      normalizeUrl("https://user:hunter2@example.com/");
      expect.unreachable();
    } catch (e) {
      expect((e as AuditError).code).toBe("INVALID_URL");
      expect(JSON.stringify((e as AuditError).toJSON())).not.toContain("hunter2");
    }
  });
});

describe("fetchText: charset and truncation", () => {
  it("honours <meta charset> when the Content-Type header has none", async () => {
    // "café" in windows-1252: é = 0xE9
    const bytes = new Uint8Array([
      ...new TextEncoder().encode('<html><head><meta charset="windows-1252"></head><body>caf'),
      0xe9,
      ...new TextEncoder().encode("</body></html>"),
    ]);
    vi.stubGlobal("fetch", async () => new Response(bytes, { headers: { "content-type": "text/html" } }));
    const r = await fetchText("https://example.com");
    expect(r.body).toContain("café");
  });

  it("truncates and does not fail when the `truncate` option is set", async () => {
    vi.stubGlobal("fetch", async () => new Response("x".repeat(2000), { headers: { "content-type": "text/plain" } }));
    const r = await fetchText("https://example.com/robots.txt", { maxBytes: 100, truncate: true });
    expect(r.body).toHaveLength(100);
  });
});

describe("metaCharset", () => {
  const enc = (s: string) => new TextEncoder().encode(s);

  it("scans unclosed <meta runs in linear time", () => {
    expect(growthRatio((n) => enc("<meta".repeat(n)), metaCharset, 2_500)).toBeLessThan(LINEAR);
  });

  it("finds the charset in a meta charset or a http-equiv Content-Type tag", () => {
    expect(metaCharset(enc('<meta name="x"><meta charset="windows-1252">'))).toBe("windows-1252");
    expect(metaCharset(enc('<meta http-equiv="Content-Type" content="text/html; charset=ISO-8859-1">'))).toBe(
      "iso-8859-1",
    );
    expect(metaCharset(enc("<meta name=viewport>"))).toBeNull();
  });
});

describe("fetchText with a caller signal", () => {
  it("stops a request in progress with the code ABORTED when the caller signal aborts", async () => {
    stubFetch(
      (_u, init) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const controller = new AbortController();
    const p = fetchText("https://example.com/slow", { signal: controller.signal });
    controller.abort();
    const err = await auditError(p);
    expect(err.code).toBe("ABORTED");
  });

  it("still gives TIMEOUT when the timeout ends the request and the caller signal did not abort", async () => {
    stubFetch(
      (_u, init) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const err = await auditError(fetchText("https://example.com/slow", { signal: new AbortController().signal, timeoutMs: 20 }));
    expect(err.code).toBe("TIMEOUT");
  });

  it("uses the final redirect hop URL in TOO_LARGE when the stub Response has no url", async () => {
    stubFetch((u) => {
      if (u.pathname === "/") return new Response(null, { status: 301, headers: { location: "https://example.com/big" } });
      return new Response("small", { headers: { "content-type": "text/html", "content-length": "999999" } });
    });
    const err = await auditError(fetchText("https://example.com/", { maxBytes: 1000, blockPrivateNetworks: true }));
    expect(err.code).toBe("TOO_LARGE");
    expect(err.details.url).toBe("https://example.com/big");
  });
});
