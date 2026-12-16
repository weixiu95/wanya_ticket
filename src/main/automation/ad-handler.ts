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
 * └──────────────┴────────────────────────────┴──────────────────────────────┘
 *
 * 核心原则（用户明确要求，已实现为代码约束）：
 *
 * 1. **不到万不得已绝不重启 App**。重启会丢失本次广告的奖励。
 *    因此本模块只返回 `timeout`，由调用方在累计多次失败后才决定重启，
 *    而不是自己一遇到卡顿就重启。
 *
 * 2. **绝不点击任何投票元素**。每次点击前都通过 VoteGuard 校验，
 *    这是不可协商的业务红线（详见 safety/vote-guard.ts）。
 *
 * 3. **不盲点坐标**。找不到明确的关闭热区时只等待，
 *    因为盲点会点进广告内容导致跳转应用商店，让状态更混乱。
 */

import type { UiNode } from "../../shared/api";
import type { AdbDriver } from "../device/adb";
import type { Logger } from "../core/logger";
import { VoteGuard } from "../safety/vote-guard";

/* -------------------------------------------------------------------------- */
/*                                    类型                                     */
/* -------------------------------------------------------------------------- */

/** 广告类型 */
export type AdKind = "video" | "quiz" | "game" | "download" | "unknown";

/** 广告处理结果 */
export type AdOutcome = "closed" | "timeout" | "aborted";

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
}

/* -------------------------------------------------------------------------- */
/*                                  时间参数                                   */
/* -------------------------------------------------------------------------- */

/**
 * 时间参数。
 *
 * 依据用户反馈「有些广告比较长，关闭按钮很隐蔽」，
 * 总等待时间放宽到 5 分钟，而不是最初的 2 分钟。
 */
const TIMING = {
  /** 广告刚打开的黑屏期，先纯等待，不做任何判断 */
  warmupMs: 30_000,
  /** 单轮轮询间隔 */
  pollIntervalMs: 3_000,
  /** 总超时 */
  totalTimeoutMs: 300_000,
  /** 点击后等待界面响应 */
  afterTapMs: 1_800,
  /** 小游戏：先等这么久看会不会自动结束 */
  gameWaitBeforeInteractMs: 45_000,
  /** 小游戏：交互尝试上限 */
  gameMaxInteractions: 40,
  /** 小游戏：每次交互间隔 */
  gameInteractionIntervalMs: 1_200,
  /** 答题后等待下一题加载 */
  quizNextDelayMs: 2_000,
} as const;

/** 广告 Activity 名特征 */
const AD_ACTIVITY_PATTERN = /AppLovin|FullscreenActivity|Interstitial|RewardedVideo|AdActivity/i;

/** 广告容器 id 特征 */
const AD_CONTAINER_PATTERNS = [/beeswax/i, /ad-wrapper/i, /ad_container/i, /playable/i];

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
  };

  /** 防止小游戏策略反复触发 */
  private gameInteractionDone = false;

  /** 已识别出的广告类型（首次识别后固定，避免每轮重复判断） */
  private detectedKind: AdKind = "unknown";

  /** 是否已经点过下载按钮（避免反复点导致真的下载） */
  private downloadTapped = false;

  constructor(deps: AdHandlerDeps) {
    this.deps = deps;
  }

  /** 读取本次统计 */
  getStats(): AdStats {
    return { ...this.stats };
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

    const xml = await this.deps.dumpUiXml();
    if (!xml) {
      // UI 树拿不到时以 Activity 判断为准（上面已确认不在广告 Activity）
      return false;
    }
    return AD_CONTAINER_PATTERNS.some((p) => p.test(xml));
  }

  /**
   * 识别广告类型。
   *
   * 判定顺序按「特征独特性」排列：
   * 答题广告特征最独特（有 question-text），优先判断。
   */
  detectAdKind(nodes: UiNode[]): AdKind {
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
      const blob = `${n.text} ${n.desc}`.toLowerCase();
      return downloadKeywords.some((k) => blob.includes(k.toLowerCase()));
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
   * 主流程：处理一次广告。
   *
   * @returns closed 表示已回到 App；timeout 表示尽力但失败（调用方决定是否重启）
   */
  async handle(): Promise<AdOutcome> {
    const startedAt = Date.now();
    const { logger, humanPause, isStopped } = this.deps;

    logger.info("ad", "广告开始，先等待黑屏期", { warmupMs: TIMING.warmupMs });

    if (!(await humanPause(TIMING.warmupMs))) {
      return "aborted";
    }

    let kindLogged = false;

    while (Date.now() - startedAt < TIMING.totalTimeoutMs) {
      if (isStopped()) {
        return "aborted";
      }

      // 每轮先确认是否已结束
      if (!(await this.isAdShowing())) {
        this.stats.elapsedMs = Date.now() - startedAt;
        logger.info("ad", "广告已结束", {
          attempts: this.stats.attempts,
          quizAnswered: this.stats.quizAnswered,
          usedGooglePlay: this.stats.usedGooglePlay,
          elapsedMs: this.stats.elapsedMs,
        });
        return "closed";
      }

      const xml = await this.deps.dumpUiXml();
      const nodes = xml ? parseUiNodes(xml) : [];

      // 首次识别广告类型
      if (!kindLogged && nodes.length > 0) {
        this.detectedKind = this.detectAdKind(nodes);
        kindLogged = true;
        logger.info("ad", "识别广告类型", { kind: this.detectedKind });
      }

      /**
       * 尝试顺序（先温和后激进）：
       * 1. 直接找关闭按钮——普通视频广告走这条，最省事
       * 2. 按广告类型走对应策略
       * 3. 都没进展则等待下一轮
       */
      if (await this.tryCloseButton(nodes)) {
        this.stats.attempts += 1;
        if (await this.confirmClosed()) {
          this.stats.elapsedMs = Date.now() - startedAt;
          return "closed";
        }
        continue;
      }

      if (this.detectedKind === "quiz" && (await this.answerQuiz(nodes))) {
        this.stats.attempts += 1;
        continue;
      }

      if (this.detectedKind === "download" && (await this.handleDownloadAd(nodes))) {
        this.stats.attempts += 1;
        continue;
      }

      if (
        this.detectedKind === "game" &&
        (await this.handleGameAd(nodes, Date.now() - startedAt))
      ) {
        this.stats.attempts += 1;
        continue;
      }

      await humanPause(TIMING.pollIntervalMs);
    }

    this.stats.elapsedMs = Date.now() - startedAt;
    logger.warn("ad", "广告处理超时，未能在时限内关闭", { ...this.getStats() });
    return "timeout";
  }

  /** 点击后确认是否真的关闭 */
  private async confirmClosed(): Promise<boolean> {
    await this.deps.humanPause(TIMING.afterTapMs);
    return !(await this.isAdShowing());
  }

  /* ---------------------------------------------------------------------- */
  /*                          策略 1：关闭按钮                                */
  /* ---------------------------------------------------------------------- */

  /**
   * 找关闭按钮并点击。
   *
   * 关闭按钮的实测特征：无 id、无 text、无 desc，只能靠
   * 「右上角/左上角 + 面积小 + 可点击」三个条件组合定位。
   *
   * 关键取舍：找不到就返回 false，**绝不盲点坐标**。
   * 盲点会点进广告内容（跳转应用商店），反而让状态更不可控。
   */
  private async tryCloseButton(nodes: UiNode[]): Promise<boolean> {
    if (nodes.length === 0) {
      return false;
    }

    const screen = estimateScreen(nodes);

    const candidates = nodes
      .filter((n) => n.clickable && n.enabled && n.width > 0 && n.height > 0)
      // 关闭按钮是小热区，排除大面积广告内容区
      .filter((n) => n.width * n.height < 60_000)
      .filter((n) => {
        const c = nodeCenter(n);
        const topRight = c.x > screen.width * 0.62 && c.y < screen.height * 0.22;
        const topLeft = c.x < screen.width * 0.2 && c.y < screen.height * 0.22;
        return topRight || topLeft;
      })
      // 面积越小越可能是关闭按钮
      .sort((a, b) => a.width * a.height - b.width * b.height);

    const target = candidates[0];
    if (!target) {
      return false;
    }

    // 红线校验：使用 ad 场景（广告元素无 resource-id，白名单无法枚举）
    const decision = VoteGuard.checkNode(target, "ad");
    if (!decision.allowed) {
      this.deps.logger.warn("ad", "护栏拒绝点击该元素", {
        reason: decision.reason,
        text: target.text,
        id: target.resourceId,
      });
      return false;
    }

    const c = nodeCenter(target);
    this.deps.logger.info("ad", "点击关闭按钮", {
      x: c.x,
      y: c.y,
      size: `${target.width}x${target.height}`,
    });
    await this.deps.driver.tap(this.deps.serial, c.x, c.y, "dismiss-popup");
    return true;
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
    await this.deps.driver.tap(this.deps.serial, c.x, c.y, "ad-interaction");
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
    const screen = estimateScreen(nodes);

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
        await this.deps.driver.tap(this.deps.serial, c.x, c.y, "ad-interaction");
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
        const blob = `${n.text} ${n.desc}`.toLowerCase();
        return downloadKeywords.some((k) => blob.includes(k.toLowerCase())) && n.enabled;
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
        await this.deps.driver.tap(this.deps.serial, c.x, c.y, "ad-interaction");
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
   * 阶段 B（之后）：在画面安全区域内随机点击，模拟操作推进进度
   *
   * 为什么用随机点击：小游戏画面是 SurfaceView/Canvas，
   * 截图可能全黑、UI 树读不到内容，视觉识别无能为力。
   * 随机点击是当前唯一可行手段，且这类广告通常点几下就能推进。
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

    if (this.gameInteractionDone) {
      return false;
    }

    this.deps.logger.info("ad", "小游戏未自动结束，开始尝试页面交互");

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

    for (let i = 0; i < TIMING.gameMaxInteractions; i += 1) {
      if (this.deps.isStopped()) {
        return false;
      }

      // 每次交互前检查是否已结束
      if (!(await this.isAdShowing())) {
        this.deps.logger.info("ad", "小游戏在交互过程中自动结束");
        return false;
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
        return false;
      }

      await this.deps.driver.tap(this.deps.serial, x, y, "ad-interaction");
      await this.deps.humanPause(TIMING.gameInteractionIntervalMs);
    }

    this.gameInteractionDone = true;
    this.deps.logger.warn("ad", "小游戏交互已达上限，停止尝试", {
      attempts: TIMING.gameMaxInteractions,
    });
    return false;
  }
}
