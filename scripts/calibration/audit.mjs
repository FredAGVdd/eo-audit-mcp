#!/usr/bin/env node
// Calibration, step 2: audit every page that the engine retrieved, one time per URL.
//
//   npm run build
//   node scripts/calibration/audit.mjs <answers-dir> <out.json> [--record <dir>] [--concurrency 4]
//
// It reads the files of collect.mjs, takes the union of the retrieved and cited URLs, and runs the
// geo_score page audit on each URL (without the firewall probe: the probe is unscored). It writes
// { url: { score, geo, seo, grade, geoConfidence, pageType, checks: { id: credit }, error } }.
// With --record, every response goes into <dir> (see --save-html), so the audit can run again offline.
// An existing out.json is extended: URLs that it has already are skipped.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = (p) => fileURLToPath(new URL(`../../dist/${p}`, import.meta.url));
const { geoScorePage, fetchSideFiles } = await import(dist("tools/geo-score.js"));

const args = process.argv.slice(2);
const [answersDir, outFile] = args;
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const concurrency = Number(opt("--concurrency")) || 4;
const recordDir = opt("--record");
if (!answersDir || !outFile) {
  console.error("Usage: node scripts/calibration/audit.mjs <answers-dir> <out.json> [--record <dir>] [--concurrency 4]");
  process.exit(2);
}

const urls = new Set();
for (const f of readdirSync(answersDir).filter((f) => f.endsWith(".json"))) {
  const a = JSON.parse(readFileSync(join(answersDir, f), "utf8"));
  for (const r of a.retrieved) urls.add(r.url);
  for (const u of a.cited) urls.add(u);
}
const results = existsSync(outFile) ? JSON.parse(readFileSync(outFile, "utf8")) : {};
const todo = [...urls].filter((u) => !results[u]);
console.log(`${urls.size} URLs, ${todo.length} to audit.`);

let recording;
if (recordDir) {
  const { startRecording } = await import(dist("replay/record.js"));
  recording = await startRecording(recordDir, { args: process.argv.slice(2) });
}

// One set of side files (robots.txt, llms.txt) for each origin.
const sideCache = new Map();
const sideFiles = (origin) => {
  if (!sideCache.has(origin)) sideCache.set(origin, fetchSideFiles(origin, {}));
  return sideCache.get(origin);
};

let next = 0;
let done = 0;
async function worker() {
  while (next < todo.length) {
    const url = todo[next++];
    try {
      const r = await geoScorePage(url, {}, { sideFiles, probe: false });
      results[url] = {
        score: r.score,
        geo: r.breakdown?.geo ?? null,
        seo: r.breakdown?.seo ?? null,
        grade: r.grade,
        geoConfidence: r.geoConfidence,
        pageType: r.page.pageType,
        checks: Object.fromEntries(r.checks.map((c) => [c.id, c.score])),
        error: r.pageError ? r.pageError.code : null,
      };
    } catch (err) {
      results[url] = { score: null, error: err?.code ?? String(err?.message ?? err).slice(0, 80) };
    }
    if (++done % 25 === 0) {
      console.log(`${done}/${todo.length}`);
      writeFileSync(outFile, JSON.stringify(results));
    }
  }
}
await Promise.all(Array.from({ length: concurrency }, worker));
writeFileSync(outFile, JSON.stringify(results));
if (recording) await recording.stop();
const scored = Object.values(results).filter((r) => r.score !== null).length;
console.log(`Done: ${scored} of ${Object.keys(results).length} URLs have a score.`);
