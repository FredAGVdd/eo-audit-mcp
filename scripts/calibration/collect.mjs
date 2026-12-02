#!/usr/bin/env node
// Calibration, step 1: ask an answer engine each question and record which pages it retrieved and
// which pages it cited. The engine is Claude with Anthropic web search, through the Claude Code CLI
// (`claude -p`), so the run uses the account that is logged in to Claude Code.
//
//   node scripts/calibration/collect.mjs <queries.json> <out-dir> [--concurrency 3]
//
// queries.json: { "queries": [{ "id": "q1", "q": "the question" }, …] }
// For each query, the script writes <out-dir>/<id>.json:
//   { id, q, retrieved: [{ url, title, rank, query }], cited: [url], answer, costUsd, model }
// "retrieved" holds every result of every web search of the engine for that question; "cited" holds
// the URLs that the answer links to. A query with an output file is skipped, so the script can resume.
// The engine may only search (no page fetch), as an answer engine that cites from search results.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [queriesFile, outDir] = process.argv.slice(2);
const concurrency = Number(process.argv[process.argv.indexOf("--concurrency") + 1]) || 3;
if (!queriesFile || !outDir) {
  console.error("Usage: node scripts/calibration/collect.mjs <queries.json> <out-dir> [--concurrency 3]");
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });
const { queries } = JSON.parse(readFileSync(queriesFile, "utf8"));
// An empty working folder, so that no project instructions change the answers.
const cwd = mkdtempSync(join(tmpdir(), "geo-calibration-"));

const PROMPT = (q) =>
  `${q}\n\nSearch the web and answer the question for a player. Cite each source that you use as a markdown link to its URL.`;

function ask(q) {
  return new Promise((resolve, reject) => {
    const args = [
      "-p",
      PROMPT(q),
      "--allowedTools",
      "WebSearch",
      "--output-format",
      "stream-json",
      "--verbose",
      "--max-turns",
      "6",
      // No user settings: personal hooks and output styles must not change the answers.
      "--setting-sources",
      "project",
    ];
    const child = spawn("claude", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`claude exited with ${code}: ${err.slice(0, 300)}`))));
  });
}

const LINK = /\]\((https?:\/\/[^)\s]+)\)/g;

function parse(stream) {
  const retrieved = [];
  const seen = new Set();
  let answer = "";
  let costUsd = null;
  let model = null;
  const searches = new Map(); // tool_use id -> query
  for (const line of stream.split("\n")) {
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.type === "assistant") {
      for (const c of o.message?.content ?? []) {
        if (c.type === "tool_use" && c.name === "WebSearch") searches.set(c.id, c.input?.query ?? "");
        if (c.type === "text") answer = c.text;
      }
    }
    if (o.type === "user") {
      for (const c of o.message?.content ?? []) {
        if (c?.type !== "tool_result" || !searches.has(c.tool_use_id)) continue;
        const text = typeof c.content === "string" ? c.content : (c.content ?? []).map((x) => x.text ?? "").join("\n");
        const m = /Links:\s*(\[[\s\S]*?\])\s*(?:\n|$)/.exec(text);
        if (!m) continue;
        let links = [];
        try {
          links = JSON.parse(m[1]);
        } catch {
          continue;
        }
        links.forEach((l, i) => {
          if (!l?.url || seen.has(l.url)) return;
          seen.add(l.url);
          retrieved.push({ url: l.url, title: l.title ?? "", rank: i + 1, query: searches.get(c.tool_use_id) });
        });
      }
    }
    if (o.type === "result") {
      costUsd = o.total_cost_usd ?? null;
      model = Object.keys(o.modelUsage ?? {})[0] ?? null;
      if (typeof o.result === "string" && o.result) answer = o.result;
    }
  }
  const cited = [...new Set([...answer.matchAll(LINK)].map((m) => m[1].replace(/[.,;]+$/, "")))];
  return { retrieved, cited, answer, costUsd, model };
}

let next = 0;
let spent = 0;
async function worker() {
  while (next < queries.length) {
    const query = queries[next++];
    const file = join(outDir, `${query.id}.json`);
    if (existsSync(file)) continue;
    try {
      const result = parse(await ask(query.q));
      writeFileSync(file, JSON.stringify({ id: query.id, q: query.q, game: query.game, ...result }, null, 2));
      spent += result.costUsd ?? 0;
      console.log(`${query.id}: ${result.retrieved.length} retrieved, ${result.cited.length} cited, $${(result.costUsd ?? 0).toFixed(3)}`);
    } catch (err) {
      console.log(`${query.id}: FAILED ${err.message}`);
    }
  }
}
await Promise.all(Array.from({ length: concurrency }, worker));
console.log(`Done. Cost of this run: $${spent.toFixed(2)}`);
