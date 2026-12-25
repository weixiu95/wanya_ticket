/**
 * 更新源地址解析与载荷身份判定。
 *
 * 为什么单独一个模块而不是写在 shared/constants.ts：
 * `shared` 目录下的文件会被渲染层一起编译，而渲染层没有 Node 的 `process`，
 * 直接读 `process.argv` / `process.env` 会导致渲染层的类型检查失败（实测报 TS2591）。
 * 因此把「读进程参数」这件事留在主进程，shared 只保留纯常量。
 */

import semver from "semver";
import { PAYLOAD_VERSION_ARG } from "../../shared/update";
import { UPDATE_MANIFEST_URLS } from "../../shared/constants";

/**
 * 解析实际使用的版本清单候选地址列表（按优先级）。
 *
 * 优先级：环境变量 WANYA_UPDATE_URL（单源强制） > 内置候选列表。
 *
 * 为什么需要环境变量覆盖：
 * 没有它就无法真实测试强制更新链路——只能改源码再改回来，
 * 极易漏改导致线上打到测试地址。有了它：
 *
 *   $env:WANYA_UPDATE_URL="http://127.0.0.1:8899/latest.json"
 *   npm start
 *
 * 就能完整验证「发现新版 → 弹窗 → 下载 → 校验 → 失败兜底」全流程。
 * 环境变量指定时只试这一个源（测试语义：要精确打到本地假服务器）。
 *
 * @returns 清单地址列表；环境变量与内置都为空时返回空数组（disabled 阶段）
 */
export function resolveManifestUrls(): string[] {
  const fromEnv = process.env.WANYA_UPDATE_URL;
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") {
    return [fromEnv.trim()];
  }
  return UPDATE_MANIFEST_URLS.filter((u) => typeof u === "string" && u.trim() !== "");
}

/**
 * 读取「本次启动是否以载荷身份运行」，以及载荷声明的版本。
 *
 * ══ 为什么用命令行参数而不是环境变量 ══
 *
 * 实测踩到的真实失败：用环境变量注入版本号，在 electron-builder 的
 * portable 目标下**完全失效**。
 *
 * 原因：portable exe 是 NSIS 自解压启动器，它先解压到
 * %TEMP%\wanyaAuto-<ver>\ 再拉起真正的应用。这一层启动不继承父进程环境变量，
 * 于是版本号直接丢失。后果是灾难性的——新进程仍认为自己是最初的版本，
 * 反复触发更新，真机日志表现为每 18 秒一轮的无限重启：
 *   19:39:09 version=1.0.1 → 切换到 9.9.9
 *   19:39:27 version=1.0.1 → 切换到 9.9.9
 *   19:39:46 version=1.0.1 → 切换到 9.9.9
 *
 * 命令行参数能可靠穿过 NSIS 自解压（启动器原样转发参数），因此改用它。
 *
 * @returns 载荷版本；未以载荷身份启动时返回 null
 */
export function resolvePayloadArgVersion(): string | null {
  for (const arg of process.argv) {
    if (arg.startsWith(PAYLOAD_VERSION_ARG)) {
      const value = arg.slice(PAYLOAD_VERSION_ARG.length).trim();
      if (semver.valid(value)) {
        return value;
      }
    }
  }
  return null;
}
