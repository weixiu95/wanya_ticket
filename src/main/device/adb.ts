/**
 * ADB 驱动层。
 *
 * 这是整个程序与手机通信的唯一出口，所有手机操作最终都落到这里。
 *
 * 三个关键设计：
 * 1. 端口隔离：用 1317 而不是 adb 默认的 5037，避免与用户电脑上其它工具
 *    （星火插件、豌豆荚、Android Studio）的 adb 抢 USB 设备。
 * 2. 二进制安全：截图走 exec-out 拿原始字节并校验 PNG 魔数，
 *    失败则回退到「写入手机文件再 pull」的两步法。
 *    Windows 下直接拼 shell 管道有概率因换行转换把 PNG 写坏。
 * 3. 全部参数以数组形式传给 execFile，不经过 cmd 拼接，杜绝命令注入。
 */

import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  ADB_DEFAULT_TIMEOUT_MS,
  ADB_SCREENSHOT_TIMEOUT_MS,
  ADB_SERVER_PORT,
  ADB_DUMP_TIMEOUT_MS,
} from "../../shared/constants";
import type { AdbDeviceState, DeviceSpec, VendorKey } from "../../shared/types";
import { assertTapPurpose, type TapPurpose } from "../safety/vote-guard";

const execFileAsync = promisify(execFile);

/** 界面树临时文件的序号，避免同一毫秒里两次抓取写到同一个路径 */
let dumpSerial = 0;

/** 抓取失败后稍等再试，给轮播动画一个停下来的机会 */
function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** PNG 文件头魔数，用于校验截图数据是否完整 */
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * 从 dumpsys activity 里找出目标应用自己的任务号。
 *
 * 浏览器和 IdolChamp 会同时出现在这份输出里，必须按包名取任务，
 * 不能拿到当前前台（往往已经是浏览器）的那个号。
 */
export function findHostTaskId(dump: string, packageName: string): string | null {
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const taskLine = new RegExp(`Task\\{[^\\n#]*#(\\d+)[^\\n]*${escaped}`);
  const fromTask = dump.match(taskLine);
  if (fromTask?.[1]) {
    return fromTask[1];
  }
  const record = new RegExp(`${escaped}/[^\\s}]+\\s+t(\\d+)`);
  const fromRecord = dump.match(record);
  return fromRecord?.[1] ?? null;
}

/** 一条 adb 命令的执行结果 */
export interface AdbResult {
  /** 标准输出（二进制命令时为原始 Buffer） */
  stdout: string;
  /** 标准错误 */
  stderr: string;
  /** 退出码 */
  code: number;
}

/** adb 命令执行失败时抛出的结构化错误 */
export class AdbError extends Error {
  /** 出错的子命令，例如 "shell wm size" */
  readonly command: string;
  /** 目标设备序列号 */
  readonly serial: string | null;
  /** 退出码，超时或无进程时为 -1 */
  readonly code: number;
  /** stderr 内容 */
  readonly stderr: string;

  constructor(params: {
    message: string;
    command: string;
    serial: string | null;
    code: number;
    stderr: string;
    cause?: unknown;
  }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = "AdbError";
    this.command = params.command;
    this.serial = params.serial;
    this.code = params.code;
    this.stderr = params.stderr;
  }
}

/** `adb devices -l` 解析出的一条原始记录 */
interface RawDeviceLine {
  serial: string;
  state: AdbDeviceState;
  /** -l 附加信息，例如 "product:xxx model:Redmi_K60 device:alioth" */
  extra: string;
}

/**
 * 把 adb 报告的状态字符串归一化为枚举。
 * adb 在某些版本会输出 "no permissions" 这类带空格的串，需要兼容。
 */
function normalizeState(raw: string): AdbDeviceState {
  const text = raw.trim().toLowerCase();
  if (text === "device") return "device";
  if (text === "unauthorized") return "unauthorized";
  if (text === "offline") return "offline";
  if (text === "bootloader") return "bootloader";
  if (text === "recovery") return "recovery";
  return "unknown";
}

/**
 * 根据厂商原始字符串归类。
 * 归类结果用于给用户匹配对应的系统设置引导文案，
 * 这是小白用户最容易卡住的地方，所以匹配要尽量宽松。
 */
function normalizeVendor(manufacturer: string, brand: string): VendorKey {
  const text = `${manufacturer} ${brand}`.toLowerCase();
  if (/xiaomi|redmi|poco|mi\b/.test(text)) return "xiaomi";
  if (/huawei/.test(text)) return "huawei";
  if (/honor/.test(text)) return "honor";
  if (/oppo|realme|oneplus/.test(text)) {
    // 一加与 realme 现在是 OPPO 子品牌，但设置路径不同，需分开处理
    if (/oneplus/.test(text)) return "oneplus";
    if (/realme/.test(text)) return "realme";
    return "oppo";
  }
  if (/vivo|iqoo/.test(text)) return "vivo";
  if (/samsung/.test(text)) return "samsung";
  if (/meizu/.test(text)) return "meizu";
  return "other";
}

/**
 * ADB 驱动类。
 * 一个实例对应一个 adb 可执行文件与一个服务端口，全局复用。
 */
export class AdbDriver {
  /** adb.exe 的绝对路径 */
  private readonly adbPath: string;

  /** 使用的服务端口 */
  private readonly port: number;

  /** 是否已完成一次 start-server，避免重复拉起拖慢启动 */
  private serverStarted = false;

  /**
   * 正在进行中的启动动作。
   * 用于并发去重：界面首次诊断与轮询可能同时触发启动，
   * 复用同一个 Promise 可避免两个 adb 进程争抢端口。
   */
  private startingPromise: Promise<void> | null = null;

  constructor(adbPath: string, port: number = ADB_SERVER_PORT) {
    this.adbPath = adbPath;
    this.port = port;
  }

  /** 内置 adb 文件是否存在 */
  isAvailable(): boolean {
    return existsSync(this.adbPath);
  }

  /** 读取 adb 版本号，用于界面展示与健康检查 */
  async version(): Promise<string | null> {
    try {
      const result = await this.exec([], { timeout: ADB_DEFAULT_TIMEOUT_MS });
      // 输出形如 "Android Debug Bridge version 1.0.41\nVersion 37.0.1-..."
      const match = result.stdout.match(/version\s+([\d.]+)/i);
      return match?.[1] ?? null;
    } catch {
      return null;
    }
  }

  /**
   * 启动 adb 服务。
   * 失败通常意味着 adb.exe 缺失或被杀软拦截，需要把原始错误抛给上层展示。
   *
   * 并发去重是必须的：
   * 界面首次诊断与轮询循环几乎同时触发，若两边都判断「未启动」并各自拉起
   * `adb start-server`，两个进程会争抢同一端口的监听权，实测表现为
   * 冷启动时诊断耗时从 2.3 秒劣化到 4 秒以上。
   * 这里用 in-flight Promise 保证同一时刻只有一个启动动作，
   * 其余调用共享同一个结果。
   */
  async startServer(): Promise<void> {
    if (this.serverStarted) {
      return;
    }

    // 已有一次启动在飞：直接复用，不再重复发起
    if (this.startingPromise) {
      return this.startingPromise;
    }

    this.startingPromise = (async () => {
      try {
        // start-server 在端口已占用时会复用现有服务，因此可安全重复调用
        await this.exec(["start-server"], { timeout: ADB_DEFAULT_TIMEOUT_MS });
        this.serverStarted = true;
      } finally {
        // 无论成功失败都要清空，否则失败后永远无法重试
        this.startingPromise = null;
      }
    })();

    return this.startingPromise;
  }

  /** 重启 adb 服务，用于 offline 状态自救（对应界面「一键修复」按钮） */
  async restartServer(): Promise<void> {
    try {
      await this.exec(["kill-server"], { timeout: ADB_DEFAULT_TIMEOUT_MS });
    } catch {
      // 服务本来就没跑时 kill-server 也会失败，属于正常情况，忽略
    }
    // 服务已被杀掉，进行中的启动动作也失去意义，一并作废
    this.serverStarted = false;
    this.startingPromise = null;
    // adb 服务重启后设备通道状态不可信，规格缓存全部作废
    this.specCache.clear();
    await this.startServer();
  }

  /** 停止 adb 服务，程序退出时调用，避免留下僵尸进程 */
  async killServer(): Promise<void> {
    try {
      await this.exec(["kill-server"], { timeout: ADB_DEFAULT_TIMEOUT_MS });
    } catch {
      // 退出流程中失败不影响用户，忽略即可
    }
    this.serverStarted = false;
    this.startingPromise = null;
    this.specCache.clear();
  }

  /**
   * 列出所有设备（含未授权）。
   * 使用 -l 参数以拿到 model / product 等附加信息。
   */
  async listDevices(): Promise<RawDeviceLine[]> {
    const result = await this.exec(["devices", "-l"], { timeout: ADB_DEFAULT_TIMEOUT_MS });
    const lines = result.stdout.split(/\r?\n/);
    const devices: RawDeviceLine[] = [];

    for (const line of lines) {
      const trimmed = line.trim();
      // 跳过表头 "List of devices attached"、空行与守护进程提示
      if (!trimmed || trimmed.startsWith("List of devices") || trimmed.startsWith("*")) {
        continue;
      }
      // 形如 "ABC123\tdevice product:alioth model:Redmi_K60 device:alioth"
      const parts = trimmed.split(/\s+/);
      const serial = parts[0];
      const stateRaw = parts[1] ?? "";
      if (!serial || !stateRaw) {
        continue;
      }
      devices.push({
        serial,
        state: normalizeState(stateRaw),
        extra: parts.slice(2).join(" "),
      });
    }

    return devices;
  }

  /** 读取单个系统属性 */
  async getProp(serial: string, key: string): Promise<string> {
    const result = await this.exec(["-s", serial, "shell", "getprop", key], {
      timeout: ADB_DEFAULT_TIMEOUT_MS,
    });
    return result.stdout.trim();
  }

  /**
   * getSpec 结果缓存（serial → spec + 时间戳）。
   *
   * 规格（机型/分辨率/密度/android_id）几乎不会变，但 MuMu 的 adb 通道
   * 单条 shell 延迟高，一次 getSpec 要串行并发读 14 条命令，实测 6~20 秒。
   * 诊断每 1.5 秒轮询一次，不缓存的话每一轮都被 getSpec 拖成「耗时偏长」，
   * 还会和自动化任务自身的 adb 调用抢通道。
   * TTL 10 分钟：用户改模拟器分辨率后最多 10 分钟自动跟上；
   * restartServer / killServer 会整体作废（adb 服务重启后设备状态不可信）。
   */
  private readonly specCache = new Map<string, { spec: DeviceSpec; at: number }>();

  /** 进行中的规格读取：并发调用共享同一个 Promise，避免重复发起 14 条命令 */
  private readonly specInFlight = new Map<string, Promise<DeviceSpec>>();

  private static readonly SPEC_TTL_MS = 10 * 60_000;

  /**
   * 读取设备完整规格（带缓存）。
   * @param force 传 true 跳过缓存强制重读（如用户手动点「重新检测」）
   */
  async getSpec(serial: string, force = false): Promise<DeviceSpec> {
    if (!force) {
      const cached = this.specCache.get(serial);
      if (cached && Date.now() - cached.at < AdbDriver.SPEC_TTL_MS) {
        return cached.spec;
      }
      const flying = this.specInFlight.get(serial);
      if (flying) {
        return flying;
      }
    }

    const reading = this.readSpec(serial).then((spec) => {
      // 全空规格（断线瞬间 14 条命令全失败）不缓存，下一轮轮询自然重试
      if (spec.width > 0 && spec.height > 0) {
        this.specCache.set(serial, { spec, at: Date.now() });
      }
      return spec;
    });
    this.specInFlight.set(serial, reading);
    try {
      return await reading;
    } finally {
      this.specInFlight.delete(serial);
    }
  }

  /** 作废规格缓存（不传 serial 则全部作废） */
  invalidateSpecCache(serial?: string): void {
    if (serial) {
      this.specCache.delete(serial);
    } else {
      this.specCache.clear();
    }
  }

  /**
   * 真正读取设备完整规格。
   * 并行发起多个 getprop 与 wm 命令，缩短首次连接等待时间。
   */
  private async readSpec(serial: string): Promise<DeviceSpec> {
    // 并行读取：厂商、品牌、机型代号、销售名称、系统版本、SDK、屏幕尺寸、密度、
    // 模拟器指纹、设备身份（android_id，用于多通道去重）
    const [
      manufacturer,
      brand,
      model,
      marketA,
      marketB,
      marketC,
      androidVersion,
      sdk,
      wmSize,
      wmDensity,
      qemu,
      hardware,
      nemuSvc,
      androidId,
    ] = await Promise.all([
      this.getProp(serial, "ro.product.manufacturer").catch(() => ""),
      this.getProp(serial, "ro.product.brand").catch(() => ""),
      this.getProp(serial, "ro.product.model").catch(() => ""),
      this.getProp(serial, "ro.config.marketing_name").catch(() => ""),
      this.getProp(serial, "ro.product.marketname").catch(() => ""),
      this.getProp(serial, "ro.product.vendor.marketname").catch(() => ""),
      this.getProp(serial, "ro.build.version.release").catch(() => ""),
      this.getProp(serial, "ro.build.version.sdk").catch(() => "0"),
      this.exec(["-s", serial, "shell", "wm", "size"], { timeout: ADB_DEFAULT_TIMEOUT_MS })
        .then((r) => r.stdout)
        .catch(() => ""),
      this.exec(["-s", serial, "shell", "wm", "density"], { timeout: ADB_DEFAULT_TIMEOUT_MS })
        .then((r) => r.stdout)
        .catch(() => ""),
      this.getProp(serial, "ro.kernel.qemu").catch(() => ""),
      this.getProp(serial, "ro.hardware").catch(() => ""),
      this.getProp(serial, "init.svc.nemu_sys_opt").catch(() => ""),
      this.exec(["-s", serial, "shell", "settings", "get", "secure", "android_id"], {
        timeout: ADB_DEFAULT_TIMEOUT_MS,
      })
        .then((r) => r.stdout)
        .catch(() => ""),
    ]);

    const { width, height } = parseWmSize(wmSize);
    const modelCode = model.trim();
    // 销售名和机型代号相同时没有额外信息，留空，避免界面把代号当成型号
    const marketName =
      [marketA, marketB, marketC]
        .map((item) => item.trim())
        .find((item) => item !== "" && item.toLowerCase() !== modelCode.toLowerCase()) ?? "";

    // 模拟器识别。注意 MuMu 会把 ro.product.* 伪装成真实小米机型、
    // ro.kernel.qemu 留空（2026-12-31 实测），单看 qemu 会漏判；
    // MuMu 独有的 nemu 系服务属性与 goldfish/vbox 硬件名是可靠补充指纹。
    const emulatorName = detectEmulatorName(serial, {
      qemu,
      hardware,
      nemuSvc,
    });

    if (emulatorName) {
      this.tuneEmulatorSpeed(serial);
    }

    return {
      width,
      height,
      density: parseWmDensity(wmDensity),
      androidVersion: androidVersion || "未知",
      sdk: Number.parseInt(sdk, 10) || 0,
      manufacturer,
      brand,
      model,
      marketName,
      vendor: emulatorName ? "emulator" : normalizeVendor(manufacturer, brand),
      isEmulator: emulatorName !== null,
      emulatorName: emulatorName ?? "",
      androidId: normalizeAndroidId(androidId),
    };
  }

  /** 已提速过的模拟器：进程内一次即可，settings 本身是设备级持久化 */
  private readonly speedTuned = new Set<string>();

  /**
   * 模拟器提速：关闭三档系统动画。
   *
   * ══ 实测（2027-01-01，MuMu 12）══
   * 首页轮播/转场动画让 uiautomator 拿不到 idle，dump 单次 ~12s；
   * 动画归零后同一页面 ~2.4s，是真机流畅度的主要差距来源之一。
   * 动画 settings 是设备级持久化，写一次长期有效；失败静默忽略
   * （个别 ROM 禁写），不影响主流程。真机不走这里，保持原样。
   */
  private tuneEmulatorSpeed(serial: string): void {
    if (this.speedTuned.has(serial)) {
      return;
    }
    this.speedTuned.add(serial);
    const keys = ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"];
    for (const key of keys) {
      this.exec(
        ["-s", serial, "shell", "settings", "put", "global", key, "0"],
        { timeout: ADB_DEFAULT_TIMEOUT_MS },
      ).catch(() => {
        // 禁写或掉线：撤销标记，下轮 spec 刷新时再试一次
        this.speedTuned.delete(serial);
      });
    }
  }

  /**
   * 读取设备 android_id（identity 去重用）。
   * 单独封装方便诊断层复用，失败返回空串。
   */
  async getAndroidId(serial: string): Promise<string> {
    const out = await this
      .exec(["-s", serial, "shell", "settings", "get", "secure", "android_id"], {
        timeout: ADB_DEFAULT_TIMEOUT_MS,
      })
      .then((r) => r.stdout)
      .catch(() => "");
    return normalizeAndroidId(out);
  }

  /**
   * 通过 TCP 连接设备（`adb connect host:port`）。
   * 模拟器（MuMu/雷电等）走 TCP 而非 USB，连接与断开都由此方法管理。
   *
   * @returns adb 的原始回应文字（形如 "connected to 127.0.0.1:16384" /
   *          "failed to connect..."），失败不抛错，由调用方按文字判断
   */
  async connectTcp(hostPort: string): Promise<string> {
    if (!/^[A-Za-z0-9._-]+:\d{1,5}$/.test(hostPort)) {
      return "invalid target";
    }
    try {
      const result = await this.exec(["connect", hostPort], {
        timeout: ADB_DEFAULT_TIMEOUT_MS,
      });
      return `${result.stdout}\n${result.stderr}`.trim();
    } catch (error) {
      const err = error as { stderr?: string; message?: string };
      return (err.stderr || err.message || "connect failed").trim();
    }
  }

  /** 读取当前前台应用包名，用于确认用户是否已打开目标 App */
  async getForegroundPackage(serial: string): Promise<string | null> {
    // Android 12+ 推荐用 dumpsys activity activities，旧版本用 dumpsys window
    // 两种输出格式都尝试解析，取先匹配到的结果
    const attempts: Array<() => Promise<string>> = [
      async () => {
        const r = await this.exec(
          ["-s", serial, "shell", "dumpsys", "window", "displays"],
          { timeout: ADB_DEFAULT_TIMEOUT_MS },
        );
        return r.stdout;
      },
      async () => {
        const r = await this.exec(
          ["-s", serial, "shell", "dumpsys", "activity", "activities"],
          { timeout: ADB_DEFAULT_TIMEOUT_MS },
        );
        return r.stdout;
      },
    ];

    for (const attempt of attempts) {
      try {
        const output = await attempt();
        // mCurrentFocus=Window{abc u0 com.idolchamp/.MainActivity}
        const focusMatch = output.match(/mCurrentFocus=Window\{[^}]*?\s([a-zA-Z0-9_.]+)\/[\w.$]+/);
        if (focusMatch?.[1]) {
          return focusMatch[1];
        }
        // mFocusedApp=ActivityRecord{... com.idolchamp/.MainActivity ...}
        const appMatch = output.match(/mFocusedApp=ActivityRecord\{[^}]*?\s([a-zA-Z0-9_.]+)\/[\w.$]+/);
        if (appMatch?.[1]) {
          return appMatch[1];
        }
      } catch {
        // 换下一种方式，全失败时返回 null 表示无法判断
      }
    }
    return null;
  }

  /**
   * 读取当前焦点窗口的完整描述，包含 Activity 名。
   *
   * 为什么需要它（实测踩过的坑）：
   * 广告由 AppLovin 以独立 Activity 展示，但<b>包名仍是本 App 的包名</b>：
   *   Window{... com.nwz.ichampclient/com.applovin.adview.AppLovinFullscreenActivity}
   * 因此用 {@link getForegroundPackage} 判断「广告是否已关闭」永远为真，
   * 会误判为「已回到 App」。必须看 Activity 名才能正确识别。
   *
   * @returns 形如 "Window{abc u0 pkg/com.applovin.adview.AppLovinFullscreenActivity}"，
   *          读不到时返回空串
   */
  async getForegroundWindowDescription(serial: string): Promise<string> {
    try {
      const r = await this.exec(["-s", serial, "shell", "dumpsys", "window", "displays"], {
        timeout: ADB_DEFAULT_TIMEOUT_MS,
      });
      // 提取 mCurrentFocus=Window{...} 整段
      const match = r.stdout.match(/mCurrentFocus=(Window\{[^}]*\})/);
      if (match?.[1]) {
        return match[1];
      }
      /**
       * 回退 1：mFocusedApp（小米 HyperOS 部分场景 mCurrentFocus 缺失）。
       * 形如 "mFocusedApp=ActivityRecord{... pkg/.Activity u0}"，
       * 只需保证 Activity 名出现在返回串里供正则匹配即可。
       */
      const focused = r.stdout.match(/mFocusedApp=([^\r\n]+)/);
      if (focused?.[1]) {
        return focused[1];
      }
      // 回退 2：resumeTask / topResumedActivity 里的 pkg/Activity 对
      const top = r.stdout.match(/topResumedActivity=ActivityRecord\{[^}]*?\s(\S+\/\S+)/);
      return top?.[1] ?? "";
    } catch {
      return "";
    }
  }

  /**
   * 判断当前是否处于广告 Activity。
   *
   * @param serial 设备序列号
   * @returns true 表示在广告里
   */
  async isAdActivityForeground(serial: string): Promise<boolean> {
    const desc = await this.getForegroundWindowDescription(serial);
    return /AppLovin|FullscreenActivity|FullScreenWebViewDisplay|unity3d\.ads|Inneractive|Interstitial|RewardedVideo|AdActivity|AdPlayer/i.test(
      desc,
    );
  }

  /** 启动指定 App 的主界面（用于从广告卡死状态恢复） */
  async launchApp(serial: string, packageName: string): Promise<void> {
    await this.exec(
      ["-s", serial, "shell", "monkey", "-p", packageName, "-c", "android.intent.category.LAUNCHER", "1"],
      { timeout: ADB_DEFAULT_TIMEOUT_MS },
    );
  }

  /**
   * 把已经在后台的应用拉回前台，不强制停止。
   *
   * 点广告叉点偏时，手机会打开浏览器，IdolChamp 连同刚才的广告页还留在任务栈里。
   * 强制停止会把这一页清掉，所以先按任务号把原来的页面抬上来。
   * 读不到任务号时才走启动入口，那一步也不会先杀掉应用。
   */
  async bringAppToFront(serial: string, packageName: string): Promise<void> {
    let taskId: string | null = null;
    try {
      const dumped = await this.exec(
        ["-s", serial, "shell", "dumpsys", "activity", "activities"],
        { timeout: ADB_DEFAULT_TIMEOUT_MS },
      );
      taskId = findHostTaskId(dumped.stdout, packageName);
    } catch {
      taskId = null;
    }

    if (taskId) {
      try {
        await this.exec(
          ["-s", serial, "shell", "cmd", "activity", "move-task-to-front", taskId],
          { timeout: ADB_DEFAULT_TIMEOUT_MS },
        );
        return;
      } catch {
        // 个别系统没有这条命令，下面改走启动入口
      }
    }

    await this.launchApp(serial, packageName);
  }

  /** 强制停止指定 App（最后的自救手段） */
  async forceStopApp(serial: string, packageName: string): Promise<void> {
    await this.exec(["-s", serial, "shell", "am", "force-stop", packageName], {
      timeout: ADB_DEFAULT_TIMEOUT_MS,
    });
  }

  /**
   * 抓取屏幕截图。
   * 优先 exec-out（一次往返，最快），校验 PNG 魔数；
   * 数据不合法则回退到「写入手机再 pull」的两步法。
   */
  async screenshot(serial: string): Promise<{ buffer: Buffer; tookMs: number }> {
    const startedAt = Date.now();

    try {
      const buffer = await this.execBinary(
        ["-s", serial, "exec-out", "screencap", "-p"],
        ADB_SCREENSHOT_TIMEOUT_MS,
      );
      // 校验 PNG 头，长度不足或魔数不符说明数据在传输中被破坏
      if (buffer.length > PNG_MAGIC.length && buffer.subarray(0, 8).equals(PNG_MAGIC)) {
        return { buffer, tookMs: Date.now() - startedAt };
      }
    } catch {
      // 落到下面的两步法
    }

    // 回退方案：先让手机写到自身存储，再用 adb pull 取回，规避管道损坏
    // 注意 pull 到本地临时文件而不是 stdout，因为部分 adb 版本不支持输出到 -
    const remotePath = "/sdcard/wanya_shot.png";
    const localTemp = join(tmpdir(), `wanya_shot_${Date.now()}.png`);

    try {
      await this.exec(["-s", serial, "shell", "screencap", "-p", remotePath], {
        timeout: ADB_SCREENSHOT_TIMEOUT_MS,
      });
      await this.exec(["-s", serial, "pull", remotePath, localTemp], {
        timeout: ADB_SCREENSHOT_TIMEOUT_MS,
      });

      // 用同步读文件取得字节，readFileSync 足够快（单张截图通常 < 8MB）
      const buffer = readFileSync(localTemp);
      return { buffer, tookMs: Date.now() - startedAt };
    } finally {
      // 无论成功失败都清理两端临时文件，不在用户电脑和手机里留垃圾
      this.exec(["-s", serial, "shell", "rm", "-f", remotePath], { timeout: 10_000 }).catch(() => {});
      try {
        if (existsSync(localTemp)) {
          rmSync(localTemp, { force: true });
        }
      } catch {
        // 清理失败不影响结果返回
      }
    }
  }

  /**
   * 抓取 UI 树原始 XML。
   *
   * uiautomator dump 在首页这种有轮播动画的页面上会稳定报
   * "ERROR: could not get idle state."，单次就要卡 11 秒左右。
   * 以前每次失败还换普通/压缩模式重试 3 次，一次 dump 要 ~39 秒，
   * 任务还没开始就先空等 40~70 秒（清理首页弹窗 39s、打开轮盘 50s）。
   *
   * 现在对动画页快速失败：识别到 could not get idle state 直接抛错，
   * 不再重试，由上层立即改走截图 / 像素定位；其它偶发失败仍保留压缩重试。
   */
  /**
   * 模拟器通道的 dump 需要放宽超时。
   *
   * ══ 实测（2026-12-31，MuMu 12）══
   * 模拟器里 uiautomator dump 单次要 4~9 秒（虚拟机 CPU 调度慢），
   * 而技能层为真机动画页设的 6 秒快速失败窗口在模拟器上必然误杀：
   * dump 明明能成功，只是没来得及。真机行为保持不变，
   * 只有 serial 呈模拟器特征（emulator- 前缀 / 典型 TCP 端口）时
   * 把窗口放宽到至少 12 秒。
   */
  private static isSlowDumpSerial(serial: string): boolean {
    return (
      serial.startsWith("emulator-") ||
      /^127\.0\.0\.1:(555[4-9]|7555|62025|9080|163\d\d|164\d\d|165\d\d)$/.test(serial)
    );
  }

  async dumpUiXml(serial: string, timeoutMs: number = ADB_DUMP_TIMEOUT_MS): Promise<string> {
    if (AdbDriver.isSlowDumpSerial(serial)) {
      timeoutMs = Math.max(timeoutMs, 12_000);
    }
    // 每次用不同文件名，避免和另一次抓取写到同一个路径
    const remotePath = `/sdcard/wanya_ui_${Date.now()}_${dumpSerial}.xml`;
    dumpSerial += 1;
    let lastHead = "";

    /**
     * 失败复查：读取目标文件。
     *
     * ══ MuMu 模拟器实测（2026-12-31）══
     * uiautomator 进程在 dump 写盘完成后、退出阶段 SIGSEGV
     * （adb shell 退出码 139），stdout 无任何错误文字。旧逻辑把
     * 非零退出统一判失败、重试后抛错——而 XML 其实每次都完整写出来了，
     * 轮盘弹窗的 tvJoin 就在文件里。真机上 dump 失败时文件不存在，
     * cat 返回空，本复查不产生副作用（idle-state 快速失败路径跳过它）。
     *
     * @returns 读到合法 XML 返回内容，否则空串
     */
    const salvageFile = async (): Promise<string> => {
      try {
        const xml = await this.execText(["-s", serial, "exec-out", "cat", remotePath], timeoutMs);
        const head = xml.trimStart().slice(0, 80);
        return head.startsWith("<?xml") || head.includes("<hierarchy") ? xml : "";
      } catch {
        return "";
      }
    };

    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        // 首页轮播会让第一次 dump 写不出 XML，压缩模式对动画更宽容
        const wrote = await this.writeUiDump(serial, remotePath, attempt > 0, timeoutMs);
        if (!wrote.ok) {
          if (wrote.idleState) {
            // 动画页快速失败：不再重试，立刻交给截图/像素定位
            lastHead = "ERROR: could not get idle state.";
            break;
          }
          if (wrote.timedOut) {
            /**
             * 超时说明 uiautomator 进程本身挂死（动画页等不到 idle 是同一症状），
             * 换压缩模式再跑一遍只会把节点耗时翻倍。
             * 真机日志（2026-12-22 16:38）：星星任务连续 3 次 12 秒 dump 失败
             * 白耗 36 秒——exec 被 timeout kill 后 catch 拿不到错误文字，
             * 旧逻辑判不成 idleState 走了重试路径。
             */
            lastHead = "ERROR: dump timed out";
            break;
          }
          /**
           * 进程崩溃（MuMu 的 SIGSEGV）或报 ERROR 但可能已写盘：
           * 先抢救文件内容，拿到合法 XML 就当成功返回。
           */
          const salvaged = await salvageFile();
          if (salvaged) {
            return salvaged;
          }
          if (attempt < 2) {
            await waitMs(400);
            continue;
          }
          break;
        }

        let xml = "";
        try {
          xml = await this.execText(["-s", serial, "exec-out", "cat", remotePath], timeoutMs);
        } catch {
          xml = "";
        }

        const head = xml.trimStart().slice(0, 80);
        if (head.startsWith("<?xml") || head.includes("<hierarchy")) {
          return xml;
        }
        lastHead = head;
        if (attempt < 2) {
          await waitMs(400);
        }
      }
    } finally {
      this.exec(["-s", serial, "shell", "rm", "-f", remotePath], { timeout: 10_000 }).catch(() => {});
    }

    throw new AdbError({
      message: "uiautomator dump 返回内容异常，可能页面正在播放受保护内容",
      command: "shell uiautomator dump",
      serial,
      code: -1,
      stderr: lastHead,
    });
  }

  /**
   * 把界面树写到手机上的指定文件。
   * 返回是否成功，以及是否属于「页面动画导致拿不到 idle state」这类应快速失败的错误。
   */
  private async writeUiDump(
    serial: string,
    remotePath: string,
    compressed: boolean,
    timeoutMs: number = ADB_DUMP_TIMEOUT_MS,
  ): Promise<{ ok: boolean; idleState: boolean; timedOut: boolean }> {
    const args = ["-s", serial, "shell", "uiautomator", "dump"];
    if (compressed) {
      args.push("--compressed");
    }
    args.push(remotePath);
    try {
      const result = await this.exec(args, { timeout: timeoutMs });
      // adb shell 在 uiautomator 出错时退出码仍可能是 0，错误文字在 stdout 里
      const text = `${result.stdout}\n${result.stderr}`;
      if (/could not get idle state/i.test(text)) {
        return { ok: false, idleState: true, timedOut: false };
      }
      if (/\bERROR\b/i.test(text)) {
        return { ok: false, idleState: false, timedOut: false };
      }
      return { ok: true, idleState: false, timedOut: false };
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? "";
      const text = `${error instanceof Error ? error.message : String(error)}\n${stderr}`;
      // execFile 到 timeout 会 SIGTERM 杀掉进程：cause.killed 为真。
      // 这类挂死与 idle-state 失败同源（动画页），换模式重试只是双倍烧时间。
      const killed = Boolean((error as { cause?: { killed?: boolean } }).cause?.killed);
      return {
        ok: false,
        idleState: /could not get idle state/i.test(text),
        timedOut: killed,
      };
    }
  }

  /**
   * 执行点按（强制声明用途）。
   *
   * 用 input swipe 同点拖拽实现「带按压时长的点击」，
   * 因为 input tap 的按压时长固定，机械感更强。
   *
   * ═══════════════════════════════════════════════════════════════════════
   * 安全设计：`purpose` 是必填项，且必须是白名单内的用途。
   *
   * 这样做的目的不是防误用，而是防「未来的自己」——
   * 任何新增的点击代码都必须显式回答「我这一下点的是干什么的」，
   * 无法悄悄加一个裸坐标点击就把投票按钮点了。
   *
   * 白名单里刻意没有「投票」类用途，因此本程序在任何情况下
   * 都无法执行投票动作——这是不可协商的业务红线。
   * ═══════════════════════════════════════════════════════════════════════
   *
   * @param serial 设备序列号
   * @param x 横坐标
   * @param y 纵坐标
   * @param purpose 点击用途，必须在 {@link TAP_PURPOSES} 白名单内
   * @param pressDurationMs 按压时长
   */
  async tap(
    serial: string,
    x: number,
    y: number,
    purpose: TapPurpose,
    pressDurationMs = 80,
  ): Promise<void> {
    assertTapPurpose(purpose);

    await this.exec(
      ["-s", serial, "shell", "input", "swipe", String(x), String(y), String(x), String(y), String(pressDurationMs)],
      { timeout: ADB_DEFAULT_TIMEOUT_MS },
    );
  }

  /**
   * 原生点按（input tap），作为 {@link tap} 的兜底。
   *
   * ══ 真机实测（2026-12-21 签到弹层）══
   * IdolChamp 重启后的「今天领签到 CHAMSIM」弹层，其「關閉」按钮
   * (iv_popup_close) 对 `input swipe x y x y 80/300/600`（同点按压式
   * 点击，本框架 humanTap 的默认实现）完全不响应——弹层原地不动；
   * 而 `input tap` 同坐标立即关闭。怀疑该控件把手指完全静止的
   * MOVE 序列当成了拖动/忽略。
   *
   * 因此保留 tap 的拟人实现不动，另提供本方法：调用方在 swipe
   * 点击后校验目标未消失时，用原生 tap 补一次。
   * 用途白名单同样强制，防止绕过投票红线。
   */
  async tapNative(
    serial: string,
    x: number,
    y: number,
    purpose: TapPurpose,
  ): Promise<void> {
    assertTapPurpose(purpose);

    await this.exec(
      ["-s", serial, "shell", "input", "tap", String(x), String(y)],
      { timeout: ADB_DEFAULT_TIMEOUT_MS },
    );
  }

  /**
   * 批量原生点击：同一条 shell 里连发多个 `input tap`。
   * 小游戏反应环一帧内要点掉多个角色，逐击起 adb 进程每击 ~0.19s，
   * 合并后 3 击实测 ~0.27s。坐标必须是整数（内部再过滤一次防注入）。
   */
  async tapBatch(
    serial: string,
    points: Array<{ x: number; y: number }>,
    purpose: TapPurpose,
  ): Promise<void> {
    assertTapPurpose(purpose);
    const safe = points
      .map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }))
      .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.y >= 0);
    if (safe.length === 0) {
      return;
    }
    const cmd = safe.map((p) => `input tap ${p.x} ${p.y}`).join("; ");
    await this.exec(["-s", serial, "shell", cmd], { timeout: ADB_DEFAULT_TIMEOUT_MS });
  }

  /** 执行滑动，用于滚动列表 */
  async swipe(
    serial: string,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationMs = 300,
  ): Promise<void> {
    await this.exec(
      ["-s", serial, "shell", "input", "swipe", String(fromX), String(fromY), String(toX), String(toY), String(durationMs)],
      { timeout: ADB_DEFAULT_TIMEOUT_MS },
    );
  }

  /** 发送返回键 */
  async back(serial: string): Promise<void> {
    await this.exec(["-s", serial, "shell", "input", "keyevent", "4"], {
      timeout: ADB_DEFAULT_TIMEOUT_MS,
    });
  }

  /** 软键盘当前是否弹出（输入完数字后按返回键收起，避免挡住贡献按钮） */
  async isKeyboardShown(serial: string): Promise<boolean> {
    try {
      const out = await this.execText(["-s", serial, "shell", "dumpsys", "input_method"], ADB_DEFAULT_TIMEOUT_MS);
      return /mInputShown=true/.test(out);
    } catch {
      return false;
    }
  }

  /**
   * 向当前焦点输入框输入文本。
   *
   * ══ 安全约束（重要） ══
   *
   * 只允许「纯数字」。原因：
   * 1. adb shell input text 的文本会进入 shell 命令，
   *    若允许任意字符，理论上存在命令注入风险；
   * 2. 本项目里唯一需要输入文字的场景是「捐赠数量」，
   *    它本来就是纯数字。限制成数字既满足需求，又消除风险。
   *
   * 调用方必须先确认输入框已聚焦（通常是先 tap 一次）。
   *
   * @param serial 设备序列号
   * @param text 要输入的文本（仅数字）
   */
  async inputText(serial: string, text: string): Promise<void> {
    if (!/^\d+$/.test(text)) {
      throw new Error(`输入内容必须是纯数字，收到「${text}」`);
    }
    await this.exec(["-s", serial, "shell", "input", "text", text], {
      timeout: ADB_DEFAULT_TIMEOUT_MS,
    });
  }

  /**
   * 清空当前焦点输入框。
   *
   * 实现方式：先移到行尾（KEYCODE_MOVE_END = 123），
   * 再连续发送 DEL（KEYCODE_DEL = 67）。
   *
   * 为什么用按键而不是「全选+删除」：
   * 全选需要长按或组合键，在不同 App 的输入框上行为不一致；
   * 而「移到行尾 + 连按删除」在原生 EditText 上稳定有效。
   *
   * @param serial 设备序列号
   * @param maxChars 最多删除多少个字符（防止无限循环）
   */
  async clearText(serial: string, maxChars = 12): Promise<void> {
    // 先移到行尾，保证从最后一个字符开始删
    await this.exec(["-s", serial, "shell", "input", "keyevent", "123"], {
      timeout: ADB_DEFAULT_TIMEOUT_MS,
    });
    // 逐字删除
    for (let i = 0; i < maxChars; i += 1) {
      await this.exec(["-s", serial, "shell", "input", "keyevent", "67"], {
        timeout: ADB_DEFAULT_TIMEOUT_MS,
      });
    }
  }

  /**
   * 底层命令执行。
   * windowsHide 避免每次调用闪一下黑窗，这对小白用户的观感很关键。
   */
  private async exec(
    args: string[],
    options: { timeout: number },
  ): Promise<AdbResult> {
    const fullArgs = ["-P", String(this.port), ...args];
    try {
      const { stdout, stderr } = await execFileAsync(this.adbPath, fullArgs, {
        timeout: options.timeout,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
      });
      return { stdout, stderr, code: 0 };
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { code?: number | string; stderr?: string };
      // 把底层错误包装成结构化 AdbError，上层只处理一种错误类型
      throw new AdbError({
        message: `adb 命令失败: ${args.join(" ")}`,
        command: args.join(" "),
        serial: extractSerial(args),
        code: typeof err.code === "number" ? err.code : -1,
        stderr: err.stderr ?? err.message ?? "",
        cause: error,
      });
    }
  }

  /** 执行二进制输出的命令（截图），返回 Buffer */
  private async execBinary(args: string[], timeout: number): Promise<Buffer> {
    const fullArgs = ["-P", String(this.port), ...args];
    try {
      const { stdout } = await execFileAsync(this.adbPath, fullArgs, {
        timeout,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "buffer",
      });
      return stdout as Buffer;
    } catch (error) {
      throw this.wrapBinaryError(args, error);
    }
  }

  /** 执行文本输出的命令（cat 远程文件），返回字符串 */
  private async execText(args: string[], timeout: number): Promise<string> {
    const fullArgs = ["-P", String(this.port), ...args];
    try {
      const { stdout } = await execFileAsync(this.adbPath, fullArgs, {
        timeout,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        encoding: "utf8",
      });
      return stdout;
    } catch (error) {
      throw this.wrapBinaryError(args, error);
    }
  }

  /** 把二进制/文本命令的底层错误统一包装成 AdbError */
  private wrapBinaryError(args: string[], error: unknown): AdbError {
    const err = error as NodeJS.ErrnoException & { code?: number | string; stderr?: string };
    return new AdbError({
      message: `adb 命令失败: ${args.join(" ")}`,
      command: args.join(" "),
      serial: extractSerial(args),
      code: typeof err.code === "number" ? err.code : -1,
      stderr: typeof err.stderr === "string" ? err.stderr : "",
      cause: error,
    });
  }
}

/** 从参数列表里提取设备序列号（-s 后面的值） */
function extractSerial(args: string[]): string | null {
  const index = args.indexOf("-s");
  return index >= 0 ? (args[index + 1] ?? null) : null;
}

/** android_id 返回值清洗：去掉空白与 shell 报错噪音，只保留合法十六进制串 */
export function normalizeAndroidId(raw: string): string {
  const text = raw.trim();
  return /^[0-9a-fA-F]{8,32}$/.test(text) ? text.toLowerCase() : "";
}

/**
 * 模拟器识别（含品牌归一）。
 *
 * 判定依据按可靠性排序（2026-12-31 MuMu Nx 实测）：
 * 1. serial 以 "emulator-" 开头 —— adb 官方模拟器命名，绝对可靠；
 * 2. init.svc.nemu_sys_opt=running —— MuMu（网易 mumu/NemuVM）独有服务；
 * 3. ro.kernel.qemu 非空 —— 经典 qemu/雷电系指纹。MuMu 12 新镜像
 *    把它清空了，因此**不能只靠它**，否则 MuMu 会被当成小米真机；
 * 4. hardware 含 goldfish/vbox/ranchu/cutin/virtio —— AOSP/Genymotion 等。
 *
 * 模拟器会伪装 ro.product.*（MuMu 默认伪装成小米 2211133C），
 * 所以识别成功后厂商字段不可信，界面展示与引导一律按模拟器处理。
 *
 * @returns 模拟器展示名；非模拟器返回 null
 */
export function detectEmulatorName(
  serial: string,
  props: { qemu: string; hardware: string; nemuSvc: string },
): string | null {
  // nemu 指纹优先于 emulator- 前缀：MuMu 的控制台通道也叫 emulator-5554，
  // 先判指纹才能给出「MuMu 模拟器」这种具体名字，而不是笼统的安卓模拟器。
  if (props.nemuSvc.trim().toLowerCase() === "running") {
    return "MuMu 模拟器";
  }
  if (serial.startsWith("emulator-")) {
    return "安卓模拟器";
  }
  if (props.qemu.trim() !== "") {
    return "安卓模拟器";
  }
  if (/goldfish|ranchu|vbox|cutin|virtio|nox|vbox86/i.test(props.hardware)) {
    return "安卓模拟器";
  }
  // 127.0.0.1:xxxx 形式的 TCP 设备且端口是典型模拟器端口，兜底判模拟器。
  // MuMu12 从 16384 起每实例 +32；雷电 555x/9xxx；MuMuX/夜神 7555/62025。
  // 真机走 adb tcpip 也可能是该形式，但那种场景没有 USB 引导需求，
  // 判为模拟器只是隐藏数据线教程，不会造成错误操作。
  if (/^127\.0\.0\.1:(555[4-9]|7555|62025|9080|163\d\d|164\d\d|165\d\d)$/.test(serial)) {
    return "安卓模拟器";
  }
  return null;
}

/**
 * 解析 `wm size` 输出。
 * 存在 Override size 时以它为准，因为用户可能改过显示分辨率，
 * 而截图与点击坐标都基于 override 后的逻辑尺寸。
 */
export function parseWmSize(output: string): { width: number; height: number } {
  const override = output.match(/Override size:\s*(\d+)x(\d+)/);
  if (override?.[1] && override[2]) {
    return { width: Number(override[1]), height: Number(override[2]) };
  }
  const physical = output.match(/Physical size:\s*(\d+)x(\d+)/);
  if (physical?.[1] && physical[2]) {
    return { width: Number(physical[1]), height: Number(physical[2]) };
  }
  // 解析失败时给一个保守默认值，避免上层拿到 NaN 导致坐标全错
  return { width: 1080, height: 2400 };
}

/**
 * 解析 `wm density` 输出，形如：
 *   Physical density: 440
 *   Override density: 420
 *
 * 与 parseWmSize 保持一致：存在 Override 时以它为准。
 * 用户改过显示密度后，界面元素的实际尺寸按 override 计算，
 * 若误用 Physical 值会导致坐标换算出现偏差。
 */
export function parseWmDensity(output: string): number {
  // 先单独匹配 Override，避免被 Physical 抢先命中
  const override = output.match(/Override\s+density:\s*(\d+)/i);
  if (override?.[1]) {
    return Number(override[1]);
  }

  const physical = output.match(/Physical\s+density:\s*(\d+)/i);
  if (physical?.[1]) {
    return Number(physical[1]);
  }

  // 解析失败时给一个主流机型的保守默认值，避免上层拿到 NaN
  return 420;
}
