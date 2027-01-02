/**
 * 通用激励视频广告处理器。
 *
 * 本模块的每条策略都来自真机实测与用户反馈，覆盖四类广告：
 *
 * ┌──────────────┬────────────────────────────┬──────────────────────────────┐
 * │ 类型          │ 特征                        │ 退出方式                      │
 * ├──────────────┼────────────────────────────┼──────────────────────────────┤
 * │ 普通视频广告   │ 播完出现右上角 X             │ 点 X                          │
 * │ 可试玩答题广告 │ id=playable + question-text │ 答题推进到 endcard → 找 X      │
 * │ 小游戏广告     │ 游戏画面，无 X               │ 先等待；不行则在画面内交互推进   │
 * │ 下载类广告     │ 有「下载」按钮，无 X          │ 点下载 → 左上角 Google Play → X │
 * │ 结束页无关闭键 │ 像问卷页，一开始没有 X        │ 点页面或等几秒 → Google Play → X │
 * └──────────────┴────────────────────────────┴──────────────────────────────┘
 *
 * 核心原则（用户明确要求，已实现为代码约束）：
 *
 * 1. **关不掉才重启 App**。四层都找不到关闭入口时，强制关掉再打开 IdolChamp，
 *    把结果标成 skipped，由轮盘重新进页面继续看下一条。不要在广告里干等。
 *
 * 2. **绝不点击任何投票元素**。每次点击前都通过 VoteGuard 校验，
 *    这是不可协商的业务红线（详见 safety/vote-guard.ts）。
 *
 * 3. **不盲点广告内容**。普通页面找不到关闭热区时只等待。
 *    唯一例外是 Google Play 安装浮层：叉画在画面上，节点树里没有它，
 *    这时按右上角的固定位置点，并且绝不点绿色的「安装」。
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UiNode } from "../../shared/api";
import type { AdbDriver } from "../device/adb";
import type { Logger } from "../core/logger";
import { VoteGuard, type TapPurpose } from "../safety/vote-guard";
import { bottomLeftCountdown, decodePngRgba, findInstallPill, findPlayBadge, findPlayCapsule, findPlayTopBadge } from "./play-badge";
import { cropImage, downscaleImage, encodePngRgba, frameDistance, type RgbaImage } from "./image-util";
import {
  AD_ACTIVITY_PATTERN,
  findAppErrorDialog,
  findContinueNode,
  findCountdownTextNode,
  looksLikeMiniGame,
  pageLooksLikeWebAd,
  readCountdownDigits,
  treeHasWebView,
} from "./ad-layers";
import {
  loadButtonTemplates,
  matchButtonTemplates,
  resolveTemplateDir,
  type ButtonKind,
  type ButtonTemplate,
  type TemplateHit,
} from "./template-match";
import { findAdGlyphs, hasNotificationBanner, type GlyphHit } from "./ad-glyphs";
import { dismissAdCooldown, dismissNoMoreAds } from "./ad-cooldown";
import { hanIncludes, hanTest } from "../text/han";

/* -------------------------------------------------------------------------- */
/*                                    类型                                     */
/* -------------------------------------------------------------------------- */

/** 广告类型 */
export type AdKind = "video" | "quiz" | "game" | "download" | "unknown";

/**
 * 广告处理结果。
 *
 * ══ 为什么没有 timeout ══
 *
 * 用户规则（2026-12-18）原要求「75 秒仍无结束标识就按异常流程处理」，
 * 而异常流程就是
 * 重启应用重走任务 —— 与规则 2 的未知广告完全同一条出路。
 * 因此超时与找不到关闭控件都收敛成 `skipped`，只在日志/进度条文案上区分原因。
 *
 * 旧版还留着 `timeout` 表示「尽力了但没关掉，交给上层决定」，
 * 上层轮盘据此只记失败不重启，广告就一直卡在屏幕上。
 * 现在处理器自己负责重启，`timeout` 已无返回点，
 * 保留这个成员只会让上层写出永不执行的分支，故删除。
 */
export type AdOutcome = "closed" | "aborted" | "skipped" | "cooldown" | "exhausted";

/** 处理过程统计，用于日志复盘与「是否该重启」的判断 */
export interface AdStats {
  /** 尝试关闭的次数 */
  attempts: number;
  /** 答题数量 */
  quizAnswered: number;
  /** 是否走过 Google Play 路径 */
  usedGooglePlay: boolean;
  /** 是否尝试过小游戏交互 */
  triedGameInteraction: boolean;
  /** 总耗时 */
  elapsedMs: number;
  /** 通过 resource-id 命中关闭按钮的次数（置信度最高的路径） */
  closeIdHits: number;
  /** AI 兜底成功关闭的次数 */
  aiDecisions: number;
}

/** 处理器依赖 */
export interface AdHandlerDeps {
  /** adb 驱动 */
  driver: AdbDriver;
  /** 设备序列号 */
  serial: string;
  /** 日志器 */
  logger: Logger;
  /** 抓取 UI 树 XML，失败返回空串 */
  dumpUiXml: (timeoutMs?: number) => Promise<string>;
  /** 拟人化等待，返回 false 表示被用户中止 */
  humanPause: (ms?: number) => Promise<boolean>;
  /** 是否已被用户要求停止 */
  isStopped: () => boolean;
  /**
   * 拟人化点击：点击前延迟 → 点击 → 点击后延迟。
   *
   * 为什么必须封装成一个方法而不是让调用方自己拼：
   * 之前 7 个点击点里有 3 个完全没延迟、4 个只做了「点击后」延迟，
   * beforeAction() 从未被调用，导致「点击前 1–6 秒」和「走神停顿」都不存在。
   * 封装成原子操作后，任何新增点击都自动带上完整的拟人化序列。
   *
   * @returns false 表示被用户中止，调用方应放弃本次点击
   */
  humanTap: (x: number, y: number, purpose: TapPurpose) => Promise<boolean>;
  /**
   * AI 决策兜底（可选）。
   *
   * 只有配置了大模型且启用了兜底时才会传入。
   * 返回值是「该点的坐标」，null 表示 AI 也无法判断。
   *
   * ══ 为什么 AI 只能作为最后一层兜底 ══
   *
   * 1. **成本**：每次调用消耗用户自己的 token，不能每轮都问；
   * 2. **延迟**：一次调用 1–5 秒，比直接按规则点慢得多；
   * 3. **可靠性**：规则命中的准确率仍然高于模型猜。
   *
   * 因此调用顺序固定为「id 精确匹配 → 几何定位 → 各类广告策略 → AI 兜底」。
   * 只有当所有规则都没找到可点的东西时，才动用 AI。
   */
  aiDecide?: (
    intent: "close-ad" | "claim-reward" | "dismiss-popup",
    nodes: UiNode[],
  ) => Promise<{ x: number; y: number } | null>;
  /**
   * 看顶部和底部两张裁剪图。
   * 只有配置了支持看图的模型时才会传入。
   */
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
  /**
   * 视觉答题兜底（Rapidata 这类「哪个徽标不包含自行车？」）。
   *
   * 题干在网页里、选项是图片，DOM 词库路径接不住；
   * 把整屏截图交给模型读题，返回正确选项在截图内的像素坐标。
   * 只有配置了支持看图的模型时才会传入。
   */
  aiQuiz?: (
    png: Buffer,
    screen: { width: number; height: number },
  ) => Promise<{ x: number; y: number; reason: string } | null>;
  /**
   * 视觉模型找「Google Play」文字按钮（可选）。
   *
   * ══ 为什么需要 ══
   * 像素识别器按样式写：暗底胶囊、白底胶囊、蓝色 INSTALL 条……
   * 广告平台每换一次皮肤就要补一个识别器（2026-12-23 用户指出）。
   * 模型读「Google Play」字样不关心按钮长什么样，是样式无关的兜底。
   * 只在像素识别连续落空时调用，一支广告限 3 次。
   */
  aiPlayLocate?: (
    png: Buffer,
    screen: { width: number; height: number },
  ) => Promise<{ x: number; y: number; reason: string } | null>;
  /**
   * 通用「截图 + 候选文案 → 按钮中心坐标」视觉定位（可选）。
   *
   * 挽留弹窗（确认关闭？/ 继续观看）的按钮经常不在控件树里，
   * DOM 路径接不住时走这里。与 aiPlayLocate 同一实现，只是文案不同。
   */
  aiLocateText?: (
    png: Buffer,
    keywords: string[],
    screen: { width: number; height: number },
  ) => Promise<{ x: number; y: number; reason: string } | null>;
  /** 把这一支广告已经花了多久告诉进度条 */
  onStatus?: (message: string) => void;
  /**
   * 入口层是「视觉连续确认」判定进入广告的（Activity 名单没命中）。
   *
   * ══ 真机实测（2026-12-28 Za 轮盘第 1 支，用户录屏取证）══
   * 入口用视觉确认了广告在播，主循环第一轮 adShowingFrom
   * （Activity + 控件树）却判「不在广告」直接 return closed——
   * 手机还停在广告页，上层却以为广告看完回了轮盘，最终误报
   * 「轮盘页面意外关闭」。带此标志时，「不在广告」必须连续两轮
   * 复核（中间还要求画面静止）才采信，warmup 期内一律不采信。
   */
  adEnteredByVision?: boolean;
}

/* -------------------------------------------------------------------------- */
/*                                  时间参数                                   */
/* -------------------------------------------------------------------------- */

/**
 * 时间参数。
 *
 * ══ 用户明确规定的超时规则（2026-12-18）══
 *
 * 「单条广告从进入广告页面开始计时，广告正常时长一般不超过 65 秒；
 *   计时到达 75 秒仍没有出现广告结束标识、跳过按钮、奖励解锁入口，
 *   判定广告超时卡住，按异常流程处理。」
 *
 * 因此总预算是 **75 秒**，不再是旧版的 5 分钟。
 * 旧版「先纯等 30 秒黑屏期」也必须去掉：真机实测广告 3–6 秒就画出来了，
 * 空等 30 秒等于把一半预算浪费在什么都不做上，
 * 而且这段时间里关闭按钮可能已经出现又消失。
 *
 * 现在的做法是**从第一秒就开始轮询**，只留一个很短的加载宽限期，
 * 期间不做「找不到关闭入口就放弃」的判断，避免把加载中的黑屏误判成卡死。
 */
const TIMING = {
  /** 进入广告后的加载宽限期：这期间只观察，不判定卡死 */
  warmupMs: 6_000,
  /** 单轮轮询间隔（用户要求缩短节奏：2s → 1.2s） */
  pollIntervalMs: 1_200,
  /**
   * 「未知广告」最早允许判定时刻。
   *
   * ══ 真机实测（2026-12-24 轮盘第 1 支，用户截图取证）══
   * klook 视频广告才播 23.6 秒、两层采样各一轮，所有识别器都没命中，
   * 就直接判「未知广告，未找到关闭控件」重启了——可视频根本没播完，
   * 叉和 Play 徽标本来就是播完才出现的东西。
   * 视频广告常见 30~60 秒，60 秒前一律继续轮询等待；60 秒后仍
   * 一无所获才按「未知广告」提前放弃。
   * 注意：见过倒计时的广告不适用——那是明确在播的正常广告，
   * 要等满预算按「超时卡住」判（ad-budget 既有契约）。
   */
  unknownAdGiveUpMs: 60_000,
  /**
   * 单条广告总预算。
   *
   * 用户规定（2026-12-18）原为 75 秒；真机实测（2026-12-22）发现
   * 广告页的 dump 截图本身很慢（一轮 6~10 秒），75 秒只够轮询 8~10 轮；
   * 而 Rapidata 这类视频播完后左上角「Google Play」徽标只亮 2~3 秒，
   * 恰好落在两轮采样之间就永远看不见，最后被误判超时。
   * 用户同意（2026-12-22）放开限制到 90 秒；再调（2026-12-28 用户指令）：
   * 真机有两支广告擦着 90 秒边过（12-28 日志 elapsedMs 91283/91717），
   * 宽限到 **95 秒**。判定逻辑不变——到点仍无结束标识/跳过/奖励入口
   * 才按异常处理。多段顺延后首段封顶自然变为 95+45=140 秒，
   * 总硬顶 countdownBudgetCapMs 185 秒（用户 2026-12-28 改口径：
   * 原 180 会把两次 45 秒顺延截断成 40 秒，直接放宽到 95+45+45 给满）。
   */
  totalTimeoutMs: 95_000,
  /** 正常广告时长上限（用户给的参考值 65 秒），仅用于日志与进度提示 */
  normalMaxMs: 65_000,
  /** 点击后等待界面响应 */
  afterTapMs: 1_800,
  /**
   * 倒计时还在走时，最多等到第几秒。
   * 超过这个点就不再因为「角落有数字」而继续等——
   * 那多半是游戏画面里的分数，不是倒计时。
   * 随总预算从 68 放宽到 82；2026-12-28 预算 90→95 时同步 82→87。
   */
  countdownWaitUntilMs: 87_000,
  /**
   * 多段广告每确认进入新的一段，预算顺延的毫秒数。
   *
   * ══ 真机实测（2026-12-23 16:13 星星第 6 次，用户截图取证）══
   * ShopBack 三段式广告：第一段烧掉 70 秒，点箭头进第二段后
   * 新倒计时 9→4 还在走、Play 刚找到并点下（16:13:23），
   * 两秒后 90.45 秒预算到点被强制重启——叉就差一步出现了。
   * 90 秒对单段广告够用，对多段广告是结构性不够。
   * 规则：点跳转箭头且页面确实变化（= 进入新段）才顺延，
   * 每次 45 秒，最多 2 次（总上限 185 秒），防止假箭头无限续命。
   */
  segmentExtendMs: 45_000,
  /** 多段广告预算顺延次数上限 */
  maxSegmentExtensions: 2,
  /**
   * Meta（Facebook AudienceNetwork）多段广告专用顺延上限。
   *
   * ══ 模拟器留档取证（2027-01-02 第八轮 9 张卡死截图）══
   * Meta 激励视频没有 X 关闭按钮，唯一出口是右上角 ▶| 跳过按钮；
   * 且是「Ad 1 of 2 → Ad 2 of 2 → endcard」的长多段结构，换段
   * 至少要 3 次点击。旧配额 2 次（硬顶 185 秒）每次都在 endcard
   * 出现前烧穿，9 支全部白卡到超时重启。
   * Meta 确认广告放宽为 3 次顺延、总硬顶 230 秒（= 95 + 45×3）。
   */
  metaMaxSegmentExtensions: 3,
  /** Meta 多段广告总预算硬顶（95 + 45×3，三次顺延给满） */
  metaBudgetCapMs: 230_000,
  /**
   * 「预算跟着 SDK 倒计时走」的收尾余量。
   *
   * ══ 真机实测（2026-12-24 15:07 星星第 1 支，用户质疑 135 秒不够）══
   * 这支 Míntegral 试玩广告的 SDK 倒计时开局就报「107s后即可获得奖励」——
   * 比 90 秒基础预算还长。82 秒等待闸一到期，程序提前去点叉 →
   * 弹挽留 → 点继续观看 → 顺延 45 秒；等 126 秒倒计时真归零时，
   * 预算只剩 6 秒，唤醒循环一占轮就在 135.9 秒判超时——
   * 而广告自始至终在正常播，纯粹是预算结构性不够。
   * 规则：DOM 读到还在走秒的倒计时时，若「已用时 + 剩余秒数 +
   * 本余量」超过当前预算，把预算顺延到倒计时走完后再留足关窗时间；
   * 封顶 countdownBudgetCapMs，防止假倒计时无限续命。
   */
  countdownBudgetMarginMs: 25_000,
  /** 倒计时自适应后的单条广告总预算硬顶（= 95 + 45 + 45，两次顺延给满） */
  countdownBudgetCapMs: 185_000,
  /**
   * 主动把 Google Play 叫出来的时机。
   *
   * 用户规则（2026-12-21 再强调）：没有倒计时的广告，等一会儿点一下
   * 页面就会出现 Google Play。45 秒太晚——点完再等叉出现根本来不及，
   * 提前到 25 秒，给「叫醒 → 找位置 → 点 Play → 等叉出现」留完整窗口。
   * 必须明显早于 75 秒总预算。
   */
  revealPlayAtMs: 25_000,
  /** 小游戏：先等这么久看会不会自动结束 */
  gameWaitBeforeInteractMs: 20_000,
  /** 小游戏：交互尝试上限 */
  gameMaxInteractions: 12,
  /** 小游戏：每次交互间隔 */
  gameInteractionIntervalMs: 1_200,
  /** 答题后等待下一题加载 */
  quizNextDelayMs: 2_000,
  /**
   * 同一广告内最多询问几次 AI。
   *
   * 取 3 而不是无限：每次调用都花用户自己的 token，
   * 若模型连续 3 次都判断不出，继续问也不会有结果，
   * 不如尽快超时交给上层决定是否重启 App。
   */
  aiMaxAttempts: 3,
} as const;

/** 单条广告总预算（毫秒），导出给回归测试引用，避免测试写死数字 */
export const AD_TOTAL_TIMEOUT_MS = TIMING.totalTimeoutMs;

/**
 * 未知广告且找不到任何关闭控件时的统一说明。
 *
 * 用户要求原文：「在程序进度日志 / 进度条上标注原因：
 * 『未知广告，未找到关闭控件，重启应用重试』」。
 * 文案必须逐字一致，界面与日志共用这一个常量，避免两处写法不同。
 */
export const UNKNOWN_AD_RESTART_NOTICE = "未知广告，未找到关闭控件，重启应用重试";

/** 超时卡住的统一说明（同样要上进度条） */
export const AD_TIMEOUT_NOTICE = "广告超时卡住，重启应用重试";

/** 广告播放中应用报服务器错误（TLS 失败/502）的进度条说明 */
export const APP_ERROR_AD_NOTICE = "节点/网络异常：应用报服务器错误，重启应用重试";

/**
 * 跳出应用（浏览器/Play 商店弹窗）连续拉回无效的统一说明。
 * 2027-01-02 自2.log：Play 底部弹窗抢焦点，旧代码无限拉回约 20 分钟。
 */
export const LEFT_APP_STUCK_NOTICE = "误跳出应用后连续拉回无效，重启应用重试";

/** IdolChamp 包名。广告还在这个包里；跳去浏览器后包名会变 */
export const HOST_PACKAGE = "com.nwz.ichampclient";

/**
 * 假点黑名单「同一位置」判定半径（px），随屏宽等比缩放。
 *
 * 基准：1236 宽屏上旧版写死的 90px（占 7.3%）。换 2K/1080p/720p
 * 屏幕按比例伸缩，并夹在 [48, 160]：小屏再小会让相邻两角误合成
 * 同一点，大屏再大会让黑名单吞掉半条边。单测直接对函数值断言。
 */
export function blacklistRadiusFor(width: number): number {
  if (width <= 0) {
    return 90;
  }
  return Math.max(48, Math.min(160, Math.round(width * 0.073)));
}

/**
 * 前台是不是已经离开 IdolChamp。
 *
 * 读不到包名时不当成离开，避免一次 dumpsys 失败就把广告判结束。
 * 权限框和系统状态栏也不是浏览器。
 */
export function leftHostApp(pkg: string | null): boolean {
  if (!pkg || pkg === HOST_PACKAGE) {
    return false;
  }
  if (pkg === "android" || pkg === "com.android.systemui" || pkg.endsWith("permissioncontroller")) {
    return false;
  }
  return true;
}

/**
 * 「点了页面变了但广告没关」的假叉计数（2027-01-02 自2.log 修复）。
 *
 * AppLovin 托管 Meta 广告实测：形状层反复把海报花纹打成 0.84 分假叉，
 * 每点一次素材换帧（页面"变了"），旧逻辑 changed:true → 永不拉黑，
 * 同一坐标循环到预算烧穿。同一点（黑名单半径内）累计 3 次即定罪。
 *
 * @param counts 该支广告的累计表（就地更新）
 * @returns doomed=true 表示本次记录后达到定罪线，调用方应拉黑该点
 */
export function noteCloseActIn(
  counts: Array<{ x: number; y: number; acts: number }>,
  x: number,
  y: number,
  radius: number,
): { acts: number; doomed: boolean } {
  const hit = counts.find(
    (point) => Math.abs(point.x - x) < radius && Math.abs(point.y - y) < radius,
  );
  if (hit) {
    hit.acts += 1;
    return { acts: hit.acts, doomed: hit.acts >= 3 };
  }
  counts.push({ x, y, acts: 1 });
  return { acts: 1, doomed: false };
}

/** 跳出应用连续拉回升级重启的定罪线（2027-01-02 自2.log：旧版无限循环 20 分钟） */
export const LEFT_APP_RETURN_LIMIT = 6;

/** 连续拉回 streak 是否已达升级重启定罪线 */
export function leftAppStreakDoomed(streak: number): boolean {
  return streak >= LEFT_APP_RETURN_LIMIT;
}

/**
 * 关闭叉必须贴着屏幕四边。
 *
 * 模板搜索窗有屏幕宽度的 38%，窗内靠中间的命中是广告画面。
 * 2026-12-17 第二次星星广告把 skip2 认在 (414, 213)，约在宽度 33% 处，
 * 点下去就打开了浏览器。真正贴边的叉，例如 (1148, 350)，才会留下来。
 */
export function closeHitNearEdge(x: number, y: number, width: number, height: number): boolean {
  if (width <= 0 || height <= 0) {
    return false;
  }
  const nearSide = x <= width * 0.3 || x >= width * 0.7;
  /**
   * ══ 上缘 22% → 28%（2026-12-21 真机）══
   * TikTok 网页广告的内嵌视频卡片带上下黑边，关闭叉画在卡片右上角，
   * 实测在 y ≈ 24%。22% 的闸把它挡在门外。28% 仍在画面上部，
   * 不会放进真正的广告内容区（正中 30%–70%）。
   */
  const nearEnd = y <= height * 0.28 || y >= height * 0.78;
  return nearSide && nearEnd;
}

/**
 * 广告轮询里单次 UI 树抓取的超时时间（毫秒）。
 *
 * 为什么必须比驱动默认的 15 秒再短一点：
 * 实测广告页面大量使用 WebView / SurfaceView，`uiautomator dump`
 * 会一直等到超时。驱动内部还会重试一次（普通 → compressed），
 * 一次抓取最坏耗掉 80 秒。
 *
 * 真机实测（2026-12-16 18:52–18:53）第一轮就卡了 42 秒，
 * 第二轮又卡了 15 秒——5 分钟总预算被两次读屏吃掉近 1 分钟，
 * 留给「发现 X 并点掉」的轮次所剩无几。
 *
 * 广告形态是动态变化的：读屏失败说明当下读不到，再等也没用，
 * 不如快速放弃、过几秒重试。因此这里用短超时 + 快速轮转。
 */
const AD_DUMP_TIMEOUT_MS = 12_000;

/**
 * 还停在广告上的特征。
 *
 * 博朗这支广告没有单独的广告 Activity，包名仍是 IdolChamp。
 * 只认 AppLovin / Fyber 这类 Activity 名，会把已经露出关闭按钮的页面当成「广告结束」。
 */
const AD_STILL_OPEN_PATTERN =
  /beeswax|ad-wrapper|ad_container|playable|ia_endcard|ia_ad_content|button_fullscreen_close|fullscreen_close|Advertisement|inter_container|inter_main|inter_native_ad_view|inter_end_page|inter_btn_close|bigo_ad_btn_close|inter_ad_label/i;

/**
 * 广告关闭按钮的 resource-id 特征（**最高置信度定位手段**）。
 *
 * ══ 这是真机实测的重大发现 ══
 * 之前只靠「右上角 + 面积小 + 可点击」的几何猜法找关闭按钮，
 * 结果在 Fyber 广告上完全失效——因为猜法依赖面积阈值与角标区域，
 * 稍有偏差就找不到，然后一直等到 5 分钟超时。
 *
 * 实测 dump 出来的真实结构（Fyber / Inneractive）：
 *   id/close_button_container        [1108,135][1236,263]  clickable=false
 *   id/ia_clickable_close_button     [1108,135][1236,263]  clickable=true   ← 要点的就是这个
 *   id/ia_fl_close_button            [1132,159][1212,239]  clickable=false（纯图标）
 *
 * 有 id 就不该去猜。按 id 命中直接点击，成功率接近 100%，
 * 几何猜法只作为「未知 SDK」的最后兜底。
 */
/**
 * 控件 id 里出现 close / skip / dismiss 就当关闭按钮。
 *
 * 不能只匹配「结尾刚好是 close」。
 * 真机上博朗这支广告的按钮 id 是 `button_fullscreen_close`，
 * 旧规则要求 `/close` 或 `close_button` 结尾，所以一直当成没有关闭按钮。
 */
const CLOSE_ID_PATTERN = /(?:^|[^a-z])(?:close|skip|dismiss)(?:[^a-z]|$)/i;

/** 按钮上只写了一个叉，或写了关闭、close、跳过 */
const CLOSE_MARK_PATTERN = /^(?:x|×|✕|✖|╳|✗|✘|х)$/i;
const CLOSE_WORD_PATTERN = /关闭|關閉|跳过|跳過|close|skip|dismiss/i;

/**
 * 按 resource-id 查找关闭按钮（纯函数，便于测试）。
 *
 * 挑选优先级（依据实测的 Fyber 三层结构）：
 * 1. clickable=true 且面积不过大 → 直接点它
 * 2. 没有可点击的 → 取面积最小的那个（通常是 X 图标本体，
 *    其父容器已绑定点击事件，点图标同样有效）
 *
 * 为什么限制面积：广告页常有覆盖全屏的可点击容器，
 * 若不加面积上限会把整个广告内容区当成关闭按钮，
 * 点下去反而跳转应用商店。
 *
 * @param nodes 当前界面的 UI 节点
 * @returns 命中的关闭节点；没有则 null
 */
function looksLikeClose(node: UiNode): boolean {
  if (CLOSE_ID_PATTERN.test(node.resourceId)) {
    return true;
  }
  const label = `${node.text} ${node.desc}`.trim();
  if (!label || label.length > 16) {
    return false;
  }
  return CLOSE_MARK_PATTERN.test(label) || hanTest(CLOSE_WORD_PATTERN, label);
}

/**
 * 「确认关闭？关闭后您将不会获得任何奖励」挽留弹窗。
 *
 * ══ 真机实测（2026-12-24 13:34 轮盘第 2 支 MBridge 试玩广告）══
 * 左上角「9s后可获得奖励」还在走，形状层把右上角 0.97 分的叉点了，
 * 弹出这个确认框。之后整整一分钟程序原地打转：
 * 弹窗里的「确认关闭」按钮文字带「关闭」二字，每轮都被 findCloseNode
 * 认成关闭入口（close:true），再被 VoteGuard 白名单拦下（拦得对，
 * 绝不能点确认关闭）；可代码里没有任何「继续观看」的识别逻辑，
 * 形状层只扫四角看不见中央弹窗，模型层反复报弹窗后面那个点不动的叉。
 * 正确动作：见到这个弹窗就点「继续观看」，等倒计时走完再点叉。
 */
const RETAIN_DIALOG_PATTERN = /关闭后.{0,12}(?:不会|不會|无法|無法|不得)/;

/** 挽留弹窗里的「继续观看」按钮文案（简繁/英文） */
const CONTINUE_WATCH_PATTERN = /继续观看|繼續觀看|继续播放|繼續播放|继续看|繼續看|continue watching|keep watching|继续|繼續/i;

/**
 * 找挽留弹窗里的「继续观看」按钮（纯函数，便于测试）。
 *
 * 前提：画面里必须同时存在「关闭后…不会获得…」样式的弹窗文案，
 * 避免把游戏画面里孤零零的「继续」按钮误当成挽留弹窗。
 */
export function findRetentionContinueNode(nodes: UiNode[]): UiNode | null {
  const blob = nodes.map((node) => `${node.text} ${node.desc}`).join("\n");
  if (!hanTest(RETAIN_DIALOG_PATTERN, blob)) {
    return null;
  }
  const candidates = nodes
    .filter((node) => {
      const label = `${node.text} ${node.desc}`.trim();
      if (!label || label.length > 12) {
        return false;
      }
      if (!hanTest(CONTINUE_WATCH_PATTERN, label)) {
        return false;
      }
      /** 全屏容器里也常带「继续」字样，按钮本体不会超过这个面积 */
      return node.width * node.height > 0 && node.width * node.height < 300_000;
    })
    .sort((a, b) => a.width * a.height - b.width * b.height);
  return candidates[0] ?? null;
}

/** 画面里是否存在挽留弹窗文案（按钮不在控件树时的视觉兜底触发条件） */
export function hasRetentionDialog(nodes: UiNode[]): boolean {
  const blob = nodes.map((node) => `${node.text} ${node.desc}`).join("\n");
  return hanTest(RETAIN_DIALOG_PATTERN, blob);
}

export function findCloseNode(nodes: UiNode[]): UiNode | null {
  const matched = nodes.filter((node) => looksLikeClose(node));
  if (matched.length === 0) {
    return null;
  }

  // 优先可点击的，且面积不要太大（防止误点整个广告内容区）
  const clickable = matched
    .filter((n) => n.clickable && n.enabled && n.width * n.height < 200_000)
    .sort((a, b) => a.width * a.height - b.width * b.height);
  if (clickable[0]) {
    return clickable[0];
  }

  // 没有可点击的：用最小面积的那个（通常是 X 图标本体）
  const smallest = matched
    .filter((n) => n.enabled && n.width > 0 && n.height > 0)
    .sort((a, b) => a.width * a.height - b.width * b.height);
  return smallest[0] ?? null;
}

/**
 * 没有 close 字样时，在广告画面或屏幕的四个角里找小按钮。
 *
 * 关闭按钮不固定在右上角。博朗这支在广告卡片的左上角，
 * 别的广告会在左下或右下。只扫屏幕右上角会把这些叉全部漏掉。
 */
export function findCornerCloseNode(nodes: UiNode[]): UiNode | null {
  if (nodes.length === 0) {
    return null;
  }

  const screen = estimateScreen(nodes);
  const adBox = nodes
    .filter((node) => /advertisement/i.test(`${node.text} ${node.desc}`))
    .sort((a, b) => b.width * b.height - a.width * a.height)[0];
  const regions = adBox
    ? [adBox, { x: 0, y: 0, width: screen.width, height: screen.height }]
    : [{ x: 0, y: 0, width: screen.width, height: screen.height }];
  const skipLabel = /info|shop|install|安装|安裝|下载|下載|interested|report|applovin/i;

  const candidates = nodes
    .filter((node) => {
      if (!node.clickable || !node.enabled || node.width <= 0 || node.height <= 0) {
        return false;
      }
      if (node.width * node.height >= 60_000) {
        return false;
      }
      if (skipLabel.test(`${node.text} ${node.desc}`) || isAdChoicesMenu([node])) {
        return false;
      }
      const center = nodeCenter(node);
      return regions.some((region) => inAnyCorner(center, region));
    })
    .sort((a, b) => a.width * a.height - b.width * b.height);

  return candidates[0] ?? null;
}

/** 点是否落在一块区域四个角的 22% 范围内 */
function inAnyCorner(
  point: { x: number; y: number },
  region: { x: number; y: number; width: number; height: number },
): boolean {
  const marginX = region.width * 0.22;
  const marginY = region.height * 0.22;
  const nearLeft = point.x < region.x + marginX;
  const nearRight = point.x > region.x + region.width - marginX;
  const nearTop = point.y < region.y + marginY;
  const nearBottom = point.y > region.y + region.height - marginY;
  return (nearLeft || nearRight) && (nearTop || nearBottom);
}

/** 节点里还能看到广告结束页，不能当成已经回到轮盘 */
export function adStillOpen(nodes: UiNode[]): boolean {
  if (pageLooksLikeWebAd(nodes)) {
    return true;
  }
  return nodes.some((node) =>
    AD_STILL_OPEN_PATTERN.test(`${node.resourceId} ${node.text} ${node.desc}`),
  );
}

/* -------------------------------------------------------------------------- */
/*                                  UI 树工具                                  */
/* -------------------------------------------------------------------------- */

/** 解码 XML 实体（主要是 `&#10;` 换行与引号） */
function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/**
 * 从 uiautomator XML 解析节点列表。
 *
 * 用正则而不是完整 XML 解析器：uiautomator 输出格式极其稳定
 * （固定属性顺序、无嵌套文本），正则足够且更快。
 */
export function parseUiNodes(xml: string): UiNode[] {
  const nodes: UiNode[] = [];
  const re = /<node\b([^>]*)>/g;
  let match: RegExpExecArray | null;
  let index = 0;

  while ((match = re.exec(xml)) !== null) {
    const attrs = match[1] ?? "";
    const get = (name: string): string => {
      const m = attrs.match(new RegExp(`${name}="([^"]*)"`));
      return m?.[1] ?? "";
    };

    const bm = get("bounds").match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
    if (!bm) {
      continue;
    }

    nodes.push({
      index: index++,
      text: decodeEntities(get("text")),
      desc: decodeEntities(get("content-desc")),
      resourceId: get("resource-id"),
      className: get("class"),
      clickable: get("clickable") === "true",
      selected: get("selected") === "true",
      enabled: get("enabled") !== "false",
      x: Number(bm[1]),
      y: Number(bm[2]),
      width: Number(bm[3]) - Number(bm[1]),
      height: Number(bm[4]) - Number(bm[2]),
      depth: 0,
    });
  }

  return nodes;
}

/** 取节点中心点 */
export function nodeCenter(node: UiNode): { x: number; y: number } {
  return {
    x: Math.round(node.x + node.width / 2),
    y: Math.round(node.y + node.height / 2),
  };
}

/** 估算屏幕尺寸（从节点边界推，避免额外跑 wm size） */
function estimateScreen(nodes: UiNode[]): { width: number; height: number } {
  return {
    width: Math.max(...nodes.map((n) => n.x + n.width), 1080),
    height: Math.max(...nodes.map((n) => n.y + n.height), 1920),
  };
}

/* -------------------------------------------------------------------------- */
/*                               内置答题词库                                  */
/* -------------------------------------------------------------------------- */

/**
 * 中英对照词库，用于答题类可试玩广告。
 *
 * 为什么内置而不是调大模型：
 * 这类广告的词汇量非常有限（都是 A1–A2 基础词），内置词库命中率高、
 * 零延迟、零成本。大模型作为后续兜底（尚未接入）。
 *
 * 一个中文词可能对应多种英文表达，因此值是数组。
 */
const QUIZ_DICTIONARY: Record<string, string[]> = {
  我能: ["i can", "i could", "i am able"],
  我想要: ["i want", "i would like", "i wanna"],
  我有: ["i have", "i got", "i own"],
  我喜欢: ["i like", "i love", "i enjoy"],
  我去: ["i go", "i am going"],
  我需要: ["i need", "i require"],
  我看: ["i look", "i see", "i watch"],
  我使用: ["i use", "i apply"],
  我保持: ["i keep", "i hold"],
  我拿: ["i take", "i grab"],
  我做: ["i make", "i do"],
  我得到: ["i get", "i obtain"],
  我是: ["i am", "i'm"],
  你不: ["you don't", "you do not"],
  你是: ["you are", "you're"],
  他有: ["he has", "he have"],
  她是: ["she is", "she's"],
  你好: ["hello", "hi"],
  谢谢: ["thank you", "thanks"],
  对不起: ["sorry", "i'm sorry"],
  再见: ["goodbye", "bye"],
  是的: ["yes", "yeah"],
  不是: ["no", "nope"],
  什么: ["what"],
  哪里: ["where"],
  为什么: ["why"],
  什么时候: ["when"],
  谁: ["who"],
};

/**
 * 识别广告类型（纯函数，便于测试）。
 *
 * 判定顺序按「特征独特性」排列，而不是按常见程度：
 * 答题广告有 question-text 这类高辨识度 id，误判概率最低，所以最先判断。
 * 若把下载类放在前面，「下载」二字常在答题广告的推销文案里出现，
 * 会把答题广告误判成下载类，导致该答题时去点下载。
 *
 * @param nodes 当前界面的 UI 节点
 * @returns 广告类型；无任何特征时为 unknown
 */
export function detectAdKindOf(nodes: UiNode[]): AdKind {
  // 答题广告：有题库相关 id
  const hasQuiz = nodes.some(
    (n) =>
      n.resourceId.includes("question-text") ||
      n.resourceId.includes("options-grid") ||
      n.resourceId.includes("level-text"),
  );
  if (hasQuiz) {
    return "quiz";
  }

  /**
   * 视觉答题广告（Rapidata 这类）：题干是「哪个…？/Which …?」问句。
   * 选项是图片、页面是 WebView，节点里没有题库 id，只能从题干文字认。
   */
  const hasQuestion = nodes.some((n) => {
    const label = `${n.text} ${n.desc}`.trim();
    if (label.length < 5 || label.length > 60) {
      return false;
    }
    if (!/[?？]\s*$/.test(label)) {
      return false;
    }
    return hanTest(/哪个|哪一个|哪张|哪项|哪个选项|which\s|what\s|choose/i, label);
  });
  if (hasQuestion) {
    return "quiz";
  }

  // 下载类广告：有下载语义按钮
  const downloadKeywords = ["下載", "下载", "install", "安裝", "安装", "取得", "立即下載"];
  const hasDownload = nodes.some((n) => {
    const blob = `${n.text} ${n.desc}`;
    return downloadKeywords.some((keyword) => hanIncludes(blob, keyword));
  });
  if (hasDownload) {
    return "download";
  }

  // 小游戏广告：有游戏容器特征
  const hasGame = nodes.some(
    (n) =>
      n.resourceId.includes("game") ||
      n.resourceId.includes("canvas") ||
      n.className.includes("SurfaceView") ||
      n.className.includes("GLSurfaceView"),
  );
  if (hasGame) {
    return "game";
  }

  return "unknown";
}

/**
 * 是不是点过 Google Play 之后弹出的安装浮层。
 *
 * 真机上这个浮层的节点只有图标、应用名、「安装」、Interested、Not interested。
 * 右上角的叉画在画面上，uiautomator 不把它算成节点，所以按「可点」永远找不到。
 */
export function isPlayInstallSheet(nodes: UiNode[]): boolean {
  const hasInstall = nodes.some((node) => {
    const label = node.text.trim();
    return label === "安装" || label === "安裝" || /^install$/i.test(label);
  });
  if (!hasInstall) {
    return false;
  }
  const blob = nodes.map((node) => `${node.text} ${node.desc}`).join("\n").toLowerCase();
  return blob.includes("interested");
}

/**
 * 安装浮层右上角关闭叉的坐标。
 *
 * 这台手机的截图里，叉大约在宽度 90%、高度 16% 的位置。
 * 点偏了只在屏幕上方挪一挪。底下两角是广告链接，点下去会跳出浏览器。
 *
 * ══ 真机实测的乱点（2026-12-23 10:37 zeta 广告第 4 次）══
 * 旧候选表第 4 位是左上角 (0.1, 0.16)，而左上角恰恰是 Google Play
 * 徽标的常驻位置——点它等于把 Play 又唤醒一遍，绝不是关闭。
 * 关闭叉只会出现在右上角，第 4 位换成右上角更靠边的一档。
 */
export function installSheetClosePoint(
  width: number,
  height: number,
  attempt: number,
): { x: number; y: number } {
  const spots = [
    { xRatio: 0.9, yRatio: 0.16 },
    { xRatio: 0.84, yRatio: 0.14 },
    { xRatio: 0.94, yRatio: 0.12 },
    { xRatio: 0.96, yRatio: 0.18 },
  ];
  const index = Math.min(Math.max(attempt, 0), spots.length - 1);
  const spot = spots[index] ?? { xRatio: 0.9, yRatio: 0.16 };
  return {
    x: Math.round(width * spot.xRatio),
    y: Math.round(height * spot.yRatio),
  };
}

/**
 * AppLovin 的广告选项菜单。
 * 点到信息图标会弹出 Interested / Report，这些都不是关闭，也不能去点。
 */
export function isAdChoicesMenu(nodes: UiNode[]): boolean {
  const blob = nodes.map((node) => `${node.text} ${node.desc}`).join("\n").toLowerCase();
  const hasInterested = blob.includes("interested");
  const hasReport = blob.includes("report") || blob.includes("applovin");
  return hasInterested && hasReport;
}

/**
 * 认不出图标时，点屏幕最左上角。
 *
 * 游戏自己的资源图标在更靠中间的位置（上次误点的 402,442 就在那里）。
 * 真的 Google Play 贴在角落，大约宽度 8%、高度 10%。
 */
export function playBadgePoint(width: number, height: number): { x: number; y: number } {
  return {
    x: Math.round(width * 0.08),
    y: Math.round(height * 0.1),
  };
}

/* -------------------------------------------------------------------------- */
/*                                 广告处理器                                  */
/* -------------------------------------------------------------------------- */

/**
 * 广告处理器。
 *
 * 一次 {@link handle} 调用对应一次广告的完整关闭流程。
 * 实例不保存跨广告的状态（除了本次统计），因此可以每次新建。
 */
export class AdHandler {
  private readonly deps: AdHandlerDeps;

  /** 本次处理的统计 */
  private stats: AdStats = {
    attempts: 0,
    quizAnswered: 0,
    usedGooglePlay: false,
    triedGameInteraction: false,
    elapsedMs: 0,
    closeIdHits: 0,
    aiDecisions: 0,
  };

  /**
   * 已执行的小游戏交互次数。
   *
   * 改造前是布尔标志 `gameInteractionDone`：一旦进入盲点分支就锁死，
   * 整个循环点满 40 次（约 200 秒）才返回，期间主循环**完全无法**
   * 回头检查关闭按钮。真机实测中 X 早已出现却一直被忽视，就是这么来的。
   * 改成计数器后每次只点一小批就交还控制权，X 一出现就能立即关闭。
   */
  private gameInteractionsDone = 0;

  /** 已识别出的广告类型（每轮重新判断，允许随播放阶段变化） */
  private detectedKind: AdKind = "unknown";

  /** 是否已经点过下载按钮（避免反复点导致真的下载） */
  private downloadTapped = false;

  /** 已经做过几轮「点页面 → 点 Google Play」 */
  private revealCycles = 0;

  /**
   * 本支广告内「当 Play 点了」的总次数（不分位置）。
   *
   * ══ 真机实测（2026-12-25 13:52 轮盘第 1 支 ShopBack，用户截图取证）══
   * 像素识别器把安装弹窗海报上的图案认成 Play：(403,337) 点 3 次
   * 无变化后拉黑，下一帧同一图案被认在 (172,204)——距旧位 231px，
   * 90px 黑名单半径拦不住「漂移假点」。早检路不受 revealCycles 约束，
   * 于是无限换位置重试，30 秒预算全烧光。
   * 真 Play 点中一次叉就出现，轮次自然离开唤醒路径；累计点到 5 次
   * 还没动静 = 这帧画面里的 Play 全是假的，整支广告放弃像素唤醒路。
   */
  private playTapsTotal = 0;

  /**
   * 「点页面找 Play 但这一帧没看到」的连续失败次数（找到并点到
   * Play 就清零）。
   *
   * ══ 真机实测（2026-12-28 荣耀Magic9 轮盘第 1 支 ShopBack，用户截图取证）══
   * 12-28.log 531→589 行：广告第 1 轮就读到过倒计时（sawCountdown=true），
   * 2542 行的唤醒闸「sawCountdown || elapsed<60s」从此永远开着；而
   * flashPlay 情形 3 的「没看到 Play 不记配额」（12-23 修复）让
   * revealCycles 恒为 0，`revealCycles < 5` 也永远成立。于是第 3 轮起
   * 每一轮都掉进 flashPlay 空转，**永远走不到 2551 行的 askVision**——
   * 用户圈出的左上角 ▶| 换段箭头只有模型层认得，90 秒预算烧穿它一次
   * 都没被问到。修闸：连续 3 帧找不到 Play，唤醒闸关闭放行到模型层；
   * 之后若真找到 Play（recordPlayTap）再清零恢复唤醒优先。
   */
  private playSearchFails = 0;

  /** 倒计时刚消失，lookAtCorners 下一帧要立刻走唤醒路径 */
  private wakeAfterCountdown = false;

  /** 上一轮 DOM 读到的倒计时文字（复读闸用） */
  private lastDomCountdown = "";

  /** DOM 倒计时文字连续重复轮数 */
  private domCountdownRepeats = 0;

  /** 最近一次点左上角 Google Play 的时间 */
  private playTappedAt = 0;

  /** 从截图里量到的 Google Play 位置。按钮只亮四五秒，位置要先记住 */
  private learnedPlayPoint: { x: number; y: number } | null = null;

  /**
   * 每个 Google Play 点被点过的次数。
   *
   * ══ 真机实测（2026-12-21 转盘第 6 次）══
   * findInstallPill 把 zeta 海报顶部一块偏蓝区域误认成蓝色安装条，
   * locatePlay 先查蓝条、命中就短路，真正的「▶ Google Play」胶囊
   * （左上角 y≈270）一次都没被检查到。程序对着假点 (98,468)
   * 连点 4 次毫无反应，75 秒预算烧光重启。
   * 同一个点当 Play 入口点过 2 次广告还没动静 = 假目标，
   * 之后 locatePlay 跳过它继续找别的候选。
   */
  private playTapCounts: Array<{ x: number; y: number; count: number }> = [];

  /**
   * 点过但页面没变的「关闭」坐标。
   * 游戏画面上的圆会被认成叉，同一个点不能连点两百秒。
   */
  private failedClosePoints: Array<{ x: number; y: number }> = [];

  /**
   * 连续「前台不在宿主」被拉回的次数（2027-01-02 自2.log 修复）。
   * Play 底部弹窗抢焦点时旧代码无限拉回 20 分钟；连续 6 次升级重启。
   */
  private leftAppReturns = 0;

  /**
   * returnIfLeftApp 判「拉不回」的挂起标志：tapChecked 内部调用点
   * 不便逐层上抛，置位后由主循环下一轮开头统一走 giveUpAndRestart。
   */
  private leftAppStuckPending = false;

  /**
   * 同一个点当「关闭」点过之后页面变了、但广告始终没关的次数。
   *
   * ══ 用户实测（2027-01-02 自2.log，AppLovin 托管 Meta 广告）══
   * 形状层把海报左侧花纹打成 close@221,376:0.84，真 X 在右上角
   * (~1060,280)。每点假叉一次，素材换帧 → changed:true → 不拉黑；
   * 下一帧同一个假叉又打 0.84 → 再点……循环 8 轮直到预算烧穿，
   * 每次「页面变了」还顺手给多段预算顺延 +45 秒，越循环越烧。
   * 修闸：同一点当 close 点了 3 次「页面变了但广告没关」= 假叉，
   * 与点空一样拉黑，把后续轮次让给形状层其余候选与视觉兜底。
   */
  private closeActCounts: Array<{ x: number; y: number; acts: number }> = [];

  /** 记一次「点了页面变了但广告没关」；累计 3 次拉黑该点 */
  private noteCloseAct(x: number, y: number): void {
    const { doomed } = noteCloseActIn(this.closeActCounts, x, y, this.blacklistRadius);
    if (doomed) {
      this.failedClosePoints.push({ x, y });
      this.deps.logger.warn("ad", "这个位置当关闭点了 3 次页面都变但广告没关，判定假叉拉黑", {
        x,
        y,
      });
    }
  }

  /** 安装浮层的叉不在节点里，最多换三个右上角位置去点 */
  private sheetCloseAttempts = 0;

  /**
   * 入口层靠视觉连续确认判定进入广告（见 AdHandlerDeps.adEnteredByVision）。
   */
  private readonly enteredByVision: boolean;

  /**
   * 带视觉确认标志时，「前台已不在广告」的连续轮次计数。
   * 第 1 轮不算数（广告页 Activity/树经常瞬时读空），连续 ≥2 轮且
   * 画面静止才真的判 closed；任何一轮又看到广告就清零。
   */
  private notAdRounds = 0;

  /** 上一次「不在广告」轮次的截图，用来比对画面是否静止 */
  private lastNotAdFrame: RgbaImage | null = null;

    /**
     * 安装浮层盲点耗尽后按返回键脱困的次数（每支广告限 1 次）。
     *
     * ══ 真机实测（2026-12-25 ShopBack，用户日志取证）══
     * 点中 Google Play 后弹出商店安装浮层，右上角盲点 2 次全空，
     * sheetCloseAttempts 封顶后程序只会反复「点页面唤醒 Play」空转
     * 到超时——人遇到这种浮层第一反应是按返回键，程序不会。
     */
  private sheetBackPresses = 0;

  /**
   * 「找不到任何关闭入口」时按返回键脱困的次数（每支广告限 1 次）。
   *
   * ══ 真机实测（2026-12-25 Za，用户日志取证）══
   * 视频播完停在 endcard，Play 徽标只亮 2~3 秒、像素+视觉两次都
   * 没抓到，唤醒循环空转到预算烧光判超时重启。返回键对多数 SDK
   * 是「关闭当前广告页」的等效动作，比重启应用代价小得多——
   * 判卡死重启之前先试一次。
   */
  private adBackPresses = 0;

  /**
   * 进入「安装浮层」的时刻（0 = 当前不在浮层上）。
   *
   * 点 Google Play 后弹出的「安装 / Interested」浮层是商店界面，
   * 不是广告本身。用户确认的优化（2026-12-21）：关掉浮层属于收尾动作，
   * 不该吃 75 秒广告预算——星星任务这类 45 秒+ 长视频，视频刚播完
   * 就只剩不到 30 秒，光关浮层就超时被误判 skipped 重启。
   */
  private sheetSince = 0;

  /** 安装浮层上累计暂停掉的毫秒数（离开浮层时从 sheetSince 结算进来） */
  private sheetPausedMs = 0;

  /**
   * 浮层暂停总上限。防止卡在浮层上无限暂停——
   * 超过 30 秒还没关掉，剩下的时间照常计入广告预算。
   */
  private static readonly SHEET_PAUSE_CAP_MS = 30_000;

  /** 手机真实分辨率。节点都挤在画面中间时，不能拿节点边界当屏幕大小 */
  private screen: { width: number; height: number } | null = null;

  /** btn 目录里的关闭、倒计时、Google Play 小图，第一次用到才读 */
  private buttonTemplates: ButtonTemplate[] | null = null;

  /** 模型连续说找不到的次数。满 2 次就不再问 */
  private visionMisses = 0;

  /**
   * 视觉答题已问模型的次数。
   * Rapidata 这类广告一般 2~3 题，3 次封顶防止每题都烧 token。
   */
  private quizVisionTries = 0;
  /** 视觉模型找 Play 按钮的次数（每支广告限 3 次，见 locatePlayWithVision） */
  private playVisionTries = 0;

  /** 挽留弹窗视觉找「继续观看」已尝试次数（每支广告限 2 次） */
  private retentionVisTries = 0;

  /**
   * 奖励锁定期截止时间戳。
   *
   * 点过一次「继续观看」就说明右上角那个叉现在点下去只会再次弹出
   * 挽留弹窗（奖励还没解锁）。锁定期内跳过顶部的叉，等倒计时走完。
   * 每处理一次弹窗续 15 秒；到点仍未解锁则再给一次机会点叉试探。
   */
  private retentionHoldUntil = 0;

  /** 已经戳过几个角。四个角各一次，然后就停 */
  private fallbackTaps = 0;

  /** 倒计时消失后，还要再确认一帧，避免数字刚跳就去点 */
  private countdownClear = 0;

  /** 这支广告出现过倒计时 */
  private sawCountdown = false;

  /**
   * 上一轮从角落读到的「倒计时数字」。
   *
   * 真倒计时的秒数每一轮都在变；连续几轮读到一模一样的"数字"，
   * 那是固定图案（「立即安装」按钮、海报笔画）被数字识别器误读。
   * 真机实测（2026-12-21）：TikTok endcard 的「立即安装」青色胶囊
   * 连续两轮被读成同一串数字，倒计时闸把 flashPlay（点页面唤出
   * Google Play）压死，75 秒预算烧光也没执行用户规则里的唤醒动作。
   */
  private lastCountdownText = "";

  /** 连续几轮读到完全相同的「倒计时数字」 */
  private countdownRepeats = 0;

  /** 小游戏页面连续几轮没有关闭入口 */
  private quietRounds = 0;

  /** 这支广告开始的时间。倒计时只在开头，不能对着会动的游戏画面一直等 */
  private adStartedAt = 0;

  /**
   * 本支广告的硬截止时间戳。
   *
   * 真机实测暴露的缺陷：原来只在轮次开头判 `while (now - start < 75s)`，
   * 而单轮内部的「截图 → 点击 → 校验 → 再 dump」会串起十几秒，
   * 于是第 5 轮在 71.7 秒进入、直到 91.8 秒才回到循环条件才判超时，
   * **实际耗时超出用户规定的 75 秒预算 16.8 秒**。
   * 现在每个耗时步骤前都查这个截止时间，到点立刻走异常流程。
   */
  private deadlineAt = 0;

  /**
   * 已经点过几次跳转箭头 »。
   *
   * 规则文档里的多段广告（Binance / Hamdoku）要求：
   * 第一段进度条走完 → 点右上角箭头进第二段 → 再点一次箭头 → 才出现叉。
   * 有的广告是三段。这里上限给 4 次，超过仍没有叉就按未知广告处理。
   */
  private arrowTaps = 0;

  /** 最近一次点箭头的时间，避免同一帧连点 */
  private arrowTappedAt = 0;

  /**
   * 点过但页面纹丝不动的「箭头」位置及失败次数（2026-12-24 真机：
   * 中屏假箭头 (882,323) 点了没换段）。
   *
   * ══ 真机实测（2026-12-25 16:40 白小米14Pro Meta 广告，用户截图取证）══
   * 旧版点一次没换段就把该位置**永久拉黑**。但 Meta 视频广告的
   * 「▶| 跳过」按钮在视频播完（或 5 秒可跳过倒计时走完）之前，
   * 点了本来就没有任何反应——一次无反应 ≠ 假按钮。拉黑后程序对着
   * 右上角真跳过按钮干瞪眼 100+ 秒，最后误判超时重启。
   * 改为计数制：同一位置连点 3 次都没动静才拉黑（中屏假按钮两三轮
   * 就会被磨掉），给真跳过按钮留出「等视频播完再点」的机会。
   */
  private failedArrowPoints: Array<{ x: number; y: number; misses: number }> = [];

  /**
   * 本支广告是否出现过 Meta（AudienceNetwork）Activity 窗口。
   *
   * Meta 激励视频没有 X 关闭按钮，唯一出口是右上角 ▶| 跳过钮，
   * 且是「Ad 1 of 2 → Ad 2 of 2 → endcard」长多段结构（2027-01-02
   * 留档 9 张全部卡在这）。命中后放宽预算顺延配额（见 TIMING）。
   * 每支广告在 handle() 开头重置。
   */
  private metaAdSeen = false;

  /** 控件树确认过的 Meta 右上角跳过/关闭钮位置（dump 失败轮次的学习兜底） */
  private metaSkipPoint: { x: number; y: number } | null = null;

  /** 上次点学习位置的时间戳（冷却闸，防止对无响应位置高频空点） */
  private metaSkipTappedAt = 0;

  /** 学习位置累计点击次数（单支广告上限 4） */
  private metaSkipTaps = 0;

  /** 学习位置点了页面不动的累计次数（3 次作废该位置） */
  private metaSkipMisses = 0;

  /**
   * 假点黑名单的「同一位置」判定半径——**必须随屏宽缩放**。
   *
   * ══ 换机兼容审计（2026-12-30）══
   * 旧版所有黑名单比较都写死 90px：在 1236 宽的测试机上占屏宽
   * 7.3%，可换 1440 宽 2K 屏只占 6.3%（模型两次报同一假叉稍有
   * 漂移就逃出黑名单，保护失效），换 720p 低端机又占 12.5%
   * （右上角真叉和左上角假叉可能被误判成同一点，真叉被冤枉拉黑）。
   * 改为按当前帧宽取 7.3%（= 90/1236 等比），并夹在 [48, 160]
   * 之间：再小的屏按钮本身就只有几十像素，48px 是「相邻两角」
   * 的最小可分距离；再大的屏 160px 封顶，不让半径吞掉半条边。
   * this.screen 每轮 grabImage 都会用真实截图尺寸刷新。
   */
  private get blacklistRadius(): number {
    return blacklistRadiusFor(this.screen?.width ?? 1236);
  }

  private arrowAlreadyFailed(x: number, y: number): boolean {
    const r = this.blacklistRadius;
    return this.failedArrowPoints.some(
      (p) => Math.abs(p.x - x) < r && Math.abs(p.y - y) < r && p.misses >= 3,
    );
  }

  /** 已给预算顺延的次数（多段广告，上限 maxSegmentExtensions） */
  private segmentExtensions = 0;

  /** 累计顺延的毫秒数——倒计时等待闸随预算同步放宽 */
  private segmentExtendedMs = 0;

  /**
   * 进度条卡住时补点屏幕的次数。
   *
   * 规则文档：「进度条中途会突然停止，需再次点击屏幕才继续」。
   * 判据是连续多帧画面几乎不变且没有关闭入口，这时点一下画面中部推动它。
   */
  private stalledTaps = 0;

  /** 上一帧画面，用来判断进度条是不是停住了 */
  private lastFrame: RgbaImage | null = null;

  /** 连续几帧画面几乎没变 */
  private staticFrames = 0;

  /** 左下角「倒计时」连续几帧画面静止不动（静止 = 不是真倒计时，是固定图案误判） */
  private cornerCountdownStill = 0;

  /** 上一帧左下角倒计时区域，用来判断那块「数字」是不是静止图案 */
  private lastCornerCrop: RgbaImage | null = null;

  /** 因为顶部压着通知横幅而推迟点击的次数 */
  private bannerWaits = 0;

  constructor(deps: AdHandlerDeps) {
    this.deps = deps;
    this.enteredByVision = deps.adEnteredByVision === true;
  }

  /** 读取本次统计 */
  getStats(): AdStats {
    return { ...this.stats };
  }

  /**
   * 75 秒预算是否已用尽。
   *
   * 每个耗时步骤（截图 / 点击 / 等待 / dump）前都要问一次，
   * 保证「计时到 75 秒就判超时」，不会被单轮内部的串联耗时拖到 90 秒。
   * 未开始计时（deadlineAt 为 0）时一律视为还有预算。
   */
  private outOfBudget(): boolean {
    return this.deadlineAt > 0 && Date.now() >= this.deadlineAt;
  }

  /**
   * 「倒计时还在就先等」的等待上限，随多段顺延同步放宽。
   * 基础值 82 秒是按 90 秒预算定的；每顺延 45 秒，
   * 新一段广告的倒计时同样要等得完。
   */
  private countdownWaitLimit(): number {
    return TIMING.countdownWaitUntilMs + this.segmentExtendedMs;
  }

  /**
   * 确认进入多段广告的新一段 → 预算顺延 45 秒（最多 2 次）。
   *
   * ══ 真机实测（2026-12-23 16:24 ShopBack，用户截图取证）══
   * 这支广告换段不是走右上角箭头：形状层 0.88 的「叉」(963,389)
   * 点下去页面确实变了，但前台还压在 AppLovin Activity，紧接着
   * DOM 又冒出倒计时 "1"——这就是进了新一段。旧代码只在箭头分支
   * 顺延预算，「点叉换段」这条路 90 秒照旧烧穿：16:24:45 形状层
   * 已找到 close@283,633:0.81，却被预算闸拒绝，眼睁睁超时。
   * 判定口径统一为 tapChecked 返回 acted（页面变了 + 仍在广告里），
   * 箭头、形状叉、模板叉三处共用；顺延上限仍是 2 次（总 185 秒），
   * 防止假目标无限续命。
   */
  private extendBudgetForSegment(label: string): void {
    /**
     * Meta 多段广告（Ad 1/2 → Ad 2/2 → endcard）换段次数比一般
     * 多段广告多一次，配额与硬顶同步放宽（2027-01-02 留档取证）。
     */
    const maxExt = this.metaAdSeen ? TIMING.metaMaxSegmentExtensions : TIMING.maxSegmentExtensions;
    const capMs = this.metaAdSeen ? TIMING.metaBudgetCapMs : TIMING.countdownBudgetCapMs;
    if (this.segmentExtensions >= maxExt || this.deadlineAt === 0) {
      return;
    }
    /**
     * 总硬顶 countdownBudgetCapMs（185 秒 = 95 + 45 + 45，
     * 用户 2026-12-28 改口径：原 180 会把第二次顺延截断成 40 秒，
     * 放宽后两次 45 秒都能给满）。截断逻辑保留——倒计时自适应
     * 路径可能把预算垫得更高，任何路径都撞不到硬顶以上。
     * Meta 广告改走 metaBudgetCapMs（230 秒 = 95 + 45×3）。
     */
    const hardCapAt = this.adStartedAt + capMs - this.sheetPausedMs;
    const newDeadline = Math.min(this.deadlineAt + TIMING.segmentExtendMs, hardCapAt);
    const granted = newDeadline - this.deadlineAt;
    if (granted <= 0) {
      this.deps.logger.info("ad", `预算已到 ${Math.round(capMs / 1000)} 秒硬顶，不再顺延`, { via: label });
      return;
    }
    this.segmentExtensions += 1;
    this.deadlineAt = newDeadline;
    this.segmentExtendedMs += granted;
    this.deps.logger.info("ad", "确认进入多段广告的新一段，预算顺延", {
      via: label,
      times: this.segmentExtensions,
      extendMs: TIMING.segmentExtendMs,
    });
    this.deps.onStatus?.(
      `多段广告，预算延长至 ${Math.round((this.deadlineAt - this.adStartedAt) / 1000)} 秒`,
    );
  }

  /**
   * SDK 倒计时比预算长 → 预算顺延到倒计时走完 + 收尾余量（每支广告一次）。
   *
   * 只在 DOM 层确认「倒计时还在走秒」时调用（0 值/冻结/浮层都到不了这里），
   * 所以它续的是「广告明确还要播 N 秒」这个事实，不是猜测。
   * 与多段顺延不同，这条不占 segmentExtensions 配额——它有独立硬顶
   * countdownBudgetCapMs（185 秒），到顶不再续。
   *
   * ══ 真伪倒计时的区分：走速（ad-budget stuck fixture 契约）══
   * 「已用时 + 剩余秒数」的闸必须确认这个数字**在按真实时间走秒**
   * 才可信：真 SDK 倒计时每过 1 秒减 1；游戏分数、海报数字要么冻结
   * （frozen 闸管），要么慢吞吞地挪（stuck fixture 每轮 6 秒才减 1，
   * 走速只有真实的 1/6——那是假倒计时，绝不能为它续命到 185 秒）。
   * 判据：两次采样之间秒数下降量 ≥ 经过时长的一半 = 真实在走。
   * 续满一次后不再续（countdownBudgetExtended），防反复骗预算。
   */
  private countdownBudgetExtended = false;
  private lastCountdownSample: { seconds: number; elapsedMs: number } | null = null;

  private extendBudgetForCountdown(cdText: string, elapsedMs: number): void {
    if (this.deadlineAt === 0 || this.countdownBudgetExtended) {
      return;
    }
    const seconds = Number.parseInt(cdText, 10);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return;
    }
    const prev = this.lastCountdownSample;
    this.lastCountdownSample = { seconds, elapsedMs };
    if (!prev) {
      // 第一次读到没有走速可比，先记样本
      return;
    }
    const dElapsed = elapsedMs - prev.elapsedMs;
    const dSeconds = prev.seconds - seconds;
    /**
     * 走速阈值 0.8：真 SDK 倒计时与墙上时钟同步（走速≈1）；
     * 慢于 80% 的「倒计时」是每轮才挪一格的假数字
     * （ad-budget stuck fixture：1.5 秒轮次减 1 秒，走速 0.67），
     * 不为它续命。
     */
    const ticking = dElapsed > 0 && dSeconds * 1_000 >= dElapsed * 0.8;
    if (!ticking) {
      return;
    }
    const needMs = elapsedMs + seconds * 1_000 + TIMING.countdownBudgetMarginMs;
    const capMs = TIMING.countdownBudgetCapMs;
    const targetBudget = Math.min(needMs, capMs);
    const currentBudget = this.deadlineAt - this.adStartedAt + this.sheetPausedMs;
    this.countdownBudgetExtended = true;
    if (targetBudget <= currentBudget) {
      return;
    }
    const extend = targetBudget - currentBudget;
    this.deadlineAt += extend;
    this.segmentExtendedMs += extend;
    this.deps.logger.info("ad", "SDK 倒计时比预算还长，预算顺延到倒计时走完", {
      countdown: cdText,
      extendMs: extend,
      budgetMs: this.deadlineAt - this.adStartedAt + this.sheetPausedMs,
    });
    this.deps.onStatus?.(
      `广告倒计时还需 ${seconds} 秒，预算延长至 ${Math.round((this.deadlineAt - this.adStartedAt + this.sheetPausedMs) / 1000)} 秒`,
    );
  }

  /**
   * 这支广告真实消耗的预算毫秒数（扣除安装浮层暂停的时间）。
   *
   * 「广告已结束」日志与 stats.elapsedMs 都用它，
   * 否则浮层上暂停的几十秒会混进广告用时里。
   */
  private adElapsedMs(now: number): number {
    return Math.max(0, now - this.adStartedAt - this.sheetPausedMs);
  }

  /**
   * 安装浮层出现/消失时同步 75 秒预算。
   *
   * 用户确认的优化（2026-12-21）：点 Google Play 后弹出的安装浮层
   * 是商店界面不是广告，在浮层上花的时间不计入广告预算。
   * 每轮结算一次并顺延截止时间，累计暂停封顶 30 秒——
   * 浮层迟迟关不掉时预算照常消耗，防止无限等待。
   */
  private syncSheetBudget(nodes: UiNode[]): void {
    if (this.deadlineAt === 0) {
      return;
    }
    const now = Date.now();
    const onSheet = nodes.length > 0 && isPlayInstallSheet(nodes);
    if (onSheet) {
      if (this.sheetSince === 0) {
        this.sheetSince = now;
        this.deps.logger.info(
          "ad",
          "安装浮层出现，暂停广告预算计时（最多暂停 30 秒）",
        );
      } else {
        this.settleSheetPause(now, false);
      }
    } else if (this.sheetSince > 0) {
      this.settleSheetPause(now, true);
    }
  }

  /** 结算从上次记点到现在的浮层停留时间；leave=true 表示已离开浮层 */
  private settleSheetPause(now: number, leave: boolean): void {
    if (this.sheetSince === 0) {
      return;
    }
    const raw = Math.max(0, now - this.sheetSince);
    const capLeft = Math.max(0, AdHandler.SHEET_PAUSE_CAP_MS - this.sheetPausedMs);
    const pause = Math.min(raw, capLeft);
    if (pause > 0) {
      this.sheetPausedMs += pause;
      this.deadlineAt += pause;
    }
    this.sheetSince = leave ? 0 : now;
    if (leave) {
      this.deps.logger.info("ad", "安装浮层已关闭，恢复广告预算计时", {
        totalPausedMs: this.sheetPausedMs,
      });
    }
  }

  /**
   * 判断当前是否还在广告里。
   *
   * 双重判断：
   * 1. Activity 名（主判据）——广告是本 App 内的 Activity，包名不变，
   *    用包名判断永远为真会误判已关闭
   * 2. UI 树里的广告容器（兜底）
   */
  async isAdShowing(): Promise<boolean> {
    const desc = await this.deps.driver
      .getForegroundWindowDescription(this.deps.serial)
      .catch(() => "");

    if (AD_ACTIVITY_PATTERN.test(desc)) {
      return true;
    }

    /**
     * UI 树抓取必须吞掉异常。
     *
     * 这是修掉的一个真实致命缺陷：改造前这里直接 await dumpUiXml()，
     * 而 uiautomator dump 在动画页面（含大量广告）会稳定抛 AdbError。
     * 异常从这里冒泡 → handle() 抛错 → 整个轮盘任务被杀死。
     *
     * 之前只在技能层的 getNodes() 加了 try/catch，漏掉了这里，
     * 导致「广告其实已经自己播完，程序却报任务异常」。
     */
    let xml = "";
    try {
      xml = await this.deps.dumpUiXml(AD_DUMP_TIMEOUT_MS);
    } catch {
      // 网页广告经常读不到树。读不到不等于已经关掉，改由截图继续找。
      return true;
    }
    return this.adShowingFrom(desc, xml, xml ? parseUiNodes(xml) : [], false);
  }

  /**
   * 「广告还在不在」的纯判定（不再自己读屏）。
   *
   * 主循环每轮本来就要 dump 一次控件树，再调 isAdShowing() 就是
   * 一轮读两次屏（真机 5~20 秒）。这里把判定拆出来，
   * 复用主循环已经拿到的 desc / xml / nodes。
   *
   * @param dumpFailed dump 抛异常：网页广告读不到树 ≠ 已关掉，按还在处理
   */
  private adShowingFrom(
    desc: string,
    xml: string,
    nodes: UiNode[],
    dumpFailed: boolean,
  ): boolean {
    if (AD_ACTIVITY_PATTERN.test(desc)) {
      return true;
    }
    if (dumpFailed || !xml) {
      return true;
    }
    if (pageLooksLikeWebAd(nodes)) {
      return true;
    }
    return AD_STILL_OPEN_PATTERN.test(xml);
  }

  /**
   * 识别广告类型。
   *
   * 具体判定规则见模块级 {@link detectAdKindOf}，这里只做转发。
   */
  detectAdKind(nodes: UiNode[]): AdKind {
    return detectAdKindOf(nodes);
  }

  /**
   * 主流程：处理一次广告。
   *
   * @returns closed 表示已回到 App（**不代表奖励到账**，调用方必须另行核对）；
   *   skipped 表示判定卡死并已重启应用，调用方需重走任务流程；
   *   cooldown / exhausted 表示还没进入广告；aborted 表示用户中止。
   */
  async handle(): Promise<AdOutcome> {
    const startedAt = Date.now();
    this.adStartedAt = startedAt;
    const { logger, humanPause, isStopped } = this.deps;

    // 今天没有更多广告。这不是进入广告，点确认后结束这一阶段。
    const limited = await this.dismissNoMore();
    if (limited === "aborted") {
      return "aborted";
    }
    if (limited === "exhausted") {
      return "exhausted";
    }

    // 连续看会被拦住。弹窗还在时不能当成已经进入广告，也不要空等黑屏。
    const cooled = await this.dismissCooldown();
    if (cooled === "aborted") {
      return "aborted";
    }
    if (cooled === "waited") {
      return "cooldown";
    }

    this.deadlineAt = startedAt + TIMING.totalTimeoutMs;
    // 每支广告重新计浮层暂停（正常每支广告新建实例，这里兜底防复用残留）
    this.sheetSince = 0;
    this.sheetPausedMs = 0;
    this.metaAdSeen = false;
    this.metaSkipPoint = null;
    this.metaSkipTappedAt = 0;
    this.metaSkipTaps = 0;
    this.metaSkipMisses = 0;
    // 每支广告重新计「跳出应用拉回」与「假叉」计数（2027-01-02）
    this.leftAppReturns = 0;
    this.leftAppStuckPending = false;
    this.closeActCounts = [];
    logger.info("ad", "广告开始计时", {
      budgetMs: TIMING.totalTimeoutMs,
      normalMaxMs: TIMING.normalMaxMs,
      warmupMs: TIMING.warmupMs,
    });
    this.reportElapsed(startedAt, "等待广告播完");

    const sizeTask = this.deps.driver
      .getSpec(this.deps.serial)
      .then((spec) => {
        if (spec.width > 0 && spec.height > 0) {
          this.screen = { width: spec.width, height: spec.height };
        }
      })
      .catch(() => {
        logger.debug("ad", "读取屏幕尺寸失败，关闭浮层时改用节点边界");
      });

    /**
     * 不再纯等 30 秒黑屏期。
     *
     * 用户把单条广告预算定为 75 秒，空等 30 秒会吃掉 40% 预算，
     * 而且真机实测广告 3–6 秒就画出来了。现在从第一秒就开始轮询，
     * 只在宽限期内不做「找不到关闭入口就放弃」的判断。
     */
    await sizeTask;

    /** 轮次计数，用于日志编号（排查时能一眼看出跑到第几轮） */
    let round = 0;

    /** 连续抓不到 UI 树的轮数，用于区分「广告已关」与「读屏失败」 */
    let emptyDumpStreak = 0;

    while (!this.outOfBudget()) {
      if (isStopped()) {
        return "aborted";
      }
      round += 1;
      /** 真实广告用时：扣除安装浮层暂停的时间（syncSheetBudget 每轮结算） */
      const elapsedMs = this.adElapsedMs(Date.now());

      // 点偏会跳进浏览器。浏览器页面有时也像网页广告，必须先看包名，不能当成已经关掉。
      const away = await this.returnIfLeftApp();
      if (away === "aborted") {
        return "aborted";
      }
      if (away === "stuck") {
        return this.giveUpAndRestart(round, LEFT_APP_STUCK_NOTICE);
      }
      if (away === "returned") {
        continue;
      }

      /**
       * ══ 每轮只读一次屏（2026-12-21 提速）══
       * 旧实现 `isAdShowing()` 内部 dump 一次，这里再 dump 一次，
       * 一轮光读屏就 5~20 秒，75 秒预算只够转 4~5 轮——
       * 进度上「已用 9 秒」实际全花在等读屏。现在抓一次 XML，
       * 「广告是否还在」与「本轮控件树」共用同一份数据。
       */
      const desc = await this.deps.driver
        .getForegroundWindowDescription(this.deps.serial)
        .catch(() => "");
      let xml = "";
      let dumpFailed = false;
      try {
        xml = await this.deps.dumpUiXml(AD_DUMP_TIMEOUT_MS);
      } catch (error) {
        dumpFailed = true;
        logger.debug("ad", "UI 树抓取失败，本轮按读不到处理", {
          round,
          reason: error instanceof Error ? error.message.slice(0, 60) : String(error),
        });
      }
      const nodes = xml ? parseUiNodes(xml) : [];

      /**
       * Meta 广告识别：前台窗口命中 AudienceNetwork Activity 就置位，
       * 后续预算顺延走放宽配额（metaMaxSegmentExtensions / metaBudgetCapMs）。
       */
      if (/facebook\.ads|AudienceNetwork/i.test(desc)) {
        if (!this.metaAdSeen) {
          logger.info("ad", "识别为 Meta(AudienceNetwork) 广告，放宽多段预算配额");
        }
        this.metaAdSeen = true;
      }

      /**
       * ══ 模拟器实测（2027-01-02 MuMu，用户截图+mitmdump 日志取证）══
       * 广告播放中途节点波动、上游 TLS 断开，IdolChamp 会在广告宿主
       * 页面上挂「抱歉，发生了错误。请再试一次」原生弹窗。此时广告
       * 永远不会结算，旧代码要烧完 75~230 秒预算才判超时重启。
       * 控件树读得到弹窗文字，当帧直接改走重启流程（giveUpAndRestart
       * 已含重启），进度条写明真因。
       */
      if (nodes.length > 0 && findAppErrorDialog(nodes)) {
        logger.warn("ad", "广告处理中应用报服务器错误（节点/网络异常），提前结束本支", {
          round,
          elapsedMs,
        });
        return this.giveUpAndRestart(round, APP_ERROR_AD_NOTICE);
      }

      /**
       * 安装浮层不吃广告预算（用户确认的优化）：
       * 浮层出现/消失时结算暂停时长并顺延截止时间，封顶 30 秒。
       */
      this.syncSheetBudget(nodes);

      // 每轮先确认是否已结束。
      if (this.adShowingFrom(desc, xml, nodes, dumpFailed)) {
        this.notAdRounds = 0;
        this.lastNotAdFrame = null;
      } else if (!this.enteredByVision) {
        /**
         * ══ 换机/跳出兼容审计（2026-12-30，用户反馈「进度条跳下一节点直接中断」）══
         * adShowingFrom 判「不在广告页」有两种真相：① 广告真的看完回到
         * 结算页；② 上一刀点偏跳进了浏览器/应用商店（Activity 名既不是
         * 广告名单、也不是宿主）。两者对 adShowingFrom 都是 false，旧代码
         * 一律 return closed 交还上层——可真相②里手机压根不在 IdolChamp，
         * 上层回结算页读按钮 ×3 全空 → 误报「页面意外关闭」任务中断。
         * 修闸：宣布 closed 前必须确认前台已回到宿主应用。仍在外部应用 =
         * 点偏跳出，走拉回/重启恢复，绝不谎报「广告看完」。
         */
        const curPkg = await this.deps.driver
          .getForegroundPackage(this.deps.serial)
          .catch(() => null);
        if (leftHostApp(curPkg)) {
          logger.warn("ad", "判「广告结束」时前台不在应用里，按跳出处理，拉回/重启而非交还", {
            round,
            pkg: curPkg,
          });
          this.deps.onStatus?.("误跳出应用，正在回到应用并重启");
          if (!(await this.restartHostApp()) && this.deps.isStopped()) {
            return "aborted";
          }
          return "skipped";
        }
        this.stats.elapsedMs = this.adElapsedMs(Date.now());
        logger.info("ad", "广告已结束", {
          round,
          attempts: this.stats.attempts,
          quizAnswered: this.stats.quizAnswered,
          usedGooglePlay: this.stats.usedGooglePlay,
          closeIdHits: this.stats.closeIdHits,
          elapsedMs: this.stats.elapsedMs,
        });
        return "closed";
      } else {
        /**
         * ══ 真机实测（2026-12-28 Za 轮盘第 1 支，用户录屏取证）══
         * 入口层视觉连续 2 帧确认「101 秒视频广告已在播放」，
         * 主循环第一轮 Activity 名单没命中、控件树没有广告特征
         * → adShowingFrom 判「不在广告」直接 return closed。可录屏
         * 显示手机还在播视频——上层随后误判「轮盘页面意外关闭」，
         * 整个任务中断。
         *
         * 视觉确认过的进入，「已离开广告」必须过双保险才采信：
         * 1. 连续 ≥2 轮都读不到广告（单轮瞬时误读不算）；
         * 2. 两轮之间画面**静止**——视频还在播画面必然逐帧变化，
         *    静止才说明真的停在某个页面上（结束页 / 轮盘页）。
         * 画面还在动就不采信，清零重来，最多拖到预算按超时处理。
         */
        this.notAdRounds += 1;
        const shot = await this.grabImage();
        const frozen =
          this.notAdRounds >= 2 &&
          shot !== null &&
          this.lastNotAdFrame !== null &&
          frameDistance(this.lastNotAdFrame, shot) < 2;
        /**
         * ══ 真机实测（2026-12-28 塔1 轮盘第 2 支，用户录屏取证）══
         * 「静止」对**视频**广告成立，对**静态海报**广告恰好反噬：
         * 跳回应用后屏幕停在一帧不动的多段海报页（右上角挂着 »），
         * round6 满足 frozen → 判「广告已结束」return closed，
         * attempts:0，从头到尾没做过一次关闭尝试；上层去等结算，
         * 手机却还停在广告页 → 按钮读不到 ×3 → 任务中断。
         * 修闸：宣布结束前必须看一眼这一帧——画面上部若还能辨认出
         * 关闭叉或换段箭头，说明广告根本没完，转入正常的关闭流程
         * （advanceClose 内部按 控件树→模板→形状→模型 逐层处理）。
         *
         * ══ 真机实测（2026-12-29 塔2 轮盘第 1 支，用户录屏取证）══
         * 旧代码只在 `frozen` 成立时才去看这一帧有没有 » / 叉。可
         * Bigo 多段视频广告**画面一直在动**（frameMoving:true），
         * frozen 永远不成立 → 每轮只记一句「不采信」就 continue，
         * 右上角明明挂着可点的换段箭头 »，整整 12 轮一次没点，
         * 95 秒预算空烧到超时，最后靠返回键碰运气脱困。
         * 修闸：`stillVisible`（当帧能否辨认出关闭叉/换段箭头）
         * 与 `frozen` 解耦——只要画面里还亮着可点的入口，无论动静
         * 都立刻转入 advanceClose 去点它，不再干等静止双帧。
         * 「宣布已结束」仍必须 frozen && 无可点入口，这条不放松。
         */
        let stillVisible = false;
        if (shot && this.notAdRounds >= 2) {
          stillVisible = this.closeOrArrowVisible(shot);
        }
        if (frozen && !stillVisible) {
          this.stats.elapsedMs = this.adElapsedMs(Date.now());
          logger.info("ad", "广告已结束", {
            round,
            note: "视觉确认进入后连续两轮不在广告页且画面静止",
            attempts: this.stats.attempts,
            quizAnswered: this.stats.quizAnswered,
            usedGooglePlay: this.stats.usedGooglePlay,
            closeIdHits: this.stats.closeIdHits,
            elapsedMs: this.stats.elapsedMs,
          });
          return "closed";
        }
        if (stillVisible) {
          logger.info("ad", frozen
            ? "画面静止但仍有可见的关闭/换段入口，按广告未结束处理"
            : "画面在动但已出现可见的关闭/换段入口，不等静止直接转入关闭流程", {
            round,
            hits: this.glyphsOf(shot!).map((g) => `${g.kind}@${g.x},${g.y}:${g.score}`).join(" "),
          });
          this.notAdRounds = 0;
          this.lastNotAdFrame = null;
          const step = await this.advanceClose(nodes, elapsedMs);
          if (this.leftAppStuckPending) {
            this.leftAppStuckPending = false;
            return this.giveUpAndRestart(round, LEFT_APP_STUCK_NOTICE);
          }
          if (step === "closed") {
            this.stats.elapsedMs = this.adElapsedMs(Date.now());
            logger.info("ad", "关闭成功", { round, ...this.getStats() });
            return "closed";
          }
          if (step === "aborted") {
            return "aborted";
          }
          await humanPause(TIMING.pollIntervalMs);
          continue;
        }
        logger.info("ad", "视觉确认过的广告，单轮判「已离开」不采信", {
          round,
          notAdRounds: this.notAdRounds,
          frameMoving: shot !== null && this.lastNotAdFrame !== null
            ? frameDistance(this.lastNotAdFrame, shot) >= 2
            : null,
        });
        this.lastNotAdFrame = shot;
        await humanPause(TIMING.pollIntervalMs);
        continue;
      }

      /**
       * dump 之后再查一次预算。
       *
       * 读屏在广告页可能耗掉十几秒，只在轮次开头查预算的话，
       * 这一步就能把判定拖过 75 秒——真机那次 71.7 秒进入、
       * 91.8 秒才判超时，正是这么来的。
       */
      if (this.outOfBudget()) {
        break;
      }

      if (nodes.length === 0) {
        emptyDumpStreak += 1;
      } else {
        emptyDumpStreak = 0;
        /**
         * 每轮重新识别广告类型，而不是只识别一次。
         *
         * 原实现用 kindLogged 锁死首次结果：若首次 UI 树不完整
         * （广告刚加载、SurfaceView 还没合成），会永久停在 unknown，
         * 后续即使出现明显的答题/下载特征也不再识别，白等到 5 分钟超时。
         * 广告形态是随播放阶段变化的（视频 → endcard → 试玩），
         * 必须允许重新判断。
         */
        const kind = this.detectAdKind(nodes);
        if (kind !== this.detectedKind) {
          logger.info("ad", "广告类型更新", {
            round,
            from: this.detectedKind,
            to: kind,
            nodeCount: nodes.length,
          });
          this.detectedKind = kind;
        }
      }

      /**
       * 每轮都记一条 debug 日志。
       *
       * 这条日志是排查广告问题的唯一依据。之前循环内完全没有日志，
       * 18:36:08 之后整整 67 秒什么都不知道，只能靠猜——
       * 而真相是广告早就播完了，程序只是在空转。
       */
      logger.debug("ad", "广告轮询", {
        round,
        elapsedMs,
        nodeCount: nodes.length,
        emptyDumpStreak,
        kind: this.detectedKind,
        hasCloseId: this.findCloseById(nodes) !== null,
      });

      /**
       * 关闭顺序：控件树 → 角落模板 → 裁剪图给模型 → 四个角各点一次。
       * 小游戏没有关闭入口时不戳角落。全部失败就重启应用。
       */
      this.reportElapsed(startedAt, "");

      /**
       * 关闭动作本身要花十几秒（截图 + 点击 + 校验 + 再 dump）。
       * 预算已经用尽就不再开新一轮，直接走异常流程，
       * 否则会像真机那次一样从 71.7 秒一路拖到 91.8 秒。
       */
      if (this.outOfBudget()) {
        break;
      }
      const step = await this.advanceClose(nodes, elapsedMs);
      /**
       * tapChecked 内部发现「连续拉回 6 次仍不在宿主」置的挂起标志：
       * 统一在这里升级为卡死重启，不再空转下一轮（2027-01-02 自2.log）。
       */
      if (this.leftAppStuckPending) {
        this.leftAppStuckPending = false;
        return this.giveUpAndRestart(round, LEFT_APP_STUCK_NOTICE);
      }
      if (step === "closed") {
        this.stats.elapsedMs = this.adElapsedMs(Date.now());
        logger.info("ad", "关闭成功", { round, ...this.getStats() });
        return "closed";
      }
      if (step === "aborted") {
        return "aborted";
      }
      if (step === "skipped") {
        // 两种原因必须分开标注：预算耗尽是「超时卡住」，
        // 找不到任何关闭控件才是「未知广告」。用户要求日志能看出真因。
        return this.giveUpAndRestart(
          round,
          this.outOfBudget() ? AD_TIMEOUT_NOTICE : UNKNOWN_AD_RESTART_NOTICE,
        );
      }

      await humanPause(TIMING.pollIntervalMs);
    }

    /**
     * 75 秒到点仍没有结束标识 / 跳过按钮 / 奖励解锁入口。
     * 按用户规定走异常流程：重启应用、重新走任务流程，并把原因写上进度条。
     */
    return this.giveUpAndRestart(round, AD_TIMEOUT_NOTICE);
  }

  /**
   * 卡死广告留档：判卡死、重启清场之前，趁画面还停在广告上，
   * 落盘一张截图 + 特征记录（目录内 manifest.jsonl 追加一条索引）。
   *
   * 用途：两批「unknown 且控件树全程抓不到」的广告点不掉叉，
   * 光看日志无法复盘它们长什么样。留档后可离线分析广告形态，
   * 决定是给模板库补图还是给识别层加规则。
   *
   * 失败静默——留档是辅助能力，绝不允许打断广告处理主流程。
   */
  private async archiveStalledAd(round: number, notice: string): Promise<void> {
    try {
      const dir = join(this.deps.logger.getLogDir(), "stalled-ads");
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      const shot = await this.deps.driver.screenshot(this.deps.serial).catch(() => null);
      const desc = await this.deps.driver
        .getForegroundWindowDescription(this.deps.serial)
        .catch(() => "");
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      const pngName = `${stamp}.png`;
      const meta = {
        stamp,
        notice,
        round,
        kind: this.detectedKind,
        stats: this.getStats(),
        activity: desc.slice(0, 160),
      };
      if (shot) {
        writeFileSync(join(dir, pngName), shot.buffer);
      }
      appendFileSync(
        join(dir, "manifest.jsonl"),
        JSON.stringify({ ...meta, png: shot ? pngName : null }) + "\n",
      );
      /** 目录只保留最近 40 张，防止长期运行无限膨胀 */
      const pngs = readdirSync(dir).filter((name) => name.endsWith(".png"));
      if (pngs.length > 40) {
        const sorted = pngs
          .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
          .sort((a, b) => a.mtime - b.mtime);
        for (const stale of sorted.slice(0, pngs.length - 40)) {
          try {
            unlinkSync(join(dir, stale.name));
          } catch {
            // 已被其他进程删除，忽略
          }
        }
      }
      this.deps.logger.info("ad", "卡死广告现场已留档", {
        file: shot ? join("stalled-ads", pngName) : stamp,
        kind: this.detectedKind,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 80) : "";
      this.deps.logger.debug("ad", "卡死广告留档失败（忽略）", { reason });
    }
  }

  /**
   * 判定广告卡死后的统一收尾：标注原因 → 重启应用 → 返回 skipped。
   *
   * 上层看到 skipped 会重新走任务流程（回首页 → 重新进入口 → 再看一条），
   * 而不是把这条广告当成看完去领奖励。
   *
   * @param notice 必须上进度条与日志的原因文案
   */
  private async giveUpAndRestart(round: number, notice: string): Promise<AdOutcome> {
    this.stats.elapsedMs = this.adElapsedMs(Date.now());
    this.deps.logger.warn("ad", notice, {
      round,
      ...this.getStats(),
    });
    this.deps.onStatus?.(notice);
    await this.archiveStalledAd(round, notice);
    /**
     * 重启应用之前先按一次返回键（每支广告限 1 次）。
     *
     * ══ 真机实测（2026-12-25 Za，用户日志取证）══
     * 视频播完停在 endcard，Play 徽标只亮 2~3 秒、像素+视觉两轮
     * 都没抓到，唤醒循环空转到预算烧光判超时、force-stop 重启。
     * 返回键对绝大多数广告 SDK 是「关掉当前广告页」的等效动作，
     * 代价远小于重启整个应用——按完重新读一次屏，能确认回到
     * 应用页面就直接按 closed 交还上层，不再重启。
     */
    if (this.adBackPresses < 1) {
      this.adBackPresses += 1;
      this.deps.logger.info("ad", "判卡死前先按返回键尝试脱困");
      try {
        await this.deps.driver.back(this.deps.serial);
      } catch {
        // 返回键发送失败就走原路重启
      }
      if (!(await this.deps.humanPause(1_500))) {
        return "aborted";
      }
      let desc = await this.deps.driver
        .getForegroundWindowDescription(this.deps.serial)
        .catch(() => "");
      /**
       * ══ 真机实测（2026-12-28 轮盘第 5 支 Míntegral，用户日志取证）══
       * 控件树叉 (1169,217) 点下的瞬间 SDK 已切到 endcard，同坐标
       * 正是「前往应用市场」→ 跳到 com.hihonor.appmarket。
       * bringAppToFront 拉回后前台仍是广告页，烧满预算判卡死；
       * 返回键把广告页退掉，可手机落回的还是应用市场。
       * 旧判定只看 adShowingFrom——应用市场不是广告页，被当成
       * 「返回键奏效，广告已结束」return closed。上层拿着 closed
       * 等奖励永远读不到（手机根本不在 IdolChamp 里），第六轮
       * reopen 时又赶上应用市场自行返场 + 广告超时自动结算，
       * 弹窗压屏按钮读不到 → 误报「轮盘页面意外关闭」任务中断。
       *
       * 新契约：返回键「奏效」必须同时满足
       *   1. 前台包名回到 IdolChamp（还在浏览器/应用市场 = 没回家）；
       *   2. 不在广告页面。
       * 只满足 2 不满足 1 时先拉一次回应用再复查；拉回后仍停在
       * 非广告页才按 closed 交还——宁可多花一次拉回，绝不再把
       * 「人在应用市场」谎报成「广告看完」。
       */
      let pkg = await this.deps.driver
        .getForegroundPackage(this.deps.serial)
        .catch(() => null);
      if (leftHostApp(pkg)) {
        this.deps.logger.warn("ad", "返回键后前台不在应用里，先拉回再复查", { pkg });
        try {
          await this.deps.driver.bringAppToFront(this.deps.serial, HOST_PACKAGE);
        } catch {
          // 拉回失败下面复查会兜住
        }
        if (!(await this.deps.humanPause(1_500))) {
          return "aborted";
        }
        pkg = await this.deps.driver
          .getForegroundPackage(this.deps.serial)
          .catch(() => null);
        if (leftHostApp(pkg)) {
          this.deps.logger.warn("ad", "拉回失败，仍停在外部应用，按原路重启", { pkg });
          if (!(await this.restartHostApp()) && this.deps.isStopped()) {
            return "aborted";
          }
          return "skipped";
        }
        /**
         * 拉回成功：窗口描述是返回键后立刻读的，多半还停在外部应用
         * （包名先切、窗口动画滞后）。下面的「必须回到宿主页面」
         * 判定要用最新描述，先重读一次，别拿旧值冤枉合法奏效。
         */
        desc = await this.deps.driver
          .getForegroundWindowDescription(this.deps.serial)
          .catch(() => desc);
      }
      let xml = "";
      try {
        xml = await this.deps.dumpUiXml(AD_DUMP_TIMEOUT_MS);
      } catch {
        xml = "";
      }
      const nodes = xml ? parseUiNodes(xml) : [];
      /**
       * ══ 真机实测（2026-12-29 塔2/塔3 轮盘，用户日志+录屏取证）══
       * Bigo 系部分广告（zeta / ReelEarn / Roblox endcard）的
       * Activity 名不在广告名单里、控件树文字又多到不像网页广告，
       * adShowingFrom 对它们全盲。返回键其实没关掉广告页（手机还
       * 停在挂着 » 的海报页上），却被判「广告已结束」closed 交还
       * 上层——上层去等结算读不到按钮，重进时又把广告页上的蓝色
       * 下载箭头误认成轮盘图标连点 5 次，每次都跳进浏览器，中断。
       * 修闸：宣布奏效前再看一眼这一帧——上部还亮着可点的关闭叉
       * 或换段箭头 = 广告页没关掉，不许谎报 closed，按原路重启。
       */
      let stillOnAdFrame = false;
      if (!this.adShowingFrom(desc, xml, nodes, false)) {
        const afterShot = await this.grabImage();
        stillOnAdFrame = afterShot !== null && this.closeOrArrowVisible(afterShot);
        if (stillOnAdFrame) {
          this.deps.logger.warn("ad", "返回键后画面特征不像广告，但屏幕上仍亮着关闭叉/换段箭头，不判奏效", {
            round,
            hits: this.glyphsOf(afterShot!)
              .map((g) => `${g.kind}@${g.x},${g.y}:${g.score}`)
              .join(" "),
          });
        }
      }
      /**
       * 宿主 App 自己的窗口描述必须能读出来。
       *
       * ══ 真机实测（2026-12-29 塔1/塔2，用户日志取证）══
       * 返回键后前台落在 com.android.vending，拉回后 getForegroundPackage
       * 报回 IdolChamp，可窗口描述还停在 Play 商店的 Activity 上——
       * adShowingFrom 判「不在广告」、帧检又看不见叉/箭头（Play 页面上
       * 当然没有），谎报「返回键奏效」closed。上层拿 closed 去等结算，
       * 白烧 40 秒后重进轮盘时屏幕根本不是首页（blobCount:0），
       * 直接报「轮盘页面意外关闭，且无法重新打开」中断——
       * 进度条上那句「重启应用重试」从头到尾没兑现过。
       * 修闸：宣布奏效必须同时满足
       *   1. 前台窗口描述就是宿主 App（desc 以 HOST_PACKAGE/ 开头）；
       *   2. 前台包名在宿主 App（拉回复查后的 pkg）；
       *   3. 不在广告页面；
       *   4. 屏幕上不再亮着可点的叉/箭头。
       * 任何一条不满足都走真正的 force-stop + 重启，与进度条文案一致。
       */
      const backOnHost =
        !leftHostApp(pkg) &&
        (desc.includes(HOST_PACKAGE) || xml.includes(HOST_PACKAGE));
      if (backOnHost && !this.adShowingFrom(desc, xml, nodes, false) && !stillOnAdFrame) {
        this.stats.elapsedMs = this.adElapsedMs(Date.now());
        this.deps.logger.info("ad", "返回键奏效，已回到应用且广告页已关闭，无需重启应用", {
          round,
          ...this.getStats(),
        });
        return "closed";
      }
      this.deps.logger.warn("ad", "返回键后未确认回到宿主应用页面，按原路重启应用", {
        round,
        desc: desc.slice(-80),
        pkg: pkg ?? "",
        backOnHost,
      });
    }
    if (!(await this.restartHostApp()) && this.deps.isStopped()) {
      return "aborted";
    }
    return "skipped";
  }

  /**
   * 点观看之后如果弹出「今天没有更多广告」，点确认。
   * 调用方据此结束本阶段，不要把弹窗当成广告页。
   */
  private async dismissNoMore(): Promise<"none" | "exhausted" | "aborted"> {
    let xml = "";
    try {
      xml = await this.deps.dumpUiXml(AD_DUMP_TIMEOUT_MS);
    } catch {
      return "none";
    }
    return dismissNoMoreAds(parseUiNodes(xml), {
      humanTap: this.deps.humanTap,
      humanPause: this.deps.humanPause,
      isStopped: this.deps.isStopped,
      logger: this.deps.logger,
      onStatus: (message) => this.deps.onStatus?.(message),
    });
  }

  /**
   * 点观看之后如果弹出「请在 N 秒后再试」，点确认并等够时间。
   * 秒数以弹窗上写的为准。
   */
  private async dismissCooldown(): Promise<"none" | "waited" | "aborted"> {
    let xml = "";
    try {
      xml = await this.deps.dumpUiXml(AD_DUMP_TIMEOUT_MS);
    } catch {
      return "none";
    }
    return dismissAdCooldown(parseUiNodes(xml), {
      humanTap: this.deps.humanTap,
      humanPause: this.deps.humanPause,
      isStopped: this.deps.isStopped,
      logger: this.deps.logger,
      onStatus: (message) => this.deps.onStatus?.(message),
    });
  }

  /**
   * 进度条上显示当前在做什么。
   *
   * 不再带「已用 X 秒」：时间线节点右侧本来就有实时计时，
   * 同一句话出现两遍反而把细节文案挤没了（用户 2026-12-21 指出）。
   */
  private reportElapsed(startedAt: number, detail: string): void {
    void startedAt;
    const message = detail ? `关闭广告 · ${detail}` : "关闭广告";
    this.deps.onStatus?.(message);
  }

  /**
   * 点叉点偏、跳进浏览器或应用商店时，把 IdolChamp 原来的页面抬回来。
   *
   * 不在这里宣布广告结束。回到前台后，外层继续找关闭按钮。
   */
  private async returnIfLeftApp(): Promise<"home" | "returned" | "stuck" | "aborted"> {
    const pkg = await this.deps.driver.getForegroundPackage(this.deps.serial).catch(() => null);
    if (!leftHostApp(pkg)) {
      this.leftAppReturns = 0;
      this.leftAppStuckPending = false;
      return "home";
    }

    /**
     * ══ 用户实测（2027-01-02 自2.log，用户口述+截图取证）══
     * 广告里第二次点「Google Play」没跳商店，而是弹出 Play 底部弹窗
     * （前台 com.android.vending）。旧代码每轮「拉回 IdolChamp →
     * 弹窗又抢焦点 → 再拉回」死循环 150+ 次、约 20 分钟，直到预算
     * 顺延烧穿才重启。修两条：
     * 1. 前台是 Play 商店时先按返回键——底部弹窗吃返回键，一按就关，
     *    比拉回整应用快且不打断广告页；
     * 2. 连续拉回 6 次仍不在宿主 = 弹窗关不掉/拉不回，升级按卡死
     *    重启处理（stuck），绝不再无限循环。计数回到宿主即清零。
     */
    this.leftAppReturns += 1;
    this.deps.logger.warn("ad", "点偏了，离开了应用，重新打开回到刚才的页面", {
      pkg,
      streak: this.leftAppReturns,
    });
    this.deps.onStatus?.("点到了广告外面，正在回到应用");
    /**
     * 这一下跳出去如果是「当 Play 点的」造成的，那个点必假：
     * 立刻拉黑（不等凑满 3 次计数），把后续轮次让给找叉层。
     * 只认 15 秒内的点击——拉回应用本身要几秒，太久以前的
     * Play 点和这次跳出无关，不能冤枉真徽标。
     */
    if (this.lastPlayTap && Date.now() - this.lastPlayTap.at < 15_000) {
      this.deps.logger.warn("ad", "刚点的位置把页面点出了应用，拉黑这个 Play 假点", {
        point: `${this.lastPlayTap.x},${this.lastPlayTap.y}`,
        agoMs: Date.now() - this.lastPlayTap.at,
      });
      this.doomPlayTap(this.lastPlayTap.x, this.lastPlayTap.y);
      if (
        this.learnedPlayPoint &&
        Math.abs(this.learnedPlayPoint.x - this.lastPlayTap.x) < this.blacklistRadius &&
        Math.abs(this.learnedPlayPoint.y - this.lastPlayTap.y) < this.blacklistRadius
      ) {
        this.learnedPlayPoint = null;
      }
      this.lastPlayTap = null;
    }
    if (pkg === "com.android.vending") {
      try {
        await this.deps.driver.back(this.deps.serial);
      } catch {
        // 返回键失败就走拉回路径
      }
      if (!(await this.deps.humanPause(1_200))) {
        return "aborted";
      }
      const pkgAfterBack = await this.deps.driver
        .getForegroundPackage(this.deps.serial)
        .catch(() => null);
      if (!leftHostApp(pkgAfterBack)) {
        this.deps.logger.info("ad", "返回键关掉了 Play 商店弹窗，已回到应用");
        this.leftAppReturns = 0;
        return "home";
      }
    }
    if (leftAppStreakDoomed(this.leftAppReturns)) {
      this.deps.logger.warn("ad", "跳出应用连续拉回 6 次仍回不来，按卡死重启处理", {
        pkg: pkg ?? "",
      });
      this.leftAppReturns = 0;
      return "stuck";
    }
    try {
      await this.deps.driver.bringAppToFront(this.deps.serial, HOST_PACKAGE);
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 80) : "";
      this.deps.logger.warn("ad", "重新打开应用失败", { reason });
    }
    if (!(await this.deps.humanPause(1_500))) {
      return "aborted";
    }
    return "returned";
  }

  /** 关不掉时关掉 IdolChamp 再打开，好让下一轮从头看广告 */
  private async restartHostApp(): Promise<boolean> {
    const packageName = HOST_PACKAGE;
    this.deps.logger.warn("ad", "找不到关闭按钮，重启应用");
    try {
      await this.deps.driver.forceStopApp(this.deps.serial, packageName);
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 80) : "";
      this.deps.logger.warn("ad", "强制停止失败", { reason });
    }
    if (!(await this.deps.humanPause(1_200))) {
      return false;
    }
    try {
      await this.deps.driver.launchApp(this.deps.serial, packageName);
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 80) : "";
      this.deps.logger.warn("ad", "重新打开失败", { reason });
      return false;
    }
    return this.deps.humanPause(3_500);
  }

  private async grabImage(): Promise<RgbaImage | null> {
    try {
      const shot = await this.deps.driver.screenshot(this.deps.serial);
      const image = decodePngRgba(shot.buffer);
      if (image && image.width > 0 && image.height > 0) {
        this.screen = { width: image.width, height: image.height };
      }
      return image;
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 60) : "";
      this.deps.logger.debug("ad", "截图失败", { reason });
      return null;
    }
  }

  private templates(): ButtonTemplate[] {
    if (this.buttonTemplates) {
      return this.buttonTemplates;
    }
    const dir = resolveTemplateDir();
    this.buttonTemplates = dir ? loadButtonTemplates(dir) : [];
    this.deps.logger.info("ad", "载入按钮模板", {
      dir: dir ?? "",
      count: this.buttonTemplates.length,
    });
    return this.buttonTemplates;
  }

  /**
   * 一轮关闭判断。
   * 控件树没有就看四个角的模板；模板没有再把裁剪图给模型；最后才点一个角。
   */
  private async advanceClose(
    nodes: UiNode[],
    elapsedMs: number,
  ): Promise<"closed" | "acted" | "wait" | "skipped" | "aborted"> {
    if (this.outOfBudget()) {
      return "skipped";
    }
    const screen = this.screen ?? estimateScreen(nodes);
    const webview = treeHasWebView(nodes);
    const closeNode = findCloseNode(nodes);
    const countdownNode = findCountdownTextNode(nodes, screen.height);
    const continueNode = findContinueNode(nodes, screen.height);

    this.deps.logger.info("ad", "第1层 控件树", {
      nodeCount: nodes.length,
      webview,
      close: Boolean(closeNode),
      countdown: countdownNode ? `${countdownNode.text} ${countdownNode.desc}`.trim() : "",
    });

    if (this.detectedKind === "quiz" && (await this.answerQuiz(nodes))) {
      this.stats.attempts += 1;
      return "acted";
    }
    if (await this.tryInstallSheetClose(nodes)) {
      this.stats.attempts += 1;
      return "acted";
    }

    /**
     * 「确认关闭？关闭后您将不会获得任何奖励」挽留弹窗。
     * 见到就点「继续观看」，绝不能点「确认关闭」，也绝不能干等。
     */
    if (await this.tryRetentionDialog(nodes)) {
      this.stats.attempts += 1;
      return "acted";
    }

    /**
     * 倒计时还在走就先等它走完（规则 3：奖励没解锁前绝不能判结束）。
     * 但只等到 countdownWaitUntilMs，再往后的角落数字多半是游戏分数。
     *
     * ══ 真机实测的死等（2026-12-23 11:11 ShopBack 广告第 2 轮）══
     * DOM 倒计时文字从头到尾都是 "0"——那是结束页上的静态数字，
     * 不是正在走秒的倒计时。正则 `^\d{1,3}s?$` 照样命中，于是
     * 「等它走完」空转 17 轮 83 秒，像素层/唤醒路径一次没执行
     * （usedGooglePlay:false），用户全程见不到点页面。
     * 修两条：
     * 1. 读到 "0" = 倒计时已结束，不再等，落入后续截图层；
     * 2. DOM 数字同样过复读闸——连续两轮一模一样就不是在走秒。
     */
    if (countdownNode && elapsedMs < this.countdownWaitLimit() && !this.outOfBudget()) {
      const cdText = countdownNode.text.trim();
      const isZero = /^0+$/.test(cdText);
      if (cdText === this.lastDomCountdown) {
        this.domCountdownRepeats += 1;
      } else {
        this.domCountdownRepeats = 0;
        this.lastDomCountdown = cdText;
      }
      const frozen = this.domCountdownRepeats >= 1;
      /**
       * ══ 真机实测（2026-12-23 14:51 ShopBack，用户截图取证）══
       * 点掉 Google Play 后弹出安装浮层，浮层自带一个 56→11 秒的
       * 倒计时。DOM 层读到它在走秒，触发「等它走完」——可那不是
       * 广告的倒计时！广告本体早播完了（右上角叉一直亮着）。
       * 这个闸拦了 4 轮 ~20 秒，等放行时预算只剩 3 秒：
       * 模板层 0.88 + 形状层 0.95 同时精确找到叉 (1143,217)，
       * 却被「预算已用尽」闸拒绝，眼睁睁超时重启。
       * 浮层在场时，它读出的倒计时不作数，直接放行进截图层找叉。
       */
      const sheetCountdown = this.sheetSince > 0;
      if (!isZero && !frozen && !sheetCountdown) {
        this.sawCountdown = true;
        this.countdownClear = 0;
        /**
         * 预算跟着真实倒计时走（2026-12-24 星星第 1 支，倒计时开局
         * 就报 107 秒、比 90 秒预算还长的 Míntegral 试玩广告）。
         * 在「确认它还在走秒」的这一刻结算：已用时间 + 剩余秒数 +
         * 收尾余量若超过当前预算，把预算顺延到倒计时走完之后再留
         * 出点叉窗口；封顶 countdownBudgetCapMs。
         */
        this.extendBudgetForCountdown(cdText, elapsedMs);
        this.deps.logger.info("ad", "倒计时还在，先等它走完", { text: cdText });
        return "wait";
      }
      this.deps.logger.info("ad", sheetCountdown
        ? "倒计时是安装浮层自己的，广告本体已结束，不等它，转看截图层找叉"
        : "DOM 倒计时数字是 0 或连续两轮没变，已结束，转看截图层", {
        text: cdText,
        reason: sheetCountdown ? "sheet" : isZero ? "zero" : "frozen",
      });
      this.sawCountdown = true;
      this.countdownClear = 0;
      /**
       * 浮层压屏时不置唤醒标记：flashPlay 的动作是「点屏幕中央唤出
       * Play 徽标」，浮层正盖在中央，点下去可能触发安装。找叉走
       * 截图层（模板/形状），不需要唤醒。
       */
      if (!sheetCountdown) {
        this.wakeAfterCountdown = true;
      }
    }

    const treeUsable = !webview || Boolean(closeNode);
    if (treeUsable && closeNode) {
      /**
       * Meta 广告：把控件树确认过的右上角关闭/跳过钮位置记下来。
       * dump 失败的轮次（Meta 视频播放期受保护内容抓不到树）就用这个
       * 学习位置直接点，不必三层识别全瞎干等（2027-01-02 留档取证）。
       * 只记画面上部的按钮，底部弹窗按钮不算。
       */
      if (this.metaAdSeen) {
        const c = nodeCenter(closeNode);
        const h = this.screen?.height ?? 0;
        if (h === 0 || c.y < h * 0.25) {
          this.metaSkipPoint = { x: c.x, y: c.y };
        }
      }
      const tapped = await this.tapNode(closeNode, "控件树关闭");
      if (tapped === "acted") {
        /**
         * ══ 真机实测（2026-12-24 轮盘第 2 支 Míntegral）══
         * 试玩广告的右上角箭头在控件树里是 m-playable-skip，
         * 83.7 秒才点到它（前面 60 秒被 Play 假阳性烧掉），
         * 页面变了 = 进入新一段，可预算只剩 6 秒，点完立刻超时重启。
         * 控件树路径此前没接顺延闸——形状/模板/箭头三条路都有，就它漏了。
         */
        this.extendBudgetForSegment("控件树关闭");
      }
      if (tapped !== "miss") {
        return tapped;
      }
    } else if (treeUsable && continueNode) {
      const tapped = await this.tapNode(continueNode, "角落继续");
      if (tapped !== "miss") {
        return tapped;
      }
    } else if (webview) {
      this.deps.logger.info("ad", "页面是网页，控件树不可靠，改看截图");
    }

    return this.lookAtCorners(nodes, elapsedMs);
  }

  /**
   * 处理「确认关闭？关闭后您将不会获得任何奖励」挽留弹窗。
   *
   * 用户规则（2026-12-24）：倒计时还在走时点叉会弹这个确认框，
   * 此时必须选「继续观看」，等倒计时结束再点右上角的叉。
   *
   * 两条路径：
   * 1. 按钮在控件树里 → findRetentionContinueNode 直接定位；
   * 2. WebView 弹窗（按钮不在树里）→ 整屏截图交视觉模型找「继续观看」。
   *
   * 注意：点「继续观看」不会关闭广告，返回 acted 让主循环继续轮询；
   * 弹窗消失后倒计时闸会重新拦住房角叉，直到奖励解锁。
   */
  private async tryRetentionDialog(nodes: UiNode[]): Promise<boolean> {
    if (!hasRetentionDialog(nodes)) {
      return false;
    }
    this.deps.logger.info("ad", "出现「确认关闭？」挽留弹窗，找「继续观看」按钮");

    const domBtn = findRetentionContinueNode(nodes);
    if (domBtn) {
      const center = nodeCenter(domBtn);
      this.deps.logger.info("ad", "控件树定位继续观看", {
        x: center.x,
        y: center.y,
        label: `${domBtn.text} ${domBtn.desc}`.trim().slice(0, 12),
      });
      const decision = VoteGuard.checkRawCoords("继续观看广告", ["继续观看广告"]);
      if (!decision.allowed) {
        this.deps.logger.warn("ad", "护栏拒绝点击继续观看", { reason: decision.reason });
        return false;
      }
      await this.fastTap(center.x, center.y, "继续观看广告");
      this.retentionHoldUntil = Date.now() + 15_000;
      await this.deps.humanPause(900);
      return true;
    }

    /**
     * 按钮不在控件树：整屏截图问视觉模型。
     * 一支广告限 2 次，避免模型反复空转烧预算。
     */
    if (!this.deps.aiLocateText || this.retentionVisTries >= 2 || this.outOfBudget()) {
      this.deps.logger.warn("ad", "挽留弹窗的继续观看不在控件树，视觉兜底不可用，先等下一轮");
      return false;
    }
    this.retentionVisTries += 1;
    const shot = await this.deps.driver.screenshot(this.deps.serial).catch(() => null);
    if (!shot) {
      return false;
    }
    const image = decodePngRgba(shot.buffer);
    if (!image) {
      return false;
    }
    const hit = await this.deps.aiLocateText(shot.buffer, ["继续观看", "繼續觀看", "继续播放", "Continue Watching"], {
      width: image.width,
      height: image.height,
    });
    this.deps.logger.info("ad", "视觉找继续观看", {
      try: this.retentionVisTries,
      found: Boolean(hit),
      x: hit?.x ?? 0,
      y: hit?.y ?? 0,
      reason: hit?.reason ?? "",
    });
    if (!hit) {
      return false;
    }
    /** 坐标离谱（跑到弹窗外）时夹回画面中央区域再点 */
    const x = Math.min(Math.max(hit.x, image.width * 0.1), image.width * 0.9);
    const y = Math.min(Math.max(hit.y, image.height * 0.2), image.height * 0.85);
    const decision = VoteGuard.checkRawCoords("继续观看广告", ["继续观看广告"]);
    if (!decision.allowed) {
      this.deps.logger.warn("ad", "护栏拒绝点击继续观看", { reason: decision.reason });
      return false;
    }
    await this.fastTap(Math.round(x), Math.round(y), "继续观看广告");
    this.retentionHoldUntil = Date.now() + 15_000;
    await this.deps.humanPause(900);
    return true;
  }

  private async tapNode(
    node: UiNode,
    label: string,
  ): Promise<"closed" | "acted" | "wait" | "aborted" | "miss"> {
    const guard = VoteGuard.checkNode(node, "ad");
    if (!guard.allowed) {
      this.deps.logger.warn("ad", "护栏拒绝控件", { label, reason: guard.reason });
      return "miss";
    }
    const center = nodeCenter(node);
    this.deps.logger.info("ad", "点击控件", { label, x: center.x, y: center.y, id: node.resourceId });
    const result = await this.tapChecked(center.x, center.y, false, label);
    if (/close|skip|dismiss/i.test(node.resourceId)) {
      this.stats.closeIdHits += 1;
    }
    return result === "same" ? "miss" : result;
  }

  /**
   * 第二层：截图识别。
   *
   * 顺序（按置信度从高到低，全部来自规则文档与真机实测）：
   *   1. 顶部压着系统通知横幅 → 先等它消失，绝不点（会点到微信上）；
   *   2. 角落倒计时还在 → 等它走完（规则 3：不许提前判结束）；
   *   3. 形状识别出的 ✕ → 点它（叉不在控件树里时这是唯一可靠手段）；
   *   4. 模板匹配出的 ✕（已过形状门禁）→ 点它；
   *   5. 右上角跳转箭头 » → 点它进下一段广告，**不是关闭**；
   *   6. 左上角 Google Play / INSTALL → 点它，等叉出现；
   *   7. 进度条停住 → 点一下画面推动它；
   *   8. 交视觉大模型；
   *   9. 都没有 → 按未知广告处理。
   */
  /**
   * Meta 广告：点控件树确认过的右上角跳过钮学习位置。
   *
   * 触发时机是截图层入口——即本轮 dump 失败或控件树没给出可点节点时。
   * 三道闸：单支广告最多 4 次、两次点击间隔 ≥4 秒、连续 3 次点了
   * 页面不动就作废该位置（视频没播完时点了本来就没反应，不能一次
   * 无反应就定罪，见 failedArrowPoints 的同款教训）。
   */
  private async tryMetaLearnedSkip(): Promise<
    "closed" | "acted" | "wait" | "skipped" | "aborted" | null
  > {
    const p = this.metaSkipPoint;
    if (!p) {
      return null;
    }
    if (this.metaSkipTaps >= 4 || this.metaSkipMisses >= 3) {
      if (this.metaSkipMisses >= 3) {
        this.metaSkipPoint = null;
        this.deps.logger.info("ad", "Meta 学习位置连点 3 次无反应，作废", { x: p.x, y: p.y });
      }
      return null;
    }
    if (Date.now() - this.metaSkipTappedAt < 4_000 || this.outOfBudget()) {
      return null;
    }
    this.metaSkipTaps += 1;
    this.metaSkipTappedAt = Date.now();
    this.deps.logger.info("ad", "点 Meta 学习跳过位置（dump 失败轮次兜底）", {
      x: p.x,
      y: p.y,
      taps: this.metaSkipTaps,
    });
    const tapped = await this.tapChecked(p.x, p.y, true, "Meta跳过", "close");
    if (tapped === "same") {
      this.metaSkipMisses += 1;
      return "wait";
    }
    if (tapped === "acted") {
      this.extendBudgetForSegment("Meta跳过");
      // 页面变了 = 进入下一段/endcard，位置可能移动，保留但允许再观察
    }
    return tapped === "aborted" ? "aborted" : tapped;
  }

  private async lookAtCorners(
    nodes: UiNode[],
    elapsedMs: number,
  ): Promise<"closed" | "acted" | "wait" | "skipped" | "aborted"> {
    if (this.outOfBudget()) {
      return "skipped";
    }
    let image = await this.grabImage();
    if (!image) {
      return "wait";
    }

    /**
     * Meta 广告的学习位置兜底（2027-01-02 留档取证）：
     * Meta 激励视频播放期 uiautomator 抓不到控件树（受保护内容），
     * 而它的跳过钮在树可读的轮次已被控件树确认过位置。
     * dump 失败的轮次直接点这个学习位置，不再走三层识别干等。
     */
    if (this.metaAdSeen && this.metaSkipPoint) {
      const learned = await this.tryMetaLearnedSkip();
      if (learned) {
        return learned;
      }
    }

    /**
     * 通知横幅会盖住右上角的叉。真机实测微信横幅持续约 5 秒，
     * 这期间点叉会把微信拉到前台，广告反而没关掉。
     */
    if (hasNotificationBanner(image) && this.bannerWaits < 4 && !this.outOfBudget()) {
      this.bannerWaits += 1;
      this.deps.logger.info("ad", "顶部有系统通知横幅，等它消失再点关闭", {
        waits: this.bannerWaits,
      });
      this.deps.onStatus?.("顶部有通知遮挡，等它消失");
      if (!(await this.deps.humanPause(2_000))) {
        return "aborted";
      }
      return "wait";
    }

    /**
     * Google Play 标识优先于像素/模板倒计时判断。
     *
     * ══ 真机实测（2026-12-21 转盘任务）══
     * TikTok 广告倒计时 13:44:19 已归零，endcard 左上角亮着
     * 「▶ Google Play」。但左下角的「Comment」胶囊被读出一个假数字「1」、
     * countdown2.png 模板又在海报笔画上误命中 0.67 分，
     * 两道「倒计时还在」的闸把处理器按在原地白等，
     * 75 秒预算烧光也没走到点 Play 的分支。
     *
     * Play 标识是「广告已播完」的最强信号——它只在视频结束后出现。
     * 控件树里 SDK 报的倒计时节点（advanceClose 里那道闸）仍然优先，
     * 因为那是 SDK 自己的权威数字；这里压过的只是像素猜出来的倒计时。
     *
     * 必须受 revealCycles 约束：真机实测（2026-12-21）点 Play 跳商店
     * 返回后，广告页左上角残留半透明「Google Play」水印，早检没有
     * 次数上限就连点 6 轮，把 75 秒预算全烧在同一个点上。
     */
    /**
     * ══ 真机实测（2026-12-23 15:04 ShopBack）══
     * 旧闸是 revealCycles < 5，但 5 次配额被 4 轮「截图找空」烧光后，
     * 徽标明明还亮在屏幕上（用户调试截图可见）也不再点它——
     * 反复点同一个假位置由 playTapDoomed（3 次）兜底就够，
     * 搜索失败不该吃掉点击配额。
     */
    const playReadyEarly = Date.now() - this.playTappedAt > 5_000;
    /** Meta 广告里像素找 Play 会把它 endcard 的蓝色「查看详情」大按钮
     * 误认成 INSTALL 条（点下去跳落地页），一律禁用（2027-01-02 留档） */
    const earlyPlayPoint =
      playReadyEarly && !this.metaAdSeen ? this.locatePlay(image) : null;
    let seenPlayEarly =
      earlyPlayPoint && !this.playTapDoomed(earlyPlayPoint.x, earlyPlayPoint.y)
        ? earlyPlayPoint
        : null;
    /**
     * 整支广告累计 5 次 Play 点击仍无效果 = 画面里的 Play 全是海报
     * 假图案（2026-12-25 ShopBack 漂移假点），早检路整体熄火，
     * 把预算让给形状层找叉与视觉兜底。
     */
    if (seenPlayEarly && this.playTapsTotal >= 5) {
      this.deps.logger.info("ad", "Play 唤醒累计 5 次无效果，本支广告不再走像素唤醒");
      seenPlayEarly = null;
    }
    /**
     * ══ 真机实测（2026-12-24 15:19 星星第 5 支，用户截图取证）══
     * 像素识别器把海报蓝色卡片认成 Play（497,283），点下去直接跳出
     * 应用；而这类误检最稳的反证是「当帧上部本来就亮着关闭叉」——
     * 叉出现 = 广告可关，先点叉，不需要也不该去点 Play。
     * 15:20:10 形状层 0.93 精确找到 close@1171,97 时预算已被唤醒
     * 循环烧穿，就是这个先后顺序造成的。
     */
    if (seenPlayEarly && this.topCloseVisible(image)) {
      this.deps.logger.info("ad", "这一帧上部有可见的关闭叉，先点叉，不点 Play");
      seenPlayEarly = null;
    }
    if (seenPlayEarly) {
      this.deps.logger.info("ad", "画面上已有 Google Play，广告已结束，不再等像素倒计时", seenPlayEarly);
      /**
       * 徽标出现 = 进入结束页阶段。此前模型「找不到关闭入口」的配额
       * 是在视频播放期烧掉的（真机实测 2026-12-22：第 1 轮 6 秒时问两次
       * 都扑空，此后 70 秒模型被闸死，endcard 出现时也救不了场）。
       * 画面进入新阶段，给模型重新开的机会。
       */
      this.visionMisses = 0;
      return this.flashPlay(image, seenPlayEarly);
    }

    /**
     * 游戏广告的倒计时在左下角，控件树里没有它。
     * 规则文档：必须等它走完再点页面，否则点不出 Google Play。
     *
     * 例外闸（2027-01-02 自2.log）：真游戏广告的倒计时不在控件树里，
     * wakeAfterCountdown 只可能由 DOM 倒计时结束置位——它亮着而唤醒
     * 配额又用尽时，像素角倒计时多半是海报数字假命中（自2.log 每轮
     * 「左下角倒计时还在」钉死空等 187 秒）。放行找叉层，别再空等。
     */
    if (
      this.countdownInCorner(image, elapsedMs) &&
      !(this.wakeAfterCountdown && this.revealCycles >= 5)
    ) {
      this.sawCountdown = true;
      this.countdownClear = 0;
      this.deps.logger.info("ad", "左下角倒计时还在，等它走完再点页面");
      return "wait";
    }

    let hit = this.pickTemplate(image, elapsedMs);
    /**
     * 当帧上部有可见关闭叉时置位：跳过「等倒计时/重截图」的返回，
     * 直接放行进形状层点叉（见下方唤醒闸的注释）。
     */
    let skipToGlyphs = false;
    /**
     * DOM 层判定倒计时已结束（读到 0 或数字冻结）置的唤醒标记：
     * 模板层没有任何命中时同样立即消费——点页面唤醒 Google Play。
     * 不消费的话这个标记会一直悬着，正是 2026-12-23 ShopBack
     * 那支「全程没点过广告区域」的缺口。
     *
     * ══ 真机实测（2026-12-23 14:26 ShopBack，用户截图取证）══
     * 这支广告每轮 DOM 倒计时都冻结 → 每轮都置唤醒标记 →
     * 每轮都跳进唤醒循环，形状层和第3层模型（找叉主力）**一轮
     * 都没执行**——点完 Play 后叉早就出现了，却没人去看。
     * 修两条：
     * 1. 刚点过 Play（8 秒内）不消费唤醒标记，让本轮走形状层/
     *    模型层找叉；叉没找到、窗口过了自然会回到唤醒路径；
     * 2. 唤醒循环同受 revealCycles < 5 上限（此前只有主动唤醒受
     *    约束，唤醒循环能无限占轮把预算烧光）。
     */
    /**
     * ══ 真机实测（2026-12-24 15:19 星星第 5 支，用户截图取证）══
     * 唤醒消费点在形状层**之前**：这支广告从 15:19:44 起每轮都命中
     * 这个分支 → flashPlay(null) 点屏幕中央唤 Play → 两帧截图都
     * 找不到徽标 → return wait 空转。形状层（找叉主力）一轮都没
     * 执行——15:20:10 它明明能以 0.93 分找到右上角的叉，可那时
     * 90 秒预算已经被这套空转烧穿，tapChecked 直接拒绝点击。
     * flashPlay(null) 的动作是「点屏幕中央」，在带蒙层/可点海报的
     * 广告里一点就跳应用外面（本支 15:19:28、15:19:50 两次跳出）。
     * 修闸：当帧上部本来就有可见的关闭叉时，不点中央、不空转，
     * 直接放行进形状层点叉；叉找不到才会真进唤醒路径。
     */
    if (
      this.wakeAfterCountdown &&
      this.revealCycles < 5 &&
      Date.now() - this.playTappedAt > 8_000 &&
      (hit === "none" || hit === "countdown")
    ) {
      if (this.metaAdSeen) {
        /**
         * Meta 广告不点中央唤醒（endcard 整屏跳转区，点了只会误跳落地页），
         * 消费掉标记放行进形状层/学习位置路径。
         */
        this.wakeAfterCountdown = false;
      } else if (this.topCloseVisible(image)) {
        this.deps.logger.info("ad", "这一帧上部有可见的关闭叉，不唤醒 Play，直接去点叉");
        skipToGlyphs = true;
        /**
         * 「倒计时命中」已被 pickTemplate 判成海报笔画，放行后
         * 后续 close/play/arrow 分支都不该再拿它当目标，归一为 none。
         */
        hit = "none";
      } else {
        this.wakeAfterCountdown = false;
        // 倒计时归零进入结束页阶段，重置模型配额（同 seenPlayEarly 处的说明）
        this.visionMisses = 0;
        return this.flashPlay(image, null);
      }
    }
    if (hit === "countdown" && !skipToGlyphs) {
      /**
       * ══ 用户实测（2027-01-02 自2.log，tripo3d.ai Meta endcard）══
       * DOM 倒计时已判结束（wakeAfterCountdown 反复置位），像素层却每轮
       * 在海报笔画上假命中 countdown2.png 0.55；唤醒配额（revealCycles
       * <5）用尽后，这条假命中把主循环钉死在 return "wait"——右上角
       * 明明亮着真 X（用户截图圈出），形状层/视觉层一轮都没被轮到，
       * 187 秒空等到超时重启。
       * 修闸：DOM 已宣布倒计时结束 + 唤醒配额用尽时，像素倒计时命中
       * 按假命中处理，放行形状层与视觉层找叉。
       */
      if (this.wakeAfterCountdown && this.revealCycles >= 5) {
        this.deps.logger.info("ad", "唤醒配额已用尽且 DOM 倒计时已结束，像素倒计时命中按假命中放行找叉层");
        skipToGlyphs = true;
      } else {
        return "wait";
      }
    }
    if (hit === "none" && !skipToGlyphs && !this.outOfBudget()) {
      // 重截一次要 6 秒左右（截图 + 模板匹配），预算不够就别再截
      this.deps.logger.info("ad", "模板没有命中，再截一次图");
      if (!(await this.deps.humanPause(700))) {
        return "aborted";
      }
      image = (await this.grabImage()) ?? image;
      hit = this.pickTemplate(image, elapsedMs);
      if (hit === "countdown") {
        if (this.wakeAfterCountdown && this.revealCycles < 5 && Date.now() - this.playTappedAt > 8_000) {
          if (this.topCloseVisible(image)) {
            this.deps.logger.info("ad", "重截的这一帧有可见关闭叉，不唤醒 Play，直接去点叉");
            skipToGlyphs = true;
          } else {
            this.wakeAfterCountdown = false;
            // 同上：进入结束页阶段，重置模型配额
            this.visionMisses = 0;
            return this.flashPlay(image, null);
          }
        } else if (!skipToGlyphs) {
          return "wait";
        }
      }
    }
    /**
     * 走到这里，「倒计时命中」只剩「已放行进形状层」一种情形
     * （未放行的在上面都 return wait 了）。归一为 none，
     * 后续 close/play/arrow 分支不再拿海报笔画当目标。
     */
    if (hit === "countdown") {
      hit = "none";
    }

    if (hit && hit !== "none" && hit.kind === "close" && this.closeAlreadyFailed(hit.x, hit.y)) {
      this.deps.logger.info("ad", "这个位置点过，页面没变，不再当关闭按钮", {
        x: hit.x,
        y: hit.y,
      });
      hit = "none";
    }

    /**
     * 形状识别层：叉画在画面上、控件树里没有它时的主力手段。
     * 真机实测 Appier 广告整页只有一个全屏可点容器，只有这条路能找到叉。
     *
     * ══ 真机实测的误点（2026-12-21）══
     * TikTok 直播卡片的白色「Tok」字样里，k 的上半截被认成 0.80 分的叉，
     * 真叉（logo 右上角那颗 26px 小 ✕）只有 0.75 分。
     * 按分数取最高就点到 (888,687)，离真按钮 (1007,667) 差 120px，
     * 点了个空，页面纹丝不动，白烧预算。
     * 关闭按钮的硬特征是**贴着画面角**：同一批候选里，
     * 谁离最近的屏幕角近就点谁，分数只当及格线。
     */
    const glyphs = this.glyphsOf(image);
    /**
     * ══ 真机实测的假叉（2026-12-23 15:25 星星广告第 3 轮）══
     * ShopBack 海报底部的花纹被打成 0.78 分关闭叉 (999,2432)。
     * 广告关闭叉绝大多数在顶部（SDK 惯例），底部候选误报率高：
     * 海报、按钮条、装饰角都画在下半屏。底部叉必须 ≥0.85 才认，
     * 顶部叉维持 0.7 及格线。
     *
     * ══ 真机实测（2026-12-28 荣耀Magic9 轮盘第 2 支 ShopBack）══
     * 海报左侧花纹 X 被打成 close@283,633:0.81，右侧配对那颗
     * close@836,633:0.77 因 x=836 不贴边被旧代码的贴角闸先筛掉了——
     * 镜像对判据拿不到右叉，形同虚设，左叉被当真叉点了个空。
     * 改为：镜像对判定在贴角闸**之前**做，整对先作废再筛贴角。
     */
    /**
     * ══ 第9轮 b 实测（2027-01-01 16:39 星星广告第 6 支，Meta Binance）══
     * Meta 右上角 ▶| 跳过钮被形状层连续两轮打成 0.67 分（双三角
     * 与 X 只有几分相似），差 0.03 卡在 0.7 及格线下被弃；模型每轮
     * 指 (908,289) 又偏离真钮 ~120px，点了误判「换段」顺延预算，
     * 230 秒硬顶烧光才重启清场。Meta 的唯一出口就是右上角那颗，
     * 位置固定、误报源少：已识别为 Meta 时，右上角候选及格线放到
     * 0.6，其余区域维持 0.7 / 底部 0.85 不变。
     */
    const scoredCloses = glyphs.filter(
      (g) =>
        g.kind === "close" &&
        g.score >=
          (g.y >= image.height * 0.78
            ? 0.85
            : this.metaAdSeen && g.x >= image.width * 0.6 && g.y <= image.height * 0.25
              ? 0.6
              : 0.7) &&
        !this.closeAlreadyFailed(g.x, g.y),
    );
    /**
     * ══ 真机实测（2026-12-25 13:52 轮盘第 1 支 ShopBack，用户截图取证）══
     * 安装弹窗蒙层的海报上画着一对装饰 X：close@283,633:0.81 与
     * close@836,633:0.77——同一高度、关于屏幕中线镜像。真 SDK 关闭叉
     * 永远只有一颗且在角上；成对对称 = 素材装饰，两颗一起作废。
     * 不拦的话：点左叉 changed:false 只拉黑左叉，下一轮选右叉再点，
     * 来回烧掉整段预算。
     */
    const isMirrorPair = (a: { x: number; y: number }, b: { x: number; y: number }): boolean =>
      Math.abs(a.y - b.y) <= 60 && Math.abs(a.x - (image.width - b.x)) <= 140;
    const decoySet = new Set<{ x: number; y: number }>();
    for (let i = 0; i < scoredCloses.length; i += 1) {
      for (let j = i + 1; j < scoredCloses.length; j += 1) {
        const a = scoredCloses[i];
        const b = scoredCloses[j];
        if (a && b && isMirrorPair(a, b)) {
          decoySet.add(a);
          decoySet.add(b);
        }
      }
    }
    if (decoySet.size > 0) {
      this.deps.logger.info("ad", "同高度对称双叉，判定为海报装饰，整对跳过", {
        points: [...decoySet].map((g) => `${g.x},${g.y}`).join(" "),
      });
      // 直接记入失败名单，topCloseVisible 等旁路也不会再被这对叉骗
      for (const g of decoySet) {
        this.failedClosePoints.push({ x: g.x, y: g.y });
      }
    }
    const closeCandidates = scoredCloses.filter(
      (g) =>
        !decoySet.has(g) && closeHitNearEdge(g.x, g.y, image.width, image.height),
    );
    const cornerDist = (g: { x: number; y: number }): number => {
      const left = g.x;
      const right = image.width - g.x;
      const top = g.y;
      const bottom = image.height - g.y;
      return Math.hypot(Math.min(left, right), Math.min(top, bottom));
    };
    const glyphClose =
      closeCandidates.length > 0
        ? closeCandidates.reduce((best, g) => (cornerDist(g) < cornerDist(best) ? g : best))
        : null;
    this.deps.logger.info("ad", "第2层 形状", {
      hits: glyphs.map((g) => `${g.kind}@${g.x},${g.y}:${g.score}`).join(" "),
    });

    // 顶部已经能看到 Google Play / INSTALL 时，先走它。底部那个假叉不能挡住。
    const playReady = Date.now() - this.playTappedAt > 5_000;
    const seenPlay = playReady && !this.metaAdSeen ? this.locatePlay(image) : null;
    const topClose =
      (hit && hit !== "none" && hit.kind === "close" && hit.y < image.height * 0.28) ||
      (glyphClose && glyphClose.y < image.height * 0.28);

    /**
     * ══ 真机实测（2026-12-24 13:34 轮盘第 2 支）══
     * 刚点过「继续观看」，奖励还没解锁，右上角那个叉还在画面里。
     * 锁定期内再点它 = 再次弹挽留弹窗，来回空烧预算。
     * 锁定期内跳过顶部的叉（底部/角落的入口不受影响），等倒计时走完。
     */
    const retentionHold = Date.now() < this.retentionHoldUntil;
    const holdBlocksTop = retentionHold && !!glyphClose && glyphClose.y < image.height * 0.28;

    /**
     * ══ 真机实测（2026-12-30 游戏券多段广告，用户截图+run5 日志取证）══
     * 圆形 » 换段按钮：形状层常把它（或左上角韩文字形）打成 close，
     * 模板层 arrow4.png 却以 0.69 精确命中 (1140,227)。旧顺序先点
     * 形状 close，若那是一颗左上角假叉就白烧一轮再拉黑。
     * 模板层明确报「贴角箭头」时优先点箭头——换段动作本身无风险，
     * 点错最坏也是进素材页，比拿假叉试错快。
     */
    const templateSaysArrow = Boolean(hit && hit !== "none" && hit.kind === "arrow");
    if (glyphClose && !holdBlocksTop && (!seenPlay || topClose) && !templateSaysArrow) {
      const tapped = await this.tapChecked(glyphClose.x, glyphClose.y, false, "形状关闭", "close");
      /**
       * 点「叉」后页面变了却仍在广告里 = 那不是叉，是换段入口
       * （真机实测 2026-12-23 16:24 ShopBack：0.88 的叉点完进入
       * 新一段、DOM 重新出现倒计时）。同箭头一样顺延预算。
       */
      if (tapped === "acted") {
        this.extendBudgetForSegment("形状关闭");
      }
      return tapped === "same" ? "wait" : tapped;
    }

    if (seenPlay && !topClose) {
      return this.flashPlay(image, seenPlay);
    }

    if (hit && hit !== "none" && hit.kind === "play" && !this.metaAdSeen) {
      return this.flashPlay(image, { x: hit.x, y: hit.y });
    }

    if (hit && hit !== "none" && hit.kind === "close" && !(retentionHold && hit.y < image.height * 0.28)) {
      const tapped = await this.tapChecked(hit.x, hit.y, false, "模板关闭", "close");
      if (tapped === "acted") {
        this.extendBudgetForSegment("模板关闭");
      }
      return tapped === "same" ? "wait" : tapped;
    }

    /**
     * 跳转箭头 »：规则文档里的多段广告。
     * 第一段进度条走完 → 点箭头进第二段 → 再点一次 → 才出现叉。
     * 点完必须回到主循环重新找叉，绝不能在这里判结束。
     *
     * ══ 真机实测的误判（2026-12-21）══
     * CapCut endcard 左上角的品牌 LOGO「apC»t」里，p 的下伸部 + C 的开口
     * 被形状层打成了 0.75 分的箭头。多段广告的真实跳转箭头
     * **只出现在右上角**（规则文档：Binance / Hamdoku 均在右上），
     * 所以位置门禁必须同时限制 x：不足半屏宽的箭头一律不认。
     */
    /**
     * ══ 真机实测（2026-12-24 14:40 星星第 5 支，用户截图取证）══
     * 试玩广告的真换段箭头（▶| 圆钮）在**左上角**（用户截图圈出），
     * 形状层却把中屏 71% 宽、12% 高的一处游戏 UI 边缘打成 0.60 分
     * 「箭头」(882,323) 点了——点下去页面纹丝不动。
     * 门禁改为「贴角」：真箭头只会在左上角或右上角——
     * y ≤ 10% 高，且 x 要么 ≥78% 宽（右上）、要么 ≤12% 宽（左上，
     * 分数须 ≥0.7，防 CapCut 品牌 LOGO 那类 0.75 分假命中在
     * 2026-12-21 复现时被放大）。中屏一律不认。
     * 点过没换段的箭头位置记入黑名单，不再重复点。
     */
    const arrowCandidate =
      (hit && hit !== "none" && hit.kind === "arrow" ? hit : null) ??
      glyphs.find(
        (g) =>
          g.kind === "arrow" &&
          g.y < image.height * 0.1 &&
          ((g.x > image.width * 0.78 && g.score >= 0.6) ||
            (g.x < image.width * 0.12 && g.score >= 0.7)),
      ) ??
      null;
    const arrow =
      arrowCandidate && !this.arrowAlreadyFailed(arrowCandidate.x, arrowCandidate.y)
        ? arrowCandidate
        : null;
    if (arrow && this.arrowTaps < 4 && Date.now() - this.arrowTappedAt > 3_000) {
      this.arrowTaps += 1;
      this.arrowTappedAt = Date.now();
      this.deps.logger.info("ad", "点右上角跳转箭头，进入下一段广告", {
        x: arrow.x,
        y: arrow.y,
        taps: this.arrowTaps,
      });
      this.deps.onStatus?.(`多段广告，点箭头进入第 ${this.arrowTaps + 1} 段`);
      const tapped = await this.tapChecked(arrow.x, arrow.y, false, "跳转箭头");
      if (tapped === "acted") {
        this.extendBudgetForSegment("跳转箭头");
      }
      if (tapped === "same") {
        /**
         * ══ 真机实测（2026-12-24 14:40 星星第 5 支）══
         * (882,323) 点了页面纹丝不动 = 那不是换段箭头。同一位置
         * 反复无反应会累计；累计 3 次才拉黑（Meta 真跳过按钮在
         * 视频播完前点了也没反应，一次无反应不能定罪）。
         */
        const near = this.failedArrowPoints.find(
          (p) => Math.abs(p.x - arrow.x) < this.blacklistRadius && Math.abs(p.y - arrow.y) < this.blacklistRadius,
        );
        if (near) {
          near.misses += 1;
        } else {
          this.failedArrowPoints.push({ x: arrow.x, y: arrow.y, misses: 1 });
        }
        this.deps.logger.info("ad", "这个位置点了没换段", {
          x: arrow.x,
          y: arrow.y,
          misses: near ? near.misses : 1,
        });
      }
      return tapped === "same" ? "wait" : tapped === "closed" ? "acted" : tapped;
    }

    /**
     * 进度条中途停住：规则文档明确要求「再次点击屏幕才继续」。
     * 判据是连续多帧画面几乎不变，且当下没有任何关闭入口。
     *
     * Meta 广告跳过此路（2027-01-02 留档）：它的 endcard 整屏都是
     * 跳转区（蓝色「查看详情」大按钮），点屏幕中央唤不出任何东西，
     * 只会误点广告链接跳出应用。
     */
    const stalled = this.frameStalled(image);
    if (stalled && this.stalledTaps < 3 && elapsedMs > TIMING.warmupMs && !this.metaAdSeen) {
      this.stalledTaps += 1;
      const screen = this.screen ?? { width: image.width, height: image.height };
      this.deps.logger.info("ad", "画面连续多帧没变，点一下屏幕推动进度条", {
        taps: this.stalledTaps,
      });
      const tapped = await this.tapChecked(
        Math.round(screen.width * 0.5),
        Math.round(screen.height * 0.45),
        false,
        "推动进度条",
      );
      return tapped === "same" ? "wait" : tapped === "closed" ? "acted" : tapped;
    }

    // 预算过半还关不掉，就主动把 Google Play 叫出来再点。
    // 现在一轮 flashPlay 只要 2~4 秒（不再傻等按钮消失后再点空），
    // 徽标只亮 2~3 秒需要更多采样机会，允许的叫醒次数提到 5。
    //
    // 60 秒闸（2026-12-24，与 unknownAdGiveUpMs 同步）：情形 3 的
    // 「没找到 Play 不记配额」让唤醒循环可以无限占轮——真机 klook
    // 那种全程没有 Play 的广告，25 秒后每一轮都进 flashPlay，
    // 永远走不到收尾判定，把预算烧满按超时判。没见过倒计时的
    // 广告 60 秒后停止唤醒，放行到收尾按「未知广告」判；
    // 见过倒计时的（sawCountdown）是明确在播的正常广告，
    // 唤醒照常，最终按「超时卡住」判（ad-budget 既有契约）。
    /**
     * Meta 广告不走「点屏幕中央唤 Google Play」（2027-01-02 留档）：
     * Meta endcard 整屏都是跳转区（蓝色「查看详情」大按钮），中央点击
     * 只会误跳广告落地页；且 Meta 广告里根本没有 Play 徽标可唤。
     */
    if (
      elapsedMs >= TIMING.revealPlayAtMs &&
      this.revealCycles < 5 &&
      this.playSearchFails < 3 &&
      playReady &&
      !this.metaAdSeen &&
      (this.sawCountdown || elapsedMs < TIMING.unknownAdGiveUpMs)
    ) {
      return this.flashPlay(image, null);
    }

    const looked = await this.askVision(image, elapsedMs);
    if (looked === "countdown") {
      return "wait";
    }
    if (looked !== "none") {
      return looked;
    }
    return this.finishWithoutClose(nodes, image, elapsedMs);
  }

  /**
   * 画面是不是停住了。
   *
   * 连续 3 帧差异都小于 2（几乎逐像素相同）才算停住。
   * 视频广告每帧都在动，不会命中；进度条卡住时才会命中。
   */
  private frameStalled(image: RgbaImage): boolean {
    const previous = this.lastFrame;
    this.lastFrame = image;
    if (!previous) {
      this.staticFrames = 0;
      return false;
    }
    const distance = frameDistance(previous, image);
    if (distance < 2) {
      this.staticFrames += 1;
    } else {
      this.staticFrames = 0;
    }
    return this.staticFrames >= 3;
  }

  /**
   * 从截图里挑要点的东西。
   * 倒计时优先于关闭。倒计时刚消失时先空等一帧，避免数字还在就去点。
   */
  private pickTemplate(image: RgbaImage, elapsedMs: number): TemplateHit | "countdown" | "none" {
    const matches = matchButtonTemplates(image, this.templates());
    const digits = this.readAnyCornerDigits(image);
    this.deps.logger.info("ad", "第2层 模板", {
      close: matches.close ? `${matches.close.name} ${matches.close.score} @${matches.close.x},${matches.close.y}` : "",
      arrow: matches.arrow ? `${matches.arrow.name} ${matches.arrow.score} @${matches.arrow.x},${matches.arrow.y}` : "",
      countdown: matches.countdown
        ? `${matches.countdown.name} ${matches.countdown.score} @${matches.countdown.x},${matches.countdown.y}`
        : "",
      play: matches.play ? `${matches.play.name} ${matches.play.score} @${matches.play.x},${matches.play.y}` : "",
      digits: digits ?? "",
    });

    /**
     * 倒计时模板命中必须能读出数字才算数。
     *
     * ══ 真机实测的误判（2026-12-21 转盘任务）══
     * TikTok 广告结束页上，countdown2.png 模板以 0.67 分命中在
     * (138,765)——那里是海报文字「もう好きになってた」的一小段笔画。
     * 倒计时早在一秒前就归零消失了，这个假命中让处理器又白等两轮，
     * 直接烧光 75 秒预算，错过画面左上角明明亮着的 Google Play 入口。
     *
     * 数字闸（readAnyCornerDigits 四角 + 模板命中点局部）读不出数字，
     * 就说明那不是正在倒计时的秒数，不放行。
     */
    let countdownVisible = Boolean(digits);
    if (countdownVisible && digits === this.lastCountdownText) {
      this.countdownRepeats += 1;
    } else if (countdownVisible) {
      this.countdownRepeats = 0;
    }
    if (countdownVisible) {
      this.lastCountdownText = digits ?? "";
    }
    if (countdownVisible && this.countdownRepeats >= 2) {
      this.deps.logger.info("ad", "角落数字连续两轮一模一样，是固定图案不是倒计时", {
        digits: digits ?? "",
      });
      countdownVisible = false;
    }
    if (!countdownVisible && matches.countdown) {
      const around = cropImage(
        image,
        matches.countdown.x - 120,
        matches.countdown.y - 60,
        240,
        120,
      );
      const localDigits = readCountdownDigits(around);
      /**
       * 局部读数同样要过复读闸。
       *
       * ══ 真机实测的误判（2026-12-22 16:39 星星第 3 支）══
       * 真倒计时早已归零，countdown2.png 在海报笔画 (858,774) 上
       * 每轮都假命中，且局部总能"读"出同一个数字。四角数字路径
       * 有复读闸拦得住，这条路径没有——于是从 35 秒一路"等倒计时"
       * 到 82 秒闸放开，预算只剩 8 秒，flashPlay 一次都没执行，
       * 用户全程见不到点页面唤醒的动作，最后判超时。
       */
      if (localDigits) {
        if (localDigits === this.lastCountdownText) {
          this.countdownRepeats += 1;
        } else {
          this.countdownRepeats = 0;
        }
        this.lastCountdownText = localDigits;
        if (this.countdownRepeats >= 2) {
          this.deps.logger.info("ad", "模板位置读出的数字连续两轮一样，是海报笔画不是倒计时", {
            name: matches.countdown.name,
            x: matches.countdown.x,
            y: matches.countdown.y,
            localDigits,
          });
        } else {
          countdownVisible = true;
        }
      }
      if (!countdownVisible) {
        this.deps.logger.info("ad", "倒计时模板命中但读不出数字，是海报笔画不是倒计时", {
          name: matches.countdown.name,
          x: matches.countdown.x,
          y: matches.countdown.y,
        });
      }
    }
    /**
     * ══ 真机实测（2026-12-30 游戏券多段广告，用户三张截图+run5 日志取证）══
     * 进度条走完 → 右上角出现圆形 » → 点它进拼图页 → 右上角 × 关闭。
     * 像素层把左下角「广告」角标读成固定数字「7」，倒计时闸每轮
     * return "countdown"，贴角的叉/箭头一次都轮不上；等这轮数字
     * 读不出了，这一帧又被「唤醒 Play」截走，95 秒预算空烧到超时
     * （run5 日志 11:44:47 等倒计时 → 11:45:05 唤醒 Play 实况）。
     * 修闸：像素数字本来就是猜的（TikTok 假「1」、海报笔画假命中
     * 屡见），而贴角高分叉 / 贴角箭头是 SDK 给出的「本段结束」
     * 硬标志——见到就直接点，不等像素倒计时。
     * DOM 控件树里的权威倒计时闸（advanceClose 开头）不受影响，
     * 树读得到数字时仍然先等奖励解锁。
     */
    const edgeCloseNow =
      matches.close &&
      closeHitNearEdge(matches.close.x, matches.close.y, image.width, image.height) &&
      !this.closeAlreadyFailed(matches.close.x, matches.close.y)
        ? matches.close
        : null;
    const cornerArrowNow =
      matches.arrow &&
      matches.arrow.y < image.height * 0.3 &&
      matches.arrow.x > image.width * 0.6 &&
      !this.arrowAlreadyFailed(matches.arrow.x, matches.arrow.y)
        ? matches.arrow
        : null;
    if (countdownVisible && (edgeCloseNow || cornerArrowNow)) {
      this.sawCountdown = true;
      this.deps.logger.info("ad", "像素倒计时数字可疑，但贴角关闭叉/换段箭头已出现，直接点入口不等倒计时", {
        digits: digits ?? "",
        close: edgeCloseNow ? `${edgeCloseNow.name} ${edgeCloseNow.score} @${edgeCloseNow.x},${edgeCloseNow.y}` : "",
        arrow: cornerArrowNow ? `${cornerArrowNow.name} ${cornerArrowNow.score} @${cornerArrowNow.x},${cornerArrowNow.y}` : "",
      });
    } else if (countdownVisible && elapsedMs < this.countdownWaitLimit()) {
      this.sawCountdown = true;
      this.countdownClear = 0;
      this.deps.logger.info("ad", "左下或角落倒计时还在，等它结束再点", { digits: digits ?? "" });
      return "countdown";
    }
    /**
     * 贴边的关闭叉优先于「唤醒 Google Play」。
     *
     * ══ 真机实测的乱点（2026-12-23 10:35 zeta 广告）══
     * 模板层每轮都找到 skip3.png 0.88 @(1145,221)（右上角真叉），
     * 但旧顺序把「倒计时刚归零 → 置 wakeAfterCountdown」放在关闭检查之前，
     * 于是连续 4 轮无视可见的叉，去点页面/左上角记过的 Play 位 (172,204)，
     * 用户截图里明明标出了叉却判超时。叉已经出现 = 广告已经结束，
     * 直接点叉，不需要再唤醒 Play。
     */
    if (matches.close && closeHitNearEdge(matches.close.x, matches.close.y, image.width, image.height)) {
      return matches.close;
    }
    /**
     * ══ 真机实测（2026-12-29 塔1 轮盘第 1 支，用户录屏取证）══
     * Bigo 多段海报广告：右上角 » 被模板层 arrow1.png 0.71 稳定命中
     * @(992,326)，可左下角「广告」角标被像素读成一个固定数字「7」。
     * 前两轮走「等倒计时」，第三轮复读闸虽识破「7」是固定图案，
     * 这一帧却被紧随其后的「唤醒 Google Play」分支截走——箭头
     * 一次没点，95 秒预算空烧到超时。
     * 修闸（与 2026-12-23「贴边关闭叉优先于唤醒」同一先例）：
     * 像素数字本来就是猜的（TikTok 假「1」、海报笔画假命中屡见），
     * 右上角清晰、贴角的换段箭头模板命中是真凭实据，且点箭头只是
     * 换段、不会触发挽留弹窗——在「唤醒 Play」之前先把它点掉。
     * DOM 控件树里的权威倒计时闸（advanceClose 开头）不受影响，
     * 仍在像素层之前拦住「奖励未解锁就乱点」。
     */
    if (
      this.sawCountdown &&
      matches.arrow &&
      matches.arrow.y < image.height * 0.3 &&
      matches.arrow.x > image.width * 0.6 &&
      !this.arrowAlreadyFailed(matches.arrow.x, matches.arrow.y)
    ) {
      this.deps.logger.info("ad", "右上角换段箭头清晰命中，优先点它换段，不走唤醒 Play", {
        digits: digits ?? "",
        arrow: `${matches.arrow.name} ${matches.arrow.score} @${matches.arrow.x},${matches.arrow.y}`,
      });
      return matches.arrow;
    }
    if (this.sawCountdown && this.countdownClear < 1 && elapsedMs < this.countdownWaitLimit()) {
      this.countdownClear += 1;
      /**
       * 倒计时刚结束且这一帧没有可见的叉：不再白烧一整轮循环去「确认」
       * （真机实测一轮 6~11 秒，48 秒长倒计时的 zeta 广告就这么把剩余
       * 预算耗光，唤醒路径差一步没执行）。
       * 用户规则里倒计时结束后的动作本来就是「点页面让 Play 出现再点」，
       * 所以这一帧直接走唤醒；像素倒计时闸在上面已经把「数字还在」的情况拦住了。
       */
      this.wakeAfterCountdown = true;
      this.deps.logger.info("ad", "倒计时刚结束，没看到关闭叉，准备点页面唤醒 Google Play");
      return "countdown";
    }
    if (matches.close) {
      this.deps.logger.info("ad", "模板落在画面中间，不像关闭按钮，不点", {
        name: matches.close.name,
        x: matches.close.x,
        y: matches.close.y,
      });
    }
    if (matches.arrow && matches.arrow.y < image.height * 0.3) {
      return matches.arrow;
    }
    if (matches.play && matches.play.y < image.height * 0.22) {
      return matches.play;
    }
    return "none";
  }

  /** 这个关闭坐标已经点过，而且页面没有因此关掉 */
  private closeAlreadyFailed(x: number, y: number): boolean {
    return this.failedClosePoints.some(
      (point) =>
        Math.abs(point.x - x) < this.blacklistRadius && Math.abs(point.y - y) < this.blacklistRadius,
    );
  }

  /**
   * 这一帧画面上部有没有可见的关闭叉（形状层判据，与点叉路径同一门槛）。
   *
   * 用途：叉已经亮着 = 广告可关。此时任何「去点 Play / 点屏幕中央
   * 唤醒 Play」的动作都是舍近求远——唤醒动作在带蒙层、整页可点的
   * 海报广告里一点就跳出应用（2026-12-24 15:19 星星第 5 支两次跳出
   * + 烧光预算后 0.93 分的叉被预算闸拒绝，用户截图取证）。
   * 只认「贴边 + 顶部及格线 0.7 + 没被点失败拉黑」的叉，
   * 与形状层的 closeCandidates 口径一致，不另起炉灶。
   */
  private topCloseVisible(image: RgbaImage): boolean {
    return this.glyphsOf(image).some(
      (g) =>
        g.kind === "close" &&
        g.y < image.height * 0.28 &&
        g.score >= 0.7 &&
        closeHitNearEdge(g.x, g.y, image.width, image.height) &&
        !this.closeAlreadyFailed(g.x, g.y),
    );
  }

  /**
   * 这一帧上部还挂着**可点的关闭叉 / 换段箭头**吗（主循环双保险闸专用）。
   *
   * 走本实例的 glyphsOf 帧缓存，不重复跑二值化。**不过拉黑名单**：
   * 入口还亮着 = 广告页还压屏，哪怕点空过也要拦着「判闭」——
   * 塔1 的教训就是手机停在挂着 » 的海报页却被谎报 closed，上层
   * 空等结算直接中断。点空位置的去重由 advanceClose 内部各层
   * 自己的黑名单负责；入口被彻底证伪后画面静止无入口，闸自然放行。
   */
  private closeOrArrowVisible(image: RgbaImage): boolean {
    return this.glyphsOf(image).some(
      (g) =>
        (g.kind === "close" &&
          g.y < image.height * 0.5 &&
          g.score >= 0.7 &&
          closeHitNearEdge(g.x, g.y, image.width, image.height)) ||
        (g.kind === "arrow" && g.y < image.height * 0.3 && g.score >= 0.5),
    );
  }

  /**
   * findAdGlyphs 的按帧缓存。
   *
   * topCloseVisible（早检/唤醒闸）和形状层对同一帧各要一次结果，
   * 不缓存的话每轮跑两遍角窗二值化。grabImage 每帧都是新对象，
   * 按引用判等不会串帧。
   */
  private glyphCache: { image: RgbaImage; hits: GlyphHit[] } | null = null;

  private glyphsOf(image: RgbaImage): GlyphHit[] {
    if (this.glyphCache?.image === image) {
      return this.glyphCache.hits;
    }
    const hits = findAdGlyphs(image);
    this.glyphCache = { image, hits };
    return hits;
  }

  /**
   * 在当前截图里找 Google Play。
   * 先认蓝色 INSTALL 条，再认「暗底+白三角+白字」胶囊（TikTok 系），
   * 再认四色三角。都要在屏幕上方。
   *
   * ══ 真机实测（2026-12-21 转盘第 6 次）══
   * 三个候选必须逐个过「假点黑名单」：蓝条在海报蓝色块上误命中后
   * 直接 return，把真胶囊挡在了外面，程序对着假点连点 4 次。
   * 同一个点当 Play 入口点过 2 次广告还没动静，就跳过它看下一个候选。
   */
  private locatePlay(image: RgbaImage): { x: number; y: number } | null {
    /**
     * ══ 漂移保险丝（2026-12-24 真机，用户截图取证）══
     * Míntegral 广告里像素识别器把游戏 UI 认成 Play 徽标，
     * 同一支广告先后报出 (454,216)/(242,450)/(186,410)/(203,261)
     * 四个互不相干的位置——每个新位置都绕开 90px 黑名单，
     * 一路点到跳进应用市场。真徽标位置是固定的：同一支广告里
     * 报出 ≥3 个相距 >90px 的「簇」，说明识别器在发疯，
     * 本支广告停用像素路径（视觉兜底 locatePlayWithVision 不受影响）。
     */
    if (this.playPointClusters >= 3) {
      return null;
    }
    /**
     * ══ 候选顺序（2026-12-28 真机，用户截图取证）══
     * ShopBack 海报的蓝色背景被白色标题字截出一条「又宽又扁的蓝条」，
     * findInstallPill 在 9.4% 高度假命中——11% 搜索域已经拦不住它。
     * 旧顺序里蓝条排第一，程序先点假条跳出应用市场，真胶囊排第二
     * 永远轮不上（用户看到的"唤起了却不点"）。
     * 胶囊判据（暗底+播放三角+文字行的整行结构）远比蓝条严格、
     * 假阳率低，提到首位：只要认到胶囊就先点胶囊，蓝条只在
     * 没有胶囊的帧里兜底（试玩广告的 INSTALL 条场景不受影响）。
     */
    const candidates: Array<{ x: number; y: number } | null> = [
      findPlayCapsule(image),
      findInstallPill(image),
      findPlayTopBadge(image),
    ];
    const badge = findPlayBadge(image);
    candidates.push(
      badge && badge.x < image.width * 0.28 && badge.y < image.height * 0.2 ? badge : null,
    );
    for (const candidate of candidates) {
      if (candidate && !this.playTapDoomed(candidate.x, candidate.y)) {
        this.notePlayPoint(candidate.x, candidate.y);
        return candidate;
      }
    }
    return null;
  }

  /** 本支广告里像素识别器报过的 Play 位置簇（blacklistRadius 内算同一簇） */
  private playPointSeen: Array<{ x: number; y: number }> = [];
  private playPointClusters = 0;

  /** 记一次识别到的 Play 位置；出现新簇就累加，≥3 簇触发漂移保险丝 */
  private notePlayPoint(x: number, y: number): void {
    const known = this.playPointSeen.find(
      (p) => Math.abs(p.x - x) < this.blacklistRadius && Math.abs(p.y - y) < this.blacklistRadius,
    );
    if (known) {
      return;
    }
    this.playPointSeen.push({ x, y });
    this.playPointClusters += 1;
    if (this.playPointClusters === 3) {
      this.deps.logger.warn("ad", "Play 位置连续报了 3 个互不相干的点，像素识别器不可信，本支广告停用像素路径", {
        points: this.playPointSeen.map((p) => `${p.x},${p.y}`).join(" "),
      });
    }
  }

  /**
   * 样式无关兜底：让视觉模型直接读「Google Play」字样定位按钮。
   *
   * 像素识别器按样式写（暗底/白底/蓝条），广告平台换皮肤就会漏认
   * （用户 2026-12-23 指出）。模型认文字不认样式，作为最后一层。
   * 一次调用 1~5 秒，所以只在像素路径连续落空后才问，每支广告限 3 次；
   * 返回坐标按缩放图给出，这里换算回整屏；假点黑名单照常生效。
   */
  private async locatePlayWithVision(image: RgbaImage): Promise<{ x: number; y: number } | null> {
    if (!this.deps.aiPlayLocate || this.playVisionTries >= 3 || this.outOfBudget()) {
      return null;
    }
    /**
     * ══ 真机实测（2026-12-23 轮盘，用户截图取证）══
     * 之前把整屏缩到 ≤900 宽再送模型：徽标只占屏宽 ~12%，缩小后
     * 「Google Play」字样高约 5px，模型两次都答 found:false——
     * 人眼看得见、模型看不清，兜底形同虚设。
     * 改为裁屏幕顶部 20% 带、**原分辨率**送图：徽标固定贴屏幕顶端，
     * 裁剪后像素总数反而比缩小整屏更少，文字却清晰可读。
     * 裁剪原点 (0,0)，模型返回的 y 坐标天然是整屏坐标。
     */
    const bandH = Math.min(image.height, Math.max(160, Math.round(image.height * 0.2)));
    const band = cropImage(image, 0, 0, image.width, bandH);
    this.playVisionTries += 1;
    const hit = await this.deps.aiPlayLocate(encodePngRgba(band), {
      width: band.width,
      height: band.height,
    });
    this.deps.logger.info("ad", "视觉找 Google Play", {
      try: this.playVisionTries,
      found: Boolean(hit),
      x: hit?.x ?? 0,
      y: hit?.y ?? 0,
      reason: hit?.reason ?? "",
    });
    if (!hit) {
      return null;
    }
    /* 带从 (0,0) 裁出且未缩放：hit 坐标即整屏坐标，只需夹回带内防模型越界 */
    const x = Math.min(image.width - 1, Math.max(0, Math.round(hit.x)));
    const y = Math.min(bandH - 1, Math.max(0, Math.round(hit.y)));
    if (this.playTapDoomed(x, y)) {
      return null;
    }
    return { x, y };
  }

  /**
   * 这个点被当成 Play 入口点过 ≥3 次还没效果 → 是假目标。
   *
   * 阈值从 2 提到 3（2026-12-23 真机）：(343,214) 是像素层两次
   * 独立找到的真徽标，点 2 次没立刻见效就被拉黑，导致「点页面
   * 唤醒 → 按记下的位置直接点」这条最快路径只享受了一次就作废，
   * 之后只能退回每轮重新截图找位置——徽标只亮 2~3 秒根本抓不住。
   * 3 次仍未见效才算假点（配合每点一次后 8 秒找叉窗口，
   * 真 Play 点中后叉出现，轮次自然离开唤醒路径，不会再累加）。
   */
  private playTapDoomed(x: number, y: number): boolean {
    return this.playTapCounts.some(
      (p) =>
        p.count >= 3 &&
        Math.abs(p.x - x) < this.blacklistRadius &&
        Math.abs(p.y - y) < this.blacklistRadius,
    );
  }

  /** 记一次「把这个点当 Play 入口点了」 */
  private recordPlayTap(x: number, y: number): void {
    this.playTapsTotal += 1;
    // 真找到 Play 并点了 → 唤醒路恢复优先（清掉「连续找不到」计数）
    this.playSearchFails = 0;
    const hit = this.playTapCounts.find(
      (p) => Math.abs(p.x - x) < this.blacklistRadius && Math.abs(p.y - y) < this.blacklistRadius,
    );
    if (hit) {
      hit.count += 1;
    } else {
      this.playTapCounts.push({ x, y, count: 1 });
    }
    this.lastPlayTap = { x, y, at: Date.now() };
  }

  /**
   * 最近一次「当 Play 点了」的坐标与时刻。
   * ══ 真机实测（2026-12-24 14:16 轮盘第 6 支，用户截图取证）══
   * PDF Reader 广告里像素识别器把海报蓝块认成 Play（(497,283)、
   * (462,84)），flashPlay 走 fastTap 绕过 tapChecked，点完跳进
   * 应用商店只被记 1 次数；假点凑不满 3 次拉黑阈值，早检路每轮
   * 抢在找叉层前面反复点它，同一位置点了 3 次、97 秒预算烧光。
   * 「跳出应用」本身就是这个点是假的最强证据——returnIfLeftApp
   * 据此立刻拉黑，不再等凑次数。
   */
  private lastPlayTap: { x: number; y: number; at: number } | null = null;

  /** 把一个点直接判为假 Play 入口（拉黑，本支广告不再点它） */
  private doomPlayTap(x: number, y: number): void {
    const hit = this.playTapCounts.find(
      (p) => Math.abs(p.x - x) < this.blacklistRadius && Math.abs(p.y - y) < this.blacklistRadius,
    );
    if (hit) {
      hit.count = Math.max(hit.count, 3);
    } else {
      this.playTapCounts.push({ x, y, count: 3 });
    }
  }

  /**
   * 点 Google Play 的三种情形（按用户 2026-12-21 的补充规则）：
   *
   * 这颗按钮点一下页面后只亮 3~5 秒。等截图、判位置的每一毫秒都在
   * 吃它的显示窗口，所以绝不能按常规节奏「先停顿再动作」。
   *
   * 1. **本帧刚看到**（known 有值）：按钮此刻就在屏幕上，立刻点它。
   *    之前先点页面再等 450ms 的做法会让它亮完消失、点空。
   * 2. **记住了位置但这帧没看到**：先点一次页面把它重新叫出来，
   *    只等 350ms（够它画出来），马上点记下的位置。
   * 3. **从没见到过**：点页面 → 立即截图找位置 → 找到就马上点；
   *    没找到就记下这一帧没有，下一轮走情形 2。
   */
  private async flashPlay(
    image: RgbaImage,
    known: { x: number; y: number } | null,
  ): Promise<"closed" | "acted" | "wait" | "skipped" | "aborted"> {
    /**
     * 预算耗尽就不再点页面找 Google Play。
     *
     * 这条路走的是 fastTap，**绕过了 tapChecked 的预算闸**。
     * 真机实测（2026-12-18）：45 秒长倒计时结束后，这里连做两轮
     * 「点页面 → 等 → 截图 → 找 Play」，把判定从 75 秒拖到 89.7 秒。
     */
    if (this.outOfBudget()) {
      this.deps.logger.info("ad", "预算已尽，不再唤醒 Google Play", {
        elapsedMs: this.adElapsedMs(Date.now()),
      });
      return "skipped";
    }
    /** 整支广告累计 5 次 Play 点击无效果 → 像素唤醒路整体熄火 */
    if (this.playTapsTotal >= 5) {
      this.deps.logger.info("ad", "Play 唤醒累计 5 次无效果，放弃像素唤醒", {
        total: this.playTapsTotal,
      });
      return "skipped";
    }
    const screen = this.screen ?? { width: image.width, height: image.height };
    const pageX = Math.round(screen.width * 0.5);
    const pageY = Math.round(screen.height * 0.42);

    /* 情形 1：按钮就在这一帧上，别点页面惊动它，直接点 */
    if (known) {
      this.learnedPlayPoint = known;
      this.deps.logger.info("ad", "本帧看到 Google Play，立刻点", known);
      if (!(await this.fastTap(known.x, known.y, "点左上角 Google Play"))) {
        return "aborted";
      }
      this.recordPlayTap(known.x, known.y);
      this.revealCycles += 1;
      this.playTappedAt = Date.now();
      this.stats.usedGooglePlay = true;
      if (!(await this.deps.humanPause(900))) {
        return "aborted";
      }
      return "acted";
    }

    /* 情形 2：记住过位置但这一帧没看到 → 点页面让它重新出现再点 */
    if (this.learnedPlayPoint && !this.playTapDoomed(this.learnedPlayPoint.x, this.learnedPlayPoint.y)) {
      const point = this.learnedPlayPoint;
      this.deps.logger.info("ad", "按记下的位置：点页面让它出现，确认位置再点 Google Play", point);
      if (!(await this.fastTap(pageX, pageY, "点页面露出 Google Play"))) {
        return "aborted";
      }
      // 只给它画出来的时间，等久了它就消失了
      if (!(await this.deps.humanPause(350))) {
        return "aborted";
      }
      /**
       * ══ 真机实测（2026-12-23 16:24 ShopBack，用户截图取证）══
       * 旧代码这里直接盲点记过的旧位——可旧位是像素识别器在海报
       * 图形上的假命中 (388,374)，真徽标（白底黑字黑三角，四种
       * 样式识别器全不匹配）亮起来时程序正忙着盲点假位，用户
       * 「看到它出现两遍却没被点」。
       * 改为：点页面后先截一帧确认——像素找到就用新位置，像素
       * 落空问一次视觉（样式无关），都没看到才退回盲点旧位。
       * 截图往返 ~1.5s 仍在徽标 2~3s 显示窗口内；视觉读的也是
       * 这一帧，徽标哪怕回复时已灭，坐标照样能用。
       */
      let target = point;
      const shot = await this.grabImage();
      if (shot) {
        const found =
          this.locatePlay(shot) ?? (await this.locatePlayWithVision(shot));
        if (found) {
          target = found;
          this.learnedPlayPoint = found;
        }
      }
      if (!(await this.fastTap(target.x, target.y, "点左上角 Google Play"))) {
        return "aborted";
      }
      this.recordPlayTap(target.x, target.y);
      this.revealCycles += 1;
      this.playTappedAt = Date.now();
      this.stats.usedGooglePlay = true;
      if (!(await this.deps.humanPause(900))) {
        return "aborted";
      }
      return "acted";
    }

    /* 情形 3：从没见过 → 点页面，立即截图找位置 */
    this.deps.logger.info("ad", "先点页面，马上截图找 Google Play");
    if (!(await this.fastTap(pageX, pageY, "点页面露出 Google Play"))) {
      return "aborted";
    }
    if (!(await this.deps.humanPause(300))) {
      return "aborted";
    }
    let shot = await this.grabImage();
    let found = shot ? this.locatePlay(shot) : null;
    /**
     * 第一帧像素落空就立刻问视觉模型，不等第二帧。
     * 徽标只亮 2~3 秒，第一帧（点页面后 ~1.5s）是它在屏概率最高的
     * 时刻；第二帧（~4s）时它往往已经灭了（2026-12-23 实测：
     * 视觉两次都吃的是第二帧，全答没找到）。
     */
    if (!found && shot) {
      found = await this.locatePlayWithVision(shot);
    }
    /**
     * 徽标只亮 2~3 秒（真机实测 2026-12-22，Rapidata 视频广告）。
     * 第一帧 adb 截图往返可能 1~2 秒，正好错过。没抓到时
     * 不等下一轮（那要 6~10 秒），立即再抓一帧——
     * 点完页面后 0.5~1.5 秒正是徽标显示窗口，第二帧命中率最高。
     */
    if (!found && !this.outOfBudget()) {
      shot = (await this.grabImage()) ?? shot;
      found = shot ? this.locatePlay(shot) : null;
    }
    /**
     * 像素识别器全是按样式写的（暗底/白底/蓝条），平台换皮肤就集体失灵。
     * 连续落空时把当前帧交给视觉模型读「Google Play」文字定位
     * （样式无关，每支广告限 3 次）。
     */
    if (!found && shot) {
      found = await this.locatePlayWithVision(shot);
    }
      if (!found) {
        /**
         * ══ 真机实测（2026-12-23 15:04 ShopBack）══
         * 旧代码这里也给 revealCycles +1：4 轮「截图找空」把 5 次配额
         * 全烧光，第 5 轮好不容易看到徽标点了一次之后，唤醒闸和
         * 早检闸（都要求 revealCycles < 5）同时关死——徽标一直亮在
         * 屏幕上（用户调试截图取证）却再也没被点第二下，干到超时。
         * 配额只该记「真点了几下 Play」；搜索失败不占额度，
         * 反复点同一个假位置由 playTapDoomed（3 次拉黑）兜底。
         *
         * ══ 真机实测（2026-12-28 荣耀Magic9 轮盘第 1 支）══
         * 但「完全不记账」又走向另一个极端：sawCountdown 让唤醒闸
         * 永久放行 + 搜索失败不占配额 = flashPlay 每轮霸占决策，
         * 模型层（唯一认得 ▶| 换段箭头的一层）一轮都没被执行。
         * 加一条有界失败计数：连续 3 帧找不到 Play 就让出唤醒路，
         * 放行进 askVision；真找到 Play 时清零，唤醒优先不变。
         */
        this.playSearchFails += 1;
        this.deps.logger.info("ad", "这一帧没有看到 Google Play", {
          cycle: this.revealCycles,
          searchFails: this.playSearchFails,
        });
        return "wait";
      }
    /* 截图花了一秒多，按钮可能已经快消失，位置先记下，见不到就直接点 */
    this.learnedPlayPoint = found;
    this.deps.logger.info("ad", "刚找到 Google Play，直接点", found);
    if (!(await this.fastTap(found.x, found.y, "点左上角 Google Play"))) {
      return "aborted";
    }
    this.recordPlayTap(found.x, found.y);
    this.revealCycles += 1;
    this.playTappedAt = Date.now();
    this.stats.usedGooglePlay = true;
    if (!(await this.deps.humanPause(900))) {
      return "aborted";
    }
    return "acted";
  }

  private readAnyCornerDigits(image: RgbaImage): string | null {
    const boxes = [
      { x: 0, y: image.height * 0.04, w: image.width * 0.4, h: image.height * 0.18 },
      { x: image.width * 0.6, y: image.height * 0.04, w: image.width * 0.4, h: image.height * 0.18 },
      { x: 0, y: image.height * 0.74, w: image.width * 0.4, h: image.height * 0.16 },
      { x: image.width * 0.6, y: image.height * 0.74, w: image.width * 0.4, h: image.height * 0.16 },
    ];
    for (const box of boxes) {
      const text = readCountdownDigits(cropImage(image, box.x, box.y, box.w, box.h));
      if (text) {
        return text;
      }
    }
    return null;
  }

  /** 第三层：只把顶部和底部交给模型，连续两次找不到就停 */
  private async askVision(
    image: RgbaImage,
    elapsedMs: number,
  ): Promise<"closed" | "acted" | "wait" | "aborted" | "countdown" | "none"> {
    if (!this.deps.aiLook || this.visionMisses >= 2) {
      return "none";
    }

    let current = image;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const hit = await this.lookOnce(current);
      this.deps.logger.info("ad", "第3层 模型", {
        attempt,
        found: Boolean(hit),
        kind: hit?.kind ?? "",
        x: hit?.x ?? 0,
        y: hit?.y ?? 0,
        reason: hit?.reason ?? "",
      });
      if (!hit) {
        this.visionMisses += 1;
        if (attempt === 1 && this.visionMisses < 2) {
          if (!(await this.deps.humanPause(800))) {
            return "aborted";
          }
          current = (await this.grabImage()) ?? current;
              continue;
            }
        this.deps.logger.warn("ad", "模型连续两次没有找到关闭入口");
        return "none";
      }
      if (hit.kind === "countdown" && elapsedMs < 70_000) {
        this.sawCountdown = true;
        this.countdownClear = 0;
        return "countdown";
      }
      /**
       * 模型认出「下一段快进箭头」（多段广告右上角 » / ▶|）。
       *
       * ══ 真机实测（2026-12-25 塔用户，Meta Binance 广告）══
       * 右上角 » 被形状层误判成 0.68 分叉卡在及格线下，模板层
       * 没命中，旧 prompt 只问关闭入口——三层全瞎判「未知广告」
       * 重启。模型报 arrow 时走箭头逻辑：点它进下一段、预算顺延，
       * **绝不能在这里判广告结束**。
       */
      if (hit.kind === "arrow") {
        if (this.arrowAlreadyFailed(hit.x, hit.y) || this.arrowTaps >= 4) {
          this.deps.logger.info("ad", "模型报的箭头位置已拉黑或箭头次数用尽", {
            x: hit.x,
            y: hit.y,
          });
          return "none";
        }
        this.arrowTaps += 1;
        this.arrowTappedAt = Date.now();
        this.deps.logger.info("ad", "模型指出下一段快进箭头，点它进入下一段", {
          x: hit.x,
          y: hit.y,
          taps: this.arrowTaps,
        });
        this.deps.onStatus?.("多段广告，点箭头进入下一段");
        const tapped = await this.tapChecked(hit.x, hit.y, false, "模型指出箭头", "arrow");
        if (tapped === "acted") {
          this.extendBudgetForSegment("模型指出箭头");
        }
        if (tapped === "same") {
          // 点了没换段 = 假箭头，与形状层同一口径记入黑名单（3 次拉黑）
          const near = this.failedArrowPoints.find(
            (p) => Math.abs(p.x - hit.x) < this.blacklistRadius && Math.abs(p.y - hit.y) < this.blacklistRadius,
          );
          if (near) {
            near.misses += 1;
          } else {
            this.failedArrowPoints.push({ x: hit.x, y: hit.y, misses: 1 });
          }
        }
        return tapped === "same" ? "wait" : tapped === "closed" ? "acted" : tapped;
      }
      /** 奖励锁定期内，模型报的顶部叉先不点（点下去只会再弹挽留弹窗） */
      if (hit.kind === "close" && Date.now() < this.retentionHoldUntil && hit.y < image.height * 0.28) {
        this.deps.logger.info("ad", "奖励锁定期内，暂不点模型报的顶部叉", { x: hit.x, y: hit.y });
        return "wait";
      }
      /**
       * 模型报的叉位置已被拉黑 → 不再点（与形状层 2436 行同一口径）。
       *
       * ══ 真机实测（2026-12-29 全流程，星星广告两支）══
       * 模型两次把 endcard 装饰图案报成 close @(928,249)/(918,220)，
       * 一点就跳 honor.browser。写入侧（tapChecked 跳出应用即 push
       * failedClosePoints）本来就有，缺的是读取侧——askVision 与
       * 形状层是两条独立路径，没共用黑名单。同一支广告里模型
       * attempt1→2 反复指同一假点时，第二次起在这里拦下。
       * 注意：黑名单命中 ≠ 模型不可靠，不消耗 visionMisses 预算。
       */
      if (hit.kind === "close" && this.closeAlreadyFailed(hit.x, hit.y)) {
        this.deps.logger.info("ad", "模型报的叉位置已拉黑，不再点", { x: hit.x, y: hit.y });
        return "none";
      }
      const tapped = await this.tapChecked(hit.x, hit.y, hit.kind === "play", "模型指出的按钮", hit.kind);
      return tapped === "same" ? "wait" : tapped;
    }
    return "none";
  }

  private async lookOnce(image: RgbaImage): Promise<{
    kind: "close" | "play" | "countdown" | "arrow";
    x: number;
    y: number;
    reason: string;
  } | null> {
    if (!this.deps.aiLook) {
      return null;
    }
    const topY = Math.round(image.height * 0.02);
    const topH = Math.round(image.height * 0.24);
    const bottomY = Math.round(image.height * 0.72);
    const bottomH = Math.round(image.height * 0.2);
    const top = cropImage(image, 0, topY, image.width, topH);
    const bottom = cropImage(image, 0, bottomY, image.width, bottomH);
    /**
     * ══ 真机实测（2026-12-23 ShopBack 广告，用户截图取证）══
     * 之前把带图缩到 520 宽再送模型，回来还按缩放因子放大坐标。
     * 模型经常无视送图的实际尺寸、按整屏原图分辨率回坐标——
     * 日志里模型明明找到了目标（约 917,339），被 ×3 换算成
     * x=2745（屏宽才 1236），触发「点到画面中间」闸整个丢弃，
     * 第 3 层两次都白问，最后判超时重启。
     * 改为**原分辨率送图**：小叉不再被缩糊，坐标无需换算；
     * 越界只夹回带内并记日志，不再放大。
     */
    const hit = await this.deps.aiLook(encodePngRgba(top), encodePngRgba(bottom));
    if (!hit) {
      return null;
    }
    const crop = hit.region === "bottom" ? bottom : top;
    const originY = hit.region === "bottom" ? bottomY : topY;
    const x = Math.min(crop.width - 1, Math.max(0, Math.round(hit.x)));
    const localY = Math.min(crop.height - 1, Math.max(0, Math.round(hit.y)));
    if (x !== Math.round(hit.x) || localY !== Math.round(hit.y)) {
      this.deps.logger.info("ad", "模型坐标越界，已夹回带内", {
        raw: `${hit.x},${hit.y}`,
        fixed: `${x},${localY}`,
        band: `${crop.width}x${crop.height}`,
      });
    }
    const y = originY + localY;
    if (y > image.height * 0.32 && y < image.height * 0.68) {
      this.deps.logger.warn("ad", "模型点到了画面中间，忽略", { x, y });
      return null;
    }
    return { kind: hit.kind, x, y, reason: hit.reason };
  }

  /**
   * 所有已知样式都没匹配上时的收尾。
   *
   * ══ 用户规则 2（不可放宽）══
   * 「遇到不在清单里、且找不到任何可点击跳过 / 关闭按钮的广告：
   *   **不要盲目乱点**，判定为广告卡死，执行重启 App，重新走任务流程。」
   *
   * 因此这里**删掉了旧版的「四角保底点击」**。
   * 旧版会在四个角各盲点一次，真机上把广告链接点开、跳进浏览器，
   * 反而让状态更不可控，也违反用户「不要盲目乱点」的明确要求。
   *
   * 现在的做法：
   *   - 加载宽限期内（前 6 秒）只等待，广告可能还没画出来；
   *   - 小游戏 / 互动广告先给交互机会（规则 9：完成互动才出叉）；
   *   - 其余情况直接判卡死，交由主循环重启并标注统一文案。
   */
  private async finishWithoutClose(
    nodes: UiNode[],
    image: RgbaImage,
    elapsedMs: number,
  ): Promise<"closed" | "acted" | "wait" | "skipped" | "aborted"> {
    if (this.outOfBudget()) {
      return "skipped";
    }
    if (elapsedMs < TIMING.warmupMs) {
      this.deps.logger.info("ad", "广告还在加载宽限期，先等待", { elapsedMs });
      return "wait";
    }

    const game = this.detectedKind === "game" || looksLikeMiniGame(nodes);
    if (game) {
      /**
       * 小游戏 / 互动广告：规则文档要求先完成互动才会出叉。
       * 这里做小批量交互后立即交还主循环，X 一出现就能马上关掉。
       */
      if (this.gameInteractionsDone < TIMING.gameMaxInteractions) {
        const acted = await this.handleGameAd(nodes, elapsedMs);
        if (acted) {
          return "acted";
        }
      }
      this.quietRounds += 1;
      this.deps.logger.info("ad", "小游戏还没有关闭入口", { quietRounds: this.quietRounds });
      if (this.quietRounds >= 3) {
        this.deps.logger.warn("ad", "小游戏多轮没有关闭入口，按未知广告处理");
        return "skipped";
      }
      return "wait";
    }

    /**
     * 下载类广告：点一次下载按钮切到 endcard，露出 Google Play。
     * 这是规则文档里的已知样式，不算盲点。
     */
    if (this.detectedKind === "download" && !this.downloadTapped) {
      if (await this.handleDownloadAd(nodes)) {
        return "acted";
      }
    }

    /**
     * 视觉答题兜底（Rapidata 这类图片选项题）。
     *
     * 这种页面是 WebView：题干和选项经常完全不在控件树里，
     * detectedKind 判不成 quiz，关闭路径（控件树/模板/模型找叉）也全空。
     * 在判卡死重启之前，让模型整屏读题选答案——
     * 答对一题就能推进到下一题或结束页，比盲重启省一整轮流程。
     * 内部有 3 次上限与预算检查，重复调用安全。
     */
    if (await this.answerVisualQuiz()) {
      return "acted";
    }

    /**
     * ══ 真机实测（2026-12-24 轮盘第 1 支 klook，用户截图取证）══
     * 视频才播 23.6 秒，两层采样都没命中就判「未知广告」重启了。
     * 视频广告的叉 / Play 徽标要播完才出现，23 秒时"找不到"是常态，
     * 不是异常。60 秒前一律继续轮询等待；60 秒后仍一无所获，
     * 才按「未知广告」提前放弃（预算耗尽则按超时处理）。
     *
     * 见过倒计时的广告永远走等待：那是明确在播的正常广告，
     * 等满预算按「广告超时卡住」判，不是「未知广告」——
     * ad-budget 既有契约「倒计时永不走完 → 预算边界判超时」必须保住。
     */
    if (elapsedMs < TIMING.unknownAdGiveUpMs || this.sawCountdown) {
      this.deps.logger.info("ad", "还没找到关闭入口，但广告可能没播完，继续等", {
        elapsedMs,
        giveUpAtMs: TIMING.unknownAdGiveUpMs,
        sawCountdown: this.sawCountdown,
      });
      return "wait";
    }

    this.deps.logger.warn("ad", "已知样式都没匹配上，也没有任何关闭控件", {
      elapsedMs,
      visionMisses: this.visionMisses,
      kind: this.detectedKind,
      nodeCount: nodes.length,
      imageSize: `${image.width}x${image.height}`,
    });
    return "skipped";
  }

  /**
   * 点下去之后看页面变了没有。
   * 游戏画面自己会动，所以还要看刚才那颗按钮还在不在。
   * 点进应用商店就返回，不能把商店当成广告已经关了。
   */
  private async tapChecked(
    x: number,
    y: number,
    fast: boolean,
    label: string,
    kind?: ButtonKind,
  ): Promise<"closed" | "acted" | "wait" | "aborted" | "same"> {
    if (this.deps.isStopped()) {
      return "aborted";
    }
    /**
     * 预算耗尽就不再点击。
     *
     * 一次点击要走「截图 → 点 → 等跳转 → 再截图 → 再 dump」，实测十几秒。
     * 真机那次正是这一步把 71.7 秒拖到 91.8 秒。到点必须立刻停手。
     */
    if (this.outOfBudget()) {
      this.deps.logger.warn("ad", "广告预算已用尽，停止点击", { label });
      // 返回 wait 而不是 aborted：aborted 会被上层当成用户中止而终止整个任务。
      // wait 让主循环回到条件判断，自然走「超时 → 重启 → 重走流程」。
      return "wait";
    }
    const before = await this.grabImage();
    // 关闭叉很小，前面若再空等十几秒，坐标就过期，一点就点进广告链接。
    const precise = fast || kind === "close" || label.includes("关闭") || label.includes("角落");
    const tapped = precise
      ? await this.fastTap(x, y, label)
      : await this.deps.humanTap(x, y, "dismiss-popup");
    if (!tapped) {
      return "aborted";
    }
    this.stats.attempts += 1;
    if (kind === "play") {
      this.stats.usedGooglePlay = true;
    }
    if (fast && !(await this.deps.humanPause(800))) {
      return "aborted";
    }
    // 关闭点击不等长停顿，但要留出跳转浏览器的时间，才能认出已经离开应用。
    if (precise && !fast && !(await this.deps.humanPause(700))) {
      return "aborted";
    }

    const away = await this.returnIfLeftApp();
    if (away === "aborted") {
      return "aborted";
    }
    if (away === "stuck") {
      this.leftAppStuckPending = true;
      return "wait";
    }
    if (away === "returned") {
      // 这一下已经把页面点出应用，同一个坐标不要再点第二次
      if (kind === "close" || label.includes("关闭") || label.includes("角落")) {
        this.failedClosePoints.push({ x, y });
      }
      /**
       * kind=play 点出去 = 这个 Play 位是假的，立刻拉黑（同
       * returnIfLeftApp 里的逻辑；这里覆盖模型层报 play 坐标的路径）。
       */
      if (kind === "play") {
        this.deps.logger.warn("ad", "点 Play 后跳出了应用，拉黑这个 Play 假点", {
          point: `${x},${y}`,
        });
        this.doomPlayTap(x, y);
        if (
          this.learnedPlayPoint &&
          Math.abs(this.learnedPlayPoint.x - x) < this.blacklistRadius &&
          Math.abs(this.learnedPlayPoint.y - y) < this.blacklistRadius
        ) {
          this.learnedPlayPoint = null;
        }
      }
      return "wait";
    }

    const after = await this.grabImage();
    const distance = before && after ? Math.round(frameDistance(before, after)) : -1;
    let still = false;
    if (after && kind) {
      const again = matchButtonTemplates(after, this.templates())[kind];
      // 叉还在画面角落里，就说明没关掉，不管刚才点的位置偏没偏
      if (again) {
        still = true;
      }
    }
    const changed = distance < 0 ? !still : distance >= 8 && !still;
    this.deps.logger.info("ad", "点击后页面校验", { label, x, y, distance, still, changed });
    if (!changed) {
      if (kind === "close" || label.includes("模板关闭")) {
        this.failedClosePoints.push({ x, y });
      }
      return "same";
    }
    if (kind === "play") {
      return "acted";
    }

    let xml = "";
    try {
      xml = await this.deps.dumpUiXml(AD_DUMP_TIMEOUT_MS);
    } catch {
      xml = "";
    }
    const afterNodes = xml ? parseUiNodes(xml) : [];
    if (!xml || adStillOpen(afterNodes) || pageLooksLikeWebAd(afterNodes)) {
      if (kind === "close" || label.includes("关闭")) {
        this.noteCloseAct(x, y);
      }
      return "acted";
    }
    const leftLater = await this.returnIfLeftApp();
    if (leftLater === "aborted") {
      return "aborted";
    }
    if (leftLater === "stuck") {
      this.leftAppStuckPending = true;
      return "wait";
    }
    if (leftLater === "returned") {
      if (kind === "close" || label.includes("关闭") || label.includes("角落")) {
        this.failedClosePoints.push({ x, y });
      }
      // kind=play 在上面已提前 return，这里到不了 Play 路径
      return "wait";
    }
    /**
     * ══ 真机实测的误判（2026-12-23 15:25 星星广告第 3 轮，用户截图取证）══
     * 形状层把 ShopBack 海报底部的花纹打成 0.78 分关闭叉 (999,2432)。
     * 点下去广告素材换了段、画面变了，UI 树 dump 恰好抓到中间态、
     * 没有广告容器特征 → 按树判定「关闭成功」，可前台还压着
     * AppLovinFullscreenImmersiveActivity，手机明明还在广告里。
     * 主循环的 adShowingFrom 以 Activity 为主判据，这道终判却只看树。
     * 宣布关闭前必须再查一遍前台：命中广告 Activity 就继续处理。
     */
    const endDesc = await this.deps.driver
      .getForegroundWindowDescription(this.deps.serial)
      .catch(() => "");
    if (AD_ACTIVITY_PATTERN.test(endDesc)) {
      this.deps.logger.info("ad", "UI 树看着关了，但前台仍是广告 Activity，没有关闭", {
        window: endDesc.slice(-60),
      });
      if (kind === "close" || label.includes("关闭")) {
        this.noteCloseAct(x, y);
      }
      return "acted";
    }
    return "closed";
  }

  /* ---------------------------------------------------------------------- */
  /*                          策略 1：关闭按钮                                */
  /* ---------------------------------------------------------------------- */

  /**
   * 按 resource-id 查找关闭按钮。
   *
   * 具体匹配规则见模块级 {@link findCloseNode}，
   * 这里只做转发，保持调用处语义清晰。
   */
  private findCloseById(nodes: UiNode[]): UiNode | null {
    return findCloseNode(nodes);
  }

  /* ---------------------------------------------------------------------- */
  /*                        策略 2：答题类广告                                */
  /* ---------------------------------------------------------------------- */

  /**
   * 答题推进。
   *
   * 用户明确要求：「根据问题进行答题，不然他不会往下走」。
   *
   * 实现：读题干 → 抽中文词 → 查内置词库匹配选项 → 点击。
   * 词库未命中时按顺序试第一个选项（答错也能推进进度，只是慢）。
   */
  private async answerQuiz(nodes: UiNode[]): Promise<boolean> {
    const questionNode = nodes.find((n) => n.resourceId.includes("question-text"));
    const options = nodes.filter((n) => /^[A-D]\s/.test(n.text) || /^[A-D][^\s]/.test(n.text));

    if (!questionNode || options.length === 0) {
      // DOM 词库路径接不住（Rapidata 这类图片选项题），改问视觉模型
      return this.answerVisualQuiz();
    }

    const question = questionNode.text.trim();
    // 题干形如：怎么说: "我想要" ? ——抽出引号内的中文
    const chineseMatch = question.match(/["「]([^"」]+)["」]/);
    const chineseWord = chineseMatch?.[1]?.trim() ?? "";

    this.deps.logger.info("ad", "识别到答题广告", {
      question: question.slice(0, 40),
      chineseWord,
      optionCount: options.length,
    });

    const chosen = this.pickAnswer(chineseWord, options);
    if (!chosen) {
      return false;
    }

    // 红线校验（ad 场景：广告答题选项无 resource-id）
    const decision = VoteGuard.checkNode(chosen, "ad");
    if (!decision.allowed) {
      this.deps.logger.warn("ad", "护栏拒绝点击该选项", { reason: decision.reason });
      return false;
    }

    const c = nodeCenter(chosen);
    this.deps.logger.info("ad", "答题选择", { chineseWord, answer: chosen.text });
    const tapped = await this.deps.humanTap(c.x, c.y, "ad-interaction");
    if (!tapped) {
      return false;
    }
    this.stats.quizAnswered += 1;
    await this.deps.humanPause(TIMING.quizNextDelayMs);
    return true;
  }

  /** 按词库挑选答案，未命中则取第一个选项 */
  private pickAnswer(chinese: string, options: UiNode[]): UiNode | null {
    const candidates = chinese ? QUIZ_DICTIONARY[chinese] : undefined;

    if (candidates) {
      for (const english of candidates) {
        const found = options.find((o) => o.text.toLowerCase().includes(english));
        if (found) {
          return found;
        }
      }
    }

    // 词库未命中：按顺序试，答错也能推进广告进度
    return options[0] ?? null;
  }

  /**
   * 视觉答题兜底（Rapidata 这类「哪个徽标不包含自行车？」）。
   *
   * 题干在 WebView 里、选项是图片，控件树经常是空的或只有一整块网页；
   * 唯一可靠的路径是把整屏截图交给视觉模型读题选答案。
   * 一支广告最多问 3 次（一般 2~3 题），失败静默回退常规关闭流程。
   */
  private async answerVisualQuiz(): Promise<boolean> {
    if (!this.deps.aiQuiz || this.quizVisionTries >= 3) {
      return false;
    }
    if (this.outOfBudget()) {
      return false;
    }
    const image = await this.grabImage();
    if (!image) {
      return false;
    }
    const factor = image.width > 900 ? Math.ceil(image.width / 900) : 1;
    const small = factor > 1 ? downscaleImage(image, factor) : image;
    this.quizVisionTries += 1;
    const hit = await this.deps.aiQuiz(encodePngRgba(small), {
      width: small.width,
      height: small.height,
    });
    this.deps.logger.info("ad", "视觉答题", {
      try: this.quizVisionTries,
      found: Boolean(hit),
      x: hit?.x ?? 0,
      y: hit?.y ?? 0,
      reason: hit?.reason ?? "",
    });
    if (!hit) {
      return false;
    }
    // 模型给的是缩放图坐标，换算回整屏（截图与屏幕同尺寸，可直接点）
    const x = Math.round((hit.x / Math.max(1, small.width)) * image.width);
    const y = Math.round((hit.y / Math.max(1, small.height)) * image.height);
    const decision = VoteGuard.checkRawCoords("回答视觉答题广告", [
      "回答视觉答题广告",
    ]);
    if (!decision.allowed) {
      this.deps.logger.warn("ad", "护栏拒绝点击答题选项", { reason: decision.reason });
      return false;
    }
    const tapped = await this.deps.humanTap(x, y, "ad-interaction");
    if (!tapped) {
      return false;
    }
    this.stats.quizAnswered += 1;
    await this.deps.humanPause(TIMING.quizNextDelayMs);
    return true;
  }

  /* ---------------------------------------------------------------------- */
  /*                 结束页：先露出 Google Play，再等关闭按钮                 */
  /* ---------------------------------------------------------------------- */

  /**
   * 广告播完后停在没有关闭按钮的页面。
   *
   * 用户补充的路径：
   * 点一下页面，或者再等几秒，左上角会出现「Google Play」。
   * 点这个按钮，再过几秒，关闭按钮才会出来。
   * 不要去点绿色的「安装」。
   *
   * @returns true 表示这轮做了动作，主循环下一轮再找关闭按钮
   */
  private async tryInstallSheetClose(nodes: UiNode[]): Promise<boolean> {
    /**
     * 盲点上限 4 → 2（2026-12-23 14:51 真机）：这支 ShopBack 连点
     * 4 次全空，每次含等待约 6 秒，白烧 24 秒；广告右上角的叉
     * 其实一直可见可直接点。两次不中就不再猜浮层坐标，
     * 把时间让给截图层找叉。
     */
    if (!isPlayInstallSheet(nodes)) {
      return false;
    }
    if (this.sheetCloseAttempts >= 2) {
      /**
       * ══ 真机实测（2026-12-25 ShopBack，用户日志取证）══
       * 点中 Google Play 后商店安装浮层弹出，右上角盲点 2 次全空
       * （浮层布局每次不同，猜坐标命中率低），此后 sheetCloseAttempts
       * 封顶、这条路永久返回 false，程序只会一轮轮「点页面唤醒 Play」
       * 空转到 91 秒超时。人遇到弹层第一反应是按返回键——补上，
       * 每支广告限 1 次，按完交回主循环重新识别画面。
       */
      if (this.sheetBackPresses >= 1) {
        return false;
      }
      this.sheetBackPresses += 1;
      this.deps.logger.info("ad", "安装浮层盲点两次无效，按返回键关掉浮层");
      try {
        await this.deps.driver.back(this.deps.serial);
      } catch (error) {
        const reason = error instanceof Error ? error.message.slice(0, 60) : "";
        this.deps.logger.warn("ad", "返回键发送失败", { reason });
        return false;
      }
      return this.deps.humanPause(1_200);
    }

    const screen = this.screen ?? estimateScreen(nodes);
    const point = installSheetClosePoint(screen.width, screen.height, this.sheetCloseAttempts);
    const decision = VoteGuard.checkRawCoords("关闭安装浮层", ["关闭安装浮层"]);
    if (!decision.allowed) {
      this.deps.logger.warn("ad", "护栏拒绝点击安装浮层的关闭按钮", { reason: decision.reason });
      return false;
    }

    this.sheetCloseAttempts += 1;
    this.deps.logger.info("ad", "安装浮层的关闭按钮不在节点里，按右上角位置点击", {
      x: point.x,
      y: point.y,
      attempt: this.sheetCloseAttempts,
    });
    // 不等那十几秒走神。叉的位置刚算出来，慢了就会点到旁边的链接。
    const tapped = await this.fastTap(point.x, point.y, "关闭安装浮层");
    if (!tapped) {
      return false;
    }
    if (!(await this.deps.humanPause(800))) {
      return false;
    }
    return true;
  }

  /**
   * 左下角那块深色底亮字的小块还在，说明游戏广告的倒计时没走完。
   *
   * 规则文档里的游戏广告（Township）倒计时在**左下角**，
   * 不在右上角，控件树里也没有它，只能靠像素认。
   * 只在预算前段等；再往后左下角的深色亮点多半是游戏画面在动。
   */
  private countdownInCorner(image: RgbaImage, elapsedMs: number): boolean {
    if (elapsedMs >= this.countdownWaitLimit()) {
      return false;
    }
    if (!bottomLeftCountdown(image)) {
      this.cornerCountdownStill = 0;
      return false;
    }
    /**
     * 先要真能读出数字，才谈得上「倒计时还在」。
     *
     * ══ 真机实测的误判（2026-12-18 / 2026-12-21）══
     * CapCut endcard 左下角的 ⓘ 图标、TikTok endcard 左下角的
     * 「Comment」输入胶囊，都能命中 `bottomLeftCountdown` 的
     * 「暗底 + 少量亮点」粗判据，但那块位置**根本读不出数字**。
     * 于是 endcard 被判成「倒计时还在」，白等到 75 秒预算耗尽。
     *
     * 帧间运动比较做第二道闸（真倒计时的数字每几秒必变）：
     * 视频类 endcard 的画面自己在动，局部帧距非零，光靠运动判不住，
     * 所以数字识别是第一道闸，运动只是补充。
     */
    const corner = cropImage(
      image,
      0,
      Math.floor(image.height * 0.6),
      Math.max(1, Math.floor(image.width * 0.3)),
      Math.floor(image.height * 0.35),
    );
    const digits = readCountdownDigits(corner);
    if (!digits) {
      this.cornerCountdownStill = 0;
      return false;
    }
    /**
     * 数字复读闸：真倒计时的秒数每轮都在变，连续两轮读到完全
     * 相同的"数字"就是固定图案被误读（见 lastCountdownText 注释）。
     */
    if (digits === this.lastCountdownText) {
      this.countdownRepeats += 1;
    } else {
      this.countdownRepeats = 0;
    }
    this.lastCountdownText = digits;
    if (this.countdownRepeats >= 2) {
      this.deps.logger.info("ad", "角落数字连续两轮一模一样，是固定图案不是倒计时", {
        digits,
      });
      this.cornerCountdownStill = 0;
      return false;
    }
    const previous = this.lastCornerCrop;
    this.lastCornerCrop = corner;
    if (previous && frameDistance(previous, corner) < 2) {
      this.cornerCountdownStill += 1;
      if (this.cornerCountdownStill >= 2) {
        this.deps.logger.info("ad", "左下角数字连续静止，不是倒计时", {
          stillFrames: this.cornerCountdownStill,
        });
        return false;
      }
    } else {
      this.cornerCountdownStill = 0;
    }
    return true;
  }

  /** 不等待点击前后的长停顿。这颗按钮只亮几秒，慢一点就点空 */
  private async fastTap(x: number, y: number, purpose: string): Promise<boolean> {
    if (this.deps.isStopped()) {
      return false;
    }
    const decision = VoteGuard.checkRawCoords(purpose, [purpose]);
    if (!decision.allowed) {
      this.deps.logger.warn("ad", "护栏拒绝快速点击", { purpose, reason: decision.reason });
      return false;
    }
    await this.deps.driver.tap(this.deps.serial, x, y, "ad-interaction");
    return true;
  }

  /* ---------------------------------------------------------------------- */
  /*                       策略 3：下载类广告（Google Play）                  */
  /* ---------------------------------------------------------------------- */

  /**
   * 处理下载类广告 —— 用户亲自发现的有效路径。
   *
   * 用户原话：
   * 「有些广告播完会有一个下载 app 的按钮，此时这个页面是没有关闭按钮的，
   *   你需要点击一下下载（或者是点击页面上的其他地方），
   *   然后就会在左上角出现 Google Play 的图标，再点这个，关闭的 x 按钮就会出现。」
   *
   * 因此实现为两步（可能跨轮完成）：
   * 1. 若左上角已有 Google Play 图标 → 直接点它（之后 X 会出现）
   * 2. 否则点一次下载按钮，触发切换到 endcard（露出 Google Play 图标）
   *
   * 注意：点下载只是为了触发界面切换，**不会真的去安装任何东西**——
   * 本程序不做任何点击应用商店安装按钮的动作。
   */
  private async handleDownloadAd(nodes: UiNode[]): Promise<boolean> {
    if (isPlayInstallSheet(nodes)) {
      return false;
    }

    const screen = this.screen ?? estimateScreen(nodes);

    /**
     * 第 1 步：找左上角的 Google Play 图标。
     *
     * 特征：位于左上角（x < 20%，y < 20%）且可点击。
     * 文字可能是「Google Play」也可能完全没有文字（纯图标）。
     */
    const playIcon = nodes.find((n) => {
      const c = nodeCenter(n);
      const inTopLeft = c.x < screen.width * 0.2 && c.y < screen.height * 0.2;
      if (!inTopLeft || !n.clickable) {
        return false;
      }
      const mentionsPlay = /google\s*play|play\s*store/i.test(`${n.text} ${n.desc}`);
      // 无文字的小热区也接受（很多广告的 Play 图标没有无障碍描述）
      const isSmallHotspot = n.width < 200 && n.height < 200;
      return mentionsPlay || isSmallHotspot;
    });

    if (playIcon) {
      // ad 场景：广告元素无 resource-id，用黑名单策略
      const decision = VoteGuard.checkNode(playIcon, "ad");
      if (decision.allowed) {
        const c = nodeCenter(playIcon);
        this.deps.logger.info("ad", "点击左上角 Google Play 图标", { x: c.x, y: c.y });
        const tapped = await this.deps.humanTap(c.x, c.y, "ad-interaction");
        if (!tapped) {
          return false;
        }
        this.stats.usedGooglePlay = true;
        await this.deps.humanPause(2_500);
        return true;
      }
      this.deps.logger.warn("ad", "护栏拒绝点击 Play 图标", { reason: decision.reason });
    }

    /**
     * 第 2 步：点一次下载按钮，推动广告进入 endcard。
     *
     * 只点一次：反复点可能真的触发下载流程，反而更难退出。
     */
    if (!this.downloadTapped) {
      const downloadKeywords = ["下載", "下载", "install", "安裝", "安装", "立即下載", "取得"];
      const downloadBtn = nodes.find((n) => {
        const blob = `${n.text} ${n.desc}`;
        return downloadKeywords.some((keyword) => hanIncludes(blob, keyword)) && n.enabled;
      });

      if (downloadBtn) {
        // 红线校验：下载按钮同样要过护栏（此前遗漏）
        const decision = VoteGuard.checkNode(downloadBtn, "ad");
        if (!decision.allowed) {
          this.deps.logger.warn("ad", "护栏拒绝点击下载按钮", { reason: decision.reason });
          return false;
        }

        const c = nodeCenter(downloadBtn);
        this.deps.logger.info("ad", "点击下载按钮以切换到 endcard", {
          text: downloadBtn.text,
        });
        const tapped = await this.deps.humanTap(c.x, c.y, "ad-interaction");
        if (!tapped) {
          return false;
        }
        this.downloadTapped = true;
        await this.deps.humanPause(3_000);
        return true;
      }
    }

    return false;
  }

  /* ---------------------------------------------------------------------- */
  /*                        策略 4：小游戏广告                                */
  /* ---------------------------------------------------------------------- */

  /**
   * 处理小游戏类广告 —— 按用户要求的「两阶段」策略。
   *
   * 用户原话：
   * 「广告里面也会有小游戏广告，需要你玩小游戏才能给关闭按钮，
   *   你可以尝试等待一段时间，看会不会自动结束（我的意思是尝试下这个方法），
   *   如果不能的话，还是要在页面上操作进行玩游戏」
   *
   * 阶段 A（前 45 秒）：纯等待，看是否自动结束 —— 这是用户首选的温和方式
   * 阶段 B（之后）：在画面安全区域内点击，模拟操作推进进度
   *
   * ══ 这里修了一个让广告空转 200 秒的致命缺陷 ══
   *
   * 原实现是一次性 for 循环点满 40 次才返回。每次点击都带 1–6 秒拟人化延迟，
   * 40 次就是 200 秒以上；在这整段时间里**主循环无法回头检查关闭按钮**。
   *
   * 真机实测（2026-12-16 18:53–18:58）完全印证了这一点：
   * 广告的 X 按钮 `ia_clickable_close_button` 其实早已出现在 UI 树中，
   * 但程序正卡在盲点循环里，一次都没回头看一眼，
   * 最终白白点满 40 次、广告仍然没有关闭。
   *
   * 现在改为**小批量交互后立即返回**：每批只点几次就交还控制权，
   * 主循环随即重新执行 tryCloseButton。这样「一旦 X 出现就能立刻关掉」，
   * 而不是死等一整轮盲点结束。
   *
   * @returns true 表示做了交互（主循环据此继续下一轮）
   */
  private async handleGameAd(nodes: UiNode[], elapsedMs: number): Promise<boolean> {
    // 阶段 A：先耐心等待
    if (elapsedMs < TIMING.gameWaitBeforeInteractMs) {
      this.deps.logger.info("ad", "小游戏广告，先等待是否自动结束", {
        waitedMs: elapsedMs,
        willInteractAtMs: TIMING.gameWaitBeforeInteractMs,
      });
      return false;
    }

    // 交互总次数用尽后不再点击，只等主循环的关闭按钮检测
    if (this.gameInteractionsDone >= TIMING.gameMaxInteractions) {
      return false;
    }

    this.deps.logger.info("ad", "小游戏未自动结束，开始小批量页面交互", {
      done: this.gameInteractionsDone,
      max: TIMING.gameMaxInteractions,
    });

    const screen = estimateScreen(nodes);

    /**
     * 交互安全区：屏幕中部 30%~80% 高度、15%~85% 宽度。
     *
     * 避开顶部（关闭按钮可能出现的位置，点了会误触）
     * 与底部（系统导航栏，点了会退出应用）。
     */
    const top = Math.round(screen.height * 0.3);
    const bottom = Math.round(screen.height * 0.8);
    const left = Math.round(screen.width * 0.15);
    const right = Math.round(screen.width * 0.85);

    /**
     * 每批只点 2 次就返回，把控制权交还主循环。
     *
     * 为什么是 2：一次交互约 5 秒（1–6 秒拟人化延迟 + 1.2 秒间隔），
     * 2 次约 12 秒，足够推进小游戏，又不会让关闭按钮被忽视太久。
     */
    const BATCH_SIZE = 2;
    let tapped = 0;

    for (let i = 0; i < BATCH_SIZE; i += 1) {
      if (this.deps.isStopped()) {
        break;
      }
      if (this.gameInteractionsDone >= TIMING.gameMaxInteractions) {
        break;
      }
      // 每次交互约 5 秒，一批 2 次就是 12 秒。预算不够就立刻收手，
      // 否则小游戏这条路最容易把 75 秒拖成 90 秒。
      if (this.outOfBudget()) {
        this.deps.logger.warn("ad", "预算已用尽，停止小游戏交互");
        break;
      }

      // 每次交互前检查是否已结束
      if (!(await this.isAdShowing())) {
        this.deps.logger.info("ad", "小游戏在交互过程中自动结束");
        break;
      }

      const x = left + Math.floor(Math.random() * Math.max(1, right - left));
      const y = top + Math.floor(Math.random() * Math.max(1, bottom - top));

      /**
       * 红线：裸坐标点击无元素上下文，用「用途白名单」校验。
       * 用途字符串本身也必须不含投票语义。
       */
      const decision = VoteGuard.checkRawCoords("小游戏交互", ["小游戏交互"]);
      if (!decision.allowed) {
        this.deps.logger.error("ad", "护栏拒绝小游戏交互", { reason: decision.reason });
        break;
      }

      await this.deps.humanTap(x, y, "ad-interaction");
      tapped += 1;
      this.gameInteractionsDone += 1;

      await this.deps.humanPause(TIMING.gameInteractionIntervalMs);
    }

    return tapped > 0;
  }
}

/* -------------------------------------------------------------------------- */
/*                          任务开始前的残留广告清场                             */
/* -------------------------------------------------------------------------- */

/**
 * 任务入口检测到「前台还压着上一支没关掉的广告」时的统一处理。
 *
 * ══ 真机实测（2026-12-21 星星任务，用户截图取证）══
 * 上一支广告超时重启后手机停在 Unity 广告页
 * （com.nwz.ichampclient/com.unity3d.ads.adplayer.FullScreenWebViewDisplay，
 * 画面中央是轮盘、右上角一个小叉）。星星任务 openShop 没认出这是广告，
 * 连按 3 次返回键（对这种广告页无效），然后**对着广告页按首页比例
 * 盲点商店图标**，点空两次后报「没有进入商店」中断。
 * 用户问：这么大一个叉看不见吗，凭什么觉得进商店了？——它压根没去看叉，
 * 因为它根本不知道自己在广告页上。
 *
 * 现在三个任务入口（商店 / 小游戏 / 轮盘首页）在点任何图标之前先走这里：
 * 前台 Activity 命中 AD_ACTIVITY_PATTERN 就构造一个 AdHandler 完整处理
 * 这支残留广告——自动继承 75 秒预算、控件树/形状叉/Play 胶囊三级识别、
 * 关不掉重启应用的既有规则。清场成功后调用方继续正常流程；
 * 卡死的话 AdHandler 自己会重启应用，回来就是干净首页。
 *
 * @returns none 前台不是广告页（零成本，只查一次 dumpsys）；
 *   closed / skipped / exhausted / cooldown 广告处理完毕，调用方可继续；
 *   aborted 用户中止。
 */
export async function clearLeftoverAdIfPresent(
  deps: AdHandlerDeps,
): Promise<"none" | "closed" | "skipped" | "exhausted" | "cooldown" | "aborted"> {
  const desc = await deps.driver
    .getForegroundWindowDescription(deps.serial)
    .catch(() => "");
  if (!AD_ACTIVITY_PATTERN.test(desc)) {
    return "none";
  }
  deps.logger.warn("ad", "前台压着残留广告，先交给广告处理器关掉再继续", {
    window: desc.slice(-80),
  });
  deps.onStatus?.("检测到残留广告，正在关闭");
  const handler = new AdHandler(deps);
  const outcome = await handler.handle();
  deps.logger.info("ad", "残留广告清场结束", {
    outcome,
    ...handler.getStats(),
  });
  return outcome;
}
