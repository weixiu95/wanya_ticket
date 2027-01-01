/**
 * IdolChamp「明星捐赠」独立任务。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么单独一个文件
 *
 * 旧版捐赠流程混在 idolchamp-skills.ts 里，依赖 UI 树、粉色卡片像素规则和
 * 一堆零散的模型兜底，在真机上先后暴露出这些问题：
 *   - 首页有轮播动画，uiautomator dump 必报 could not get idle state，流程空转；
 *   - 粉色卡片规则会把别的粉色块认成入口，找不到时干等；
 *   - 模型返回的是整屏像素坐标，没有归一化，也没有框体合理性校验，
 *     目标不在屏幕上时模型偶尔会编一个坐标，点下去就点错；
 *   - 输入框没核对是否真的填进去了，读星数字读错也不知道。
 *
 * 所以整套删掉，按在真机上跑通过的方案重写为这一个独立模块：
 *
 *   1. 每一步都先截图，统一把整屏截图交给配置好的视觉大模型；
 *   2. 每次只问一个目标，提示词要求返回 0~1000 归一化包围框；
 *   3. 结果做三道过滤：坐标裁剪到 0~1000、框高不超过屏高 11%（挡掉整块卡片
 *      这类大框）、文字经「简转繁归一 + 模糊匹配」后与目标一致；
 *   4. 详情页优先用原生控件树的精确 bounds（有刚删掉的旧缓存风险，这里
 *      每次都是新 dump 文件名），控件树读不到文字（首页动画页）才走视觉；
 *      视觉命中后再裁剪命中框附近的小图让模型复核一次，防止编造坐标；
 *   5. 浏览器/原生控件文字全部走 han.ts 的简繁折叠，关键字只写简体也能
 *      命中繁体界面（「明星捐贈」「貢獻」「確認」等）；
 *   6. 每步节奏：每个动作后随机 0.5~1.5 秒，累计 8~15 个动作插入一次
 *      2~7 秒长停顿，比旧版 0.5~3 秒 / 6~15 秒快很多；
 *   7. 捐赠确认后校验余额，再按返回键回到首页并一直下滑到顶部
 *      （顶部出现「今日任務」），整个流程才算结束。
 *
 * ══ 流程 ══
 *   首页一直上滑 → 看到「明星捐赠」→ 点第一张专区卡片进入详情页
 *   → 上滑到「我的 CHAMSIM」→ 读黄星数量 → 向下取整到 5 的倍数（不足 5 结束）
 *   → 点输入框填入数量并核对 → 点「貢獻」大按钮 → 等不可回收确认弹窗 → 点「確認」
 *   → 校验余额 → 返回首页并下滑到顶部
 *
 * ══ 红线 ══
 * 每次点击仍带 TapPurpose 由 adb 驱动层校验；目标文字命中投票关键词的点击
 * 一律拒绝。本模块不做任何投票相关操作。
 */

import { nativeImage } from "electron";
import type { UiNode } from "../../shared/api";
import type { AiConfig } from "../ai/config-store";
import type { Logger } from "../core/logger";
import type { AdbDriver } from "../device/adb";
import type { TapPurpose } from "../safety/vote-guard";
import { callVision } from "../ai/llm-client";
import { parseUiTree } from "../device/ui-parser";
import { foldHan } from "../text/han";
import { cropImage, encodePngRgba, type RgbaImage } from "./image-util";
import { decodePngRgba } from "./play-badge";

/* -------------------------------------------------------------------------- */
/*                              对外类型与依赖                                 */
/* -------------------------------------------------------------------------- */

/** 运行结果，字段与其它技能保持一致 */
export interface DonationResult {
  /** 完成次数（完成一笔捐赠为 1，黄星不足 5 为 0） */
  completed: number;
  /** 获得的心数：捐赠只消耗黄星，固定为 0 */
  gained: number;
  /** 是否被用户停止 */
  aborted: boolean;
  /** 失败原因 */
  errorMessage?: string;
  /** 提前结束的说明（例如黄星不足 5 颗），不算失败 */
  notice?: string;
}

/** 明星捐赠所需的运行依赖 */
export interface DonationSkillDeps {
  /** adb 驱动 */
  driver: AdbDriver;
  /** 设备序列号 */
  serial: string;
  /** 日志器 */
  logger: Logger;
  /** 抓取当前界面 UI 树 XML，失败时抛错 */
  dumpUiXml: (timeoutMs?: number) => Promise<string>;
  /** 抓取当前屏幕 PNG 截图 */
  screenshot: () => Promise<Buffer>;
  /** 读取当前配置的大模型；未配置返回 null */
  loadAiConfig: () => AiConfig | null;
  /** 是否已请求停止 */
  isStopped: () => boolean;
  /** 进度回调，stage 顺序与界面时间线一致 */
  onProgress?: (stage: string, current: number, total: number, message: string) => void;
}

/** 截图上的一块命中 */
export interface DonationHit {
  /** 界面上的实际文字 */
  text: string;
  /** 与目标文字的相似度 0~1 */
  score: number;
  /** 归一化后是否与目标完全相等 */
  exact: boolean;
  /** 归一化包围框 [x1,y1,x2,y2]，坐标范围 0~1000 */
  box: [number, number, number, number];
  /** 来源：视觉模型返回 / 控件树 */
  source: "vlm" | "ui";
}

/* -------------------------------------------------------------------------- */
/*                            纯逻辑：文字归并与匹配                             */
/* -------------------------------------------------------------------------- */

/**
 * 统一文字写法：繁体折简体、转小写、去掉空白和标点，只保留汉字/字母/数字。
 * 模型返回的「明星捐贈」「輸入 Star CHAMSIM」和关键字「明星捐赠」等
 * 归一化后可以逐字比较。
 */
export function normalizeText(value: string): string {
  if (!value) {
    return "";
  }
  return foldHan(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/** 最长公共子序列长度，用来算两段文字的相似度比例 */
function lcsLength(a: string, b: string): number {
  const left = Array.from(a);
  const right = Array.from(b);
  const rows = left.length + 1;
  const cols = right.length + 1;
  const dp: number[] = new Array<number>(cols).fill(0);
  for (let i = 1; i < rows; i += 1) {
    let diagonal = 0;
    for (let j = 1; j < cols; j += 1) {
      const prev = dp[j] ?? 0;
      if (left[i - 1] === right[j - 1]) {
        dp[j] = diagonal + 1;
      } else {
        dp[j] = Math.max(prev, dp[j - 1] ?? 0);
      }
      diagonal = prev;
    }
  }
  return dp[cols - 1] ?? 0;
}

/**
 * 两段文字的相似度 0~1。
 * 归一后完全相同 → 1；包含关系 → 0.9 以上；否则用滑窗 + 公共子序列比值。
 * 「明星捐贈」和「明星捐赠」归一后相等；「貢獻者」只是包含「貢獻」，不算完全相等。
 */
export function textMatchScore(a: string, b: string): number {
  const left = normalizeText(a);
  const right = normalizeText(b);
  if (!left || !right) {
    return 0;
  }
  if (left === right) {
    return 1;
  }
  const [short, long] = left.length <= right.length ? [left, right] : [right, left];
  if (long.includes(short)) {
    return 0.9 + 0.09 * (short.length / long.length);
  }
  const ratio = (x: string, y: string): number => {
    const total = Array.from(x).length + Array.from(y).length;
    if (total === 0) {
      return 0;
    }
    return (2 * lcsLength(x, y)) / total;
  };
  let best = ratio(short, long);
  const shortLen = Array.from(short).length;
  const longChars = Array.from(long);
  for (let start = 0; start + shortLen <= longChars.length; start += 1) {
    best = Math.max(best, ratio(short, longChars.slice(start, start + shortLen).join("")));
  }
  return best;
}

/**
 * 黄星数量向下取成 5 的倍数。
 * 6 颗填 5，20 颗填 20，23 颗填 20。不足 5 颗返回 0，不能捐。
 */
export function toDonationAmount(stars: number): number {
  if (!Number.isFinite(stars) || stars < 5) {
    return 0;
  }
  return Math.floor(stars / 5) * 5;
}

/* -------------------------------------------------------------------------- */
/*                            纯逻辑：模型回复解析                              */
/* -------------------------------------------------------------------------- */

/** 去掉 markdown 围栏，找到第一个能解析成功的 JSON 值（数组或对象） */
export function parseJsonLoose(text: string): unknown {
  if (!text) {
    return null;
  }
  const stripped = text.replace(/```(?:json)?\s*([\s\S]*?)```/gi, "$1").trim();
  const tries: string[] = [stripped, ...balancedCandidates(stripped)];
  for (const candidate of tries) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // 继续尝试下一个候选
    }
  }
  return null;
}

/** 从一段文字里扫描出平衡的 {...} / [...] 片段（忽略字符串里的括号） */
function balancedCandidates(text: string): string[] {
  const out: string[] = [];
  const openers = new Set(["{", "["]);
  for (let start = 0; start < text.length; start += 1) {
    const first = text[start];
    if (!first || !openers.has(first)) {
      continue;
    }
    const stack: string[] = [first];
    let inString = false;
    let escaped = false;
    for (let index = start + 1; index < text.length; index += 1) {
      const ch = text[index] ?? "";
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{" || ch === "[") {
        stack.push(ch);
      } else if (ch === "}" || ch === "]") {
        const top = stack[stack.length - 1];
        if ((ch === "}" && top === "{") || (ch === "]" && top === "[")) {
          stack.pop();
          if (stack.length === 0) {
            out.push(text.slice(start, index + 1));
            break;
          }
        } else {
          break;
        }
      }
    }
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampCoordinate(value: number): number {
  if (!Number.isFinite(value)) {
    return NaN;
  }
  return Math.max(0, Math.min(1000, value));
}

/**
 * 解析模型对「查找目标文字」的回复，过滤掉不合理的命中。
 *
 * 规则与真机脚本一致：
 *   - 归一化坐标 0~1000，越界裁剪；
 *   - 框高 <= 110（千分比，约屏高 11%），大框直接丢弃（整块卡片/段落描述不是一行字）；
 *   - 框宽 >= 8；
 *   - 文字必须与目标足够相似（默认 0.8），并给出是否完全相等（exact）。
 *     只允许完全相等时，可挡住「貢獻者」被当成「貢獻」这类子串误命中。
 */
export function parseLocateHits(reply: string, target: string, minScore = 0.8): DonationHit[] {
  const parsed = parseJsonLoose(reply);
  if (parsed === null) {
    return [];
  }
  let items: unknown[] = [];
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (isRecord(parsed)) {
    if (parsed.found === false) {
      return [];
    }
    const nested = parsed.items ?? parsed.results;
    items = Array.isArray(nested) ? nested : [parsed];
  } else {
    return [];
  }

  const hits: DonationHit[] = [];
  for (const item of items) {
    if (!isRecord(item)) {
      continue;
    }
    const rawBox = item.box;
    if (!Array.isArray(rawBox) || rawBox.length !== 4) {
      continue;
    }
    const raw = rawBox.map((value) => Number(value));
    if (raw.some((value) => !Number.isFinite(value))) {
      continue;
    }
    const xa = clampCoordinate(raw[0] ?? NaN);
    const ya = clampCoordinate(raw[1] ?? NaN);
    const xb = clampCoordinate(raw[2] ?? NaN);
    const yb = clampCoordinate(raw[3] ?? NaN);
    const x1 = Math.min(xa, xb);
    const x2 = Math.max(xa, xb);
    const y1 = Math.min(ya, yb);
    const y2 = Math.max(ya, yb);
    if (x2 - x1 < 1 || y2 - y1 < 1) {
      continue;
    }
    if (y2 - y1 > 110 || x2 - x1 < 8) {
      continue;
    }
    const text = typeof item.text === "string" ? item.text : "";
    const score = textMatchScore(text || target, target);
    if (score < minScore) {
      continue;
    }
    hits.push({
      text: text || target,
      score,
      exact: normalizeText(text) === normalizeText(target),
      box: [x1, y1, x2, y2],
      source: "vlm",
    });
  }
  hits.sort((left, right) => right.score - left.score);
  return hits;
}

/** 解析语义定位的回复：{found, title, center, box}，也兼容直接返回 [x, y] */
export function parseSemanticCenter(
  reply: string,
): { cx: number; cy: number; box: [number, number, number, number] | null; title: string } | null {
  const parsed = parseJsonLoose(reply);
  if (!parsed) {
    return null;
  }
  if (Array.isArray(parsed) && parsed.length === 2) {
    const cx = Number(parsed[0]);
    const cy = Number(parsed[1]);
    if (Number.isFinite(cx) && Number.isFinite(cy)) {
      return { cx: clampCoordinate(cx), cy: clampCoordinate(cy), box: null, title: "" };
    }
    return null;
  }
  if (!isRecord(parsed) || parsed.found === false) {
    return null;
  }
  const center = parsed.center;
  if (!Array.isArray(center) || center.length !== 2) {
    return null;
  }
  const cx = Number(center[0]);
  const cy = Number(center[1]);
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) {
    return null;
  }
  let box: [number, number, number, number] | null = null;
  const rawBox = parsed.box;
  if (Array.isArray(rawBox) && rawBox.length === 4) {
    const values = rawBox.map((value) => clampCoordinate(Number(value)));
    if (values.every((value) => Number.isFinite(value))) {
      const [x1, y1, x2, y2] = values as [number, number, number, number];
      box = [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
    }
  }
  return {
    cx: clampCoordinate(cx),
    cy: clampCoordinate(cy),
    box,
    title: typeof parsed.title === "string" ? parsed.title : "",
  };
}

/** 从读数回复里取第一个整数；没有返回 null */
export function parseNumberReply(reply: string): number | null {
  const match = reply.match(/-?\d+/);
  if (!match?.[0]) {
    return null;
  }
  const value = Number(match[0]);
  return Number.isFinite(value) ? value : null;
}

/** 裁剪复核的「是不是看到了这几个字」回复 */
export function parseYesReply(reply: string): boolean {
  const parsed = parseJsonLoose(reply);
  if (isRecord(parsed)) {
    return parsed.yes === true;
  }
  const trimmed = reply.trim().toLowerCase();
  return trimmed === "yes" || trimmed === "true" || trimmed.startsWith("是");
}

/* -------------------------------------------------------------------------- */
/*                      纯逻辑：控件树匹配 / 图像差异                           */
/* -------------------------------------------------------------------------- */

/** 把控件节点矩形换算成 0~1000 归一化框，越界丢弃 */
export function nodeBox(node: UiNode, screenWidth: number, screenHeight: number): DonationHit["box"] | null {
  if (screenWidth <= 0 || screenHeight <= 0 || node.width <= 0 || node.height <= 0) {
    return null;
  }
  const x1 = clampCoordinate((node.x / screenWidth) * 1000);
  const y1 = clampCoordinate((node.y / screenHeight) * 1000);
  const x2 = clampCoordinate(((node.x + node.width) / screenWidth) * 1000);
  const y2 = clampCoordinate(((node.y + node.height) / screenHeight) * 1000);
  if (![x1, y1, x2, y2].every((value) => Number.isFinite(value)) || x2 - x1 < 1 || y2 - y1 < 1) {
    return null;
  }
  return [x1, y1, x2, y2];
}

/**
 * 在控件树里按「简繁归一 + 模糊匹配」找文字匹配的控件。
 * 与视觉通道返回同一种结构，方便调用方统一处理。
 */
export function matchUiNodes(
  nodes: UiNode[],
  target: string,
  minScore: number,
  screenWidth: number,
  screenHeight: number,
): DonationHit[] {
  const hits: DonationHit[] = [];
  for (const node of nodes) {
    if (!node.text && !node.desc) {
      continue;
    }
    const textScore = textMatchScore(node.text, target);
    const descScore = textMatchScore(node.desc, target);
    const score = Math.max(textScore, descScore);
    if (score < minScore) {
      continue;
    }
    const label = textScore >= descScore ? node.text : node.desc;
    const box = nodeBox(node, screenWidth, screenHeight);
    if (!box) {
      continue;
    }
    hits.push({
      text: label,
      score,
      exact: normalizeText(label) === normalizeText(target),
      box,
      source: "ui",
    });
  }
  hits.sort((left, right) => right.score - left.score);
  return hits;
}

/** 归一化框宽度（千分比） */
export function boxWidth(hit: DonationHit): number {
  return hit.box[2] - hit.box[0];
}

/** 归一化框高度（千分比） */
export function boxHeight(hit: DonationHit): number {
  return hit.box[3] - hit.box[1];
}

/** 归一化框中心 */
export function boxCenter(hit: DonationHit): { x: number; y: number } {
  return { x: (hit.box[0] + hit.box[2]) / 2, y: (hit.box[1] + hit.box[3]) / 2 };
}

/**
 * 首页顶部内容带（y 54%~75%，「今日任務」区域）的平均像素差，0~255。
 * 用来判断「再往下拖一屏画面没变」= 已经滚到首页顶部。
 * 顶部的轮播 Banner 不在这个带里，不会因为轮播动画误判。
 */
export function contentBandDifference(previous: RgbaImage, current: RgbaImage): number {
  if (previous.width !== current.width || previous.height !== current.height) {
    return 255;
  }
  const yStart = Math.round(previous.height * 0.54);
  const yEnd = Math.round(previous.height * 0.75);
  const step = 12;
  let sum = 0;
  let count = 0;
  for (let y = yStart; y < yEnd; y += step) {
    for (let x = 0; x < previous.width; x += step) {
      const index = (y * previous.width + x) * 4;
      const left =
        ((previous.data[index] ?? 0) + (previous.data[index + 1] ?? 0) + (previous.data[index + 2] ?? 0)) / 3;
      const right =
        ((current.data[index] ?? 0) + (current.data[index + 1] ?? 0) + (current.data[index + 2] ?? 0)) / 3;
      sum += Math.abs(left - right);
      count += 1;
    }
  }
  return count === 0 ? 0 : sum / count;
}

/* -------------------------------------------------------------------------- */
/*                              提示词                                          */
/* -------------------------------------------------------------------------- */

const DONATION_SYSTEM_PROMPT =
  "你是手机界面文字识别助手，只根据给出的手机截图做判断，只输出 JSON，不要输出解释或 Markdown 代码块。";

function buildLocatePrompt(target: string): string {
  return (
    `你是手机界面文字识别助手。这是一张手机 App 截图。\n` +
    `请在截图中查找目标文字：${target}\n` +
    "（界面中该文字可能以简体或繁体出现，忽略空格、全角半角与标点差异，允许模糊匹配；" +
    "同一文字出现多次时都要列出，例如页面小标题和按钮。）\n\n" +
    "只输出一个 JSON 数组，不要输出解释或 Markdown 代码块。数组元素格式：\n" +
    '{"text": "截图中实际出现的文字", "box": [x1, y1, x2, y2]}\n' +
    "box 为该文字在图片中的包围框，采用 0~1000 归一化坐标（图片左上角 (0,0)，右下角 (1000,1000)）。\n" +
    "如果截图中根本没有出现该文字，必须输出 []，严禁猜测或编造坐标。"
  );
}

const SEMANTIC_CENTER_PROMPT = `这张手机截图里，{desc}。请返回这张卡片可点击区域的中心点和外框，只输出 JSON：{"center": [x, y], "box": [x1, y1, x2, y2]}，坐标采用 0~1000 归一化（左上角 (0,0)，右下角 (1000,1000)）；找不到输出 {}。`;

const READ_NUMBER_PROMPT =
  "图中有一个黄色五角星图标。请读出这个五角星图标右侧紧挨着的黑色数字是几。只回复这个阿拉伯数字本身，不要输出任何其他文字。";

const READ_INPUT_VALUE_PROMPT =
  "图中是一个手机界面的输入框。请读出输入框里当前显示的数字是几。只回复这个阿拉伯数字本身，不要输出任何其他文字。";

function buildVerifyPrompt(target: string): string {
  return (
    `这是一张界面小截图。图中是否清晰出现文字「${target}」（简体或繁体均可）？` +
    '只输出 JSON：{"yes": true} 或 {"yes": false}'
  );
}

const DIALOG_TEXT = "參與後不可回收您的CHAMSIM";
const BLOCK_TEXTS = ["今天沒有更多廣告可以觀看了", "免費獎勵影片無法連續觀看"];
/** 捐赠活动结束标记：详情页出现「已結束」说明该专区已截止，贡献按钮点了没反应 */
const ENDED_TEXT = "已結束";

/**
 * 弹窗锚点校验：模糊匹配（LCS 滑窗）会把「我的 CHAMSIM」对
 * 「參與後不可回收您的CHAMSIM」打到 0.889 分（2026-12-31 模拟器实测误判），
 * 因此命中文字必须真的包含锚点原文才算弹窗出现。
 */
export function hasDialogAnchor(label: string, anchor: string): boolean {
  const text = normalizeText(label);
  const needle = normalizeText(anchor);
  return needle !== "" && text.includes(needle);
}

/**
 * 弹窗判定的兜底短语。
 *
 * ══ 真机实测（2027-01-02 用户另一台电脑，捐赠没捐出去）══
 * 点貢獻后控件树里弹窗文案 hits:1 明明存在，但整句锚点
 * 「參與後不可回收您的CHAMSIM」被 TextView 截断/拆节点后
 * 过不了「完整包含」校验 → 弹窗判「没出现」；同一帧背景里
 * 截止日期行「…(KST) 已結束」命中结束判据 → 误报活动结束跳过，
 * 黄星根本没捐。核心短语「不可回收」足够独特（背景/按钮/
 * 标题都不会出现），截断也大概率保留前半句，用它兜底。
 */
const DIALOG_FALLBACK_FRAGMENT = "不可回收";

/**
 * 弹窗是否算出现：整句锚点命中，或任一原始命中含核心短语。
 * 返回命中的原始文字（用于日志），没命中返回 null。
 */
export function pickDialogHit(
  rawHits: { text: string }[],
  anchor: string,
): { text: string; via: "anchor" | "fragment" } | null {
  for (const hit of rawHits) {
    if (hasDialogAnchor(hit.text, anchor)) {
      return { text: hit.text, via: "anchor" };
    }
  }
  const fragment = normalizeText(DIALOG_FALLBACK_FRAGMENT);
  for (const hit of rawHits) {
    if (normalizeText(hit.text).includes(fragment)) {
      return { text: hit.text, via: "fragment" };
    }
  }
  return null;
}
/**
 * 详情页里文字恰为「貢獻」的节点有两个，必须选对：
 * - 板块标题「貢獻」：横贯整行（宽=屏宽），但很扁（高约 74px@2400）。
 * - 真正的贡献按钮：宽约 0.84×屏宽，明显更高（高约 143px@2400）。
 *
 * ══ 真机取证（2027-01-02，MuMu 手动复现）══
 * 旧代码按「最宽」选，命中板块标题（点在输入框上），弹窗永不出现，
 * 再被背景日期行「…(KST) 已結束」误判活动结束 → 黄星没捐出去。
 * 手动点真按钮（中心 y≈1535）弹窗立刻出现。判据改用「高度」：
 * 真按钮高度约为标题的 2 倍，用 height ≥ 5% 屏高筛掉扁标题行。
 * 找不到按钮形态时退回最宽候选（兼容只露出标题的极端滚动位置）。
 */
export function pickContributeButton(
  nodes: UiNode[],
  screenWidth: number,
  screenHeight: number,
): UiNode | null {
  const candidates = nodes.filter(
    (node) =>
      normalizeText(node.text) === "贡献" &&
      node.width >= screenWidth * 0.45 &&
      node.height > 0,
  );
  if (candidates.length === 0) {
    return null;
  }
  const buttonLike = candidates.filter((node) => node.height >= screenHeight * 0.05);
  const pool = buttonLike.length > 0 ? buttonLike : candidates;
  return pool.reduce((best, current) => (current.height > best.height ? current : best));
}

/**
 * 活动已截止的铁证：贡献按钮位置（大块按钮形态）的文字变成「已結束」。
 * 进行中活动里日期行「2027.01.31 23:59:59(KST) 已結束」虽含「已結束」，
 * 但它是横贯整行的扁文字（高约 62px），不是按钮形态，不会命中此判据。
 * 因此用它定罪「活动结束」比背景日期行可靠得多。
 */
export function findEndedContributeButton(nodes: UiNode[], screenWidth: number, screenHeight: number): UiNode | null {
  const needle = normalizeText(ENDED_TEXT);
  const candidates = nodes.filter(
    (node) =>
      normalizeText(node.text).includes(needle) &&
      node.width >= screenWidth * 0.45 &&
      node.height >= screenHeight * 0.05,
  );
  return candidates[0] ?? null;
}
/** 投票关键词：本模块任何点击目标的文字命中这些词都拒绝 */
const VOTE_GUARD_PATTERN = /投票|投給|应援投票|應援投票|vote/i;

/* -------------------------------------------------------------------------- */
/*                              运行期辅助                                     */
/* -------------------------------------------------------------------------- */

class DonationStoppedError extends Error {
  constructor() {
    super("已请求停止");
    this.name = "DonationStoppedError";
  }
}

/**
 * 捐赠专区活动已结束（详情页带「已結束」标记）。
 * 这不是故障：run() 捕获后按正常结束处理（写 notice），避免整条队列被误中断。
 */
class DonationEndedError extends Error {
  constructor() {
    super("捐赠活动已结束");
    this.name = "DonationEndedError";
  }
}

/** 可中断等待：每 100ms 检查一次停止标记 */
function interruptibleDelay(ms: number, isStopped: () => boolean): Promise<boolean> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const tick = (): void => {
      if (isStopped()) {
        resolve(false);
        return;
      }
      const left = ms - (Date.now() - startedAt);
      if (left <= 0) {
        resolve(true);
        return;
      }
      setTimeout(tick, Math.min(100, left));
    };
    tick();
  });
}

/**
 * 明星捐赠自己的节奏控制器（与全局 HumanPacer 的节奏规则保持一致）：
 *   每个动作后随机 0.5~1.5 秒；
 *   累计 8~15 个动作插入一次 1.5~4.5 秒长停顿，然后计数清零重抽。
 * 单独保留是因为它接收动作回调，只统计捐赠流程里的点击/滑动/返回等动作。
 */
class DonationPacer {
  private actions = 0;
  private nextLongAt: number;

  constructor(private readonly rng: () => number = Math.random) {
    this.nextLongAt = 8 + Math.floor(this.rng() * 8);
  }

  async afterAction(label: string, isStopped: () => boolean, logger: Logger): Promise<void> {
    this.actions += 1;
    let pauseMs: number;
    if (this.actions >= this.nextLongAt) {
      // 用户统一节奏（2026-12-23）：长停顿 1.5~4.5 秒，与全局 HumanPacer 一致
      pauseMs = 1_500 + this.rng() * 3_000;
      logger.debug("skill", "捐赠长停顿", {
        label,
        actionCount: this.actions,
        pauseMs: Math.round(pauseMs),
      });
      this.actions = 0;
      this.nextLongAt = 8 + Math.floor(this.rng() * 8);
    } else {
      // 用户统一节奏：动作后 0.1~0.8 秒（旧值 0.5~1.5 秒偏慢，导致节点超时 10 秒）
      pauseMs = 100 + this.rng() * 700;
      logger.debug("skill", "捐赠动作停顿", {
        label,
        actionCount: this.actions,
        pauseMs: Math.round(pauseMs),
      });
    }
    if (!(await interruptibleDelay(pauseMs, isStopped))) {
      throw new DonationStoppedError();
    }
  }
}

interface Shot {
  png: Buffer;
  width: number;
  height: number;
}

/**
 * 把整屏截图缩到 540 宽 JPEG 再传给视觉模型。
 * 真机验证发现中转对 1.6MB 原图偶发长挂起，缩小后只有几十 KB，
 * 上传和模型处理都明显更快；模型仍能看清界面上的文字。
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
    // 不在 Electron 环境（例如单测）时退回原 PNG
  }
  return { data: png, mime: "image/png" };
}

function pngDimensions(png: Buffer): { width: number; height: number } | null {
  if (png.length < 24 || png[0] !== 0x89 || png[1] !== 0x50) {
    return null;
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width < 100 || height < 100) {
    return null;
  }
  return { width, height };
}

/** 裁一块 PNG 出来；解不开返回 null */
function cropPng(png: Buffer, x: number, y: number, width: number, height: number): Buffer | null {
  const image = decodePngRgba(png);
  if (!image) {
    return null;
  }
  const left = Math.max(0, Math.min(image.width - 1, Math.floor(x)));
  const top = Math.max(0, Math.min(image.height - 1, Math.floor(y)));
  const cropWidth = Math.max(1, Math.min(image.width - left, Math.round(width)));
  const cropHeight = Math.max(1, Math.min(image.height - top, Math.round(height)));
  return encodePngRgba(cropImage(image, left, top, cropWidth, cropHeight));
}

/* -------------------------------------------------------------------------- */
/*                              技能实现                                       */
/* -------------------------------------------------------------------------- */

/** 明星捐赠任务（IdolChamp 专区第三个任务） */
export class DonationSkill {
  private readonly deps: DonationSkillDeps;
  private readonly pacer: DonationPacer;
  private screenWidth = 1236;
  private screenHeight = 2664;

  constructor(deps: DonationSkillDeps) {
    this.deps = deps;
    this.pacer = new DonationPacer();
  }

  /**
   * 执行明星捐赠。
   * 数量不看任务次数，只看页面上「我的 CHAMSIM」当前的黄星数量。
   */
  async run(): Promise<DonationResult> {
    const { logger } = this.deps;
    const result: DonationResult = { completed: 0, gained: 0, aborted: false };
    logger.info("skill", "开始明星捐赠任务（独立视觉流程）");

    try {
      if (!this.deps.loadAiConfig()) {
        throw new Error("未配置视觉大模型，无法执行明星捐赠，请先在配置专区保存模型并测试连通");
      }
      if (this.deps.isStopped()) {
        throw new DonationStoppedError();
      }

      await this.stageFindSection();
      await this.stageOpenFirstCard();
      const area = await this.stageFindContribution();

      const before = await this.readBalance(area.shot, area.hit);
      this.deps.logger.info("skill", "当前 CHAMSIM 数量", { stars: before });
      const amount = toDonationAmount(before);

      if (amount < 5) {
        result.notice = "黄色星星不足 5 颗，明星捐赠这一阶段结束";
        this.deps.logger.info("skill", result.notice, { stars: before });
        this.deps.onProgress?.("done", 0, 1, result.notice);
        await this.returnHomeTopQuietly();
        return result;
      }

      this.deps.onProgress?.("ad", 0, 1, `黄星 ${before} 颗，填入 ${amount}`);
      const inputHit = await this.findInputHit(area.shot);
      if (!inputHit) {
        throw new Error("未找到「輸入 Star CHAMSIM」输入框");
      }
      const afterInputPng = await this.enterAmount(area.shot.png, amount, inputHit);

      this.deps.onProgress?.("reward", 0, 1, "点击贡献按钮");
      await this.stageClickContribute(afterInputPng);
      this.deps.onProgress?.("done", 0, 1, "等待不可回收确认弹窗");
      await this.stageConfirmDialog();

      result.completed = 1;
      this.deps.logger.info("skill", "捐赠已确认", { stars: before, amount });
      await this.stageVerify(before, amount);
      this.deps.onProgress?.("done", 1, 1, `已捐出 ${amount} 颗黄星`);

      // 返回首页顶部单独作为「回到首页」节点，不再并进「确认参与」
      this.deps.onProgress?.("home", 0, 1, "返回首页并回到顶部");
      await this.stageReturnHomeTop();
      this.deps.onProgress?.("home", 1, 1, `已捐出 ${amount} 颗黄星，已回到首页顶部`);
      this.deps.logger.info("skill", "明星捐赠完成", { stars: before, amount, expectedAfter: before - amount });
      return result;
    } catch (error) {
      if (error instanceof DonationStoppedError || this.deps.isStopped()) {
        result.aborted = true;
        return result;
      }
      // 活动已截止：本轮捐赠跳过即可，不算错误，不能连累后续任务节点
      if (error instanceof DonationEndedError) {
        result.notice = "当前捐赠专区活动已结束，本阶段跳过";
        this.deps.logger.info("skill", result.notice);
        this.deps.onProgress?.("done", 0, 1, result.notice);
        await this.returnHomeTopQuietly();
        return result;
      }
      result.errorMessage = error instanceof Error ? error.message : String(error);
      logger.error("skill", result.errorMessage);
      return result;
    }
  }

  /* ------------------------------ 基础动作 ------------------------------ */

  private async screenshot(): Promise<Shot> {
    const png = await this.deps.screenshot();
    const dims = pngDimensions(png);
    if (!dims) {
      throw new Error("截取的屏幕图片不合法，无法识别界面");
    }
    this.screenWidth = dims.width;
    this.screenHeight = dims.height;
    return { png, width: dims.width, height: dims.height };
  }

  private async wait(ms: number): Promise<void> {
    if (!(await interruptibleDelay(ms, this.deps.isStopped))) {
      throw new DonationStoppedError();
    }
  }

  /** 执行一个手机动作，动作后按捐赠节奏随机停顿 */
  private async act(label: string, action: () => Promise<void>): Promise<void> {
    if (this.deps.isStopped()) {
      throw new DonationStoppedError();
    }
    await action();
    await this.pacer.afterAction(label, this.deps.isStopped, this.deps.logger);
    if (this.deps.isStopped()) {
      throw new DonationStoppedError();
    }
  }

  /** 按用途点击屏幕坐标；命中投票语义的目标直接拒绝 */
  private async tapPoint(x: number, y: number, purpose: TapPurpose, label: string): Promise<void> {
    if (VOTE_GUARD_PATTERN.test(label)) {
      throw new Error(`拒绝点击疑似投票目标：${label}`);
    }
    const px = Math.round(Math.max(0, Math.min(this.screenWidth - 1, x)));
    const py = Math.round(Math.max(0, Math.min(this.screenHeight - 1, y)));
    this.deps.logger.info("skill", `点击${label}`, { x: px, y: py });
    await this.act(label, () => this.deps.driver.tap(this.deps.serial, px, py, purpose));
  }

  private async tapHit(hit: DonationHit, purpose: TapPurpose, label: string): Promise<void> {
    if (VOTE_GUARD_PATTERN.test(`${label} ${hit.text}`)) {
      throw new Error(`拒绝点击疑似投票目标：${label} / ${hit.text}`);
    }
    const center = boxCenter(hit);
    await this.tapPoint(
      (center.x / 1000) * this.screenWidth,
      (center.y / 1000) * this.screenHeight,
      purpose,
      label,
    );
  }

  private async swipeUp(label: string): Promise<void> {
    const x = Math.round(this.screenWidth * 0.5);
    const fromY = Math.round(this.screenHeight * 0.76);
    const toY = Math.round(this.screenHeight * 0.32);
    await this.act(label, () => this.deps.driver.swipe(this.deps.serial, x, fromY, x, toY, 380));
  }

  private async swipeDown(label: string): Promise<void> {
    const x = Math.round(this.screenWidth * 0.5);
    const fromY = Math.round(this.screenHeight * 0.30);
    const toY = Math.round(this.screenHeight * 0.72);
    await this.act(label, () => this.deps.driver.swipe(this.deps.serial, x, fromY, x, toY, 360));
  }

  /* --------------------------- 控件树 / 视觉识别 --------------------------- */

  /** 抓一次界面树；抓不到（首页动画页等）返回 null，交给视觉通道 */
  private async getUiNodes(): Promise<UiNode[] | null> {
    try {
      // 与其他节点技能一致用 6 秒短超时：动画页 dump 常挂死，
      // 默认 15 秒会把节点总时长拖过 10 秒（用户要求）
      const xml = await this.deps.dumpUiXml(6_000);
      if (!xml || !xml.trim()) {
        return null;
      }
      const tree = parseUiTree(xml);
      return tree.nodes.length > 0 ? tree.nodes : null;
    } catch (error) {
      this.deps.logger.debug("skill", "捐赠过程 UI 树抓取失败，改用视觉", {
        reason: error instanceof Error ? error.message.slice(0, 60) : String(error),
      });
      return null;
    }
  }

  /**
   * 向配置的视觉大模型发一次看图请求；未配置或失败返回 null。
   *
   * - maxTokens 给得比普通看图请求（300）宽：带思考过程的视觉模型（例如
   *   gemini 系列）会先把推理 token 算进 max_tokens，300 会在还没输出正文时
   *   就被 finish_reason=length 截断，表现为「模型返回内容为空」。
   * - 这个中转模型偶尔会卡住 30 秒不返回（实测同一张图、同一条提示词
   *   连续请求，有时 8 秒成功、有时直接挂死），所以失败会重试。
   */
  private async askVision(
    png: Buffer,
    prompt: string,
    options: { timeoutMs?: number; maxTokens?: number; attempts?: number } = {},
  ): Promise<string | null> {
    const config = this.deps.loadAiConfig();
    if (!config) {
      return null;
    }
    const timeoutMs = options.timeoutMs ?? 30_000;
    const maxTokens = options.maxTokens ?? 600;
    const attempts = Math.max(1, options.attempts ?? 2);
    const image = prepareVisionImage(png);
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (this.deps.isStopped()) {
        return null;
      }
      try {
        const result = await callVision(
          config,
          [
            { type: "text", text: prompt },
            {
              type: "image_url",
              image_url: { url: `data:${image.mime};base64,${image.data.toString("base64")}` },
            },
          ],
          this.deps.logger,
          timeoutMs,
          DONATION_SYSTEM_PROMPT,
          maxTokens,
        );
        if (result.ok && result.content.trim()) {
          return result.content;
        }
        this.deps.logger.warn("skill", "捐赠视觉识别失败", {
          reason: result.ok ? "模型回复为空" : result.reason,
          attempt,
          attempts,
        });
      } catch (error) {
        this.deps.logger.warn("skill", "捐赠视觉识别异常", {
          reason: error instanceof Error ? error.message.slice(0, 80) : String(error),
          attempt,
          attempts,
        });
      }
      if (attempt < attempts) {
        if (!(await interruptibleDelay(800, this.deps.isStopped))) {
          return null;
        }
      }
    }
    return null;
  }

  /**
   * 纯视觉定位一个文字目标（单目标单次请求），并做框体过滤 + 裁剪复核。
   * 模型在目标不存在时偶尔会编造坐标，复核明确说没有就丢弃；复核请求本身
   * 失败（超时）时保留通过框体过滤的结果，不因为中转抽风把已经找到的目标丢掉。
   */
  private async locateByVision(
    png: Buffer,
    target: string,
    options: { minScore?: number; exact?: boolean } = {},
  ): Promise<DonationHit[]> {
    const prompt = buildLocatePrompt(target);
    let reply: string | null = null;
    for (let round = 1; round <= 2; round += 1) {
      reply = await this.askVision(png, prompt, {
        timeoutMs: 25_000,
        maxTokens: round === 1 ? 600 : 1000,
        attempts: round === 1 ? 3 : 1,
      });
      if (reply === null) {
        if (this.deps.isStopped()) {
          return [];
        }
        throw new Error(`视觉模型连续无响应，无法在画面中查找「${target}」`);
      }
      if (parseJsonLoose(reply) !== null) {
        break;
      }
      this.deps.logger.warn("skill", "捐赠定位回复不是完整 JSON，换更大 token 重试", {
        target,
        preview: reply.slice(0, 60),
      });
      reply = null;
    }
    if (reply === null) {
      return [];
    }
    let hits = parseLocateHits(reply, target, options.minScore ?? 0.8);
    if (options.exact !== false) {
      hits = hits.filter((hit) => hit.exact);
    }
    if (hits.length === 0) {
      return [];
    }
    const verified: DonationHit[] = [];
    for (const hit of hits) {
      const verdict = await this.verifyPresence(png, hit, target);
      if (verdict === false) {
        continue;
      }
      if (verdict === null) {
        this.deps.logger.warn("skill", "裁剪复核请求失败，按框体过滤结果保留", { target });
      }
      verified.push(hit);
    }
    return verified;
  }

  /** 裁剪命中框附近的小图，让模型再确认一次这几个字确实在图上；请求失败返回 null */
  private async verifyPresence(png: Buffer, hit: DonationHit, target: string): Promise<boolean | null> {
    const image = decodePngRgba(png);
    if (!image) {
      return false;
    }
    const padX = Math.max(60, (hit.box[2] - hit.box[0]) * 0.8);
    const padY = Math.max(20, (hit.box[3] - hit.box[1]) * 1.2);
    const left = (Math.max(0, hit.box[0] - padX) / 1000) * image.width;
    const top = (Math.max(0, hit.box[1] - padY) / 1000) * image.height;
    const right = (Math.min(1000, hit.box[2] + padX) / 1000) * image.width;
    const bottom = (Math.min(1000, hit.box[3] + padY) / 1000) * image.height;
    const crop = cropImage(image, left, top, Math.max(1, right - left), Math.max(1, bottom - top));
    const reply = await this.askVision(encodePngRgba(crop), buildVerifyPrompt(target), {
      timeoutMs: 15_000,
      maxTokens: 300,
      attempts: 2,
    });
    if (reply === null) {
      this.deps.logger.debug("skill", "捐赠裁剪复核无响应", { target });
      return null;
    }
    const ok = parseYesReply(reply);
    this.deps.logger.debug("skill", "捐赠裁剪复核", { target, ok });
    return ok;
  }

  /**
   * 查一个文字目标。
   *
   * 优先看控件树（原生控件坐标精确、不用等网络）；只有控件树读不到文字时
   * （首页轮播动画页 uiautomator 会失败）才交给视觉模型 + 裁剪复核。
   * 页面能读出文字（>=4 个文字节点）但控件树里没有目标 → 直接判未命中，
   * 不再问模型，避免首页那种「模型硬编一个坐标」的幻觉。
   */
  private async findTargetText(
    png: Buffer,
    target: string,
    options: { minScore?: number; exact?: boolean; useUi?: "auto" | "skip" } = {},
  ): Promise<DonationHit[]> {
    if (options.useUi !== "skip") {
      const nodes = await this.getUiNodes();
      if (nodes) {
        const textCount = nodes.filter((node) => node.text.trim() || node.desc.trim()).length;
        if (textCount >= 4) {
          let hits = matchUiNodes(nodes, target, 0.82, this.screenWidth, this.screenHeight);
          if (options.exact !== false) {
            hits = hits.filter((hit) => hit.exact);
          }
          this.deps.logger.debug("skill", "捐赠控件树匹配", {
            target,
            hits: hits.length,
            textNodes: textCount,
          });
          return hits;
        }
      }
    }
    return this.locateByVision(png, target, options);
  }

  /** 语义定位：让模型找一块区域（如第一张卡片）并返回中心 / 包围框 */
  private async semanticCenter(
    png: Buffer,
    desc: string,
  ): Promise<{ cx: number; cy: number; box: [number, number, number, number] | null; title: string } | null> {
    const prompt = SEMANTIC_CENTER_PROMPT.replace("{desc}", desc);
    let parsed: ReturnType<typeof parseSemanticCenter> = null;
    for (let round = 1; round <= 2 && parsed === null; round += 1) {
      const reply = await this.askVision(png, prompt, {
        timeoutMs: 25_000,
        maxTokens: round === 1 ? 1000 : 1200,
        attempts: round === 1 ? 3 : 1,
      });
      if (reply === null) {
        break;
      }
      parsed = parseSemanticCenter(reply);
    }
    this.deps.logger.info("skill", "捐赠语义定位", {
      found: parsed !== null,
      title: parsed?.title?.slice(0, 40) ?? "",
      center: parsed ? [Math.round(parsed.cx), Math.round(parsed.cy)] : null,
    });
    return parsed;
  }

  /* ------------------------------ 步骤 1 ------------------------------ */

  /** 首页一直上滑，直到画面里出现「明星捐赠」标题 */
  private async stageFindSection(): Promise<DonationHit> {
    this.deps.onProgress?.("prepare", 0, 1, "往下滑到明星捐赠");
    this.deps.logger.info("skill", "开始查找明星捐赠板块");

    for (let pass = 1; pass <= 2; pass += 1) {
      for (let index = 1; index <= 15; index += 1) {
        if (this.deps.isStopped()) {
          throw new DonationStoppedError();
        }
        const shot = await this.screenshot();
        // 首页有轮播动画，控件树必失败且很慢，直接走视觉
        const hits = await this.findTargetText(shot.png, "明星捐贈", {
          exact: true,
          minScore: 0.8,
          useUi: "skip",
        });
        const hit = hits[0];
        if (hit) {
          this.deps.logger.info("skill", "看到明星捐赠板块", { text: hit.text, score: hit.score });
          return hit;
        }
        await this.swipeUp(`上滑${index}`);
        await this.wait(400);
      }
      /**
       * 第一轮 15 次没找到，最常见的原因是 app 根本不在首页标签页
       * （2027-01-02 第十二轮实测：停在「投票」tab 上滑 15 次全是空
       * 结果，而板块一直在首页底部）。点底部导航最左侧「首頁」tab
       * 强制回首页再找一轮；第二遍仍没有才报错。
       */
      if (pass === 1) {
        this.deps.logger.warn("skill", "上滑一轮未见捐赠板块，点首页 tab 归位后重试");
        this.deps.onProgress?.("prepare", 0, 1, "疑似不在首页，点击首页标签重试");
        await this.tapPoint(
          Math.round(this.screenWidth * 0.083),
          Math.round(this.screenHeight * 0.965),
          "dismiss-popup",
          "底部首页 tab",
        );
        await this.wait(1500);
      }
    }
    throw new Error("上滑 15 次仍未找到「明星捐赠」板块，请确认手机停在 IdolChamp 首页");
  }

  /* ------------------------------ 步骤 2 ------------------------------ */

  /** 点击「明星捐赠」下面的第一张专区卡片，进入详情页 */
  private async stageOpenFirstCard(): Promise<void> {
    this.deps.onProgress?.("open", 0, 1, "打开第一个捐赠专区");

    /**
     * 卡片封面缩略图本身是视频入口：点在封面上会进 YoutubeDetailActivity
     * 播放视频而不是捐赠详情页（2027-01-01 模拟器实测，语义模型给的框
     * 42%/82% 分别落在封面视频和卡片下方空白）。可靠落点是封面下方的
     * 标题行：用每张卡片都有的「已募得」行做锚点，点它上方 30（归一化）
     * 处即标题行，实测直达 StarnanumDetailActivity（捐赠详情页）。
     * 锚点找不到时才退回语义定位点封面 42%；误入视频页则返回重试。
     */
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (this.deps.isStopped()) {
        throw new DonationStoppedError();
      }
      let shot = await this.screenshot();
      let cx = 0;
      let cy = 0;
      let via = "";
      const raised = (await this.findTargetText(shot.png, "已募得", { exact: false, useUi: "skip" }))[0];
      if (raised) {
        cx = (raised.box[0] + raised.box[2]) / 2;
        cy = Math.max(0, raised.box[1] - 50);
        via = "已募得锚点上方标题行";
      } else {
        /**
         * 锚点找不到多半是卡片只露出上半截（「已募得」行在屏幕外，
         * 第十一轮实测语义落点 y=2294 贴导航手势区点了没反应）。
         * 先小幅上滑半屏把卡片完整露出来，再重找锚点。
         */
        await this.swipeUp("露出卡片半屏");
        await this.wait(900);
        const retryShot = await this.screenshot();
        const raisedRetry = (
          await this.findTargetText(retryShot.png, "已募得", { exact: false, useUi: "skip" })
        )[0];
        if (raisedRetry) {
          shot = retryShot;
          cx = (raisedRetry.box[0] + raisedRetry.box[2]) / 2;
          cy = Math.max(0, raisedRetry.box[1] - 50);
          via = "上滑露出卡片后锚点标题行";
        } else {
        const res = await this.semanticCenter(
          shot.png,
          "「明星捐贈」标题下方第一张卡片是粉色的矩形封面卡片（封面图下方带标题和已募得星数）",
        );
        if (!res) {
          throw new Error("未能在画面中定位到明星捐赠板块的第一个卡片");
        }
        cx = res.cx;
        cy = res.cy;
        if (res.box && res.box[3] - res.box[1] > 80) {
          cx = (res.box[0] + res.box[2]) / 2;
          cy = res.box[1] + (res.box[3] - res.box[1]) * 0.42;
        }
        /**
         * 语义框可能把「只露出上半截的卡片」也算进来，落点贴到屏幕底
         * 部导航手势区，点了完全没反应（2027-01-02 第十一轮实测
         * y=2294/2400）。封顶到 82%：宁可点在卡片标题行附近。
         */
        if (cy > 820) {
          this.deps.logger.debug("skill", "语义落点过于靠底，上收", { from: Math.round(cy) });
          cy = 820;
        }
        via = "语义定位封面";
        }
      }
      const clickX = (cx / 1000) * this.screenWidth;
      const clickY = (cy / 1000) * this.screenHeight;
      this.deps.logger.info("skill", "卡片点击点", {
        x: Math.round(clickX),
        y: Math.round(clickY),
        via,
        attempt,
      });
      await this.tapPoint(clickX, clickY, "open-earn-entry", "第一个捐赠卡片");
      await this.wait(1500);

      // 校验已进入详情页。先查前台窗口名（快）：详情页 Activity 直接算进入，
      // 误入视频页立刻返回重试，不用白烧视觉校验
      let enteredVideo = false;
      for (let check = 0; check < 3; check += 1) {
        if (this.deps.isStopped()) {
          throw new DonationStoppedError();
        }
        const desc = await this.deps.driver
          .getForegroundWindowDescription(this.deps.serial)
          .catch(() => "");
        if (/StarnanumDetailActivity/i.test(desc)) {
          this.deps.logger.info("skill", "已进入捐赠详情页", { attempt });
          return;
        }
        if (/YoutubeDetailActivity/i.test(desc)) {
          enteredVideo = true;
          break;
        }
        const current = await this.screenshot();
        const ranking = await this.findTargetText(current.png, "贊助者排名", { exact: true });
        const contributors =
          ranking.length > 0 ? ranking : await this.findTargetText(current.png, "貢獻者", { exact: true });
        if (contributors.length > 0) {
          this.deps.logger.info("skill", "已进入捐赠详情页");
          return;
        }
        await this.wait(1000);
      }
      if (enteredVideo && attempt < 3) {
        this.deps.logger.warn("skill", "误点卡片封面视频，返回后重试", { attempt });
        await this.act("返回键（退出视频页）", () => this.deps.driver.back(this.deps.serial));
        await this.wait(1500);
        continue;
      }
      throw new Error("点击卡片后未进入详情页");
    }
  }

  /* ------------------------------ 步骤 3 ------------------------------ */

  /** 详情页上滑到「我的 CHAMSIM」出现，同时拿回当前截图和锚点 */
  private async stageFindContribution(): Promise<{ shot: Shot; hit: DonationHit }> {
    this.deps.onProgress?.("spin", 0, 1, "滑到贡献区域");
    this.deps.logger.info("skill", "开始查找贡献区域");

    for (let index = 1; index <= 11; index += 1) {
      if (this.deps.isStopped()) {
        throw new DonationStoppedError();
      }
      const shot = await this.screenshot();
      const hits = await this.findTargetText(shot.png, "我的 CHAMSIM", { exact: true });
      const hit = hits[0];
      if (hit) {
        this.deps.logger.info("skill", "看到贡献区域", { text: hit.text });
        return { shot, hit };
      }
      await this.swipeUp(`详情页上滑${index}`);
      await this.wait(400);
    }
    throw new Error("详情页上滑 11 次仍未找到「我的 CHAMSIM」");
  }

  /* ------------------------------ 步骤 4 ------------------------------ */

  /** 找输入框：控件树里的 EditText 优先，找不到再视觉找提示文字 */
  private async findInputHit(shot: Shot): Promise<DonationHit | null> {
    const nodes = await this.getUiNodes();
    if (nodes) {
      const edit = nodes.find((node) => node.className.includes("EditText"));
      if (edit) {
        const box = nodeBox(edit, this.screenWidth, this.screenHeight);
        if (box) {
          return {
            text: edit.text || "輸入 Star CHAMSIM",
            score: 1,
            exact: true,
            box,
            source: "ui",
          };
        }
      }
    }
    const hits = await this.findTargetText(shot.png, "輸入 Star CHAMSIM", {
      exact: true,
      minScore: 0.8,
      useUi: "skip",
    });
    return hits[0] ?? null;
  }

  /**
   * 读「我的 CHAMSIM」旁边的黄星数量。
   * 控件树里有相邻数字先用控件树（精确）；没有就把星星 + 数字裁出来让模型读。
   */
  private async readBalance(shot: Shot, hit: DonationHit): Promise<number> {
    let uiValue: number | null = null;
    let numberNode: UiNode | null = null;

    const nodes = await this.getUiNodes();
    if (nodes) {
      const anchorNode = nodes.find(
        (node) =>
          Math.max(textMatchScore(node.text, "我的 CHAMSIM"), textMatchScore(node.desc, "我的 CHAMSIM")) >= 0.82,
      );
      if (anchorNode) {
        const anchorCenterY = anchorNode.y + anchorNode.height / 2;
        for (const node of nodes) {
          const text = node.text.trim();
          if (!/^\d+$/.test(text)) {
            continue;
          }
          const centerY = node.y + node.height / 2;
          const rightOfAnchor = node.x >= anchorNode.x + anchorNode.width - 5;
          const sameRow = Math.abs(centerY - anchorCenterY) <= Math.max(anchorNode.height, node.height) * 0.9;
          if (rightOfAnchor && sameRow) {
            if (!numberNode || node.x < numberNode.x) {
              numberNode = node;
              uiValue = Number(text);
            }
          }
        }
      }
    }

    if (uiValue !== null) {
      this.deps.logger.info("skill", "CHAMSIM 余额（控件树）", { value: uiValue });
      return uiValue;
    }

    // 裁剪「我的 CHAMSIM」右侧的星星 + 数字小图交给模型读
    const scaleX = this.screenWidth / 1000;
    const scaleY = this.screenHeight / 1000;
    const px1 = hit.box[0] * scaleX;
    const py1 = hit.box[1] * scaleY;
    const px2 = hit.box[2] * scaleX;
    const py2 = hit.box[3] * scaleY;
    let cropRight: number;
    let cropTop: number;
    let cropBottom: number;
    if (numberNode) {
      cropRight = numberNode.x + numberNode.width + Math.max(30, numberNode.height * 0.6);
      cropTop = Math.min(py1, numberNode.y) - 10;
      cropBottom = Math.max(py2, numberNode.y + numberNode.height) + 10;
    } else {
      cropRight = px2 + (py2 - py1) * 4;
      cropTop = py1 - 10;
      cropBottom = py2 + 10;
    }
    const crop = cropPng(shot.png, Math.max(0, px2 - 4), cropTop, cropRight - Math.max(0, px2 - 4), cropBottom - cropTop);
    if (!crop) {
      throw new Error("无法裁出黄星数量区域，读不到 CHAMSIM 余额");
    }
    const reply = await this.askVision(crop, READ_NUMBER_PROMPT, { timeoutMs: 20_000, maxTokens: 400, attempts: 3 });
    const value = reply === null ? null : parseNumberReply(reply);
    this.deps.logger.info("skill", "CHAMSIM 余额（模型读数）", { value, reply: reply?.slice(0, 40) ?? "" });
    if (value === null) {
      throw new Error("无法读取 CHAMSIM 余额，已停止，不会随便填数字");
    }
    return value;
  }

  /* ------------------------------ 步骤 5 ------------------------------ */

  /** 点输入框，清掉旧内容，填入数量，收起键盘并核对输入框里的值 */
  private async enterAmount(png: Buffer, amount: number, inputHit: DonationHit): Promise<Buffer> {
    await this.tapHit(inputHit, "claim-reward", "输入框");
    await this.wait(800);

    let nodes = await this.getUiNodes();
    let edit = findEditNode(nodes);
    if (edit && edit.text.trim()) {
      this.deps.logger.info("skill", "输入框已有旧内容，先清空", { text: edit.text.trim() });
      await this.act("清空输入框", () => this.deps.driver.clearText(this.deps.serial));
      await this.wait(400);
    }

    this.deps.logger.info("skill", "输入捐赠数量", { amount });
    await this.act("输入数字", () => this.deps.driver.inputText(this.deps.serial, String(amount)));
    await this.wait(600);

    let keyboardShown = false;
    try {
      keyboardShown = await this.deps.driver.isKeyboardShown(this.deps.serial);
    } catch {
      keyboardShown = false;
    }
    if (keyboardShown) {
      this.deps.logger.info("skill", "键盘已弹出，按返回键收起");
      await this.act("收起键盘", () => this.deps.driver.back(this.deps.serial));
      await this.wait(600);
    }

    const afterShot = await this.screenshot();
    nodes = await this.getUiNodes();
    edit = findEditNode(nodes);
    if (edit) {
      const value = edit.text.trim();
      this.deps.logger.info("skill", "核对输入框内容", { value, expect: String(amount) });
      if (value !== String(amount)) {
        throw new Error(`输入框内容不是预期金额：${value || "（空）"}，期望 ${amount}。已停止，没有点贡献`);
      }
      return afterShot.png;
    }

    // 控件树没拿到输入框节点：裁输入框附近小图让模型读数字兜底
    const scaleX = this.screenWidth / 1000;
    const scaleY = this.screenHeight / 1000;
    const x1 = Math.max(0, (inputHit.box[0] - 30) * scaleX);
    const y1 = Math.max(0, (inputHit.box[1] - 30) * scaleY);
    const width = Math.min(this.screenWidth - x1, (inputHit.box[2] - inputHit.box[0] + 60) * scaleX);
    const height = Math.min(this.screenHeight - y1, (inputHit.box[3] - inputHit.box[1] + 60) * scaleY);
    const crop = cropPng(afterShot.png, x1, y1, width, height);
    const reply = crop
      ? await this.askVision(crop, READ_INPUT_VALUE_PROMPT, { timeoutMs: 20_000, maxTokens: 400, attempts: 3 })
      : null;
    const value = reply === null ? null : parseNumberReply(reply);
    this.deps.logger.info("skill", "核对输入框内容（模型读数）", { value, expect: amount });
    if (value !== amount) {
      throw new Error(`无法确认输入框已填入 ${amount}（读到 ${value ?? "空"}）。已停止，没有点贡献`);
    }
    return afterShot.png;
  }

  /* ------------------------------ 步骤 6 ------------------------------ */

  /** 点粉色「貢獻」大按钮：文字必须恰好是「貢獻」，且宽度够大（排除标题和「貢獻者」人数） */
  private async stageClickContribute(png: Buffer): Promise<void> {
    const nodes = await this.getUiNodes();
    if (nodes) {
      // 已结束活动的贡献按钮文字会变成「已結束」（按钮形态大块），
      // 点了不会弹窗——先定罪再点，不浪费一次无效点击。
      if (findEndedContributeButton(nodes, this.screenWidth, this.screenHeight)) {
        throw new DonationEndedError();
      }
      const button = pickContributeButton(nodes, this.screenWidth, this.screenHeight);
      if (button) {
        await this.tapPoint(
          button.x + button.width / 2,
          button.y + button.height / 2,
          "claim-reward",
          "貢獻按钮",
        );
        await this.wait(1000);
        return;
      }
    }

    // 控件树不可用或没有大按钮：视觉找「貢獻」，再用框宽 >= 250（千分比）筛掉小标题
    const hits = await this.locateByVision(png, "貢獻", { exact: true, minScore: 0.8 });
    const wide = hits.filter((hit) => normalizeText(hit.text) === "贡献" && boxWidth(hit) >= 250);
    // 同上：真实按钮比板块标题高（143 vs 74 px @2400 高），按高度优先
    const button = wide.sort((left, right) => boxHeight(right) - boxHeight(left))[0];
    if (!button) {
      throw new Error("未找到「貢獻」按钮");
    }
    await this.tapHit(button, "claim-reward", "貢獻按钮");
    await this.wait(1000);
  }

  /* ------------------------------ 步骤 7 ------------------------------ */

  /** 等「參與後不可回收您的CHAMSIM。您想參與集資嗎?」弹窗，然后点「確認」（绝不点取消） */
  private async stageConfirmDialog(): Promise<void> {
    let dialogShot: Shot | null = null;
    let endedStreak = 0;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (this.deps.isStopped()) {
        throw new DonationStoppedError();
      }
      const shot = await this.screenshot();
      const hits = (
        await this.findTargetText(shot.png, DIALOG_TEXT, { exact: false, minScore: 0.8 })
      ).filter((hit) => hasDialogAnchor(hit.text, DIALOG_TEXT));
      /**
       * 整句锚点没命中时，用核心短语「不可回收」兜底（截断/拆节点
       * 场景，2027-01-02 真机误跳过取证）。短语独特，背景不会误中。
       */
      const fragmentHits =
        hits.length > 0
          ? []
          : (
              await this.findTargetText(shot.png, DIALOG_FALLBACK_FRAGMENT, {
                exact: false,
                minScore: 0.8,
              })
            ).filter((hit) =>
              normalizeText(hit.text).includes(normalizeText(DIALOG_FALLBACK_FRAGMENT)),
            );
      const dialog = pickDialogHit(
        [...hits, ...fragmentHits].map((h) => ({ text: h.text })),
        DIALOG_TEXT,
      );
      if (dialog) {
        this.deps.logger.info("skill", "不可回收确认弹窗已出现", {
          text: dialog.text.slice(0, 40),
          via: dialog.via,
        });
        dialogShot = shot;
        break;
      }
      /**
       * 弹窗未坐实时把控件树全文记一次日志（仅第一帧，防刷屏）。
       * ══ 第十~十三轮（2027-01-02 MuMu）取证 ══
       * findTargetText 报整句锚点 hits:1 是「我的 CHAMSIM」的 LCS
       * 滑窗误中（0.889，2026-12-31 已记录的老误中源），过滤后为空；
       * 「不可回收」hits:0 说明弹窗文案里根本没这四个字。全文落日志
       * 一眼可辨：有弹窗 → 必有確認/取消/弹窗正文；没弹窗 → 只有
       * 详情页背景文字（活动真结束的场合）。
       */
      if (attempt === 0) {
        const nodes = await this.getUiNodes();
        const allTexts = (nodes ?? [])
          .map((node) => (node.text || node.desc || "").trim())
          .filter((t) => t !== "")
          .slice(0, 24);
        this.deps.logger.warn("skill", "贡献按钮已点但确认弹窗未坐实，记录页面全文", {
          texts: allTexts,
        });
      }
      // 捐赠专区已截止：贡献按钮点了不会弹窗，别在死页面上耗完 5 轮重试。
      //
      // ══ 真机取证（2027-01-02）══
      // 旧逻辑用 findTargetText 在截图上找「已結束」，可进行中活动详情页
      // 背景里就有日期行「2027.01.31 23:59:59(KST) 已結束」——只要活动页面
      // 展示过这个字段就必然命中，把明明在场的确认弹窗一票否决，误报结束。
      // 真判据是「貢獻按钮位置的文字变成了已結束」（按钮形态大块，见
      // findEndedContributeButton）：进行中活动里按钮始终是「貢獻」，只有
      // 截止后按钮才改写。用它定罪，且需连续两帧稳定。
      const uiNodes = await this.getUiNodes();
      const endedButton = uiNodes ? findEndedContributeButton(uiNodes, this.screenWidth, this.screenHeight) : null;
      if (endedButton) {
        endedStreak += 1;
        if (endedStreak >= 2) {
          throw new DonationEndedError();
        }
      } else {
        endedStreak = 0;
      }
      // 弹窗没出现，检查是否出现了无关的广告额度提示（不属于本流程）
      for (const blockText of BLOCK_TEXTS) {
        const blocked = await this.findTargetText(shot.png, blockText, { exact: false, minScore: 0.8 });
        if (blocked.length > 0) {
          throw new Error(`出现提示「${blocked[0]?.text ?? blockText}」，流程中止`);
        }
      }
      await this.wait(1000);
    }
    if (!dialogShot) {
      throw new Error("点击貢獻后未出现确认弹窗，捐赠没有提交");
    }

    // 控件树里找文字恰好为「確認」的按钮（排除「取消」）
    const nodes = await this.getUiNodes();
    if (nodes) {
      const candidates = nodes.filter(
        (node) => normalizeText(node.text) === "确认" || normalizeText(node.desc) === "确认",
      );
      if (candidates.length > 0) {
        const button = candidates.reduce((best, current) => {
          if (current.width !== best.width) {
            return current.width > best.width ? current : best;
          }
          return current.x + current.width / 2 > best.x + best.width / 2 ? current : best;
        });
        this.deps.logger.info("skill", "控件树定位確認按钮", {
          x: button.x,
          y: button.y,
          width: button.width,
          height: button.height,
        });
        await this.tapPoint(
          button.x + button.width / 2,
          button.y + button.height / 2,
          "claim-reward",
          "確認按钮",
        );
        await this.wait(1500);
        return;
      }
    }

    // 视觉兜底：文字必须恰好是「確認」，优先右侧那个（弹窗里取消在左、确认在右）
    const hits = (await this.locateByVision(dialogShot.png, "確認", { exact: true, minScore: 0.8 })).filter(
      (hit) => normalizeText(hit.text) === "确认",
    );
    const rightSide = hits.filter((hit) => boxCenter(hit).x > 500);
    const button = rightSide[0] ?? hits[0];
    if (!button) {
      throw new Error("确认弹窗中未找到「確認」按钮");
    }
    await this.tapHit(button, "claim-reward", "確認按钮");
    await this.wait(1500);
  }

  /* ------------------------------ 步骤 8 ------------------------------ */

  /** 校验余额：确认弹窗消失后重新读「我的 CHAMSIM」，与 捐赠前 - 捐赠数 对比 */
  private async stageVerify(before: number, amount: number): Promise<void> {
    const expected = before - amount;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (this.deps.isStopped()) {
        throw new DonationStoppedError();
      }
      const shot = await this.screenshot();
      const dialog = await this.findTargetText(shot.png, DIALOG_TEXT, { exact: false, minScore: 0.8 });
      if (dialog.length > 0) {
        await this.wait(1000);
        continue;
      }
      const hits = await this.findTargetText(shot.png, "我的 CHAMSIM", { exact: true });
      const hit = hits[0];
      if (hit) {
        const after = await this.readBalance(shot, hit);
        this.deps.logger.info("skill", "余额校验", { before, amount, after, expected });
        if (after !== expected) {
          this.deps.logger.warn("skill", "余额与预期不一致，请人工核对", { before, amount, after, expected });
        }
        return;
      }
      await this.wait(1000);
    }
    this.deps.logger.warn("skill", "弹窗已关闭，但未读到余额（可能页面已刷新或变化）");
  }

  /* ------------------------------ 步骤 9 ------------------------------ */

  /** 首页顶部内容带两帧之间的平均像素差 */
  private bandDifference(previousPng: Buffer, currentPng: Buffer): number {
    const left = decodePngRgba(previousPng);
    const right = decodePngRgba(currentPng);
    if (!left || !right) {
      return 255;
    }
    return contentBandDifference(left, right);
  }

  /**
   * 回到首页并滚回顶部：
   * 1) 捐完/读完余额后一定停在详情页，按一次返回键退出详情页回到首页；
   * 2) 一直向下滑动（手指从上往下拖），连续两屏顶部内容带几乎不变 → 已到顶；
   * 3) 再用首页顶部独有的「今日任務」复核一次，确认停在首页顶部，流程才算结束。
   *
   * 不在这里用视觉判断「是不是在首页」：那要多花 2~4 次看图请求，
   * 而这台手机上的模型单次看图要 8~20 秒；回到顶部后用「今日任務」复核
   * 已经能同时证明「在首页」且「在顶部」。
   */
  private async stageReturnHomeTop(): Promise<void> {
    this.deps.logger.info("skill", "开始返回首页顶部");
    await this.act("返回键", () => this.deps.driver.back(this.deps.serial));
    await this.wait(800);
    let previous = await this.screenshot();
    this.deps.logger.info("skill", "已退出详情页，开始下滑到顶部");

    for (let index = 1; index <= 12; index += 1) {
      if (this.deps.isStopped()) {
        throw new DonationStoppedError();
      }
      await this.swipeDown(`首页下滑${index}`);
      await this.wait(300);
      const current = await this.screenshot();
      const diff = this.bandDifference(previous.png, current.png);
      this.deps.logger.info("skill", `首页下滑${index}`, { bandDiff: Math.round(diff * 100) / 100 });
      if (diff < 1.2) {
        // 连续两屏内容不变 → 已到顶；再用顶部独有的「今日任務」复核
        const confirmed = await this.findTargetText(current.png, "今日任務", {
          exact: true,
          useUi: "skip",
        });
        if (confirmed.length > 0) {
          this.deps.logger.info("skill", "已回到首页顶部");
          return;
        }
        this.deps.logger.info("skill", "页面已稳定但未识别到「今日任務」，继续下滑确认");
      }
      previous = current;
    }
    throw new Error("首页下滑 12 次仍未回到顶部（可能没有回到 IdolChamp 首页）");
  }

  /** 黄星不足 5 颗时也要尽量把手机交回首页顶部；失败只记日志，不影响结果 */
  private async returnHomeTopQuietly(): Promise<void> {
    try {
      await this.stageReturnHomeTop();
    } catch (error) {
      if (error instanceof DonationStoppedError) {
        throw error;
      }
      this.deps.logger.warn("skill", "未能回到首页顶部", {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** 从控件树节点中取输入框（EditText） */
function findEditNode(nodes: UiNode[] | null): UiNode | null {
  if (!nodes) {
    return null;
  }
  return nodes.find((node) => node.className.includes("EditText")) ?? null;
}
