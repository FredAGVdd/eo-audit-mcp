import type { CheckId } from "../src/checks.js";
import type { Category, Check, Impact } from "../src/types.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, vi } from "vitest";
import { AuditError, type FetchResult } from "../src/http.js";

export function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8");
}

export function res(body: string, over: Partial<FetchResult> = {}): FetchResult {
  const url = over.url ?? "https://example.com/blog/geo-guide";
  return {
    url,
    finalUrl: over.finalUrl ?? url,
    status: 200,
    contentType: "text/html; charset=utf-8",
    xRobotsTag: null,
    linkHeader: null,
    cfMitigated: null,
    body,
    ...over,
  };
}

export function html(body: string, head = ""): string {
  return `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
}

/** A JSON-LD script element that contains `obj`. */
export const ld = (obj: unknown) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;

/** The URL of a fetch input, as a string. */
export const urlOf = (input: string | URL | Request) => (input instanceof Request ? input.url : String(input));

/** Replaces the global fetch with a mock that gives the parsed request URL to `impl`. */
export function stubFetch(impl: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => impl(new URL(urlOf(input)), init));
  vi.stubGlobal("fetch", fn);
  return fn;
}

/** Waits for `p` to reject with an AuditError and returns the error. */
export async function auditError(p: Promise<unknown>): Promise<AuditError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(AuditError);
    return err as AuditError;
  }
  throw new Error("expected promise to reject");
}

/**
 * Measures how the run time of `run` grows when the input becomes 4 times larger.
 * The result is time(make(4n)) / time(make(n)). Linear code gives about 4. Quadratic code gives about 16.
 * The function does a warm-up run, then measures the two sizes in turn and keeps the best of 5 runs for each size.
 * A busy machine or a garbage collection pause then has the same effect on the two sizes.
 * A measured time of less than 1 ms counts as 1 ms, because the timer is not accurate below that value.
 * When the ratio is above LINEAR, the function measures again, a maximum of 3 times, and keeps the
 * lowest ratio. Other test files run in parallel workers and can slow one measurement. Quadratic
 * code stays above LINEAR in each measurement.
 */
export function growthRatio<T>(make: (n: number) => T, run: (input: T) => unknown, n: number): number {
  const small = make(n);
  const large = make(4 * n);
  const time = (input: T) => {
    const t0 = performance.now();
    run(input);
    return performance.now() - t0;
  };
  run(small);
  let lowest = Infinity;
  for (let attempt = 0; attempt < 3 && lowest > LINEAR; attempt++) {
    let bestSmall = Infinity;
    let bestLarge = Infinity;
    for (let i = 0; i < 5; i++) {
      bestSmall = Math.min(bestSmall, time(small));
      bestLarge = Math.min(bestLarge, time(large));
    }
    lowest = Math.min(lowest, bestLarge / Math.max(bestSmall, 1));
  }
  return lowest;
}

/** The upper limit for `growthRatio` of linear code. It is high enough to tolerate a slow or busy machine. */
export const LINEAR = 8;

/** A check with any id, category and impact, for score tests that do not use the registry. */
export function fakeCheck(
  id: string,
  category: Category,
  impact: Impact,
  passed: boolean | number,
  message: string,
  fix?: string,
): Check {
  const score = typeof passed === "number" ? passed : passed ? 1 : 0;
  const c = { id: id as CheckId, category, impact, score, message };
  return score < 1 && fix ? { ...c, fix } : c;
}
