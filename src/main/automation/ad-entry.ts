/**
 * 广告入口等待与「广告不足」判定。
 *
 * 点了「觀看廣告並玩輪盤」/「看视频得星」之后，并不代表广告已经开始：
 *
 *   1. 受 VPN 节点或网络影响，会先出现短提示「正在尋找最佳廣告，請再等一下!」，
 *      此时还没进入广告，必须继续等，不能切到「处理广告」阶段；
 *   2. 如果一直找不到可播的广告，会弹出「抱歉。廣告不足。請在幾分鐘後再試一次。」，
 *      说明根本没看上广告：点确认关掉弹窗，提示用户无广告、建议更换节点重试，
 *      并终止整个流程（不能当成已看广告，更不能去领奖励）。
 *
 * 判定顺序：先看前台 Activity 是否已经是广告页（最快、最可靠），
 * 没进入广告再看画面上的文字：有配置视觉模型时用截图识别（Toast 往往不在
 * 控件树里），没配置时退回控件树文本匹配；两条路都没看到就继续等，直到超时
 * 仍没进入广告，同样按无广告处理，绝不误判成已进入广告。
 */

import { nativeImage } from "electron";
import type { UiNode } from "../../shared/api";
import type { Logger } from "../core/logger";
import type { TapPurpose } from "../safety/vote-guard";
import type { AiConfig } from "../ai/config-store";
import { callVision, extractJsonObject } from "../ai/llm-client";
import { hanTest } from "../text/han";
import { AD_ACTIVITY_PATTERN, findAppErrorDialog } from "./ad-layers";

/** 无广告时给用户看的红字提示，也作为任务失败原因 */
export const NO_ADS_ERROR_MESSAGE = "无广告，建议更换节点再重试";

/**
 * 节点波动 / 服务端 TLS 握手失败时，IdolChamp 会在页面上挂
 * 「抱歉，发生了错误。请再试一次。(server error. status code:502)」弹窗。
 * 2027-01-02 MuMu 实测：这种弹窗下广告永远不会加载，旧代码盯着画面
 * 空等 60 秒超时、再走 15/30/60/180/300 秒五档梯度，累计白等数百秒。
 * 现在识别到就立刻上进度条，按广告源异常同样的 notice 语义放行队列。
 */
export const APP_ERROR_RETRY_FAILED_MESSAGE =
  "节点/网络异常：应用报服务器错误，多次重试仍未恢复，建议更换节点再重试";

/**
 * 「廣告不足」弹窗出现后的梯度等待（毫秒）。
 *
 * 用户实测（2026-12-22 二次调整）：广告不足多是 VPN 节点/网络临时没填充，
 * 直接终止对用户不友好。梯度改为 5 次机会：
 * 等 15 秒再点；仍不足等 30 秒再点；再不足等 1 分钟；
 * 再不足等 3 分钟；再不足等 5 分钟。
 * 五次都提示广告不足才关闭弹窗、红字终止，等用户换节点重跑。
 */
export const AD_INSUFFICIENT_WAITS_MS = [15_000, 30_000, 60_000, 180_000, 300_000];

/** 五次梯度等待重试后仍无广告的红字 */
export const NO_ADS_RETRY_FAILED_MESSAGE =
  "五次等待点击尝试均无广告，建议更换节点再重试";

/** 「正在尋找最佳廣告，請再等一下!」——广告正在加载，还没进入广告 */
const AD_SEARCHING_PATTERN = /正在[尋寻][找找]最佳[廣广]告|最佳[廣广]告.{0,4}請再等一下|最佳[廣广]告.{0,4}请再等一下/;

/** 「抱歉。廣告不足。請在幾分鐘後再試一次。」——没有广告可看 */
const AD_INSUFFICIENT_PATTERN = /[廣广]告不足/;

/** 弹窗确认按钮的短文字 */
const CONFIRM_PATTERN = /^(确认|確認|确定|確定|ok|confirm|知道了)$/i;

/** 广告入口处画面文字识别结果 */
export interface AdEntryHint {
  /** searching 正在寻找广告；insufficient 广告不足弹窗；error 服务器错误弹窗 */
  state: "searching" | "insufficient" | "error";
  /** 广告不足弹窗上的确认按钮（控件树里找不到时为 null） */
  confirm: UiNode | null;
}

/** 视觉模型对广告入口画面的分类结果 */
export interface AdEntryScreen {
  /**
   * searching 正在找广告；insufficient 广告不足；
   * ad 全屏广告素材已在播放（Activity 名单没收录的 SDK 靠它兜底）；
   * error 「抱歉，发生了错误」服务器错误弹窗（TLS 握手失败/502）；
   * other 其它（普通页面）。
   */
  state: "searching" | "insufficient" | "ad" | "error" | "other";
  /** 弹窗里主按钮的中心坐标（0~1000 归一化），没找到为 null */
  confirm: [number, number] | null;
}

/** 等待广告开始的依赖 */
export interface AdStartDeps {
  /** 是否已请求停止 */
  isStopped: () => boolean;
  /** 读取当前前台窗口描述（含 Activity 名） */
  foregroundDescription: () => Promise<string>;
  /** 读取控件树里的文本节点（不参与判断时可以不传） */
  dumpNodes?: () => Promise<UiNode[]>;
  /** 抓当前屏幕截图（视觉识别用） */
  screenshot?: () => Promise<Buffer>;
  /** 视觉模型分类当前画面（配置了模型时由任务执行器注入） */
  aiClassify?: (png: Buffer) => Promise<AdEntryScreen | null>;
  /** 拟人化点击（关掉广告不足弹窗） */
  humanTap: (x: number, y: number, purpose: TapPurpose) => Promise<boolean>;
  /** 等待，返回 false 表示被用户中止 */
  humanPause: (ms?: number) => Promise<boolean>;
  /** 日志器 */
  logger: Logger;
  /** 状态文案（仍停留在「点击观看广告」节点） */
  onStatus?: (message: string) => void;
  /** 最多等多久（毫秒）。默认 60 秒：广告加载慢时要给够时间直到弹出广告不足 */
  maxWaitMs?: number;
  /** 当前时间戳（毫秒），单测可注入假时钟；默认 Date.now */
  now?: () => number;
  /**
   * 「今日额度已用满」早停检查（可选，游戏券节点注入）。
   *
   * ══ 真机实测（2026-12-29 17:45 游戏券第 10 轮，用户录屏取证）══
   * 最后一支广告到账延迟没弹窗 → 上层判「没到账」回退重打 →
   * 按钮已是 (10/10) 变灰 → findTicketWatchRow 落空 → 被当成
   * 「广告不足」走 15/30/60/180/300 秒五档梯度，白等约 10 分钟。
   * 「额度用满」和「暂时没广告」是两种语义：前者是本阶段正常
   * 结束，绝不该梯度重试。调用方每档等待前先问一次，答 true
   * 立刻返回 exhausted。轮盘/星星不传此钩子，行为不变。
   */
  quotaExhausted?: () => Promise<boolean>;
}

/** 等待广告开始的结果 */
export type AdStartResult =
  /** viaVision=true：广告页 Activity 名单没命中、靠视觉连续确认判定的进入 */
  | { state: "ad"; viaVision?: boolean }
  | { state: "no-ads" }
  | { state: "timeout" }
  /** 应用报服务器错误（TLS 握手失败/502）且点重试无效：节点/网络异常 */
  | { state: "server-error" }
  /** quotaExhausted 钩子判定今日额度已用满：本阶段正常结束，不是失败 */
  | { state: "exhausted" }
  | { state: "aborted" };

/**
 * 分段等待 + 广告弹出探测（2027-01-02 自1.log 修复）。
 *
 * 把一整档长等待切成 ≤4 秒的小段，每段醒来查一次前台窗口：
 * 命中广告 Activity 就提前结束等待返回 "ad"。
 * 探测失败（读窗口异常）不阻断等待，按原计划继续睡。
 */
async function waitWithAdProbe(
  deps: AdStartDeps,
  totalMs: number,
): Promise<"done" | "ad" | "aborted"> {
  const probeEveryMs = 4_000;
  let remaining = totalMs;
  for (;;) {
    if (deps.isStopped()) {
      return "aborted";
    }
    const slice = Math.min(probeEveryMs, remaining);
    if (!(await deps.humanPause(slice))) {
      return "aborted";
    }
    remaining -= slice;
    if (remaining <= 0) {
      return "done";
    }
    const desc = await deps.foregroundDescription().catch(() => "");
    if (isAdActivityDescription(desc)) {
      return "ad";
    }
  }
}

/**
 * 「广告不足」梯度重试外壳（用户规则 2026-12-22）。
 *
 * waitForAdStart 检测到「廣告不足」弹窗会先关弹窗再返回 no-ads，
 * 本函数把它包成「等 15s → 让调用方重点一次按钮 → 再等广告」的循环，
 * 依次 15s / 30s / 60s / 180s / 300s 共五轮；任何一轮进了广告就成功返回 ad，
 * 五轮都弹「广告不足」才最终返回 no-ads 交调用方红字终止。
 *
 * @param deps waitForAdStart 的全部依赖（含 screenshot/aiClassify 等可选字段）
 * @param retryTap 等待结束后重新点击「观看广告」按钮的动作；返回 false 表示点击失败或被中止
 */
export async function waitForAdStartWithRetry(
  deps: AdStartDeps,
  retryTap: () => Promise<boolean>,
): Promise<AdStartResult> {
  const { logger } = deps;
  let attempt = 0;

  for (;;) {
    const result = await waitForAdStart(deps);
    // 进广告 / 用户中止直接返回
    if (result.state === "ad" || result.state === "aborted") {
      return result;
    }
    /**
     * 服务器错误（TLS 握手失败/502）同样直接返回，不走梯度。
     * 2027-01-02 MuMu 实测：节点断了的时候梯度等待全是白等——
     * 弹窗下广告根本不会加载，且 waitForAdStart 已给 app 点过
     * 一次「再试一次」仍未恢复，继续耗 7 分钟毫无意义。
     */
    if (result.state === "server-error") {
      return result;
    }

    /**
     * no-ads（广告不足弹窗）与 timeout 都进梯度重试。
     *
     * ══ 真机实测（2026-12-28 荣耀Magic9 轮盘第 2 支，用户截图取证）══
     * 旧代码把 timeout 当终局直接返回（注释称"异常状态交调用方处理"）：
     * 关掉「廣告不足」弹窗后按钮进入「重試：60秒」冷却变灰，retryTap
     * 点了灰按钮（无效），waitForAdStart 盯着一张既不是广告也不是
     * 弹窗的冷却页空转 62 秒返回 timeout，上层红字谎称「五次等待
     * 点击尝试均无广告」——实际只等了 1 次 15 秒。timeout 恰恰说明
     * 「点了没反应」，正是该换更长一档等待再试的场景，与 no-ads
     * 同走五档梯度（15s→30s→60s→3m→5m，累计约 7 分钟）。
     */

    /**
     * ══ 真机实测（2026-12-25 16:55 游戏券第 3 轮，用户截图取证）══
     * 关掉「廣告不足」弹窗后页面进入「距離下一條廣告還有N秒」冷却
     * （实测 74 秒），按钮变灰消失 → retryTap 找不到按钮返回 false。
     * 旧代码把这一次点击失败直接当终局：红字谎称「五次等待点击尝试
     * 均无广告」，实际只等了 1 次 15 秒。
     * 修正：按钮没找到/没点到，就不去等广告画面（没点按钮根本不会
     * 有新广告），而是直接换下一档更长的等待后再试点击——梯度照走
     * 完 15s→30s→60s→3m→5m（累计约 7 分钟，足够冷却走完），只有
     * 真正点到按钮的那一轮才回到 waitForAdStart 看画面。
     */
    let tapped = false;
    while (!tapped) {
      /**
       * 每档等待前先问「今日额度是不是已经用满」。
       * 用满 = 按钮 (10/10) 变灰，再怎么等也不会有广告进来，
       * 梯度重试纯属空耗——立刻按 exhausted 交调用方正常收尾。
       */
      if (deps.quotaExhausted && (await deps.quotaExhausted())) {
        logger.info("ad", "今日额度已用满，停止广告不足梯度重试", { attempt });
        return { state: "exhausted" };
      }
      attempt += 1;
      if (attempt > AD_INSUFFICIENT_WAITS_MS.length) {
        logger.warn("ad", "五次等待点击尝试均无广告，终止", { attempts: attempt });
        return result;
      }
      const waitMs = AD_INSUFFICIENT_WAITS_MS[attempt - 1] ?? 300_000;
      logger.info("ad", "广告不足，等待后重试点击", { attempt, waitMs });
      deps.onStatus?.(
        `广告不足，${Math.round(waitMs / 1000)} 秒后重试（第 ${attempt}/${AD_INSUFFICIENT_WAITS_MS.length} 次）`,
      );
      if (deps.isStopped()) {
        return { state: "aborted" };
      }
      /**
       * ══ 用户实测（2027-01-02 自1.log，用户截图取证）══
       * 点了观看后广告其实已经弹出（Meta/AppLovin 全屏页），只是弹得比
       * waitForAdStart 的 60 秒窗口晚；旧代码随后整段 15/30/60/180/300 秒
       * 死睡，醒来 retryTap「找不到观看按钮」（按钮被广告压住了），
       * 一路空转到第五档——屏幕上广告早就播完了，没人去关。
       * 修闸：等待拆成 4 秒小段，每段醒来查一次前台 Activity，
       * 广告已经弹出就立刻改判 ad，交广告处理器接管。
       */
      const probe = await waitWithAdProbe(deps, waitMs);
      if (probe === "aborted") {
        return { state: "aborted" };
      }
      if (probe === "ad") {
        logger.info("ad", "梯度等待期间广告已弹出，直接进入广告处理", { attempt });
        deps.onStatus?.("等待期间广告已弹出，开始处理");
        return { state: "ad" };
      }
      tapped = await retryTap();
      if (!tapped) {
        logger.warn("ad", "重试点击未成功（按钮可能仍在冷却），换下一档等待", { attempt });
      }
    }
    if (!(await deps.humanPause(1_500))) {
      return { state: "aborted" };
    }
  }
}

/** 前台窗口描述是不是广告 Activity */
export function isAdActivityDescription(desc: string): boolean {
  return AD_ACTIVITY_PATTERN.test(desc);
}

/** 在控件树里找弹窗确认按钮 */
function findConfirm(nodes: UiNode[]): UiNode | null {
  return (
    nodes.find((node) => hanTest(CONFIRM_PATTERN, node.text.trim()) || hanTest(CONFIRM_PATTERN, node.desc.trim())) ??
    nodes.find((node) => node.text.trim().length <= 6 && hanTest(/确认|确定/, node.text)) ??
    null
  );
}

/**
 * 从控件树文本判断广告入口处是不是「正在找广告」或「广告不足」。
 * 都不像就返回 null。
 */
export function readAdEntryHint(nodes: UiNode[]): AdEntryHint | null {
  if (nodes.length === 0) {
    return null;
  }
  const blob = nodes.map((node) => `${node.text} ${node.desc}`).join("\n");
  if (hanTest(AD_INSUFFICIENT_PATTERN, blob)) {
    return { state: "insufficient", confirm: findConfirm(nodes) };
  }
  /**
   * 服务器错误弹窗优先于「正在寻找」：TLS 失败时页面可能同时残留
   * 找广告提示，但真正卡住流程的是错误弹窗，必须走 error 分支。
   */
  const dialog = findAppErrorDialog(nodes);
  if (dialog) {
    return { state: "error", confirm: dialog.button };
  }
  if (hanTest(AD_SEARCHING_PATTERN, blob)) {
    return { state: "searching", confirm: null };
  }
  return null;
}

/** 图片宽高（PNG 头），拿不到返回 null */
function pngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 24) {
    return null;
  }
  // PNG 固定签名 89 50 4E 47 0D 0A 1A 0A，IHDR 的宽高位于 16~23 字节
  if (png.readUInt32BE(0) !== 0x89504e47) {
    return null;
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * 把整屏截图缩到 540 宽 JPEG 再交给视觉模型，和捐赠模块保持同样的压缩策略。
 * 不在 Electron 环境（单测）时退回原 PNG。
 */
function prepareVisionImage(png: Buffer): { data: Buffer; mime: string } {
  try {
    const image = nativeImage.createFromBuffer(png);
    if (!image.isEmpty()) {
      const size = image.getSize();
      const resized = size.width > 540 ? image.resize({ width: 540 }) : image;
      const jpeg = resized.toJPEG(72);
      if (jpeg.length > 0) {
        return { data: jpeg, mime: "image/jpeg" };
      }
    }
  } catch {
    // 不在 Electron 环境时退回原图
  }
  return { data: png, mime: "image/png" };
}

const AD_ENTRY_SYSTEM_PROMPT = "你是手机界面识别助手，只根据给出的手机截图判断，只输出 JSON，不要输出解释。";

const AD_ENTRY_PROMPT = `这是一张手机屏幕截图（点击「观看广告」按钮之后的画面）。请按优先级判断：
A. 弹窗文字「抱歉。廣告不足。請在幾分鐘後再試一次。」：表示没有广告可看 → state="insufficient"，同时找出弹窗里「確認」按钮的中心坐标。
B. 弹窗文字「抱歉，发生了错误。请再试一次」或带「(server error. status code:502)」字样：表示网络/服务器错误 → state="error"，同时找出弹窗里「再试一次」或「确认」按钮的中心坐标。
C. 提示文字「正在尋找最佳廣告，請再等一下!」（简体或繁体、略有出入都算）：表示还在找广告 → state="searching"。
D. 画面主体已经是广告素材本身：全屏或近全屏的视频/图片创意（电影感画面、人物、产品海报），角落常有「Ad」「Sponsored」「Ads served by …」角标、跳过倒计时或播放按钮 → state="ad"。
注意：如果画面是 App 自己的页面（游戏界面、轮盘抽奖界面、商店列表、带「觀看廣告」按钮的任务页），即使上面有广告横幅或按钮也不算 D，应填 state="other"。
只输出 JSON：{"state": "insufficient" | "error" | "searching" | "ad" | "other", "confirm": [x, y] 或 null}
坐标按 0~1000 归一化（图片左上角 (0,0)，右下角 (1000,1000)）。`;

/**
 * 用视觉模型判断广告入口画面：是在找广告、广告不足弹窗，还是其它画面。
 * 失败或解析不了返回 null，由调用方继续等待。
 */
export async function classifyAdEntryWithAi(
  config: AiConfig,
  png: Buffer,
  logger: Logger,
): Promise<AdEntryScreen | null> {
  const image = prepareVisionImage(png);
  const result = await callVision(
    config,
    [
      { type: "text", text: AD_ENTRY_PROMPT },
      {
        type: "image_url",
        image_url: { url: `data:${image.mime};base64,${image.data.toString("base64")}` },
      },
    ],
    logger,
    15_000,
    AD_ENTRY_SYSTEM_PROMPT,
    400,
  );
  if (!result.ok) {
    return null;
  }
  const obj = extractJsonObject(result.content);
  if (!obj) {
    return null;
  }
  const rawState = typeof obj.state === "string" ? obj.state.trim().toLowerCase() : "";
  const state: AdEntryScreen["state"] =
    rawState === "searching"
      ? "searching"
      : rawState === "insufficient"
        ? "insufficient"
        : rawState === "ad"
          ? "ad"
          : rawState === "error"
            ? "error"
            : "other";
  let confirm: [number, number] | null = null;
  const rawConfirm = obj.confirm;
  if (Array.isArray(rawConfirm) && rawConfirm.length === 2) {
    const x = Number(rawConfirm[0]);
    const y = Number(rawConfirm[1]);
    if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1000 && y >= 0 && y <= 1000) {
      confirm = [x, y];
    }
  }
  logger.debug("ad", "广告入口画面识别", { state, hasConfirm: Boolean(confirm) });
  return { state, confirm };
}

/**
 * 等待广告真正开始。
 *
 * - 前台 Activity 变成广告页 → ad；
 * - 出现「正在尋找最佳廣告」→ 继续等，同时提示「正在寻找广告…」；
 * - 出现「廣告不足」→ 点确认关掉弹窗 → no-ads；
 * - 等待超时仍未进入广告 → timeout（调用方按无广告处理，绝不进入广告阶段）；
 * - 用户中止 → aborted。
 */
export async function waitForAdStart(deps: AdStartDeps): Promise<AdStartResult> {
  const { logger } = deps;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const maxWaitMs = deps.maxWaitMs ?? 60_000;
  let lastVisionAt = 0;
  let sawSearching = false;
  let ruleDumpUsable = Boolean(deps.dumpNodes);

  const tapDialogConfirm = async (x: number, y: number, source: string): Promise<void> => {
    logger.info("ad", "广告不足：点击弹窗确认关闭", { x, y, source });
    await deps.humanTap(x, y, "dismiss-popup");
    await deps.humanPause(600);
  };

  /**
   * 服务器错误弹窗：点「再试一次」让 app 自己重发请求。
   * 弹窗是静态原生对话框，控件树一般读得到按钮；视觉坐标兜底。
   * 返回后由外层决定是否继续观察——节点恢复时这一枪往往就是救活的。
   */
  const tapErrorRetry = async (
    confirm: UiNode | null,
    visionPoint: [number, number] | null,
    shot: Buffer | null,
  ): Promise<void> => {
    if (confirm) {
      logger.info("ad", "服务器错误弹窗：点击再试一次", {
        x: Math.round(confirm.x + confirm.width / 2),
        y: Math.round(confirm.y + confirm.height / 2),
        source: "ui",
      });
      await deps.humanTap(
        Math.round(confirm.x + confirm.width / 2),
        Math.round(confirm.y + confirm.height / 2),
        "dismiss-popup",
      );
      await deps.humanPause(800);
      return;
    }
    if (visionPoint && shot) {
      const size = pngSize(shot);
      if (size) {
        const x = Math.round((visionPoint[0] / 1000) * size.width);
        const y = Math.round((visionPoint[1] / 1000) * size.height);
        logger.info("ad", "服务器错误弹窗：点击再试一次", { x, y, source: "vision" });
        await deps.humanTap(x, y, "dismiss-popup");
        await deps.humanPause(800);
      }
    }
  };

  /**
   * 连续看到服务器错误弹窗的次数。
   *
   * 点一次「再试一次」后弹窗消失、回到正常页面 → 清零继续等广告；
   * 连续 2 次（重试无效，节点还是断）→ 立刻返回 server-error 交外层，
   * 绝不再走广告不足那种 15/30/60/180/300 秒的长梯度。
   */
  let errorSightings = 0;

  /**
   * 控件树路线的服务器错误检查（视觉/规则两条路线共用）。
   * 返回 true 表示已达连续 2 帧阈值、调用方应立刻返回 server-error；
   * 返回 false 表示没看到错误弹窗（或只看到第一次，已点过重试）。
   */
  const checkErrorViaDump = async (): Promise<boolean> => {
    if (!deps.dumpNodes) {
      return false;
    }
    const nodes = await deps.dumpNodes().catch(() => []);
    const dialog = nodes.length > 0 ? findAppErrorDialog(nodes) : null;
    if (!dialog) {
      return false;
    }
    errorSightings += 1;
    logger.info("ad", "控件树出现服务器错误弹窗", { sightings: errorSightings });
    deps.onStatus?.("检测到应用报服务器错误（节点/网络异常），正在点击重试");
    if (errorSightings >= 2) {
      return true;
    }
    await tapErrorRetry(dialog.button, null, null);
    return false;
  };

  /** 最近一次视觉识别是否失败（中转超时/报错），失败时退回控件树判断 */
  let visionFailed = false;
  /** 上次控件树兜底判断的时间，避免每轮都抓（dump 在动画页很慢） */
  let lastDumpAt = -10_000;
  /** 上次「服务器错误弹窗」控件树补查的时间（无视觉模型路线） */
  let lastErrorCheckAt = -10_000;
  /**
   * 视觉连续判定「广告素材已在播放」的次数。
   *
   * ══ 真机实测（2026-12-25 小米用户）══
   * Meta Audience Network 广告全屏播放 60 秒，Activity 名单没收录、
   * 控件树受保护 dump 失败、旧 prompt 只认「找广告/广告不足」——
   * 三道检测全瞎，误判「无广告」中断。视觉判 ad 是名单外 SDK 的
   * 最后防线；要求连续 2 次确认，防一次幻觉就误开广告处理。
   */
  let adSightings = 0;

  for (;;) {
    if (deps.isStopped()) {
      return { state: "aborted" };
    }

    // 1. 最快、最可靠的判断：前台已经是广告 Activity
    const desc = await deps.foregroundDescription().catch(() => "");
    if (isAdActivityDescription(desc)) {
      logger.info("ad", "已进入广告页面", { elapsedMs: now() - startedAt });
      return { state: "ad" };
    }

    const elapsed = now() - startedAt;

    // 2. 视觉识别：Toast 提示一般不在控件树里，靠截图看
    if (deps.aiClassify && deps.screenshot && elapsed - lastVisionAt >= 3_000) {
      lastVisionAt = elapsed;
      visionFailed = false;
      let shot: Buffer | null = null;
      try {
        shot = await deps.screenshot();
      } catch (error) {
        logger.debug("ad", "广告入口截图失败", {
          reason: error instanceof Error ? error.message.slice(0, 60) : String(error),
        });
      }
      if (shot) {
        const screen = await deps.aiClassify(shot).catch(() => null);
        if (screen === null) {
          visionFailed = true;
        }
        if (screen?.state === "insufficient") {
          logger.info("ad", "画面出现广告不足弹窗", { elapsedMs: elapsed });
          deps.onStatus?.("没有可播放的广告，正在关闭提示");
          if (screen.confirm) {
            const size = pngSize(shot);
            if (size) {
              const x = Math.round((screen.confirm[0] / 1000) * size.width);
              const y = Math.round((screen.confirm[1] / 1000) * size.height);
              await tapDialogConfirm(x, y, "vision");
            }
          } else if (deps.dumpNodes) {
            // 视觉没给出确认按钮位置时，再从控件树里找一次
            const nodes = await deps.dumpNodes().catch(() => []);
            const confirm = findConfirm(nodes);
            if (confirm) {
              await tapDialogConfirm(
                Math.round(confirm.x + confirm.width / 2),
                Math.round(confirm.y + confirm.height / 2),
                "ui",
              );
            }
          }
          return { state: "no-ads" };
        }
        /**
         * 服务器错误弹窗（TLS 握手失败 / 502）：先点「再试一次」给
         * app 一次自愈机会；连续 2 帧仍在报 → 立刻交外层按节点异常
         * 收尾，进度条明说原因，不再空等。
         */
        if (screen?.state === "error") {
          errorSightings += 1;
          logger.info("ad", "画面出现服务器错误弹窗", { elapsedMs: elapsed, sightings: errorSightings });
          deps.onStatus?.("检测到应用报服务器错误（节点/网络异常），正在点击重试");
          if (errorSightings >= 2) {
            return { state: "server-error" };
          }
          let button: UiNode | null = null;
          if (deps.dumpNodes) {
            const nodes = await deps.dumpNodes().catch(() => []);
            button = findAppErrorDialog(nodes)?.button ?? null;
          }
          await tapErrorRetry(button, screen.confirm, shot);
          // 不 continue：走循环底部的 humanPause，避免没点到按钮时空转
        }
        if (screen?.state === "searching") {
          // 回到「还在找」说明上一轮的 ad 判定是幻觉，清零连续计数
          adSightings = 0;
          if (errorSightings > 0) {
            errorSightings = 0;
          }
          if (!sawSearching) {
            sawSearching = true;
            logger.info("ad", "画面提示正在寻找最佳广告，继续等待，还没进入广告", { elapsedMs: elapsed });
            deps.onStatus?.("正在寻找广告，请稍等…");
          }
        }
        if (screen?.state === "ad") {
          adSightings += 1;
          if (adSightings >= 2) {
            logger.info("ad", "视觉连续确认广告素材已在播放，判定进入广告", {
              elapsedMs: elapsed,
              sightings: adSightings,
            });
            /**
             * ══ 真机实测（2026-12-28 Za 轮盘第 1 支，用户录屏取证）══
             * 视觉连续 2 帧确认进入广告，7 秒后 AdHandler 主循环第一轮
             * adShowingFrom（Activity + 控件树）却判「不在广告」直接
             * return closed——手机其实还停在广告页。两套判定自相矛盾，
             * 后者一票否决，上层误以为广告看完回轮盘，最终报
             * 「轮盘页面意外关闭」。标志传给 AdHandler：视觉确认过的
             * 进入，前几轮「不在广告」必须连续复核才采信。
             */
            return { state: "ad", viaVision: true };
          }
          logger.debug("ad", "视觉判定画面像广告素材，等下一帧复核", { elapsedMs: elapsed });
        } else if (screen && screen.state !== "searching") {
          // other：既不是找广告也不是广告素材，清零
          adSightings = 0;
        }
        /**
         * 截图 + 视觉调用整段可能阻塞 1~15 秒（真机日志 2026-12-22：
         * 点完观看按钮 11.6 秒后才拿到第一次判定结果），这期间广告
         * 完全可能已经加载完成。立即复查前台 Activity，别让
         * 「点击观看广告」节点白等下一轮循环。
         * （insufficient 分支在上面已提前返回，走到这里只可能是其它状态）
         */
        {
          const descAfter = await deps.foregroundDescription().catch(() => "");
          if (isAdActivityDescription(descAfter)) {
            logger.info("ad", "视觉判定期间已进入广告页面", { elapsedMs: now() - startedAt });
            return { state: "ad" };
          }
        }
      }
    }

    // 3. 没配置视觉模型、或视觉调用失败（中转超时/报错）时，退回控件树文本判断。
    //    广告不足弹窗是静态弹窗，控件树通常读得到；动画页面 dump 失败一次后就不再尝试。
    if (
      (!deps.aiClassify || !deps.screenshot || visionFailed) &&
      ruleDumpUsable &&
      deps.dumpNodes &&
      elapsed - lastDumpAt >= 2_000
    ) {
      visionFailed = false;
      lastDumpAt = elapsed;
      const nodes = await deps.dumpNodes().catch(() => []);
      if (nodes.length === 0) {
        // 动画页面上 dump 会失败，不再反复尝试，后面靠 Activity 判断
        ruleDumpUsable = false;
      } else {
        const hint = readAdEntryHint(nodes);
        if (hint?.state === "insufficient") {
          logger.info("ad", "控件树出现广告不足弹窗", { elapsedMs: elapsed });
          deps.onStatus?.("没有可播放的广告，正在关闭提示");
          if (hint.confirm) {
            await tapDialogConfirm(
              Math.round(hint.confirm.x + hint.confirm.width / 2),
              Math.round(hint.confirm.y + hint.confirm.height / 2),
              "ui",
            );
          }
          return { state: "no-ads" };
        }
        if (hint?.state === "error") {
          errorSightings += 1;
          logger.info("ad", "控件树出现服务器错误弹窗", {
            elapsedMs: elapsed,
            sightings: errorSightings,
          });
          deps.onStatus?.("检测到应用报服务器错误（节点/网络异常），正在点击重试");
          if (errorSightings >= 2) {
            return { state: "server-error" };
          }
          await tapErrorRetry(hint.confirm, null, null);
          continue;
        }
        if (hint?.state === "searching") {
          if (errorSightings > 0) {
            errorSightings = 0;
          }
          if (!sawSearching) {
            sawSearching = true;
            logger.info("ad", "控件树提示正在寻找广告，继续等待", { elapsedMs: elapsed });
            deps.onStatus?.("正在寻找广告，请稍等…");
          }
        }
      }
    }

    /**
     * 视觉模型没配置、或视觉路线整轮没触发（截图失败等）时，
     * 服务器错误检查不能只挂在 insufficient/searching 分支上——
     * 错误弹窗页面 dump 大概率是读得到的，这里每 4 秒补查一次。
     */
    if (!deps.aiClassify && deps.dumpNodes && elapsed - lastErrorCheckAt >= 4_000) {
      lastErrorCheckAt = elapsed;
      if (await checkErrorViaDump()) {
        return { state: "server-error" };
      }
    }

    if (elapsed >= maxWaitMs) {
      logger.warn("ad", "等待广告超时，仍未进入广告", { elapsedMs: elapsed, sawSearching });
      return { state: "timeout" };
    }

    if (!(await deps.humanPause(800))) {
      return { state: "aborted" };
    }
  }
}
