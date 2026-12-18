/**
 * 截图裁剪探针。
 *
 * 把指定区域裁出来存成 PNG，用眼睛核对「形状识别命中的到底是不是关闭叉」。
 * 识别层出误报时，这是最直接的取证手段。
 *
 * 用法：node scripts/probe-crop.mjs <截图> <x> <y> <边长> [输出路径]
 */

import { build } from "esbuild";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(ROOT, "dist", "probe-crop.cjs");

await build({
  stdin: {
    contents: `
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { decodePngRgba } from "./src/main/automation/play-badge";
import { cropImage, encodePngRgba } from "./src/main/automation/image-util";

const [file, x, y, side, out] = process.argv.slice(2);
const image = decodePngRgba(readFileSync(file));
if (!image) { console.log("解码失败", file); process.exit(1); }
const s = Number(side);
const crop = cropImage(image, Number(x) - s / 2, Number(y) - s / 2, s, s);
mkdirSync("captures/crop", { recursive: true });
const target = out ?? "captures/crop/crop_" + x + "_" + y + ".png";
writeFileSync(target, encodePngRgba(crop));
console.log("已存", target, crop.width + "x" + crop.height);
`,
    resolveDir: ROOT,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile,
  logLevel: "error",
});

const args = process.argv.slice(2);
if (args.length < 4) {
  console.log("用法：node scripts/probe-crop.mjs <截图> <x> <y> <边长> [输出路径]");
  process.exit(0);
}
const run = spawnSync(process.execPath, [outfile, ...args], { stdio: "inherit", cwd: ROOT });
process.exit(run.status ?? 0);