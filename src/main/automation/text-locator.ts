/**
 * 固定文字按钮的分层定位。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么要有这个模块（用户 2026-12-22 反馈）
 *
 * 日常任务（非广告部分）原来全靠 findByText 在控件树里做「包含匹配」。
 * 首页轮播图的宣传文案（「观看广告再抽一次！」「限時領取」之类）同样
 * 包含关键字，于是经常命中轮播 banner：点了没反应、页面不动，
 * 再重试、再误点，一轮白白烧掉十几秒。
 *
 * 按钮文字是固定不变的，所以改成三层定位：
 *   1. DOM 严格匹配（本文件 findButtonByText）——精确等于 > 包含命中，
 *      clickable / 短文案 / 有资源 id 加分，轮播长文案被扣分挡掉；
 *      零成本，仍是主路。
 *   2. 截图模板匹配（text-template.ts）——把固定按钮抠成小图放
 *      img/text-btns，DOM 失败时按像素找，离线毫秒级、不花 token。
 *   3. 视觉模型兜底（ai-decider.locateTextWithVision）——只有前两层
 *      都失败才截图问模型要坐标，调用量比「全走模型」低一个数量级。
 *
 * 广告链路不用这里：广告页控件树本来就不可靠，走 ad-handler 自己的三层。
 * ═══════════════════════════════════════════════════════════════════════════
 */

import type { UiNode } from "../../shared/api";
import { foldHan } from "../text/han";
import { nodeCenter } from "./ad-handler";

/**
 * 文案比关键字多出超过这个长度就按宣传语降权。
 * 真机按钮常见进度后缀（「观看广告获取游戏券 (0/10)」多出 7 字符），
 * 宣传语则把关键字埋在十几十字的长句里，用「超出量」比绝对长度公平。
 */
const TEXT_EXCESS_MAX = 8;

export interface TextMatchOptions {
  /**
   * 命中阈值。低于该分数的候选视为「不像按钮」。
   * 默认 40：精确匹配或 clickable+短文案 单独过线；
   * 「包含命中 + 长文案 + 不可点」的轮播 banner 约 0~15 分，被挡住。
   */
  minScore?: number;
}

export interface TextHit {
  node: UiNode;
  score: number;
  /** 命中说明，写日志用 */
  why: string;
}

/** 折简后完全等于关键字（忽略空格差异） */
function softEq(a: string, b: string): boolean {
  return a.replace(/\s+/g, "") === b.replace(/\s+/g, "");
}

/**
 * 给一个节点按关键字打分。
 *
 * 打分构成（经验值，真机轮播误导案例都能挡住）：
 *   +45 text 精确等于关键字（简繁折叠后）
 *   +30 desc 精确等于关键字
 *   +20 text 包含关键字
 *   +12 desc 包含关键字
 *   +25 clickable=true（轮播图片节点通常不可点）
 *   +10 enabled
 *   +15 文案只比关键字多出 ≤ TEXT_EXCESS_MAX（按钮常见进度后缀）
 *   +8  有 resource-id（真按钮多数带 id，banner 是 ImageView 居多无 id）
 *   -18 文案远超关键字（宣传语即便可点也强降权）
 */
function scoreNode(node: UiNode, keywords: string[]): { score: number; why: string } | null {
  const text = foldHan(node.text).trim();
  const desc = foldHan(node.desc).trim();
  let matched: { points: number; via: string; keyword: string } | null = null;

  for (const rawKeyword of keywords) {
    const keyword = foldHan(rawKeyword).trim();
    if (!keyword) {
      continue;
    }
    let points = 0;
    let via = "";
    if (text && softEq(text, keyword)) {
      points = 45;
      via = "text精确";
    } else if (desc && softEq(desc, keyword)) {
      points = 30;
      via = "desc精确";
    } else if (text.includes(keyword)) {
      points = 20;
      via = "text包含";
    } else if (desc.includes(keyword)) {
      points = 12;
      via = "desc包含";
    }
    if (points > 0 && (!matched || points > matched.points)) {
      matched = { points, via, keyword };
    }
  }
  if (!matched) {
    return null;
  }

  let score = matched.points;
  if (node.clickable) {
    score += 25;
  }
  if (node.enabled) {
    score += 10;
  }
  const shown = text || desc;
  // 相对长度闸：按钮 = 关键字 + 短后缀；宣传语 = 关键字被埋在长句里
  const excess = shown.length - matched.keyword.length;
  if (excess <= TEXT_EXCESS_MAX) {
    score += 15;
  } else {
    score -= 18;
  }
  if (node.resourceId) {
    score += 8;
  }
  return { score, why: `${matched.via} excess=${excess}${node.clickable ? " clickable" : ""}` };
}

/**
 * 第 1 层：在控件树里按「按钮化打分」找固定文字节点。
 *
 * @returns 得分最高且过线的节点；没有返回 null（调用方降级到模板/模型层）
 */
export function findButtonByText(
  nodes: UiNode[],
  keywords: string[],
  opts: TextMatchOptions = {},
): TextHit | null {
  const minScore = opts.minScore ?? 40;
  let best: TextHit | null = null;
  for (const node of nodes) {
    const scored = scoreNode(node, keywords);
    if (!scored) {
      continue;
    }
    if (scored.score < minScore) {
      continue;
    }
    if (!best || scored.score > best.score) {
      best = { node, score: scored.score, why: scored.why };
    }
  }
  return best;
}

/** 命中节点的中心点（对上层隐藏 node 细节） */
export function hitCenter(hit: TextHit): { x: number; y: number } {
  return nodeCenter(hit.node);
}
