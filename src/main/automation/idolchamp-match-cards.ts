/**
 * 小游戏「寻找相同卡片」自动化（合并节点 idolchamp.mini-games 的主实现）。
 *
 * ══ 真机实测流程（2026-12-28，HONOR MLY-AN00 / 1236×2664）══
 *
 *   1. 任务4结束后停在 GameShopActivity；「寻找相同卡片」卡片的
 *      「前往游戏」按钮在页面下方（与「大家快坐好」的同名按钮上下并存，
 *      必须按卡片标题定位取它下方的那个）。
 *   2. 进游戏后 HUD 全部在 UI 树里：`STAGE n/7`、`目标: N分`、
 *      `158分`（当前分）、`00:25`（倒计时）、连击 `x4`。
 *   3. 开局亮牌 3~4 秒 → 全部翻面。配对成功的两张卡**从网格消失**
 *      （UI 树卡槽数 -2），这是最可靠的配对校验信号。
 *   4. 每关限时 25 秒，须 20 秒内凑完；超时弹「很遗憾，挑战失败！」
 *      → 唯一按钮「返回大厅」→ 回商店页（失败即整局终结，无重试本关）。
 *   5. 中途离开/误触返回弹「确定要退出游戏吗?」→ 点「继续」无损回局。
 *   6. 7 关全通弹「PERFECT CLEAR!」，奖励区两行 `8个CHAMSIM` + `发放完毕`
 *      （必须拼接后组合匹配）→「返回大厅」→ 可开下一轮。
 *   7. 券为 0 时点「前往游戏」弹「游戏券不足。观看广告获取游戏券吧!」
 *      → 点「确认」→ 任务结束，提示「游戏券已用尽，本次任务结束」。
 *
 * ══ 限时预算（25s/关） ══
 *   记忆期（与亮牌 4s 重叠）：dump 卡槽 + 截图识别 + 生成配对计划；
 *   点击期：每对 ≈2.2s（点A→300ms→点B→500ms→轻量 dump 核对卡槽数），
 *   最多 8 对 ≈18s；倒计时 ≤8s 进入冲刺模式（跳过逐对核对直接点完）。
 *
 * ══ 红线 ══
 *   所有点击走 humanTap + TapPurpose；绝不点投票元素。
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
import type { SkillDeps, SkillResult } from "./idolchamp-skills";
import { decodePngRgba } from "./play-badge";
import {
  describeCardCandidates,
  extractCardFeatures,
  extractCardSlots,
  pairCards,
  type CardFeature,
  type CardSlot,
} from "./card-recognizer";

/** 小游戏商店 Activity（真机实测，游戏页也在同一 Activity 内） */
const GAME_SHOP_ACTIVITY = /GameShopActivity/i;

/** 首页「小游戲」图标中心比例（与 idolchamp-ticket 实测一致） */
const GAME_ICON_X_RATIO = 0.812;
const GAME_ICON_Y_RATIO = 0.733;

/** 一轮最多 7 关 */
const STAGES_PER_ROUND = 7;

/** 每关倒计时预算（秒）。HUD 实测 25 起跳，20s 内必须点完 */
const STAGE_TIME_LIMIT_S = 25;

/** 剩余时间低于该值进入冲刺模式：跳过逐对核对，直接按剩余计划点完 */
const RUSH_THRESHOLD_S = 8;

/**
 * 默认轮数上限（2027-01-02 用户纠正：游戏券每天最多 14 张 =
 * 系统每日送 4 + 看广告得 10，一轮耗一张）。
 * 旧值 10 是从「广告得券数」想当然来的，导致整队从轮盘起跑时
 * 小游戏只烧 10 张券，商店里白剩 4 张。界面滑块控制，这里兜底。
 */
const DEFAULT_MAX_ROUNDS = 14;

/** 连续失败多少轮就收手（识别再怎么稳，连败说明环境不对，别烧券）。
 * 2026-12-29 用户要求 2→5：两轮连败概率太大（开局手顺/偶发识别抖动就误杀），放宽到五轮。 */
const MAX_CONSECUTIVE_FAILS = 5;

/** 弹窗/按钮文案（真机截图确认，简繁折叠匹配） */
const TEXT_GO = "前往游戏";
const TEXT_CARD_TITLE = "寻找相同";
const TEXT_START = ["开始游戏", "開始遊戲", "开始", "開始", "Start", "进入游戏"];
const TEXT_STAGE = /STAGE\s*(\d)\s*\/\s*7/i;
const TEXT_TIME = /^(\d{1,2}):(\d{2})$/;
const TEXT_SCORE = /(\d+)\s*分/;
const TEXT_STAGE_CLEAR = "STAGE CLEAR";
const TEXT_NEXT_STAGE = "挑战下一关";
const TEXT_GAME_OVER = "挑战失败";
const TEXT_PERFECT = "PERFECT";
const TEXT_CHAMSIM = "CHAMSIM";
const TEXT_ISSUED = "发放完毕";
const TEXT_QUIT_ASK = "退出游戏吗";
const TEXT_QUIT_CONTINUE = "继续";
const TEXT_BACK_LOBBY = "返回大厅";
const TEXT_NO_TICKET = "游戏券不足";
const TEXT_CONFIRM = "确认";
const TEXT_TICKET_LEFT = "剩余游戏券";

/* -------------------------------------------------------------------------- */
/*                              小工具                                         */
/* -------------------------------------------------------------------------- */

/** 节点文本+描述合并 */
function blobOf(node: UiNode): string {
  return `${node.text} ${node.desc}`;
}

/** 在节点列表里找包含关键词（简繁折叠）的第一个节点 */
function findText(nodes: UiNode[], keyword: string): UiNode | null {
  return nodes.find((n) => hanIncludes(blobOf(n), keyword)) ?? null;
}

/** 解析 HUD 倒计时 "00:19" → 19；解析失败返回 null */
function parseCountdown(nodes: UiNode[]): number | null {
  const label = findText(nodes, "剩余时间");
  const candidates = nodes.filter((n) => TEXT_TIME.test(n.text.trim()));
  if (candidates.length === 0) {
    return null;
  }
  // 优先取「剩余时间」同行右侧的，取不到就用第一个时间样式节点
  const hit = candidates[0];
  if (!hit) {
    return null;
  }
  let picked = hit;
  if (label) {
    const centerY = label.y + label.height / 2;
    const near = candidates.find((n) => Math.abs(n.y + n.height / 2 - centerY) < 160);
    if (near) {
      picked = near;
    }
  }
  const m = TEXT_TIME.exec(picked.text.trim());
  if (!m) {
    return null;
  }
  return Number(m[1]) * 60 + Number(m[2]);
}

/** 读取当前分数 "158分" → 158 */
function parseScore(nodes: UiNode[]): number | null {
  // 只认 HUD 大字区域（y<500）里的 N分，避免把「目标: 160分」当当前分
  for (const n of nodes) {
    if (n.y > 500) {
      continue;
    }
    const t = n.text.trim();
    if (t.includes("目标") || t.includes("目標")) {
      continue;
    }
    const m = TEXT_SCORE.exec(t);
    if (m) {
      return Number(m[1]);
    }
  }
  return null;
}

/** 读取目标分 "目标: 110分" → 110（真机实测：分数达标即过关，不必配完全部卡） */
function parseTarget(nodes: UiNode[]): number | null {
  for (const n of nodes) {
    const m = /目标[:：]\s*(\d+)|目標[:：]\s*(\d+)/.exec(n.text);
    if (m) {
      return Number(m[1] ?? m[2]);
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/*                              技能主体                                       */
/* -------------------------------------------------------------------------- */

/** 单关识别结果：卡槽 + 特征 + 配对计划 */
interface StagePlan {
  slots: CardSlot[];
  features: CardFeature[];
  /** 剩余待点的配对（成功一对弹出两个；失败的对拉黑后重排） */
  queue: Array<[number, number]>;
  /** 已拉黑的无序对（键 = "a-b"，a<b） */
  blacklisted: Set<string>;
}

export class MatchCardsSkill {
  private readonly deps: SkillDeps;

  /** 累计通关关数（跨轮） */
  private stagesCleared = 0;

  /** 累计 CHAMSIM（每全通一轮 +8） */
  private chamsimGained = 0;

  /**
   * 亮牌抢拍帧（真机实测 2026-12-29：亮牌窗口仅约 2~5s，screencap 单张 ~0.7s，
   * 必须点完「前往游戏」/「挑战下一关」立刻并发连拍，事后再截图必然全翻面）。
   */
  private revealFrames: Buffer[] = [];
  private revealCapture: Promise<void> | null = null;
  /** 置 true 后抢拍线程提前收工，把 USB 通道让给点击期 */
  private revealDone = false;

  /**
   * 真实屏幕尺寸（wm size），run() 开头探测一次。
   * ══ 为什么不能硬编码（2026-12-29 泡用户日志排查）══
   * 旧版把 1236×2664（我的测试机）写死进卡槽过滤，泡用户手机约 1264×2809、
   * 卡片节点约 460×616，恰好越过按 1236 算出的边长上限与底部过滤带，
   * 提取恒为 count:0 → 每关零操作干等倒计时 → 两轮全败。
   */
  private screenW = 1236;
  private screenH = 2664;

  /** 启动一轮亮牌抢拍（fire-and-forget，buildStagePlan 里 await）。
   * 帧数要盖住「加载 2~8s + 亮牌 2~5s」：实测亮牌在加载完成之后才开始，
   * 固定 6 帧（~4s）会整轮抓在加载纯色屏上（ink 全 1.0、phash 全同）。 */
  private startRevealCapture(count = 14): void {
    if (!this.deps.screenshot) {
      return;
    }
    this.revealFrames = [];
    const frames = this.revealFrames;
    const shoot = this.deps.screenshot;
    this.revealDone = false;
    this.revealCapture = (async () => {
      for (let i = 0; i < count; i += 1) {
        if (this.deps.isStopped() || this.revealDone) {
          return;
        }
        try {
          const png = await shoot();
          if (png && png.length > 1000 && !this.revealDone) {
            frames.push(png);
          }
        } catch {
          // 单帧失败就跳过，继续抢下一帧
        }
      }
    })();
  }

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

    logger.info("matchcards", "开始小游戏：寻找相同卡片", { maxRounds });

    // 探测真实屏幕尺寸（泡用户案例：不同机型 wm size 不同，
    // 卡槽过滤阈值必须按实际屏幕算，失败回退 1236×2664）
    const spec = await this.deps.driver.getSpec(this.deps.serial).catch(() => null);
    if (spec && spec.width > 0 && spec.height > 0) {
      this.screenW = spec.width;
      this.screenH = spec.height;
    }
    logger.info("matchcards", "屏幕尺寸", { w: this.screenW, h: this.screenH });

    this.emit("prepare", 0, maxRounds, "进入小游戏商店");

    /* ---- 1. 确保停在 GameShopActivity ---- */
    const shop = await this.ensureGameShop();
    if (shop === "aborted") {
      result.aborted = true;
      return this.finish(result);
    }
    if (!shop) {
      result.errorMessage = "没有进入小游戏页面。请让手机停在 IdolChamp 首页后再试";
      logger.error("matchcards", result.errorMessage);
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
        // 进不了游戏：不烧轮次预算，直接收尾报错
        result.errorMessage = "点击「前往游戏」后没能进入游戏界面";
        logger.error("matchcards", result.errorMessage);
        break;
      }

      const roundResult = await this.playRound(roundsPlayed, maxRounds);
      if (roundResult === "aborted") {
        result.aborted = true;
        break;
      }
      if (roundResult === "perfect") {
        consecutiveFails = 0;
        this.chamsimGained += 8;
        logger.info("matchcards", "本轮 7 关全通，+8 CHAMSIM", { round: roundsPlayed });
      } else {
        consecutiveFails += 1;
        logger.info("matchcards", "本轮失败，回商店页准备下一轮", {
          round: roundsPlayed,
          consecutiveFails,
        });
        if (consecutiveFails >= MAX_CONSECUTIVE_FAILS) {
          result.notice = `连续 ${MAX_CONSECUTIVE_FAILS} 轮挑战失败，暂停小游戏任务`;
          logger.warn("matchcards", "连续失败达上限，提前收手", { consecutiveFails });
          break;
        }
      }

      // 回商店页核对剩余券（读不到不阻断，点游戏时还有「游戏券不足」兜底）
      const left = await this.readTicketLeft();
      logger.info("matchcards", "本轮结束，商店页剩余游戏券", { left });
      if (left !== null && left <= 0) {
        outOfTickets = true;
      }
    }

    if (outOfTickets) {
      result.notice = "游戏券已用尽，本次任务结束";
      logger.info("matchcards", result.notice, { roundsPlayed });
    }

    /* ---- 3. 收尾：回 App 首页，把手机还给用户 ---- */
    await this.returnHome();

    result.completed = this.stagesCleared;
    result.gained = this.chamsimGained;
    return this.finish(result);
  }

  /* ------------------------- 商店页 → 进入游戏 ------------------------- */

  /** 确保当前停在 GameShopActivity；不在则回首页重进（两段式） */
  private async ensureGameShop(): Promise<boolean | "aborted"> {
    const { logger, humanPause, isStopped, driver, serial } = this.deps;

    const hosted = await this.ensureHostApp();
    if (hosted === "aborted" || hosted === false) {
      return hosted;
    }
    if (await this.isOnGameShop()) {
      logger.info("matchcards", "已经在小游戏商店页");
      return true;
    }

    // 残留广告清场（与游戏券任务同款）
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

    // 不在商店页：退回首页点「小游戲」图标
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
      logger.info("matchcards", "从首页点小游戲图标进入商店", { attempt });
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

  /** 点「寻找相同卡片」卡片的「前往游戏」，处理开局按钮/券不足弹窗 */
  private async enterGame(): Promise<true | false | "no-ticket" | "aborted"> {
    const { logger, humanPause, isStopped } = this.deps;

    // 刚从首页点图标进来时，Activity 已切换但 Compose 内容可能还没渲染完，
    // 重试等「寻找相同卡片」标题出现（真机实测 2026-12-29 踩过：立刻 dump 是空的）
    let nodes = await this.getNodes();
    let title = findText(nodes, TEXT_CARD_TITLE);
    for (let retry = 0; !title && retry < 4; retry += 1) {
      if (!(await humanPause(1_200))) {
        return "aborted";
      }
      nodes = await this.getNodes();
      title = findText(nodes, TEXT_CARD_TITLE);
    }
    if (!title) {
      logger.error("matchcards", "商店页里找不到「寻找相同卡片」卡片");
      return false;
    }
    // 页面上有两个同名「前往游戏」（大家快坐好在上方），取标题下方最近的一个
    const goButtons = nodes
      .filter((n) => hanIncludes(blobOf(n), TEXT_GO) && n.y > title.y)
      .sort((a, b) => a.y - b.y);
    const go = goButtons[0];
    if (!go) {
      logger.error("matchcards", "找不到「前往游戏」按钮", { titleY: title.y });
      return false;
    }
    const c = nodeCenter(go);
    logger.info("matchcards", "点击寻找相同卡片的「前往游戏」", { x: c.x, y: c.y });
    if (!(await this.deps.humanTap(c.x, c.y, "open-earn-entry"))) {
      return "aborted";
    }
    // 立刻抢拍亮牌（实测亮牌窗口 ~2~5s，慢一步就全翻面）
    this.startRevealCapture();
    if (!(await humanPause(1_500))) {
      return "aborted";
    }

    /* 弹窗判定：券不足 / 开局按钮 / 直接进游戏 */
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (isStopped()) {
        return "aborted";
      }
      const now = await this.getNodes();

      if (findText(now, TEXT_NO_TICKET)) {
        logger.warn("matchcards", "弹出「游戏券不足」");
        const confirm = findText(now, TEXT_CONFIRM);
        if (confirm) {
          await this.tapNode(confirm, "dismiss-popup", "确认券不足提示");
        }
        await humanPause(1_000);
        return "no-ticket";
      }

      if (now.some((n) => TEXT_STAGE.test(n.text))) {
        logger.info("matchcards", "进入游戏成功，HUD 已出现");
        return true;
      }

      // 中间可能有一层「开始游戏」确认页
      const startBtn = now.find((n) =>
        TEXT_START.some((kw) => hanIncludes(blobOf(n), kw)),
      );
      if (startBtn) {
        await this.tapNode(startBtn, "open-earn-entry", "开局按钮");
        this.startRevealCapture();
        if (!(await humanPause(1_500))) {
          return "aborted";
        }
        continue;
      }

      if (!(await humanPause(1_000))) {
        return "aborted";
      }
    }
    logger.error("matchcards", "点了前往游戏但 15 秒内没等到 HUD");
    return false;
  }

  /* ------------------------------ 单轮 7 关 ------------------------------ */

  /**
   * 打一局（最多 7 关）。
   * @returns "perfect"=7关全通领奖；false=本轮失败（已在商店页）；"aborted"=用户停止
   */
  private async playRound(round: number, maxRounds: number): Promise<"perfect" | false | "aborted"> {
    const { logger, humanPause, isStopped } = this.deps;

    for (let stage = 1; stage <= STAGES_PER_ROUND; stage += 1) {
      if (isStopped()) {
        return "aborted";
      }
      /**
       * 顶部计数器语义（2027-01-02 用户反馈「共 7 次」混乱）：
       * current/total 必须与轮盘/星星广告一致 = 第几轮/共几轮，
       * 关数只进文案，不占计数器。否则「运行次数 10」的任务
       * 进度条却显示「第 2 / 共 7 次」，用户以为轮数被改了。
       */
      this.emit(...stageProgress(round, maxRounds, stage));
      logger.info("matchcards", `开始第 ${stage} 关`, { round });

      const outcome = await this.playStage(stage);
      if (outcome === "aborted") {
        return "aborted";
      }
      if (outcome === "failed") {
        // 失败弹窗已点「返回大厅」，回到商店页
        return false;
      }
      if (outcome === "next") {
        this.stagesCleared += 1;
        if (!(await humanPause(1_000))) {
          return "aborted";
        }
        continue;
      }
      // outcome === "perfect"：PERFECT CLEAR 已点返回大厅
      this.stagesCleared += 1;
      return "perfect";
    }
    return "perfect";
  }

  /**
   * 打一关：记忆期识别 → 限时点击 → 等结算。
   *
   * 返回 "next"=本关通过并已点「挑战下一关」；"perfect"=第7关全通已点「返回大厅」；
   * "failed"=超时失败已点「返回大厅」；"aborted"=用户停止。
   */
  private async playStage(stage: number): Promise<"next" | "perfect" | "failed" | "aborted"> {
    const { logger, humanPause, isStopped } = this.deps;
    const startedAt = Date.now();

    /* ---- 记忆期：抓卡槽 + 双帧截图识别（与亮牌 4s 重叠） ---- */
    const plan = await this.buildStagePlan();
    if (plan === "aborted") {
      return "aborted";
    }
    if (plan === null) {
      // 识别失败：这一关放弃，等失败弹窗走「返回大厅」，不浪费倒计时乱点
      logger.warn("matchcards", "本关识别失败，等待超时走失败分支", { stage });
      return this.awaitSettlement(stage, null);
    }

    logger.info("matchcards", "配对计划生成", {
      stage,
      pairs: plan.queue.length,
      slots: plan.slots.length,
    });

    /* ---- 点击期 ----
     * 真机实测（2026-12-29）：配对成功的卡视觉消失，但 UI 树节点不删除，
     * 「卡槽数减2」校验永远读到原数量 → 好对被误判拉黑。
     * 改用 HUD 分数增长作为配对成功信号；限时预算以 HUD 实际倒计时为准
     * （倒计时从关卡加载就开始走，比 playStage 起点早 2~4s）。 */
    let remainS = STAGE_TIME_LIMIT_S;
    let prevScore: number | null = null;
    let target: number | null = null;
    {
      const hud = await this.getNodes(3_000);
      const cd = parseCountdown(hud);
      if (cd !== null) {
        remainS = cd;
      }
      prevScore = parseScore(hud);
      target = parseTarget(hud);
    }
    let hudAt = Date.now();
    logger.info("matchcards", "点击期开始", { remainS, prevScore, target });

    /* 真机实测（2026-12-29 完整一轮）：逐对 dump 核对要 ~2.5s，16 卡关
     * 8 对核对不完（每对 3.9s × 8 = 31s > 21s 预算）。识别实测 6/8/12/16
     * 卡四档全对，改为每 3 对核对一次分数；且**分数达标即过关**（不必配完），
     * 达标后直接 break 等结算。 */
    let pairIdx = 0;
    while (plan.queue.length > 0) {
      if (isStopped()) {
        return "aborted";
      }
      remainS -= Math.round((Date.now() - hudAt) / 1000);
      if (remainS <= 2) {
        logger.warn("matchcards", "本关时间耗尽，转入等待结算", { stage, remainS });
        break;
      }
      const rush = remainS <= RUSH_THRESHOLD_S;
      const nextPair = plan.queue[0];
      if (!nextPair) {
        break;
      }
      const [a, b] = nextPair;

      const slotA = plan.slots[a];
      const slotB = plan.slots[b];
      if (!slotA || !slotB) {
        plan.queue.shift();
        continue;
      }

      if (
        !(await this.tapCoord(
          Math.round((slotA.x1 + slotA.x2) / 2),
          Math.round((slotA.y1 + slotA.y2) / 2),
          "ad-interaction",
        ))
      ) {
        return "aborted";
      }
      if (!(await humanPause(260 + Math.floor(Math.random() * 160)))) {
        return "aborted";
      }
      if (
        !(await this.tapCoord(
          Math.round((slotB.x1 + slotB.x2) / 2),
          Math.round((slotB.y1 + slotB.y2) / 2),
          "ad-interaction",
        ))
      ) {
        return "aborted";
      }
      plan.queue.shift();
      pairIdx += 1;
      hudAt = Date.now();

      if (rush || pairIdx % 3 !== 0) {
        // 冲刺或未到期核对：轻停顿直接点下一对
        if (!(await humanPause(rush ? 300 : 450))) {
          return "aborted";
        }
        continue;
      }

      /* ---- 到期核对：HUD 分数应增长 ---- */
      if (!(await humanPause(600))) {
        return "aborted";
      }
      const check = await this.getNodes(2_500);
      if (check.length === 0) {
        continue; // dump 失败不作数，继续按计划走
      }
      hudAt = Date.now();
      // 结算弹窗可能已经出现
      const settled = await this.handleSettlement(stage, check);
      if (settled) {
        return settled;
      }
      const nowScore = parseScore(check);
      const cdNow = parseCountdown(check);
      if (cdNow !== null) {
        remainS = cdNow;
        hudAt = Date.now();
      }
      if (nowScore !== null) {
        if (prevScore !== null && nowScore > prevScore) {
          logger.debug("matchcards", "配对成功，分数增长", { from: prevScore, to: nowScore });
        } else if (prevScore !== null) {
          // 分数没涨 = 最近一对误配（卡已翻回背面）。拉黑重排
          logger.warn("matchcards", "配对疑似失败，拉黑重排", { a, b, nowScore });
          plan.blacklisted.add(`${Math.min(a, b)}-${Math.max(a, b)}`);
          const replanned = this.replan(plan, check);
          if (replanned === "aborted") {
            return "aborted";
          }
          if (replanned === "stuck") {
            logger.warn("matchcards", "重排后无可用配对，等待本关结算", { stage });
            break;
          }
        }
        prevScore = nowScore;
        if (target !== null && nowScore >= target) {
          logger.info("matchcards", "目标分已达标，停止点击等结算", { nowScore, target });
          break;
        }
      }
    }

    /* ---- 等结算（STAGE CLEAR / GAME OVER / PERFECT / 退出确认） ---- */
    return this.awaitSettlement(stage, plan);
  }

  /**
   * 记忆期：dump 卡槽 → 双帧截图 → 特征 → 配对计划。
   * @returns 计划；null=识别不可用；"aborted"=用户停止
   */
  private async buildStagePlan(): Promise<StagePlan | null | "aborted"> {
    const { logger, humanPause, isStopped } = this.deps;
    if (!this.deps.screenshot) {
      return null;
    }

    // 等卡槽出现（开局可能有 0.5~1s 动画）
    let slots: CardSlot[] = [];
    for (let i = 0; i < 4; i += 1) {
      if (isStopped()) {
        return "aborted";
      }
      const nodes = await this.getNodes(3_500);
      slots = extractCardSlots(nodes, this.screenW, this.screenH);
      if (slots.length >= 4 && slots.length % 2 === 0) {
        break;
      }
      if (!(await humanPause(500))) {
        return "aborted";
      }
    }
    if (slots.length < 4 || slots.length % 2 !== 0) {
      // 带上候选摘要：泡用户案例 count:0，光有数字定位不到是过滤阈值问题
      const nodes = await this.getNodes(3_000);
      logger.warn("matchcards", "卡槽提取异常", {
        count: slots.length,
        screen: `${this.screenW}x${this.screenH}`,
        nodes: nodes.length,
        candidates: describeCardCandidates(nodes),
      });
      return null;
    }

    // 优先用开局抢拍帧（亮牌窗口只有 2~5s，事后再截必然全背面）；
    // 抢拍没等齐就先分析已到的帧，再补现截兜底
    const merged = new Map<number, CardFeature>();
    const analyze = (png: Buffer): void => {
      const img = decodePngRgba(png);
      if (!img) {
        return;
      }
      const feats = extractCardFeatures(img, slots);
      // 加载期整屏是同一张底色图：6 槽 phash 全同 = 假亮面，整帧丢弃
      const distinct = new Set(feats.map((f) => f.phash));
      if (distinct.size < 2) {
        return;
      }
      for (const f of feats) {
        if (f.faceUp && !merged.has(f.index)) {
          merged.set(f.index, f);
        }
      }
    };
    // 边抢拍边分析：加载要 2~8s，采齐即让 revealDone 叫停抢拍线程，
    // 把 USB 通道让给点击期（绝不能 await 全部帧，会吃光 25s 预算）
    let analyzed = 0;
    const frameDeadline = Date.now() + 13_000;
    while (Date.now() < frameDeadline) {
      if (isStopped()) {
        return "aborted";
      }
      while (analyzed < this.revealFrames.length) {
        const png = this.revealFrames[analyzed];
        analyzed += 1;
        if (png) {
          analyze(png);
        }
      }
      if (merged.size >= slots.length) {
        break;
      }
      if (!(await humanPause(350))) {
        return "aborted";
      }
    }
    this.revealDone = true;
    const usedFrames = analyzed;
    this.revealFrames = [];
    this.revealCapture = null;

    if (merged.size < slots.length) {
      logger.warn("matchcards", "亮牌期未采齐全部卡面", {
        need: slots.length,
        got: merged.size,
      });
      // 采不齐也继续：只对有特征的卡配对，落单的留给重扫/失败分支
    }

    const features: CardFeature[] = slots.map(
      (_, i) =>
        merged.get(i) ?? {
          index: i,
          faceUp: false,
          inkRatio: 0,
          hueHist: new Array(36).fill(0),
          phash: "0000000000000000",
        },
    );
    const pairs = pairCards(features);
    if (pairs.length === 0) {
      // 诊断：采齐了却配不出对，把每张卡特征打出来定位阈值问题
      logger.warn("matchcards", "配对结果为空", {
        slots: slots.length,
        faceUp: features.filter((f) => f.faceUp).length,
        frames: usedFrames,
        inks: features.map((f) => f.inkRatio.toFixed(3)).join(","),
        phashes: features.map((f) => f.phash.slice(0, 6)).join(","),
      });
      return null;
    }
    return { slots, features, queue: pairs, blacklisted: new Set() };
  }

  /**
   * 误配后重排：按最新 UI 树刷新卡槽位置（配对消失后网格可能重排），
   * 用记忆期特征 + 黑名单生成新队列。
   */
  private replan(plan: StagePlan, latestNodes: UiNode[]): "ok" | "stuck" | "aborted" {
    const newSlots = extractCardSlots(latestNodes, this.screenW, this.screenH);
    if (newSlots.length === 0 || newSlots.length >= plan.slots.length) {
      // 树还没刷新或异常：保留原槽位，仅剔除已点过/拉黑的
      plan.queue = plan.queue.filter(([a, b]) => !plan.blacklisted.has(`${Math.min(a, b)}-${Math.max(a, b)}`));
      return plan.queue.length > 0 ? "ok" : "stuck";
    }
    // 网格收缩：按「中心点落在旧卡上」把旧特征映射到新槽位
    const kept: CardFeature[] = newSlots.map((slot, i) => {
      const cx = (slot.x1 + slot.x2) / 2;
      const cy = (slot.y1 + slot.y2) / 2;
      let best = -1;
      let bestDist = Infinity;
      plan.features.forEach((f) => {
        if (!f.faceUp) {
          return;
        }
        const old = plan.slots[f.index];
        if (!old) {
          return;
        }
        const ox = (old.x1 + old.x2) / 2;
        const oy = (old.y1 + old.y2) / 2;
        const d = Math.abs(ox - cx) + Math.abs(oy - cy);
        if (d < bestDist) {
          bestDist = d;
          best = f.index;
        }
      });
      const src = best >= 0 ? plan.features.find((f) => f.index === best) : null;
      return src
        ? { ...src, index: i }
        : { index: i, faceUp: false, inkRatio: 0, hueHist: new Array(36).fill(0), phash: "0000000000000000" };
    });
    plan.slots = newSlots;
    plan.features = kept;
    const fresh = pairCards(kept).filter(
      ([a, b]) => !plan.blacklisted.has(`${Math.min(a, b)}-${Math.max(a, b)}`),
    );
    plan.queue = fresh;
    return fresh.length > 0 ? "ok" : "stuck";
  }

  /* ------------------------------ 结算处理 ------------------------------ */

  /**
   * 等待并处理本关结算。轮询 UI 树：
   * 退出确认→继续；GAME OVER→返回大厅(本轮失败)；
   * PERFECT CLEAR→校验两行奖励文案→返回大厅(全通)；
   * STAGE CLEAR→挑战下一关。
   */
  private async awaitSettlement(
    stage: number,
    _plan: StagePlan | null,
  ): Promise<"next" | "perfect" | "failed" | "aborted"> {
    const { logger, humanPause, isStopped } = this.deps;
    const deadline = Date.now() + 40_000;
    while (Date.now() < deadline) {
      if (isStopped()) {
        return "aborted";
      }
      const nodes = await this.getNodes();
      const settled = await this.handleSettlement(stage, nodes);
      if (settled) {
        return settled;
      }
      if (!(await humanPause(1_200))) {
        return "aborted";
      }
    }
    logger.warn("matchcards", "40 秒未等到结算弹窗，按退出确认兜底", { stage });
    // 卡死兜底：按一次 back 触发「确定要退出游戏吗?」→ 点退出回商店页
    const backOk = await this.forceExitToLobby();
    return backOk ? "failed" : "aborted";
  }

  /** 检查节点里是否已有结算/异常弹窗；有则处理并返回结果，无则 null */
  private async handleSettlement(
    stage: number,
    nodes: UiNode[],
  ): Promise<"next" | "perfect" | "failed" | "aborted" | null> {
    const { logger, humanPause } = this.deps;

    // 情况③：退出确认弹窗（误触返回/切后台）→ 点「继续」无损回局
    if (findText(nodes, TEXT_QUIT_ASK)) {
      const cont = findText(nodes, TEXT_QUIT_CONTINUE);
      if (cont) {
        logger.info("matchcards", "检测到退出确认弹窗，点「继续」回局");
        if (!(await this.tapNode(cont, "dismiss-popup", "继续游戏"))) {
          return "aborted";
        }
        await humanPause(800);
      }
      return null; // 回局后由调用方继续轮询
    }

    // 情况④：第 7 关全通。奖励区分两行「8个CHAMSIM」「发放完毕」，拼接后组合匹配
    const joined = nodes.map((n) => n.text).join(" ");
    if (joined.toUpperCase().includes(TEXT_PERFECT)) {
      const hasChamsim = joined.includes(TEXT_CHAMSIM);
      const hasIssued = hanIncludes(joined, TEXT_ISSUED);
      const reached7 = /7\s*\/\s*7/.test(joined);
      if (hasChamsim && hasIssued && reached7) {
        logger.info("matchcards", "PERFECT CLEAR 确认：8个CHAMSIM 发放完毕，7/7");
      } else {
        logger.warn("matchcards", "PERFECT CLEAR 文案不完整，仍按全通处理", {
          hasChamsim,
          hasIssued,
          reached7,
        });
      }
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

    // 情况①：超时失败 → 返回大厅，本轮终结
    // 简繁折叠交给 hanIncludes：繁体界面文案是「挑戰失敗」，原文 includes 会失配
    if (hanIncludes(joined, TEXT_GAME_OVER) || joined.toUpperCase().includes("GAME OVER")) {
      logger.info("matchcards", `第 ${stage} 关挑战失败`, {});
      const back = findText(nodes, TEXT_BACK_LOBBY);
      if (back) {
        if (!(await this.tapNode(back, "dismiss-popup", "返回大厅(失败)"))) {
          return "aborted";
        }
        await humanPause(1_500);
        return "failed";
      }
      const ok = await this.forceExitToLobby();
      return ok ? "failed" : "aborted";
    }

    // 中间关通过 → 挑战下一关
    if (joined.toUpperCase().includes(TEXT_STAGE_CLEAR) || findText(nodes, TEXT_NEXT_STAGE)) {
      const next = findText(nodes, TEXT_NEXT_STAGE);
      if (next) {
        logger.info("matchcards", `第 ${stage} 关 STAGE CLEAR，挑战下一关`);
        if (!(await this.tapNode(next, "open-earn-entry", "挑战下一关"))) {
          return "aborted";
        }
        // 下一关开局同样要抢拍亮牌
        this.startRevealCapture();
        await humanPause(1_200);
        return stage >= STAGES_PER_ROUND ? "perfect" : "next";
      }
    }
    return null;
  }

  /** 卡死兜底：back 触发退出确认 → 点「退出」回商店页 */
  private async forceExitToLobby(): Promise<boolean | "aborted"> {
    const { logger, humanPause, isStopped, driver, serial } = this.deps;
    logger.warn("matchcards", "尝试强制退出游戏回商店页");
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
        // 精确等值匹配按钮「退出」，不能用子串——标题「确定要退出游戏吗」也含「退出」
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
      logger.warn("matchcards", "返回键没回到首页，走 recoverHome 兜底");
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
    this.deps.logger.warn("matchcards", "不在 IdolChamp 里，先回到应用", { pkg });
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

  /**
   * 点 UI 节点。真机实测（2026-12-29）：游戏内 Compose 按钮（退出/返回大厅等）
   * 对 swipe 式点击不响应（点了没反应导致上一局在后台跑到 GAME OVER），
   * 对 `input tap` 立即生效——与 idolchamp-ticket 签到弹层实测同款坑，
   * 因此这里直接用原生 tap，节奏用 humanPause 补。
   */
  private async tapNode(node: UiNode, purpose: "dismiss-popup" | "open-earn-entry" | "claim-reward", label: string): Promise<boolean> {
    const c = nodeCenter(node);
    this.deps.logger.info("matchcards", `点击${label}`, { x: c.x, y: c.y, text: node.text.slice(0, 24) });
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

  /** 点卡片：同样走原生 tap（游戏页全是 Compose），停顿压缩保证 20s 预算 */
  private async tapCoord(x: number, y: number, purpose: "ad-interaction"): Promise<boolean> {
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

/** 供单测：解析倒计时/分数 */
export const testParseCountdown = parseCountdown;
export const testParseScore = parseScore;

/**
 * 小游戏进度上报语义（2027-01-02 用户反馈修复）：
 * 顶部计数器「第 X / 共 Y 次」必须与轮盘/星星广告一致 = 轮数，
 * 关数只进文案。返回 [stage, current, total, message] 供 emit 展开。
 */
export function stageProgress(
  round: number,
  maxRounds: number,
  stage: number,
  suffix = "",
): ["spin", number, number, string] {
  return ["spin", round, maxRounds, `第 ${round} 轮 · 第 ${stage}/7 关${suffix}`];
}
