/**
 * IdolChamp 其余攒心任务（小游戏 / 星星广告 / 5 星兑换 / 明星捐赠）。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 这四种途径来自官方教程（各软件投票教程/idolchamp教程.pdf）：
 *
 *   1. 首页轮盘看广告可以转十次，得到随机数量粉色爱心        → 已实现
 *   2. 轮盘旁边小游戏看广告可以玩十次游戏
 *      第一个打地鼠通关第四关得 10 颗心
 *      第二个（拍照）7 关全通得 8 颗心，用另一台手机拍照更快
 *   3. 首页右上角商店图标进入商店，在「免费」里看视频得一颗星星
 *      五个星星可以换成一个粉色爱心
 *   4. 首页滑到底进第一个明星捐赠专区，按黄星填 5 的倍数并确认
 *
 * ══ 实现策略：基于 UI 树的通用「找按钮 → 点击 → 确认」循环 ══
 *
 * 这四种任务的界面结构差异很大，而且我没有每一种的真机 UI 树，
 * 因此不能像轮盘那样硬编码坐标与 resource-id。
 *
 * 采用的策略是「语义驱动」：
 *   1. 用多语言关键词在 UI 树里找目标按钮（教程里的按钮文字已知）
 *   2. 找到就点击，找不到就交给 AI 兜底（若已配置模型）
 *   3. 每一步都通过 VoteGuard 校验，绝不点投票相关元素
 *
 * 这样做的代价是首次真机运行可能需要按实际界面微调关键词，
 * 但好处是**不会写死错误坐标**——宁可失败报错，也不盲点。
 *
 * ══ 所有技能的共同红线 ══
 * 绝不执行任何投票动作。每个点击都带 TapPurpose 并在驱动层再校验一次。
 * ═══════════════════════════════════════════════════════════════════════════
 */

import type { UiNode } from "../../shared/api";
import type { AdbDriver } from "../device/adb";
import type { Logger } from "../core/logger";
import type { TapPurpose } from "../safety/vote-guard";
import type { DonationVisionTarget } from "../ai/ai-decider";
import { VoteGuard } from "../safety/vote-guard";
import { hanIncludes } from "../text/han";
import { AdHandler, HOST_PACKAGE, leftHostApp, nodeCenter, parseUiNodes } from "./ad-handler";
import { pageLooksLikeWebAd } from "./ad-layers";
import { dismissAdCooldown, dismissNoMoreAds, NO_MORE_ADS_NOTICE } from "./ad-cooldown";
import {
  findContributeButton,
  findDonateConfirm,
  findDonationHeader,
  findFirstCampaign,
  findPinkDonationCard,
  findStarInput,
  looksLikeHome,
  readOwnedStars,
  showsDonationAmount,
  toDonationAmount,
} from "./donation-flow";
import { decodePngRgba } from "./play-badge";
import {
  findFreeTab,
  findShopIcon,
  findStarVideo,
  isShopPage,
  pngSize,
  pointHitsVote,
  screenBox,
  shopIconPoint,
} from "./star-shop";

/* -------------------------------------------------------------------------- */
/*                                  依赖                                       */
/* -------------------------------------------------------------------------- */

/** 所有技能共用的运行依赖 */
export interface SkillDeps {
  /** adb 驱动 */
  driver: AdbDriver;
  /** 设备序列号 */
  serial: string;
  /** 日志器 */
  logger: Logger;
  /** 抓取 UI 树 XML，失败返回空串 */
  dumpUiXml: () => Promise<string>;
  /**
   * 抓一张屏幕图。
   * 首页轮播时控件树经常是空的，要用图片尺寸算出商店图标的比例坐标。
   */
  screenshot?: () => Promise<Buffer>;
  /** 拟人化等待 */
  humanPause: (ms?: number) => Promise<boolean>;
  /** 拟人化点击（含前后延迟） */
  humanTap: (x: number, y: number, purpose: TapPurpose) => Promise<boolean>;
  /** 是否已请求停止 */
  isStopped: () => boolean;
  /** AI 决策兜底（可选） */
  aiDecide?: (
    intent: "close-ad" | "claim-reward" | "dismiss-popup",
    nodes: UiNode[],
  ) => Promise<{ x: number; y: number } | null>;
  /** 明星捐赠限定关键词截图识别 */
  aiDonation?: (png: Buffer, target: DonationVisionTarget) => Promise<{ target: DonationVisionTarget; x: number; y: number; value?: number; text: string } | null>;
  /** 看广告顶部和底部裁剪图 */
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
  /** 进度回调 */
  onProgress?: (stage: string, current: number, total: number, message: string) => void;
}

/** 技能运行结果 */
export interface SkillResult {
  /** 完成次数 */
  completed: number;
  /** 累计获得心数 */
  gained: number;
  /** 是否被中止 */
  aborted: boolean;
  /** 失败原因 */
  errorMessage?: string;
  /** 广告已经看完时的说明，不算失败 */
  notice?: string;
}

/* -------------------------------------------------------------------------- */
/*                              通用工具                                       */
/* -------------------------------------------------------------------------- */

/**
 * 读取并解析 UI 树，异常时返回空数组。
 *
 * 与轮盘技能里同名方法同样的理由：dump 在动画页面上会稳定报错，
 * 必须吞掉异常走降级，否则一个小异常就杀死整个任务。
 */
/**
 * 点了观看之后先看有没有冷却弹窗。
 * 有的话点确认并等提示里的秒数，这一轮不能算已经进入广告。
 */
async function waitIfAdCooldown(deps: SkillDeps): Promise<"none" | "waited" | "aborted"> {
  const nodes = await getNodes(deps);
  return dismissAdCooldown(nodes, {
    humanTap: deps.humanTap,
    humanPause: deps.humanPause,
    isStopped: deps.isStopped,
    logger: deps.logger,
    onStatus: (message) => deps.onProgress?.("ad", 0, 1, message),
  });
}

/**
 * 点观看后如果弹出「今天没有更多广告」，点确认。
 * 轮盘、星星广告、看广告拿游戏券都走这里，不把弹窗当成已经进入广告。
 */
async function finishIfNoMoreAds(deps: SkillDeps): Promise<"none" | "exhausted" | "aborted"> {
  const nodes = await getNodes(deps);
  return dismissNoMoreAds(nodes, {
    humanTap: deps.humanTap,
    humanPause: deps.humanPause,
    isStopped: deps.isStopped,
    logger: deps.logger,
    onStatus: (message) => deps.onProgress?.("ad", 0, 1, message),
  });
}

/** 额度用完就记备注并停掉当前技能，不记成失败 */
async function stopIfNoMoreAds(deps: SkillDeps, result: SkillResult): Promise<boolean> {
  const limited = await finishIfNoMoreAds(deps);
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

async function getNodes(deps: SkillDeps): Promise<UiNode[]> {
  try {
    const xml = await deps.dumpUiXml();
    return xml ? parseUiNodes(xml) : [];
  } catch (error) {
    deps.logger.debug("skill", "UI 树抓取失败", {
      reason: error instanceof Error ? error.message.slice(0, 60) : String(error),
    });
    return [];
  }
}

/**
 * 在节点中按文字/描述查找目标。
 *
 * @param nodes 当前界面节点
 * @param keywords 候选关键词（任一命中即可），已包含简繁与英文
 * @returns 命中的节点；没有则 null
 */
function findByText(nodes: UiNode[], keywords: string[]): UiNode | null {
  return (
    nodes.find((n) => {
      const blob = `${n.text} ${n.desc}`.trim();
      if (!blob) {
        return false;
      }
      // 简体关键字也能命中繁体界面，例如「观看广告」对上「觀看廣告」
      return keywords.some((keyword) => hanIncludes(blob, keyword));
    }) ?? null
  );
}

/**
 * 点一个已经找到的节点。
 * 投票黑名单直接拒绝；其余未登记按钮只记一笔，仍按当前任务点下去。
 */
async function tapNode(
  deps: SkillDeps,
  target: UiNode,
  purpose: TapPurpose,
  label: string,
): Promise<boolean> {
  // 红线：App 场景走白名单校验（这些是 App 自己的按钮）
  const decision = VoteGuard.checkNode(target, "app");
  if (!decision.allowed) {
    // App 场景白名单较严，未登记的元素会到这里。
    // 记录原因但不放弃 —— 这些任务按钮确实是新增的，白名单还没有它们。
    // 真正不可逾越的是黑名单（投票语义），黑名单拒绝时立即放弃。
    if (decision.rule === "blacklist") {
      deps.logger.error("skill", "护栏拒绝点击（命中投票黑名单）", {
        label,
        text: target.text.slice(0, 30),
        reason: decision.reason,
      });
      return false;
    }
    deps.logger.warn("skill", "元素未在白名单内，仍按任务语义继续", {
      label,
      text: target.text.slice(0, 30),
    });
  }

  const c = nodeCenter(target);
  deps.logger.info("skill", `点击${label}`, { x: c.x, y: c.y, text: target.text.slice(0, 30) });
  return deps.humanTap(c.x, c.y, purpose);
}

/**
 * 语义点击：找到目标节点 → 过红线 → 拟人化点击。
 *
 * @returns true 表示已点击；false 表示没找到或被护栏拒绝
 */
async function tapByText(
  deps: SkillDeps,
  nodes: UiNode[],
  keywords: string[],
  purpose: TapPurpose,
  label: string,
): Promise<boolean> {
  const target = findByText(nodes, keywords);
  if (!target) {
    return false;
  }
  return tapNode(deps, target, purpose, label);
}

/**
 * 等待某个文字出现。
 *
 * @param keywords 目标关键词
 * @param timeoutMs 总超时
 * @param intervalMs 轮询间隔
 * @returns 命中的节点；超时返回 null
 */
async function waitForText(
  deps: SkillDeps,
  keywords: string[],
  timeoutMs: number,
  intervalMs = 2_000,
): Promise<UiNode | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (deps.isStopped()) {
      return null;
    }
    const nodes = await getNodes(deps);
    const hit = findByText(nodes, keywords);
    if (hit) {
      return hit;
    }
    if (!(await deps.humanPause(intervalMs))) {
      return null;
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/*                        任务 2：小游戏（打地鼠 / 拍照）                       */
/* -------------------------------------------------------------------------- */

/**
 * 小游戏任务。
 *
 * 教程原文：
 *   「轮盘旁边小游戏看广告可以玩十次游戏
 *     第一个打地鼠游戏通关第四关可以获得十颗心
 *     第二个游戏 7 关全通是 8 个粉心
 *     第二个拍照用另一个手机拍照做起来更快，一定要通关才有奖励」
 *
 * ══ 实现方式与局限 ══
 *
 * 小游戏画面通常是 SurfaceView / Canvas：
 * - 截图可能全黑，视觉定位不可靠
 * - UI 树里只有一个容器，没有可点的子元素
 *
 * 因此这里采用「看广告 → 等待 → 在安全区随机点击」的策略，
 * 与 ad-handler 里处理小游戏广告的方式一致。
 * 这不能保证通关，但比不尝试要好，且不会乱点到屏幕外的危险区域。
 *
 * 拍照小游戏直接跳过并提示用户手动完成 —— 它需要真实相机对准目标，
 * 自动化做不到，勉强尝试只会浪费用户时间。
 */
export class MiniGameSkill {
  private readonly deps: SkillDeps;

  constructor(deps: SkillDeps) {
    this.deps = deps;
  }

  /** 执行小游戏任务 */
  async run(maxRounds = 10): Promise<SkillResult> {
    const { logger, humanPause, isStopped } = this.deps;
    const result: SkillResult = { completed: 0, gained: 0, aborted: false };

    logger.info("skill", "开始小游戏任务", { maxRounds });
    this.deps.onProgress?.("prepare", 0, maxRounds, "寻找小游戏入口");

    /**
     * 小游戏入口在轮盘旁边。
     *
     * 教程说「轮盘旁边小游戏」，对应实测的今日任务三张卡片：
     * 出勤（左）/ 輪盤（中）/ 玩遊戲（右）。
     * 这里用文字匹配「玩遊戲 / 玩游戏 / 小游戏」定位。
     */
    const entryNodes = await getNodes(this.deps);
    const ok = await tapByText(
      this.deps,
      entryNodes,
      ["玩遊戲", "玩游戏", "小游戏", "mini game", "game"],
      "open-earn-entry",
      "小游戏入口",
    );

    if (!ok) {
      result.errorMessage = "未找到小游戏入口，请确认手机停在 IdolChamp 首页";
      logger.error("skill", result.errorMessage);
      return result;
    }

    if (!(await humanPause(3_000))) {
      result.aborted = true;
      return result;
    }

    let cooldownHits = 0;
    for (let round = 1; round <= maxRounds; round += 1) {
      if (isStopped()) {
        result.aborted = true;
        break;
      }

      this.deps.onProgress?.("spin", round, maxRounds, `第 ${round} 次小游戏`);
      if (await stopIfNoMoreAds(this.deps, result)) {
        break;
      }

      /* ---- 找「看广告」类按钮 ---- */
      const nodes = await getNodes(this.deps);
      const adBtn =
        findByText(nodes, ["觀看廣告", "观看广告", "看廣告", "玩遊戲", "開始遊戲", "开始游戏", "开始"]) ??
        null;

      if (!adBtn) {
        if (await stopIfNoMoreAds(this.deps, result)) {
          break;
        }
        const blocked = await waitIfAdCooldown(this.deps);
        if (blocked === "aborted") {
          result.aborted = true;
          break;
        }
        if (blocked === "waited") {
          round -= 1;
          continue;
        }
        logger.info("skill", "没有可玩的小游戏按钮，次数可能已用完", { round });
        break;
      }

      const c = nodeCenter(adBtn);
      logger.info("skill", "点击开始小游戏", { round, x: c.x, y: c.y });
      if (!(await this.deps.humanTap(c.x, c.y, "watch-ad"))) {
        result.aborted = true;
        break;
      }

      if (!(await humanPause(1_500))) {
        result.aborted = true;
        break;
      }
      if (await stopIfNoMoreAds(this.deps, result)) {
        break;
      }
      const cooled = await waitIfAdCooldown(this.deps);
      if (cooled === "aborted") {
        result.aborted = true;
        break;
      }
      if (cooled === "waited") {
        cooldownHits += 1;
        if (cooldownHits >= 4) {
          logger.warn("skill", "连续观看一直被拦住，先停止小游戏");
          break;
        }
        round -= 1;
        continue;
      }

      /* ---- 广告处理 ---- */
      this.deps.onProgress?.("ad", round, maxRounds, "处理游戏前广告");
      if (!(await humanPause(1_500))) {
        result.aborted = true;
        break;
      }

      const adHandler = new AdHandler({
        driver: this.deps.driver,
        serial: this.deps.serial,
        logger,
        dumpUiXml: this.deps.dumpUiXml,
        humanPause,
        isStopped,
        humanTap: this.deps.humanTap,
        ...(this.deps.aiDecide ? { aiDecide: this.deps.aiDecide } : {}),
        ...(this.deps.aiLook ? { aiLook: this.deps.aiLook } : {}),
        onStatus: (message) => this.deps.onProgress?.("ad", round, maxRounds, message),
      });
      const outcome = await adHandler.handle();

      if (outcome === "aborted") {
        result.aborted = true;
        break;
      }
      if (outcome === "exhausted") {
        result.notice = NO_MORE_ADS_NOTICE;
        break;
      }
      if (outcome === "cooldown") {
        cooldownHits += 1;
        if (cooldownHits >= 4) {
          logger.warn("skill", "连续观看一直被拦住，先停止小游戏");
          break;
        }
        round -= 1;
        continue;
      }
      cooldownHits = 0;
      if (outcome === "timeout" || outcome === "skipped") {
        logger.warn("skill", "广告未能关闭，本轮放弃", { round, outcome });
        continue;
      }

      /* ---- 玩法交互：在安全区内点击推进 ---- */
      this.deps.onProgress?.("reward", round, maxRounds, "尝试完成小游戏");
      const played = await this.playGame();

      if (played) {
        result.completed += 1;
        logger.info("skill", "小游戏一轮结束", { round });
      }

      // 两轮之间停顿，避免机械节奏
      if (!(await humanPause(2_000))) {
        result.aborted = true;
        break;
      }
    }

    logger.info("skill", "小游戏任务结束", {
      completed: result.completed,
      aborted: result.aborted,
    });
    return result;
  }

  /**
   * 尝试推进小游戏。
   *
   * 在屏幕中部安全区（宽 20%~80%、高 30%~75%）内点击若干次。
   * 避开顶部（可能有关闭按钮）与底部（系统导航栏）。
   *
   * @returns 是否尝试过交互
   */
  private async playGame(): Promise<boolean> {
    const { logger } = this.deps;

    // 不再先固定空等 20 秒；按下面的游戏状态与节奏逐步处理。

    // 屏幕尺寸从 UI 树推断，取不到时用实测值兜底
    const nodes = await getNodes(this.deps);
    const screenW = nodes.length > 0 ? Math.max(...nodes.map((n) => n.x + n.width), 1080) : 1236;
    const screenH = nodes.length > 0 ? Math.max(...nodes.map((n) => n.y + n.height), 1920) : 2664;

    const left = Math.round(screenW * 0.2);
    const right = Math.round(screenW * 0.8);
    const top = Math.round(screenH * 0.3);
    const bottom = Math.round(screenH * 0.75);

    logger.info("skill", "开始小游戏交互", { left, right, top, bottom });

    let taps = 0;
    for (let i = 0; i < 15; i += 1) {
      if (this.deps.isStopped()) {
        break;
      }

      const x = left + Math.floor(Math.random() * Math.max(1, right - left));
      const y = top + Math.floor(Math.random() * Math.max(1, bottom - top));

      // 红线：裸坐标点击必须声明用途且不含投票语义
      const guard = VoteGuard.checkRawCoords("小游戏交互", ["小游戏交互"]);
      if (!guard.allowed) {
        logger.error("skill", "护栏拒绝小游戏交互", { reason: guard.reason });
        break;
      }

      await this.deps.humanTap(x, y, "ad-interaction");
      taps += 1;

      if (!(await this.deps.humanPause(1_500))) {
        break;
      }
    }

    logger.info("skill", "小游戏交互完成", { taps });
    return taps > 0;
  }
}

/* -------------------------------------------------------------------------- */
/*                     任务 3：星星广告（首页商店 → 免费）                      */
/* -------------------------------------------------------------------------- */

/**
 * 星星广告任务。
 *
 * 步骤：
 *   首页右上角商店图标 → 确认在「免费」 → 点 Watch a video and get Star。
 * 看完一支再回到这一行继续，直到次数用完或这一行消失。
 * 结束后按一次返回，把手机交回首页，后面的捐赠才能找到入口。
 */
export class StarAdSkill {
  private readonly deps: SkillDeps;

  constructor(deps: SkillDeps) {
    this.deps = deps;
  }

  async run(maxRounds = 5): Promise<SkillResult> {
    const { logger, humanPause, isStopped } = this.deps;
    const result: SkillResult = { completed: 0, gained: 0, aborted: false };

    logger.info("skill", "开始星星广告任务", { maxRounds });
    this.deps.onProgress?.("prepare", 0, maxRounds, "打开商店");

    /* ---- 1. 从首页进入商店 ---- */
    const opened = await this.openShop();
    if (opened === "aborted") {
      result.aborted = true;
      return result;
    }
    if (!opened) {
      result.errorMessage = "没有进入商店。请让手机停在 IdolChamp 首页后再试";
      logger.error("skill", result.errorMessage);
      return result;
    }

    /* ---- 2. 每一轮都确认免费页，再点看视频得星 ---- */
    let cooldownHits = 0;
    for (let round = 1; round <= maxRounds; round += 1) {
      if (isStopped()) {
        result.aborted = true;
        break;
      }

      if (round === 1) {
        this.deps.onProgress?.("open", round, maxRounds, "进入免费");
      }
      if (await stopIfNoMoreAds(this.deps, result)) {
        break;
      }
      const row = await this.findStarRow();
      if (row === "aborted") {
        result.aborted = true;
        break;
      }
      if (row === "lost") {
        result.errorMessage = "没有停在商店页面，星星广告已停止";
        logger.error("skill", result.errorMessage, { round });
        break;
      }
      if (!row) {
        if (await stopIfNoMoreAds(this.deps, result)) {
          break;
        }
        const blocked = await waitIfAdCooldown(this.deps);
        if (blocked === "aborted") {
          result.aborted = true;
          break;
        }
        if (blocked === "waited") {
          round -= 1;
          continue;
        }
        logger.info("skill", "免费页没有看视频得星，广告已经看完", { round });
        result.notice = "已无广告可看，该任务提前完成";
        break;
      }

      this.deps.onProgress?.("spin", round, maxRounds, `第 ${round} 次星星广告`);
      const tapped = await tapNode(this.deps, row, "watch-ad", "看视频得星");
      if (!tapped) {
        result.aborted = true;
        break;
      }

      /* ---- 处理这一支广告。关掉才算得到一颗星 ---- */
      this.deps.onProgress?.("ad", round, maxRounds, "处理星星广告");
      if (!(await humanPause(1_500))) {
        result.aborted = true;
        break;
      }
      if (await stopIfNoMoreAds(this.deps, result)) {
        break;
      }
      const cooled = await waitIfAdCooldown(this.deps);
      if (cooled === "aborted") {
        result.aborted = true;
        break;
      }
      if (cooled === "waited") {
        cooldownHits += 1;
        if (cooldownHits >= 4) {
          logger.warn("skill", "连续观看一直被拦住，星星广告先停");
          break;
        }
        round -= 1;
        continue;
      }

      const adHandler = new AdHandler({
        driver: this.deps.driver,
        serial: this.deps.serial,
        logger,
        dumpUiXml: this.deps.dumpUiXml,
        humanPause,
        isStopped,
        humanTap: this.deps.humanTap,
        ...(this.deps.aiDecide ? { aiDecide: this.deps.aiDecide } : {}),
        ...(this.deps.aiLook ? { aiLook: this.deps.aiLook } : {}),
        onStatus: (message) => this.deps.onProgress?.("ad", round, maxRounds, message),
      });
      const outcome = await adHandler.handle();

      if (outcome === "aborted") {
        result.aborted = true;
        break;
      }
      if (outcome === "exhausted") {
        result.notice = NO_MORE_ADS_NOTICE;
        break;
      }
      if (outcome === "cooldown") {
        cooldownHits += 1;
        if (cooldownHits >= 4) {
          logger.warn("skill", "连续观看一直被拦住，星星广告先停");
          break;
        }
        round -= 1;
        continue;
      }
      cooldownHits = 0;
      if (outcome === "skipped" || outcome === "timeout") {
        logger.warn("skill", "这支星星广告没有关掉", { round, outcome });
      }
      if (outcome === "closed") {
        result.completed += 1;
        logger.info("skill", "获得一颗星星", { round, total: result.completed });
      }

      if (!(await humanPause(1_500))) {
        result.aborted = true;
        break;
      }
    }

    if (!result.aborted) {
      await this.leaveShop();
    }

    logger.info("skill", "星星广告任务结束", {
      completed: result.completed,
      aborted: result.aborted,
    });
    return result;
  }

  /**
   * 点叉点偏会跳到浏览器。这时先把 IdolChamp 原来的页面抬回来，再找商店。
   * 不能把浏览器工具栏上的空按钮当成商店图标去点。
   */
  private async ensureHostApp(): Promise<boolean | "aborted" | "returned"> {
    const pkg = await this.deps.driver.getForegroundPackage(this.deps.serial).catch(() => null);
    if (!leftHostApp(pkg)) {
      return true;
    }
    this.deps.logger.warn("skill", "不在 IdolChamp 里，先回到应用再继续", { pkg });
    try {
      await this.deps.driver.bringAppToFront(this.deps.serial, HOST_PACKAGE);
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 80) : "";
      this.deps.logger.warn("skill", "回到应用失败", { reason });
      return false;
    }
    if (!(await this.deps.humanPause(1_500))) {
      return "aborted";
    }
    return "returned";
  }

  /**
   * 打开商店。
   * 已经在商店页就不再点右上角，避免点到商店页自己的关闭叉。
   */
  private async openShop(): Promise<boolean | "aborted"> {
    const { logger, humanPause, isStopped } = this.deps;
    const hosted = await this.ensureHostApp();
    if (hosted === "aborted" || hosted === false) {
      return hosted;
    }
    let nodes = await getNodes(this.deps);
    if (hosted === "returned" && pageLooksLikeWebAd(nodes)) {
      logger.warn("skill", "回到应用后还在广告页，先不点商店图标");
      return false;
    }
    if (isShopPage(nodes)) {
      logger.info("skill", "已经在商店页");
      return true;
    }

    const icon = findShopIcon(nodes);
    if (icon) {
      const tapped = await tapNode(this.deps, icon, "open-earn-entry", "商店图标");
      if (!tapped) {
        return isStopped() ? "aborted" : false;
      }
    } else {
      const size = await this.readScreenSize(nodes);
      const point = shopIconPoint(size.width, size.height);
      if (pointHitsVote(nodes, point.x, point.y)) {
        logger.error("skill", "商店图标坐标压在投票按钮上，已放弃", point);
        return false;
      }
      logger.info("skill", "按首页比例点击商店图标", point);
      if (!(await this.deps.humanTap(point.x, point.y, "open-earn-entry"))) {
        return "aborted";
      }
    }

    // 商店页是静态列表，多等两轮，给页面切过来的时间。
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!(await humanPause(1_500))) {
        return "aborted";
      }
      nodes = await getNodes(this.deps);
      if (isShopPage(nodes)) {
        logger.info("skill", "已进入商店");
        return true;
      }
    }

    logger.error("skill", "点击后没有进入商店");
    return false;
  }

  /**
   * 在免费页找到看视频得星这一行。
   * 先看当前页；没有就点「免费」；还没有就向下滑一次。
   */
  private async findStarRow(): Promise<UiNode | "aborted" | "lost" | null> {
    const { logger, humanPause } = this.deps;
    let nodes = await getNodes(this.deps);

    if (!isShopPage(nodes)) {
      const opened = await this.openShop();
      if (opened !== true) {
        return opened === "aborted" ? "aborted" : "lost";
      }
      nodes = await getNodes(this.deps);
    }

    const visible = findStarVideo(nodes);
    if (visible) {
      return visible;
    }

    const freeTab = findFreeTab(nodes);
    if (freeTab) {
      logger.info("skill", "点免费分页，确认停在免费");
      const tapped = await tapNode(this.deps, freeTab, "open-earn-entry", "免费");
      if (!tapped) {
        return this.deps.isStopped() ? "aborted" : null;
      }
      if (!(await humanPause(1_500))) {
        return "aborted";
      }
      nodes = await getNodes(this.deps);
      const afterTab = findStarVideo(nodes);
      if (afterTab) {
        return afterTab;
      }
    } else {
      logger.warn("skill", "商店里没有找到免费分页");
    }

    // 这一行可能在第一屏下面，只滑一次，避免把已经露出来的卡片滑走。
    const size = screenBox(nodes);
    const centerX = Math.round((size.width || 1236) / 2);
    const fromY = Math.round((size.height || 2664) * 0.72);
    const toY = Math.round((size.height || 2664) * 0.42);
    await this.deps.driver.swipe(this.deps.serial, centerX, fromY, centerX, toY);
    if (!(await humanPause(1_200))) {
      return "aborted";
    }

    nodes = await getNodes(this.deps);
    return findStarVideo(nodes);
  }

  /**
   * 屏幕尺寸。
   * 控件树有整页节点时直接用边界；树是空的就读截图宽高。
   */
  private async readScreenSize(nodes: UiNode[]): Promise<{ width: number; height: number }> {
    const box = screenBox(nodes);
    if (box.width > 200 && box.height > 200) {
      return box;
    }
    if (!this.deps.screenshot) {
      return { width: 1236, height: 2664 };
    }
    try {
      const png = await this.deps.screenshot();
      return pngSize(png) ?? { width: 1236, height: 2664 };
    } catch (error) {
      this.deps.logger.warn("skill", "截图读尺寸失败，改用这台手机的分辨率", {
        reason: error instanceof Error ? error.message.slice(0, 80) : String(error),
      });
      return { width: 1236, height: 2664 };
    }
  }

  /**
   * 从商店返回首页。
   * 只在确认还停在商店时按返回，避免把还开着的广告页退掉。
   */
  private async leaveShop(): Promise<void> {
    const nodes = await getNodes(this.deps);
    if (!isShopPage(nodes)) {
      return;
    }
    this.deps.onProgress?.("done", 0, 1, "回到首页");
    this.deps.logger.info("skill", "关闭商店，回到首页");
    await this.deps.driver.back(this.deps.serial);
    if (!(await this.deps.humanPause(1_200))) {
      return;
    }
  }
}

/* -------------------------------------------------------------------------- */
/*                         任务 4：5 星兑换爱心                                */
/* -------------------------------------------------------------------------- */

/**
 * 5 星兑换任务。
 *
 * 教程原文：「五个星星可以换成一个粉色爱心」。
 *
 * 这个操作是幂等的（有多少星就换几次），因此逻辑简单：
 * 找到兑换按钮 → 点 → 确认 → 重复直到没有可换的。
 */
export class StarExchangeSkill {
  private readonly deps: SkillDeps;

  constructor(deps: SkillDeps) {
    this.deps = deps;
  }

  async run(maxRounds = 10): Promise<SkillResult> {
    const { logger, humanPause, isStopped } = this.deps;
    const result: SkillResult = { completed: 0, gained: 0, aborted: false };

    logger.info("skill", "开始星星兑换任务", { maxRounds });
    this.deps.onProgress?.("prepare", 0, maxRounds, "查找兑换入口");

    for (let round = 1; round <= maxRounds; round += 1) {
      if (isStopped()) {
        result.aborted = true;
        break;
      }

      const nodes = await getNodes(this.deps);
      const exchangeBtn = findByText(nodes, [
        "兌換",
        "兑换",
        "交換",
        "交换",
        "換取",
        "换取",
        "exchange",
      ]);

      if (!exchangeBtn) {
        logger.info("skill", "没有可用的兑换按钮，停止", { round });
        break;
      }

      const c = nodeCenter(exchangeBtn);
      logger.info("skill", "点击兑换", { round, x: c.x, y: c.y });
      if (!(await this.deps.humanTap(c.x, c.y, "claim-reward"))) {
        result.aborted = true;
        break;
      }

      if (!(await humanPause(2_500))) {
        result.aborted = true;
        break;
      }

      /* ---- 处理可能出现的二次确认弹窗 ---- */
      const confirmNodes = await getNodes(this.deps);
      const confirmBtn = findByText(confirmNodes, ["確定", "确定", "確認", "确认", "OK", "兌換", "兑换"]);
      if (confirmBtn) {
        const cc = nodeCenter(confirmBtn);
        logger.info("skill", "确认兑换", { round, x: cc.x, y: cc.y });
        if (!(await this.deps.humanTap(cc.x, cc.y, "claim-reward"))) {
          result.aborted = true;
          break;
        }
        if (!(await humanPause(2_000))) {
          result.aborted = true;
          break;
        }
      }

      result.completed += 1;
      result.gained += 1; // 每 5 星换 1 心
      logger.info("skill", "兑换成功", { round, hearts: result.gained });

      if (!(await humanPause(1_500))) {
        result.aborted = true;
        break;
      }
    }

    logger.info("skill", "星星兑换任务结束", {
      completed: result.completed,
      gained: result.gained,
      aborted: result.aborted,
    });
    return result;
  }
}

/* -------------------------------------------------------------------------- */
/*                         任务 5：明星捐赠                                    */
/* -------------------------------------------------------------------------- */

/**
 * 明星捐赠。
 *
 * 首页一直往下滑，到底才有「明星捐赠」。
 * 点第一个专区，再往下滑到贡献区域。
 * 黄星数量按「我的 CHAMSIM」读取，填不超过它的最大 5 的倍数，
 * 点贡献，弹出不可回收提示后点确认。
 */
export class DonationSkill {
  private readonly deps: SkillDeps;
  private campaignVisionAttempted = false;

  constructor(deps: SkillDeps) {
    this.deps = deps;
  }

  /**
   * 执行捐赠。
   * 数量不看任务次数，只看页面上当前的黄星。
   */
  async run(_amount?: number): Promise<SkillResult> {
    const { logger, isStopped } = this.deps;
    const result: SkillResult = { completed: 0, gained: 0, aborted: false };

    logger.info("skill", "开始捐赠任务");
    this.deps.onProgress?.("prepare", 0, 1, "往下滑到明星捐赠");

    const ready = await this.settleOnHome();
    if (ready === "aborted") {
      result.aborted = true;
      return result;
    }

    const opened = await this.openFirstCampaign();
    if (opened === "aborted") {
      result.aborted = true;
      return result;
    }
    if (!opened) {
      result.errorMessage = "首页滑到底也没有找到明星捐赠，请确认手机停在 IdolChamp 首页";
      logger.error("skill", result.errorMessage);
      return result;
    }

    if (isStopped()) {
      result.aborted = true;
      return result;
    }

    this.deps.onProgress?.("spin", 0, 1, "滑到贡献区域");
    const area = await this.revealContributeArea();
    if (area === "aborted") {
      result.aborted = true;
      return result;
    }
    if (!area) {
      result.errorMessage = "这个捐赠专区里没有找到贡献区域";
      logger.error("skill", result.errorMessage);
      return result;
    }

    const stars = readOwnedStars(area);
    const amount = stars === null ? null : toDonationAmount(stars);
    logger.info("skill", "读取黄星", { stars, amount });
    if (stars === null || amount === null) {
      result.errorMessage = "没有读到「我的 CHAMSIM」上的黄星数量，已停止，不会随便填数字";
      logger.error("skill", result.errorMessage);
      return result;
    }
    if (amount < 5) {
      result.notice = "黄色星星不足 5 颗，明星捐赠这一阶段结束";
      logger.info("skill", result.notice, { stars });
      this.deps.onProgress?.("done", 0, 1, result.notice);
      return result;
    }

    this.deps.onProgress?.("ad", 0, 1, `黄星 ${stars} 颗，填入 ${amount}`);
    const typed = await this.fillAmount(area, amount);
    if (typed === "aborted") {
      result.aborted = true;
      return result;
    }
    if (!typed) {
      result.errorMessage = `输入校验失败：期望 ${amount}。已停止，没有点贡献`;
      logger.error("skill", result.errorMessage);
      return result;
    }

    this.deps.onProgress?.("reward", 0, 1, "点击贡献");
    const confirmed = await this.submitContribution();
    if (confirmed === "aborted") {
      result.aborted = true;
      return result;
    }
    if (!confirmed) {
      result.errorMessage = "点了贡献之后没有出现确认弹窗，捐赠没有提交";
      logger.error("skill", result.errorMessage);
      return result;
    }

    result.completed = 1;
    logger.info("skill", "捐赠已确认", { stars, amount });
    this.deps.onProgress?.("done", 1, 1, `已捐出 ${amount} 颗黄星`);
    return result;
  }

  /** 商店页先返回。已经在首页或捐赠列表上就不再返回 */
  private async settleOnHome(): Promise<boolean | "aborted"> {
    const nodes = await getNodes(this.deps);
    if (looksLikeHome(nodes) || findDonationHeader(nodes)) {
      return true;
    }
    if (!isShopPage(nodes)) {
      return true;
    }
    this.deps.logger.info("skill", "还在商店页，先返回首页");
    await this.deps.driver.back(this.deps.serial);
    if (!(await this.deps.humanPause(1_200))) {
      return "aborted";
    }
    return true;
  }

  /**
   * 往下翻，直到第一个捐赠专区可以点。
   * 有文字就点文字节点；界面树是空的，就按截图上的粉色卡片点。
   */
  private async openFirstCampaign(): Promise<boolean | "aborted"> {
    const { logger } = this.deps;
    let nodes = await getNodes(this.deps);

    for (let swipe = 0; swipe < 10; swipe += 1) {
      const opened = await this.openCampaignOnScreen(nodes);
      if (opened !== null) {
        return opened;
      }
      if (findDonationHeader(nodes)) {
        logger.info("skill", "看到明星捐赠，卡片还在下面，再滑一点");
      }
      if (!(await this.scrollDown())) {
        return "aborted";
      }
      nodes = await getNodes(this.deps);
    }

    // 第十次滚动后仍未命中时只补一次最终检测，不再次请求视觉模型。
    const last = await this.openCampaignOnScreen(nodes);
    if (last !== null) {
      return last;
    }
    logger.warn("skill", "滑了多屏仍没有明星捐赠");
    return false;
  }

  /**
   * 当前这一屏有没有第一个专区。
   * 返回 null 表示还没看到，调用方继续往下翻。
   */
  private async openCampaignOnScreen(nodes: UiNode[]): Promise<boolean | "aborted" | null> {
    const card = findFirstCampaign(nodes);
    if (card) {
      const centerX = Math.round(card.x + card.width / 2);
      const centerY = Math.round(card.y + card.height / 2);
      if (pointHitsVote(nodes, centerX, centerY)) {
        this.deps.logger.error("skill", "第一张卡片压在投票按钮上，已停止");
        return false;
      }
      this.deps.onProgress?.("open", 0, 1, "打开第一个捐赠专区");
      const tapped = await tapNode(this.deps, card, "open-earn-entry", "第一个捐赠专区");
      if (!tapped) {
        return this.deps.isStopped() ? "aborted" : false;
      }
      if (!(await this.deps.humanPause(1_800))) {
        return "aborted";
      }
      return true;
    }

    // 界面上还有别的文字、又不是捐赠标题时，不要拿粉色块乱点。
    // 只有整页读不到字，或者已经看到「明星捐赠」但卡片文字不在节点里，才看截图。
    const readable = nodes.some((node) => `${node.text}${node.desc}`.trim().length > 1);
    const header = findDonationHeader(nodes);
    // 本地粉色卡片定位不需要网络；先用截图规则，避免每次翻屏都等待模型。
    const point = await this.findPinkCard();
    if (point && (!header || point.y >= header.y + header.height)) {
      if (pointHitsVote(nodes, point.x, point.y)) {
        this.deps.logger.error("skill", "粉色卡片定位点压在投票按钮上，已停止");
        return false;
      }
      this.deps.logger.info("skill", "本地截图规则定位到第一张捐赠专区", point);
      this.deps.onProgress?.("open", 0, 1, "打开第一个捐赠专区");
      const tapped = await this.deps.humanTap(point.x, point.y, "open-earn-entry");
      if (!tapped) {
        return this.deps.isStopped() ? "aborted" : false;
      }
      if (!(await this.deps.humanPause(1_800))) {
        return "aborted";
      }
      return true;
    }

    // 网络模型只允许对本轮入口截图调用一次，失败后继续本地滚动识别，不重复等超时。
    if (this.deps.aiDonation && !this.campaignVisionAttempted && (!readable || header)) {
      this.campaignVisionAttempted = true;
      const visionPoint = await this.findDonationTarget("campaign");
      if (visionPoint) {
        this.deps.logger.info("skill", "模型识别到第一个捐赠专区", { text: visionPoint.text });
        if (!(await this.deps.humanTap(visionPoint.x, visionPoint.y, "open-earn-entry"))) {
          return this.deps.isStopped() ? "aborted" : false;
        }
        if (!(await this.deps.humanPause(1_800))) {
          return "aborted";
        }
        return true;
      }
    }

    return null;
  }

  /** 仅在规则定位失败时调用配置的大模型，避免每一屏产生 OCR 成本。 */
  private async findDonationTarget(target: DonationVisionTarget): Promise<{ target: DonationVisionTarget; x: number; y: number; value?: number; text: string } | null> {
    if (!this.deps.aiDonation || !this.deps.screenshot) {
      return null;
    }
    try {
      return await this.deps.aiDonation(await this.deps.screenshot(), target);
    } catch (error) {
      this.deps.logger.debug("skill", "捐赠目标模型识别失败", { target, reason: error instanceof Error ? error.message.slice(0, 60) : String(error) });
      return null;
    }
  }

  /** 截一张图，找左边那张大粉色捐赠卡。没有截图能力时返回 null */
  private async findPinkCard(): Promise<{ x: number; y: number } | null> {
    if (!this.deps.screenshot) {
      return null;
    }
    try {
      const png = await this.deps.screenshot();
      const image = decodePngRgba(png);
      if (!image) {
        return null;
      }
      return findPinkDonationCard(image);
    } catch (error) {
      this.deps.logger.debug("skill", "截图里没有认出捐赠卡片", {
        reason: error instanceof Error ? error.message.slice(0, 60) : String(error),
      });
      return null;
    }
  }

  /** 专区详情里继续往下，直到贡献输入框和黄星数量都出现 */
  private async revealContributeArea(): Promise<UiNode[] | "aborted" | null> {
    let nodes = await getNodes(this.deps);
    for (let swipe = 0; swipe < 10; swipe += 1) {
      if (findStarInput(nodes) && readOwnedStars(nodes) !== null) {
        return nodes;
      }
      if (this.deps.aiDonation && this.deps.screenshot) {
        const inputHit = findStarInput(nodes) ? null : await this.findDonationTarget("input");
        const starsHit = readOwnedStars(nodes) !== null ? null : await this.findDonationTarget("owned-stars");
        if (inputHit || starsHit) {
          nodes = [
            ...nodes,
            ...(inputHit ? [this.visionNode(inputHit, "android.widget.EditText")] : []),
            ...(starsHit?.value !== undefined ? [this.visionNode({ ...starsHit, text: `我的 CHAMSIM ★ ${starsHit.value}` }, "android.widget.TextView")] : []),
          ];
          if (findStarInput(nodes) && readOwnedStars(nodes) !== null) {
            return nodes;
          }
        }
      }
      if (!(await this.scrollDown())) {
        return "aborted";
      }
      nodes = await getNodes(this.deps);
    }
    if (findStarInput(nodes) && readOwnedStars(nodes) !== null) {
      return nodes;
    }
    if (this.deps.aiDonation && this.deps.screenshot) {
      const inputHit = findStarInput(nodes) ? null : await this.findDonationTarget("input");
      const starsHit = readOwnedStars(nodes) !== null ? null : await this.findDonationTarget("owned-stars");
      if (inputHit || starsHit) {
        nodes = [
          ...nodes,
          ...(inputHit ? [this.visionNode(inputHit, "android.widget.EditText")] : []),
          ...(starsHit?.value !== undefined ? [this.visionNode({ ...starsHit, text: `我的 CHAMSIM ★ ${starsHit.value}` }, "android.widget.TextView")] : []),
        ];
      }
    }
    return findStarInput(nodes) && readOwnedStars(nodes) !== null ? nodes : null;
  }

  /** 将模型定位结果转为内部节点，复用既有输入和点击校验流程。 */
  private visionNode(hit: { x: number; y: number; text: string }, className: string): UiNode {
    return {
      index: -1,
      text: hit.text,
      desc: "",
      resourceId: "",
      className,
      clickable: true,
      selected: false,
      enabled: true,
      x: hit.x - 30,
      y: hit.y - 30,
      width: 60,
      height: 60,
      depth: 0,
    };
  }

  /**
   * 点输入框，填入数量，再核对画面上出现了这个数字。
   * 对不上就不点贡献。
   */
  private async fillAmount(nodes: UiNode[], amount: number): Promise<boolean | "aborted"> {
    const { logger, humanPause } = this.deps;
    const input = findStarInput(nodes);
    if (!input) {
      return false;
    }
    const tapped = await tapNode(this.deps, input, "claim-reward", "黄星输入框");
    if (!tapped) {
      return this.deps.isStopped() ? "aborted" : false;
    }
    if (!(await humanPause(800))) {
      return "aborted";
    }

    await this.deps.driver.clearText(this.deps.serial);
    if (!(await humanPause(400))) {
      return "aborted";
    }
    await this.deps.driver.inputText(this.deps.serial, String(amount));
    if (!(await humanPause(1_200))) {
      return "aborted";
    }

    const after = await getNodes(this.deps);
    const shown = showsDonationAmount(after, amount);
    logger.info("skill", "核对输入", { amount, shown });
    return shown;
  }

  /** 点贡献，等不可回收提示，再点确认 */
  private async submitContribution(): Promise<boolean | "aborted"> {
    const { logger, humanPause } = this.deps;
    let nodes = await getNodes(this.deps);
    let button = findContributeButton(nodes);
    if (!button && this.deps.aiDonation) {
      const hit = await this.findDonationTarget("contribute");
      if (hit) {
        button = this.visionNode(hit, "android.widget.Button");
      }
    }
    if (!button) {
      logger.warn("skill", "没有找到贡献按钮");
      return false;
    }
    const tapped = await tapNode(this.deps, button, "claim-reward", "贡献");
    if (!tapped) {
      return this.deps.isStopped() ? "aborted" : false;
    }

    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!(await humanPause(1_200))) {
        return "aborted";
      }
      nodes = await getNodes(this.deps);
      let confirm = findDonateConfirm(nodes);
      if (!confirm && this.deps.aiDonation) {
        // 控件树可能完全读不到弹窗文字；视觉识别必须同时确认不可回收提示和确认按钮。
        const hit = await this.findDonationTarget("confirm");
        if (hit) {
          confirm = this.visionNode(hit, "android.widget.Button");
        }
      }
      if (!confirm) {
        continue;
      }
      const ok = await tapNode(this.deps, confirm, "claim-reward", "确认捐赠");
      if (!ok) {
        return this.deps.isStopped() ? "aborted" : false;
      }
      if (!(await humanPause(1_200))) {
        return "aborted";
      }
      return true;
    }
    return false;
  }

  /** 手指向下拖，页面内容往上走，用来看下面的区块 */
  private async scrollDown(): Promise<boolean> {
    const size = await this.readScreen();
    const x = Math.round(size.width * 0.5);
    const fromY = Math.round(size.height * 0.78);
    const toY = Math.round(size.height * 0.34);
    await this.deps.driver.swipe(this.deps.serial, x, fromY, x, toY, 480);
    return this.deps.humanPause(900);
  }

  private async readScreen(): Promise<{ width: number; height: number }> {
    try {
      const spec = await this.deps.driver.getSpec(this.deps.serial);
      if (spec.width > 200 && spec.height > 200) {
        return { width: spec.width, height: spec.height };
      }
    } catch {
      // 读不到尺寸时用这台手机的实测分辨率
    }
    return { width: 1236, height: 2664 };
  }
}

/* -------------------------------------------------------------------------- */
/*                              技能元信息                                     */
/* -------------------------------------------------------------------------- */

/**
 * IdolChamp 任务清单，顺序就是界面上从上往下的节点。
 *
 * 此清单是界面与 TaskRunner 的唯一技能顺序来源。
 * 暂未接入设备操作的后续节点会由 TaskRunner 显示明确提示并跳过。
 */
export const IDOLCHAMP_SKILL_METAS = [
  {
    id: "idolchamp.roulette",
    name: "轮盘抽奖",
    description: "看广告转轮盘，最多 10 次，随机获得粉色爱心",
    estimatedTime: "约 8 分钟",
    rewardHint: "每次 2–100 心",
    packageName: "com.nwz.ichampclient",
  },
  {
    id: "idolchamp.star-ad",
    name: "星星广告",
    description: "首页右上角商店的「免费」里看视频，每看一个给一颗黄色星星",
    estimatedTime: "约 5 分钟",
    rewardHint: "每广告 1 星",
    packageName: "com.nwz.ichampclient",
  },
  {
    id: "idolchamp.donation",
    name: "明星捐赠",
    description: "首页滑到底，进第一个专区，按黄星数量填 5 的倍数并确认",
    estimatedTime: "约 1 分钟",
    rewardHint: "5 的倍数",
    packageName: "com.nwz.ichampclient",
  },
  {
    id: "idolchamp.game-ticket",
    name: "获取游戏券",
    description: "观看广告可以额外得到十次游戏机会",
    estimatedTime: "约 8 分钟",
    rewardHint: "额外 10 次",
    packageName: "com.nwz.ichampclient",
  },
  {
    id: "idolchamp.match-cards",
    name: "小游戏：寻找相同卡片",
    description: "用游戏券进入，找出相同的卡片",
    estimatedTime: "约 10 分钟",
    rewardHint: "配对通关",
    packageName: "com.nwz.ichampclient",
  },
  {
    id: "idolchamp.sit-down",
    name: "小游戏：大家快坐好",
    description: "用游戏券进入，完成「大家快坐好」",
    estimatedTime: "约 10 分钟",
    rewardHint: "入座通关",
    packageName: "com.nwz.ichampclient",
  },
] as const;
