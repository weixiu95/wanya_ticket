/**
 * 大模型调用客户端。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 设计要点
 *
 * 1. **兼容 OpenAI 协议**：官方 OpenAI、DeepSeek、Kimi、通义、智谱，
 *    以及各种第三方中转，用的都是同一套 /chat/completions 协议。
 *    因此只需要一个客户端，换地址与模型即可。
 *
 * 2. **超时必须严格**：自动化流程正在等结果，模型若卡住 30 秒，
 *    手机界面早就变了，返回的决策也失效。因此超时取 15 秒，
 *    超时后立即放弃并回退到内置规则。
 *
 * 3. **必须能拿到结构化结果**：让模型回答 JSON，并且要做容错解析
 *    （模型常会在 JSON 前后加解释文字或 ```json 围栏）。
 *    解析失败视为本次兜底失败，绝不让异常冒泡打断任务。
 * ═══════════════════════════════════════════════════════════════════════════
 */

import type { Logger } from "../core/logger";
import type { AiConfig } from "./config-store";

/** 一条对话消息 */
export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** 调用结果 */
export type ChatResult =
  | { ok: true; content: string; elapsedMs: number }
  | { ok: false; reason: string };

/** 单次调用超时（毫秒） */
const CALL_TIMEOUT_MS = 15_000;

/**
 * ══ 思考模式全局开关（默认关闭）══
 *
 * 背景：模型换成 qwen3.8-flash 后，Qwen3 系在 DashScope 的
 * OpenAI 兼容模式下**默认开启思考**（enable_thinking 缺省为 true）。
 * 对本项目这是纯负担：
 *   1. 广告决策走的是「截图 → 判断 → 点击」的短时限链路，
 *      callChat 超时 15s、callVision 超时 20s，思考动辄多花
 *      5~10 秒，直接把兜底率拉高；
 *   2. 兼容模式下非流式调用（本项目全部是非流式）开启思考
 *      可能被服务端直接拒绝（400: enable_thinking 需配合 stream）。
 *
 * 规则（用户 2026-12-22 明确要求）：
 * **所有模型一律关闭思考，除非手动打开。**
 * 手动打开的方式有两种，都不需要改代码：
 *   - 环境变量 WANYA_ENABLE_THINKING=1（调试用）
 *   - 运行期调用 setThinkingEnabled(true)
 *
 * enable_thinking 是 DashScope 兼容模式的字段，OpenAI / DeepSeek /
 * Kimi 等其它后端会忽略未知字段，统一带上是安全的。
 */
let thinkingEnabled = process.env.WANYA_ENABLE_THINKING === "1";

/** 打开/关闭思考模式（全局生效，影响后续所有 chat 与 vision 请求） */
export function setThinkingEnabled(on: boolean): void {
  thinkingEnabled = on;
}

/** 当前思考模式状态 */
export function isThinkingEnabled(): boolean {
  return thinkingEnabled;
}

/** 每次请求体都要合并的思考控制字段（connection-test 也复用，保证三处出口一致） */
export function thinkingParams(): Record<string, boolean> {
  return { enable_thinking: thinkingEnabled };
}

/**
 * 补全 chat/completions 的完整地址。
 *
 * 用户可能填 `https://api.x.com`、`.../v1`、甚至完整路径，
 * 三种写法都很常见，必须都能用。
 */
function buildChatUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(trimmed)) {
    return trimmed;
  }
  if (/\/v\d+[a-z]*$/i.test(trimmed)) {
    return `${trimmed}/chat/completions`;
  }
  return `${trimmed}/v1/chat/completions`;
}

/**
 * 发起一次对话调用。
 *
 * @param config 已解密的配置
 * @param messages 对话内容
 * @param logger 日志器（只记元信息，绝不记密钥与完整 prompt）
 * @returns 成功时给出模型回复正文
 */
export async function callChat(
  config: AiConfig,
  messages: ChatMessage[],
  logger: Logger,
): Promise<ChatResult> {
  const chatUrl = buildChatUrl(config.baseUrl);
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);

  try {
    const response = await fetch(chatUrl, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        messages,
        // 决策类任务需要稳定输出，把温度压低
        temperature: 0.1,
        // 限制长度，避免模型长篇大论浪费 token
        max_tokens: 500,
        // 思考模式默认关闭（见 thinkingEnabled 注释），防止 15s 超时被思考吃光
        ...thinkingParams(),
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      // 从响应体里提取可读错误，便于排查密钥/额度问题
      let detail = body.slice(0, 200);
      try {
        const parsed = JSON.parse(body) as { error?: { message?: string } };
        if (parsed.error?.message) {
          detail = parsed.error.message.slice(0, 200);
        }
      } catch {
        // 非 JSON，保留原文截断
      }
      logger.warn("ai", "模型调用失败", { status: response.status, detail });
      return { ok: false, reason: `HTTP ${response.status}: ${detail}` };
    }

    const data = (await response.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: string } }>;
    } | null;

    const content = data?.choices?.[0]?.message?.content;
    const elapsedMs = Date.now() - startedAt;

    if (typeof content !== "string" || content.trim() === "") {
      logger.warn("ai", "模型返回内容为空", { elapsedMs });
      return { ok: false, reason: "模型返回内容为空" };
    }

    // 只记长度与耗时，不记内容——内容里可能含用户界面文本
    logger.debug("ai", "模型调用成功", { elapsedMs, length: content.length });
    return { ok: true, content, elapsedMs };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      logger.warn("ai", "模型调用超时", { timeoutMs: CALL_TIMEOUT_MS });
      return { ok: false, reason: `调用超时（${CALL_TIMEOUT_MS / 1000} 秒）` };
    }
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn("ai", "模型调用异常", { reason: reason.slice(0, 120) });
    return { ok: false, reason };
  } finally {
    clearTimeout(timer);
  }
}

/** 带图片的消息片段。只把裁开的角落图交给模型，不传整张屏幕 */
export type VisionPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

/**
 * 让模型看图。超时比纯文字稍宽，因为图片上传更慢。
 * 失败时返回原因，不把异常抛到广告流程里。
 */
export async function callVision(
  config: AiConfig,
  parts: VisionPart[],
  logger: Logger,
  timeoutMs = 20_000,
  systemPrompt = "你只根据给出的广告局部图做判断，并且只输出 JSON。",
  maxTokens = 300,
): Promise<ChatResult> {
  const chatUrl = buildChatUrl(config.baseUrl);
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(chatUrl, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        messages: [
          {
            role: "system",
            content: systemPrompt,
          },
          { role: "user", content: parts },
        ],
        temperature: 0.1,
        max_tokens: maxTokens,
        // 视觉请求同样显式关闭思考：qwen3.8-flash 默认开思考，
        // 非流式调用会拖慢甚至被拒；广告处理等不起思考时间
        ...thinkingParams(),
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      logger.warn("ai", "看图调用失败", { status: response.status, detail: body.slice(0, 160) });
      return { ok: false, reason: `HTTP ${response.status}` };
    }

    const data = (await response.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: string } }>;
    } | null;
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.trim() === "") {
      return { ok: false, reason: "模型返回内容为空" };
    }
    logger.debug("ai", "看图调用成功", { elapsedMs: Date.now() - startedAt, length: content.length });
    return { ok: true, content, elapsedMs: Date.now() - startedAt };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn("ai", "看图调用异常", { reason: reason.slice(0, 120), timeoutMs });
    return { ok: false, reason };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 从模型回复中提取 JSON 对象。
 *
 * 模型经常会这样回答，都必须能解析：
 *   1. 纯 JSON：`{"index": 3}`
 *   2. 带围栏：```json\n{"index": 3}\n```
 *   3. 带解释：`我认为应该点这个：{"index": 3}`
 *
 * @returns 解析出的对象；失败返回 null
 */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  if (!text) {
    return null;
  }

  // 先剥掉 markdown 围栏
  const withoutFence = text.replace(/```(?:json)?\s*([\s\S]*?)```/gi, "$1").trim();

  /** 尝试直接解析 */
  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // 继续尝试其它方式
    }
    return null;
  };

  const direct = tryParse(withoutFence);
  if (direct) {
    return direct;
  }

  /**
   * 若整体是数组，说明模型返回了列表而不是单个对象。
   *
   * 这种情况按失败处理，不做「取第一个元素」的猜测：
   * 决策必须是唯一的，猜错就是点错位置。
   * 明确返回 null 让上层回退到内置规则更安全。
   */
  const trimmedForArray = withoutFence.trim();
  if (trimmedForArray.startsWith("[")) {
    return null;
  }

  /**
   * 退一步：截取第一个 { 到最后一个 } 之间的内容。
   *
   * 这样能处理「解释 + JSON + 解释」的混合输出。
   * 用 lastIndexOf 而不是 indexOf 后面的第一个 }，
   * 是因为 JSON 可能嵌套多层的 { }。
   */
  const firstBrace = withoutFence.indexOf("{");
  const lastBrace = withoutFence.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return tryParse(withoutFence.slice(firstBrace, lastBrace + 1));
  }

  return null;
}

/**
 * 估算文本的 token 数量（粗略）。
 *
 * 用途：在把 UI 树塞给模型前做截断，避免超过上下文窗口被拒。
 * 中文按 1 字 1 token、英文按 4 字符 1 token 粗算，
 * 这个精度足够做「别超限」的判断，不需要引入 tokenizer 依赖。
 */
export function estimateTokens(text: string): number {
  let chinese = 0;
  let other = 0;
  for (const ch of text) {
    // 中日韩统一表意文字区间
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x4e00 && code <= 0x9fff) {
      chinese += 1;
    } else {
      other += 1;
    }
  }
  return chinese + Math.ceil(other / 4);
}
