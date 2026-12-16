/**
 * 主进程入口。
 *
 * 启动顺序（顺序很重要，不能调换）：
 * 1. 单实例锁 —— 防止用户双击两次导致两个 adb 抢设备
 * 2. 设置应用名与 AppUserModelId —— 影响通知归属与任务栏图标
 * 3. 初始化路径与日志 —— 后续所有模块都要用
 * 4. 清理上次残留的 adb 服务 —— 防止崩溃后遗留的僵持状态
 * 5. 初始化数据库 —— 失败降级但不断启动
 * 6. 创建窗口 —— 先让用户看到界面，避免白等
 * 7. 注册 IPC —— 必须在窗口加载完成前完成，否则首屏请求会失败
 * 8. 启动设备轮询 —— 异步进行，不阻塞界面
 */

import { app, BrowserWindow, dialog, nativeTheme } from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { APP_DISPLAY_NAME, APP_INTERNAL_NAME, ADB_SERVER_PORT } from "../shared/constants";
import { resolveAppVersion } from "./core/app-meta";
import { TaskRunner } from "./automation/task-runner";
import { closeDatabase, initDatabase } from "./core/db";
import { getDevServerUrl, isTrustedDevOrigin } from "./core/dev-origin";
import { buildErrorPageUrl } from "./core/error-page";
import { initLogger, getLogger } from "./core/logger";
import { resolveAppPaths, type AppPaths } from "./core/paths";
import { findProcessesByExecutable, killProcess } from "./core/process-scan";
import { DeviceService } from "./device/device-service";
import { EXIT_CODE, registerIpcHandlers } from "./ipc/handlers";

/**
 * 清理上次残留的 adb 服务。
 *
 * 为什么需要：程序被强杀、崩溃或断电退出时，`before-quit` 里的清理不会执行，
 * 内置 adb 服务会作为孤儿进程继续驻留并持有 USB 设备。
 * 用户下次打开程序虽然能复用该服务，但若它已处于异常状态（offline 僵持），
 * 就会出现「明明插着线却一直认不到设备」的诡异问题。
 *
 * 做法：启动时若发现「我们自己的 adb 进程」已在运行但本次会话尚未启动服务，
 * 说明是上次残留，直接结束它，从干净状态重启。
 *
 * 注意：只结束路径完全匹配自身 adb 的进程，
 * 绝不动用户其它工具（Android Studio、其它助手）的 adb。
 */
async function cleanupStaleAdbServer(ownAdbPath: string): Promise<void> {
  if (process.platform !== "win32") {
    return;
  }

  try {
    // 用共用扫描模块：内部已处理中文路径的 UTF-8 编码问题
    const stale = await findProcessesByExecutable("adb.exe", ownAdbPath);
    if (stale.length === 0) {
      return;
    }

    getLogger().warn("device", "清理上次残留的 adb 服务", {
      pids: stale.map((item) => item.pid),
    });

    for (const item of stale) {
      await killProcess(item.pid);
    }

    // 给系统一点时间释放 USB 句柄，避免紧接着 start-server 时抢不到设备
    await new Promise((resolve) => setTimeout(resolve, 300));
  } catch {
    // 清理失败不阻断启动：后续 startServer 仍会尝试复用或新建服务
  }
}

/** 开发态标识：electron . 直接运行时无 app.isPackaged */
const isDev = !app.isPackaged;

/**
 * 是否加载打包后的静态文件而非开发服务器。
 * 由 WANYA_LOAD_FILE=1 强制开启，用于在开发机上验证生产构建产物——
 * 否则「生产路径能否正常跑」这个问题永远只能等到打包后才暴露。
 */
const forceFileLoad = process.env.WANYA_LOAD_FILE === "1";

/** 最终是否使用开发服务器 */
const useDevServer = isDev && !forceFileLoad;

/** 主窗口引用，保持全局可达防止被 GC */
let mainWindow: BrowserWindow | null = null;

/** 设备服务引用，退出时需要释放 */
let deviceService: DeviceService | null = null;

/** 全局路径，退出流程中要用 */
let appPaths: AppPaths | null = null;

/** 是否已进入退出流程，防止重复清理 */
let isQuitting = false;

/**
 * 单实例锁。
 * 拿不到锁说明已有实例在运行，此时应让已有实例聚焦并退出自己。
 */
function acquireSingleInstanceLock(): boolean {
  const gotLock = app.requestSingleInstanceLock();

  if (!gotLock) {
    return false;
  }

  app.on("second-instance", () => {
    // 用户又双击了一次图标：把已有窗口拉到前台，避免他们以为程序没反应
    if (mainWindow) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.show();
      mainWindow.focus();
    }
  });

  return true;
}

/**
 * 定位窗口图标文件。
 *
 * 为什么需要多路径探测：开发态与打包态的目录结构不同。
 * - 开发态：项目根下的 build/icon.ico
 * - 打包态：图标已由 electron-builder 编进 exe，此处返回 null 让系统用内置图标
 *
 * @returns 图标绝对路径；找不到返回 null
 */
function resolveWindowIcon(): string | null {
  const candidates: string[] = [];

  if (!app.isPackaged) {
    // 本文件编译后在 dist/main/index.js，向上两级是项目根
    candidates.push(join(__dirname, "..", "..", "build", "icon.ico"));
    candidates.push(join(app.getAppPath(), "build", "icon.ico"));
    candidates.push(join(process.cwd(), "build", "icon.ico"));
  } else {
    // 打包态：extraResources 之外的位置，通常已被编进 exe，这里仅作兜底
    candidates.push(join(process.resourcesPath, "icon.ico"));
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  getLogger().warn("window", "未找到窗口图标，将使用默认图标", {
    searched: candidates,
  });
  return null;
}

/**
 * 创建主窗口。
 *
 * 安全配置是重点：
 * - contextIsolation: true  渲染层与 preload 上下文隔离，防止页面直接拿到 Node 能力
 * - nodeIntegration: false  渲染层禁用 Node，杜绝 XSS 后执行任意系统命令
 * - sandbox: false          需要 preload 使用 require，但已通过 contextBridge 限制暴露面
 */
function createMainWindow(): BrowserWindow {
  /**
   * 窗口图标（任务栏与标题栏左上角）。
   *
   * 开发态必须显式指定，否则会显示 Electron 默认图标——
   * 这就是之前「左上角图标没改」的真正原因：那个位置由 BrowserWindow
   * 的 icon 参数决定，与界面里 <img> 渲染的品牌 Logo 是两套东西。
   *
   * 打包态由 electron-builder 把 icon.ico 编进 exe，系统自动读取，
   * 但仍传一次图标可确保任务栏与标题栏一致。
   */
  const windowIcon = resolveWindowIcon();

  const win = new BrowserWindow({
    width: 1_100,
    height: 760,
    minWidth: 960,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#141519" : "#f5f6f8",
    title: APP_DISPLAY_NAME,
    ...(windowIcon ? { icon: windowIcon } : {}),
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 禁用 webview 标签，本程序不需要嵌套网页
      webviewTag: false,
      // 禁止页面自己打开新窗口，所有外链走主进程 shell.openExternal
      spellcheck: false,
    },
  });

  // 首屏加载完成后再显示，避免用户看到白屏闪烁
  win.once("ready-to-show", () => {
    win.show();
  });

  /**
   * 拦截所有新窗口请求。
   * 广告页可能有 window.open 行为，一律阻止并用外部浏览器打开 https 链接，
   * 防止恶意页面在应用内伪装界面骗取密钥。
   */
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) {
      void import("electron").then(({ shell }) => shell.openExternal(url));
    }
    return { action: "deny" };
  });

  // 禁止页面跳转到外部地址（例如被注入的脚本把 location 改成钓鱼站）
  win.webContents.on("will-navigate", (event, url) => {
    // data: 用于展示内部生成的错误页，属于可信来源；
    // 但只允许 data:text/html，避免被用于加载其它可疑类型
    const isInternalDataPage = url.startsWith("data:text/html");
    // 开发服务器端口是动态的（1317 → 1217 回退），
    // 必须走统一解析，不能写死端口，否则回退后导航会被误拦
    const allowed =
      isInternalDataPage ||
      (isDev
        ? isTrustedDevOrigin(url) || url.startsWith("file://")
        : url.startsWith("file://"));
    if (!allowed) {
      event.preventDefault();
      getLogger().warn("window", "已阻止窗口导航", { url });
    }
  });

  /**
   * 加载失败兜底。
   *
   * 真实会遇到的情况：开发态 Vite 崩溃、生产态打包产物缺失或被杀软删掉。
   * 没有这个兜底，用户看到的是一片白屏，完全无从判断。
   * 这里明确告诉用户发生了什么，并记日志便于定位。
   */
  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
    // -3 是 ABORTED，通常是我们主动打断加载（如页面跳转），不算错误
    if (errorCode === -3) {
      return;
    }

    getLogger().error("window", "界面加载失败", {
      errorCode,
      errorDescription,
      validatedURL,
    });

    void win.loadURL(
      buildErrorPageUrl({
        title: "界面加载失败",
        detail: `${errorDescription} (错误码 ${errorCode})\n目标地址: ${validatedURL}`,
        hint: "请关闭程序后重新打开。若反复出现，请把日志目录中的文件发给作者，或重新下载完整安装包。",
      }),
    );
  });

  // 加载界面：开发服务器（热更新）或打包产物（生产路径）
  if (useDevServer) {
    // 统一从 dev-origin 解析，与导航白名单、IPC 来源校验共用同一真相来源
    const devUrl = getDevServerUrl();
    void win.loadURL(devUrl);
    // 开发态自动打开 DevTools，方便排查
    win.webContents.openDevTools({ mode: "detach" });
  } else {
    void win.loadFile(join(__dirname, "../renderer/index.html"));
  }

  win.on("closed", () => {
    mainWindow = null;
  });

  return win;
}

/**
 * 应用启动主流程。
 * 所有初始化都包在 try 里，任何一步失败都要给用户一个可读的弹窗，
 * 而不是静默退出——小白用户看到程序没反应只会以为坏了。
 */
async function bootstrap(): Promise<void> {
  /* ------------------------------ 1. 单实例 ------------------------------ */
  if (!acquireSingleInstanceLock()) {
    // 已有实例在运行，本进程直接退出，由已有实例负责聚焦
    app.exit(EXIT_CODE.ALREADY_RUNNING);
    return;
  }

  // 设置应用名，影响 %APPDATA% 下的目录名与通知归属
  app.setName(APP_INTERNAL_NAME);
  // Windows 任务栏图标与通知归属需要显式设置 AppUserModelId
  if (process.platform === "win32") {
    app.setAppUserModelId(APP_INTERNAL_NAME);
  }

  await app.whenReady();

  /* --------------------------- 2. 路径与日志 ---------------------------- */
  appPaths = resolveAppPaths();
  const logger = initLogger(appPaths.logs, isDev);

  // 版本号从 package.json 读取，而不是 app.getVersion()——
  // 后者在部分运行形态下会错误地返回 Electron 自身版本
  const appVersion = resolveAppVersion();

  logger.info("app", "应用启动", {
    version: appVersion,
    electron: process.versions.electron,
    platform: process.platform,
    arch: process.arch,
    isDev,
  });

  /* ----------------------------- 3. 数据库 ------------------------------ */
  initDatabase(appPaths.dbFile);

  /* --------------------------- 4. 设备服务 ------------------------------ */
  deviceService = new DeviceService({
    adbPath: appPaths.adbPath,
    port: ADB_SERVER_PORT,
  });

  // adb 缺失是很早期就要发现的问题，提前记一条日志便于用户反馈时定位
  if (!deviceService.getDriver().isAvailable()) {
    logger.error("device", "未找到内置 adb，设备功能不可用", { adbPath: appPaths.adbPath });
  }

  /* ------------------------------ 5. 窗口 ------------------------------- */
  // 窗口先创建：用户能尽快看到界面，不为后台清理流程多等一秒
  mainWindow = createMainWindow();

  /* ------------------------------ 6. IPC ------------------------------- */
  // 任务执行器：技能与界面之间的唯一连接点
  const taskRunner = new TaskRunner(deviceService);

  registerIpcHandlers({
    paths: appPaths,
    devices: deviceService,
    runner: taskRunner,
    version: appVersion,
    isDev,
  });

  /* ------------------- 7. 清理残留 adb → 启动设备轮询 ------------------- */
  /**
   * 清理残留 adb 需要启动 PowerShell 并结束进程（实测约 1 秒）。
   * 若在创建窗口前 await，用户会盯着空白桌面等一秒多——这在慢机器上更明显。
   *
   * 因此改为后台执行，并通过 DeviceService 的「就绪闸门」保证：
   * 清理完成之前，任何 adb 操作都会等待，绝不会与残留进程争抢设备。
   */
  // 提前取出为局部常量：模块级的 appPaths 可为 null，
  // 在闭包里 TS 无法收窄，直接引用会报「可能为 null」
  const staleAdbCleanupTarget = appPaths.adbPath;

  void deviceService
    .prepareAndStartPolling(() => cleanupStaleAdbServer(staleAdbCleanupTarget))
    .catch((error: unknown) => {
      logger.error("app", "设备服务启动失败", undefined, error);
      // 即使清理失败也必须放行轮询，否则界面会一直卡在「检测中」
      deviceService?.startPolling();
    });

  logger.info("app", "启动完成");
}

/**
 * 全局异常兜底。
 * 主进程未捕获异常会导致整个程序崩溃且用户什么都看不到，
 * 这里统一捕获、记日志，并尽量给用户一个提示。
 */
process.on("uncaughtException", (error) => {
  try {
    getLogger().error("process", "主进程未捕获异常", undefined, error);
  } catch {
    // 日志系统本身可能未初始化，回落到控制台
    // eslint-disable-next-line no-console
    console.error(error);
  }

  // 弹窗提示用户，避免程序无声消失
  if (app.isReady()) {
    void dialog.showMessageBox({
      type: "error",
      title: "程序遇到问题",
      message: "程序发生了一个意外错误，建议重启程序。",
      detail: isDev ? String(error?.stack ?? error) : "如反复出现，请点击「打开日志目录」把日志发给作者。",
      buttons: ["我知道了"],
    });
  }
});

process.on("unhandledRejection", (reason) => {
  try {
    getLogger().error("process", "未处理的 Promise 拒绝", undefined, reason);
  } catch {
    // eslint-disable-next-line no-console
    console.error(reason);
  }
});

/**
 * 统一的退出清理。
 * 必须确保 adb 服务被关闭，否则退出后残留的 adb.exe 会继续占用 USB，
 * 用户下次打开其它工具时会遇到「设备被占用」的诡异问题。
 */
async function shutdown(): Promise<void> {
  if (isQuitting) {
    return;
  }
  isQuitting = true;

  try {
    getLogger().info("app", "开始退出清理");
  } catch {
    // 日志未初始化时忽略
  }

  // 释放设备服务（内部会 kill-server）
  if (deviceService) {
    try {
      await deviceService.dispose();
    } catch {
      // 清理失败不阻止退出
    }
    deviceService = null;
  }

  // 关闭数据库，确保 WAL 正确合并
  closeDatabase();

  try {
    getLogger().info("app", "退出清理完成");
  } catch {
    // 忽略
  }
}

// 拦截退出：先做清理再真正退出，避免异步清理被进程直接杀掉
app.on("before-quit", (event) => {
  if (isQuitting) {
    return;
  }
  event.preventDefault();
  void shutdown().finally(() => {
    app.exit(EXIT_CODE.NORMAL);
  });
});

// 所有窗口关闭时退出（Windows 上这是用户预期行为，与 macOS 不同）
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

// macOS 上点击 Dock 图标重新开窗
app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    mainWindow = createMainWindow();
  }
});

// 启动：失败时弹窗告知后退出，绝不让程序静默消失
void bootstrap().catch((error: unknown) => {
  try {
    getLogger().error("app", "启动失败", undefined, error);
  } catch {
    // eslint-disable-next-line no-console
    console.error(error);
  }

  void dialog.showMessageBox({
    type: "error",
    title: "启动失败",
    message: "程序启动时遇到错误，无法继续运行。",
    detail: isDev ? String((error as Error)?.stack ?? error) : "请重新下载完整安装包后再试。",
    buttons: ["退出"],
  }).finally(() => {
    app.exit(EXIT_CODE.FATAL_STARTUP);
  });
});

/** 导出供测试引用 */
export { createMainWindow };
