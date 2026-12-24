/**
 * 连续看广告的冷却提示：秒数会变，确认之后才算能再看。
 */

import assert from "node:assert/strict";
import type { UiNode } from "../src/shared/api";
import { createSuite } from "./helpers/assert";
import { dismissAdCooldown, readAdCooldown, readNoMoreAds } from "../src/main/automation/ad-cooldown";
import type { Logger } from "../src/main/core/logger";

const suite = createSuite("ad-cooldown.test.ts");
const { test } = suite;

function node(text: string, x: number, y: number, width = 200, height = 80, clickable = true): UiNode {
  return {
    index: 0,
    text,
    desc: "",
    resourceId: "",
    className: "android.widget.TextView",
    clickable,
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

test("轮盘页按钮下面的「重試：4秒」是冷却倒计时，不点任何确认", () => {
  const hit = readAdCooldown([
    node("觀看廣告並玩輪盤", 200, 1700, 600, 120, false),
    node("重試：4秒", 380, 1840, 280, 60, false),
    node("今日任務", 100, 2000, 300, 60, false),
  ]);
  assert.ok(hit);
  assert.equal(hit.seconds, 4);
  assert.equal(hit.confirm, null);
});

test("倒计时数字每次随机：显示 23 秒就按 23 秒等，不写死 4 秒", () => {
  const hit = readAdCooldown([node("重試：23秒", 380, 1840, 280, 60, false)]);
  assert.ok(hit);
  assert.equal(hit.seconds, 23);
  assert.equal(hit.confirm, null);
});

test("简体「重试 10 秒」也按显示秒数等待", () => {
  const hit = readAdCooldown([node("重试：10秒", 380, 1840, 280, 60, false)]);
  assert.ok(hit);
  assert.equal(hit.seconds, 10);
  assert.equal(hit.confirm, null);
});

test("没有「重試」字样的 4 秒不是冷却", () => {
  const hit = readAdCooldown([node("活動剩餘 4 秒", 380, 1840, 280, 60, false)]);
  assert.equal(hit, null);
});

/* ── 小游戏页按钮冷却「距離下一條廣告還有N秒」（2026-12-23 真机） ── */

test("小游戏页「距離下一條廣告還有18秒」是冷却倒计时，按显示秒数等", () => {
  const hit = readAdCooldown([
    node("今日剩余游戏券", 120, 420, 320, 60, false),
    node("9张", 700, 420, 100, 60, false),
    node("距離下一條廣告還有18秒", 300, 520, 600, 90, false),
  ]);
  assert.ok(hit);
  assert.equal(hit.seconds, 18);
  assert.equal(hit.confirm, null);
});

test("简体「距离下一条广告还有6秒」同样认出，数字 6 按 6 秒等", () => {
  const hit = readAdCooldown([node("距离下一条广告还有6秒", 300, 520, 600, 90, false)]);
  assert.ok(hit);
  assert.equal(hit.seconds, 6);
});

test("识别到页面冷却倒计时：只按显示秒数等待，不点击也不当成进入广告", async () => {
  let tapped = 0;
  let waited = -1;
  const result = await dismissAdCooldown(
    [node("觀看廣告並玩輪盤", 200, 1700, 600, 120), node("重試：4秒", 380, 1840, 280, 60, false)],
    {
      humanTap: async () => {
        tapped += 1;
        return true;
      },
      humanPause: async (ms?: number) => {
        waited = ms ?? -1;
        return true;
      },
      isStopped: () => false,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger,
      onStatus: () => {},
    },
  );
  assert.equal(result, "waited");
  assert.equal(tapped, 0, "页面倒计时没有确认按钮，不能乱点");
  assert.equal(waited, 5_000, "等显示的 4 秒 + 1 秒缓冲");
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
