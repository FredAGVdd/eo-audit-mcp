// Builds docs/assets/demo.svg from a real Claude Code session that uses eo-audit-mcp.
// Usage:
//   node scripts/record-session.mjs session.jsonl
//   node scripts/make-session-svg.mjs session.jsonl docs/assets/demo.svg
// The SVG shows what Claude Code shows: the prompt, the eo-audit tool call with its arguments, the
// start of the raw tool result, and the answer. Every line comes from the transcript. The script
// leaves out the internal tool search that loads the MCP tool, and it wraps long lines.
import { readFileSync, writeFileSync } from "node:fs";

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error("Usage: node scripts/make-session-svg.mjs <session.jsonl> <out.svg>");
  process.exit(2);
}

let prompt = "";
const calls = []; // { name, input, result }
let answer = "";
for (const line of readFileSync(input, "utf8").split("\n")) {
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    continue;
  }
  if (o.type === "prompt") prompt = o.text;
  if (o.type === "assistant") {
    for (const c of o.message?.content ?? []) {
      if (c.type === "tool_use" && c.name.startsWith("mcp__")) calls.push({ id: c.id, name: c.name, input: c.input, result: "" });
      if (c.type === "text" && c.text.trim()) answer = c.text.trim();
    }
  }
  if (o.type === "user") {
    for (const c of o.message?.content ?? []) {
      const call = calls.find((k) => k.id === c?.tool_use_id);
      if (call) call.result = typeof c.content === "string" ? c.content : (c.content ?? []).map((x) => x.text ?? "").join("\n");
    }
  }
}
if (!prompt || calls.length === 0 || !answer) {
  console.error("The transcript needs a prompt line, a eo-audit tool call and an answer.");
  process.exit(1);
}

const COLS = 96;
/** Wrap a text at word boundaries to COLS characters, with an indent for the next lines. */
function wrap(text, first, rest) {
  const out = [];
  let line = first;
  for (const word of text.split(/\s+/)) {
    if ((line + word).length > COLS && line.trim() !== first.trim()) {
      out.push(line.trimEnd());
      line = rest;
    }
    line += `${word} `;
  }
  out.push(line.trimEnd());
  return out;
}

// Timing: the session plays out slowly, then the final screen stays for HOLD seconds before the loop restarts.
const HOLD = 10;
const LINE_GAP = 0.4; // seconds between two lines of the answer
const lines = []; // { text, t, cls }
const add = (text, t, cls = "") => lines.push({ text, t, cls });

wrap(prompt, "> ", "  ").forEach((l, i) => add(l, 1.0 + i * 0.1, "prompt"));
add("", 0);
let t = 3.5;
for (const call of calls) {
  const [, server, tool] = call.name.split("__");
  const args = Object.entries(call.input)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join(", ");
  wrap(`${server} - ${tool} (MCP)(${args})`, "⏺ ", "  ").forEach((l, i) => add(l, t + i * 0.05, i === 0 ? "tool" : "dim"));
  t += 2.0;
  const head = call.result.replace(/\s+/g, " ").slice(0, COLS - 12);
  const more = call.result.split("\n").length;
  add(`  ⎿  ${head}…`, t, "dim");
  add(`     … the full JSON result (${more > 1 ? `${more} lines, ` : ""}${call.result.length} characters)`, t + 0.2, "dim");
  t += 2.0;
  add("", 0);
}

// The answer, line by line. **bold** stays bold, list items get a bullet.
const paragraphs = answer.split("\n").filter((p) => p.trim());
paragraphs.forEach((p, i) => {
  const isItem = /^\s*[-*] /.test(p);
  const text = p.replace(/^\s*[-*] /, "");
  const first = i === 0 ? "⏺ " : isItem ? "  • " : "  ";
  const rest = isItem ? "    " : "  ";
  wrap(text, first, rest).forEach((l) => {
    add(l, t, "answer");
    t += LINE_GAP;
  });
  if (!isItem && i < paragraphs.length - 1) add("", 0);
});

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const pct = (x) => +((x / L) * 100).toFixed(2);
const lastT = Math.max(...lines.map((l) => l.t));
const FADE_OUT = lastT + HOLD;
const L = +(FADE_OUT + 1.5).toFixed(1); // loop seconds: the fade out and a short dark pause
const W = 900;
const LH = 19;
const TOP = 44;
const H = TOP + lines.length * LH + 22;

const times = [...new Set(lines.filter((l) => l.text).map((l) => l.t))];
const kf = times
  .map((x, i) => {
    const p = pct(x);
    return `@keyframes a${i}{0%,${p}%{opacity:0}${+(p + 1).toFixed(2)}%,${pct(FADE_OUT)}%{opacity:1}${pct(FADE_OUT + 0.5)}%,100%{opacity:0}}.a${i}{animation:a${i} ${L}s linear infinite}`;
  })
  .join("\n");

/** Markdown bold and code become tspans. */
function body(l) {
  let s = esc(l.text);
  if (l.cls === "tool") s = s.replace(/^(⏺ )(\S+ - \S+)/, `<tspan class="green">$1</tspan><tspan class="b">$2</tspan>`);
  if (l.cls === "answer") s = s.replace(/^⏺ /, `<tspan class="white">⏺ </tspan>`);
  s = s.replace(/\*\*(.+?)\*\*/g, `<tspan class="b white">$1</tspan>`).replace(/`([^`]+)`/g, `<tspan class="cyan">$1</tspan>`);
  return s;
}

let y = TOP;
const textEls = lines
  .map((l) => {
    y += LH;
    if (!l.text) return "";
    const cls = [`a${times.indexOf(l.t)}`, l.cls === "dim" ? "dim" : l.cls === "prompt" ? "prompt" : ""].filter(Boolean).join(" ");
    return `<text x="22" y="${y}" class="${cls}" xml:space="preserve">${body(l)}</text>`;
  })
  .filter(Boolean)
  .join("\n");

const summary = answer.replace(/\*\*/g, "").replace(/\s+/g, " ");
const desc = `A real Claude Code session. The prompt: "${prompt}" Claude calls the eo-audit MCP tool geo_score with whatIf: true and answers: ${summary}`;

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="t d">
<title id="t">A real Claude Code session with eo-audit-mcp</title>
<desc id="d">${esc(desc)}</desc>
<style>
text{font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Liberation Mono","DejaVu Sans Mono",monospace;font-size:13.5px;fill:#c9d1d9}
.dim{fill:#8b949e}.white{fill:#f0f6fc}.b{font-weight:700}.green{fill:#3fb950}.cyan{fill:#79c0ff}.prompt{fill:#d2a8ff}
${kf}
@media (prefers-reduced-motion:reduce){*{animation:none!important}}
</style>
<rect width="${W}" height="${H}" rx="10" fill="#0d1117"/>
<rect x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="10" fill="none" stroke="#30363d"/>
<circle cx="20" cy="18" r="6" fill="#ff5f57"/><circle cx="40" cy="18" r="6" fill="#febc2e"/><circle cx="60" cy="18" r="6" fill="#28c840"/>
<text x="${W / 2}" y="22" text-anchor="middle" class="dim" style="font-size:12px">Claude Code — eo-audit-mcp as an MCP server (real session)</text>
<line x1="0" y1="36" x2="${W}" y2="36" stroke="#21262d"/>
${textEls}
</svg>
`;
writeFileSync(output, svg);
console.log(`${output}: ${Buffer.byteLength(svg)} bytes, ${lines.length} lines, height ${H}`);
