/**
 * 应用元信息读取。
 *
 * 为什么不直接用 app.getVersion()：
 * 在非标准入口（如自定义 harness 脚本、某些打包形态）下，
 * app.getVersion() 会回落到 Electron 自身的版本号（例如 45.7.0），
 * 导致界面上显示出完全错误的信息，更新判断也会因此彻底失效。
 *
 * 因此这里显式读取 package.json 的 version 字段作为唯一权威来源，
 * 读取失败时才回落到 app.getVersion()。
 */

import { app } from "electron";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** 缓存的版本号，避免重复读盘 */
let cachedVersion: string | null = null;

/** 候选的 package.json 位置，按可靠性排列 */
function candidatePackageFiles(): string[] {
  const list: string[] = [];

  // 1. 打包态：app.asar 内的 package.json
  if (app.isPackaged) {
    list.push(join(process.resourcesPath, "app.asar", "package.json"));
    list.push(join(process.resourcesPath, "app", "package.json"));
  }

  // 2. 基于编译产物位置：本文件在 dist/main/，向上两级是项目根
  list.push(join(__dirname, "..", "..", "package.json"));

  // 3. 基于 app.getAppPath()
  list.push(join(app.getAppPath(), "package.json"));

  // 4. 基于工作目录
  list.push(join(process.cwd(), "package.json"));

  return list;
}

/**
 * 读取应用版本号。
 * 优先 package.json，失败时回落 app.getVersion()，最后给一个明确的未知标记。
 */
export function resolveAppVersion(): string {
  if (cachedVersion) {
    return cachedVersion;
  }

  for (const file of candidatePackageFiles()) {
    try {
      if (!existsSync(file)) {
        continue;
      }
      const raw = readFileSync(file, "utf8");
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === "string" && /^\d+\.\d+\.\d+/.test(parsed.version)) {
        cachedVersion = parsed.version;
        return cachedVersion;
      }
    } catch {
      // 该候选位置读取失败，尝试下一个
    }
  }

  // 全部失败时回落到 Electron 提供的版本，至少不是空字符串
  cachedVersion = app.getVersion() || "0.0.0";
  return cachedVersion;
}
