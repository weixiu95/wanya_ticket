/**
 * 死代码可达性分析。
 *
 * 为什么需要这个脚本：靠正则搜索「是否被引用」会误判——
 * 例如 `apps/types` 和 `shared/types` 都叫 types，简单匹配会给出错误结论。
 *
 * 正确做法是从真实入口出发做图遍历：
 *   入口1: src/main/index.ts（主进程）
 *   入口2: src/preload/index.ts（预加载）
 *   入口3: src/renderer/main.tsx（渲染层）
 * 凡是从这三个入口出发无法到达的源码文件，就是死代码。
 *
 * 例外：`.d.ts` 是全局环境声明（如 window.wanya 类型、*.css 模块声明），
 * 它们靠 TypeScript 自动包含生效，不需要被 import，因此不计入死代码。
 *
 * 用法：node scripts/dead-code.mjs
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, resolve, relative, extname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "src");

/** 三个真实入口 */
const ENTRIES = [
  join(SRC, "main", "index.ts"),
  join(SRC, "preload", "index.ts"),
  join(SRC, "renderer", "main.tsx"),
];

/** 递归收集 src 下全部 ts/tsx 文件 */
function collectFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...collectFiles(full));
    } else if ([".ts", ".tsx"].includes(extname(name))) {
      out.push(full);
    }
  }
  return out;
}

/**
 * 从源文件里提取相对 import 路径。
 * 只处理相对路径（./ 与 ../），忽略裸模块名（如 "electron"、"react"）。
 */
function extractImports(file) {
  const text = readFileSync(file, "utf8");
  const specifiers = [];

  // import ... from "..."
  const reFrom = /(?:import|export)[^;]*?from\s+["']([^"']+)["']/g;
  let m;
  while ((m = reFrom.exec(text)) !== null) {
    specifiers.push(m[1]);
  }

  // 副作用导入 import "..."
  const reSide = /import\s+["']([^"']+)["']/g;
  while ((m = reSide.exec(text)) !== null) {
    specifiers.push(m[1]);
  }

  // 动态导入 import("...")
  const reDyn = /import\s*\(\s*["']([^"']+)["']\s*\)/g;
  while ((m = reDyn.exec(text)) !== null) {
    specifiers.push(m[1]);
  }

  return specifiers.filter((s) => s.startsWith("."));
}

/** 把相对路径解析为实际存在的文件 */
function resolveImport(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);

  // 依次尝试：精确路径、.ts、.tsx、/index.ts、/index.tsx
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ];

  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // 不存在，试下一个
    }
  }
  return null;
}

/* ------------------------------ 图遍历 ------------------------------ */

/**
 * 全局声明文件不需要被 import，由 TypeScript 自动包含，不计入死代码。
 * 例如 global.d.ts 声明 window.wanya，assets.d.ts 声明 *.css 模块。
 *
 * 另有「已实现但尚未接入」的白名单：这些文件实现了真实需求、
 * 有完整单元测试覆盖，只是当前没有任何调用方。它们必须保留，
 * 同时在 HANDOFF.md 中明确标注未接入，避免造成「功能已完成」的错觉。
 */
const RETAINED_UNWIRED = new Map([
  [
    "src/main/device/human.ts",
    "拟人化延迟实现（高斯分布裁剪 1~6s、坐标抖动、可中断休眠），" +
      "human.test.ts 有 16 个用例覆盖。属于用户明确需求，但目前无调用方——" +
      "因为还没有任何自动化动作可以套用它。",
  ],
]);

const allFiles = collectFiles(SRC).filter((f) => !f.endsWith(".d.ts"));
const reachable = new Set();
const queue = [...ENTRIES];

while (queue.length > 0) {
  const current = queue.pop();
  if (!current || reachable.has(current)) {
    continue;
  }
  reachable.add(current);

  for (const spec of extractImports(current)) {
    const target = resolveImport(current, spec);
    if (target && !reachable.has(target)) {
      queue.push(target);
    }
  }
}

/* ------------------------------ 输出报告 ------------------------------ */

/** 未接入但需保留的文件 */
const retained = [];
/** 确定为死代码、可删除的文件 */
const dead = [];

for (const f of allFiles) {
  if (reachable.has(f)) {
    continue;
  }
  const rel = relative(ROOT, f).replace(/\\/g, "/");
  if (RETAINED_UNWIRED.has(rel)) {
    retained.push({ file: rel, reason: RETAINED_UNWIRED.get(rel) });
  } else {
    dead.push(f);
  }
}

dead.sort();

console.log(`[INFO] 源码文件总数: ${allFiles.length}`);
console.log(`[INFO] 可达文件数:   ${reachable.size}`);
console.log(`[INFO] 未接入但保留: ${retained.length}`);
console.log(`[INFO] 死代码文件数: ${dead.length}`);
console.log("");

if (retained.length > 0) {
  console.log("以下文件已实现但未接入主流程（保留，需在文档中标注）：");
  for (const item of retained) {
    console.log(`  ${item.file}`);
    console.log(`      ${item.reason}`);
  }
  console.log("");
}

if (dead.length === 0) {
  console.log("[PASS] 无死代码，所有源码都从入口可达或已列入保留清单");
} else {
  console.log("以下文件从任何入口都无法到达（建议删除）：");
  for (const f of dead) {
    const text = readFileSync(f, "utf8");
    const lines = text.split("\n").length;
    console.log(`  ${relative(ROOT, f)}  (${lines} 行)`);
  }
  process.exitCode = 1;
}
