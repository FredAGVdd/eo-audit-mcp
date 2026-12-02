/**
 * The --http mode of the built CLI (dist/index.js), as a separate process.
 * These tests skip when dist/ does not exist (run `npm run build` first).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const BIN = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const built = existsSync(BIN);

let child: ChildProcess | null = null;
afterEach(() => {
  child?.kill("SIGKILL");
  child = null;
});

/** Start the CLI and wait until stderr contains the "ready on <url>" line. */
function startHttp(extra: string[] = []): Promise<{ url: string; stderr: () => string }> {
  return new Promise((resolve, reject) => {
    let err = "";
    child = spawn(process.execPath, [BIN, "--http", "--port", "0", ...extra], { stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => reject(new Error(`no ready line: ${err}`)), 5000);
    child.stderr!.on("data", (d: Buffer) => {
      err += d.toString();
      const m = /ready on (http:\/\/\S+)/.exec(err);
      if (m?.[1]) {
        clearTimeout(timer);
        resolve({ url: m[1], stderr: () => err });
      }
    });
    child.on("exit", (code) => reject(new Error(`exited early with ${code}: ${err}`)));
  });
}

function exitCode(p: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => p.on("exit", (code) => resolve(code)));
}

describe.skipIf(!built)("CLI --http", () => {
  it("serves /healthz, blocks private networks by default and stops cleanly on SIGTERM", async () => {
    const { url, stderr } = await startHttp();
    const health = await fetch(new URL("/healthz", url));
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok" });
    expect(stderr()).toMatch(/cannot reach private/i);

    const done = exitCode(child!);
    child!.kill("SIGTERM");
    expect(await done).toBe(0);
  });

  it("writes nothing to stdout in HTTP mode", async () => {
    let out = "";
    await startHttp();
    child!.stdout!.on("data", (d: Buffer) => (out += d.toString()));
    const done = exitCode(child!);
    child!.kill("SIGTERM");
    await done;
    expect(out).toBe("");
  });

  it("exits with code 2 and prints the usage for an unknown flag", async () => {
    const p = spawn(process.execPath, [BIN, "--nope"], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    p.stderr!.on("data", (d: Buffer) => (err += d.toString()));
    expect(await exitCode(p)).toBe(2);
    expect(err).toMatch(/--http/);
  });

  it("exits with code 2 and prints the usage for an empty host", async () => {
    const cases: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [
      { args: ["--host", ""], env: { ...process.env, HOST: undefined } },
      { args: [], env: { ...process.env, HOST: "" } },
    ];
    for (const { args, env } of cases) {
      const p = spawn(process.execPath, [BIN, "--http", "--port", "0", ...args], { stdio: ["ignore", "pipe", "pipe"], env });
      let err = "";
      p.stderr!.on("data", (d: Buffer) => (err += d.toString()));
      expect(await exitCode(p)).toBe(2);
      expect(err).toMatch(/host must not be empty/);
      expect(err).toMatch(/Usage:/);
    }
  });

  it("logs that audits can reach private networks with --allow-private-networks", async () => {
    const { stderr } = await startHttp(["--allow-private-networks"]);
    // The policy line comes after the "ready" line, maybe in a later chunk.
    await vi.waitFor(() => expect(stderr()).toMatch(/Network policy: /), { timeout: 3000 });
    expect(stderr()).toMatch(/audits can reach private/i);
  });

  it("prints a usage text that lists each environment variable and no removed variable", async () => {
    const p = spawn(process.execPath, [BIN, "--help"], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    p.stderr!.on("data", (d: Buffer) => (err += d.toString()));
    expect(await exitCode(p)).toBe(0);
    for (const name of ["PORT", "HOST", "EO_AUDIT_ALLOWED_ORIGINS", "EO_AUDIT_MAX_CONCURRENT", "--allow-private-networks"]) {
      expect(err).toContain(name);
    }
    expect(err).not.toContain("EO_AUDIT_BLOCK_PRIVATE_NETWORKS");
  });
});
