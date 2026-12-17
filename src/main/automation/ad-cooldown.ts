/**
 * 连续看广告时的冷却提示。
 *
 * 看完一支马上再看，商店或轮盘会弹出：
 * 「免費獎勵影片無法連續觀看。請在15秒後再試一次。」
 * 秒数不固定。等了几秒再看，提示可能已经变成 10 秒、8 秒。
 * 这时还没进入广告，要点「确认」，再按提示里的秒数等完，然后重新点观看。
 */

import type { UiNode } from "../../shared/api";
import type { Logger } from "../core/logger";
import type { TapPurpose } from "../safety/vote-guard";
import { hanTest } from "../text/han";

/** 从界面上读到的冷却 */
export interface AdCooldown {
  /** 提示里写的剩余秒数。读不到数字时按 15 秒 */
  seconds: number;
  /** 「确认」按钮。没有单独按钮时为 null */
  confirm: UiNode | null;
}

/** 点确认、等待时用到的能力 */
export interface CooldownActions {
  humanTap: (x: number, y: number, purpose: TapPurpose) => Promise<boolean>;
  humanPause: (ms?: number) => Promise<boolean>;
  isStopped: () => boolean;
  logger: Logger;
  onStatus?: (message: string) => void;
}

/** 连续观看被拦住时会出现的句子。单独的「再试一次」不够，避免把别的按钮认成冷却 */
const COOLDOWN_PATTERN = /連續觀看|连续观看|獎勵影片|奖励影片|無法連續|无法连续/;

/**
 * 今天的广告额度用完。
 * 简体、繁体都认。必须带「没有更多」或「今天…没有…广告」，
 * 不能把「无法连续观看」认成额度用完。
 */
const NO_MORE_AD_PATTERN =
  /(?:今天|今日).{0,16}(?:沒有|没有).{0,10}(?:廣告|广告)|(?:沒有|没有)更多.{0,8}(?:廣告|广告)/;

/** 进度条上的备注。这一阶段到此结束，后面的阶段继续 */
export const NO_MORE_ADS_STATUS = "备注：今天没有更多广告，这一阶段结束";

/** 交给任务结果的说明，会带上阶段名称 */
export const NO_MORE_ADS_NOTICE = "今天没有更多广告可以看了";

/** 确认按钮的短文字。长句子里夹着「确认」不算按钮 */
const CONFIRM_PATTERN = /^(确认|確認|确定|確定|ok|confirm)$/i;

/** 今天没有更多广告时，弹窗上的确认按钮。没有按钮时 confirm 为 null */
export interface NoMoreAds {
  confirm: UiNode | null;
}

/** 弹窗上的确认。冷却提示和额度用完都是这一颗 */
function findConfirm(nodes: UiNode[]): UiNode | null {
  return (
    nodes.find((node) => hanTest(CONFIRM_PATTERN, node.text.trim()) || hanTest(CONFIRM_PATTERN, node.desc.trim())) ??
    nodes.find((node) => node.text.trim().length <= 6 && hanTest(/确认|确定/, node.text)) ??
    null
  );
}

/**
 * 从当前界面判断是不是「请过几秒再看」的提示。
 * 不是这种弹窗就返回 null，调用方按正常进广告处理。
 */
export function readAdCooldown(nodes: UiNode[]): AdCooldown | null {
  const blob = nodes.map((node) => `${node.text} ${node.desc}`).join("\n");
  if (!hanTest(COOLDOWN_PATTERN, blob)) {
    return null;
  }

  const matched = blob.match(/(\d{1,2})\s*秒/) ?? blob.match(/(\d{1,2})\s*seconds?/i);
  const parsed = matched ? Number(matched[1]) : 15;
  // 提示最多几十秒。读到 0 或特别大的数，就按常见的 15 秒
  const seconds = parsed >= 1 && parsed <= 45 ? parsed : 15;
  return { seconds, confirm: findConfirm(nodes) };
}

/**
 * 是不是「今天没有更多广告可以观看了」。
 * 不是这句就返回 null。商店列表里的「看广告」入口不会命中。
 */
export function readNoMoreAds(nodes: UiNode[]): NoMoreAds | null {
  const blob = nodes.map((node) => `${node.text} ${node.desc}`).join("\n");
  if (!hanTest(NO_MORE_AD_PATTERN, blob)) {
    return null;
  }
  return { confirm: findConfirm(nodes) };
}

/**
 * 如果冷却弹窗还在，点确认并等提示里的秒数。
 *
 * @returns none 没有这层限制；waited 已经点过确认并等完；aborted 用户中止
 */
export async function dismissAdCooldown(
  nodes: UiNode[],
  actions: CooldownActions,
): Promise<"none" | "waited" | "aborted"> {
  const cooldown = readAdCooldown(nodes);
  if (!cooldown) {
    return "none";
  }
  if (actions.isStopped()) {
    return "aborted";
  }

  actions.logger.info("ad", "连续观看被拦住，还没进入广告", { seconds: cooldown.seconds });
  actions.onStatus?.(`连续观看被拦住，等 ${cooldown.seconds} 秒后再试`);

  if (cooldown.confirm) {
    const x = Math.round(cooldown.confirm.x + cooldown.confirm.width / 2);
    const y = Math.round(cooldown.confirm.y + cooldown.confirm.height / 2);
    actions.logger.info("ad", "点击确认，按提示等待", { x, y, seconds: cooldown.seconds });
    if (!(await actions.humanTap(x, y, "dismiss-popup"))) {
      return "aborted";
    }
  } else {
    actions.logger.warn("ad", "看到冷却提示，但没有确认按钮，仍按秒数等待");
  }

  // 多等 1 秒，避免刚到点就再点，提示又弹出来
  const waitMs = cooldown.seconds * 1000 + 1_000;
  if (!(await actions.humanPause(waitMs))) {
    return "aborted";
  }
  return "waited";
}

/**
 * 额度用完的弹窗。点确认，结束这一阶段，不要再点观看，也不要当成已经进入广告。
 *
 * @returns none 没有这句；exhausted 已点确认，调用方应结束本阶段；aborted 用户中止
 */
export async function dismissNoMoreAds(
  nodes: UiNode[],
  actions: CooldownActions,
): Promise<"none" | "exhausted" | "aborted"> {
  const limit = readNoMoreAds(nodes);
  if (!limit) {
    return "none";
  }
  if (actions.isStopped()) {
    return "aborted";
  }

  actions.logger.info("ad", "今天没有更多广告，结束这一阶段");
  actions.onStatus?.(NO_MORE_ADS_STATUS);

  if (limit.confirm) {
    const x = Math.round(limit.confirm.x + limit.confirm.width / 2);
    const y = Math.round(limit.confirm.y + limit.confirm.height / 2);
    actions.logger.info("ad", "点击确认，结束这一阶段", { x, y });
    if (!(await actions.humanTap(x, y, "dismiss-popup"))) {
      return "aborted";
    }
  } else {
    actions.logger.warn("ad", "看到没有更多广告，但没有确认按钮，仍结束这一阶段");
  }

  if (!(await actions.humanPause(800))) {
    return "aborted";
  }
  return "exhausted";
}
