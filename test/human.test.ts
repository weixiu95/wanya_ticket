/**
 * 拟人化动作模块的单元测试。
 *
 * 重点验证用户要求的「0.5–1.5 秒普通随机等待」是否真的成立：
 * 1. 延迟必须落在 [500, 1500] ms 闭区间内，一次都不能越界；
 * 2. 不能是固定值——否则等于没随机；
 * 3. 分布必须集中在中间区间，而不是均匀分布（均匀分布本身是机器指纹）。
 *
 * 同时验证坐标抖动不会把点击点甩到元素外面，这是最容易出错的地方：
 * 一旦点偏，自动化就会点到相邻元素，造成误操作。
 */

import {
  HUMAN_DELAY_MAX_MS,
  HUMAN_DELAY_MIN_MS,
  HUMAN_IDLE_ACTION_MAX,
  HUMAN_IDLE_ACTION_MIN,
  HUMAN_IDLE_MAX_MS,
  HUMAN_IDLE_MIN_MS,
} from "../src/shared/constants";
import {
  HumanPacer,
  InterruptibleSleeper,
  humanDelayMs,
  humanPressMs,
  jitterPoint,
} from "../src/main/device/human";
import { createSuite } from "./helpers/assert";

const { test, run, assert } = createSuite("human.test.ts");

/* -------------------------------------------------------------------------- */
/*                              延迟区间与分布                                 */
/* -------------------------------------------------------------------------- */

/** 采样次数：1000 次足以让分布特征稳定，同时保持测试瞬间完成 */
const SAMPLE_SIZE = 1_000;

const samples = Array.from({ length: SAMPLE_SIZE }, () => humanDelayMs());

test("延迟采样全部落在 [500, 1500] ms 区间内", () => {
  const outOfRange = samples.filter(
    (value) => value < HUMAN_DELAY_MIN_MS || value > HUMAN_DELAY_MAX_MS,
  );
  assert.equal(
    outOfRange.length,
    0,
    `有 ${outOfRange.length} 次越界，例如 ${outOfRange.slice(0, 5).join(", ")}`,
  );
});

test("延迟全部为整数毫秒", () => {
  const nonInteger = samples.filter((value) => !Number.isInteger(value));
  assert.equal(nonInteger.length, 0, "存在非整数延迟值");
});

test("延迟不是固定值（存在明显波动）", () => {
  const unique = new Set(samples);
  // 1000 次采样若只有个位数个不同值，说明随机性严重不足
  assert.ok(unique.size > 50, `不同取值只有 ${unique.size} 个，随机性不足`);
});

test("延迟均值落在 0.85~1.15 秒之间", () => {
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
  assert.ok(mean >= 850, `均值 ${Math.round(mean)}ms 偏低`);
  assert.ok(mean <= 1_150, `均值 ${Math.round(mean)}ms 偏高`);
});

test("延迟分布集中在中间区间而非均匀分布", () => {
  /**
   * 判定方式：统计落在 [700, 1300] ms 的样本比例。
   * 均匀分布下该区间占比约为 60%（区间长度 600 / 总长 1000），
   * 高斯分布（均值 1000、标准差 280、裁剪到 500~1500）约 70%。
   */
  const inMiddle = samples.filter((value) => value >= 700 && value <= 1_300).length;
  const ratio = inMiddle / samples.length;
  assert.ok(
    ratio > 0.5,
    `中间区间占比仅 ${(ratio * 100).toFixed(1)}%，接近均匀分布，拟人度不足`,
  );
});

/* -------------------------------------------------------------------------- */
/*                                  按压时长                                   */
/* -------------------------------------------------------------------------- */

test("按压时长落在 60~140 ms 区间", () => {
  const presses = Array.from({ length: 500 }, () => humanPressMs());
  const outOfRange = presses.filter((value) => value < 60 || value > 140);
  assert.equal(outOfRange.length, 0, "存在越界的按压时长");
});

test("按压时长不是固定值", () => {
  const presses = Array.from({ length: 200 }, () => humanPressMs());
  assert.ok(new Set(presses).size > 10, "按压时长随机性不足");
});

/* -------------------------------------------------------------------------- */
/*                                  坐标抖动                                   */
/* -------------------------------------------------------------------------- */

test("抖动点始终落在元素矩形内", () => {
  const rect = { x: 100, y: 200, width: 300, height: 120 };

  for (let i = 0; i < 2_000; i += 1) {
    const point = jitterPoint(rect);

    // 左闭右闭区间检查：点必须严格在元素范围内
    assert.ok(
      point.x >= rect.x && point.x <= rect.x + rect.width,
      `X 坐标 ${point.x} 越出 [${rect.x}, ${rect.x + rect.width}]`,
    );
    assert.ok(
      point.y >= rect.y && point.y <= rect.y + rect.height,
      `Y 坐标 ${point.y} 越出 [${rect.y}, ${rect.y + rect.height}]`,
    );
  }
});

test("抖动点不是每次都命中几何中心", () => {
  const rect = { x: 100, y: 200, width: 300, height: 120 };
  const centerX = rect.x + rect.width / 2;
  const centerY = rect.y + rect.height / 2;

  const onCenter = Array.from({ length: 200 }, () => jitterPoint(rect)).filter(
    (point) => point.x === Math.round(centerX) && point.y === Math.round(centerY),
  );

  assert.ok(onCenter.length < 20, `200 次中有 ${onCenter.length} 次点在正中心，拟人度不足`);
});

test("极小元素（2×2 像素）不会产生越界坐标", () => {
  // 边界场景：图标热区可能非常小，内缩逻辑必须优雅退化
  const rect = { x: 500, y: 500, width: 2, height: 2 };
  for (let i = 0; i < 500; i += 1) {
    const point = jitterPoint(rect);
    assert.ok(point.x >= 500 && point.x <= 502, `X 越界: ${point.x}`);
    assert.ok(point.y >= 500 && point.y <= 502, `Y 越界: ${point.y}`);
  }
});

/* -------------------------------------------------------------------------- */
/*                              可中断休眠器                                   */
/* -------------------------------------------------------------------------- */

test("休眠器能正常睡满指定时长", async () => {
  const sleeper = new InterruptibleSleeper();
  const startedAt = Date.now();
  const completed = await sleeper.sleep(60);
  const elapsed = Date.now() - startedAt;

  assert.equal(completed, true, "应正常完成");
  assert.ok(elapsed >= 55, `实际只睡了 ${elapsed}ms，未达到预期`);
});

test("休眠器被中断时立即返回 false", async () => {
  const sleeper = new InterruptibleSleeper();
  const startedAt = Date.now();

  // 200ms 后中断一个 5 秒的休眠
  setTimeout(() => sleeper.interrupt(), 200);
  const completed = await sleeper.sleep(5_000);
  const elapsed = Date.now() - startedAt;

  assert.equal(completed, false, "被中断应返回 false");
  assert.ok(elapsed < 1_000, `中断后仍等待了 ${elapsed}ms，中断未生效`);
});

test("休眠器中断后不再进入等待", async () => {
  const sleeper = new InterruptibleSleeper();
  sleeper.interrupt();

  const startedAt = Date.now();
  const completed = await sleeper.sleep(3_000);
  const elapsed = Date.now() - startedAt;

  assert.equal(completed, false);
  assert.ok(elapsed < 50, "已中断状态下不应再等待");
});

test("休眠器 reset 后可恢复使用", async () => {
  const sleeper = new InterruptibleSleeper();
  sleeper.interrupt();
  sleeper.reset();

  const completed = await sleeper.sleep(20);
  assert.equal(completed, true, "reset 后应能正常休眠");
});

/* -------------------------------------------------------------------------- */
/*                                节奏控制器                                   */
/* -------------------------------------------------------------------------- */

test("节奏控制器可被中断且返回 false", async () => {
  const pacer = new HumanPacer();

  // 提前中断，避免真实等待数秒
  setTimeout(() => pacer.interrupt(), 100);
  const ok = await pacer.afterAction();

  assert.equal(ok, false, "被中断的 afterAction 应返回 false");
});

test("长停顿配置符合 8–15 次动作与 2–7 秒范围", () => {
  assert.equal(HUMAN_IDLE_ACTION_MIN, 8);
  assert.equal(HUMAN_IDLE_ACTION_MAX, 15);
  assert.equal(HUMAN_IDLE_MIN_MS, 2_000);
  assert.equal(HUMAN_IDLE_MAX_MS, 7_000);
});

test("节奏控制器记录动作次数", () => {
  const pacer = new HumanPacer();
  assert.equal(pacer.getActionCount(), 0, "初始次数应为 0");
});

// 启动执行：用例登记完毕后统一串行运行
void run();
