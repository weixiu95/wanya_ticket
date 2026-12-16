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

/** PNG 文件头魔数，用于校验截图数据是否完整 */
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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
   * 读取设备完整规格。
   * 并行发起多个 getprop 与 wm 命令，缩短首次连接等待时间。
   */
  async getSpec(serial: string): Promise<DeviceSpec> {
    // 并行读取：厂商、品牌、机型、系统版本、SDK、屏幕尺寸、密度
    const [manufacturer, brand, model, androidVersion, sdk, wmSize, wmDensity] = await Promise.all([
      this.getProp(serial, "ro.product.manufacturer").catch(() => ""),
      this.getProp(serial, "ro.product.brand").catch(() => ""),
      this.getProp(serial, "ro.product.model").catch(() => ""),
      this.getProp(serial, "ro.build.version.release").catch(() => ""),
      this.getProp(serial, "ro.build.version.sdk").catch(() => "0"),
      this.exec(["-s", serial, "shell", "wm", "size"], { timeout: ADB_DEFAULT_TIMEOUT_MS })
        .then((r) => r.stdout)
        .catch(() => ""),
      this.exec(["-s", serial, "shell", "wm", "density"], { timeout: ADB_DEFAULT_TIMEOUT_MS })
        .then((r) => r.stdout)
        .catch(() => ""),
    ]);

    const { width, height } = parseWmSize(wmSize);

    return {
      width,
      height,
      density: parseWmDensity(wmDensity),
      androidVersion: androidVersion || "未知",
      sdk: Number.parseInt(sdk, 10) || 0,
      manufacturer,
      brand,
      model,
      vendor: normalizeVendor(manufacturer, brand),
    };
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
      return match?.[1] ?? "";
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
    return /AppLovin|FullscreenActivity|Interstitial|RewardedVideo|AdActivity/i.test(desc);
  }

  /** 启动指定 App 的主界面（用于从广告卡死状态恢复） */
  async launchApp(serial: string, packageName: string): Promise<void> {
    await this.exec(
      ["-s", serial, "shell", "monkey", "-p", packageName, "-c", "android.intent.category.LAUNCHER", "1"],
      { timeout: ADB_DEFAULT_TIMEOUT_MS },
    );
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
   * uiautomator dump 在页面持续动画时会报 "could not get idle state"，
   * 这种情况下先用 --compressed 重试一次，仍失败则抛错由上层决定是否视觉兜底。
   */
  async dumpUiXml(serial: string): Promise<string> {
    const remotePath = "/sdcard/wanya_ui.xml";

    const tryDump = async (compressed: boolean): Promise<void> => {
      const args = ["-s", serial, "shell", "uiautomator", "dump"];
      if (compressed) {
        args.push("--compressed");
      }
      args.push(remotePath);
      await this.exec(args, { timeout: ADB_DUMP_TIMEOUT_MS });
    };

    let dumped = false;
    try {
      await tryDump(false);
      dumped = true;
    } catch {
      // 首次失败时用压缩模式重试，压缩模式对动画页面更宽容
    }
    if (!dumped) {
      await tryDump(true);
    }

    // 直接 exec-out cat 取回内容，避免 pull 产生额外文件
    const xml = await this.execText(["-s", serial, "exec-out", "cat", remotePath], ADB_DUMP_TIMEOUT_MS);

    // 清理手机端临时文件
    this.exec(["-s", serial, "shell", "rm", "-f", remotePath], { timeout: 10_000 }).catch(() => {});

    // 兜底校验：正常 XML 一定以 <?xml 或 <hierarchy 开头
    const head = xml.trimStart().slice(0, 40);
    if (!head.startsWith("<?xml") && !head.includes("<hierarchy")) {
      throw new AdbError({
        message: "uiautomator dump 返回内容异常，可能页面正在播放受保护内容",
        command: "shell uiautomator dump",
        serial,
        code: -1,
        stderr: head,
      });
    }

    return xml;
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
