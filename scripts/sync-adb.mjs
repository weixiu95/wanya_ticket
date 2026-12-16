/**
 * 从本机 Android SDK 同步 platform-tools 到项目 resources 目录。
 *
 * 为什么需要这一步：
 * 分发出去的 exe 必须在用户电脑上独立运行，不能要求他们先装 Android SDK。
 * 因此 adb.exe 与其依赖的两个 DLL 必须随包分发。
 *
 * 这个脚本只在开发/打包机上执行一次，产物不提交到 git（见 .gitignore）。
 */

import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const targetDir = join(projectRoot, "resources", "platform-tools");

/** 从 adb 分发，只带运行必需的文件，不带 fastboot 等无关工具 */
const REQUIRED_FILES = ["adb.exe", "AdbWinApi.dll", "AdbWinUsbApi.dll", "NOTICE.txt"];

/**
 * 候选源目录，按优先级排列。
 * 覆盖 Android Studio 默认路径、命令行工具路径与 Scoop 安装路径。
 */
function candidateSourceDirs() {
  const list = [];

  if (process.env.ANDROID_HOME) {
    list.push(join(process.env.ANDROID_HOME, "platform-tools"));
  }
  if (process.env.ANDROID_SDK_ROOT) {
    list.push(join(process.env.ANDROID_SDK_ROOT, "platform-tools"));
  }

  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  list.push(join(localAppData, "Android", "Sdk", "platform-tools"));
  list.push(join(homedir(), "Android", "Sdk", "platform-tools"));
  list.push(join(homedir(), "scoop", "apps", "adb", "current"));

  return list;
}

function findSourceDir() {
  for (const dir of candidateSourceDirs()) {
    if (existsSync(join(dir, "adb.exe"))) {
      return dir;
    }
  }
  return null;
}

function main() {
  const source = findSourceDir();

  if (!source) {
    console.error("[FAIL] 未找到 Android platform-tools 目录。");
    console.error("       请先安装 Android SDK Platform-Tools，或设置 ANDROID_HOME 环境变量。");
    console.error("       下载地址: https://developer.android.com/tools/releases/platform-tools");
    process.exit(1);
  }

  console.log(`[INFO] 源目录: ${source}`);
  mkdirSync(targetDir, { recursive: true });

  let copiedBytes = 0;
  for (const fileName of REQUIRED_FILES) {
    const from = join(source, fileName);
    if (!existsSync(from)) {
      // 许可证文件缺失不算致命，但 adb.exe 缺失必须报错
      if (fileName === "adb.exe") {
        console.error(`[FAIL] 源目录缺少必需文件: ${fileName}`);
        process.exit(1);
      }
      console.warn(`[WARN] 跳过可选文件: ${fileName}`);
      continue;
    }

    const to = join(targetDir, fileName);
    copyFileSync(from, to);
    const size = statSync(to).size;
    copiedBytes += size;
    console.log(`[OK] ${fileName} (${(size / 1024 / 1024).toFixed(2)} MB)`);
  }

  console.log(`[DONE] 已同步到 ${targetDir}，合计 ${(copiedBytes / 1024 / 1024).toFixed(2)} MB`);
}

main();
