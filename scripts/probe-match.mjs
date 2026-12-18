/**
 * 广告按钮定位离线探针。
 *
 * 用途：拿真机截图核对「模板匹配 / 角落数字 / 箭头识别」到底能不能找到关闭入口，
 * 不碰手机、不发任何点击。改广告识别规则前后都跑一遍，用真实画面验证而不是靠猜。
 *
 * 用法：
 *   node scripts/probe-match.mjs captures/probe/xxx.png [更多截图...]
 */

import { build } from "esbuild";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(ROOT, "dist", "probe-match.cjs");

await build({
  stdin: {
    contents: `
import { readFileSync } from "node:fs";
import { decodePngRgba } from "./src/main/automation/play-badge";
import { loadButtonTemplates, matchButtonTemplates, resolveTemplateDir } from "./src/main/automation/template-match";
import { readCountdownDigits } from "./src/main/automation/ad-layers";
import { cropImage } from "./src/main/automation/image-util";
import { findAdGlyphs, hasNotificationBanner } from "./src/main/automation/ad-glyphs";

const dir = resolveTemplateDir() ?? "img/btn";
const templates = loadButtonTemplates(dir);
console.log("模板目录", dir, "载入", templates.length, "张");

for (const file of process.argv.slice(2)) {
  const image = decodePngRgba(readFileSync(file));
  if (!image) { console.log(file, "解码失败"); continue; }
  const matches = matchButtonTemplates(image, templates);
  const corners = [
    ["左上", 0, image.height * 0.04, image.width * 0.4, image.height * 0.18],
    ["右上", image.width * 0.6, image.height * 0.04, image.width * 0.4, image.height * 0.18],
    ["左下", 0, image.height * 0.74, image.width * 0.4, image.height * 0.16],
    ["右下", image.width * 0.6, image.height * 0.74, image.width * 0.4, image.height * 0.16],
  ];
  const digits = corners
    .map(([name, x, y, w, h]) => [name, readCountdownDigits(cropImage(image, x, y, w, h))])
    .filter(([, text]) => text);
  console.log("\\n" + file, image.width + "x" + image.height);
  console.log("  模板:", JSON.stringify(matches));
  console.log("  角落数字:", JSON.stringify(digits));
  console.log("  形状识别:", JSON.stringify(findAdGlyphs(image)));
  console.log("  顶部通知横幅:", hasNotificationBanner(image));
}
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

const files = process.argv.slice(2);
if (files.length === 0) {
  console.log("用法：node scripts/probe-match.mjs <截图路径...>");
  process.exit(0);
}
const run = spawnSync(process.execPath, [outfile, ...files], { stdio: "inherit", cwd: ROOT });
process.exit(run.status ?? 0);
