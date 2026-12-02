import { request } from "node:http";
import { connect } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  HEADERS_TIMEOUT_MS,
  HttpConfigError,
  KEEP_ALIVE_TIMEOUT_MS,
  MAX_CONNECTIONS,
  REQUEST_TIMEOUT_MS,
  type RunningHttpServer,
  isLoopbackHost,
  isLoopbackHostHeader,
  maxConcurrentFromEnv,
  originsFromEnv,
  startHttpServer,
  tokenFromEnv,
} from "../src/http-server.js";

const TOKEN = "t".repeat(40);
import { VERSION } from "../src/version.js";
import { fixture } from "./helpers.js";

/** The audited site. An IP literal has no DNS lookup, and it is a public address. */
const SITE_HOST = "93.184.215.14";
const realFetch = globalThis.fetch;
/** A private address. A stub answers for it, so the test needs no real network. */
const PRIVATE_HOST = "10.0.0.7";

/**
 * Call check_page on a private address through the server at `mcpUrl`. Returns the result text.
 * The stub answers only for PRIVATE_HOST. All other requests (the MCP client) go to the real fetch.
 */
async function fetchPrivatePage(mcpUrl: string): Promise<{ isError: boolean; text: string }> {
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== PRIVATE_HOST) return realFetch(input, init);
    return new Response("<html><head><title>intranet</title></head></html>", {
      headers: { "content-type": "text/html" },
    });
  });
  const client = new Client({ name: "policy-test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { fetch: realFetch }));
  try {
    const result = await client.callTool({ name: "check_page", arguments: { url: `http://${PRIVATE_HOST}/` } });
    return { isError: result.isError === true, text: JSON.stringify(result.content) };
  } finally {
    await client.close();
    vi.unstubAllGlobals();
  }
}

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** Send a raw request with node:http, so that the test controls the Host and Origin headers. */
function raw(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: init.method ?? "GET", headers: init.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
      );
      res.on("error", reject);
    });
    // The server can close the socket before it reads the full body (413). Ignore the write error.
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPIPE" && err.code !== "ECONNRESET") reject(err);
    });
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const INIT = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
});

describe("Streamable HTTP transport", () => {
  let server: RunningHttpServer;
  let base: string;

  beforeAll(async () => {
    server = await startHttpServer({ port: 0, allowedOrigins: ["https://app.example"], log: () => {} });
    base = server.url.replace(/\/mcp$/, "");
  });

  afterAll(async () => {
    await server.close();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function connect(): Promise<Client> {
    const client = new Client({ name: "http-test", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { fetch: realFetch }));
    return client;
  }

  it("binds to 127.0.0.1 and turns on the private-network block", async () => {
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const r = await fetchPrivatePage(server.url);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("BLOCKED_ADDRESS");
  });

  it("lists eleven tools through the SDK client", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "check_ai_crawlers",
      "check_llms_txt",
      "check_meta_og",
      "check_page",
      "check_structured_data",
      "check_web_vitals",
      "eo_audit",
      "geo_compare",
      "geo_score",
      "geo_score_site",
      "verify_crawler_access",
    ]);
    expect(tools.find((t) => t.name === "geo_score_site")?.description).toContain("a maximum of 10 pages");
    expect(tools.find((t) => t.name === "eo_audit")?.description).toContain("a maximum of 25 pages");
    expect(client.getServerVersion()?.name).toBe("eo-audit");
    await client.close();
  });

  it("runs geo_score and stubs fetch only for the audited site", async () => {
    const audited: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== SITE_HOST) return realFetch(input, init);
      audited.push(url.pathname);
      if (url.pathname === "/") {
        return new Response(fixture("good.html"), { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      return new Response("not found", { status: 404, headers: { "content-type": "text/plain" } });
    });

    const client = await connect();
    const result = await client.callTool({ name: "geo_score", arguments: { url: `https://${SITE_HOST}/` } });
    await client.close();

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { score?: unknown };
    expect(structured.score).toBeTypeOf("number");
    expect(audited).toContain("/");
    expect(audited).toContain("/robots.txt");
  });

  it("returns 200 with the status and version on GET /healthz", async () => {
    const res = await realFetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", version: VERSION });
  });

  it("returns 405 with an Allow header for GET and DELETE /mcp", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await realFetch(server.url, { method });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
  });

  it("returns 404 for an unknown path", async () => {
    const res = await realFetch(`${base}/other`);
    expect(res.status).toBe(404);
  });

  it("returns 403 for a Host header that is not loopback (DNS rebinding)", async () => {
    const port = new URL(server.url).port;
    const res = await raw(server.url, {
      method: "POST",
      headers: { ...MCP_HEADERS, host: `attacker.example:${port}` },
      body: INIT,
    });
    expect(res.status).toBe(403);
  });

  it("returns 403 for a loopback Host header with a different port", async () => {
    const res = await raw(server.url, { method: "POST", headers: { ...MCP_HEADERS, host: "localhost:1" }, body: INIT });
    expect(res.status).toBe(403);
  });

  it("accepts the loopback spellings of the bound port in the Host header", async () => {
    const port = new URL(server.url).port;
    const hosts = [`localhost:${port}`, `[::1]:${port}`, `LocalHost.:${port}`, `127.1:${port}`, `[0:0:0:0:0:0:0:1]:${port}`];
    for (const host of hosts) {
      const res = await raw(`${base}/healthz`, { headers: { host } });
      expect(res.status).toBe(200);
    }
  });

  it("returns 403 for an Origin header that is not in the list", async () => {
    const res = await raw(server.url, {
      method: "POST",
      headers: { ...MCP_HEADERS, origin: "https://evil.example" },
      body: INIT,
    });
    expect(res.status).toBe(403);
  });

  it("accepts an Origin header that is in the list", async () => {
    const res = await raw(server.url, {
      method: "POST",
      headers: { ...MCP_HEADERS, origin: "https://app.example" },
      body: INIT,
    });
    expect(res.status).toBe(200);
  });

  it("returns 413 for a body that is larger than 1 MB", async () => {
    const body = Buffer.alloc(1024 * 1024 + 10, "a");
    const res = await raw(server.url, { method: "POST", headers: MCP_HEADERS, body });
    expect(res.status).toBe(413);
  });

  it("returns 413 for a chunked body that is larger than 1 MB", async () => {
    const body = Buffer.alloc(1024 * 1024 + 10, "a");
    const res = await raw(server.url, {
      method: "POST",
      headers: { ...MCP_HEADERS, "transfer-encoding": "chunked" },
      body,
    });
    expect(res.status).toBe(413);
  });

  it("returns 400 with a JSON-RPC parse error for a body that is not valid JSON", async () => {
    const res = await raw(server.url, { method: "POST", headers: MCP_HEADERS, body: "{not json" });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ jsonrpc: "2.0", error: { code: -32700 }, id: null });
  });

  it("returns 400 for a malformed request URL", async () => {
    const res = await raw(`${base}//`, { method: "GET" });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "Bad request" });
  });
});

describe("startHttpServer options", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the private-network block off with allowPrivateNetworks", async () => {
    const server = await startHttpServer({ port: 0, allowPrivateNetworks: true, log: () => {} });
    try {
      const r = await fetchPrivatePage(server.url);
      expect(r.isError).toBe(false);
      expect(r.text).toContain("intranet");
    } finally {
      await server.close();
    }
  });

  it("keeps the policy of each server separate when two servers run at the same time", async () => {
    const [open, closed] = await Promise.all([
      startHttpServer({ port: 0, allowPrivateNetworks: true, log: () => {} }),
      startHttpServer({ port: 0, log: () => {} }),
    ]);
    try {
      // fetchPrivatePage changes the global fetch, so the calls run one after the other.
      expect((await fetchPrivatePage(closed.url)).text).toContain("BLOCKED_ADDRESS");
      expect((await fetchPrivatePage(open.url)).isError).toBe(false);
      expect((await fetchPrivatePage(closed.url)).text).toContain("BLOCKED_ADDRESS");
    } finally {
      await Promise.all([open.close(), closed.close()]);
    }
  });

  it("logs the effective network policy", async () => {
    const lines: string[] = [];
    const server = await startHttpServer({ port: 0, log: (l) => lines.push(l) });
    await server.close();
    expect(lines.join("\n")).toMatch(/ready on http:\/\/127\.0\.0\.1:\d+\/mcp/);
    expect(lines.join("\n")).toContain("cannot reach private");

    const openLines: string[] = [];
    const open = await startHttpServer({ port: 0, allowPrivateNetworks: true, log: (l) => openLines.push(l) });
    await open.close();
    expect(openLines.join("\n")).toContain("audits can reach private");
  });

  it("parses the EO_AUDIT_ALLOWED_ORIGINS list", () => {
    expect(originsFromEnv(" https://a.example, ,https://b.example ")).toEqual(["https://a.example", "https://b.example"]);
    expect(originsFromEnv("")).toEqual([]);
  });

  const loopbackHosts = [
    "127.0.0.1",
    "127.1.2.3",
    "127.1",
    "0x7f.1",
    "localhost",
    "LOCALHOST",
    "localhost.",
    "::1",
    "[::1]",
    "0:0:0:0:0:0:0:1",
    "[0:0:0:0:0:0:0:1]",
    "::ffff:127.0.0.1",
  ];
  const otherHosts = [
    "0.0.0.0",
    "192.168.1.1",
    "::",
    "example.com",
    "localhost.example",
    "127.0.0.1.example.com",
    "evil@127.0.0.1",
    "localhost..",
    "",
  ];
  it.each(loopbackHosts)("detects the loopback host %s", (h) => expect(isLoopbackHost(h)).toBe(true));
  it.each(otherHosts)("does not detect %s as loopback", (h) => expect(isLoopbackHost(h)).toBe(false));

  it("compares the Host header in canonical form", () => {
    const port = 4000;
    for (const h of ["localhost:4000", "LOCALHOST.:4000", "127.1:4000", "[::1]:4000", "[0:0:0:0:0:0:0:1]:4000", "[::ffff:127.0.0.1]:4000"]) {
      expect(isLoopbackHostHeader(h, port)).toBe(true);
    }
    for (const h of ["localhost:4001", "localhost", "evil.example:4000", "evil.example@127.0.0.1:4000", "localhost:4000/x", "", "::1:4000"]) {
      expect(isLoopbackHostHeader(h, port)).toBe(false);
    }
    expect(isLoopbackHostHeader("localhost", 80)).toBe(true);
  });

  it("binds to the canonical address of a short loopback form", async () => {
    const lines: string[] = [];
    const server = await startHttpServer({ port: 0, host: "127.1", log: (l) => lines.push(l) });
    await server.close();
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(lines.join("\n")).not.toContain("Warning");
  });

  it("refuses a bind address that is not loopback without a token", async () => {
    await expect(startHttpServer({ port: 0, host: "0.0.0.0", token: "", log: () => {} })).rejects.toThrow(HttpConfigError);
    await expect(startHttpServer({ port: 0, host: "0.0.0.0", token: "", log: () => {} })).rejects.toThrow(/EO_AUDIT_TOKEN/);
  });

  it("refuses --allow-private-networks with a bind address that is not loopback", async () => {
    await expect(
      startHttpServer({ port: 0, host: "0.0.0.0", token: TOKEN, allowPrivateNetworks: true, log: () => {} }),
    ).rejects.toThrow(/allow-private-networks/);
  });

  it("refuses a token that is too short", async () => {
    await expect(startHttpServer({ port: 0, token: "short", log: () => {} })).rejects.toThrow(/minimum of 32/);
  });

  it("reads the token from EO_AUDIT_TOKEN and ignores an empty value", () => {
    expect(tokenFromEnv("  ")).toBeUndefined();
    expect(tokenFromEnv(` ${TOKEN} `)).toBe(TOKEN);
  });

  it("needs the bearer token for POST /mcp when a token is set, but not for /healthz", async () => {
    const server = await startHttpServer({ port: 0, token: TOKEN, log: () => {} });
    try {
      const none = await raw(server.url, { method: "POST", headers: MCP_HEADERS, body: INIT });
      expect(none.status).toBe(401);
      expect(none.headers["www-authenticate"]).toMatch(/^Bearer/);
      const wrong = await raw(server.url, { method: "POST", headers: { ...MCP_HEADERS, authorization: `Bearer ${"x".repeat(64)}` }, body: INIT });
      expect(wrong.status).toBe(401);
      const ok = await raw(server.url, { method: "POST", headers: { ...MCP_HEADERS, authorization: `Bearer ${TOKEN}` }, body: INIT });
      expect(ok.status).toBe(200);
      expect((await raw(server.url.replace("/mcp", "/healthz"))).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("rejects an empty host", async () => {
    await expect(startHttpServer({ port: 0, host: "", log: () => {} })).rejects.toThrow(/host must not be empty/);
    await expect(startHttpServer({ port: 0, host: "  ", log: () => {} })).rejects.toThrow(/host must not be empty/);
  });

  it("parses EO_AUDIT_MAX_CONCURRENT and rejects a value that is not valid", () => {
    expect(maxConcurrentFromEnv("2")).toBe(2);
    expect(maxConcurrentFromEnv("")).toBeUndefined();
    expect(maxConcurrentFromEnv(undefined)).toBeUndefined();
    for (const v of ["0", "-1", "1.5", "abc"]) expect(() => maxConcurrentFromEnv(v)).toThrow(RangeError);
  });

  it("sets the connection limit and the timeouts, and keeps a permanent error listener", async () => {
    const lines: string[] = [];
    const running = await startHttpServer({ port: 0, log: (l) => lines.push(l) });
    try {
      const s = running.server;
      expect(s.maxConnections).toBe(MAX_CONNECTIONS);
      expect(s.headersTimeout).toBe(HEADERS_TIMEOUT_MS);
      expect(s.requestTimeout).toBe(REQUEST_TIMEOUT_MS);
      expect(s.keepAliveTimeout).toBe(KEEP_ALIVE_TIMEOUT_MS);
      expect(s.listenerCount("error")).toBeGreaterThanOrEqual(1);
      expect(s.listenerCount("clientError")).toBeGreaterThanOrEqual(1);
      // Without a listener, this event stops the process.
      expect(() => s.emit("error", Object.assign(new Error("too many open files"), { code: "EMFILE" }))).not.toThrow();
      expect(lines.join("\n")).toContain("too many open files");
    } finally {
      await running.close();
    }
  });

  it("replies 400 to a request that is not valid HTTP", async () => {
    const running = await startHttpServer({ port: 0, log: () => {} });
    try {
      const { port } = new URL(running.url);
      const reply = await new Promise<string>((resolve, reject) => {
        const socket = connect(Number(port), "127.0.0.1", () => socket.write("NOT HTTP\r\n\r\n"));
        let text = "";
        socket.on("data", (d: Buffer) => (text += d.toString()));
        socket.on("close", () => resolve(text));
        socket.on("error", reject);
      });
      expect(reply).toMatch(/^HTTP\/1\.1 400/);
    } finally {
      await running.close();
    }
  });
});

describe("concurrency limit for POST /mcp", () => {
  let server: RunningHttpServer;

  beforeAll(async () => {
    server = await startHttpServer({ port: 0, maxConcurrent: 1, log: () => {} });
  });

  afterAll(async () => {
    await server.close();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns 503 with Retry-After when the limit is full, and frees the slot after the response", async () => {
    let entered!: () => void;
    const fetchStarted = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== SITE_HOST) return realFetch(input, init);
      entered();
      await gate;
      return new Response("<html><head><title>t</title></head></html>", { headers: { "content-type": "text/html" } });
    });

    const client = new Client({ name: "busy-test", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { fetch: realFetch }));
    const call = client.callTool({ name: "check_page", arguments: { url: `https://${SITE_HOST}/` } });
    await fetchStarted;

    const busy = await raw(server.url, { method: "POST", headers: MCP_HEADERS, body: INIT });
    expect(busy.status).toBe(503);
    expect(busy.headers["retry-after"]).toBe("1");
    expect(JSON.parse(busy.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32000, message: "The server is busy. Try again." },
      id: null,
    });

    release();
    expect((await call).isError).toBeFalsy();
    await client.close();

    const after = await raw(server.url, { method: "POST", headers: MCP_HEADERS, body: INIT });
    expect(after.status).toBe(200);
  });
});
