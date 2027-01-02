/**
 * 首页干净度检查与弹层清理。
 *
 * IdolChamp 冷启动或回到首页时经常弹出活动/签到弹层（底部白卡片 + 顶部蒙层），
 * 有时不止一个。首页还有轮播动画，uiautomator dump 会报 "could not get idle state"，
 * 因此这里用截图里「今日任務」三个蓝色任务图标（出勤 / 輪盤 / 小游戏）是否
 * 完整可见来判断首页是否干净：
 *   - 三个图标都清晰可见 → 首页已清理干净；
 *   - 看不到或不完整 → 说明有弹窗/蒙层，点击顶部蒙层区域（状态栏下方、屏幕
 *     上方约 8%~10% 处，避开状态栏和中间内容）把弹层点掉，最多点 3 次；
 *   - 每点一次都重新截图检查，直到三个图标全部可见。
 */

import type { Logger } from "../core/logger";
import type { TapPurpose } from "../safety/vote-guard";
import { parseUiTree } from "../device/ui-parser";
import { decodePngRgba } from "./play-badge";
import { AD_ACTIVITY_PATTERN, findAgeVerifyDialog, findAppErrorDialog } from "./ad-layers";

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

/** 一个蓝色像素簇 */
export interface BlueBlob {
  cx: number;
  cy: number;
}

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
  /** 截图高度（像素） */
  height: number;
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
    return { blobs: [], width: 0, height: 0 };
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

    /**
     * ══ 真机实测的误点（2026-12-21 转盘任务）══
     * 首页活动横幅压在任务卡上方，横幅里的蓝色字样与卡片图标
     * 落在同一列簇内，minY 被横幅拉到上面，簇中心从 1889 偏到 1825。
     * 按「垂直跨度中点」点下去点的是横幅（可点广告），直接拉起浏览器。
     *
     * 图标是一整块实心蓝，横幅文字只有稀疏笔画：
     * 改用「蓝色最密集的一行段」的中心作为 cy，
     * 取 140px 高的滑窗里蓝像素最多的一段。
     */
    const rowHits = new Int32Array(yEnd - yStart);
    for (let y = yStart; y < yEnd; y += 1) {
      const rowOffset = y * width * 4;
      let hits = 0;
      for (let x = runStart; x < endX; x += 1) {
        const i = rowOffset + x * 4;
        if (isBlue(data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0)) {
          hits += 1;
        }
      }
      rowHits[y - yStart] = hits;
    }
    const win = Math.min(140, rowHits.length);
    let bestStart = 0;
    let bestSum = -1;
    let windowSum = 0;
    for (let i = 0; i < rowHits.length; i += 1) {
      windowSum += rowHits[i] ?? 0;
      if (i >= win) {
        windowSum -= rowHits[i - win] ?? 0;
      }
      if (i >= win - 1 && windowSum > bestSum) {
        bestSum = windowSum;
        bestStart = i - win + 1;
      }
    }
    const denseCenter = yStart + bestStart + Math.floor(win / 2);

    blobs.push({
      cx: Math.round((runStart + endX) / 2),
      cy: denseCenter,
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

  return { blobs: blobs.sort((a, b) => a.cx - b.cx), width, height };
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

  /**
   * ══ 真机实测的误点（2026-12-21 转盘任务）══
   * 重启后首页挂着活动横幅「完成任務並獲得額外…」，
   * 灰色文字的抗锯齿边缘被蓝判据扫出一个额外簇（688,1825），
   * 簇数从 3 变 4。「取中间下标」在偶数个簇时恰好选中这个假簇，
   * 点下去拉起荣耀浏览器。
   *
   * 轮盘卡片在三张卡的正中间，横坐标几乎等于屏幕中线。
   * 正确规则是**取离屏幕中线最近的簇**（并要求在 ±12% 容差内），
   * 与簇的数量奇偶无关。
   */
  const centerX = screenWidth / 2;
  const tolerance = screenWidth * 0.12;
  let best: BlueBlob | null = null;
  for (const blob of blobs) {
    if (Math.abs(blob.cx - centerX) > tolerance) {
      continue;
    }
    if (!best || Math.abs(blob.cx - centerX) < Math.abs(best.cx - centerX)) {
      best = blob;
    }
  }
  return best;
}


/** 清理首页所需的依赖 */
export interface HomeCleanDeps {
  /** 抓一张当前屏幕截图 */
  screenshot: () => Promise<Buffer>;
  /** 拟人化点击（含动作后随机停顿） */
  humanTap: (x: number, y: number, purpose: TapPurpose) => Promise<boolean>;
  /** 等待，返回 false 表示被用户中止 */
  humanPause: (ms?: number) => Promise<boolean>;
  /** 是否已请求停止 */
  isStopped: () => boolean;
  /** 日志器 */
  logger: Logger;
  /** 可选：蒙层点不掉时再按原生弹窗按钮兜底一次 */
  dumpUiXml?: () => Promise<string>;
}

/** 清理结果 */
export interface HomeCleanResult {
  /** 是否已经看到完整的今日任务三个图标 */
  clean: boolean;
  /** 点击顶部蒙层的次数 */
  taps: number;
  /** 是否被用户中止 */
  aborted: boolean;
  /**
   * 是否卡在「您在哪一年出生？」年龄验证弹窗上。
   * 换设备/重装首启才会出现，程序不自动填年份（跨分辨率太脆、
   * 填错写死未成年风险高），识别到就交调用方给出可操作提示。
   */
  ageVerify?: boolean;
}

export interface HomeCleanOptions {
  /** 最多点几次蒙层，默认 3 */
  maxTaps?: number;
  /** 进度提示文案回调 */
  onStatus?: (message: string) => void;
}

/** 今日任务区三个图标都可见才算干净 */
export function homeLooksClean(scan: ScanResult): boolean {
  return scan.width > 0 && scan.blobs.length >= 3;
}

/**
 * 清掉首页弹层，直到能看到「今日任務」的出勤 / 輪盤 / 小游戏三个图标。
 *
 * 每次发现图标不全就点一下顶部蒙层（图片里红框圈出的区域，约屏幕高度 8%~10%、
 * 水平居中 40%~60% 的随机点），最多点 maxTaps 次；每点一次重新截图确认。
 */
export async function cleanHome(
  deps: HomeCleanDeps,
  options: HomeCleanOptions = {},
): Promise<HomeCleanResult> {
  const maxTaps = options.maxTaps ?? 3;
  const { logger } = deps;
  logger.info("home", "检查首页是否干净（今日任务三个图标是否可见）");
  let taps = 0;

  const check = async (): Promise<{ clean: boolean; blobs: number; width: number; height: number }> => {
    try {
      const shot = await deps.screenshot();
      const scan = scanTaskIcons(shot);
      return { clean: homeLooksClean(scan), blobs: scan.blobs.length, width: scan.width, height: scan.height };
    } catch (error) {
      logger.warn("home", "首页截图失败", {
        reason: error instanceof Error ? error.message.slice(0, 80) : String(error),
      });
      return { clean: false, blobs: 0, width: 0, height: 0 };
    }
  };

  for (;;) {
    if (deps.isStopped()) {
      return { clean: false, taps, aborted: true };
    }
    const state = await check();
    if (state.clean) {
      logger.info("home", "首页已清理干净：出勤 / 輪盤 / 小游戏 三个图标都可见", { taps });
      return { clean: true, taps, aborted: false };
    }

    if (taps >= maxTaps) {
      break;
    }

    const width = state.width || 1236;
    const height = state.height || 2664;
    // 顶部蒙层区域：避开最上方状态栏，落在页面标题/横幅上沿的蒙层里
    const x = Math.round(width * (0.40 + Math.random() * 0.20));
    const y = Math.round(height * (0.080 + Math.random() * 0.020));
    taps += 1;
    logger.info("home", "今日任务图标被弹窗/蒙层挡住，点击顶部蒙层区域", {
      tap: taps,
      maxTaps,
      x,
      y,
      visibleIcons: state.blobs,
    });
    options.onStatus?.(`清理首页弹层（第 ${taps} 次）`);
    if (!(await deps.humanTap(x, y, "dismiss-popup"))) {
      return { clean: false, taps, aborted: true };
    }
    if (!(await deps.humanPause(600))) {
      return { clean: false, taps, aborted: true };
    }
  }

  // 蒙层点了仍不干净时，再按原生弹窗按钮兜底一次（有 ui 树且能取到）
  if (deps.dumpUiXml) {
    try {
      const xml = await deps.dumpUiXml();
      const tree = xml ? parseUiTree(xml) : null;
      /**
       * 任务开始前首页就挂着「抱歉，发生了错误」弹窗（节点波动）：
       * 蒙层盲点无效，直接替用户点「再试一次」，比走完整轮启发式快得多。
       */
      const errorDialog = tree && tree.nodes.length > 0 ? findAppErrorDialog(tree.nodes) : null;
      if (errorDialog?.button) {
        const bx = Math.round(errorDialog.button.x + errorDialog.button.width / 2);
        const by = Math.round(errorDialog.button.y + errorDialog.button.height / 2);
        logger.warn("home", "首页挂着服务器错误弹窗（节点/网络异常），点击再试一次", { x: bx, y: by });
        options.onStatus?.("应用报服务器错误（节点/网络异常），正在点击重试");
        if (!(await deps.humanTap(bx, by, "dismiss-popup"))) {
          return { clean: false, taps, aborted: true };
        }
        if (!(await deps.humanPause(1_500))) {
          return { clean: false, taps, aborted: true };
        }
        taps += 1;
        const afterError = await check();
        if (afterError.clean) {
          logger.info("home", "服务器错误弹窗重试后首页恢复干净");
          return { clean: true, taps, aborted: false };
        }
      }
      /**
       * 年龄验证弹窗（2027-01-02 第十七轮实测）：换设备/重装首启会弹
       * 「您在哪一年出生？」，盖死首页且蒙层点不掉。程序不自动滚轮填年份
       * （跨分辨率太脆、填错写死未成年风险高），识别到就交调用方提示用户
       * 手动设一次成年生日——设过后不再复现，是一次性门槛。
       */
      if (tree && tree.nodes.length > 0 && findAgeVerifyDialog(tree.nodes)) {
        logger.warn("home", "首页卡在「您在哪一年出生？」年龄验证弹窗，需手动设置成年生日");
        options.onStatus?.("应用要求先填写出生日期（年龄验证），请在模拟器里手动选一个成年年份后确认");
        return { clean: false, taps, aborted: false, ageVerify: true };
      }
      const closeBtn = tree?.nodes.find(
        (n) =>
          n.resourceId.endsWith("tv_popup_today_not_show") ||
          n.resourceId.endsWith("iv_popup_close"),
      );
      if (closeBtn) {
        const x = Math.round(closeBtn.x + closeBtn.width / 2);
        const y = Math.round(closeBtn.y + closeBtn.height / 2);
        logger.info("home", "蒙层点击后仍有弹窗，改点原生弹窗关闭按钮", { x, y });
        if (!(await deps.humanTap(x, y, "dismiss-popup"))) {
          return { clean: false, taps, aborted: true };
        }
        if (!(await deps.humanPause(600))) {
          return { clean: false, taps, aborted: true };
        }
        taps += 1;
        const after = await check();
        if (after.clean) {
          logger.info("home", "首页已清理干净（关闭原生弹窗后）");
          return { clean: true, taps, aborted: false };
        }
      }
    } catch (error) {
      logger.debug("home", "兜底读取弹窗控件失败", {
        reason: error instanceof Error ? error.message.slice(0, 60) : String(error),
      });
    }
  }

  logger.warn("home", "清理后仍没看到完整的今日任务三个图标", { taps });
  return { clean: false, taps, aborted: false };
}

/** 重启应用后等待并清理首页所需的依赖 */
export interface RecoverHomeDeps extends HomeCleanDeps {
  /** 当前前台包名，用于确认冷启动后应用是否已回到前台 */
  foregroundPackage: () => Promise<string | null>;
  /**
   * 当前前台窗口完整描述（含 Activity 名），可选。
   * ══ 模拟器实测（2027-01-01 MuMu 轮盘第 2 支）══
   * 上一支广告退出时穿山甲 TTRewardWebActivity 残留压屏。它的宿主
   * 包名就是 IdolChamp，foregroundPackage 判「应用已回前台」成立，
   * 但首页根本没在显示：点 12 次蒙层图标始终 0 个。更糟的是
   * blobs=0 触发了「挂死在错误弹窗」分支 —— restartApp 只
   * force-stop IdolChamp 自己，杀完重启广告页原样还在，
   * 两轮冷启动把窗口全烧光，任务带着 errorMessage 中断。
   * 提供该回调后，检测到窗口命中 AD_ACTIVITY_PATTERN 就绕开
   * 无效蒙层，直接强关重启（force-stop 能连带杀掉广告页），
   * 且独立计数、不占用错误弹窗的 2 次配额。
   */
  foregroundWindow?: () => Promise<string>;
  /**
   * 发现前台又离开了目标应用（如跳进应用市场）时重新把它拉回前台。
   * 可选；不提供时只等待不补救。
   */
  bringToFront?: () => Promise<void>;
  /**
   * 强杀指定的外部应用（应用市场/浏览器）。
   * ══ 真机实测（2026-12-24 14:40 星星第 5 支，用户截图取证）══
   * 广告跳进荣耀应用市场后，重启流程只杀 IdolChamp，市场还活着：
   * 拉回 IdolChamp → 市场又抢回前台 → 再拉回 → 再抢，界面在
   * 应用市场和 app 页面来回跳转，40 秒窗口全烧在拉锯上。
   * 抢占第 2 次起直接把那个前台包 force-stop，终结拉锯。
   */
  forceStopForeign?: (pkg: string) => Promise<void>;
  /**
   * 彻底冷启动目标应用（force-stop + launch）。
   * 网络波动时 IdolChamp 首页会挂「抱歉，发生了错误。请再试一次」
   * 原生弹窗，点蒙层清不掉；用户规则：直接强关再重启。
   */
  restartApp?: () => Promise<void>;
  /** 目标包名，默认 IdolChamp */
  packageName?: string;
  /** 最多等多久（毫秒），默认 40 秒 */
  maxWaitMs?: number;
  /** 当前时间戳（毫秒），单测可注入假时钟；默认 Date.now */
  now?: () => number;
}

export interface RecoverHomeOptions {
  /** 进度提示文案 */
  onStatus?: (message: string) => void;
}

/**
 * 广告关不掉时广告处理器会强制停止并重新打开 IdolChamp。
 * 重启后不能马上点图标：冷启动要几秒渲染，且启动活动弹层通常又会弹出来。
 *
 * 这里轮询等待：前台回到 IdolChamp → 截图看 Today 任务三个图标是否完整可见；
 * 不完整（加载中或弹层盖住）就点顶部蒙层，直到干净或超时。
 *
 * @returns ok 首页已干净；aborted 用户中止；timeout 等待超时
 */
export async function recoverHome(
  deps: RecoverHomeDeps,
  options: RecoverHomeOptions = {},
): Promise<"ok" | "aborted" | "timeout"> {
  const pkg = deps.packageName ?? "com.nwz.ichampclient";
  const maxWaitMs = deps.maxWaitMs ?? 40_000;
  const now = deps.now ?? Date.now;
  // 冷启动重启后会重新计时（见下方 restartApp 分支），所以不能是 const。
  let startedAt = now();
  /** 首次看到三个图标的时间；要稳定一段时间才确认，冷启动后活动弹层可能稍晚弹出 */
  let stableSince: number | null = null;
  const { logger } = deps;
  logger.info("home", "等待重启后的首页恢复");
  let taps = 0;
  let sawApp = false;
  let lastTapAt = -10_000;
  /**
   * ══ 真机实测（2026-12-24 轮盘第 2 支，用户截图取证）══
   * 广告处理器点 Play 假位跳进「荣耀应用市场」，重启流程 force-stop
   * 只杀 IdolChamp——应用市场还压在前台。recoverHome 看到前台不是
   * IdolChamp 就干等 40 秒超时，报「重启应用后首页没有恢复」，
   * 而手机根本没被重新拉起 app。现在发现前台被别的应用占着，
   * 就调 bringToFront 把 IdolChamp 抬回来（最多 3 次，间隔 ≥5 秒）。
   */
  let bringBackTries = 0;
  let lastBringBackAt = -10_000;
  /** 前台被哪个外部包占过（次数），用于识别"拉锯"并强杀 */
  const foreignCounts = new Map<string, number>();
  /**
   * ══ 真机实测（2026-12-24 14:40 星星第 5 支，用户截图取证）══
   * 网络波动让 IdolChamp 首页挂死在「抱歉，发生了错误。请再试一次」
   * 原生弹窗上，点顶部蒙层完全无效（连点 10 次图标始终 0 个）。
   * 用户规则：这种页面直接强关 app 再重启。冷启动兜底最多 2 次。
   */
  let coldStartTries = 0;
  /** 残留广告页压屏的强启计数（独立于错误弹窗配额，见 foregroundWindow 注释） */
  let adRestartTries = 0;
  /** 「发生了错误」弹窗检测次数（第 1 次点重试、第 2 次起冷启动，封顶 3） */
  let errorDialogTries = 0;
  /** 上次错误弹窗控件树检查的时间戳（节流，避免每轮 dump 拖慢主循环） */
  let lastErrorCheckAt = -10_000;

  for (;;) {
    if (deps.isStopped()) {
      return "aborted";
    }
    const elapsed = now() - startedAt;
    let foreground: string | null = null;
    try {
      foreground = await deps.foregroundPackage();
    } catch {
      foreground = null;
    }

    if (foreground === pkg) {
      if (!sawApp) {
        sawApp = true;
        logger.info("home", "应用已回到前台，检查首页是否加载完成");
      }
      /**
       * 残留广告页顶着宿主包名压屏（MuMu 2027-01-01 实测的坑）：
       * 首页根本没在显示，蒙层白点、restartApp 配额白烧。
       * 直接强关重启（force-stop 连广告页一起杀），独立计数。
       */
      if (deps.foregroundWindow && deps.restartApp && adRestartTries < 2) {
        const desc = await deps.foregroundWindow().catch(() => "");
        if (desc && AD_ACTIVITY_PATTERN.test(desc)) {
          adRestartTries += 1;
          logger.warn("home", "前台压着残留广告页（宿主包名相同），强制关闭应用再重启", {
            try: adRestartTries,
            window: desc.slice(-80),
            elapsedMs: elapsed,
          });
          options.onStatus?.("检测到残留广告页，正在强制关闭应用再重启");
          try {
            await deps.restartApp();
          } catch (error) {
            logger.warn("home", "残留广告页重启失败", {
              reason: error instanceof Error ? error.message.slice(0, 80) : String(error),
            });
          }
          startedAt = now();
          taps = 0;
          sawApp = false;
          stableSince = null;
          lastTapAt = -10_000;
          if (!(await deps.humanPause(3_500))) {
            return "aborted";
          }
          continue;
        }
      }
      /**
       * ══ 模拟器实测（2027-01-02 MuMu，用户截图+mitmdump 日志取证）══
       * 节点波动导致 TLS 握手失败时，重启后的 IdolChamp 挂在
       * 「抱歉，发生了错误。请再试一次」弹窗上：前台包名正常、
       * 首页图标永远 0 个。旧代码要烧满 14 秒 + 4 次盲点才走
       * 「疑似挂死」启发式，且进度条一直显示无关文案。
       * 现在每轮直接查控件树：第一帧看到先替用户点「再试一次」
       * （节点多半已恢复，这一枪常能救活）；第二帧还在 → 立刻
       * 冷启动重启，不再等启发式凑条件。独立计数，不挤占配额。
       */
      if (
        deps.dumpUiXml &&
        deps.restartApp &&
        errorDialogTries < 3 &&
        elapsed >= 4_000 &&
        elapsed - lastErrorCheckAt >= 5_000
      ) {
        lastErrorCheckAt = elapsed;
        try {
          const xml = await deps.dumpUiXml();
          const tree = xml ? parseUiTree(xml) : null;
          /**
           * 年龄验证弹窗（2027-01-02 第十七轮实测）：换设备/重装首启会弹
           * 「您在哪一年出生？」，冷启动重启也解决不了（它不是网络错误）。
           * 优先于错误弹窗判据识别，命中就提示用户手动设成年生日并停止，
           * 不再空烧冷启动配额。
           */
          if (tree && tree.nodes.length > 0 && findAgeVerifyDialog(tree.nodes)) {
            logger.warn("home", "首页卡在「您在哪一年出生？」年龄验证弹窗，需手动设置成年生日");
            options.onStatus?.("应用要求先填写出生日期（年龄验证），请在模拟器里手动选一个成年年份后确认");
            return "timeout";
          }
          const dialog = tree && tree.nodes.length > 0 ? findAppErrorDialog(tree.nodes) : null;
          if (dialog) {
            errorDialogTries += 1;
            logger.warn("home", "检测到「发生了错误」弹窗（节点/网络异常）", {
              try: errorDialogTries,
              elapsedMs: elapsed,
            });
            if (errorDialogTries === 1 && dialog.button) {
              options.onStatus?.("应用报服务器错误，正在点击再试一次");
              const bx = Math.round(dialog.button.x + dialog.button.width / 2);
              const by = Math.round(dialog.button.y + dialog.button.height / 2);
              logger.info("home", "点击再试一次让应用重发请求", { x: bx, y: by });
              if (!(await deps.humanTap(bx, by, "dismiss-popup"))) {
                return "aborted";
              }
            } else {
              /** 第二次仍在（或弹窗读不到按钮）：点重试无望，冷启动重启 */
              options.onStatus?.("应用持续报服务器错误，正在强制关闭应用再重启");
              try {
                await deps.restartApp();
              } catch (error) {
                logger.warn("home", "错误弹窗重启失败", {
                  reason: error instanceof Error ? error.message.slice(0, 80) : String(error),
                });
              }
              startedAt = now();
              taps = 0;
              sawApp = false;
              stableSince = null;
              lastTapAt = -10_000;
              lastErrorCheckAt = -10_000;
              if (!(await deps.humanPause(3_500))) {
                return "aborted";
              }
            }
            continue;
          }
        } catch (error) {
          logger.debug("home", "错误弹窗检查读屏失败（忽略）", {
            reason: error instanceof Error ? error.message.slice(0, 60) : String(error),
          });
        }
      }
      let shot: Buffer | null = null;
      try {
        shot = await deps.screenshot();
      } catch (error) {
        logger.debug("home", "重启后等待首页时截图失败", {
          reason: error instanceof Error ? error.message.slice(0, 80) : String(error),
        });
      }
      if (shot) {
        const scan = scanTaskIcons(shot);
        if (homeLooksClean(scan)) {
          if (stableSince === null) {
            stableSince = elapsed;
            logger.info("home", "首页图标已出现，稍等确认没有延迟弹出的活动弹层", { elapsedMs: elapsed });
          } else if (elapsed - stableSince >= 2_000) {
            logger.info("home", "重启后已回到干净首页", { elapsedMs: elapsed, taps });
            options.onStatus?.("已回到首页");
            return "ok";
          }
        } else {
          stableSince = null;
        }
        // 冷启动前 4 秒可能还在渲染启动页；之后图标仍不完整就点顶部蒙层清弹层。
        // 最多每 2.5 秒点一次，避免连续盲点。
        if (!homeLooksClean(scan) && elapsed >= 4_000 && elapsed - lastTapAt >= 2_500) {
          const width = scan.width || 1236;
          const height = scan.height || 2664;
          const x = Math.round(width * (0.40 + Math.random() * 0.20));
          const y = Math.round(height * (0.080 + Math.random() * 0.020));
          taps += 1;
          lastTapAt = elapsed;
          logger.info("home", "重启后的首页仍在加载或有弹层，点击顶部蒙层区域", {
            tap: taps,
            visibleIcons: scan.blobs.length,
            elapsedMs: elapsed,
          });
          options.onStatus?.("等待首页恢复，关闭启动弹层");
          if (!(await deps.humanTap(x, y, "dismiss-popup"))) {
            return "aborted";
          }
        }
        /**
         * ══ 真机实测（2026-12-24 14:40 星星第 5 支，用户截图取证）══
         * 网络波动让 IdolChamp 重启后挂死在「抱歉，发生了错误。
         * 请再试一次」原生弹窗：前台明明是 IdolChamp，可连点
         * 10 次蒙层任务图标始终 0 个，40 秒窗口全烧完。
         * 用户规则：这种页面直接强关 app 再重启。
         * 判据：应用在前台 ≥14 秒、蒙层点了 ≥4 次，图标仍为 0
         * → 认定首页挂死，冷启动兜底（最多 2 次）。
         */
        if (
          deps.restartApp &&
          coldStartTries < 2 &&
          elapsed >= 14_000 &&
          taps >= 4 &&
          scan.blobs.length === 0
        ) {
          coldStartTries += 1;
          logger.warn("home", "首页疑似挂死在错误弹窗，强制关闭应用再重启", {
            try: coldStartTries,
            elapsedMs: elapsed,
            taps,
          });
          options.onStatus?.("首页疑似卡死，正在强制关闭应用再重启");
          try {
            await deps.restartApp();
          } catch (error) {
            logger.warn("home", "冷启动失败", {
              reason: error instanceof Error ? error.message.slice(0, 80) : String(error),
            });
          }
          /**
           * ══ 模拟器实测（2026-12-31 MuMu 星星广告联调）══
           * 旧版 40 秒窗口从进函数一次性计时，冷启动重启后只剩零头：
           * MuMu 冷启动（IntroActivity 开屏 + 海外网络 + mitm 代理）
           * 单次就要 15~25 秒，两次重启把窗口烧完，最后一次重启后
           * 根本没剩余时间等首页加载 → 误报「首页没有恢复」中断队列。
           * 真机冷启动快，此前从未暴露。每次重启后重新计时，
           * coldStartTries < 2 封顶，总时长最坏 40s×3 可接受。
           */
          startedAt = now();
          taps = 0;
          sawApp = false;
          stableSince = null;
          lastTapAt = -10_000;
          if (!(await deps.humanPause(3_500))) {
            return "aborted";
          }
        }
      }
    } else if (
      foreground &&
      deps.bringToFront &&
      bringBackTries < 5 &&
      elapsed - lastBringBackAt >= 5_000
    ) {
      /**
       * 前台被别的应用占着（应用市场/浏览器）：干等没有用，
       * force-stop 只杀了 IdolChamp，别的应用不会自己退。
       * 直接把它拉回前台，等下一轮再检查首页。
       *
       * ══ 真机实测（2026-12-24 14:40 星星第 5 支，用户截图取证）══
       * 荣耀应用市场活着并反复抢前台：拉回 IdolChamp → 市场又跳
       * 到最前 → 再拉回……界面在应用市场和 app 页面来回跳转，
       * 3 次拉回配额全烧在拉锯上。同一个包第 2 次抢占起，
       * 直接 force-stop 它，终结拉锯。
       */
      bringBackTries += 1;
      lastBringBackAt = elapsed;
      const foreignCount = (foreignCounts.get(foreground) ?? 0) + 1;
      foreignCounts.set(foreground, foreignCount);
      if (foreignCount >= 2 && deps.forceStopForeign) {
        logger.warn("home", "同一个应用反复抢占前台，直接强制关闭它", {
          foreground,
          times: foreignCount,
        });
        options.onStatus?.("检测到其他应用反复抢占，正在强制关闭它");
        try {
          await deps.forceStopForeign(foreground);
        } catch (error) {
          logger.warn("home", "强制关闭外部应用失败", {
            reason: error instanceof Error ? error.message.slice(0, 80) : String(error),
          });
        }
      } else {
        logger.warn("home", "重启后前台被其他应用占用，重新把目标应用拉回前台", {
          foreground,
          tries: bringBackTries,
        });
        options.onStatus?.("检测到停在其他应用，正在重新打开目标应用");
      }
      try {
        await deps.bringToFront();
      } catch (error) {
        logger.warn("home", "拉回前台失败", {
          reason: error instanceof Error ? error.message.slice(0, 80) : String(error),
        });
      }
      sawApp = false;
      stableSince = null;
    }

    if (elapsed >= maxWaitMs) {
      logger.warn("home", "等待重启后的首页超时", { elapsedMs: elapsed, sawApp, taps });
      return "timeout";
    }
    if (!(await deps.humanPause(elapsed < 4_000 ? 700 : 1_100))) {
      return "aborted";
    }
  }
}
