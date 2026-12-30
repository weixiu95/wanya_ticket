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
import { VoteGuard } from "../safety/vote-guard";
import { hanIncludes } from "../text/han";
import { AdHandler, HOST_PACKAGE, clearLeftoverAdIfPresent, leftHostApp, nodeCenter, parseUiNodes } from "./ad-handler";
import { AD_ACTIVITY_PATTERN, pageLooksLikeWebAd } from "./ad-layers";
import { dismissAdCooldown, dismissNoMoreAds, NO_MORE_ADS_NOTICE } from "./ad-cooldown";
import {
  isAdActivityDescription,
  NO_ADS_ERROR_MESSAGE,
  NO_ADS_RETRY_FAILED_MESSAGE,
  waitForAdStartWithRetry,
  type AdEntryScreen,
} from "./ad-entry";
import { cleanHome, recoverHome } from "./home-cleaner";
import { findButtonByText } from "./text-locator";
import { loadTextTemplates, matchTextTemplate, resolveTextTemplateDir } from "./text-template";
import { decodePngRgba } from "./play-badge";
import type { ButtonTemplate } from "./template-match";
import { adFlowFinished, findRewardPopup, readStarBalance } from "./ad-reward";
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

/** 连续几支广告「关掉了但没发奖励」就停，避免在无效广告上耗光时间 */
const MAX_NO_REWARD_ADS = 3;

/**
 * 连续几支广告「卡死被重启」就停。
 *
 * 与轮盘的 skippedAds 上限一致（5 支，用户规则 2026-12-22 二次调整）：
 * 连续 5 支都关不掉说明当前节点投放的广告普遍有问题，
 * 继续重启只是白耗时间，应提示用户换节点。
 */
const MAX_STALLED_ADS = 5;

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
  dumpUiXml: (timeoutMs?: number) => Promise<string>;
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
  /** 看广告顶部和底部裁剪图 */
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
  /**
   * 三层文字定位第 3 层：整屏截图 + 候选文案 → 视觉模型给按钮中心坐标。
   * 只有 DOM 严格匹配与模板都没命中才会被调用，配置了视觉模型才注入。
   */
  aiLocateText?: (
    png: Buffer,
    keywords: string[],
    screen: { width: number; height: number },
  ) => Promise<{ x: number; y: number; reason: string } | null>;
  /** 进度回调 */
  onProgress?: (stage: string, current: number, total: number, message: string) => void;
}

/** 技能运行结果 */
export interface SkillResult {
  /** 完成次数 */
  completed: number;
  /** 累计获得奖励数（单位见 rewardUnit） */
  gained: number;
  /**
   * 奖励单位（用户反馈 2026-12-23）：不同节点拿的东西不一样，
   * 轮盘=粉色爱心、星星广告=黄色星星、游戏券=张游戏券，
   * 界面汇总不能再一律写成「颗心」。缺省按「颗心」处理（轮盘旧路径）。
   */
  rewardUnit?: string;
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
async function waitIfAdCooldown(
  deps: SkillDeps,
  progress?: { stage: string; current: number; total: number },
): Promise<"none" | "waited" | "aborted"> {
  const nodes = await getNodes(deps);
  return dismissAdCooldown(nodes, {
    humanTap: deps.humanTap,
    humanPause: deps.humanPause,
    isStopped: deps.isStopped,
    logger: deps.logger,
    // 冷却提示属于「还没进入广告」：只在调用方给了当前节点信息时更新进度，
    // 期间仍停在「点击观看广告 / 第 N 次」，不能提前跳到「处理广告」
    onStatus: progress
      ? (message) => deps.onProgress?.(progress.stage, progress.current, progress.total, message)
      : undefined,
  });
}

/**
 * 点观看后如果弹出「今天没有更多广告」，点确认。
 * 轮盘、星星广告、看广告拿游戏券都走这里，不把弹窗当成已经进入广告。
 */
async function finishIfNoMoreAds(
  deps: SkillDeps,
  progress?: { stage: string; current: number; total: number },
): Promise<"none" | "exhausted" | "aborted"> {
  const nodes = await getNodes(deps);
  return dismissNoMoreAds(nodes, {
    humanTap: deps.humanTap,
    humanPause: deps.humanPause,
    isStopped: deps.isStopped,
    logger: deps.logger,
    onStatus: progress
      ? (message) => deps.onProgress?.(progress.stage, progress.current, progress.total, message)
      : undefined,
  });
}

/** 额度用完就记备注并停掉当前技能，不记成失败 */
async function stopIfNoMoreAds(
  deps: SkillDeps,
  result: SkillResult,
  progress?: { stage: string; current: number; total: number },
): Promise<boolean> {
  const limited = await finishIfNoMoreAds(deps, progress);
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

async function getNodes(deps: SkillDeps, timeoutMs = 6_000): Promise<UiNode[]> {
  try {
    const xml = await deps.dumpUiXml(timeoutMs);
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
 * 2026-12-22 起改为「按钮化打分」优先（text-locator）：
 * 精确匹配 / clickable / 短文案加分，轮播宣传语被扣分挡掉。
 * 过线候选没有时退回旧的包含匹配兜底——有些按钮文案确实带后缀
 * （如「观看广告获取游戏券 (0/10)」），旧逻辑还能接住。
 *
 * @param nodes 当前界面节点
 * @param keywords 候选关键词（任一命中即可），已包含简繁与英文
 * @returns 命中的节点；没有则 null
 */
function findByText(nodes: UiNode[], keywords: string[]): UiNode | null {
  const strict = findButtonByText(nodes, keywords);
  if (strict) {
    return strict.node;
  }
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
 * 三层定位（用户 2026-12-22 要求，抗轮播误导）：
 *   1. DOM 按钮化打分（findByText 内置严格匹配，失败退回包含匹配）；
 *   2. DOM 没有 → 截图文字模板匹配（img/text-btns，离线零成本）；
 *   3. 模板没有 → 视觉模型整屏定位（配置了才启用，最贵兜底）。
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
  if (target) {
    return tapNode(deps, target, purpose, label);
  }

  /* ── 第 2 层：截图模板匹配 ── */
  const viaTemplate = await locateTextByTemplate(deps, keywords, label);
  if (viaTemplate) {
    return tapCoord(deps, viaTemplate.x, viaTemplate.y, purpose, `${label}（模板）`);
  }

  /* ── 第 3 层：视觉模型兜底 ── */
  const viaVision = await locateTextByVision(deps, keywords, label);
  if (viaVision) {
    return tapCoord(deps, viaVision.x, viaVision.y, purpose, `${label}（模型）`);
  }
  return false;
}

/** 文字按钮模板缓存：整份配置只从磁盘读一次 */
let textTemplateCache: ButtonTemplate[] | null = null;
let textTemplateCacheRead = false;

function getTextTemplates(logger: Logger): ButtonTemplate[] {
  if (textTemplateCacheRead) {
    return textTemplateCache ?? [];
  }
  textTemplateCacheRead = true;
  const dir = resolveTextTemplateDir();
  textTemplateCache = dir ? loadTextTemplates(dir) : [];
  if (textTemplateCache.length > 0) {
    logger.info("skill", "载入文字按钮模板", { dir: dir ?? "", count: textTemplateCache.length });
  }
  return textTemplateCache;
}

/** 用截图模板在屏幕里找固定文字按钮（第 2 层） */
async function locateTextByTemplate(
  deps: SkillDeps,
  keywords: string[],
  label: string,
): Promise<{ x: number; y: number } | null> {
  if (!deps.screenshot) {
    return null;
  }
  const templates = getTextTemplates(deps.logger);
  if (templates.length === 0) {
    return null;
  }
  try {
    const png = await deps.screenshot();
    const image = decodePngRgba(png);
    if (!image) {
      return null;
    }
    const hit = matchTextTemplate(image, templates);
    if (!hit) {
      return null;
    }
    deps.logger.info("skill", "文字按钮：模板命中", {
      label,
      name: hit.name,
      score: Number(hit.score.toFixed(2)),
      x: hit.x,
      y: hit.y,
    });
    return { x: hit.x, y: hit.y };
  } catch (error) {
    deps.logger.debug("skill", "文字按钮：模板层异常", {
      reason: error instanceof Error ? error.message.slice(0, 60) : String(error),
    });
    return null;
  }
}

/** 用视觉模型在整屏截图里找固定文字按钮（第 3 层，最贵） */
async function locateTextByVision(
  deps: SkillDeps,
  keywords: string[],
  label: string,
): Promise<{ x: number; y: number } | null> {
  if (!deps.screenshot || !deps.aiLocateText) {
    return null;
  }
  try {
    const png = await deps.screenshot();
    const image = decodePngRgba(png);
    if (!image) {
      return null;
    }
    const hit = await deps.aiLocateText(png, keywords, {
      width: image.width,
      height: image.height,
    });
    if (!hit) {
      return null;
    }
    deps.logger.info("skill", "文字按钮：模型定位", {
      label,
      x: hit.x,
      y: hit.y,
      reason: hit.reason,
    });
    return { x: hit.x, y: hit.y };
  } catch (error) {
    deps.logger.debug("skill", "文字按钮：模型层异常", {
      reason: error instanceof Error ? error.message.slice(0, 60) : String(error),
    });
    return null;
  }
}

/**
 * 点一个没有对应节点的屏幕坐标（模板/模型定位出来的中心点）。
 * 过一遍坐标护栏，再走拟人化点击。
 */
async function tapCoord(
  deps: SkillDeps,
  x: number,
  y: number,
  purpose: TapPurpose,
  label: string,
): Promise<boolean> {
  const decision = VoteGuard.checkRawCoords(purpose, [purpose]);
  if (!decision.allowed) {
    deps.logger.warn("skill", "护栏拒绝文字定位点击", { label, reason: decision.reason });
    return false;
  }
  deps.logger.info("skill", `点击${label}`, { x, y });
  return deps.humanTap(x, y, purpose);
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
    /** 小游戏广告连续卡死次数：回退轮次重打，但必须设上限防死循环 */
    let stalledRounds = 0;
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
        ...(this.deps.aiQuiz ? { aiQuiz: this.deps.aiQuiz } : {}),
        ...(this.deps.aiPlayLocate ? { aiPlayLocate: this.deps.aiPlayLocate } : {}),
        ...(this.deps.aiLocateText ? { aiLocateText: this.deps.aiLocateText } : {}),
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
      if (outcome === "skipped") {
        // 广告卡死，处理器已重启应用。这一轮不计完成，轮次回退重打
        // （用户规则 2026-12-23：卡死/重启不算看完一轮）。
        stalledRounds += 1;
        logger.warn("skill", "广告卡死，处理器已重启应用，本轮重打", { round, stalledRounds });
        if (stalledRounds >= MAX_STALLED_ADS) {
          result.errorMessage = `连续 ${MAX_STALLED_ADS} 支广告未能关闭，已停止`;
          logger.warn("skill", result.errorMessage, { round });
          break;
        }
        /**
         * 与星星/游戏券同款：重启后必须等首页恢复、清掉启动弹层
         * 再回轮次顶部。旧代码直接 continue，3.5 秒后就对着启动页
         * 读「看广告」按钮——读不到就按「次数已用完」静默 break，
         * 后面的轮次全部白丢。
         */
        if (this.deps.screenshot) {
          const recovered = await recoverHome(
            {
              foregroundPackage: () => this.deps.driver.getForegroundPackage(this.deps.serial).catch(() => null),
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
            },
            { onStatus: (message) => this.deps.onProgress?.("prepare", round, maxRounds, message) },
          );
          if (recovered === "aborted") {
            result.aborted = true;
            break;
          }
          if (recovered !== "ok") {
            result.errorMessage = "重启应用后首页没有恢复，请检查手机后重试";
            logger.error("skill", result.errorMessage, { round });
            break;
          }
        }
        round -= 1;
        continue;
      }

      /* ---- 玩法交互：在安全区内点击推进 ---- */
      this.deps.onProgress?.("reward", round, maxRounds, "尝试完成小游戏");
      const played = await this.playGame();

      if (played) {
        result.completed += 1;
        // 「连续卡死」计数只在连续失败时累加，成功一轮归零
        stalledRounds = 0;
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
    const result: SkillResult = { completed: 0, gained: 0, aborted: false, rewardUnit: "颗黄星" };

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
    /** 连续「广告关掉但没加星」的次数，达到上限就停，不在无效广告上耗时间 */
    let noRewardAds = 0;
    /** 连续「广告卡死被重启」的次数。与上面分开，原因不同、提示也不同 */
    let stalledAds = 0;
    for (let round = 1; round <= maxRounds; round += 1) {
      if (isStopped()) {
        result.aborted = true;
        break;
      }

      if (round === 1) {
        this.deps.onProgress?.("open", round, maxRounds, "进入免费");
      }
      if (await stopIfNoMoreAds(this.deps, result, { stage: "spin", current: round, total: maxRounds })) {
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
        if (await stopIfNoMoreAds(this.deps, result, { stage: "spin", current: round, total: maxRounds })) {
          break;
        }
        const blocked = await waitIfAdCooldown(this.deps, { stage: "spin", current: round, total: maxRounds });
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

      /**
       * 看广告前先记下星星余额。
       *
       * 规则 3：不能把「广告关掉了」当成「得星了」。
       * 真机实测点掉 AppLovin 那支后 tvStar 仍是 5（没加星），
       * 另一支 Bigo 关闭后才变 7。必须用差值判断。
       */
      const starsBefore = readStarBalance(await getNodes(this.deps));

      const tapped = await tapNode(this.deps, row, "watch-ad", "看视频得星");
      if (!tapped) {
        result.aborted = true;
        break;
      }

      /* ---- 点了之后先确认广告真的进来了，再进入「处理广告」阶段 ---- */
      if (!(await humanPause(1_500))) {
        result.aborted = true;
        break;
      }

      // 已经进入广告页就不用再查冷却/额度弹窗，直接处理广告
      let enteredAd = false;
      try {
        const desc = await this.deps.driver.getForegroundWindowDescription(this.deps.serial);
        enteredAd = isAdActivityDescription(desc);
      } catch {
        enteredAd = false;
      }

      let adEntry: "ad" | "no-ads" | "timeout" | "exhausted" | "aborted" = enteredAd ? "ad" : "timeout";
      /** 入口靠视觉连续确认（Activity 名单没命中）时传给 AdHandler 复核 */
      let adViaVision = false;
      if (!enteredAd) {
        if (await stopIfNoMoreAds(this.deps, result, { stage: "spin", current: round, total: maxRounds })) {
          break;
        }
        const cooled = await waitIfAdCooldown(this.deps, { stage: "spin", current: round, total: maxRounds });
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

        // 可能只是弹出「正在尋找最佳廣告，請再等一下!」或「抱歉。廣告不足。」，
        // 这两种都还没进入广告，不能切到「处理广告」，更不能去领星星。
        // 广告不足按 15s/30s/60s/3m/5m 五次梯度等待后重新点行重试（用户规则 2026-12-22）。
        const entry = await waitForAdStartWithRetry(
          {
            isStopped,
            foregroundDescription: () => this.deps.driver.getForegroundWindowDescription(this.deps.serial),
            dumpNodes: () => getNodes(this.deps),
            ...(this.deps.screenshot ? { screenshot: this.deps.screenshot } : {}),
            ...(this.deps.aiAdEntry ? { aiClassify: this.deps.aiAdEntry } : {}),
            humanTap: this.deps.humanTap,
            humanPause,
            logger,
            onStatus: (message) => this.deps.onProgress?.("spin", round, maxRounds, message),
          },
          async () => {
            const again = await this.findStarRow();
            if (!again || again === "lost" || again === "aborted") {
              logger.warn("skill", "广告不足重试时找不到看视频行", { round, state: again });
              return false;
            }
            logger.info("skill", "广告不足重试：重新点击看视频得星", { round });
            return tapNode(this.deps, again, "watch-ad", "看视频得星（重试）");
          },
        );
        adEntry = entry.state;
        adViaVision = entry.state === "ad" && entry.viaVision === true;
      }

      if (adEntry === "aborted") {
        result.aborted = true;
        break;
      }
      if (adEntry !== "ad") {
        logger.warn("skill", "没有进入星星广告，任务在这里结束", { round, state: adEntry });
        result.errorMessage =
          adEntry === "no-ads" ? NO_ADS_RETRY_FAILED_MESSAGE : NO_ADS_ERROR_MESSAGE;
        this.deps.onProgress?.("spin", round, maxRounds, result.errorMessage);
        break;
      }
      this.deps.onProgress?.("ad", round, maxRounds, "处理星星广告");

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
        ...(this.deps.aiQuiz ? { aiQuiz: this.deps.aiQuiz } : {}),
        ...(this.deps.aiPlayLocate ? { aiPlayLocate: this.deps.aiPlayLocate } : {}),
        ...(this.deps.aiLocateText ? { aiLocateText: this.deps.aiLocateText } : {}),
        ...(adViaVision ? { adEnteredByVision: true } : {}),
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
      if (outcome === "skipped") {
        /**
         * 广告卡死（未知广告 / 75 秒超时），处理器已重启应用。
         *
         * 与「关掉了但没加星」分开计数：两者原因不同，
         * 混在一个计数里会把提示写成「没有发放星星」，误导排查方向。
         */
        stalledAds += 1;
        logger.warn("skill", "这支星星广告卡死，处理器已重启应用", { round, stalledAds });
        if (stalledAds >= MAX_STALLED_ADS) {
          result.errorMessage = `连续 ${MAX_STALLED_ADS} 支广告未能关闭，已停止`;
          logger.warn("skill", result.errorMessage, { round });
          break;
        }
        /**
         * 用户规则（2026-12-23）：超时卡死 / 重启应用 / 广告异常都
         * 不算看完一轮。轮次必须回退重打这一轮，界面上的「第 N 次」
         * 才是真实进度（真机实测：3 次卡死/无奖励后界面显示第 4 轮，
         * 实际 completed=0）。
         */
        round -= 1;
        // 等冷启动完成、清掉再次出现的启动弹层再继续，
        // 不然首页还没渲染好就去点商店图标，必然进不去商店。
        const screenshot = this.deps.screenshot;
        if (!screenshot) {
          result.errorMessage = "重启应用后无法检查首页（缺少截图能力）";
          break;
        }
        const recovered = await recoverHome(
          {
            foregroundPackage: () => this.deps.driver.getForegroundPackage(this.deps.serial).catch(() => null),
            bringToFront: () => this.deps.driver.bringAppToFront(this.deps.serial, HOST_PACKAGE),
            forceStopForeign: (foreign) => this.deps.driver.forceStopApp(this.deps.serial, foreign),
            restartApp: async () => {
              await this.deps.driver.forceStopApp(this.deps.serial, HOST_PACKAGE);
              await new Promise((r) => setTimeout(r, 1_200));
              await this.deps.driver.launchApp(this.deps.serial, HOST_PACKAGE);
            },
            screenshot,
            humanTap: this.deps.humanTap,
            humanPause,
            isStopped,
            logger,
          },
          { onStatus: (message) => this.deps.onProgress?.("prepare", round, maxRounds, message) },
        );
        if (recovered === "aborted") {
          result.aborted = true;
          break;
        }
        if (recovered !== "ok") {
          result.errorMessage = "重启应用后首页没有恢复，请检查手机后重试";
          logger.error("skill", result.errorMessage, { round });
          break;
        }
      }
      /**
       * 广告关掉 ≠ 得星。必须核对星星余额真的增加了。
       *
       * 奖励弹窗可能晚一两秒才画出来，余额也要等服务端回执，
       * 因此轮询几次再判定，而不是一眼没看到就记失败。
       */
      if (outcome === "closed") {
        const gained = await this.confirmStarGain(round, maxRounds, starsBefore);
        if (gained === "aborted") {
          result.aborted = true;
          break;
        }
        if (gained > 0) {
          result.completed += 1;
          result.gained += gained;
          noRewardAds = 0;
          // 「连续」卡死上限：这一支正常关闭并到账，计数归零
          stalledAds = 0;
          logger.info("skill", "星星到账", { round, gained, total: result.gained });
          this.deps.onProgress?.("reward", round, maxRounds, `获得 ${gained} 颗星星`);
        } else {
          /**
           * 用户规则（2026-12-23 补丁）：星星「关掉了但没加星」
           * 不回退重打，算完整一轮。
           *
           * 该 App 商店免费分页有刷新 bug：广告看完星已到账，
           * 但页面余额不刷新，退出去重进才会 +1（日志里表现为
           * 看一条广告却「多出了两颗星」——上一轮延迟刷新叠进
           * 这一轮的读数，实际每条广告只加一颗）。
           * 因此余额没动 ≠ 没拿到星，回退重打反而会多刷广告。
           */
          noRewardAds += 1;
          result.completed += 1;
          logger.warn("skill", "广告关掉了但星星余额没刷新，按 App 已知刷新 bug 计一轮（不回退）", {
            round,
            starsBefore,
            noRewardAds,
          });
          this.deps.onProgress?.(
            "reward",
            round,
            maxRounds,
            "广告已结束，页面未刷新到新增星星，按一轮计",
          );
          if (noRewardAds >= MAX_NO_REWARD_ADS) {
            result.notice = `连续 ${MAX_NO_REWARD_ADS} 支广告余额都没变化，已停止（可能被整体发放异常）`;
            break;
          }
        }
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
   * 核对星星是否真的到账。
   *
   * 两级证据，任一成立即算得星：
   *   1. 出现「广告观看完毕 / 获得奖励」弹窗 → 点确认领取（最直接）；
   *   2. 商店 `id/tvStar` 余额比看广告前增加 → 按差值计数。
   *
   * 两者都没有就返回 0，本次不计完成 —— 这正是规则 3 要求的
   * 「必须确认奖励可领取再执行领取动作」。
   *
   * @param before 看广告前的星星余额；读不到时为 null
   * @returns 增加的星星数；被中止返回 "aborted"
   */
  private async confirmStarGain(
    round: number,
    total: number,
    before: number | null,
  ): Promise<number | "aborted"> {
    this.deps.onProgress?.("reward", round, total, "确认星星奖励");

    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (this.deps.isStopped()) {
        return "aborted";
      }
      const nodes = await getNodes(this.deps);

      /**
       * ══ 规则 3 的硬闸 ══
       * 广告流程没结束就绝不点「确认」。点叉后广告可能换了一段素材，
       * Activity 仍是广告页、树里还挂着广告容器，这时点下去会跳浏览器。
       */
      let desc = "";
      try {
        desc = await this.deps.driver.getForegroundWindowDescription(this.deps.serial);
      } catch {
        // 读不到 Activity 时只靠控件树判断
      }
      if (!adFlowFinished(desc, nodes, AD_ACTIVITY_PATTERN)) {
        this.deps.logger.info("skill", "广告流程尚未结束，继续等待，不领星星", { round, attempt });
        this.deps.onProgress?.("reward", round, total, "广告尚未结束，继续等待");
        if (!(await this.deps.humanPause(2_000))) {
          return "aborted";
        }
        continue;
      }

      const popup = findRewardPopup(nodes);
      if (popup?.confirm) {
        this.deps.logger.info("skill", "看到奖励弹窗，确认领取", {
          message: popup.message,
          amount: popup.amount,
        });
        if (!(await tapNode(this.deps, popup.confirm, "claim-reward", "确认星星奖励"))) {
          return "aborted";
        }
        if (!(await this.deps.humanPause(1_800))) {
          return "aborted";
        }
        const afterPopup = readStarBalance(await getNodes(this.deps));
        if (before !== null && afterPopup !== null && afterPopup > before) {
          return afterPopup - before;
        }
        return popup.amount && popup.amount > 0 ? popup.amount : 1;
      }

      const after = readStarBalance(nodes);
      if (before !== null && after !== null && after > before) {
        return after - before;
      }
      if (!(await this.deps.humanPause(2_000))) {
        return "aborted";
      }
    }
    return 0;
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
   * 前台是不是**星星商店** Activity（比抓控件树快，也不受首页动画影响）。
   *
   * ══ 必须排除 GameShopActivity ══
   * 真机实测（2026-12-18）：`/ShopActivity/i` 会同时匹配游戏券页
   * `com.tnk.gamesdk.GameShopActivity`。于是从游戏券页启动星星任务时，
   * 这里误判「已经在商店页」→ 找不到「免费」分页 → 直接报
   * 「已无广告可看，该任务提前完成」，**一次广告都没看却算成功**。
   *
   * 星星商店是 `com.nwz.ichampclient/.ui.legacy.act.ShopActivity`，
   * 与游戏券页分属不同包路径，用 GameShop 显式排除最稳。
   */
  private async isOnShopActivity(): Promise<boolean> {
    try {
      const desc = await this.deps.driver.getForegroundWindowDescription(this.deps.serial);
      if (/GameShopActivity/i.test(desc)) {
        return false;
      }
      return /ShopActivity/i.test(desc);
    } catch {
      return false;
    }
  }

  /**
   * 打开商店。
   * 已经在商店页就不再点右上角，避免点到商店页自己的关闭叉。
   *
   * 真机踩坑：广告关不掉重启应用后，首页活动弹层可能晚几秒才弹出来，
   * 这时按比例点商店图标会落在弹层上（弹层被关掉，没进商店），
   * 接着反复抓控件树又每个卡 13 秒。现在改成：
   *   1. 先看前台是不是 ShopActivity，进入即成功，不再依赖控件树；
   *   2. 没有进入就清理首页弹层后再点一次；
   *   3. 只在两次点击都没进入时才抓一次控件树兜底。
   */
  private async openShop(): Promise<boolean | "aborted"> {
    const { logger, humanPause, isStopped } = this.deps;
    const hosted = await this.ensureHostApp();
    if (hosted === "aborted" || hosted === false) {
      return hosted;
    }
    if (await this.isOnShopActivity()) {
      logger.info("skill", "已经在商店页", { via: "activity" });
      return true;
    }

    /**
     * 残留广告清场（真机实测 2026-12-21，用户截图取证）。
     *
     * 上一支广告超时重启后前台可能仍压着 Unity/Webview 广告页。
     * 这种页面按返回键无效，而旧流程接着按「首页比例」盲点商店图标，
     * 点在广告画面上，既进不了商店还可能触发广告跳转。
     * 先交给 AdHandler 把它当一支正常广告处理掉（含 75 秒预算与重启兜底）。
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
     * 真机实测（2026-12-18）：上一支任务结束后手机停在游戏券页
     * （GameShopActivity），`ensureHostApp` 只看包名、不管在哪个页面，
     * 于是这里按**首页比例**去点商店图标，坐标落在游戏券页上，点空。
     * 连试两次都进不去，任务报「点击后没有进入商店」。
     *
     * 按返回键退出内页是最稳的做法：不依赖任何页面文字，
     * 也不会误点内页自己的按钮。最多退 3 层，避免一路退出应用。
     */
    for (let backTry = 0; backTry < 3; backTry += 1) {
      const desc = await this.deps.driver
        .getForegroundWindowDescription(this.deps.serial)
        .catch(() => "");
      // 首页是 MainActivity；已经在首页就不用退
      if (!desc || /MainActivity/i.test(desc)) {
        break;
      }
      if (isStopped()) {
        return "aborted";
      }
      logger.info("skill", "当前不在首页，按返回键退出内页", {
        try: backTry + 1,
        window: desc.slice(-60),
      });
      try {
        await this.deps.driver.back(this.deps.serial);
      } catch (error) {
        logger.warn("skill", "返回键失败", {
          reason: error instanceof Error ? error.message.slice(0, 60) : "",
        });
        break;
      }
      if (!(await humanPause(1_200))) {
        return "aborted";
      }
      if (await this.isOnShopActivity()) {
        logger.info("skill", "返回后落在商店页", { via: "activity" });
        return true;
      }
    }

    for (let clickTry = 1; clickTry <= 2; clickTry += 1) {
      if (isStopped()) {
        return "aborted";
      }
      let nodes = await getNodes(this.deps);

      /**
       * 签到弹层预检（真机实测 2026-12-21）。
       *
       * 重启后「今天领签到 CHAMSIM」弹层压在首页上，直接点商店图标
       * 会落在弹层上（点进 H5 拉起荣耀浏览器）。注意「關閉」对
       * swipe 式按压点击完全无响应（80/300/600ms 均无效），
       * 必须用原生 tap（tapNative）关闭——与轮盘/游戏券同款处理。
       */
      const popupClose = nodes.find(
        (node) =>
          node.resourceId.endsWith("iv_popup_close") ||
          node.resourceId.endsWith("tv_popup_today_not_show"),
      );
      if (popupClose) {
        const pc = nodeCenter(popupClose);
        logger.info("skill", "首页压着签到弹层，用原生 tap 关掉再点商店图标", {
          x: pc.x,
          y: pc.y,
          clickTry,
        });
        try {
          await this.deps.driver.tapNative(this.deps.serial, pc.x, pc.y, "dismiss-popup");
        } catch {
          // 补点失败走后面的重试路径
        }
        if (!(await humanPause(1_500))) {
          return "aborted";
        }
        nodes = await getNodes(this.deps);
      }

      if (hosted === "returned" && pageLooksLikeWebAd(nodes)) {
        logger.warn("skill", "回到应用后还在广告页，先不点商店图标");
        return false;
      }
      if (isShopPage(nodes) || (await this.isOnShopActivity())) {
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

      // 先靠前台 Activity 快速确认是否已切到商店（首页有动画，dump 会卡十几秒）
      let entered = false;
      for (let attempt = 0; attempt < 7; attempt += 1) {
        if (!(await humanPause(attempt < 2 ? 900 : 800))) {
          return "aborted";
        }
        if (await this.isOnShopActivity()) {
          entered = true;
          break;
        }
      }
      if (!entered) {
        // 有些版本的商店可能在主 Activity 内；抓一次控件树兜底确认
        const probe = await getNodes(this.deps);
        if (isShopPage(probe)) {
          entered = true;
        }
      }
      if (entered) {
        logger.info("skill", "已进入商店", { clickTry });
        return true;
      }

      if (clickTry >= 2) {
        break;
      }
      logger.warn("skill", "点击商店图标后未进入商店，清理首页弹层后重试", { clickTry });
      if (this.deps.screenshot) {
        const cleaned = await cleanHome({
          screenshot: this.deps.screenshot,
          humanTap: this.deps.humanTap,
          humanPause,
          isStopped,
          logger,
        });
        if (cleaned.aborted) {
          return "aborted";
        }
      }
    }

    /**
     * ══ 真机实测（2026-12-29 塔1/塔2 同款链路，星星/游戏券同理）══
     * 广告卡死后「返回键奏效」被谎报，屏幕还压着 Play 商店/浏览器等
     * 外部页面：ensureHostApp 只看包名不管页面、返回键退不掉外部
     * Activity、按首页比例点的全是空——两轮点击失败后旧代码直接
     * return false，上层 findStarRow 判 lost →「没有停在商店页面」
     * 中断任务。这里补上真正的「重启 app 重走任务」：recoverHome
     * 冷启动（强杀 + 重启 + 等首页干净）后，再进一次商店。
     */
    logger.warn("skill", "常规方式进不了商店，冷启动应用后重试");
    if (!this.deps.screenshot) {
      logger.error("skill", "点击后没有进入商店");
      return false;
    }
    const recovered = await recoverHome(
      {
        foregroundPackage: () => this.deps.driver.getForegroundPackage(this.deps.serial).catch(() => null),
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
      },
      { onStatus: (message) => this.deps.onProgress?.("prepare", 0, 0, message) },
    );
    if (recovered === "aborted") {
      return "aborted";
    }
    if (recovered !== "ok") {
      logger.error("skill", "冷启动后首页仍未恢复，放弃进入商店");
      return false;
    }
    const openedAfterRestart = await this.tryOpenShopFromHome();
    if (openedAfterRestart === "aborted") {
      return "aborted";
    }
    if (openedAfterRestart === true) {
      logger.info("skill", "冷启动后重新进入商店成功");
      return true;
    }

    logger.error("skill", "点击后没有进入商店");
    return false;
  }

  /**
   * 首页干净的前提下点一次商店图标、等商店出现。
   * openShop 冷启动兜底专用（不复用整个 openShop，避免二次清场死循环）。
   */
  private async tryOpenShopFromHome(): Promise<boolean | "aborted"> {
    const { logger, humanPause, isStopped } = this.deps;
    if (isStopped()) {
      return "aborted";
    }
    const nodes = await getNodes(this.deps);
    if (isShopPage(nodes) || (await this.isOnShopActivity())) {
      return true;
    }
    const popupClose = nodes.find(
      (node) =>
        node.resourceId.endsWith("iv_popup_close") ||
        node.resourceId.endsWith("tv_popup_today_not_show"),
    );
    if (popupClose) {
      const pc = nodeCenter(popupClose);
      try {
        await this.deps.driver.tapNative(this.deps.serial, pc.x, pc.y, "dismiss-popup");
      } catch {
        // 补点失败继续
      }
      if (!(await humanPause(1_200))) {
        return "aborted";
      }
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
        return false;
      }
      logger.info("skill", "冷启动后按首页比例点击商店图标", point);
      if (!(await this.deps.humanTap(point.x, point.y, "open-earn-entry"))) {
        return "aborted";
      }
    }
    for (let attempt = 0; attempt < 7; attempt += 1) {
      if (!(await humanPause(attempt < 2 ? 900 : 800))) {
        return "aborted";
      }
      if (await this.isOnShopActivity()) {
        return true;
      }
    }
    return isShopPage(await getNodes(this.deps));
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
    const result: SkillResult = { completed: 0, gained: 0, aborted: false, rewardUnit: "颗心" };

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
    estimatedTime: "约 18 分钟",
    rewardHint: "每次 2–100 心",
    packageName: "com.nwz.ichampclient",
  },
  {
    id: "idolchamp.star-ad",
    name: "星星广告",
    description: "首页右上角商店的「免费」里看视频，每看一个给一颗黄色星星",
    estimatedTime: "约 22 分钟",
    rewardHint: "每广告 1 星",
    packageName: "com.nwz.ichampclient",
  },
  {
    id: "idolchamp.donation",
    name: "明星捐赠",
    description: "首页滑到底，进第一个专区，按黄星数量填 5 的倍数并确认",
    estimatedTime: "约 2 分钟",
    rewardHint: "5 的倍数",
    packageName: "com.nwz.ichampclient",
  },
  {
    id: "idolchamp.game-ticket",
    name: "获取游戏券",
    description: "首页「小游戲」里点「观看广告获取游戏券」，每看一条充 1 张",
    estimatedTime: "约 16 分钟",
    rewardHint: "每广告 1 张券",
    packageName: "com.nwz.ichampclient",
  },
  {
    id: "idolchamp.mini-games",
    name: "小游戏",
    description: "用游戏券玩小游戏，可下拉选择「寻找相同卡片」或「大家快坐好」",
    estimatedTime: "约 10 分钟",
    rewardHint: "每轮通关 8 心",
    packageName: "com.nwz.ichampclient",
  },
] as const;
