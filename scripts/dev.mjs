/**
 * 开发态启动脚本。
 *
 * 端口策略（硬分配，项目约定）：
 *   - 界面开发服务器：1217
 *   - 内置 adb 服务：1317（由 Electron 主进程启动，本脚本不接触）
 * 两者分属不同端口，彻底消除抢占。
 *
 * 流程：
 * 1. 检查并清理 1217 端口（清掉上一轮残留的 Vite 进程）；
 * 2. 构建主进程与 preload（监听模式）；
 * 3. 启动 Vite 开发服务器（1217）；
 * 4. 等 Vite 就绪后再拉起 Electron，并把实际地址注入环境变量。
 */

import { spawn } from "node:child_process";
import { createServer } from "vite";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { killPortOwners } from "./lib/port.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 界面开发服务器端口：固定 1217，与 adb 的 1317 分开 */
const DEV_PORT = 1217;

/** 启动主进程构建的监听模式 */
function startMainBuildWatch() {
  const child = spawn(process.execPath, [resolve(projectRoot, "scripts/build.mjs"), "--watch"], {
    cwd: projectRoot,
    stdio: "inherit",
  });
  return child;
}

/** 启动 Electron，等它退出后整个开发流程结束 */
function startElectron(devUrl) {
  const electronPath = resolve(projectRoot, "node_modules/electron/dist/electron.exe");

  if (!existsSync(electronPath)) {
    console.error("[FAIL] 未找到 Electron 可执行文件，请先运行 npm install");
    process.exit(1);
  }

  const child = spawn(electronPath, ["."], {
    cwd: projectRoot,
    stdio: "inherit",
    env: {
      ...process.env,
      // 注入实际地址：主进程的加载 URL、导航白名单、IPC 来源校验
      // 都从这里读取，保证三处一致
      WANYA_DEV_URL: devUrl,
      NODE_ENV: "development",
    },
  });

  return child;
}

async function main() {
  // 1. 清理端口：清掉上一轮未退出的 Vite，避免 strictPort 直接报错
  const killed = killPortOwners(DEV_PORT);
  for (const pid of killed) {
    console.log(`[INFO] 已结束占用端口 ${DEV_PORT} 的旧进程 (PID ${pid})`);
  }

  // 2. 启动主进程构建监听
  const buildWatcher = startMainBuildWatch();

  // 3. 启动 Vite（端口硬分配 1217）
  const viteServer = await createServer({
    configFile: resolve(projectRoot, "vite.config.mts"),
    server: { port: DEV_PORT, strictPort: true },
  });
  await viteServer.listen();

  /**
   * 以 Vite 自己报告的端口为准。
   * 这样若将来改为动态端口，这里无需再改。
   */
  const address = viteServer.httpServer?.address();
  const actualPort = typeof address === "object" && address ? address.port : DEV_PORT;
  const devUrl = `http://localhost:${actualPort}`;

  console.log(`[INFO] 界面开发服务器已就绪: ${devUrl}`);
  console.log(`[INFO] adb 服务将使用独立端口 1317`);

  // 4. 等主进程首次构建完成再拉起 Electron
  const mainBundle = resolve(projectRoot, "dist/main/index.js");
  const preloadBundle = resolve(projectRoot, "dist/preload/index.js");

  const waitFor = async (filePath, label, timeoutMs = 60_000) => {
    const startedAt = Date.now();
    while (!existsSync(filePath)) {
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`${label} 构建超时: ${filePath}`);
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  await waitFor(mainBundle, "主进程");
  await waitFor(preloadBundle, "preload");
  await new Promise((r) => setTimeout(r, 300));

  // 5. 启动 Electron
  const electronProc = startElectron(devUrl);

  /** 统一退出清理，任何一方退出都应带走其它进程，避免留下僵尸 */
  const cleanup = async () => {
    try {
      buildWatcher.kill();
    } catch {
      /* 忽略 */
    }
    try {
      await viteServer.close();
    } catch {
      /* 忽略 */
    }
  };

  electronProc.on("exit", (code) => {
    console.log(`[INFO] Electron 已退出 (code=${code ?? 0})`);
    void cleanup().then(() => process.exit(0));
  });

  process.on("SIGINT", () => {
    electronProc.kill();
    void cleanup().then(() => process.exit(0));
  });
}

main().catch((error) => {
  console.error("[FAIL] 开发服务器启动失败", error);
  process.exit(1);
});
