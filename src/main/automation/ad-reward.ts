/**
 * 广告奖励确认。
 *
 * ══ 用户规则 3（不可放宽）══
 * 「广告没有播放完成、奖励没有解锁之前，绝对不能判定广告看完、直接去领取奖励；
 *   必须确认广告流程结束、奖励可领取再执行领取动作。」
 *
 * 旧实现把 AdHandler 返回的 `closed` 直接当成「获得一颗星星」，
 * 这是错的：`closed` 只说明广告页关掉了，不说明奖励到账。
 *
 * 真机实测（2026-12-18，HONOR MLY-AN00）证实了这个区别：
 *   - 星星广告：点掉 AppLovin 那支后回到商店，`id/tvStar` 仍是 5，**没有加星**；
 *     另一支 Bigo 广告关闭后 `id/tvStar` 变成 7。
 *     所以必须读 tvStar 的**差值**，而不是看广告有没有关掉。
 *   - 游戏券：关闭广告后弹出「广告观看完毕！已充值1张游戏券。」+「确认」，
 *     确认后「今日剩余游戏券」从 4张 变 5张、进度从 (0/10) 变 (1/10)。
 *     必须点确认并核对张数，才算完成一次。
 *
 * 本模块只做「读数控差异」与「找确认按钮」，不自己点屏幕，
 * 点击一律由调用方走 humanTap，保证拟人节奏与投票护栏统一生效。
 */

import type { UiNode } from "../../shared/api";
import { foldHan, hanTest } from "../text/han";
import { adStillOpen } from "./ad-handler";
import { pageLooksLikeWebAd } from "./ad-layers";

/* -------------------------------------------------------------------------- */
/*                              商店星星余额                                   */
/* -------------------------------------------------------------------------- */

/** 商店「我的盒子」里三个余额控件的 id（真机实测） */
export const SHOP_BALANCE_IDS = {
  /** 粉色爱心（Ruby CHAMSIM） */
  heartRuby: "tvHeartRuby",
  /** 限时爱心 */
  heartTime: "tvHeartTime",
  /** 黄色星星 */
  star: "tvStar",
} as const;

/**
 * 读商店页的星星余额。
 *
 * 只认 `id/tvStar`，不靠「找数字」猜：商店页到处是数字
 * （每行奖励下方的 1、备注里的 90 天），猜必然读错。
 *
 * @returns 星星数；读不到返回 null（null 与 0 语义不同，不可混用）
 */
export function readStarBalance(nodes: UiNode[]): number | null {
  const node = nodes.find((item) => item.resourceId.endsWith(`/${SHOP_BALANCE_IDS.star}`));
  if (!node) {
    return null;
  }
  const parsed = Number(node.text.replace(/[^\d]/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

/** 读粉色爱心余额，用于轮盘/捐赠核对 */
export function readHeartBalance(nodes: UiNode[]): number | null {
  const node = nodes.find((item) => item.resourceId.endsWith(`/${SHOP_BALANCE_IDS.heartRuby}`));
  if (!node) {
    return null;
  }
  const parsed = Number(node.text.replace(/[^\d]/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

/* -------------------------------------------------------------------------- */
/*                              游戏券进度                                     */
/* -------------------------------------------------------------------------- */

/**
 * 游戏券页的文案特征。
 *
 * 只写简体：hanTest 内部会把界面文字与规则都折成简体，
 * 繁体界面「今日剩餘遊戲券」同样能命中，不必两处都写。
 */
const TICKET_LEFT_PATTERN = /今日剩余游戏券/;
const TICKET_PROGRESS_PATTERN = /观看广告获取游戏券/;

/** 游戏券页面上的进度 */
export interface TicketProgress {
  /** 今日剩余张数 */
  left: number | null;
  /** 今日已看次数 */
  done: number | null;
  /** 今日总次数上限 */
  limit: number | null;
}

/**
 * 读游戏券页的「剩余张数」与「(已看/上限)」。
 *
 * 真机结构（Compose，无 resource-id，只能靠文字）：
 *   TextView "今日剩余游戏券"   [96,713][1034,785]
 *   TextView "4张"              [1034,707][1140,791]   ← 与标题同一行、在其右侧
 *   TextView "观看广告获取游戏券 (0/10)" [320,857][917,929]
 *
 * 张数取「与标题同一行、位于标题右侧」的那个数字节点，
 * 不能全页找第一个数字——页面上还有游戏关卡等数字。
 */
export function readTicketProgress(nodes: UiNode[]): TicketProgress {
  const title = nodes.find((node) => hanTest(TICKET_LEFT_PATTERN, node.text));
  let left: number | null = null;
  if (title) {
    const titleCenterY = title.y + title.height / 2;
    const candidates = nodes
      .filter((node) => {
        if (!/^\d+\s*[张張]?$/.test(node.text.trim())) {
          return false;
        }
        const centerY = node.y + node.height / 2;
        return (
          Math.abs(centerY - titleCenterY) < Math.max(60, title.height) &&
          node.x >= title.x + title.width * 0.5
        );
      })
      .sort((a, b) => a.x - b.x);
    const hit = candidates[0];
    if (hit) {
      const parsed = Number(hit.text.replace(/[^\d]/g, ""));
      left = Number.isFinite(parsed) ? parsed : null;
    }
  }

  let done: number | null = null;
  let limit: number | null = null;
  const progressNode = nodes.find((node) => hanTest(TICKET_PROGRESS_PATTERN, node.text));
  if (progressNode) {
    const match = progressNode.text.match(/[（(]\s*(\d+)\s*\/\s*(\d+)\s*[)）]/);
    if (match) {
      done = Number(match[1]);
      limit = Number(match[2]);
    }
  }

  return { left, done, limit };
}

/** 当前是不是游戏券页（小游戏商店） */
export function isTicketPage(nodes: UiNode[]): boolean {
  return nodes.some(
    (node) =>
      hanTest(TICKET_LEFT_PATTERN, node.text) ||
      hanTest(TICKET_PROGRESS_PATTERN, node.text),
  );
}

/**
 * 找「观看广告获取游戏券」这一行的可点容器。
 *
 * Compose 把点击挂在外层 View 上，文字节点自己 clickable=false。
 * 因此先找文字，再找**包含该文字、面积最小的可点击祖先**。
 */
export function findTicketWatchRow(nodes: UiNode[]): UiNode | null {
  const label = nodes.find((node) => hanTest(TICKET_PROGRESS_PATTERN, node.text));
  if (!label) {
    return null;
  }
  const centerX = label.x + label.width / 2;
  const centerY = label.y + label.height / 2;
  const containers = nodes
    .filter(
      (node) =>
        node.clickable &&
        node.enabled &&
        centerX >= node.x &&
        centerX <= node.x + node.width &&
        centerY >= node.y &&
        centerY <= node.y + node.height,
    )
    .sort((a, b) => a.width * a.height - b.width * b.height);
  return containers[0] ?? null;
}

/**
 * 「奖励延迟到账」提示。
 *
 * ══ 真机实测（2026-12-29 17:45 游戏券第 10 轮，用户录屏取证）══
 * 最后一条广告看完不弹「广告观看完毕」窗口，只在屏幕下方出一个
 * 两三秒即消失的 toast：「抽奖券到账延迟，请稍后确认[剩余抽奖券]」，
 * 券在几十秒后才加到张数上。旧代码只认弹窗，等 12 秒判「没到账」
 * → 回退重打 → 按钮已 (10/10) 变灰 → 又当「广告不足」空耗十分钟。
 * 简繁都覆盖。
 */
const TICKET_DELAY_NOTICE_PATTERN = /到[帐賬帳]延[迟遲]|請稍後確認|请稍后确认/;

/** 页面这一帧有没有出现「到账延迟」提示（toast 存活短，抓到即算证据） */
export function hasTicketDelayNotice(nodes: UiNode[]): boolean {
  return nodes.some((node) =>
    hanTest(TICKET_DELAY_NOTICE_PATTERN, `${node.text} ${node.desc}`),
  );
}

/**
 * 游戏券额度是否已用满：按钮文案「观看广告获取游戏券 (10/10)」。
 *
 * 这是「本阶段正常结束」的凭证——与「廣告不足」弹窗（填充率问题，
 * 值得梯度重试）语义完全不同。冷却期间按钮被换成「距離下一條廣告
 * 還有N秒」，读不到次数，返回 false（继续等冷却，不算用满）。
 */
export function ticketQuotaExhausted(nodes: UiNode[]): boolean {
  const { done, limit } = readTicketProgress(nodes);
  return done !== null && limit !== null && done >= limit;
}

/* -------------------------------------------------------------------------- */
/*                              奖励弹窗                                       */
/* -------------------------------------------------------------------------- */

/**
 * 「广告观看完毕」奖励弹窗的文案特征。
 *
 * 真机实测文案：「广告观看完毕！」+「已充值1张游戏券。」+「确认」。
 * 也兼容其它写法（獲得獎勵 / 观看完成 / reward），但必须同时出现「完毕/完成」语义，
 * 避免把广告页面里的推销文案当成奖励弹窗。
 */
const REWARD_DONE_PATTERN =
  /广告观看完毕|观看完成|已充值|已发放|获得奖励|reward (?:granted|received)|ad (?:finished|completed)/i;

/** 弹窗确认按钮的短文字 */
const REWARD_CONFIRM_PATTERN = /^(?:确认|確認|确定|確定|领取|領取|收下|ok|confirm|claim)$/i;

/**
 * 找「确认」类按钮。
 * 短文字命中后回退到包含它的最小可点容器——Compose 的按钮文字自己不可点，
 * 点击挂在外层 View 上（奖励弹窗与延迟到账弹窗共用这套规则）。
 */
function findConfirmButton(nodes: UiNode[], pattern: RegExp): UiNode | null {
  const label = nodes.find((node) => hanTest(pattern, node.text.trim()));
  if (!label) {
    return null;
  }
  const cx = label.x + label.width / 2;
  const cy = label.y + label.height / 2;
  const containers = nodes
    .filter(
      (node) =>
        node.clickable &&
        node.enabled &&
        cx >= node.x &&
        cx <= node.x + node.width &&
        cy >= node.y &&
        cy <= node.y + node.height,
    )
    .sort((a, b) => a.width * a.height - b.width * b.height);
  return containers[0] ?? label;
}

/* -------------------------------------------------------------------------- */
/*                  轮盘 CHAMSIM「延迟到账」提示弹窗                            */
/* -------------------------------------------------------------------------- */

/**
 * ══ 模拟器实测（2026-12-31 MuMu 轮盘联调，用户截图取证）══
 * 轮盘广告看完后不一定弹「獲得獎勵」（id/tvReward + id/btnOk），
 * 有时弹的是通用对话框：
 *   「CHAMSIM 到账可能会延迟最多 30 分钟。请稍后在"My CHAMSIM"中查看。」+「确认」
 * 这个弹窗没有奖励 id，旧代码 waitForReward 认不出它，6 轮 12 秒空转后
 * 按「未读到奖励」结束，弹窗一直压在轮盘上，下一轮预检被迫兜底。
 * 用户确认口径：**出现这个提示同样算完整看完一轮**，点掉「确认」即可。
 *
 * 特征词只认「到账 + 延迟」组合，避免命中广告素材里的普通推销文案。
 */
const DELAY_CREDIT_PATTERN = /到[帐賬帳][^。]{0,14}延[迟遲]|延[迟遲]最多\s*\d+\s*分/;

/** 延迟到账弹窗的确认按钮文字（比奖励弹窗多收几种口语写法） */
const DELAY_CONFIRM_PATTERN =
  /^(?:确认|確認|确定|確定|知道了|知道瞭|好的|好|ok|got it|understood)$/i;

/**
 * 识别「延迟到账」提示弹窗。
 * @returns 可点的确认按钮节点；不是这个弹窗返回 null
 */
export function findDelayedCreditDialog(nodes: UiNode[]): UiNode | null {
  const notice = nodes.find((node) =>
    hanTest(DELAY_CREDIT_PATTERN, `${node.text} ${node.desc}`),
  );
  if (!notice) {
    return null;
  }
  return findConfirmButton(nodes, DELAY_CONFIRM_PATTERN);
}

/** 奖励弹窗识别结果 */
export interface RewardPopup {
  /** 弹窗说明文字，用于日志 */
  message: string;
  /** 从文案里读到的奖励数量（读不到为 null） */
  amount: number | null;
  /** 确认按钮节点；没有则 null */
  confirm: UiNode | null;
}

/**
 * 找广告奖励弹窗。
 *
 * 这是「奖励已解锁」的**直接证据**，比任何余额差值都可靠。
 * 找到它才允许执行领取动作。
 */
export function findRewardPopup(nodes: UiNode[]): RewardPopup | null {
  const doneNode = nodes.find((node) =>
    hanTest(REWARD_DONE_PATTERN, `${node.text} ${node.desc}`),
  );
  if (!doneNode) {
    return null;
  }

  const blob = nodes.map((node) => node.text).join("\n");
  const amountMatch = foldHan(blob).match(/已充值\s*(\d+)\s*张|获得\s*(\d+)|\+\s*(\d+)/);
  const amountRaw = amountMatch?.[1] ?? amountMatch?.[2] ?? amountMatch?.[3] ?? null;
  const amount = amountRaw === null ? null : Number(amountRaw);

  /**
   * 确认按钮：优先找短文字命中，再退到「包含该文字的最小可点容器」。
   * Compose 的按钮文字自己不可点，点击挂在外层 View 上。
   */
  const confirm = findConfirmButton(nodes, REWARD_CONFIRM_PATTERN);

  return {
    message: doneNode.text.trim().slice(0, 40),
    amount: amount !== null && Number.isFinite(amount) ? amount : null,
    confirm,
  };
}

/* -------------------------------------------------------------------------- */
/*                          广告是否真的结束了                                 */
/* -------------------------------------------------------------------------- */

/**
 * 广告流程是否已经结束（可以再核对奖励）。
 *
 * 三个条件必须同时成立：
 *   1. 前台 Activity 不再是广告 Activity；
 *   2. 控件树里没有广告容器特征；
 *   3. 页面不是「只有一个大 WebView」的网页广告。
 *
 * 任一不成立就不能去领奖励——这是规则 3 的硬约束。
 *
 * @param activityDesc 前台窗口描述（读不到传空串，此时只靠控件树判断）
 * @param nodes 当前控件树
 * @param adActivityPattern 广告 Activity 正则（由调用方传入，保持与入口判定一致）
 */
export function adFlowFinished(
  activityDesc: string,
  nodes: UiNode[],
  adActivityPattern: RegExp,
): boolean {
  if (activityDesc && adActivityPattern.test(activityDesc)) {
    return false;
  }
  if (nodes.length === 0) {
    // 读不到树时不能宣布结束：可能只是 dump 失败，广告还在播
    return false;
  }
  if (adStillOpen(nodes) || pageLooksLikeWebAd(nodes)) {
    return false;
  }
  return true;
}
