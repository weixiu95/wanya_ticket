/**
 * 大模型接口连通性测试。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么这个测试必须放在主进程而不是渲染层
 *
 * 1. **CORS 限制**：渲染层在 Electron 里仍受同源策略约束，
 *    绝大多数第三方中转服务不允许浏览器直连，会直接报跨域错误 ——
 *    那样「测试连通性」就永远失败，用户会误以为自己密钥填错了。
 *
 * 2. **密钥安全**：密钥若在渲染层参与网络请求，就会进入页面上下文。
 *    一旦界面被注入脚本（例如某个广告页的 XSS），密钥会被直接读走。
 *    放主进程则密钥始终不离开受信任进程，只作为请求头使用一次。
 *
 * 3. **用户明确要求**：消耗的是用户自己的 token，因此必须准确判断
 *    到底是「密钥错」「地址错」还是「模型名错」，不能笼统报失败。
 * ═══════════════════════════════════════════════════════════════════════════
 */

import { thinkingParams } from "./llm-client";

/** 测试参数 */
export interface AiTestParams {
  /** 接口地址，形如 https://api.openai.com/v1 */
  baseUrl: string;
  /** 模型名，形如 gpt-4o-mini */
  model: string;
  /** 密钥 */
  apiKey: string;
}

/** 测试结果 */
export interface AiTestResult {
  /** 是否连通 */
  ok: boolean;
  /** 给人看的说明，失败时指出应该改哪一项 */
  message: string;
}

/** 测试请求超时：给足时间但不超过 20 秒，避免用户干等 */
const TEST_TIMEOUT_MS = 20_000;

/**
 * 把用户填的 baseUrl 补全成 chat/completions 的完整地址。
 *
 * 为什么要做兼容处理：
 * 用户可能填 `https://api.x.com`、`https://api.x.com/v1`、
 * 甚至直接填 `https://api.x.com/v1/chat/completions`。
 * 三种写法都很常见，若只认一种，用户会反复试错。
 *
 * @returns 完整的 chat/completions 地址
 */
function buildChatUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");

  // 已经填了完整路径，直接使用
  if (/\/chat\/completions$/i.test(trimmed)) {
    return trimmed;
  }

  // 已带版本号（/v1、/v4 等），只补路径
  if (/\/v\d+[a-z]*$/i.test(trimmed)) {
    return `${trimmed}/chat/completions`;
  }

  // 只有域名，补上 OpenAI 兼容的默认版本路径
  return `${trimmed}/v1/chat/completions`;
}

/**
 * 测试大模型接口是否可用。
 *
 * 用一次「最小对话请求」验证连通性：
 *   messages: [{ role: "user", content: "hi" }], max_tokens: 1
 * 这样消耗的 token 极少（通常 1–5 个），成本可忽略，
 * 却能同时验证「地址可达」「密钥有效」「模型名正确」三件事。
 *
 * @param params 测试参数
 * @returns 连通结果与可操作的提示
 */
export async function testAiConnection(params: AiTestParams): Promise<AiTestResult> {
  const baseUrl = params.baseUrl.trim();
  const model = params.model.trim();
  const apiKey = params.apiKey.trim();

  /* ---- 前置校验：缺项直接指出，不发无意义的请求 ---- */
  if (!baseUrl) {
    return { ok: false, message: "请填写接口地址，例如 https://api.openai.com/v1" };
  }
  if (!model) {
    return { ok: false, message: "请填写模型名称，例如 gpt-4o-mini" };
  }
  if (!apiKey) {
    return { ok: false, message: "请填写密钥（API Key）" };
  }

  /* ---- 地址协议校验：只允许 http/https ---- */
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return { ok: false, message: `接口地址格式不正确：${baseUrl}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: "接口地址必须以 http:// 或 https:// 开头" };
  }

  const chatUrl = buildChatUrl(baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);

  try {
    const response = await fetch(chatUrl, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "hi" }],
        // 只取 1 个 token，把成本压到最低
        max_tokens: 1,
        // 与正式调用一致：思考模式默认关闭。
        // qwen3.8-flash 在兼容模式下开思考 + 非流式可能直接 400，
        // 测试请求必须和真实请求走同样的参数，否则「测试通过、一跑就挂」
        ...thinkingParams(),
      }),
    });

    /* ---- 服务端明确拒绝：按状态码给出针对性的修改建议 ---- */
    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      const detail = extractErrorMessage(bodyText);

      if (response.status === 401) {
        return {
          ok: false,
          message: `密钥无效或已过期（401）。${detail || "请检查密钥是否复制完整，注意不要带多余空格。"}`,
        };
      }
      if (response.status === 403) {
        return {
          ok: false,
          message: `密钥无权访问该模型（403）。${detail || "请确认账号已开通该模型权限。"}`,
        };
      }
      if (response.status === 404) {
        return {
          ok: false,
          message:
            `接口地址或模型名不存在（404）。${detail || `请检查地址是否为 ${chatUrl}，以及模型名「${model}」是否正确。`}`,
        };
      }
      if (response.status === 429) {
        return {
          ok: false,
          message: `请求过于频繁或额度不足（429）。${detail || "请稍后重试，或检查账户余额。"}`,
        };
      }
      if (response.status >= 500) {
        return {
          ok: false,
          message: `服务端错误（${response.status}）。${detail || "这通常是对方服务的问题，请稍后重试。"}`,
        };
      }
      return {
        ok: false,
        message: `请求失败（HTTP ${response.status}）。${detail}`,
      };
    }

    /* ---- 2xx：再确认响应结构里确实有内容，避免 200 但返回错误体 ---- */
    const data = (await response.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: string } }>;
      error?: { message?: string };
    } | null;

    if (data?.error) {
      return { ok: false, message: `接口返回错误：${data.error.message ?? "未知原因"}` };
    }

    if (!data || !Array.isArray(data.choices)) {
      return {
        ok: false,
        message: "接口返回了无法识别的数据，请确认该地址是否兼容 OpenAI 的 /chat/completions 协议。",
      };
    }

    return {
      ok: true,
      message: `连接成功，模型「${model}」可以正常调用。`,
    };
  } catch (error) {
    /* ---- 网络层异常：区分超时与其它 ---- */
    if (error instanceof Error && error.name === "AbortError") {
      return { ok: false, message: `连接超时（超过 ${TEST_TIMEOUT_MS / 1000} 秒）。请检查网络或代理设置。` };
    }
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      message: `网络请求失败：${reason}。请检查接口地址、网络与代理设置。`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 从错误响应体里提取可读信息。
 *
 * 各家服务的错误结构不同，这里覆盖最常见的三种：
 *   { error: { message } } / { message } / 纯文本
 */
function extractErrorMessage(bodyText: string): string {
  if (!bodyText) {
    return "";
  }
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { message?: string };
      message?: string;
    };
    const message = parsed.error?.message ?? parsed.message;
    if (typeof message === "string" && message.trim() !== "") {
      // 限制长度，避免把整段 HTML 或超长堆栈塞进界面
      return message.slice(0, 300);
    }
  } catch {
    // 不是 JSON，按纯文本截断返回
  }
  return bodyText.slice(0, 300);
}
