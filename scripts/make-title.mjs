/**
 * 生成高清、笔画更实的标题图。
 *
 * 相比 cutout-title.mjs，本脚本多做三件事：
 *
 * 1. 提高输出分辨率到 1400px 宽
 *    界面放大标题后需要 2x 以上像素密度才不模糊。
 *    原图 1906px 宽足够，之前缩到 720 是为了省体积，但代价是放大后发虚。
 *
 * 2. alpha 增强（gamma 提升）
 *    白色距离法会给出平滑的 alpha，导致细笔画整体偏淡。
 *    对 alpha 施加 gamma < 1 的曲线（a' = 255 * (a/255)^0.75），
 *    能把中间调推向不透明，笔画变实，同时保留抗锯齿边缘。
 *
 * 3. 自动裁掉透明边距
 *    原图四周有大片空白，留着会让 CSS 宽度算不准。
 *
 * 输入：img/title.jpg
 * 输出：src/renderer/assets/title.png（1400px 宽，透明背景）
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const input = join(projectRoot, "img", "title.jpg");
const output = join(projectRoot, "src", "renderer", "assets", "title.png");

/**
 * alpha 增益。
 *
 * 比 cutout-title.mjs 的 2.4 更高：
 * 书法字笔画极细，需要更强的 alpha 才能在小尺寸下保持可读。
 */
const GAIN = 3.0;

/** 低于此值视为纯背景 */
const NOISE_FLOOR = 5;

/**
 * alpha gamma。
 *
 * a' = 255 * (a/255)^GAMMA
 * GAMMA = 0.75 让 50% alpha 提升到约 60%，笔画更实；
 * 取 1.0 则不做调整。太小（<0.6）会让边缘变硬、失去抗锯齿。
 */
const ALPHA_GAMMA = 0.75;

/** 输出宽度（像素） */
const TARGET_WIDTH = 1400;

function main() {
  if (!existsSync(input)) {
    console.error(`[FAIL] 未找到源图: ${input}`);
    process.exit(1);
  }

  mkdirSync(dirname(output), { recursive: true });

  const src = input.replace(/'/g, "''");
  const dst = output.replace(/'/g, "''");

  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$src = [System.Drawing.Bitmap]::FromFile('${src}')
$w = $src.Width
$h = $src.Height
$GAIN = ${GAIN}
$NOISE_FLOOR = ${NOISE_FLOOR}
$GAMMA = ${ALPHA_GAMMA}

# ---- 第一步：抠图 + alpha 增强，得到中间位图 ----
$mid = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$minX = $w; $minY = $h; $maxX = 0; $maxY = 0

for ($y = 0; $y -lt $h; $y++) {
  for ($x = 0; $x -lt $w; $x++) {
    $c = $src.GetPixel($x, $y)
    $maxC = [Math]::Max($c.R, [Math]::Max($c.G, $c.B))
    $d = 255 - $maxC

    if ($d -lt $NOISE_FLOOR) {
      $mid.SetPixel($x, $y, [System.Drawing.Color]::FromArgb(0, 0, 0, 0))
      continue
    }

    $a = [int][Math]::Min(255, $d * $GAIN)
    if ($a -le 0) {
      $mid.SetPixel($x, $y, [System.Drawing.Color]::FromArgb(0, 0, 0, 0))
      continue
    }

    # alpha gamma 提升：把中间调推向不透明，笔画更实
    $normalized = $a / 255.0
    $boosted = [Math]::Pow($normalized, $GAMMA)
    $a2 = [int][Math]::Round($boosted * 255.0)
    if ($a2 -gt 255) { $a2 = 255 }

    # 反预乘：恢复真实文字色
    $af = $a2 / 255.0
    if ($af -lt 0.004) {
      $mid.SetPixel($x, $y, [System.Drawing.Color]::FromArgb(0, 0, 0, 0))
      continue
    }
    $bg = 255.0 * (1.0 - $af)
    $r = [int][Math]::Round((($c.R - $bg) / $af))
    $g = [int][Math]::Round((($c.G - $bg) / $af))
    $b = [int][Math]::Round((($c.B - $bg) / $af))

    if ($r -lt 0) { $r = 0 }; if ($r -gt 255) { $r = 255 }
    if ($g -lt 0) { $g = 0 }; if ($g -gt 255) { $g = 255 }
    if ($b -lt 0) { $b = 0 }; if ($b -gt 255) { $b = 255 }

    $mid.SetPixel($x, $y, [System.Drawing.Color]::FromArgb($a2, $r, $g, $b))

    # 记录内容边界（用 a>20 判定有效像素）
    if ($a2 -gt 20) {
      if ($x -lt $minX) { $minX = $x }
      if ($x -gt $maxX) { $maxX = $x }
      if ($y -lt $minY) { $minY = $y }
      if ($y -gt $maxY) { $maxY = $y }
    }
  }
}

if ($maxX -le $minX -or $maxY -le $minY) {
  Write-Output "FAIL 未检测到有效内容"
  exit 1
}

# ---- 第二步：裁掉透明边距并缩放到目标宽度 ----
$cw = $maxX - $minX + 1
$ch = $maxY - $minY + 1
$targetW = ${TARGET_WIDTH}
$targetH = [int][Math]::Round($ch * $targetW / $cw)

$out = New-Object System.Drawing.Bitmap($targetW, $targetH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($out)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
$g.Clear([System.Drawing.Color]::Transparent)

$destRect = New-Object System.Drawing.Rectangle(0, 0, $targetW, $targetH)
$srcRect = New-Object System.Drawing.Rectangle($minX, $minY, $cw, $ch)
$g.DrawImage($mid, $destRect, $srcRect, [System.Drawing.GraphicsUnit]::Pixel)

$g.Dispose()
$out.Save('${dst}', [System.Drawing.Imaging.ImageFormat]::Png)
$out.Dispose()
$mid.Dispose()
$src.Dispose()

Write-Output ("OK 源 " + $w + "x" + $h + " -> 内容 " + $cw + "x" + $ch + " -> 输出 " + $targetW + "x" + $targetH)
`;

  console.log("[INFO] 生成高清标题图…");
  const result = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8" },
  );
  console.log(`[DONE] ${result.trim()}`);
  console.log(`       输出: ${output} (${Math.round(statSync(output).size / 1024)} KB)`);
}

main();
