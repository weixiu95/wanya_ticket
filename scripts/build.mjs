/**
 * 主进程与预加载脚本的构建脚本。
 *
 * 为什么用 esbuild 而不是 tsc：
 * 1. 速度差距巨大（本项目主进程约 20 个模块，esbuild 毫秒级，tsc 数秒）；
 * 2. 可以把每个入口打成单文件，减少运行时模块解析开销；
 * 3. 需要保留 require('electron') 等外部依赖，用 external 精确控制。
 *
 * 类型检查由独立的 `npm run typecheck` 负责，不在此脚本内做——
 * 构建快、类型检查严，两者分开是最优组合。
 */

import { build, context } from "esbuild";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { argv } from "node:process";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isWatch = argv.includes("--watch");

/** 共享构建配置 */
const shared = {
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  sourcemap: true,
  // 原生模块与 electron 必须保持外部引用，否则打包后会加载失败
  external: ["electron", "better-sqlite3", "fsevents"],
  logLevel: "info",
  define: {
    // 消除一些库对 process.env.NODE_ENV 的运行时判断
    "process.env.NODE_ENV": JSON.stringify(isWatch ? "development" : "production"),
  },
};

/** 两个构建入口：主进程与预加载 */
const entryPoints = [
  {
    entryPoints: [resolve(projectRoot, "src/main/index.ts")],
    outfile: resolve(projectRoot, "dist/main/index.js"),
  },
  {
    entryPoints: [resolve(projectRoot, "src/preload/index.ts")],
    outfile: resolve(projectRoot, "dist/preload/index.js"),
  },
];

async function main() {
  if (isWatch) {
    // 开发态：并行启动两个构建上下文并开启监听
    const contexts = await Promise.all(
      entryPoints.map((entry) => context({ ...shared, ...entry })),
    );
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    console.log("[INFO] 主进程与 preload 已进入监听模式");
    return;
  }

  await Promise.all(entryPoints.map((entry) => build({ ...shared, ...entry })));
  console.log("[DONE] 主进程与 preload 构建完成");
}

main().catch((error) => {
  console.error("[FAIL] 构建失败", error);
  process.exit(1);
});
