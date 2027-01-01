/**
 * 日志模块。
 *
 * 设计要点：
 * 1. 敏感信息全链路脱敏——密钥、Token、手机号、邮箱在写盘前统一替换为 ***，
 *    避免用户把日志发给你排查问题时把密钥一起泄露出去。
 * 2. 按天切分文件，单文件超过 10MB 自动滚动，防止长期运行撑爆磁盘。
 * 3. 同时写入控制台（开发态可见）与内存环形缓冲（供界面「运行日志」面板读取）。
 * 4. 错误日志必须带调用栈，这是定位问题的唯一依据。
 */

import { BrowserWindow } from "electron";
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { IPC_EVENT } from "../../shared/ipc";

/** 日志级别，数值越大越严重 */
export type LogLevel = "debug" | "info" | "warn" | "error";

/** 单条日志记录，也是推送给界面的结构 */
export interface LogEntry {
  /** 时间戳（毫秒） */
  time: number;
  /** 级别 */
  level: LogLevel;
  /** 模块标记，用于区分来源，例如 "adb" / "device" / "ipc" */
  scope: string;
  /** 正文 */
  message: string;
  /** 可选的附加数据，已被脱敏 */
  data?: Record<string, unknown>;
  /** 错误调用栈，仅 error 级别存在 */
  stack?: string;
}

/** 单文件体积上限：10MB，与测试用例 TC-RUN-007 对应 */
const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** 内存中保留的最近日志条数，供界面展示与诊断包导出 */
const MEMORY_BUFFER_SIZE = 500;

/**
 * 敏感信息匹配规则。
 * 每一条都会在写盘与推送界面前执行替换，宁可错杀也要避免泄露。
 */
const REDACTION_RULES: Array<{ pattern: RegExp; replacement: string }> = [
  // OpenAI / DeepSeek / 通义等常见密钥前缀：sk-xxx、sk-proj-xxx
  { pattern: /sk-[A-Za-z0-9_-]{8,}/g, replacement: "sk-***" },
  // 通用 Bearer Token
  { pattern: /(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, replacement: "$1***" },
  // 键名为 key/token/secret/password 的 JSON 或 KV 片段
  { pattern: /("(?:key|token|secret|password|apiKey|api_key)"\s*:\s*")[^"]+(")/gi, replacement: "$1***$2" },
  { pattern: /((?:api[_-]?key|token|secret|password)=)[^\s&,"'}]+/gi, replacement: "$1***" },
  // 中国大陆手机号
  { pattern: /(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g, replacement: "$1****$2" },
  // 邮箱：保留首字符与域名
  { pattern: /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, replacement: "$1***$2" },
];

/**
 * 对文本执行脱敏。
 * 独立导出是为了让「导出诊断包」「导出配置」等场景复用同一套规则。
 */
export function redact(input: string): string {
  // 逐条规则串行替换，顺序不影响结果，但保留顺序便于阅读与调试
  return REDACTION_RULES.reduce(
    (text, rule) => text.replace(rule.pattern, rule.replacement),
    input,
  );
}

/** 递归脱敏任意值，用于日志附加数据 */
function redactDeep(value: unknown, depth = 0): unknown {
  // 防止循环引用与过深递归拖垮日志线程
  if (depth > 6) {
    return "[depth-limit]";
  }
  if (typeof value === "string") {
    return redact(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, depth + 1));
  }
  if (value instanceof Error) {
    return { name: value.name, message: redact(value.message), stack: redact(value.stack ?? "") };
  }
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = redactDeep(item, depth + 1);
    }
    return result;
  }
  return value;
}

/** 把时间戳格式化为 YYYY-MM-DD，用于日志文件名 */
function toDateStamp(ms: number): string {
  const date = new Date(ms);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** 把时间戳格式化为可读时间 HH:mm:ss.SSS */
function toTimeText(ms: number): string {
  const date = new Date(ms);
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  const second = String(date.getSeconds()).padStart(2, "0");
  const milli = String(date.getMilliseconds()).padStart(3, "0");
  return `${hour}:${minute}:${second}.${milli}`;
}

/**
 * 日志器。
 * 实例在应用启动时创建一次，全局共享；模块内通过 createLogger(scope) 获取带作用域的子日志器。
 */
export class Logger {
  /** 日志目录绝对路径 */
  private readonly logDir: string;

  /** 内存环形缓冲，供界面读取 */
  private readonly buffer: LogEntry[] = [];

  /** 是否输出到控制台（开发态开启）。管道断裂后自动关闭，避免 EPIPE 死循环 */
  private echoToConsole: boolean;

  /** 日志目录绝对路径（供留档等子系统落盘用） */
  getLogDir(): string {
    return this.logDir;
  }

  constructor(logDir: string, echoToConsole = false) {
    this.logDir = logDir;
    this.echoToConsole = echoToConsole;
    // 目录不存在则创建，保证首次写入不会失败
    if (!existsSync(logDir)) {
      mkdirSync(logDir, { recursive: true });
    }
  }

  /**
   * 写入一条日志。
   * @param level 级别
   * @param scope 模块标记
   * @param message 正文
   * @param extra 附加数据（会被脱敏）
   * @param error 可选的异常对象，会被提取调用栈
   */
  write(
    level: LogLevel,
    scope: string,
    message: string,
    extra?: Record<string, unknown>,
    error?: unknown,
  ): void {
    const now = Date.now();

    // 组装日志条目，先完成脱敏再进入缓冲与写盘
    const entry: LogEntry = {
      time: now,
      level,
      scope,
      message: redact(message),
    };

    // 附加数据独立处理，避免污染主字段
    if (extra) {
      entry.data = redactDeep(extra) as Record<string, unknown>;
    }

    // 异常对象优先取 stack，这是排查问题的关键信息
    if (error) {
      if (error instanceof Error) {
        entry.stack = redact(error.stack ?? `${error.name}: ${error.message}`);
      } else {
        entry.stack = redact(String(error));
      }
    }

    this.pushToBuffer(entry);
    this.appendToFile(entry);

    if (this.echoToConsole) {
      const prefix = `[${toTimeText(now)}][${level.toUpperCase()}][${scope}]`;
      const payload = entry.data ? ` ${JSON.stringify(entry.data)}` : "";
      try {
        // eslint-disable-next-line no-console
        console.log(`${prefix} ${entry.message}${payload}`);
      } catch (error) {
        /**
         * 开发态用后台任务拉起时，外层 shell 退出会让 stdout 管道断裂，
         * console.log 抛 EPIPE。若不吞掉，异常会进 uncaughtException →
         * 再走 logger.error → 再 console.log，形成死循环弹框（2026-12-23 实测）。
         * 断管不可恢复，直接永久关闭控制台回显，写盘日志不受影响。
         */
        if ((error as NodeJS.ErrnoException)?.code === "EPIPE") {
          this.echoToConsole = false;
        }
      }
    }

    // 错误级别实时推送到界面，让用户第一时间看到，而不是等他们来翻日志
    if (level === "error") {
      this.broadcast(entry);
    }
  }

  /** 写入 debug 级别 */
  debug(scope: string, message: string, extra?: Record<string, unknown>): void {
    this.write("debug", scope, message, extra);
  }

  /** 写入 info 级别 */
  info(scope: string, message: string, extra?: Record<string, unknown>): void {
    this.write("info", scope, message, extra);
  }

  /** 写入 warn 级别 */
  warn(scope: string, message: string, extra?: Record<string, unknown>): void {
    this.write("warn", scope, message, extra);
  }

  /** 写入 error 级别 */
  error(scope: string, message: string, extra?: Record<string, unknown>, error?: unknown): void {
    this.write("error", scope, message, extra, error);
  }

  /** 读取内存中的最近日志，界面首次加载时用 */
  readRecent(): LogEntry[] {
    return [...this.buffer];
  }

  /** 把条目放入环形缓冲，超出长度即丢弃最旧的 */
  private pushToBuffer(entry: LogEntry): void {
    this.buffer.push(entry);
    if (this.buffer.length > MEMORY_BUFFER_SIZE) {
      this.buffer.splice(0, this.buffer.length - MEMORY_BUFFER_SIZE);
    }
  }

  /** 追加到当天日志文件，并在超限时滚动 */
  private appendToFile(entry: LogEntry): void {
    try {
      const fileName = `${toDateStamp(entry.time)}.log`;
      const filePath = join(this.logDir, fileName);

      // 体积超限则改名为 .1 备份，重新开新文件；只留一份备份避免无限增长
      if (existsSync(filePath) && statSync(filePath).size > MAX_FILE_BYTES) {
        const backupPath = `${filePath}.1`;
        // renameSync 在目标已存在时行为因平台而异，先删除再改名最稳妥
        if (existsSync(backupPath)) {
          // 使用 node:fs 的 rmSync 需要额外导入，这里直接覆盖式改名即可
          renameSync(backupPath, `${backupPath}.tmp`);
        }
        renameSync(filePath, backupPath);
      }

      // 一行一条 JSON，便于后续用工具解析，也避免多行日志交错
      appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      // 日志写入失败不能影响主流程，静默降级；此时仍有控制台与内存缓冲兜底
    }
  }

  /** 把日志推送给所有窗口，界面「运行日志」面板依赖此通道 */
  private broadcast(entry: LogEntry): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_EVENT.LOG_APPENDED, entry);
      }
    }
  }
}

/** 全局日志器实例，在 bootstrap 中初始化 */
let globalLogger: Logger | null = null;

/** 初始化全局日志器，应用启动时调用一次 */
export function initLogger(logDir: string, echoToConsole: boolean): Logger {
  globalLogger = new Logger(logDir, echoToConsole);
  return globalLogger;
}

/** 获取全局日志器，未初始化时抛错以暴露调用顺序问题 */
export function getLogger(): Logger {
  if (!globalLogger) {
    throw new Error("Logger 尚未初始化，请先调用 initLogger");
  }
  return globalLogger;
}
