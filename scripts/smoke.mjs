/**
 * 界面冒烟测试脚本。
 *
 * 用途：不依赖人工点击，自动启动真实主进程、等待界面渲染完成、
 * 截取窗口内容并保存为 PNG，用于验证：
 * 1. 生产构建产物（file:// 加载）能否正常渲染；
 * 2. 首屏是否出现白屏或错误页；
 * 3. 界面布局是否错乱。
 *
 * 实现方式：直接 require 已构建的主进程产物，复用其全部初始化逻辑，
 * 然后从 Electron 的窗口列表中取到窗口并调用 capturePage。
 * 这样不需要在主进程里埋测试专用的钩子代码。
 *
 * 用法：node scripts/smoke.mjs [输出图片路径]
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputPath = process.argv[2]
  ? resolve(process.argv[2])
  : join(projectRoot, "dist", "smoke.png");

/** 主进程产物必须已存在，否则提示先构建 */
const mainBundle = join(projectRoot, "dist", "main", "index.js");
if (!existsSync(mainBundle)) {
  console.error("[FAIL] 未找到主进程产物，请先执行 npm run build");
  process.exit(1);
}

mkdirSync(dirname(outputPath), { recursive: true });

/**
 * 冒烟测试入口脚本。
 *
 * 内联成字符串再交给 Electron 执行，避免额外产生一个需要维护的文件；
 * 内容只做三件事：加载真实主进程、等界面就绪、截图退出。
 */
const harnessSource = `
const { app, BrowserWindow } = require("electron");

// 加载真实主进程，触发完整的初始化流程
require(${JSON.stringify(mainBundle)});

const OUTPUT = ${JSON.stringify(outputPath)};

app.whenReady().then(() => {
  // 等待界面渲染与首次 IPC 往返完成；1.5s 足以覆盖本项目首屏
  setTimeout(async () => {
    const windows = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());

    if (windows.length === 0) {
      console.log("SMOKE_FAIL 没有可用窗口");
      app.exit(1);
      return;
    }

    const win = windows[0];

    try {
      // capturePage 直接读取渲染进程画面，不受窗口是否被遮挡影响
      const image = await win.webContents.capturePage();
      const size = image.getSize();

      if (size.width === 0 || size.height === 0) {
        console.log("SMOKE_FAIL 截图为空，界面可能白屏");
        app.exit(1);
        return;
      }

      require("node:fs").writeFileSync(OUTPUT, image.toPNG());
      console.log("SMOKE_OK " + size.width + "x" + size.height + " -> " + OUTPUT);
      app.exit(0);
    } catch (error) {
      console.log("SMOKE_FAIL 截图失败: " + (error && error.message));
      app.exit(1);
    }
  }, 1500);
});
`;

const electronPath = resolve(projectRoot, "node_modules/electron/dist/electron.exe");
if (!existsSync(electronPath)) {
  console.error("[FAIL] 未找到 Electron 可执行文件");
  process.exit(1);
}

/**
 * 用 electron 执行内联脚本。
 * 通过 ELECTRON_RUN_AS_NODE 会让 electron 退化为 node，所以不能用它；
 * 这里采用「写入临时 harness 再执行」的方式。
 */
import { writeFileSync, rmSync } from "node:fs";
const harnessPath = join(projectRoot, "dist", ".smoke-harness.cjs");
writeFileSync(harnessPath, harnessSource, "utf8");

const child = spawn(electronPath, [harnessPath], {
  cwd: projectRoot,
  stdio: "inherit",
  env: {
    ...process.env,
    // 强制加载打包后的静态文件，验证生产路径
    WANYA_LOAD_FILE: "1",
    // 冒烟测试不需要开发服务器
    WANYA_DEV_URL: "",
  },
});

child.on("exit", (code) => {
  // 无论成败都清理临时文件，保持仓库干净
  try {
    rmSync(harnessPath, { force: true });
  } catch {
    /* 忽略 */
  }
  process.exit(code ?? 1);
});
