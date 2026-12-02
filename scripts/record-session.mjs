#!/usr/bin/env node
// Records a real Claude Code session that uses eo-audit-mcp, for the README.
//
//   npm run build
//   node scripts/record-session.mjs <out.jsonl>
//
// The script serves examples/demo-site on http://localhost:4173, registers the built server
// (dist/index.js) as the MCP server "eo-audit" in a temporary MCP config, and runs one prompt with
// `claude -p`. The output is the stream-json transcript of that session: the prompt, the real tool
// calls and results, and the answer. scripts/make-session-svg.mjs turns it into docs/assets/demo.svg.
// The session runs without user settings, so personal hooks and styles do not change the answer.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const out = process.argv[2];
if (!out) {
  console.error("Usage: node scripts/record-session.mjs <out.jsonl>");
  process.exit(2);
}
const SITE = fileURLToPath(new URL("../examples/demo-site", import.meta.url));
const SERVER = fileURLToPath(new URL("../dist/index.js", import.meta.url));
if (!existsSync(SERVER)) {
  console.error("dist/index.js is missing. Run `npm run build` first.");
  process.exit(1);
}
export const PORT = 4173;
export const PROMPT =
  "Audit http://localhost:4173/journal/water-temperature.html with eo-audit. Use the what-if mode. " +
  "In under 120 words: the score now, the score with the suggested patches, and what I still have to do myself.";

const TYPES = { ".html": "text/html; charset=utf-8", ".txt": "text/plain", ".xml": "application/xml", ".png": "image/png" };
const http = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^(\.\.[/\\])+/, "");
  const file = join(SITE, path.endsWith("/") ? `${path}index.html` : path);
  if (!file.startsWith(SITE) || !existsSync(file)) {
    res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
    return;
  }
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
});
await new Promise((resolve) => http.listen(PORT, "127.0.0.1", resolve));

const dir = mkdtempSync(join(tmpdir(), "geo-session-"));
const mcp = join(dir, "mcp.json");
writeFileSync(mcp, JSON.stringify({ mcpServers: { "eo-audit": { command: process.execPath, args: [SERVER] } } }));

const args = [
  "-p",
  PROMPT,
  "--mcp-config",
  mcp,
  "--strict-mcp-config",
  "--allowedTools",
  "mcp__eo-audit__geo_score",
  "--output-format",
  "stream-json",
  "--verbose",
  "--max-turns",
  "6",
  "--setting-sources",
  "project",
];
const child = spawn("claude", args, { cwd: dir, stdio: ["ignore", "pipe", "inherit"] });
let transcript = "";
child.stdout.on("data", (d) => (transcript += d));
const code = await new Promise((resolve) => child.on("close", resolve));
http.close();
// The first line keeps the prompt, so that the SVG can show it.
writeFileSync(out, `${JSON.stringify({ type: "prompt", text: PROMPT })}\n${transcript}`);
console.log(`claude exited with ${code}. Transcript: ${out}`);
