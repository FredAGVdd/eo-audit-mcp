import { createVerify, generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  GOOGLE_INSPECT_URL,
  GOOGLE_SCOPE,
  GOOGLE_TOKEN_URI,
  clearGoogleTokenCache,
  inspectWithGoogle,
  interpretFetchState,
  type GoogleInspection,
} from "../src/verify/vendor/google.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const EMAIL = "eo-audit@test-project.iam.gserviceaccount.com";
const KEY_FILE = "/home/user/secret-dir/service-account.json";
const ACCESS_TOKEN = "ya29.access-token-abcdefghijklmnop";
const CFG = { credentialsFile: KEY_FILE, property: "sc-domain:example.com" };
const NOW = Date.parse("2026-11-01T12:00:00Z");

const keyFile = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "service_account", client_email: EMAIL, private_key: PRIVATE_PEM, ...over });

interface Call {
  url: string;
  init: RequestInit;
}

function mockFetch(
  inspect: (call: Call) => { status?: number; body: unknown },
  token: (call: Call) => { status?: number; body: unknown } = () => ({ body: { access_token: ACCESS_TOKEN, expires_in: 3600 } }),
) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    const res = call.url === GOOGLE_INSPECT_URL ? inspect(call) : token(call);
    return new Response(JSON.stringify(res.body), { status: res.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const inspection = (over: Record<string, unknown> = {}) => ({
  body: {
    inspectionResult: {
      indexStatusResult: {
        verdict: "PASS",
        coverageState: "Submitted and indexed",
        robotsTxtState: "ALLOWED",
        indexingState: "INDEXING_ALLOWED",
        lastCrawlTime: "2026-10-28T08:12:00Z",
        pageFetchState: "SUCCESSFUL",
        googleCanonical: "https://example.com/",
        userCanonical: "https://example.com/",
        crawledAs: "MOBILE",
        ...over,
      },
    },
  },
});

const run = (fetchImpl: typeof fetch, over: { readFile?: (p: string) => Promise<string>; now?: () => number } = {}) =>
  inspectWithGoogle(CFG, "https://example.com/", {
    fetchImpl,
    readFile: over.readFile ?? (async () => keyFile()),
    now: over.now ?? (() => NOW),
  });

/** All text of a result. A secret must not occur in it. */
const allText = (r: GoogleInspection) => JSON.stringify(r);

const decode = (part: string | undefined) => JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8")) as Record<string, unknown>;

beforeEach(() => clearGoogleTokenCache());

describe("inspectWithGoogle", () => {
  it("gets a token with a signed JWT and sends the inspection request", async () => {
    const { fetchImpl, calls } = mockFetch(() => inspection());
    const result = await run(fetchImpl);
    expect(result).toEqual({
      ok: true,
      verdict: "PASS",
      coverageState: "Submitted and indexed",
      robotsTxtState: "ALLOWED",
      indexingState: "INDEXING_ALLOWED",
      pageFetchState: "SUCCESSFUL",
      lastCrawlTime: "2026-10-28T08:12:00Z",
      crawledAs: "MOBILE",
      googleCanonical: "https://example.com/",
      userCanonical: "https://example.com/",
      interpretation: "reached",
      note: "This is the result of the last Google crawl (2026-10-28T08:12:00Z), not a live test.",
    });

    expect(calls).toHaveLength(2);
    const [tokenCall, inspectCall] = calls;
    expect(tokenCall?.url).toBe(GOOGLE_TOKEN_URI);
    expect(tokenCall?.init.method).toBe("POST");
    const form = new URLSearchParams(String(tokenCall?.init.body));
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");

    const jwt = form.get("assertion") ?? "";
    const [h, p, s] = jwt.split(".");
    expect(decode(h)).toEqual({ alg: "RS256", typ: "JWT" });
    const iat = Math.floor(NOW / 1000);
    expect(decode(p)).toEqual({ iss: EMAIL, scope: GOOGLE_SCOPE, aud: GOOGLE_TOKEN_URI, iat, exp: iat + 3600 });
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${h}.${p}`);
    expect(verifier.verify(publicKey, Buffer.from(s ?? "", "base64url"))).toBe(true);

    expect(inspectCall?.init.method).toBe("POST");
    expect(new Headers(inspectCall?.init.headers).get("authorization")).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(JSON.parse(String(inspectCall?.init.body))).toEqual({ inspectionUrl: "https://example.com/", siteUrl: "sc-domain:example.com" });
  });

  it("uses the token_uri of the key file", async () => {
    const { fetchImpl, calls } = mockFetch(() => inspection());
    await run(fetchImpl, { readFile: async () => keyFile({ token_uri: "https://oauth2.example.test/token" }) });
    expect(calls[0]?.url).toBe("https://oauth2.example.test/token");
  });

  it("keeps the access token in memory until 60 seconds before it expires", async () => {
    const { fetchImpl, calls } = mockFetch(() => inspection());
    let now = NOW;
    const opts = { now: () => now };
    await run(fetchImpl, opts);
    now = NOW + 3600_000 - 61_000;
    await run(fetchImpl, opts);
    expect(calls.filter((c) => c.url === GOOGLE_TOKEN_URI)).toHaveLength(1);
    now = NOW + 3600_000 - 59_000;
    await run(fetchImpl, opts);
    expect(calls.filter((c) => c.url === GOOGLE_TOKEN_URI)).toHaveLength(2);
    expect(calls.filter((c) => c.url === GOOGLE_INSPECT_URL)).toHaveLength(3);
  });

  it.each([
    ["SUCCESSFUL", "reached"],
    ["SOFT_404", "reached"],
    ["NOT_FOUND", "reached"],
    ["REDIRECT_ERROR", "reached"],
    ["BLOCKED_ROBOTS_TXT", "blocked-robots"],
    ["ACCESS_DENIED", "blocked-access"],
    ["ACCESS_FORBIDDEN", "blocked-access"],
    ["BLOCKED_4XX", "blocked-access"],
    ["SERVER_ERROR", "server-error"],
    ["INTERNAL_CRAWL_ERROR", "other"],
    ["INVALID_URL", "other"],
  ])("maps pageFetchState %s to %s", async (state, expected) => {
    const { fetchImpl } = mockFetch(() => inspection({ pageFetchState: state }));
    const result = await run(fetchImpl);
    expect(result.ok && result.interpretation).toBe(expected);
  });

  it("gives not-crawled when the page has no fetch state and no crawl time", async () => {
    expect(interpretFetchState(null, null)).toBe("not-crawled");
    expect(interpretFetchState("PAGE_FETCH_STATE_UNSPECIFIED", null)).toBe("not-crawled");
    expect(interpretFetchState("PAGE_FETCH_STATE_UNSPECIFIED", "2026-10-01T00:00:00Z")).toBe("other");
    const { fetchImpl } = mockFetch(() => inspection({ pageFetchState: undefined, lastCrawlTime: undefined }));
    const result = await run(fetchImpl);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.interpretation).toBe("not-crawled");
    expect(result.lastCrawlTime).toBeNull();
    expect(result.note).toContain("not a live test");
  });

  it("gives PERMISSION for HTTP 403 and tells the user to add the service account to the property", async () => {
    const { fetchImpl } = mockFetch(() => ({
      status: 403,
      body: { error: { code: 403, status: "PERMISSION_DENIED", message: `User ${EMAIL} does not have sufficient permission for site` } },
    }));
    const result = await run(fetchImpl);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("PERMISSION");
    expect(result.message).toContain("HTTP 403");
    expect(result.message).toContain("PERMISSION_DENIED");
    expect(result.message).toContain("as a user of the property");
    expect(result.message).not.toContain(EMAIL);
  });

  it("gives QUOTA for HTTP 429", async () => {
    const { fetchImpl } = mockFetch(() => ({ status: 429, body: { error: { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded" } } }));
    const result = await run(fetchImpl);
    expect(result).toMatchObject({ ok: false, error: "QUOTA" });
  });

  it("gives HTTP for other error statuses", async () => {
    const { fetchImpl } = mockFetch(() => ({ status: 500, body: { error: { status: "INTERNAL", message: "boom" } } }));
    const result = await run(fetchImpl);
    expect(result).toMatchObject({ ok: false, error: "HTTP" });
    expect(!result.ok && result.message).toContain("HTTP 500");
  });

  it("gives CREDENTIALS without the path when the key file is missing or not valid", async () => {
    const missing = Object.assign(new Error(`ENOENT: no such file, open '${KEY_FILE}'`), { code: "ENOENT" });
    const inputs: Array<() => Promise<string>> = [
      async () => {
        throw missing;
      },
      async () => `{"private_key": "${PRIVATE_PEM.slice(0, 80)}`,
      async () => JSON.stringify({ client_email: EMAIL }),
      async () => keyFile({ private_key: "-----BEGIN PRIVATE KEY-----\nnot-a-key-at-all-0123456789\n-----END PRIVATE KEY-----\n" }),
    ];
    for (const readFile of inputs) {
      const { fetchImpl, calls } = mockFetch(() => inspection());
      const result = await run(fetchImpl, { readFile });
      expect(result).toMatchObject({ ok: false, error: "CREDENTIALS" });
      expect(allText(result)).not.toContain(KEY_FILE);
      expect(allText(result)).not.toContain("secret-dir");
      expect(allText(result)).not.toContain(PRIVATE_PEM.slice(30, 80));
      expect(calls).toHaveLength(0);
    }
  });

  it("gives CREDENTIALS when the token service refuses the key", async () => {
    const { fetchImpl } = mockFetch(
      () => inspection(),
      () => ({ status: 400, body: { error: "invalid_grant", error_description: "Invalid JWT Signature." } }),
    );
    const result = await run(fetchImpl);
    expect(result).toMatchObject({ ok: false, error: "CREDENTIALS" });
    expect(!result.ok && result.message).toContain("invalid_grant: Invalid JWT Signature.");
  });

  it("removes the key, the access token, the e-mail address and the path when the APIs send them back", async () => {
    const keyLine = PRIVATE_PEM.split("\n")[3] ?? "";
    const echo = `bad ${ACCESS_TOKEN} ${PRIVATE_PEM} ${keyLine} ${EMAIL} ${KEY_FILE}`;
    const tokenEcho = mockFetch(() => inspection(), () => ({ status: 400, body: { error: "invalid_grant", error_description: echo } }));
    const inspectEcho = mockFetch(() => ({ status: 403, body: { error: { status: "PERMISSION_DENIED", message: echo } } }));
    const serverEcho = mockFetch(() => ({ status: 500, body: { error: { status: "INTERNAL", message: echo } } }));
    // The token service has not given the access token yet, so that case does not check it.
    const cases = [
      { mock: tokenEcho, secrets: [PRIVATE_PEM, keyLine, EMAIL, KEY_FILE] },
      { mock: inspectEcho, secrets: [ACCESS_TOKEN, PRIVATE_PEM, keyLine, EMAIL, KEY_FILE] },
      { mock: serverEcho, secrets: [ACCESS_TOKEN, PRIVATE_PEM, keyLine, EMAIL, KEY_FILE] },
    ];
    for (const { mock, secrets } of cases) {
      clearGoogleTokenCache();
      const result = await run(mock.fetchImpl);
      expect(result.ok).toBe(false);
      const text = allText(result);
      for (const secret of secrets) expect(text).not.toContain(secret);
      expect(text).toContain("[redacted]");
    }
  });

  it("gives NETWORK without the error text when fetch fails", async () => {
    const fetchImpl = (async () => {
      throw new Error(`socket closed ${ACCESS_TOKEN}`);
    }) as typeof fetch;
    const result = await run(fetchImpl);
    expect(result).toMatchObject({ ok: false, error: "NETWORK" });
    expect(allText(result)).not.toContain(ACCESS_TOKEN);
  });

  it("passes the signal of the caller to the token request and to the inspection request", async () => {
    const seen: Array<{ url: string; signal: AbortSignal | null | undefined }> = [];
    const controller = new AbortController();
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), signal: init?.signal });
      if (String(input) === GOOGLE_TOKEN_URI) {
        return new Response(JSON.stringify({ access_token: ACCESS_TOKEN, expires_in: 3600 }), { status: 200 });
      }
      controller.abort();
      throw new DOMException("Aborted.", "AbortError");
    }) as typeof fetch;
    const result = await inspectWithGoogle(CFG, "https://example.com/", {
      fetchImpl,
      readFile: async () => keyFile(),
      now: () => NOW,
      signal: controller.signal,
    });
    expect(seen.map((s) => s.url)).toEqual([GOOGLE_TOKEN_URI, GOOGLE_INSPECT_URL]);
    // Each request gets a combined signal. When the caller aborts, the combined signals also abort.
    for (const s of seen) expect(s.signal?.aborted).toBe(true);
    expect(result).toMatchObject({ ok: false, error: "NETWORK" });
    expect(!result.ok && result.message).toContain("cancelled");
  });

  it("does not send a request when the caller aborted the signal before the call", async () => {
    const { fetchImpl, calls } = mockFetch(() => inspection());
    const controller = new AbortController();
    controller.abort();
    const tracked = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new DOMException("Aborted.", "AbortError");
      return fetchImpl(input, init);
    }) as typeof fetch;
    const result = await inspectWithGoogle(CFG, "https://example.com/", {
      fetchImpl: tracked,
      readFile: async () => keyFile(),
      now: () => NOW,
      signal: controller.signal,
    });
    expect(result).toMatchObject({ ok: false, error: "NETWORK" });
    expect(calls).toHaveLength(0);
  });

  it("gets a new token after HTTP 401 from the Search Console API", async () => {
    let first = true;
    const { fetchImpl, calls } = mockFetch(() => {
      if (first) {
        first = false;
        return { status: 401, body: { error: { status: "UNAUTHENTICATED", message: "Request had invalid authentication credentials." } } };
      }
      return inspection();
    });
    expect(await run(fetchImpl)).toMatchObject({ ok: false, error: "CREDENTIALS" });
    expect(await run(fetchImpl)).toMatchObject({ ok: true });
    expect(calls.filter((c) => c.url === GOOGLE_TOKEN_URI)).toHaveLength(2);
  });
});
