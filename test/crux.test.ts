import { describe, expect, it, vi } from "vitest";
import { CRUX_ENV, loadCruxConfig } from "../src/perf/config.js";
import { CRUX_ENDPOINT, cruxForPage, cwvCheck, queryCrux, rate, redact, type CruxResult } from "../src/perf/crux.js";
import { checkWebVitals, renderWebVitalsMarkdown } from "../src/tools/check-web-vitals.js";

const KEY = "AIzaSyTESTKEY-1234567890abcdef";
const CFG = { apiKey: KEY };
const PAGE = "https://example.com/blog/post";

interface Metrics {
  lcp?: number;
  inp?: number;
  cls?: string | number;
  fcp?: number;
  ttfb?: number;
}

function record(m: Metrics, key: Record<string, string> = { url: PAGE }) {
  const metrics: Record<string, unknown> = {};
  const put = (name: string, p75: unknown) => {
    if (p75 !== undefined) metrics[name] = { histogram: [], percentiles: { p75 } };
  };
  put("largest_contentful_paint", m.lcp);
  put("interaction_to_next_paint", m.inp);
  put("cumulative_layout_shift", m.cls);
  put("first_contentful_paint", m.fcp);
  put("experimental_time_to_first_byte", m.ttfb);
  return {
    record: {
      key,
      metrics,
      collectionPeriod: { firstDate: { year: 2026, month: 10, day: 4 }, lastDate: { year: 2026, month: 10, day: 31 } },
    },
  };
}

const json = (status: number, body: unknown) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const NOT_FOUND = { error: { code: 404, message: "chrome ux report data not found", status: "NOT_FOUND" } };

/** A fetch mock that answers with the handler and records the request bodies. */
function mockFetch(handler: (body: Record<string, unknown>) => Response) {
  const bodies: Record<string, unknown>[] = [];
  const urls: string[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input));
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    return handler(body);
  });
  return { fetchImpl: fn as unknown as typeof fetch, bodies, urls };
}

function expectNoKey(value: unknown) {
  expect(JSON.stringify(value)).not.toContain(KEY);
}

describe("loadCruxConfig", () => {
  it("reads only the EO_AUDIT_CRUX_API_KEY variable", () => {
    expect(loadCruxConfig({ [CRUX_ENV]: ` ${KEY} ` })).toEqual({ apiKey: KEY });
    expect(loadCruxConfig({ GOOGLE_API_KEY: KEY })).toBeUndefined();
    expect(loadCruxConfig({ [CRUX_ENV]: "  " })).toBeUndefined();
  });
});

describe("rate", () => {
  it("gives good at the good limit and poor only above the poor limit", () => {
    expect(rate("lcp", 2500)).toBe("good");
    expect(rate("lcp", 2501)).toBe("needs-improvement");
    expect(rate("lcp", 4000)).toBe("needs-improvement");
    expect(rate("lcp", 4001)).toBe("poor");
    expect(rate("inp", 200)).toBe("good");
    expect(rate("inp", 500)).toBe("needs-improvement");
    expect(rate("inp", 501)).toBe("poor");
    expect(rate("cls", 0.1)).toBe("good");
    expect(rate("cls", 0.25)).toBe("needs-improvement");
    expect(rate("cls", 0.26)).toBe("poor");
    expect(rate("fcp", 1800)).toBe("good");
    expect(rate("fcp", 3001)).toBe("poor");
    expect(rate("ttfb", 800)).toBe("good");
    expect(rate("ttfb", 1800)).toBe("needs-improvement");
    expect(rate("ttfb", 1801)).toBe("poor");
  });
});

describe("queryCrux", () => {
  it("sends the URL, the form factor and the metric names, and parses the record", async () => {
    const { fetchImpl, bodies, urls } = mockFetch(() =>
      json(200, record({ lcp: 2100, inp: 180, cls: "0.05", fcp: 1500, ttfb: 600 })),
    );
    const r = await queryCrux(CFG, { url: PAGE }, { formFactor: "DESKTOP", fetchImpl });

    expect(urls[0]).toBe(`${CRUX_ENDPOINT}?key=${KEY}`);
    expect(bodies[0]).toMatchObject({ url: PAGE, formFactor: "DESKTOP" });
    expect(bodies[0]?.metrics).toContain("interaction_to_next_paint");
    expect(r).toEqual({
      ok: true,
      level: "url",
      target: PAGE,
      formFactor: "DESKTOP",
      collectionPeriod: { first: "2026-10-04", last: "2026-10-31" },
      metrics: {
        lcp: { p75: 2100, rating: "good" },
        inp: { p75: 180, rating: "good" },
        cls: { p75: 0.05, rating: "good" },
        fcp: { p75: 1500, rating: "good" },
        ttfb: { p75: 600, rating: "good" },
      },
    });
  });

  it("parses the CLS p75 as a number from a string and rates it", async () => {
    const { fetchImpl } = mockFetch(() => json(200, record({ cls: "0.27" })));
    const r = await queryCrux(CFG, { url: PAGE }, { fetchImpl });
    expect(r.ok && r.metrics.cls).toEqual({ p75: 0.27, rating: "poor" });
    expect(r.ok && r.metrics.lcp).toBeUndefined();
  });

  it("ignores a p75 value that is not a number", async () => {
    const { fetchImpl } = mockFetch(() => json(200, record({ cls: "n/a", lcp: 3000 })));
    const r = await queryCrux(CFG, { url: PAGE }, { fetchImpl });
    expect(r.ok && r.metrics.cls).toBeUndefined();
    expect(r.ok && r.metrics.lcp?.rating).toBe("needs-improvement");
  });

  it("maps HTTP 404 to NO_DATA", async () => {
    const { fetchImpl } = mockFetch(() => json(404, NOT_FOUND));
    const r = await queryCrux(CFG, { url: PAGE }, { fetchImpl });
    expect(r).toMatchObject({ ok: false, reason: "NO_DATA" });
  });

  it("maps an invalid API key (HTTP 400) and HTTP 403 to AUTH", async () => {
    const bad = mockFetch(() =>
      json(400, { error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } }),
    );
    expect(await queryCrux(CFG, { url: PAGE }, { fetchImpl: bad.fetchImpl })).toMatchObject({ ok: false, reason: "AUTH" });

    const denied = mockFetch(() => json(403, { error: { code: 403, message: "Chrome UX Report API has not been used in project 1 before or it is disabled.", status: "PERMISSION_DENIED" } }));
    const r = await queryCrux(CFG, { url: PAGE }, { fetchImpl: denied.fetchImpl });
    expect(r).toMatchObject({ ok: false, reason: "AUTH" });
    expect(!r.ok && r.message).toContain("has not been used");
  });

  it("maps HTTP 429 to QUOTA and HTTP 500 to HTTP", async () => {
    const quota = mockFetch(() => json(429, { error: { code: 429, message: "Quota exceeded", status: "RESOURCE_EXHAUSTED" } }));
    expect(await queryCrux(CFG, { url: PAGE }, { fetchImpl: quota.fetchImpl })).toMatchObject({ ok: false, reason: "QUOTA" });

    const broken = mockFetch(() => json(500, "<html>error</html>"));
    expect(await queryCrux(CFG, { url: PAGE }, { fetchImpl: broken.fetchImpl })).toMatchObject({ ok: false, reason: "HTTP" });
  });

  it("maps a network error to NETWORK", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND chromeuxreport.googleapis.com") });
    }) as unknown as typeof fetch;
    const r = await queryCrux(CFG, { url: PAGE }, { fetchImpl });
    expect(r).toMatchObject({ ok: false, reason: "NETWORK" });
    expect(!r.ok && r.message).toContain("ENOTFOUND");
  });

  it("removes the API key from the message when the error body contains the key", async () => {
    const echo = `Request to ${CRUX_ENDPOINT}?key=${KEY}&alt=json failed. Key ${KEY} is restricted.`;
    for (const status of [400, 403, 429, 500]) {
      const { fetchImpl } = mockFetch(() => json(status, { error: { code: status, message: echo, details: [{ reason: "API_KEY_INVALID" }] } }));
      const r = await queryCrux(CFG, { url: PAGE }, { fetchImpl });
      expect(r.ok).toBe(false);
      expectNoKey(r);
      expect(!r.ok && r.message).toContain("[REDACTED]");
    }
  });

  it("removes the API key from a network error message", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error(`connect failed for ${CRUX_ENDPOINT}?key=${KEY}`);
    }) as unknown as typeof fetch;
    const r = await queryCrux(CFG, { url: PAGE }, { fetchImpl });
    expectNoKey(r);
  });

  it("stops the request when the caller aborts the signal", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    ) as unknown as typeof fetch;
    const pending = queryCrux(CFG, { url: PAGE }, { fetchImpl, signal: controller.signal });
    controller.abort();
    const r = await pending;
    expect(r).toMatchObject({ ok: false, reason: "NETWORK" });
    expect(!r.ok && r.message).toContain("cancelled the CrUX request");
  });

  it("stops the request at the time limit", async () => {
    const fetchImpl = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    ) as unknown as typeof fetch;
    const r = await queryCrux(CFG, { url: PAGE }, { fetchImpl, timeoutMs: 20 });
    expect(r).toMatchObject({ ok: false, reason: "NETWORK" });
    expect(!r.ok && r.message).toContain("did not respond");
  });
});

describe("cruxForPage", () => {
  it("uses the page data when the URL has data", async () => {
    const { fetchImpl, bodies } = mockFetch(() => json(200, record({ lcp: 2000 })));
    const r = await cruxForPage(CFG, PAGE, { fetchImpl });
    expect(bodies).toHaveLength(1);
    expect(r).toMatchObject({ ok: true, level: "url" });
    expect(r.ok && r.note).toBeUndefined();
  });

  it("queries the origin when the URL has no data, and adds a note", async () => {
    const { fetchImpl, bodies } = mockFetch((body) =>
      body.url ? json(404, NOT_FOUND) : json(200, record({ lcp: 3200 }, { origin: "https://example.com" })),
    );
    const r = await cruxForPage(CFG, PAGE, { fetchImpl });
    expect(bodies.map((b) => b.url ?? b.origin)).toEqual([PAGE, "https://example.com"]);
    expect(r).toMatchObject({ ok: true, level: "origin", target: "https://example.com" });
    expect(r.ok && r.note).toContain("whole origin");
  });

  it("gives NO_DATA when the URL and the origin have no data", async () => {
    const { fetchImpl } = mockFetch(() => json(404, NOT_FOUND));
    const r = await cruxForPage(CFG, PAGE, { fetchImpl });
    expect(r).toMatchObject({ ok: false, reason: "NO_DATA" });
  });

  it("does not query the origin after an AUTH error", async () => {
    const { fetchImpl, bodies } = mockFetch(() => json(403, { error: { code: 403, message: "denied" } }));
    const r = await cruxForPage(CFG, PAGE, { fetchImpl });
    expect(bodies).toHaveLength(1);
    expect(r).toMatchObject({ ok: false, reason: "AUTH" });
  });
});

const ok = (m: Metrics, level: "url" | "origin" = "url"): CruxResult => {
  const rated = (k: "lcp" | "inp" | "cls" | "fcp" | "ttfb", v: number | string | undefined) =>
    v === undefined ? undefined : { p75: Number(v), rating: rate(k, Number(v)) };
  return {
    ok: true,
    level,
    target: PAGE,
    formFactor: "PHONE",
    collectionPeriod: { first: "2026-10-04", last: "2026-10-31" },
    metrics: { lcp: rated("lcp", m.lcp), inp: rated("inp", m.inp), cls: rated("cls", m.cls), fcp: rated("fcp", m.fcp), ttfb: rated("ttfb", m.ttfb) },
  };
};

describe("cwvCheck", () => {
  it("gives score 1 when LCP, INP and CLS are good", () => {
    const c = cwvCheck(ok({ lcp: 2500, inp: 200, cls: 0.1, ttfb: 2000 }));
    expect(c).toMatchObject({ id: "perf.cwv", score: 1 });
    expect(c?.fix).toBeUndefined();
    expect(c?.message).toContain("LCP 2.5 s (good)");
    expect(c?.message).toContain("this page on phone, 2026-10-04 to 2026-10-31");
  });

  it("gives score 0.5 when the worst metric needs improvement, with the LCP pointers", () => {
    const c = cwvCheck(ok({ lcp: 3000, inp: 150, cls: 0.05 }));
    expect(c?.score).toBe(0.5);
    expect(c?.fix).toContain("LCP:");
    expect(c?.fix).not.toContain("INP:");
  });

  it("gives score 0 when one metric is poor, and ignores a missing metric", () => {
    const c = cwvCheck(ok({ inp: 600, cls: 0.3 }, "origin"));
    expect(c?.score).toBe(0);
    expect(c?.fix).toContain("INP:");
    expect(c?.fix).toContain("CLS:");
    expect(c?.message).toContain("whole site");
  });

  it("gives null when there is no field data or the query failed", () => {
    expect(cwvCheck({ ok: false, reason: "NO_DATA", message: "none" })).toBeNull();
    expect(cwvCheck({ ok: false, reason: "AUTH", message: "bad key" })).toBeNull();
    expect(cwvCheck(ok({ fcp: 1000 }))).toBeNull();
  });
});

describe("checkWebVitals", () => {
  it("gives the setup steps when the key is absent", async () => {
    const r = await checkWebVitals("example.com", undefined);
    expect(r).toMatchObject({ url: "https://example.com/", configured: false });
    expect(!r.configured && r.setup).toContain(CRUX_ENV);
    expect(renderWebVitalsMarkdown(r)).toContain("Chrome UX Report API");
  });

  it("queries phone and desktop and makes the check from the phone data", async () => {
    const { fetchImpl, bodies } = mockFetch((body) =>
      body.formFactor === "PHONE"
        ? json(200, record({ lcp: 4500, inp: 100, cls: "0.02" }))
        : json(200, record({ lcp: 1200, inp: 50, cls: "0.01" })),
    );
    const r = await checkWebVitals(PAGE, CFG, { fetchImpl });
    expect(bodies.map((b) => b.formFactor).sort()).toEqual(["DESKTOP", "PHONE"]);
    expect(r.configured && r.check?.score).toBe(0);
    expect(r.configured && r.phone.ok && r.phone.formFactor).toBe("PHONE");
    const md = renderWebVitalsMarkdown(r);
    expect(md).toContain("| LCP | 4.5 s (poor) | 1.2 s (good) |");
    expectNoKey(r);
    expect(md).not.toContain(KEY);
  });

  it("uses the desktop data when there is no phone data", async () => {
    const { fetchImpl } = mockFetch((body) =>
      body.formFactor === "PHONE" ? json(404, NOT_FOUND) : json(200, record({ lcp: 1200 })),
    );
    const r = await checkWebVitals(PAGE, CFG, { fetchImpl });
    expect(r.configured && r.phone.ok).toBe(false);
    expect(r.configured && r.check?.message).toContain("desktop");
  });
});

describe("redact", () => {
  it("removes the key and every key query parameter", () => {
    expect(redact(`a ${KEY} b`, KEY)).toBe("a [REDACTED] b");
    expect(redact("https://x.test/?alt=json&key=OTHERKEY&x=1", KEY)).toBe("https://x.test/?alt=json&key=[REDACTED]&x=1");
  });
});
