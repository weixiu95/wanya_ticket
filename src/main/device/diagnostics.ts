/**
 * 连接诊断引擎。
 *
 * 职责：把「adb 报的原始状态」翻译成「小白用户能看懂的下一步该干嘛」。
 *
 * 典型问题：用户插了线但程序说「未检测到设备」，用户完全不知道是
 * 数据线只能充电、还是没开 USB 调试、还是驱动没装、还是别的 adb 在抢设备。
 * 这一层的目标就是把每种可能都穷举出来并给出对应的引导步骤。
 */

import type {
  AdbServerStatus,
  DeviceInfo,
  DiagnosticHint,
  DiagnosticReport,
} from "../../shared/types";
import { findOtherProcesses, killProcess } from "../core/process-scan";
import type { AdbDriver } from "./adb";

/**
 * 检测占用 USB 的其它 adb 进程。
 *
 * 为什么需要：Windows 下同一 USB 设备只能被一个进程独占。
 * 如果用户电脑上跑着星火插件、豌豆荚、Android Studio 的 adb，
 * 我们内置的 adb 就会拿不到设备，且报错信息含糊。
 *
 * 具体扫描与编码处理（中文路径必须强制 UTF-8）统一放在
 * core/process-scan 里，避免与「清理残留 adb」各写一份而逐渐走偏。
 */
export async function findConflictingAdbProcesses(ownAdbPath: string): Promise<number[]> {
  // 只支持 Windows：本程序的分发目标就是 Windows 桌面
  if (process.platform !== "win32") {
    return [];
  }

  const others = await findOtherProcesses("adb.exe", ownAdbPath);
  return others.map((item) => item.pid);
}

/**
 * 结束指定的 adb 进程。
 * 必须在用户明确点击「关闭冲突程序」后才调用，不能自作主张。
 */
export async function killProcesses(pids: number[]): Promise<void> {
  if (pids.length === 0 || process.platform !== "win32") {
    return;
  }
  // 逐个结束，单个失败不影响其它（killProcess 内部已吞掉异常）
  for (const pid of pids) {
    await killProcess(pid);
  }
}

/* -------------------------------------------------------------------------- */
/*                            冲突检测结果缓存                                 */
/* -------------------------------------------------------------------------- */

/** 上一次冲突检测的结果 */
let cachedConflictPids: number[] = [];

/** 上次冲突检测的时间戳，0 表示从未检测 */
let lastConflictCheckAt = 0;

/** 是否已有一次冲突检测正在进行中，防止并发重复发起 */
let conflictCheckInFlight = false;

/**
 * 冲突检测缓存有效期。
 *
 * 取值理由：用户看到冲突提示后，会去关掉其它软件再点「重新检测」，
 * 这个过程通常需要十几秒。缓存 8 秒既能挡掉轮询期间的高频重复调用，
 * 又不会让用户点刷新后拿到过期结果。
 */
const CONFLICT_CACHE_TTL_MS = 8_000;

/**
 * 预热的冲突检测（不阻塞调用方）。
 *
 * 用途：首次诊断时若等待 PowerShell（1~3 秒），界面会一直停在「检测中」，
 * 小白用户会以为程序卡住了。这里改为在后台异步完成检测并写入缓存，
 * 本次诊断先返回空数组，下一轮轮询（1.5 秒后）自然就能拿到结果。
 *
 * @param ownAdbPath 自身 adb 路径
 */
export function warmConflictCache(ownAdbPath: string): void {
  const now = Date.now();
  // 缓存仍有效或已有检测在飞，不重复发起
  if (now - lastConflictCheckAt < CONFLICT_CACHE_TTL_MS || conflictCheckInFlight) {
    return;
  }

  conflictCheckInFlight = true;
  void findConflictingAdbProcesses(ownAdbPath)
    .then((pids) => {
      cachedConflictPids = pids;
      lastConflictCheckAt = Date.now();
    })
    .catch(() => {
      // 后台检测失败时保持旧值，不影响主流程
    })
    .finally(() => {
      conflictCheckInFlight = false;
    });
}

/**
 * 带缓存的冲突检测。
 *
 * 关键点：PowerShell 启动开销很大（实测 1~3 秒），
 * 在 1.5 秒的轮询间隔下若每轮都调用，会让整个诊断链路持续超时。
 *
 * 三种行为：
 * - force=true：同步等待真实检测结果（用户手动点「重新检测」时用）
 * - 缓存有效：立即返回缓存值
 * - 从未检测且未强制：立即返回空数组，由 warmConflictCache 在后台补上
 *   （这是首屏能立即响应的关键——绝不能在首屏等 PowerShell）
 *
 * @param ownAdbPath 自身 adb 路径，用于排除自己
 * @param force 是否忽略缓存并同步等待结果
 */
export async function getCachedConflictingPids(
  ownAdbPath: string,
  force = false,
): Promise<number[]> {
  const now = Date.now();
  const cacheValid = now - lastConflictCheckAt < CONFLICT_CACHE_TTL_MS;

  if (force) {
    const pids = await findConflictingAdbProcesses(ownAdbPath);
    cachedConflictPids = pids;
    lastConflictCheckAt = Date.now();
    return pids;
  }

  // 缓存有效则直接返回
  if (cacheValid) {
    return cachedConflictPids;
  }

  // 从未检测过：不阻塞等待，交给后台预热
  if (lastConflictCheckAt === 0) {
    return cachedConflictPids;
  }

  // 缓存过期但已有结果：先返回旧值，同时后台刷新
  warmConflictCache(ownAdbPath);
  return cachedConflictPids;
}

/** 清空冲突检测缓存，结束冲突进程后必须调用，否则会拿到已失效的 PID */
export function invalidateConflictCache(): void {
  cachedConflictPids = [];
  lastConflictCheckAt = 0;
}

/** 诊断引擎配置 */
export interface DiagnosticEngineOptions {
  /** adb 驱动实例 */
  driver: AdbDriver;
  /** 内置 adb 的绝对路径，用于排除自身进程 */
  adbPath: string;
  /** 使用的端口 */
  port: number;
  /**
   * 是否强制刷新冲突检测结果（忽略缓存）。
   * 定时轮询应传 false 以保证性能；用户手动刷新或刚结束冲突进程时传 true。
   */
  forceRefreshConflicts?: boolean;
}

/* -------------------------------------------------------------------------- */
/*                        模拟器 TCP 自动连接（MuMu 等）                        */
/* -------------------------------------------------------------------------- */

/**
 * 常见国产模拟器的 adb 端口候选。
 *
 * 来源（2026-12-31 实测 + 公开资料）：
 * - 16384：MuMu 12 第一台实例（每多开一台 +32：16416、16448…）
 * - 7555 ：MuMu 模拟器 X / 夜神的固定桥接口
 * - 5555 ：标准 Android 模拟器 / 雷电首实例（adb 通常已自动发现，兜底）
 *
 * 只在「一台设备都没看到」时逐个尝试，且带节流缓存——
 * adb connect 对未监听端口会立刻失败，但也别 1.5 秒一轮地扫。
 */
const EMULATOR_CONNECT_PORTS = [16384, 16416, 16448, 7555, 5555];

/** 上次模拟器扫描时间戳（节流） */
let lastEmulatorScanAt = 0;

/** 模拟器扫描的最小间隔：与冲突检测缓存同级，8 秒 */
const EMULATOR_SCAN_TTL_MS = 8_000;

/** 是否已有一次扫描在飞，防止轮询并发重复发起 */
let emulatorScanInFlight = false;

/**
 * 尝试连接常见模拟器端口。
 *
 * @returns 是否至少新连上了一台（调用方据此决定是否重列设备）
 */
export async function tryConnectEmulators(driver: AdbDriver): Promise<boolean> {
  let connected = false;
  for (const port of EMULATOR_CONNECT_PORTS) {
    const target = `127.0.0.1:${port}`;
    const reply = await driver.connectTcp(target);
    // adb 对已连接目标回 "already connected"，同样视为在线
    if (/connected to/i.test(reply)) {
      connected = true;
      // 命中一个端口就够：同机多端口指向同一实例，多余连接交给去重层
      break;
    }
  }
  return connected;
}

/**
 * 同一台设备的多通道去重。
 *
 * ══ 实测（2026-12-31，MuMu 12）══
 * adb 会通过 5554 控制台端口自动发现模拟器（serial=emulator-5554），
 * 显式 `adb connect 127.0.0.1:16384` 后同一实例又会以 TCP serial 再出现一次。
 * 两者 android_id 完全相同。不去重的后果：界面显示两台设备，
 * 「取第一台可用」可能选到控制台通道，而服务重启后 TCP 通道由我们负责恢复。
 *
 * 策略：按 android_id 分组，保留优先级高的一条：
 * emulator-* 控制台通道优先（adb 服务重启后仍会自动出现，不依赖
 * 本程序补 connect），TCP 通道作后备；读不到 android_id 的设备不参与去重。
 */
export function dedupeDevices(devices: DeviceInfo[]): DeviceInfo[] {
  const groups = new Map<string, number[]>();
  devices.forEach((device, index) => {
    const id = device.spec?.androidId;
    if (!id) {
      return;
    }
    const list = groups.get(id);
    if (list) {
      list.push(index);
    } else {
      groups.set(id, [index]);
    }
  });

  const drop = new Set<number>();
  for (const indexes of groups.values()) {
    if (indexes.length < 2) {
      continue;
    }
    // 组内选保留者：emulator- 前缀优先
    const isConsole = (index: number): number =>
      devices[index]?.serial.startsWith("emulator-") ? 0 : 1;
    indexes.sort((a, b) => isConsole(a) - isConsole(b) || a - b);
    for (const index of indexes.slice(1)) {
      drop.add(index);
    }
  }

  return drop.size === 0 ? devices : devices.filter((_, index) => !drop.has(index));
}

/**
 * 生成完整的诊断报告。
 * 这个方法会被定时轮询调用，因此所有内部异常都要吞掉并转成 hint，
 * 绝不能让一次网络或进程查询失败把整个界面打挂。
 */
export async function diagnose(options: DiagnosticEngineOptions): Promise<DiagnosticReport> {
  const { driver, adbPath, port, forceRefreshConflicts = false } = options;
  const now = Date.now();

  /* ------------------------------ adb 服务状态 ------------------------------ */
  const server: AdbServerStatus = {
    adbPath,
    available: driver.isAvailable(),
    port,
    running: false,
    version: null,
    error: null,
  };

  // adb.exe 缺失是最致命的，直接返回，不做后续检查
  if (!server.available) {
    return {
      server,
      devices: [],
      usableCount: 0,
      hints: [
        {
          code: "ADB_MISSING",
          level: "error",
          title: "程序文件不完整",
          detail: "内置的 adb 组件不存在，程序无法与手机通信。",
          steps: [
            "请关闭程序后重新下载完整安装包覆盖安装",
            `若仍无效，请检查杀毒软件是否隔离了 ${adbPath}`,
          ],
        },
      ],
      conflictingAdbPids: [],
      generatedAt: now,
    };
  }

  /* -------------------------------- 启动服务 -------------------------------- */
  try {
    await driver.startServer();
    server.running = true;
    server.version = await driver.version();
  } catch (error) {
    server.error = error instanceof Error ? error.message : String(error);
    return {
      server,
      devices: [],
      usableCount: 0,
      hints: [
        {
          code: "ADB_START_FAILED",
          level: "error",
          title: "无法启动手机连接服务",
          detail: "程序自带的 adb 服务启动失败，可能是端口被占用或被杀毒软件拦截。",
          steps: [
            "点击下方「一键修复」重试",
            "若反复失败，请暂时关闭杀毒软件后重启本程序",
            "确认没有其它工具占用端口 " + String(port),
          ],
        },
      ],
      conflictingAdbPids: [],
      generatedAt: now,
    };
  }

  /* --------------------------------- 设备列表 -------------------------------- */
  let rawDevices: Awaited<ReturnType<AdbDriver["listDevices"]>> = [];
  try {
    rawDevices = await driver.listDevices();
  } catch {
    // 列表失败通常意味着服务刚启动还在初始化，本次先返回空，下轮轮询会恢复
  }

  /**
   * 一台设备都没有时尝试补连模拟器（MuMu/雷电等走 TCP，不会像 USB
   * 那样被 adb 自动枚举；adb 服务被我们重启过一次后 TCP 连接也会丢）。
   * 带 8 秒节流与在飞去重，不会拖慢轮询。
   */
  if (rawDevices.length === 0) {
    const now = Date.now();
    if (now - lastEmulatorScanAt >= EMULATOR_SCAN_TTL_MS && !emulatorScanInFlight) {
      emulatorScanInFlight = true;
      lastEmulatorScanAt = now;
      try {
        const connected = await tryConnectEmulators(driver);
        if (connected) {
          rawDevices = await driver.listDevices().catch(() => rawDevices);
        }
      } finally {
        emulatorScanInFlight = false;
      }
    }
  }

  // 同一台模拟器的多条传输通道（emulator-5554 与 127.0.0.1:16384）合并为一条
  const devices: DeviceInfo[] = dedupeDevices(
    await Promise.all(
      rawDevices.map(async (raw): Promise<DeviceInfo> => {
      if (raw.state !== "device") {
        return {
          serial: raw.serial,
          state: raw.state,
          spec: null,
          foregroundPackage: null,
          firstSeenAt: now,
          lastSeenAt: now,
        };
      }

      // 规格与前台包名并行读取；任一失败都不应让整条设备记录失败。
      // 规格走 getSpec 内置缓存（TTL 10 分钟）：MuMu 通道单条 shell 慢，
      // 全量重读一次要 6~20 秒，每轮 1.5 秒轮询都重读会把诊断拖垮。
      // 用户手动「重新检测」（forceRefreshConflicts）时强制绕过缓存。
      const [spec, foreground] = await Promise.all([
        driver.getSpec(raw.serial, forceRefreshConflicts).catch(() => null),
        driver.getForegroundPackage(raw.serial).catch(() => null),
      ]);

      return {
        serial: raw.serial,
        state: raw.state,
        spec,
        foregroundPackage: foreground,
        firstSeenAt: now,
        lastSeenAt: now,
      };
      }),
    ),
  );

  const usableCount = devices.filter((d) => d.state === "device").length;

  /* -------------------------------- 生成引导 -------------------------------- */
  const hints: DiagnosticHint[] = [];

  /**
   * 冲突进程检测很贵：每次都要启动一个 PowerShell 进程（实测 1~3 秒）。
   * 因此不能每轮轮询都做，否则 1.5 秒的轮询间隔会被彻底压垮，
   * 界面会一直卡在「检测中」。
   *
   * 策略：
   * - 只在「一台设备都没识别到」时才检查——有设备说明 USB 没被抢走，无需检查；
   * - 非强制场景下不等待检测结果，改为后台预热缓存，
   *   本次先返回已有结果，下一轮轮询自然拿到最新值（首屏可立即响应）；
   * - 用户主动点「重新检测」时才同步等待真实结果。
   */
  let conflictingAdbPids: number[] = [];
  if (devices.length === 0) {
    if (forceRefreshConflicts) {
      conflictingAdbPids = await getCachedConflictingPids(adbPath, true);
    } else {
      // 先发起后台检测，再取当前缓存值（可能是上一轮的结果或空数组）
      warmConflictCache(adbPath);
      conflictingAdbPids = await getCachedConflictingPids(adbPath, false);
    }
  }

  if (devices.length === 0) {
    // 一台设备都没有：区分「线没插/只充电」与「别的 adb 抢走了设备」
    if (conflictingAdbPids.length > 0) {
      hints.push({
        code: "ADB_CONFLICT",
        level: "warning",
        title: "检测到其它工具正在占用手机连接",
        detail:
          "电脑上有其它程序（例如其它自动化工具、手机助手）正在使用 adb，会独占手机连接，导致本程序看不到设备。",
        steps: [
          "点击下方「关闭冲突程序」自动处理",
          "或手动退出其它手机助手类软件后重新插线",
          "处理完成后点击「重新检测」",
        ],
      });
    }

    hints.push({
      code: "NO_DEVICE",
      level: "info",
      title: "还没有检测到手机",
      detail:
        "请用数据线把手机连到电脑并在手机上完成授权；没有备用手机也可以直接打开 MuMu 等安卓模拟器，程序会自动连接。",
      steps: [
        "确认数据线能传输数据（有些线只能充电）",
        "插线后把手机的 USB 模式从「仅充电」改为「传输文件 / MTP」",
        "确认手机已开启「开发者选项」与「USB 调试」",
        "看到「允许 USB 调试吗」弹窗时，勾选「一律允许」并点「允许」",
        "使用模拟器：先启动 MuMu 模拟器并在其中装好投票 App，本程序会自动连接",
      ],
    });
  }

  if (devices.some((d) => d.state === "unauthorized")) {
    hints.push({
      code: "DEVICE_UNAUTHORIZED",
      level: "warning",
      title: "手机还没授权本电脑",
      detail: "手机已经连上了，但还没允许本电脑进行调试。",
      steps: [
        "解锁手机屏幕，查看是否有「允许 USB 调试吗」弹窗",
        "勾选「一律允许使用这台计算机进行调试」，再点「允许」",
        "如果没有弹窗，进入开发者选项，点击「撤销 USB 调试授权」后重新插线",
      ],
    });
  }

  if (devices.some((d) => d.state === "offline")) {
    hints.push({
      code: "DEVICE_OFFLINE",
      level: "warning",
      title: "手机连接状态异常",
      detail: "设备显示为离线，通常是连接进程卡住了。",
      steps: [
        "点击下方「一键修复」重启连接服务",
        "若仍无效，拔掉数据线重新插入",
        "最后可尝试重启手机",
      ],
    });
  }

  if (devices.some((d) => d.state === "bootloader" || d.state === "recovery")) {
    hints.push({
      code: "DEVICE_WRONG_MODE",
      level: "error",
      title: "手机处于非正常模式",
      detail: "当前手机可能处于刷机（Bootloader）或恢复（Recovery）模式。",
      steps: ["长按电源键重启手机到正常系统", "重启后重新插线并授权"],
    });
  }

  // 已连接但尚未打开目标 App 时，提前告知，避免用户以为程序没反应
  if (usableCount > 0) {
    const ready = devices.find((d) => d.state === "device" && d.spec);
    if (ready && !ready.foregroundPackage) {
      hints.push({
        code: "FOREGROUND_UNKNOWN",
        level: "info",
        title: "设备已就绪",
        detail: "手机连接正常。开始任务前，请在手机上打开投票 App 并确认已登录。",
        steps: [
          "在手机上打开 VPN / 加速器并连接",
          "打开 IdolChamp 并确认已登录账号",
          "回到本程序点击「开始」即可",
        ],
      });
    }
  }

  return {
    server,
    devices,
    usableCount,
    hints,
    conflictingAdbPids,
    generatedAt: now,
  };
}
