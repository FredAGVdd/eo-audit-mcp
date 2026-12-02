import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditError, USER_AGENT, type FetchResult } from "../src/http.js";
import { AI_INPUT_NO_SCORE, LONG_PATH_NOTE, MAX_SITEMAPS_REPORTED, analyzeAiCrawlers, aiInputDenials, answerShare, checkAiCrawlers } from "../src/tools/check-ai-crawlers.js";
import { ANSWER_BOT_WEIGHTS, ANSWER_CRAWLERS, BOTS, USER_FETCHERS_NOTE } from "../src/crawlers/bots.js";
import { FIREWALL_NOTE, FIREWALL_SCORE_NOTE, PROBE_FETCH, PROBE_USER_AGENTS, analyzeBotProbe, buildBotProbe, classifyBotResponse, isChallengePage, probeBotAccess, type BotProbe } from "../src/crawlers/firewall.js";
import { MAX_MATCH_PATH, MAX_PATTERN_LENGTH, MAX_RULES, isAllowed, normalizePath, parseContentSignal, parseRobots, parseRobotsFile, parseRobotsLine, patternMatches, robotsAccess, type Group } from "../src/crawlers/robots.js";
import { growthRatio, LINEAR, res } from "./helpers.js";

const PAGE = "https://example.com/blog/post?x=1";

/** The groups with only the `allow` and `pattern` fields of each rule. */
const plain = (groups: Group[]) =>
  groups.map((g) => ({ agents: g.agents, rules: g.rules.map(({ allow, pattern }) => ({ allow, pattern })) }));
const robots = (body: string, status = 200) =>
  res(body, { url: "https://example.com/robots.txt", status, contentType: "text/plain" });

describe("parseRobots", () => {
  it("groups consecutive user-agent lines and ignores comments/unknown keys", () => {
    const g = parseRobots(
      [
        "# comment",
        "User-agent: GPTBot",
        "User-agent: CCBot  # trailing",
        "Disallow: /",
        "",
        "User-agent: *",
        "Allow: /public",
        "Disallow: /private",
        "Disallow:",
        "Sitemap: https://example.com/sitemap.xml",
        "User-agent: Bingbot",
        "Disallow: /bing",
      ].join("\r\n"),
    );
    expect(plain(g)).toEqual([
      { agents: ["gptbot", "ccbot"], rules: [{ allow: false, pattern: "/" }] },
      {
        agents: ["*"],
        rules: [
          { allow: true, pattern: "/public" },
          { allow: false, pattern: "/private" },
        ],
      },
      { agents: ["bingbot"], rules: [{ allow: false, pattern: "/bing" }] },
    ]);
  });

  it("ignores rules before any user-agent", () => {
    expect(plain(parseRobots("Disallow: /\nUser-agent: *\nAllow: /"))).toEqual([
      { agents: ["*"], rules: [{ allow: true, pattern: "/" }] },
    ]);
  });
});

describe("robots.txt lines", () => {
  it("splits lines at CR LF, CR and LF, but not at U+2028 or U+2029", () => {
    const g = parseRobots("User-agent: a\rDisallow: /x\r\nUser-agent: b\nDisallow: /y\u2028Disallow: /z\u2029");
    expect(g.map((x) => x.agents)).toEqual([["a"], ["b"]]);
    expect(g[0]?.rules.map((r) => r.pattern)).toEqual(["/x"]);
    // U+2028 and U+2029 are ordinary characters, so the second rule stays on the line of the first rule.
    expect(g[1]?.rules).toHaveLength(1);
  });

  it("removes the comment and the whitespace around the key and the value", () => {
    expect(parseRobotsLine("  User-Agent :  GPTBot  # training")).toEqual({ key: "user-agent", value: "GPTBot" });
    expect(parseRobotsLine("Disallow: /a#b")).toEqual({ key: "disallow", value: "/a" });
    expect(parseRobotsLine("Sitemap: https://example.com/s.xml")).toEqual({
      key: "sitemap",
      value: "https://example.com/s.xml",
    });
    expect(parseRobotsLine("# User-agent: *")).toBeNull();
    expect(parseRobotsLine("no colon here")).toBeNull();
    expect(parseRobotsLine("bad key: x")).toBeNull();
    expect(parseRobotsLine("User_agent: x")).toBeNull();
  });

  it("parses many # characters before a CR in linear time", () => {
    expect(parseRobotsFile(`${"#".repeat(300_000)}\r`).groups).toEqual([]);
  });

  it.each([
    ["# characters and CR", (n: number) => `${"#".repeat(n)}\r`],
    ["# characters and U+2028", (n: number) => `${"#".repeat(n)}\u2028`],
    ["# characters and U+2029", (n: number) => `${"#".repeat(n)}\u2029`],
    ["a long key and U+2028", (n: number) => `${"a".repeat(n)}\u2028`],
    ["a long key and CR", (n: number) => `${"a".repeat(n)}\r`],
    ["a key, spaces and no colon", (n: number) => `User-agent${" ".repeat(n)}x\r`],
    ["many colons", (n: number) => `a${":".repeat(n)}\u2028`],
    ["many short CR lines", (n: number) => "a:#\r".repeat(n)],
  ])("parses a hostile file with %s in linear time", (_, file) => {
    expect(growthRatio(file, parseRobotsFile, 50_000)).toBeLessThan(LINEAR);
  });
});

describe("isAllowed", () => {
  it("uses the longest rule that matches", () => {
    const g = parseRobots("User-agent: *\nDisallow: /blog\nAllow: /blog/public");
    expect(isAllowed(g, "x", "/blog/secret")).toBe(false);
    expect(isAllowed(g, "x", "/blog/public/a")).toBe(true);
    expect(isAllowed(g, "x", "/other")).toBe(true);
  });

  it("lets Allow win a tie of equal length", () => {
    const g = parseRobots("User-agent: *\nDisallow: /page\nAllow: /page");
    expect(isAllowed(g, "x", "/page")).toBe(true);
    const g2 = parseRobots("User-agent: *\nAllow: /page\nDisallow: /page");
    expect(isAllowed(g2, "x", "/page")).toBe(true);
  });

  it("supports * wildcards and $ end anchors", () => {
    const g = parseRobots("User-agent: *\nDisallow: /*.pdf$\nDisallow: /tmp*/cache");
    expect(isAllowed(g, "x", "/files/a.pdf")).toBe(false);
    expect(isAllowed(g, "x", "/files/a.pdf?dl=1")).toBe(true);
    expect(isAllowed(g, "x", "/tmp123/cache/x")).toBe(false);
    expect(isAllowed(g, "x", "/tmp/other")).toBe(true);
  });

  it("escapes regex metacharacters in patterns", () => {
    const g = parseRobots("User-agent: *\nDisallow: /a.b");
    expect(isAllowed(g, "x", "/aXb")).toBe(true);
    expect(isAllowed(g, "x", "/a.b")).toBe(false);
  });

  it("lets a specific user-agent group override *, case-insensitively", () => {
    const g = parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: PerplexityBot\nAllow: /");
    expect(isAllowed(g, "PerplexityBot", "/x")).toBe(true);
    expect(isAllowed(g, "perplexitybot", "/x")).toBe(true);
    expect(isAllowed(g, "GPTBot", "/x")).toBe(false);
  });

  it("does not inherit * rules into a specific group", () => {
    const g = parseRobots("User-agent: *\nDisallow: /private\n\nUser-agent: Googlebot\nDisallow: /nogoogle");
    expect(isAllowed(g, "Googlebot", "/private")).toBe(true);
    expect(isAllowed(g, "Googlebot", "/nogoogle")).toBe(false);
  });

  it("allows everything with no groups", () => {
    expect(isAllowed([], "GPTBot", "/")).toBe(true);
  });

  it("keeps User-agent lines in one group across ignored lines like Crawl-delay (RFC 9309)", () => {
    const g = parseRobots("User-agent: GPTBot\nCrawl-delay: 10\nUser-agent: ClaudeBot\nDisallow: /");
    expect(g).toHaveLength(1);
    expect(isAllowed(g, "GPTBot", "/x")).toBe(false);
    expect(isAllowed(g, "ClaudeBot", "/x")).toBe(false);
  });

  it("compares paths with normalized percent-encoding", () => {
    const g = parseRobots("User-agent: *\nDisallow: /Ħ\nDisallow: /%7euser\nDisallow: /a%2fb");
    expect(isAllowed(g, "x", "/%C4%A6/page")).toBe(false); // URL.pathname form of /Ħ
    expect(isAllowed(g, "x", "/~user/home")).toBe(false);
    expect(isAllowed(g, "x", "/a%2Fb")).toBe(false); // hex case differs, reserved %2F kept encoded
    expect(isAllowed(g, "x", "/a/b")).toBe(true); // …and does not match a real slash
  });
});

describe("patternMatches", () => {
  it("handles prefix, wildcard and anchor semantics", () => {
    expect(patternMatches("/", "/anything")).toBe(true);
    expect(patternMatches("/a*", "/a")).toBe(true);
    expect(patternMatches("/*/b$", "/x/y/b")).toBe(true);
    expect(patternMatches("/*/b$", "/x/y/bc")).toBe(false);
    expect(patternMatches("/a$", "/a")).toBe(true);
    expect(patternMatches("/a$", "/ab")).toBe(false);
    expect(patternMatches("*", "/")).toBe(true);
  });

  it("matches the pieces between wildcards in order", () => {
    expect(patternMatches("/a*b*c", "/aXbYcZ")).toBe(true);
    expect(patternMatches("/a*c*b", "/aXbYc")).toBe(false);
    expect(patternMatches("/a**b", "/ab")).toBe(true);
    expect(patternMatches("/a*a$", "/a")).toBe(false);
    expect(patternMatches("/a*a$", "/aa")).toBe(true);
    expect(patternMatches("/*ab$", "/abab")).toBe(true);
    expect(patternMatches("/*$", "/x")).toBe(true);
    expect(patternMatches("/x*$", "/")).toBe(false);
    expect(patternMatches("$", "")).toBe(true);
  });

  it("gives the same result as a regex for all short patterns and paths", () => {
    const regexOf = (pattern: string) => {
      const anchored = pattern.endsWith("$");
      const body = (anchored ? pattern.slice(0, -1) : pattern).split("*").join(".*");
      return new RegExp(`^${body}${anchored ? "$" : ""}`);
    };
    const words = (alphabet: string[], max: number): string[] => {
      let out = [""];
      let layer = [""];
      for (let i = 0; i < max; i++) {
        layer = layer.flatMap((w) => alphabet.map((c) => w + c));
        out = out.concat(layer);
      }
      return out;
    };
    const paths = words(["a", "b"], 5);
    const patterns = words(["a", "b", "*"], 4).flatMap((p) => [p, `${p}$`]);
    for (const pattern of patterns) {
      const re = regexOf(pattern);
      for (const path of paths) expect([pattern, path, patternMatches(pattern, path)]).toEqual([pattern, path, re.test(path)]);
    }
  });

  it.each([
    ["many wildcards", (n: number) => `/${"*a".repeat(n)}*b`],
    ["a long literal after a wildcard", (n: number) => `/*${"a".repeat(n)}b`],
    ["a long literal and an end anchor", (n: number) => `/*${"a".repeat(n)}b$`],
    ["a repeated pair", (n: number) => `/*${"ab".repeat(n)}c`],
  ])("matches a hostile pattern with %s in linear time", (_, pattern) => {
    const input = (n: number) => ({ pattern: pattern(n), path: `/${"a".repeat(4 * n)}` });
    expect(growthRatio(input, ({ pattern: p, path }) => patternMatches(p, path), 50_000)).toBeLessThan(LINEAR);
    expect(patternMatches(pattern(1_000), `/${"a".repeat(4_000)}`)).toBe(false);
  });
});

describe("robots.txt limits", () => {
  it(`keeps a maximum of ${MAX_RULES} rules and counts the dropped rules`, () => {
    const f = parseRobotsFile(`User-agent: *\n${"Disallow: /x\n".repeat(MAX_RULES + 7)}`);
    expect(f.groups[0]?.rules).toHaveLength(MAX_RULES);
    expect(f.droppedRules).toBe(7);
  });

  it(`drops a rule with a pattern of more than ${MAX_PATTERN_LENGTH} characters`, () => {
    const f = parseRobotsFile(`User-agent: *\nDisallow: /${"a".repeat(MAX_PATTERN_LENGTH)}\nDisallow: /b`);
    expect(plain(f.groups)[0]?.rules).toEqual([{ allow: false, pattern: "/b" }]);
    expect(f.droppedRules).toBe(1);
    expect(parseRobotsFile("User-agent: *\nDisallow: /b").droppedRules).toBe(0);
  });

  it("tells in the report how many rules the tool ignored", () => {
    const r = analyzeAiCrawlers(PAGE, robots(`User-agent: *\n${"Allow: /x\n".repeat(MAX_RULES + 3)}`));
    expect(r.robotsRulesDropped).toBe(3);
    expect(r.note).toContain("The tool ignored 3 robots.txt rules");
    expect(r.note).toContain(USER_FETCHERS_NOTE);
    expect(analyzeAiCrawlers(PAGE, robots("User-agent: *\nAllow: /"))).not.toHaveProperty("robotsRulesDropped");
  });

  it("checks all bots against many hostile rules in linear time", () => {
    const pattern = `/*${"a".repeat(200)}b`;
    const file = (n: number) => parseRobotsFile(`User-agent: *\n${`Disallow: ${pattern}\n`.repeat(n)}`).groups;
    const path = `/${"a".repeat(2_000)}`;
    const run = (groups: ReturnType<typeof file>) => {
      const allows = robotsAccess(groups, path);
      for (const b of BOTS) allows(b.token);
    };
    expect(growthRatio(file, run, MAX_RULES / 4)).toBeLessThan(LINEAR);
  });

  it("splits each pattern one time, when it parses the rule", () => {
    const [g] = parseRobots("User-agent: *\nDisallow: /a*b*$\nAllow: /c");
    expect(g?.rules).toEqual([
      { allow: false, pattern: "/a*b*$", pieces: ["/a", "b", ""], anchored: true },
      { allow: true, pattern: "/c", pieces: ["/c"], anchored: false },
    ]);
  });

  it("checks many hostile rules in linear time for the path length below the limit", () => {
    const groups = parseRobotsFile(`User-agent: *\n${`Disallow: /*${"a".repeat(200)}b\n`.repeat(MAX_RULES)}`).groups;
    const path = (n: number) => `/${"a".repeat(n)}`;
    const run = (p: string) => robotsAccess(groups, p)("GPTBot");
    expect(growthRatio(path, run, MAX_MATCH_PATH / 4 - 1)).toBeLessThan(LINEAR);
  });

  it(`does not read more than ${MAX_MATCH_PATH} characters of a long path`, () => {
    const groups = parseRobotsFile(`User-agent: *\n${`Disallow: /*${"a".repeat(200)}b\n`.repeat(MAX_RULES)}`).groups;
    const path = (n: number) => `/${"a".repeat(n)}`;
    const run = (p: string) => robotsAccess(groups, p)("GPTBot");
    // Linear code gives about 4. A fixed limit gives about 1.
    expect(growthRatio(path, run, 4 * MAX_MATCH_PATH)).toBeLessThan(2.5);
  });

  it(`matches the rules on the first ${MAX_MATCH_PATH} characters of the path`, () => {
    const g = parseRobots("User-agent: *\nDisallow: /*b\nDisallow: /*.pdf$");
    const head = `/${"a".repeat(MAX_MATCH_PATH - 1)}`;
    expect(isAllowed(g, "x", `${head.slice(0, -1)}b`)).toBe(false);
    // The part of the pattern after the limit is not read, so the rule does not match.
    expect(isAllowed(g, "x", `${head}b`)).toBe(true);
    // `$` compares with the end of the first characters, not with the end of the full path.
    expect(isAllowed(g, "x", `${head.slice(0, -4)}.pdf?page=2`)).toBe(false);
  });

  it("tells in the report when the path is longer than the limit", () => {
    const body = "User-agent: *\nDisallow: /private";
    const long = analyzeAiCrawlers(`https://example.com/?q=${"a".repeat(MAX_MATCH_PATH)}`, robots(body));
    expect(long.note).toContain(LONG_PATH_NOTE);
    expect(long.note).toContain(USER_FETCHERS_NOTE);
    expect(analyzeAiCrawlers(PAGE, robots(body)).note).not.toContain(LONG_PATH_NOTE);
  });

  it("gives the same result as isAllowed for each bot, with shared and separate groups", () => {
    const g = parseRobots(
      "User-agent: *\nDisallow: /blog\n\nUser-agent: GPTBot\nUser-agent: OAI-SearchBot\nAllow: /blog\n\n" +
        "User-agent: OAI-SearchBot\nDisallow: /blog/post\n\nUser-agent: Googlebot\nDisallow: /",
    );
    const allows = robotsAccess(g, "/blog/post?x=1");
    for (const b of BOTS) expect([b.token, allows(b.token)]).toEqual([b.token, isAllowed(g, b.token, "/blog/post?x=1")]);
    expect(allows("OAI-SearchBot")).toBe(false); // the longest rule of the two OAI-SearchBot groups wins
    expect(allows("GPTBot")).toBe(true);
    expect(allows("Applebot")).toBe(false); // Googlebot fallback
    expect(allows("CCBot")).toBe(false);
  });
});

describe("normalizePath", () => {
  it("decodes unreserved escapes and encodes raw non-ASCII", () => {
    expect(normalizePath("/%7Euser")).toBe("/~user");
    expect(normalizePath("/Ħ")).toBe("/%C4%A6");
    expect(normalizePath("/*.pdf$")).toBe("/*.pdf$");
    expect(normalizePath("/bad%zz")).toBe("/bad%zz");
  });
});

describe("analyzeAiCrawlers", () => {
  it("treats a 404 robots.txt as everything allowed", () => {
    const r = analyzeAiCrawlers(PAGE, robots("nope", 404));
    expect(r.robotsTxt).toBe("none");
    expect(r.crawlers.every((c) => c.allowed)).toBe(true);
    // Only the sitemap check fails: no robots.txt declares a sitemap.
    expect(r.findings.map((f) => f.id)).toEqual(["crawlers.sitemap"]);
    expect(r.path).toBe("/blog/post?x=1");
    expect(r.robotsUrl).toBe("https://example.com/robots.txt");
  });

  it("reports a 5xx robots.txt as unreachable and fails both the SEO and the GEO check", () => {
    const r = analyzeAiCrawlers(PAGE, robots("err", 503));
    expect(r.robotsTxt).toBe("unreachable");
    expect(r.crawlers.every((c) => !c.allowed)).toBe(true);
    expect(r.checks.map((c) => [c.id, c.category, c.impact, c.score])).toEqual([
      ["crawlers.robots_reachable", "seo", "high", 0],
      ["crawlers.answer", "geo", "high", 0],
    ]);
    expect(r.checks[0]?.message).toContain("HTTP 503");
  });

  it("treats 429 as unreachable (temporary), not as allow-all", () => {
    const r = analyzeAiCrawlers(
      "https://a.dev/",
      res("slow down", { url: "https://a.dev/robots.txt", status: 429, contentType: "text/plain" }),
    );
    expect(r.robotsTxt).toBe("unreachable");
    expect(r.findings.map((f) => f.id)).toContain("crawlers.robots_reachable");
  });

  it("reports a network error as unreachable", () => {
    const r = analyzeAiCrawlers(PAGE, new AuditError("TIMEOUT", "slow"));
    expect(r.robotsTxt).toBe("unreachable");
    expect(r.checks[0]?.message).toContain("TIMEOUT");
  });

  it("does not score blocked training crawlers", () => {
    const body = ["GPTBot", "ClaudeBot", "Google-Extended", "CCBot", "Applebot-Extended", "meta-externalagent", "Amazonbot"]
      .map((t) => `User-agent: ${t}\nDisallow: /\n`)
      .join("\n")
      .concat("Sitemap: https://example.com/sitemap.xml\n");
    const r = analyzeAiCrawlers(PAGE, robots(body));
    expect(r.blocked.training).toHaveLength(BOTS.filter((b) => b.purpose === "training").length);
    expect(r.blocked.answer).toEqual([]);
    expect(r.blocked.search).toEqual([]);
    expect(r.checks.every((c) => c.score === 1)).toBe(true);
    expect(r.findings).toEqual([]);
  });

  it("scores blocked answer engines by their weight", () => {
    const r = analyzeAiCrawlers(PAGE, robots("User-agent: PerplexityBot\nUser-agent: OAI-SearchBot\nDisallow: /"));
    expect(r.blocked.answer).toEqual(["OAI-SearchBot", "PerplexityBot"]);
    const c = r.checks.find((x) => x.id === "crawlers.answer");
    // Total weight 3 + 2 + 3 + 2 + 2 + 2 + 1 + 1 + 1 = 17. robots.txt blocks OAI-SearchBot (3) and PerplexityBot (2).
    expect(c?.score).toBeCloseTo(12 / 17, 2);
    expect(c?.message).toBe(
      "robots.txt blocks OAI-SearchBot and PerplexityBot: 5 of 17 answer-crawler weight. " +
        "These answer surfaces then cannot use the page: ChatGPT search and Perplexity. " +
        "The weights are a judgement of the reach of each answer surface.",
    );
    expect(c?.fix).toContain("OAI-SearchBot, PerplexityBot");
    expect(c?.fix).toContain("If the block is a licensing decision, keep it: the score only shows the reach that the block costs.");
  });

  it("includes Googlebot and Bingbot in the answer score, because AI Overviews and Copilot use their indexes", () => {
    const r = analyzeAiCrawlers(PAGE, robots("User-agent: Googlebot\nUser-agent: Bingbot\nDisallow: /"));
    expect(r.blocked.search).toEqual(["Googlebot", "Bingbot"]);
    // Applebot has no group, so it obeys the Googlebot group.
    expect(r.blocked.answer).toEqual(["Applebot"]);
    const c = r.checks.find((x) => x.id === "crawlers.answer");
    // robots.txt blocks Googlebot (3), Bingbot (2) and Applebot (2). The allowed weight is 10 of 17.
    expect(c?.score).toBeCloseTo(10 / 17, 2);
    expect(c?.message).toContain("blocks Googlebot, Bingbot and Applebot: 7 of 17 answer-crawler weight");
    expect(c?.message).toContain("Google AI Overviews and AI Mode, Microsoft Copilot and Siri");
    expect(c?.fix).toContain("Allow Googlebot, Bingbot, Applebot");
  });

  it("blocks search crawlers with * and reports them", () => {
    const r = analyzeAiCrawlers(PAGE, robots("User-agent: *\nDisallow: /blog/"));
    expect(r.blocked.search).toEqual(["Googlebot", "Bingbot"]);
    expect(r.checks.find((x) => x.id === "crawlers.search")?.score).toBe(0);
  });
});

describe("bot taxonomy", () => {
  const purposeOf = (token: string) => BOTS.find((b) => b.token === token)?.purpose;

  it("puts each bot in the documented group", () => {
    const groups: Record<string, string[]> = { search: [], answer: [], user: [], training: [] };
    for (const b of BOTS) groups[b.purpose]!.push(b.token);
    expect(groups).toEqual({
      search: ["Googlebot", "Bingbot"],
      answer: [
        "OAI-SearchBot",
        "Claude-SearchBot",
        "PerplexityBot",
        "DuckAssistBot",
        "Meta-WebIndexer",
        "Amzn-SearchBot",
        "Applebot",
      ],
      user: ["ChatGPT-User", "Claude-User", "Perplexity-User", "MistralAI-User", "Meta-ExternalFetcher", "Amzn-User"],
      training: [
        "GPTBot",
        "ClaudeBot",
        "Google-Extended",
        "Applebot-Extended",
        "CCBot",
        "meta-externalagent",
        "Amazonbot",
      ],
    });
  });

  it("marks the bots whose vendors do not say that they obey robots.txt", () => {
    const notObeyed = BOTS.filter((b) => !b.respectsRobots).map((b) => b.token);
    expect(notObeyed).toEqual([
      "Meta-WebIndexer",
      "ChatGPT-User",
      "Perplexity-User",
      "MistralAI-User",
      "Meta-ExternalFetcher",
      "Amzn-User",
      "meta-externalagent",
    ]);
    expect(purposeOf("ChatGPT-User")).toBe("user");
  });

  it("gives the Meta crawlers a neutral note, because Meta does not say clearly that they obey robots.txt", () => {
    for (const token of ["Meta-WebIndexer", "meta-externalagent"]) {
      expect(BOTS.find((b) => b.token === token)?.note).toContain("does not say clearly that the crawler obeys it");
    }
  });

  it("classifies the Amazon bots as Amazon documents them", () => {
    expect(BOTS.find((b) => b.token === "Amzn-SearchBot")).toMatchObject({ purpose: "answer", respectsRobots: true });
    expect(BOTS.find((b) => b.token === "Amzn-SearchBot")?.note).toContain("does not use this crawler to train AI models");
    expect(BOTS.find((b) => b.token === "Amazonbot")).toMatchObject({ purpose: "training", respectsRobots: true });
    expect(BOTS.find((b) => b.token === "Amzn-User")).toMatchObject({ purpose: "user", respectsRobots: false });
    expect(ANSWER_CRAWLERS["Amzn-SearchBot"]).toMatchObject({ weight: 1, surface: "Alexa and Amazon search" });
  });

  it("marks Claude-User as a user fetcher that obeys robots.txt, as Anthropic documents", () => {
    const claude = BOTS.find((b) => b.token === "Claude-User");
    expect(claude).toMatchObject({ purpose: "user", respectsRobots: true });
    expect(claude?.note).toContain("Anthropic says that it obeys robots.txt");
  });

  it("gives each user fetcher a note with the robots.txt statement of its vendor", () => {
    const notes = Object.fromEntries(BOTS.filter((b) => b.purpose === "user").map((b) => [b.token, b.note]));
    expect(notes["ChatGPT-User"]).toContain("may not apply");
    expect(notes["Perplexity-User"]).toContain("generally ignores robots.txt");
    expect(notes["Meta-ExternalFetcher"]).toContain("can bypass robots.txt");
    expect(notes["MistralAI-User"]).toContain("does not say clearly");
    expect(notes["Amzn-User"]).toContain("may not obey all robots.txt rules");
  });

  it("labels Google-Extended as Gemini training and grounding, and Bingbot as a source for Microsoft Copilot", () => {
    expect(BOTS.find((b) => b.token === "Google-Extended")?.note).toContain("Gemini training and grounding");
    expect(BOTS.find((b) => b.token === "Bingbot")?.note).toContain("Microsoft Copilot");
  });

  it("reports blocked user fetchers but does not score them", () => {
    const users = BOTS.filter((b) => b.purpose === "user").map((b) => b.token);
    const body = `${users.map((t) => `User-agent: ${t}`).join("\n")}\nDisallow: /\n`;
    const r = analyzeAiCrawlers(PAGE, robots(body));
    expect(r.blocked.user).toEqual(users);
    expect(r.blocked.answer).toEqual([]);
    expect(r.checks.find((c) => c.id === "crawlers.answer")?.score).toBe(1);
    expect(r.checks.find((c) => c.id === "crawlers.search")?.score).toBe(1);
    expect(r.findings.map((f) => f.id)).not.toContain("crawlers.answer");
    expect(r.note).toBe(USER_FETCHERS_NOTE);
    expect(r.note).toContain("Anthropic says that Claude-User obeys robots.txt");
    expect(r.note).toContain("robots.txt rules may not apply to ChatGPT-User");
  });

  it("gives each answer crawler the weight of ANSWER_BOT_WEIGHTS", () => {
    expect(ANSWER_BOT_WEIGHTS).toEqual({
      Googlebot: 3,
      Bingbot: 2,
      "OAI-SearchBot": 3,
      PerplexityBot: 2,
      "Claude-SearchBot": 2,
      Applebot: 2,
      "Meta-WebIndexer": 1,
      DuckAssistBot: 1,
      "Amzn-SearchBot": 1,
    });
    expect(Object.values(ANSWER_BOT_WEIGHTS).reduce((a, b) => a + b, 0)).toBe(17);
    const scored = BOTS.filter((b) => b.purpose === "answer" || b.purpose === "search").map((b) => b.token).sort();
    expect(Object.keys(ANSWER_BOT_WEIGHTS).sort()).toEqual(scored);
    for (const a of Object.values(ANSWER_CRAWLERS)) {
      expect(a.surface).not.toBe("");
      expect(a.reason).not.toBe("");
    }
  });

  it("puts the weight in each crawler entry, with 0 for the user and training groups", () => {
    const r = analyzeAiCrawlers(PAGE, robots("User-agent: *\nAllow: /"));
    for (const c of r.crawlers) expect(c.weight).toBe(ANSWER_BOT_WEIGHTS[c.token] ?? 0);
    for (const c of r.crawlers) if (c.purpose === "user" || c.purpose === "training") expect(c.weight).toBe(0);
  });

  it("lowers the score less for a block on DuckAssistBot than for a block on OAI-SearchBot", () => {
    const duck = analyzeAiCrawlers(PAGE, robots("User-agent: DuckAssistBot\nUser-agent: Meta-WebIndexer\nDisallow: /"));
    expect(duck.blocked.answer).toEqual(["DuckAssistBot", "Meta-WebIndexer"]);
    expect(duck.checks.find((c) => c.id === "crawlers.answer")?.score).toBe(0.88); // 15 / 17, rounded to 2 decimals
    const oai = analyzeAiCrawlers(PAGE, robots("User-agent: OAI-SearchBot\nDisallow: /"));
    expect(oai.checks.find((c) => c.id === "crawlers.answer")?.score).toBeCloseTo(14 / 17, 2);
  });

  it("computes the weighted share, and gives 1 when no answer bot has a weight", () => {
    const e = (allowed: boolean, weight: number) => ({ allowed, weight });
    expect(answerShare([e(true, 3), e(false, 1)])).toBe(0.75);
    expect(answerShare([e(false, 0)])).toBe(1);
  });

  it("mentions Microsoft Copilot in the fix when Bingbot is blocked", () => {
    const r = analyzeAiCrawlers(PAGE, robots("User-agent: Bingbot\nDisallow: /"));
    const c = r.checks.find((x) => x.id === "crawlers.search");
    expect(c?.score).toBe(0.5);
    expect(c?.fix).toContain("Microsoft Copilot");
    const g = analyzeAiCrawlers(PAGE, robots("User-agent: Googlebot\nDisallow: /"));
    expect(g.checks.find((x) => x.id === "crawlers.search")?.fix).not.toContain("ChatGPT search");
  });
});

describe("Applebot falls back to the Googlebot group", () => {
  it("uses the Googlebot group when robots.txt has no Applebot group", () => {
    const g = parseRobots("User-agent: *\nAllow: /\n\nUser-agent: Googlebot\nDisallow: /blog");
    expect(isAllowed(g, "Applebot", "/blog/post")).toBe(false);
    expect(isAllowed(g, "Applebot", "/other")).toBe(true);
  });

  it("prefers an Applebot group to the Googlebot group", () => {
    const g = parseRobots("User-agent: Googlebot\nDisallow: /\n\nUser-agent: Applebot\nAllow: /");
    expect(isAllowed(g, "Applebot", "/blog")).toBe(true);
  });

  it("uses the * group when robots.txt has no Applebot and no Googlebot group", () => {
    const g = parseRobots("User-agent: *\nDisallow: /blog");
    expect(isAllowed(g, "Applebot", "/blog")).toBe(false);
  });

  it("does not give the fallback to Applebot-Extended or to other bots", () => {
    const g = parseRobots("User-agent: *\nAllow: /\n\nUser-agent: Googlebot\nDisallow: /");
    expect(isAllowed(g, "Applebot-Extended", "/x")).toBe(true);
    expect(isAllowed(g, "Bingbot", "/x")).toBe(true);
  });

  it("does not read inherited object keys as fallback agents", () => {
    const g = parseRobots("User-agent: *\nAllow: /\n\nUser-agent: function Object() { [native code] }\nDisallow: /");
    expect(isAllowed(g, "constructor", "/x")).toBe(true);
  });

  it("reports Applebot as blocked when only Googlebot is blocked", () => {
    const r = analyzeAiCrawlers(PAGE, robots("User-agent: Googlebot\nDisallow: /"));
    expect(r.blocked.answer).toEqual(["Applebot"]);
    expect(r.blocked.search).toEqual(["Googlebot"]);
  });
});

describe("sitemap check", () => {
  it("passes when robots.txt declares a sitemap, and lists the URLs", () => {
    const r = analyzeAiCrawlers(
      PAGE,
      robots("User-agent: *\nSitemap: https://example.com/a.xml\nAllow: /\nsitemap: https://example.com/b.xml"),
    );
    const c = r.checks.find((x) => x.id === "crawlers.sitemap");
    expect(c).toMatchObject({ category: "seo", impact: "low", score: 1 });
    expect(r.sitemaps).toEqual(["https://example.com/a.xml", "https://example.com/b.xml"]);
    expect(r.sitemapCount).toBe(2);
  });

  it("fails when robots.txt has no Sitemap line", () => {
    const r = analyzeAiCrawlers(PAGE, robots("User-agent: *\nAllow: /"));
    const c = r.checks.find((x) => x.id === "crawlers.sitemap");
    expect(c?.score).toBe(0);
    expect(c?.fix).toContain("Sitemap:");
    expect(r.sitemaps).toEqual([]);
  });

  it("fails when no Sitemap line has an absolute http(s) URL", () => {
    const r = analyzeAiCrawlers(PAGE, robots("Sitemap: /sitemap.xml\nSitemap: ftp://example.com/s.xml"));
    expect(r.checks.find((x) => x.id === "crawlers.sitemap")?.message).toContain("absolute");
    expect(r.sitemapCount).toBe(0);
  });

  it(`reports a maximum of ${MAX_SITEMAPS_REPORTED} URLs, removes duplicates and counts all of them`, () => {
    const lines = Array.from({ length: 25 }, (_, i) => `Sitemap: https://example.com/s${i}.xml`);
    lines.push("Sitemap: https://example.com/s0.xml");
    const r = analyzeAiCrawlers(PAGE, robots(lines.join("\n")));
    expect(r.sitemaps).toHaveLength(MAX_SITEMAPS_REPORTED);
    expect(r.sitemapCount).toBe(25);
  });

  it("does not split User-agent lines into separate groups", () => {
    const g = parseRobots("User-agent: GPTBot\nSitemap: https://example.com/s.xml\nUser-agent: CCBot\nDisallow: /");
    expect(g).toHaveLength(1);
    expect(g[0]?.agents).toEqual(["gptbot", "ccbot"]);
  });

  it("does not add the sitemap check while robots.txt is unreachable", () => {
    const r = analyzeAiCrawlers(PAGE, robots("err", 503));
    expect(r.checks.map((c) => c.id)).not.toContain("crawlers.sitemap");
  });
});

describe("content signals", () => {
  it("parses the values of one line", () => {
    expect({ ...parseContentSignal("search=yes, ai-train=no, ai-input=yes") }).toEqual({
      search: "yes",
      "ai-train": "no",
      "ai-input": "yes",
    });
  });

  it("ignores pairs that are not token=token and changes case to lowercase", () => {
    expect({ ...parseContentSignal("Search=YES, junk, =no, ai-train=, a b=c, ai-input = no") }).toEqual({
      search: "yes",
      "ai-input": "no",
    });
  });

  it("puts a line in a user-agent group on that group, and a line before all groups on global", () => {
    const f = parseRobotsFile(
      [
        "Content-Signal: search=yes",
        "User-agent: *",
        "Content-Signal: search=yes, ai-train=no",
        "Allow: /",
        "",
        "User-agent: GPTBot",
        "Content-Signal: ai-train=no",
        "User-agent: CCBot",
        "Content-Signal: ai-input=no",
        "Disallow: /",
      ].join("\n"),
    );
    expect(f.contentSignals).not.toBeNull();
    expect({ ...f.contentSignals!.global }).toEqual({ search: "yes" });
    expect(f.contentSignals!.groups.map((g) => ({ agents: g.agents, signals: { ...g.signals } }))).toEqual([
      { agents: ["*"], signals: { search: "yes", "ai-train": "no" } },
      { agents: ["gptbot", "ccbot"], signals: { "ai-train": "no", "ai-input": "no" } },
    ]);
    // The Content-Signal line does not split the GPTBot and CCBot lines.
    expect(f.groups).toHaveLength(2);
  });

  it("is null without Content-Signal lines, and ai-train=no or ai-input=yes adds no check", () => {
    const plain = analyzeAiCrawlers(PAGE, robots("User-agent: *\nAllow: /"));
    expect(plain.contentSignals).toBeNull();
    const signed = analyzeAiCrawlers(
      PAGE,
      robots("Content-Signal: ai-train=no\nUser-agent: *\nContent-Signal: search=yes, ai-train=no, ai-input=yes\nAllow: /"),
    );
    expect(signed.contentSignals?.groups).toHaveLength(1);
    expect({ ...signed.contentSignals?.global }).toEqual({ "ai-train": "no" });
    expect(signed.checks).toEqual(plain.checks);
    expect(signed.checks.map((c) => c.id)).not.toContain("crawlers.content_signal");
  });

  it.each([
    ["global", "Content-Signal: ai-input=no\nUser-agent: *\nAllow: /", ["global"]],
    ["the * group", "User-agent: *\nContent-Signal: search=yes, ai-input=no\nAllow: /", ["*"]],
    ["an answer-bot group", "User-agent: OAI-SearchBot\nContent-Signal: ai-input=no\nAllow: /", ["oai-searchbot"]],
    ["the Googlebot group", "User-agent: Googlebot\nContent-Signal: ai-input=no\nAllow: /", ["googlebot"]],
  ])("adds crawlers.content_signal when ai-input=no is in %s", (_, body, where) => {
    const r = analyzeAiCrawlers(PAGE, robots(body));
    const c = r.checks.find((x) => x.id === "crawlers.content_signal");
    expect(c).toMatchObject({ category: "geo", impact: "medium", score: AI_INPUT_NO_SCORE });
    expect(AI_INPUT_NO_SCORE).toBe(0.5);
    expect(c?.message).toContain("not to use its content as input for answers");
    expect(c?.message).toContain("No answer engine has said that it obeys Content-Signal");
    expect(c?.fix).toContain("ai-input=no");
    expect(r.findings.map((f) => f.id)).toContain("crawlers.content_signal");
    expect(aiInputDenials(r.contentSignals)).toEqual(where);
  });

  it("ignores ai-input=no in the group of a crawler that is not an answer engine", () => {
    const r = analyzeAiCrawlers(PAGE, robots("User-agent: GPTBot\nContent-Signal: ai-input=no\nDisallow: /"));
    expect(r.checks.map((c) => c.id)).not.toContain("crawlers.content_signal");
  });

  it("treats keys such as __proto__ and constructor as ordinary keys", () => {
    const v = parseContentSignal("__proto__=yes, constructor=no");
    expect(Object.keys(v)).toEqual(["__proto__", "constructor"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("parses a long hostile line in linear time", () => {
    const file = (n: number) => `User-agent: *\nContent-Signal: ${"a=, ".repeat(n)}${"=".repeat(n)}${" ".repeat(n)}x\n`;
    expect(growthRatio(file, parseRobotsFile, 10_000)).toBeLessThan(LINEAR);
  });
});

// Firewall and CDN probe

const page = (body: string, over: Partial<FetchResult> = {}) => res(body, { url: PAGE, ...over });
const OK_PAGE = "<!doctype html><html><head><title>Post</title></head><body>Hello</body></html>";
const CHALLENGE = "<!DOCTYPE html><html><head><title>Security check</title></head><body><div id=captcha></div></body></html>";

describe("classifyBotResponse", () => {
  const baseline = page(OK_PAGE);

  it("classifies the same page as ok", () => {
    expect(classifyBotResponse(baseline, page(OK_PAGE)).outcome).toBe("ok");
  });

  it.each([401, 402, 403])("classifies HTTP %i as blocked", (status) => {
    expect(classifyBotResponse(baseline, page("denied", { status })).outcome).toBe("blocked");
  });

  it("gives unknown for HTTP 503 without a challenge page, because the server can be busy", () => {
    const r = classifyBotResponse(baseline, page("Service Unavailable", { status: 503 }));
    expect(r.outcome).toBe("unknown");
    expect(r.reason).toContain("503");
  });

  it("classifies HTTP 503 with a challenge page as blocked", () => {
    expect(classifyBotResponse(baseline, page("<html></html>", { status: 503, cfMitigated: "challenge" })).outcome).toBe(
      "blocked",
    );
    expect(classifyBotResponse(baseline, page(CHALLENGE, { status: 503 })).outcome).toBe("blocked");
  });

  it("gives the pay-per-crawl reason for HTTP 402", () => {
    expect(classifyBotResponse(baseline, page("pay", { status: 402 }))).toEqual({
      outcome: "blocked",
      reason: "HTTP 402: pay-per-crawl",
    });
  });

  it("gives unknown for HTTP 429, because a rate limit is not a bot block", () => {
    const r = classifyBotResponse(baseline, page("slow down", { status: 429 }));
    expect(r.outcome).toBe("unknown");
    expect(r.reason).toContain("429");
  });

  it("classifies a cf-mitigated challenge as blocked, also with HTTP 200", () => {
    expect(classifyBotResponse(baseline, page("<html></html>", { cfMitigated: "challenge" })).outcome).toBe("blocked");
  });

  it.each(["Just a moment...", "Attention Required! | Cloudflare", "Please solve the CAPTCHA"])(
    "classifies a challenge page with %s as blocked",
    (title) => {
      const body = `<!doctype html><html><head><title>${title}</title></head></html>`;
      expect(classifyBotResponse(baseline, page(body)).outcome).toBe("blocked");
      expect(isChallengePage(page(body))).toBe(true);
    },
  );

  it("does not see a challenge in a body that is not HTML or has the marker after the first 2 KB", () => {
    expect(classifyBotResponse(baseline, page("Just a moment", { contentType: "text/plain" })).outcome).toBe("ok");
    const late = `<!doctype html><html><body>${"x".repeat(3000)} captcha</body></html>`;
    expect(classifyBotResponse(baseline, page(late)).outcome).toBe("ok");
  });

  it("does not see a challenge when the normal page has the same text", () => {
    const withCaptcha = "<!doctype html><html><head><script src=/recaptcha.js></script></head></html>";
    expect(classifyBotResponse(page(withCaptcha), page(withCaptcha)).outcome).toBe("ok");
  });

  it("gives unknown when the bot request fails with an AuditError", () => {
    const r = classifyBotResponse(baseline, new AuditError("TIMEOUT", "slow"));
    expect(r.outcome).toBe("unknown");
    expect(r.reason).toContain("TIMEOUT");
  });

  it("gives unknown when the normal request fails, is not 2xx or is a challenge", () => {
    const bot = page("denied", { status: 403 });
    expect(classifyBotResponse(new AuditError("NETWORK_ERROR", "x"), bot).outcome).toBe("unknown");
    expect(classifyBotResponse(page("denied", { status: 403 }), bot).outcome).toBe("unknown");
    expect(classifyBotResponse(page(OK_PAGE, { cfMitigated: "challenge" }), bot).outcome).toBe("unknown");
  });

  it("gives unknown for another status, for example 404", () => {
    expect(classifyBotResponse(baseline, page("nope", { status: 404 })).outcome).toBe("unknown");
  });
});

function probeOf(outcomes: Array<"ok" | "blocked" | "unknown">): BotProbe {
  const baseline = page(OK_PAGE);
  const bots = outcomes.map((o) =>
    o === "ok" ? page(OK_PAGE) : o === "blocked" ? page("denied", { status: 403 }) : new AuditError("TIMEOUT", "slow"),
  );
  return buildBotProbe(PAGE, baseline, bots);
}

describe("analyzeBotProbe", () => {
  it("passes when no bot is blocked", () => {
    const c = analyzeBotProbe(probeOf(["ok", "ok", "ok"]));
    expect(c).toMatchObject({ id: "crawlers.firewall", category: "geo", impact: "high", score: 1 });
    expect(c.message).toContain(FIREWALL_NOTE);
    expect(c.message).toContain(FIREWALL_SCORE_NOTE);
  });

  it("gives partial credit for the share of bots that are not blocked", () => {
    const c = analyzeBotProbe(probeOf(["blocked", "ok", "blocked"]));
    expect(c.score).toBeCloseTo(1 / 3);
    expect(c.message).toContain("OAI-SearchBot, PerplexityBot");
    expect(c.fix).toContain("OAI-SearchBot, PerplexityBot");
    expect(c.message).toContain("IP address");
  });

  it("does not lower the score for unknown outcomes, and names them", () => {
    const c = analyzeBotProbe(probeOf(["unknown", "ok", "blocked"]));
    expect(c.score).toBeCloseTo(2 / 3);
    expect(c.message).toContain("no conclusion for OAI-SearchBot");
  });

  it("says that it could not compare when all outcomes are unknown", () => {
    const c = analyzeBotProbe(probeOf(["unknown", "unknown", "unknown"]));
    expect(c.score).toBe(1);
    expect(c.message).toContain("could not compare");
  });

  it("adds the check and the firewall field to the robots.txt report", () => {
    const probe = probeOf(["blocked", "ok", "ok"]);
    const r = analyzeAiCrawlers(PAGE, robots("User-agent: *\nAllow: /"), probe);
    expect(r.firewall).toBe(probe);
    expect(r.checks.find((c) => c.id === "crawlers.firewall")?.score).toBeCloseTo(2 / 3);
    expect(r.findings.map((f) => f.id)).toContain("crawlers.firewall");
    expect(analyzeAiCrawlers(PAGE, robots("")).firewall).toBeUndefined();
  });
});

describe("probeBotAccess", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubByAgent(impl: (ua: string) => Response | Promise<Response>) {
    const calls: Array<{ url: string; ua: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const ua = (init?.headers as Record<string, string>)["user-agent"] ?? "";
        calls.push({ url: String(input), ua });
        return impl(ua);
      }),
    );
    return calls;
  }

  it("fetches the page once with the normal user agent and once for each bot", async () => {
    const calls = stubByAgent(() => new Response(OK_PAGE, { headers: { "content-type": "text/html" } }));
    const probe = await probeBotAccess(PAGE);
    expect(calls.map((c) => c.ua).sort()).toEqual([USER_AGENT, ...PROBE_USER_AGENTS.map((b) => b.userAgent)].sort());
    expect(probe.baseline).toEqual({ status: 200 });
    expect(probe.bots.map((b) => b.outcome)).toEqual(["ok", "ok", "ok"]);
    expect(probe.note).toBe(FIREWALL_NOTE);
  });

  it("finds a block by status and a challenge page", async () => {
    stubByAgent((ua) => {
      if (ua.includes("OAI-SearchBot")) return new Response("denied", { status: 403 });
      if (ua.includes("PerplexityBot")) return new Response(CHALLENGE, { headers: { "content-type": "text/html" } });
      if (ua.includes("Claude-SearchBot")) return new Response("<html></html>", { headers: { "cf-mitigated": "challenge" } });
      return new Response(OK_PAGE, { headers: { "content-type": "text/html" } });
    });
    const probe = await probeBotAccess(PAGE);
    expect(probe.bots.map((b) => [b.token, b.outcome])).toEqual([
      ["OAI-SearchBot", "blocked"],
      ["Claude-SearchBot", "blocked"],
      ["PerplexityBot", "blocked"],
    ]);
  });

  it("does not probe Googlebot: a firewall correctly blocks a Googlebot from other IP addresses", async () => {
    expect(PROBE_USER_AGENTS.map((b) => b.token)).toEqual(["OAI-SearchBot", "Claude-SearchBot", "PerplexityBot"]);
    const calls = stubByAgent(() => new Response(OK_PAGE, { headers: { "content-type": "text/html" } }));
    await probeBotAccess(PAGE);
    expect(calls).toHaveLength(4);
    expect(calls.some((c) => c.ua.includes("Googlebot"))).toBe(false);
  });

  it("never throws: a failed bot request gives unknown, and a failed normal request gives unknown for all bots", async () => {
    stubByAgent((ua) => {
      if (ua.includes("PerplexityBot")) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
      return new Response(OK_PAGE, { headers: { "content-type": "text/html" } });
    });
    const probe = await probeBotAccess(PAGE);
    expect(probe.bots.find((b) => b.token === "PerplexityBot")).toMatchObject({ outcome: "unknown", status: null });

    stubByAgent((ua) => {
      if (ua === USER_AGENT) throw new TypeError("fetch failed");
      return new Response("denied", { status: 403 });
    });
    const failed = await probeBotAccess(PAGE);
    expect(failed.baseline).toEqual({ status: null, error: "NETWORK_ERROR" });
    expect(failed.bots.every((b) => b.outcome === "unknown")).toBe(true);
  });

  it("does not throw for a URL that is not valid", async () => {
    const probe = await probeBotAccess("ftp://example.com/");
    expect(probe.baseline.error).toBe("INVALID_URL");
    expect(probe.bots.every((b) => b.outcome === "unknown")).toBe(true);
  });

  it("reads only the start of a large page", async () => {
    const big = `${OK_PAGE}${"x".repeat(PROBE_FETCH.maxBytes * 2)}`;
    stubByAgent(() => new Response(big, { headers: { "content-type": "text/html" } }));
    const probe = await probeBotAccess(PAGE);
    expect(probe.bots.every((b) => b.outcome === "ok")).toBe(true);
  });

  it("uses the context of the call: a blocked private address gives unknown", async () => {
    const calls = stubByAgent(() => new Response(OK_PAGE));
    const probe = await probeBotAccess("http://10.0.0.1/", { blockPrivateNetworks: true });
    expect(calls).toEqual([]);
    expect(probe.baseline.error).toBe("BLOCKED_ADDRESS");
  });
});

describe("checkAiCrawlers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns the robots.txt report with the firewall probe and its check", async () => {
    const robotsBody = "User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\nContent-Signal: ai-train=no";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const ua = (init?.headers as Record<string, string>)["user-agent"] ?? "";
        if (url.pathname === "/robots.txt") return new Response(robotsBody, { headers: { "content-type": "text/plain" } });
        if (ua.includes("PerplexityBot")) return new Response("denied", { status: 403 });
        return new Response(OK_PAGE, { headers: { "content-type": "text/html" } });
      }),
    );
    const r = await checkAiCrawlers(PAGE);
    expect(r.robotsTxt).toBe("found");
    expect(r.sitemaps).toEqual(["https://example.com/sitemap.xml"]);
    expect(r.contentSignals?.groups[0]?.agents).toEqual(["*"]);
    expect(r.firewall?.bots.find((b) => b.token === "PerplexityBot")?.outcome).toBe("blocked");
    expect(r.checks.map((c) => c.id)).toEqual([
      "crawlers.search",
      "crawlers.answer",
      "crawlers.sitemap",
      "crawlers.firewall",
    ]);
    expect(r.checks.find((c) => c.id === "crawlers.firewall")?.score).toBeCloseTo(2 / 3);
  });
});
