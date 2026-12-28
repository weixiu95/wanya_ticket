/**
 * AI 决策器：在规则失效时让大模型判断该点哪个元素。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 它解决的真正问题
 *
 * 广告 SDK 千变万化，规则写法永远追不上新弹窗。过去几次「广告关不掉」的
 * 排查都指向同一个事实：**关闭按钮的位置与 id 无法穷举**。
 * 每次遇到新版广告，只能停任务、抓 UI 树、写死选择器、重新发版。
 *
 * AI 兜底的价值就在这里：把当前界面的可点击元素列给模型，
 * 让它判断「哪个最可能是关闭按钮」，从而在不发版的情况下应对未知弹窗。
 *
 * ══ 三条不可妥协的约束 ══
 *
 * 1. **红线优先于 AI**：模型的任何决策都必须再过一遍 VoteGuard。
 *    AI 说要点 `投票` 按钮，护栏必须拒绝。绝不允许「因为 AI 说了」就放行。
 *
 * 2. **只从候选里选**：模型只能返回候选列表里的序号，
 *    不能自己编造坐标。这样即使模型胡说，也只能点到真实存在的元素，
 *    不会盲点屏幕任意位置。
 *
 * 3. **失败必须静默回退**：超时、解析失败、序号越界 —— 一律返回 null，
 *    让调用方按原有规则继续。AI 是增强，不能成为新的故障点。
 * ═══════════════════════════════════════════════════════════════════════════
 */

import type { UiNode } from "../../shared/api";
import type { Logger } from "../core/logger";
import { VoteGuard } from "../safety/vote-guard";
import type { AiConfig } from "./config-store";
import { callChat, callVision, extractJsonObject, estimateTokens, type ChatMessage } from "./llm-client";

/** 决策意图：告诉模型当前要做什么 */
export type AiIntent =
  /** 关闭广告 / 弹窗 */
  | "close-ad"
  /** 领取奖励 */
  | "claim-reward"
  /** 关闭普通弹窗 */
  | "dismiss-popup";

/** 决策结果 */
export interface AiDecision {
  /** 选中的节点序号（对应当前候选列表） */
  index: number;
  /** 模型给出的理由，仅用于日志 */
  reason: string;
  /** 模型耗时 */
  elapsedMs: number;
}

/**
 * 候选元素上限。
 *
 * 为什么不把所有节点都给模型：
 * 1. token 成本 —— 一次几十个节点约 1–2k tokens，用户自付，必须克制；
 * 2. 准确率 —— 候选越多，模型越容易选错。
 *
 * 60 个足够覆盖真实界面（实测广告页可点击元素通常 < 20 个）。
 */
const MAX_CANDIDATES = 60;

/** 单个节点文本的截断长度，避免一条超长文本占满预算 */
const MAX_TEXT_LEN = 60;

/** 各意图对应的中文说明，写进 prompt 让模型理解目标 */
const INTENT_HINTS: Record<AiIntent, string> = {
  "close-ad": "关闭当前的全屏广告（通常是右上角或左上角的 X、关闭、跳过按钮）",
  "claim-reward": "确认领取奖励（通常是「確定」「確定領取」「OK」这类按钮）",
  "dismiss-popup": "关闭当前弹窗（通常是 X、關閉、取消、稍後再說这类按钮）",
};

/**
 * 从 UI 节点中挑出适合交给模型的候选。
 *
 * 只保留「可点击 且 可见」的节点：
 * 不可点击的元素模型选了也没用，反而干扰判断。
 */
export function buildCandidates(nodes: UiNode[]): UiNode[] {
  return nodes
    .filter((n) => n.clickable || n.enabled)
    .filter((n) => n.width > 0 && n.height > 0)
    // 面积过大的通常是整页容器，不是可点的按钮
    .filter((n) => n.width * n.height < 600_000)
    .slice(0, MAX_CANDIDATES);
}

/**
 * 把候选节点格式化成 prompt 里的清单。
 *
 * 每行形如：
 *   [3] 「確定」 id=btnOk 位置=(618,1656) 尺寸=814x155 可点
 *
 * 为什么给位置与尺寸：模型可以从「在右上角」「很小」这些特征
 * 推断出关闭按钮，这比只看文字准得多。
 */
function formatCandidates(nodes: UiNode[]): string {
  return nodes
    .map((node, index) => {
      const text = [node.text, node.desc].filter(Boolean).join(" ").trim();
      const shortText = text.length > MAX_TEXT_LEN ? `${text.slice(0, MAX_TEXT_LEN)}…` : text;
      const cx = Math.round(node.x + node.width / 2);
      const cy = Math.round(node.y + node.height / 2);
      const id = node.resourceId ? node.resourceId.split("/").pop() : "";

      const parts = [
        `[${index}]`,
        shortText ? `「${shortText}」` : "（无文字）",
      ];
      if (id) {
        parts.push(`id=${id}`);
      }
      parts.push(`位置=(${cx},${cy})`, `尺寸=${node.width}x${node.height}`);
      if (node.clickable) {
        parts.push("可点");
      }
      return parts.join(" ");
    })
    .join("\n");
}

/**
 * 调用模型做一次决策。
 *
 * @param config 已解密的 AI 配置
 * @param intent 当前意图
 * @param nodes 当前界面的全部节点（内部会自动筛候选）
 * @param logger 日志器
 * @returns 决策结果；任何环节失败都返回 null（调用方继续用原规则）
 */
export async function decideWithAi(
  config: AiConfig,
  intent: AiIntent,
  nodes: UiNode[],
  logger: Logger,
): Promise<AiDecision | null> {
  const candidates = buildCandidates(nodes);
  if (candidates.length === 0) {
    return null;
  }

  const listing = formatCandidates(candidates);

  /**
   * Prompt 设计要点：
   * 1. 明确「只能从清单里选序号」，禁止编造；
   * 2. 要求只输出 JSON，便于解析；
   * 3. 给不出答案时要求返回 -1，而不是硬猜。
   *    这很关键 —— 宁可失败回退，也不要 AI 乱点。
   */
  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "你是一个安卓界面自动化助手。你会收到当前界面上可点击元素的清单，" +
        "需要判断哪一个最符合用户指定的操作目标。\n\n" +
        "规则：\n" +
        "1. 只能从清单里选择序号，绝对不要编造清单外的序号。\n" +
        "2. 如果没有合适的元素，返回 -1，不要硬猜。\n" +
        "3. 只输出 JSON，格式：{\"index\": 数字, \"reason\": \"简短理由\"}\n" +
        "4. 不要输出任何解释性文字或 markdown 代码围栏。",
    },
    {
      role: "user",
      content:
        `当前操作目标：${INTENT_HINTS[intent]}\n\n` +
        `界面元素清单：\n${listing}\n\n` +
        `请返回最符合目标的元素序号。`,
    },
  ];

  // 预算保护：prompt 过大直接放弃，避免超上下文被拒又白花钱
  const promptTokens = estimateTokens(messages.map((m) => m.content).join("\n"));
  if (promptTokens > 6_000) {
    logger.warn("ai", "候选元素过多，跳过 AI 决策", { tokens: promptTokens });
    return null;
  }

  logger.info("ai", "请求 AI 决策", {
    intent,
    candidates: candidates.length,
    tokens: promptTokens,
  });

  const result = await callChat(config, messages, logger);
  if (!result.ok) {
    logger.warn("ai", "AI 决策失败，回退到内置规则", { reason: result.reason });
    return null;
  }

  const parsed = extractJsonObject(result.content);
  if (!parsed) {
    logger.warn("ai", "AI 回复无法解析为 JSON，回退", {
      preview: result.content.slice(0, 80),
    });
    return null;
  }

  /* ---- 解析序号，并做边界校验 ---- */
  const rawIndex = parsed.index;
  const index = typeof rawIndex === "number" ? rawIndex : Number(rawIndex);

  if (!Number.isFinite(index) || !Number.isInteger(index)) {
    logger.warn("ai", "AI 返回的序号不是整数，回退", { raw: String(rawIndex) });
    return null;
  }
  if (index < 0) {
    logger.info("ai", "AI 判断没有合适元素", {
      reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 100) : "",
    });
    return null;
  }
  if (index >= candidates.length) {
    logger.warn("ai", "AI 返回的序号越界，回退", {
      index,
      candidates: candidates.length,
    });
    return null;
  }

  /* ---- 红线：AI 的选择也必须过护栏 ---- */
  const target = candidates[index];
  if (!target) {
    return null;
  }

  const decision = VoteGuard.checkNode(target, "ad");
  if (!decision.allowed) {
    logger.error("ai", "AI 推荐的元素被红线护栏拒绝", {
      index,
      text: target.text.slice(0, 40),
      reason: decision.reason,
    });
    return null;
  }

  const reason = typeof parsed.reason === "string" ? parsed.reason.slice(0, 200) : "";
  logger.info("ai", "AI 决策完成", {
    index,
    text: target.text.slice(0, 40),
    reason,
    elapsedMs: result.elapsedMs,
  });

  return { index, reason, elapsedMs: result.elapsedMs };
}

/**
 * 把决策结果还原成具体节点坐标。
 *
 * 单独抽出来，是因为决策与「真正点击」之间还隔着护栏校验，
 * 让调用方能先拿到节点、自己做最后一道检查。
 */
export function resolveDecision(
  nodes: UiNode[],
  decision: AiDecision,
): { x: number; y: number; node: UiNode } | null {
  const candidates = buildCandidates(nodes);
  const node = candidates[decision.index];
  if (!node) {
    return null;
  }
  return {
    x: Math.round(node.x + node.width / 2),
    y: Math.round(node.y + node.height / 2),
    node,
  };
}

/** 模型在裁剪图上指出的按钮。坐标是那张小图里的像素 */
export interface VisionHit {
  region: "top" | "bottom";
  /**
   * arrow = 多段广告的「下一段」快进按钮（»、▶|）。
   * ══ 真机实测（2026-12-25 塔用户，Meta Binance 广告）══
   * 右上角 » 被形状层误判成 0.68 分叉（差 0.02 不过闸）、模板层
   * 没命中，模型层 prompt 只问「关闭入口」两轮都答没有——没人知道
   * 那是要点的换段箭头。补上 arrow 类型，样式无关识别。
   * ══ 真机实测（2026-12-28 荣耀Magic9 轮盘第 1 支 ShopBack）══
   * ▶| 圆钮贴在**左上角**（用户截图圈出）。prompt 位置描述已放宽到
   * 左上/右上都算；同支广告还暴露「唤醒空转饿死模型层」的主因，
   * 见 ad-handler.playSearchFails。
   */
  kind: "close" | "play" | "countdown" | "arrow";
  x: number;
  y: number;
  reason: string;
}


/**
 * 让模型只看广告的顶部和底部。
 * 找不到就返回空，调用方再重试一次，不要在这里循环。
 */
export async function locateCloseInCrop(
  config: AiConfig,
  topPng: Buffer,
  bottomPng: Buffer,
  logger: Logger,
): Promise<VisionHit | null> {
  const prompt =
    "这两张图是同一条广告的局部。第一张是顶部，第二张是底部。\n" +
    "请只在这两张图里找：关闭叉、跳过、倒计时数字、Google Play 小图标、下一段快进按钮。\n" +
    "下一段快进按钮是多段广告专用的「»」双箭头或「▶|」播放跳段样式，贴在画面右上角或左上角的小圆钮/半透明钮，点它进入下一段广告。\n" +
    "不要选安装、下载、了解更多、立即下载、游戏摇杆，也不要选画面中间。\n" +
    "坐标是该张图内部的像素，左上角是 0,0。\n" +
    "只输出 JSON：" +
    '{"found":true,"region":"top","kind":"close","x":0,"y":0,"reason":"简短理由"}。\n' +
    "kind 只能是 close、play、countdown、arrow。没有就 {\"found\":false}。";

  const result = await callVision(
    config,
    [
      { type: "text", text: prompt },
      { type: "image_url", image_url: { url: `data:image/png;base64,${topPng.toString("base64")}` } },
      { type: "image_url", image_url: { url: `data:image/png;base64,${bottomPng.toString("base64")}` } },
    ],
    logger,
    8_000,
    "你只根据给出的广告局部图做判断，并且只输出 JSON。",
  );
  if (!result.ok) {
    logger.info("ad", "模型没有看见图", { reason: result.reason });
    return null;
  }

  const parsed = extractJsonObject(result.content);
  if (!parsed || parsed.found === false) {
    logger.info("ad", "模型没有找到关闭入口", {
      reason: typeof parsed?.reason === "string" ? parsed.reason.slice(0, 80) : "",
    });
    return null;
  }

  const region = parsed.region === "bottom" ? "bottom" : parsed.region === "top" ? "top" : "";
  const kind =
    parsed.kind === "play" ||
    parsed.kind === "countdown" ||
    parsed.kind === "close" ||
    parsed.kind === "arrow"
      ? parsed.kind
      : "";
  const x = typeof parsed.x === "number" ? parsed.x : Number(parsed.x);
  const y = typeof parsed.y === "number" ? parsed.y : Number(parsed.y);
  if (!region || !kind || !Number.isFinite(x) || !Number.isFinite(y)) {
    logger.info("ad", "模型回复不能用", { preview: result.content.slice(0, 80) });
    return null;
  }

  return {
    region,
    kind,
    x: Math.round(x),
    y: Math.round(y),
    reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 80) : "",
  };
}

/**
 * 按固定文字让模型在整屏截图里定位按钮（三层文字定位的第 3 层）。
 *
 * 只在 DOM 严格匹配和模板匹配都失败后调用，一次任务最多问几次。
 * 模型返回的是整屏像素坐标（截图与屏幕同尺寸），调用方直接可点。
 * 找不到、解析失败、坐标离谱 → 一律返回 null 静默回退。
 */
export async function locateTextWithVision(
  config: AiConfig,
  png: Buffer,
  keywords: string[],
  screen: { width: number; height: number },
  logger: Logger,
): Promise<{ x: number; y: number; reason: string } | null> {
  const prompt =
    `这是一张手机截图（可能是屏幕的一部分，按所见即所得处理）。请在图里找文字按钮，目标文案是以下候选之一（简繁/英文等价）：\n` +
    keywords.map((k) => `- ${k}`).join("\n") +
    `\n要求：\n` +
    `1. 只选「可以点的按钮」，不要选轮播图/横幅/宣传语里出现的相同文字。\n` +
    `2. 坐标给按钮中心点在整张截图里的像素值，左上角是 0,0。\n` +
    `3. 图里确实没有可点的目标按钮就输出 {"found":false}。\n` +
    `只输出 JSON：{"found":true,"x":0,"y":0,"reason":"简短理由"}`;

  const result = await callVision(
    config,
    [
      { type: "text", text: prompt },
      { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } },
    ],
    logger,
    12_000,
    "你在给自动化脚本定位屏幕上的按钮，只输出 JSON。",
  );
  if (!result.ok) {
    logger.info("skill", "文字定位：模型没看图", { reason: result.reason.slice(0, 60) });
    return null;
  }
  const parsed = extractJsonObject(result.content);
  if (!parsed || parsed.found === false) {
    return null;
  }
  const x = typeof parsed.x === "number" ? parsed.x : Number(parsed.x);
  const y = typeof parsed.y === "number" ? parsed.y : Number(parsed.y);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    y < 0 ||
    x > screen.width ||
    y > screen.height
  ) {
    logger.info("skill", "文字定位：模型坐标离谱，弃用", { x, y });
    return null;
  }
  return {
    x: Math.round(x),
    y: Math.round(y),
    reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 60) : "",
  };
}

/**
 * 视觉答题广告（Rapidata 这类「哪个徽标不包含自行车？」）。
 *
 * 题干在网页里、选项是图片，DOM 词库路径完全接不住，
 * 只能把整屏截图交给视觉模型读题并选出正确答案区域。
 * 返回的是**所给截图内部**的像素坐标，调用方负责换算回屏幕坐标。
 * 读不到题、判断不了答案 → {"found":false} → 返回 null 静默回退。
 */
export async function answerVisualQuiz(
  config: AiConfig,
  png: Buffer,
  screen: { width: number; height: number },
  logger: Logger,
): Promise<{ x: number; y: number; reason: string } | null> {
  const prompt =
    "这是一张「答题类广告」的手机截图。屏幕上有一道题目和若干选项（选项通常是图片）。\n" +
    "请先读出题目，再判断哪个选项是**正确答案**。\n" +
    "要求：\n" +
    `1. 返回正确选项图片中心点在整张截图里的像素坐标（左上角是 0,0，截图尺寸 ${screen.width}x${screen.height}）。\n` +
    "2. 只选选项本身，不要选题干文字、底部「继续」按钮或顶部状态栏。\n" +
    "3. 读不出题目、看不清选项或无法判断答案，就输出 {\"found\":false}。\n" +
    "只输出 JSON：{\"found\":true,\"x\":0,\"y\":0,\"reason\":\"简短理由\"}";

  const result = await callVision(
    config,
    [
      { type: "text", text: prompt },
      { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } },
    ],
    logger,
    12_000,
    "你在帮自动化脚本回答广告里的视觉问答题，只输出 JSON。",
  );
  if (!result.ok) {
    logger.info("ad", "视觉答题：模型没看图", { reason: result.reason.slice(0, 60) });
    return null;
  }
  const parsed = extractJsonObject(result.content);
  if (!parsed || parsed.found === false) {
    logger.info("ad", "视觉答题：模型答不了，回退常规流程");
    return null;
  }
  const x = typeof parsed.x === "number" ? parsed.x : Number(parsed.x);
  const y = typeof parsed.y === "number" ? parsed.y : Number(parsed.y);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    y < 0 ||
    x > screen.width ||
    y > screen.height
  ) {
    logger.info("ad", "视觉答题：坐标越界，弃用", { x, y });
    return null;
  }
  return {
    x: Math.round(x),
    y: Math.round(y),
    reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 60) : "",
  };
}
