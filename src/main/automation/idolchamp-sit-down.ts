/**
 * 小游戏「大家快坐好」自动化（合并节点 idolchamp.mini-games 的 sit-down 分支）。
 *
 * ══ 真机/录屏实测流程（2026-12-29，用户录屏 d78158981d63276f95b228e7105b7ff2.mp4 逐帧核实）══
 *
 *   1. 任务4结束后停在 GameShopActivity；「大家快坐好！」卡片的「前往游戏」
 *      按钮在页面**上方**（与「寻找相同卡片」的同名按钮上下并存，
 *      必须按卡片标题定位取它下方的那个——与 match-cards 正好相反方向）。
 *   2. 玩法=音乐椅反应点击：角色随机出现在 3×3 水面座位，
 *      **黄兔 +5 分（优先点）、粉心 +1 分**（2026-12-30 用户补充+截图标定）；
 *      角色是画布绘制，UI 树里没有 → 截图像素定位（sitdown-locator）。
 *   3. HUD（STAGE/目标分/当前分/倒计时）同样是 Compose 绘制，**不在 UI 树**
 *      （2026-12-30 真机 dump 复核，推翻旧假设）→ 过关判定不能读分数，
 *      改为「弹窗驱动」：持续点角色，直到截屏出现异常帧（弹窗巨簇）再 dump
 *      分类结算。每关玩满 30 秒才结算（用户截图：78分/目标40 仍在打）。
 *   4. 过关 → `STAGE CLEAR!` 弹窗，两按钮：
 *      **`挑战下一关`（只点这个）** / `领取CHAMSIM并退出`（绝不点，含「退出」）。
 *   5. 用户人工策略（红线）：**第 1~4 关正常打，第 5 关故意输**——
 *      人工都过不了第 5 关，机器秒过极易被识别。第 5 关只慢点 2~4 下
 *      （约 2~5 分）+ 故意空点 1~2 次，然后停手等 00:00。
 *   6. 失败弹窗 `GAME OVER` + `很遗憾，挑战失败!` + `第4关通关奖励已发放`
 *      → 唯一按钮 `返回大厅` → 回商店页。录屏 188s toast 实证
 *      「已獲得 10Time CHAMSIM。」：**每轮完成 = 过 4 关自动发 10 心**，
 *      无需点领取，gained 每轮 +10。
 *   7. 券为 0 点「前往游戏」→ `游戏券不足。观看广告获取游戏券吧!` + `确认`
 *      → notice「游戏券已用尽，本次任务结束」→ 回首页交还手机。
 *   8. 中途离开/误触返回 → `确定要退出游戏吗?` → 点 `继续` 无损回局（不计失败）。
 *   9. 防御分支：第 5 关意外也过了 → 6/7 关继续 passive；若见 PERFECT CLEAR
 *      → 点「返回大厅」，本轮同样记完成。
 *
 * ══ 拟人节拍（防机器识别，用户红线）══
 *   整拍 = 截图(~0.6s)+定位+点击 ≈ 1s/拍，与人类反应相当；
 *   一帧内多角色逐个点（rabbit 在前），间隔 120~260ms 随机 + 质心抖动；
 *   每 6~10 拍随机插入 0.8~1.8s「走神」；passive 关点够装样子就停手。
 *   跨机型：定位/抖动/座位网格全部按屏幕比例换算（screenW/H 运行时探测），
 *   不锁死任何一台设备的分辨率。
 *
 * ══ 红线 ══
 *   所有点击走 tapNative + TapPurpose（游戏内 Compose 对 swipe 式点击不响应，
 *   match-cards 2026-12-29 实测）；绝不点投票元素；绝不点含「退出」的按钮
 *   （退出确认弹窗里的「退出」仅在卡死兜底 forceExit 时点）。
 */

import type { UiNode } from "../../shared/api";
import { hanIncludes } from "../text/han";
import {
  HOST_PACKAGE,
  clearLeftoverAdIfPresent,
  nodeCenter,
  parseUiNodes,
} from "./ad-handler";
import { recoverHome } from "./home-cleaner";
import { stageProgress } from "./idolchamp-match-cards";
import type { SkillDeps, SkillResult } from "./idolchamp-skills";
import { decodePngRgba } from "./play-badge";
import { jitteredTapPoint, locateSitDownChars } from "./sitdown-locator";

/** 小游戏商店 Activity（游戏页也在同一 Activity 内，match-cards 实测） */
const GAME_SHOP_ACTIVITY = /GameShopActivity/i;

/** 首页「小游戲」图标中心比例（与 idolchamp-ticket / match-cards 实测一致） */
const GAME_ICON_X_RATIO = 0.812;
const GAME_ICON_Y_RATIO = 0.733;

/** aggressive 关数：第 1~4 关认真打，第 5 关起 passive */
const AGGRESSIVE_STAGES = 4;

/** 一局最多 7 关（防御分支用） */
const STAGES_PER_ROUND = 7;

/** 每关限时（秒）。录屏实测 30 起跳，玩满才结算；循环预算另加余量 */
const STAGE_TIME_LIMIT_S = 30;

/** 鬼影去重窗口（ms）：角色消失动画残留约 1s，窗口内同位置不重复点 */
const RECENT_TAP_TTL_MS = 950;

/** passive 关（第 5 关）：最多慢点几下、间隔多大、故意空点几次 */
const PASSIVE_MAX_TAPS = 4;
const PASSIVE_TAP_GAP_MS: [number, number] = [2500, 4000];
const PASSIVE_MISS_TAPS = 2;

/** 默认轮数上限（券日上限约 14，界面滑块控制，这里兜底） */
const DEFAULT_MAX_ROUNDS = 14;

/** 连续失败多少轮收手（与 match-cards 2026-12-29 用户口径一致） */
const MAX_CONSECUTIVE_FAILS = 5;

/** 结算弹窗读「我的得分」行右侧的 N分（读不到返回 null，仅日志校准用） */
function readSettlementScore(nodes: UiNode[]): number | null {
  const label = nodes.find((n) => hanIncludes(n.text, "我的得分") || hanIncludes(n.desc, "我的得分"));
  if (!label) {
    return null;
  }
  const cy = label.y + label.height / 2;
  for (const n of nodes) {
    if (n === label || n.x <= label.x + label.width) {
      continue;
    }
    if (Math.abs(n.y + n.height / 2 - cy) < 40) {
      const m = /(\d+)\s*分/.exec(n.text);
      if (m) {
        return Number(m[1]);
      }
    }
  }
  return null;
}

/** 结算弹窗/按钮文案（录屏截图确认，简繁折叠交给 hanIncludes） */
const TEXT_GO = "前往游戏";
const TEXT_SIT_TITLE = "大家快坐好";
const TEXT_STAGE_CLEAR = "STAGE CLEAR";
const TEXT_NEXT_STAGE = "挑战下一关";
const TEXT_GAME_OVER = "挑战失败";
const TEXT_PERFECT = "PERFECT";
const TEXT_QUIT_ASK = "退出游戏吗";
const TEXT_QUIT_CONTINUE = "继续";
const TEXT_BACK_LOBBY = "返回大厅";
const TEXT_NO_TICKET = "游戏券不足";
const TEXT_CONFIRM = "确认";
const TEXT_TICKET_LEFT = "剩余游戏券";

/* -------------------------------------------------------------------------- */
/*                        纯函数（导出供单测）                                  */
/* -------------------------------------------------------------------------- */

/** 节点文本+描述合并 */
function blobOf(node: UiNode): string {
  return `${node.text} ${node.desc}`;
}

/** 在节点列表里找包含关键词（简繁折叠）的第一个节点 */
function findText(nodes: UiNode[], keyword: string): UiNode | null {
  return nodes.find((n) => hanIncludes(blobOf(n), keyword)) ?? null;
}

/** 结算弹窗分类：优先级 券不足 > 退出确认 > GAME OVER/PERFECT > STAGE CLEAR > 无 */
export type SettlementKind =
  | "no-ticket"
  | "quit-ask"
  | "game-over"
  | "perfect"
  | "stage-clear"
  | null;

export function classifySettlement(nodes: UiNode[]): SettlementKind {
  const joined = nodes.map((n) => `${n.text} ${n.desc}`).join(" ");
  const upper = joined.toUpperCase();
  if (hanIncludes(joined, TEXT_NO_TICKET)) {
    return "no-ticket";
  }
  if (hanIncludes(joined, TEXT_QUIT_ASK)) {
    return "quit-ask";
  }
  if (upper.includes(TEXT_PERFECT)) {
    return "perfect";
  }
  if (hanIncludes(joined, TEXT_GAME_OVER) || upper.includes("GAME OVER")) {
    return "game-over";
  }
  if (upper.includes(TEXT_STAGE_CLEAR) || findText(nodes, TEXT_NEXT_STAGE)) {
    return "stage-clear";
  }
  return null;
}

/** 商店页选「大家快坐好」卡片的「前往游戏」：标题下方最近的 GO 按钮 */
export function pickSitDownGoButton(nodes: UiNode[]): UiNode | null {
  const title = nodes.find((n) => hanIncludes(blobOf(n), TEXT_SIT_TITLE));
  if (!title) {
    return null;
  }
  const candidates = nodes
    .filter((n) => hanIncludes(blobOf(n), TEXT_GO) && n.y > title.y)
    .sort((a, b) => a.y - b.y);
  return candidates[0] ?? null;
}

/* -------------------------------------------------------------------------- */
/*                              技能主体                                       */
/* -------------------------------------------------------------------------- */

/** 单关结果 */
type StageOutcome =
  | "cleared" // 本关通过（已点挑战下一关，或 passive 关意外通过）
  | "round-fail" // GAME OVER，已点返回大厅 → 本轮结束（aggressive=真失败，passive=预期完成）
  | "perfect" // PERFECT CLEAR，已点返回大厅 → 本轮完成
  | "aborted"; // 用户停止

export class SitDownSkill {
  private readonly deps: SkillDeps;

  /** 累计通关关数（跨轮，只计 aggressive 关） */
  private stagesCleared = 0;

  /** 累计 CHAMSIM（每轮完成 +10，第 4 关自动发放，录屏 toast 实证） */
  private chamsimGained = 0;

  /** 真实屏幕尺寸（run() 开头探测，别学旧版硬编码——泡用户机型踩过） */
  private screenW = 1236;
  private screenH = 2664;

  constructor(deps: SkillDeps) {
    this.deps = deps;
  }

  async run(maxRounds = DEFAULT_MAX_ROUNDS): Promise<SkillResult> {
    const { logger, isStopped } = this.deps;
    const result: SkillResult = {
      completed: 0,
      gained: 0,
      aborted: false,
      rewardUnit: "颗心",
    };

    logger.info("sitdown", "开始小游戏：大家快坐好", { maxRounds });

    if (!this.deps.screenshot) {
      result.errorMessage = "本任务需要截图定位角色，未配置截图通道";
      logger.error("sitdown", result.errorMessage);
      return result;
    }

    const spec = await this.deps.driver.getSpec(this.deps.serial).catch(() => null);
    if (spec && spec.width > 0 && spec.height > 0) {
      this.screenW = spec.width;
      this.screenH = spec.height;
    }
    logger.info("sitdown", "屏幕尺寸", { w: this.screenW, h: this.screenH });

    this.emit("prepare", 0, maxRounds, "进入小游戏商店");

    /* ---- 1. 确保停在 GameShopActivity ---- */
    const shop = await this.ensureGameShop();
    if (shop === "aborted") {
      result.aborted = true;
      return this.finish(result);
    }
    if (!shop) {
      result.errorMessage = "没有进入小游戏页面。请让手机停在 IdolChamp 首页后再试";
      logger.error("sitdown", result.errorMessage);
      return this.finish(result);
    }

    /* ---- 2. 轮循环 ---- */
    let roundsPlayed = 0;
    let consecutiveFails = 0;
    let outOfTickets = false;

    while (roundsPlayed < maxRounds && !outOfTickets) {
      if (isStopped()) {
        result.aborted = true;
        break;
      }
      roundsPlayed += 1;
      this.emit("open", roundsPlayed, maxRounds, `第 ${roundsPlayed} 轮：开始游戏`);

      const entered = await this.enterGame();
      if (entered === "aborted") {
        result.aborted = true;
        break;
      }
      if (entered === "no-ticket") {
        outOfTickets = true;
        break;
      }
      if (entered === false) {
        result.errorMessage = "点击「前往游戏」后没能进入游戏界面";
        logger.error("sitdown", result.errorMessage);
        break;
      }

      const roundResult = await this.playRound(roundsPlayed, maxRounds);
      if (roundResult === "aborted") {
        result.aborted = true;
        break;
      }
      if (roundResult === "done") {
        // 本轮完成：过 4 关后第 5 关故意输（或防御分支全通），+10 心
        consecutiveFails = 0;
        this.chamsimGained += 10;
        logger.info("sitdown", "本轮完成（第4关奖励已自动发放），+10 CHAMSIM", {
          round: roundsPlayed,
        });
      } else {
        // aggressive 关真失败（第 1~4 关没过）
        consecutiveFails += 1;
        logger.info("sitdown", "本轮前期失败，回商店页准备下一轮", {
          round: roundsPlayed,
          consecutiveFails,
        });
        if (consecutiveFails >= MAX_CONSECUTIVE_FAILS) {
          result.notice = `连续 ${MAX_CONSECUTIVE_FAILS} 轮挑战失败，暂停小游戏任务`;
          logger.warn("sitdown", "连续失败达上限，提前收手", { consecutiveFails });
          break;
        }
      }

      const left = await this.readTicketLeft();
      logger.info("sitdown", "本轮结束，商店页剩余游戏券", { left });
      if (left !== null && left <= 0) {
        outOfTickets = true;
      }
    }

    if (outOfTickets) {
      result.notice = "游戏券已用尽，本次任务结束";
      logger.info("sitdown", result.notice, { roundsPlayed });
    }

    /* ---- 3. 收尾：回 App 首页，把手机还给用户 ---- */
    await this.returnHome();

    result.completed = this.stagesCleared;
    result.gained = this.chamsimGained;
    return this.finish(result);
  }

  /* ------------------------- 商店页 → 进入游戏 ------------------------- */

  /** 确保当前停在 GameShopActivity；不在则回首页重进（两段式，同 match-cards 写法） */
  private async ensureGameShop(): Promise<boolean | "aborted"> {
    const { logger, humanPause, isStopped, driver, serial } = this.deps;

    const hosted = await this.ensureHostApp();
    if (hosted === "aborted" || hosted === false) {
      return hosted;
    }
    if (await this.isOnGameShop()) {
      logger.info("sitdown", "已经在小游戏商店页");
      return true;
    }

    const cleared = await clearLeftoverAdIfPresent({
      driver,
      serial,
      logger,
      dumpUiXml: this.deps.dumpUiXml,
      humanPause,
      isStopped,
      humanTap: this.deps.humanTap,
      ...(this.deps.aiDecide ? { aiDecide: this.deps.aiDecide } : {}),
      ...(this.deps.aiLook ? { aiLook: this.deps.aiLook } : {}),
      ...(this.deps.aiQuiz ? { aiQuiz: this.deps.aiQuiz } : {}),
      ...(this.deps.aiPlayLocate ? { aiPlayLocate: this.deps.aiPlayLocate } : {}),
      ...(this.deps.aiLocateText ? { aiLocateText: this.deps.aiLocateText } : {}),
      onStatus: (message) => this.emit("prepare", 0, 0, message),
    });
    if (cleared === "aborted") {
      return "aborted";
    }

    for (let backTry = 0; backTry < 4; backTry += 1) {
      if (isStopped()) {
        return "aborted";
      }
      if (await this.isOnGameShop()) {
        return true;
      }
      const desc = await driver.getForegroundWindowDescription(serial).catch(() => "");
      if (!desc || /MainActivity/i.test(desc)) {
        break;
      }
      await driver.back(serial).catch(() => undefined);
      if (!(await humanPause(1_200))) {
        return "aborted";
      }
    }
    if (await this.isOnGameShop()) {
      return true;
    }

    const w = this.screenW;
    const h = this.screenH;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (isStopped()) {
        return "aborted";
      }
      logger.info("sitdown", "从首页点小游戲图标进入商店", { attempt });
      const okTap = await this.deps.humanTap(
        Math.round(w * GAME_ICON_X_RATIO),
        Math.round(h * GAME_ICON_Y_RATIO),
        "open-earn-entry",
      );
      if (!okTap) {
        return "aborted";
      }
      for (let i = 0; i < 6; i += 1) {
        if (await this.isOnGameShop()) {
          return true;
        }
        if (!(await humanPause(1_000))) {
          return "aborted";
        }
      }
    }
    return false;
  }

  /** 点「大家快坐好」卡片的「前往游戏」，处理券不足弹窗 / 直接进游戏 */
  private async enterGame(): Promise<true | false | "no-ticket" | "aborted"> {
    const { logger, humanPause, isStopped } = this.deps;

    // Activity 已切但 Compose 内容可能没渲染完，重试等标题出现（match-cards 实测坑）
    let nodes = await this.getNodes();
    let go = pickSitDownGoButton(nodes);
    for (let retry = 0; !go && retry < 4; retry += 1) {
      if (!(await humanPause(1_200))) {
        return "aborted";
      }
      nodes = await this.getNodes();
      go = pickSitDownGoButton(nodes);
    }
    if (!go) {
      logger.error("sitdown", "商店页里找不到「大家快坐好」卡片或前往游戏按钮");
      return false;
    }
    const c = nodeCenter(go);
    logger.info("sitdown", "点击大家快坐好的「前往游戏」", { x: c.x, y: c.y });
    if (!(await this.tapCoord(c.x, c.y, "open-earn-entry"))) {
      return "aborted";
    }
    if (!(await humanPause(1_500))) {
      return "aborted";
    }

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (isStopped()) {
        return "aborted";
      }
      const now = await this.getNodes();

      if (classifySettlement(now) === "no-ticket") {
        logger.warn("sitdown", "弹出「游戏券不足」");
        const confirm = findText(now, TEXT_CONFIRM);
        if (confirm) {
          await this.tapNode(confirm, "dismiss-popup", "确认券不足提示");
        }
        await humanPause(1_000);
        return "no-ticket";
      }

      // HUD 不在 UI 树（2026-12-30 真机复核）→ 进局判定改为：
      // 商店页文案（卡片标题/小游戏标题）全部消失 = 游戏画面已接管。
      const stillShop = now.some(
        (n) => hanIncludes(blobOf(n), TEXT_SIT_TITLE) || hanIncludes(blobOf(n), "小游戏"),
      );
      if (!stillShop && now.length > 0) {
        logger.info("sitdown", "进入游戏成功（商店文案已消失，游戏画面接管）");
        return true;
      }

      if (!(await humanPause(1_000))) {
        return "aborted";
      }
    }
    logger.error("sitdown", "点了前往游戏但 15 秒内游戏画面没接管");
    return false;
  }

  /* ------------------------------ 单轮 ------------------------------ */

  /**
   * 打一局：第 1~4 关 aggressive，第 5 关 passive（预期 round-fail=完成）；
   * 防御分支继续 6/7 关 passive。
   * @returns "done"=本轮完成（第4关后失败或全通）；false=前期真失败；"aborted"=用户停止
   */
  private async playRound(round: number, maxRounds: number): Promise<"done" | false | "aborted"> {
    const { logger, humanPause, isStopped } = this.deps;

    for (let stage = 1; stage <= STAGES_PER_ROUND; stage += 1) {
      if (isStopped()) {
        return "aborted";
      }
      const passive = stage > AGGRESSIVE_STAGES;
      /**
       * 顶部计数器语义（2027-01-02 用户反馈）：current/total =
       * 第几轮/共几轮，与轮盘/星星广告一致；关数只进文案。
       */
      this.emit(...stageProgress(round, maxRounds, stage, passive ? "（陪跑）" : ""));
      logger.info("sitdown", `开始第 ${stage} 关`, { round, passive });

      const outcome = await this.playStage(stage, passive);
      if (outcome === "aborted") {
        return "aborted";
      }
      if (outcome === "round-fail") {
        // passive 阶段失败 = 完成；aggressive 阶段失败 = 真失败
        return stage > AGGRESSIVE_STAGES ? "done" : false;
      }
      if (outcome === "perfect") {
        return "done";
      }
      // "cleared"：已点挑战下一关，进入下一关
      if (!passive) {
        this.stagesCleared += 1;
      }
      if (!(await humanPause(1_000))) {
        return "aborted";
      }
    }
    return "done";
  }

  /**
   * 打一关（弹窗驱动，HUD 不在 UI 树，2026-12-30 真机复核）：
   * aggressive：每拍截屏→点掉当帧全部角色（rabbit+5 在前优先点），
   *   直到截屏出现异常帧（结算弹窗巨簇）→ dump 分类接管；
   *   dump 兜底为事件驱动（连续空帧/超 12s），周期性 dump 已移除——
   *   联调实测每次 dump 吃 3s，是第 1 关差 9 分的主要时间黑洞。
   * passive：慢点 PASSIVE_MAX_TAPS 下 + 空点，然后完全停手等 00:00 失败。
   */
  private async playStage(stage: number, passive: boolean): Promise<StageOutcome> {
    const { logger, humanPause, isStopped } = this.deps;
    // 每关玩满 30s 才结算；预算留 6s 余量，超时后交给 awaitSettlement 轮询
    const budgetS = STAGE_TIME_LIMIT_S + 6;
    logger.info("sitdown", "本关开始（弹窗驱动）", { stage, passive });

    let ticks = 0;
    let tapsDone = 0;
    let missTapsDone = 0;
    let idleTicks = 0;
    let scoreEst = 0; // 本地估算分（rabbit+5/heart+1），仅日志用
    let nextIdleTick = 18 + Math.floor(Math.random() * 8); // 下次「走神」拍号
    let lastDumpAt = Date.now(); // 联调教训：周期性 dump 每次吃 3s，改事件驱动
    // 联调教训（run3）：角色消失动画残留 ~1s，同帧位置会被当新角色重复点，
    // 估算分虚高（est 42 实际 <40）。近 950ms 内点过的位置不再点、不再计分。
    const recentTaps: Array<{ x: number; y: number; at: number; r: number }> = [];
    const stageStarted = Date.now();

    while (Date.now() - stageStarted < budgetS * 1000) {
      if (isStopped()) {
        return "aborted";
      }
      ticks += 1;

      /* passive 关点够就完全停手，等倒计时归零走 GAME OVER */
      if (passive && tapsDone >= PASSIVE_MAX_TAPS && missTapsDone >= PASSIVE_MISS_TAPS) {
        logger.info("sitdown", "passive 关已装样子点完，停手等失败", { stage, tapsDone });
        break;
      }

      /* ---- 截屏 + 像素定位 ---- */
      const blobs = await this.captureBlobs();
      logger.debug("sitdown", "tick", {
        stage,
        ticks,
        blobs: blobs === "aborted" ? "ABORT" : blobs === null ? "NULL" : blobs.map((b) => b.kind).join(","),
        taps: tapsDone,
        est: scoreEst,
      });
      if (blobs === "aborted") {
        return "aborted";
      }
      if (blobs === null) {
        // 异常帧（疑似弹窗巨簇）：立刻走 dump 核对，让结算分支接管
        const settled = await this.settleCheck(stage);
        if (settled) {
          return settled;
        }
        if (!(await humanPause(600))) {
          return "aborted";
        }
        continue;
      }

      /* ---- 点击当帧全部角色：列表已按分值降序（黄兔+5优先），单 shell 连发 ---- */
      if (blobs.length > 0) {
        const now = Date.now();
        for (let i = recentTaps.length - 1; i >= 0; i -= 1) {
          if (now - recentTaps[i]!.at > RECENT_TAP_TTL_MS) {
            recentTaps.splice(i, 1);
          }
        }
        const points: Array<{ x: number; y: number }> = [];
        let skippedDup = 0;
        for (const blob of blobs) {
          if (passive && tapsDone + points.length >= PASSIVE_MAX_TAPS) {
            break;
          }
          const p = jitteredTapPoint(blob);
          // 消失动画残留的"鬼影"角色：近处刚点过，不再点、不计分
          const dup = recentTaps.find(
            (t) => now - t.at <= RECENT_TAP_TTL_MS && Math.hypot(t.x - p.x, t.y - p.y) < t.r + blob.radius + 30,
          );
          if (dup) {
            skippedDup += 1;
            continue;
          }
          points.push(p);
          recentTaps.push({ x: p.x, y: p.y, at: now, r: blob.radius });
        }
        if (skippedDup > 0) {
          logger.debug("sitdown", "跳过消失动画鬼影角色", { stage, skippedDup });
        }
        if (points.length > 0) {
          try {
            await this.deps.driver.tapBatch(this.deps.serial, points, "ad-interaction");
          } catch {
            /* 批量失败退回逐击，保证不丢分 */
            for (const p of points) {
              await this.tapCoord(p.x, p.y, "ad-interaction");
            }
          }
          tapsDone += points.length;
          scoreEst += points.length * 1; // 保守估分：鬼影过滤后按最低 +1/击估，rabbit 加成为正偏差
          idleTicks = 0;
          /* passive 击后刻意放慢装犹豫；aggressive 不额外等（截图本身就是节拍间隔） */
          if (passive) {
            const gap = PASSIVE_TAP_GAP_MS[0] + Math.random() * (PASSIVE_TAP_GAP_MS[1] - PASSIVE_TAP_GAP_MS[0]);
            if (!(await humanPause(Math.round(gap)))) {
              return "aborted";
            }
          }
        }
      } else if (passive && missTapsDone < PASSIVE_MISS_TAPS) {
        // passive 故意空点：在没有角色的座位上点一下，模拟没反应过来
        const seat = this.randomSeat();
        await this.tapCoord(seat.x, seat.y, "ad-interaction");
        missTapsDone += 1;
        logger.debug("sitdown", "passive 空点一次", { stage, seat });
        if (!(await humanPause(700))) {
          return "aborted";
        }
      } else {
        idleTicks += 1;
      }

      /* ---- 拍间停顿：截图+批量点击本身 ~1s/拍；「走神」稀疏出现且短 ---- */
      let pause = 90 + Math.floor(Math.random() * 120);
      if (!passive && ticks >= nextIdleTick) {
        pause += 400 + Math.floor(Math.random() * 500);
        nextIdleTick = ticks + 14 + Math.floor(Math.random() * 8);
      }
      if (!(await humanPause(pause))) {
        return "aborted";
      }

      /* ---- dump 兜底改事件驱动：连续空帧才查；定时保险放宽到 18s（结算靠 NULL 帧捕获，
       * 12s 定时 dump 在 run3 实测白吃 4.2s 且无收益） ---- */
      const sinceDump = Date.now() - lastDumpAt;
      if (idleTicks >= 3 || sinceDump > 18_000) {
        lastDumpAt = Date.now();
        idleTicks = 0;
        const nodes = await this.getNodes(2_500);
        if (nodes.length > 0) {
          const settled = await this.handleSettlementNodes(stage, nodes);
          if (settled) {
            return settled;
          }
        }
      }
    }

    logger.info("sitdown", "本关点击结束（估算得分）", { stage, scoreEst, tapsDone });

    /* ---- 等结算（轮询直到弹窗出现或兜底） ---- */
    return this.awaitSettlement(stage);
  }

  /** 截图 + 像素定位；null=异常帧 */
  private async captureBlobs(): Promise<ReturnType<typeof locateSitDownChars> | "aborted"> {
    if (this.deps.isStopped()) {
      return "aborted";
    }
    try {
      const png = await this.deps.screenshot!();
      if (!png || png.length < 1000) {
        return [];
      }
      const img = decodePngRgba(png);
      if (!img) {
        return [];
      }
      return locateSitDownChars(img);
    } catch {
      return [];
    }
  }

  /** 3×3 水面座位网格里的随机空位（passive 空点用，按屏宽高等比换算） */
  private randomSeat(): { x: number; y: number } {
    const col = [0.24, 0.5, 0.76][Math.floor(Math.random() * 3)]!;
    const row = [0.42, 0.57, 0.72][Math.floor(Math.random() * 3)]!;
    return { x: Math.round(this.screenW * col), y: Math.round(this.screenH * row) };
  }

  /* ------------------------------ 结算处理 ------------------------------ */

  /** 只读 dump 并处理弹窗（异常帧接管用），返回非 null 表示本关已结束 */
  private async settleCheck(stage: number): Promise<StageOutcome | null> {
    const nodes = await this.getNodes(3_000);
    if (nodes.length === 0) {
      return null;
    }
    return this.handleSettlementNodes(stage, nodes);
  }

  /** 等结算：1.2s 轮询 dump，直到弹窗处理完或 45s 兜底 */
  private async awaitSettlement(stage: number): Promise<StageOutcome> {
    const { logger, humanPause, isStopped } = this.deps;
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      if (isStopped()) {
        return "aborted";
      }
      const nodes = await this.getNodes();
      const settled = await this.handleSettlementNodes(stage, nodes);
      if (settled) {
        return settled;
      }
      if (!(await humanPause(1_200))) {
        return "aborted";
      }
    }
    logger.warn("sitdown", "45 秒未等到结算弹窗，按退出确认兜底", { stage });
    const backOk = await this.forceExitToLobby();
    return backOk ? "round-fail" : "aborted";
  }

  /**
   * 检查节点里的结算/异常弹窗并处理。
   * 退出确认→点「继续」回局（返回 null 让调用方继续循环）；
   * STAGE CLEAR→点「挑战下一关」；GAME OVER→点「返回大厅」；
   * PERFECT→点「返回大厅」。
   */
  private async handleSettlementNodes(
    stage: number,
    nodes: UiNode[],
  ): Promise<StageOutcome | null> {
    const { logger, humanPause } = this.deps;
    const kind = classifySettlement(nodes);

    if (kind === "quit-ask") {
      const cont = findText(nodes, TEXT_QUIT_CONTINUE);
      if (cont) {
        logger.info("sitdown", "检测到退出确认弹窗，点「继续」回局");
        if (!(await this.tapNode(cont, "dismiss-popup", "继续游戏"))) {
          return "aborted";
        }
        await humanPause(800);
      }
      return null;
    }

    if (kind === "perfect") {
      logger.info("sitdown", `第 ${stage} 关后出现 PERFECT CLEAR`, {});
      const back = findText(nodes, TEXT_BACK_LOBBY);
      if (back) {
        if (!(await this.tapNode(back, "claim-reward", "返回大厅(领奖)"))) {
          return "aborted";
        }
        await humanPause(1_500);
        return "perfect";
      }
      return null;
    }

    if (kind === "game-over") {
      logger.info("sitdown", `第 ${stage} 关 GAME OVER，点返回大厅`, { realScore: readSettlementScore(nodes) });
      const back = findText(nodes, TEXT_BACK_LOBBY);
      if (back) {
        if (!(await this.tapNode(back, "dismiss-popup", "返回大厅(失败)"))) {
          return "aborted";
        }
        await humanPause(1_500);
        return "round-fail";
      }
      const ok = await this.forceExitToLobby();
      return ok ? "round-fail" : "aborted";
    }

    if (kind === "stage-clear") {
      const next = findText(nodes, TEXT_NEXT_STAGE);
      if (next) {
        logger.info("sitdown", `第 ${stage} 关 STAGE CLEAR，挑战下一关`, { realScore: readSettlementScore(nodes) });
        if (!(await this.tapNode(next, "open-earn-entry", "挑战下一关"))) {
          return "aborted";
        }
        await humanPause(1_200);
        return stage >= STAGES_PER_ROUND ? "perfect" : "cleared";
      }
    }

    return null;
  }

  /** 卡死兜底：back 触发退出确认 → 点「退出」回商店页 */
  private async forceExitToLobby(): Promise<boolean | "aborted"> {
    const { logger, humanPause, isStopped, driver, serial } = this.deps;
    logger.warn("sitdown", "尝试强制退出游戏回商店页");
    for (let i = 0; i < 3; i += 1) {
      if (isStopped()) {
        return "aborted";
      }
      await driver.back(serial).catch(() => undefined);
      if (!(await humanPause(1_200))) {
        return "aborted";
      }
      const nodes = await this.getNodes();
      if (findText(nodes, TEXT_QUIT_ASK)) {
        // 精确等值匹配按钮「退出」（标题「确定要退出游戏吗」也含「退出」，不能用子串）
        const exit = nodes.find((n) => n.text.trim() === "退出" || n.desc.trim() === "退出");
        if (exit) {
          if (!(await this.tapNode(exit, "dismiss-popup", "确认退出游戏"))) {
            return "aborted";
          }
        }
      }
      if (await this.isOnGameShop()) {
        return true;
      }
    }
    return await this.isOnGameShop();
  }

  /* ------------------------------ 杂项 ------------------------------ */

  /** 商店页读「今日剩余游戏券 N张」；读不到返回 null */
  private async readTicketLeft(): Promise<number | null> {
    const nodes = await this.getNodes();
    const title = nodes.find((n) => hanIncludes(blobOf(n), TEXT_TICKET_LEFT));
    if (!title) {
      return null;
    }
    const centerY = title.y + title.height / 2;
    const num = nodes.find(
      (n) =>
        /^\d+\s*[张張]?$/.test(n.text.trim()) &&
        Math.abs(n.y + n.height / 2 - centerY) < 160 &&
        n.x >= title.x,
    );
    if (!num) {
      return null;
    }
    const parsed = Number(num.text.replace(/[^\d]/g, ""));
    return Number.isFinite(parsed) ? parsed : null;
  }

  /** 收尾：从商店页回 App 首页（MainActivity），必要时 recoverHome */
  private async returnHome(): Promise<void> {
    const { logger, humanPause, isStopped, driver, serial } = this.deps;
    this.emit("done", 0, 0, "回到首页，交还手机");
    for (let i = 0; i < 4; i += 1) {
      if (isStopped()) {
        return;
      }
      const desc = await driver.getForegroundWindowDescription(serial).catch(() => "");
      if (!desc || /MainActivity/i.test(desc)) {
        return;
      }
      await driver.back(serial).catch(() => undefined);
      if (!(await humanPause(1_200))) {
        return;
      }
    }
    const desc = await driver.getForegroundWindowDescription(serial).catch(() => "");
    if (desc && !/MainActivity/i.test(desc)) {
      logger.warn("sitdown", "返回键没回到首页，走 recoverHome 兜底");
      await recoverHome(
        {
          foregroundPackage: () => driver.getForegroundPackage(serial).catch(() => null),
          foregroundWindow: () => driver.getForegroundWindowDescription(serial),
          bringToFront: () => driver.bringAppToFront(serial, HOST_PACKAGE),
          forceStopForeign: (foreign) => driver.forceStopApp(serial, foreign),
          restartApp: async () => {
            await driver.forceStopApp(serial, HOST_PACKAGE);
            await new Promise((r) => setTimeout(r, 1_200));
            await driver.launchApp(serial, HOST_PACKAGE);
          },
          screenshot: this.deps.screenshot ?? (() => Promise.resolve(Buffer.alloc(0))),
          humanTap: this.deps.humanTap,
          humanPause: this.deps.humanPause,
          isStopped: this.deps.isStopped,
          logger,
          ...(this.deps.dumpUiXml ? { dumpUiXml: this.deps.dumpUiXml } : {}),
        },
        {},
      ).catch(() => undefined);
    }
  }

  private async isOnGameShop(): Promise<boolean> {
    try {
      const desc = await this.deps.driver.getForegroundWindowDescription(this.deps.serial);
      return GAME_SHOP_ACTIVITY.test(desc);
    } catch {
      return false;
    }
  }

  /** 点偏跳到浏览器时把 IdolChamp 抬回前台 */
  private async ensureHostApp(): Promise<boolean | "aborted"> {
    const pkg = await this.deps.driver.getForegroundPackage(this.deps.serial).catch(() => null);
    if (!pkg || pkg === HOST_PACKAGE) {
      return true;
    }
    this.deps.logger.warn("sitdown", "不在 IdolChamp 里，先回到应用", { pkg });
    try {
      await this.deps.driver.bringAppToFront(this.deps.serial, HOST_PACKAGE);
    } catch {
      return false;
    }
    if (!(await this.deps.humanPause(1_500))) {
      return "aborted";
    }
    return true;
  }

  private async getNodes(timeoutMs = 5_000): Promise<UiNode[]> {
    try {
      const xml = await this.deps.dumpUiXml(timeoutMs);
      return xml ? parseUiNodes(xml) : [];
    } catch {
      return [];
    }
  }

  /** 点 UI 节点：原生 tap（游戏内 Compose 对 swipe 式点击不响应，match-cards 实测） */
  private async tapNode(
    node: UiNode,
    purpose: "dismiss-popup" | "open-earn-entry" | "claim-reward",
    label: string,
  ): Promise<boolean> {
    const c = nodeCenter(node);
    this.deps.logger.info("sitdown", `点击${label}`, { x: c.x, y: c.y, text: node.text.slice(0, 24) });
    if (this.deps.isStopped()) {
      return false;
    }
    try {
      await this.deps.driver.tapNative(this.deps.serial, c.x, c.y, purpose);
    } catch {
      return false;
    }
    return this.deps.humanPause(300 + Math.floor(Math.random() * 300));
  }

  /** 点坐标：同样原生 tap + 投票红线用途白名单 */
  private async tapCoord(
    x: number,
    y: number,
    purpose: "ad-interaction" | "open-earn-entry",
  ): Promise<boolean> {
    if (this.deps.isStopped()) {
      return false;
    }
    try {
      await this.deps.driver.tapNative(this.deps.serial, x, y, purpose);
    } catch {
      return false;
    }
    return true;
  }

  private emit(stage: string, current: number, total: number, message: string): void {
    this.deps.onProgress?.(stage, current, total, message);
  }

  private finish(result: SkillResult): SkillResult {
    return result;
  }
}
