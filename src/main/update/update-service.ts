/**
 * 更新服务：版本检查 → 下载 → 校验 → 安装 → 切换 → 重启。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么「强制更新」是产品要求而不是可选项
 *
 * 本程序靠 ADB 驱动真机完成自动化，App 一改版选择器就会失效。
 * 若允许用户跳过更新，他们会一直跑旧版本、一直失败，
 * 然后来问「为什么不好用」——这是最差的体验。
 * 因此有新版一律强制：不可关闭弹窗、不可 ESC、不可点遮罩关掉，
 * 只有「立即更新」与「退出程序」两条路。
 *
 * 但强制不等于粗暴：下载失败必须给出可操作的出路（去官网手动下载），
 * 而不是把人锁在一个永远转圈的死界面里。
 * ═══════════════════════════════════════════════════════════════════════════
 */

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../core/logger";
import {
  isNewerVersion,
  isShellCompatible,
  parseManifest,
  type UpdateManifest,
  type UpdatePhase,
  type UpdateState,
} from "../../shared/update";
import { downloadFile, verifySha256, type DownloadResult } from "./downloader";
import { PayloadManager } from "./payload-manager";

/** 取 URL 的域名部分用于日志（避免整条长链接刷屏，也不泄露带 token 的查询串） */
function shortHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl.slice(0, 40);
  }
}

export type { UpdatePhase, UpdateState };

/** 更新服务依赖 */
export interface UpdateServiceDeps {
  /** 远程清单候选地址（按优先级）；空数组表示未配置（开发态） */
  manifestUrls: string[];
  /** 当前版本 */
  currentVersion: string;
  /** 当前进程的可执行文件路径 */
  currentExePath: string;
  /** 用户数据目录 */
  userDataDir: string;
  /** 日志器 */
  logger: Logger;
  /** 状态变化回调 */
  onStateChange: (state: UpdateState) => void;
  /**
   * 启动新载荷并退出当前进程。
   *
   * @param exePath 新载荷的绝对路径
   * @param version 该载荷对应的版本号，会通过环境变量注入新进程，
   *                用于切断「清单谎报版本 → 无限重启」的循环
   */
  relaunch: (exePath: string, version: string) => void;
}

/** 检查清单的网络超时（多源回退下单源给足 15s，避免国内慢链路被误判为无更新） */
const MANIFEST_TIMEOUT_MS = 15_000;

/**
 * 更新服务。
 *
 * 实例状态机刻意保持线性：checking → available → downloading
 * → verifying → installing → ready。任何一步失败都进 failed，
 * 不允许跳步，这样界面只需按 phase 渲染即可，无需推断。
 */
export class UpdateService {
  private readonly deps: UpdateServiceDeps;
  private readonly payloads: PayloadManager;

  /** 当前状态 */
  private state: UpdateState;

  /** 已发现的清单，下载时复用 */
  private manifest: UpdateManifest | null = null;

  /** 中止下载用的信号 */
  private abortController: AbortController | null = null;

  /** 运行期轮询定时器（见 startPolling） */
  private pollTimer: NodeJS.Timeout | null = null;

  constructor(deps: UpdateServiceDeps) {
    this.deps = deps;
    this.payloads = new PayloadManager(deps.userDataDir, deps.currentVersion);
    this.state = {
      phase: "checking",
      currentVersion: deps.currentVersion,
    };
  }

  /** 读取当前状态 */
  getState(): UpdateState {
    return { ...this.state };
  }

  /** 更新状态并推送 */
  private setState(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, ...patch };
    this.deps.onStateChange(this.getState());
  }

  /**
   * 检查是否有新版本。
   *
   * 这里刻意吞掉所有网络异常并进入 up-to-date 而不是 failed：
   * 用户可能是没网、可能在公司代理后面，这种情况不应该拦住程序启动。
   * 强制更新针对的是「确认有新版」，而不是「查不到就禁止使用」。
   *
   * @returns 是否发现新版本
   */
  async check(): Promise<boolean> {
    const { manifestUrls, currentVersion, logger } = this.deps;

    // 未配置更新源：开发态或自建分发场景，直接跳过
    if (manifestUrls.length === 0) {
      logger.info("update", "未配置更新源，跳过版本检查");
      this.setState({ phase: "disabled" });
      return false;
    }

    this.setState({ phase: "checking" });

    /* ---- 多源拉清单：任一源成功即停止 ----
     * 国内直连 github.com 经常超时，清单拉不到会被按「无更新」静默处理，
     * 用户就收不到强制更新弹窗。因此按候选顺序逐个尝试（jsDelivr →
     * gh-proxy → GitHub 直连），全部失败才按无更新放行。 */
    let raw: unknown = null;
    let hitUrl = "";
    const failures: string[] = [];
    for (const manifestUrl of manifestUrls) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), MANIFEST_TIMEOUT_MS);
        try {
          const response = await fetch(manifestUrl, {
            signal: controller.signal,
            headers: { "User-Agent": "wanyaAuto-updater/1.0", Accept: "application/json" },
          });
          if (!response.ok) {
            failures.push(`${shortHost(manifestUrl)} HTTP ${response.status}`);
            continue;
          }
          raw = await response.json();
        } finally {
          clearTimeout(timer);
        }
        hitUrl = manifestUrl;
        break;
      } catch (error) {
        failures.push(`${shortHost(manifestUrl)} ${error instanceof Error ? error.message.slice(0, 60) : String(error)}`);
      }
    }

    if (raw === null) {
      // 所有源都失败：网络问题不应阻断启动，按无更新放行
      logger.warn("update", "版本检查异常（所有清单源均失败），按无更新处理", {
        sources: failures,
      });
      this.setState({ phase: "up-to-date" });
      return false;
    }

    try {
      logger.info("update", "清单命中源", { source: shortHost(hitUrl) });
      const result = parseManifest(raw);

      if (!result.ok) {
        // 清单格式错误要记 warn 并放行，不能让一个坏清单拦住所有人
        logger.warn("update", "远程版本清单格式非法", { error: result.error });
        this.setState({ phase: "up-to-date" });
        return false;
      }

      const manifest = result.manifest;
      logger.info("update", "版本检查完成", {
        current: currentVersion,
        remote: manifest.version,
      });

      if (!isNewerVersion(manifest.version, currentVersion)) {
        this.setState({ phase: "up-to-date", latestVersion: manifest.version });
        return false;
      }

      /* ---- 壳版本兼容性：壳太旧就要求重装完整包 ---- */
      if (!isShellCompatible(currentVersion, manifest.minShellVersion)) {
        logger.warn("update", "当前版本过旧，无法自动更新，需重新下载完整程序", {
          shell: currentVersion,
          required: manifest.minShellVersion,
        });
        this.manifest = manifest;
        this.setState({
          phase: "failed",
          latestVersion: manifest.version,
          needFullReinstall: true,
          error: `当前版本 ${currentVersion} 过旧，无法自动更新。请重新下载完整程序。`,
          fallbackUrl: manifest.fallbackUrl,
        });
        return true;
      }

      this.manifest = manifest;
      this.setState({
        phase: "available",
        latestVersion: manifest.version,
        notes: manifest.notes,
        totalBytes: manifest.size,
        fallbackUrl: manifest.fallbackUrl,
      });
      return true;
    } catch (error) {
      // 网络问题不应阻断启动
      logger.warn("update", "版本检查异常，按无更新处理", {
        reason: error instanceof Error ? error.message.slice(0, 120) : String(error),
      });
      this.setState({ phase: "up-to-date" });
      return false;
    }
  }

  /**
   * 启动运行期版本轮询。
   *
   * 背景：版本检查原本只在启动时跑一次。用户如果常年挂着程序
   * （本项目典型场景：挂机跑轮盘/星星任务数小时），发布新版后
   * 他们永远收不到强制更新弹窗，直到下次重启。
   *
   * 策略：
   * - 每 30 分钟重查一次清单（清单仅几 KB，三源回退最坏 ~45s，
   *   对挂机任务毫无影响）；
   * - 只在「确认无更新」状态下重查。一旦进入 available/downloading
   *   等后续阶段就停止轮询，避免覆盖进行中的下载状态；
   * - 检查自身吞掉所有网络异常，轮询不会因断网崩溃。
   */
  startPolling(intervalMs = 30 * 60_000): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      // 仅当停留在「无更新」时才重查；其他阶段说明弹窗流程已在进行
      if (this.state.phase !== "up-to-date") return;
      void this.check().catch(() => {
        /* check 内部已兜底，这里只防 Promise 未处理拒绝 */
      });
    }, intervalMs);
    // 不阻止进程退出
    this.pollTimer.unref?.();
  }

  /** 停止轮询（退出时调用，保持对称性；unref 后其实不停也能退出） */
  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * 执行下载、校验、安装、切换，并在成功后重启。
   *
   * 每一步失败都会让状态进入 failed 并附带可操作的建议，
   * 界面据此展示「去官网手动下载」按钮。
   */
  async downloadAndInstall(): Promise<void> {
    const { logger, currentVersion, userDataDir } = this.deps;
    const manifest = this.manifest;

    if (!manifest) {
      this.setState({ phase: "failed", error: "没有可用的更新信息，请重新检查版本" });
      return;
    }

    const tempDir = join(userDataDir, "update-temp");
    /**
     * 载荷形态分流（2027-01-02 启动慢优化）：
     *   zip-dir（新）—— win-unpacked 目录 zip，客户端解压后直跑原生 exe；
     *   exe（旧清单缺省）—— portable 载荷，拉起后还要二次自解压。
     */
    const isZipPayload = manifest.format === "zip-dir";
    const tempFile = join(
      tempDir,
      `payload-${manifest.version}.${isZipPayload ? "zip" : "exe"}`,
    );

    try {
      /* ---- 1. 下载 ---- */
      if (!existsSync(tempDir)) {
        mkdirSync(tempDir, { recursive: true });
      }
      // 清掉上次失败留下的半截文件
      if (existsSync(tempFile)) {
        rmSync(tempFile, { force: true });
      }

      this.abortController = new AbortController();
      this.setState({ phase: "downloading", percent: 0, receivedBytes: 0 });

      /**
       * 多源下载：主地址失败后依次尝试 mirrors（如 Cloudflare R2 镜像）。
       * 每个源下完都必须过同一份 sha256——镜像内容不符直接换源或报错，
       * 绝不允许「某个源下完就直接装」。取消信号贯穿所有源，
       * 用户点「退出」时正在试的源也会立即中断。
       */
      const candidateUrls = [manifest.url, ...(manifest.mirrors ?? [])].filter(
        (u, i, arr) => arr.indexOf(u) === i,
      );
      let download: DownloadResult | null = null;
      const downloadFailures: string[] = [];
      for (const candidateUrl of candidateUrls) {
        download = await downloadFile({
          url: candidateUrl,
          destination: tempFile,
          signal: this.abortController.signal,
          onProgress: (progress) => {
            this.setState({
              phase: "downloading",
              percent: progress.percent,
              receivedBytes: progress.received,
              totalBytes: progress.total || manifest.size,
            });
          },
        });
        if (download.ok) {
          if (candidateUrl !== manifest.url) {
            logger.info("update", "主源失败，已从备用源下载成功", {
              source: shortHost(candidateUrl),
            });
          }
          break;
        }
        downloadFailures.push(`${shortHost(candidateUrl)} ${download.reason}`);
        // 用户主动取消：不再尝试其它源
        if (this.abortController.signal.aborted) {
          break;
        }
      }

      if (!download || !download.ok) {
        logger.error("update", "下载失败", {
          reason: download?.reason ?? "无结果",
          sources: downloadFailures,
        });
        this.setState({
          phase: "failed",
          error: `下载失败：${download?.reason ?? "所有源均不可用"}`,
          // 关键：失败必须给出路，不能把人锁死
          fallbackUrl: manifest.fallbackUrl,
        });
        return;
      }

      /* ---- 2. 校验 ---- */
      this.setState({ phase: "verifying", percent: 100 });

      /**
       * 双重校验：
       * 下载时已边下边算过哈希，这里再用独立入口复核一次。
       * 看似重复，但这一步挡住了「磁盘写入被其它进程篡改」这类极端情况，
       * 而校验一个 120MB 文件只需约 0.3 秒，代价极低。
       */
      const hashOk =
        download.sha256.toLowerCase() === manifest.sha256.toLowerCase() &&
        verifySha256(tempFile, manifest.sha256);

      if (!hashOk) {
        logger.error("update", "校验失败，载荷可能被篡改或下载损坏", {
          expected: manifest.sha256.slice(0, 12),
          actual: download.sha256.slice(0, 12),
        });
        this.setState({
          phase: "failed",
          error: "更新包校验失败，文件可能已损坏。请重试或手动下载。",
          fallbackUrl: manifest.fallbackUrl,
        });
        return;
      }

      /* ---- 3. 安装到载荷目录 ---- */
      this.setState({ phase: "installing" });
      const installedPath = isZipPayload
        ? this.payloads.installZip(tempFile, manifest.version)
        : this.payloads.install(tempFile, manifest.version);

      if (!installedPath) {
        /**
         * 安装失败最常见的两个原因，都直接把话说清楚：
         * 1. 下载到的不是真正的可执行文件（清单指向了错误的资源）
         * 2. 磁盘空间不足或权限受限
         *
         * 不写含糊的「安装失败」，因为用户看到这句话无法采取任何行动。
         */
        logger.error("update", "安装载荷失败", {
          likely: "文件不是合法的 Windows 可执行文件，或磁盘空间/权限不足",
        });
        this.setState({
          phase: "failed",
          error: "更新包装不上：文件可能不是完整的程序，或磁盘空间不足。建议去官网手动下载。",
          fallbackUrl: manifest.fallbackUrl,
        });
        return;
      }

      /* ---- 4. 切换启用版本 ---- */
      if (!this.payloads.activate(manifest.version, installedPath)) {
        logger.error("update", "切换版本失败");
        this.setState({
          phase: "failed",
          error: "切换版本失败，请手动下载完整程序。",
          fallbackUrl: manifest.fallbackUrl,
        });
        return;
      }

      /* ---- 5. 清理临时文件与过期载荷 ---- */
      try {
        rmSync(tempFile, { force: true });
      } catch {
        // 清理失败不影响更新结果
      }
      const removed = this.payloads.cleanupOld();
      if (removed.length > 0) {
        logger.info("update", "已清理过期载荷", { versions: removed });
      }

      /* ---- 6. 准备重启 ---- */
      logger.info("update", "更新完成，准备重启", {
        from: currentVersion,
        to: manifest.version,
      });
      this.setState({ phase: "ready", latestVersion: manifest.version });

      // 必须把版本号一并传下去，否则新进程无法得知自己是哪个载荷
      this.deps.relaunch(installedPath, manifest.version);
    } catch (error) {
      logger.error("update", "更新过程异常", undefined, error);
      this.setState({
        phase: "failed",
        error: `更新过程出错：${error instanceof Error ? error.message : String(error)}`,
        fallbackUrl: manifest.fallbackUrl,
      });
    }
  }

  /** 取消进行中的下载（供「退出程序」按钮使用） */
  cancel(): void {
    this.abortController?.abort();
  }

  /**
   * 启动时检查是否需要切换到已安装的新载荷。
   *
   * 这个逻辑必须放在最早期：若上一次更新已装好新版但还没重启，
   * 本次启动就应该直接拉起新版，而不是又跑一遍旧版。
   *
   * @returns 目标载荷信息；无需切换返回 null
   */
  resolvePendingPayload(): { version: string; exePath: string } | null {
    const target = this.payloads.resolveTarget(this.deps.currentExePath, this.deps.currentVersion);
    if (target) {
      this.deps.logger.info("update", "检测到已安装的新版本，切换到该载荷", {
        from: this.deps.currentVersion,
        to: target.version,
      });
    }
    return target;
  }
}
