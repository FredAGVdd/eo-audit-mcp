import { describe, expect, it } from "vitest";
import { geoScore } from "../src/tools/geo-score.js";
import { geoScoreSite } from "../src/tools/geo-score-site.js";
import { runCheck } from "../src/cli/check.js";
import { pasteHead, pasteRobots, removeAgents, standIn } from "../src/whatif/simulate.js";
import { stubFetch } from "./helpers.js";

const SITE = "https://example.com";
const THIN = `<!doctype html><html><head><title>Northwind blog post about coffee</title></head><body><main>
<h1>Northwind blog post about coffee</h1>${"<p>Water at 93 degrees gives a balanced cup, so measure it before you brew the next batch.</p>".repeat(30)}
</main></body></html>`;

function stubSite(robots = "User-agent: OAI-SearchBot\nDisallow: /\n") {
  const calls: string[] = [];
  stubFetch((url) => {
    calls.push(url.href);
    if (url.pathname === "/robots.txt") return new Response(robots, { headers: { "content-type": "text/plain" } });
    if (url.pathname === "/" || url.pathname === "/post") return new Response(THIN, { headers: { "content-type": "text/html" } });
    return new Response("Not found", { status: 404 });
  });
  return calls;
}

describe("what-if helpers", () => {
  const ctx = { origin: SITE, siteName: "Northwind", title: "A page", now: Date.parse("2026-11-08T00:00:00Z") };

  it("gives stand-in values of the correct form", () => {
    expect(standIn("TODO: the absolute URL of an image for link previews", ctx)).toBe(`${SITE}/stand-in-image.png`);
    expect(standIn("TODO: the date of the first post (ISO 8601)", ctx)).toBe("2026-11-08");
    expect(standIn("TODO: the name of the organization", ctx)).toBe("Northwind");
    expect(standIn("TODO: the URL of a profile of the organization on another site", ctx)).toBeUndefined();
  });

  it("pastes head tags before </head> and sets the lang attribute", () => {
    expect(pasteHead("<html><head><title>x</title></head><body></body></html>", { kind: "html-head", apply: "", content: "", placeholders: [] }, '<meta name="a" content="b">')).toContain(
      '<meta name="a" content="b">\n</head>',
    );
    expect(pasteHead('<html class="x"><head></head></html>', { kind: "html-head", apply: "", content: "", placeholders: [] }, '<html lang="en">')).toBe(
      '<html class="x" lang="en"><head></head></html>',
    );
    expect(pasteHead("<html lang='fr' class=\"x\"><head></head></html>", { kind: "html-head", apply: "", content: "", placeholders: [] }, '<html lang="en">')).toBe(
      '<html class="x" lang="en"><head></head></html>',
    );
    expect(pasteHead("<html lang=de class=\"x\"><head></head></html>", { kind: "html-head", apply: "", content: "", placeholders: [] }, '<html lang="en">')).toBe(
      '<html class="x" lang="en"><head></head></html>',
    );
  });

  it("removes the group of a crawler and adds the new lines to robots.txt", () => {
    expect(removeAgents("User-agent: OAI-SearchBot\nDisallow: /\n\nUser-agent: *\nAllow: /", ["OAI-SearchBot"])).toBe("User-agent: *\nAllow: /");
    const patched = pasteRobots(
      "User-agent: OAI-SearchBot\nDisallow: /\n",
      { kind: "robots.txt", apply: "In /robots.txt, remove the current group of OAI-SearchBot, then add these lines.", content: "", placeholders: [] },
      "User-agent: OAI-SearchBot\nAllow: /",
    );
    expect(patched).not.toContain("Disallow: /");
    expect(patched).toContain("Allow: /");
  });

  it("removes the crawlers of each step when the patch has two steps", () => {
    const patched = pasteRobots(
      "User-agent: GPTBot\nDisallow: /\n\nUser-agent: ClaudeBot\nUser-agent: Bytespider\nDisallow: /\n",
      {
        kind: "robots.txt",
        apply:
          "In /robots.txt, remove the current group of GPTBot, remove the User-agent line of ClaudeBot from the group that names more crawlers, then add these groups.",
        content: "",
        placeholders: [],
      },
      "User-agent: GPTBot\nUser-agent: ClaudeBot\nAllow: /",
    );
    const before = patched.split("\n\n").slice(0, -1).join("\n\n");
    expect(before).not.toMatch(/GPTBot|ClaudeBot/);
    expect(before).toContain("User-agent: Bytespider");
  });

  it("keeps the dollar signs of the patch text when it pastes before </head>", () => {
    const out = pasteHead("<html><head></head><body>BODY</body></html>", { kind: "html-head", apply: "", content: "", placeholders: [] }, "<title>A $' B $$ C</title>");
    expect(out).toContain("<title>A $' B $$ C</title>");
    expect(out?.match(/BODY/g)).toHaveLength(1);
  });
});

describe("geo_score in what-if mode", () => {
  it("projects a higher score with the patches and changes nothing on the site", async () => {
    const calls = stubSite();
    const r = await geoScore(`${SITE}/post`, {}, {}, { whatIf: true });
    const w = r.whatIf!;
    expect(w.score).toBeGreaterThan(r.score!);
    expect(w.applied).toContain("crawlers.answer");
    expect(w.placeholders).toBeGreaterThan(0);
    expect(w.note).toContain("changed nothing on the site");
    // The simulation sends no request of its own: only GET requests from the normal audit.
    expect(calls.every((u) => new URL(u).origin === SITE)).toBe(true);
  });

  it("has no what-if result when the caller does not ask for it", async () => {
    stubSite();
    expect((await geoScore(`${SITE}/post`)).whatIf).toBeUndefined();
  });

  it("keeps the fixes without a patch open", async () => {
    stubSite();
    const r = await geoScore(`${SITE}/post`, {}, {}, { whatIf: true });
    const patched = new Set(r.whatIf!.applied);
    for (const open of r.whatIf!.stillOpen) expect(patched.has(open.id)).toBe(false);
  });
});

describe("geo_score_site and check in what-if mode", () => {
  it("gives the projected site averages", async () => {
    stubSite();
    const r = await geoScoreSite(`${SITE}/`, {}, { maxPages: 2, whatIf: true });
    expect(r.whatIf?.overall).toBeGreaterThan(r.averages.overall!);
    expect(r.pages.some((p) => p.whatIf)).toBe(true);
  });

  it("adds the projection to the result line of the check command", async () => {
    stubSite();
    let out = "";
    await runCheck([`${SITE}/post`, "--what-if"], { stdout: async (t) => void (out += t), stderr: async (t) => void (out += t) });
    expect(out).toMatch(/→ what-if \d+ \([A-F]\)/);
  });
});
