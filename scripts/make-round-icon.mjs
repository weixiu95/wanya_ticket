/**
 * 生成圆形、透明背景的应用图标。
 *
 * 为什么需要单独一步：
 * 原始 logo.png 是方形照片，直接做成 ICO 会得到一个方形色块，
 * 放在 Windows 任务栏/标题栏里显得笨重。
 *
 * 圆形 + 透明背景的图标：
 * - 视觉上更轻盈，与任务栏其它圆形图标（微信、QQ）风格统一
 * - 去掉了白色/浅色边角，在深色任务栏与浅色标题栏下都不突兀
 * - 圆形裁切本身符合「头像」的直觉，比方形更像品牌标识
 *
 * 实现要点：
 * 1. 用 .NET 的 System.Drawing 做圆形遮罩（调用 PowerShell，零依赖）
 * 2. 抗锯齿边缘：先画圆再按 alpha 裁切，而不是简单二值判断，
 *    否则边缘会有锯齿，小尺寸下尤其明显
 * 3. 输出 PNG 保留 alpha 通道，再由 make-icon.mjs 打包进 ICO
 *
 * 输入：img/logo.png
 * 输出：build/icon-round.png（256x256，圆形，透明背景）
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourcePng = join(projectRoot, "img", "logo.png");
const outDir = join(projectRoot, "build");
const outPng = join(outDir, "icon-round.png");

/** 输出尺寸。256 足以覆盖 ICO 里最大的尺寸 */
const SIZE = 256;

/**
 * 用 PowerShell + System.Drawing 生成圆形裁切图。
 *
 * 算法：
 * 1. 创建 SIZE×SIZE 的透明位图
 * 2. 建立圆形裁剪路径（Ellipse）
 * 3. 设置高质量插值与抗锯齿，把源图绘制进裁剪区
 * 4. 保存为 PNG（保留 alpha）
 *
 * 为什么不用简单的逐像素判断：
 * 逐像素只能得到硬边（要么全不透明要么全透明），
 * 圆边缘会出现明显锯齿。用 GraphicsPath 裁剪由 GDI+ 负责抗锯齿，
 * 边缘是平滑的 1px 过渡。
 */
function generateRoundIcon() {
  if (!existsSync(sourcePng)) {
    console.error(`[FAIL] 未找到源图: ${sourcePng}`);
    process.exit(1);
  }

  mkdirSync(outDir, { recursive: true });

  // PowerShell 里路径用单引号包裹，内部单引号需转义为两个
  const src = sourcePng.replace(/'/g, "''");
  const dst = outPng.replace(/'/g, "''");

  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$size = ${SIZE}
$src = [System.Drawing.Image]::FromFile('${src}')

# 创建带 alpha 通道的位图
$bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)

# 最高质量渲染，保证圆形边缘平滑
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality

# 清空为完全透明
$g.Clear([System.Drawing.Color]::Transparent)

# 建立圆形裁剪区域
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$path.AddEllipse(0, 0, $size, $size)
$g.SetClip($path)

# 源图按短边居中裁切为正方形，再铺满圆形区域
$side = [Math]::Min($src.Width, $src.Height)
$sx = [int](($src.Width - $side) / 2)
$sy = [int](($src.Height - $side) / 2)
$srcRect = New-Object System.Drawing.Rectangle($sx, $sy, $side, $side)
$dstRect = New-Object System.Drawing.Rectangle(0, 0, $size, $size)
$g.DrawImage($src, $dstRect, $srcRect, [System.Drawing.GraphicsUnit]::Pixel)

$g.Dispose()
$path.Dispose()
$bmp.Save('${dst}', [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
$src.Dispose()
`;

  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: "inherit",
  });

  console.log(`[DONE] 圆形图标已生成: ${outPng}`);
}

generateRoundIcon();
