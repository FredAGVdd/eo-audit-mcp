#!/usr/bin/env node
// Renders the report fixtures to HTML files, for a visual check in a browser.
//
// Build first:  npx tsc -p tsconfig.build.json
// Then run:     node scripts/render-report-fixture.mjs [output-dir]
//
// The default output directory is the system temp directory.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderHtmlReport } from "../dist/report/html.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = resolve(process.argv[2] ?? join(tmpdir(), "eo-audit-report"));
mkdirSync(outDir, { recursive: true });

for (const name of ["site", "page"]) {
  const model = JSON.parse(readFileSync(join(root, "test", "fixtures", `report-model-${name}.json`), "utf8"));
  const html = renderHtmlReport(model);
  const file = join(outDir, `${name}.html`);
  writeFileSync(file, html);
  console.log(`${file}  ${(Buffer.byteLength(html) / 1024).toFixed(1)} KB`);
}
