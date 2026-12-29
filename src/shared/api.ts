/**
 * 渲染层可用的 IPC API 契约。
 *
 * preload 脚本会按这个接口把能力挂到 window.wanya 上；
 * 界面层只依赖这个类型，不直接接触 ipcRenderer，
 * 这样既保证类型安全，也避免把整个 ipcRenderer 暴露给页面造成安全隐患。
 */

import type {
  AppRuntimeInfo,
  DeviceSpec,
  DiagnosticReport,
  VendorGuide,
  VendorKey,
} from "./types";
import type { RunProgressEvent, RunState, SkillDescriptor } from "./run";
import type { UpdateState } from "./update";

/** 截图结果：不落盘，直接以 dataURL 交给界面预览 */
export interface ScreenshotResult {
  /** data:image/png;base64,... 形式的图片内容 */
  dataUrl: string;
  /** 图片宽度（像素） */
  width: number;
  /** 图片高度（像素） */
  height: number;
  /** 抓取耗时（毫秒），用于界面提示慢设备 */
  tookMs: number;
}

/** UI 树中的一个可交互节点（已裁剪，仅保留定位所需信息） */
export interface UiNode {
  /** 节点在本次 dump 中的序号，供大模型按序号决策时回查 */
  index: number;
  /** 文本内容，可能为空 */
  text: string;
  /** 无障碍描述，图标按钮通常靠它识别 */
  desc: string;
  /** 资源 ID，最稳定的定位依据，形如 com.foo:id/btn */
  resourceId: string;
  /** 类名，例如 android.widget.Button */
  className: string;
  /** 是否可点击 */
  clickable: boolean;
  /** 是否处于选中状态 */
  selected: boolean;
  /** 是否可用 */
  enabled: boolean;
  /** 左上角 X 坐标 */
  x: number;
  /** 左上角 Y 坐标 */
  y: number;
  /** 宽度 */
  width: number;
  /** 高度 */
  height: number;
  /** 深度层级，用于判断父子关系与优先级 */
  depth: number;
}

/** UI 树抓取结果 */
export interface UiDumpResult {
  /** 精简后的可交互节点列表 */
  nodes: UiNode[];
  /** 原始节点总数，用于评估裁剪效果 */
  rawNodeCount: number;
  /** 前台包名 */
  packageName: string;
  /** dump 耗时（毫秒） */
  tookMs: number;
  /** 是否为 WebView 型界面（树中几乎只有 WebView 节点，需视觉兜底） */
  isWebViewHeavy: boolean;
}

/** 预加载脚本暴露给页面的完整能力集合 */
export interface WanyaApi {
  /** 环境信息 */
  getAppInfo(): Promise<AppRuntimeInfo>;

  /** 设备相关 */
  device: {
    /**
     * 刷新并返回诊断报告。
     * @param force 是否跳过冲突检测缓存。用户手动点「重新检测」时应传 true。
     */
    diagnose(force?: boolean): Promise<DiagnosticReport>;
    /** 重启内置 adb 服务 */
    restartAdb(): Promise<DiagnosticReport>;
    /** 结束其它 adb 进程并重试 */
    killConflictingAdb(): Promise<DiagnosticReport>;
    /** 打开 Windows 设备管理器 */
    openDeviceManager(): Promise<void>;
    /** 读取指定厂商的图文引导 */
    getVendorGuide(vendor: VendorKey): Promise<VendorGuide>;
    /** 读取设备规格 */
    getSpec(serial: string): Promise<DeviceSpec | null>;
    /** 读取前台包名 */
    getForegroundPackage(serial: string): Promise<string | null>;
    /** 抓取截图 */
    screenshot(serial: string): Promise<ScreenshotResult>;
    /** 抓取 UI 树 */
    dumpUi(serial: string): Promise<UiDumpResult>;
    /** 订阅设备变化事件，返回取消订阅函数 */
    onChanged(listener: (report: DiagnosticReport) => void): () => void;
  };

  /** 任务运行相关 */
  run: {
    /** 读取可用技能清单 */
    listSkills(): Promise<SkillDescriptor[]>;
    /**
     * 启动任务。
     * @param serial 目标设备序列号
     * @param skillId 技能 id
     * @param maxSpins 运行次数（一般 1~10；「小游戏」节点上限 14），不传用默认值
     * @param game 「小游戏」节点选玩哪个：match-cards=寻找相同卡片（默认）、sit-down=大家快坐好
     */
    start(
      serial: string,
      skillId: string,
      maxSpins?: number,
      game?: "match-cards" | "sit-down",
    ): Promise<RunResult | null>;
    /** 请求停止当前任务 */
    stop(): Promise<{ ok: boolean }>;
    /** 查询当前运行状态 */
    status(): Promise<{ state: RunState }>;
    /** 订阅运行进度，返回取消订阅函数 */
    onProgress(listener: (event: RunProgressEvent) => void): () => void;
  };

  /** 系统相关 */
  shell: {
    /** 打开日志目录 */
    openLogDir(): Promise<void>;
    /** 打开用户数据目录 */
    openUserData(): Promise<void>;
    /** 用默认浏览器打开链接 */
    openExternal(url: string): Promise<void>;
  };

  /** 更新相关 */
  update: {
    /** 查询当前更新状态 */
    status(): Promise<UpdateState>;
    /** 主动重新检查版本；返回是否发现新版本 */
    check(): Promise<{ hasUpdate: boolean }>;
    /** 开始下载并安装更新（成功后主进程会自动重启） */
    download(): Promise<{ ok: boolean }>;
    /** 退出程序（强制更新弹窗的「退出」按钮） */
    quit(): Promise<void>;
    /** 订阅更新状态变化，返回取消订阅函数 */
    onState(listener: (state: UpdateState) => void): () => void;
  };

  /** 大模型相关 */
  ai: {
    /**
     * 测试大模型接口连通性。
     *
     * 请求在主进程发出，原因见 main/ai/connection-test.ts 的注释：
     * 渲染层受 CORS 限制，且密钥不应进入页面上下文。
     */
    testConnection(params: {
      baseUrl: string;
      model: string;
      apiKey: string;
    }): Promise<{ ok: boolean; message: string }>;

    /**
     * 读取已保存的配置（密钥脱敏）。
     *
     * 返回 configured=false 表示用户还没配置过，
     * 此时自动化流程会退化为「只用内置规则」。
     */
    getConfig(): Promise<{
      configured: boolean;
      provider: string;
      baseUrl: string;
      model: string;
    }>;

    /**
     * 保存配置。
     *
     * 密钥在主进程用 DPAPI 加密后落盘，不经过渲染层的持久化存储。
     * apiKey 传空字符串表示「沿用已保存的密钥」，
     * 这样用户只改模型名时不必重新粘贴密钥。
     */
    saveConfig(params: {
      provider: string;
      baseUrl: string;
      model: string;
      apiKey: string;
    }): Promise<{ ok: boolean; reason?: string }>;

    /** 清除已保存的配置 */
    clearConfig(): Promise<{ ok: boolean }>;
  };
}

/** 任务运行结果 */
export interface RunResult {
  /** 完成次数 */
  completed: number;
  /** 累计获得心数（仅爱心类；游戏券/黄星见 rewardSummary） */
  heartsGained: number;
  /** 按奖励类型分组的获得量，如 [{unit:"张游戏券",amount:2}] */
  rewardSummary?: Array<{ unit: string; amount: number }>;
  /** 是否被中止 */
  aborted: boolean;
  /** 失败原因（若有） */
  errorMessage?: string;
  /** 提前完成的说明，例如广告已经看完 */
  notice?: string;
}
