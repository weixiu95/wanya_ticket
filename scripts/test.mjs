/**
 * 测试运行器。
 *
 * 工作方式：
 * 1. 扫描 test/ 目录下所有 *.test.ts（不含 helpers）；
 * 2. 用 esbuild 把每个测试文件与其依赖打成临时 CJS 包；
 * 3. 用 node 逐个执行，任何一个失败则整体返回非零退出码。
 *
 * 为什么不直接用 ts-node / tsx：
 * 避免引入新依赖（项目规则要求先获批准），
 * 而 esbuild 已经是构建依赖，复用它是零成本方案。
 *
 * 用法：node scripts/test.mjs            # 跑全部
 *       node scripts/test.mjs human      # 只跑文件名含 human 的
 */

import { build } from "esbuild";
import { readdirSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const testDir = join(projectRoot, "test");
const outDir = join(projectRoot, "dist", "test");

/** 命令行参数作为文件名过滤关键字 */
const filter = process.argv[2];

/** 收集测试文件，跳过 helpers 目录 */
function collectTestFiles() {
  if (!existsSync(testDir)) {
    return [];
  }
  return readdirSync(testDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => entry.name)
    .filter((name) => (filter ? name.includes(filter) : true))
    .sort();
}

/** 编译单个测试文件为临时 CJS */
async function compileTest(fileName) {
  const entry = join(testDir, fileName);
  // 输出名去掉 .ts 后缀，加 .cjs 以便 node 按 CommonJS 解析
  const outfile = join(outDir, fileName.replace(/\.ts$/, ".cjs"));

  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    target: "node20",
    format: "cjs",
    sourcemap: "inline",
    // better-sqlite3 是原生模块，测试中若被间接引用必须保持外部
    external: ["electron", "better-sqlite3"],
    logLevel: "error",
  });

  return outfile;
}

/** 执行编译后的测试，返回退出码 */
function runCompiled(filePath) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [filePath], {
      cwd: projectRoot,
      stdio: "inherit",
    });
    child.on("exit", (code) => resolvePromise(code ?? 1));
  });
}

async function main() {
  const files = collectTestFiles();

  if (files.length === 0) {
    console.error(`[FAIL] 未找到测试文件${filter ? `（过滤: ${filter}）` : ""}`);
    process.exit(1);
  }

  mkdirSync(outDir, { recursive: true });

  console.log(`[INFO] 共 ${files.length} 个测试文件`);
  console.log("");

  let failed = 0;

  for (const fileName of files) {
    console.log(`--- ${fileName} ---`);
    try {
      const compiled = await compileTest(fileName);
      const code = await runCompiled(compiled);
      if (code !== 0) {
        failed += 1;
      }
    } catch (error) {
      // 编译失败也算失败，通常意味着类型或语法问题
      failed += 1;
      console.error(`  [编译失败] ${error instanceof Error ? error.message : String(error)}`);
    }
    console.log("");
  }

  // 清理临时产物，保持仓库干净（无痕交付要求）
  try {
    rmSync(outDir, { recursive: true, force: true });
  } catch {
    /* 忽略清理失败 */
  }

  if (failed > 0) {
    console.error(`[FAIL] ${failed} 个测试文件存在失败用例`);
    process.exit(1);
  }

  console.log(`[DONE] 全部 ${files.length} 个测试文件通过`);
}

main().catch((error) => {
  console.error("[FAIL] 测试运行器异常", error);
  process.exit(1);
});
