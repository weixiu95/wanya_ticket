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
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { PAYLOAD_VERSION_ARG } from "../shared/update";
import {
  APP_DISPLAY_NAME,
  APP_INTERNAL_NAME,
  ADB_SERVER_PORT,
} from "../shared/constants";
import { resolveManifestUrls, resolvePayloadArgVersion } from "./core/update-origin";
import { resolveAppVersion } from "./core/app-meta";
import { TaskRunner } from "./automation/task-runner";
import { closeDatabase, initDatabase } from "./core/db";
import { getDevServerUrl, isTrustedDevOrigin } from "./core/dev-origin";
import { buildErrorPageUrl } from "./core/error-page";
import { initLogger, getLogger } from "./core/logger";
import type { Logger } from "./core/logger";
import { resolveAppPaths, type AppPaths } from "./core/paths";
import { findProcessesByExecutable, killProcess } from "./core/process-scan";
import { DeviceService } from "./device/device-service";
import { EXIT_CODE, registerIpcHandlers } from "./ipc/handlers";
import { UpdateService } from "./update/update-service";
import { AiConfigStore } from "./ai/config-store";
import {
  guardRepeatedBootFailure,
  markBootAttempt,
  markBootSuccess,
  guardPayloadSwitch,
  clearSwitchRecord,
} from "./update/boot-guard";
import { IPC_EVENT } from "../shared/ipc";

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

/** 更新服务引用，主进程生命周期内单例 */
let updater: UpdateService | null = null;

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
    /*
     * 窗口尺寸。
     *
     * 1100x760 对于「标题 + 三个大圆形图标」的布局偏挤，
     * 图标会被压得贴在一起，失去桌面那种开阔感。
     * 改为 1280x860 后，三列图标有充足间距，视觉舒展。
     */
    width: 1_280,
    height: 860,
    minWidth: 1_040,
    minHeight: 700,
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
  /**
   * 首屏加载完成后再显示，避免用户看到白屏闪烁。
   *
   * 同时在这里标记「启动成功」：能走到「窗口已渲染并显示」这一步，
   * 说明主进程初始化、IPC 注册、界面加载都通过了，
   * 可以确信这个版本是能用的。清除启动标记后，
   * 下次启动就不会被崩溃断路器误判为失败。
   */
  win.once("ready-to-show", () => {
    win.show();
    if (appPaths) {
      markBootSuccess(appPaths.userData);
    }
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
 * 重启到指定载荷，并在完成后退出当前进程。
 *
 * @param exePath 新载荷的绝对路径
 * @param version 该载荷的版本号（通过命令行参数传给新进程）
 * @param logger 日志器
 */
function relaunchToPayload(exePath: string, version: string, logger: Logger): void {
  logger.info("update", "准备重启到新载荷", { exePath, version });

  /**
   * 为什么用命令行参数 `--wanya-payload=<ver>` 而不是环境变量：
   * portable exe 是 NSIS 自解压启动器，它不继承父进程环境变量，
   * 实测会导致版本号丢失 → 新进程误判版本 → 无限重启（每 18 秒一轮）。
   * 命令行参数能被启动器原样转发，是可靠的传递方式。
   */
  const arg = `${PAYLOAD_VERSION_ARG}${version}`;

  /**
   * 主路径：直接 spawn 载荷 exe。
   *
   * ══ 真机实测（2026-12-25 v1.0.11 更新闭环）══
   * 旧方案让 PowerShell 静默守候脚本去拉起新载荷，本机日志显示
   * 载荷一次都没起来（全天无 isPayload:true），断路器烧掉 active.json
   * 后回到旧版又弹更新——「更新完成却仍是旧版」的死循环。
   * 「隐藏 PowerShell 拉起无签名新 exe」正是安全软件（腾讯电脑管家
   * QQPCRTP 等）行为拦截的典型特征，用户侧无法排查。
   *
   * 改为：先释放单实例锁（否则新载荷 requestSingleInstanceLock 失败
   * 直接退出，这也是旧方案的隐性坑——守候脚本拉起的载荷与本进程
   * 抢锁），再 detached 直接拉起载荷，本进程随后退出。
   * 若 spawn 报异步 error（被拦截/文件不可执行），退出前补跑守候脚本兜底。
   */
  let childErrored = false;
  try {
    app.releaseSingleInstanceLock();
    const child = spawn(exePath, [arg], {
      detached: true,
      stdio: "ignore",
      cwd: dirname(exePath),
    });
    // spawn 失败（ENOENT/EACCES 等）以异步 error 事件抛出，pid 为 undefined
    child.once("error", (error) => {
      childErrored = true;
      logger.error("update", "直接拉起载荷失败，退出前回退守候脚本", { exePath }, error);
    });
    child.unref();
    if (child.pid !== undefined) {
      logger.info("update", "已直接拉起新载荷", { pid: child.pid });
    }
  } catch (error) {
    childErrored = true;
    logger.error("update", "直接拉起载荷异常，回退守候脚本", { exePath }, error);
  }

  /** 兜底：守候脚本（旧方案），等父进程消失后再启动新载荷 */
  const runWatchdog = (): void => {
    const script = [
      `$parentPid = ${process.pid}`,
      "$waited = 0",
      "while ($waited -lt 300) {",
      "  $alive = Get-Process -Id $parentPid -ErrorAction SilentlyContinue",
      "  if (-not $alive) { break }",
      "  Start-Sleep -Milliseconds 200",
      "  $waited += 1",
      "}",
      // 再多等一拍，确保文件句柄与单实例锁都已释放
      "Start-Sleep -Milliseconds 400",
      `Start-Process -FilePath '${exePath.replace(/'/g, "''")}' ` +
        `-ArgumentList '${arg}' ` +
        `-WorkingDirectory '${dirname(exePath).replace(/'/g, "''")}'`,
    ].join("\n");

    try {
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      const helper = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
        { detached: true, stdio: "ignore", windowsHide: true },
      );
      helper.unref();
    } catch (error) {
      logger.error("update", "启动重启辅助进程失败", { exePath }, error);
    }
  };

  // 稍等一拍让 spawn 的异步 error 事件落地，再决定是否补跑守候脚本
  setTimeout(() => {
    if (childErrored) {
      runWatchdog();
    }
    app.exit(EXIT_CODE.NORMAL);
  }, 300);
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

  /**
   * 版本号的两个来源。
   *
   * `packageVersion`：package.json 里写的版本，反映「这个包自称是什么版本」。
   * `appVersion`：实际生效的版本，优先取更新器注入的环境变量
   *               （WANYA_PAYLOAD_VERSION），因为它才是「我是从哪个载荷来的」的权威答案。
   *
   * 为什么必须区分（修掉的无限重启缺陷）：
   * portable exe 会自解压到 %TEMP%\wanyaAuto-<ver>\ 再运行，
   * 因此新进程无法从 execPath 反推载荷版本。若清单谎报版本
   * （声称 9.9.9 而载荷实际是 1.0.1），只读 package.json 会让新进程
   * 始终认为自己还是旧版，从而反复触发更新 → 反复重启。
   */
  const packageVersion = resolveAppVersion();
  /**
   * 判断本次启动是否以「载荷」身份运行。
   *
   * ══ 这是切断无限重启的关键 ══
   *
   * 真机实测的循环（日志每 18 秒一轮）：
   *   19:39:09 version=1.0.1 → 切换到 9.9.9
   *   19:39:27 version=1.0.1 → 切换到 9.9.9
   *   ...
   *
   * 根因：壳与载荷是同一个二进制，载荷启动后也会执行「检查并切换到别的载荷」
   * 的逻辑。若清单版本与载荷实际版本不一致，它就永远认为「还有新版要切换」。
   *
   * 一旦确认自己就是载荷（带 --wanya-payload 参数），就明确禁止再切换载荷：
   * 它已经是最终形态，再切只会自我循环。版本号也以此参数为准，
   * 不再依赖可能写错的清单。
   */
  const payloadVersion = resolvePayloadArgVersion();
  const isPayload = payloadVersion !== null;
  const appVersion = payloadVersion ?? packageVersion;

  logger.info("app", "应用启动", {
    version: appVersion,
    packageVersion,
    isPayload,
    electron: process.versions.electron,
    platform: process.platform,
    arch: process.arch,
    isDev,
  });

  /* --------------------- 2.1 崩溃断路器：防止无限重启 --------------------- */
  /**
   * ══ 这个机制解决什么 ══
   *
   * 更新链路里有两个可能把用户卡死的场景：
   *   1. 新载荷本身启动即崩（漏打包资源、依赖缺失）
   *   2. 版本号判定出错导致「装上 → 重启 → 又认为要更新 → 再重启」
   *
   * 两种情况的表现都是「程序反复自己重启，用户永远打不开」。
   * 用户不会去看日志，只会认为软件坏了然后删掉它。
   *
   * 对策：在用户数据目录记一个「本次启动尝试」的标记文件。
   * - 启动时就写入，正常进入主界面后清除
   * - 下次启动若发现标记还在，说明上次没走到「正常启动完成」
   * - 连续失败达到阈值就回滚到上一版本（若有），并把标记清空
   */
  const bootGuard = guardRepeatedBootFailure(appPaths.userData, logger);
  if (bootGuard.rollbackTriggered) {
    // 断路器已触发回滚：记一条醒目日志，让用户反馈问题时能定位
    logger.error("update", "检测到连续启动失败，已自动回滚到上一版本", {
      failedVersion: bootGuard.failedVersion,
      rolledBackTo: bootGuard.rolledBackTo,
    });
    /**
     * 回滚成功后必须重启，让程序以回滚后的版本重新走一遍启动流程。
     *
     * 为什么不继续往下走：本次进程加载的仍是那个「启动失败」的旧版本代码
     * （进程已运行，无法切换），继续初始化只会再次失败。
     * 直接退出并重启，新进程读 active.json 就会拉起回滚后的版本。
     */
    if (bootGuard.rolledBackTo) {
      app.relaunch();
      app.exit(EXIT_CODE.NORMAL);
      return;
    }
  }

  // 记录本次启动尝试；正常进入主界面后会被清除
  markBootAttempt(appPaths.userData, appVersion);

  /* ---------------- 2.5 更新服务：优先切换到已安装的新载荷 ---------------- */
  /**
   * 这一段必须放在创建窗口之前，理由有二：
   *
   * 1. 若上次更新已下载安装完成、但用户当时没等重启就关了程序，
   *    本次启动就应该直接拉起新版本，而不是先跑一遍旧版本再弹更新窗。
   * 2. 切换载荷要「启动新进程 → 自己退出」，此时还没有任何窗口与设备连接，
   *    退出成本最低，不会留下半开的界面或占用的 adb 端口。
   */
  updater = new UpdateService({
    manifestUrls: resolveManifestUrls(),
    currentVersion: appVersion,
    currentExePath: process.execPath,
    userDataDir: appPaths.userData,
    logger,
    // 状态变化时广播给界面；窗口可能还没创建，broadcast 内部会做空判断
    onStateChange: (state) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send(IPC_EVENT.UPDATE_STATE, state);
        }
      }
    },
    /**
     * 启动新载荷并退出当前进程。
     *
     * 具体为什么需要辅助进程（单实例锁冲突、portable 临时目录冲突），
     * 详见 relaunchToPayload 的注释。
     */
    relaunch: (exePath, version) => {
      relaunchToPayload(exePath, version, logger);
    },
  });

  /**
   * 局部常量引用更新服务。
   *
   * 为什么不能直接用模块级的 `updater`：它是 `UpdateService | null`，
   * 而 TypeScript 在跨函数调用后会重置对模块级变量的类型收窄，
   * 导致下面每处使用都要写非空断言。用局部常量既消除断言，也让作用域更清晰。
   */
  const updateService = updater;

  /**
   * 检测并切换已安装的新载荷。
   *
   * ══ 关键：以载荷身份运行时绝不切换 ══
   *
   * 壳与载荷是同一个二进制。若载荷启动后也执行切换逻辑，
   * 而清单版本与载荷实际版本不一致，就会形成永不收敛的循环
   * （真机实测每 18 秒一轮，用户永远打不开程序）。
   *
   * 因此这里明确判断：带 --wanya-payload 参数启动 = 我已是最终形态，
   * 只需安静地跑起来，不再参与任何载荷切换。
   */
  if (isPayload) {
    logger.info("update", "以载荷身份运行，跳过载荷切换", { version: appVersion });
    // 载荷正常启动后清掉切换计数，避免影响下一次真正的更新
    clearSwitchRecord(appPaths.userData);
  } else if (bootGuard.blockPayloadSwitch) {
    /**
     * 断路器判定「同一版本反复启动失败」，必须禁止一切载荷切换。
     *
     * 这是切断无限重启的最后一道闸门：即使 active.json 里仍写着某个版本，
     * 也不再尝试拉起它，直接跑当前二进制，保证用户能打开程序。
     */
    logger.error("update", "启动断路器已禁止载荷切换，本机直接运行当前版本", {
      failedVersion: bootGuard.failedVersion,
    });
  } else {
    const pending = updateService.resolvePendingPayload();
    if (pending) {
      /**
       * 切换前先过断路器：同一目标版本反复切换无效时拒绝执行。
       *
       * 这一层不依赖任何版本推断，对「坏清单、环境变量失效、文件损坏」
       * 等任何原因造成的循环都有效——只要循环存在，就一定会被次数上限截断。
       */
      const switchGuard = guardPayloadSwitch(appPaths.userData, pending.version, logger);
      if (!switchGuard.allowed) {
        logger.error("update", "拒绝切换载荷，避免无限重启", {
          target: pending.version,
          reason: switchGuard.reason,
        });
        // 继续往下走：不切换载荷，直接用当前二进制启动，保证程序可用
      } else {
        /**
         * 已有待启用的新版本：交给辅助进程在本次退出后拉起它。
         *
         * 这里不能用 app.relaunch：
         * 1. 它无法传自定义参数（需要用 --wanya-payload 告知载荷身份）
         * 2. 单实例锁仍被本进程持有，直接启动会立即失败退出
         */
        logger.info("update", "检测到已安装的新版本，切换载荷", {
          from: appVersion,
          to: pending.version,
          exePath: pending.exePath,
        });
        relaunchToPayload(pending.exePath, pending.version, logger);
        return;
      }
    }
  }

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
  /**
   * 大模型配置存储。
   *
   * 必须在创建 TaskRunner 之前建立：任务执行器需要它来读取密钥，
   * 从而在规则失效时调用 AI 兜底。密钥用 DPAPI 加密后存在用户数据目录，
   * 不经过渲染层的 localStorage。
   */
  const aiConfig = new AiConfigStore(appPaths.userData, logger);

  // 任务执行器：技能与界面之间的唯一连接点
  const taskRunner = new TaskRunner(deviceService, aiConfig);

  registerIpcHandlers({
    paths: appPaths,
    devices: deviceService,
    runner: taskRunner,
    version: appVersion,
    isDev,
    updater: updateService,
    aiConfig,
  });

  /**
   * 版本检查放在窗口创建之后异步执行。
   *
   * 为什么不 await：检查要发一次网络请求（最坏 8 秒超时）。
   * 若在创建窗口前等待，用户会盯着空白桌面等——有网但服务器慢时体验极差。
   * 先让界面立即可用，检查结果通过 UPDATE_STATE 事件推过来再弹窗。
   */
  void updateService.check().catch((error: unknown) => {
    logger.warn("update", "版本检查异常", {
      reason: error instanceof Error ? error.message.slice(0, 120) : String(error),
    });
  });

  /**
   * 运行期轮询：每 30 分钟重查一次清单。
   * 挂机跑任务的用户不重启程序也能收到强制更新弹窗。
   * 仅在「无更新」状态下重查，不会干扰进行中的下载/安装。
   */
  updateService.startPolling();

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
 * stdout/stderr 管道断裂（EPIPE）保护。
 * 开发态由外层 shell 后台拉起时，shell 退出后写控制台会以 EPIPE
 * 形式抛成未捕获异常（2026-12-23 死循环弹框事故）。挂上 error 监听
 * 后 Node 不再抛异常，日志仍正常写盘。
 */
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

/**
 * 全局异常兜底。
 * 主进程未捕获异常会导致整个程序崩溃且用户什么都看不到，
 * 这里统一捕获、记日志，并尽量给用户一个提示。
 */
process.on("uncaughtException", (error) => {
  try {
    getLogger().error("process", "主进程未捕获异常", undefined, error);
  } catch {
    // 日志系统本身可能未初始化，回落到控制台；控制台管道也可能断（EPIPE），一并吞掉
    try {
      // eslint-disable-next-line no-console
      console.error(error);
    } catch {
      // 忽略
    }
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
    try {
      // eslint-disable-next-line no-console
      console.error(reason);
    } catch {
      // 忽略
    }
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
