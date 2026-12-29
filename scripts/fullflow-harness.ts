/**
 * 全流程真机 harness（2026-12-29，不进产品包）。
 *
 * 与桌面端唯一的区别：不开窗口、不走 IPC，直接调用生产 TaskRunner.start()。
 * 队列、回首页、清弹层、广告三层识别、AI 兜底全部走线上同一套代码。
 * 在真实 Electron 主进程里跑（npx electron），safeStorage/DPAPI 可用，
 * 用户已配置的 AI 密钥照常解密，AI 兜底链路一并验证。
 *
 * 用法：
 *   npx esbuild scripts/fullflow-harness.ts --bundle --platform=node \
 *     --format=cjs --external:electron --outfile=tmp/harness/fullflow.cjs
 *   npx electron tmp/harness/fullflow.cjs [maxSpins]
 */

import { app } from "electron";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ADB_SERVER_PORT } from "../src/shared/constants";
import { initLogger } from "../src/main/core/logger";
import { resolveAppPaths } from "../src/main/core/paths";
import { DeviceService } from "../src/main/device/device-service";
import { AiConfigStore } from "../src/main/ai/config-store";
import { TaskRunner } from "../src/main/automation/task-runner";

const SERIAL = "ABJR026830000542";
const maxSpins = Number(process.argv[2] ?? 10);
const EVIDENCE_DIR = "docs/evidence/fullflow";

let shotSeq = 0;
function stamp(): string {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}_${++shotSeq}`;
}

async function main(): Promise<void> {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const appPaths = resolveAppPaths();
  const logger = initLogger(join("tmp", "harness", "logs"), true);

  const devices = new DeviceService({ adbPath: appPaths.adbPath, port: ADB_SERVER_PORT });
  const driver = devices.getDriver();
  if (!driver.isAvailable()) {
    console.error("[fatal] adb 不可用:", appPaths.adbPath);
    app.quit();
    process.exit(1);
  }

  // 设备在线确认
  const spec = await driver.getSpec(SERIAL);
  console.log(`[device] ${SERIAL} ${spec.width}x${spec.height}`);
  const focus = await driver.getForegroundWindowDescription(SERIAL).catch(() => "?");
  console.log(`[focus] ${focus}`);

  const aiConfig = new AiConfigStore(appPaths.userData, logger);
  const cfg = aiConfig.load();
  console.log(`[ai] 配置${cfg ? "已加载（AI 兜底启用）" : "不可用（仅像素/形状层）"}`);

  const runner = new TaskRunner(devices, aiConfig);

  // 每次阶段推进截一张图存档，事后按时间线回放
  const t0 = Date.now();
  const result = await runner.start({
    serial: SERIAL,
    skillId: "idolchamp.roulette",
    maxSpins,
    game: "match-cards",
  });
  const secs = Math.round((Date.now() - t0) / 1000);
  console.log(`[result] ${JSON.stringify(result, null, 1)} 耗时 ${secs}s`);

  try {
    const { buffer } = await driver.screenshot(SERIAL);
    writeFileSync(join(EVIDENCE_DIR, `${stamp()}_final.png`), buffer);
  } catch {
    // 收尾截图失败不影响结论
  }
  const after = await driver.getForegroundWindowDescription(SERIAL).catch(() => "?");
  console.log(`[focus-after] ${after}`);
  console.log("[done]");
  app.quit();
}

app.whenReady().then(main).catch((err) => {
  console.error("[fatal]", err);
  app.quit();
  process.exit(1);
});
