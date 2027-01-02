/**
 * 「寻找相同卡片」识别模块离线单测。
 *
 * 真值来源：2026-12-28 真机截图 test/fixtures/match-cards-stage3.png
 * （STAGE 3/7，3列×4行 12 张卡，UI 树 bounds 实测 cols=[95,456,817]、
 * rows=[570,1039,1508,1977]、卡 325×433）。
 *
 * 人工核对的盘面真值（下标 = row*3+col）：
 *   亮面 8 张：黄兔(0,2)、蓝狗(1,8)、粉心(3,10)、灰帽(4,7)
 *   背面 4 张：5、6、9、11
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodePngRgba } from "../src/main/automation/play-badge";
import {
  extractCardSlots,
  extractCardFeatures,
  pairCards,
  samePattern,
  hammingHex,
  hueCosine,
  type CardSlot,
} from "../src/main/automation/card-recognizer";
import { testParseCountdown, testParseScore, stageProgress } from "../src/main/automation/idolchamp-match-cards";
import type { UiNode } from "../src/shared/api";
import { createSuite } from "./helpers/assert";

const { test, run, assert } = createSuite("match-cards.test.ts");

/* ------------------------------- 夹具 ------------------------------- */

const fixturePath = join(process.cwd(), "test", "fixtures", "match-cards-stage3.png");
const png = decodePngRgba(readFileSync(fixturePath));
assert.ok(png, "夹具 PNG 解码失败");
const img = png!;

const COLS = [95, 456, 817];
const ROWS = [570, 1039, 1508, 1977];
const CW = 325;
const CH = 433;
const slots: CardSlot[] = [];
for (const y of ROWS) {
  for (const x of COLS) {
    slots.push({ x1: x, y1: y, x2: x + CW, y2: y + CH });
  }
}

const features = extractCardFeatures(img, slots);

/* ------------------------------- 用例 ------------------------------- */

test("尺寸与槽位数", () => {
  assert.equal(img.width, 1236);
  assert.equal(img.height, 2664);
  assert.equal(features.length, 12);
});

test("翻面判定：亮面=0,1,2,3,4,7,8,10，背面=5,6,9,11", () => {
  const faceUp = features.filter((f) => f.faceUp).map((f) => f.index).sort((a, b) => a - b);
  assert.deepEqual(faceUp, [0, 1, 2, 3, 4, 7, 8, 10]);
  const faceDown = features.filter((f) => !f.faceUp).map((f) => f.index).sort((a, b) => a - b);
  assert.deepEqual(faceDown, [5, 6, 9, 11]);
});

test("背面 ink 占比与亮面有一眼量级差距（阈值余量）", () => {
  const maxDown = Math.max(...features.filter((f) => !f.faceUp).map((f) => f.inkRatio));
  const minUp = Math.min(...features.filter((f) => f.faceUp).map((f) => f.inkRatio));
  assert.ok(maxDown < 0.02, `背面最大占比 ${maxDown} 应 < 0.02`);
  assert.ok(minUp > 0.05, `亮面最小占比（灰帽）${minUp} 应 > 0.05`);
});

test("配对结果 = 黄兔(0,2) 蓝狗(1,8) 粉心(3,10) 灰帽(4,7)", () => {
  const pairs = pairCards(features)
    .map(([a, b]) => [Math.min(a, b), Math.max(a, b)] as [number, number])
    .sort((x, y) => x[0] - y[0]);
  assert.deepEqual(pairs, [
    [0, 2],
    [1, 8],
    [3, 10],
    [4, 7],
  ]);
});

test("同图案校验：真对通过、跨图案全部拒绝", () => {
  const truePairs: Array<[number, number]> = [
    [0, 2],
    [1, 8],
    [3, 10],
    [4, 7],
  ];
  for (const [a, b] of truePairs) {
    assert.ok(samePattern(features[a], features[b]), `${a}-${b} 应判同`);
  }
  // 任意两张不同图案的亮面卡都不能判同
  const faceUp = features.filter((f) => f.faceUp);
  let crossChecked = 0;
  for (let i = 0; i < faceUp.length; i += 1) {
    for (let j = i + 1; j < faceUp.length; j += 1) {
      if (truePairs.some(([a, b]) => (a === faceUp[i].index && b === faceUp[j].index))) {
        continue;
      }
      assert.ok(!samePattern(faceUp[i], faceUp[j]), `${faceUp[i].index}-${faceUp[j].index} 不应判同`);
      crossChecked += 1;
    }
  }
  assert.ok(crossChecked >= 20, `跨图案校验数 ${crossChecked} 太少`);
});

test("同图案两卡 pHash 距离显著小于异图案最小距离", () => {
  const sameDist = [
    [0, 2],
    [1, 8],
    [3, 10],
    [4, 7],
  ].map(([a, b]) => hammingHex(features[a].phash, features[b].phash));
  const faceUp = features.filter((f) => f.faceUp);
  let minDiff = 64;
  for (let i = 0; i < faceUp.length; i += 1) {
    for (let j = i + 1; j < faceUp.length; j += 1) {
      const pair = [faceUp[i].index, faceUp[j].index];
      if (
        [
          [0, 2],
          [1, 8],
          [3, 10],
          [4, 7],
        ].some(([a, b]) => a === pair[0] && b === pair[1])
      ) {
        continue;
      }
      minDiff = Math.min(minDiff, hammingHex(faceUp[i].phash, faceUp[j].phash));
    }
  }
  const maxSame = Math.max(...sameDist);
  assert.ok(maxSame < minDiff, `同图案最大距离 ${maxSame} 应 < 异图案最小距离 ${minDiff}`);
});

test("UI 树卡槽提取：叠层去重、排序稳定、HUD/背景被过滤", () => {
  // 模拟 ui3.xml：每卡 3 个同 bounds 叠层 + 干扰节点（HUD 大背景、小图标）
  const nodes: Array<{ className: string; x: number; y: number; width: number; height: number }> = [];
  for (const y of ROWS) {
    for (const x of COLS) {
      for (let dup = 0; dup < 3; dup += 1) {
        nodes.push({ className: "android.view.View", x, y, width: CW, height: CH });
      }
    }
  }
  nodes.push({ className: "android.view.View", x: 0, y: 0, width: 1236, height: 600 }); // HUD 大背景
  nodes.push({ className: "android.view.View", x: 600, y: 1200, width: 40, height: 40 }); // 小图标
  nodes.push({ className: "android.widget.TextView", x: 95, y: 570, width: 325, height: 433 }); // 非 View
  const slots2 = extractCardSlots(nodes, 1236, 2664);
  assert.equal(slots2.length, 12);
  // 排序 = 先行后列
  assert.deepEqual(slots2[0], { x1: 95, y1: 570, x2: 420, y2: 1003 });
  assert.deepEqual(slots2[4], { x1: 456, y1: 1039, x2: 781, y2: 1472 });
});

test("UI 树卡槽提取：泡用户机型回归（1264×2809 屏、460×616 卡，旧版恒为 0）", () => {
  // 2026-12-29 泡用户日志：卡槽提取 count:0。她的屏幕约 1264×2809，
  // 卡片节点约 460×616（视频帧实测换算）。旧版按硬编码 1236 算出
  // 边长上限 618 + 底部过滤带 2530，616 贴边 + 第三排底边 2653 越带，
  // 全部节点被滤光。新版按「同尺寸聚类取最大组」，跨机型不依赖屏宽比例。
  const nodes: Array<{ className: string; x: number; y: number; width: number; height: number }> = [];
  const xs = [141, 665];
  const ys = [671, 1355, 2038];
  for (const y of ys) {
    for (const x of xs) {
      for (let dup = 0; dup < 2; dup += 1) {
        nodes.push({ className: "android.view.View", x, y, width: 460, height: 616 });
      }
    }
  }
  // 干扰：HUD 大背景、分数卡、小图标、贴顶节点
  nodes.push({ className: "android.view.View", x: 0, y: 0, width: 1264, height: 700 });
  nodes.push({ className: "android.view.View", x: 60, y: 300, width: 1140, height: 240 });
  nodes.push({ className: "android.view.View", x: 600, y: 1200, width: 48, height: 48 });
  const slots = extractCardSlots(nodes, 1264, 2809);
  assert.equal(slots.length, 6, `应聚出 6 个卡槽，实际 ${slots.length}`);
  // 排序 = 先行后列
  assert.deepEqual(slots[0], { x1: 141, y1: 671, x2: 601, y2: 1287 });
  assert.deepEqual(slots[1], { x1: 665, y1: 671, x2: 1125, y2: 1287 });
  assert.deepEqual(slots[5], { x1: 665, y1: 2038, x2: 1125, y2: 2654 });
});

test("hueCosine：自身=1，正交分布≈0", () => {
  const a = new Array(36).fill(0);
  a[5] = 1;
  const b = new Array(36).fill(0);
  b[5] = 1;
  const c = new Array(36).fill(0);
  c[20] = 1;
  assert.equal(hueCosine(a, b), 1);
  assert.ok(hueCosine(a, c) < 1e-9);
});

/* ---------------------- HUD 解析（真机 dump 实测值） ---------------------- */

/** 构造最小 UiNode */
function node(text: string, x: number, y: number, width = 200, height = 90): UiNode {
  return {
    index: 0,
    text,
    desc: "",
    resourceId: "",
    className: "android.widget.TextView",
    clickable: false,
    selected: false,
    enabled: true,
    x,
    y,
    width,
    height,
    depth: 0,
  };
}

test("parseCountdown：ui3.xml 实测布局 → 18 秒", () => {
  const nodes = [
    node("目标: 160分", 96, 276, 201, 54),
    node("158分", 96, 345, 203, 98),
    node("x4", 389, 351, 90, 86),
    node("剩余时间", 905, 276, 146, 54),
    node("00:18", 905, 345, 235, 98),
    node("STAGE 3/7", 521, 189, 194, 72),
  ];
  assert.equal(testParseCountdown(nodes), 18);
});

test("parseCountdown：无时间节点返回 null", () => {
  assert.equal(testParseCountdown([node("STAGE 3/7", 521, 189)]), null);
});

test("parseScore：跳过「目标」取当前分", () => {
  const nodes = [
    node("目标: 160分", 96, 276, 201, 54),
    node("108分", 96, 345, 100, 98),
    node("剩余时间", 905, 276, 146, 54),
    node("00:19", 905, 345, 235, 98),
  ];
  assert.equal(testParseScore(nodes), 108);
});

test("parseScore：y>500 的分数不算当前分", () => {
  assert.equal(testParseScore([node("30分", 96, 800)]), null);
});

test("进度上报语义：计数器=轮数（第 X/共运行次数），关数只进文案（2027-01-02 用户反馈）", () => {
  const [stage, current, total, message] = stageProgress(2, 10, 3);
  assert.equal(stage, "spin");
  assert.equal(current, 2, "current=第几轮，不是第几关");
  assert.equal(total, 10, "total=运行次数，不是每轮 7 关");
  assert.equal(message, "第 2 轮 · 第 3/7 关", "关数保留在文案里");
});

run();
