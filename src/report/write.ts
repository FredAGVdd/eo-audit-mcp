/**
 * Write HTML reports to a directory, for the `check --html` option and the GitHub Action.
 */

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { renderHtmlReport } from "./html.js";
import type { ReportModel } from "./model.js";

/** A safe file name for a report: host, path and kind, for example `example.com-blog-post.html`. */
export function reportFileName(model: ReportModel): string {
  let slug = model.host;
  try {
    const u = new URL(model.url);
    const p = u.pathname.replace(/\/+$/, "");
    if (p) slug += `-${p}`;
  } catch {
    // The host alone is enough.
  }
  slug = slug.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/-+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80) || "report";
  return `${slug}${model.kind === "site" ? "-site" : ""}.html`;
}

/**
 * Render a report and write it into `dir`. The function makes the directory when necessary. When a
 * file with the same name was written before in this run, it adds a number. Returns the path of the file.
 */
export async function writeHtmlReport(dir: string, model: ReportModel, used: Set<string> = new Set()): Promise<string> {
  await mkdir(dir, { recursive: true });
  const base = reportFileName(model);
  let name = base;
  for (let i = 2; used.has(name); i++) name = base.replace(/\.html$/, `-${i}.html`);
  used.add(name);
  const file = path.join(dir, name);
  await writeFile(file, renderHtmlReport(model), "utf8");
  return file;
}
