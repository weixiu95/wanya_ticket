/**
 * 「▶ Google Play」暗底白字胶囊识别的单测。
 *
 * ══ 为什么必须有这个 ══
 * 用户 2026-12-21 截图取证：TikTok 系网页广告播完后，屏幕左上角
 * 出现一颗深灰圆角胶囊（白色播放三角 + 白色 Google Play 字样），
 * 程序却判「找不到关闭控件」重启。根因是三条既有识别路都认不到它：
 *   - findInstallPill 只认蓝色条；
 *   - findPlayBadge 要求四色三角同现；
 *   - 模板库没有这颗胶囊。
 * 本文件用合成图钉死「该认的必须认、不该认的必须拒」。
 * 图形按真机比例构造：胶囊约 170×46，位于左上角 (30,120) 一带。
 */

import { createSuite } from "./helpers/assert";
import { findPlayCapsule } from "../src/main/automation/play-badge";
import type { RgbaImage } from "../src/main/automation/image-util";

const suite = createSuite("play-capsule.test.ts");
const { test, assert } = suite;

const SCREEN_W = 1236;
const SCREEN_H = 2664;

function canvas(width: number, height: number, bg: [number, number, number]): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = bg[0];
    data[i * 4 + 1] = bg[1];
    data[i * 4 + 2] = bg[2];
    data[i * 4 + 3] = 255;
  }
  return { width, height, data };
}

function put(image: RgbaImage, x: number, y: number, color: [number, number, number]): void {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) {
    return;
  }
  const i = (y * image.width + x) * 4;
  image.data[i] = color[0];
  image.data[i + 1] = color[1];
  image.data[i + 2] = color[2];
  image.data[i + 3] = 255;
}

function fillRect(
  image: RgbaImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: [number, number, number],
): void {
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      put(image, x, y, color);
    }
  }
}

/** 画一颗向右的实心播放三角 */
function drawTriangle(image: RgbaImage, cx: number, cy: number, size: number): void {
  const half = Math.round(size / 2);
  for (let dy = -half; dy <= half; dy += 1) {
    // 每行宽度随 |dy| 收窄，形成 ▶
    const rowHalf = Math.round(half * (1 - Math.abs(dy) / (half + 1)) * 1.4);
    for (let dx = -Math.round(half * 0.55); dx <= Math.round(half * 0.55); dx += 1) {
      if (dx >= -rowHalf && dx <= rowHalf) {
        put(image, cx + dx, cy + dy, [250, 250, 250]);
      }
    }
  }
}

/** 画一行「单词」：若干个竖条模拟字母，条间留空隙，总宽不超过 avail */
function drawWord(
  image: RgbaImage,
  x0: number,
  cy: number,
  letters: number,
  avail: number,
  bg: [number, number, number],
): void {
  const pitch = Math.max(8, Math.floor(avail / letters));
  const lw = Math.max(4, pitch - 4);
  for (let l = 0; l < letters; l += 1) {
    const lx = x0 + l * pitch;
    fillRect(image, lx, cy - 13, lx + lw, cy + 13, [250, 250, 250]);
    // 字母中间挖空更像文字而不是实心条
    fillRect(image, lx + 2, cy - 8, lx + lw - 3, cy + 8, bg);
  }
}

/** 按真机样式画一颗胶囊：暗底圆角 + 白三角 + 白「Google Play」 */
function drawCapsule(
  image: RgbaImage,
  x0: number,
  y0: number,
  w: number,
  h: number,
): { cx: number; cy: number } {
  fillRect(image, x0, y0, x0 + w, y0 + h, [58, 58, 64]);
  const cy = y0 + Math.round(h / 2);
  drawTriangle(image, x0 + 20, cy, 22);
  drawWord(image, x0 + 42, cy, 11, w - 52, [58, 58, 64]);
  return { cx: x0 + Math.round(w / 2), cy };
}

/* -------------------------------------------------------------------------- */

test("暗底胶囊 + 白三角 + 白字：必须认出，中心落在胶囊上", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [18, 12, 30]);
  const { cx, cy } = drawCapsule(image, 30, 120, 170, 46);
  const found = findPlayCapsule(image);
  assert.ok(found, "应当找到胶囊");
  assert.ok(Math.abs(found!.x - cx) <= 90, `x 偏差过大: ${found!.x} vs ${cx}`);
  assert.ok(Math.abs(found!.y - cy) <= 40, `y 偏差过大: ${found!.y} vs ${cy}`);
});

test("亮底画面上同样认得出（胶囊自带暗底，与背景无关）", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [230, 210, 160]);
  const { cx, cy } = drawCapsule(image, 40, 160, 170, 46);
  const found = findPlayCapsule(image);
  assert.ok(found, "亮底也应识别");
  assert.ok(Math.abs(found!.x - cx) <= 90 && Math.abs(found!.y - cy) <= 40);
});

/**
 * ══ 真机实测（2026-12-28 荣耀Magic9 轮盘第 2 支 ShopBack）══
 * 这颗胶囊约 380×70（1236 宽屏基准），旧固定 200×56 窗只能裁到
 * 半截字，永远凑不出「窄团+空隙+宽行」整行结构；且 adb 截图压缩后
 * 白字灰度只有 140~190，旧 >200 阈值整行失明。用户截到的大胶囊
 * 识别器全程「看不见」，唤醒了四五次点的却是蓝色海报假命中。
 * 本用例钉死双档窗 + 低阈值必须认得大胶囊。
 */
test("大胶囊（~380×70，ShopBack 款）：双档窗必须认出", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [18, 12, 30]);
  const { cx, cy } = drawCapsule(image, 30, 120, 380, 70);
  const found = findPlayCapsule(image);
  assert.ok(found, "大胶囊也应识别（1.9× 档窗）");
  assert.ok(Math.abs(found!.x - cx) <= 110, `x 偏差过大: ${found!.x} vs ${cx}`);
  assert.ok(Math.abs(found!.y - cy) <= 50, `y 偏差过大: ${found!.y} vs ${cy}`);
});

/**
 * 同场景的另一半：压缩后的「灰白字」（150~190 灰度，非纯白 250）。
 * 旧 >200 阈值下这行字一个像素都不达标。
 */
test("灰白字大胶囊（adb 压缩后 150~190 灰度）：必须认出", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [18, 12, 30]);
  const { cx, cy } = drawCapsule(image, 30, 120, 380, 70);
  // 把全部「白」像素压到 160 灰度（模拟 adb 压缩）
  for (let i = 0; i < image.data.length; i += 4) {
    if (image.data[i] > 240) {
      image.data[i] = 160;
      image.data[i + 1] = 160;
      image.data[i + 2] = 162;
    }
  }
  const found = findPlayCapsule(image);
  assert.ok(found, "压缩后的灰白字胶囊也必须认出");
  assert.ok(Math.abs(found!.x - cx) <= 110 && Math.abs(found!.y - cy) <= 50);
});

test("只有白字没有三角：不能误认（普通广告文案）", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [10, 10, 14]);
  // 暗底 + 一行文字，但左侧没有播放三角
  fillRect(image, 30, 120, 200, 166, [58, 58, 64]);
  drawWord(image, 44, 143, 10, 150, [58, 58, 64]);
  assert.equal(findPlayCapsule(image), null);
});

test("画面中部白字文案（无暗底）：不能误认", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [240, 240, 245]);
  // 亮底上直接画「三角+文字」结构，没有暗底包裹
  drawTriangle(image, 500, 1200, 22);
  drawWord(image, 524, 1200, 11, 190, [240, 240, 245]);
  assert.equal(findPlayCapsule(image), null);
});

test("屏幕右下区域的结构不算（胶囊固定出现在左上）", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [18, 12, 30]);
  drawCapsule(image, 900, 2200, 170, 46);
  assert.equal(findPlayCapsule(image), null);
});

test("纯黑屏（视频信箱边）没有白字：不能误报", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [0, 0, 0]);
  assert.equal(findPlayCapsule(image), null);
});

test("短白字条（如 4 个字母的标题）不够整行宽度：拒认", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [18, 12, 30]);
  fillRect(image, 30, 120, 130, 166, [58, 58, 64]);
  const cy = 143;
  drawTriangle(image, 54, cy, 22);
  drawWord(image, 78, cy, 4, 45, [58, 58, 64]);
  assert.equal(findPlayCapsule(image), null);
});

void suite.run();
