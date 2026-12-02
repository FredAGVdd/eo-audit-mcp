import { describe, expect, it } from "vitest";
import { MAX_LINE_LENGTH, createW3cState, detectFormat, normalizeHost, parseClfDate, parseLogLine } from "../src/verify/logs/parse.js";

const GPTBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.1; +https://openai.com/gptbot";
const CLAUDEBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)";
const GOOGLEBOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

const parse = (line: string) => parseLogLine(line, createW3cState());

describe("combined and common log format", () => {
  it("reads an nginx combined line with GPTBot", () => {
    const r = parse(`20.171.207.130 - - [10/Oct/2026:13:55:36 +0000] "GET /blog/post?q=1 HTTP/1.1" 200 2326 "-" "${GPTBOT}"`);
    expect(r).toEqual({
      time: new Date("2026-10-10T13:55:36Z"),
      ip: "20.171.207.130",
      host: null,
      path: "/blog/post?q=1",
      status: 200,
      userAgent: GPTBOT,
    });
  });

  it("reads an Apache vhost_combined line and removes the port from the host", () => {
    const r = parse(`Example.COM:443 160.79.104.10 - - [10/Oct/2026:13:55:36 +0200] "GET /p HTTP/2.0" 304 0 "https://example.com/" "${CLAUDEBOT}"`);
    expect(r?.host).toBe("example.com");
    expect(r?.ip).toBe("160.79.104.10");
    expect(r?.status).toBe(304);
    expect(r?.userAgent).toBe(CLAUDEBOT);
    expect(r?.time).toEqual(new Date("2026-10-10T11:55:36Z"));
  });

  it("reads an IPv6 client address", () => {
    const r = parse(`2001:4860:4801:10::1 - - [01/Nov/2026:00:00:01 -0500] "GET / HTTP/1.1" 200 512 "-" "${GOOGLEBOT}"`);
    expect(r?.ip).toBe("2001:4860:4801:10::1");
    expect(r?.time).toEqual(new Date("2026-11-01T05:00:01Z"));
    expect(r?.userAgent).toBe(GOOGLEBOT);
  });

  it("reads a common log line without a user agent", () => {
    const r = parse(`66.249.66.1 - frank [10/Oct/2026:13:55:36 +0000] "GET /a.html HTTP/1.0" 404 -`);
    expect(r?.status).toBe(404);
    expect(r?.path).toBe("/a.html");
    expect(r?.userAgent).toBe("");
  });

  it("reads escaped quotes in the user agent", () => {
    const r = parse(`1.2.3.4 - - [10/Oct/2026:13:55:36 +0000] "GET / HTTP/1.1" 200 1 "-" "a \\"quoted\\" agent"`);
    expect(r?.userAgent).toBe('a "quoted" agent');
  });

  it("takes the path and the host from a request with a full URL", () => {
    const r = parse(`1.2.3.4 - - [10/Oct/2026:13:55:36 +0000] "GET http://Shop.example.com/x?y=2 HTTP/1.1" 200 1 "-" "ua"`);
    expect(r?.path).toBe("/x?y=2");
    expect(r?.host).toBe("shop.example.com");
  });

  it.each([
    `1.2.3.4 - - [10/Oct/2026:13:55:36 +0000] "-" 400 0 "-" "-"`,
    `1.2.3.4 - - [10/Oct/2026:13:55:36 +0000] "\\x16\\x03\\x01\\x00\\xa5\\x01" 400 157 "-" "-"`,
    `1.2.3.4 - - [10/Oct/2026:13:55:36 +0000] "GET / HTTP/1.1" 999 0 "-" "-"`,
    `not-an-ip - - [10/Oct/2026:13:55:36 +0000] "GET / HTTP/1.1" 200 0 "-" "-"`,
  ])("returns null for a malformed request: %s", (line) => {
    expect(parse(line)).toBeNull();
  });

  it("parses the date with the offset", () => {
    expect(parseClfDate("31/Dec/2026:23:30:00 -0130")).toEqual(new Date("2027-01-01T01:00:00Z"));
    expect(parseClfDate("31/Foo/2026:23:30:00 +0000")).toBeNull();
  });
});

describe("JSON lines", () => {
  it("reads a Caddy access log line", () => {
    const line = JSON.stringify({
      level: "info",
      ts: 1791640536.524,
      logger: "http.log.access",
      msg: "handled request",
      request: {
        remote_ip: "10.0.0.1",
        client_ip: "66.249.66.1",
        proto: "HTTP/2.0",
        method: "GET",
        host: "example.com",
        uri: "/docs?x=1",
        headers: { "User-Agent": [GOOGLEBOT], Accept: ["*/*"] },
      },
      status: 200,
    });
    const r = parse(line);
    expect(r).toEqual({
      time: new Date(1791640536524),
      ip: "66.249.66.1",
      host: "example.com",
      path: "/docs?x=1",
      status: 200,
      userAgent: GOOGLEBOT,
    });
  });

  it("reads a Cloudflare Logpush line with a timestamp in nanoseconds", () => {
    const line = JSON.stringify({
      ClientIP: "2a06:98c0:3600::103",
      ClientRequestHost: "www.example.com",
      ClientRequestURI: "/pricing?ref=a",
      ClientRequestUserAgent: CLAUDEBOT,
      EdgeResponseStatus: 403,
      EdgeStartTimestamp: 1791640536123000000,
    });
    const r = parse(line);
    expect(r?.ip).toBe("2a06:98c0:3600::103");
    expect(r?.host).toBe("www.example.com");
    expect(r?.path).toBe("/pricing?ref=a");
    expect(r?.status).toBe(403);
    expect(r?.time?.getTime()).toBe(1791640536123);
  });

  it("reads a Cloudflare timestamp as an RFC 3339 string or as seconds", () => {
    const base = { ClientIP: "1.2.3.4", ClientRequestPath: "/a", ClientRequestHost: "x.com", EdgeResponseStatus: 200 };
    expect(parse(JSON.stringify({ ...base, EdgeStartTimestamp: "2026-10-10T13:55:36Z" }))?.time).toEqual(new Date("2026-10-10T13:55:36Z"));
    expect(parse(JSON.stringify({ ...base, EdgeStartTimestamp: 1791640536 }))?.time).toEqual(new Date(1791640536000));
  });

  it("reads a Vercel log drain line with a user agent array", () => {
    const line = JSON.stringify({
      id: "1",
      timestamp: 1791640536000,
      host: "my-app-abc123.vercel.app",
      source: "edge",
      proxy: {
        timestamp: 1791640536500,
        method: "GET",
        host: "example.com",
        path: "/about",
        userAgent: [GPTBOT],
        statusCode: 200,
        clientIp: "20.171.207.130",
      },
    });
    const r = parse(line);
    expect(r?.host).toBe("example.com");
    expect(r?.userAgent).toBe(GPTBOT);
    expect(r?.time?.getTime()).toBe(1791640536500);
    expect(r?.ip).toBe("20.171.207.130");
  });

  it("reads generic keys with a full URL and a status string", () => {
    const line = JSON.stringify({
      "@timestamp": "2026-10-10T13:55:36.000Z",
      remote_addr: "1.2.3.4",
      url: "https://Example.com:8443/a/b?c=d",
      status: "301",
      http_user_agent: GOOGLEBOT,
    });
    const r = parse(line);
    expect(r).toEqual({
      time: new Date("2026-10-10T13:55:36Z"),
      ip: "1.2.3.4",
      host: "example.com",
      path: "/a/b?c=d",
      status: 301,
      userAgent: GOOGLEBOT,
    });
  });

  it("opens a wrapper object from vercel logs --json and reads the Vercel field names", () => {
    const line = JSON.stringify({
      type: "request",
      data: {
        timestamp: 1791640536000,
        requestPath: "/docs?page=2",
        requestHostname: "Example.com",
        responseStatusCode: 200,
        clientIp: "20.171.207.130",
        clientUserAgent: GPTBOT,
      },
    });
    expect(parse(line)).toEqual({
      time: new Date(1791640536000),
      ip: "20.171.207.130",
      host: "example.com",
      path: "/docs?page=2",
      status: 200,
      userAgent: GPTBOT,
    });
    const event = JSON.stringify({ event: { ip: "1.2.3.4", path: "/e", httpStatus: 404, requestHost: "a.example.com" } });
    expect(parse(event)).toMatchObject({ ip: "1.2.3.4", path: "/e", status: 404, host: "a.example.com" });
  });

  it("returns null for a summary line and keeps the query of proxy.path", () => {
    expect(parse(JSON.stringify({ type: "summary", data: { ip: "1.2.3.4", path: "/a", status: 200 } }))).toBeNull();
    const line = JSON.stringify({ proxy: { clientIp: "1.2.3.4", path: "/s?q=geo&x=1", statusCode: 200, userAgent: "ua" } });
    expect(parse(line)?.path).toBe("/s?q=geo&x=1");
  });

  it.each([
    ['{"ip":"1.2.3.4","path":"/a"}', "no status"],
    ['{"ip":"1.2.3.4","status":200}', "no path"],
    ['{"path":"/a","status":200}', "no IP address"],
    ['{"ip":"1.2.3.4","path":"/a","status":42}', "a status out of range"],
    ['{"ip":"1.2.3.4","path":"a","status":200}', "a path without a slash"],
    ['{"ip":"1.2.3.4", "path":', "malformed JSON"],
    ["[1,2,3]", "an array"],
  ])("returns null for %s (%s)", (line) => {
    expect(parse(line)).toBeNull();
  });
});

describe("W3C extended log format", () => {
  it("reads a CloudFront log with header lines and an encoded user agent", () => {
    const state = createW3cState();
    expect(parseLogLine("#Version: 1.0", state)).toBeNull();
    expect(
      parseLogLine(
        "#Fields: date time x-edge-location sc-bytes c-ip cs-method cs(Host) cs-uri-stem sc-status cs(Referer) cs(User-Agent) cs-uri-query cs(Cookie) x-edge-result-type x-edge-request-id x-host-header cs-protocol",
        state,
      ),
    ).toBeNull();
    const ua = encodeURIComponent(GPTBOT);
    const line = [
      "2026-10-10",
      "13:55:36",
      "FRA56-C1",
      "2326",
      "20.171.207.130",
      "GET",
      "d111111abcdef8.cloudfront.net",
      "/blog/post",
      "200",
      "-",
      ua,
      "q=1",
      "-",
      "Hit",
      "abc==",
      "www.Example.com",
      "https",
    ].join("\t");
    expect(detectFormat(line, state)).toBe("w3c");
    expect(parseLogLine(line, state)).toEqual({
      time: new Date("2026-10-10T13:55:36Z"),
      ip: "20.171.207.130",
      host: "www.example.com",
      path: "/blog/post?q=1",
      status: 200,
      userAgent: GPTBOT,
    });
  });

  it("uses the CloudFront columns for a tab-separated line without a header", () => {
    const line = ["2026-10-10", "13:55:36", "FRA56-C1", "1", "66.249.66.1", "GET", "d1.cloudfront.net", "/", "404", "-", "UA%20x", "-"].join("\t");
    const r = parse(line);
    expect(r?.path).toBe("/");
    expect(r?.host).toBe("d1.cloudfront.net");
    expect(r?.userAgent).toBe("UA x");
  });

  it("reads an IIS log line with a plus sign for a space", () => {
    const state = createW3cState();
    parseLogLine("#Software: Microsoft Internet Information Services 10.0", state);
    parseLogLine("#Fields: date time s-ip cs-method cs-uri-stem cs-uri-query s-port cs-username c-ip cs(User-Agent) cs(Referer) sc-status sc-substatus sc-win32-status time-taken", state);
    const r = parseLogLine(
      "2026-10-10 13:55:36 10.0.0.5 GET /default.aspx id=7 443 - 66.249.66.1 Mozilla/5.0+(compatible;+Googlebot/2.1) - 200 0 0 15",
      state,
    );
    expect(r?.path).toBe("/default.aspx?id=7");
    expect(r?.userAgent).toBe("Mozilla/5.0 (compatible; Googlebot/2.1)");
    expect(r?.host).toBeNull();
  });

  it("keeps a malformed percent sequence in the user agent", () => {
    const line = ["2026-10-10", "13:55:36", "X", "1", "1.2.3.4", "GET", "d1.cloudfront.net", "/", "200", "-", "bad%E0%A4%20ua", "-"].join("\t");
    expect(parse(line)?.userAgent).toBe("bad%E0%A4 ua");
  });
});

describe("hostile input", () => {
  it.each([
    ["an empty line", ""],
    ["a comment", "# hello"],
    ["random text", "hello world"],
    ["an unbalanced quote", `1.2.3.4 - - [10/Oct/2026:13:55:36 +0000] "GET / HTTP/1.1 200 1 "-`],
    ["an unbalanced bracket", `1.2.3.4 - - [10/Oct/2026:13:55:36 +0000 "GET / HTTP/1.1" 200 1`],
    ["many quotes", '"'.repeat(10_000)],
    ["many brackets", "[".repeat(10_000)],
    ["deep JSON", "[".repeat(5000) + "]".repeat(5000)],
    ["binary data", "\u0000\u0001ÿ�".repeat(100)],
  ])("returns null for %s", (_name, line) => {
    expect(() => parse(line)).not.toThrow();
    expect(parse(line)).toBeNull();
  });

  it("ignores a line that is longer than the limit", () => {
    const longUa = "x".repeat(MAX_LINE_LENGTH);
    const line = `1.2.3.4 - - [10/Oct/2026:13:55:36 +0000] "GET / HTTP/1.1" 200 1 "-" "${longUa}"`;
    expect(parse(line)).toBeNull();
  });

  it("parses a long line of spaces and quotes fast", () => {
    const line = `1.2.3.4 - - [10/Oct/2026:13:55:36 +0000] "GET / HTTP/1.1" 200 1 "-" "${'\\"'.repeat(7000)}`;
    const start = performance.now();
    expect(parse(line)).toBeNull();
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("helpers", () => {
  it("normalizes a host", () => {
    expect(normalizeHost("Example.COM.:443")).toBe("example.com");
    expect(normalizeHost("[2001:db8::1]:8080")).toBe("2001:db8::1");
    expect(normalizeHost("-")).toBeNull();
  });

  it("detects the format of a line", () => {
    expect(detectFormat('{"a":1}')).toBe("json");
    expect(detectFormat("#Fields: date")).toBe("w3c");
    expect(detectFormat(`1.2.3.4 - - [x] "GET / HTTP/1.1" 200 1`)).toBe("combined");
    expect(detectFormat("hello")).toBeNull();
  });
});
