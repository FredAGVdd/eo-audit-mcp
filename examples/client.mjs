#!/usr/bin/env node
// A minimal MCP client. It starts the built server over stdio, lists the tools and calls one tool (geo_score by default).
//
//   npm run build
//   node examples/client.mjs https://example.com            # report for a person
//   node examples/client.mjs https://example.com --json     # full structured result
//   node examples/client.mjs https://example.com --tool check_llms_txt
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const url = args.find((a) => !a.startsWith("--")) ?? "https://example.com";
const json = args.includes("--json");
const toolFlag = args.indexOf("--tool");
const tool = toolFlag >= 0 ? args[toolFlag + 1] : "geo_score";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
  stderr: "ignore",
});
const client = new Client({ name: "eo-audit-example", version: "0.1.0" });
await client.connect(transport);

try {
  const { tools } = await client.listTools();
  console.error(`tools: ${tools.map((t) => t.name).join(", ")}\n`);

  const result = await client.callTool({ name: tool, arguments: { url } });
  if (json || !result.content?.length) {
    console.log(JSON.stringify(result.structuredContent ?? result, null, 2));
  } else {
    // One text block: the Markdown report for geo_score, the JSON result for the other tools.
    console.log(result.content[0].text);
  }
  process.exitCode = result.isError ? 1 : 0;
} finally {
  await client.close();
}
