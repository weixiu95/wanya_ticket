/**
 * 设备服务层。
 *
 * 作用：把 adb 驱动 + 诊断引擎 + UI 解析组合成一个「设备会话」，
 * 供主进程的 IPC 处理器调用。上层不需要知道 adb 的细节。
 *
 * 还负责：
 * 1. 定时轮询设备列表，变化时向界面推送事件（实现「插上线自动识别」）。
 * 2. 维护设备的 firstSeenAt，避免每次轮询都重置首次发现时间。
 */

import { BrowserWindow } from "electron";
import { IPC_EVENT } from "../../shared/ipc";
import type { DeviceInfo, DiagnosticReport } from "../../shared/types";
import type { UiDumpResult } from "../../shared/api";
import { DEVICE_POLL_INTERVAL_MS } from "../../shared/constants";
import { AdbDriver } from "./adb";
import { diagnose, invalidateConflictCache, killProcesses } from "./diagnostics";
import { parseUiTree } from "./ui-parser";
import { getLogger } from "../core/logger";

/** 设备服务，全局单例 */
export class DeviceService {
  /** adb 驱动 */
  private readonly driver: AdbDriver;

  /** 内置 adb 路径，用于排除自身进程 */
  private readonly adbPath: string;

  /** 端口 */
  private readonly port: number;

  /** 轮询定时器句柄 */
  private pollTimer: NodeJS.Timeout | null = null;

  /** 任务运行期间暂停轮询的标志（在途 tick 收尾时检查，不再续期） */
  private pollingPaused = false;

  /** 上一次诊断报告的设备签名，用于判断是否真的发生变化 */
  private lastSignature = "";

  /** 设备首次发现时间的缓存，key 为序列号 */
  private readonly firstSeen = new Map<string, number>();

  /** 最近一次诊断报告缓存，供同步读取 */
  private lastReport: DiagnosticReport | null = null;

  /**
   * 就绪闸门：准备动作（清理残留 adb）完成前，所有设备操作都要等待它。
   * 为 null 表示未启用闸门（尚未调用 prepareAndStartPolling）。
   */
  private readyGate: Promise<void> | null = null;

  /**
   * 正在进行中的诊断。
   * 用于并发去重：界面首屏请求与轮询循环会同时触发诊断，
   * 共享同一次执行结果，避免重复执行 adb 命令互相拖慢。
   */
  private diagnoseInFlight: Promise<DiagnosticReport> | null = null;

  constructor(params: { adbPath: string; port: number }) {
    this.adbPath = params.adbPath;
    this.port = params.port;
    this.driver = new AdbDriver(params.adbPath, params.port);
  }

  /** 暴露驱动给需要直接操作设备的模块（后续技能执行器会用到） */
  getDriver(): AdbDriver {
    return this.driver;
  }

  /** 当前使用的 adb 端口，供界面展示与诊断信息复用 */
  getPort(): number {
    return this.port;
  }

  /**
   * 启动前的准备闸门。
   *
   * 作用：清理残留 adb 需要约 1 秒（启动 PowerShell + 结束进程），
   * 若在创建窗口前同步等待，用户会盯着空白界面等一秒多。
   * 因此改为：窗口先显示，清理在后台跑，但要保证清理完成前
   * 任何设备操作都不会执行——否则会与残留进程争抢 USB 与端口。
   *
   * 实现：用一个 Promise 作为闸门，runDiagnose 在入口处 await 它。
   * 无论准备成功还是失败都必须放行（resolve），
   * 否则清理失败会让整个界面永久卡在「检测中」。
   *
   * @param prepare 准备动作（清理残留 adb）
   */
  async prepareAndStartPolling(prepare: () => Promise<void>): Promise<void> {
    const logger = getLogger();

    this.readyGate = (async () => {
      try {
        await prepare();
      } catch (error) {
        // 准备失败不阻断：后面 startServer 仍会尝试复用或新建服务。
        // 关键是这里绝不能再抛出——闸门一旦 reject，
        // 所有 await 它的设备操作都会失败，界面将永久卡在「检测中」。
        logger.warn("device", "启动准备失败，继续尝试正常启动", {
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    })();

    await this.readyGate;
    this.startPolling();
  }

  /** 等待就绪闸门打开；未启用闸门时立即返回 */
  private async waitUntilReady(): Promise<void> {
    if (this.readyGate) {
      await this.readyGate;
    }
  }

  /** 立即执行一次诊断 */
  async runDiagnose(forceRefreshConflicts = false): Promise<DiagnosticReport> {
    // 等待准备动作（清理残留 adb）完成，避免与残留进程争抢设备。
    // 注意：计时在闸门之后才开始，否则「等待清理」的耗时会污染诊断耗时统计，
    // 让日志里出现假的「诊断耗时偏长」告警。
    await this.waitUntilReady();

    /**
     * 诊断并发去重。
     *
     * 场景：界面首屏请求与轮询循环几乎同时触发诊断，
     * 两边各自执行一遍 adb devices + getprop（每台设备 7 次命令），
     * 在 USB 带宽有限的情况下互相拖慢，实测冷启动可从 2.3 秒劣化到 4 秒。
     *
     * 策略：强制刷新（用户点「重新检测」）必须拿到最新结果，串行排队；
     * 非强制调用若已有诊断在飞，直接共享那次结果，避免重复开销。
     */
    if (!forceRefreshConflicts && this.diagnoseInFlight) {
      return this.diagnoseInFlight;
    }

    // 强制刷新需要等当前这次做完，避免两次并发写 lastReport 造成状态错乱
    if (this.diagnoseInFlight) {
      await this.diagnoseInFlight.catch(() => {
        // 前一次失败不影响本次，忽略
      });
    }

    const task = this.executeDiagnose(forceRefreshConflicts);
    this.diagnoseInFlight = task;

    try {
      return await task;
    } finally {
      // 只有仍是自己这一轮时才清空，防止误清后来的任务
      if (this.diagnoseInFlight === task) {
        this.diagnoseInFlight = null;
      }
    }
  }

  /** 真正执行诊断的内部实现，由 runDiagnose 负责并发控制 */
  private async executeDiagnose(forceRefreshConflicts: boolean): Promise<DiagnosticReport> {
    const logger = getLogger();
    const startedAt = Date.now();

    const report = await diagnose({
      driver: this.driver,
      adbPath: this.adbPath,
      port: this.port,
      forceRefreshConflicts,
    });

    /**
     * 记录耗时并在异常慢时告警。
     *
     * 用途：诊断链路（adb 查询 + 属性读取 + 冲突检测）在低配机器、
     * 慢速数据线、或多个 adb 进程争抢设备时会显著变慢，
     * 表现为界面一直「检测中」。这条日志是定位该类问题的第一手证据。
     *
     * 阈值取 3 秒：冷启动时 adb 需要启动服务并枚举设备，
     * 稳定在 1~2.5 秒属于正常范围，用 2 秒会导致每次启动都误报。
     */
    const elapsed = Date.now() - startedAt;
    if (elapsed > 3_000) {
      logger.warn("device", "诊断耗时偏长", {
        elapsedMs: elapsed,
        deviceCount: report.devices.length,
      });
    } else {
      logger.debug("device", "诊断完成", { elapsedMs: elapsed });
    }

    // 修正设备首次发现时间：已存在的沿用旧值，新出现的写当前时间
    const now = Date.now();
    const devices: DeviceInfo[] = report.devices.map((device) => {
      const existing = this.firstSeen.get(device.serial);
      if (existing === undefined) {
        this.firstSeen.set(device.serial, now);
        return { ...device, firstSeenAt: now };
      }
      return { ...device, firstSeenAt: existing };
    });

    // 清理已断开设备的缓存，避免 Map 无限增长
    const presentSerials = new Set(devices.map((d) => d.serial));
    for (const serial of this.firstSeen.keys()) {
      if (!presentSerials.has(serial)) {
        this.firstSeen.delete(serial);
      }
    }

    const finalReport: DiagnosticReport = { ...report, devices };
    this.lastReport = finalReport;

    // 只在设备构成真的变化时才推送事件，避免每秒都触发界面重渲染
    const signature = finalReport.devices
      .map((d) => `${d.serial}:${d.state}:${d.foregroundPackage ?? ""}`)
      .join("|")
      .concat(`#${finalReport.hints.map((h) => h.code).join(",")}`);

    if (signature !== this.lastSignature) {
      this.lastSignature = signature;
      logger.debug("device", "设备状态发生变化", {
        usable: finalReport.usableCount,
        total: finalReport.devices.length,
      });
      this.broadcastReport(finalReport);
    }

    return finalReport;
  }

  /** 启动定时轮询 */
  startPolling(): void {
    this.pollingPaused = false;
    if (this.pollTimer) {
      return;
    }
    const logger = getLogger();
    logger.info("device", "启动设备轮询", { intervalMs: DEVICE_POLL_INTERVAL_MS });

    // 用串行自调用而不是 setInterval：
    // 单次诊断可能耗时超过轮询间隔，setInterval 会造成请求堆积
    const tick = async (): Promise<void> => {
      try {
        await this.runDiagnose();
      } catch (error) {
        logger.error("device", "设备轮询失败", undefined, error);
      }
      // 任务运行期间被暂停：不再挂下一次定时器，等 resumePolling 重启
      if (this.pollingPaused) {
        this.pollTimer = null;
        return;
      }
      this.pollTimer = setTimeout(() => {
        void tick();
      }, DEVICE_POLL_INTERVAL_MS);
      // 定时器不应阻止进程退出
      this.pollTimer.unref?.();
    };

    void tick();
  }

  /**
   * 暂停轮询（任务运行期间调用）。
   *
   * ══ 真机实测（2026-12-22，用户指出非广告节点耗时 10~20 秒）══
   * 诊断轮询每 ~2.6 秒跑一轮 adb 命令（getprop/dumpsys 等 7 条），
   * 与任务的截图/UI dump 抢同一条 USB 通道：任务里一次 screencap
   * 从 ~2 秒被拖到 6 秒，一次 uiautomator dump 拖到 11.5 秒。
   * 任务期间设备状态不会变（就是那一台在跑），暂停轮询直接省掉竞争。
   * 注意 stopPolling 只清定时器，在途的 tick 结束后仍会重挂，
   * 必须用这个标志位让在途 tick 收尾时不再续期。
   */
  pausePolling(): void {
    if (this.pollingPaused) {
      return;
    }
    this.pollingPaused = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    getLogger().debug("device", "任务运行中，暂停设备轮询");
  }

  /** 恢复轮询（任务结束后调用），并立刻补一次诊断刷新状态 */
  resumePolling(): void {
    if (!this.pollingPaused) {
      return;
    }
    this.pollingPaused = false;
    getLogger().debug("device", "任务结束，恢复设备轮询");
    this.startPolling();
  }

  /** 停止轮询 */
  stopPolling(): void {
    this.pollingPaused = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
      getLogger().info("device", "已停止设备轮询");
    }
  }

  /** 重启 adb 服务并返回新报告（界面「一键修复」） */
  async restartAdb(): Promise<DiagnosticReport> {
    getLogger().warn("device", "用户触发重启 adb 服务");
    try {
      await this.driver.restartServer();
    } catch (error) {
      getLogger().error("device", "重启 adb 服务失败", undefined, error);
    }
    // 重启后清空签名，强制触发一次界面刷新
    this.lastSignature = "";
    return this.runDiagnose();
  }

  /** 结束冲突的 adb 进程后重试 */
  async killConflictingAdb(): Promise<DiagnosticReport> {
    // 强制刷新一次，确保拿到的是当前真实的冲突进程而不是缓存
    const report = this.lastReport ?? (await this.runDiagnose(true));
    const pids = report.conflictingAdbPids;
    if (pids.length > 0) {
      getLogger().warn("device", "结束冲突 adb 进程", { pids });
      await killProcesses(pids);
      // 进程已被结束，缓存里的 PID 全部失效，必须清掉
      invalidateConflictCache();
      // 等待系统释放 USB 句柄后再重启服务
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      return this.restartAdb();
    }
    return report;
  }

  /**
   * 抓取截图，返回原始 PNG Buffer。
   *
   * 与 {@link screenshot} 的区别：那个返回 dataURL 供界面预览，
   * 这个返回原始字节供技能做像素分析（如定位首页任务图标）。
   * 两者的共同点是都要先等就绪闸门，避免与残留 adb 进程争抢设备。
   */
  async screenshotBuffer(serial: string): Promise<Buffer> {
    await this.waitUntilReady();
    const { buffer } = await this.driver.screenshot(serial);
    return buffer;
  }

  /**
   * 抓取截图，返回 dataURL。
   * 界面直接用它做预览，无需额外静态文件服务。
   */
  async screenshot(serial: string): Promise<{
    dataUrl: string;
    width: number;
    height: number;
    tookMs: number;
  }> {
    // 与诊断一样等闸门：清理残留 adb 期间不发起设备操作，避免抢占
    await this.waitUntilReady();

    const { buffer, tookMs } = await this.driver.screenshot(serial);

    // 从 PNG 的 IHDR 块读取真实宽高（偏移 16 起 8 字节，大端）
    // 比额外跑一次 wm size 更快，且保证与实际图像一致
    let width = 0;
    let height = 0;
    if (buffer.length > 24) {
      width = buffer.readUInt32BE(16);
      height = buffer.readUInt32BE(20);
    }

    return {
      dataUrl: `data:image/png;base64,${buffer.toString("base64")}`,
      width,
      height,
      tookMs,
    };
  }

  /** 抓取并解析 UI 树 */
  async dumpUi(serial: string): Promise<UiDumpResult> {
    // 同截图：闸门未放行前不触碰设备
    await this.waitUntilReady();

    const startedAt = Date.now();
    const xml = await this.driver.dumpUiXml(serial);
    const parsed = parseUiTree(xml);

    getLogger().debug("device", "UI 树抓取完成", {
      raw: parsed.rawNodeCount,
      kept: parsed.nodes.length,
      webViewHeavy: parsed.isWebViewHeavy,
    });

    return {
      nodes: parsed.nodes,
      rawNodeCount: parsed.rawNodeCount,
      packageName: parsed.packageName,
      tookMs: Date.now() - startedAt,
      isWebViewHeavy: parsed.isWebViewHeavy,
    };
  }

  /** 读取设备规格 */
  async getSpec(serial: string) {
    try {
      return await this.driver.getSpec(serial);
    } catch (error) {
      getLogger().error("device", "读取设备规格失败", { serial }, error);
      return null;
    }
  }

  /** 读取前台包名 */
  async getForegroundPackage(serial: string): Promise<string | null> {
    try {
      return await this.driver.getForegroundPackage(serial);
    } catch {
      return null;
    }
  }

  /** 关闭设备服务，程序退出时调用 */
  async dispose(): Promise<void> {
    this.stopPolling();
    await this.driver.killServer();
  }

  /** 把报告推送到所有窗口 */
  private broadcastReport(report: DiagnosticReport): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_EVENT.DEVICE_CHANGED, report);
      }
    }
  }
}
