/**
 * 真机联调 harness（S8 专用，不进产品包）。
 *
 * 用法（先 esbuild 打包再 node 运行）：
 *   npx esbuild scripts/match-harness.ts --bundle --platform=node \
 *     --outfile=tmp/harness/match-harness.cjs
 *   node tmp/harness/match-harness.cjs <enter|round|full> [maxRounds]
 *
 * 模式：
 *   enter  只验证「商店页 → 寻找相同卡片 → 进入游戏 HUD」，随后备战回大厅；
 *   round  跑完整 1 轮（7 关 + 结算/失败分支 + 回首页）；
 *   full   按上限多轮连打直到券用尽/连续失败收手。
 *
 * 每次 onProgress 与关键节点都截图存档到 docs/evidence/matchcards/。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AdbDriver } from "../src/main/device/adb";
import { HumanPacer } from "../src/main/device/human";
import { initLogger } from "../src/main/core/logger";
import type { SkillDeps } from "../src/main/automation/idolchamp-skills";
import { MatchCardsSkill } from "../src/main/automation/idolchamp-match-cards";
import { GameTicketSkill } from "../src/main/automation/idolchamp-ticket";

const SERIAL = "ABJR026830000542";
const ADB_PATH = "resources/platform-tools/adb.exe";
const ADB_PORT = 1317;
const EVIDENCE_DIR = "docs/evidence/matchcards";
const LOG_DIR = "tmp/harness/logs";

const mode = process.argv[2] ?? "enter";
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

  const deps: SkillDeps = {
    driver,
    serial: SERIAL,
    logger,
    dumpUiXml: (timeoutMs?: number) => driver.dumpUiXml(SERIAL, timeoutMs),
    screenshot: () => driver.screenshot(SERIAL).then((s) => s.buffer),
    humanPause,
    humanTap,
    isStopped: () => stopped,
    onProgress: (stage, current, total, message) => {
      console.log(`[progress] ${stage} ${current}/${total} ${message}`);
      void saveShot(`prog_${stage}_${current}`);
    },
  };

  const skill = new MatchCardsSkill(deps);
  const focus = await driver.getForegroundWindowDescription(SERIAL);
  console.log(`[focus] ${focus}`);
  await saveShot("start");

  if (mode === "ticket") {
    // 补券：跑任务4同款 GameTicketSkill
    const rounds = Number(process.argv[3] ?? 10);
    const ticket = new GameTicketSkill(deps);
    const result = await ticket.run(rounds);
    console.log("[ticket-result]", JSON.stringify(result, null, 1));
    await saveShot("ticket-final");
  } else if (mode === "enter") {
    // 段验证：私有方法直接调（运行时无 TS private 限制）
    const s = skill as any;
    const shopOk = await s.ensureGameShop();
    console.log(`[enter] ensureGameShop => ${shopOk}`);
    await saveShot("shop");
    const gameOk = await s.enterGame();
    console.log(`[enter] enterGame => ${gameOk}`);
    await saveShot("ingame");
    if (gameOk === true) {
      const nodes = await s.getNodes();
      const texts = nodes
        .map((n: any) => n.text)
        .filter((t: string) => t)
        .slice(0, 20);
      console.log(`[enter] HUD 文本: ${JSON.stringify(texts)}`);
      // 强制退出回大厅，别浪费这局
      const forced = await s.forceExitToLobby();
      console.log(`[enter] forceExitToLobby => ${forced}`);
      await saveShot("exited");
    }
  } else if (mode === "stage") {
    // 第③步：只打第 1 关（真实点击），验证配对→STAGE CLEAR→点挑战下一关
    const s = skill as any;
    const shopOk = await s.ensureGameShop();
    console.log(`[stage] ensureGameShop => ${shopOk}`);
    const gameOk = await s.enterGame();
    console.log(`[stage] enterGame => ${gameOk}`);
    if (gameOk === true) {
      const t0 = Date.now();
      const outcome = await s.playStage(1);
      console.log(`[stage] playStage(1) => ${outcome}，耗时 ${Date.now() - t0}ms`);
      await saveShot("stage1-done");
      const forced = await s.forceExitToLobby();
      console.log(`[stage] forceExitToLobby => ${forced}`);
      await saveShot("stage1-exited");
    }
  } else if (mode === "plan") {
    // 第②步：进游戏立即跑识别计划，只输出不点击
    const s = skill as any;
    const shopOk = await s.ensureGameShop();
    console.log(`[plan] ensureGameShop => ${shopOk}`);
    const gameOk = await s.enterGame();
    console.log(`[plan] enterGame => ${gameOk}`);
    await saveShot("plan-ingame");
    if (gameOk === true) {
      const t0 = Date.now();
      const plan = await s.buildStagePlan();
      console.log(`[plan] buildStagePlan 耗时 ${Date.now() - t0}ms`);
      if (!plan) {
        console.log("[plan] => null（识别未产出计划）");
      } else {
        console.log(`[plan] slots=${plan.slots.length} faceUp=${plan.features.filter((f: any) => f.faceUp).length}`);
        for (const f of plan.features) {
          console.log(`  card#${f.index} faceUp=${f.faceUp} ink=${f.inkRatio.toFixed(3)} phash=${f.phash}`);
        }
        for (const [a, b] of plan.queue) {
          console.log(`  pair: ${a} <-> ${b}`);
        }
      }
      await saveShot("plan-done");
      const forced = await s.forceExitToLobby();
      console.log(`[plan] forceExitToLobby => ${forced}`);
    }
  } else if (mode === "round" || mode === "full") {
    console.log(`[run] mode=${mode} maxRounds=${maxRounds}`);
    const result = await skill.run(maxRounds);
    console.log("[result]", JSON.stringify(result, null, 1));
    await saveShot("final");
    const after = await driver.getForegroundWindowDescription(SERIAL);
    console.log(`[focus-after] ${after}`);
  } else {
    console.error(`未知模式: ${mode}`);
    process.exit(1);
  }

  console.log("[done]");
}

main().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});
