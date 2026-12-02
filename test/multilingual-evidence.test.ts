import { describe, expect, it } from "vitest";
import { countInlineQuotes } from "../src/page/evidence.js";
import { findStatistics } from "../src/page/statistics.js";
import { growthRatio, LINEAR } from "./helpers.js";

const found = (text: string) => findStatistics(text).examples;

describe("findStatistics: facts in other languages", () => {
  it.each([
    ["ja", "人口約4万6千人の小さな町です。", "4万6千人"],
    ["ja", "参加費は100円でした。", "100円"],
    ["ja", "利用者は30％増えた。", "30%"],
    ["ja", "利用者は４万人を超えた。", "4万人"],
    ["ja", "売上は5億円に達した。", "5億円"],
    ["zh", "议员提出133道口头询问。", "133道"],
    ["zh", "其中超过50多道问题与环境有关。", "50多道"],
    ["zh", "这个项目花费了500元。", "500元"],
    ["zh", "全国约有3万家公司。", "3万家"],
    ["ko", "참가자는 50명이었다.", "50명"],
    ["de", "Die Quote stieg auf 12 Prozent.", "12 Prozent"],
    ["fr", "Le taux atteint 12 pour cent.", "12 pour cent"],
    ["es", "La tasa es del 12 por ciento.", "12 por ciento"],
    ["nl", "Het aandeel is 12 procent.", "12 procent"],
    ["es", "El nuevo barrio tendrá 30.000 vecinos.", "30.000 vecinos"],
  ])("finds the fact in the %s text %s", (_lang, text, fact) => {
    expect(found(text)).toEqual([fact]);
  });

  it.each([
    ["ja", "2026年11月2日 16時00分に発表した。"],
    ["ja", "演説は午後8時20分から始まった。"],
    ["ja", "有料記事が2カ月間読める。"],
    ["ja", "会社員の男性（50）は話した。"],
    ["zh", "国会将在11月3日中午12时复会。"],
    ["zh", "为何历经11年仍未结案。"],
  ])("finds no fact in the %s date or duration %s", (_lang, text) => {
    expect(findStatistics(text).count).toBe(0);
  });

  it("counts a number that a CJK letter precedes, but not a number in a Latin word", () => {
    expect(found("約4万人")).toEqual(["4万人"]);
    expect(found("ERP2.0の準備")).toEqual([]);
  });

  it("reads a long CJK text in linear time", () => {
    const make = (n: number) => "人口約4万6千人の町。2026年11月2日。".repeat(n);
    expect(growthRatio(make, findStatistics, 2_000)).toBeLessThan(LINEAR);
  });
});

describe("countInlineQuotes: quotes in other languages", () => {
  it.each([
    ["ja", "男性は「この小さな町に来てくれたことが本当にうれしいと思っています」と語った。"],
    ["ja", "市長は『今年の計画は予定どおりに進んでいると考えています』と述べた。"],
    ["zh", "他表示：“我们必须加强区域合作，共同应对环境问题的挑战。”"],
    ["zh", "部长指出，「政府将在明年推出新的住房计划来帮助年轻家庭」。"],
    ["ko", "그는 \"우리는 내년에 새로운 계획을 시작할 것입니다 그리고 더 많이\"라고 말했다."],
    ["de", "„Wir haben in diesem Jahr sehr viel für die Stadt erreicht“, sagte die Bürgermeisterin."],
    ["de", "„Wir haben in diesem Jahr sehr viel für die Stadt erreicht“, so Müller."],
    ["fr", "« Nous avons beaucoup travaillé cette année pour la ville », a déclaré la maire."],
    ["es", "\"Hemos trabajado mucho este año para mejorar la ciudad\", dijo la alcaldesa."],
    ["es", "“La ciudad necesita más parques y más transporte público para todos”, ha subrayado la concejala."],
    ["es", "“El plan llega tarde y no resuelve los problemas del barrio”, sostiene el vecino."],
    ["nl", "\"We hebben dit jaar heel veel gedaan voor de stad\", aldus de burgemeester."],
    ["it", "\"Abbiamo lavorato molto quest'anno per migliorare la città\", ha detto il sindaco."],
  ])("counts the attributed %s quote %s", (_lang, text) => {
    expect(countInlineQuotes(text)).toBe(1);
  });

  it.each([
    ["ja", "彼は「短い言葉だ」と話した。"],
    ["ja", "看板には「この先は工事のため通行できませんのでご注意ください」とある。"],
    ["en", "“We stayed at the house for the whole long summer”, so we went home."],
  ])("does not count the %s quote %s", (_lang, text) => {
    expect(countInlineQuotes(text)).toBe(0);
  });

  it("pairs many CJK quotation marks in linear time", () => {
    const make = (n: number) => "「".repeat(n) + "とても長い引用の文章がここにあります」と語った。".repeat(n / 20);
    expect(growthRatio(make, countInlineQuotes, 20_000)).toBeLessThan(LINEAR);
  });
});
