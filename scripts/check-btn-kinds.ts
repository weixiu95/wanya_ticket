/**
 * 一次性核查：img/btn 目录下每张模板小图，
 * 按文件名归的类（kindFromName）和按像素形状归的类分别是什么。
 * 改名后跑一遍，确认没有模板被归错类。
 * 形状分类逻辑与 template-match.ts 的 templateGlyphKind 完全一致
 * （该函数未导出，这里内联复刻同一套参数）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodePngRgba } from "../src/main/automation/play-badge";
import { type RgbaImage } from "../src/main/automation/image-util";
import {
  glyphShapeGate,
  mergePairedBlobs,
  scoreArrowGlyph,
} from "../src/main/automation/ad-glyphs";
import { resolveTemplateDir } from "../src/main/automation/template-match";

/** 与 template-match.ts 的 kindFromName 保持一致（该函数未导出） */
function kindFromName(name: string): "close" | "arrow" | "countdown" | "play" | null {
  const lower = name.toLowerCase();
  if (lower.includes("countdown")) return "countdown";
  if (lower.includes("play")) return "play";
  if (lower.includes("arrow")) return "arrow";
  if (lower.includes("skip") || lower.includes("close")) return "close";
  return null;
}

/* ── 复刻 template-match.ts 内部三函数（同参数） ── */

function binarizeTemplate(image: RgbaImage) {
  const { width, height } = image;
  let min = 255;
  let max = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const g = image.data[i] * 0.3 + image.data[i + 1] * 0.59 + image.data[i + 2] * 0.11;
      if (g < min) min = g;
      if (g > max) max = g;
    }
  }
  if (max - min < 50) return null;
  const th = (min + max) / 2;
  const ink = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const g = image.data[i] * 0.3 + image.data[i + 1] * 0.59 + image.data[i + 2] * 0.11;
      if (g >= th) ink[y * width + x] = 1;
    }
  }
  return { ink, width, height };
}

function findTemplateBlobs(binary: { ink: Uint8Array; width: number; height: number }) {
  const { width, height } = binary;
  const ink = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!binary.ink[y * width + x]) continue;
      for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny += 1) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx += 1) {
          ink[ny * width + nx] = 1;
        }
      }
    }
  }
  const seen = new Uint8Array(width * height);
  const blobs: Array<{ minX: number; minY: number; maxX: number; maxY: number }> = [];
  const stack: number[] = [];
  for (let start = 0; start < ink.length; start += 1) {
    if (!ink[start] || seen[start]) continue;
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    const blob = { minX: width, minY: height, maxX: 0, maxY: 0 };
    while (stack.length > 0) {
      const index = stack.pop()!;
      const x = index % width;
      const y = Math.floor(index / width);
      if (x < blob.minX) blob.minX = x;
      if (x > blob.maxX) blob.maxX = x;
      if (y < blob.minY) blob.minY = y;
      if (y > blob.maxY) blob.maxY = y;
      for (const n of [
        x > 0 ? index - 1 : -1,
        x < width - 1 ? index + 1 : -1,
        y > 0 ? index - width : -1,
        y < height - 1 ? index + width : -1,
        x > 0 && y > 0 ? index - width - 1 : -1,
        x < width - 1 && y > 0 ? index - width + 1 : -1,
        x > 0 && y < height - 1 ? index + width - 1 : -1,
        x < width - 1 && y < height - 1 ? index + width + 1 : -1,
      ]) {
        if (n >= 0 && ink[n] && !seen[n]) {
          seen[n] = 1;
          stack.push(n);
        }
      }
    }
    if (blob.maxX - blob.minX >= 6 && blob.maxY - blob.minY >= 6) blobs.push(blob);
  }
  return blobs;
}

function templateGrid(binary: { ink: Uint8Array; width: number }, blob: { minX: number; minY: number; maxX: number; maxY: number }, size = 16) {
  const w = blob.maxX - blob.minX + 1;
  const h = blob.maxY - blob.minY + 1;
  const grid: number[][] = [];
  for (let gy = 0; gy < size; gy += 1) {
    const row: number[] = [];
    for (let gx = 0; gx < size; gx += 1) {
      let hit = 0;
      let total = 0;
      const y0 = blob.minY + Math.floor((gy * h) / size);
      const y1 = blob.minY + Math.max(1, Math.floor(((gy + 1) * h) / size));
      const x0 = blob.minX + Math.floor((gx * w) / size);
      const x1 = blob.minX + Math.max(1, Math.floor(((gx + 1) * w) / size));
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          total += 1;
          if (binary.ink[y * binary.width + x]) hit += 1;
        }
      }
      row.push(total > 0 && hit / total >= 0.3 ? 1 : 0);
    }
    grid.push(row);
  }
  return grid;
}

/* ── 主流程 ── */

const dir = resolveTemplateDir();
if (!dir) {
  console.error("找不到 img/btn 目录");
  process.exit(1);
}
console.log("模板目录:", dir, "\n");

let names: string[] = [];
try {
  names = require("node:fs").readdirSync(dir);
} catch {
  console.error("目录不可读");
  process.exit(1);
}

for (const name of names.filter((n) => n.toLowerCase().endsWith(".png"))) {
  const fileKind = kindFromName(name);
  if (!fileKind) {
    console.log(`${name.padEnd(18)} 文件名不匹配任何类别 —— 不会加载`);
    continue;
  }
  let image: RgbaImage | null = null;
  try {
    image = decodePngRgba(readFileSync(join(dir, name)));
  } catch {
    console.log(`${name.padEnd(18)} 解码失败`);
    continue;
  }
  if (!image) {
    console.log(`${name.padEnd(18)} 解码失败`);
    continue;
  }
  let note = "";
  if (fileKind === "close") {
    const binary = binarizeTemplate(image);
    if (!binary) {
      note = "形状: close(二值化失败默认)";
    } else {
      const blobs = mergePairedBlobs(findTemplateBlobs(binary));
      let closeScore = 0;
      let arrowScore = 0;
      for (const blob of blobs) {
        const grid = templateGrid(binary, blob);
        closeScore = Math.max(closeScore, glyphShapeGate(grid, false) ?? 0);
        arrowScore = Math.max(arrowScore, scoreArrowGlyph(grid));
      }
      const shape = arrowScore > closeScore && arrowScore >= 0.5 ? "arrow" : "close";
      note = `形状: ${shape} (close=${closeScore.toFixed(2)} arrow=${arrowScore.toFixed(2)})`;
    }
  }
  console.log(`${name.padEnd(18)} 文件名类=${fileKind.padEnd(10)} ${note}`);
}
