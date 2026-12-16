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
import { AdHandler } from "./ad-handler";
import { parseUiNodes, nodeCenter } from "./ad-handler";
import { VoteGuard } from "../safety/vote-guard";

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
  /** 是否已被要求停止 */
  isStopped: () => boolean;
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
export function scanTaskIcons(png: Buffer): BlueBlob[] {
  const img = decodePngRgba(png);
  if (!img) {
    return [];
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

  return blobs.sort((a, b) => a.cx - b.cx);
}

/**
 * 从蓝色簇中挑出轮盘图标。
 *
 * 依据实测布局：今日任務区横向三张等宽卡片，
 * 顺序固定为 出勤（左） / 輪盤（中） / 玩遊戲（右）。
 * 因此取横坐标居中的那个最稳妥，不依赖图标本身的图形特征。
 */
export function pickRouletteBlob(blobs: BlueBlob[]): BlueBlob | null {
  if (blobs.length === 0) {
    return null;
  }
  if (blobs.length === 1) {
    return blobs[0] ?? null;
  }
  return blobs[Math.floor(blobs.length / 2)] ?? null;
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

      if (ok) {
        consecutiveFailures = 0;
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

  /** 抓取并解析 UI 树 */
  private async getNodes(): Promise<UiNode[]> {
    const xml = await this.deps.dumpUiXml();
    return xml ? parseUiNodes(xml) : [];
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
      await this.deps.driver.tap(this.deps.serial, c.x, c.y, "dismiss-popup");
      await this.deps.humanPause(1_500);
      return;
    }

    const close = RouletteSkill.findById(nodes, IDS.popupClose);
    if (close) {
      const c = nodeCenter(close);
      this.deps.logger.info("roulette", "关闭活动弹窗");
      await this.deps.driver.tap(this.deps.serial, c.x, c.y, "dismiss-popup");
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
    const blobs = scanTaskIcons(shot);
    const target = pickRouletteBlob(blobs);

    if (!target) {
      this.deps.logger.error("roulette", "未能定位轮盘图标", { blobCount: blobs.length });
      return false;
    }

    this.deps.logger.info("roulette", "定位到轮盘图标", {
      x: target.cx,
      y: target.cy,
      blobCount: blobs.length,
    });

    await this.deps.humanPause();
    await this.deps.driver.tap(this.deps.serial, target.cx, target.cy, "open-earn-entry");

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
  private async doOneSpin(spin: number, total: number): Promise<boolean> {
    const { logger, humanPause, isStopped, driver, serial } = this.deps;

    // 1. 找「觀看廣告並玩輪盤」按钮
    const nodes = await this.getNodes();
    const joinBtn = RouletteSkill.findById(nodes, IDS.rouletteJoin);

    if (!joinBtn) {
      logger.warn("roulette", "未找到观看广告按钮，次数可能已用完");
      return false;
    }

    const jc = nodeCenter(joinBtn);
    logger.info("roulette", "点击观看广告按钮", { spin, x: jc.x, y: jc.y });

    await humanPause();
    await driver.tap(serial, jc.x, jc.y, "watch-ad");

    // 2. 等广告 Activity 启动
    await humanPause(3_000);

    // 3. 交给广告处理器（内部处理视频/答题/小游戏/下载四种类型）
    this.emit("ad", spin, total, "处理广告");
    const adHandler = new AdHandler({
      driver,
      serial,
      logger,
      dumpUiXml: this.deps.dumpUiXml,
      humanPause,
      isStopped,
    });

    const adOutcome = await adHandler.handle();
    const adStats = adHandler.getStats();

    logger.info("roulette", "广告处理结果", {
      spin,
      outcome: adOutcome,
      ...adStats,
    });

    if (adOutcome === "aborted") {
      return false;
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
      await this.deps.humanPause();
      await this.deps.driver.tap(this.deps.serial, c.x, c.y, "claim-reward");
      await this.deps.humanPause(1_500);
    } else {
      // 没有确定按钮时尝试关闭 X
      const closeX = RouletteSkill.findById(nodes, IDS.rouletteClose);
      if (closeX) {
        const c = nodeCenter(closeX);
        await this.deps.driver.tap(this.deps.serial, c.x, c.y, "dismiss-popup");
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
    await this.deps.humanPause();
    await this.deps.driver.tap(this.deps.serial, c.x, c.y, "dismiss-popup");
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
