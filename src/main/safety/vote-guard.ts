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
/*                                   护栏                                      */
/* -------------------------------------------------------------------------- */

/**
 * 投票禁区护栏。
 *
 * 使用方式：任何点击前必须调用 {@link VoteGuard.checkNode} 或
 * {@link VoteGuard.checkRawCoords}，返回 allowed=false 时必须放弃点击。
 */
export class VoteGuard {
  /**
   * 检查一个 UI 节点是否允许点击。
   *
   * 判定顺序（顺序即优先级）：
   * 1. 黑名单（文字 / 描述 / id）—— 最高优先级，命中即拒绝
   * 2. 白名单（id 后缀）—— 命中则允许
   * 3. 其余一律拒绝
   */
  static checkNode(node: UiNode): GuardDecision {
    // ---- 第一关：黑名单。命中即拒绝，不给任何例外 ----
    const textBlob = [node.text, node.desc].filter(Boolean).join(" ").toLowerCase();

    for (const keyword of VOTE_BLACKLIST) {
      if (textBlob.includes(keyword.toLowerCase())) {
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
      if (lower.includes(keyword.toLowerCase())) {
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
        if (blob.includes(keyword.toLowerCase())) {
          return { voting: true, evidence: `屏幕元素「${node.text || node.desc}」含「${keyword}」` };
        }
      }
    }
    return { voting: false, evidence: "" };
  }
}
