import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCompetitors, parseMaxPages, registerPrompts } from "../src/prompts.js";

let client: Client;

beforeEach(async () => {
  const server = new McpServer({ name: "prompt-test", version: "0.0.0" });
  registerPrompts(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
});

async function promptText(name: string, args: Record<string, string>): Promise<string> {
  const result = await client.getPrompt({ name, arguments: args });
  expect(result.messages).toHaveLength(1);
  const [message] = result.messages;
  expect(message?.role).toBe("user");
  expect(message?.content.type).toBe("text");
  return message?.content.type === "text" ? message.content.text : "";
}

const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

describe("prompt list", () => {
  it("lists the four prompts with a title, a description and their arguments", async () => {
    const { prompts } = await client.listPrompts();
    const byName = Object.fromEntries(prompts.map((p) => [p.name, p]));
    expect(Object.keys(byName).sort()).toEqual(["audit-and-fix", "beat-competitor", "llms-txt", "robots-ai-access"]);
    for (const p of prompts) {
      expect(p.title).toBeTruthy();
      expect(p.description).toBeTruthy();
    }
    const args = (name: string) =>
      Object.fromEntries((byName[name]?.arguments ?? []).map((a) => [a.name, a.required ?? false]));
    expect(args("audit-and-fix")).toEqual({ url: true, scope: false, maxPages: false });
    expect(args("beat-competitor")).toEqual({ url: true, competitors: true });
    expect(args("robots-ai-access")).toEqual({ url: true });
    expect(args("llms-txt")).toEqual({ url: true });
  });
});

describe("audit-and-fix", () => {
  it("uses geo_score on one page when the scope is not given", async () => {
    const text = await promptText("audit-and-fix", { url: "https://example.com/blog/post" });
    expect(text).toContain("Call `geo_score` with url `https://example.com/blog/post`.");
    expect(text).not.toContain("geo_score_site");
    expect(text).toContain("`geoConfidence`");
    expect(text).toContain("`TODO:`");
    expect(text).toContain("Never invent");
    expect(text).toContain("Reported, not scored");
    expect(text).toContain("before and after");
    expect(words(text)).toBeLessThanOrEqual(300);
  });

  it("uses geo_score_site with maxPages, then geo_score on the 3 worst pages, for the site scope", async () => {
    const text = await promptText("audit-and-fix", { url: "example.com", scope: "site", maxPages: " 12 " });
    expect(text).toContain("Call `geo_score_site` with url `example.com` and maxPages 12.");
    expect(text).toContain("`siteFixes`");
    expect(text).toContain("`recurringFixes`");
    expect(text).toContain("Call `geo_score` on the 3 pages with the lowest `score`.");
    expect(words(text)).toBeLessThanOrEqual(300);
  });

  it("ignores maxPages for the page scope", async () => {
    const text = await promptText("audit-and-fix", { url: "https://example.com", scope: "page", maxPages: "5" });
    expect(text).not.toContain("maxPages");
  });

  it.each([
    ["an empty URL", { url: "  " }],
    ["an unknown scope", { url: "https://example.com", scope: "domain" }],
    ["a maxPages of 0", { url: "https://example.com", scope: "site", maxPages: "0" }],
    ["a maxPages above the safe integer range", { url: "https://example.com", scope: "site", maxPages: "99999999999999999" }],
    ["a maxPages that is not an integer", { url: "https://example.com", scope: "site", maxPages: "2.5" }],
  ])("refuses %s", async (_label, args) => {
    await expect(client.getPrompt({ name: "audit-and-fix", arguments: args })).rejects.toThrow();
  });
});

describe("beat-competitor", () => {
  it("passes each competitor URL to geo_compare and forbids copies of competitor content", async () => {
    const text = await promptText("beat-competitor", {
      url: "https://example.com/pricing",
      competitors: "https://a.example/pricing, https://b.example/pricing",
    });
    expect(text).toContain(
      "Call `geo_compare` with url `https://example.com/pricing` and competitors [`https://a.example/pricing`, `https://b.example/pricing`].",
    );
    expect(text).toContain("never copy");
    expect(text).toContain("3 changes");
    expect(words(text)).toBeLessThanOrEqual(300);
  });

  it.each([
    ["no competitor", " , "],
    ["4 competitors", "a.example, b.example, c.example, d.example"],
  ])("refuses %s", async (_label, competitors) => {
    await expect(
      client.getPrompt({ name: "beat-competitor", arguments: { url: "https://example.com", competitors } }),
    ).rejects.toThrow();
  });
});

describe("robots-ai-access", () => {
  it("calls check_ai_crawlers, names the four crawler groups and keeps training blocks", async () => {
    const text = await promptText("robots-ai-access", { url: "https://example.com" });
    expect(text).toContain("Call `check_ai_crawlers` with url `https://example.com`.");
    for (const purpose of ["search", "answer", "user", "training"]) expect(text).toContain(`\`${purpose}\``);
    expect(text).toContain("`crawlers.answer`");
    expect(text).toContain("Keep it, unless I ask you to remove it.");
    expect(words(text)).toBeLessThanOrEqual(300);
  });
});

describe("llms-txt", () => {
  it("takes the draft from the llms.present site fix and states that answer engines do not confirm use", async () => {
    const text = await promptText("llms-txt", { url: "https://example.com" });
    expect(text).toContain("Call `geo_score_site` with url `https://example.com`.");
    expect(text).toContain("`llms.present`");
    expect(text).toContain("No AI answer engine has confirmed");
    expect(words(text)).toBeLessThanOrEqual(300);
  });
});

describe("argument parsers", () => {
  it("splits competitors on commas and whitespace and removes duplicates", () => {
    expect(parseCompetitors(" a.example ,b.example\nb.example ")).toEqual(["a.example", "b.example"]);
    expect(parseCompetitors(" , ")).toEqual([]);
  });

  it("converts maxPages to an integer, or undefined when it is empty", () => {
    expect(parseMaxPages(" 7 ")).toBe(7);
    expect(parseMaxPages("")).toBeUndefined();
    expect(parseMaxPages(undefined)).toBeUndefined();
  });
});
