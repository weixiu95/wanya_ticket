/**
 * 简体、繁体关键字要互相认得出。
 */

import assert from "node:assert/strict";
import { createSuite } from "./helpers/assert";
import { foldHan, hanIncludes, hanTest } from "../src/main/text/han";

const suite = createSuite("han.test.ts");
const { test } = suite;

test("繁体折成简体，英文和数字保持原样", () => {
  assert.equal(foldHan("明星捐贈"), "明星捐赠");
  assert.equal(foldHan("觀看廣告"), "观看广告");
  assert.equal(foldHan("確認"), "确认");
  assert.equal(foldHan("參與後不可回收您的CHAMSIM。您想參與集資嗎?"), "参与后不可回收您的CHAMSIM。您想参与集资吗?");
  assert.equal(foldHan("Star CHAMSIM 6"), "Star CHAMSIM 6");
});

test("简体关键字能包含繁体句子", () => {
  assert.equal(hanIncludes("觀看廣告並玩輪盤", "观看广告"), true);
  assert.equal(hanIncludes("免費獎勵影片無法連續觀看", "无法连续"), true);
  assert.equal(hanIncludes("今天沒有更多廣告可以觀看了", "没有更多广告"), true);
  assert.equal(hanIncludes("免費獎勵影片無法連續觀看。請在15秒後再試一次。", "免费奖励影片无法连续观看"), true);
  assert.equal(hanIncludes("應援投票", "应援投票"), true);
});

test("只写简体的正则也能命中繁体", () => {
  assert.equal(hanTest(/确认/, "確認"), true, "确认");
  assert.equal(hanTest(/轮盘/, "輪盤"), true, "轮盘");
  assert.equal(hanTest(/贡献/, "貢獻"), true, "贡献");
  assert.equal(hanTest(/^贡献$/, "貢獻者"), false, "贡献者不是按钮");
  assert.equal(hanTest(/首页/, "出勤"), false, "出勤不是首页");
});

void suite.run();