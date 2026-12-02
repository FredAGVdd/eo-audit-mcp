/**
 * Compile-time checks: the structured output of each tool conforms to its zod output schema.
 * `tsc --noEmit` (`npm run typecheck`) does the checks. A type that drifts from its schema stops the
 * type check. The file has no runtime tests, so its name does not end in `.test.ts`.
 */
import type { z } from "zod";
import {
  aiCrawlersOutput,
  geoScoreOutput,
  llmsTxtOutput,
  metaOgOutput,
  pageOutput,
  structuredDataOutput,
} from "../src/schemas.js";
import type { AiCrawlersReport } from "../src/tools/check-ai-crawlers.js";
import type { LlmsTxtReport } from "../src/tools/check-llms-txt.js";
import type { MetaOgReport } from "../src/tools/check-meta-og.js";
import type { PageReport } from "../src/tools/check-page.js";
import type { StructuredDataReport } from "../src/tools/check-structured-data.js";
import type { GeoScoreReport } from "../src/tools/geo-score.js";

/**
 * Removes the `[key: string]: unknown` index signature that `z.looseObject` adds at each level.
 * An interface has no index signature, so without this step no report type is assignable.
 * The named properties and their types stay the same.
 */
type Known<T> = T extends readonly (infer U)[]
  ? Known<U>[]
  : T extends object
    ? { [K in keyof T as string extends K ? never : number extends K ? never : K]: Known<T[K]> }
    : T;

/** Compiles only when `value` is assignable to the output type of `schema`. */
function conforms<S extends z.ZodType>(_schema: S, _value: Known<z.infer<S>>): void {}

declare const page: Omit<PageReport, "checks" | "metaDescription">;
declare const metaOg: Omit<MetaOgReport, "checks">;
declare const structuredData: Omit<StructuredDataReport, "checks">;
declare const llmsTxt: Omit<LlmsTxtReport, "checks">;
declare const aiCrawlers: Omit<AiCrawlersReport, "checks">;
declare const geoScore: Omit<GeoScoreReport, "checks"> & { passedChecks: string[] };

/** The type check reads this function. The tests do not call it, because the values above exist only as types. */
export function typeChecks(): void {
  conforms(pageOutput, page);
  conforms(metaOgOutput, metaOg);
  conforms(structuredDataOutput, structuredData);
  conforms(llmsTxtOutput, llmsTxt);
  conforms(aiCrawlersOutput, aiCrawlers);
  conforms(geoScoreOutput, geoScore);
  // The check is not empty: a value without the necessary fields does not conform.
  // @ts-expect-error
  conforms(metaOgOutput, { url: "https://example.com/" });
  // A field with the wrong type does not conform.
  // @ts-expect-error
  conforms(pageOutput, { ...page, status: "200" });
}
