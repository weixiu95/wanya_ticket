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

    start: (serial: string, skillId: string, maxSpins?: number) =>
      ipcRenderer.invoke(IPC.RUN_START, serial, skillId, maxSpins) as ReturnType<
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
};

// 通过 contextBridge 挂到 window.wanya，渲染层只能看到这个白名单对象
contextBridge.exposeInMainWorld("wanya", api);
