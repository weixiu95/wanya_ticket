/**
 * 渲染层全局类型声明。
 * 声明 preload 通过 contextBridge 注入的 window.wanya，
 * 让界面代码获得完整类型提示。
 */

import type { WanyaApi } from "../shared/api";

declare global {
  interface Window {
    /** preload 暴露的白名单 API */
    wanya: WanyaApi;
  }
}

export {};
