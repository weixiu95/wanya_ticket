/**
 * 端口探测工具。
 *
 * 项目约定：首选 1317，被占用时回退到 1217。
 *
 * 为什么需要运行时探测而不是写死：
 * 1317 同时被 adb 服务与 Vite 开发服务器使用，两者必然有一方抢不到。
 * 与其让某一方启动失败、抛出一堆看不懂的报错，不如在启动前就探测清楚，
 * 各自拿到一个可用端口，并把最终结果打印出来。
 *
 * 探测方式：尝试在本机绑定该端口。能绑上即为空闲。
 * 这比 netstat 解析更可靠——netstat 无法区分「被别的进程占」与
 * 「监听在其它网卡」，而且 Windows 上输出格式不稳定。
 */

import { createServer } from "node:net";
import { execSync } from "node:child_process";

/**
 * 检测单个端口是否可绑定（即是否空闲）。
 *
 * @param {number} port 待检测端口
 * @returns {Promise<boolean>} true 表示空闲可用
 */
export function isPortFree(port) {
  return new Promise((resolve) => {
    const server = createServer();

    // 只探测本机回环，避免被防火墙弹窗干扰
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });

    server.listen(port, "127.0.0.1");
  });
}

/**
 * 按优先级链探测可用端口。
 *
 * @param {number[]} candidates 候选端口，按优先级排列
 * @returns {Promise<{port: number, usedFallback: boolean} | null>}
 *          null 表示全部不可用
 */
export async function resolvePort(candidates) {
  for (let i = 0; i < candidates.length; i += 1) {
    const port = candidates[i];
    if (await isPortFree(port)) {
      return { port, usedFallback: i > 0 };
    }
  }
  return null;
}

/**
 * 结束占用指定端口的进程（仅 Windows）。
 *
 * 用途：开发态重复启动时，上一轮可能留下未退出的 Vite 进程。
 *
 * @param {number} port 目标端口
 * @returns {number[]} 被结束的 PID 列表
 */
export function killPortOwners(port) {
  if (process.platform !== "win32") {
    return [];
  }

  const killed = [];

  try {
    const output = execSync(`netstat -ano | findstr :${port}`, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });

    const pids = new Set();
    for (const line of output.split(/\r?\n/)) {
      if (!line.includes("LISTENING")) {
        continue;
      }
      const parts = line.trim().split(/\s+/);
      const pid = parts[parts.length - 1];
      if (pid && pid !== "0") {
        pids.add(pid);
      }
    }

    for (const pid of pids) {
      try {
        execSync(`taskkill /PID ${pid} /F`, { stdio: "ignore" });
        killed.push(Number(pid));
      } catch {
        // 进程可能已退出，忽略
      }
    }
  } catch {
    // netstat 无输出说明端口空闲
  }

  return killed;
}
