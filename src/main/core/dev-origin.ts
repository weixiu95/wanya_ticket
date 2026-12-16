/**
 * 开发态来源解析。
 *
 * 单独成模块的原因：主进程有四处需要用到开发服务器地址——
 * 「加载 URL」「导航白名单」「IPC 来源校验」以及日志展示。
 * 若各处各自硬编码，一旦端口调整就会漏改，出现
 * 「窗口加载了 A 端口，但 IPC 只信任 B 端口」这种极难排查的失败。
 *
 * 端口策略（硬分配）：adb 固定 1317，Vite 固定 1217。
 */

import { DEV_SERVER_PORT } from "../../shared/constants";

/**
 * 读取开发服务器端口。
 *
 * 允许通过环境变量覆盖（便于在 1217 被占用时临时换端口调试），
 * 默认使用项目约定的 1217。
 *
 * @returns 端口号
 */
export function getDevServerPort(): number {
  // 优先从注入的完整 URL 里解析端口
  const url = process.env.WANYA_DEV_URL;
  if (url) {
    const match = url.match(/:(\d{2,5})(?:\/|$)/);
    if (match?.[1]) {
      const parsed = Number(match[1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) {
        return parsed;
      }
    }
  }

  // 其次读独立的端口变量
  const fromEnv = Number(process.env.WANYA_DEV_PORT);
  if (Number.isInteger(fromEnv) && fromEnv > 0 && fromEnv < 65536) {
    return fromEnv;
  }

  return DEV_SERVER_PORT;
}

/**
 * 开发态界面地址。
 *
 * 用 `||` 而不是 `??`：环境变量存在但为空字符串时也必须回落到默认值，
 * 否则会尝试加载空 URL 导致窗口白屏（此坑实测踩过）。
 */
export function getDevServerUrl(): string {
  return process.env.WANYA_DEV_URL || `http://localhost:${getDevServerPort()}`;
}

/**
 * 判断一个 URL 是否为可信的开发服务器来源。
 *
 * 同时接受 http（页面资源）与 ws（Vite 热更新）两种协议，
 * 且端口必须与当前开发服务器一致——不接受任意端口，
 * 避免被本机其它服务伪装成本程序页面。
 *
 * @param url 待校验的 URL
 */
export function isTrustedDevOrigin(url: string): boolean {
  if (!url) {
    return false;
  }
  const port = getDevServerPort();
  return url.startsWith(`http://localhost:${port}`) || url.startsWith(`ws://localhost:${port}`);
}
