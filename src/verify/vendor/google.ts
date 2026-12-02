import { createSign } from "node:crypto";
import { readFile as fsReadFile } from "node:fs/promises";
import type { GoogleInspectionConfig } from "../config.js";

/**
 * The Google URL Inspection check. It asks the Search Console API for the result of the last
 * Googlebot crawl of a URL. It is not a live test: Google does not fetch the page again.
 *
 * Authentication: a service account key file (JSON). The check signs a JWT with the private key
 * and changes it for an access token. The token stays in memory until 60 seconds before it expires.
 *
 * Privacy: a result or an error never contains the private key or the access token. It also never
 * contains the e-mail address of the service account or the path of the key file. The check
 * removes these values from all text of the service before the text goes into a message.
 */

export const GOOGLE_INSPECT_URL = "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect";
export const GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token";
export const GOOGLE_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";

/** The time limit of one request to a Google API. */
export const GOOGLE_TIMEOUT_MS = 15_000;

/** The JWT and the access token are valid for this number of seconds. */
const JWT_LIFETIME_SECONDS = 3600;
/** The check gets a new token when the cached token expires in less than this number of milliseconds. */
const TOKEN_MARGIN_MS = 60_000;
const MAX_SERVICE_TEXT = 300;

/** What the result of the last crawl tells about crawler access. */
export type GoogleInterpretation = "reached" | "blocked-robots" | "blocked-access" | "server-error" | "not-crawled" | "other";

export type GoogleInspection =
  | {
      ok: true;
      verdict: string | null;
      coverageState: string | null;
      robotsTxtState: string | null;
      indexingState: string | null;
      pageFetchState: string | null;
      lastCrawlTime: string | null;
      crawledAs: string | null;
      googleCanonical: string | null;
      userCanonical: string | null;
      interpretation: GoogleInterpretation;
      note: string;
    }
  | {
      ok: false;
      error: "CREDENTIALS" | "PERMISSION" | "QUOTA" | "HTTP" | "NETWORK";
      message: string;
    };

export interface GoogleInspectOptions {
  fetchImpl?: typeof fetch;
  readFile?: (p: string) => Promise<string>;
  /** The current time in milliseconds. */
  now?: () => number;
  signal?: AbortSignal;
}

interface ServiceAccount {
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

/** The cached access tokens. The key is the key file path and the e-mail address of the service account. */
const tokenCache = new Map<string, { token: string; expiresAt: number }>();

/** Remove all cached access tokens. The tests use this function. */
export function clearGoogleTokenCache(): void {
  tokenCache.clear();
}

type Failure = Extract<GoogleInspection, { ok: false }>;

class InspectionFailure extends Error {
  readonly failure: Failure;
  constructor(failure: Failure) {
    super(failure.message);
    this.failure = failure;
  }
}

function fail(error: Failure["error"], message: string): never {
  throw new InspectionFailure({ ok: false, error, message });
}

/**
 * Get the result of the last Google crawl of `url` from the Search Console URL Inspection API.
 * The function never throws. It returns `ok: false` with a safe message when the check fails.
 */
export async function inspectWithGoogle(
  cfg: GoogleInspectionConfig,
  url: string,
  opts: GoogleInspectOptions = {},
): Promise<GoogleInspection> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const readFile = opts.readFile ?? ((p: string) => fsReadFile(p, "utf8"));
  const now = opts.now ?? Date.now;
  const secrets: string[] = [cfg.credentialsFile];
  const redact = (text: string) => redactAll(text, secrets);

  try {
    const account = await readAccount(cfg.credentialsFile, readFile);
    secrets.push(...keySecrets(account));
    const cacheKey = `${cfg.credentialsFile}\n${account.clientEmail}`;

    let token = cachedToken(cacheKey, now());
    if (!token) {
      token = await requestToken(account, fetchImpl, now, redact, opts.signal);
      tokenCache.set(cacheKey, { token: token.value, expiresAt: token.expiresAt });
    }
    secrets.push(token.value);

    const res = await send(
      fetchImpl,
      GOOGLE_INSPECT_URL,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token.value}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ inspectionUrl: url, siteUrl: cfg.property }),
      },
      "the Search Console API",
      opts.signal,
    );
    const body = await readJson(res);
    if (!res.ok) {
      if (res.status === 401) tokenCache.delete(cacheKey);
      apiFailure(res.status, body, redact);
    }
    return interpret(body);
  } catch (err) {
    if (err instanceof InspectionFailure) return { ...err.failure, message: redact(err.failure.message) };
    // An error that the code did not expect. Its text can contain a secret, so do not use it.
    return { ok: false, error: "NETWORK", message: "The Google URL Inspection check failed with an unexpected error." };
  }
}

async function readAccount(file: string, readFile: (p: string) => Promise<string>): Promise<ServiceAccount> {
  let text: string;
  try {
    text = await readFile(file);
  } catch (err) {
    const code = isObject(err) && typeof err.code === "string" && /^[A-Z]+$/.test(err.code) ? ` (${err.code})` : "";
    fail("CREDENTIALS", `The server cannot read the Google credentials file${code}.`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // The parse error can quote the file content, so the message does not contain it.
    fail("CREDENTIALS", "The Google credentials file is not valid JSON.");
  }
  if (!isObject(json) || typeof json.client_email !== "string" || typeof json.private_key !== "string") {
    fail("CREDENTIALS", "The Google credentials file is not a service account key: client_email or private_key is missing.");
  }
  const tokenUri = typeof json.token_uri === "string" && json.token_uri.startsWith("https://") ? json.token_uri : GOOGLE_TOKEN_URI;
  return { clientEmail: json.client_email, privateKey: json.private_key, tokenUri };
}

/** The texts that a message must never contain: the key, each line of the key body, and the e-mail address. */
function keySecrets(account: ServiceAccount): string[] {
  const lines = account.privateKey
    .split(/\r?\n|\\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 16 && !l.startsWith("-----"));
  return [account.privateKey, lines.join(""), ...lines, account.clientEmail];
}

function cachedToken(key: string, nowMs: number): { value: string; expiresAt: number } | null {
  const hit = tokenCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt - TOKEN_MARGIN_MS <= nowMs) {
    tokenCache.delete(key);
    return null;
  }
  return { value: hit.token, expiresAt: hit.expiresAt };
}

/** Make the signed JWT of the service account. */
export function buildServiceAccountJwt(account: { clientEmail: string; privateKey: string; tokenUri: string }, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = { iss: account.clientEmail, scope: GOOGLE_SCOPE, aud: account.tokenUri, iat, exp: iat + JWT_LIFETIME_SECONDS };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  let signature: string;
  try {
    const signer = createSign("RSA-SHA256");
    signer.update(unsigned);
    signature = signer.sign(account.privateKey.replace(/\\n/g, "\n")).toString("base64url");
  } catch {
    fail("CREDENTIALS", "The private key in the Google credentials file is not a valid RSA key.");
  }
  return `${unsigned}.${signature}`;
}

async function requestToken(
  account: ServiceAccount,
  fetchImpl: typeof fetch,
  now: () => number,
  redact: (s: string) => string,
  signal: AbortSignal | undefined,
): Promise<{ value: string; expiresAt: number }> {
  const start = now();
  const assertion = buildServiceAccountJwt(account, start);
  const res = await send(
    fetchImpl,
    account.tokenUri,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
    },
    "the Google token service",
    signal,
  );
  const body = await readJson(res);
  if (!res.ok) {
    const detail = isObject(body)
      ? [body.error, body.error_description].filter((s): s is string => typeof s === "string").join(": ")
      : "";
    fail(
      "CREDENTIALS",
      `The Google token service refused the service account key (HTTP ${res.status}${detail ? `: ${redact(detail)}` : ""}).`,
    );
  }
  if (!isObject(body) || typeof body.access_token !== "string" || body.access_token.length === 0) {
    fail("CREDENTIALS", "The Google token service sent no access token.");
  }
  const lifetime = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : JWT_LIFETIME_SECONDS;
  return { value: body.access_token, expiresAt: start + lifetime * 1000 };
}

async function send(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  service: string,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const timeout = AbortSignal.timeout(GOOGLE_TIMEOUT_MS);
  try {
    return await fetchImpl(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch {
    if (signal?.aborted) fail("NETWORK", `The caller cancelled the request to ${service}.`);
    if (timeout.aborted) fail("NETWORK", `${capital(service)} did not reply in ${GOOGLE_TIMEOUT_MS / 1000} seconds.`);
    fail("NETWORK", `The request to ${service} failed.`);
  }
}

function apiFailure(status: number, body: unknown, redact: (s: string) => string): never {
  const err = isObject(body) && isObject(body.error) ? body.error : {};
  const apiStatus = typeof err.status === "string" ? err.status : "";
  const apiMessage = typeof err.message === "string" ? err.message : "";
  const detail = [apiStatus, apiMessage].filter(Boolean).join(": ");
  const suffix = detail ? `: ${redact(detail)}` : "";
  if (status === 429 || apiStatus === "RESOURCE_EXHAUSTED" || /quota|rate limit/i.test(apiMessage)) {
    fail("QUOTA", `The Search Console API has no quota left (HTTP ${status}${suffix}). Try again later.`);
  }
  if (status === 401) {
    fail("CREDENTIALS", `The Search Console API refused the access token (HTTP 401${suffix}).`);
  }
  if (status === 403) {
    fail(
      "PERMISSION",
      `The service account has no access to the Search Console property (HTTP 403${suffix}). ` +
        "Add the client_email of the service account as a user of the property in Search Console.",
    );
  }
  fail("HTTP", `The Search Console API sent HTTP ${status}${suffix}.`);
}

const REACHED = new Set(["SUCCESSFUL", "SOFT_404", "NOT_FOUND", "REDIRECT_ERROR"]);
const BLOCKED_ACCESS = new Set(["ACCESS_DENIED", "ACCESS_FORBIDDEN", "BLOCKED_4XX"]);

/** Map the `pageFetchState` of the last crawl to the access result. */
export function interpretFetchState(pageFetchState: string | null, lastCrawlTime: string | null): GoogleInterpretation {
  const state = pageFetchState ?? "PAGE_FETCH_STATE_UNSPECIFIED";
  // NOT_FOUND and SOFT_404 also mean that Googlebot got a response: the site did not block it.
  if (REACHED.has(state)) return "reached";
  if (state === "BLOCKED_ROBOTS_TXT") return "blocked-robots";
  if (BLOCKED_ACCESS.has(state)) return "blocked-access";
  if (state === "SERVER_ERROR") return "server-error";
  if (state === "PAGE_FETCH_STATE_UNSPECIFIED" && !lastCrawlTime) return "not-crawled";
  return "other";
}

function interpret(body: unknown): GoogleInspection {
  const result = isObject(body) && isObject(body.inspectionResult) ? body.inspectionResult : {};
  const s = isObject(result.indexStatusResult) ? result.indexStatusResult : {};
  const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
  const pageFetchState = str(s.pageFetchState);
  const lastCrawlTime = str(s.lastCrawlTime);
  const interpretation = interpretFetchState(pageFetchState, lastCrawlTime);
  const note = lastCrawlTime
    ? `This is the result of the last Google crawl (${lastCrawlTime}), not a live test.`
    : "Google has no crawl time for this URL. This is the data of the Google index, not a live test.";
  return {
    ok: true,
    verdict: str(s.verdict),
    coverageState: str(s.coverageState),
    robotsTxtState: str(s.robotsTxtState),
    indexingState: str(s.indexingState),
    pageFetchState,
    lastCrawlTime,
    crawledAs: str(s.crawledAs),
    googleCanonical: str(s.googleCanonical),
    userCanonical: str(s.userCanonical),
    interpretation,
    note,
  };
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function redactAll(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s.length >= 6) out = out.split(s).join("[redacted]");
  return out.length > MAX_SERVICE_TEXT * 2 ? `${out.slice(0, MAX_SERVICE_TEXT * 2)}...` : out;
}

function base64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
