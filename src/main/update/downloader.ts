/**
 * 载荷下载器。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 核心安全要求：下载的东西在验证通过前一律不可信
 *
 * 因此下载流程刻意分成「先落临时文件 → 边下边算哈希 → 哈希对上才改名」三步。
 * 绝不能边下边往最终位置写——那样一旦网络中断或文件被篡改，
 * 磁盘上就留下一个半截的、看起来「已安装」的载荷，下次启动必然崩溃。
 * ═══════════════════════════════════════════════════════════════════════════
 */

import { createHash } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname } from "node:path";
import http from "node:http";
import https from "node:https";

/** 下载进度回调 */
export interface DownloadProgress {
  /** 已接收字节数 */
  received: number;
  /** 总字节数；服务器未提供 Content-Length 时为 0 */
  total: number;
  /** 百分比 0–100；总数未知时为 -1 */
  percent: number;
  /** 瞬时速度（字节/秒） */
  bytesPerSecond: number;
}

/** 下载选项 */
export interface DownloadOptions {
  /** 源地址（必须是 http/https，已在上游校验） */
  url: string;
  /** 落盘目标路径（临时文件） */
  destination: string;
  /** 超时毫秒数，覆盖「服务器不响应」的挂死情况 */
  timeoutMs?: number;
  /** 进度回调 */
  onProgress?: (progress: DownloadProgress) => void;
  /** 取消信号 */
  signal?: AbortSignal;
  /** 最多跟随几次重定向，防止无限跳转 */
  maxRedirects?: number;
}

/** 下载结果 */
export type DownloadResult =
  | { ok: true; bytes: number; sha256: string }
  | { ok: false; reason: string };

/** 默认超时：单次连接与单次静默读取的最长等待 */
const DEFAULT_TIMEOUT_MS = 30_000;

/** 最大重定向次数 */
const DEFAULT_MAX_REDIRECTS = 5;

/**
 * 下载文件并计算其 SHA-256。
 *
 * 为什么边下边算哈希而不是下完再算：
 * 大文件（约 120MB）下完再读一遍会多花 1–2 秒且多一次磁盘 IO；
 * 边下边算几乎是零成本，还能提早发现内容异常。
 *
 * @returns 成功时给出字节数与哈希；失败时给出可读原因
 */
export async function downloadFile(options: DownloadOptions): Promise<DownloadResult> {
  const {
    url,
    destination,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    onProgress,
    signal,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
  } = options;

  // 目标目录必须存在，否则 createWriteStream 会 ENOENT
  const dir = dirname(destination);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  // 先清掉可能残留的旧临时文件，避免追加写入导致哈希错乱
  try {
    if (existsSync(destination)) {
      rmSync(destination, { force: true });
    }
  } catch {
    // 清理失败不阻塞，下面用 'w' 标志重新创建也会截断
  }

  return await new Promise<DownloadResult>((resolve) => {
    let settled = false;
    /** 结束回调，保证只被调用一次 */
    const finish = (result: DownloadResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    /** 递归发起请求，支持重定向 */
    const request = (targetUrl: string, redirectsLeft: number): void => {
      if (signal?.aborted) {
        finish({ ok: false, reason: "已取消" });
        return;
      }

      let parsed: URL;
      try {
        parsed = new URL(targetUrl);
      } catch {
        finish({ ok: false, reason: "下载地址格式非法" });
        return;
      }

      // 双保险：上游已校验过协议，这里再拦一次，防止重定向跳到 file://
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        finish({ ok: false, reason: `不支持的协议 ${parsed.protocol}` });
        return;
      }

      const client = parsed.protocol === "https:" ? https : http;
      const req = client.get(
        parsed,
        {
          // 部分 CDN 会对无 UA 的请求返回 403
          headers: {
            "User-Agent": "wanyaAuto-updater/1.0",
            Accept: "application/octet-stream,*/*",
          },
          timeout: timeoutMs,
        },
        (res) => {
          const status = res.statusCode ?? 0;

          /* ---- 重定向 ---- */
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume(); // 丢弃响应体，释放 socket
            if (redirectsLeft <= 0) {
              finish({ ok: false, reason: "重定向次数过多" });
              return;
            }
            const next = new URL(res.headers.location, parsed).toString();
            request(next, redirectsLeft - 1);
            return;
          }

          /* ---- 非 2xx 视为失败 ---- */
          if (status < 200 || status >= 300) {
            res.resume();
            finish({ ok: false, reason: `服务器返回 HTTP ${status}` });
            return;
          }

          const total = Number(res.headers["content-length"] ?? 0) || 0;
          const hash = createHash("sha256");
          const out = createWriteStream(destination, { flags: "w" });

          let received = 0;
          const startedAt = Date.now();

          /** 上报一次进度 */
          const report = (): void => {
            if (!onProgress) {
              return;
            }
            const elapsedMs = Math.max(1, Date.now() - startedAt);
            onProgress({
              received,
              total,
              percent: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : -1,
              bytesPerSecond: Math.round((received / elapsedMs) * 1000),
            });
          };

          res.on("data", (chunk: Buffer) => {
            received += chunk.length;
            hash.update(chunk);
            report();
          });

          res.on("aborted", () => {
            out.destroy();
            finish({ ok: false, reason: "连接被中断" });
          });

          res.on("error", (error) => {
            out.destroy();
            finish({ ok: false, reason: `接收数据失败：${error.message}` });
          });

          res.pipe(out);

          out.on("error", (error) => {
            finish({ ok: false, reason: `写入文件失败：${error.message}` });
          });

          out.on("finish", () => {
            out.close(() => {
              // 校验长度：服务器给了 Content-Length 就必须完全一致
              if (total > 0 && received !== total) {
                finish({
                  ok: false,
                  reason: `下载不完整（应为 ${total} 字节，实收 ${received} 字节）`,
                });
                return;
              }
              finish({ ok: true, bytes: received, sha256: hash.digest("hex") });
            });
          });
        },
      );

      /* ---- 连接层异常 ---- */
      req.on("timeout", () => {
        req.destroy();
        finish({ ok: false, reason: "下载超时，请检查网络" });
      });
      req.on("error", (error) => {
        finish({ ok: false, reason: `网络错误：${error.message}` });
      });

      // 用户取消时立即炸掉请求
      signal?.addEventListener("abort", () => {
        req.destroy();
        finish({ ok: false, reason: "已取消" });
      });
    };

    request(url, maxRedirects);
  });
}

/**
 * 校验下载文件的 SHA-256。
 *
 * 单独提供而不是只依赖下载时的边下边算：
 * 万一以后改成「复用已下载文件」，仍需要一个独立的校验入口。
 *
 * @returns true 表示一致
 */
export function verifySha256(filePath: string, expected: string): boolean {
  try {
    if (!existsSync(filePath)) {
      return false;
    }
    const size = statSync(filePath).size;
    if (size === 0) {
      return false;
    }
    // 同步读取大文件会占内存，这里改为流式计算由 hashFile 完成
    return hashFileSync(filePath) === expected.toLowerCase();
  } catch {
    return false;
  }
}

/** 同步计算文件 SHA-256（供校验使用，避免额外的异步复杂度） */
function hashFileSync(filePath: string): string {
  // 用 readFileSync 而非流：载荷约 120MB，一次性读入峰值可接受，
  // 且避免在更新这种一次性流程里引入流式状态机
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/**
 * 把校验通过的临时文件改名到最终位置。
 *
 * 用 rename 而不是复制：同盘内 rename 是原子操作，
 * 不存在「复制到一半断电留下半个文件」的窗口。
 *
 * @returns true 表示落位成功
 */
export function commitDownload(tempPath: string, finalPath: string): boolean {
  try {
    const dir = dirname(finalPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    // Windows 上 rename 不能覆盖已存在文件，先删掉目标
    if (existsSync(finalPath)) {
      rmSync(finalPath, { force: true });
    }
    renameSync(tempPath, finalPath);
    return true;
  } catch {
    return false;
  }
}
