/**
 * 广告关闭控件的像素形状识别。
 *
 * ══ 这个文件守的是哪条底线 ══
 *
 * 用户规则 1「优先匹配已知广告样式」、规则 2「找不到关闭控件就判卡死重启，
 * 不要盲目乱点」。这两条的前提是：**识别出来的东西必须真的是叉**。
 *
 * 真机踩过的坑（2026-12-18，HONOR MLY-AN00 / 1236×2664）：
 *   灰度相关模板把 Encar 广告的红色方块 logo 认成关闭叉，score 0.80，
 *   坐标 (444,2001) 落在画面正中，点下去直接跳浏览器 —— 既没关掉广告，
 *   还把流程带出了 App。灰度相关只比明暗走势、不比形状，任何带白字的方块都能拿高分。
 *
 * 所以本文件的用例分两类：
 *   1. **该认的必须认**：黑底白叉、白底黑叉（局部对比度二值化的两种情形）；
 *   2. **不该认的必须拒**：实心方块、圆环、十字、彩色 logo、跳转箭头。
 *      箭头单独成一类，因为点它是「进下一段广告」，不是关闭。
 *
 * 全部用合成图形，不依赖真机截图，保证测试可在任何机器上跑。
 * 图形的尺寸与位置按真机比例（1236×2664，叉约 70px、贴右上角）构造。
 */

import { createSuite } from "./helpers/assert";
import {
  cornerWindows,
  findAdGlyphs,
  glyphShapeGate,
  hasNotificationBanner,
  scoreArrowGlyph,
  scoreCloseGlyph,
  verifyGlyphAt,
} from "../src/main/automation/ad-glyphs";
import type { RgbaImage } from "../src/main/automation/image-util";

const suite = createSuite("ad-glyphs.test.ts");
const { test, assert } = suite;

/* -------------------------------------------------------------------------- */
/*                              合成图形工具                                   */
/* -------------------------------------------------------------------------- */

/** 真机屏幕尺寸（HONOR MLY-AN00，密度 Override 476） */
const SCREEN_W = 1236;
const SCREEN_H = 2664;

/** 造一张纯色底图 */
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

/** 画一条粗线段（用圆形笔刷，保证连通） */
function stroke(
  image: RgbaImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  thickness: number,
  color: [number, number, number],
): void {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2;
  const radius = Math.max(1, Math.round(thickness / 2));
  for (let s = 0; s <= steps; s += 1) {
    const t = steps === 0 ? 0 : s / steps;
    const cx = Math.round(x0 + (x1 - x0) * t);
    const cy = Math.round(y0 + (y1 - y0) * t);
    for (let dy = -radius; dy <= radius; dy += 1) {
      for (let dx = -radius; dx <= radius; dx += 1) {
        if (dx * dx + dy * dy <= radius * radius) {
          put(image, cx + dx, cy + dy, color);
        }
      }
    }
  }
}

/** 画一个 ✕（两条对角线在中心相交） */
function drawCross(
  image: RgbaImage,
  cx: number,
  cy: number,
  size: number,
  color: [number, number, number],
  thickness = Math.max(3, Math.round(size * 0.13)),
): void {
  const half = Math.round(size / 2);
  stroke(image, cx - half, cy - half, cx + half, cy + half, thickness, color);
  stroke(image, cx + half, cy - half, cx - half, cy + half, thickness, color);
}

/** 画一个 » （两个折角，墨偏右） */
function drawArrow(
  image: RgbaImage,
  cx: number,
  cy: number,
  size: number,
  color: [number, number, number],
): void {
  const half = Math.round(size / 2);
  const thick = Math.max(3, Math.round(size * 0.13));
  // 两个 «» 的折角：左侧留白，墨集中在右半
  for (const offset of [-Math.round(size * 0.22), Math.round(size * 0.22)]) {
    stroke(image, cx + offset - half * 0.4, cy - half, cx + offset + half * 0.4, cy, thick, color);
    stroke(image, cx + offset + half * 0.4, cy, cx + offset - half * 0.4, cy + half, thick, color);
  }
}

/**
 * 画一个**分离的小尺寸** »：两个折角各自宽度不足 minSize、中间留缝，
 * 复刻 2026-12-28 塔1 荣耀Magic9 多段海报广告的换段箭头（真机约 42px，
 * 两角隔约 7px）。旧实现 4-邻域切块把 » 拆成左右两半角，单块过不了
 * minSize，整颗箭头形状层完全漏检。参数按 1080 宽的 debug_split3 实测
 * 命中几何缩放到 1236 宽（比例 1.14）。
 */
function drawSplitArrow(
  image: RgbaImage,
  cx: number,
  cy: number,
  color: [number, number, number],
): void {
  const scale = image.width / 1080;
  const off = Math.round(12 * scale);
  const arm = Math.round(11 * scale);
  const half = Math.round(17 * scale);
  const thick = Math.max(3, Math.round(5 * scale));
  for (const o of [-off, off]) {
    const tip = cx + o;
    stroke(image, tip - arm, cy - half, tip, cy, thick, color);
    stroke(image, tip, cy, tip - arm, cy + half, thick, color);
  }
}

/** 画一个空心圆环（中心是空的，四象限均衡但不是叉） */
function drawRing(
  image: RgbaImage,
  cx: number,
  cy: number,
  size: number,
  color: [number, number, number],
): void {
  const radius = size / 2;
  const thick = Math.max(3, Math.round(size * 0.13));
  for (let a = 0; a < 360; a += 1) {
    const rad = (a * Math.PI) / 180;
    const x = Math.round(cx + Math.cos(rad) * radius);
    const y = Math.round(cy + Math.sin(rad) * radius);
    for (let dy = -thick; dy <= thick; dy += 1) {
      for (let dx = -thick; dx <= thick; dx += 1) {
        if (dx * dx + dy * dy <= thick * thick) {
          put(image, x + dx, y + dy, color);
        }
      }
    }
  }
}

/** 画一个实心方块（Encar logo 的形状特征） */
function drawBlock(
  image: RgbaImage,
  cx: number,
  cy: number,
  size: number,
  color: [number, number, number],
): void {
  const half = Math.round(size / 2);
  for (let y = cy - half; y <= cy + half; y += 1) {
    for (let x = cx - half; x <= cx + half; x += 1) {
      put(image, x, y, color);
    }
  }
}

/** 画一个十字 +（四象限均衡、中心有墨，但轴向占优、对角空） */
function drawPlus(
  image: RgbaImage,
  cx: number,
  cy: number,
  size: number,
  color: [number, number, number],
): void {
  const half = Math.round(size / 2);
  const thick = Math.max(3, Math.round(size * 0.13));
  stroke(image, cx - half, cy, cx + half, cy, thick, color);
  stroke(image, cx, cy - half, cx, cy + half, thick, color);
}

/** 把连通块手工构造成 16×16 网格（直接测形状门禁，不经二值化） */
function gridFrom(rows: string[]): number[][] {
  return rows.map((row) => row.split("").map((ch) => (ch === "#" ? 1 : 0)));
}

/** 生成一个 ✕ 的 16×16 网格 */
function crossGrid(): number[][] {
  const size = 16;
  const rows: string[] = [];
  for (let y = 0; y < size; y += 1) {
    let row = "";
    for (let x = 0; x < size; x += 1) {
      const onDiagonal = Math.abs(x - y) <= 1 || Math.abs(x - (size - 1 - y)) <= 1;
      row += onDiagonal ? "#" : ".";
    }
    rows.push(row);
  }
  return gridFrom(rows);
}

/** 生成一个 » 的 16×16 网格：左半留白，右半两个折角 */
function arrowGrid(): number[][] {
  const size = 16;
  const grid: number[][] = Array.from({ length: size }, () => Array<number>(size).fill(0));
  for (const shift of [4, 10]) {
    for (let y = 0; y < size; y += 1) {
      const distanceFromMid = Math.abs(y - 7.5);
      const x = Math.round(shift + (7.5 - distanceFromMid) * 0.5);
      for (let d = 0; d < 2; d += 1) {
        if (x + d < size) {
          grid[y]![x + d] = 1;
        }
      }
    }
  }
  return grid;
}

/* -------------------------------------------------------------------------- */
/*                          形状门禁：该认的必须认                              */
/* -------------------------------------------------------------------------- */

test("✕ 网格通过形状门禁（四象限均衡 + 中心相交 + 对角占优）", () => {
  const score = scoreCloseGlyph(crossGrid());
  assert.ok(score > 0.5, `叉的形状分应明显为正，实际 ${score}`);
});

test("» 网格不算叉，但算箭头 —— 两者绝不能混", () => {
  const grid = arrowGrid();
  assert.equal(scoreCloseGlyph(grid), 0, "箭头四象限不均衡，不能当关闭叉");
  assert.ok(scoreArrowGlyph(grid) > 0.4, "箭头应被识别为箭头");
});

test("✕ 不算箭头（墨不偏右）", () => {
  assert.equal(scoreArrowGlyph(crossGrid()), 0);
});

/* -------------------------------------------------------------------------- */
/*                        形状门禁：不该认的必须拒                              */
/* -------------------------------------------------------------------------- */

test("圆环不算叉：中心是空的（这是模板命中复核最常遇到的形状）", () => {
  const size = 16;
  const grid: number[][] = Array.from({ length: size }, () => Array<number>(size).fill(0));
  for (let a = 0; a < 360; a += 2) {
    const rad = (a * Math.PI) / 180;
    const x = Math.round(7.5 + Math.cos(rad) * 7);
    const y = Math.round(7.5 + Math.sin(rad) * 7);
    if (x >= 0 && x < size && y >= 0 && y < size) {
      grid[y]![x] = 1;
    }
  }
  assert.equal(glyphShapeGate(grid, true), null, "圆环中心无墨，strict 必须拒");
});

test("十字 + 不算叉：轴向占优、对角为空", () => {
  const size = 16;
  const rows: string[] = [];
  for (let y = 0; y < size; y += 1) {
    let row = "";
    for (let x = 0; x < size; x += 1) {
      row += Math.abs(x - 7) <= 1 || Math.abs(y - 7) <= 1 ? "#" : ".";
    }
    rows.push(row);
  }
  assert.equal(scoreCloseGlyph(gridFrom(rows)), 0);
});

test("实心方块不算叉：这是 Encar logo 误报的形状特征", () => {
  const size = 16;
  const grid: number[][] = Array.from({ length: size }, () => Array<number>(size).fill(1));
  // 实心方块对角与轴向一样多，diagonal <= axial，必须拒
  assert.equal(glyphShapeGate(grid, true), null);
});

test("墨太少（不足 8 格）直接拒，避免噪点被当成图标", () => {
  const size = 16;
  const grid: number[][] = Array.from({ length: size }, () => Array<number>(size).fill(0));
  grid[0]![0] = 1;
  grid[15]![15] = 1;
  assert.equal(glyphShapeGate(grid, true), null);
});

test("四象限严重不均（墨全在左上）直接拒", () => {
  const size = 16;
  const grid: number[][] = Array.from({ length: size }, () => Array<number>(size).fill(0));
  for (let y = 0; y < 7; y += 1) {
    for (let x = 0; x < 7; x += 1) {
      grid[y]![x] = 1;
    }
  }
  assert.equal(glyphShapeGate(grid, true), null);
});

/* -------------------------------------------------------------------------- */
/*                        整图识别：真机比例的合成截图                          */
/* -------------------------------------------------------------------------- */

test("黑底白叉（视频广告）能在右上角被找到", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [10, 10, 12]);
  const cx = 1142;
  const cy = 296;
  drawCross(image, cx, cy, 70, [255, 255, 255]);

  const hits = findAdGlyphs(image);
  const close = hits.find((h) => h.kind === "close");
  assert.ok(close, `应找到关闭叉，实际命中 ${JSON.stringify(hits)}`);
  assert.ok(Math.abs(close.x - cx) <= 20, `x 应接近 ${cx}，实际 ${close.x}`);
  assert.ok(Math.abs(close.y - cy) <= 20, `y 应接近 ${cy}，实际 ${close.y}`);
});

test("白底黑叉（结束页卡片）同样能找到 —— 全局阈值会漏掉这一种", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [250, 250, 250]);
  const cx = 1130;
  const cy = 240;
  drawCross(image, cx, cy, 72, [20, 20, 20]);

  const close = findAdGlyphs(image).find((h) => h.kind === "close");
  assert.ok(close, "白底黑叉必须能识别（局部对比度二值化的意义）");
  assert.ok(Math.abs(close.x - cx) <= 20 && Math.abs(close.y - cy) <= 20);
});

test("画面正中的白色叉不算关闭按钮 —— 只在四角找", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [10, 10, 12]);
  // 画面正中：这正是上次误点浏览器的坐标区域
  drawCross(image, Math.round(SCREEN_W * 0.45), Math.round(SCREEN_H * 0.75), 70, [255, 255, 255]);

  const hits = findAdGlyphs(image);
  assert.equal(hits.length, 0, `画面正中的图形一律不看，实际 ${JSON.stringify(hits)}`);
});

test("彩色实心 logo 不会被认成叉（Encar 误报的直接回归）", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [245, 245, 245]);
  // 红色方块 + 白字，放在右上角窗口内，灰度相关会给高分
  drawBlock(image, 1120, 260, 80, [210, 30, 40]);
  stroke(image, 1095, 260, 1145, 260, 6, [255, 255, 255]);

  const close = findAdGlyphs(image).find((h) => h.kind === "close");
  assert.equal(close, undefined, `彩色方块不能被当成叉，实际 ${JSON.stringify(close)}`);
});

test("右上角圆环不算叉（有些 SDK 把叉画在圆圈里，圆环本身不是叉）", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [12, 12, 14]);
  drawRing(image, 1140, 280, 76, [255, 255, 255]);

  const close = findAdGlyphs(image).find((h) => h.kind === "close");
  assert.equal(close, undefined, "单独的圆环不能判为关闭叉");
});

test("右上角 » 被识别为 arrow，而不是 close", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [12, 12, 14]);
  const cx = 1150;
  const cy = 250;
  drawArrow(image, cx, cy, 74, [255, 255, 255]);

  const hits = findAdGlyphs(image);
  assert.equal(
    hits.find((h) => h.kind === "close"),
    undefined,
    "箭头绝不能被当成关闭按钮（会提前判广告结束）",
  );
  const arrow = hits.find((h) => h.kind === "arrow");
  assert.ok(arrow, `应识别为箭头，实际 ${JSON.stringify(hits)}`);
  assert.ok(Math.abs(arrow.x - cx) <= 25 && Math.abs(arrow.y - cy) <= 25);
});

/**
 * ══ 真机实测（2026-12-28 塔1 荣耀Magic9，用户录屏取证）══
 * 多段海报广告右上角的换段箭头 » 很小（真机约 44×34px），两个折角
 * 之间隔着约 7px 空列。旧实现 4-邻域切块把 » 拆成左右两半角，单块
 * 宽度过不了 minSize，整颗箭头形状层完全漏检——明明画面上挂着 »，
 * 上层却误判「广告已结束」，任务中断。
 * 修好后 mergePairedBlobs 会把两个镜像折角合并成整块再评分，这颗
 * 小尺寸分离 » 必须重新被识别为 arrow（且仍不能当成 close）。
 */
test("小尺寸分离 » （塔1 换段箭头）双折角合并后识别为 arrow", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [12, 12, 14]);
  // 海报底纹：右上角窗口内撒大量 2px 小点（真机海报本就有纹理）。
  // 单点尺寸远小于 minSize，findBlobs 全部丢弃，只负责把整窗 ink
  // 比例抬过 binarize 的 0.002 下限，不产生任何候选块。
  for (let k = 0; k < 260; k += 1) {
    const x = 840 + ((k * 7) % 380);
    const y = 20 + ((k * 13) % 760);
    put(image, x, y, [200, 200, 205]);
    put(image, x + 1, y, [200, 200, 205]);
  }
  const cx = 1130;
  const cy = 230;
  drawSplitArrow(image, cx, cy, [255, 255, 255]);

  const hits = findAdGlyphs(image);
  assert.equal(
    hits.find((h) => h.kind === "close"),
    undefined,
    "分离双折角仍是箭头，不能当关闭叉",
  );
  const arrow = hits.find((h) => h.kind === "arrow");
  assert.ok(arrow, `合并后应识别为 arrow，实际 ${JSON.stringify(hits)}`);
  assert.ok(Math.abs(arrow.x - cx) <= 30 && Math.abs(arrow.y - cy) <= 30);
});

test("韩文「즈」形（上横下撇捺）不算叉 —— sa4/sa6 真机误报回归", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [12, 12, 14]);
  const cx = 357;
  const cy = 373;
  const half = 32;
  const thick = 9;
  // 上半：一条横杠
  stroke(image, cx - half, cy - half + 6, cx + half, cy - half + 6, thick, [255, 255, 255]);
  // 下半：撇捺（从中点向两侧下缘散开）
  stroke(image, cx, cy - 2, cx - half, cy + half, thick, [255, 255, 255]);
  stroke(image, cx, cy - 2, cx + half, cy + half, thick, [255, 255, 255]);

  const close = findAdGlyphs(image).find((h) => h.kind === "close");
  assert.equal(close, undefined, `字形上下不对称，不能当叉，实际 ${JSON.stringify(close)}`);
});

test("Y 形（上分叉下竖）不算叉", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [12, 12, 14]);
  const cx = 1140;
  const cy = 280;
  const half = 32;
  const thick = 8;
  stroke(image, cx - half, cy - half, cx, cy, thick, [255, 255, 255]);
  stroke(image, cx + half, cy - half, cx, cy, thick, [255, 255, 255]);
  stroke(image, cx, cy, cx, cy + half, thick, [255, 255, 255]);

  assert.equal(findAdGlyphs(image).find((h) => h.kind === "close"), undefined);
});

test("实心心形不算箭头 —— after_close.png 橙色爱心图标误报回归", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [110, 120, 125]);
  const cx = 260;
  const cy = 81;
  const half = 18;
  // 实心心形：上宽下尖，恰好满足「中线墨靠右」，但填充率高
  for (let y = -half; y <= half; y += 1) {
    const t = (y + half) / (half * 2);
    const width = Math.round(half * (1 - t * 0.9));
    for (let x = -width; x <= width; x += 1) {
      put(image, cx + x, cy + y, [255, 255, 255]);
    }
  }
  const arrow = findAdGlyphs(image).find((h) => h.kind === "arrow");
  assert.equal(arrow, undefined, `实心图形不能当箭头，实际 ${JSON.stringify(arrow)}`);
});

test("圆环里套一个叉时能找到叉（真实 SDK 常见画法）", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [12, 12, 14]);
  const cx = 1140;
  const cy = 280;
  drawRing(image, cx, cy, 84, [255, 255, 255]);
  drawCross(image, cx, cy, 44, [255, 255, 255], 6);

  const close = findAdGlyphs(image).find((h) => h.kind === "close");
  assert.ok(close, `环内的叉应被找到，实际 ${JSON.stringify(findAdGlyphs(image))}`);
  assert.ok(Math.abs(close.x - cx) <= 25 && Math.abs(close.y - cy) <= 25);
});

/* -------------------------------------------------------------------------- */
/*                          模板命中的形状复核                                  */
/* -------------------------------------------------------------------------- */

test("verifyGlyphAt：真叉位置给出正分", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [10, 10, 12]);
  drawCross(image, 1142, 296, 70, [255, 255, 255]);
  const score = verifyGlyphAt(image, { x: 1142, y: 296 }, 70, "close");
  assert.ok(score >= 0.35, `真叉应过门禁（阈值 0.35），实际 ${score}`);
});

test("verifyGlyphAt：彩色方块位置给 0 —— 挡住 0.80 高分误报", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [245, 245, 245]);
  drawBlock(image, 444, 2001, 80, [210, 30, 40]);
  stroke(image, 419, 2001, 469, 2001, 6, [255, 255, 255]);
  // 这就是真机上 skip2.png 给出的误报坐标
  const score = verifyGlyphAt(image, { x: 444, y: 2001 }, 80, "close");
  assert.equal(score, 0, "彩色实心方块必须被形状门禁拒掉");
});

test("verifyGlyphAt：十字位置给 0", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [10, 10, 12]);
  drawPlus(image, 1140, 280, 70, [255, 255, 255]);
  assert.equal(verifyGlyphAt(image, { x: 1140, y: 280 }, 70, "close"), 0);
});

test("verifyGlyphAt：浮点坐标不越界（真机上崩过 RangeError）", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [10, 10, 12]);
  drawCross(image, 60, 60, 70, [255, 255, 255]);
  // 奇数边长会让 hit.x - side/2 变成小数，cropRegion 必须取整
  assert.doesNotThrow(() => verifyGlyphAt(image, { x: 60, y: 60 }, 71, "close"));
  // 贴边 / 越界坐标同样不能抛
  assert.doesNotThrow(() => verifyGlyphAt(image, { x: 2, y: 2 }, 71, "close"));
  assert.doesNotThrow(() => verifyGlyphAt(image, { x: SCREEN_W - 1, y: SCREEN_H - 1 }, 71, "close"));
});

/* -------------------------------------------------------------------------- */
/*                              角落窗口与通知横幅                              */
/* -------------------------------------------------------------------------- */

test("四角窗口覆盖右上角真实叉位置，且不覆盖画面正中", () => {
  const windows = cornerWindows(SCREEN_W, SCREEN_H);
  assert.equal(windows.length, 4);
  const covers = (x: number, y: number): boolean =>
    windows.some((w) => x >= w.x && x < w.x + w.width && y >= w.y && y < w.y + w.height);
  assert.ok(covers(1142, 296), "真机叉位置必须在窗口内");
  assert.ok(!covers(444, 2001), "误报坐标必须落在窗口外");
  assert.ok(!covers(Math.round(SCREEN_W / 2), Math.round(SCREEN_H / 2)));
});

test("悬浮通知横幅：中间高亮 + 两端仍暗 → 判定有遮挡", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [12, 12, 14]);
  const bandTop = 60;
  const bandBottom = 260;
  for (let y = bandTop; y < bandBottom; y += 1) {
    for (let x = Math.round(SCREEN_W * 0.08); x < Math.round(SCREEN_W * 0.92); x += 1) {
      put(image, x, y, [252, 252, 252]);
    }
  }
  assert.equal(hasNotificationBanner(image), true);
});

test("整屏白底广告不算通知横幅（两端也是亮的）", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [252, 252, 252]);
  assert.equal(hasNotificationBanner(image), false);
});

test("纯黑视频画面不算通知横幅", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [8, 8, 10]);
  assert.equal(hasNotificationBanner(image), false);
});

test("彩色横幅（微信绿色图标条）不算 —— 只认低饱和度高亮条", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [12, 12, 14]);
  for (let y = 60; y < 260; y += 1) {
    for (let x = Math.round(SCREEN_W * 0.08); x < Math.round(SCREEN_W * 0.92); x += 1) {
      put(image, x, y, [40, 190, 90]);
    }
  }
  assert.equal(hasNotificationBanner(image), false);
});

/* -------------------------------------------------------------------------- */
/*                  实心右指三角（arrow2/arrow3 快进键）                        */
/* -------------------------------------------------------------------------- */

/** 生成一个实心右指三角的 16×16 网格（可带右侧竖条，即 ▶|） */
function solidTriangleGrid(withBar: boolean): number[][] {
  const size = 16;
  const grid: number[][] = Array.from({ length: size }, () => Array<number>(size).fill(0));
  for (let y = 0; y < size; y += 1) {
    const width = Math.max(1, Math.round(size * (1 - Math.abs(y - 7.5) / 8)));
    for (let x = 1; x <= width; x += 1) {
      grid[y][x] = 1;
    }
    if (withBar) {
      for (let x = 13; x <= 14; x += 1) grid[y][x] = 1;
    }
  }
  return grid;
}

test("实心 ▶ 网格算箭头（scoreArrowGlyph 实心分支）", () => {
  const score = scoreArrowGlyph(solidTriangleGrid(false));
  assert.ok(score >= 0.5, `实心三角应 ≥0.5，实际 ${score}`);
});

test("实心 ▶| 网格算箭头（arrow2/arrow3 模板形状）", () => {
  const score = scoreArrowGlyph(solidTriangleGrid(true));
  assert.ok(score >= 0.5, `带竖条的快进键应 ≥0.5，实际 ${score}`);
});

test("实心三角不算叉（findAdGlyphs 先判箭头，不得归 close）", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [12, 12, 14]);
  // 海报底纹小点：把右上角窗口的 ink 比例抬过 binarize 的 0.002 下限
  for (let k = 0; k < 260; k += 1) {
    const x = 840 + ((k * 7) % 380);
    const y = 20 + ((k * 13) % 760);
    put(image, x, y, [200, 200, 205]);
    put(image, x + 1, y, [200, 200, 205]);
  }
  const cx = 1150;
  const cy = 240;
  const half = 32;
  // 右上贴边的实心 ▶（宽度需过 findAdGlyphs 的 minSize≈25px 尺寸闸）
  for (let y = -half; y <= half; y += 1) {
    const width = Math.max(2, Math.round(half * (1 - Math.abs(y) / (half + 1))));
    for (let x = -half; x <= -half + width; x += 1) {
      put(image, cx + x, cy + y, [255, 255, 255]);
    }
  }
  const hits = findAdGlyphs(image);
  const arrow = hits.find((h) => h.kind === "arrow");
  const close = hits.find((h) => h.kind === "close");
  assert.ok(arrow, `实心 ▶ 应被认成 arrow，实际 ${JSON.stringify(hits)}`);
  assert.equal(close, undefined, `实心 ▶ 绝不能当 close，否则多段广告被误判结束`);
});

test("verifyGlyphAt：实心 ▶ 位置给出正分（arrow2/3 模板命中能过复核）", () => {
  const image = canvas(SCREEN_W, SCREEN_H, [12, 12, 14]);
  const cx = 1142;
  const cy = 296;
  const half = 25;
  for (let y = -half; y <= half; y += 1) {
    const width = Math.max(2, Math.round(half * (1 - Math.abs(y) / (half + 1))));
    for (let x = -half; x <= -half + width; x += 1) {
      put(image, cx + x, cy + y, [255, 255, 255]);
    }
    // 右侧竖条，做成 ▶|
    put(image, cx + half + 3, cy + y, [255, 255, 255]);
    put(image, cx + half + 5, cy + y, [255, 255, 255]);
  }
  const score = verifyGlyphAt(image, { x: cx, y: cy }, 56, "arrow");
  assert.ok(score >= 0.35, `▶| 复核应过 0.35 门禁，实际 ${score}`);
});

test("实心三角分支不误伤：✕ / 方块 / 心形仍不算箭头", () => {
  // ✕：端行宽中段窄，判据 3 拒
  assert.ok(scoreArrowGlyph(crossGrid()) < 0.5, "✕ 不算箭头");
  // 方块：端行和中段一样宽，判据 3 拒
  const block: number[][] = Array.from({ length: 16 }, () => Array<number>(16).fill(1));
  assert.ok(scoreArrowGlyph(block) < 0.5, "实心方块不算箭头");
  // 菱形：左缘不齐（端行墨居中），判据 1 拒
  const diamond: number[][] = Array.from({ length: 16 }, (_unused, y) =>
    Array.from({ length: 16 }, (_u, x) =>
      Math.abs(x - 7.5) + Math.abs(y - 7.5) <= 8 ? 1 : 0,
    ),
  );
  assert.ok(scoreArrowGlyph(diamond) < 0.5, "菱形不算箭头");
});

void suite.run();