/**
 * IPC 通道名集中定义。
 *
 * 之所以用常量而不是裸字符串，是为了让主进程与渲染层引用同一份定义：
 * 一旦通道名写错，TypeScript 会直接报错，而不是运行时静默拿不到数据。
 *
 * 命名规范：`域:动作`，全部小写，域用单数名词。
 */
export const IPC = {
  /** 读取运行时环境信息（版本、路径、adb 位置） */
  APP_INFO: "app:info",

  /** 立即刷新设备列表并返回诊断报告 */
  DEVICE_DIAGNOSE: "device:diagnose",
  /** 重新拉起 adb 服务（用于 offline 状态自救） */
  DEVICE_RESTART_ADB: "device:restart-adb",
  /** 关闭其它占用 USB 的 adb 进程后重试 */
  DEVICE_KILL_CONFLICTING_ADB: "device:kill-conflicting-adb",
  /** 打开系统「设备管理器」，供用户手动检查驱动 */
  DEVICE_OPEN_MANAGER: "device:open-manager",
  /** 读取指定厂商的图文引导 */
  DEVICE_VENDOR_GUIDE: "device:vendor-guide",
  /** 拉取设备规格信息（分辨率等） */
  DEVICE_SPEC: "device:spec",
  /** 读取当前前台应用包名 */
  DEVICE_FOREGROUND: "device:foreground",

  /** 抓取一张截图，返回 base64 PNG 与尺寸 */
  DEVICE_SCREENSHOT: "device:screenshot",
  /** 抓取 UI 树并返回裁剪后的精简结构 */
  DEVICE_DUMP_UI: "device:dump-ui",

  /** 打开日志目录 */
  SHELL_OPEN_LOG_DIR: "shell:open-log-dir",
  /** 打开用户数据目录 */
  SHELL_OPEN_USER_DATA: "shell:open-user-data",
  /** 用系统默认浏览器打开外部链接 */
  SHELL_OPEN_EXTERNAL: "shell:open-external",

  /** 读取可用技能列表 */
  RUN_LIST_SKILLS: "run:list-skills",
  /** 启动任务 */
  RUN_START: "run:start",
  /** 请求停止任务 */
  RUN_STOP: "run:stop",
  /** 查询运行状态 */
  RUN_STATUS: "run:status",

  /** 查询当前更新状态 */
  UPDATE_STATUS: "update:status",
  /** 主动重新检查版本 */
  UPDATE_CHECK: "update:check",
  /** 开始下载并安装更新 */
  UPDATE_DOWNLOAD: "update:download",
  /** 退出程序（强制更新弹窗的「退出」按钮） */
  UPDATE_QUIT: "update:quit",

  /** 测试大模型接口连通性 */
  AI_TEST: "ai:test",
  /** 读取已保存的大模型配置（密钥脱敏，不回传明文） */
  AI_GET_CONFIG: "ai:get-config",
  /** 保存大模型配置（密钥在主进程加密后落盘） */
  AI_SAVE_CONFIG: "ai:save-config",
  /** 清除已保存的大模型配置 */
  AI_CLEAR_CONFIG: "ai:clear-config",
} as const;

/** 主进程主动推送给渲染层的事件通道 */
export const IPC_EVENT = {
  /** 设备列表发生变化（插拔、授权状态变更） */
  DEVICE_CHANGED: "event:device-changed",
  /** 诊断提示更新 */
  DIAGNOSTIC_CHANGED: "event:diagnostic-changed",
  /** 全局日志流，供界面「运行日志」面板展示 */
  LOG_APPENDED: "event:log-appended",
  /** 任务运行进度 */
  RUN_PROGRESS: "event:run-progress",
  /** 更新状态变化 */
  UPDATE_STATE: "event:update-state",
} as const;
