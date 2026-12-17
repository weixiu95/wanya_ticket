/**
 * 生成 Windows 应用图标（ICO）。
 *
 * 图标形态：圆形裁切 + 透明背景。
 *
 * 为什么是圆形：方形照片直接做图标会得到一个生硬的色块，
 * 而圆形更轻盈、更像品牌标识，也与任务栏里微信/QQ 等圆形图标风格一致。
 * 透明背景保证在深色任务栏与浅色标题栏下都不出现白色边角。
 *
 * 流程：
 *   1. 由 make-round-icon.mjs 先产出 build/icon-round.png（圆形+透明）
 *   2. 本脚本把该图缩放成 7 种尺寸
 *   3. 打包为 build/icon.ico
 *
 * 如果圆形图不存在，本脚本会先生成它，保证独立可运行。
 *
 * ICO 结构：6 字节文件头 + 每张图 16 字节目录项 + 各图 PNG 数据。
 * Windows Vista 之后允许目录项直接指向 PNG，无需转 BMP。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const roundPng = join(projectRoot, "build", "icon-round.png");
const outDir = join(projectRoot, "build");
const outFile = join(outDir, "icon.ico");

/** 需要的尺寸。Windows 在不同场景取不同尺寸，缺一个就会模糊 */
const SIZES = [16, 24, 32, 48, 64, 128, 256];

/**
 * 用 .NET 缩放 PNG，保留 alpha 通道。
 *
 * @param {string} input 源图
 * @param {string} output 目标
 * @param {number} size 边长
 */
function resizePng(input, output, size) {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile('${input.replace(/'/g, "''")}')
$bmp = New-Object System.Drawing.Bitmap(${size}, ${size}, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
$g.Clear([System.Drawing.Color]::Transparent)
$g.DrawImage($src, 0, 0, ${size}, ${size})
$g.Dispose()
$bmp.Save('${output.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
$src.Dispose()
`;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: "ignore",
  });
}

/**
 * 把多张 PNG 打包为 ICO。
 *
 * @param {Array<{size: number, data: Buffer}>} images
 * @returns {Buffer}
 */
function buildIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // 保留
  header.writeUInt16LE(1, 2); // 类型 1 = 图标
  header.writeUInt16LE(images.length, 4);

  const entries = [];
  let dataOffset = 6 + images.length * 16;

  for (const { size, data } of images) {
    const entry = Buffer.alloc(16);
    // ICO 约定：宽高为 256 时该字节写 0
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0; // 调色板颜色数
    entry[3] = 0; // 保留
    entry.writeUInt16LE(1, 4); // 颜色平面
    entry.writeUInt16LE(32, 6); // 位深（含 alpha）
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(dataOffset, 12);
    entries.push(entry);
    dataOffset += data.length;
  }

  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}

function main() {
  mkdirSync(outDir, { recursive: true });

  // 圆形底图不存在时先生成，保证本脚本可独立运行
  if (!existsSync(roundPng)) {
    console.log("[INFO] 圆形底图不存在，先生成…");
    execFileSync(process.execPath, [join(projectRoot, "scripts", "make-round-icon.mjs")], {
      stdio: "inherit",
    });
  }

  const tmpFiles = [];
  const images = [];

  for (const size of SIZES) {
    const tmp = join(outDir, `.tmp-icon-${size}.png`);
    resizePng(roundPng, tmp, size);
    images.push({ size, data: readFileSync(tmp) });
    tmpFiles.push(tmp);
  }

  const ico = buildIco(images);
  writeFileSync(outFile, ico);

  // 清理中间产物，保持仓库干净（无痕交付）
  for (const tmp of tmpFiles) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // 清理失败不影响结果
    }
  }

  console.log(`[DONE] 圆形图标已生成: ${outFile}`);
  console.log(`       尺寸: ${SIZES.join(", ")}`);
  console.log(`       总大小: ${(ico.length / 1024).toFixed(1)} KB`);
}

main();
