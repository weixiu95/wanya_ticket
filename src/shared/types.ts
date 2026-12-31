/**
 * 主进程与渲染层共享的类型定义。
 *
 * 约定：本文件不得 import 任何 electron / node 内置模块，
 * 因为它同时被 tsconfig.node.json 与 tsconfig.web.json 编译，
 * 一旦引入运行时依赖，渲染层就会被打包进不该有的代码。
 */

/* -------------------------------------------------------------------------- */
/*                                    设备                                     */
/* -------------------------------------------------------------------------- */

/**
 * adb 报告的设备状态。
 * - device：已授权可用
 * - unauthorized：已插线但手机端还没点「允许 USB 调试」
 * - offline：连接存在但无响应，通常需要重插或重启 adb 服务
 * - bootloader / recovery：处于刷机或恢复模式，不适用于本程序
 */
export type AdbDeviceState =
  | "device"
  | "unauthorized"
  | "offline"
  | "bootloader"
  | "recovery"
  | "unknown";

/** 手机厂商，用于匹配对应的驱动/系统设置引导文案。
 * emulator 不是真实厂商，是模拟器识别成功后使用的伪厂商键（引导走 MuMu 文案）。 */
export type VendorKey =
  | "xiaomi"
  | "huawei"
  | "oppo"
  | "vivo"
  | "samsung"
  | "honor"
  | "oneplus"
  | "realme"
  | "meizu"
  | "emulator"
  | "other";

/** 设备基础信息，均由 adb 从手机读取 */
export interface DeviceSpec {
  /** 屏幕物理宽度（像素），来自 wm size */
  width: number;
  /** 屏幕物理高度（像素），来自 wm size */
  height: number;
  /** 屏幕密度，来自 wm density */
  density: number;
  /** Android 版本号，例如 "14" */
  androidVersion: string;
  /** SDK 级别，例如 34 */
  sdk: number;
  /** 厂商原始字符串，例如 "Xiaomi" */
  manufacturer: string;
  /** 品牌，例如 "Redmi" */
  brand: string;
  /** 机型代号，例如 "MLY-AN00"。荣耀等品牌这里经常不是零售名 */
  model: string;
  /**
   * 销售名称，例如 "HONOR Magic6"。
   * 手机没提供时为空字符串，界面不要拿机型代号冒充。
   */
  marketName: string;
  /** 归一到预设厂商枚举，便于匹配引导文案（模拟器会被改写为 "emulator"） */
  vendor: VendorKey;
  /**
   * 是否为安卓模拟器（MuMu / 雷电 / 官方模拟器等）。
   * 模拟器不需要 USB 调试引导，界面与诊断按此项走简化文案。
   */
  isEmulator?: boolean;
  /** 模拟器展示名（如「MuMu 模拟器」），非模拟器时为空 */
  emulatorName?: string;
  /**
   * 设备身份标识（settings secure android_id）。
   * 同一台模拟器会同时以 emulator-5554 与 127.0.0.1:16384 两条通道出现，
   * 诊断层用它去重，避免界面显示两台设备。
   */
  androidId?: string;
}

/** 一台已连接设备的完整视图 */
export interface DeviceInfo {
  /** adb 设备序列号，USB 连接时通常就是设备码 */
  serial: string;
  /** 当前连接状态 */
  state: AdbDeviceState;
  /** 若已授权且能读到属性，则包含规格信息；未授权时为 null */
  spec: DeviceSpec | null;
  /** 当前前台应用包名，仅已授权设备可读 */
  foregroundPackage: string | null;
  /** 首次被本程序发现的时间戳（毫秒） */
  firstSeenAt: number;
  /** 最近一次状态刷新的时间戳（毫秒） */
  lastSeenAt: number;
}

/* -------------------------------------------------------------------------- */
/*                                  连接诊断                                   */
/* -------------------------------------------------------------------------- */

/** 引导提示的严重级别，决定界面上的配色 */
export type HintLevel = "info" | "warning" | "error";

/** 一条可执行的引导提示，直接展示给小白用户看 */
export interface DiagnosticHint {
  /** 稳定的提示码，便于后续统计与文档索引 */
  code: string;
  /** 级别 */
  level: HintLevel;
  /** 一句话标题，界面大字展示 */
  title: string;
  /** 详细说明，支持换行 */
  detail: string;
  /** 该提示的排查步骤，逐条展示 */
  steps: string[];
}

/** adb 服务自身的健康状况 */
export interface AdbServerStatus {
  /** adb 可执行文件绝对路径 */
  adbPath: string;
  /** 内置 adb 是否存在 */
  available: boolean;
  /** 使用的服务端口 */
  port: number;
  /** 服务是否已就绪 */
  running: boolean;
  /** 版本号字符串，例如 "1.0.41" */
  version: string | null;
  /** 启动失败时的错误信息 */
  error: string | null;
}

/**
 * 连接诊断报告。
 * 设计目标是「程序自己判断出用户卡在哪一步」，
 * 而不是只显示一句没用的「未检测到设备」。
 */
export interface DiagnosticReport {
  /** adb 服务状态 */
  server: AdbServerStatus;
  /** 原始设备列表（含未授权） */
  devices: DeviceInfo[];
  /** 可用于运行的设备数量（state === "device"） */
  usableCount: number;
  /** 命中的引导提示，按重要程度排序 */
  hints: DiagnosticHint[];
  /** 检测到的其它 adb 进程占用情况，例如星火插件自带的 adb */
  conflictingAdbPids: number[];
  /** 诊断生成时间戳 */
  generatedAt: number;
}

/* -------------------------------------------------------------------------- */
/*                                厂商设置引导                                 */
/* -------------------------------------------------------------------------- */

/** 一条图文引导步骤 */
export interface GuideStep {
  /** 步骤标题，短句 */
  title: string;
  /** 步骤说明，可含换行，讲清具体点哪里 */
  detail: string;
  /** 可选的补充提示，例如「部分机型此项在二级菜单里」 */
  tip?: string;
}

/** 针对某个厂商的完整引导 */
export interface VendorGuide {
  /** 厂商枚举 */
  vendor: VendorKey;
  /** 展示名，例如「小米 / 红米」 */
  displayName: string;
  /** 该厂商最容易卡住的额外开关说明 */
  trickyPoint: string;
  /** 分步引导 */
  steps: GuideStep[];
}

/* -------------------------------------------------------------------------- */
/*                                   应用信息                                  */
/* -------------------------------------------------------------------------- */

/** 启动时下发给界面的一次性环境信息 */
export interface AppRuntimeInfo {
  /** 当前程序版本号（来自 package.json） */
  version: string;
  /** Electron 版本，便于排查环境问题 */
  electronVersion: string;
  /** Chromium 版本 */
  chromeVersion: string;
  /** 进程架构，x64 / arm64 */
  arch: string;
  /** 系统平台标识 */
  platform: string;
  /** 用户数据根目录，例如 %APPDATA%\wanyaAuto */
  userDataPath: string;
  /** 日志目录 */
  logPath: string;
  /** 数据库文件路径 */
  dbPath: string;
  /** 内置 adb 路径 */
  adbPath: string;
  /** adb 端口 */
  adbPort: number;
  /** 是否为开发模式运行 */
  isDev: boolean;
}
