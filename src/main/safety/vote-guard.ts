/**
 * 投票禁区护栏（最高优先级安全约束）。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 不可协商的业务红线（用户明确要求，优先级高于任何功能需求）：
 *
 *   「获得的所有票，都不可以在任何地方进行投票行为」
 *
 * 即：本程序只允许「攒心 / 攒票」，绝对不允许执行任何投票动作。
 * 一旦触犯，用户的票会被消耗掉且无法撤回——这是不可逆的损失。
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 为什么用「白名单 + 黑名单」双重机制，而不是只列黑名单：
 *
 * 1. 黑名单是穷举，永不可能穷尽。App 改版、换语言、广告里出现新按钮，
 *    都可能让黑名单漏掉一个真实的投票入口。
 * 2. 白名单是封闭的：只有被明确认定为「安全」的元素才允许点击。
 *    任何未知元素一律拒绝——宁可任务失败，也不能误投一票。
 *
 * 因此本模块的默认立场是「禁止」：
 *   - 不在白名单内 → 拒绝
 *   - 命中黑名单 → 拒绝（即使误入白名单，黑名单优先）
 *
 * 所有点击都必须经过 {@link VoteGuard.check} 这一关卡。
 */

import type { UiNode } from "../../shared/api";
import { hanIncludes } from "../text/han";

/* -------------------------------------------------------------------------- */
/*                              点击用途白名单                                 */
/* -------------------------------------------------------------------------- */

/**
 * 允许的点击用途。
 *
 * 这是「不投票」红线的最后一道闸门：任何点击都必须声明用途，
 * 且用途必须在这里列出的范围内。
 *
 * 刻意不包含任何投票相关用途——即使有人写了投票代码，
 * 也无法通过 adb 驱动的校验。
 */
export type TapPurpose =
  /** 关闭弹窗（活动弹窗、奖励弹窗、广告关闭按钮） */
  | "dismiss-popup"
  /** 打开攒心入口（轮盘、星星广告等） */
  | "open-earn-entry"
  /** 点击「观看广告」按钮 */
  | "watch-ad"
  /** 观看广告过程中的必要交互（答题选项、小游戏操作、endcard 跳转） */
  | "ad-interaction"
  /** 领取奖励确认 */
  | "claim-reward"
  /** 滚动页面以查找目标元素 */
  | "scroll";

/** 全部合法用途，用于运行时校验 */
const VALID_PURPOSES: ReadonlySet<string> = new Set<TapPurpose>([
  "dismiss-popup",
  "open-earn-entry",
  "watch-ad",
  "ad-interaction",
  "claim-reward",
  "scroll",
]);

/**
 * 校验点击用途合法性。
 *
 * 非法用途直接抛错而不是静默忽略——静默忽略会让问题被掩盖，
 * 而点击涉及不可逆的投票风险，必须让调用方立刻发现。
 *
 * @param purpose 待校验的用途
 * @throws 用途不在白名单内时抛出
 */
export function assertTapPurpose(purpose: string): asserts purpose is TapPurpose {
  if (!VALID_PURPOSES.has(purpose)) {
    throw new Error(
      `非法的点击用途「${purpose}」。本程序禁止任何投票行为，` +
        `点击用途必须在白名单内：${[...VALID_PURPOSES].join(" / ")}`,
    );
  }
}

/* -------------------------------------------------------------------------- */
/*                              投票语义黑名单                                 */
/* -------------------------------------------------------------------------- */

/**
 * 命中即判为「投票」的关键词。
 *
 * 覆盖多语言：繁体中文、简体中文、英文、韩文、日文。
 * 采用「包含即命中」，宁可误杀也不漏杀——
 * 误杀的代价是任务多失败一次，漏杀的代价是用户的票被消耗。
 */
const VOTE_BLACKLIST: string[] = [
  // 中文（简繁）
  "投票",
  "投票給",
  "投給",
  "投出",
  "投一票",
  "投票所",
  "集票",
  "應援投票",
  "应援投票",
  // 英文
  "vote",
  "voting",
  "cast a vote",
  "vote now",
  "submit vote",
  // 韩文
  "투표",
  "투표하기",
  // 日文
  "投票する",
];

/**
 * resource-id 中出现的投票语义片段。
 * 有些按钮文字被隐藏在图片里，只能靠 id 识别。
 */
const VOTE_ID_PATTERNS: RegExp[] = [
  /vote/i,
  /voting/i,
  /toupi?ao/i,
  /ballot/i,
];

/* -------------------------------------------------------------------------- */
/*                                安全白名单                                   */
/* -------------------------------------------------------------------------- */

/**
 * 允许点击的元素特征。
 *
 * 每条都必须能追溯到「攒心」目标，且与投票无关。
 * 新增白名单条目必须同时满足：
 *   1. 是攒心流程的必要步骤
 *   2. 不可能导致投票
 */
export interface AllowedAction {
  /** 用途说明，写日志用 */
  purpose: string;
  /** 允许的 resource-id 后缀，命中任一即可 */
  idSuffixes: string[];
}

/**
 * 白名单清单。
 *
 * 全部来自真机实测（荣耀 MLY-AN00），每一项都对应已验证的界面元素。
 */
export const ALLOWED_ACTIONS: AllowedAction[] = [
  {
    purpose: "关闭首页活动弹窗（今天不再显示）",
    idSuffixes: ["id/tv_popup_today_not_show"],
  },
  {
    purpose: "关闭首页活动弹窗",
    idSuffixes: ["id/iv_popup_close"],
  },
  {
    purpose: "打开轮盘（观看广告转盘）",
    idSuffixes: ["id/wv_main_wheel", "id/layoutRouletteBoard", "id/rouletteBoard"],
  },
  {
    purpose: "点击轮盘的「观看广告」按钮",
    idSuffixes: ["id/tvJoin"],
  },
  {
    purpose: "关闭轮盘弹窗",
    idSuffixes: ["id/ivClose"],
  },
  {
    purpose: "确认领取奖励",
    idSuffixes: ["id/btnOk"],
  },
  {
    purpose: "关闭奖励弹窗",
    idSuffixes: ["id/ivClose"],
  },
  {
    purpose: "关闭提示气泡",
    idSuffixes: ["id/ivToolTip"],
  },
];

/* -------------------------------------------------------------------------- */
/*                                  判定结果                                   */
/* -------------------------------------------------------------------------- */

/** 护栏判定结果 */
export type GuardDecision =
  /** 允许执行 */
  | { allowed: true; purpose: string }
  /** 拒绝执行（附原因） */
  | { allowed: false; reason: string; rule: "blacklist" | "not-whitelisted" | "unknown-target" };

/* -------------------------------------------------------------------------- */
/*                                 点击场景                                    */
/* -------------------------------------------------------------------------- */

/**
 * 点击发生的场景，决定采用哪种校验策略。
 *
 * 为什么必须区分（这是上一版最严重的设计缺陷）：
 *
 * - `app`（App 内操作）：元素属于 IdolChamp，resource-id 稳定（如 `id/tvJoin`），
 *   因此可以用「白名单」精确约束——只允许点击已知的安全元素。
 *
 * - `ad`（广告内操作）：元素由第三方广告 SDK 动态渲染，
 *   **全部没有 resource-id**（实测：广告关闭 X、答题选项、Google Play 图标
 *   的 resource-id 都是空字符串）。白名单在这种情况下必然全部拒绝，
 *   导致广告永远关不掉。
 *
 * 因此广告场景改用「黑名单」策略：只排除明确的投票语义，
 * 其余放行。这不会削弱红线——广告界面里不可能存在投票按钮，
 * 而黑名单仍会拦截任何含投票关键词的元素。
 */
export type GuardContext = "app" | "ad";

/* -------------------------------------------------------------------------- */
/*                            广告场景允许的 id 模式                            */
/* -------------------------------------------------------------------------- */

/**
 * 广告场景下允许点击的 resource-id 模式。
 *
 * ══ 这条规则修复了一个让广告永远关不掉的死结 ══
 *
 * 广告 SDK（AppLovin / Fyber）渲染在宿主 App 的进程内，
 * 因此广告元素的 id **天然带宿主包名前缀**：
 *
 *   com.nwz.ichampclient:id/ia_clickable_close_button   ← Fyber 关闭按钮
 *
 * 旧逻辑看到「包名前缀不是 android」就断定「这是 App 自己的控件」，
 * 于是把广告元素强行拉回白名单校验；而白名单里不可能列全所有广告 SDK
 * 的关闭按钮 id，结果**每一次点击关闭按钮都被护栏拒绝**。
 * 表现就是：广告找到了、也点了，但日志里没有任何失败提示，
 * 程序只是静静等到 5 分钟超时。
 *
 * 修正思路：白名单按「语义」而不是按「归属」判断。
 * 关闭 / 跳过 / 忽略类控件在任何场景下都不可能消耗用户的票，
 * 因此这些 id 在广告场景下直接放行；投票黑名单仍然最先执行，
 * 优先级高于本清单，红线不受影响。
 */
const AD_SAFE_ID_PATTERNS: RegExp[] = [
  /close/i,
  /skip/i,
  /dismiss/i,
  /(^|[_\-.])x$/, 
];

/**
 * 判断节点是否属于「广告内可安全点击的控件」。
 *
 * 只认关闭/跳过/忽略语义，绝不包含任何可能触发业务动作的词。
 */
function isAdSafeControl(resourceId: string): boolean {
  return AD_SAFE_ID_PATTERNS.some((pattern) => pattern.test(resourceId));
}

/* -------------------------------------------------------------------------- */
/*                                   护栏                                      */
/* -------------------------------------------------------------------------- */

/**
 * 投票禁区护栏。
 *
 * 使用方式：
 * - App 内点击 → {@link VoteGuard.checkNode}(node, "app")
 * - 广告内点击 → {@link VoteGuard.checkNode}(node, "ad")
 * - 裸坐标点击 → {@link VoteGuard.checkRawCoords}
 *
 * 返回 allowed=false 时必须放弃点击。
 */
export class VoteGuard {
  /**
   * 检查一个 UI 节点是否允许点击。
   *
   * 判定顺序（顺序即优先级）：
   * 1. 黑名单（文字 / 描述 / id）—— 始终生效，最高优先级
   * 2. 白名单（仅 app 场景）—— 命中则允许
   * 3. 兜底：app 场景拒绝未知元素；ad 场景放行
   *
   * @param node 待检查的节点
   * @param context 点击场景，默认 app（最严格）
   */
  static checkNode(node: UiNode, context: GuardContext = "app"): GuardDecision {
    // ---- 第一关：黑名单。命中即拒绝，任何场景都不例外 ----
    const textBlob = [node.text, node.desc].filter(Boolean).join(" ").toLowerCase();

    for (const keyword of VOTE_BLACKLIST) {
      if (hanIncludes(textBlob, keyword)) {
        return {
          allowed: false,
          reason: `元素文字命中投票关键词「${keyword}」`,
          rule: "blacklist",
        };
      }
    }

    for (const pattern of VOTE_ID_PATTERNS) {
      if (pattern.test(node.resourceId)) {
        return {
          allowed: false,
          reason: `元素 id 命中投票模式 ${pattern}`,
          rule: "blacklist",
        };
      }
    }

    /**
     * ---- 广告场景：通过黑名单即放行 ----
     *
     * 广告元素没有 resource-id，无法用白名单穷举。
     * 这里放行的前提是「已通过上面的投票黑名单」，
     * 且广告界面本身不存在投票入口，因此不构成红线风险。
     *
     * 但有一个例外必须挡住：如果元素的 resource-id 属于本 App
     * （形如 com.nwz.ichampclient:id/xxx），说明它其实是 App 自己的控件，
     * 不是广告元素。这种情况必须继续走白名单校验，
     * 否则「ad 场景」就成了绕过白名单的后门。
     */
    if (context === "ad") {
      /**
       * 广告场景放行规则（按优先级）：
       *
       * 1. 关闭 / 跳过 / 忽略类控件 → 无条件放行。
       *    这类动作的语义就是「关掉广告」，不可能消耗用户的票，
       *    且它们的 id 必然带宿主包名前缀（广告 SDK 跑在 App 进程里），
       *    若强行拉回白名单校验会把所有广告关闭按钮全部拒绝。
       *
       * 2. 无包名前缀的元素（纯广告内容）→ 放行。
       *    这是原本就正确的逻辑，保持不变。
       *
       * 3. 其它带包名前缀的元素 → 仍按白名单校验。
       *    这是防止「ad 场景」变成绕过白名单后门的关键约束：
       *    像 `id/tvJoin` 这种 App 业务控件若出现在广告场景，
       *    依然必须命中白名单才允许点击。
       */
      if (isAdSafeControl(node.resourceId)) {
        return { allowed: true, purpose: "dismiss-ad" };
      }

      /**
       * 判断是否为本 App 自己的控件。
       *
       * 规则：resource-id 形如 `包名:id/xxx`，且包名不是 `android`
       * （`android:id/content` 之类是系统框架控件，广告树里普遍存在，
       *  不能因此就把它当 App 控件拦掉）。
       */
      const idMatch = node.resourceId.match(/^([\w.]+):id\//);
      const packagePrefix = idMatch?.[1] ?? "";
      const isAppOwned = packagePrefix !== "" && packagePrefix !== "android";

      if (!isAppOwned) {
        return { allowed: true, purpose: "ad-interaction" };
      }
    }

    // ---- 第二关：白名单。只有明确允许的才放行 ----
    for (const action of ALLOWED_ACTIONS) {
      if (action.idSuffixes.some((suffix) => node.resourceId.endsWith(suffix))) {
        return { allowed: true, purpose: action.purpose };
      }
    }

    // ---- 第三关：未知元素一律拒绝 ----
    return {
      allowed: false,
      reason: "元素不在安全白名单内，可能是未知的投票入口",
      rule: "not-whitelisted",
    };
  }

  /**
   * 检查「裸坐标点击」是否允许。
   *
   * 裸坐标没有 UI 节点上下文，无法判断点的是什么。
   * 因此这里采用更严格的策略：只有显式声明了安全用途才放行。
   *
   * @param purpose 调用方声明的用途
   * @param trustedPurposes 允许的用途清单（由调用方按场景提供）
   */
  static checkRawCoords(purpose: string, trustedPurposes: string[]): GuardDecision {
    // 用途描述本身不得含投票语义
    const lower = purpose.toLowerCase();
    for (const keyword of VOTE_BLACKLIST) {
      if (hanIncludes(lower, keyword)) {
        return {
          allowed: false,
          reason: `坐标点击用途含投票关键词「${keyword}」`,
          rule: "blacklist",
        };
      }
    }

    if (!trustedPurposes.includes(purpose)) {
      return {
        allowed: false,
        reason: `坐标点击用途「${purpose}」未在可信清单内`,
        rule: "unknown-target",
      };
    }

    return { allowed: true, purpose };
  }

  /**
   * 检查整个屏幕是否存在投票语义。
   *
   * 用途：技能开始前做一次「环境体检」。
   * 如果当前页面本身就是投票页（例如用户手动停在投票 tab），
   * 应当直接拒绝执行任何任务，而不是冒险在上面操作。
   */
  static isVotingScreen(nodes: UiNode[]): { voting: boolean; evidence: string } {
    for (const node of nodes) {
      const blob = [node.text, node.desc].filter(Boolean).join(" ").toLowerCase();
      for (const keyword of VOTE_BLACKLIST) {
        if (hanIncludes(blob, keyword)) {
          return { voting: true, evidence: `屏幕元素「${node.text || node.desc}」含「${keyword}」` };
        }
      }
    }
    return { voting: false, evidence: "" };
  }
}
