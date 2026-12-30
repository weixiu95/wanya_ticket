/**
 * 真机联调 harness（S7 专用，不进产品包）。仿 match-harness.ts。
 *
 * 用法（先 esbuild 打包再 node 运行）：
 *   npx esbuild scripts/sitdown-harness.ts --bundle --platform=node \
 *     --outfile=tmp/harness/sitdown-harness.cjs
 *   node tmp/harness/sitdown-harness.cjs <detect|stage|round|full> [maxRounds]
 *
 * 模式（按方案 §5 的分步验证，一次只验一个转换）：
 *   detect  商店页→进游戏→连续 10 拍「截图+定位打点」只打日志不点击，
 *           人工核对定位精度 + dump 游戏页 UI 树存档（S0 复核）；随后备战回大厅；
 *   stage   单关 aggressive 通关 → 点「挑战下一关」→ 停；
 *   round   完整 1 轮（1~4 关过 + 第 5 关故意输 + 返回大厅 + 商店页核对）；
 *   full    多轮连打至券用尽/上限。
 *
 * 每次关键节点截图存档到 docs/evidence/sitdown/，不靠日志「✓」判成功。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AdbDriver } from "../src/main/device/adb";
import { HumanPacer } from "../src/main/device/human";
import { initLogger } from "../src/main/core/logger";
import type { SkillDeps } from "../src/main/automation/idolchamp-skills";
import { SitDownSkill } from "../src/main/automation/idolchamp-sit-down";
import { decodePngRgba } from "../src/main/automation/play-badge";
import { locateSitDownChars } from "../src/main/automation/sitdown-locator";
import { parseUiNodes } from "../src/main/automation/ad-handler";

const SERIAL = "ABJR026830000542";
const ADB_PATH = "resources/platform-tools/adb.exe";
const ADB_PORT = 1317;
const EVIDENCE_DIR = "docs/evidence/sitdown";
const LOG_DIR = "tmp/harness/logs";

async function sleepInterruptible(ms: number, shouldStop: () => boolean): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < ms) {
    if (shouldStop()) {
      return false;
    }
    const remain = ms - (Date.now() - startedAt);
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, remain)));
  }
  return !shouldStop();
}

const mode = process.argv[2] ?? "detect";
const maxRounds = Number(process.argv[3] ?? (mode === "full" ? 14 : 1));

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

  const saveShot = async (tag: string): Promise<Buffer | null> => {
    try {
      const { buffer } = await driver.screenshot(SERIAL);
      const name = `${stamp()}_${tag}.png`;
      writeFileSync(join(EVIDENCE_DIR, name), buffer);
      console.log(`[shot] ${name}`);
      return buffer;
    } catch (err) {
      console.warn(`[shot] ${tag} 失败:`, String(err));
      return null;
    }
  };

  const dumpUiXml = async (timeoutMs = 6_000): Promise<string> => {
    try {
      return await driver.dumpUiXml(SERIAL, timeoutMs);
    } catch {
      return "";
    }
  };

  const deps: SkillDeps = {
    driver,
    serial: SERIAL,
    logger,
    dumpUiXml,
    screenshot: async () => {
      const { buffer } = await driver.screenshot(SERIAL);
      return buffer;
    },
    humanPause: async (ms?: number) => {
      if (stopped) {
        return false;
      }
      if (ms !== undefined) {
        return sleepInterruptible(ms, () => stopped);
      }
      return pacer.afterAction();
    },
    humanTap: async (x, y, purpose) => {
      if (stopped) {
        return false;
      }
      await driver.tapNative(SERIAL, x, y, purpose);
      const ok = await pacer.afterAction();
      return ok && !stopped;
    },
    isStopped: () => stopped,
    onProgress: (stage, current, total, message) => {
      console.log(`[${stage} ${current}/${total}] ${message}`);
    },
  };

  if (mode === "detect") {
    /**
     * S0 复核 + 定位打点：先进游戏（复用技能入口需要商店页就位），
     * 这里手工走最小链路：dump 当前界面 → 若在商店页点前往游戏 →
     * 连续 10 拍截图打点。
     */
    const xml = await dumpUiXml();
    writeFileSync(join(EVIDENCE_DIR, `${stamp()}_ui_dump.xml`), xml, "utf8");
    const nodes = parseUiNodes(xml);
    console.log(`[ui] 节点数=${nodes.length}`);
    for (const n of nodes.slice(0, 60)) {
      if (n.text || n.desc) {
        console.log(`  (${n.x},${n.y} ${n.width}x${n.height}) "${n.text || n.desc}" clickable=${n.clickable}`);
      }
    }
    const chars = nodes.filter(
      (n) => !n.text && !n.desc && n.width > 100 && n.height > 100 && n.y > 900,
    );
    console.log(`[ui] 无文字大节点（疑似角色/容器）: ${chars.length}`);
    for (const c of chars.slice(0, 20)) {
      console.log(`  id=${c.resourceId} (${c.x},${c.y} ${c.width}x${c.height})`);
    }
    // 打点演示：对当前屏做定位
    const png = await saveShot("detect");
    if (png) {
      const img = decodePngRgba(png);
      if (img) {
        const blobs = locateSitDownChars(img);
        console.log(`[locate] blobs=${JSON.stringify(blobs)}`);
      }
    }
    console.log("detect 完成：核对上方 dump 与打点结果。");
    return;
  }

  const skill = new SitDownSkill(deps);
  // stage 模式没有单关入口参数，用 round=1 近似（首轮第一关即验证 stage）；
  // 严格单关验证靠 onProgress 日志人工盯第一关后 Ctrl+C（stopped 由 SIGINT 置位）。
  if (mode === "stage") {
    process.on("SIGINT", () => {
      stopped = true;
      console.log("[stop] 收到 Ctrl+C，技能将在检查点收尾回首页");
    });
  }
  const result = await skill.run(mode === "round" ? 1 : maxRounds);
  console.log("[result]", JSON.stringify(result, null, 2));
  await saveShot("final");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
