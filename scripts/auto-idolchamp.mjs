/**
 * IdolChamp 轮盘自动化 —— 状态机版本。
 *
 * 与之前版本的根本区别：**先识别状态，再决定动作**。
 * 之前所有失败都源于「不知道自己在哪就开始点」——
 * 例如把广告里的蓝色机器人当成首页的轮盘图标。
 *
 * 实测得到的状态清单（荣耀 MLY-AN00 / Android 17 / 1236×2664）：
 *   AD      前台是 AppLovinFullscreenActivity
 *   REWARD  奖励弹窗（id/tvReward + id/btnOk）
 *   ROULETTE 轮盘弹窗（id/wv_main_wheel + id/tvJoin）
 *   POPUP   首页启动活动弹窗（id/tv_popup_today_not_show）
 *   HOME    首页（任务图标可见，UI 树因轮播动画不可读）
 *   UNKNOWN 其它
 *
 * 用法：
 *   node scripts/auto-idolchamp.mjs                # 跑 10 次
 *   node scripts/auto-idolchamp.mjs --spins 3
 *   node scripts/auto-idolchamp.mjs --probe        # 只识别状态并打印
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync } from "node:fs";
import { decodePng } from "./lib/png.mjs";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/* -------------------------------------------------------------------------- */
/*                                    常量                                     */
/* -------------------------------------------------------------------------- */

const ADB = join(ROOT, "resources", "platform-tools", "adb.exe");
const PORT = "1317";
const PKG = "com.nwz.ichampclient";
const SHOT_DIR = join(ROOT, "captures", "auto");

/** 实测：广告 Activity 名含此标识 */
const AD_ACTIVITY_PATTERN = /AppLovin|FullscreenActivity|Interstitial|RewardedVideo/i;

/** 状态枚举 */
const State = {
  AD: "AD",
  REWARD: "REWARD",
  ROULETTE: "ROULETTE",
  POPUP: "POPUP",
  HOME: "HOME",
  UNKNOWN: "UNKNOWN",
};

/* -------------------------------------------------------------------------- */
/*                                  基础工具                                   */
/* -------------------------------------------------------------------------- */

const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

/** 高斯延迟，裁剪到 [1000, 6000] */
function humanDelay() {
  const u1 = Math.random() || Number.EPSILON;
  const u2 = Math.random();
  const g = 3000 + 1200 * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.round(Math.min(6000, Math.max(1000, g)));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  const d = new Date();
  const ts = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
  console.log(`[${ts}] ${msg}`);
}

/* -------------------------------------------------------------------------- */
/*                                   adb 层                                    */
/* -------------------------------------------------------------------------- */

let SERIAL = "";

async function adb(args, timeout = 30_000, binary = false) {
  const { stdout } = await execFileAsync(ADB, ["-P", PORT, ...args], {
    timeout,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    encoding: binary ? "buffer" : "utf8",
  });
  return stdout;
}

/** 两步法截图：实测 exec-out 在 Windows 下会被 CRLF 破坏 PNG */
async function screenshot() {
  const remote = "/sdcard/wanya_auto.png";
  const local = join(SHOT_DIR, "shot.png");
  await adb(["-s", SERIAL, "shell", "screencap", "-p", remote], 45_000);
  await adb(["-s", SERIAL, "pull", remote, local], 45_000);
  await adb(["-s", SERIAL, "shell", "rm", "-f", remote], 10_000).catch(() => {});
  const { readFileSync } = await import("node:fs");
  return readFileSync(local);
}

/** dump UI 树；首页轮播动画会导致失败，返回空串 */
async function dumpUi() {
  const remote = "/sdcard/wanya_auto.xml";
  const local = join(SHOT_DIR, "ui.xml");
  try {
    await adb(["-s", SERIAL, "shell", "uiautomator", "dump", remote], 22_000);
    await adb(["-s", SERIAL, "pull", remote, local], 20_000);
    await adb(["-s", SERIAL, "shell", "rm", "-f", remote], 10_000).catch(() => {});
    const { readFileSync } = await import("node:fs");
    return readFileSync(local, "utf8");
  } catch {
    return "";
  }
}

/** 当前焦点窗口完整描述 */
async function focusWindow() {
  try {
    const out = await adb(["-s", SERIAL, "shell", "dumpsys", "window", "displays"]);
    const m = out.match(/mCurrentFocus=(Window\{[^}]*\})/);
    return m ? m[1] : "";
  } catch {
    return "";
  }
}

async function tap(x, y, label) {
  const jx = x + randInt(-6, 6);
  const jy = y + randInt(-6, 6);
  const press = randInt(60, 140);
  log(`    👆 ${label ?? ""} (${jx},${jy})`);
  await adb(["-s", SERIAL, "shell", "input", "swipe", String(jx), String(jy), String(jx), String(jy), String(press)]);
}

/* -------------------------------------------------------------------------- */
/*                                  UI 解析                                    */
/* -------------------------------------------------------------------------- */

function parseNodes(xml) {
  const nodes = [];
  const re = /<node\b([^>]*)>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const a = m[1];
    const get = (n) => {
      const mm = a.match(new RegExp(`${n}="([^"]*)"`));
      return mm ? mm[1] : "";
    };
    const bounds = get("bounds");
    const bm = bounds.match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
    if (!bm) continue;
    nodes.push({
      text: get("text"),
      desc: get("content-desc"),
      id: get("resource-id"),
      cls: get("class"),
      clickable: get("clickable") === "true",
      x: Number(bm[1]),
      y: Number(bm[2]),
      w: Number(bm[3]) - Number(bm[1]),
      h: Number(bm[4]) - Number(bm[2]),
    });
  }
  return nodes;
}

const center = (n) => ({ x: Math.round(n.x + n.w / 2), y: Math.round(n.y + n.h / 2) });
const byId = (nodes, suffix) => nodes.find((n) => n.id.endsWith(suffix)) ?? null;

/* -------------------------------------------------------------------------- */
/*                                 状态识别                                    */
/* -------------------------------------------------------------------------- */

/**
 * 识别当前页面状态。
 *
 * 判断顺序很重要：
 * 1. 先看 Activity —— 广告优先级最高，因为在广告里 dump 到的节点全是广告内容
 * 2. 再按 id 判断 App 内的各种弹窗
 * 3. 都没有则看是否有任务图标（像素扫描）来判断是否在首页
 */
async function detectState() {
  const win = await focusWindow();

  // 广告优先级最高
  if (AD_ACTIVITY_PATTERN.test(win)) {
    return { state: State.AD, win, nodes: [] };
  }

  const xml = await dumpUi();
  const nodes = xml ? parseNodes(xml) : [];

  // 奖励弹窗：有 tvReward 或 btnOk
  if (byId(nodes, "id/tvReward") || byId(nodes, "id/btnOk")) {
    return { state: State.REWARD, win, nodes };
  }

  // 轮盘弹窗：有转盘或观看按钮
  if (byId(nodes, "id/wv_main_wheel") || byId(nodes, "id/tvJoin")) {
    return { state: State.ROULETTE, win, nodes };
  }

  // 首页启动弹窗
  if (byId(nodes, "id/tv_popup_today_not_show")) {
    return { state: State.POPUP, win, nodes };
  }

  // 首页：UI 树常不可读，用像素判断任务图标是否存在
  const shot = await screenshot();
  const blobs = scanTaskIcons(shot);
  if (blobs.length >= 2) {
    return { state: State.HOME, win, nodes, blobs };
  }

  return { state: State.UNKNOWN, win, nodes, blobs };
}

/* -------------------------------------------------------------------------- */
/*                              像素定位任务图标                                */
/* -------------------------------------------------------------------------- */

/**
 * 扫描蓝色任务图标。
 *
 * 区间取屏幕高度的 62%~75%，依据实测图标在 y≈1815~1900（68%~71%）。
 * 收窄区间是为了避开上方横幅的蓝色干扰——之前用 55%~75% 时
 * 扫描到了广告里的蓝色机器人，这是失败的根因之一。
 */
function scanTaskIcons(pngBuf) {
  const img = decodePng(pngBuf);
  if (!img) return [];

  const { width, height, data } = img;
  const yStart = Math.round(height * 0.62);
  const yEnd = Math.round(height * 0.75);
  const isBlue = (r, g, b) => b > 140 && b - r > 50 && b - g > 20;

  const colHits = new Int32Array(width);
  for (let y = yStart; y < yEnd; y += 1) {
    const off = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const i = off + x * 4;
      if (isBlue(data[i], data[i + 1], data[i + 2])) colHits[x] += 1;
    }
  }

  const blobs = [];
  let start = -1;
  const flush = (endX) => {
    if (start < 0) return;
    if (endX - start < 40) { start = -1; return; }
    let minY = Infinity, maxY = -Infinity;
    for (let y = yStart; y < yEnd; y += 1) {
      const off = y * width * 4;
      for (let x = start; x < endX; x += 1) {
        const i = off + x * 4;
        if (isBlue(data[i], data[i + 1], data[i + 2])) {
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          break;
        }
      }
    }
    blobs.push({ cx: Math.round((start + endX) / 2), cy: Math.round((minY + maxY) / 2), w: endX - start });
    start = -1;
  };

  for (let x = 0; x < width; x += 1) {
    if (colHits[x] > 3) { if (start < 0) start = x; } else flush(x);
  }
  flush(width);

  return blobs.sort((a, b) => a.cx - b.cx);
}

/* -------------------------------------------------------------------------- */
/*                                 各状态处理                                  */
/* -------------------------------------------------------------------------- */

/** 处理奖励弹窗，返回获得心数 */
async function handleReward(nodes) {
  const reward = byId(nodes, "id/tvReward");
  let hearts = 0;
  if (reward?.text) {
    const n = Number(reward.text.replace(/[^\d]/g, ""));
    if (Number.isFinite(n)) hearts = n;
  }
  const ok = byId(nodes, "id/btnOk");
  if (ok) {
    const c = center(ok);
    await sleep(humanDelay());
    await tap(c.x, c.y, "確定");
    await sleep(1200);
  }
  log(`    🎉 获得 ${hearts} 颗心`);
  return hearts;
}

/** 关闭首页启动弹窗 */
async function handlePopup(nodes) {
  const mute = byId(nodes, "id/tv_popup_today_not_show");
  if (mute) {
    const c = center(mute);
    await tap(c.x, c.y, "今天停止觀看");
    await sleep(1500);
    return;
  }
  const close = byId(nodes, "id/iv_popup_close");
  if (close) {
    const c = center(close);
    await tap(c.x, c.y, "關閉");
    await sleep(1500);
  }
}

/** 从首页点开轮盘 */
async function openRoulette(blobs) {
  if (!blobs || blobs.length < 2) {
    log("    ✗ 任务图标不足，无法定位轮盘");
    return false;
  }
  // 三个图标：左=出勤 中=輪盤 右=玩遊戲
  const roulette = blobs[Math.floor(blobs.length / 2)];
  log(`    识别到 ${blobs.length} 个任务图标，点中间那个 (${roulette.cx},${roulette.cy})`);
  await sleep(humanDelay());
  await tap(roulette.cx, roulette.cy, "轮盘");
  await sleep(2500);
  return true;
}

/**
 * 处理广告。
 *
 * 关键认知（踩坑得来，每条都有实证）：
 * - 广告是本 App 内的 Activity，所以必须用 Activity 名判断，包名永远相同
 * - 广告有普通视频型与「可试玩」型两类
 * - 可试玩型（id=playable）按返回键无效，只能靠关闭热区或强制重启
 *
 * 绝不能盲点兜底坐标：
 * 实测 (1137,299) 这个位置在部分广告里是内容区而非关闭按钮，
 * 盲点等于点击广告，会跳转到应用商店，反而让状态更混乱。
 * 因此找不到关闭热区时只等待，不乱点。
 *
 * @returns "closed" | "stuck"
 */
async function handleAd() {
  log("    ⏳ 广告中，先等 30 秒（广告刚打开时截图可能全黑）");
  await sleep(30_000);

  const deadline = Date.now() + 90_000;
  let tapped = 0;

  while (Date.now() < deadline) {
    // 每轮先确认还在不在广告里
    const win = await focusWindow();
    if (!AD_ACTIVITY_PATTERN.test(win)) {
      log(`    ✓ 广告已结束（共尝试关闭 ${tapped} 次）`);
      return "closed";
    }

    // 找关闭热区：必须满足「右上角 + 小面积 + 可点击」三个条件
    const xml = await dumpUi();
    const nodes = xml ? parseNodes(xml) : [];
    const screenW = 1236;
    const candidates = nodes
      .filter((n) => n.clickable && n.w > 0 && n.h > 0)
      // 关闭按钮通常很小，排除大面积广告内容区
      .filter((n) => n.w * n.h < 90_000)
      .filter((n) => (n.x + n.w / 2) > screenW * 0.6 && (n.y + n.h / 2) < 600)
      .sort((a, b) => a.w * a.h - b.w * b.h);

    const target = candidates[0];
    if (target) {
      const c = center(target);
      log(`    找到关闭热区 ${target.w}×${target.h} @ (${c.x},${c.y})`);
      await tap(c.x, c.y, "关闭广告");
      tapped += 1;
    } else {
      /**
       * 找不到热区时只等待，不盲点。
       * 盲点的风险远大于收益——会点进广告内容或跳转商店。
       * 普通视频广告的 X 一般在 30~60 秒后出现，等待即可。
       */
      log("    暂未找到关闭热区，等待广告继续播放…");
    }

    await sleep(3000);
  }

  log("    ⚠ 广告 120 秒仍未关闭，判定为卡死");
  return "stuck";
}

/**
 * 强制重启 App，用于清掉卡死的广告。
 * 实测这是唯一可靠的手段——可试玩广告按返回键无效。
 */
async function forceRestartApp() {
  log("    🔄 强制重启 App 以脱离卡死状态");
  await adb(["-s", SERIAL, "shell", "am", "force-stop", PKG], 20_000);
  await sleep(2000);
  await adb(["-s", SERIAL, "shell", "monkey", "-p", PKG, "-c", "android.intent.category.LAUNCHER", "1"], 20_000);
  await sleep(6000);
}

/* -------------------------------------------------------------------------- */
/*                                   主流程                                    */
/* -------------------------------------------------------------------------- */

/**
 * 等待进入指定状态集合，期间自动处理可处理的状态。
 */
async function waitForState(targets, maxWaitMs = 20_000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const info = await detectState();
    if (targets.includes(info.state)) {
      return info;
    }
    await sleep(1200);
  }
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  const probeOnly = args.includes("--probe");
  const spinsIdx = args.indexOf("--spins");
  const maxSpins = spinsIdx >= 0 ? Math.max(1, Math.min(10, Number(args[spinsIdx + 1]) || 10)) : 10;

  mkdirSync(SHOT_DIR, { recursive: true });

  if (!existsSync(ADB)) throw new Error(`未找到 adb: ${ADB}`);

  await execFileAsync(ADB, ["-P", PORT, "start-server"], { windowsHide: true }).catch(() => {});

  // 选设备
  const devOut = await adb(["devices"]);
  const line = devOut.split(/\r?\n/).slice(1).map((l) => l.trim()).find((l) => l.endsWith("\tdevice"));
  if (!line) throw new Error(`未找到已授权设备:\n${devOut}`);
  SERIAL = line.split("\t")[0];

  console.log("");
  log(`设备: ${SERIAL}`);

  // 状态探测模式
  if (probeOnly) {
    const info = await detectState();
    log(`状态: ${info.state}`);
    log(`窗口: ${info.win}`);
    if (info.blobs) log(`任务图标: ${info.blobs.map((b) => `(${b.cx},${b.cy})`).join(" ")}`);
    if (info.nodes?.length) {
      log(`节点数: ${info.nodes.length}`);
      const key = info.nodes.filter((n) => n.id).map((n) => n.id.replace(/.*:id\//, ""));
      log(`带 id 节点: ${key.join(", ")}`);
    }
    return;
  }

  let totalHearts = 0;
  let done = 0;

  for (let spin = 1; spin <= maxSpins; spin += 1) {
    log("");
    log(`═══ 第 ${spin}/${maxSpins} 次 ═══`);

    // 阶段 1：确保到轮盘页
    let info = await detectState();
    log(`  当前状态: ${info.state}`);

    // 自动修复循环：最多 5 轮
    for (let fix = 0; fix < 5; fix += 1) {
      if (info.state === State.ROULETTE) break;

      if (info.state === State.AD) {
        log("  在广告中，先处理广告");
        const r = await handleAd();
        if (r === "stuck") {
          await forceRestartApp();
        }
      } else if (info.state === State.REWARD) {
        totalHearts += await handleReward(info.nodes);
      } else if (info.state === State.POPUP) {
        log("  关闭启动弹窗");
        await handlePopup(info.nodes);
      } else if (info.state === State.HOME) {
        log("  在首页，点开轮盘");
        await openRoulette(info.blobs);
      } else {
        log("  未知状态，尝试强制重启 App");
        await forceRestartApp();
      }

      info = await detectState();
      log(`  → 状态: ${info.state}`);
    }

    if (info.state !== State.ROULETTE) {
      log("  ✗ 无法进入轮盘页，跳过本次");
      continue;
    }

    // 阶段 2：点观看广告
    const join = byId(info.nodes, "id/tvJoin");
    if (!join) {
      log("  ✗ 未找到观看广告按钮（次数可能已用完）");
      break;
    }

    const jc = center(join);
    log(`  点「${join.text || "观看广告"}」`);
    await sleep(humanDelay());
    await tap(jc.x, jc.y, "观看广告");

    // 阶段 3：等广告出现
    const adInfo = await waitForState([State.AD], 12_000);
    if (!adInfo) {
      log("  ⚠ 广告未出现，可能无广告填充");
      await sleep(2000);
      continue;
    }

    // 阶段 4：处理广告
    const adResult = await handleAd();
    if (adResult === "stuck") {
      await forceRestartApp();
      continue;
    }

    // 阶段 5：等奖励弹窗
    /**
     * 广告关闭后，转盘会播放旋转动画再弹出奖励。
     * 实测这个动画耗时数秒到十几秒不等，因此这里不能只等固定几秒，
     * 必须轮询：先等动画播完，再等奖励弹窗出现。
     */
    log("  等待转盘旋转与结算…");
    await sleep(6000);

    let reward = null;
    const rewardDeadline = Date.now() + 30_000;
    while (Date.now() < rewardDeadline) {
      const cur = await detectState();

      if (cur.state === State.REWARD) {
        reward = cur;
        break;
      }

      // 又跳回广告（部分广告关闭后还会弹第二次），重新处理
      if (cur.state === State.AD) {
        log("  出现第二个广告，继续处理");
        const r2 = await handleAd();
        if (r2 === "stuck") {
          await forceRestartApp();
          break;
        }
        continue;
      }

      // 已回到轮盘页说明这次结算没有奖励弹窗（可能奖励自动发放）
      if (cur.state === State.ROULETTE) {
        log("  已回到轮盘页，未出现奖励弹窗");
        break;
      }

      await sleep(2000);
    }

    if (reward) {
      const h = await handleReward(reward.nodes);
      totalHearts += h;
      done += 1;
    } else {
      log("  ⚠ 本轮未检测到奖励弹窗，跳过统计");
    }

    // 阶段 6：回轮盘页准备下一次
    await sleep(humanDelay());
  }

  // 收尾：关闭轮盘弹窗
  const finalInfo = await detectState();
  if (finalInfo.state === State.ROULETTE) {
    const close = byId(finalInfo.nodes, "id/ivClose");
    if (close) {
      const c = center(close);
      await sleep(humanDelay());
      await tap(c.x, c.y, "关闭轮盘");
    }
  }

  console.log("");
  console.log("╔════════════════════════════════════════╗");
  console.log(`║  完成 ${done} 次，获得 ${totalHearts} 颗心`.padEnd(41) + "║");
  console.log("╚════════════════════════════════════════╝");
  console.log("");
}

main().catch((e) => {
  console.error("");
  console.error("执行失败:", e.message);
  process.exit(1);
});
