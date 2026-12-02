import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditError, BROWSER_USER_AGENT } from "../src/http.js";
import { REFUSED_NOTE, REFUSED_SCORE, analyzeAiCrawlers, fetchRobotsTxt, retriedNote, robotsState } from "../src/tools/check-ai-crawlers.js";
import { res, stubFetch } from "./helpers.js";

const PAGE = "https://example.com/blog/post?x=1";
const robots = (body: string, status = 200) => res(body, { url: "https://example.com/robots.txt", status, contentType: "text/plain" });

describe("robots.txt status", () => {
  it.each([404, 410])("treats HTTP %i as no robots.txt: crawlers can fetch all paths", (status) => {
    const r = analyzeAiCrawlers(PAGE, robots("gone", status));
    expect(r.robotsTxt).toBe("none");
    expect(r.robotsStatus).toBe(status);
    expect(r.checks.find((c) => c.id === "crawlers.answer")?.score).toBe(1);
  });

  it("treats an HTML page with HTTP 200 at /robots.txt as no robots.txt (a soft 404)", () => {
    const html = res("<!doctype html><html><head><title>App</title></head><body><p>Hello</p></body></html>", {
      url: "https://example.com/robots.txt",
    });
    const r = analyzeAiCrawlers(PAGE, html);
    expect(r.robotsTxt).toBe("none");
    expect(r.checks.find((c) => c.id === "crawlers.answer")?.score).toBe(1);
    const sitemap = r.checks.find((c) => c.id === "crawlers.sitemap");
    expect(sitemap?.message).toContain("soft 404");
    expect(sitemap?.fix).toContain("plain-text /robots.txt");
  });

  it.each([401, 403, 418])("treats HTTP %i as refused: the access is unknown, with partial credit", (status) => {
    const r = analyzeAiCrawlers(PAGE, robots("User-agent: *\nDisallow: /", status));
    expect(r.robotsTxt).toBe("refused");
    expect(r.robotsStatus).toBe(status);
    expect(r.checks.map((c) => [c.id, c.score])).toEqual([
      ["crawlers.search", REFUSED_SCORE],
      ["crawlers.answer", REFUSED_SCORE],
    ]);
    expect(r.checks[0]?.message).toContain(
      `The server refused robots.txt to this tool (HTTP ${status}). The rules for real crawlers are unknown.`,
    );
    expect(r.note).toContain(REFUSED_NOTE);
    // The body of a refusal is not the robots.txt of real crawlers. The tool does not parse it.
    expect(r.blocked.answer).toEqual([]);
  });

  it("treats HTTP 429 as unreachable, the same as 5xx", () => {
    expect(robotsState(robots("slow down", 429))).toBe("unreachable");
    expect(robotsState(robots("err", 500))).toBe("unreachable");
    expect(analyzeAiCrawlers(PAGE, robots("slow down", 429)).checks.map((c) => c.id)).toContain("crawlers.robots_reachable");
  });

  it("gives a null status after a network error", () => {
    expect(analyzeAiCrawlers(PAGE, new AuditError("TIMEOUT", "slow")).robotsStatus).toBeNull();
  });

  it("uses the file from the second request and tells the user", () => {
    const r = analyzeAiCrawlers(PAGE, { ...robots("User-agent: GPTBot\nDisallow: /"), retriedFrom: 418 });
    expect(r.robotsTxt).toBe("found");
    expect(r.robotsStatus).toBe(418);
    expect(r.robotsFetchedAs).toBe("browser");
    expect(r.blocked.training).toEqual(["GPTBot"]);
    expect(r.note).toContain(retriedNote(418));
  });

  it("does not add robotsFetchedAs after one request", () => {
    expect(analyzeAiCrawlers(PAGE, robots("User-agent: *\nAllow: /"))).not.toHaveProperty("robotsFetchedAs");
  });
});

describe("fetchRobotsTxt", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const agentOf = (init?: RequestInit) => (init?.headers as Record<string, string>)["user-agent"] ?? "";

  it("sends a second request with a browser user agent after HTTP 418, and uses a plain-text 200 response", async () => {
    const fn = stubFetch((_url, init) =>
      agentOf(init) === BROWSER_USER_AGENT
        ? new Response("User-agent: *\nAllow: /", { headers: { "content-type": "text/plain" } })
        : new Response("User-agent: *\nDisallow: /", { status: 418, headers: { "content-type": "text/plain" } }),
    );
    const r = await fetchRobotsTxt("https://example.com");
    expect(fn).toHaveBeenCalledTimes(2);
    expect(r).toMatchObject({ status: 200, retriedFrom: 418 });
  });

  it("keeps the first response when the second request gets an HTML page", async () => {
    stubFetch((_url, init) =>
      agentOf(init) === BROWSER_USER_AGENT
        ? new Response("<!doctype html><title>Challenge</title>", { headers: { "content-type": "text/html" } })
        : new Response("no", { status: 403, headers: { "content-type": "text/plain" } }),
    );
    const r = await fetchRobotsTxt("https://example.com");
    expect(r).toMatchObject({ status: 403 });
    expect(r).not.toHaveProperty("retriedFrom");
  });

  it("keeps the first response when the second request is also refused", async () => {
    stubFetch(() => new Response("no", { status: 418, headers: { "content-type": "text/plain" } }));
    const r = await fetchRobotsTxt("https://example.com");
    expect(r).toMatchObject({ status: 418 });
    expect(analyzeAiCrawlers(PAGE, r).robotsTxt).toBe("refused");
  });

  it.each([200, 404, 429, 503])("sends one request only for HTTP %i", async (status) => {
    const fn = stubFetch(() => new Response("User-agent: *\nAllow: /", { status, headers: { "content-type": "text/plain" } }));
    await fetchRobotsTxt("https://example.com");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("gives an AuditError for a network error", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed");
    });
    expect(await fetchRobotsTxt("https://example.com")).toBeInstanceOf(AuditError);
  });
});
