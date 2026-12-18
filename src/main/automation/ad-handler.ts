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

import type { UiNode } from "../../shared/api";
import type { AdbDriver } from "../device/adb";
import type { Logger } from "../core/logger";
import { VoteGuard, type TapPurpose } from "../safety/vote-guard";
import { bottomLeftCountdown, decodePngRgba, findInstallPill, findPlayBadge } from "./play-badge";
import { cropImage, downscaleImage, encodePngRgba, frameDistance, type RgbaImage } from "./image-util";
import {
  AD_ACTIVITY_PATTERN,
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
import { findAdGlyphs, hasNotificationBanner } from "./ad-glyphs";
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
 * 用户规则 4 要求「75 秒仍无结束标识就按异常流程处理」，而异常流程就是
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
  dumpUiXml: () => Promise<string>;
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
    kind: "close" | "play" | "countdown";
    x: number;
    y: number;
    reason: string;
  } | null>;
  /** 把这一支广告已经花了多久告诉进度条 */
  onStatus?: (message: string) => void;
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
  /** 单轮轮询间隔 */
  pollIntervalMs: 2_000,
  /**
   * 单条广告总预算（用户规定 75 秒）。
   * 到点仍没有结束标识 / 跳过按钮 / 奖励解锁入口，就按异常流程重启应用。
   */
  totalTimeoutMs: 75_000,
  /** 正常广告时长上限（用户给的参考值 65 秒），仅用于日志与进度提示 */
  normalMaxMs: 65_000,
  /** 点击后等待界面响应 */
  afterTapMs: 1_800,
  /**
   * 倒计时还在走时，最多等到第几秒。
   * 超过这个点就不再因为「角落有数字」而继续等——
   * 那多半是游戏画面里的分数，不是倒计时。
   */
  countdownWaitUntilMs: 68_000,
  /**
   * 主动把 Google Play 叫出来的时机。
   * 必须明显早于 75 秒总预算，否则点完还没来得及等叉出现就超时了。
   */
  revealPlayAtMs: 45_000,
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

/** IdolChamp 包名。广告还在这个包里；跳去浏览器后包名会变 */
export const HOST_PACKAGE = "com.nwz.ichampclient";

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
  const nearEnd = y <= height * 0.22 || y >= height * 0.78;
  return nearSide && nearEnd;
}

/**
 * 广告轮询里单次 UI 树抓取的超时时间（毫秒）。
 *
 * 为什么必须比驱动默认的 40 秒短得多：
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
    { xRatio: 0.1, yRatio: 0.16 },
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

  /** 最近一次点左上角 Google Play 的时间 */
  private playTappedAt = 0;

  /** 从截图里量到的 Google Play 位置。按钮只亮四五秒，位置要先记住 */
  private learnedPlayPoint: { x: number; y: number } | null = null;

  /**
   * 点过但页面没变的「关闭」坐标。
   * 游戏画面上的圆会被认成叉，同一个点不能连点两百秒。
   */
  private failedClosePoints: Array<{ x: number; y: number }> = [];

  /** 安装浮层的叉不在节点里，最多换三个右上角位置去点 */
  private sheetCloseAttempts = 0;

  /** 手机真实分辨率。节点都挤在画面中间时，不能拿节点边界当屏幕大小 */
  private screen: { width: number; height: number } | null = null;

  /** btn 目录里的关闭、倒计时、Google Play 小图，第一次用到才读 */
  private buttonTemplates: ButtonTemplate[] | null = null;

  /** 模型连续说找不到的次数。满 2 次就不再问 */
  private visionMisses = 0;

  /** 已经戳过几个角。四个角各一次，然后就停 */
  private fallbackTaps = 0;

  /** 倒计时消失后，还要再确认一帧，避免数字刚跳就去点 */
  private countdownClear = 0;

  /** 这支广告出现过倒计时 */
  private sawCountdown = false;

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

  /** 因为顶部压着通知横幅而推迟点击的次数 */
  private bannerWaits = 0;

  constructor(deps: AdHandlerDeps) {
    this.deps = deps;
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
      xml = await this.deps.dumpUiXml();
    } catch {
      // 网页广告经常读不到树。读不到不等于已经关掉，改由截图继续找。
      return true;
    }
    if (!xml) {
      return true;
    }
    const nodes = parseUiNodes(xml);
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
      const elapsedMs = Date.now() - startedAt;

      // 点偏会跳进浏览器。浏览器页面有时也像网页广告，必须先看包名，不能当成已经关掉。
      const away = await this.returnIfLeftApp();
      if (away === "aborted") {
        return "aborted";
      }
      if (away === "returned") {
        continue;
      }

      // 每轮先确认是否已结束。
      if (!(await this.isAdShowing())) {
        this.stats.elapsedMs = Date.now() - startedAt;
        logger.info("ad", "广告已结束", {
          round,
          attempts: this.stats.attempts,
          quizAnswered: this.stats.quizAnswered,
          usedGooglePlay: this.stats.usedGooglePlay,
          closeIdHits: this.stats.closeIdHits,
          elapsedMs: this.stats.elapsedMs,
        });
        return "closed";
      }

      /**
       * UI 树抓取必须吞异常。
       *
       * 这里原来直接 await，而广告页面大量使用 SurfaceView / WebView，
       * uiautomator dump 会稳定抛 AdbError。一旦抛出就冒泡到任务层，
       * 把「广告其实已经播完」误报成「任务执行异常」。
       * 现在降级为空节点，走「读不到就等下一轮」的温和策略。
       */
      let xml = "";
      try {
        xml = await this.deps.dumpUiXml();
      } catch (error) {
        logger.debug("ad", "UI 树抓取失败，本轮跳过", {
          round,
          reason: error instanceof Error ? error.message.slice(0, 60) : String(error),
        });
      }
      const nodes = xml ? parseUiNodes(xml) : [];

      /**
       * dump 之后再查一次预算。
       *
       * `isAdShowing()` 内部已经 dump 过一次，这里又 dump 一次，
       * 真机上两次合计可达十几秒（广告页 uiautomator 经常慢到超时重试）。
       * 只在轮次开头查预算的话，这两步就能把判定拖过 75 秒——
       * 真机那次 71.7 秒进入、91.8 秒才判超时，正是这么来的。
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
      if (step === "closed") {
        this.stats.elapsedMs = Date.now() - startedAt;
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
   * 判定广告卡死后的统一收尾：标注原因 → 重启应用 → 返回 skipped。
   *
   * 上层看到 skipped 会重新走任务流程（回首页 → 重新进入口 → 再看一条），
   * 而不是把这条广告当成看完去领奖励。
   *
   * @param notice 必须上进度条与日志的原因文案
   */
  private async giveUpAndRestart(round: number, notice: string): Promise<AdOutcome> {
    this.stats.elapsedMs = Date.now() - this.adStartedAt;
    this.deps.logger.warn("ad", notice, {
      round,
      ...this.getStats(),
    });
    this.deps.onStatus?.(notice);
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
      xml = await this.deps.dumpUiXml();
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
      xml = await this.deps.dumpUiXml();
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

  /** 进度条上显示这一支广告已经花了多少秒 */
  private reportElapsed(startedAt: number, detail: string): void {
    const sec = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
    const message = detail ? `关闭广告 · 已用 ${sec} 秒 · ${detail}` : `关闭广告 · 已用 ${sec} 秒`;
    this.deps.onStatus?.(message);
  }

  /**
   * 点叉点偏、跳进浏览器或应用商店时，把 IdolChamp 原来的页面抬回来。
   *
   * 不在这里宣布广告结束。回到前台后，外层继续找关闭按钮。
   */
  private async returnIfLeftApp(): Promise<"home" | "returned" | "aborted"> {
    const pkg = await this.deps.driver.getForegroundPackage(this.deps.serial).catch(() => null);
    if (!leftHostApp(pkg)) {
      return "home";
    }

    this.deps.logger.warn("ad", "点偏了，离开了应用，重新打开回到刚才的页面", { pkg });
    this.deps.onStatus?.("点到了广告外面，正在回到应用");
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
     * 倒计时还在走就先等它走完（规则 3：奖励没解锁前绝不能判结束）。
     * 但只等到 countdownWaitUntilMs，再往后的角落数字多半是游戏分数。
     */
    if (countdownNode && elapsedMs < TIMING.countdownWaitUntilMs && !this.outOfBudget()) {
      this.sawCountdown = true;
      this.countdownClear = 0;
      this.deps.logger.info("ad", "倒计时还在，先等它走完", { text: countdownNode.text });
      return "wait";
    }

    const treeUsable = !webview || Boolean(closeNode);
    if (treeUsable && closeNode) {
      const tapped = await this.tapNode(closeNode, "控件树关闭");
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
     * 游戏广告的倒计时在左下角，控件树里没有它。
     * 规则文档：必须等它走完再点页面，否则点不出 Google Play。
     */
    if (this.countdownInCorner(image, elapsedMs)) {
      this.sawCountdown = true;
      this.countdownClear = 0;
      this.deps.logger.info("ad", "左下角倒计时还在，等它走完再点页面");
      return "wait";
    }

    let hit = this.pickTemplate(image, elapsedMs);
    if (hit === "countdown") {
      return "wait";
    }
    if (hit === "none" && !this.outOfBudget()) {
      // 重截一次要 6 秒左右（截图 + 模板匹配），预算不够就别再截
      this.deps.logger.info("ad", "模板没有命中，再截一次图");
      if (!(await this.deps.humanPause(700))) {
        return "aborted";
      }
      image = (await this.grabImage()) ?? image;
      hit = this.pickTemplate(image, elapsedMs);
      if (hit === "countdown") {
        return "wait";
      }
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
     */
    const glyphs = findAdGlyphs(image);
    const glyphClose = glyphs.find(
      (g) =>
        g.kind === "close" &&
        closeHitNearEdge(g.x, g.y, image.width, image.height) &&
        !this.closeAlreadyFailed(g.x, g.y),
    );
    this.deps.logger.info("ad", "第2层 形状", {
      hits: glyphs.map((g) => `${g.kind}@${g.x},${g.y}:${g.score}`).join(" "),
    });

    // 顶部已经能看到 Google Play / INSTALL 时，先走它。底部那个假叉不能挡住。
    const playReady = Date.now() - this.playTappedAt > 5_000;
    const seenPlay = playReady ? this.locatePlay(image) : null;
    const topClose =
      (hit && hit !== "none" && hit.kind === "close" && hit.y < image.height * 0.22) ||
      (glyphClose && glyphClose.y < image.height * 0.22);

    if (glyphClose && (!seenPlay || topClose)) {
      const tapped = await this.tapChecked(glyphClose.x, glyphClose.y, false, "形状关闭", "close");
      return tapped === "same" ? "wait" : tapped;
    }

    if (seenPlay && !topClose) {
      return this.flashPlay(image, seenPlay);
    }

    if (hit && hit !== "none" && hit.kind === "play") {
      return this.flashPlay(image, { x: hit.x, y: hit.y });
    }

    if (hit && hit !== "none" && hit.kind === "close") {
      const tapped = await this.tapChecked(hit.x, hit.y, false, "模板关闭", "close");
      return tapped === "same" ? "wait" : tapped;
    }

    /**
     * 跳转箭头 »：规则文档里的多段广告。
     * 第一段进度条走完 → 点箭头进第二段 → 再点一次 → 才出现叉。
     * 点完必须回到主循环重新找叉，绝不能在这里判结束。
     */
    const arrow =
      (hit && hit !== "none" && hit.kind === "arrow" ? hit : null) ??
      glyphs.find((g) => g.kind === "arrow" && g.y < image.height * 0.3) ??
      null;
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
      return tapped === "same" ? "wait" : tapped === "closed" ? "acted" : tapped;
    }

    /**
     * 进度条中途停住：规则文档明确要求「再次点击屏幕才继续」。
     * 判据是连续多帧画面几乎不变，且当下没有任何关闭入口。
     */
    const stalled = this.frameStalled(image);
    if (stalled && this.stalledTaps < 3 && elapsedMs > TIMING.warmupMs) {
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
    if (elapsedMs >= TIMING.revealPlayAtMs && this.revealCycles < 2 && playReady) {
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

    const countdownVisible = Boolean(matches.countdown) || Boolean(digits);
    if (countdownVisible && elapsedMs < TIMING.countdownWaitUntilMs) {
      this.sawCountdown = true;
      this.countdownClear = 0;
      this.deps.logger.info("ad", "左下或角落倒计时还在，等它结束再点", { digits: digits ?? "" });
      return "countdown";
    }
    if (this.sawCountdown && this.countdownClear < 1 && elapsedMs < TIMING.countdownWaitUntilMs) {
      this.countdownClear += 1;
      this.deps.logger.info("ad", "倒计时刚结束，再看一帧确认");
      return "countdown";
    }
    if (matches.close && closeHitNearEdge(matches.close.x, matches.close.y, image.width, image.height)) {
      return matches.close;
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
    return this.failedClosePoints.some((point) => Math.abs(point.x - x) < 90 && Math.abs(point.y - y) < 90);
  }

  /**
   * 在当前截图里找 Google Play。
   * 先认蓝色 INSTALL 条，再认四色三角，最后认模板。都要在屏幕上方。
   */
  private locatePlay(image: RgbaImage): { x: number; y: number } | null {
    const pill = findInstallPill(image);
    if (pill) {
      return pill;
    }
    const badge = findPlayBadge(image);
    if (badge && badge.x < image.width * 0.28 && badge.y < image.height * 0.2) {
      return badge;
    }
    return null;
  }

  /**
   * 先记住 Google Play 的位置，再点一次页面让它重新出现，然后马上点那个位置。
   *
   * 这颗按钮点一下页面后最多亮四五秒。中间如果按平时那样等一两秒，点下去时它已经没了。
   * 所以这里不用点击前后的长停顿。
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
      return "skipped";
    }
    const screen = this.screen ?? { width: image.width, height: image.height };
    const pageX = Math.round(screen.width * 0.5);
    const pageY = Math.round(screen.height * 0.42);
    let point = known ?? this.learnedPlayPoint;

    if (!point) {
      this.deps.logger.info("ad", "先点页面，马上截图找 Google Play");
      if (!(await this.fastTap(pageX, pageY, "点页面露出 Google Play"))) {
        return "aborted";
      }
      if (!(await this.deps.humanPause(400))) {
        return "aborted";
      }
      const shot = await this.grabImage();
      point = shot ? this.locatePlay(shot) : null;
    }

    if (!point) {
      this.revealCycles += 1;
      this.deps.logger.info("ad", "这一帧没有看到 Google Play", { cycle: this.revealCycles });
      return "wait";
    }

    this.learnedPlayPoint = point;
    this.deps.logger.info("ad", "记下 Google Play 的位置，再点页面让它出现", point);
    if (!(await this.fastTap(pageX, pageY, "点页面露出 Google Play"))) {
      return "aborted";
    }
    // 按钮要一点点时间才画出来，但不能久到它消失
    if (!(await this.deps.humanPause(450))) {
      return "aborted";
    }
    if (!(await this.fastTap(point.x, point.y, "点左上角 Google Play"))) {
      return "aborted";
    }

    this.revealCycles += 1;
    this.playTappedAt = Date.now();
    this.stats.usedGooglePlay = true;
    this.deps.logger.info("ad", "已点 Google Play，等待关闭按钮出现", {
      ...point,
      cycle: this.revealCycles,
    });
    if (!(await this.deps.humanPause(1_200))) {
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
      const tapped = await this.tapChecked(hit.x, hit.y, hit.kind === "play", "模型指出的按钮", hit.kind);
      return tapped === "same" ? "wait" : tapped;
    }
    return "none";
  }

  private async lookOnce(image: RgbaImage): Promise<{
    kind: "close" | "play" | "countdown";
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
    const topFactor = top.width > 520 ? Math.ceil(top.width / 520) : 1;
    const bottomFactor = bottom.width > 520 ? Math.ceil(bottom.width / 520) : 1;
    const topSmall = downscaleImage(top, topFactor);
    const bottomSmall = downscaleImage(bottom, bottomFactor);

    const hit = await this.deps.aiLook(encodePngRgba(topSmall), encodePngRgba(bottomSmall));
    if (!hit) {
      return null;
    }
    const crop = hit.region === "bottom" ? bottom : top;
    const small = hit.region === "bottom" ? bottomSmall : topSmall;
    const originY = hit.region === "bottom" ? bottomY : topY;
    const x = Math.round((hit.x / Math.max(1, small.width)) * crop.width);
    const y = Math.round(originY + (hit.y / Math.max(1, small.height)) * crop.height);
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
      this.deps.logger.warn("ad", "75 秒预算已用尽，停止点击", { label });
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
    if (away === "returned") {
      // 这一下已经把页面点出应用，同一个坐标不要再点第二次
      if (kind === "close" || label.includes("关闭") || label.includes("角落")) {
        this.failedClosePoints.push({ x, y });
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
      xml = await this.deps.dumpUiXml();
    } catch {
      xml = "";
    }
    const afterNodes = xml ? parseUiNodes(xml) : [];
    if (!xml || adStillOpen(afterNodes) || pageLooksLikeWebAd(afterNodes)) {
      return "acted";
    }
    const leftLater = await this.returnIfLeftApp();
    if (leftLater === "aborted") {
      return "aborted";
    }
    if (leftLater === "returned") {
      if (kind === "close" || label.includes("关闭") || label.includes("角落")) {
        this.failedClosePoints.push({ x, y });
      }
      return "wait";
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
      return false;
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
    if (!isPlayInstallSheet(nodes) || this.sheetCloseAttempts >= 4) {
      return false;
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
    if (elapsedMs >= TIMING.countdownWaitUntilMs) {
      return false;
    }
    if (!bottomLeftCountdown(image)) {
      this.cornerCountdownStill = 0;
      return false;
    }

    /**
     * 画面必须还在动，否则那不是倒计时。
     *
     * ══ 真机实测的误判（2026-12-18）══
     * CapCut 的 endcard 左下角有个很小的 ⓘ 图标，
     * `bottomLeftCountdown` 的判据（暗底 + 少量亮点）完全命中它。
     * 而 endcard 是**静止画面**，于是连续 5 轮都报「左下角倒计时还在」，
     * 白等 35 秒直到 75 秒预算耗尽——真正的倒计时只有 7 秒且早已走完。
     *
     * 真倒计时的画面一定在变（数字递减、进度条推进）。
     * 连续两帧几乎完全一致，说明画面停住了，那个「数字」是固定图案，
     * 不能再等，必须继续往下找关闭控件或判卡死。
     */
    const previous = this.lastFrame;
    if (previous && frameDistance(previous, image) < 2) {
      this.cornerCountdownStill += 1;
      if (this.cornerCountdownStill >= 2) {
        this.deps.logger.info("ad", "左下角数字不动且画面静止，不是倒计时", {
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
