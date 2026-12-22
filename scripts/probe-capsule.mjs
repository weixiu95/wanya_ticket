// 离线验证 findPlayCapsule 在真机截图上的表现
// 用法: node scripts/probe-capsule.mjs captures/verify/ad005.png
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(root, "dist/probe-capsule.mjs");
await build({
  entryPoints: [resolve(root, "src/main/automation/play-badge.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "silent",
});
const mod = await import(pathToFileURL(out).href);

const file = process.argv[2];
if (!file) {
  console.error("用法: node scripts/probe-capsule.mjs <png路径>");
  process.exit(1);
}
const img = mod.decodePngRgba(readFileSync(file));
if (!img) {
  console.error("PNG 解码失败");
  process.exit(1);
}
console.log(`图像 ${img.width}x${img.height}`);
const started = Date.now();
const capsule = mod.findPlayCapsule(img);
console.log(`findPlayCapsule -> ${JSON.stringify(capsule)} (${Date.now() - started}ms)`);
console.log(`findInstallPill -> ${JSON.stringify(mod.findInstallPill(img))}`);
console.log(`findPlayBadge -> ${JSON.stringify(mod.findPlayBadge(img))}`);
