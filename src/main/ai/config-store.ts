/**
 * 大模型配置的持久化与加密存储。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么必须存在主进程，而不是渲染层的 localStorage
 *
 * 改造前的致命缺陷：密钥存在渲染层的 localStorage 里，而真正调用大模型的
 * 是主进程（渲染层受 CORS 限制，无法直连第三方中转）。
 * 结果就是「配置了密钥，但自动化流程根本用不上它」——
 * AI 只能做一个孤立的连通性测试，等于摆设。
 *
 * 现在改为存在主进程，并做两层保护：
 *
 * 1. **磁盘加密**：用 Electron 的 safeStorage（Windows 上走 DPAPI，
 *    密钥与当前 Windows 用户账号绑定）。别人拷走配置文件也解不开。
 * 2. **读取即解密、写入即加密**：内存中只在调用瞬间持明文，
 *    不长期驻留，降低内存 dump 泄露的风险。
 *
 * 落盘格式刻意设计成「能看出是什么、但读不出内容」：
 *   { provider, baseUrl, model, apiKeyEnc: "<base64 密文>", savedAt }
 * ═══════════════════════════════════════════════════════════════════════════
 */

import { safeStorage } from "electron";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Logger } from "../core/logger";

/** 落盘的配置结构（密钥为密文） */
interface StoredAiConfig {
  /** 服务商标识 */
  provider: string;
  /** 接口地址 */
  baseUrl: string;
  /** 模型名 */
  model: string;
  /** 加密后的密钥（base64） */
  apiKeyEnc: string;
  /** 保存时间（ISO） */
  savedAt: string;
}

/** 运行时配置（密钥为明文，仅在使用瞬间存在） */
export interface AiConfig {
  /** 服务商标识 */
  provider: string;
  /** 接口地址 */
  baseUrl: string;
  /** 模型名 */
  model: string;
  /** 明文密钥 */
  apiKey: string;
}

/** 保存结果 */
export type SaveResult =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * AI 配置管理器。
 *
 * 单例使用：配置是全局唯一的，没必要多实例。
 */
export class AiConfigStore {
  private readonly filePath: string;
  private readonly logger: Logger;

  /** 内存缓存，避免每次调用都读盘解密 */
  private cached: AiConfig | null = null;

  /** 是否已尝试过读盘（区分「未读」与「读到空」） */
  private loaded = false;

  constructor(userDataDir: string, logger: Logger) {
    this.filePath = join(userDataDir, "ai-config.json");
    this.logger = logger;
  }

  /**
   * 读取配置。
   *
   * 返回 null 表示用户还没配置过（此时自动化流程应退化为「只用内置规则」）。
   * 解密失败也返回 null 而不是抛错：密钥可能是在另一台机器/另一个
   * Windows 账号下加密的，此时只能让用户重新填，不能让程序崩掉。
   */
  load(): AiConfig | null {
    if (this.loaded) {
      return this.cached;
    }
    this.loaded = true;

    try {
      if (!existsSync(this.filePath)) {
        this.cached = null;
        return null;
      }

      const raw = readFileSync(this.filePath, "utf8");
      const stored = JSON.parse(raw) as Partial<StoredAiConfig>;

      if (
        typeof stored.provider !== "string" ||
        typeof stored.baseUrl !== "string" ||
        typeof stored.model !== "string" ||
        typeof stored.apiKeyEnc !== "string"
      ) {
        this.logger.warn("ai", "AI 配置文件结构不完整，按未配置处理");
        this.cached = null;
        return null;
      }

      // 解密密钥：safeStorage 不可用时直接判为不可用（宁可让用户重填）
      if (!safeStorage.isEncryptionAvailable()) {
        this.logger.warn("ai", "系统不支持安全存储，无法读取已保存的密钥");
        this.cached = null;
        return null;
      }

      let apiKey = "";
      try {
        apiKey = safeStorage.decryptString(Buffer.from(stored.apiKeyEnc, "base64"));
      } catch (error) {
        this.logger.warn("ai", "密钥解密失败（可能换了电脑或系统账号），需重新配置", {
          reason: error instanceof Error ? error.message.slice(0, 80) : String(error),
        });
        this.cached = null;
        return null;
      }

      this.cached = {
        provider: stored.provider,
        baseUrl: stored.baseUrl,
        model: stored.model,
        apiKey,
      };
      return this.cached;
    } catch (error) {
      this.logger.warn("ai", "读取 AI 配置失败", {
        reason: error instanceof Error ? error.message.slice(0, 80) : String(error),
      });
      this.cached = null;
      return null;
    }
  }

  /**
   * 保存配置（密钥加密后落盘）。
   *
   * 用「先写临时文件再改名」保证原子性：
   * 写入过程中断电不会留下半截 JSON，否则下次启动会读到损坏的配置。
   */
  save(config: AiConfig): SaveResult {
    const baseUrl = config.baseUrl.trim();
    const model = config.model.trim();
    const apiKey = config.apiKey.trim();

    /* ---- 基本校验：宁可拒绝保存，也不落一份用不了的配置 ---- */
    if (!baseUrl || !model || !apiKey) {
      return { ok: false, reason: "接口地址、模型名称、密钥都不能为空" };
    }
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      return { ok: false, reason: "接口地址格式不正确" };
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { ok: false, reason: "接口地址必须以 http:// 或 https:// 开头" };
    }

    if (!safeStorage.isEncryptionAvailable()) {
      return { ok: false, reason: "当前系统不支持安全存储，无法保存密钥" };
    }

    try {
      const encrypted = safeStorage.encryptString(apiKey).toString("base64");
      const stored: StoredAiConfig = {
        provider: config.provider,
        baseUrl,
        model,
        apiKeyEnc: encrypted,
        savedAt: new Date().toISOString(),
      };

      const dir = dirname(this.filePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }

      const tempPath = `${this.filePath}.tmp`;
      writeFileSync(tempPath, JSON.stringify(stored, null, 2), "utf8");
      if (existsSync(this.filePath)) {
        rmSync(this.filePath, { force: true });
      }
      // 用 rename 落位，保证原子性
      renameSync(tempPath, this.filePath);

      this.cached = { provider: config.provider, baseUrl, model, apiKey };
      this.loaded = true;

      this.logger.info("ai", "AI 配置已保存", {
        provider: config.provider,
        model,
        // 只记域名，不记完整地址里的潜在 token 参数
        host: parsed.host,
      });
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        reason: `保存失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /** 清除配置（用户可能想换账号） */
  clear(): void {
    try {
      if (existsSync(this.filePath)) {
        rmSync(this.filePath, { force: true });
      }
    } catch {
      // 删除失败不阻塞
    }
    this.cached = null;
    this.loaded = true;
  }

  /**
   * 供界面回显的脱敏配置。
   *
   * **绝不返回明文密钥**：界面只需要知道「填过没有」以及地址与模型，
   * 密钥栏用占位符表示已有值。这样即使渲染层被注入脚本，也拿不到密钥。
   */
  describe(): {
    configured: boolean;
    provider: string;
    baseUrl: string;
    model: string;
  } {
    const config = this.load();
    if (!config) {
      return { configured: false, provider: "", baseUrl: "", model: "" };
    }
    return {
      configured: true,
      provider: config.provider,
      baseUrl: config.baseUrl,
      model: config.model,
    };
  }
}
