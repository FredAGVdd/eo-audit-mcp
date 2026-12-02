/**
 * All ready-to-paste fixes of one geo_score report. Each builder makes patches only for its own
 * failed checks, so the maps do not overlap.
 */
import type { AiCrawlersReport } from "../tools/check-ai-crawlers.js";
import type { LlmsTxtReport } from "../tools/check-llms-txt.js";
import type { MetaOgReport } from "../tools/check-meta-og.js";
import type { PageReport } from "../tools/check-page.js";
import type { StructuredDataReport } from "../tools/check-structured-data.js";
import { headPatches } from "./head.js";
import { jsonLdPatches } from "./jsonld.js";
import { llmsPatches, type LlmsPage } from "./llms.js";
import { robotsPatches } from "./robots.js";
import type { PatchMap } from "./types.js";

export interface PatchInput {
  crawlers: AiCrawlersReport;
  /** The text of robots.txt, or null when the tool did not get the file. */
  robotsBody: string | null;
  /** The origin of the page, for example https://example.com. */
  origin: string;
  /** The page analyses. They are absent in a partial report. */
  page?: { page: PageReport; metaOg: MetaOgReport; structured: StructuredDataReport };
  /** The llms.txt report and the llms.txt facts of the page. Without them, there is no llms.txt patch. */
  llms?: { report: LlmsTxtReport; page: LlmsPage };
}

export function buildPatches(input: PatchInput): PatchMap {
  return {
    ...robotsPatches(input.crawlers, input.robotsBody, input.origin),
    ...(input.page ? headPatches(input.page.page, input.page.metaOg) : {}),
    ...(input.page ? jsonLdPatches(input.page.page, input.page.structured, input.page.metaOg) : {}),
    ...(input.llms ? llmsPatches(input.llms.report, input.llms.page) : {}),
  };
}
