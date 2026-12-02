import { describe, expect, it } from "vitest";
import { cjkBylineName, isCjkName } from "../src/page/byline.js";
import { findTextDates } from "../src/page/dates.js";
import { findStatistics } from "../src/page/statistics.js";
import { analyzePage } from "../src/tools/check-page.js";
import { growthRatio, html, LINEAR, res } from "./helpers.js";

const found = (text: string) => findStatistics(text).examples;
const iso = (text: string) => findTextDates(text).map((ms) => new Date(ms).toISOString().slice(0, 10));

describe("findStatistics: Korean units, ranges and scales", () => {
  it.each([
    ["내일 아침 기온은 1∼7도로 떨어지겠다.", "1∼7도"],
    ["낮 기온은 18도에 머물겠다.", "18도"],
    ["물결은 1.5∼3.5ｍ로 높게 일겠다.", "1.5∼3.5m"],
    ["차량은 시속 120㎞로 달렸다.", "120㎞"],
    ["무게는 25㎏이다.", "25㎏"],
    ["수온은 12℃였다.", "12℃"],
    ["거리는 ３ｋｍ이다.", "3km"],
    ["관객은 4만 명을 넘었다.", "4만 명"],
    ["예산은 2조 원이다.", "2조 원"],
    ["매출은 300억원으로 늘었다.", "300억원"],
    ["참가 기업은 120곳이다.", "120곳"],
    ["기온은 2～6도 사이다.", "2~6도"],
  ])("finds the fact in %s", (text, fact) => {
    expect(found(text)).toEqual([fact]);
  });

  it.each(["2026년 11월 2일에 발표했다.", "3일 아침에 비가 온다.", "회의는 5시에 시작한다.", "공사는 3개월 걸린다.", "그는 50세다."])(
    "finds no fact in the date or duration %s",
    (text) => {
      expect(findStatistics(text).count).toBe(0);
    },
  );

  it("counts a range with a unit once, and a range of durations not at all", () => {
    expect(findStatistics("The rate rose 5-8% and the trip took 10-15 minutes.").examples).toEqual(["5-8%"]);
  });

  it("reads a long Korean text with ranges in linear time", () => {
    const make = (n: number) => "기온은 0∼9도로 낮아지겠다. 2026.11.02. ".repeat(n);
    expect(growthRatio(make, findStatistics, 2_000)).toBeLessThan(LINEAR);
  });

  it("reads many range signs in linear time", () => {
    expect(growthRatio((n: number) => "1∼".repeat(n), findStatistics, 5_000)).toBeLessThan(LINEAR);
  });
});

describe("findTextDates: CJK and dotted dates", () => {
  it.each([
    ["2026.11.02. 오후 5:13", "2026-11-02"],
    ["2026. 11. 2.", "2026-11-02"],
    ["2026年11月2日", "2026-11-02"],
    ["2026년 11월 2일", "2026-11-02"],
  ])("reads %s", (text, date) => {
    expect(iso(text)).toEqual([date]);
  });

  it("does not read a version number as a date", () => {
    expect(iso("Version 2024.10.1.5 and 1.2026.11.02")).toEqual([]);
  });

  it("reads many dotted numbers in linear time", () => {
    expect(growthRatio((n: number) => "2026.1".repeat(n), findTextDates, 5_000)).toBeLessThan(LINEAR);
  });
});

describe("CJK bylines", () => {
  it.each([
    ["(서울=뉴스) 김민수 기자 = 내일 아침", "김민수"],
    ["박지원 특파원 보도", "박지원"],
    ["이수진 선임기자", "이수진"],
    ["山田太郎記者", "山田太郎"],
    ["新华社记者张伟报道", "张伟"],
    ["（王芳 记者）", "王芳"],
    ["記者王小明／台北報導", "王小明"],
  ])("finds the name in %s", (text, name) => {
    expect(cjkBylineName(text)).toBe(name);
  });

  it.each(["대통령 기자회견이 열렸다.", "기자의 기사", "记者会召开", "The reporter wrote this."])("finds no name in %s", (text) => {
    expect(cjkBylineName(text)).toBeNull();
  });

  it("accepts Hangul names of 2 to 4 syllables and Han names of 2 to 4 characters", () => {
    expect([isCjkName("김민"), isCjkName("남궁민수"), isCjkName("김"), isCjkName("남궁민수다")]).toEqual([true, true, false, false]);
    expect([isCjkName("山田 太郎"), isCjkName("张伟"), isCjkName("山田太郎花子")]).toEqual([true, true, false]);
  });

  it("reads many CJK bylines in linear time", () => {
    expect(growthRatio((n: number) => "가나다라 ".repeat(n), (t: string) => cjkBylineName(t), 5_000)).toBeLessThan(LINEAR);
    expect(growthRatio((n: number) => "记者".repeat(n), (t: string) => cjkBylineName(t), 5_000)).toBeLessThan(LINEAR);
  });
});

describe("a Korean news page", () => {
  const page = html(
    `<div class="head"><h2>내일 아침 기온 뚝</h2>
     <span class="date" data-date-time="2026-10-30 17:13:07">2026.10.30. 오후 5:13</span>
     <span class="date" data-modify-date-time="2026-10-30 17:14:14">2026.10.30. 오후 5:14</span></div>
     <article><span><em class="img_desc">(서울=뉴스) 최영호 기자 = 사진 설명</em></span>
     (서울=뉴스) 김민수 기자 = 내일 아침 최저기온이 0∼9도로 낮아지겠다. 낮 기온은 15∼19도에 머물겠다.
     서울 4도와 16도, 부산 9도와 19도다.</article>`,
    '<meta property="og:type" content="article">',
  );
  const r = analyzePage(res(page, { url: "https://news.example.com/article/001/1" }), undefined, Date.UTC(2026, 10, 1));

  it("reads the dates of the date attributes", () => {
    expect(r.dates).toEqual({ published: "2026-10-30T17:13:07.000Z", modified: "2026-10-30T17:14:14.000Z", source: "time" });
  });

  it("reads the byline of the reporter, not of the photo caption", () => {
    expect(r.author).toBe("김민수");
    expect(r.authorSource).toBe("by-text");
  });

  it("counts the temperatures as statistics", () => {
    expect(r.evidence.statistics).toBe(6);
  });
});
