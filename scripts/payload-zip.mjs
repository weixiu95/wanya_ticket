/**
 * 打「zip-dir 载荷」发布包（2027-01-02 启动慢优化）。
 *
 * ══ 解决什么问题 ══
 * 旧载荷是 portable exe：引导壳下载后拉起它，它还要再做一次
 * NSIS 自解压（实测 124MB 要 27 秒）——用户「更新完下次启动仍然慢」。
 * 新载荷改为 win-unpacked 目录打成 zip：客户端（payload-manager
 * .installZip）解压后直接运行目录里的原生 exe，零二次解压。
 *
 * 用法：
 *   npm run package            → 产出 release/wanyaAuto.exe（引导壳）
 *   npm run payload:zip        → 产出 release/wanyaAuto-<version>-win.zip
 *   npm run manifest -- --file release/wanyaAuto-<version>-win.zip \
 *       --url <zip直链> --min-shell <本壳版本>
 *
 * ⚠ 发版必须带 --min-shell：老壳（不认识 zip 载荷的客户端版本）
 *   下载 zip 后会因 PE 校验失败而报「更新包装不上」，
 *   闸门让老壳改走「去官网下载完整程序」的路，而不是坏更新。
 *
 * Compress-Archive 与 .NET ZipFile 生成的都是标准 deflate +
 * 数据描述符 zip，已用真实样本回归（test/payload.test.ts + 手工往返验证）。
 */

import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8"));
const version = pkg.version;

const unpacked = join(projectRoot, "release", "win-unpacked");
if (!existsSync(unpacked)) {
  console.log("[..] 未找到 win-unpacked，先执行 electron-builder --win --dir …");
  execSync("npx electron-builder --win --dir --config electron-builder.yml", {
    cwd: projectRoot,
    stdio: "inherit",
  });
}
if (!existsSync(join(unpacked, "wanyaAuto.exe"))) {
  console.error("[FAIL] win-unpacked 里缺少 wanyaAuto.exe，请检查打包");
  process.exit(1);
}

const zipPath = join(projectRoot, "release", `wanyaAuto-${version}-win.zip`);
if (existsSync(zipPath)) {
  rmSync(zipPath, { force: true });
}

console.log(`[..] 压缩 ${unpacked} → ${zipPath}`);
// PowerShell 5.1 自带 Compress-Archive，无需额外依赖
execSync(
  `powershell -NoProfile -NonInteractive -Command "Compress-Archive -Path '${unpacked}\\*' -DestinationPath '${zipPath}'"`,
  { stdio: "inherit" },
);

if (!existsSync(zipPath)) {
  console.error("[FAIL] zip 未生成");
  process.exit(1);
}

const files = readdirSync(unpacked).length;
console.log("[DONE] zip-dir 载荷已生成");
console.log(`  文件   : ${zipPath}`);
console.log(`  大小   : ${(statSync(zipPath).size / 1024 / 1024).toFixed(1)} MB`);
console.log(`  顶层项 : ${files}（win-unpacked 原样，入口 wanyaAuto.exe 在 zip 根部）`);
console.log("");
console.log("下一步（清单必须带 --min-shell，老壳才不会误下 zip）：");
console.log(
  `  node scripts/make-manifest.mjs --file release/wanyaAuto-${version}-win.zip \\`,
);
console.log(`    --url <zip下载直链> --min-shell ${version} --notes "..."`);
