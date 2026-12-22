#!/usr/bin/env node
// A before and after demo. The script audits a small local site with the what-if mode, so the tool
// first estimates the score with its patches, without a change to the site. Then the script pastes
// the patches into a copy of the site (as you or your agent would) and audits again, to test the
// estimate. There is no network access: the site is on 127.0.0.1.
//
//   npm run build
//   npm run demo                                # or: node examples/before-after.mjs
//   node examples/before-after.mjs --keep       # keep the patched copy and show its folder
//
// The script changes a copy of examples/demo-site in a temporary folder, never the original files.
// A patch can have `TODO:` placeholders for values that the tool cannot know. The script fills
// some of them with demo values and prints each one, so that you can see all changes.
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SOURCE_SITE = fileURLToPath(new URL("./demo-site", import.meta.url));
const SERVER = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const ARTICLE = "/journal/water-temperature.html";
const KEEP = process.argv.includes("--keep");

if (!existsSync(SERVER)) {
  console.error("dist/index.js is missing. Run `npm run build` first.");
  process.exit(1);
}

// The site copy, its origin and the MCP client. main() sets them.
let siteDir;
let origin;
let client;

async function main() {
  // 1. Copy the demo site to a temporary folder and serve it on a free local port.
  siteDir = await mkdtemp(join(tmpdir(), "geo-demo-"));
  await cp(SOURCE_SITE, siteDir, { recursive: true });
  await setArticleDate(join(siteDir, "journal", "water-temperature.html"));
  const http = createServer(serveFile);
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${http.address().port}`;

  // 2. Start the built MCP server over stdio, as examples/client.mjs does.
  client = new Client({ name: "eo-audit-demo", version: "0.1.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], stderr: "ignore" }));

  try {
    console.log(`Northwind Coffee Roasters (a made-up site) on ${origin}`);

    // 3. Audit the site before the changes, with the what-if estimate of the tool.
    const before = await audit({ whatIf: true });
    printScores("BEFORE", before);
    printWhatIf(before);

    // 4. Apply the patches: first the patches of each page, then the site patches one time.
    const log = new ApplyLog();
    for (const page of before.pages) {
      for (const fix of page.result.fixes) {
        if (fix.patch && !isSiteFix(fix.id)) await applyPagePatch(page.url, fix, log);
      }
    }
    for (const fix of before.summary.siteFixes) {
      if (fix.patch) await applySitePatch(fix, log);
    }
    await log.writeDemoFiles();
    log.print();

    // 5. Audit the site again.
    const after = await audit();
    printScores("AFTER", after);
    printNotPatched(after.article);
    printChange(before, after);
    printEstimateCheck(before, after);

    const left = await todosLeft();
    console.log(left.length ? `\nTODO left in the site files: ${left.join(", ")}` : "\nNo TODO left in the site files.");
    if (KEEP) console.log(`Patched copy of the site: ${siteDir}`);
  } finally {
    await client.close();
    http.close();
    if (!KEEP) await rm(siteDir, { recursive: true, force: true });
  }
}

// --- Audits ---------------------------------------------------------------------------------

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name} failed: ${result.content?.[0]?.text ?? "unknown error"}`);
  return result.structuredContent;
}

/** geo_score_site for the site averages and site patches, then geo_score for each page that it found. */
async function audit(opts = {}) {
  const summary = await call("geo_score_site", { url: `${origin}/`, maxPages: 10, ...opts });
  const pages = [];
  for (const p of summary.pages) pages.push({ url: p.url, result: await call("geo_score", { url: p.url, ...opts }) });
  const article = pages.find((p) => p.url === origin + ARTICLE)?.result;
  if (!article) throw new Error(`The site audit did not find ${ARTICLE}.`);
  return { summary, pages, article };
}

function isSiteFix(id) {
  return id.startsWith("crawlers.") || id.startsWith("llms.");
}

function printScores(label, { summary, article }) {
  const a = article;
  const s = summary.averages;
  const col = (v, w) => String(v).padStart(w);
  console.log(`\n${label.padEnd(34)}GEO  SEO  overall  access  fixes`);
  console.log(
    `  ${ARTICLE.padEnd(32)}${col(a.breakdown.geo, 3)}  ${col(a.breakdown.seo, 3)}  ${col(`${a.score} (${a.grade})`, 7)}` +
      `  ${col(a.access.credit.toFixed(2), 6)}  ${col(a.fixes.length, 5)}`,
  );
  const site = `site average, ${summary.site.pagesAudited} pages`;
  console.log(`  ${site.padEnd(32)}${col(s.geo, 3)}  ${col(s.seo, 3)}  ${col(s.overall, 7)}`);
}

/** The estimate of the tool: the scores with its patches pasted into a copy in memory. The site does not change. */
function printWhatIf({ summary, article }) {
  const w = article.whatIf;
  const s = summary.whatIf;
  if (!w || !s) return;
  const col = (v, w2) => String(v).padStart(w2);
  console.log(`\n${"WHAT-IF (estimate, no change)".padEnd(34)}GEO  SEO  overall`);
  console.log(`  ${ARTICLE.padEnd(32)}${col(w.geo, 3)}  ${col(w.seo, 3)}  ${col(`${w.score} (${w.grade})`, 7)}`);
  const site = `site average, ${summary.site.pagesAudited} pages`;
  console.log(`  ${site.padEnd(32)}${col(s.geo, 3)}  ${col(s.seo, 3)}  ${col(s.overall, 7)}`);
}

/** Compare the estimate with the real result after the patches. */
function printEstimateCheck(before, after) {
  const w = before.article.whatIf;
  if (!w) return;
  const diff = after.article.score - w.score;
  const verdict = diff === 0 ? "exact" : `off by ${diff > 0 ? "+" : ""}${diff} (the demo filled the TODO values differently)`;
  console.log(`Estimate ${w.score} (${w.grade}), real result ${after.article.score} (${after.article.grade}): ${verdict}`);
}

/** One line with the change of the article scores. */
function printChange(before, after) {
  const b = before.article;
  const a = after.article;
  console.log(
    `\nGEO ${b.breakdown.geo} -> ${a.breakdown.geo}, SEO ${b.breakdown.seo} -> ${a.breakdown.seo}, ` +
      `overall ${b.score} (${b.grade}) -> ${a.score} (${a.grade})`,
  );
}

/** The fixes that are still open on the article. Most need a person, for example to add sources to the text. */
function printNotPatched(article) {
  const open = article.fixes.filter((f) => f.gain > 0).map((f) => `${f.id} (+${f.gain})`);
  if (open.length) console.log(`  still open: ${open.join(", ")}`);
}

// --- Patches --------------------------------------------------------------------------------

/** A patch for one page: tags or a JSON-LD script that go into the <head> of the page file. */
async function applyPagePatch(url, fix, log) {
  const { patch } = fix;
  if (patch.kind !== "html-head" && patch.kind !== "json-ld") return;
  if (patch.kind === "json-ld" && !patch.content.trimStart().startsWith("<script")) {
    log.skipped(fix.id, "properties for existing JSON-LD, not a full script");
    return;
  }
  const file = fileFor(new URL(url).pathname);
  const content = patch.kind === "json-ld" ? fillJsonLd(patch.content, log) : fillText(patch.content, log);
  const html = await readFile(file, "utf8");
  await writeFile(file, html.replace("</head>", `${content.trim()}\n</head>`));
  log.applied(fix.id, new URL(url).pathname);
}

/** A site patch: lines for robots.txt, or the draft of llms.txt. */
async function applySitePatch(fix, log) {
  const { patch } = fix;
  const content = fillText(patch.content, log);
  if (patch.kind === "llms.txt") {
    await writeFile(join(siteDir, "llms.txt"), content);
    log.applied(fix.id, "/llms.txt");
    return;
  }
  if (patch.kind !== "robots.txt") return;
  const file = join(siteDir, "robots.txt");
  let robots = existsSync(file) ? await readFile(file, "utf8") : "";
  if (patch.apply.startsWith("Create ")) {
    robots = content;
  } else {
    // The `apply` text names the crawlers whose current groups go: "remove the current group of A and B".
    const agents = [...patch.apply.matchAll(/remove the (?:current group|User-agent line) of (.+?)(?:, then| from)/g)]
      .flatMap((m) => m[1].split(/, | and /));
    if (agents.length) robots = removeAgents(robots, agents);
    if (patch.apply.startsWith("Replace the Sitemap lines")) robots = robots.replace(/^sitemap:.*\n?/gim, "");
    robots = `${robots.trimEnd()}\n\n${content}`;
  }
  await writeFile(file, robots);
  log.applied(fix.id, "/robots.txt");
}

/**
 * Remove the User-agent lines of the named crawlers. The function also removes a group that then has
 * no User-agent line, with its rules. A group is one or more User-agent lines and their rules (RFC 9309).
 */
function removeAgents(robots, agents) {
  const drop = new Set(agents.map((a) => a.toLowerCase()));
  const groups = [];
  let current = null;
  for (const line of robots.split("\n")) {
    const agent = /^\s*user-agent\s*:\s*(.*?)\s*$/i.exec(line);
    if (agent && (!current || current.rules.length)) groups.push((current = { agents: [], rules: [] }));
    if (agent) current.agents.push({ line, name: agent[1].toLowerCase() });
    else if (current) current.rules.push(line);
    else groups.push({ agents: [], rules: [line] });
  }
  return groups
    .filter((g) => g.agents.length === 0 || g.agents.some((a) => !drop.has(a.name)))
    .flatMap((g) => [...g.agents.filter((a) => !drop.has(a.name)).map((a) => a.line), ...g.rules])
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
}

// --- Placeholders ---------------------------------------------------------------------------

/**
 * The demo values for placeholders. Each rule matches the text after "TODO:". The tool never
 * invents these values. The demo adds them only so that the patched files are valid.
 * `file` is a file that the value points to. The script writes it into the site copy.
 */
const DEMO_VALUES = [
  { match: /image/i, value: () => `${origin}/cover.png`, file: "cover.png" },
  { match: /sitemap/i, value: () => `${origin}/sitemap.xml`, file: "sitemap.xml" },
  { match: /name of the (publisher|organization|site)\b/i, value: () => siteName() },
  { match: /name of the section \/(\S+)/i, value: (m) => m[1][0].toUpperCase() + m[1].slice(1) },
  { match: /URL of the section page, for example (\S+?)\.\s/i, value: (m) => `${m[1]}/` },
];

function demoValue(todo, log) {
  for (const rule of DEMO_VALUES) {
    const m = rule.match.exec(`${todo} `);
    if (!m) continue;
    if (rule.file) log.files.add(rule.file);
    return rule.value(m);
  }
  return undefined;
}

/** Fill the placeholders of a text patch. A placeholder without a demo value stays in the text. */
function fillText(text, log) {
  return text.replace(/TODO: [^"\n<>]*/g, (todo) => {
    const value = demoValue(todo, log);
    if (value === undefined) return todo;
    log.filled(todo, value);
    return value;
  });
}

/**
 * Fill the placeholders of a JSON-LD script. `dateModified` gets the value of `datePublished`, as
 * the placeholder says. The script removes a property without a demo value, because "TODO: …" is
 * not a valid value for it.
 */
function fillJsonLd(script, log) {
  const json = JSON.parse(script.replace(/^\s*<script[^>]*>|<\/script>\s*$/gi, ""));
  const isTodo = (v) => typeof v === "string" && v.startsWith("TODO:");
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (Array.isArray(value) && value.some(isTodo)) {
        // A list of URLs, for example sameAs. Remove the placeholder items, and the list if it is empty.
        for (const todo of value.filter(isTodo)) log.removed(key, todo);
        node[key] = value.filter((v) => !isTodo(v));
        if (node[key].length === 0) delete node[key];
      }
      if (!isTodo(value)) {
        walk(node[key]);
        continue;
      }
      const filled = key === "dateModified" ? node.datePublished : demoValue(value, log);
      if (filled === undefined) {
        delete node[key];
        log.removed(key, value);
      } else {
        node[key] = filled;
        log.filled(value, filled);
      }
    }
  };
  walk(json);
  return `<script type="application/ld+json">\n${JSON.stringify(json, null, 2)}\n</script>`;
}

function siteName() {
  return /<title>([^<]*)<\/title>/.exec(readFileSync(join(siteDir, "index.html"), "utf8"))[1];
}

/** Collects what the script changed, and prints it in a short form. */
class ApplyLog {
  patches = new Map(); // check id -> files
  fills = new Map(); // placeholder -> demo value
  removals = new Set();
  skips = [];
  files = new Set();

  applied(id, where) {
    const list = this.patches.get(id) ?? [];
    if (!list.includes(where)) list.push(where);
    this.patches.set(id, list);
  }
  filled(todo, value) {
    this.fills.set(shortTodo(todo), value.replace(origin, ""));
  }
  removed(key, todo) {
    this.removals.add(`${key}: ${shortTodo(todo)}`);
  }
  skipped(id, why) {
    this.skips.push(`${id}: ${why}`);
  }

  async writeDemoFiles() {
    if (this.files.has("cover.png")) await writeFile(join(siteDir, "cover.png"), COVER_PNG);
    if (this.files.has("sitemap.xml")) await writeFile(join(siteDir, "sitemap.xml"), await sitemap());
  }

  print() {
    const pages = (files) => (files.length > 1 ? `${files.length} pages` : files[0]);
    // eo-audit-mcp only suggests patches. This demo script stands in for you or your agent and pastes them.
    console.log(`\nPASTED BY THIS SCRIPT ${this.patches.size} patches that eo-audit-mcp suggested (the tool changes nothing)`);
    for (const [id, files] of this.patches) console.log(`  + ${id.padEnd(22)} ${pages(files)}`);
    for (const s of this.skips) console.log(`  - skipped ${s}`);
    console.log(`\nTODO placeholders: ${this.fills.size} filled with demo values (you fill these), ${this.removals.size} removed`);
    for (const [todo, value] of this.fills) console.log(`  ${todo.padEnd(34)} -> ${value}`);
    for (const r of this.removals) console.log(`  ${r.padEnd(34)} -> removed (no demo value)`);
    if (this.files.size) console.log(`  added files: ${[...this.files].map((f) => `/${f}`).join(", ")}`);
  }
}

/** The first words of a placeholder, for the log. */
function shortTodo(todo) {
  return todo.replace(/^TODO:\s*/, "").split(/[,.(]/)[0].split(" ").slice(0, 6).join(" ");
}

// --- The site copy --------------------------------------------------------------------------

/** The age of the demo article in days, on every run. */
const ARTICLE_AGE_DAYS = 21;

/**
 * Give the article in the copy a date that is ARTICLE_AGE_DAYS days before today. The freshness check
 * compares the date with the clock, so a fixed date would change the scores as time passes.
 */
async function setArticleDate(file) {
  const date = new Date(Date.now() - ARTICLE_AGE_DAYS * 24 * 60 * 60 * 1000);
  const iso = date.toISOString().slice(0, 10);
  const text = date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const html = await readFile(file, "utf8");
  await writeFile(file, html.replace(/<time datetime="\d{4}-\d{2}-\d{2}">[^<]*<\/time>/, `<time datetime="${iso}">${text}</time>`));
}

async function sitemap() {
  const urls = (await htmlPages()).map((p) => `  <url><loc>${origin}${p}</loc></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

/** The URL paths of the HTML pages in the site copy. */
async function htmlPages() {
  const files = await readdir(siteDir, { recursive: true });
  return files
    .filter((f) => f.endsWith(".html"))
    .map((f) => `/${f.split("\\").join("/")}`.replace(/index\.html$/, ""))
    .sort();
}

/** The placeholders that are still in the files of the site copy. */
async function todosLeft() {
  const out = [];
  for (const f of await readdir(siteDir, { recursive: true })) {
    if (!/\.(html|txt|xml)$/.test(f)) continue;
    if ((await readFile(join(siteDir, f), "utf8")).includes("TODO:")) out.push(`/${f}`);
  }
  return out;
}

function fileFor(pathname) {
  const path = normalize(join(siteDir, decodeURIComponent(pathname)));
  return pathname.endsWith("/") ? join(path, "index.html") : path;
}

const TYPES = { ".html": "text/html; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".xml": "application/xml", ".png": "image/png" };

/** A minimal static file server for the site copy. */
async function serveFile(req, res) {
  const pathname = new URL(req.url, origin).pathname;
  const file = fileFor(pathname);
  if (!file.startsWith(siteDir)) return res.writeHead(403).end();
  try {
    const body = await readFile(file);
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
  }
}

// A 1 x 1 PNG. It is the file behind the demo value of the image placeholders.
const COVER_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQAY3Y2wAAAAAElFTkSuQmCC",
  "base64",
);

await main();
