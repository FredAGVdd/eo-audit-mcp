import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalIp, clearIpListCache, createIpVerifier, parseIpList, VERIFIERS } from "../src/verify/ip-ranges.js";
import { analyzeCrawlerLogs, crawlerToken, pathOnly, sameSite, verdictOf } from "../src/verify/logs/analyze.js";
import { describeVerifyConfig, hasVerifiedSource, loadVerifyConfig, redactSecrets } from "../src/verify/config.js";
import { interpretFetch, fetchWithAnthropic, webFetchToolType } from "../src/verify/vendor/anthropic.js";
import { resetVendorFetchCache, SETUP_TEXT, verifyCrawlerAccess } from "../src/tools/verify-crawler-access.js";
import { runVerify } from "../src/cli/verify.js";
import type { LogRecord, LogSource } from "../src/verify/types.js";
import { stubFetch } from "./helpers.js";

const LISTS: Record<string, unknown> = {
  "https://openai.com/searchbot.json": { prefixes: [{ ipv4Prefix: "104.210.140.128/28" }] },
  "https://claude.com/crawling/bots.json": { prefixes: [{ ipv4Prefix: "216.73.216.0/22" }, { ipv6Prefix: "2600:1f28:365:80b0::/60" }] },
  "https://www.perplexity.ai/perplexitybot.json": { prefixes: [{ ipv4Prefix: "107.20.236.150/32" }] },
};

function stubLists() {
  return stubFetch((url) => {
    const body = LISTS[url.href];
    return body ? new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }) : new Response("no", { status: 404 });
  });
}

const noDns = { reverse: async () => [] as string[], lookup: async () => [] as string[] };

function memorySource(records: LogRecord[]): LogSource {
  return {
    kind: "memory",
    label: "test log",
    async *records() {
      yield* records;
    },
  };
}

const now = new Date("2026-11-04T12:00:00Z");
const rec = (ip: string, ua: string, status: number, path = "/", over: Partial<LogRecord> = {}): LogRecord => ({
  time: now,
  ip,
  host: "example.com",
  path,
  status,
  userAgent: ua,
  ...over,
});

beforeEach(() => clearIpListCache());

describe("IP lists", () => {
  it("parses IPv4 and IPv6 prefixes and ignores bad entries", () => {
    const list = parseIpList(JSON.stringify({ prefixes: [{ ipv4Prefix: "10.0.0.0/8" }, { ipv6Prefix: "2001:db8::/32" }, { ipv4Prefix: "bad" }, 5] }));
    expect(list?.check("10.1.2.3", "ipv4")).toBe(true);
    expect(list?.check("2001:db8::1", "ipv6")).toBe(true);
    expect(list?.check("11.0.0.1", "ipv4")).toBe(false);
  });

  it("gives null for JSON without prefixes", () => {
    expect(parseIpList("not json")).toBeNull();
    expect(parseIpList("{}")).toBeNull();
  });

  it("has one Anthropic list for all Anthropic crawlers", () => {
    expect(VERIFIERS["ClaudeBot"]?.lists).toEqual(VERIFIERS["Claude-SearchBot"]?.lists);
  });
});

describe("IP verifier", () => {
  it("verifies an IP in the list of the vendor and calls another IP spoofed", async () => {
    stubLists();
    const v = createIpVerifier({ dnsImpl: noDns });
    expect(await v.verify("OAI-SearchBot", "104.210.140.130")).toBe("verified");
    expect(await v.verify("OAI-SearchBot", "203.0.113.9")).toBe("spoofed");
    expect(await v.verify("Claude-SearchBot", "2600:1f28:365:80b0::1")).toBe("verified");
  });

  it("calls a crawler without a published method unverifiable", async () => {
    const v = createIpVerifier({ dnsImpl: noDns });
    expect(await v.verify("Amzn-SearchBot", "1.2.3.4")).toBe("unverifiable");
  });

  it("gives unknown when the log has no IP or the list is not available", async () => {
    stubFetch(() => new Response("down", { status: 503 }));
    const v = createIpVerifier({ dnsImpl: noDns });
    expect(await v.verify("GPTBot", "")).toBe("unknown");
    expect(await v.verify("GPTBot", "1.2.3.4")).toBe("unknown");
    expect(v.unavailableLists()).toBe(1);
  });

  it("verifies by reverse DNS only when the name resolves back to the same IP", async () => {
    stubFetch(() => new Response("down", { status: 503 }));
    const dnsImpl = {
      reverse: async (ip: string) => (ip === "66.249.66.1" ? ["crawl-66-249-66-1.googlebot.com."] : ["fake.googlebot.com.evil.net"]),
      lookup: async (host: string) => (host.startsWith("crawl-66-249-66-1") ? ["66.249.66.1"] : ["9.9.9.9"]),
    };
    const v = createIpVerifier({ dnsImpl });
    expect(await v.verify("Googlebot", "66.249.66.1")).toBe("verified");
    expect(await v.verify("Googlebot", "9.9.9.8")).toBe("spoofed");
  });
});

describe("review fixes", () => {
  it("changes an IPv4-mapped IPv6 address to IPv4 before the list check", async () => {
    stubLists();
    const v = createIpVerifier({ dnsImpl: noDns });
    expect(canonicalIp("::ffff:104.210.140.130")).toBe("104.210.140.130");
    expect(await v.verify("OAI-SearchBot", "::ffff:104.210.140.130")).toBe("verified");
  });

  it("does not call a crawler spoofed after a DNS timeout or server error, and tries again later", async () => {
    stubFetch(() => new Response("down", { status: 503 }));
    let calls = 0;
    const dnsImpl = {
      reverse: async () => {
        calls++;
        throw Object.assign(new Error("SERVFAIL"), { code: "ESERVFAIL" });
      },
      lookup: async () => [] as string[],
    };
    const v = createIpVerifier({ dnsImpl });
    expect(await v.verify("Googlebot", "66.249.66.1")).toBe("unknown");
    expect(await v.verify("Googlebot", "66.249.66.1")).toBe("unknown");
    expect(calls).toBe(2);
  });

  it("calls an IP without a PTR name spoofed", async () => {
    stubFetch(() => new Response("down", { status: 503 }));
    const dnsImpl = {
      reverse: async () => {
        throw Object.assign(new Error("no name"), { code: "ENOTFOUND" });
      },
      lookup: async () => [] as string[],
    };
    expect(await createIpVerifier({ dnsImpl }).verify("Googlebot", "9.9.9.9")).toBe("spoofed");
  });

  it("gets a failed list only one time in ten minutes", async () => {
    const fetchFn = stubFetch(() => new Response("down", { status: 503 }));
    const v = createIpVerifier({ dnsImpl: noDns });
    for (let i = 0; i < 5; i++) await v.verify("GPTBot", "1.2.3.4");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("removes the query from the paths in the report", async () => {
    stubLists();
    expect(pathOnly("/reset?token=abc#x")).toBe("/reset");
    const report = await analyzeCrawlerLogs(
      memorySource([rec("216.73.216.10", "Claude-SearchBot/1.0", 403, "/reset?email=a@b.c")]),
      { host: "example.com", since: new Date("2026-10-28T00:00:00Z") },
      createIpVerifier({ dnsImpl: noDns }),
    );
    expect(JSON.stringify(report)).not.toContain("a@b.c");
    expect(report.crawlers.find((c) => c.token === "Claude-SearchBot")?.blockedPaths[0]?.path).toBe("/reset");
  });

  it("does not count crawler records without a time, and counts records without a host", async () => {
    stubLists();
    const report = await analyzeCrawlerLogs(
      memorySource([
        rec("216.73.216.10", "Claude-SearchBot/1.0", 403, "/", { time: null }),
        rec("104.210.140.130", "OAI-SearchBot/1.0", 200, "/", { host: null }),
      ]),
      { host: "example.com", since: new Date("2026-10-28T00:00:00Z") },
      createIpVerifier({ dnsImpl: noDns }),
    );
    expect(report.recordsWithoutTime).toBe(1);
    expect(report.recordsWithoutHost).toBe(1);
    expect(report.crawlers.find((c) => c.token === "Claude-SearchBot")?.verdict).toBe("not-seen");
  });

  it("marks a report that the caller stopped", async () => {
    stubLists();
    const ctl = new AbortController();
    ctl.abort();
    const report = await analyzeCrawlerLogs(
      memorySource([rec("104.210.140.130", "OAI-SearchBot/1.0", 200)]),
      { host: "example.com", since: new Date("2026-10-28T00:00:00Z") },
      createIpVerifier({ dnsImpl: noDns }),
      { signal: ctl.signal },
    );
    expect(report.stopped).toBe(true);
  });

  it("does one paid Anthropic fetch for repeated calls on the same URL", async () => {
    resetVendorFetchCache();
    let calls = 0;
    const content = [{ type: "web_fetch_tool_result", content: { type: "web_fetch_result", url: "https://example.com/" } }];
    const client = { messages: { create: async () => (calls++, { content }) } };
    const config = { anthropic: { apiKey: "k-123456", model: "claude-opus-5-5" } };
    const run = () => verifyCrawlerAccess("https://example.com/", {}, config, { anthropicClient: client as never });
    expect((await run()).vendorFetch.anthropic?.outcome).toBe("reached");
    const second = await run();
    expect(second.vendorFetch.anthropic?.note).toContain("less than 10 minutes ago");
    expect(calls).toBe(1);
  });
});

describe("log analysis", () => {
  it("finds the most specific crawler token", () => {
    expect(crawlerToken("Mozilla/5.0 (compatible; Claude-SearchBot/1.0)")).toBe("Claude-SearchBot");
    expect(crawlerToken("Mozilla/5.0 (compatible; ClaudeBot/1.0)")).toBe("ClaudeBot");
    expect(crawlerToken("Mozilla/5.0 Chrome/141")).toBeNull();
  });

  it("treats www and the apex as one site", () => {
    expect(sameSite("www.example.com", "example.com")).toBe(true);
    expect(sameSite("blog.example.com", "example.com")).toBe(false);
    expect(sameSite(null, "example.com")).toBe(true);
  });

  it("gives a verdict from the verified statuses", () => {
    const groups = (blocked: number, ok: number, serverError = 0) => ({ ok, redirect: 0, blocked, rateLimited: 0, notFound: 0, otherClientError: 0, serverError });
    expect(verdictOf({ verified: 10, spoofed: 0, unverified: 0, verifiedStatuses: groups(6, 4) })).toBe("blocked");
    expect(verdictOf({ verified: 100, spoofed: 0, unverified: 0, verifiedStatuses: groups(3, 97) })).toBe("partly-blocked");
    expect(verdictOf({ verified: 10, spoofed: 0, unverified: 0, verifiedStatuses: groups(0, 7, 3) })).toBe("server-errors");
    expect(verdictOf({ verified: 10, spoofed: 0, unverified: 0, verifiedStatuses: groups(0, 10) })).toBe("ok");
    expect(verdictOf({ verified: 0, spoofed: 4, unverified: 0, verifiedStatuses: groups(0, 0) })).toBe("only-spoofed");
  });

  it("separates the real crawler from requests that copy its user agent", async () => {
    stubLists();
    const records = [
      ...Array.from({ length: 4 }, () => rec("216.73.216.10", "Claude-SearchBot/1.0", 403, "/pricing")),
      rec("216.73.216.11", "Claude-SearchBot/1.0", 200),
      ...Array.from({ length: 3 }, () => rec("203.0.113.9", "PerplexityBot/1.0", 403)),
      rec("104.210.140.130", "OAI-SearchBot/1.0", 200, "/", { host: "other.org" }),
      rec("104.210.140.130", "OAI-SearchBot/1.0", 200, "/", { time: new Date("2026-01-01T00:00:00Z") }),
    ];
    const report = await analyzeCrawlerLogs(
      memorySource(records),
      { host: "example.com", since: new Date("2026-10-28T00:00:00Z") },
      createIpVerifier({ dnsImpl: noDns }),
    );
    const by = Object.fromEntries(report.crawlers.map((c) => [c.token, c]));
    expect(by["Claude-SearchBot"]?.verdict).toBe("blocked");
    expect(by["Claude-SearchBot"]?.blockedPaths).toEqual([{ path: "/pricing", count: 4 }]);
    expect(by["PerplexityBot"]?.verdict).toBe("only-spoofed");
    expect(by["OAI-SearchBot"]?.verdict).toBe("not-seen");
    expect(JSON.stringify(report)).not.toContain("216.73.216.10");
    expect(JSON.stringify(report)).not.toContain("203.0.113.9");
  });

  it("counts the requests of a grouped record", async () => {
    stubLists();
    const report = await analyzeCrawlerLogs(
      memorySource([rec("104.210.140.130", "OAI-SearchBot/1.0", 200, "/", { count: 40 })]),
      { host: "example.com", since: new Date("2026-10-28T00:00:00Z") },
      createIpVerifier({ dnsImpl: noDns }),
    );
    expect(report.crawlers.find((c) => c.token === "OAI-SearchBot")?.verified).toBe(40);
  });
});

describe("configuration", () => {
  it("reads a source only when all of its variables are set", () => {
    expect(hasVerifiedSource(loadVerifyConfig({}))).toBe(false);
    expect(loadVerifyConfig({ EO_AUDIT_GSC_PROPERTY: "sc-domain:example.com" }).google).toBeUndefined();
    expect(loadVerifyConfig({ EO_AUDIT_LOG_FILES: "/a.log, /b.log" }).logFiles).toEqual(["/a.log", "/b.log"]);
  });

  it("does not use a general ANTHROPIC_API_KEY", () => {
    expect(loadVerifyConfig({ ANTHROPIC_API_KEY: "sk-ant-general" }).anthropic).toBeUndefined();
  });

  it("describes the configuration with names only, never values", () => {
    const config = loadVerifyConfig({ EO_AUDIT_CLOUDFLARE_API_TOKEN: "cf-secret-123456", EO_AUDIT_ANTHROPIC_API_KEY: "sk-ant-secret-1" });
    const text = JSON.stringify(describeVerifyConfig(config));
    expect(text).toContain("Cloudflare");
    expect(text).not.toContain("cf-secret");
    expect(text).not.toContain("sk-ant-secret");
  });

  it("removes secrets from a text", () => {
    const config = loadVerifyConfig({ EO_AUDIT_ANTHROPIC_API_KEY: "sk-ant-secret-1" });
    expect(redactSecrets("bad key sk-ant-secret-1 here", config)).toBe("bad key [redacted] here");
  });
});

describe("Anthropic vendor fetch", () => {
  it("selects the tool version for the model", () => {
    expect(webFetchToolType("claude-opus-5-5")).toBe("web_fetch_20260209");
    expect(webFetchToolType("claude-haiku-5-5")).toBe("web_fetch_20250910");
  });

  it("interprets a successful fetch", () => {
    const r = interpretFetch([
      { type: "server_tool_use", name: "web_fetch" },
      { type: "web_fetch_tool_result", content: { type: "web_fetch_result", url: "https://example.com/", retrieved_at: "2026-11-04T10:00:00Z" } },
    ]);
    expect(r.outcome).toBe("reached");
    expect(r.retrievedAt).toBe("2026-11-04T10:00:00Z");
  });

  it("interprets an HTTP error as a sign of a block", () => {
    expect(interpretFetch([{ type: "web_fetch_tool_result", content: { type: "web_fetch_tool_error", error_code: "url_not_accessible" } }]).outcome).toBe("http-error");
    expect(interpretFetch([{ type: "web_fetch_tool_result", content: { type: "web_fetch_tool_error", error_code: "url_not_allowed" } }]).outcome).toBe("not-allowed");
    expect(interpretFetch([{ type: "text", text: "done" }]).outcome).toBe("inconclusive");
  });

  it("sends one fetch for the host of the page only, and never puts the key in the result", async () => {
    let request: Record<string, unknown> | undefined;
    const client = {
      messages: {
        create: async (body: Record<string, unknown>) => {
          request = body;
          throw new Error("boom sk-ant-secret-key-1");
        },
      },
    };
    const r = await fetchWithAnthropic({ apiKey: "sk-ant-secret-key-1", model: "claude-opus-5-5" }, "https://www.example.com/p", {
      client: client as never,
    });
    const tool = (request?.tools as Array<Record<string, unknown>>)[0];
    expect(tool?.max_uses).toBe(1);
    expect(tool?.allowed_domains).toEqual(["www.example.com"]);
    expect(r.outcome).toBe("inconclusive");
    expect(JSON.stringify(r)).not.toContain("sk-ant-secret");
  });
});

describe("verify_crawler_access", () => {
  it("returns the setup steps when no source is configured", async () => {
    const r = await verifyCrawlerAccess("https://example.com/", {}, undefined);
    expect(r.setup).toBe(SETUP_TEXT);
    expect(r.logs).toEqual([]);
  });

  it("puts a block of a verified crawler first in the summary", async () => {
    stubLists();
    const records = [rec("104.210.140.130", "OAI-SearchBot/1.0", 200), rec("216.73.216.10", "Claude-SearchBot/1.0", 403, "/a")];
    const r = await verifyCrawlerAccess("https://example.com/", {}, {}, { extraSources: [memorySource(records)], now: () => now });
    expect(r.summary[0]).toContain("Claude-SearchBot");
    expect(r.summary[0]).toContain("blocked");
    expect(r.configured.logSources).toContain("memory");
  });
});

describe("verify command", () => {
  let out = "";
  let err = "";
  const io = (stdin?: NodeJS.ReadableStream) => ({
    stdout: async (t: string) => void (out += t),
    stderr: async (t: string) => void (err += t),
    env: {},
    ...(stdin ? { stdin } : {}),
  });
  beforeEach(() => {
    out = "";
    err = "";
  });
  afterEach(() => clearIpListCache());

  it("reads log lines from standard input and exits with 1 for a verified block", async () => {
    stubLists();
    const day = new Date().toUTCString().split(" ");
    const stamp = `${day[1]}/${day[2]}/${day[3]}:10:00:00 +0000`;
    const lines = [
      `216.73.216.10 - - [${stamp}] "GET /a HTTP/1.1" 403 10 "-" "Claude-SearchBot/1.0"`,
      `216.73.216.10 - - [${stamp}] "GET /b HTTP/1.1" 403 10 "-" "Claude-SearchBot/1.0"`,
    ].join("\n");
    const code = await runVerify(["https://example.com/", "--stdin"], io(Readable.from([lines])));
    expect(code).toBe(1);
    expect(out).toContain("Claude-SearchBot");
    expect(out).not.toContain("216.73.216.10");
  });

  it("exits with 2 for incorrect arguments", async () => {
    expect(await runVerify([], io())).toBe(2);
    expect(await runVerify(["https://example.com/", "--days", "99"], io())).toBe(2);
  });

  it("exits with 2 and shows the error for an incorrect URL", async () => {
    expect(await runVerify(["ftp://x.example/"], io())).toBe(2);
    expect(err).toContain("eo-audit verify:");
    expect(out).toBe("");
  });
});
