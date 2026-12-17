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

/**
 * 首页任务图标的像素定位参数。
 *
 * 扫描区间取屏幕高度的 62%~75%：实测图标位于 y≈1815~1900（约 68%~71%），
 * 区间收窄可避开上方横幅里的蓝色元素干扰。
 */
const ICON_SCAN = {
  /** 起始比例 */
  yStartRatio: 0.62,
  /** 结束比例 */
  yEndRatio: 0.75,
  /** 蓝色判定阈值 */
  blueMin: 140,
  blueRedGap: 50,
  blueGreenGap: 20,
  /** 簇最小宽度（像素），过滤噪声 */
  minBlobWidth: 40,
  /** 列活跃阈值 */
  columnThreshold: 3,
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

/** 一个蓝色像素簇 */
interface BlueBlob {
  cx: number;
  cy: number;
}

/**
 * 在截图中扫描蓝色任务图标。
 *
 * 为什么需要像素定位：首页有轮播动画，`uiautomator dump` 会一直报
 * "could not get idle state"，连续重试 6 次全部失败。因此首页元素
 * 只能靠截图分析定位。
 *
 * @param png 截图 PNG 数据
 * @returns 按横坐标升序的蓝色簇
 */
/**
 * 扫描结果：蓝色簇 + 图像尺寸。
 *
 * 返回宽度是必要的：pickRouletteBlob 需要判断「簇是否横向居中」，
 * 而「居中」必须相对于真实屏幕宽度。之前用硬编码 1236，
 * 换分辨率不同的手机就会误判。
 */
export interface ScanResult {
  /** 按横坐标升序的蓝色簇 */
  blobs: BlueBlob[];
  /** 截图宽度（像素） */
  width: number;
}

/**
 * 在截图中扫描蓝色任务图标。
 *
 * 为什么需要像素定位：首页有轮播动画，`uiautomator dump` 会一直报
 * "could not get idle state"，连续重试 6 次全部失败。因此首页元素
 * 只能靠截图分析定位。
 *
 * @param png 截图 PNG 数据
 */
export function scanTaskIcons(png: Buffer): ScanResult {
  const img = decodePngRgba(png);
  if (!img) {
    return { blobs: [], width: 0 };
  }

  const { width, height, data } = img;
  const yStart = Math.round(height * ICON_SCAN.yStartRatio);
  const yEnd = Math.round(height * ICON_SCAN.yEndRatio);

  const isBlue = (r: number, g: number, b: number): boolean =>
    b > ICON_SCAN.blueMin && b - r > ICON_SCAN.blueRedGap && b - g > ICON_SCAN.blueGreenGap;

  // 逐列统计蓝色像素
  const columnHits = new Int32Array(width);
  for (let y = yStart; y < yEnd; y += 1) {
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const i = rowOffset + x * 4;
      if (isBlue(data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0)) {
        columnHits[x] = (columnHits[x] ?? 0) + 1;
      }
    }
  }

  // 合并连续活跃列成簇
  const blobs: BlueBlob[] = [];
  let runStart = -1;

  const flush = (endX: number): void => {
    if (runStart < 0) {
      runStart = -1;
      return;
    }
    if (endX - runStart < ICON_SCAN.minBlobWidth) {
      runStart = -1;
      return;
    }

    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (let y = yStart; y < yEnd; y += 1) {
      const rowOffset = y * width * 4;
      for (let x = runStart; x < endX; x += 1) {
        const i = rowOffset + x * 4;
        if (isBlue(data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0)) {
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          break;
        }
      }
    }

    blobs.push({
      cx: Math.round((runStart + endX) / 2),
      cy: Math.round((minY + maxY) / 2),
    });
    runStart = -1;
  };

  for (let x = 0; x < width; x += 1) {
    if ((columnHits[x] ?? 0) > ICON_SCAN.columnThreshold) {
      if (runStart < 0) {
        runStart = x;
      }
    } else {
      flush(x);
    }
  }
  flush(width);

  return { blobs: blobs.sort((a, b) => a.cx - b.cx), width };
}

/**
 * 从蓝色簇中挑出轮盘图标。
 *
 * 依据实测布局：今日任務区横向三张等宽卡片，
 * 顺序固定为 出勤（左） / 輪盤（中） / 玩遊戲（右）。
 *
 * ══ 这里修了一个会点错按钮的 bug ══
 * 原实现在「只找到 1 个簇」时直接返回它，理由是「只有一个那就是轮盘」。
 * 但实测日志里出现过 `blobCount: 1, x: 189`——189 是左侧「出勤」的位置，
 * 程序于是点了出勤卡片，永远打不开轮盘页。
 *
 * 现在改为：
 * - 恰好 3 个 → 取中间（最可靠）
 * - 2 个 → 取右边那个（左边已被识别为其他卡片）
 * - 只有 1 个 → 只有在它横向居中时才认为是轮盘，否则放弃
 *   （宁可失败也不点错，因为点错会打开别的页面，后续全部错乱）
 */
export function pickRouletteBlob(
  blobs: BlueBlob[],
  screenWidth = 1236,
): BlueBlob | null {
  if (blobs.length === 0) {
    return null;
  }

  // 三个图标：中间那个是轮盘
  if (blobs.length >= 3) {
    return blobs[Math.floor(blobs.length / 2)] ?? null;
  }

  // 两个图标：说明左侧有一张卡片没被识别，此时右侧那个更可能是轮盘
  if (blobs.length === 2) {
    return blobs[1] ?? null;
  }

  // 只有一个图标：必须确认它居中，否则很可能是「出勤」或「玩遊戲」
  const only = blobs[0];
  if (!only) {
    return null;
  }
  const centerX = screenWidth / 2;
  // 允许 ±12% 屏幕宽度的偏差
  const tolerance = screenWidth * 0.12;
  if (Math.abs(only.cx - centerX) <= tolerance) {
    return only;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/*                                PNG 解码                                     */
/* -------------------------------------------------------------------------- */

/**
 * 把 PNG 解码为 RGBA 像素。
 *
 * 只支持截图场景（8bit、非隔行、RGB 或 RGBA），
 * 遇到其它格式返回 null 由调用方降级。绝不抛异常打断任务。
 */
function decodePngRgba(buf: Buffer): { width: number; height: number; data: Uint8Array } | null {
  try {
    if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50) {
      return null;
    }

    let pos = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    const idat: Buffer[] = [];

    while (pos + 8 <= buf.length) {
      const len = buf.readUInt32BE(pos);
      const type = buf.toString("ascii", pos + 4, pos + 8);
      const body = buf.subarray(pos + 8, pos + 8 + len);

      if (type === "IHDR") {
        width = body.readUInt32BE(0);
        height = body.readUInt32BE(4);
        bitDepth = body[8] ?? 8;
        colorType = body[9] ?? 6;
      } else if (type === "IDAT") {
        idat.push(body);
      } else if (type === "IEND") {
        break;
      }

      pos += 12 + len;
    }

    const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
    if (!channels || bitDepth !== 8 || idat.length === 0) {
      return null;
    }

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const zlib = require("node:zlib") as typeof import("node:zlib");
    const raw = zlib.inflateSync(Buffer.concat(idat));

    const stride = width * channels;
    const out = Buffer.alloc(height * stride);
    let prev = Buffer.alloc(stride);
    let rp = 0;

    // 逐行还原 PNG 过滤器
    for (let y = 0; y < height; y += 1) {
      const filter = raw[rp] ?? 0;
      rp += 1;
      const line = Buffer.from(raw.subarray(rp, rp + stride));
      rp += stride;

      for (let i = 0; i < stride; i += 1) {
        const a = i >= channels ? (line[i - channels] ?? 0) : 0;
        const b = prev[i] ?? 0;
        const c = i >= channels ? (prev[i - channels] ?? 0) : 0;
        let v = line[i] ?? 0;

        if (filter === 1) {
          v += a;
        } else if (filter === 2) {
          v += b;
        } else if (filter === 3) {
          v += (a + b) >> 1;
        } else if (filter === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }

        line[i] = v & 0xff;
      }

      line.copy(out, y * stride);
      prev = line;
    }

    if (channels === 4) {
      return { width, height, data: new Uint8Array(out) };
    }

    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0, j = 0; i < out.length; i += 3, j += 4) {
      rgba[j] = out[i] ?? 0;
      rgba[j + 1] = out[i + 1] ?? 0;
      rgba[j + 2] = out[i + 2] ?? 0;
      rgba[j + 3] = 255;
    }
    return { width, height, data: rgba };
  } catch {
    return null;
  }
}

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
    this.emit("done", this.result.completed, maxSpins, "关闭轮盘");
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
   * 关闭首页启动活动弹窗。
   *
   * 实测：每次冷启动会出现「IDOLCHAMP 10TH B-DAY」弹窗，
   * 底部有「今天停止觀看」与「關閉」。
   * 优先点前者，可让当天不再复现。
   */
  private async dismissStartupPopup(): Promise<void> {
    const nodes = await this.getNodes();
    if (nodes.length === 0) {
      // 首页轮播动画导致 dump 失败属于正常，此时认为无弹窗
      this.deps.logger.info("roulette", "首页 UI 树不可用，跳过弹窗检查");
      return;
    }

    const mute = RouletteSkill.findById(nodes, IDS.popupMuteToday);
    if (mute) {
      const c = nodeCenter(mute);
      this.deps.logger.info("roulette", "关闭活动弹窗（今天不再显示）");
      await this.deps.humanTap(c.x, c.y, "dismiss-popup");
      await this.deps.humanPause(1_500);
      return;
    }

    const close = RouletteSkill.findById(nodes, IDS.popupClose);
    if (close) {
      const c = nodeCenter(close);
      this.deps.logger.info("roulette", "关闭活动弹窗");
      await this.deps.humanTap(c.x, c.y, "dismiss-popup");
      await this.deps.humanPause(1_500);
    }
  }

  /* ---------------------------------------------------------------------- */
  /*                              打开轮盘                                   */
  /* ---------------------------------------------------------------------- */

  /**
   * 打开轮盘弹窗。
   *
   * 首页 UI 树不可用（轮播动画），因此用像素定位任务图标。
   */
  private async openRoulette(): Promise<boolean> {
    // 先看是否已在轮盘页（例如上一轮没收尾）
    let nodes = await this.getNodes();
    if (RouletteSkill.findById(nodes, IDS.rouletteWheel)) {
      this.deps.logger.info("roulette", "轮盘页面已打开");
      return true;
    }

    // 处理可能残留的奖励弹窗（会盖住轮盘）
    const rewardAmount = RouletteSkill.findById(nodes, IDS.rewardAmount);
    if (rewardAmount || RouletteSkill.findById(nodes, IDS.rewardConfirm)) {
      this.deps.logger.info("roulette", "检测到残留奖励弹窗，先关闭");
      await this.claimReward();
      await this.deps.humanPause(1_000);
    }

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
      await this.deps.humanPause(1_800);
      nodes = await this.getNodes();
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

    const jc = nodeCenter(joinBtn);
    logger.info("roulette", "点击观看广告按钮", { spin, x: jc.x, y: jc.y });

    await this.deps.humanTap(jc.x, jc.y, "watch-ad");

    // 2. 先看弹窗。额度用完就结束本阶段；要再等几秒就等完重试。两种都还没进入广告。
    await humanPause(1_500);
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

    // 3. 交给广告处理器（内部处理视频/答题/小游戏/下载四种类型）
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
     * 广告超时未关闭：交给上层决定是否重启 App。
     * 本技能不自行重启——因为重启会丢失本次奖励，
     * 而且连续重启会让用户以为程序在乱动手机。
     */
    if (adOutcome === "timeout") {
      logger.warn("roulette", "广告未能关闭，本次轮盘放弃", { spin });
      return false;
    }

    if (adOutcome === "skipped") {
      this.skippedAds += 1;
      logger.warn("roulette", "这支广告没有关闭入口，已重启应用，重新打开轮盘", {
        spin,
        skipped: this.skippedAds,
      });
      if (this.skippedAds >= 3) {
        this.result.errorMessage = "连续 3 支广告找不到关闭按钮，已停止";
        return false;
      }
      await this.dismissStartupPopup();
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
   * 连续观看的冷却弹窗。点确认并等提示上的秒数，不把这一下当成进了广告。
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
      onStatus: (message) => this.emit("ad", spin, total, message),
    });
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
   * @returns 读到的心数；没读到时返回 0
   */
  private async waitForReward(): Promise<number> {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (this.deps.isStopped()) {
        return 0;
      }

      const nodes = await this.getNodes();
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
