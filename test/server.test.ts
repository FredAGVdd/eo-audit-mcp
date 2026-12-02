import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditError } from "../src/http.js";
import { createServer, toolError } from "../src/server.js";
import { fixture, stubFetch } from "./helpers.js";

const GOOD = fixture("good.html");
const LLMS = fixture("llms.txt");
const LLMS_FULL = fixture("llms-full.txt");
const ROBOTS = "User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n";

const text = (body: string) => new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" } });

/** Default routing: a fully set-up site. Individual tests override `handler` for error paths. */
function route(url: URL): Response {
  switch (url.pathname) {
    case "/api":
      return new Response("{}", { headers: { "content-type": "application/json" } });
    case "/robots.txt":
      return text(ROBOTS);
    case "/llms.txt":
      return text(LLMS);
    case "/llms-full.txt":
      return text(LLMS_FULL);
    default:
      return new Response(GOOD, { headers: { "content-type": "text/html; charset=utf-8" } });
  }
}

let handler: (url: URL) => Response | Promise<Response>;
let client: Client;

beforeEach(async () => {
  handler = route;
  stubFetch((url) => handler(url));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverTransport);
  client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  vi.unstubAllGlobals();
});

type ToolResult = {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
};

const callRaw = async (name: string, args: Record<string, unknown>) =>
  (await client.callTool({ name, arguments: args })) as unknown as ToolResult;
const call = (name: string, url: string) => callRaw(name, { url });

const PAGE = "https://example.com/blog/geo-guide";

function errorCode(r: ToolResult): string {
  expect(r.isError).toBe(true);
  expect(r.structuredContent).toBeUndefined();
  expect(r.content).toHaveLength(1);
  expect(r.content[0]?.type).toBe("text");
  const parsed = JSON.parse(r.content[0]?.text ?? "{}") as { error: { code: string; message: string } };
  expect(typeof parsed.error.message).toBe("string");
  return parsed.error.code;
}

describe("MCP server", () => {
  it("lists the four prompts for guided workflows", async () => {
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual(["audit-and-fix", "beat-competitor", "llms-txt", "robots-ai-access"]);
    const r = await client.getPrompt({ name: "audit-and-fix", arguments: { url: "https://example.com/" } });
    const first = r.messages[0]?.content;
    expect(first && "text" in first ? first.text : "").toContain("geo_score");
  });

  it("lists the eleven read-only tools", async () => {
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
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(true);
      expect(t.inputSchema.required).toContain("url");
    }
  });

  it("geo_score returns one markdown block and a compact structured report", async () => {
    const r = await call("geo_score", PAGE);
    expect(r.isError).toBeFalsy();
    expect(r.content).toHaveLength(1);
    const sc = r.structuredContent ?? {};
    const score = sc.score as number;
    expect(typeof score).toBe("number");
    expect(score).toBeGreaterThanOrEqual(85);
    expect(score).toBeLessThanOrEqual(100);
    expect(r.content[0]?.type).toBe("text");
    const geo = (sc.breakdown as { geo: number }).geo;
    expect(r.content[0]?.text).toContain(`# GEO readiness: ${geo}/100`);
    expect(r.content[0]?.text).toContain(`**Overall:** ${score}/100`);
    expect(sc).not.toHaveProperty("checks");
    expect(Array.isArray(sc.fixes)).toBe(true);
    const passed = sc.passedChecks as string[];
    expect(Array.isArray(passed)).toBe(true);
    expect(passed.every((id) => typeof id === "string")).toBe(true);
    expect(passed).toEqual(expect.arrayContaining(["page.indexable", "llms.present", "crawlers.answer"]));
    expect(passed.length).toBe((sc.summary as { passed: number }).passed);
    expect((sc.page as { llmsTxt: boolean }).llmsTxt).toBe(true);
  });

  it.each(["check_page", "check_meta_og", "check_structured_data", "check_llms_txt", "check_ai_crawlers"])(
    "%s succeeds with JSON text equal to structuredContent, without checks",
    async (name) => {
      const r = await call(name, PAGE);
      expect(r.isError).toBeFalsy();
      expect(r.content).toHaveLength(1);
      expect(r.content[0]?.type).toBe("text");
      const sc = r.structuredContent;
      expect(sc).toBeDefined();
      expect(sc).not.toHaveProperty("checks");
      expect(Array.isArray(sc?.findings)).toBe(true);
      expect(JSON.parse(r.content[0]?.text ?? "null")).toEqual(sc);
      // Minified: no newlines for indentation.
      expect(r.content[0]?.text).not.toMatch(/\n {2}"/);
    },
  );

  it("check_llms_txt reports both files from the fixtures", async () => {
    const sc = (await call("check_llms_txt", PAGE)).structuredContent as {
      llmsTxt: { present: boolean };
      llmsFullTxt: { present: boolean; words: number };
      findings: unknown[];
    };
    expect(sc.llmsTxt.present).toBe(true);
    expect(sc.llmsFullTxt.present).toBe(true);
    expect(sc.llmsFullTxt.words).toBeGreaterThan(0);
    // The page advertises a markdown alternate, and the stub site returns HTML for it.
    expect(sc.findings).toEqual([expect.objectContaining({ id: "llms.markdown_alternate.valid" })]);
  });

  it("drill-down tools keep findings when something fails", async () => {
    handler = (url) =>
      url.pathname.startsWith("/llms") ? new Response("Not found", { status: 404 }) : route(url);
    const r = await call("check_llms_txt", PAGE);
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).not.toHaveProperty("checks");
    expect(r.structuredContent?.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "llms.present" })]),
    );
  });
});

describe("MCP error results", () => {
  it("returns INVALID_URL for a non-http scheme and for an empty string", async () => {
    expect(errorCode(await call("geo_score", "ftp://x"))).toBe("INVALID_URL");
    expect(errorCode(await call("check_page", ""))).toBe("INVALID_URL");
  });

  it("returns TIMEOUT when fetch rejects with a TimeoutError", async () => {
    handler = () => {
      const err = new Error("The operation was aborted due to timeout");
      err.name = "TimeoutError";
      throw err;
    };
    expect(errorCode(await call("check_page", PAGE))).toBe("TIMEOUT");
  });

  it("returns NETWORK_ERROR when DNS fails", async () => {
    handler = () => {
      throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    };
    const r = await call("check_meta_og", PAGE);
    expect(errorCode(r)).toBe("NETWORK_ERROR");
    expect(JSON.parse(r.content[0]?.text ?? "{}").error.reason).toBe("ENOTFOUND");
  });

  it("returns HTTP_ERROR for a 500 page", async () => {
    handler = () => new Response("boom", { status: 500, headers: { "content-type": "text/html" } });
    const r = await call("check_structured_data", PAGE);
    expect(errorCode(r)).toBe("HTTP_ERROR");
    expect(JSON.parse(r.content[0]?.text ?? "{}").error.status).toBe(500);
  });

  it("returns NOT_HTML for a PDF and for JSON", async () => {
    handler = () => new Response("%PDF-1.7", { headers: { "content-type": "application/pdf" } });
    expect(errorCode(await call("check_page", PAGE))).toBe("NOT_HTML");
    handler = route;
    expect(errorCode(await call("check_meta_og", "https://example.com/api"))).toBe("NOT_HTML");
  });

  it("returns TOO_LARGE for a declared content-length over 5 MB", async () => {
    handler = () =>
      new Response("tiny", { headers: { "content-type": "text/html", "content-length": "6000000" } });
    // geo_score gives a partial report for an oversize page; the page-level tools still return the error.
    expect(errorCode(await call("check_meta_og", PAGE))).toBe("TOO_LARGE");
  });

  it("returns INTERNAL_ERROR when fetch resolves to something that is not a usable Response", async () => {
    // fetchText reads headers outside its network try/catch. Thus a broken Response escapes as a non-AuditError.
    handler = () => {
      const r = new Response("x");
      Object.defineProperty(r, "headers", {
        get() {
          throw "headers exploded"; // non-Error throw
        },
      });
      return r;
    };
    const r = await call("check_page", PAGE);
    expect(errorCode(r)).toBe("INTERNAL_ERROR");
    expect(JSON.parse(r.content[0]?.text ?? "{}").error.message).toBe("headers exploded");
  });

  it("returns an isError result for schema-invalid input and the server continues to operate", async () => {
    for (const args of [{}, { url: 42 }]) {
      const r = await callRaw("check_page", args);
      expect(r.isError).toBe(true);
      expect(r.content[0]?.text).toMatch(/-32602|Input validation/);
    }
    const next = await call("check_page", PAGE);
    expect(next.isError).toBeFalsy();
    expect(next.structuredContent?.title).toBe("A Practical Guide to Generative Engine Optimization");
  });
});

describe("toolError", () => {
  it("maps AuditError, Error and non-Error values", () => {
    const parse = (v: unknown) => JSON.parse((toolError(v).content[0] as { text: string }).text).error;
    expect(parse(new AuditError("HTTP_ERROR", "nope", { status: 503 }))).toEqual({
      code: "HTTP_ERROR",
      message: "nope",
      status: 503,
    });
    expect(parse(new RangeError("bad"))).toEqual({ code: "INTERNAL_ERROR", message: "bad" });
    expect(parse(42)).toEqual({ code: "INTERNAL_ERROR", message: "42" });
    const r = toolError("x");
    expect(r.isError).toBe(true);
    expect(r).not.toHaveProperty("structuredContent");
  });
});
