/**
 * The Anthropic vendor fetch: Anthropic fetches the page from its own network with the web fetch
 * tool of the Claude API. A firewall that identifies crawlers by IP address sees a real Anthropic
 * request, so the result shows what Anthropic's fetcher gets.
 *
 * Cost: the user's own API key pays for one short request. The tool limits the fetched content
 * (`max_content_tokens`), allows one fetch only and allows only the host of the page.
 * The key never leaves this process except in the request to the Claude API.
 */

import Anthropic from "@anthropic-ai/sdk";
import { redactSecrets, type AnthropicFetchConfig } from "../config.js";

/** The maximum number of tokens of page content that the fetch gives back to the model. It limits the cost. */
export const FETCH_MAX_CONTENT_TOKENS = 1500;

/**
 * - `reached`: Anthropic's fetcher got the page.
 * - `http-error`: the fetch failed with an HTTP error (`url_not_accessible`). From a real Anthropic IP
 *   address, this is a strong sign of a firewall block, when a normal browser gets the page.
 * - `not-allowed`: Anthropic did not fetch the URL (`url_not_allowed`), for example because robots.txt disallows it.
 * - `inconclusive`: rate limit, an internal error, or the model did not fetch.
 */
export type VendorFetchOutcome = "reached" | "http-error" | "not-allowed" | "inconclusive";

export interface VendorFetchResult {
  vendor: "Anthropic";
  method: "Claude API web fetch";
  outcome: VendorFetchOutcome;
  /** The error code of the web fetch tool, when the fetch failed. */
  errorCode?: string;
  /** The time when Anthropic got the page (ISO 8601), when the fetch succeeded. */
  retrievedAt?: string;
  note: string;
}

export interface AnthropicFetchOptions {
  /** Replace the API client, for tests. */
  client?: Pick<Anthropic, "messages">;
  signal?: AbortSignal;
}

/** The web fetch tool version for a model. The dynamic-filter version needs a recent model. */
export function webFetchToolType(model: string): "web_fetch_20260209" | "web_fetch_20250910" {
  return /^claude-(opus-(5|4-[678])|sonnet-(5|4-6))/.test(model) ? "web_fetch_20260209" : "web_fetch_20250910";
}

/** Fetch a URL through Anthropic's web fetch tool. The function never throws, and its text never contains the API key. */
export async function fetchWithAnthropic(
  cfg: AnthropicFetchConfig,
  url: string,
  opts: AnthropicFetchOptions = {},
): Promise<VendorFetchResult> {
  const base = { vendor: "Anthropic" as const, method: "Claude API web fetch" as const };
  const host = new URL(url).hostname;
  const client = opts.client ?? new Anthropic({ apiKey: cfg.apiKey, maxRetries: 1, timeout: 60_000 });
  try {
    const response = await client.messages.create(
      {
        model: cfg.model,
        max_tokens: 2000,
        output_config: { effort: "low" },
        tools: [
          {
            type: webFetchToolType(cfg.model),
            name: "web_fetch",
            max_uses: 1,
            allowed_domains: [host],
            max_content_tokens: FETCH_MAX_CONTENT_TOKENS,
          },
        ],
        messages: [
          {
            role: "user",
            content: `Fetch this URL one time with the web_fetch tool: ${url}\nThen reply with the single word "done". Do not summarize the page.`,
          },
        ],
      },
      opts.signal ? { signal: opts.signal } : undefined,
    );
    return { ...base, ...interpretFetch(response.content as unknown[]) };
  } catch (err) {
    return { ...base, outcome: "inconclusive", note: redactSecrets(apiErrorText(err), { anthropic: cfg }) };
  }
}

function apiErrorText(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) return "The Claude API refused the API key (HTTP 401). Examine EO_AUDIT_ANTHROPIC_API_KEY.";
  if (err instanceof Anthropic.PermissionDeniedError) return "The API key has no permission for the web fetch tool (HTTP 403). An organization administrator can enable web fetch in the Claude Console.";
  if (err instanceof Anthropic.RateLimitError) return "The Claude API rate limit stopped the request (HTTP 429). Try again later.";
  if (err instanceof Anthropic.BadRequestError) return `The Claude API refused the request (HTTP 400): ${err.message}`;
  if (err instanceof Anthropic.APIError) return `The Claude API returned an error (HTTP ${err.status ?? "unknown"}).`;
  if (err instanceof Error && err.name === "AbortError") return "The request stopped at the time limit.";
  return "The tool could not connect to the Claude API.";
}

/**
 * Find the web fetch result in the response content and interpret it. With the dynamic-filter
 * tool version, the result can be inside other blocks, so the search goes through the whole tree.
 */
export function interpretFetch(content: unknown[]): Omit<VendorFetchResult, "vendor" | "method"> {
  const result = findFetchResult(content, 0);
  if (!result) {
    return { outcome: "inconclusive", note: "The model did not use the web fetch tool, so the result is unknown." };
  }
  const inner = (result as { content?: unknown }).content as Record<string, unknown> | undefined;
  const errorCode = typeof inner?.error_code === "string" ? inner.error_code : undefined;
  if (errorCode === undefined && inner?.type === "web_fetch_result") {
    const retrievedAt = typeof inner.retrieved_at === "string" ? inner.retrieved_at : undefined;
    return {
      outcome: "reached",
      ...(retrievedAt ? { retrievedAt } : {}),
      note: "Anthropic's fetcher got the page from Anthropic's network. A firewall does not block it.",
    };
  }
  if (errorCode === "url_not_accessible") {
    return {
      outcome: "http-error",
      errorCode,
      note: "Anthropic's fetcher got an HTTP error from Anthropic's network. When a normal browser gets the page, a firewall or CDN probably blocks Anthropic.",
    };
  }
  if (errorCode === "url_not_allowed") {
    return {
      outcome: "not-allowed",
      errorCode,
      note: "Anthropic did not fetch the URL. robots.txt can disallow it, or Anthropic restricts the address.",
    };
  }
  return {
    outcome: "inconclusive",
    ...(errorCode ? { errorCode } : {}),
    note: `The web fetch gave no conclusion${errorCode ? ` (${errorCode})` : ""}.`,
  };
}

function findFetchResult(node: unknown, depth: number): unknown {
  if (depth > 6 || node === null || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findFetchResult(n, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const type = (node as { type?: unknown }).type;
  if (typeof type === "string" && type.endsWith("web_fetch_tool_result")) return node;
  for (const v of Object.values(node)) {
    const hit = findFetchResult(v, depth + 1);
    if (hit) return hit;
  }
  return null;
}
