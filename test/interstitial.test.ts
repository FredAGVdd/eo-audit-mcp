import { describe, expect, it } from "vitest";
import { INTERSTITIAL_MAX_WORDS, detectInterstitial } from "../src/page/interstitial.js";
import { analyzePage } from "../src/tools/check-page.js";
import { growthRatio, html, LINEAR, res } from "./helpers.js";

const URL_A = "https://example.com/page";
const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
const page = (body: string, title: string) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

describe("detectInterstitial: bot challenges", () => {
  it.each([
    ["Just a moment...", "Cloudflare"],
    ["Just a moment…", "Cloudflare"],
    ["Attention Required! | Cloudflare", "Cloudflare"],
    ["Checking your browser before you access the site", "bot protection"],
    ["DDoS-Guard", "DDoS-Guard"],
  ])("finds the challenge title %s", (title, system) => {
    const found = detectInterstitial("<html></html>", title, URL_A, 10);
    expect(found?.kind).toBe("bot-challenge");
    expect(found?.reason).toContain(system);
  });

  it.each([
    ["<script>window._cf_chl_opt={cType:'managed'}</script>", "Cloudflare"],
    ['<script src="https://ct.captcha-delivery.com/c.js"></script>', "DataDome"],
    ['<div id="px-captcha"></div>', "PerimeterX"],
    ['<div id="sec-if-cpt-container"></div>', "Akamai"],
    ['<form><input type="hidden" name="js_challenge" value="1"></form>', "proof-of-work"],
  ])("finds the challenge marker in %s", (body, system) => {
    const found = detectInterstitial(page(body, "Site"), "Site", URL_A, 5);
    expect(found).toMatchObject({ kind: "bot-challenge" });
    expect(found?.reason).toContain(system);
  });

  it("ignores a marker on a page with many words", () => {
    expect(detectInterstitial(page('<div id="px-captcha"></div>', "Just a moment"), "Just a moment", URL_A, INTERSTITIAL_MAX_WORDS)).toBeNull();
  });

  it("ignores the Cloudflare script that a normal page loads", () => {
    const body = '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script><p>Short page.</p>';
    expect(detectInterstitial(page(body, "Contact"), "Contact", URL_A, 2)).toBeNull();
  });
});

describe("detectInterstitial: consent walls", () => {
  it("finds a redirect to a Google consent host", () => {
    expect(detectInterstitial("", "Google", "https://consent.youtube.com/m?continue=x", 400)?.kind).toBe("consent");
    expect(detectInterstitial("", "Google", "https://consent.google.com/ml?continue=x", 0)?.kind).toBe("consent");
  });

  it("finds the title of a Google consent page", () => {
    expect(detectInterstitial("", "Before you continue to YouTube", URL_A, 30)).toMatchObject({ kind: "consent" });
  });

  it("finds a page title without a page name and a link to a consent host", () => {
    const body = page('<script>var c="https://consent.youtube.com/save?continue=x";</script>', " - YouTube");
    const found = detectInterstitial(body, " - YouTube", "https://www.youtube.com/watch?v=abc", 3);
    expect(found).toMatchObject({ kind: "consent" });
    expect(found?.reason).toContain("consent.youtube.com");
  });

  it("ignores a link to a consent host on a page with a real title", () => {
    const body = page('<a href="https://consent.youtube.com/d">Privacy</a>', "A video - YouTube");
    expect(detectInterstitial(body, "A video - YouTube", "https://www.youtube.com/watch?v=abc", 3)).toBeNull();
  });
});

describe("analyzePage: interstitial", () => {
  it("reports a challenge page and adds a note to content.depth", () => {
    const r = analyzePage(res(page("<p>Please wait.</p>", "Just a moment...")));
    expect(r.interstitial?.kind).toBe("bot-challenge");
    const depth = r.checks.find((c) => c.id === "content.depth");
    expect(depth?.message).toContain("The server sent a bot challenge in place of the page");
  });

  it("reports null for a normal page", () => {
    expect(analyzePage(res(html(`<main><h1>Title</h1><p>${words(40)}</p></main>`))).interstitial).toBeNull();
  });

  it("reads a large page with few words in linear time", () => {
    const make = (n: number) => page(`<p>Short.</p><script>${"var a = 1;".repeat(n)}</script>`, "Site");
    expect(growthRatio(make, (b) => detectInterstitial(b, "Site", URL_A, 1), 50_000)).toBeLessThan(LINEAR);
  });
});
