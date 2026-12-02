import { describe, expect, it } from "vitest";
import { isBlanket, MAX_COPIED_RULES, robotsPatches, TRAINING_NOTE } from "../src/patches/robots.js";
import { parseRobots, isAllowed } from "../src/crawlers/robots.js";
import { analyzeAiCrawlers } from "../src/tools/check-ai-crawlers.js";
import { AuditError } from "../src/http.js";
import { growthRatio, LINEAR, res } from "./helpers.js";

const PAGE = "https://example.com/blog/post";
const ORIGIN = "https://example.com";
const SITEMAP_TODO = "TODO: the absolute URL of your sitemap, for example https://example.com/sitemap.xml";

const robotsRes = (body: string, status = 200) =>
  res(body, { url: `${ORIGIN}/robots.txt`, status, contentType: "text/plain" });

/** The patches for a robots.txt body, from the real analyzer. */
const patchesFor = (body: string, status = 200) => robotsPatches(analyzeAiCrawlers(PAGE, robotsRes(body, status)), body, ORIGIN);

const lines = (...l: string[]) => l.join("\n");
const SITEMAP = "Sitemap: https://example.com/sitemap.xml";

describe("robotsPatches: crawlers.answer", () => {
  it("adds one Allow group for each blocked answer crawler", () => {
    const p = patchesFor(lines("User-agent: *", "Disallow: /", SITEMAP));
    const answer = p["crawlers.answer"]!;
    expect(answer.kind).toBe("robots.txt");
    expect(answer.apply).toBe("Add these groups to /robots.txt.");
    expect(answer.content.startsWith(`${TRAINING_NOTE}\nUser-agent: OAI-SearchBot\nAllow: /\n\nUser-agent: Claude-SearchBot\nAllow: /\n\n`)).toBe(true);
    expect(answer.content).not.toMatch(/Googlebot|Bingbot|GPTBot|ClaudeBot|CCBot|ChatGPT-User/);
    expect(answer.placeholders).toEqual([]);
  });

  it("keeps the training crawlers blocked and gives no comment when no training crawler is blocked", () => {
    const blocked = lines("User-agent: GPTBot", "User-agent: PerplexityBot", "Disallow: /", "", "User-agent: *", "Allow: /", SITEMAP);
    const p = patchesFor(blocked)["crawlers.answer"]!;
    expect(p.content.startsWith(TRAINING_NOTE)).toBe(true);
    expect(p.content).not.toContain("GPTBot");

    const noTraining = patchesFor(lines("User-agent: PerplexityBot", "Disallow: /", SITEMAP))["crawlers.answer"]!;
    expect(noTraining.content).toBe("User-agent: PerplexityBot\nAllow: /\n");
  });

  it("tells the user to replace a group that names the crawler, not to add a second group", () => {
    const p = patchesFor(lines("User-agent: PerplexityBot", "Disallow: /", SITEMAP))["crawlers.answer"]!;
    expect(p.apply).toBe("In /robots.txt, remove the current group of PerplexityBot, then add these groups.");
  });

  it("tells the user to remove only the User-agent line from a group that names more crawlers", () => {
    const body = lines("User-agent: GPTBot", "User-agent: PerplexityBot", "User-agent: DuckAssistBot", "Disallow: /", SITEMAP);
    const p = patchesFor(body)["crawlers.answer"]!;
    expect(p.apply).toBe(
      "In /robots.txt, remove the User-agent line of PerplexityBot and DuckAssistBot from the group that names more crawlers, then add these groups.",
    );
  });

  it("gives the groups that make the crawler allowed when the user applies the patch", () => {
    const body = lines("User-agent: *", "Disallow: /", SITEMAP);
    const p = patchesFor(body)["crawlers.answer"]!;
    const groups = parseRobots(`${p.content}\n${body}`);
    expect(isAllowed(groups, "PerplexityBot", "/blog/post")).toBe(true);
    expect(isAllowed(groups, "GPTBot", "/blog/post")).toBe(false);
  });

  it("asks to remove old groups when the caller does not give the robots.txt text", () => {
    const report = analyzeAiCrawlers(PAGE, robotsRes(lines("User-agent: PerplexityBot", "Disallow: /", SITEMAP)));
    const p = robotsPatches(report, null, ORIGIN)["crawlers.answer"]!;
    expect(p.apply).toBe("Add these groups to /robots.txt, and remove the old group of each crawler if the file has one.");
  });

  it("gives no answer patch when only Googlebot or Bingbot is blocked", () => {
    const p = patchesFor(lines("User-agent: Bingbot", "Disallow: /", SITEMAP));
    expect(p["crawlers.answer"]).toBeUndefined();
    expect(p["crawlers.search"]!.content).toBe("User-agent: Bingbot\nAllow: /\n");
  });
});

describe("robotsPatches: copied rules", () => {
  const REVIEW = " The new groups copy the current rules of each crawler, so examine them before you publish the file.";
  const answerOf = (...l: string[]) => patchesFor(lines(...l, SITEMAP))["crawlers.answer"]!;
  const groupOf = (content: string, token: string) => content
      .trimEnd()
      .split("\n\n")
      .map((g) => g.slice(g.indexOf("User-agent:")))
      .find((g) => g.startsWith(`User-agent: ${token}\n`));

  it("copies the rules of the * group without the blanket block", () => {
    const p = answerOf("User-agent: *", "Disallow: /", "Disallow: /admin");
    expect(groupOf(p.content, "PerplexityBot")).toBe("User-agent: PerplexityBot\nAllow: /\nDisallow: /admin");
    expect(p.content).not.toMatch(/^Disallow: \/$/m);
    expect(p.apply).toBe(`Add these groups to /robots.txt.${REVIEW}`);
    const groups = parseRobots(`${p.content}\nUser-agent: *\nDisallow: /\nDisallow: /admin`);
    expect(isAllowed(groups, "PerplexityBot", "/blog/post")).toBe(true);
    expect(isAllowed(groups, "PerplexityBot", "/admin/users")).toBe(false);
  });

  it("does not copy the blanket block Disallow: /*", () => {
    expect(groupOf(answerOf("User-agent: *", "Disallow: /*").content, "PerplexityBot")).toBe("User-agent: PerplexityBot\nAllow: /");
  });

  it.each(["/", "/*", "*", "/*$"])("does not copy the blanket block Disallow: %s", (rule) => {
    expect(isBlanket({ allow: false, pattern: rule })).toBe(true);
    const p = answerOf("User-agent: *", `Disallow: ${rule}`, "Disallow: /admin");
    expect(groupOf(p.content, "PerplexityBot")).toBe("User-agent: PerplexityBot\nAllow: /\nDisallow: /admin");
  });

  it("copies Disallow: /$, because it blocks only the root path", () => {
    expect(isBlanket({ allow: false, pattern: "/$" })).toBe(false);
    const p = answerOf("User-agent: *", "Disallow: /", "Disallow: /$");
    expect(groupOf(p.content, "PerplexityBot")).toBe("User-agent: PerplexityBot\nAllow: /\nDisallow: /$");
  });

  it("does not count an empty Disallow line as a blanket block", () => {
    const p = answerOf("User-agent: *", "Disallow:", "", "User-agent: PerplexityBot", "Disallow: /");
    expect(p.content).toBe("User-agent: PerplexityBot\nAllow: /\n");
  });

  it("leaves out a crawler when a copied rule still blocks the page, and names the rule", () => {
    const p = answerOf("User-agent: *", "Disallow: /", "", "User-agent: PerplexityBot", "Disallow: /", "Disallow: /bl", "Disallow: /blog");
    expect(groupOf(p.content, "PerplexityBot")).toBeUndefined();
    expect(groupOf(p.content, "OAI-SearchBot")).toBe("User-agent: OAI-SearchBot\nAllow: /");
    expect(p.apply).toContain(
      "The patch leaves out PerplexityBot, because the rule `Disallow: /blog` blocks /blog/post. Edit that rule if PerplexityBot must read the page.",
    );
  });

  it("gives no patch when the patch leaves out all crawlers", () => {
    const p = patchesFor(lines("User-agent: *", "Disallow: /", "Disallow: /blog", SITEMAP));
    expect(p["crawlers.answer"]).toBeUndefined();
    expect(p["crawlers.search"]).toBeUndefined();
  });

  it("copies the rules of a group that names more crawlers", () => {
    const p = answerOf("User-agent: GPTBot", "User-agent: PerplexityBot", "Disallow: /", "Disallow: /private", "", "User-agent: *", "Allow: /");
    expect(groupOf(p.content, "PerplexityBot")).toBe("User-agent: PerplexityBot\nAllow: /\nDisallow: /private");
  });

  it("copies the Googlebot rules for Applebot when robots.txt has no Applebot group", () => {
    const p = answerOf("User-agent: Googlebot", "Disallow: /", "Disallow: /tmp", "", "User-agent: *", "Allow: /");
    expect(groupOf(p.content, "Applebot")).toBe("User-agent: Applebot\nAllow: /\nDisallow: /tmp");
  });

  it(`copies a maximum of ${MAX_COPIED_RULES} rules and tells the user`, () => {
    const many = Array.from({ length: MAX_COPIED_RULES + 50 }, (_, i) => `Disallow: /x${i}`);
    const group = groupOf(answerOf("User-agent: *", "Disallow: /", ...many).content, "PerplexityBot")!;
    expect(group.split("\n").filter((l) => l.startsWith("Disallow:"))).toHaveLength(MAX_COPIED_RULES);
    expect(group.endsWith(`# The patch copies only the first ${MAX_COPIED_RULES} rules of the current group.`)).toBe(true);
  });
});

describe("robotsPatches: crawlers.search", () => {
  it("adds Allow groups for Googlebot and Bingbot", () => {
    const p = patchesFor(lines("User-agent: Googlebot", "User-agent: Bingbot", "Disallow: /", SITEMAP))["crawlers.search"]!;
    expect(p.content).toBe("User-agent: Googlebot\nAllow: /\n\nUser-agent: Bingbot\nAllow: /\n");
    expect(p.apply).toBe(
      "In /robots.txt, remove the User-agent line of Googlebot and Bingbot from the group that names more crawlers, then add these groups." +
        " A new Googlebot group is also the group of Googlebot-Image, Googlebot-News and Googlebot-Video when robots.txt has no group for them.",
    );
  });

  it("gives no Googlebot sentence when only Bingbot gets a group", () => {
    const p = patchesFor(lines("User-agent: Bingbot", "Disallow: /", SITEMAP))["crawlers.search"]!;
    expect(p.apply).not.toContain("Googlebot");
  });
});

describe("robotsPatches: crawlers.sitemap", () => {
  it("adds a Sitemap line with a placeholder", () => {
    const p = patchesFor(lines("User-agent: *", "Allow: /"))["crawlers.sitemap"]!;
    expect(p.content).toBe(`Sitemap: ${SITEMAP_TODO}\n`);
    expect(p.apply).toBe("Add this line to /robots.txt.");
    expect(p.placeholders).toEqual([SITEMAP_TODO]);
  });

  it("replaces a Sitemap line that has no absolute URL", () => {
    const p = patchesFor(lines("User-agent: *", "Allow: /", "Sitemap: /sitemap.xml"))["crawlers.sitemap"]!;
    expect(p.apply).toBe("Replace the Sitemap lines in /robots.txt with this line, and use an absolute URL.");
  });

  it.each([
    ["a 404", "Not found", 404],
    ["a soft 404", "<!doctype html><html><body>App</body></html>", 200],
  ])("gives a full minimal robots.txt for %s", (_, body, status) => {
    const p = patchesFor(body, status);
    expect(p["crawlers.sitemap"]).toEqual({
      kind: "robots.txt",
      apply: "Create /robots.txt as a plain-text file (Content-Type: text/plain) with this content.",
      content: `User-agent: *\nAllow: /\n\nSitemap: ${SITEMAP_TODO}\n`,
      placeholders: [SITEMAP_TODO],
    });
    expect(Object.keys(p)).toEqual(["crawlers.sitemap"]);
  });

  it("does not put a bad origin into the placeholder", () => {
    const report = analyzeAiCrawlers(PAGE, robotsRes("User-agent: *\nAllow: /"));
    const p = robotsPatches(report, "User-agent: *\nAllow: /", "not a url\nDisallow: /")["crawlers.sitemap"]!;
    expect(p.content).toBe("Sitemap: TODO: the absolute URL of your sitemap\n");
  });
});

describe("robotsPatches: crawlers.content_signal", () => {
  it("sets ai-input=yes and keeps the other signals of each place", () => {
    const body = lines(
      "Content-Signal: search=yes, ai-input=no, ai-train=no",
      "User-agent: *",
      "Content-Signal: ai-train=no, ai-input=no",
      "Allow: /",
      "",
      "User-agent: GPTBot",
      "Content-Signal: ai-input=no",
      "Disallow: /",
      SITEMAP,
    );
    const p = patchesFor(body)["crawlers.content_signal"]!;
    expect(p.content).toBe(
      lines(
        "# Above the first User-agent line:",
        "Content-Signal: search=yes, ai-input=yes, ai-train=no",
        "",
        "# In the group for *:",
        "Content-Signal: ai-train=no, ai-input=yes",
        "",
      ),
    );
    expect(p.placeholders).toEqual([]);
  });

  it("replaces control characters and Unicode line separators from the site in the patch", () => {
    const ls = String.fromCharCode(0x2028);
    const ps = String.fromCharCode(0x2029);
    const body = lines("User-agent: *", `User-agent: x${ls}Disallow: /${ps}y\fz`, "Content-Signal: ai-input=no", "Allow: /", SITEMAP);
    const p = patchesFor(body)["crawlers.content_signal"]!;
    expect(p.content).toContain("# In the group for");
    expect(p.content).toContain("# In the group for *, x disallow: / y z:");
    for (const s of [p.content, p.apply]) {
      expect(s).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
      expect(s.includes(ls) || s.includes(ps)).toBe(false);
    }
  });

  it("names the answer crawlers of a group with the spelling of the registry", () => {
    const body = lines("User-agent: perplexitybot", "Content-Signal: ai-input=no", "Allow: /", SITEMAP);
    expect(patchesFor(body)["crawlers.content_signal"]!.content).toBe(
      "# In the group for PerplexityBot:\nContent-Signal: ai-input=yes\n",
    );
  });

  it("gives no patch for ai-train=no only", () => {
    expect(patchesFor(lines("Content-Signal: ai-train=no", "User-agent: *", "Allow: /", SITEMAP))).toEqual({});
  });
});

describe("robotsPatches: Content-Signal in the new groups", () => {
  it("copies the signals of the * group with ai-input=yes, and the two patches agree", () => {
    const body = lines("User-agent: *", "Content-Signal: search=yes, ai-input=no, ai-train=no", "Disallow: /", SITEMAP);
    const p = patchesFor(body);
    expect(p["crawlers.answer"]!.content).toContain(
      "User-agent: PerplexityBot\nContent-Signal: search=yes, ai-input=yes, ai-train=no\nAllow: /",
    );
    expect(p["crawlers.answer"]!.apply).toContain("The Content-Signal line of each new group has ai-input=yes in place of ai-input=no.");
    expect(p["crawlers.content_signal"]!.content).toBe("# In the group for *:\nContent-Signal: search=yes, ai-input=yes, ai-train=no\n");
    expect(p["crawlers.content_signal"]!.apply).toContain(
      "The new groups of the crawlers.answer and crawlers.search patches already have ai-input=yes.",
    );
  });

  it("copies the signals of a shared group when the crawler leaves it", () => {
    const body = lines(
      "User-agent: GPTBot",
      "User-agent: OAI-SearchBot",
      "Content-Signal: ai-train=no, ai-input=no",
      "Disallow: /",
      "",
      "User-agent: *",
      "Allow: /",
      SITEMAP,
    );
    const p = patchesFor(body);
    expect(p["crawlers.answer"]!.content).toBe(
      `${TRAINING_NOTE}\nUser-agent: OAI-SearchBot\nContent-Signal: ai-train=no, ai-input=yes\nAllow: /\n`,
    );
    expect(p["crawlers.content_signal"]!.content).toContain("# In the group for GPTBot, OAI-SearchBot:");
  });

  it("keeps the signals without a change when they do not set ai-input=no", () => {
    const p = patchesFor(lines("User-agent: *", "Content-Signal: ai-train=no", "Disallow: /", SITEMAP))["crawlers.answer"]!;
    expect(p.content).toContain("User-agent: PerplexityBot\nContent-Signal: ai-train=no\nAllow: /");
    expect(p.apply).not.toContain("Content-Signal");
  });
});

describe("robotsPatches: states without a text repair", () => {
  it("gives no patch when robots.txt is unreachable", () => {
    expect(robotsPatches(analyzeAiCrawlers(PAGE, robotsRes("error", 503)), null, ORIGIN)).toEqual({});
    expect(robotsPatches(analyzeAiCrawlers(PAGE, new AuditError("NETWORK_ERROR", "network")), null, ORIGIN)).toEqual({});
  });

  it("gives no patch when the server refuses robots.txt", () => {
    expect(robotsPatches(analyzeAiCrawlers(PAGE, robotsRes("no", 403)), null, ORIGIN)).toEqual({});
  });

  it("gives no patch when all checks pass", () => {
    expect(patchesFor(lines("User-agent: *", "Allow: /", SITEMAP))).toEqual({});
  });
});

describe("robotsPatches: time", () => {
  it("is linear in the number of robots.txt groups", () => {
    const make = (n: number) => {
      const groups = Array.from({ length: n }, (_, i) => `User-agent: bot${i}\nUser-agent: PerplexityBot\nContent-Signal: ai-input=no\nDisallow: /x${i}`);
      const body = `User-agent: *\nDisallow: /\n${groups.join("\n")}`;
      return { report: analyzeAiCrawlers(PAGE, robotsRes(body)), body };
    };
    const ratio = growthRatio(make, ({ report, body }) => robotsPatches(report, body, ORIGIN), 2_000);
    expect(ratio).toBeLessThan(LINEAR);
  });
});
