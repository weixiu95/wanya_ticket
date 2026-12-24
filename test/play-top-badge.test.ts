/**
 * 顶部「白底 + 四色三角 + 黑字」Google Play 胶囊识别单测。
 *
 * ══ 为什么必须有这个 ══
 * 用户 2026-12-23 截图取证：zeta 试玩广告倒计时结束后，屏幕最顶端
 * 出现一颗白色圆角胶囊（标准四色播放三角 + 黑色 Google Play 字样），
 * 徽标亮了两次程序都判「这一帧没有看到 Google Play」，5 轮空转后超时。
 * 既有三条识别路都认不到它：
 *   - findPlayCapsule 要求暗底 ≥50%（白底直接不匹配）；
 *   - findInstallPill 只认蓝色条；
 *   - findPlayBadge 搜索域 x < 22%，真机三角在 23% 处。
 * 本文件按真机比例合成图形，钉死「该认的必须认、不该认的必须拒」。
 */

import { createSuite } from "./helpers/assert";
import { findPlayTopBadge } from "../src/main/automation/play-badge";
import type { RgbaImage } from "../src/main/automation/image-util";

const suite = createSuite("play-top-badge.test.ts");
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
      const i = (y * image.width + x) * 4;
      image.data[i] = color[0];
      image.data[i + 1] = color[1];
      image.data[i + 2] = color[2];
      image.data[i + 3] = 255;
    }
  }
}

/** 画一颗 Google Play 四色三角（中心 cx,cy，边长约 size） */
function drawPlayTriangle(
  image: RgbaImage,
  cx: number,
  cy: number,
  size: number,
): void {
  const half = Math.round(size / 2);
  // 左上绿、右上蓝、左下黄、右下红——四色同现即 Play 标
  fillRect(image, cx - half, cy - half, cx, cy - 1, [16, 180, 100]);
  fillRect(image, cx + 1, cy - half, cx + half, cy - 1, [40, 120, 255]);
  fillRect(image, cx - half, cy, cx, cy + half, [255, 200, 40]);
  fillRect(image, cx + 1, cy, cx + half, cy + half, [230, 60, 60]);
}

/** 按真机样式画一颗白底胶囊：白圆角底 + 四色三角 + 黑字 */
function drawTopCapsule(
  image: RgbaImage,
  x0: number,
  y0: number,
  w: number,
  h: number,
): { cx: number; cy: number } {
  fillRect(image, x0, y0, x0 + w, y0 + h, [245, 245, 245]);
  const cy = y0 + Math.round(h / 2);
  const triX = x0 + 24;
  drawPlayTriangle(image, triX, cy, 30);
  // 黑色「Google Play」字样：竖条模拟字母
  for (let l = 0; l < 10; l += 1) {
    const lx = x0 + 48 + l * 14;
    fillRect(image, lx, cy - 12, lx + 8, cy + 12, [30, 30, 30]);
  }
  return { cx: triX, cy };
}

/* -------------------------------------------------------------------------- */

test("顶部白底胶囊 + 四色三角：必须认出，位置落在三角上", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [18, 12, 30]);
  const { cx, cy } = drawTopCapsule(image, 60, 24, 200, 46);
  const found = findPlayTopBadge(image);
  assert.ok(found, "应当找到顶部白底胶囊");
  assert.ok(Math.abs(found!.x - cx) <= 60, `x 偏差过大: ${found!.x} vs ${cx}`);
  assert.ok(Math.abs(found!.y - cy) <= 40, `y 偏差过大: ${found!.y} vs ${cy}`);
});

test("亮底画面上同样认得出（胶囊自带白底）", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [90, 160, 220]);
  const { cx, cy } = drawTopCapsule(image, 120, 40, 200, 46);
  const found = findPlayTopBadge(image);
  assert.ok(found, "蓝天背景也应识别");
  assert.ok(Math.abs(found!.x - cx) <= 60 && Math.abs(found!.y - cy) <= 40);
});

test("只有白底黑字没有四色三角：不能误认（普通顶部横幅）", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [18, 12, 30]);
  fillRect(image, 60, 24, 260, 70, [245, 245, 245]);
  for (let l = 0; l < 10; l += 1) {
    const lx = 80 + l * 16;
    fillRect(image, lx, 38, lx + 9, 58, [30, 30, 30]);
  }
  assert.equal(findPlayTopBadge(image), null);
});

test("画面中部的四色图标不算（搜索域限顶端带）", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [18, 12, 30]);
  // y=1500 远在 14% 屏高（372px）之外
  fillRect(image, 500, 1480, 700, 1526, [245, 245, 245]);
  drawPlayTriangle(image, 540, 1500, 30);
  assert.equal(findPlayTopBadge(image), null);
});

test("纯色屏没有白底和四色：不能误报", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [0, 0, 0]);
  assert.equal(findPlayTopBadge(image), null);
});

test("整屏纯白（无四色三角）：不能误报", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [250, 250, 250]);
  assert.equal(findPlayTopBadge(image), null);
});

void suite.run();
