/**
 * The `check` subcommand: the argument parser and the threshold logic as pure functions, and the built
 * CLI (dist/index.js) against a local HTTP server. The CLI tests skip when dist/ does not have
 * the subcommand (run `npm run build` first).
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CheckUsageError,
  cliSiteDeadline,
  evaluate,
  exitCodeOf,
  pageOutcomeOf,
  parseCheckArgs,
  parseCrawl,
  parseThreshold,
  runCheck,
  summaryLine,
  summaryMarkdown,
  type UrlOutcome,
} from "../src/cli/check.js";
import { AuditError } from "../src/http.js";
import type { UrlRules } from "../src/crawl/url-rules.js";
import type { GeoScoreReport } from "../src/tools/geo-score.js";
import type { GeoScoreSiteReport, SitePage } from "../src/tools/geo-score-site.js";
import { fixture } from "./helpers.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIN = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const built = existsSync(fileURLToPath(new URL("../dist/cli/check.js", import.meta.url)));

/** A report with only the fields that the check command and renderMarkdown read. */
function fakeReport(over: { geo?: number; seo?: number; score?: number | null; status?: number } = {}): GeoScoreReport {
  const partial = over.score === null;
  return {
    url: "https://example.com/",
    finalUrl: "https://example.com/",
    score: partial ? null : (over.score ?? 70),
    grade: partial ? null : "C",
    breakdown: partial ? null : { geo: over.geo ?? 60, seo: over.seo ?? 80 },
    access: { credit: 1, blockers: [] },
    geoBasis: [],
    geoConfidence: partial ? null : "normal",
    fetchedAs: "default",
    note: "A heuristic score.",
    summary: { passed: 1, failed: 0, checks: 1 },
    fixes: [],
    page: {
      title: null,
      wordCount: 0,
      schemaTypes: [],
      llmsTxt: false,
      answerBotsBlocked: [],
      firewallBlocked: [],
      clientRendered: false,
      pageType: null,
      pageTypeReason: null,
    },
    pageError: partial ? { code: "HTTP_ERROR", message: "HTTP 404", status: over.status ?? 404 } : null,
    llmsLinks: null,
    checks: [],
  } as unknown as GeoScoreReport;
}

describe("parseThreshold", () => {
  it("accepts numbers from 0 to 100", () => {
    expect(parseThreshold("min-geo", "0")).toBe(0);
    expect(parseThreshold("min-geo", " 55.5 ")).toBe(55.5);
    expect(parseThreshold("min-geo", "100")).toBe(100);
    expect(parseThreshold("min-geo", undefined)).toBeUndefined();
  });

  it.each(["", "-1", "101", "abc", "NaN", "Infinity", "0x10", "1e1", "+5", "100.5"])("rejects %j", (raw) => {
    expect(() => parseThreshold("min-geo", raw)).toThrow(CheckUsageError);
  });
});

describe("parseCheckArgs", () => {
  it("reads URLs, thresholds and flags", () => {
    const parsed = parseCheckArgs([
      "https://a.example/",
      "--min-geo",
      "50",
      "--min-seo=70",
      "--min-score",
      "60",
      "--json",
      "--allow-partial",
      "--summary",
      "out.md",
      "https://b.example/",
    ]);
    expect(parsed).toEqual({
      help: false,
      options: {
        urls: ["https://a.example/", "https://b.example/"],
        minGeo: 50,
        minSeo: 70,
        minScore: 60,
        json: true,
        allowPartial: true,
        blockPrivateNetworks: false,
        summaryFile: "out.md",
      },
    });
  });

  it("lets audits reach private networks by default and blocks them with --block-private-networks", () => {
    const open = parseCheckArgs(["localhost:3000"]);
    const blocked = parseCheckArgs(["localhost:3000", "--block-private-networks"]);
    expect(open.help === false && open.options.blockPrivateNetworks).toBe(false);
    expect(blocked.help === false && blocked.options.blockPrivateNetworks).toBe(true);
  });

  it("treats each argument after -- as a URL", () => {
    const parsed = parseCheckArgs(["--min-geo", "1", "--", "https://a.example/"]);
    expect(parsed.help === false && parsed.options.urls).toEqual(["https://a.example/"]);
  });

  it("returns help for -h and --help", () => {
    expect(parseCheckArgs(["-h"])).toEqual({ help: true });
    expect(parseCheckArgs(["--help", "https://a.example/"])).toEqual({ help: true });
  });

  it.each([
    [[], /one or more URLs/],
    [["https://a.example/", "--min-geo", "200"], /--min-geo/],
    [["https://a.example/", "--unknown"], /unknown/i],
    [["https://a.example/", "--allow-private-networks", "--block-private-networks"], /not the two together/],
    [["https://a.example/", "--summary", " "], /--summary/],
    [["https://a.example/", "--crawl", "0"], /--crawl/],
  ])("rejects %j", (argv, message) => {
    expect(() => parseCheckArgs(argv)).toThrow(message);
  });

  it("reads --crawl", () => {
    const parsed = parseCheckArgs(["https://a.example/", "--crawl", "5"]);
    expect(parsed.help === false && parsed.options.crawl).toBe(5);
    const single = parseCheckArgs(["https://a.example/"]);
    expect(single.help === false && single.options.crawl).toBeUndefined();
  });
});

describe("cliSiteDeadline", () => {
  it("gives 15 s for each page, a maximum of 10 minutes", () => {
    expect(cliSiteDeadline(1)).toBe(15_000);
    expect(cliSiteDeadline(10)).toBe(150_000);
    expect(cliSiteDeadline(50)).toBe(600_000);
  });
});

describe("parseCrawl", () => {
  it("accepts whole numbers of 1 or more, without a maximum", () => {
    expect(parseCrawl("1")).toBe(1);
    expect(parseCrawl(" 50 ")).toBe(50);
    expect(parseCrawl("2000")).toBe(2000);
  });

  it.each(["", "0", "2.5", "-1", "abc", "1e1", "99999999999999999"])("rejects %j", (raw) => {
    expect(() => parseCrawl(raw)).toThrow(CheckUsageError);
  });
});

describe("evaluate", () => {
  it("passes when no threshold is given", () => {
    expect(evaluate(fakeReport({ geo: 1, seo: 1, score: 1 }), {})).toEqual({ status: "PASS", reasons: [] });
  });

  it("passes when each score is equal to or more than its minimum", () => {
    expect(evaluate(fakeReport({ geo: 50, seo: 70, score: 60 }), { minGeo: 50, minSeo: 70, minScore: 60 }).status).toBe("PASS");
  });

  it("fails and gives one reason for each score below its minimum", () => {
    const v = evaluate(fakeReport({ geo: 40, seo: 65, score: 60 }), { minGeo: 50, minSeo: 70, minScore: 60 });
    expect(v.status).toBe("FAIL");
    expect(v.reasons).toEqual(["GEO 40 is below 50", "SEO 65 is below 70"]);
  });

  it("fails a partial report, also with no thresholds", () => {
    expect(evaluate(fakeReport({ score: null }), {})).toEqual({ status: "FAIL", reasons: ["partial report (HTTP_ERROR 404)"] });
  });

  it("passes a partial report with allowPartial and ignores the thresholds", () => {
    expect(evaluate(fakeReport({ score: null }), { minGeo: 90 }, true)).toEqual({ status: "PASS", reasons: [] });
  });
});

describe("summaryLine, summaryMarkdown and exitCodeOf", () => {
  const t = { minGeo: 50 };
  const pass: UrlOutcome = { url: "https://a.example/", report: fakeReport({ geo: 60 }), verdict: { status: "PASS", reasons: [] } };
  const fail: UrlOutcome = {
    url: "https://b.example/x|y",
    report: fakeReport({ geo: 40 }),
    verdict: { status: "FAIL", reasons: ["GEO 40 is below 50"] },
  };
  const partial: UrlOutcome = {
    url: "https://c.example/",
    report: fakeReport({ score: null, status: 403 }),
    verdict: { status: "FAIL", reasons: ["partial report (HTTP_ERROR 403)"] },
  };
  const error: UrlOutcome = { url: "https://d.example/", error: { code: "NETWORK_ERROR", message: "unreachable" } };

  it("marks a low-confidence GEO score in the line and in the table", () => {
    const low: UrlOutcome = {
      url: "https://e.example/",
      report: { ...fakeReport({ geo: 100 }), geoConfidence: "low" },
      verdict: { status: "PASS", reasons: [] },
    };
    expect(summaryLine(low, t)).toBe("PASS https://e.example/ GEO 100 (min 50) (low confidence) SEO 80 Overall 70");
    expect(summaryMarkdown([low], t)).toContain("| https://e.example/ | 100 (min 50) (low confidence) |");
    expect(summaryLine(pass, t)).not.toContain("low confidence");
  });

  it("writes one line for each result", () => {
    expect(summaryLine(pass, t)).toBe("PASS https://a.example/ GEO 60 (min 50) SEO 80 Overall 70");
    expect(summaryLine(fail, t)).toBe("FAIL https://b.example/x|y GEO 40 (min 50) SEO 80 Overall 70 - GEO 40 is below 50");
    expect(summaryLine(partial, t)).toBe("FAIL https://c.example/ not scored (partial report: HTTP_ERROR 403)");
    expect(summaryLine(error, t)).toBe("ERROR https://d.example/ NETWORK_ERROR: unreachable");
  });

  it("writes a table row and a details block for each result", () => {
    const md = summaryMarkdown([pass, fail, partial, error], t);
    expect(md).toContain("| URL | GEO | SEO | Overall | Result |");
    expect(md).toContain("| https://a.example/ | 60 (min 50) | 80 | 70 (C) | PASS |");
    expect(md).toContain("| https://b.example/x\\|y | 40 (min 50) | 80 | 70 (C) | FAIL |");
    expect(md).toContain("| https://c.example/ | - | - | - | FAIL (partial) |");
    expect(md).toContain("| https://d.example/ | - | - | - | ERROR (NETWORK_ERROR) |");
    expect(md.match(/<details>/g)).toHaveLength(4);
    expect(md).toContain("<details><summary>PASS https://a.example/</summary>\n\n# GEO readiness: 60/100");
  });

  it("gives 0 when all pass, 1 when one fails and 2 when an audit did not run", () => {
    expect(exitCodeOf([pass])).toBe(0);
    expect(exitCodeOf([pass, fail])).toBe(1);
    expect(exitCodeOf([pass, partial])).toBe(1);
    expect(exitCodeOf([fail, error])).toBe(2);
  });
});

/** A site page with only the fields that the check command reads. */
function sitePage(path: string, over: Partial<SitePage> = {}): SitePage {
  return {
    url: `https://site.example${path}`,
    pageType: "other",
    geo: 60,
    seo: 80,
    score: 70,
    grade: "C",
    geoConfidence: "normal",
    topFixes: [],
    error: null,
    ...over,
  };
}

function fakeSiteReport(pages: SitePage[]): GeoScoreSiteReport {
  return {
    site: {
      origin: "https://site.example",
      startUrl: pages[0]?.url ?? "https://site.example/",
      pagesAudited: pages.length,
      pagesFailed: pages.filter((p) => p.score === null).length,
      source: "sitemap",
      sitemaps: ["https://site.example/sitemap.xml"],
      truncated: false,
      notes: [],
    },
    averages: { geo: 60, seo: 80, overall: 70, lowConfidencePages: 0, grades: { A: 0, B: 0, C: pages.length, D: 0, F: 0 } },
    siteFixes: [],
    recurringFixes: [],
    pages,
    note: "A heuristic score.",
  };
}

describe("pageOutcomeOf", () => {
  it("applies the thresholds to a site page", () => {
    const o = pageOutcomeOf(sitePage("/", { geo: 40 }), { minGeo: 50 }, false);
    expect(o).toMatchObject({ verdict: { status: "FAIL", reasons: ["GEO 40 is below 50"] } });
  });

  it("fails a partial page, and fails a page that the audit could not do, also with allowPartial", () => {
    const partial = sitePage("/gone", {
      geo: null,
      seo: null,
      score: null,
      grade: null,
      geoConfidence: null,
      error: { code: "HTTP_ERROR", message: "HTTP 404", status: 404, partial: true },
    });
    expect(summaryLine(pageOutcomeOf(partial, {}, false), {})).toBe(
      "FAIL https://site.example/gone not scored (partial report: HTTP_ERROR 404)",
    );
    expect(pageOutcomeOf(partial, {}, true)).toMatchObject({ verdict: { status: "PASS" } });
    const down = sitePage("/down", { ...partial, url: "https://site.example/down", error: { code: "TIMEOUT", message: "Timed out", partial: false } });
    const o = pageOutcomeOf(down, {}, true);
    expect(o).toEqual({ url: "https://site.example/down", notAudited: { code: "TIMEOUT", message: "Timed out" } });
    expect(summaryLine(o, {})).toBe("FAIL https://site.example/down not audited (TIMEOUT: Timed out)");
    expect(exitCodeOf([o])).toBe(1);
  });
});

describe("runCheck --crawl with a stub site audit", () => {
  function io(auditSite: (url: string, maxPages: number) => Promise<GeoScoreSiteReport>) {
    const out: string[] = [];
    const err: string[] = [];
    const calls: Array<{ url: string; maxPages: number }> = [];
    const deadlines: number[] = [];
    return {
      out,
      err,
      calls,
      deadlines,
      io: {
        stdout: async (s: string) => void out.push(s),
        stderr: async (s: string) => void err.push(s),
        audit: async (): Promise<GeoScoreReport> => {
          throw new Error("the single-page audit must not run with --crawl");
        },
        auditSite: async (url: string, _ctx: unknown, opts: { maxPages: number; deadlineMs: number }) => {
          calls.push({ url, maxPages: opts.maxPages });
          deadlines.push(opts.deadlineMs);
          return auditSite(url, opts.maxPages);
        },
      },
    };
  }

  describe("a --crawl value above 1000", () => {
    const report = async () => fakeSiteReport([sitePage("/")]);

    it("stops without a terminal and without --yes, and tells the user to add --yes", async () => {
      const s = io(report);
      const code = await runCheck(["https://site.example/", "--crawl", "2000"], { ...s.io, interactive: false });
      expect(code).toBe(2);
      expect(s.calls).toEqual([]);
      expect(s.err.join("")).toContain("Add --yes to confirm it");
    });

    it("runs with --yes or -y", async () => {
      for (const flag of ["--yes", "-y"]) {
        const s = io(report);
        expect(await runCheck(["https://site.example/", "--crawl", "2000", flag], { ...s.io, interactive: false })).toBe(0);
        expect(s.calls).toEqual([{ url: "https://site.example/", maxPages: 2000 }]);
      }
    });

    it("asks in a terminal and runs only after a yes answer", async () => {
      const questions: string[] = [];
      const yes = io(report);
      const confirm = async (q: string) => (questions.push(q), true);
      expect(await runCheck(["https://site.example/", "--crawl", "2000"], { ...yes.io, interactive: true, confirm })).toBe(0);
      expect(questions).toEqual(["This run can fetch up to 2000 pages. Continue? [y/N] "]);
      expect(yes.calls).toHaveLength(1);
      const no = io(report);
      expect(await runCheck(["https://site.example/", "--crawl", "2000"], { ...no.io, interactive: true, confirm: async () => false })).toBe(2);
      expect(no.calls).toEqual([]);
    });

    it("does not ask for 1000 pages or less", async () => {
      const s = io(report);
      const confirm = async () => {
        throw new Error("no prompt for 1000 pages");
      };
      expect(await runCheck(["https://site.example/", "--crawl", "1000"], { ...s.io, interactive: true, confirm })).toBe(0);
    });
  });

  describe("deny and priority options", () => {
    it("gives the compiled rules to the site audit, also from a pattern file", async () => {
      const dir = mkdtempSync(join(tmpdir(), "check-rules-"));
      try {
        const file = join(dir, "deny.txt");
        writeFileSync(file, "# comment\n\n/tag/*\n");
        let seen: UrlRules | undefined;
        const s = io(report0);
        const code = await runCheck(["https://site.example/", "--crawl", "3", "--deny", "/blog/**", "--deny-file", file, "--priority", "/docs/**"], {
          ...s.io,
          auditSite: async (_url, _ctx, opts) => {
            seen = opts.rules;
            return report0();
          },
        });
        expect(code).toBe(0);
        expect(seen?.deny.map((p) => p.source)).toEqual(["/blog/**", "/tag/*"]);
        expect(seen?.priority.map((p) => p.source)).toEqual(["/docs/**"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("refuses the options without --crawl", () => {
      expect(() => parseCheckArgs(["https://site.example/", "--deny", "/blog/**"])).toThrow(/work only with --crawl/);
    });

    it("gives exit code 2 for an incorrect pattern or a missing file", async () => {
      const bad = io(report0);
      expect(await runCheck(["https://site.example/", "--crawl", "3", "--deny", "/(a+)+/"], bad.io)).toBe(2);
      expect(bad.err.join("")).toContain("can be very slow");
      const missing = io(report0);
      expect(await runCheck(["https://site.example/", "--crawl", "3", "--priority-file", "/no/such/file.txt"], missing.io)).toBe(2);
      expect(missing.err.join("")).toContain("Could not read the pattern file");
      expect(missing.calls).toEqual([]);
    });

    const report0 = async () => fakeSiteReport([sitePage("/")]);
  });

  it("applies the thresholds to each page and writes one line for each page", async () => {
    const s = io(async () => fakeSiteReport([sitePage("/"), sitePage("/a", { geo: 30 }), sitePage("/b")]));
    const code = await runCheck(["https://site.example/", "--crawl", "3", "--min-geo", "50"], s.io);
    expect(code).toBe(1);
    expect(s.calls).toEqual([{ url: "https://site.example/", maxPages: 3 }]);
    expect(s.deadlines).toEqual([45_000]);
    const err = s.err.join("");
    expect(err).toContain("PASS https://site.example/ GEO 60 (min 50) SEO 80 Overall 70");
    expect(err).toContain("FAIL https://site.example/a GEO 30 (min 50) SEO 80 Overall 70 - GEO 30 is below 50");
    expect(err).toContain("PASS https://site.example/b GEO 60 (min 50)");
    expect(err).toContain("2 of 3 URLs passed.");
    expect(s.out.join("")).toMatch(/^# Site GEO readiness: 60\/100 \(3 pages\)/);
  });

  it("gives exit code 0 when every page passes, and writes the site reports as JSON with --json", async () => {
    const s = io(async () => fakeSiteReport([sitePage("/"), sitePage("/a")]));
    expect(await runCheck(["https://site.example/", "--crawl", "2", "--json"], s.io)).toBe(0);
    const reports = JSON.parse(s.out.join("")) as GeoScoreSiteReport[];
    expect(reports).toHaveLength(1);
    expect(reports[0]?.pages).toHaveLength(2);
  });

  it("gives exit code 2 when a site audit did not start, and continues with the next site", async () => {
    const s = io(async (url) => {
      if (url.includes("bad")) throw new AuditError("NETWORK_ERROR", "unreachable");
      return fakeSiteReport([sitePage("/"), sitePage("/a")]);
    });
    const code = await runCheck(["https://bad.example/", "https://site.example/", "--crawl", "5"], s.io);
    expect(code).toBe(2);
    expect(s.calls.map((c) => c.url)).toEqual(["https://bad.example/", "https://site.example/"]);
    const err = s.err.join("");
    expect(err).toContain("ERROR https://bad.example/ NETWORK_ERROR: unreachable");
    expect(err).toContain("2 of 3 URLs passed.");
  });

  it.each(["TIMEOUT", "DEADLINE", "CANCELLED", "OTHER_HOST"] as const)(
    "gives exit code 1 for a page with the error %s, also with --allow-partial",
    async (code) => {
      const failed = sitePage("/x", {
        score: null,
        geo: null,
        seo: null,
        grade: null,
        geoConfidence: null,
        error: { code, message: "No audit.", partial: false },
      });
      const s = io(async () => fakeSiteReport([sitePage("/"), failed]));
      const file = join(tmpdir(), `geo-crawl-${code}-${process.pid}.md`);
      try {
        expect(await runCheck(["https://site.example/", "--crawl", "5", "--allow-partial", "--summary", file], s.io)).toBe(1);
        expect(s.err.join("")).toContain(`FAIL https://site.example/x not audited (${code}: No audit.)`);
        expect(s.err.join("")).toContain("1 of 2 URLs passed.");
        const md = readFileSync(file, "utf8");
        expect(md).toContain(`| https://site.example/x | - | - | - | FAIL (not audited: ${code}) |`);
        expect(md).toContain("<details><summary>FAIL https://site.example (2 pages)</summary>");
      } finally {
        rmSync(file, { force: true });
      }
    },
  );

  it("writes a table row for each page and one details block for each site to the summary file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "geo-crawl-"));
    try {
      const file = join(dir, "summary.md");
      const s = io(async () => fakeSiteReport([sitePage("/"), sitePage("/a")]));
      expect(await runCheck(["https://site.example/", "--crawl", "2", "--summary", file], s.io)).toBe(0);
      const md = readFileSync(file, "utf8");
      expect(md).toContain("| https://site.example/ | 60 | 80 | 70 (C) | PASS |");
      expect(md).toContain("| https://site.example/a | 60 | 80 | 70 (C) | PASS |");
      expect(md.match(/<details>/g)).toHaveLength(1);
      expect(md).toContain("<details><summary>PASS https://site.example (2 pages)</summary>\n\n# Site GEO readiness: 60/100 (2 pages)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runCheck with a stub audit", () => {
  function io(audit: (url: string) => Promise<GeoScoreReport>) {
    const out: string[] = [];
    const err: string[] = [];
    const urls: string[] = [];
    return {
      out,
      err,
      urls,
      io: {
        stdout: async (s: string) => void out.push(s),
        stderr: async (s: string) => void err.push(s),
        audit: async (url: string) => {
          urls.push(url);
          return audit(url);
        },
      },
    };
  }

  it("audits the URLs in sequence and continues after an error", async () => {
    let active = 0;
    const s = io(async (url) => {
      active++;
      expect(active).toBe(1);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      if (url.includes("bad")) throw new AuditError("NETWORK_ERROR", "unreachable");
      return fakeReport();
    });
    const code = await runCheck(["https://a.example/", "https://bad.example/", "https://c.example/"], s.io);
    expect(code).toBe(2);
    expect(s.urls).toEqual(["https://a.example/", "https://bad.example/", "https://c.example/"]);
    expect(s.out.join("").match(/# GEO readiness/g)).toHaveLength(2);
    expect(s.err.join("")).toContain("ERROR https://bad.example/ NETWORK_ERROR: unreachable");
    expect(s.err.join("")).toContain("2 of 3 URLs passed.");
  });

  it("shows the help on stdout with exit code 0", async () => {
    const s = io(async () => fakeReport());
    expect(await runCheck(["--help"], s.io)).toBe(0);
    expect(s.out.join("")).toContain("Exit codes:");
    expect(s.urls).toEqual([]);
  });

  it("shows the problem and the help on stderr with exit code 2 for an incorrect option", async () => {
    const s = io(async () => fakeReport());
    expect(await runCheck(["https://a.example/", "--min-seo", "x"], s.io)).toBe(2);
    expect(s.err.join("")).toMatch(/--min-seo must be a number[\s\S]*Usage:/);
    expect(s.out).toEqual([]);
  });

  it("gives exit code 2 when it cannot write the summary file", async () => {
    const s = io(async () => fakeReport());
    const code = await runCheck(["https://a.example/", "--summary", join(tmpdir(), "no-such-dir-geo", "x", "summary.md")], s.io);
    expect(code).toBe(2);
    expect(s.err.join("")).toContain("cannot write the summary file");
  });
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[]): Promise<Run> {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, "check", ...args], { cwd: ROOT, timeout: 30_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : null) : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

describe.skipIf(!built)("dist/index.js check against a local site", () => {
  let server: Server;
  let base = "";
  let closedPort = 0;
  let dir = "";

  beforeAll(async () => {
    const page = fixture("good.html");
    server = createServer((req, res) => {
      if (req.url === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(page);
      } else if (req.url === "/thin") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><head><title>Thin</title></head><body><p>Short text.</p></body></html>");
      } else if (req.url === "/robots.txt") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("User-agent: *\nAllow: /\n");
      } else if (req.url === "/sitemap.xml") {
        const base = `http://${req.headers.host}`;
        const locs = ["/", "/thin", "/missing"].map((p) => `<url><loc>${base}${p}</loc></url>`).join("");
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs}</urlset>`);
      } else {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // A port with no server: the audit gets a network error.
    const spare = createServer();
    await new Promise<void>((r) => spare.listen(0, "127.0.0.1", r));
    closedPort = (spare.address() as AddressInfo).port;
    await new Promise((r) => spare.close(r));

    dir = mkdtempSync(join(tmpdir(), "geo-check-"));
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  it("passes with exit code 0 and writes Markdown to stdout", async () => {
    const r = await runCli([`${base}/`, "--min-geo", "0"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^# GEO readiness: \d+\/100/);
    expect(r.stderr).toMatch(new RegExp(`^PASS ${base}/ GEO \\d+ \\(min 0\\) SEO \\d+ Overall \\d+$`, "m"));
  }, 30_000);

  it("fails with exit code 1 when a score is below the minimum, also with --json", async () => {
    const r = await runCli([`${base}/thin`, "--min-geo", "90", "--min-seo", "90", "--json"]);
    expect(r.code).toBe(1);
    const reports = JSON.parse(r.stdout) as GeoScoreReport[];
    expect(reports).toHaveLength(1);
    expect(reports[0]?.url).toBe(`${base}/thin`);
    expect(r.stderr).toMatch(/^FAIL .* - GEO \d+ is below 90; SEO \d+ is below 90$/m);
  }, 30_000);

  it("fails a partial report (HTTP 404) with exit code 1, and passes it with --allow-partial", async () => {
    const strict = await runCli([`${base}/missing`]);
    expect(strict.code).toBe(1);
    expect(strict.stdout).toContain("# GEO readiness: not scored");
    expect(strict.stderr).toContain(`FAIL ${base}/missing not scored (partial report: HTTP_ERROR 404)`);

    const lenient = await runCli([`${base}/missing`, "--allow-partial", "--min-geo", "90"]);
    expect(lenient.code).toBe(0);
    expect(lenient.stderr).toContain(`PASS ${base}/missing not scored`);
  }, 30_000);

  it("gives exit code 2 for a network error and for an incorrect URL", async () => {
    const down = await runCli([`http://127.0.0.1:${closedPort}/`]);
    expect(down.code).toBe(2);
    expect(down.stderr).toMatch(/^ERROR http:\/\/127\.0\.0\.1:\d+\/ NETWORK_ERROR: /m);

    const invalid = await runCli(["ftp://example.com/"]);
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toMatch(/^ERROR ftp:\/\/example\.com\/ INVALID_URL: /m);
  }, 30_000);

  it("blocks the local site with --block-private-networks", async () => {
    const r = await runCli([`${base}/`, "--block-private-networks"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/^ERROR .* BLOCKED_ADDRESS: /m);
  }, 30_000);

  it("gives exit code 2 for an incorrect option", async () => {
    const r = await runCli([`${base}/`, "--min-score", "101"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("--min-score must be a number from 0 to 100");
  });

  it("audits each page of the sitemap with --crawl and applies the thresholds to each page", async () => {
    const r = await runCli([`${base}/`, "--crawl", "3", "--min-geo", "0"]);
    // /missing returns HTTP 404: a partial report fails.
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/^# Site GEO readiness: \d+\/100 \(3 pages\)/);
    expect(r.stderr).toMatch(new RegExp(`^PASS ${base}/ GEO \\d+ \\(min 0\\)`, "m"));
    expect(r.stderr).toMatch(new RegExp(`^PASS ${base}/thin GEO \\d+ \\(min 0\\)`, "m"));
    expect(r.stderr).toContain(`FAIL ${base}/missing not scored (partial report: HTTP_ERROR 404)`);
    expect(r.stderr).toContain("2 of 3 URLs passed.");

    const file = join(dir, "crawl.md");
    const lenient = await runCli([`${base}/`, "--crawl", "3", "--allow-partial", "--summary", file]);
    expect(lenient.code).toBe(0);
    const md = readFileSync(file, "utf8");
    for (const p of ["/", "/thin", "/missing"]) expect(md).toContain(`| ${base}${p} |`);
    expect(md).toContain(`<details><summary>PASS ${base} (3 pages)</summary>`);
  }, 60_000);

  it("appends a summary table and the reports to the --summary file", async () => {
    const file = join(dir, "summary.md");
    await runCli([`${base}/`, "--summary", file]);
    const r = await runCli([`${base}/missing`, `${base}/`, "--min-geo", "0", "--summary", file]);
    expect(r.code).toBe(1);
    const md = readFileSync(file, "utf8");
    expect(md.match(/^## EO audit$/gm)).toHaveLength(2);
    expect(md).toContain(`| ${base}/missing | - | - | - | FAIL (partial) |`);
    expect(md).toMatch(new RegExp(`\\| ${base}/ \\| \\d+ \\(min 0\\) \\| \\d+ \\| \\d+ \\([A-F]\\) \\| PASS \\|`));
    expect(md).toContain(`<details><summary>FAIL ${base}/missing</summary>`);
    expect(md).toContain("</details>");
  }, 60_000);
});

describe("action.yml", () => {
  const yml = readFileSync(fileURLToPath(new URL("../action.yml", import.meta.url)), "utf8");

  it("declares the inputs, the output and a composite run", () => {
    for (const input of ["urls", "min-geo", "min-seo", "min-score", "allow-partial", "node-version"]) {
      expect(yml).toMatch(new RegExp(`^  ${input}:$`, "m"));
    }
    expect(yml).toMatch(/^  urls:\n    description: .+\n    required: true$/m);
    expect(yml).toMatch(/^  result:$/m);
    expect(yml).toMatch(/^  using: composite$/m);
    expect(yml).toMatch(/uses: actions\/setup-node@v\d+$/m);
    expect(yml).toContain('node "$GEO_ACTION_PATH/dist/index.js" "${args[@]}" -- "${urls[@]}"');
    expect(yml).toContain('--summary "$GITHUB_STEP_SUMMARY"');
  });

  it("does not put an input expression in a run script", () => {
    // Each run script is the indented block after `run: |`.
    const scripts = [...yml.matchAll(/^(\s*)run: \|\n((?:\1  .*\n|\s*\n)*)/gm)].map((m) => m[2] ?? "");
    expect(scripts.length).toBeGreaterThanOrEqual(2);
    for (const s of scripts) expect(s).not.toContain("${{");
  });

  it("does not use tabs, which YAML does not permit for indentation", () => {
    expect(yml).not.toMatch(/^\t/m);
  });
});
