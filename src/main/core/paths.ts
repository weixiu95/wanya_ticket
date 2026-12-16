/**
 * 路径解析模块。
 *
 * 集中管理所有目录路径，避免各模块自己拼 app.getPath 造成不一致。
 *
 * 关键设计：开发态与打包态的 adb 位置不同——
 * 开发态位于项目 resources 目录，打包后位于 app.asar 同级的 resources 目录。
 * 由于 adb 是原生 exe，不能放进 asar 压缩包，必须走 extraResources。
 */

import { app } from "electron";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { APP_INTERNAL_NAME } from "../../shared/constants";

/** 应用运行期所有路径 */
export interface AppPaths {
  /** 用户数据根目录 */
  userData: string;
  /** 日志目录 */
  logs: string;
  /** 数据库文件 */
  dbFile: string;
  /** 截图与 dump 的临时抓取目录 */
  capture: string;
  /** 内置 adb 可执行文件 */
  adbPath: string;
}

/**
 * 确保目录存在。
 * 程序所有写盘点在使用前都必须过这一步，否则首次运行会因目录缺失失败。
 */
function ensureDir(dir: string): string {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * 定位内置 adb。
 *
 * 三种运行形态：
 * 1. 开发态：electron . 运行，resources 在项目根下
 * 2. 打包态：app.isPackaged 为 true，adb 通过 electron-builder 的
 *    extraResources 复制到 process.resourcesPath/platform-tools
 * 3. 自定义入口（如冒烟测试脚本）：app.getAppPath() 不可靠
 *
 * 因此不依赖单一来源，而是按候选列表逐个探测，
 * 取第一个真实存在的路径——这是最不容易出错的做法。
 */
function resolveAdbPath(): string {
  const exeName = process.platform === "win32" ? "adb.exe" : "adb";

  /** 候选路径，按「最可能」到「兜底」排列 */
  const candidates: string[] = [];

  if (app.isPackaged) {
    // 打包态优先：extraResources 落在 resources/platform-tools
    candidates.push(join(process.resourcesPath, "platform-tools", exeName));
    candidates.push(join(process.resourcesPath, "app.asar.unpacked", "platform-tools", exeName));
  }

  // 基于编译产物位置的相对路径：
  // 本文件编译后在 dist/main/index.js，向上两级即项目根
  candidates.push(join(__dirname, "..", "..", "resources", "platform-tools", exeName));

  // 基于 app.getAppPath() 的路径，覆盖 electron . 直接运行的情况
  candidates.push(join(app.getAppPath(), "resources", "platform-tools", exeName));

  // 基于工作目录的兜底
  candidates.push(join(process.cwd(), "resources", "platform-tools", exeName));

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  // 全都不存在时返回最可能的那一个，让上层报错信息里路径有参考价值
  return candidates[0] ?? join(process.cwd(), "resources", "platform-tools", exeName);
}

/** 解析并创建所有必要目录 */
export function resolveAppPaths(): AppPaths {
  // 统一用户数据目录名为 wanyaAuto，便于用户在 %APPDATA% 下找到
  const userData = ensureDir(join(app.getPath("appData"), APP_INTERNAL_NAME));

  return {
    userData,
    logs: ensureDir(join(userData, "logs")),
    dbFile: join(userData, "wanya.db"),
    capture: ensureDir(join(userData, "capture")),
    adbPath: resolveAdbPath(),
  };
}
