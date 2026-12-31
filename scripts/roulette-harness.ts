/**
 * 轮盘抽奖真机联调 harness（2026-12-29 » 修复回归专用，不进产品包）。
 *
 * 用法：
 *   npx esbuild scripts/roulette-harness.ts --bundle --platform=node \
 *     --alias:electron=tmp/harness/electron-stub.cjs \
 *     --outfile=tmp/harness/roulette-harness.cjs
 *   node tmp/harness/roulette-harness.cjs [maxSpins]
 *
 * 每次进度节点截图存档到 docs/evidence/roulette/，日志写 tmp/harness/logs。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AdbDriver } from "../src/main/device/adb";
import { HumanPacer } from "../src/main/device/human";
import { initLogger } from "../src/main/core/logger";
import { RouletteSkill } from "../src/main/automation/idolchamp-roulette";

const SERIAL = process.env.WANYA_SERIAL ?? "ABJR026830000542";
const ADB_PATH = "resources/platform-tools/adb.exe";
const ADB_PORT = 1317;
const EVIDENCE_DIR = "docs/evidence/roulette";
const LOG_DIR = "tmp/harness/logs";

const maxSpins = Number(process.argv[2] ?? 10);

mkdirSync(EVIDENCE_DIR, { recursive: true });

let shotSeq = 0;
function stamp(): string {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}_${++shotSeq}`;
}

async function main(): Promise<void> {
  const logger = initLogger(LOG_DIR, true);
  const driver = new AdbDriver(ADB_PATH, ADB_PORT);
  const pacer = new HumanPacer();
  let stopped = false;

  const saveShot = async (tag: string): Promise<void> => {
    try {
      const { buffer } = await driver.screenshot(SERIAL);
      const name = `${stamp()}_${tag}.png`;
      writeFileSync(join(EVIDENCE_DIR, name), buffer);
      console.log(`[shot] ${name}`);
    } catch (err) {
      console.warn(`[shot] ${tag} 失败:`, String(err));
    }
  };

  const humanTap = async (x: number, y: number, purpose: any): Promise<boolean> => {
    if (stopped) return false;
    await driver.tap(SERIAL, x, y, purpose);
    return pacer.afterAction();
  };
  const humanPause = async (ms?: number): Promise<boolean> => {
    if (stopped) return false;
    if (ms !== undefined) {
      await new Promise((r) => setTimeout(r, ms));
      return true;
    }
    return pacer.afterAction();
  };

  const skill = new RouletteSkill({
    driver,
    serial: SERIAL,
    logger,
    screenshot: () => driver.screenshot(SERIAL).then((s) => s.buffer),
    dumpUiXml: (timeoutMs?: number) => driver.dumpUiXml(SERIAL, timeoutMs),
    humanPause,
    humanTap,
    isStopped: () => stopped,
    onProgress: (event) => {
      console.log(`[progress] ${event.stage} ${event.current}/${event.total} ${event.message}`);
      void saveShot(`${event.stage}_${event.current}`);
    },
  });

  const focus = await driver.getForegroundWindowDescription(SERIAL);
  console.log(`[focus] ${focus}`);
  await saveShot("start");

  const t0 = Date.now();
  const result = await skill.run(maxSpins);
  console.log(`[result] ${JSON.stringify(result, null, 1)} 耗时 ${Math.round((Date.now() - t0) / 1000)}s`);
  await saveShot("final");
  const after = await driver.getForegroundWindowDescription(SERIAL);
  console.log(`[focus-after] ${after}`);
  console.log("[done]");
}

main().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});
