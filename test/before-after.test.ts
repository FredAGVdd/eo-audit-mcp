import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIN = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../examples/before-after.mjs", import.meta.url));

/** The scores of the article in the BEFORE or AFTER table: GEO, SEO and overall. */
function articleScores(output: string, label: "BEFORE" | "AFTER"): { geo: number; seo: number; overall: number } {
  const block = output.slice(output.indexOf(`\n${label} `));
  const m = /\/journal\/water-temperature\.html\s+(\d+)\s+(\d+)\s+(\d+) \([A-F]\)/.exec(block);
  if (!m) throw new Error(`No ${label} scores in the output:\n${output}`);
  return { geo: Number(m[1]), seo: Number(m[2]), overall: Number(m[3]) };
}

describe("examples/before-after.mjs", () => {
  let siteDir: string | undefined;
  afterAll(async () => {
    if (siteDir) await rm(siteDir, { recursive: true, force: true });
  });

  it.skipIf(!existsSync(BIN))(
    "applies the patches, increases the scores and keeps the training block",
    async () => {
      const { stdout } = await promisify(execFile)(process.execPath, [SCRIPT, "--keep"], { cwd: ROOT, timeout: 50_000 });
      siteDir = /Patched copy of the site: (.+)/.exec(stdout)?.[1]?.trim();
      expect(siteDir).toBeTruthy();

      const before = articleScores(stdout, "BEFORE");
      const after = articleScores(stdout, "AFTER");
      expect(after.geo).toBeGreaterThan(before.geo);
      expect(after.seo).toBeGreaterThan(before.seo);
      expect(after.overall).toBeGreaterThan(before.overall);

      // The patch lets the answer crawlers in. The GPTBot group (a training crawler) stays as it was.
      const robots = await readFile(join(siteDir!, "robots.txt"), "utf8");
      expect(robots).toMatch(/User-agent: GPTBot\nDisallow: \/\n/);
      expect(robots).toMatch(/User-agent: OAI-SearchBot\nAllow: \//);
      expect(robots).not.toMatch(/User-agent: OAI-SearchBot\nDisallow/);
      expect(robots).toMatch(/^Sitemap: http:\/\/127\.0\.0\.1:\d+\/sitemap\.xml$/m);
      expect(existsSync(join(siteDir!, "llms.txt"))).toBe(true);

      // A file with a placeholder must be in the list that the script prints.
      const reported = /TODO left in the site files: (.+)/.exec(stdout)?.[1]?.split(", ") ?? [];
      const withTodo: string[] = [];
      for (const f of await readdir(siteDir!, { recursive: true })) {
        if (!/\.(html|txt|xml)$/.test(f)) continue;
        if ((await readFile(join(siteDir!, f), "utf8")).includes("TODO:")) withTodo.push(`/${f}`);
      }
      expect(withTodo.filter((f) => !reported.includes(f))).toEqual([]);
    },
    60_000,
  );

  it("does not change the source files of the demo site", async () => {
    const robots = await readFile(join(ROOT, "examples/demo-site/robots.txt"), "utf8");
    expect(robots).toContain("User-agent: OAI-SearchBot\nDisallow: /");
    expect(robots).not.toContain("Sitemap:");
    expect(existsSync(join(ROOT, "examples/demo-site/llms.txt"))).toBe(false);
  });
});
