/**
 * 任务 4：看广告获取游戏券。
 *
 * ══ 真机实测的完整流程（2026-12-18，HONOR MLY-AN00 / 1236×2664）══
 *
 *   1. 首页「今日任務」第三个图标「小游戲」
 *      → 进入 `com.tnk.gamesdk.GameShopActivity`
 *   2. 页面顶部卡片：「今日剩余游戏券  4张」
 *      下面一行按钮：「观看广告获取游戏券 (0/10)」
 *   3. 点这一行 → 先弹「正在尋找最佳廣告」→ 进入广告
 *      实测走 **Bigo Ads**：`sg.bigo.ads.api.CompanionAdActivity`
 *   4. 关闭广告（右上角 `id/inter_btn_close` / `id/bigo_ad_btn_close`）
 *   5. 弹出奖励弹窗：「广告观看完毕！」「已充值1张游戏券。」「确认」
 *   6. 点确认 → 张数 4→5、进度 (0/10)→(1/10)
 *
 * ══ 关键实现约束 ══
 *
 * - 页面是 **Jetpack Compose**：文字节点 clickable=false，
 *   点击挂在外层 View 上，必须找「包含文字的最小可点容器」。
 * - 没有任何 resource-id 可用，只能靠文字定位（简繁折叠匹配）。
 * - **完成一次 = 张数真的增加**，不是「广告关掉了」。
 *   广告关掉但没加券（例如提前点叉、广告未播完）不计数，
 *   这是用户规则 3「必须确认奖励可领取再执行领取」的落地。
 * - 广告处理全部委托 AdHandler，本模块不自己关广告，
 *   从而自动继承 75 秒预算、未知广告重启、拟人节奏与投票护栏。
 */

import type { UiNode } from "../../shared/api";
import { hanTest } from "../text/han";
import { VoteGuard } from "../safety/vote-guard";
import { AdHandler, HOST_PACKAGE, clearLeftoverAdIfPresent, leftHostApp, nodeCenter, parseUiNodes } from "./ad-handler";
import { dismissAdCooldown, dismissNoMoreAds, NO_MORE_ADS_NOTICE } from "./ad-cooldown";
import {
  isAdActivityDescription,
  NO_ADS_ERROR_MESSAGE,
  NO_ADS_RETRY_FAILED_MESSAGE,
  APP_ERROR_RETRY_FAILED_MESSAGE,
  waitForAdStartWithRetry,
} from "./ad-entry";
import { recoverHome } from "./home-cleaner";
import { AD_ACTIVITY_PATTERN } from "./ad-layers";
import {
  adFlowFinished,
  findRewardPopup,
  findTicketWatchRow,
  hasTicketDelayNotice,
  isTicketPage,
  readTicketProgress,
  ticketQuotaExhausted,
} from "./ad-reward";
import type { SkillDeps, SkillResult } from "./idolchamp-skills";

/** 小游戏商店 Activity（真机实测） */
const GAME_SHOP_ACTIVITY = /GameShopActivity/i;

/** 首页「小游戲」图标中心比例。与轮盘图标同一行，取最右一个 */
const GAME_ICON_X_RATIO = 0.812;
const GAME_ICON_Y_RATIO = 0.733;

/** 一次运行最多看几条（页面上限是 10，留一点余量给用户手动） */
const DEFAULT_MAX_ROUNDS = 10;

/** 连续几支广告没加券就停，避免在无效广告上耗光时间 */
const MAX_NO_REWARD_ADS = 3;

/**
 * 连续几支广告卡死被重启就停。
 *
 * 必须设上限：skipped 分支会 `round -= 1` 重走同一轮，
 * 若当前节点投放的广告普遍关不掉，就会无限重启循环。
 * 上限与轮盘一致（5 支，用户规则 2026-12-22 二次调整）。
 */
const MAX_STALLED_ADS = 5;

/**
 * 看广告获取游戏券。
 *
 * 每一轮：核对进度 → 点看广告 → 确认进入广告 → 关广告 →
 * 确认奖励弹窗 → 点确认 → 核对张数增加。
 */
export class GameTicketSkill {
  private readonly deps: SkillDeps;

  /** 连续「广告关掉但没加券」的次数 */
  private noRewardAds = 0;

  /** 连续「广告卡死被重启」的次数 */
  private stalledAds = 0;

  constructor(deps: SkillDeps) {
    this.deps = deps;
  }

  async run(maxRounds = DEFAULT_MAX_ROUNDS): Promise<SkillResult> {
    const { logger, humanPause, isStopped } = this.deps;
    const result: SkillResult = { completed: 0, gained: 0, aborted: false, rewardUnit: "张游戏券" };

    logger.info("ticket", "开始看广告获取游戏券", { maxRounds });
    this.emit("prepare", 0, maxRounds, "打开小游戏入口");

    /* ---- 1. 进入小游戏商店 ---- */
    const opened = await this.openGameShop();
    if (opened === "aborted") {
      result.aborted = true;
      return result;
    }
    if (!opened) {
      result.errorMessage = "没有进入小游戏页面。请让手机停在 IdolChamp 首页后再试";
      logger.error("ticket", result.errorMessage);
      return result;
    }

    let progress = readTicketProgress(await this.getNodes());
    logger.info("ticket", "游戏券初始进度", { ...progress });

    /* ---- 2. 逐轮看广告 ---- */
    let cooldownHits = 0;
    for (let round = 1; round <= maxRounds; round += 1) {
      if (isStopped()) {
        result.aborted = true;
        break;
      }

      // 今日次数已用满：正常结束，不算失败
      if (progress.done !== null && progress.limit !== null && progress.done >= progress.limit) {
        result.notice = "今日游戏券广告次数已用满";
        logger.info("ticket", result.notice, { ...progress });
        break;
      }

      this.emit("open", round, maxRounds, `第 ${round} 次 · 剩余 ${progress.left ?? "?"} 张`);

      if (await this.stopIfNoMoreAds(result, round, maxRounds)) {
        break;
      }

      const nodes = await this.getNodes();
      if (!isTicketPage(nodes)) {
        // 可能被奖励弹窗或广告残留挡住，先尝试回小游戏页
        const back = await this.returnToGameShop(round, maxRounds);
        if (back === "aborted") {
          result.aborted = true;
          break;
        }
        if (!back) {
          result.errorMessage = "没有停在小游戏页面，游戏券任务已停止";
          logger.error("ticket", result.errorMessage, { round });
          break;
        }
      }

      let row = findTicketWatchRow(await this.getNodes());
      /**
       * ══ 真机实测（2026-12-24 16:57 第 6 轮，用户截图取证）══
       * 第 5 次领奖后按钮变灰显示「距離下一條廣告還有N秒」，十几秒后
       * 自动换回「观看广告获取游戏券 (5/10)」。旧代码「查按钮」和
       * 「查冷却」是相隔 4~6 秒的两次独立 dump：查按钮那一帧还在冷却，
       * 等查冷却那一帧倒计时恰好结束、按钮已恢复 → 两边都落空 →
       * 误报「可能今日已看完」，其实还剩 5 次没看。
       * 修成重查循环（reacquireWatchRow）：最多 3 轮，期间任一帧看到
       * 按钮就继续、看到冷却就等完再重查；全部落空才放弃，且放弃前
       * 把页面真实文案记进日志——没有「今日已看完」弹窗或 10/10
       * 这类凭证，绝不下「已看完」的结论。
       */
      if (!row) {
        const retry = await this.reacquireWatchRow(round, maxRounds);
        if (retry.status === "aborted") {
          result.aborted = true;
          break;
        }
        if (retry.status === "exhausted") {
          result.notice = NO_MORE_ADS_NOTICE;
          break;
        }
        row = retry.row;
      }
      if (!row) {
        const texts = (await this.getNodes())
          .map((node) => node.text.trim())
          .filter((text) => text.length > 0)
          .slice(0, 12);
        result.notice = "小游戏页面反复找不到看广告获取游戏券入口，已停止（未见次数用尽或今日已看完凭证）";
        logger.warn("ticket", result.notice, { round, visibleTexts: texts });
        break;
      }

      const before = readTicketProgress(await this.getNodes());
      this.emit("spin", round, maxRounds, `第 ${round} 次看广告`);
      if (!(await this.tapRow(row, "看广告获取游戏券"))) {
        result.aborted = true;
        break;
      }

      /* ---- 3. 确认广告真的进来了 ---- */
      if (!(await humanPause(1_500))) {
        result.aborted = true;
        break;
      }
      const entered = await this.confirmAdEntry(round, maxRounds);
      if (entered === "aborted") {
        result.aborted = true;
        break;
      }
      if (entered === "cooldown") {
        cooldownHits += 1;
        if (cooldownHits >= 4) {
          logger.warn("ticket", "连续观看一直被拦住，游戏券先停");
          break;
        }
        round -= 1;
        continue;
      }
      if (entered === "exhausted") {
        result.notice = NO_MORE_ADS_NOTICE;
        break;
      }
      /**
       * 节点/网络异常（TLS 失败、502）：与广告源异常同语义，
       * 报 notice 放行队列，不硬中断（2027-01-02 用户确认）。
       */
      if (entered === "server-error") {
        result.notice = APP_ERROR_RETRY_FAILED_MESSAGE;
        this.emit("spin", round, maxRounds, result.notice);
        logger.warn("ticket", "应用报服务器错误，游戏券本阶段跳过", { round });
        break;
      }
      if (entered !== "ad" && entered !== "ad-vision") {
        result.errorMessage =
          entered === "no-ad" ? NO_ADS_RETRY_FAILED_MESSAGE : NO_ADS_ERROR_MESSAGE;
        this.emit("spin", round, maxRounds, result.errorMessage);
        logger.warn("ticket", "没有进入游戏券广告", { round, state: entered });
        break;
      }
      cooldownHits = 0;

      /* ---- 4. 交给统一广告处理器（75 秒预算 / 未知广告重启） ---- */
      this.emit("ad", round, maxRounds, "处理游戏券广告");
      const outcome = await this.runAd(round, maxRounds, entered === "ad-vision");

      if (outcome === "aborted") {
        result.aborted = true;
        break;
      }
      if (outcome === "exhausted") {
        result.notice = NO_MORE_ADS_NOTICE;
        break;
      }
      if (outcome === "cooldown") {
        round -= 1;
        continue;
      }
      if (outcome === "skipped") {
        // 广告卡死，处理器已按规则 2/4 重启应用并把原因写上了进度条
        this.stalledAds += 1;
        logger.warn("ticket", "这支游戏券广告卡死，处理器已重启应用", {
          round,
          stalledAds: this.stalledAds,
        });
        if (this.stalledAds >= MAX_STALLED_ADS) {
          // 同上：广告卡死都已自动重启恢复，属广告源异常，报 notice 不断队列
          result.notice = `连续 ${MAX_STALLED_ADS} 支广告卡死（已自动重启恢复），疑似广告源异常，本阶段跳过`;
          break;
        }
        // 等首页恢复后重新进小游戏页
        const recovered = await this.recoverAndReopen(round, maxRounds);
        if (recovered === "aborted") {
          result.aborted = true;
          break;
        }
        if (!recovered) {
          result.errorMessage = "重启应用后没有回到小游戏页面，请检查手机后重试";
          break;
        }
        progress = readTicketProgress(await this.getNodes());
        round -= 1;
        continue;
      }

      /* ---- 5. 确认奖励真的解锁并领取 ---- */
      const claimed = await this.claimTicket(round, maxRounds, before.left);
      if (claimed === "aborted") {
        result.aborted = true;
        break;
      }
      if (claimed > 0) {
        result.completed += 1;
        result.gained += claimed;
        this.noRewardAds = 0;
        this.stalledAds = 0;
        logger.info("ticket", "游戏券到账", {
          round,
          gained: claimed,
          total: result.gained,
        });
        this.emit("reward", round, maxRounds, `已充值 ${claimed} 张游戏券`);
      } else {
        /**
         * 用户规则（2026-12-23）：游戏券「关掉没加券」保持回退重打，
         * 但标记为**重点观察项**——实测游戏广告结束都会刷新领取页，
         * 若真的捕捉到此分支，说明不是星星那种刷新 bug，日志要写清楚
         * 便于上报（before.left 为看广告前的剩余券数）。
         */
        this.noRewardAds += 1;
        logger.warn("ticket", "⚠重点观察：广告关掉了但游戏券没有增加，本次回退重打", {
          round,
          noRewardAds: this.noRewardAds,
          ticketsBeforeLeft: before.left,
        });
        this.emit("reward", round, maxRounds, "广告已结束但未见游戏券增加");
        if (this.noRewardAds >= MAX_NO_REWARD_ADS) {
          result.notice = `连续 ${MAX_NO_REWARD_ADS} 支广告没有发放游戏券，已停止`;
          break;
        }
        // 用户规则（2026-12-23）：没到账不算看完一轮，轮次回退重打
        round -= 1;
      }

      progress = readTicketProgress(await this.getNodes());
      if (!(await humanPause(1_500))) {
        result.aborted = true;
        break;
      }
    }

    logger.info("ticket", "游戏券任务结束", {
      completed: result.completed,
      gained: result.gained,
      aborted: result.aborted,
    });
    return result;
  }

  /* ---------------------------------------------------------------------- */
  /*                              入口定位                                    */
  /* ---------------------------------------------------------------------- */

  /**
   * 打开小游戏商店。
   *
   * 与星星广告同样的教训：重启应用后首页弹层会晚几秒才出现，
   * 这时按比例点图标会落在弹层上。因此先看 Activity，
   * 没进入就清弹层再点，最多两次。
   */
  private async openGameShop(): Promise<boolean | "aborted"> {
    const { logger, humanPause, isStopped } = this.deps;

    const hosted = await this.ensureHostApp();
    if (hosted === "aborted" || hosted === false) {
      return hosted;
    }
    if (await this.isOnGameShop()) {
      logger.info("ticket", "已经在小游戏页面", { via: "activity" });
      return true;
    }

    /**
     * 残留广告清场（与星星任务同款，真机实测 2026-12-21）。
     *
     * 上一支广告超时重启后前台可能仍压着广告页，按返回键无效；
     * 直接按首页比例点图标会点在广告画面上。先交给 AdHandler 关掉。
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
      onStatus: (message) => this.deps.onProgress?.("prepare", 0, 0, message),
    });
    if (cleared === "aborted") {
      return "aborted";
    }

    /**
     * 停在别的内页时先退回首页。
     *
     * `ensureHostApp` 只看包名、不管在哪个页面。若上一支任务结束后
     * 手机停在星星商店页，这里按**首页比例**点小游戏图标就会点空
     * （与星星任务真机踩过的坑完全一样）。按返回键退内页最稳，
     * 不依赖页面文字，也不会误点内页自己的按钮。
     */
    for (let backTry = 0; backTry < 3; backTry += 1) {
      const desc = await this.deps.driver
        .getForegroundWindowDescription(this.deps.serial)
        .catch(() => "");
      if (!desc || /MainActivity/i.test(desc)) {
        break;
      }
      if (isStopped()) {
        return "aborted";
      }
      logger.info("ticket", "当前不在首页，按返回键退出内页", {
        try: backTry + 1,
        window: desc.slice(-60),
      });
      try {
        await this.deps.driver.back(this.deps.serial);
      } catch (error) {
        logger.warn("ticket", "返回键失败", {
          reason: error instanceof Error ? error.message.slice(0, 60) : "",
        });
        break;
      }
      if (!(await humanPause(1_200))) {
        return "aborted";
      }
      if (await this.isOnGameShop()) {
        logger.info("ticket", "返回后落在小游戏页面", { via: "activity" });
        return true;
      }
    }

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (isStopped()) {
        return "aborted";
      }
      let nodes = await this.getNodes();

      /**
       * 签到弹层预检（与轮盘 openRoulette 同款，真机实测 2026-12-21）。
       *
       * 重启后「今天领签到 CHAMSIM」弹层压在首页上，此时点图标会落在
       * 弹层/H5 活动页上拉起荣耀浏览器（游戏券任务真机就是这么跑飞的）。
       * 「關閉」对 swipe 式按压点击完全无响应，必须用原生 tap 关。
       */
      const popupClose = nodes.find(
        (node) =>
          node.resourceId.endsWith("iv_popup_close") ||
          node.resourceId.endsWith("tv_popup_today_not_show"),
      );
      if (popupClose) {
        const pc = nodeCenter(popupClose);
        logger.info("ticket", "首页压着签到弹层，用原生 tap 关掉再点图标", {
          x: pc.x,
          y: pc.y,
          attempt,
        });
        try {
          await this.deps.driver.tapNative(this.deps.serial, pc.x, pc.y, "dismiss-popup");
        } catch {
          // 补点失败走后面的重试路径
        }
        if (!(await humanPause(1_500))) {
          return "aborted";
        }
        nodes = await this.getNodes();
      }

      // 控件树里有「小游戲」文字时优先按文字点，比比例坐标稳
      const icon = nodes.find((node) => {
        const text = node.text.trim();
        return (text === "小游戏" || text === "小遊戲") && node.y > 0;
      });
      if (icon) {
        const container = this.clickableContainer(nodes, icon) ?? icon;
        const center = nodeCenter(container);
        logger.info("ticket", "按文字点击小游戏图标", { ...center, attempt });
        if (!(await this.deps.humanTap(center.x, center.y, "open-earn-entry"))) {
          return "aborted";
        }
      } else {
        const size = await this.screenSize();
        const x = Math.round(size.width * GAME_ICON_X_RATIO);
        const y = Math.round(size.height * GAME_ICON_Y_RATIO);
        logger.info("ticket", "按比例点击小游戏图标", { x, y, attempt });
        if (!(await this.deps.humanTap(x, y, "open-earn-entry"))) {
          return "aborted";
        }
      }

      if (!(await humanPause(2_500))) {
        return "aborted";
      }
      if (await this.isOnGameShop()) {
        return true;
      }
      if (isTicketPage(await this.getNodes())) {
        return true;
      }

      logger.warn("ticket", "没有进入小游戏页面，清理首页弹层后重试", { attempt });
      if (!(await humanPause(1_500))) {
        return "aborted";
      }
    }

    /**
     * ══ 真机实测（2026-12-29 塔1/塔2 同款链路）══
     * 广告卡死被谎报关闭后屏幕还压着外部页面，返回键退不掉、
     * 按比例点图标全是点空；旧代码两轮失败直接 return false，
     * 上层报「重启应用后没有回到小游戏页面」中断。补上真正的
     * 冷启动兜底：recoverHome（强杀 + 重启 + 等首页干净）再点一次。
     */
    if (!this.deps.screenshot) {
      return false;
    }
    logger.warn("ticket", "常规方式进不了小游戏页，冷启动应用后重试");
    const recovered = await recoverHome(
      {
        foregroundPackage: () =>
          this.deps.driver.getForegroundPackage(this.deps.serial).catch(() => null),
        foregroundWindow: () => this.deps.driver.getForegroundWindowDescription(this.deps.serial),
        bringToFront: () => this.deps.driver.bringAppToFront(this.deps.serial, HOST_PACKAGE),
        forceStopForeign: (foreign) => this.deps.driver.forceStopApp(this.deps.serial, foreign),
        restartApp: async () => {
          await this.deps.driver.forceStopApp(this.deps.serial, HOST_PACKAGE);
          await new Promise((r) => setTimeout(r, 1_200));
          await this.deps.driver.launchApp(this.deps.serial, HOST_PACKAGE);
        },
        screenshot: this.deps.screenshot,
        humanTap: this.deps.humanTap,
        humanPause,
        isStopped,
        logger,
        dumpUiXml: this.deps.dumpUiXml,
      },
      { onStatus: (message) => this.emit("prepare", 0, 0, message) },
    );
    if (recovered === "aborted") {
      return "aborted";
    }
    if (recovered !== "ok") {
      logger.error("ticket", "冷启动后首页仍未恢复，放弃进入小游戏页面");
      return false;
    }
    const size = await this.screenSize();
    const nodes = await this.getNodes();
    const textIcon = nodes.find((node) => {
      const text = node.text.trim();
      return (text === "小游戏" || text === "小遊戲") && node.y > 0;
    });
    const point = textIcon
      ? nodeCenter(this.clickableContainer(nodes, textIcon) ?? textIcon)
      : {
          x: Math.round(size.width * GAME_ICON_X_RATIO),
          y: Math.round(size.height * GAME_ICON_Y_RATIO),
        };
    logger.info("ticket", "冷启动后点击小游戏图标", { ...point });
    if (!(await this.deps.humanTap(point.x, point.y, "open-earn-entry"))) {
      return "aborted";
    }
    if (!(await humanPause(2_500))) {
      return "aborted";
    }
    if (await this.isOnGameShop()) {
      logger.info("ticket", "冷启动后重新进入小游戏页面成功");
      return true;
    }
    return isTicketPage(await this.getNodes());
  }

  /** 前台是不是小游戏商店 Activity */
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
    if (!leftHostApp(pkg)) {
      return true;
    }
    this.deps.logger.warn("ticket", "不在 IdolChamp 里，先回到应用", { pkg });
    try {
      await this.deps.driver.bringAppToFront(this.deps.serial, HOST_PACKAGE);
    } catch (error) {
      this.deps.logger.warn("ticket", "回到应用失败", {
        reason: error instanceof Error ? error.message.slice(0, 80) : "",
      });
      return false;
    }
    if (!(await this.deps.humanPause(1_500))) {
      return "aborted";
    }
    return true;
  }

  /** 不在小游戏页时尝试回去（奖励弹窗残留、广告残留等） */
  private async returnToGameShop(round: number, total: number): Promise<boolean | "aborted"> {
    this.emit("prepare", round, total, "回到小游戏页面");
    if (await this.isOnGameShop()) {
      return true;
    }
    const opened = await this.openGameShop();
    return opened;
  }

  /** 广告处理器重启应用后：等首页恢复 → 重新进小游戏页 */
  private async recoverAndReopen(round: number, total: number): Promise<boolean | "aborted"> {
    const screenshot = this.deps.screenshot;
    if (!screenshot) {
      this.deps.logger.error("ticket", "重启应用后无法检查首页（缺少截图能力）");
      return false;
    }
    this.emit("prepare", round, total, "重启后等待首页恢复");
    const recovered = await recoverHome(
      {
        foregroundPackage: () =>
          this.deps.driver.getForegroundPackage(this.deps.serial).catch(() => null),
        foregroundWindow: () => this.deps.driver.getForegroundWindowDescription(this.deps.serial),
        bringToFront: () => this.deps.driver.bringAppToFront(this.deps.serial, "com.nwz.ichampclient"),
        forceStopForeign: (foreign) => this.deps.driver.forceStopApp(this.deps.serial, foreign),
        restartApp: async () => {
          await this.deps.driver.forceStopApp(this.deps.serial, "com.nwz.ichampclient");
          await new Promise((r) => setTimeout(r, 1_200));
          await this.deps.driver.launchApp(this.deps.serial, "com.nwz.ichampclient");
        },
        screenshot,
        humanTap: this.deps.humanTap,
        humanPause: this.deps.humanPause,
        isStopped: this.deps.isStopped,
        logger: this.deps.logger,
        dumpUiXml: this.deps.dumpUiXml,
      },
      { onStatus: (message) => this.emit("prepare", round, total, message) },
    );
    if (recovered === "aborted") {
      return "aborted";
    }
    if (recovered !== "ok") {
      return false;
    }
    const opened = await this.openGameShop();
    return opened;
  }

  /* ---------------------------------------------------------------------- */
  /*                              广告与奖励                                  */
  /* ---------------------------------------------------------------------- */

  /** 点了看广告之后确认广告真的开始了 */
  private async confirmAdEntry(
    round: number,
    total: number,
  ): Promise<"ad" | "ad-vision" | "cooldown" | "exhausted" | "no-ad" | "server-error" | "aborted"> {
    try {
      const desc = await this.deps.driver.getForegroundWindowDescription(this.deps.serial);
      if (isAdActivityDescription(desc)) {
        return "ad";
      }
    } catch {
      // 读不到就继续走下面的判定
    }

    const nodes = await this.getNodes();
    const limited = await dismissNoMoreAds(nodes, this.popupDeps(round, total, "spin"));
    if (limited === "aborted") {
      return "aborted";
    }
    if (limited === "exhausted") {
      return "exhausted";
    }

    const cooled = await dismissAdCooldown(nodes, this.popupDeps(round, total, "spin"));
    if (cooled === "aborted") {
      return "aborted";
    }
    if (cooled === "waited") {
      return "cooldown";
    }

    /**
     * 广告不足按 15s/30s/60s/3m/5m 五次梯度等待后重新点行重试（用户规则 2026-12-22）。
     * retryTap 重新定位「观看广告获取游戏券」行并点击。
     */
    const entry = await waitForAdStartWithRetry(
      {
        isStopped: this.deps.isStopped,
        foregroundDescription: () =>
          this.deps.driver.getForegroundWindowDescription(this.deps.serial),
        dumpNodes: () => this.getNodes(),
        ...(this.deps.screenshot ? { screenshot: this.deps.screenshot } : {}),
        ...(this.deps.aiAdEntry ? { aiClassify: this.deps.aiAdEntry } : {}),
        humanTap: this.deps.humanTap,
        humanPause: this.deps.humanPause,
        logger: this.deps.logger,
        onStatus: (message) => this.emit("spin", round, total, message),
        /**
         * 额度用满早停（2026-12-29 事故）：到账延迟没弹窗 → 回退重打 →
         * (10/10) 灰按钮被当「广告不足」空耗十分钟。每档等待前核对
         * 按钮上的 (N/N)，用满直接 exhausted 收尾，不再空等。
         */
        quotaExhausted: async () => ticketQuotaExhausted(await this.getNodes()),
      },
      async () => {
        const again = findTicketWatchRow(await this.getNodes());
        if (!again) {
          this.deps.logger.warn("ticket", "广告不足重试时找不到看广告行", { round });
          return false;
        }
        this.deps.logger.info("ticket", "广告不足重试：重新点击看广告获取游戏券", { round });
        return this.tapRow(again, "看广告获取游戏券（重试）");
      },
    );
    if (entry.state === "aborted") {
      return "aborted";
    }
    if (entry.state === "exhausted") {
      return "exhausted";
    }
    if (entry.state === "server-error") {
      return "server-error";
    }
    if (entry.state !== "ad") {
      return "no-ad";
    }
    return entry.viaVision ? "ad-vision" : "ad";
  }

  /** 交给统一广告处理器 */
  private async runAd(round: number, total: number, viaVision = false): Promise<string> {
    const handler = new AdHandler({
      driver: this.deps.driver,
      serial: this.deps.serial,
      logger: this.deps.logger,
      dumpUiXml: this.deps.dumpUiXml,
      humanPause: this.deps.humanPause,
      isStopped: this.deps.isStopped,
      humanTap: this.deps.humanTap,
      ...(this.deps.aiLook ? { aiLook: this.deps.aiLook } : {}),
      ...(this.deps.aiQuiz ? { aiQuiz: this.deps.aiQuiz } : {}),
      ...(this.deps.aiPlayLocate ? { aiPlayLocate: this.deps.aiPlayLocate } : {}),
      ...(this.deps.aiLocateText ? { aiLocateText: this.deps.aiLocateText } : {}),
      ...(viaVision ? { adEnteredByVision: true } : {}),
      onStatus: (message) => this.emit("ad", round, total, message),
    });
    const outcome = await handler.handle();
    this.deps.logger.info("ticket", "游戏券广告处理结果", {
      round,
      outcome,
      ...handler.getStats(),
    });
    return outcome;
  }

  /**
   * 确认奖励已解锁并领取。
   *
   * ══ 规则 3 的落地 ══
   * 只有看到「广告观看完毕」弹窗，或张数确实增加，才算完成。
   * 广告刚关掉时奖励弹窗可能还没画出来，因此轮询等待而不是立刻判失败。
   *
   * @param beforeLeft 看广告之前的剩余张数，用于核对增量
   * @returns 实际增加的张数；没增加返回 0
   */
  private async claimTicket(
    round: number,
    total: number,
    beforeLeft: number | null,
  ): Promise<number | "aborted"> {
    this.emit("reward", round, total, "确认游戏券奖励");

    /** 本轮是否看到过「到账延迟」toast（2026-12-29 真机：最后一支不弹窗） */
    let sawDelayNotice = false;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (this.deps.isStopped()) {
        return "aborted";
      }
      const nodes = await this.getNodes();

      /**
       * ══ 规则 3 的硬闸 ══
       *
       * 广告流程没结束就绝不领奖。真机上出现过两种「看着像结束了其实没结束」：
       *   1. AppLovin 点叉后广告换了一段素材，Activity 仍是广告页；
       *   2. 控件树抓取成功但里面还挂着 inter_container / bigo_ad_btn_close。
       * 这两种情况下去点「确认」会点到广告内容上，直接跳浏览器。
       */
      if (!(await this.adFlowEnded(nodes))) {
        this.deps.logger.info("ticket", "广告流程尚未结束，继续等待，不领奖", { round, attempt });
        this.emit("reward", round, total, "广告尚未结束，继续等待");
        if (!(await this.deps.humanPause(2_000))) {
          return "aborted";
        }
        continue;
      }

      const popup = findRewardPopup(nodes);
      if (popup?.confirm) {
        this.deps.logger.info("ticket", "看到奖励弹窗，确认领取", {
          message: popup.message,
          amount: popup.amount,
        });
        if (!(await this.tapRow(popup.confirm, "确认游戏券奖励", "claim-reward"))) {
          return "aborted";
        }
        if (!(await this.deps.humanPause(1_800))) {
          return "aborted";
        }
        break;
      }
      /**
       * 没有弹窗，但这一帧抓到了「抽奖券到账延迟」toast——
       * 券会在几十秒后静默加上去，不用点任何东西。记下证据，
       * 后面的核对阶段据此延长等待而不是判「没到账」。
       */
      if (hasTicketDelayNotice(nodes)) {
        sawDelayNotice = true;
        this.deps.logger.info("ticket", "看到到账延迟提示，本轮转入延时核对", { round, attempt });
        this.emit("reward", round, total, "提示到账延迟，等待券自动入账");
      }
      if (!(await this.deps.humanPause(2_000))) {
        return "aborted";
      }
    }

    // 核对张数：这是「奖励真的到账」的最终证据
    const after = readTicketProgress(await this.getNodes());
    if (beforeLeft !== null && after.left !== null && after.left > beforeLeft) {
      return after.left - beforeLeft;
    }
    if (beforeLeft === null && after.done !== null && after.done > 0) {
      // 读不到看之前的张数时，退一步用「已看次数」判断，只按 1 张计
      this.deps.logger.info("ticket", "读不到看广告前的张数，按已看次数计 1 张", { ...after });
      return 1;
    }
    /**
     * ══ 真机实测（2026-12-29 17:45 第 10 轮）══
     * 到账延迟 toast 出现过、或按钮已显示 (10/10)：券大概率还在路上
     * （游戏服务端异步入账），12 秒轮询窗口太短。
     * 绝不回退重打——(10/10) 时按钮已灰，重打只会掉进「广告不足」
     * 梯度空耗（本次事故根因）。
     *
     * ══ 模拟器实测（2026-12-31，7 轮全记录）══
     * 正常发放：广告结束后 14~18 秒必到账（即时轮询就能抓到）。
     * 触发延迟提示且额度未满的 6 次里，5 分钟窗口内命中 0 次——
     * 这支广告实际是发放整体异常，只有重看下一支才拿得到券。
     * 因此额度未满时窗口缩到 90 秒（6 tick），快速转入回退重打；
     * quotaFull 时维持 5 分钟——按钮已灰无处可重打，只能等。
     */
    const quotaFull = after.done !== null && after.limit !== null && after.done >= after.limit;
    if (sawDelayNotice || quotaFull) {
      const maxTicks = quotaFull ? 20 : 6;
      this.deps.logger.info("ticket", "券未即时入账但有延迟到账证据，转入延时核对", {
        round,
        sawDelayNotice,
        quotaFull,
        waitSeconds: maxTicks * 15,
        ...after,
      });
      for (let tick = 0; tick < maxTicks; tick += 1) {
        if (this.deps.isStopped()) {
          return "aborted";
        }
        if (!(await this.deps.humanPause(15_000))) {
          return "aborted";
        }
        const late = readTicketProgress(await this.getNodes());
        if (beforeLeft !== null && late.left !== null && late.left > beforeLeft) {
          this.deps.logger.info("ticket", "延迟到账确认，张数已增加", {
            round,
            tick,
            left: late.left,
          });
          return late.left - beforeLeft;
        }
        if (
          late.done !== null &&
          after.done !== null &&
          late.done > after.done
        ) {
          this.deps.logger.info("ticket", "延迟到账确认，已看次数增加", { round, tick });
          return 1;
        }
        // 按钮回到 (N/N) 之外且张数没变 = 真没发券，再等下一 tick
      }
      this.deps.logger.warn("ticket", `等了 ${maxTicks * 15} 秒券仍未入账`, { round, quotaFull });
    }
    return 0;
  }

  /**
   * 广告流程是否真的结束了（可以进入领奖判定）。
   *
   * 与 AdHandler 用同一套判据（adFlowFinished + 统一的 Activity 正则），
   * 避免两处规则漂移导致「处理器认为还在播、技能认为已结束」。
   */
  private async adFlowEnded(nodes: UiNode[]): Promise<boolean> {
    let desc = "";
    try {
      desc = await this.deps.driver.getForegroundWindowDescription(this.deps.serial);
    } catch {
      // 读不到 Activity 时只靠控件树判断，adFlowFinished 内部已处理
    }
    return adFlowFinished(desc, nodes, AD_ACTIVITY_PATTERN);
  }

  /* ---------------------------------------------------------------------- */
  /*                                工具                                      */
  /* ---------------------------------------------------------------------- */

  private emit(stage: string, current: number, total: number, message: string): void {
    this.deps.onProgress?.(stage, current, total, message);
  }

  private async getNodes(timeoutMs = 6_000): Promise<UiNode[]> {
    try {
      const xml = await this.deps.dumpUiXml(timeoutMs);
      return xml ? parseUiNodes(xml) : [];
    } catch (error) {
      this.deps.logger.debug("ticket", "UI 树抓取失败", {
        reason: error instanceof Error ? error.message.slice(0, 60) : String(error),
      });
      return [];
    }
  }

  /** 找包含某个文字节点的最小可点容器（Compose 的点击挂在外层） */
  private clickableContainer(nodes: UiNode[], label: UiNode): UiNode | null {
    const cx = label.x + label.width / 2;
    const cy = label.y + label.height / 2;
    const containers = nodes
      .filter(
        (node) =>
          node.clickable &&
          node.enabled &&
          cx >= node.x &&
          cx <= node.x + node.width &&
          cy >= node.y &&
          cy <= node.y + node.height,
      )
      .sort((a, b) => a.width * a.height - b.width * b.height);
    return containers[0] ?? null;
  }

  /** 点一个已找到的节点，先过投票红线 */
  private async tapRow(
    node: UiNode,
    label: string,
    purpose: "watch-ad" | "claim-reward" | "open-earn-entry" = "watch-ad",
  ): Promise<boolean> {
    const decision = VoteGuard.checkNode(node, "app");
    if (!decision.allowed && decision.rule === "blacklist") {
      this.deps.logger.error("ticket", "护栏拒绝点击（命中投票黑名单）", {
        label,
        reason: decision.reason,
      });
      return false;
    }
    const center = nodeCenter(node);
    this.deps.logger.info("ticket", `点击${label}`, center);
    return this.deps.humanTap(center.x, center.y, purpose);
  }

  private popupDeps(round: number, total: number, stage: string) {
    return {
      humanTap: this.deps.humanTap,
      humanPause: this.deps.humanPause,
      isStopped: this.deps.isStopped,
      logger: this.deps.logger,
      onStatus: (message: string) => this.emit(stage, round, total, message),
    };
  }

  private async stopIfNoMoreAds(
    result: SkillResult,
    round: number,
    total: number,
  ): Promise<boolean> {
    const limited = await dismissNoMoreAds(await this.getNodes(), this.popupDeps(round, total, "spin"));
    if (limited === "aborted") {
      result.aborted = true;
      return true;
    }
    if (limited === "exhausted") {
      result.notice = NO_MORE_ADS_NOTICE;
      return true;
    }
    return false;
  }

  private async waitCooldown(round: number, total: number): Promise<"none" | "waited" | "aborted"> {
    return dismissAdCooldown(await this.getNodes(), this.popupDeps(round, total, "spin"));
  }

  /**
   * 找不到「观看广告获取游戏券」按钮时的重查循环。
   *
   * 旧实现「查一次按钮 + 查一次冷却」两次 dump 相隔数秒，冷却帧和
   * 按钮恢复帧错开就两头落空，误报「今日已看完」（2026-12-24 真机）。
   * 现在把两件事放进同一个「取帧 → 判按钮 → 判弹窗 → 判冷却」循环：
   * 每轮重新抓一帧控件树，按钮出现即返回；额度用完弹窗即 exhausted；
   * 冷却倒计时则原地等完再抓新帧重查。3 轮都落空返回 missing，
   * 由调用方记日志放弃——绝不替 App 下「已看完」的结论。
   */
  private async reacquireWatchRow(
    round: number,
    total: number,
  ): Promise<{ status: "found" | "aborted" | "exhausted" | "missing"; row: UiNode | null }> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.deps.isStopped()) {
        return { status: "aborted", row: null };
      }
      // 冷却一般十几秒，先等一小段再抓帧，给按钮恢复留时间
      if (!(await this.deps.humanPause(2_500))) {
        return { status: "aborted", row: null };
      }
      const nodes = await this.getNodes();
      if (nodes.length === 0) {
        // dump 失败/动画页空树：不能拿空树当「没有入口」，等下一帧
        this.deps.logger.info("ticket", "重查时控件树为空，本帧不作数，继续等", {
          round,
          attempt,
        });
        continue;
      }
      const again = findTicketWatchRow(nodes);
      if (again) {
        this.deps.logger.info("ticket", "重查后找到了看广告入口，继续", { round, attempt });
        return { status: "found", row: again };
      }
      const limited = await dismissNoMoreAds(nodes, this.popupDeps(round, total, "spin"));
      if (limited === "aborted") {
        return { status: "aborted", row: null };
      }
      if (limited === "exhausted") {
        return { status: "exhausted", row: null };
      }
      const cooled = await dismissAdCooldown(nodes, this.popupDeps(round, total, "spin"));
      if (cooled === "aborted") {
        return { status: "aborted", row: null };
      }
      if (cooled === "waited") {
        // 冷却等完，立刻再抓一帧：按钮多半已经恢复
        const after = findTicketWatchRow(await this.getNodes());
        if (after) {
          return { status: "found", row: after };
        }
      }
    }
    return { status: "missing", row: null };
  }

  /** 屏幕尺寸：优先截图实际尺寸，退回控件树边界 */
  private async screenSize(): Promise<{ width: number; height: number }> {
    if (this.deps.screenshot) {
      try {
        const buffer = await this.deps.screenshot();
        if (buffer.length > 24 && buffer[0] === 0x89) {
          const width = buffer.readUInt32BE(16);
          const height = buffer.readUInt32BE(20);
          if (width > 100 && height > 100) {
            return { width, height };
          }
        }
      } catch {
        // 截图失败就用下面的兜底
      }
    }
    try {
      const spec = await this.deps.driver.getSpec(this.deps.serial);
      if (spec.width > 0 && spec.height > 0) {
        return { width: spec.width, height: spec.height };
      }
    } catch {
      // 读不到就用实测机型的默认值
    }
    return { width: 1236, height: 2664 };
  }
}

/** 技能元信息里的 id，供 task-runner 分派 */
export const GAME_TICKET_SKILL_ID = "idolchamp.game-ticket";

/** 判断文本是不是小游戏入口（供测试与入口定位共用） */
export function isGameIconLabel(text: string): boolean {
  return hanTest(/^小[游遊][戏戲]$/, text.trim());
}
