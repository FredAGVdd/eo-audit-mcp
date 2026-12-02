/**
 * The configuration of the Core Web Vitals field data check (Chrome UX Report API).
 *
 * The check is opt-in. The user sets the key in the MCP client configuration. The server reads
 * only its own variable. It does not read general Google keys.
 * Thus a key for a different purpose does not go to the CrUX API. No report, error message or log
 * line contains the key.
 */

/** The environment variable that contains the Chrome UX Report API key. */
export const CRUX_ENV = "EO_AUDIT_CRUX_API_KEY";

export interface CruxConfig {
  apiKey: string;
}

/** Gives the CrUX configuration, or `undefined` when the variable is absent or empty. */
export function loadCruxConfig(env: NodeJS.ProcessEnv = process.env): CruxConfig | undefined {
  const apiKey = env[CRUX_ENV]?.trim();
  return apiKey ? { apiKey } : undefined;
}
