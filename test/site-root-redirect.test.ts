/**
 * The root redirect check of the site audit: the redirect chain of `/`, the verdict and the report.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { followRoot, rootVerdict, type RootChain } from "../src/site/root-redirect.js";
import { geoScoreSite, renderSiteMarkdown } from "../src/tools/geo-score-site.js";
import { html, stubFetch } from "./helpers.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const S = "https://example.com";
const redirect = (status: number, location: string) => new Response(null, { status, headers: { location } });
const ok = () => new Response("<p>ok</p>", { headers: { "content-type": "text/html" } });

/** Stub the hops of a chain by full URL. Other URLs give 200. */
function hops(routes: Record<string, () => Response>) {
  return stubFetch((u, init) => {
    expect(init?.redirect).toBe("manual");
    return (routes[u.href] ?? ok)();
  });
}

const chain = (over: Partial<RootChain>): RootChain => ({ chain: [{ url: `${S}/`, status: 200 }], finalUrl: `${S}/`, reached: true, loop: false, tooLong: false, https: "ok", ...over });

describe("followRoot", () => {
  it("follows each redirect of the root and records the status codes", async () => {
    hops({ [`${S}/`]: () => redirect(301, "/en"), [`${S}/en`]: () => redirect(302, `${S}/en/`), "http://example.com/": () => redirect(301, `${S}/`) });
    const c = await followRoot(S);
    expect(c?.chain).toEqual([
      { url: `${S}/`, status: 301 },
      { url: `${S}/en`, status: 302 },
      { url: `${S}/en/`, status: 200 },
    ]);
    expect(c).toMatchObject({ finalUrl: `${S}/en/`, loop: false, tooLong: false, https: "ok" });
  });

  it("finds a redirect loop", async () => {
    hops({ [`${S}/`]: () => redirect(302, "/a"), [`${S}/a`]: () => redirect(302, "/") });
    expect((await followRoot(S))?.loop).toBe(true);
  });

  it("finds an http root that does not redirect to https", async () => {
    hops({});
    expect((await followRoot(S))?.https).toBe("missing");
  });

  it("marks the chain as incomplete when the request of the redirect target fails", async () => {
    stubFetch((u) => {
      if (u.href === `${S}/`) return redirect(301, "https://blocked.example.net/en/");
      if (u.hostname === "blocked.example.net") throw new TypeError("fetch failed");
      return ok();
    });
    const c = await followRoot(S);
    expect(c).toMatchObject({ finalUrl: "https://blocked.example.net/en/", reached: false });
    expect(c?.incomplete).toContain("request failed");
    const v = rootVerdict(c as RootChain, null);
    expect(v.verdict).toBe("warn");
    expect(v.note).toContain("The redirect target did not answer (the request failed");
    expect(v.note).not.toContain("no problem");
  });

  it("marks the chain as incomplete when the redirect target gives a 5xx status", async () => {
    hops({ [`${S}/`]: () => redirect(302, "/en/"), [`${S}/en/`]: () => new Response("down", { status: 503 }) });
    const c = await followRoot(S);
    expect(c).toMatchObject({ finalUrl: `${S}/en/`, reached: false, incomplete: "the server answered with status 503" });
    expect(rootVerdict(c as RootChain, null)).toMatchObject({ verdict: "warn", reached: false });
  });

  it("marks the chain as incomplete when a redirect has no Location header", async () => {
    hops({ [`${S}/`]: () => new Response(null, { status: 301 }) });
    const c = await followRoot(S);
    expect(c).toMatchObject({ finalUrl: `${S}/`, reached: false, incomplete: "the redirect (301) has no Location header" });
    expect(rootVerdict(c as RootChain, null).note).toContain("The redirect target did not answer");
  });

  it("marks the final URL as reached for a correct chain", async () => {
    hops({ [`${S}/`]: () => redirect(301, "/en/"), "http://example.com/": () => redirect(301, `${S}/`) });
    const c = await followRoot(S);
    expect(c).toMatchObject({ finalUrl: `${S}/en/`, reached: true });
    expect(c?.incomplete).toBeUndefined();
    expect(rootVerdict(c as RootChain, null)).toMatchObject({ verdict: "ok", note: `The root redirects to ${S}/en/ with no problem.` });
  });

  it("gives null when the request of the root fails", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed");
    });
    expect(await followRoot(S)).toBeNull();
  });

  it("does not send a request to a private address when the network policy blocks private networks", async () => {
    const fetchFn = hops({});
    expect(await followRoot("http://127.0.0.1:8080", { blockPrivateNetworks: true })).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("rootVerdict", () => {
  const toEn = chain({
    chain: [
      { url: `${S}/`, status: 302 },
      { url: `${S}/en/`, status: 200 },
    ],
    finalUrl: `${S}/en/`,
  });

  it("gives a warning for a temporary redirect to a language folder without x-default, and explains the two setups", () => {
    const v = rootVerdict(toEn, false);
    expect(v.verdict).toBe("warn");
    expect(v.note).toContain("The target page has no x-default hreflang link.");
    expect(v.note).toContain("permanent redirect (301 or 308)");
  });

  it("accepts a temporary redirect to a language folder when the target page has x-default", () => {
    expect(rootVerdict(toEn, true).verdict).toBe("ok");
  });

  it("accepts a permanent redirect to a language folder", () => {
    expect(rootVerdict(chain({ chain: [{ url: `${S}/`, status: 301 }, { url: `${S}/en/`, status: 200 }], finalUrl: `${S}/en/` }), null).verdict).toBe("ok");
  });

  it("gives a warning for a chain of more than two redirects, a loop and a missing https redirect", () => {
    const long = chain({ chain: [301, 301, 301, 200].map((status, i) => ({ url: `${S}/${i}`, status })), finalUrl: `${S}/3` });
    expect(rootVerdict(long, null)).toMatchObject({ verdict: "warn" });
    expect(rootVerdict(long, null).note).toContain("chain of 3 redirects");
    expect(rootVerdict(chain({ loop: true }), null).note).toContain("loop");
    expect(rootVerdict(chain({ https: "missing" }), null).note).toContain("does not redirect to https");
    expect(rootVerdict(chain({}), null)).toMatchObject({ verdict: "ok", note: "The root does not redirect." });
  });
});

describe("geo_score_site: root redirect", () => {
  it("reports the root redirect and adds a note when the verdict is a warning", async () => {
    stubFetch((u, init) => {
      const text = (body: string, type: string, status = 200) => new Response(body, { status, headers: { "content-type": type } });
      if (init?.redirect === "manual") {
        if (u.href === `${S}/`) return redirect(302, "/en/");
        if (u.href === "http://example.com/") return redirect(301, `${S}/`);
      }
      if (u.pathname === "/robots.txt") return text("User-agent: *\nAllow: /\n", "text/plain");
      if (u.pathname === "/en/") return text(html("<h1>EN</h1><p>Text.</p>", "<title>English</title>"), "text/html");
      return text("Not found", "text/plain", 404);
    });
    const r = await geoScoreSite(`${S}/en/`, {}, { maxPages: 1 });
    expect(r.rootRedirect).toMatchObject({ finalUrl: `${S}/en/`, verdict: "warn", https: "ok" });
    expect(r.rootRedirect?.note).toContain("The target page has no x-default hreflang link.");
    expect(r.site.notes.some((n) => n.startsWith("Root redirect:"))).toBe(true);
    const md = renderSiteMarkdown(r);
    expect(md).toContain("## Root redirect");
    expect(md).toContain(`${S}/ (302) → ${S}/en/ (200)`);
  });
});
