import { describe, expect, it } from "vitest";
import { MAX_STATISTICS, findStatistics } from "../src/page/statistics.js";
import { growthRatio, LINEAR } from "./helpers.js";

const found = (text: string) => findStatistics(text).examples;

describe("findStatistics: facts", () => {
  it.each([
    ["The club has 6,000 members.", "6,000 members"],
    ["About 40 people came.", "40 people"],
    ["She got 50,000 votes.", "50,000 votes"],
    ["Debt of 1.2 trillion", "1.2 trillion"],
    ["A 2.4bn deal", "2.4bn"],
    ["It drew 12m viewers.", "12m"],
    ["A road of 120 km", "120 km"],
    ["It was 7°C at noon.", "7°C"],
    ["It costs USD 500.", "USD 500"],
    ["It costs 500 euros.", "500 euros"],
    ["About 1 in 3 adults", "1 in 3"],
    ["Support is up 12 points.", "12 points"],
    ["A $1.9 trillion plan", "$1.9 trillion"],
    ["Free on orders over $75.", "$75"],
    ["Revenue grew 12% to €4.5 million.", "12%"],
    ["A 3x gain", "3x"],
    ["Pages load in 250 ms.", "250 ms"],
    ["It weighs 5 kg.", "5 kg"],
    ["It has 12,500 square metres.", "12,500 square"],
    ["It reached 300 new users.", "300 new users"],
    ["The 40 people in the room", "40 people"],
    ["In March 40 people moved.", "40 people"],
    ["It fell -5% in May.", "5%"],
    ["Germany 12% higher", "12%"],
    ["Figure 2 shows 40% of users.", "40%"],
    ["It has 10K followers.", "10K"],
    ["It drew 4K users.", "4K"],
    ["Prices rose 3x in Windows stores.", "3x"],
  ])("finds the fact in %j", (text, fact) => {
    expect(found(text)).toContain(fact);
  });

  it("keeps the scale word of an amount: $1.9 trillion is one fact", () => {
    expect(findStatistics("A $1.9 trillion plan")).toEqual({ count: 1, examples: ["$1.9 trillion"] });
  });
});

describe("findStatistics: not facts", () => {
  it.each([
    "Read in 5 minutes",
    "5 min read",
    "Wait 30 seconds.",
    "Posted 4 hours ago",
    "3 days left",
    "In 2026 we wrote 3 posts.",
    "Version 2.0 is in room 101.",
    "Use v2 and mp3 files.",
    "The 2026 elections",
    "Scored 120 points",
    "He has 45 comments.",
    "September 24, 2025 Giving users choice",
    "In 2025 users moved.",
    "Node 5.3 Workers",
    "A 65-year-old man",
    "He is 40 years old.",
    "COVID-19 cases rose.",
    "Windows 11 users",
    "iPhone 15 apps",
    "Section 2 states the rule.",
    "See page 3 of 10 sources.",
    "Chapter 2 in 3 parts",
    "Top 10 websites",
    "Watch it in 4K video.",
    "A 3 x 4 grid",
    "A 2 × 2 table",
    "Step 3 users and level 4 players",
  ])("finds no fact in %j", (text) => {
    expect(findStatistics(text)).toEqual({ count: 0, examples: [] });
  });
});

describe("findStatistics: count", () => {
  it("counts a ratio once: the second number of 1 in 3 adults is part of the fact", () => {
    expect(findStatistics("About 1 in 3 adults use it.")).toEqual({ count: 1, examples: ["1 in 3"] });
  });

  it("counts a repeated fact once", () => {
    expect(findStatistics("Orders over $75 ship free. Orders over $75 also get a gift.")).toEqual({ count: 1, examples: ["$75"] });
    expect(findStatistics("5% and 5 % and 6%").count).toBe(2);
  });

  it(`counts at most ${MAX_STATISTICS} different facts`, () => {
    const text = Array.from({ length: 80 }, (_, i) => `${i + 1}%`).join(" ");
    expect(findStatistics(text).count).toBe(MAX_STATISTICS);
    expect(findStatistics(text).examples).toEqual(["1%", "2%", "3%"]);
  });
});

describe("findStatistics: run time", () => {
  it.each([
    ["digits", (n: number) => "1".repeat(n)],
    ["digit groups with commas", (n: number) => "1,000 ".repeat(n)],
    ["numbers before a counted noun", (n: number) => "40 ".repeat(n) + "people"],
    ["currency codes", (n: number) => "USD ".repeat(n)],
    ["different percentages", (n: number) => Array.from({ length: n }, (_, i) => `${i}.5%`).join(" ")],
    ["numbers before long whitespace", (n: number) => `1${" ".repeat(n)}in 3`],
    ["ages", (n: number) => "65-year-old ".repeat(n)],
    ["numbers after names", (n: number) => "Windows 11 users ".repeat(n)],
    ["numbers after label words", (n: number) => "page 3 of 10 sources ".repeat(n)],
    ["numbers after hyphens", (n: number) => "A-1-2-3-".repeat(n)],
    ["changes in points", (n: number) => "up 1 points ".repeat(n)],
  ])("runs in linear time on %s", (_, make) => {
    expect(growthRatio(make, (t: string) => findStatistics(t), 20_000)).toBeLessThan(LINEAR);
  });
});
