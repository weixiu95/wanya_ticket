/**
 * IdolChamp 轮盘技能。
 *
 * 「看广告转轮盘攒心」的完整实现。
 *
 * 本模块的所有选择器与坐标都来自真机实测（荣耀 MLY-AN00 / Android 17 / 1236×2664），
 * 不是推测值：
 *
 *   首页任务图标（无 id，靠像素定位）
 *     出勤 (223,1892) / 輪盤 (621,1889) / 玩遊戲 (1007,1893)
 *   启动活动弹窗
 *     id/tv_popup_today_not_show  「今天停止觀看」
 *     id/iv_popup_close           「關閉」
 *   轮盘弹窗
 *     id/tvJoin       「觀看廣告並玩輪盤」
 *     id/ivClose      关闭 X
 *     id/wv_main_wheel 转盘本体（WebView，内部不可读）
 *   奖励弹窗
 *     id/tvReward     奖励数量，例如 "8"
 *     id/btnOk        「確定」
 *
 * 安全约束：本技能只做「攒心」，绝不执行任何投票动作。
 * 每次点击都通过 TapPurpose 白名单校验（见 safety/vote-guard.ts）。
 */

import type { UiNode } from "../../shared/api";
import type { AdbDriver } from "../device/adb";
import type { Logger } from "../core/logger";
import { AdHandler, type AdOutcome } from "./ad-handler";
import { parseUiNodes, nodeCenter, adStillOpen } from "./ad-handler";
import { dismissAdCooldown, dismissNoMoreAds, NO_MORE_ADS_NOTICE } from "./ad-cooldown";
import {
  isAdActivityDescription,
  NO_ADS_ERROR_MESSAGE,
  waitForAdStart,
  type AdEntryScreen,
} from "./ad-entry";
import { cleanHome, pickRouletteBlob, recoverHome, scanTaskIcons } from "./home-cleaner";
import { AD_ACTIVITY_PATTERN } from "./ad-layers";
import { adFlowFinished } from "./ad-reward";
import { VoteGuard, type TapPurpose } from "../safety/vote-guard";

/* -------------------------------------------------------------------------- */
/*                                  常量定义                                   */
/* -------------------------------------------------------------------------- */

/** IdolChamp 包名（实测确认） */
export const IDOLCHAMP_PACKAGE = "com.nwz.ichampclient";

/** 界面状态 */
export type AppScreen = "home" | "roulette" | "reward" | "popup" | "ad" | "unknown";

/** 关键元素的 resource-id 后缀 */
const IDS = {
  /** 首页启动弹窗：今天不再显示 */
  popupMuteToday: "id/tv_popup_today_not_show",
  /** 首页启动弹窗：关闭 */
  popupClose: "id/iv_popup_close",
  /** 轮盘：观看广告按钮 */
  rouletteJoin: "id/tvJoin",
  /** 轮盘：关闭 X */
  rouletteClose: "id/ivClose",
  /** 轮盘：转盘本体 */
  rouletteWheel: "id/wv_main_wheel",
  /** 奖励：数量文本 */
  rewardAmount: "id/tvReward",
  /** 奖励：确定按钮 */
  rewardConfirm: "id/btnOk",
} as const;


/** 单次任务的最大轮盘次数（App 内每日上限） */
const MAX_SPINS_PER_RUN = 10;

/** 连续失败多少次后放弃本次任务 */
const MAX_CONSECUTIVE_FAILURES = 3;

/* -------------------------------------------------------------------------- */
/*                                  依赖定义                                   */
/* -------------------------------------------------------------------------- */

/** 技能运行依赖 */
export interface RouletteSkillDeps {
  /** adb 驱动 */
  driver: AdbDriver;
  /** 设备序列号 */
  serial: string;
  /** 日志器 */
  logger: Logger;
  /** 抓取截图 PNG Buffer */
  screenshot: () => Promise<Buffer>;
  /** 抓取 UI 树 XML，失败返回空串 */
  dumpUiXml: () => Promise<string>;
  /** 拟人化等待，返回 false 表示被中止 */
  humanPause: (ms?: number) => Promise<boolean>;
  /**
   * 拟人化点击：点击前延迟 → 点击 → 点击后延迟。
   *
   * 封装成原子方法的理由（这是修掉的一个真实缺陷）：
   * 改造前 7 个点击点里 3 个完全没有延迟、4 个只有「点击后」延迟，
   * beforeAction() 从未被调用，导致用户要求的
   * 「点击前 1–6 秒随机延迟」与「每 8–15 次走神停顿」都不存在。
   * 封装后任何新增点击都自动带上完整序列，不会再漏。
   *
   * @returns false 表示被用户中止，调用方应停止任务
   */
  humanTap: (x: number, y: number, purpose: TapPurpose) => Promise<boolean>;
  /** 是否已被要求停止 */
  isStopped: () => boolean;
  /**
   * AI 决策兜底（可选）。
   *
   * 由任务执行器注入，内部封装了「读配置 → 调模型 → 护栏校验」全套逻辑。
   * 未配置大模型时不传，广告处理器会走纯规则路径。
   */
  aiDecide?: (
    intent: "close-ad" | "claim-reward" | "dismiss-popup",
    nodes: UiNode[],
  ) => Promise<{ x: number; y: number } | null>;
  /** 看广告顶部和底部的裁剪图 */
  aiLook?: (
    topPng: Buffer,
    bottomPng: Buffer,
  ) => Promise<{
    region: "top" | "bottom";
    kind: "close" | "play" | "countdown";
    x: number;
    y: number;
    reason: string;
  } | null>;
  /** 判断广告入口画面（正在寻找广告 / 广告不足 / 其它），配置了视觉模型时才注入 */
  aiAdEntry?: (png: Buffer) => Promise<AdEntryScreen | null>;
  /** 进度回调 */
  onProgress?: (event: RouletteProgress) => void;
}

/** 进度事件 */
export interface RouletteProgress {
  /** 阶段 */
  stage: "prepare" | "open" | "spin" | "ad" | "reward" | "done";
  /** 当前第几次 */
  current: number;
  /** 总次数 */
  total: number;
  /** 人类可读说明 */
  message: string;
}

/** 运行结果 */
export interface RouletteResult {
  /** 完成次数 */
  completed: number;
  /** 累计获得心数 */
  heartsGained: number;
  /** 是否被中止 */
  aborted: boolean;
  /** 失败原因（若有） */
  errorMessage?: string;
  /** 广告已经看完，任务提前结束，不算失败 */
  notice?: string;
}

/* -------------------------------------------------------------------------- */
/*                              像素定位工具                                   */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/*                                 技能实现                                    */
/* -------------------------------------------------------------------------- */

/**
 * 轮盘技能。
 *
 * 流程：
 * 1. 清掉启动活动弹窗
 * 2. 像素定位并点开轮盘
 * 3. 循环 N 次：点观看广告 → 处理广告 → 等奖励 → 读数值
 * 4. 关闭轮盘，归还界面
 *
 * 设计要点：
 * - 任何一步失败都不中断整个任务，只累加失败计数
 * - 连续失败达到阈值才放弃，避免偶发问题导致任务全废
 * - 广告处理委托给 AdHandler，本模块不关心广告类型细节
 */
export class RouletteSkill {
  private readonly deps: RouletteSkillDeps;

  /** 连续跳过的异常广告。满 3 支就停，避免一直重启 */
  private skippedAds = 0;

  /** 本次结果 */
  private result: RouletteResult = {
    completed: 0,
    heartsGained: 0,
    aborted: false,
  };

  constructor(deps: RouletteSkillDeps) {
    this.deps = deps;
  }

  /** 执行技能 */
  async run(maxSpins = MAX_SPINS_PER_RUN): Promise<RouletteResult> {
    const { logger, humanPause, isStopped } = this.deps;

    logger.info("roulette", "开始轮盘任务", { maxSpins });

    // ---- 阶段 1：准备 ----
    this.emit("prepare", 0, maxSpins, "清理首页弹窗");
    // 停在别的内页（商店 / 小游戏页）时先退回首页，否则像素定位找不到轮盘图标
    await this.backToHomeIfNeeded();
    await this.dismissStartupPopup();

    if (isStopped()) {
      this.result.aborted = true;
      return this.result;
    }

    // ---- 阶段 2：打开轮盘 ----
    this.emit("open", 0, maxSpins, "打开轮盘页面");
    const opened = await this.openRoulette();
    if (!opened) {
      this.result.errorMessage = "无法打开轮盘页面，请确认手机停在 IdolChamp 首页";
      logger.error("roulette", this.result.errorMessage);
      return this.result;
    }

    // ---- 阶段 3：循环抽奖 ----
    let consecutiveFailures = 0;

    for (let spin = 1; spin <= maxSpins; spin += 1) {
      if (isStopped()) {
        this.result.aborted = true;
        break;
      }

      this.emit("spin", spin, maxSpins, `第 ${spin} 次轮盘`);

      const ok = await this.doOneSpin(spin, maxSpins);

      if (this.result.notice) {
        logger.info("roulette", this.result.notice, { spin, completed: this.result.completed });
        break;
      }

      if (ok === "skip") {
        continue;
      }

      if (ok) {
        consecutiveFailures = 0;
        this.result.errorMessage = undefined;
      } else {
        consecutiveFailures += 1;
        logger.warn("roulette", "本次轮盘未完成", { spin, consecutiveFailures });

        // 单轮已经给出明确失败原因（冷却连拦、重启后首页没恢复等）就直接停，
        // 不再继续尝试下一轮，避免错误原因被后面的“已无广告”说明盖掉
        if (this.result.errorMessage) {
          logger.error("roulette", this.result.errorMessage);
          break;
        }

        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          this.result.errorMessage = `连续 ${consecutiveFailures} 次失败，已停止`;
          logger.error("roulette", this.result.errorMessage);
          break;
        }
      }

      // 两次之间随机停顿，避免机械节奏
      if (spin < maxSpins && !(await humanPause())) {
        this.result.aborted = true;
        break;
      }
    }

    // ---- 阶段 4：收尾 ----
    // 明确失败时不要切到「收尾归还界面」节点，否则红叉会标到收尾上，
    // 用户看不出实际是哪一步停下的
    if (!this.result.errorMessage) {
      this.emit("done", this.result.completed, maxSpins, "关闭轮盘");
    }
    await this.closeRoulette();

    logger.info("roulette", "轮盘任务结束", {
      completed: this.result.completed,
      heartsGained: this.result.heartsGained,
      aborted: this.result.aborted,
    });

    return this.result;
  }

  /** 推送进度 */
  private emit(
    stage: RouletteProgress["stage"],
    current: number,
    total: number,
    message: string,
  ): void {
    this.deps.onProgress?.({ stage, current, total, message });
  }

  /**
   * 抓取并解析 UI 树。
   *
   * 必须吞掉异常并返回空数组，而不是让它冒泡：
   * IdolChamp 首页有轮播动画，`uiautomator dump` 会稳定报
   * "could not get idle state"，dumpUiXml 因此抛 AdbError。
   * 之前没有捕获，导致整个任务被这一个异常杀死——
   * 日志里「任务执行异常 AdbError: uiautomator dump 返回内容异常」
   * 就是这么来的。
   *
   * 返回空数组后，调用方可以走降级路径（像素定位），
   * 而不是让用户看到「任务失败」。
   */
  private async getNodes(): Promise<UiNode[]> {
    try {
      const xml = await this.deps.dumpUiXml();
      return xml ? parseUiNodes(xml) : [];
    } catch (error) {
      this.deps.logger.warn("roulette", "UI 树抓取失败，走降级路径", {
        reason: error instanceof Error ? error.message.slice(0, 80) : String(error),
      });
      return [];
    }
  }

  /** 按 id 后缀查找节点 */
  private static findById(nodes: UiNode[], suffix: string): UiNode | null {
    return nodes.find((n) => n.resourceId.endsWith(suffix)) ?? null;
  }

  /* ---------------------------------------------------------------------- */
  /*                              准备阶段                                   */
  /* ---------------------------------------------------------------------- */

  /**
   * 清理首页弹层：顶部蒙层点击 + 今日任务三个图标可见才算干净。
   * 不再走 uiautomator dump（首页轮播动画会失败并卡十几秒），全部用截图判断。
   */
  /**
   * 停在别的内页时按返回键退回首页。
   *
   * 轮盘图标靠**首页截图的像素位置**定位。若上一支任务结束后手机停在
   * 星星商店或小游戏页，这里就找不到轮盘图标，直接报
   * 「无法打开轮盘页面，请确认手机停在 IdolChamp 首页」。
   * 三类任务串跑时必须能自己回到首页，不能要求用户手动摆好页面。
   */
  private async backToHomeIfNeeded(): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.deps.isStopped()) {
        return;
      }
      const desc = await this.deps.driver
        .getForegroundWindowDescription(this.deps.serial)
        .catch(() => "");
      // 首页是 MainActivity；读不到窗口时不做动作，交给后续像素定位
      if (!desc || /MainActivity/i.test(desc)) {
        return;
      }
      this.deps.logger.info("roulette", "当前不在首页，按返回键退出内页", {
        attempt: attempt + 1,
        window: desc.slice(-60),
      });
      try {
        await this.deps.driver.back(this.deps.serial);
      } catch (error) {
        this.deps.logger.warn("roulette", "返回键失败", {
          reason: error instanceof Error ? error.message.slice(0, 60) : "",
        });
        return;
      }
      if (!(await this.deps.humanPause(1_200))) {
        return;
      }
    }
  }

  private async dismissStartupPopup(): Promise<void> {
    const cleaned = await cleanHome({
      screenshot: this.deps.screenshot,
      humanTap: this.deps.humanTap,
      humanPause: this.deps.humanPause,
      isStopped: this.deps.isStopped,
      logger: this.deps.logger,
      dumpUiXml: this.deps.dumpUiXml,
    });
    if (cleaned.aborted) {
      return;
    }
    if (!cleaned.clean) {
      this.deps.logger.warn("roulette", "首页弹层未完全清理，继续尝试打开轮盘", {
        taps: cleaned.taps,
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /*                              打开轮盘                                   */
  /* ---------------------------------------------------------------------- */

  /**
   * 打开轮盘弹窗。
   *
   * 进入这里之前已经清过首页弹窗（确认过「今日任務」三个图标可见），
   * 首页 UI 树抓取会因轮播动画快速失败，所以不再先 dump 一次，
   * 直接截图按像素定位轮盘图标。
   */
  private async openRoulette(): Promise<boolean> {
    // 截图定位轮盘图标
    this.deps.logger.info("roulette", "截图定位轮盘图标");
    const shot = await this.deps.screenshot();
    const scan = scanTaskIcons(shot);
    // 传入真实屏幕宽度，让「是否居中」的判断适配不同分辨率
    const target = pickRouletteBlob(scan.blobs, scan.width || 1236);

    if (!target) {
      this.deps.logger.error("roulette", "未能定位轮盘图标", {
        blobCount: scan.blobs.length,
        blobs: scan.blobs.map((b) => `${b.cx},${b.cy}`),
        screenWidth: scan.width,
      });
      return false;
    }

    this.deps.logger.info("roulette", "定位到轮盘图标", {
      x: target.cx,
      y: target.cy,
      blobCount: scan.blobs.length,
    });

    await this.deps.humanTap(target.cx, target.cy, "open-earn-entry");

    // 等待轮盘弹窗出现（最多约 10 秒）
    for (let i = 0; i < 5; i += 1) {
      await this.deps.humanPause(1_200);
      const nodes = await this.getNodes();
      if (RouletteSkill.findById(nodes, IDS.rouletteWheel)) {
        this.deps.logger.info("roulette", "轮盘页面已打开");
        return true;
      }
    }

    this.deps.logger.error("roulette", "点击轮盘图标后未出现轮盘页面");
    return false;
  }

  /* ---------------------------------------------------------------------- */
  /*                              单次抽奖                                   */
  /* ---------------------------------------------------------------------- */

  /**
   * 执行一次完整的「看广告 + 转轮盘」。
   *
   * @returns true 表示完成（无论是否读到奖励数值）
   */
  private async doOneSpin(
    spin: number,
    total: number,
    resumed = false,
    cooldownTries = 0,
  ): Promise<boolean | "skip"> {
    const { logger, humanPause } = this.deps;

    // 1. 找「觀看廣告並玩輪盤」按钮
    const nodes = await this.getNodes();
    const joinBtn = RouletteSkill.findById(nodes, IDS.rouletteJoin);

    if (!joinBtn) {
      const limited = await this.clearNoMoreAds(nodes, spin, total);
      if (limited === "aborted") {
        return false;
      }
      if (limited === "exhausted") {
        this.result.notice = NO_MORE_ADS_NOTICE;
        return false;
      }
      const blocked = await this.clearCooldown(nodes, spin, total);
      if (blocked === "aborted") {
        return false;
      }
      if (blocked === "waited") {
        if (cooldownTries >= 3) {
          this.result.errorMessage = "连续观看一直被拦住，轮盘先停";
          return false;
        }
        return this.doOneSpin(spin, total, resumed, cooldownTries + 1);
      }
      if (adStillOpen(nodes)) {
        // 上一支广告还没关。再关一次，不要把「还开着」连算三次失败
        if (!resumed) {
          logger.warn("roulette", "广告还开着，继续关这一支");
          const outcome = await this.runAd(spin, total);
          if (outcome === "closed") {
            return this.doOneSpin(spin, total, true);
          }
        }
        logger.warn("roulette", "观看广告按钮不在，但广告关闭页还开着");
        this.result.errorMessage = "广告关闭页还在，没有回到轮盘";
        return false;
      }
      logger.info("roulette", "未找到观看广告按钮，广告已经看完");
      this.result.notice = "已无广告可看，该任务提前完成";
      return false;
    }

    // 1.5 按钮还在，但可能正处在连续观看冷却（按钮下面显示「重試：N秒」）。
    // 先等倒计时走完再点：点了也不会进广告，不能把它当成已经进入广告。
    const preBlocked = await this.clearCooldown(nodes, spin, total);
    if (preBlocked === "aborted") {
      return false;
    }
    if (preBlocked === "waited") {
      if (cooldownTries >= 3) {
        this.result.errorMessage = "连续观看一直被拦住，轮盘先停";
        return false;
      }
      return this.doOneSpin(spin, total, resumed, cooldownTries + 1);
    }

    const jc = nodeCenter(joinBtn);
    logger.info("roulette", "点击观看广告按钮", { spin, x: jc.x, y: jc.y });

    await this.deps.humanTap(jc.x, jc.y, "watch-ad");

    // 2. 先看是否已经进入广告页。已经进了就不用再查冷却/额度弹窗，直接处理广告
    await humanPause(1_500);
    let enteredAd = false;
    try {
      const desc = await this.deps.driver.getForegroundWindowDescription(this.deps.serial);
      enteredAd = isAdActivityDescription(desc);
    } catch {
      enteredAd = false;
    }

    if (!enteredAd) {
      // 还没进广告：先看弹窗。额度用完就结束本阶段；要再等几秒就等完重试。
      const afterTap = await this.getNodes();
      const limited = await this.clearNoMoreAds(afterTap, spin, total);
      if (limited === "aborted") {
        return false;
      }
      if (limited === "exhausted") {
        this.result.notice = NO_MORE_ADS_NOTICE;
        return false;
      }
      const blocked = await this.clearCooldown(afterTap, spin, total);
      if (blocked === "aborted") {
        return false;
      }
      if (blocked === "waited") {
        if (cooldownTries >= 3) {
          this.result.errorMessage = "连续观看一直被拦住，轮盘先停";
          return false;
        }
        return this.doOneSpin(spin, total, resumed, cooldownTries + 1);
      }

      await humanPause(1_500);

      // 3. 点击后要确认广告真的进来了，再进入「处理广告」阶段。
      //    受网络影响可能只弹出「正在尋找最佳廣告，請再等一下!」甚至
      //    「抱歉。廣告不足。」——这两种都还没进入广告，绝不能当成已经在看广告。
      const entry = await this.waitForAdEntry(spin, total);
      if (entry === "aborted") {
        return false;
      }
      if (entry === "no-ad") {
        this.result.errorMessage = NO_ADS_ERROR_MESSAGE;
        this.emit("spin", spin, total, NO_ADS_ERROR_MESSAGE);
        return false;
      }
    }

    // 4. 交给广告处理器（内部处理视频/答题/小游戏/下载四种类型）
    const adOutcome = await this.runAd(spin, total);

    if (adOutcome === "aborted") {
      return false;
    }
    if (adOutcome === "exhausted") {
      this.result.notice = NO_MORE_ADS_NOTICE;
      return false;
    }
    if (adOutcome === "cooldown") {
      if (cooldownTries >= 3) {
        this.result.errorMessage = "连续观看一直被拦住，轮盘先停";
        return false;
      }
      return this.doOneSpin(spin, total, resumed, cooldownTries + 1);
    }

    /**
     * 广告卡死（未知广告找不到关闭控件 / 75 秒超时）。
     *
     * 广告处理器已经按用户规则 2、4 重启了应用，并把原因写上了进度条。
     * 这里只需等首页恢复、重新进轮盘，绝不能把这条广告当成看完去等结算。
     */
    if (adOutcome === "skipped") {
      this.skippedAds += 1;
      logger.warn("roulette", "这支广告卡死，处理器已重启应用，重新打开轮盘", {
        spin,
        skipped: this.skippedAds,
      });
      if (this.skippedAds >= 3) {
        this.result.errorMessage = "连续 3 支广告未能关闭，已停止";
        return false;
      }
      // 广告处理器重启了应用：等首页渲染完成、清掉启动弹层后再重新进轮盘，
      // 不能重启后立刻定位图标（那时还在启动页/弹层，必然找不到）。
      const recovered = await this.recoverAfterRestart(spin, total);
      if (recovered === "aborted") {
        return false;
      }
      if (recovered === "timeout") {
        this.result.errorMessage = "重启应用后首页没有恢复，请检查手机后重试";
        return false;
      }
      const opened = await this.openRoulette();
      return opened ? "skip" : false;
    }

    // 4. 等转盘动画与奖励弹窗
    this.emit("reward", spin, total, "等待转盘结算");
    await humanPause(6_000);

    const reward = await this.waitForReward();
    if (reward > 0) {
      this.result.heartsGained += reward;
      logger.info("roulette", "获得奖励", { spin, hearts: reward, total: this.result.heartsGained });
    } else {
      logger.info("roulette", "本轮未读到奖励数值（可能奖励自动发放）", { spin });
    }

    this.result.completed += 1;
    return true;
  }

  /**
   * 把当前这一支广告交给广告处理器。
   *
   * 轮盘自己不关广告。广告还停在画面上时，也走这里再关一次。
   */
  /**
   * 「今天没有更多广告」弹窗。点确认后结束轮盘这一阶段，后面的任务继续。
   */
  private async clearNoMoreAds(
    nodes: UiNode[],
    spin: number,
    total: number,
  ): Promise<"none" | "exhausted" | "aborted"> {
    return dismissNoMoreAds(nodes, {
      humanTap: this.deps.humanTap,
      humanPause: this.deps.humanPause,
      isStopped: this.deps.isStopped,
      logger: this.deps.logger,
      onStatus: (message) => this.emit("ad", spin, total, message),
    });
  }

  /**
   * 连续观看冷却（弹窗「請在N秒後再試一次」或页面内「重試：N秒」）。
   * 等提示上的秒数，不把这一下当成进了广告；进度仍停在「点击观看广告」节点，
   * 提示文案写清冷却剩余秒数，避免误判已经在「等待并关闭广告」。
   */
  private async clearCooldown(
    nodes: UiNode[],
    spin: number,
    total: number,
  ): Promise<"none" | "waited" | "aborted"> {
    return dismissAdCooldown(nodes, {
      humanTap: this.deps.humanTap,
      humanPause: this.deps.humanPause,
      isStopped: this.deps.isStopped,
      logger: this.deps.logger,
      onStatus: (message) => this.emit("spin", spin, total, message),
    });
  }

  /** 广告关不掉重启应用后：等首页加载完并清掉再次出现的启动弹层 */
  private async recoverAfterRestart(spin: number, total: number): Promise<"ok" | "timeout" | "aborted"> {
    this.emit("prepare", spin, total, "重启后等待首页恢复");
    return recoverHome(
      {
        foregroundPackage: () => this.deps.driver.getForegroundPackage(this.deps.serial).catch(() => null),
        screenshot: this.deps.screenshot,
        humanTap: this.deps.humanTap,
        humanPause: this.deps.humanPause,
        isStopped: this.deps.isStopped,
        logger: this.deps.logger,
      },
      { onStatus: (message) => this.emit("prepare", spin, total, message) },
    );
  }

  /**
   * 等广告真正开始；还在找广告就继续等，弹「广告不足」就关掉并结束。
   * 结果只有三种：ad（确实进了广告）、no-ad（没广告/超时没进广告）、aborted。
   */
  private async waitForAdEntry(spin: number, total: number): Promise<"ad" | "no-ad" | "aborted"> {
    const result = await waitForAdStart({
      isStopped: this.deps.isStopped,
      foregroundDescription: () => this.deps.driver.getForegroundWindowDescription(this.deps.serial),
      dumpNodes: () => this.getNodes(),
      screenshot: this.deps.screenshot,
      ...(this.deps.aiAdEntry ? { aiClassify: this.deps.aiAdEntry } : {}),
      humanTap: this.deps.humanTap,
      humanPause: this.deps.humanPause,
      logger: this.deps.logger,
      onStatus: (message) => this.emit("spin", spin, total, message),
    });
    if (result.state === "ad") {
      return "ad";
    }
    if (result.state === "aborted") {
      return "aborted";
    }
    this.deps.logger.warn("roulette", "没有进入广告，轮盘在这里结束", {
      spin,
      state: result.state,
    });
    return "no-ad";
  }

  private async runAd(spin: number, total: number): Promise<AdOutcome> {
    const { logger, driver, serial, humanPause, isStopped } = this.deps;
    this.emit("ad", spin, total, "处理广告");
    const adHandler = new AdHandler({
      driver,
      serial,
      logger,
      dumpUiXml: this.deps.dumpUiXml,
      humanPause,
      isStopped,
      humanTap: this.deps.humanTap,
      // 只有配置了大模型时才传入，未配置则走纯规则路径
      ...(this.deps.aiDecide ? { aiDecide: this.deps.aiDecide } : {}),
      ...(this.deps.aiLook ? { aiLook: this.deps.aiLook } : {}),
      onStatus: (message) => this.emit("ad", spin, total, message),
    });

    const adOutcome = await adHandler.handle();
    logger.info("roulette", "广告处理结果", {
      spin,
      outcome: adOutcome,
      ...adHandler.getStats(),
    });
    return adOutcome;
  }

  /**
   * 等待并领取奖励弹窗。
   *
   * ══ 规则 3 ══
   * 先确认广告流程真的结束（Activity 不再是广告页、树里没有广告容器），
   * 才允许读奖励、点「確定」。否则点叉后广告换素材那一瞬间，
   * 会把广告里的按钮当成奖励确认点下去，直接跳浏览器。
   *
   * @returns 读到的心数；没读到时返回 0
   */
  private async waitForReward(): Promise<number> {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (this.deps.isStopped()) {
        return 0;
      }

      const nodes = await this.getNodes();

      let desc = "";
      try {
        desc = await this.deps.driver.getForegroundWindowDescription(this.deps.serial);
      } catch {
        // 读不到 Activity 时只靠控件树判断
      }
      if (!adFlowFinished(desc, nodes, AD_ACTIVITY_PATTERN)) {
        this.deps.logger.info("roulette", "广告流程尚未结束，继续等待，不领奖励", { attempt });
        await this.deps.humanPause(2_000);
        continue;
      }

      const rewardNode = RouletteSkill.findById(nodes, IDS.rewardAmount);
      const confirmBtn = RouletteSkill.findById(nodes, IDS.rewardConfirm);

      if (rewardNode || confirmBtn) {
        return this.claimReward();
      }

      await this.deps.humanPause(2_000);
    }
    return 0;
  }

  /**
   * 读取奖励数值并点「確定」关闭。
   *
   * 实测：`id/tvReward` 的 text 就是数值（例如 "8"），这是唯一能精确读数的来源。
   */
  private async claimReward(): Promise<number> {
    const nodes = await this.getNodes();
    const rewardNode = RouletteSkill.findById(nodes, IDS.rewardAmount);

    let hearts = 0;
    if (rewardNode?.text) {
      const parsed = Number(rewardNode.text.replace(/[^\d]/g, ""));
      if (Number.isFinite(parsed)) {
        hearts = parsed;
      }
    }

    const confirmBtn = RouletteSkill.findById(nodes, IDS.rewardConfirm);
    if (confirmBtn) {
      const c = nodeCenter(confirmBtn);
      this.deps.logger.info("roulette", "确认领取奖励", { hearts });
      await this.deps.humanTap(c.x, c.y, "claim-reward");
      await this.deps.humanPause(1_500);
    } else {
      // 没有确定按钮时尝试关闭 X
      const closeX = RouletteSkill.findById(nodes, IDS.rouletteClose);
      if (closeX) {
        const c = nodeCenter(closeX);
        await this.deps.humanTap(c.x, c.y, "dismiss-popup");
        await this.deps.humanPause(1_200);
      }
    }

    return hearts;
  }

  /* ---------------------------------------------------------------------- */
  /*                              收尾                                        */
  /* ---------------------------------------------------------------------- */

  /** 关闭轮盘弹窗，把界面还给用户 */
  private async closeRoulette(): Promise<void> {
    if (this.deps.isStopped()) {
      return;
    }

    const nodes = await this.getNodes();
    const closeBtn = RouletteSkill.findById(nodes, IDS.rouletteClose);
    if (!closeBtn) {
      return;
    }

    const c = nodeCenter(closeBtn);
    this.deps.logger.info("roulette", "关闭轮盘页面");
    await this.deps.humanTap(c.x, c.y, "dismiss-popup");
  }
}

/* -------------------------------------------------------------------------- */
/*                              技能元信息                                     */
/* -------------------------------------------------------------------------- */

/**
 * 技能描述，供界面展示与 IPC 返回。
 *
 * 与实现分离：界面只需要元信息就能渲染技能列表，
 * 不需要加载实现代码。
 */
export const ROULETTE_SKILL_META = {
  id: "idolchamp.roulette",
  name: "轮盘抽奖",
  description: "看广告转轮盘，最多 10 次，随机获得粉色爱心",
  estimatedTime: "约 8 分钟",
  packageName: IDOLCHAMP_PACKAGE,
} as const;
