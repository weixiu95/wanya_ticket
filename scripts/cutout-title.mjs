/**
 * 把标题图片的白色背景抠掉，生成透明 PNG。
 *
 * 为什么需要这个脚本：
 * 用户提供的 title.jpg 是棕色书法字压在米白纸纹背景上，
 * 直接放到界面上会出现一个突兀的白色矩形块。
 * 必须去掉背景，只保留文字与装饰星芒，才能像标题一样浮在照片上。
 *
 * 算法（白色距离法 + 反预乘）：
 *
 * 1. 白色距离：
 *    对每个像素求 d = 255 - max(r,g,b)。
 *    纯白背景 d≈0，棕色文字 d≈116，据此区分前景与背景。
 *
 * 2. alpha 映射：
 *    a = clamp(d * GAIN, 0, 255)
 *    GAIN 控制抠图激进程度：太大文字边缘会碎，太小会残留白边。
 *
 * 3. 反预乘（关键）：
 *    原始像素是「文字色与白底按 alpha 混合」的结果：
 *      c = c_text * a + 255 * (1 - a)
 *    若只把 alpha 调低而不动颜色，边缘会发灰、发白。
 *    反解出真实文字色：
 *      c_text = (c - 255 * (1 - a)) / a
 *    这样边缘像素恢复成纯正的棕色，叠加到任何底色上都自然。
 *
 * 输出：img/title-cut.png（透明背景）
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const input = join(projectRoot, "img", "title.jpg");
const output = join(projectRoot, "img", "title-cut.png");

/**
 * alpha 增益。
 *
 * 取值推导：
 * - 棕色文字 d≈116，希望它完全不透明 → 116 * GAIN >= 255 → GAIN >= 2.2
 * - 米白背景 d≈5~15，希望它几乎透明 → 15 * GAIN < 40 → GAIN < 2.7
 *
 * 取 2.4 落在中间，既能压掉纸纹噪点，又不会侵蚀文字笔画。
 */
const GAIN = 2.4;

/** 低于此 d 值直接视为纯背景（避免纸纹产生的零星噪点） */
const NOISE_FLOOR = 6;

function cutout() {
  if (!existsSync(input)) {
    console.error(`[FAIL] 未找到源图: ${input}`);
    process.exit(1);
  }

  const src = input.replace(/'/g, "''");
  const dst = output.replace(/'/g, "''");

  // 用 PowerShell + System.Drawing 逐像素处理。
  // 1906x739 约 140 万像素，逐像素 GetPixel/SetPixel 在 .NET 下约 2~4 秒，
  // 可接受；若日后图片更大，可改用 LockBits。
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$src = [System.Drawing.Bitmap]::FromFile('${src}')
$w = $src.Width
$h = $src.Height
$dst = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)

$GAIN = ${GAIN}
$NOISE_FLOOR = ${NOISE_FLOOR}

for ($y = 0; $y -lt $h; $y++) {
  for ($x = 0; $x -lt $w; $x++) {
    $c = $src.GetPixel($x, $y)
    $maxC = [Math]::Max($c.R, [Math]::Max($c.G, $c.B))
    $d = 255 - $maxC

    if ($d -lt $NOISE_FLOOR) {
      # 纯背景：完全透明
      $dst.SetPixel($x, $y, [System.Drawing.Color]::FromArgb(0, 0, 0, 0))
      continue
    }

    # alpha 映射
    $a = [int][Math]::Min(255, $d * $GAIN)
    if ($a -le 0) {
      $dst.SetPixel($x, $y, [System.Drawing.Color]::FromArgb(0, 0, 0, 0))
      continue
    }

    # 反预乘：恢复真实文字颜色，避免边缘发灰
    $af = $a / 255.0
    $bg = 255.0 * (1.0 - $af)
    $r = [int][Math]::Round((($c.R - $bg) / $af))
    $g = [int][Math]::Round((($c.G - $bg) / $af))
    $b = [int][Math]::Round((($c.B - $bg) / $af))

    # 裁到合法范围
    if ($r -lt 0) { $r = 0 }; if ($r -gt 255) { $r = 255 }
    if ($g -lt 0) { $g = 0 }; if ($g -gt 255) { $g = 255 }
    if ($b -lt 0) { $b = 0 }; if ($b -gt 255) { $b = 255 }

    $dst.SetPixel($x, $y, [System.Drawing.Color]::FromArgb($a, $r, $g, $b))
  }
}

$dst.Save('${dst}', [System.Drawing.Imaging.ImageFormat]::Png)
$dst.Dispose()
$src.Dispose()
Write-Output ("OK " + $w + "x" + $h)
`;

  console.log("[INFO] 正在抠图，请稍候…");
  const result = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8" },
  );
  console.log(`[DONE] ${result.trim()}`);
  console.log(`       输出: ${output}`);
}

mkdirSync(dirname(output), { recursive: true });
cutout();
