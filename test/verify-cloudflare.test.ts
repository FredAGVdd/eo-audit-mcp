import { describe, expect, it } from "vitest";
import {
  CloudflareError,
  MAX_CHUNKS,
  cloudflareLogSource,
  planWindow,
  timeChunks,
  type CloudflareLogQuery,
} from "../src/verify/logs/cloudflare.js";
import type { LogRecord } from "../src/verify/types.js";

const TOKEN = "cf-secret-token-0123456789abcdef";
const NOW = new Date("2026-11-01T12:00:00Z");
const DAY = 24 * 3600;

interface Call {
  url: string;
  method: string;
  auth: string | null;
  query: string;
}

type Handler = (call: Call) => { status?: number; body: unknown };

/** A fetch mock that records each call and gives the response of the handler. */
function mockFetch(handler: Handler): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : "";
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      auth: headers.get("authorization"),
      query: body ? String((JSON.parse(body) as { query: string }).query) : "",
    };
    calls.push(call);
    const res = handler(call);
    return new Response(JSON.stringify(res.body), { status: res.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const settings = (over: Record<string, unknown> = {}) => ({
  data: {
    viewer: {
      zones: [
        { settings: { httpRequestsAdaptiveGroups: { enabled: true, maxDuration: DAY, notOlderThan: 8 * DAY, maxPageSize: 10000, ...over } } },
      ],
    },
  },
});

const group = (over: Record<string, unknown> = {}) => ({
  count: 7,
  dimensions: {
    clientIP: "66.249.66.1",
    userAgent: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    edgeResponseStatus: 200,
    clientRequestPath: "/blog",
    clientRequestHTTPHost: "Example.com",
    datetimeHour: "2026-10-30T10:00:00Z",
    ...over,
  },
});

const groups = (list: unknown[]) => ({ data: { viewer: { zones: [{ httpRequestsAdaptiveGroups: list }] } } });

const isSettings = (c: Call) => c.query.includes("settings");

async function collect(source: ReturnType<typeof cloudflareLogSource>, q: CloudflareLogQuery): Promise<LogRecord[]> {
  const out: LogRecord[] = [];
  for await (const r of source.records(q)) out.push(r);
  return out;
}

const query = (over: Partial<CloudflareLogQuery> = {}): CloudflareLogQuery => ({
  host: "example.com",
  since: new Date(NOW.getTime() - 2 * DAY * 1000),
  ...over,
});

describe("cloudflareLogSource", () => {
  it("has a label and a kind without IDs or tokens", () => {
    const source = cloudflareLogSource({ apiToken: TOKEN, zoneId: "zone123" });
    expect(source.kind).toBe("cloudflare");
    expect(source.label).toBe("Cloudflare zone");
  });

  it("maps the groups to records with a count and sends the token in the Authorization header", async () => {
    const { fetchImpl, calls } = mockFetch((c) => (isSettings(c) ? { body: settings() } : { body: groups([group()]) }));
    const source = cloudflareLogSource({ apiToken: TOKEN, zoneId: "zone123" }, { fetchImpl, now: () => NOW });
    const records = await collect(source, query());
    expect(records).toHaveLength(2); // two chunks of one day, one group in each
    expect(records[0]).toEqual({
      time: new Date("2026-10-30T10:00:00Z"),
      ip: "66.249.66.1",
      host: "example.com",
      path: "/blog",
      status: 200,
      userAgent: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      count: 7,
    });
    for (const c of calls) {
      expect(c.url).toBe("https://api.cloudflare.com/client/v4/graphql");
      expect(c.method).toBe("POST");
      expect(c.auth).toBe(`Bearer ${TOKEN}`);
    }
    const data = calls.find((c) => !isSettings(c));
    expect(data?.query).toContain('requestSource: "eyeball"');
    expect(data?.query).toContain('clientRequestHTTPHost: "example.com"');
    expect(data?.query).toContain('OR: [{ userAgent_like: "%GPTBot%" }');
    expect(data?.query).toContain('{ userAgent_like: "%meta-externalagent%" }');
    expect(data?.query).toContain("limit: 10000");
    expect(data?.query).toContain("clientIP userAgent edgeResponseStatus");
    expect(source.stats()).toMatchObject({ queries: 3, ipAvailable: true, perTokenQueries: false });
  });

  it("uses the tokens of the query in place of the default tokens", async () => {
    const { fetchImpl, calls } = mockFetch((c) => (isSettings(c) ? { body: settings() } : { body: groups([]) }));
    const source = cloudflareLogSource({ apiToken: TOKEN, zoneId: "z" }, { fetchImpl, now: () => NOW });
    await collect(source, query({ tokens: ["OnlyBot"] }));
    const data = calls.find((c) => !isSettings(c));
    expect(data?.query).toContain('OR: [{ userAgent_like: "%OnlyBot%" }]');
    expect(data?.query).not.toContain("GPTBot");
  });

  it("finds the zone from the host name and tries the parent domains", async () => {
    const { fetchImpl, calls } = mockFetch((c) => {
      if (c.url.includes("/zones?name=a.b.example.com")) return { body: { success: true, result: [] } };
      if (c.url.includes("/zones?name=b.example.com")) return { body: { success: true, result: [] } };
      if (c.url.includes("/zones?name=example.com")) return { body: { success: true, result: [{ id: "found-zone" }] } };
      if (isSettings(c)) return { body: settings() };
      return { body: groups([]) };
    });
    const source = cloudflareLogSource({ apiToken: TOKEN }, { fetchImpl, now: () => NOW });
    await collect(source, query({ host: "a.b.example.com" }));
    const lookups = calls.filter((c) => c.url.includes("/zones?"));
    expect(lookups.map((c) => c.method)).toEqual(["GET", "GET", "GET"]);
    expect(lookups.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
    const settingsCall = calls.find(isSettings);
    expect(settingsCall).toBeDefined();
  });

  it("stops the zone lookup after four host names and throws ZONE_NOT_FOUND", async () => {
    const { fetchImpl, calls } = mockFetch(() => ({ body: { success: true, result: [] } }));
    const source = cloudflareLogSource({ apiToken: TOKEN }, { fetchImpl, now: () => NOW });
    const err = await collect(source, query({ host: "a.b.c.d.e.example.com" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CloudflareError);
    expect((err as CloudflareError).code).toBe("ZONE_NOT_FOUND");
    expect(calls).toHaveLength(4);
  });

  it("clamps the window to notOlderThan and makes chunks of maxDuration", async () => {
    const { fetchImpl, calls } = mockFetch((c) =>
      isSettings(c) ? { body: settings({ maxDuration: 6 * 3600, notOlderThan: DAY }) } : { body: groups([]) },
    );
    const source = cloudflareLogSource({ apiToken: TOKEN, zoneId: "z" }, { fetchImpl, now: () => NOW });
    await collect(source, query({ since: new Date("2026-01-01T00:00:00Z") }));
    const data = calls.filter((c) => !isSettings(c));
    expect(data).toHaveLength(4);
    const start = source.stats().windowStart;
    expect(start).not.toBeNull();
    expect(NOW.getTime() - (start as Date).getTime()).toBeLessThanOrEqual(DAY * 1000);
    expect(data[3]?.query).toContain(`datetime_lt: "${NOW.toISOString()}"`);
  });

  it("sets truncated and windowLimited when the window needs more than 40 chunks", async () => {
    const { fetchImpl, calls } = mockFetch((c) =>
      isSettings(c) ? { body: settings({ maxDuration: 3600, notOlderThan: 31 * DAY }) } : { body: groups([]) },
    );
    const source = cloudflareLogSource({ apiToken: TOKEN, zoneId: "z" }, { fetchImpl, now: () => NOW });
    await collect(source, query({ since: new Date(NOW.getTime() - 3 * DAY * 1000) }));
    expect(calls.filter((c) => !isSettings(c))).toHaveLength(MAX_CHUNKS);
    const stats = source.stats();
    expect(stats.truncated).toBe(true);
    expect(stats.windowLimited).toBe(true);
    expect(stats.windowStart).toEqual(new Date(NOW.getTime() - MAX_CHUNKS * 3600 * 1000));
    const first = calls.find((c) => !isSettings(c));
    expect(first?.query).toContain(`datetime_geq: "${stats.windowStart?.toISOString()}"`);
  });

  it("does not set truncated or windowLimited when the full window fits", async () => {
    const { fetchImpl } = mockFetch((c) => (isSettings(c) ? { body: settings() } : { body: groups([]) }));
    const since = new Date(NOW.getTime() - 2 * DAY * 1000);
    const source = cloudflareLogSource({ apiToken: TOKEN, zoneId: "z" }, { fetchImpl, now: () => NOW });
    await collect(source, query({ since }));
    expect(source.stats()).toMatchObject({ truncated: false, windowLimited: false, windowStart: since });
  });

  it("sets windowLimited but not truncated when only the plan limit cuts the window", () => {
    const plan = planWindow(new Date(NOW.getTime() - 10 * DAY * 1000), NOW, { maxDuration: DAY, notOlderThan: 2 * DAY });
    expect(plan.limited).toBe(true);
    expect(plan.chunksDropped).toBe(false);
    expect(plan.chunks).toHaveLength(2);
  });

  it("caps the window at 31 days and at 40 chunks", () => {
    const year = new Date(NOW.getTime() - 365 * DAY * 1000);
    const daily = timeChunks(year, NOW, { maxDuration: DAY, notOlderThan: 365 * DAY });
    expect(daily).toHaveLength(31);
    expect(NOW.getTime() - (daily[0]?.from.getTime() ?? 0)).toBeLessThanOrEqual(31 * DAY * 1000);
    const hourly = timeChunks(year, NOW, { maxDuration: 3600, notOlderThan: 31 * DAY });
    expect(hourly).toHaveLength(MAX_CHUNKS);
    expect(hourly.at(-1)?.to).toEqual(NOW);
    for (let i = 1; i < hourly.length; i++) expect(hourly[i]?.from).toEqual(hourly[i - 1]?.to);
  });

  it("sends one query for each token when Cloudflare rejects the OR filter, and counts each group one time", async () => {
    const both = group({ userAgent: "GPTBot ClaudeBot" });
    const { fetchImpl, calls } = mockFetch((c) => {
      if (isSettings(c)) return { body: settings({ notOlderThan: DAY }) };
      if (c.query.includes("OR:")) return { body: { data: null, errors: [{ message: "unknown field OR in filter" }] } };
      return { body: groups([both]) };
    });
    const source = cloudflareLogSource({ apiToken: TOKEN, zoneId: "z" }, { fetchImpl, now: () => NOW });
    const records = await collect(source, query({ tokens: ["GPTBot", "ClaudeBot"] }));
    expect(records).toHaveLength(1);
    expect(source.stats().perTokenQueries).toBe(true);
    const perToken = calls.filter((c) => !isSettings(c) && !c.query.includes("OR:"));
    expect(perToken).toHaveLength(2);
    expect(perToken[0]?.query).toContain('userAgent_like: "%GPTBot%"');
  });

  it("queries again without clientIP when the plan does not give it", async () => {
    const { fetchImpl, calls } = mockFetch((c) => {
      if (isSettings(c)) return { body: settings({ notOlderThan: DAY }) };
      if (c.query.includes("clientIP")) {
        return { body: { data: null, errors: [{ message: "cannot request clientIP: not available for this zone plan" }] } };
      }
      const g = group();
      delete (g.dimensions as Record<string, unknown>).clientIP;
      return { body: groups([g]) };
    });
    const source = cloudflareLogSource({ apiToken: TOKEN, zoneId: "z" }, { fetchImpl, now: () => NOW });
    const records = await collect(source, query());
    expect(records).toHaveLength(1);
    expect(records[0]?.ip).toBe("");
    expect(source.stats().ipAvailable).toBe(false);
    expect(source.stats().perTokenQueries).toBe(false);
    expect(calls.filter((c) => c.query.includes("clientIP"))).toHaveLength(1);
  });

  it("throws NOT_AVAILABLE when the dataset is not enabled", async () => {
    const { fetchImpl } = mockFetch(() => ({ body: settings({ enabled: false }) }));
    const source = cloudflareLogSource({ apiToken: TOKEN, zoneId: "z" }, { fetchImpl, now: () => NOW });
    await expect(collect(source, query())).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
  });

  it("removes the token from errors when the API sends it back", async () => {
    const echo = `Invalid token ${TOKEN}`;
    const cases: Handler[] = [
      () => ({ status: 403, body: { success: false, errors: [{ code: 10000, message: echo }] } }),
      () => ({ status: 500, body: { errors: [{ code: 1, message: echo }] } }),
      (c) => (isSettings(c) ? { body: { data: null, errors: [{ message: echo }] } } : { body: {} }),
      (c) => (isSettings(c) ? { body: settings() } : { body: { data: null, errors: [{ message: echo }] } }),
    ];
    for (const handler of cases) {
      const { fetchImpl } = mockFetch(handler);
      const source = cloudflareLogSource({ apiToken: TOKEN, zoneId: "z" }, { fetchImpl, now: () => NOW });
      const err = await collect(source, query()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CloudflareError);
      const text = `${String(err)} ${(err as Error).message} ${(err as Error).stack ?? ""} ${JSON.stringify(err)}`;
      expect(text).not.toContain(TOKEN);
      expect(text).toContain("[redacted]");
      expect(JSON.stringify(source.stats())).not.toContain(TOKEN);
    }
  });

  it("gives AUTH with the HTTP status for HTTP 401", async () => {
    const { fetchImpl } = mockFetch(() => ({ status: 401, body: { errors: [{ code: 9109, message: "Invalid access token" }] } }));
    const source = cloudflareLogSource({ apiToken: TOKEN, zoneId: "z" }, { fetchImpl, now: () => NOW });
    const err = (await collect(source, query()).catch((e: unknown) => e)) as CloudflareError;
    expect(err.code).toBe("AUTH");
    expect(err.status).toBe(401);
    expect(err.message).toContain("9109 Invalid access token");
  });

  it("removes the token from a network error", async () => {
    const fetchImpl = (async () => {
      const e = new Error(`connect failed with header Bearer ${TOKEN}`);
      e.name = `TypeError ${TOKEN}`;
      throw e;
    }) as typeof fetch;
    const source = cloudflareLogSource({ apiToken: TOKEN, zoneId: "z" }, { fetchImpl, now: () => NOW });
    const err = (await collect(source, query()).catch((e: unknown) => e)) as CloudflareError;
    expect(err.code).toBe("NETWORK");
    expect(err.message).not.toContain(TOKEN);
  });

  it("stops with ABORTED when the caller aborts the signal of the query", async () => {
    const { fetchImpl, calls } = mockFetch(() => ({ body: settings() }));
    const source = cloudflareLogSource({ apiToken: TOKEN, zoneId: "z" }, { fetchImpl, now: () => NOW });
    const controller = new AbortController();
    controller.abort();
    await expect(collect(source, query({ signal: controller.signal }))).rejects.toMatchObject({ code: "ABORTED" });
    expect(calls).toHaveLength(0);
  });
});
