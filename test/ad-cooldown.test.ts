/**
 * 连续看广告的冷却提示：秒数会变，确认之后才算能再看。
 */

import assert from "node:assert/strict";
import type { UiNode } from "../src/shared/api";
import { createSuite } from "./helpers/assert";
import { readAdCooldown, readNoMoreAds } from "../src/main/automation/ad-cooldown";

const suite = createSuite("ad-cooldown.test.ts");
const { test } = suite;

function node(text: string, x: number, y: number, width = 200, height = 80): UiNode {
  return {
    index: 0,
    text,
    desc: "",
    resourceId: "",
    className: "android.widget.TextView",
    clickable: true,
    selected: false,
    enabled: true,
    x,
    y,
    width,
    height,
    depth: 1,
  };
}

test("15 秒的连续观看提示要读出秒数和确认按钮", () => {
  const confirm = node("确认", 400, 900, 500, 120);
  const hit = readAdCooldown([
    node("商店", 500, 80),
    node("免費獎勵影片無法連續觀看。請在15秒後再試一次。", 120, 700, 800, 160),
    confirm,
  ]);
  assert.ok(hit);
  assert.equal(hit.seconds, 15);
  assert.equal(hit.confirm, confirm);
});

test("提示写成 10 秒时，就按 10 秒等，不写死 15 秒", () => {
  const hit = readAdCooldown([
    node("免费奖励影片无法连续观看。请在10秒后再试一次。", 80, 700, 900, 160),
    node("確認", 400, 920),
  ]);
  assert.ok(hit);
  assert.equal(hit.seconds, 10);
  assert.equal(hit.confirm?.text, "確認");
});

test("商店列表本身不是冷却提示", () => {
  const hit = readAdCooldown([
    node("商店", 500, 80),
    node("Watch a video and get Star", 80, 1400, 800, 120),
    node("免费", 600, 220),
  ]);
  assert.equal(hit, null);
});

test("句子在但没有数字时，按 15 秒", () => {
  const hit = readAdCooldown([
    node("獎勵影片無法連續觀看，請稍後再試一次。", 80, 700, 800, 140),
    node("确认", 400, 900),
  ]);
  assert.ok(hit);
  assert.equal(hit.seconds, 15);
});

test("今天没有更多广告要认出来，并找到确认按钮", () => {
  const confirm = node("确认", 180, 980, 700, 120);
  const hit = readNoMoreAds([
    node("商店", 500, 80),
    node("今天沒有更多廣告可以觀看了。", 140, 760, 760, 80),
    confirm,
    node("Watch a video and get Star", 80, 1500, 800, 100),
  ]);
  assert.ok(hit);
  assert.equal(hit.confirm, confirm);
});

test("简体的没有更多广告同样算额度用完", () => {
  const hit = readNoMoreAds([
    node("今天没有更多广告可以观看了。", 140, 760, 760, 80),
    node("確認", 400, 980),
  ]);
  assert.ok(hit);
  assert.equal(hit.confirm?.text, "確認");
});

test("连续观看的冷却提示不是额度用完", () => {
  const hit = readNoMoreAds([
    node("免費獎勵影片無法連續觀看。請在15秒後再試一次。", 120, 700, 800, 160),
    node("确认", 400, 900),
  ]);
  assert.equal(hit, null);
});

test("商店列表本身不会被当成没有更多广告", () => {
  const hit = readNoMoreAds([
    node("商店", 500, 80),
    node("Watch AD and play roulette", 80, 1200, 800, 80),
    node("免费", 600, 220),
  ]);
  assert.equal(hit, null);
});

void suite.run();
