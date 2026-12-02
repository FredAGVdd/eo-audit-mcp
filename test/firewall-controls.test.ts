import { describe, expect, it } from "vitest";
import { AuditError, BROWSER_USER_AGENT } from "../src/http.js";
import { detectEdge } from "../src/crawlers/edge.js";
import {
  CONTROL_USER_AGENTS,
  PROBE_USER_AGENTS,
  UNKNOWN_BOT_USER_AGENT,
  analyzeBotProbe,
  applyControls,
  assessBot,
  buildBotProbe,
  probeBotAccess,
} from "../src/crawlers/firewall.js";
import { controlsSkippedReason, loadVerifyConfig } from "../src/verify/config.js";
import { html, res, stubFetch } from "./helpers.js";

const URL_ = "https://example.com/";
const page = res(html("<main><p>Hello</p></main>"), { url: URL_ });
const blocked = res("Forbidden", { url: URL_, status: 403, contentType: "text/plain" });
const ok = { outcome: "ok" as const, status: 200, userAgent: "" };
const no = { outcome: "blocked" as const, status: 403, userAgent: "" };

const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });

describe("edge detection", () => {
  it("finds the service from the response headers", () => {
    expect(detectEdge(headers({ "cf-ray": "8a1-AMS" }))).toBe("cloudflare");
    expect(detectEdge(headers({ "x-vercel-id": "cdg1::abc" }))).toBe("vercel");
    expect(detectEdge(headers({ "x-amz-cf-id": "abc" }))).toBe("cloudfront");
    expect(detectEdge(headers({ "x-served-by": "cache-ams21-AMS" }))).toBe("fastly");
    expect(detectEdge(headers({ server: "AkamaiGHost" }))).toBe("akamai");
    expect(detectEdge(headers({}))).toBeNull();
  });

  it("gives priority to a bot protection service over the CDN", () => {
    expect(detectEdge(headers({ "cf-ray": "x", "x-datadome": "protected" }))).toBe("datadome");
  });
});

describe("assessment of one crawler with the control requests", () => {
  it("calls a block of every bot name a likely false alarm", () => {
    expect(assessBot({ outcome: "blocked" }, { browser: ok, unknownBot: no }, "cloudflare").assessment).toBe("likely-false-alarm");
  });

  it("calls a block of only the crawler name likely when no bot protection service is known", () => {
    expect(assessBot({ outcome: "blocked" }, { browser: ok, unknownBot: ok }, null).assessment).toBe("likely-blocked");
  });

  it("calls a block of only the crawler name possible behind a service that verifies bots", () => {
    const a = assessBot({ outcome: "blocked" }, { browser: ok, unknownBot: ok }, "cloudfront");
    expect(a.assessment).toBe("possibly-blocked");
    expect(a.assessmentReason).toContain("Amazon CloudFront");
  });

  it("gives no conclusion when the browser control request is also blocked", () => {
    expect(assessBot({ outcome: "blocked" }, { browser: no, unknownBot: no }, null).assessment).toBe("inconclusive");
  });

  it("calls a crawler that gets the page likely ok", () => {
    expect(assessBot({ outcome: "ok" }, { browser: ok, unknownBot: ok }, null).assessment).toBe("likely-ok");
  });
});

describe("applyControls", () => {
  it("uses the browser response as the baseline when the site blocks the user agent of the tool", () => {
    const bots = PROBE_USER_AGENTS.map(() => blocked);
    const probe = buildBotProbe(URL_, blocked, bots);
    expect(probe.bots.every((b) => b.outcome === "unknown")).toBe(true);

    const withC = applyControls(probe, blocked, bots, page, blocked);
    expect(withC.baselineFrom).toBe("browser");
    expect(withC.controls?.browser.outcome).toBe("ok");
    expect(withC.controls?.unknownBot.outcome).toBe("blocked");
    expect(withC.bots.map((b) => b.assessment)).toEqual(["likely-false-alarm", "likely-false-alarm", "likely-false-alarm"]);
  });

  it("keeps the normal baseline when it is a usable page", () => {
    const bots = [blocked, page, page];
    const withC = applyControls(buildBotProbe(URL_, page, bots), page, bots, page, page);
    expect(withC.baselineFrom).toBeUndefined();
    expect(withC.bots.map((b) => b.assessment)).toEqual(["likely-blocked", "likely-ok", "likely-ok"]);
  });

  it("gives no conclusion when the browser control request fails", () => {
    const bots = [blocked, blocked, blocked];
    const withC = applyControls(buildBotProbe(URL_, page, bots), page, bots, new AuditError("TIMEOUT", "t"), page);
    expect(withC.bots.every((b) => b.assessment === "inconclusive")).toBe(true);
  });

  it("adds the assessment to the text of the firewall check", () => {
    const bots = [blocked, page, page];
    const check = analyzeBotProbe(applyControls(buildBotProbe(URL_, page, bots), page, bots, page, page));
    expect(check.message).toContain("OAI-SearchBot: likely-blocked");
  });

  it("reports the refused tool status in baseline and baselineFrom when the baseline retried as a browser", () => {
    const bots = [blocked, page, page];
    const retried = { ...page, fetchedAs: "browser" as const, retriedFrom: 403 };
    const probe = buildBotProbe(URL_, retried, bots);
    expect(probe.baseline).toEqual({ status: 403 });
    expect(probe.baselineFrom).toBe("browser");
    expect(probe.bots.map((b) => b.outcome)).toEqual(["blocked", "ok", "ok"]);
  });
});

describe("probeBotAccess with control requests", () => {
  it("sends the control requests only when the caller asks for them", async () => {
    const agents: string[] = [];
    stubFetch((_url, init) => {
      agents.push(String((init?.headers as Record<string, string>)["user-agent"]));
      return new Response("<html><body>ok</body></html>", { headers: { "content-type": "text/html" } });
    });
    await probeBotAccess(URL_);
    expect(agents).not.toContain(UNKNOWN_BOT_USER_AGENT);

    agents.length = 0;
    const p = await probeBotAccess(URL_, {}, { controls: true });
    expect(agents).toContain(UNKNOWN_BOT_USER_AGENT);
    expect(agents).toContain(BROWSER_USER_AGENT);
    expect(p.controls?.unknownBot.userAgent).toBe(CONTROL_USER_AGENTS.unknownBot);
  });

  it("does not send the control requests when a verified source is configured, and tells why", async () => {
    const agents: string[] = [];
    stubFetch((_url, init) => {
      agents.push(String((init?.headers as Record<string, string>)["user-agent"]));
      return new Response("<html><body>ok</body></html>", { headers: { "content-type": "text/html" } });
    });
    const reason = controlsSkippedReason(loadVerifyConfig({ EO_AUDIT_LOG_FILES: "/var/log/nginx" }));
    const p = await probeBotAccess(URL_, {}, { controls: true, skipControlsReason: reason });
    expect(agents).not.toContain(UNKNOWN_BOT_USER_AGENT);
    expect(p.controls).toBeUndefined();
    expect(p.controlsSkipped).toContain("log files");
    expect(analyzeBotProbe(p).message).toContain("verify_crawler_access");
  });
});
