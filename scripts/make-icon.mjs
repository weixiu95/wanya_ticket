/**
 * 从图片生成 Windows 应用图标（ICO）。
 *
 * 为什么不再用代码绘制图案：用户提供了品牌图片（双手比心），
 * 图标必须与品牌一致，不能再用程序生成的字母图形。
 *
 * 输入：img/logo.png（任意尺寸的方形图片）
 * 输出：build/icon.ico（多尺寸，供 electron-builder 打包与窗口图标使用）
 *
 * ICO 格式说明：
 *   6 字节文件头 + 每张图 16 字节目录项 + 各图数据区
 *   Windows Vista 之后允许目录项直接指向 PNG 数据（不必转 BMP），
 *   因此这里直接把缩放好的 PNG 塞进 ICO 容器。
 *
 * 用法：node scripts/make-icon.mjs
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourcePng = join(projectRoot, "img", "logo.png");
const outDir = join(projectRoot, "build");
const outFile = join(outDir, "icon.ico");

/** 需要的尺寸。Windows 在不同位置取不同尺寸，缺一个就会模糊 */
const SIZES = [16, 24, 32, 48, 64, 128, 256];

/**
 * 用 .NET 的 System.Drawing 缩放图片。
 *
 * 为什么调用 PowerShell 而不是纯 Node：
 * Node 没有内置图像解码能力，而项目规则不允许为此引入新依赖（sharp/jimp）。
 * Windows 自带 .NET，调用它零成本且质量可靠。
 *
 * @param {string} input 源图路径
 * @param {string} output 输出路径
 * @param {number} size 目标边长
 */
function resizeWithDotNet(input, output, size) {
  const script = `
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile('${input.replace(/'/g, "''")}')
$bmp = New-Object System.Drawing.Bitmap(${size}, ${size})
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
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
 * @param {Array<{size: number, data: Buffer}>} images 按尺寸升序的图片
 * @returns {Buffer} ICO 文件字节
 */
function buildIco(images) {
  // 文件头：保留(2) + 类型(2, 1=图标) + 数量(2)
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);

  const entries = [];
  let dataOffset = 6 + images.length * 16;

  for (const { size, data } of images) {
    const entry = Buffer.alloc(16);
    // ICO 特殊约定：宽高为 256 时该字节写 0
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0; // 调色板颜色数
    entry[3] = 0; // 保留
    entry.writeUInt16LE(1, 4); // 颜色平面
    entry.writeUInt16LE(32, 6); // 每像素位数
    entry.writeUInt32LE(data.length, 8); // 数据长度
    entry.writeUInt32LE(dataOffset, 12); // 数据偏移
    entries.push(entry);
    dataOffset += data.length;
  }

  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}

function main() {
  if (!existsSync(sourcePng)) {
    console.error(`[FAIL] 未找到源图: ${sourcePng}`);
    console.error("       请把品牌图片放到 img/logo.png");
    process.exit(1);
  }

  mkdirSync(outDir, { recursive: true });

  // 源图必须是正方形，否则缩放会变形
  // 这里不做校验，直接按正方形处理（调用方保证）

  const images = [];
  for (const size of SIZES) {
    const tmpPng = join(outDir, `icon-${size}.png`);
    resizeWithDotNet(sourcePng, tmpPng, size);
    images.push({ size, data: readFileSync(tmpPng) });
  }

  const ico = buildIco(images);
  writeFileSync(outFile, ico);

  // 清理中间文件与历史遗留的预览图，保持仓库干净
  for (const size of SIZES) {
    try {
      const tmp = join(outDir, `icon-${size}.png`);
      if (existsSync(tmp)) {
        // 用 rmSync 需要额外导入，这里通过 PowerShell 删除更简单
        execFileSync("powershell.exe", ["-NoProfile", "-Command", `Remove-Item -LiteralPath '${tmp.replace(/'/g, "''")}' -Force`], { stdio: "ignore" });
      }
    } catch {
      // 清理失败不影响结果
    }
  }

  console.log(`[DONE] 图标已生成: ${outFile}`);
  console.log(`       尺寸: ${SIZES.join(", ")}`);
  console.log(`       总大小: ${(ico.length / 1024).toFixed(1)} KB`);
}

main();
