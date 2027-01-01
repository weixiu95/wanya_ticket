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
import { AdHandler, clearLeftoverAdIfPresent, leftHostApp, type AdOutcome } from "./ad-handler";
import { parseUiNodes, nodeCenter, adStillOpen } from "./ad-handler";
import { dismissAdCooldown, dismissNoMoreAds, NO_MORE_ADS_NOTICE } from "./ad-cooldown";
import {
  isAdActivityDescription,
  NO_ADS_RETRY_FAILED_MESSAGE,
  APP_ERROR_RETRY_FAILED_MESSAGE,
  waitForAdStartWithRetry,
  type AdEntryScreen,
} from "./ad-entry";
import { cleanHome, pickRouletteBlob, recoverHome, scanTaskIcons } from "./home-cleaner";
import { AD_ACTIVITY_PATTERN } from "./ad-layers";
import { adFlowFinished, findDelayedCreditDialog } from "./ad-reward";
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
  dumpUiXml: (timeoutMs?: number) => Promise<string>;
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
   * 上层（TaskRunner）已在本节点开始前完成回首页 + 首页弹层清理。
   * 为 true 时 run() 跳过自己的 cleanHome 预检，省一次截图往返
   * （真机日志 2026-12-22：runner 和技能层各清一次，重复 ~3 秒）。
   * 验证脚本直接实例化技能时不传，仍会自己清理。
   */
  homePrepared?: boolean;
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
    kind: "close" | "play" | "countdown" | "arrow";
    x: number;
    y: number;
    reason: string;
  } | null>;
  /** 判断广告入口画面（正在寻找广告 / 广告不足 / 其它），配置了视觉模型时才注入 */
  aiAdEntry?: (png: Buffer) => Promise<AdEntryScreen | null>;
  /** 视觉答题兜底（Rapidata 这类图片选项题），配置了视觉模型时才注入 */
  aiQuiz?: (
    png: Buffer,
    screen: { width: number; height: number },
  ) => Promise<{ x: number; y: number; reason: string } | null>;
  /** 视觉模型找「Google Play」按钮（像素识别器换皮肤失灵时的样式无关兜底） */
  aiPlayLocate?: (
    png: Buffer,
    screen: { width: number; height: number },
  ) => Promise<{ x: number; y: number; reason: string } | null>;
  /** 整屏截图 + 候选文案 → 视觉模型给按钮中心坐标（挽留弹窗找「继续观看」用） */
  aiLocateText?: (
    png: Buffer,
    keywords: string[],
    screen: { width: number; height: number },
  ) => Promise<{ x: number; y: number; reason: string } | null>;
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
    /**
     * 残留广告清场（与星星/游戏券同款，真机实测 2026-12-21）。
     *
     * Unity 系广告 Activity 就在宿主包里，包名检查看不出异常；
     * 上一支广告卡死后前台可能仍压着广告页，按返回键无效。
     * 先交给 AdHandler 把它当正常广告处理掉再继续。
     */
    const cleared = await clearLeftoverAdIfPresent({
      driver: this.deps.driver,
      serial: this.deps.serial,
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
      onStatus: (message) => this.emit("prepare", 0, maxSpins, message),
    });
    if (cleared === "aborted") {
      this.result.aborted = true;
      return this.result;
    }
    // 停在别的内页（商店 / 小游戏页）时先退回首页，否则像素定位找不到轮盘图标
    await this.backToHomeIfNeeded();
    // 上层已清理过首页弹层（TaskRunner 队列路径）就跳过，避免重复截图往返
    if (!this.deps.homePrepared) {
      await this.dismissStartupPopup();
    }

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
    /**
     * 本轮连败里是否「全是广告卡死（skip）」。
     * ══ 模拟器实测（2027-01-01 MuMu 第六轮第 4 次）══
     * 穿山甲连续 3 支网页广告全程点不到关闭，每支烧 ~190 秒后
     * 处理器都成功重启应用回首页——设备是健康的，只是广告源
     * 填充异常。旧代码把这种情况报 errorMessage，直接把
     * 星星广告/捐赠/游戏券/小游戏整条队列打断，属于误伤。
     * 全是 skip → notice（与「没有更多广告」同级，队列继续）；
     * 掺了说不清原因的失败 → 维持 errorMessage 硬中断。
     */
    let streakAllSkips = true;

    /**
     * 轮次推进规则（用户规则 2026-12-22）：
     * **只有完整看完一支广告并领到奖励才算一轮**。
     * 广告卡死重启（skip）、按钮读取失败、弹窗意外关闭等任何未完成
     * 的情况都不消耗轮次——界面「第 N / 共 10 次」的 N 始终等于
     * 已完成轮数 + 1，重试同一轮时数字不变。
     * attempts 只做防死循环的安全上限，不是轮次。
     */
    const maxAttempts = maxSpins * 3;
    let attempts = 0;

    while (this.result.completed < maxSpins && attempts < maxAttempts) {
      if (isStopped()) {
        this.result.aborted = true;
        break;
      }
      attempts += 1;

      const spin = this.result.completed + 1;
      this.emit("spin", spin, maxSpins, `第 ${spin} 次轮盘`);

      const ok = await this.doOneSpin(spin, maxSpins);

      if (this.result.notice) {
        logger.info("roulette", this.result.notice, { spin, completed: this.result.completed });
        break;
      }

      if (ok === true) {
        // 完整一轮：轮次自然由 result.completed 推进，失败计数清零
        consecutiveFailures = 0;
        streakAllSkips = true;
        this.result.errorMessage = undefined;
        // 两支广告之间随机停顿，避免机械节奏
        if (this.result.completed < maxSpins && !(await humanPause())) {
          this.result.aborted = true;
          break;
        }
        continue;
      }

      /**
       * 未完成（skip=广告卡死已重启 / false=本轮失败）：
       * 不算一轮，原地重试同一轮。连续失败仍然封顶，
       * 避免在坏节点/坏网络上无限打转。
       */
      consecutiveFailures += 1;
      if (ok !== "skip") {
        streakAllSkips = false;
      }
      logger.warn("roulette", "本轮未完成，不计入轮次，重试同一轮", {
        spin,
        outcome: ok === "skip" ? "广告卡死重启" : "本轮失败",
        consecutiveFailures,
      });

      // 单轮已经给出明确失败原因（冷却连拦、重启后首页没恢复等）就直接停，
      // 不再继续尝试下一轮，避免错误原因被后面的“已无广告”说明盖掉
      if (this.result.errorMessage) {
        logger.error("roulette", this.result.errorMessage);
        break;
      }

      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        if (streakAllSkips) {
          this.result.notice = `连续 ${consecutiveFailures} 支广告卡死（已自动重启恢复），疑似广告源异常，本阶段跳过`;
          logger.warn("roulette", this.result.notice, { completed: this.result.completed });
        } else {
          this.result.errorMessage = `连续 ${consecutiveFailures} 次失败，已停止`;
          logger.error("roulette", this.result.errorMessage);
        }
        break;
      }
    }

    if (attempts >= maxAttempts && this.result.completed < maxSpins && !this.result.errorMessage) {
      this.result.errorMessage = `尝试 ${attempts} 次仍只完成 ${this.result.completed} 轮，已停止`;
      logger.error("roulette", this.result.errorMessage);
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
  private async getNodes(timeoutMs = 6_000): Promise<UiNode[]> {
    try {
      const xml = await this.deps.dumpUiXml(timeoutMs);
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
    /**
     * 先确认前台就是 IdolChamp，再截图找图标。
     *
     * ══ 真机实测（2026-12-21 转盘任务）══
     * 上一支广告超时触发重启后，广告 SDK 残留的跳转意图把
     * 荣耀浏览器（com.honor.browser）拉到了前台。像素扫描在
     * 浏览器页面上「定位」到一个相似的蓝色块，点下去完全无效，
     * 白耗 10 秒后报「未出现轮盘页面」。
     */
    const foreground = await this.deps.driver
      .getForegroundPackage(this.deps.serial)
      .catch(() => null);
    if (foreground && foreground !== IDOLCHAMP_PACKAGE) {
      this.deps.logger.warn("roulette", "前台不是 IdolChamp，重新拉回应用", {
        foreground,
      });
      try {
        await this.deps.driver.launchApp(this.deps.serial, IDOLCHAMP_PACKAGE);
      } catch {
        // 拉回失败也继续往下试，像素定位会再兜底
      }
      await this.deps.humanPause(2_500);
      await this.backToHomeIfNeeded();
    }

    /**
     * 像素定位前最后确认没有残留广告页。
     *
     * Unity 广告 Activity 就在宿主包里，上面的包名检查拦不住它；
     * 而广告页上的彩色元素会被像素扫描误认成轮盘图标（真机实测
     * 在浏览器/广告页上「定位」到相似蓝色块点了个空）。
     * 命中广告特征就先交给 AdHandler 关掉。
     */
    const cleared = await clearLeftoverAdIfPresent({
      driver: this.deps.driver,
      serial: this.deps.serial,
      logger: this.deps.logger,
      dumpUiXml: this.deps.dumpUiXml,
      humanPause: this.deps.humanPause,
      isStopped: this.deps.isStopped,
      humanTap: this.deps.humanTap,
      ...(this.deps.aiDecide ? { aiDecide: this.deps.aiDecide } : {}),
      ...(this.deps.aiLook ? { aiLook: this.deps.aiLook } : {}),
      ...(this.deps.aiQuiz ? { aiQuiz: this.deps.aiQuiz } : {}),
      ...(this.deps.aiPlayLocate ? { aiPlayLocate: this.deps.aiPlayLocate } : {}),
      ...(this.deps.aiLocateText ? { aiLocateText: this.deps.aiLocateText } : {}),
      onStatus: (message) => this.emit("open", 0, MAX_SPINS_PER_RUN, message),
    });
    if (cleared === "aborted") {
      return false;
    }

    // 截图定位轮盘图标
    this.deps.logger.info("roulette", "截图定位轮盘图标");
    let shot = await this.deps.screenshot();
    let scan = scanTaskIcons(shot);
    // 传入真实屏幕宽度，让「是否居中」的判断适配不同分辨率
    let target = pickRouletteBlob(scan.blobs, scan.width || 1236);

    /**
     * ══ 真机实测（2026-12-29 塔2/塔3 轮盘，用户日志+录屏取证）══
     * 首页的今日任务一行有出勤/輪盤/小游戏三个图标；只扫出 0~1 个
     * 簇，说明压屏的根本不是首页——最常见的是上一支广告超时后残留
     * 的全屏广告页（Bigo 系 Activity 名不在广告名单里，
     * clearLeftoverAdIfPresent 拦不住；广告页上的蓝色下载箭头还会
     * 被当成「居中的轮盘图标」，点下去直接拉起浏览器）。塔3 那次
     * (540,1686) 单簇连点 5 次，5 次全跳进 com.heytap.browser，
     * 最后报「点击轮盘图标后未出现轮盘页面」中断。
     * 修闸：簇数不足先按返回键退掉压屏页再重扫（最多退 2 次），
     * 返回键对绝大多数广告 SDK 就是关页动作；退完仍不像首页才放弃。
     */
    for (let retreat = 0; retreat < 2 && scan.blobs.length < 2; retreat += 1) {
      this.deps.logger.warn("roulette", "屏幕不像首页（任务图标不足 2 个），按返回键退出压屏页再重扫", {
        blobCount: scan.blobs.length,
        retreat: retreat + 1,
      });
      try {
        await this.deps.driver.back(this.deps.serial);
      } catch {
        // 返回键失败下面重扫兜底
      }
      await this.deps.humanPause(1_800);
      const fg = await this.deps.driver
        .getForegroundPackage(this.deps.serial)
        .catch(() => null);
      if (fg && fg !== IDOLCHAMP_PACKAGE) {
        try {
          await this.deps.driver.launchApp(this.deps.serial, IDOLCHAMP_PACKAGE);
        } catch {
          // 拉回失败下面重扫兜底
        }
        await this.deps.humanPause(1_500);
      }
      shot = await this.deps.screenshot();
      scan = scanTaskIcons(shot);
      target = pickRouletteBlob(scan.blobs, scan.width || 1236);
    }

    if (!target) {
      /**
       * ══ 真机实测（2026-12-29 塔1/塔2，用户日志取证）══
       * 广告卡死后「返回键奏效」被谎报 closed（实际还停在 Play 商店），
       * 上层重进轮盘时屏幕根本不是首页（blobCount:0），旧代码一次
       * 扫描失败就报「轮盘页面意外关闭，且无法重新打开」中断——
       * 进度条写着重启应用，实际从头到尾没重启过。
       * 修闸：返回键退两级仍不像首页，就走 recoverHome 冷启动
       * （强杀 + 重启 + 等首页干净），这是「重启 app 重走任务」
       * 本来的样子；冷启动恢复后仍找不到图标才认输。
       */
      this.deps.logger.warn("roulette", "返回键退不掉压屏页，冷启动应用后重新定位轮盘图标");
      const recovered = await this.recoverAfterRestart(0, MAX_SPINS_PER_RUN);
      if (recovered === "aborted") {
        return false;
      }
      if (recovered === "ok") {
        await this.dismissStartupPopup().catch(() => {});
        shot = await this.deps.screenshot();
        scan = scanTaskIcons(shot);
        target = pickRouletteBlob(scan.blobs, scan.width || 1236);
      }
    }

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

    /**
     * 点击前先确认没有签到弹层压在首页上。
     *
     * ══ 真机实测（2026-12-21 转盘任务）══
     * 重启后「今天 12.21 领签到 CHAMSIM」弹层弹出，它的青色按钮
     * 「出勤並賺取 CHAMSIM」被蓝判据当成第 4 个任务簇；
     * homeLooksClean 见簇数 ≥3 直接判「干净」，openRoulette
     * 对着弹层点，弹层被点进 H5 活动页 → 荣耀浏览器被拉起。
     * 弹层在控件树里有稳定的 id（iv_popup_close），先按 id 关掉再点。
     */
    /**
     * 弹层预检的 dump 用短超时（6 秒）。
     * 真机日志（2026-12-22 14:38:39~49）：首页轮播动画让默认 15 秒
     * 超时的 dump 干等了 11.5 秒才失败——预检失败无所谓，后面像素
     * 定位照走，不值得为它烧掉大半个「打开轮盘页面」节点的预算。
     */
    const beforeNodes = await this.getNodes(6_000);
    /**
     * ══ 真机实测（2026-12-28 轮盘第 5 支，用户日志取证）══
     * 广告在应用市场页超时自动结算后，「恭喜！已獲得 Ruby」弹窗
     * 压在首页上。预检只认签到弹层的关闭 id，不认奖励弹窗的
     * 「確定」（btnOk），像素定位对着弹窗背后的轮盘图标点了个空，
     * 报「点击轮盘图标后未出现轮盘页面」→ 误判「轮盘页面意外关闭」
     * 中断任务。奖励弹窗一并纳入预检：先点「確定」收下再点图标。
     */
    const popupClose =
      RouletteSkill.findById(beforeNodes, IDS.popupClose) ??
      RouletteSkill.findById(beforeNodes, IDS.popupMuteToday) ??
      RouletteSkill.findById(beforeNodes, IDS.rewardConfirm) ??
      // 上一轮遗留的「延迟到账」提示（无奖励 id，按文案识别）
      findDelayedCreditDialog(beforeNodes);
    if (popupClose) {
      const pc = nodeCenter(popupClose);
      this.deps.logger.info("roulette", "首页压着签到弹层，先点关闭", { x: pc.x, y: pc.y });
      await this.deps.humanTap(pc.x, pc.y, "dismiss-popup");
      /**
       * ══ 真机实测（2026-12-21 签到弹层）══
       * 「關閉」按钮对 swipe 式按压点击完全不响应（80/300/600ms 均无效），
       * input tap 才关得掉。humanTap 之后必须回查控件树确认弹层真的消失，
       * 仍在场就用原生 tap 补一次；两次都关不掉才放弃。
       * 此前的失败路径正是：swipe 点了个寂寞 → 重扫拿不到图标簇 →
       * 「关掉弹层后仍找不到轮盘图标」。
       */
      let popupGone = false;
      let dumpFailed = false;
      for (let i = 0; i < 2 && !popupGone; i += 1) {
        await this.deps.humanPause(900);
        const checkNodes = await this.getNodes(8_000);
        if (checkNodes.length === 0) {
          // 首页轮播动画常让 dump 失败，空树不能证明弹层已关，标记后继续
          dumpFailed = true;
          continue;
        }
        dumpFailed = false;
        popupGone =
          !RouletteSkill.findById(checkNodes, IDS.popupClose) &&
          !RouletteSkill.findById(checkNodes, IDS.popupMuteToday) &&
          !RouletteSkill.findById(checkNodes, IDS.rewardConfirm) &&
          !findDelayedCreditDialog(checkNodes);
        if (!popupGone && i === 0) {
          this.deps.logger.warn("roulette", "swipe 点击没关掉签到弹层，改用原生 tap 补一次", {
            x: pc.x,
            y: pc.y,
          });
          try {
            await this.deps.driver.tapNative(this.deps.serial, pc.x, pc.y, "dismiss-popup");
          } catch {
            // 补点失败交给下一轮校验/最终放弃路径
          }
        }
      }
      if (!popupGone && !dumpFailed) {
        this.deps.logger.error("roulette", "签到弹层点不掉，放弃本轮");
        return false;
      }
      if (!popupGone && dumpFailed) {
        this.deps.logger.warn("roulette", "控件树一直抓不到，乐观认为弹层已关，继续重扫定位");
      }
      /**
       * 关掉弹层后重新定位。弹层收起有动画，且首页刚回到前台时
       * 图标可能还在加载，只等 1.2 秒重扫常拿到空簇（真机实测），
       * 这里最多重试 4 次、每次间隔递增，等到三个图标稳定出现。
       */
      let retarget: ReturnType<typeof pickRouletteBlob> = null;
      for (let i = 0; i < 4 && !retarget; i += 1) {
        await this.deps.humanPause(1_200 + i * 600);
        const rescan = scanTaskIcons(await this.deps.screenshot());
        retarget = pickRouletteBlob(rescan.blobs, rescan.width || 1236);
      }
      if (!retarget) {
        this.deps.logger.error("roulette", "关掉弹层后仍找不到轮盘图标");
        return false;
      }
      target = retarget;
      this.deps.logger.info("roulette", "重新定位轮盘图标", { x: target.cx, y: target.cy });
    }

    await this.deps.humanTap(target.cx, target.cy, "open-earn-entry");

    /**
     * 等待轮盘弹窗出现（最多约 10 秒）。
     *
     * ══ 真机实测（2026-12-21）══
     * 重启后首页多出一个活动横幅，像素扫描把横幅当成了轮盘图标
     * （blobCount 3→4，目标从 621,1889 偏到 688,1825），
     * 点下去直接拉起荣耀浏览器。每一轮都要确认还停在应用内，
     * 被弹出去就拉回来重新定位，不能对着浏览器干等。
     */
    for (let i = 0; i < 5; i += 1) {
      await this.deps.humanPause(1_200);
      const foreground = await this.deps.driver
        .getForegroundPackage(this.deps.serial)
        .catch(() => null);
      if (foreground && foreground !== IDOLCHAMP_PACKAGE) {
        this.deps.logger.warn("roulette", "点击后离开了应用，拉回首页重新定位", {
          foreground,
        });
        try {
          await this.deps.driver.launchApp(this.deps.serial, IDOLCHAMP_PACKAGE);
        } catch {
          // 拉回失败交给下一轮再试
        }
        await this.deps.humanPause(2_000);
        const retryShot = await this.deps.screenshot();
        const retryScan = scanTaskIcons(retryShot);
        const retryTarget = pickRouletteBlob(retryScan.blobs, retryScan.width || 1236);
        if (retryTarget) {
          this.deps.logger.info("roulette", "重新定位轮盘图标", {
            x: retryTarget.cx,
            y: retryTarget.cy,
          });
          await this.deps.humanTap(retryTarget.cx, retryTarget.cy, "open-earn-entry");
        }
        continue;
      }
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
    reopenTries = 0,
  ): Promise<boolean | "skip"> {
    const { logger, humanPause } = this.deps;

    /**
     * 1. 找「觀看廣告並玩輪盤」按钮。
     *
     * ══ 真机实测的误判（2026-12-22，用户截图指出）══
     * 第 1 轮 14:04:48 刚领完 2 颗心，14:04:51 一次 dump 没读到按钮，
     * 旧代码直接写下「已无广告可看，该任务提前完成」并结束整个轮盘任务，
     * 队列跳去跑星星广告——而截图里轮盘弹窗明明还开着、按钮就在画面上。
     * 真相是转盘结算动画期间 UI 树瞬时漏读。
     *
     * 所以：「没有更多广告」只能以 App 弹出的
     * 「今天沒有更多廣告可以觀看了」为准（readNoMoreAds），
     * 绝不能拿「按钮读不到」当证据。读不到就多探几次，
     * 还读不到就按「弹窗是否还开着」分流处理。
     */
    let nodes = await this.getNodes();
    let joinBtn = RouletteSkill.findById(nodes, IDS.rouletteJoin);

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

      /**
       * 没有额度弹窗、没有冷却、没有广告残留，但按钮就是读不到。
       * 逐次重探（间隔递增，给转盘动画和 UI 树留恢复时间）。
       */
      for (let probe = 0; probe < 3 && !joinBtn; probe += 1) {
        if (this.deps.isStopped()) {
          this.result.aborted = true;
          return false;
        }
        logger.info("roulette", "按钮读不到，等转盘动画过去再探一次", {
          spin,
          probe: probe + 1,
        });
        if (!(await humanPause(1_500 + probe * 700))) {
          this.result.aborted = true;
          return false;
        }
        const retryNodes = await this.getNodes();
        joinBtn = RouletteSkill.findById(retryNodes, IDS.rouletteJoin);
        if (joinBtn) {
          nodes = retryNodes;
          break;
        }
        /**
         * ══ 真机实测（2026-12-29 轮盘联调 spin 9）══
         * 奖励弹窗「確定」若因 swipe 点击失效残留，会永远压住轮盘按钮。
         * 重探发现它就直接补点（原生 tap 立即生效），不要白耗重试额度。
         */
        const strayReward = RouletteSkill.findById(retryNodes, IDS.rewardConfirm);
        if (strayReward) {
          const sc = nodeCenter(strayReward);
          logger.warn("roulette", "轮盘上压着未关闭的奖励弹窗，原生 tap 补点確定", {
            x: sc.x,
            y: sc.y,
          });
          try {
            await this.deps.driver.tapNative(this.deps.serial, sc.x, sc.y, "claim-reward");
          } catch {
            // 补点失败交给下一轮重探
          }
        }
        // 重探期间额度弹窗可能才刷出来，每一帧都要再查一遍
        const againLimited = await this.clearNoMoreAds(retryNodes, spin, total);
        if (againLimited === "aborted") {
          return false;
        }
        if (againLimited === "exhausted") {
          this.result.notice = NO_MORE_ADS_NOTICE;
          return false;
        }
        const againBlocked = await this.clearCooldown(retryNodes, spin, total);
        if (againBlocked === "aborted") {
          return false;
        }
        if (againBlocked === "waited") {
          if (cooldownTries >= 3) {
            this.result.errorMessage = "连续观看一直被拦住，轮盘先停";
            return false;
          }
          return this.doOneSpin(spin, total, resumed, cooldownTries + 1);
        }
      }

      if (!joinBtn) {
        /**
         * 重探后仍读不到按钮：
         * - 轮盘弹窗还开着（能读到转盘本体/关闭叉）→ 只是读屏失败，
         *   算本轮失败交给外层连续失败计数，绝不写 notice 提前结束任务；
         * - 弹窗已经不在了（被广告跳转/误触关掉）→ 重新进轮盘补跑这一轮。
         */
        const wheelStill =
          RouletteSkill.findById(nodes, IDS.rouletteWheel) ??
          RouletteSkill.findById(nodes, IDS.rouletteClose);
        if (wheelStill) {
          logger.warn("roulette", "轮盘还开着但按钮读不到，按本轮失败重试", { spin });
          this.emit("spin", spin, total, "轮盘按钮读取失败，重试本轮");
          return false;
        }
        if (reopenTries >= 2) {
          this.result.errorMessage = "轮盘页面意外关闭，重新进入后仍找不到观看按钮";
          return false;
        }
        logger.warn("roulette", "轮盘弹窗已关闭，重新进入补跑本轮", {
          spin,
          reopenTries: reopenTries + 1,
        });
        this.emit("spin", spin, total, "轮盘被意外关闭，重新进入");
        const opened = await this.openRoulette();
        if (!opened) {
          this.result.errorMessage = "轮盘页面意外关闭，且无法重新打开";
          return false;
        }
        return this.doOneSpin(spin, total, resumed, cooldownTries, reopenTries + 1);
      }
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
    /** 入口是视觉确认的（Activity 名单没命中），传给 AdHandler 复核用 */
    let adViaVision = false;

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
      /**
       * 节点/网络异常（TLS 失败、502）：与广告源异常同语义，
       * 报 notice 放行队列，不硬中断（2027-01-02 用户确认）。
       */
      if (entry === "server-error") {
        this.result.notice = APP_ERROR_RETRY_FAILED_MESSAGE;
        this.emit("spin", spin, total, APP_ERROR_RETRY_FAILED_MESSAGE);
        return false;
      }
      if (entry === "no-ad") {
        this.result.errorMessage = NO_ADS_RETRY_FAILED_MESSAGE;
        this.emit("spin", spin, total, NO_ADS_RETRY_FAILED_MESSAGE);
        return false;
      }
      adViaVision = entry === "ad-vision";
    }

    // 4. 交给广告处理器（内部处理视频/答题/小游戏/下载四种类型）
    const adOutcome = await this.runAd(spin, total, adViaVision);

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
      if (this.skippedAds >= 5) {
        /**
         * 封顶全是「卡死但已自动重启回首页」——设备健康，是广告源填充异常。
         * 报 notice 让队列继续走下一个任务，不做硬中断（2027-01-01 用户确认）。
         */
        this.result.notice = "连续 5 支广告卡死（已自动重启恢复），疑似广告源异常，本阶段跳过";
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
    // 「连续」卡死上限：这一轮完整走完（看完+领奖），计数归零
    this.skippedAds = 0;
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
        foregroundWindow: () => this.deps.driver.getForegroundWindowDescription(this.deps.serial),
        bringToFront: () => this.deps.driver.bringAppToFront(this.deps.serial, "com.nwz.ichampclient"),
        forceStopForeign: (foreign) => this.deps.driver.forceStopApp(this.deps.serial, foreign),
        restartApp: async () => {
          await this.deps.driver.forceStopApp(this.deps.serial, "com.nwz.ichampclient");
          await new Promise((r) => setTimeout(r, 1_200));
          await this.deps.driver.launchApp(this.deps.serial, "com.nwz.ichampclient");
        },
        screenshot: this.deps.screenshot,
        humanTap: this.deps.humanTap,
        humanPause: this.deps.humanPause,
        isStopped: this.deps.isStopped,
        logger: this.deps.logger,
        dumpUiXml: this.deps.dumpUiXml,
      },
      { onStatus: (message) => this.emit("prepare", spin, total, message) },
    );
  }

  /**
   * 等广告真正开始；还在找广告就继续等。
   * 「廣告不足」弹窗按用户规则（2026-12-22）做 15s/30s/60s/3m/5m 五次梯度
   * 等待重试：等完重新点「觀看廣告並玩輪盤」再看画面；五次都不行
   * 才返回 no-ad 交调用方红字终止。
   * 结果只有三种：ad（确实进了广告）、no-ad（没广告/超时没进广告）、aborted。
   */
  private async waitForAdEntry(
    spin: number,
    total: number,
  ): Promise<"ad" | "ad-vision" | "no-ad" | "server-error" | "aborted"> {
    const { logger } = this.deps;

    /**
     * 梯度等待后重新点击观看按钮；按钮不在、仍在冷却、或点了失败都算重试失败。
     *
     * ══ 真机实测（2026-12-28 荣耀Magic9 轮盘第 2 支，用户截图取证）══
     * 「廣告不足」弹窗关掉后按钮进入「重試：N秒」冷却、整颗变灰。
     * 旧代码只看按钮节点在不在，不看 enabled，对着灰按钮空点；
     * 游戏券那边（idolchamp-ticket.confirmAdEntry）当初就是靠
     * 「先 dismissAdCooldown 等完界面秒数」修的同款问题。这里对齐：
     * 冷却未结束就返回 false，让外壳换下一档更长的等待再来。
     */
    const retryTap = async (): Promise<boolean> => {
      let nodes = await this.getNodes();
      const blocked = await this.clearCooldown(nodes, spin, total);
      if (blocked === "aborted") {
        return false;
      }
      if (blocked === "waited") {
        // 冷却已按界面秒数等完：重抓一帧，按钮多半恢复可点（对齐游戏券那边）
        nodes = await this.getNodes();
        logger.info("roulette", "重试时读到冷却并已等完，重查按钮状态", { spin });
      }
      const joinBtn = RouletteSkill.findById(nodes, IDS.rouletteJoin);
      if (!joinBtn) {
        logger.warn("roulette", "重试点击时找不到观看按钮", { spin });
        return false;
      }
      if (!joinBtn.enabled) {
        logger.warn("roulette", "观看按钮仍是灰的（未读到冷却倒计时），本轮不点", { spin });
        return false;
      }
      const jc = nodeCenter(joinBtn);
      logger.info("roulette", "重试点击观看广告按钮", { spin, x: jc.x, y: jc.y });
      return this.deps.humanTap(jc.x, jc.y, "watch-ad");
    };

    const result = await waitForAdStartWithRetry(
      {
        isStopped: this.deps.isStopped,
        foregroundDescription: () => this.deps.driver.getForegroundWindowDescription(this.deps.serial),
        dumpNodes: () => this.getNodes(),
        screenshot: this.deps.screenshot,
        ...(this.deps.aiAdEntry ? { aiClassify: this.deps.aiAdEntry } : {}),
        humanTap: this.deps.humanTap,
        humanPause: this.deps.humanPause,
        logger,
        onStatus: (message) => this.emit("spin", spin, total, message),
      },
      retryTap,
    );
    if (result.state === "ad") {
      return result.viaVision ? "ad-vision" : "ad";
    }
    if (result.state === "aborted") {
      return "aborted";
    }
    if (result.state === "server-error") {
      return "server-error";
    }
    this.deps.logger.warn("roulette", "没有进入广告，轮盘在这里结束", {
      spin,
      state: result.state,
    });
    return "no-ad";
  }

  private async runAd(spin: number, total: number, viaVision = false): Promise<AdOutcome> {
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
      ...(this.deps.aiQuiz ? { aiQuiz: this.deps.aiQuiz } : {}),
      ...(this.deps.aiPlayLocate ? { aiPlayLocate: this.deps.aiPlayLocate } : {}),
      ...(this.deps.aiLocateText ? { aiLocateText: this.deps.aiLocateText } : {}),
      ...(viaVision ? { adEnteredByVision: true } : {}),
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

      /**
       * ══ 模拟器实测（2026-12-31 MuMu）══
       * 广告看完后弹的是「CHAMSIM 到账可能会延迟最多 30 分钟」提示，
       * 没有 tvReward/btnOk。用户口径：这同样算完整看完一轮。
       * 点掉「确认」直接返回 0（本轮仍计入 completed），
       * 不能让弹窗压屏拖到下一轮。
       */
      const delayConfirm = findDelayedCreditDialog(nodes);
      if (delayConfirm) {
        const c = nodeCenter(delayConfirm);
        this.deps.logger.info("roulette", "奖励延迟到账提示，视为本轮完成，点确认关闭", {
          x: c.x,
          y: c.y,
        });
        await this.deps.humanTap(c.x, c.y, "claim-reward");
        return 0;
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
      /**
       * ══ 真机实测（2026-12-29 轮盘联调 spin 9）══
       * 「確定」对 swipe 式按压点击偶发不响应（与 12-21 签到弹层同款坑，
       * 见 openRoulette 预检注释）。旧版点完不回查，弹窗压在轮盘上，
       * 下一轮「观看广告并玩轮盘」按钮永远读不到 → 连败 3 次任务终止。
       * 这里点完必须回查：弹窗还在就用原生 tap 补一次，再回查一次。
       */
      for (let i = 0; i < 2; i += 1) {
        await this.deps.humanPause(1_200);
        const checkNodes = await this.getNodes(8_000);
        if (checkNodes.length === 0) {
          // dump 失败（页面动画/受保护内容）不能证明弹窗还在，也不能证明已关，
          // 保守起见按坐标原生补点一次后交给下一轮预检兜底
          try {
            await this.deps.driver.tapNative(this.deps.serial, c.x, c.y, "claim-reward");
          } catch {
            // 补点失败交给外层重试路径
          }
          break;
        }
        if (!RouletteSkill.findById(checkNodes, IDS.rewardConfirm)) {
          break; // 弹窗已关
        }
        this.deps.logger.warn("roulette", "swipe 点击没关掉奖励弹窗，改用原生 tap 补一次", {
          x: c.x,
          y: c.y,
        });
        try {
          await this.deps.driver.tapNative(this.deps.serial, c.x, c.y, "claim-reward");
        } catch {
          // 补点失败交给下一轮 doOneSpin 的弹窗兜底
        }
      }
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
  estimatedTime: "约 18 分钟",
  packageName: IDOLCHAMP_PACKAGE,
} as const;
