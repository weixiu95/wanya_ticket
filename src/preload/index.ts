/**
 * 预加载脚本。
 *
 * 职责：在隔离上下文中把受控能力通过 contextBridge 暴露给页面。
 *
 * 安全原则：
 * 1. 绝不把 ipcRenderer 整个暴露出去——否则页面被注入后可以调用任意通道。
 * 2. 只暴露白名单里的方法，且每个方法都绑定到固定的通道名。
 * 3. 事件订阅返回取消函数，避免监听器泄漏。
 */

import { contextBridge, ipcRenderer } from "electron";
import { IPC, IPC_EVENT } from "../shared/ipc";
import type { WanyaApi } from "../shared/api";
import type { AppRuntimeInfo, DiagnosticReport, VendorKey } from "../shared/types";
import type { RunProgressEvent, RunState } from "../shared/run";
import type { UpdateState } from "../shared/update";

/**
 * 构造对外 API。
 * 每个方法都是薄封装：只负责转发调用，不做业务判断，
 * 业务逻辑一律留在主进程，保证渲染层被攻破时也无法越权。
 */
const api: WanyaApi = {
  getAppInfo: () => ipcRenderer.invoke(IPC.APP_INFO) as Promise<AppRuntimeInfo>,

  device: {
    diagnose: (force?: boolean) =>
      ipcRenderer.invoke(IPC.DEVICE_DIAGNOSE, force === true) as Promise<DiagnosticReport>,

    restartAdb: () => ipcRenderer.invoke(IPC.DEVICE_RESTART_ADB) as Promise<DiagnosticReport>,

    killConflictingAdb: () =>
      ipcRenderer.invoke(IPC.DEVICE_KILL_CONFLICTING_ADB) as Promise<DiagnosticReport>,

    openDeviceManager: () => ipcRenderer.invoke(IPC.DEVICE_OPEN_MANAGER) as Promise<void>,

    getVendorGuide: (vendor: VendorKey) =>
      ipcRenderer.invoke(IPC.DEVICE_VENDOR_GUIDE, vendor) as ReturnType<
        WanyaApi["device"]["getVendorGuide"]
      >,

    getSpec: (serial: string) =>
      ipcRenderer.invoke(IPC.DEVICE_SPEC, serial) as ReturnType<WanyaApi["device"]["getSpec"]>,

    getForegroundPackage: (serial: string) =>
      ipcRenderer.invoke(IPC.DEVICE_FOREGROUND, serial) as Promise<string | null>,

    screenshot: (serial: string) =>
      ipcRenderer.invoke(IPC.DEVICE_SCREENSHOT, serial) as ReturnType<
        WanyaApi["device"]["screenshot"]
      >,

    dumpUi: (serial: string) =>
      ipcRenderer.invoke(IPC.DEVICE_DUMP_UI, serial) as ReturnType<WanyaApi["device"]["dumpUi"]>,

    /**
     * 订阅设备变化。
     * 注意：必须用包装函数而不是直接传 listener，
     * 否则移除时拿不到同一个引用会导致监听器泄漏。
     */
    onChanged: (listener: (report: DiagnosticReport) => void) => {
      const wrapped = (_event: unknown, report: DiagnosticReport): void => {
        listener(report);
      };
      ipcRenderer.on(IPC_EVENT.DEVICE_CHANGED, wrapped);
      return () => {
        ipcRenderer.removeListener(IPC_EVENT.DEVICE_CHANGED, wrapped);
      };
    },
  },

  run: {
    listSkills: () =>
      ipcRenderer.invoke(IPC.RUN_LIST_SKILLS) as ReturnType<WanyaApi["run"]["listSkills"]>,

    start: (
      serial: string,
      skillId: string,
      maxSpins?: number,
      game?: "match-cards" | "sit-down",
    ) =>
      ipcRenderer.invoke(IPC.RUN_START, serial, skillId, maxSpins, game) as ReturnType<
        WanyaApi["run"]["start"]
      >,

    stop: () => ipcRenderer.invoke(IPC.RUN_STOP) as Promise<{ ok: boolean }>,

    status: () => ipcRenderer.invoke(IPC.RUN_STATUS) as Promise<{ state: RunState }>,

    /**
     * 订阅运行进度。
     * 与 onChanged 同理，必须用包装函数才能在取消订阅时拿到同一引用。
     */
    onProgress: (listener: (event: RunProgressEvent) => void) => {
      const wrapped = (_event: unknown, payload: RunProgressEvent): void => {
        listener(payload);
      };
      ipcRenderer.on(IPC_EVENT.RUN_PROGRESS, wrapped);
      return () => {
        ipcRenderer.removeListener(IPC_EVENT.RUN_PROGRESS, wrapped);
      };
    },
  },

  shell: {
    openLogDir: () => ipcRenderer.invoke(IPC.SHELL_OPEN_LOG_DIR) as Promise<void>,
    openUserData: () => ipcRenderer.invoke(IPC.SHELL_OPEN_USER_DATA) as Promise<void>,
    openExternal: (url: string) => ipcRenderer.invoke(IPC.SHELL_OPEN_EXTERNAL, url) as Promise<void>,
  },

  update: {
    status: () => ipcRenderer.invoke(IPC.UPDATE_STATUS) as Promise<UpdateState>,

    check: () => ipcRenderer.invoke(IPC.UPDATE_CHECK) as Promise<{ hasUpdate: boolean }>,

    download: () => ipcRenderer.invoke(IPC.UPDATE_DOWNLOAD) as Promise<{ ok: boolean }>,

    quit: () => ipcRenderer.invoke(IPC.UPDATE_QUIT) as Promise<void>,

    /**
     * 订阅更新状态。
     * 与 onProgress 同理，必须用包装函数才能在取消订阅时拿到同一引用。
     */
    onState: (listener: (state: UpdateState) => void) => {
      const wrapped = (_event: unknown, payload: UpdateState): void => {
        listener(payload);
      };
      ipcRenderer.on(IPC_EVENT.UPDATE_STATE, wrapped);
      return () => {
        ipcRenderer.removeListener(IPC_EVENT.UPDATE_STATE, wrapped);
      };
    },
  },

  ai: {
    /**
     * 测试大模型连通性。
     *
     * 只转发参数，不在渲染层做任何网络请求——密钥必须留在主进程，
     * 否则界面一旦被注入脚本就能直接读走用户的 token。
     */
    testConnection: (params: { baseUrl: string; model: string; apiKey: string }) =>
      ipcRenderer.invoke(IPC.AI_TEST, params) as Promise<{ ok: boolean; message: string }>,

    /** 读取脱敏后的配置（不含明文密钥） */
    getConfig: () =>
      ipcRenderer.invoke(IPC.AI_GET_CONFIG) as Promise<{
        configured: boolean;
        provider: string;
        baseUrl: string;
        model: string;
      }>,

    /** 保存配置（密钥由主进程加密落盘） */
    saveConfig: (params: {
      provider: string;
      baseUrl: string;
      model: string;
      apiKey: string;
    }) =>
      ipcRenderer.invoke(IPC.AI_SAVE_CONFIG, params) as Promise<{
        ok: boolean;
        reason?: string;
      }>,

    /** 清除配置 */
    clearConfig: () =>
      ipcRenderer.invoke(IPC.AI_CLEAR_CONFIG) as Promise<{ ok: boolean }>,
  },
};

// 通过 contextBridge 挂到 window.wanya，渲染层只能看到这个白名单对象
contextBridge.exposeInMainWorld("wanya", api);
