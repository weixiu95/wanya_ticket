/**
 * 三类任务广告流程真机验证。
 *
 * ══ 为什么不用 auto-idolchamp.mjs ══
 * 那个脚本是独立写的状态机，自带一份漏了 bigo 的旧 Activity 正则，
 * 用它验证会得出与交付代码不一致的结论。
 * 本脚本直接实例化**真实的技能类**（GameTicketSkill / StarAdSkill / RouletteSkill），
 * 依赖注入与 TaskRunner 一致（同一个 HumanPacer、同一套 humanTap 封装），
 * 因此验的就是应用里跑的代码。
 *
 * 不注入任何 AI 兜底：本轮要验的是规则层（控件树 + 形状 + 模板）能否独立关广告。
 *
 * 用法：
 *   node scripts/verify-ad-flow.mjs ticket [--rounds 2]   # 第四任务 游戏券
 *   node scripts/verify-ad-flow.mjs star   [--rounds 2]   # 第二任务 星星广告
 *   node scripts/verify-ad-flow.mjs roulette [--rounds 2] # 第一任务 轮盘
 *   node scripts/verify-ad-flow.mjs probe                 # 只看当前页面状态，不点任何东西
 */

import { build } from "esbuild";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(ROOT, "dist", "verify-ad-flow.cjs");

await build({
  stdin: {
    contents: `
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AdbDriver } from "./src/main/device/adb";
import { HumanPacer } from "./src/main/device/human";
import { GameTicketSkill } from "./src/main/automation/idolchamp-ticket";
import { StarAdSkill } from "./src/main/automation/idolchamp-skills";
import { RouletteSkill } from "./src/main/automation/idolchamp-roulette";
import { parseUiNodes } from "./src/main/automation/ad-handler";
import { readStarBalance, readTicketProgress, isTicketPage } from "./src/main/automation/ad-reward";
import { findAdGlyphs, hasNotificationBanner } from "./src/main/automation/ad-glyphs";
import { decodePngRgba } from "./src/main/automation/play-badge";
import { AD_ACTIVITY_PATTERN } from "./src/main/automation/ad-layers";

const mode = process.argv[2] ?? "probe";
const roundsArg = process.argv.indexOf("--rounds");
const rounds = roundsArg > 0 ? Number(process.argv[roundsArg + 1]) : 2;

const ADB = join(process.cwd(), "resources", "platform-tools", "adb.exe");
const driver = new AdbDriver(ADB, 1317);
/**
 * 轻量 logger。
 *
 * 不能用 src/main/core/logger 的 Logger：它的 broadcast() 会调
 * Electron 的 BrowserWindow.getAllWindows()，离线脚本里没有 Electron 主进程，
 * 一旦写 error 级别日志就抛
 * "Cannot read properties of undefined (reading 'getAllWindows')"，
 * 把真正的业务错误盖掉（实测星星任务失败时就是这样崩的）。
 */
const stamp = () => new Date().toTimeString().slice(0, 8);
const log = (level) => (scope, message, extra) => {
  const tail = extra && Object.keys(extra).length ? " " + JSON.stringify(extra) : "";
  console.log("[" + stamp() + "][" + level + "][" + scope + "] " + message + tail);
};
const logger = {
  write: (level, scope, message, extra) => log(level)(scope, message, extra),
  debug: () => {},
  info: log("INFO"),
  warn: log("WARN"),
  error: log("ERROR"),
};
const pacer = new HumanPacer();
let stopped = false;
process.on("SIGINT", () => { stopped = true; pacer.interrupt(); });

const shotDir = join(process.cwd(), "captures", "verify");
mkdirSync(shotDir, { recursive: true });
let shotIndex = 0;
async function shot(tag) {
  shotIndex += 1;
  try {
    const { buffer } = await driver.screenshot(serial);
    const name = String(shotIndex).padStart(2, "0") + "_" + tag + ".png";
    writeFileSync(join(shotDir, name), buffer);
    return join(shotDir, name);
  } catch (error) {
    console.log("截图失败", error.message);
    return null;
  }
}

let serial = "";

const dumpUiXml = async (timeoutMs) => {
  try { return await driver.dumpUiXml(serial, timeoutMs); } catch { return ""; }
};
/**
 * 截图并**每次都落盘**。
 *
 * 广告处理器每一层识别都要截图，把这张图存下来，
 * 排查「为什么找不到叉」时就有逐帧证据，不用靠猜。
 * 只在广告 Activity 时存，避免把首页截图堆满目录。
 */
let adShotIndex = 0;
const screenshot = async () => {
  const { buffer } = await driver.screenshot(serial);
  try {
    const desc = await driver.getForegroundWindowDescription(serial).catch(() => "");
    if (AD_ACTIVITY_PATTERN.test(desc)) {
      adShotIndex += 1;
      const name = "ad" + String(adShotIndex).padStart(3, "0") + ".png";
      writeFileSync(join(shotDir, name), buffer);
    }
  } catch {
    // 存证失败不影响任务本身
  }
  return buffer;
};
/** 与 TaskRunner.sleepInterruptible 等价：分片轮询停止标志，避免停止后还空等 */
const sleepInterruptible = async (ms) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (stopped) return false;
    await new Promise((r) => setTimeout(r, Math.min(120, deadline - Date.now())));
  }
  return !stopped;
};
const humanPause = async (ms) => {
  if (stopped) return false;
  return ms === undefined ? pacer.afterAction() : sleepInterruptible(ms);
};
const humanTap = async (x, y, purpose) => {
  if (stopped) return false;
  await driver.tap(serial, x, y, purpose);
  const ok = await pacer.afterAction();
  return ok && !stopped;
};

async function describe() {
  const desc = await driver.getForegroundWindowDescription(serial).catch(() => "");
  const pkg = await driver.getForegroundPackage(serial).catch(() => null);
  const nodes = parseUiNodes(await dumpUiXml());
  console.log("前台包:", pkg);
  console.log("前台窗口:", desc);
  console.log("是广告 Activity:", AD_ACTIVITY_PATTERN.test(desc));
  console.log("节点数:", nodes.length, "| 游戏券页:", isTicketPage(nodes));
  console.log("星星余额:", readStarBalance(nodes), "| 游戏券进度:", JSON.stringify(readTicketProgress(nodes)));
  const file = await shot("state");
  if (file) {
    const image = decodePngRgba(readFileSync(file));
    if (image) {
      console.log("形状识别:", JSON.stringify(findAdGlyphs(image)));
      console.log("顶部通知横幅:", hasNotificationBanner(image));
    }
  }
}

async function main() {
  await driver.startServer();
  const devices = await driver.listDevices();
  const online = devices.filter((d) => d.state === "device");
  if (online.length === 0) {
    console.log("没有已授权的设备。请插好手机、确认 USB 调试授权弹窗已点允许。");
    console.log("当前设备列表:", JSON.stringify(devices));
    process.exit(2);
  }
  serial = online[0].serial;
  const spec = await driver.getSpec(serial);
  console.log("设备", serial, spec.width + "x" + spec.height);

  /**
   * 给 driver.screenshot 套一层存证。
   *
   * AdHandler 内部用的是自己的 grabImage()（直接调 driver.screenshot），
   * 不走 deps.screenshot，所以只在 deps 上包装抓不到广告帧。
   * 这里代理 driver 本身，广告处理器每一层的截图都会落盘，
   * 排查「为什么找不到叉」时就有逐帧证据。
   */
  const evidenceDriver = new Proxy(driver, {
    get(target, prop) {
      if (prop === "screenshot") {
        return async (s) => {
          const result = await target.screenshot(s);
          try {
            const desc = await target.getForegroundWindowDescription(s).catch(() => "");
            if (AD_ACTIVITY_PATTERN.test(desc)) {
              adShotIndex += 1;
              writeFileSync(
                join(shotDir, "ad" + String(adShotIndex).padStart(3, "0") + ".png"),
                result.buffer,
              );
            }
          } catch {
            // 存证失败不影响任务
          }
          return result;
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const deps = {
    driver: evidenceDriver, serial, logger, dumpUiXml, screenshot,
    humanPause, humanTap,
    isStopped: () => stopped,
    onProgress: (stage, current, total, message) => {
      // RouletteSkill 传的是一个对象，其余技能传四个位置参数，两种都兼容
      if (stage && typeof stage === "object") {
        console.log("[" + stage.stage + " " + stage.current + "/" + stage.total + "] " + stage.message);
        return;
      }
      console.log("[" + stage + " " + current + "/" + total + "] " + message);
    },
  };

  if (mode === "probe") {
    await describe();
    return;
  }

  const started = Date.now();
  let result;
  if (mode === "ticket") {
    console.log("=== 第四任务：看广告获取游戏券，" + rounds + " 轮 ===");
    result = await new GameTicketSkill(deps).run(rounds);
  } else if (mode === "star") {
    console.log("=== 第二任务：星星广告，" + rounds + " 轮 ===");
    result = await new StarAdSkill(deps).run(rounds);
  } else if (mode === "roulette") {
    console.log("=== 第一任务：轮盘抽奖，" + rounds + " 轮 ===");
    result = await new RouletteSkill(deps).run(rounds);
  } else {
    console.log("未知模式", mode);
    process.exit(1);
  }

  console.log("\\n=== 结果 ===");
  console.log(JSON.stringify(result, null, 1));
  console.log("总耗时", Math.round((Date.now() - started) / 1000) + "s");
  await describe();
  console.log("截图目录", shotDir);
}

void main().catch((error) => {
  console.error("验证脚本异常:", error);
  process.exit(1);
});
`,
    resolveDir: ROOT,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile,
  external: ["electron", "better-sqlite3"],
  logLevel: "error",
});

const args = process.argv.slice(2);
const run = spawnSync(process.execPath, [outfile, ...args], { stdio: "inherit", cwd: ROOT });
process.exit(run.status ?? 0);