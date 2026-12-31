/**
 * IPC 处理器注册。
 *
 * 所有渲染层能触发的操作都在这里集中注册，好处是：
 * 1. 主进程暴露给页面的能力一目了然，便于安全审计；
 * 2. 每个处理函数统一用 safeHandle 包装，异常不会导致主进程崩溃，
 *    而是转成结构化错误返回给界面展示；
 * 3. 参数在入口处做类型与范围校验，防止渲染层被注入恶意脚本后越权调用。
 */

import { ipcMain, shell, type IpcMainInvokeEvent } from "electron";
import { IPC } from "../../shared/ipc";
import type { AppRuntimeInfo, VendorKey } from "../../shared/types";
import type { AppPaths } from "../core/paths";
import { isTrustedDevOrigin } from "../core/dev-origin";
import { getLogger } from "../core/logger";
import type { DeviceService } from "../device/device-service";
import { getVendorGuide } from "../device/vendor-guides";
import type { TaskRunner } from "../automation/task-runner";
import { AVAILABLE_SKILLS } from "../automation/task-runner";
import type { SkillDescriptor } from "../../shared/run";
import type { UpdateService } from "../update/update-service";
import { testAiConnection } from "../ai/connection-test";
import type { AiConfigStore } from "../ai/config-store";

/** 注册 IPC 所需的依赖 */
export interface IpcContext {
  /** 所有路径 */
  paths: AppPaths;
  /** 设备服务 */
  devices: DeviceService;
  /** 任务执行器 */
  runner: TaskRunner;
  /** 应用版本号 */
  version: string;
  /** 是否为开发态 */
  isDev: boolean;
  /** 更新服务；未配置更新源时为 null */
  updater: UpdateService | null;
  /** 大模型配置存储（密钥加密落盘） */
  aiConfig: AiConfigStore;
  /** 系统设备管理器打开函数，便于测试替换 */
  openDeviceManager?: () => Promise<void>;
}

/**
 * 统一包装 asnyc IPC 处理器。
 *
 * Electron 的 ipcMain.handle 如果回调抛异常，会把异常序列化后丢给渲染层，
 * 但错误信息对用户不友好且容易泄露内部路径。这里统一捕获并记日志，
 * 只把可读信息回传。
 */
function safeHandle<TArgs extends unknown[], TResult>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: TArgs) => Promise<TResult> | TResult,
): void {
  ipcMain.handle(channel, async (event, ...args) => {
    const logger = getLogger();

    // 安全校验：只接受来自本程序窗口的调用，拒绝任意第三方页面
    const frameUrl = event.senderFrame?.url ?? "";
    if (!isTrustedSender(frameUrl, contextIsDev)) {
      logger.warn("ipc", "拒绝来源不明的 IPC 调用", { channel, frameUrl });
      throw new Error("来源校验失败");
    }

    try {
      // event 一并透传，避免处理器签名错位导致参数错乱
      return await handler(event, ...(args as TArgs));
    } catch (error) {
      logger.error("ipc", `IPC 处理失败: ${channel}`, { channel }, error);
      // 只回传错误消息，不回传调用栈，避免泄露内部实现细节
      const message = error instanceof Error ? error.message : "未知错误";
      throw new Error(message);
    }
  });
}

/** 当前是否开发态，供发送方校验使用 */
let contextIsDev = false;

/**
 * 校验 IPC 发送方是否可信。
 *
 * 开发态允许开发服务器来源（端口由 dev-origin 统一解析，当前 1217），
 * 生产态只允许 file:// 协议的本程序页面。
 * 这可以防止万一渲染层被 XSS 注入后，外部脚本通过其他窗口调用敏感接口。
 */
function isTrustedSender(url: string, isDev: boolean): boolean {
  if (!url) {
    return false;
  }
  if (isDev) {
    return isTrustedDevOrigin(url) || url.startsWith("file://");
  }
  return url.startsWith("file://");
}

/** 校验序列号参数，避免把任意字符串拼进 adb 命令 */
function assertSerial(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{4,64}$/.test(value)) {
    throw new Error("设备序列号格式非法");
  }
  return value;
}

/** 校验厂商枚举，非法值回落到 other */
function assertVendor(value: unknown): VendorKey {
  const allowed: VendorKey[] = [
    "xiaomi",
    "huawei",
    "oppo",
    "vivo",
    "samsung",
    "honor",
    "oneplus",
    "realme",
    "meizu",
    "emulator",
    "other",
  ];
  return allowed.includes(value as VendorKey) ? (value as VendorKey) : "other";
}

/** 校验外链只允许 https，避免被诱导打开本地可执行文件路径 */
function assertHttpsUrl(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("链接格式非法");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("链接格式非法");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("仅允许打开 https 链接");
  }
  return parsed.toString();
}

/**
 * 注册全部 IPC 处理器。
 *
 * 注意：ipcMain.handle 对同一通道重复注册会抛错，
 * 因此本函数在应用生命周期内只允许调用一次。
 */
export function registerIpcHandlers(context: IpcContext): void {
  const { paths, devices, runner, version, isDev } = context;
  const logger = getLogger();
  contextIsDev = isDev;

  /* ------------------------------- 应用信息 -------------------------------- */

  safeHandle(IPC.APP_INFO, async (): Promise<AppRuntimeInfo> => {
    return {
      version,
      electronVersion: process.versions.electron ?? "unknown",
      chromeVersion: process.versions.chrome ?? "unknown",
      arch: process.arch,
      platform: process.platform,
      userDataPath: paths.userData,
      logPath: paths.logs,
      dbPath: paths.dbFile,
      adbPath: paths.adbPath,
      // 端口取自设备服务的真实配置，而不是这里另行推算，
      // 否则一旦端口可配置，界面显示的就会与实际使用的不一致
      adbPort: devices.getPort(),
      isDev,
    };
  });

  /* --------------------------------- 设备 --------------------------------- */

  // 用户手动点「重新检测」时传 force=true，跳过冲突检测缓存，
  // 保证他们刚关掉其它软件后就能立刻看到最新结果
  safeHandle(IPC.DEVICE_DIAGNOSE, (_event, force: unknown) =>
    devices.runDiagnose(force === true),
  );

  safeHandle(IPC.DEVICE_RESTART_ADB, () => devices.restartAdb());

  safeHandle(IPC.DEVICE_KILL_CONFLICTING_ADB, () => devices.killConflictingAdb());

  safeHandle(IPC.DEVICE_VENDOR_GUIDE, (_event, vendor: unknown) =>
    getVendorGuide(assertVendor(vendor)),
  );

  // 驱动缺失只能用户手动处理，程序提供一个直接打开设备管理器的入口
  safeHandle(IPC.DEVICE_OPEN_MANAGER, async () => {
    const opener = context.openDeviceManager ?? openWindowsDeviceManager;
    await opener();
  });

  safeHandle(IPC.DEVICE_SPEC, (_event, serial: unknown) => devices.getSpec(assertSerial(serial)));

  safeHandle(IPC.DEVICE_FOREGROUND, (_event, serial: unknown) =>
    devices.getForegroundPackage(assertSerial(serial)),
  );

  safeHandle(IPC.DEVICE_SCREENSHOT, (_event, serial: unknown) =>
    devices.screenshot(assertSerial(serial)),
  );

  safeHandle(IPC.DEVICE_DUMP_UI, (_event, serial: unknown) => devices.dumpUi(assertSerial(serial)));

  /* -------------------------------- 系统操作 ------------------------------- */

  safeHandle(IPC.SHELL_OPEN_LOG_DIR, async () => {
    await shell.openPath(paths.logs);
  });

  safeHandle(IPC.SHELL_OPEN_USER_DATA, async () => {
    await shell.openPath(paths.userData);
  });

  safeHandle(IPC.SHELL_OPEN_EXTERNAL, async (_event, url: unknown) => {
    const safeUrl = assertHttpsUrl(url);
    logger.info("ipc", "打开外部链接", { url: safeUrl });
    await shell.openExternal(safeUrl);
  });

  /* -------------------------------- 任务运行 ------------------------------- */

  // 返回可用技能清单，界面据此渲染技能卡片
  safeHandle(IPC.RUN_LIST_SKILLS, (): SkillDescriptor[] => AVAILABLE_SKILLS);

  // 查询当前运行状态
  safeHandle(IPC.RUN_STATUS, () => ({ state: runner.getState() }));

  /**
   * 启动任务。
   *
   * 参数校验：序列号必须合法、技能 id 必须在清单内、
   * 次数上限按技能区分（「小游戏」节点 14 = 每日游戏券上限，其余 10）。
   */
  safeHandle(
    IPC.RUN_START,
    async (_event, serial: unknown, skillId: unknown, maxSpins: unknown, game: unknown) => {
      const safeSerial = assertSerial(serial);

      if (typeof skillId !== "string" || !AVAILABLE_SKILLS.some((s) => s.id === skillId)) {
        throw new Error("技能不存在");
      }

      // 次数限制：不给参数就用默认 10，超出范围夹紧到合法区间
      const maxAllowed = skillId === "idolchamp.mini-games" ? 14 : 10;
      const spins =
        typeof maxSpins === "number" && Number.isFinite(maxSpins)
          ? Math.max(1, Math.min(maxAllowed, Math.floor(maxSpins)))
          : undefined;

      // 小游戏下拉：非法值回退默认「寻找相同卡片」
      const gameChoice = game === "sit-down" ? "sit-down" : "match-cards";

      logger.info("ipc", "启动任务", { serial: safeSerial, skillId, spins, game: gameChoice });

      return runner.start({ serial: safeSerial, skillId, maxSpins: spins, game: gameChoice });
    },
  );

  // 请求停止
  safeHandle(IPC.RUN_STOP, () => {
    runner.requestStop();
    return { ok: true };
  });

  /* --------------------------------- 更新 --------------------------------- */

  /**
   * 查询当前更新状态。
   *
   * 未配置更新源时必须返回 disabled 而不是抛错：
   * 界面靠这个字段决定是否显示更新相关 UI，抛错会让整个界面报「加载失败」。
   */
  safeHandle(IPC.UPDATE_STATUS, () => {
    const updater = context.updater;
    if (!updater) {
      return { phase: "disabled" as const, currentVersion: version };
    }
    return updater.getState();
  });

  safeHandle(IPC.UPDATE_CHECK, async () => {
    const updater = context.updater;
    if (!updater) {
      return { hasUpdate: false };
    }
    const hasUpdate = await updater.check();
    return { hasUpdate };
  });

  /**
   * 开始下载并安装。
   *
   * 这里不 await 到完成：下载 120MB 可能要几分钟，
   * 若阻塞 IPC 返回，界面就完全拿不到进度更新（进度是靠事件推送的，
   * 但 invoke 长时间不返回会让前端误以为卡死）。
   * 因此立即返回，真正的进度通过 UPDATE_STATE 事件持续推送。
   */
  safeHandle(IPC.UPDATE_DOWNLOAD, () => {
    const updater = context.updater;
    if (!updater) {
      throw new Error("当前未配置更新源");
    }
    // 故意不 await：进度走事件通道
    void updater.downloadAndInstall();
    return { ok: true };
  });

  safeHandle(IPC.UPDATE_QUIT, () => {
    context.updater?.cancel();
    logger.info("ipc", "用户在强制更新弹窗中选择退出程序");
    // 稍等一拍让日志落盘，再真正退出
    setTimeout(() => {
      process.exit(EXIT_CODE.NORMAL);
    }, 150);
  });

  /* ------------------------------- 大模型 -------------------------------- */

  /**
   * 测试大模型接口连通性。
   *
   * 参数在这里统一校验，而不是只依赖界面的输入限制：
   * 渲染层可能被注入脚本，参数必须当作不可信输入处理。
   *
   * 注意日志里只记地址与模型名，**绝不记录密钥**。
   */
  safeHandle(IPC.AI_TEST, async (_event, params: unknown) => {
    const p = (params ?? {}) as {
      baseUrl?: unknown;
      model?: unknown;
      apiKey?: unknown;
    };

    const baseUrl = typeof p.baseUrl === "string" ? p.baseUrl : "";
    const model = typeof p.model === "string" ? p.model : "";
    const apiKeyInput = typeof p.apiKey === "string" ? p.apiKey.trim() : "";

    // 保存后界面会清空密钥框。留空时用已经加密保存的密钥，不再要求用户再贴一次
    let apiKey = apiKeyInput;
    if (apiKey === "") {
      const existing = context.aiConfig.load();
      if (existing) {
        apiKey = existing.apiKey;
      }
    }

    logger.info("ai", "测试大模型连通性", {
      baseUrl: baseUrl.slice(0, 120),
      model: model.slice(0, 80),
      // 只记录是否有密钥、是否沿用已保存的，不记录内容
      hasKey: apiKey !== "",
      reusedKey: apiKeyInput === "" && apiKey !== "",
    });

    const result = await testAiConnection({ baseUrl, model, apiKey });

    logger.info("ai", "连通性测试结果", { ok: result.ok });
    return result;
  });

  /**
   * 读取已保存的配置。
   *
   * 返回的是**脱敏结果**：只含服务商、地址、模型与「是否已配置」，
   * 绝不回传明文密钥。界面用占位符表示已有密钥，
   * 这样渲染层即使被注入脚本也偷不到密钥。
   */
  safeHandle(IPC.AI_GET_CONFIG, () => {
    const store = context.aiConfig;
    return store.describe();
  });

  /**
   * 保存配置。
   *
   * 密钥在这里进入主进程后立即加密落盘，全程不写日志。
   * 若用户只想修改模型名而把密钥栏留空，则沿用已保存的密钥 ——
   * 否则每次改个模型都要重新粘贴一遍密钥，体验很差。
   */
  safeHandle(IPC.AI_SAVE_CONFIG, (_event, params: unknown) => {
    const store = context.aiConfig;
    const p = (params ?? {}) as {
      provider?: unknown;
      baseUrl?: unknown;
      model?: unknown;
      apiKey?: unknown;
    };

    const provider = typeof p.provider === "string" ? p.provider : "";
    const baseUrl = typeof p.baseUrl === "string" ? p.baseUrl : "";
    const model = typeof p.model === "string" ? p.model : "";
    const apiKeyInput = typeof p.apiKey === "string" ? p.apiKey : "";

    // 留空时沿用已保存的密钥
    let apiKey = apiKeyInput.trim();
    if (apiKey === "") {
      const existing = store.load();
      if (existing) {
        apiKey = existing.apiKey;
      }
    }

    const result = store.save({ provider, baseUrl, model, apiKey });
    logger.info("ipc", "保存大模型配置", {
      ok: result.ok,
      provider,
      model,
      // 只记是否复用旧密钥，不记内容
      reusedKey: apiKeyInput.trim() === "" && apiKey !== "",
    });
    return result;
  });

  /** 清除配置 */
  safeHandle(IPC.AI_CLEAR_CONFIG, () => {
    context.aiConfig.clear();
    logger.info("ipc", "已清除大模型配置");
    return { ok: true };
  });
}

/**
 * 打开 Windows 设备管理器。
 *
 * 用途：用户驱动缺失时（设备管理器里手机显示黄色感叹号），
 * 程序无法自动修复，只能引导用户手动处理，这时需要有入口。
 */
export async function openWindowsDeviceManager(): Promise<void> {
  if (process.platform !== "win32") {
    return;
  }
  // devmgmt.msc 是设备管理器的标准管理单元
  await shell.openPath("devmgmt.msc").catch(() => {
    // 打开失败时不影响流程，用户可自行在开始菜单搜索
  });
}

/** 应用退出码常量，便于排查异常退出 */
export const EXIT_CODE = {
  /** 正常退出 */
  NORMAL: 0,
  /** 单实例冲突 */
  ALREADY_RUNNING: 1,
  /** 启动阶段致命错误 */
  FATAL_STARTUP: 2,
} satisfies Record<string, number>;
