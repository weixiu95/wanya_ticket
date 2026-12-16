/**
 * 生成应用图标（ICO）。
 *
 * 为什么用代码生成而不是放一个图片文件：
 * 1. 避免引入图像处理依赖（项目规则要求新依赖需用户批准）；
 * 2. 图标是纯几何图形，用像素绘制完全可控；
 * 3. 换配色或改字母时不需要找设计师，改代码即可。
 *
 * 实现：
 * - 用 zlib 手写 PNG 编码（PNG 只需 IHDR/IDAT/IEND 三个块）；
 * - 再把各尺寸 PNG 嵌入 ICO 容器（Vista 之后 Windows 支持 PNG 压缩的 ICO）。
 *
 * 产物：build/icon.ico（electron-builder 默认图标路径）
 */

import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(projectRoot, "build");
const outFile = join(outDir, "icon.ico");

/** 设计基准尺寸（像素）。256 是 Windows 大图标标准尺寸 */
const SIZE = 256;

/* -------------------------------------------------------------------------- */
/*                                  配色                                       */
/* -------------------------------------------------------------------------- */

/** 品牌主色：与界面 logo 的紫色渐变呼应 */
const COLOR_TOP = [47, 107, 255]; // #2f6bff 蓝
const COLOR_BOTTOM = [124, 58, 237]; // #7c3aed 紫
const COLOR_WHITE = [255, 255, 255];

/* -------------------------------------------------------------------------- */
/*                              像素绘制                                       */
/* -------------------------------------------------------------------------- */

/**
 * 在给定坐标处计算像素颜色。
 * 绘制内容：
 * - 圆角矩形背景，纵向从蓝渐变到紫；
 * - 居中的白色字母 W（四段斜线构成，笔画粗细适中）。
 *
 * @param {number} x 横坐标
 * @param {number} y 纵坐标
 * @returns {number[]} [r, g, b, a]；a 为 0 表示完全透明
 */
function pixelAt(x, y) {
  const radius = 56;
  const center = SIZE / 2;

  // 圆角矩形遮罩：四个角做圆角裁切
  if (!isInsideRoundedRect(x, y, SIZE, SIZE, radius)) {
    return [0, 0, 0, 0];
  }

  // 背景纵向渐变
  const t = y / SIZE;
  const bg = [
    Math.round(COLOR_TOP[0] + (COLOR_BOTTOM[0] - COLOR_TOP[0]) * t),
    Math.round(COLOR_TOP[1] + (COLOR_BOTTOM[1] - COLOR_TOP[1]) * t),
    Math.round(COLOR_TOP[2] + (COLOR_BOTTOM[2] - COLOR_TOP[2]) * t),
  ];

  // 字母 W：四段斜线，用「点到线段距离」判断是否落在笔画内
  const strokeHalf = 11;
  const left = 64;
  const right = 192;
  const top = 86;
  const bottom = 176;
  const midY = top + (bottom - top) * 0.55;
  const midLeftX = left + (right - left) * 0.28;
  const midRightX = left + (right - left) * 0.72;

  const segments = [
    [left, top, midLeftX, bottom],
    [midLeftX, bottom, center, midY],
    [center, midY, midRightX, bottom],
    [midRightX, bottom, right, top],
  ];

  for (const [x1, y1, x2, y2] of segments) {
    if (distanceToSegment(x, y, x1, y1, x2, y2) <= strokeHalf) {
      return [...COLOR_WHITE, 255];
    }
  }

  return [...bg, 255];
}

/** 判断点是否落在圆角矩形内 */
function isInsideRoundedRect(x, y, width, height, radius) {
  // 主体区域（非四角）直接判真
  if (x >= radius && x <= width - radius) {
    return y >= 1 && y <= height - 1;
  }
  if (y >= radius && y <= height - radius) {
    return x >= 1 && x <= width - 1;
  }

  // 四个圆角：判断到对应圆心的距离
  const cx = x < radius ? radius : width - radius;
  const cy = y < radius ? radius : height - radius;
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

/** 点到线段的距离 */
function distanceToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lengthSq = dx * dx + dy * dy;

  // 退化成一个点
  if (lengthSq === 0) {
    return Math.hypot(px - x1, py - y1);
  }

  // 投影参数裁剪到 [0, 1]，得到线段上最近点
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lengthSq));

  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/* -------------------------------------------------------------------------- */
/*                                PNG 编码                                     */
/* -------------------------------------------------------------------------- */

/** 计算 CRC32，PNG 每个块末尾都需要 */
function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 构造一个 PNG 数据块：长度 + 类型 + 数据 + CRC */
function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);

  const typeBuffer = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);

  return Buffer.concat([length, typeBuffer, data, crc]);
}

/**
 * 把像素数据编码为 PNG。
 * 每个扫描行前加一个 0 字节表示「无过滤」，最简单可靠。
 */
function encodePng(width, height, getPixel) {
  // 每行：1 字节过滤类型 + width * 4 字节 RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));

  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    raw[offset] = 0; // 过滤类型：None
    offset += 1;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = getPixel(x, y);
      raw[offset] = r;
      raw[offset + 1] = g;
      raw[offset + 2] = b;
      raw[offset + 3] = a;
      offset += 4;
    }
  }

  // IHDR：宽、高、位深 8、颜色类型 6（RGBA）、压缩/过滤/隔行均为 0
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/* -------------------------------------------------------------------------- */
/*                                ICO 封装                                     */
/* -------------------------------------------------------------------------- */

/**
 * 把多张 PNG 打包成 ICO。
 *
 * ICO 结构：
 *   6 字节头（保留 0、类型 1、图像数量）
 *   每张图 16 字节目录项（宽、高、调色板数、保留、平面数、位深、数据长度、数据偏移）
 *   之后依次是各图像原始数据
 */
function buildIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);

  const entries = [];
  let dataOffset = 6 + images.length * 16;

  for (const { size, data } of images) {
    const entry = Buffer.alloc(16);
    // 宽高为 256 时该字节写 0，这是 ICO 格式的特殊约定
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(dataOffset, 12);
    entries.push(entry);
    dataOffset += data.length;
  }

  return Buffer.concat([header, ...entries, ...images.map((item) => item.data)]);
}

/* -------------------------------------------------------------------------- */
/*                                  主流程                                     */
/* -------------------------------------------------------------------------- */

function main() {
  mkdirSync(outDir, { recursive: true });

  // 多尺寸：Windows 在不同场景（任务栏、桌面、文件列表）取不同尺寸，
  // 只给 256 会导致小图标模糊
  const sizes = [16, 24, 32, 48, 64, 128, 256];

  const images = sizes.map((size) => ({
    size,
    // 小尺寸按比例缩放采样，保证字母不变形
    data: encodePng(size, size, (x, y) => {
      const scale = SIZE / size;
      return pixelAt(Math.floor(x * scale), Math.floor(y * scale));
    }),
  }));

  const ico = buildIco(images);
  writeFileSync(outFile, ico);

  console.log(`[DONE] 图标已生成: ${outFile}`);
  console.log(`       尺寸: ${sizes.join(", ")}  总大小: ${(ico.length / 1024).toFixed(1)} KB`);
}

main();
