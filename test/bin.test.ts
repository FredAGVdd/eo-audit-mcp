import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIN = fileURLToPath(new URL("../dist/index.js", import.meta.url));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("dist/index.js over stdio", () => {
  it.skipIf(!existsSync(BIN))(
    "speaks clean JSON-RPC on stdout, lists eleven tools and exits on close",
    async () => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [BIN],
        cwd: ROOT,
        stderr: "pipe",
      });
      let stderr = "";
      transport.stderr?.on("data", (d: Buffer) => {
        stderr += d.toString();
      });
      // Any non-JSON line on stdout causes a transport or client error.
      const errors: Error[] = [];
      const client = new Client({ name: "bin-test", version: "0.0.0" });
      client.onerror = (e) => errors.push(e);

      await client.connect(transport);
      const pid = transport.pid;
      expect(pid).toBeTypeOf("number");

      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "check_ai_crawlers",
        "check_llms_txt",
        "check_meta_og",
        "check_page",
        "check_structured_data",
        "check_web_vitals",
        "eo_audit",
        "geo_compare",
        "geo_score",
        "geo_score_site",
        "verify_crawler_access",
      ]);
      expect(client.getServerVersion()?.name).toBe("eo-audit");

      await client.close();
      const deadline = performance.now() + 5000;
      while (pid != null && isAlive(pid) && performance.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(pid != null && isAlive(pid)).toBe(false);

      expect(errors).toEqual([]);
      expect(stderr).toContain("ready on stdio");
    },
    10_000,
  );
});
