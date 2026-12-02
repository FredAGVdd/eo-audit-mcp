/**
 * Each tool declares an outputSchema, and real results conform to it.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as schemas from "../src/schemas.js";
import { createServer } from "../src/server.js";
import { fixture, stubFetch } from "./helpers.js";

const TOOL_SCHEMA = {
  check_page: schemas.pageOutput,
  check_meta_og: schemas.metaOgOutput,
  check_structured_data: schemas.structuredDataOutput,
  check_llms_txt: schemas.llmsTxtOutput,
  check_ai_crawlers: schemas.aiCrawlersOutput,
  geo_score: schemas.geoScoreOutput,
  geo_score_site: schemas.geoScoreSiteOutput,
  verify_crawler_access: schemas.verifyOutput,
  check_web_vitals: schemas.webVitalsOutput,
  geo_compare: schemas.geoCompareOutput,
  eo_audit: schemas.eoAuditOutput,
} as const;

/** The arguments for each tool, more than `url`. */
const EXTRA_ARGS: Partial<Record<keyof typeof TOOL_SCHEMA, Record<string, unknown>>> = {
  geo_compare: { competitors: ["https://competitor.example/guide"] },
  eo_audit: { maxPages: 5, geoPages: 2 },
};

let client: Client;
let pageStatus = 200;

beforeAll(async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer().connect(a);
  client = new Client({ name: "schema-test", version: "0" });
  await client.connect(b);
});
afterAll(() => client.close());
afterEach(() => {
  vi.unstubAllGlobals();
  pageStatus = 200;
});

function stubSite() {
  stubFetch((u) => {
    const text = (body: string, type = "text/plain") => new Response(body, { headers: { "content-type": type } });
    if (u.pathname === "/robots.txt") return text("User-agent: *\nAllow: /");
    if (u.pathname === "/llms.txt") return text(fixture("llms.txt"));
    if (u.pathname === "/llms-full.txt") return text(fixture("llms-full.txt"), "text/markdown");
    return new Response(fixture("good.html"), { status: pageStatus, headers: { "content-type": "text/html" } });
  });
}

describe("outputSchema", () => {
  it("is declared in tools/list for every tool, as a JSON Schema object", async () => {
    const { tools } = await client.listTools();
    for (const t of tools) {
      expect(t.outputSchema, t.name).toBeDefined();
      expect(t.outputSchema?.type).toBe("object");
      expect(Object.keys(t.outputSchema?.properties ?? {}).length).toBeGreaterThan(3);
    }
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(TOOL_SCHEMA).sort());
  });

  it.each(Object.entries(TOOL_SCHEMA))("%s returns structuredContent that the schema accepts", async (name, schema) => {
    stubSite();
    const extra = EXTRA_ARGS[name as keyof typeof TOOL_SCHEMA] ?? {};
    const r = await client.callTool({ name, arguments: { url: "https://example.com/blog/geo-guide", ...extra } });
    expect(r.isError).toBeFalsy();
    const parsed = schema.safeParse(r.structuredContent);
    expect(parsed.success, JSON.stringify(parsed.error?.issues?.slice(0, 3))).toBe(true);
  });

  it("accepts the partial geo_score report for a page that returns HTTP 404", async () => {
    stubSite();
    pageStatus = 404;
    const r = await client.callTool({ name: "geo_score", arguments: { url: "https://example.com/missing" } });
    expect(r.isError).toBeFalsy();
    expect(schemas.geoScoreOutput.safeParse(r.structuredContent).success).toBe(true);
    expect((r.structuredContent as { pageError: { status: number } }).pageError.status).toBe(404);
  });

  it("has no structuredContent on an error result, so the schema never sees an error", async () => {
    const r = await client.callTool({ name: "geo_score", arguments: { url: "ftp://example.com" } });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toBeUndefined();
  });
});
