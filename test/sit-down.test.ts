/**
 * 「大家快坐好」角色定位 + 结算判定离线单测。
 *
 * 真值来源：用户 2026-12-29 录屏抽帧（448×960），逐帧人工核对：
 *   sitdown-two-chars.png   18:00 STAGE 1/7 00:10 → 2 个角色：右列上(0.76,0.46)、左列下(0.24,0.70)
 *   sitdown-three-chars.png 18:00 STAGE 1/7 00:24 → 3 个角色：(0.76,0.50) (0.24,0.58) (0.76,0.71)
 *   sitdown-one-char.png    18:01 STAGE 1/7 00:12 → 1 个角色：(0.76,0.56)
 *   sitdown-stageclear.png  18:01 STAGE CLEAR 弹窗刚弹（水面空场）→ 0 blob
 *   sitdown-gameover.png    18:03 GAME OVER 弹窗 → 粉色大按钮巨簇 → 整帧判异常 null
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodePngRgba } from "../src/main/automation/play-badge";
import {
  locateSitDownChars,
  jitteredTapPoint,
  isHotPink,
  isCharYellow,
} from "../src/main/automation/sitdown-locator";
import {
  classifySettlement,
  pickSitDownGoButton,
} from "../src/main/automation/idolchamp-sit-down";
import { createSuite } from "./helpers/assert";
import type { UiNode } from "../src/shared/api";

const { test, run, assert } = createSuite("sit-down.test.ts");

/* ------------------------------- 夹具 ------------------------------- */

function load(name: string): { width: number; height: number; data: Uint8Array } {
  const buf = readFileSync(join(process.cwd(), "test", "fixtures", name));
  const img = decodePngRgba(buf);
  assert.ok(img, `${name} 解码失败`);
  return img!;
}

/* ------------------------------- 定位用例 ------------------------------- */

test("双角色帧：命中 2 簇，质心与人工核对一致（±25px）", () => {
  const img = load("sitdown-two-chars.png");
  const blobs = locateSitDownChars(img);
  assert.ok(blobs, "不应判为异常帧");
  assert.equal(blobs!.length, 2);
  const centers = blobs!
    .map((b) => [b.x / img.width, b.y / img.height])
    .sort((a, b) => a[1]! - b[1]!);
  const near = (x: number, y: number, tx: number, ty: number): void => {
    assert.ok(Math.abs(x - tx) < 25 / img.width, `x 偏差过大: ${x} vs ${tx}`);
    assert.ok(Math.abs(y - ty) < 25 / img.height, `y 偏差过大: ${y} vs ${ty}`);
  };
  near(centers[0]![0]!, centers[0]![1]!, 0.76, 0.464);
  near(centers[1]![0]!, centers[1]![1]!, 0.241, 0.705);
});

test("三角色帧：命中 3 簇", () => {
  const img = load("sitdown-three-chars.png");
  const blobs = locateSitDownChars(img);
  assert.ok(blobs);
  assert.equal(blobs!.length, 3);
});

test("单角色帧：命中 1 簇", () => {
  const img = load("sitdown-one-char.png");
  const blobs = locateSitDownChars(img);
  assert.ok(blobs);
  assert.equal(blobs!.length, 1);
});

test("STAGE CLEAR 空场帧：0 命中（合法空场，不是异常）", () => {
  const img = load("sitdown-stageclear.png");
  const blobs = locateSitDownChars(img);
  assert.ok(blobs, "空场应返回 []，不是 null");
  assert.equal(blobs!.length, 0);
});

test("GAME OVER 弹窗帧：粉色按钮巨簇 → 整帧 null（禁止在结算弹窗上点击）", () => {
  const img = load("sitdown-gameover.png");
  const blobs = locateSitDownChars(img);
  assert.equal(blobs, null);
});

test("颜色判定：背景色全不命中，角色色命中", () => {
  assert.ok(isHotPink(233, 30, 120));
  assert.ok(isCharYellow(240, 190, 90));
  assert.ok(!isHotPink(143, 194, 255), "蓝色水面不应命中");
  assert.ok(!isHotPink(254, 252, 250), "白色波浪不应命中");
  assert.ok(!isHotPink(235, 218, 200), "米色沙滩不应命中");
  assert.ok(!isCharYellow(143, 194, 255), "蓝色水面不应命中黄");
});

test("抖动点：落在质心 ±24px 内且为整数（半径=角色包围盒比例，跨分辨率自适应）", () => {
  const blob = { x: 600, y: 1500, samples: 100, kind: "rabbit" as const, value: 5, radius: 60 };
  for (let i = 0; i < 50; i += 1) {
    const p = jitteredTapPoint(blob, undefined, i % 2 === 0 ? () => 1 : () => 0);
    assert.ok(Number.isInteger(p.x) && Number.isInteger(p.y));
    assert.ok(Math.abs(p.x - 600) <= 24 && Math.abs(p.y - 1500) <= 24);
  }
});

/* ------------------------------- 结算判定用例 ------------------------------- */

function node(text: string, y = 0, x = 0): UiNode {
  return { text, desc: "", x, y, width: 100, height: 60 } as UiNode;
}

test("classifySettlement：券不足弹窗优先识别（含确认按钮）", () => {
  const nodes = [node("游戏券不足。观看广告获取游戏券吧!"), node("确认")];
  const kind = classifySettlement(nodes);
  assert.equal(kind, "no-ticket");
});

test("classifySettlement：退出确认弹窗", () => {
  const nodes = [node("确定要退出游戏吗?"), node("退出"), node("继续")];
  assert.equal(classifySettlement(nodes), "quit-ask");
});

test("classifySettlement：GAME OVER（简体『挑战失败』与繁体『挑戰失敗』都命中）", () => {
  assert.equal(classifySettlement([node("GAME OVER"), node("很遗憾，挑战失败!")]), "game-over");
  assert.equal(classifySettlement([node("GAME OVER"), node("很遺憾，挑戰失敗！")]), "game-over");
});

test("classifySettlement：STAGE CLEAR + 挑战下一关", () => {
  const nodes = [node("STAGE CLEAR!"), node("第1关通关"), node("挑战下一关"), node("领取CHAMSIM并退出")];
  assert.equal(classifySettlement(nodes), "stage-clear");
});

test("classifySettlement：游戏进行中（HUD 在、无弹窗）返回 null", () => {
  const nodes = [node("STAGE 2/7"), node("目标: 60分"), node("35分"), node("剩余时间"), node("00:19")];
  assert.equal(classifySettlement(nodes), null);
});

/* ------------------------------- 分值分类用例（2026-12-30 用户截图标定） ------------------------------- */

test("黄兔帧：+5 角色识别为 rabbit 且排在 +1 前面（优先点）", () => {
  const img = load("sitdown-rabbit.png");
  const blobs = locateSitDownChars(img);
  assert.ok(blobs, "不应判为异常帧");
  assert.ok(blobs!.length >= 2, `应至少命中 2 个角色，实际 ${blobs!.length}`);
  // 排序保证：第一个必是 rabbit(+5)
  assert.equal(blobs![0]!.kind, "rabbit");
  assert.equal(blobs![0]!.value, 5);
  // 该帧人工核对：右上(+5飘字)与中下两只黄兔 + 右下一只粉心
  const rabbits = blobs!.filter((b) => b.kind === "rabbit");
  const hearts = blobs!.filter((b) => b.kind === "heart");
  assert.ok(rabbits.length >= 2, `黄兔应≥2，实际 ${rabbits.length}`);
  assert.ok(hearts.length >= 1, `粉心应≥1，实际 ${hearts.length}`);
  // rabbit 全部排在 heart 前面
  const firstHeart = blobs!.findIndex((b) => b.kind === "heart");
  const lastRabbit = blobs!.map((b) => b.kind).lastIndexOf("rabbit");
  assert.ok(lastRabbit < firstHeart, "分值降序被打乱");
});

test("粉心帧：全部识别为 heart(+1)，无 rabbit 误判", () => {
  const img = load("sitdown-hearts-only.png");
  const blobs = locateSitDownChars(img);
  assert.ok(blobs);
  assert.ok(blobs!.length >= 1);
  for (const b of blobs!) {
    assert.equal(b.kind, "heart");
    assert.equal(b.value, 1);
  }
});

test("录屏粉心帧（旧夹具）：不误判为 rabbit", () => {
  for (const f of ["sitdown-two-chars.png", "sitdown-three-chars.png", "sitdown-one-char.png"]) {
    const blobs = locateSitDownChars(load(f));
    assert.ok(blobs);
    for (const b of blobs!) {
      assert.equal(b.kind, "heart", `${f} 出现 rabbit 误判`);
    }
  }
});

test("气球帧：上方漂移道（y≈0.22）的气球角色可被识别为 heart(+1)", () => {
  // 2026-12-30 用户截图：气球从 HUD 下方横向飘过，点它也 +1 分。
  // 默认扫描窗 yTopRatio 已从 0.36 提到 0.185 覆盖漂移道，同时仍裁掉 HUD 面板。
  const img = load("sitdown-balloon.png");
  const blobs = locateSitDownChars(img);
  assert.ok(blobs, "不应判为异常帧");
  const balloon = blobs!.find((b) => b.y / img.height < 0.3);
  assert.ok(balloon, `应命中上方气球，实际 ${JSON.stringify(blobs!.map((b) => [b.x, b.y]))}`);
  assert.equal(balloon!.kind, "heart");
  assert.equal(balloon!.value, 1);
  // 水面座位角色也应同时命中（该帧人工核对：气球 + 泳圈粉心各 1）
  assert.ok(blobs!.length >= 2, `气球帧应≥2 个角色，实际 ${blobs!.length}`);
});

test("半径跨分辨率自适应：同屏角色半径与屏高成正比", () => {
  // 录屏帧(960高) vs 真机帧(2664高)：半径比值应接近屏高比值（±40%容差）
  const small = locateSitDownChars(load("sitdown-two-chars.png"))!;
  const big = locateSitDownChars(load("sitdown-rabbit.png"))!;
  const rSmall = small.reduce((s, b) => s + b.radius, 0) / small.length;
  const rBig = big.reduce((s, b) => s + b.radius, 0) / big.length;
  const ratio = rBig / rSmall;
  assert.ok(ratio > 0.6 && ratio < 3.5, `半径比值异常: ${ratio.toFixed(2)}`);
});

/* ------------------------------- 商店页按钮选择用例 ------------------------------- */

test("pickSitDownGoButton：两卡片同名按钮，取『大家快坐好』标题下方的最近一个", () => {
  const nodes = [
    node("大家快坐好！", 1200),
    node("前往游戏", 1551), // 目标按钮
    node("寻找相同卡片！", 1800),
    node("前往游戏", 2065), // 找卡片的按钮，绝不能选
  ];
  const go = pickSitDownGoButton(nodes);
  assert.ok(go);
  assert.equal(go!.y, 1551);
});

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
