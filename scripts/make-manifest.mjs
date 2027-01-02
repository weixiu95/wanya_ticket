/**
 * 生成远程版本清单 latest.json。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 发布流程（每次发版照做即可，2027-01-02 起推荐 zip-dir 载荷）：
 *
 *   1. 改 package.json 的 version（例如 1.0.2）
 *   2. npm run package            → 产出 release/wanyaAuto.exe（引导壳）
 *      npm run payload:zip        → 产出 release/wanyaAuto-<ver>-win.zip（新载荷）
 *   3. npm run manifest -- --file release/wanyaAuto-<ver>-win.zip \
 *          --url https://你的域名/wanyaAuto-<ver>-win.zip --min-shell <ver>
 *                                 → 产出 release/latest.json（自动写 format:"zip-dir"）
 *   4. 把 zip 与 latest.json 一起上传到服务器同一目录
 *
 * 仍兼容旧格式：--file 指到 portable exe 时清单不写 format，
 * 客户端走旧 install() 路径（会二次自解压，慢）。
 * ⚠ 切 zip 载荷必须带 --min-shell=首个支持 zip 的壳版本（1.0.24；
 *   1.0.23 及更早的壳没有 zip-extract，不认识 zip 载荷），
 *   否则老用户会下载到一个装不上的 zip。
 *
 * 清单里的 sha256 由本脚本对实际文件计算，绝不手填——
 * 手填的哈希一旦与实际文件不符，所有用户都会卡在「校验失败」。
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 用法：
 *   node scripts/make-manifest.mjs --url <下载直链> [--notes "更新说明"] \
 *                                  [--fallback <手动下载页>] [--file <exe路径>]
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 解析命令行参数为对象（重复的 --mirror 收集为数组，其余后者覆盖前者） */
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
    const value = next === undefined || next.startsWith("--") ? true : next;
    if (value !== true) i += 1;
    if (key === "mirror") {
      // 历史上这里直接 args[key]=value，两个 --mirror 后者覆盖前者，
      // GitHub 备源被静默吞掉——v1.0.24 发布时实测发现，修正为累加
      args.mirror = args.mirror === undefined ? [value] : [].concat(args.mirror, value);
    } else {
      args[key] = value;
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

  /**
   * 载荷形态自动判定（2027-01-02 启动慢优化）：
   * --file 指向 .zip（win-unpacked 目录打包，见 npm run payload:zip）
   * → 清单写 format:"zip-dir"，客户端解压后直接运行目录内原生 exe，
   *    不再有 portable 载荷二次自解压的 27 秒；
   * 指向 .exe → 旧 portable 载荷，不写 format（老清单兼容）。
   */
  const isZipPayload = /\.zip$/i.test(exePath);

  /**
   * R2 镜像直链（可选，强烈建议提供）。
   *
   * 提供后清单变成：
   *   url     = R2 直链（国内下载主源）
   *   mirrors = [GitHub Release 直链]（备用源，R2 挂了仍能更新）
   * 未提供时保持旧行为：url = --url，无 mirrors。
   * 注意无论哪个源，sha256 都是同一份——镜像内容不符客户端装不上。
   */
  const r2Url = typeof args["r2-url"] === "string" ? args["r2-url"].trim() : "";
  const primaryUrl = /^https?:\/\//i.test(r2Url) ? r2Url : args.url;
  const mirrors =
    /^https?:\/\//i.test(r2Url) && r2Url !== args.url ? [args.url] : [];

  /**
   * 额外备用源（--mirror 可重复传）：
   * 典型用法是塞 gh-proxy 加速站，R2 还没建好时也能有国内可用的下载源。
   */
  for (const m of [].concat(args.mirror ?? [])) {
    if (typeof m === "string" && /^https?:\/\//i.test(m.trim()) && m.trim() !== primaryUrl) {
      mirrors.push(m.trim());
    }
  }

  /* ---- 组装清单 ---- */
  const manifest = {
    version,
    url: primaryUrl,
    ...(isZipPayload ? { format: "zip-dir" } : {}),
    ...(mirrors.length > 0 ? { mirrors } : {}),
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

  /**
   * 仓库内同步一份 update/latest.json（此目录要入库！）。
   *
   * 客户端清单候选的第一优先级是 jsDelivr CDN：
   *   https://cdn.jsdelivr.net/gh/<owner>/<repo>@main/update/latest.json
   * jsDelivr 读的是 git 仓库文件，所以发版时把这份文件 commit+push 上去，
   * 国内用户走 CDN 秒级命中，完全不碰 github.com。
   * release/ 目录被 gitignore（构建产物），故单独开 update/ 目录放清单。
   */
  const repoOutDir = resolve(projectRoot, "update");
  mkdirSync(repoOutDir, { recursive: true });
  const repoOutPath = resolve(repoOutDir, "latest.json");
  writeFileSync(repoOutPath, JSON.stringify(manifest, null, 2), "utf8");

  console.log("[DONE] 已生成版本清单");
  console.log(`  文件   : ${outPath}`);
  console.log(`  仓库副本: ${repoOutPath}（必须 commit+push，jsDelivr 源读它）`);
  console.log(`  版本   : ${version}`);
  console.log(`  大小   : ${(size / 1024 / 1024).toFixed(2)} MB`);
  console.log(`  SHA256 : ${sha256}`);
  console.log(`  主下载 : ${manifest.url}`);
  if (mirrors.length > 0) {
    console.log(`  备用源 : ${mirrors.join(", ")}`);
  }
  console.log("");
  console.log("下一步：");
  console.log("  1. git add update/latest.json && git commit && git push   ← jsDelivr 清单生效");
  console.log("  2. 把 exe 与 latest.json 传到 R2（node scripts/upload-r2.mjs）");
  console.log("  3. 把 exe 与 latest.json 传到 GitHub Release（gh release create）");
}

main();
