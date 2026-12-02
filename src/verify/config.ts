/**
 * The configuration of the verified crawler access checks.
 *
 * The user sets environment variables in the MCP client configuration on the user's own machine.
 * The server reads them one time at start. The secrets stay in this process: no report, error
 * message or log line contains them. `describeVerifyConfig` gives the only data about the
 * configuration that leaves the process: the names of the configured sources.
 */

import path from "node:path";

export interface CloudflareConfig {
  apiToken: string;
  /** The zone ID. When it is absent, the server finds the zone from the host name (the token then needs Zone Read). */
  zoneId?: string;
}

export interface AnthropicFetchConfig {
  apiKey: string;
  model: string;
}

export interface GoogleInspectionConfig {
  /** The path of the service account key file (JSON). The server reads the file when it needs a token. */
  credentialsFile: string;
  /** The Search Console property, for example `sc-domain:example.com` or `https://www.example.com/`. */
  property: string;
}

export interface VerifyConfig {
  /** Local access log files or directories. */
  logFiles?: string[];
  cloudflare?: CloudflareConfig;
  anthropic?: AnthropicFetchConfig;
  google?: GoogleInspectionConfig;
}

/** The default model of the Anthropic vendor fetch. The user can change it with EO_AUDIT_ANTHROPIC_MODEL. */
export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";

/** The environment variables that the verified checks read. The README and the help text list them. */
export const VERIFY_ENV = {
  logFiles: "EO_AUDIT_LOG_FILES",
  cloudflareToken: "EO_AUDIT_CLOUDFLARE_API_TOKEN",
  cloudflareZone: "EO_AUDIT_CLOUDFLARE_ZONE_ID",
  anthropicKey: "EO_AUDIT_ANTHROPIC_API_KEY",
  anthropicModel: "EO_AUDIT_ANTHROPIC_MODEL",
  googleCredentials: "EO_AUDIT_GOOGLE_CREDENTIALS",
  googleProperty: "EO_AUDIT_GSC_PROPERTY",
} as const;

/**
 * Read the configuration from environment variables. A source is configured only when all of its
 * necessary variables are set. The server does not use ANTHROPIC_API_KEY or other general keys:
 * a vendor fetch costs money, so the user must give a key for this server.
 */
export function loadVerifyConfig(env: NodeJS.ProcessEnv = process.env): VerifyConfig {
  const val = (name: string) => {
    const v = env[name]?.trim();
    return v ? v : undefined;
  };
  const config: VerifyConfig = {};

  const files = val(VERIFY_ENV.logFiles);
  if (files) {
    // The list uses the path delimiter of the platform (":" or ";"). A comma also separates entries.
    const list = files
      .split(new RegExp(`[,${path.delimiter === ";" ? ";" : ":"}]`))
      .map((f) => f.trim())
      .filter(Boolean);
    if (list.length > 0) config.logFiles = list;
  }

  const cfToken = val(VERIFY_ENV.cloudflareToken);
  if (cfToken) {
    const zoneId = val(VERIFY_ENV.cloudflareZone);
    config.cloudflare = { apiToken: cfToken, ...(zoneId ? { zoneId } : {}) };
  }

  const anthropicKey = val(VERIFY_ENV.anthropicKey);
  if (anthropicKey) {
    config.anthropic = { apiKey: anthropicKey, model: val(VERIFY_ENV.anthropicModel) ?? DEFAULT_ANTHROPIC_MODEL };
  }

  const googleCredentials = val(VERIFY_ENV.googleCredentials);
  const googleProperty = val(VERIFY_ENV.googleProperty);
  if (googleCredentials && googleProperty) {
    config.google = { credentialsFile: googleCredentials, property: googleProperty };
  }
  return config;
}

/** The names of the configured log sources (access logs). */
export function logSourceNames(config: VerifyConfig): string[] {
  return [
    ...(config.logFiles ? ["log files"] : []),
    ...(config.cloudflare ? ["Cloudflare"] : []),
  ];
}

/** The names of the configured vendor fetches. */
export function vendorSourceNames(config: VerifyConfig): string[] {
  return [...(config.anthropic ? ["Anthropic web fetch"] : []), ...(config.google ? ["Google URL Inspection"] : [])];
}

/** True when at least one verified source is configured. */
export function hasVerifiedSource(config: VerifyConfig | undefined): boolean {
  return config !== undefined && logSourceNames(config).length + vendorSourceNames(config).length > 0;
}

/**
 * The safe description of the configuration: source names only, never a value.
 * Reports and the help text use only this function.
 */
export function describeVerifyConfig(config: VerifyConfig | undefined): { logSources: string[]; vendorFetches: string[] } {
  if (!config) return { logSources: [], vendorFetches: [] };
  return { logSources: logSourceNames(config), vendorFetches: vendorSourceNames(config) };
}

/** The reason text when the control requests do not run because a verified source is configured. */
export function controlsSkippedReason(config: VerifyConfig): string {
  const names = [...logSourceNames(config), ...vendorSourceNames(config)].join(", ");
  return `The control requests did not run: a verified source is configured (${names}). Use verify_crawler_access for results from real crawlers.`;
}

/**
 * Remove each secret of the configuration from a text, for example an error message of a service.
 * Use it on all text from a configured service before the text goes into a report.
 */
export function redactSecrets(text: string, config: VerifyConfig | undefined): string {
  if (!config) return text;
  const secrets = [config.cloudflare?.apiToken, config.anthropic?.apiKey].filter(
    (s): s is string => typeof s === "string" && s.length >= 6,
  );
  let out = text;
  for (const s of secrets) out = out.split(s).join("[redacted]");
  return out;
}
