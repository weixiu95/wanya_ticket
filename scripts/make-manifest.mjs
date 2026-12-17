/**
 * 生成远程版本清单 latest.json。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 发布流程（每次发版照做即可）：
 *
 *   1. 改 package.json 的 version（例如 1.0.2）
 *   2. npm run package            → 产出 release/wanyaAuto.exe
 *   3. npm run manifest -- --url https://你的域名/wanyaAuto.exe
 *                                 → 产出 release/latest.json
 *   4. 把 wanyaAuto.exe 与 latest.json 一起上传到服务器同一目录
 *
 * 清单里的 sha256 由本脚本对实际 exe 计算，绝不手填——
 * 手填的哈希一旦与实际文件不符，所有用户都会卡在「校验失败」。
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 用法：
 *   node scripts/make-manifest.mjs --url <下载直链> [--notes "更新说明"] \
 *                                  [--fallback <手动下载页>] [--file <exe路径>]
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 解析命令行参数为对象 */
function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    // 不带值的开关（如 --force）视为 true
    if (next === undefined || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

/** 读取 package.json 的版本号 */
function readVersion() {
  const pkg = JSON.parse(readFileSync(resolve(projectRoot, "package.json"), "utf8"));
  if (typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+/.test(pkg.version)) {
    throw new Error(`package.json 的 version 不合法：${pkg.version}`);
  }
  return pkg.version;
}

/** 计算文件 SHA-256 */
function sha256Of(filePath) {
  const buffer = readFileSync(filePath);
  return createHash("sha256").update(buffer).digest("hex");
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  /* ---- 必填：下载直链 ---- */
  if (typeof args.url !== "string" || !/^https?:\/\//i.test(args.url)) {
    console.error("[FAIL] 必须用 --url 指定 http(s) 下载直链");
    console.error("       例：node scripts/make-manifest.mjs --url https://example.com/wanyaAuto.exe");
    process.exit(1);
  }

  /* ---- 定位 exe ---- */
  const exePath = resolve(projectRoot, typeof args.file === "string" ? args.file : "release/wanyaAuto.exe");
  if (!existsSync(exePath)) {
    console.error(`[FAIL] 找不到 exe：${exePath}`);
    console.error("       请先执行 npm run package");
    process.exit(1);
  }

  const version = readVersion();
  const size = statSync(exePath).size;
  const sha256 = sha256Of(exePath);

  /* ---- 组装清单 ---- */
  const manifest = {
    version,
    url: args.url,
    sha256,
    size,
    publishedAt: new Date().toISOString(),
    notes: typeof args.notes === "string" ? args.notes : `版本 ${version}`,
    // 产品决策是强制更新，这里固定 true
    force: true,
  };

  if (typeof args.fallback === "string") {
    manifest.fallbackUrl = args.fallback;
  }

  /**
   * 最低壳版本：可选。
   * 若本次发布改了载荷的启动方式（例如新增了启动参数），
   * 就传 --min-shell 要求用户至少是某个版本，否则自动更新无解。
   */
  if (typeof args["min-shell"] === "string") {
    manifest.minShellVersion = args["min-shell"];
  }

  const outPath = resolve(projectRoot, "release", "latest.json");
  writeFileSync(outPath, JSON.stringify(manifest, null, 2), "utf8");

  console.log("[DONE] 已生成版本清单");
  console.log(`  文件   : ${outPath}`);
  console.log(`  版本   : ${version}`);
  console.log(`  大小   : ${(size / 1024 / 1024).toFixed(2)} MB`);
  console.log(`  SHA256 : ${sha256}`);
  console.log(`  下载   : ${args.url}`);
  console.log("");
  console.log("下一步：把 release/wanyaAuto.exe 与 release/latest.json 上传到同一目录。");
}

main();
