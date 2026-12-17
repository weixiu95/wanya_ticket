/**
 * 更新状态钩子。
 *
 * 职责：
 * 1. 拉取一次当前更新状态（决定是否要弹强制更新窗）；
 * 2. 订阅主进程推送的状态变化，实时刷新下载进度；
 * 3. 暴露「立即更新」「退出程序」「去官网下载」三个动作。
 *
 * 为什么单独一个钩子而不是塞进 App 的 state：
 * 强制更新的弹窗要覆盖在所有页面之上（包括首页与专区页），
 * 独立钩子便于在根组件里无条件挂载，与当前页面无关。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { UpdatePhase, UpdateState } from "../../shared/update";

/** 钩子返回值 */
export interface UseUpdateResult {
  /** 当前更新状态；未取到为 null */
  state: UpdateState | null;
  /** 是否应展示强制更新弹窗 */
  blocking: boolean;
  /** 当前阶段 */
  phase: UpdatePhase;
  /** 开始下载并安装 */
  startDownload: () => Promise<void>;
  /** 退出程序 */
  quit: () => Promise<void>;
  /** 打开手动下载页 */
  openFallback: () => Promise<void>;
}

/**
 * 需要拦截用户操作、不允许继续使用程序的阶段。
 *
 * 产品要求「有新版本必须更新才能用」，因此这些阶段都会弹出不可关闭的弹窗：
 * - available    发现新版，等用户点更新
 * - downloading  下载中，不能关
 * - verifying    校验中
 * - installing   安装中
 * - ready        准备重启
 * - failed       失败时也要拦住，但提供退出或手动下载两条出路
 *
 * checking / up-to-date / disabled 不拦截：检查过程中程序照常可用，
 * 否则每次启动都要先等一次网络请求才能操作，体验很差。
 */
const BLOCKING_PHASES = new Set<UpdatePhase>([
  "available",
  "downloading",
  "verifying",
  "installing",
  "ready",
  "failed",
]);

/** 判断某个阶段是否需要拦住用户 */
function isBlocking(phase: UpdatePhase | null): boolean {
  return phase !== null && BLOCKING_PHASES.has(phase);
}

/** 更新状态钩子 */
export function useUpdate(): UseUpdateResult {
  const [state, setState] = useState<UpdateState | null>(null);

  // 组件是否已卸载，防止异步回调在卸载后 setState
  const mountedRef = useRef(true);

  /* ---------------------------- 拉取初始状态 ---------------------------- */

  useEffect(() => {
    mountedRef.current = true;

    void window.wanya.update
      .status()
      .then((initial) => {
        if (mountedRef.current) {
          setState(initial);
        }
      })
      .catch((error: unknown) => {
        /**
         * 状态读取失败不能让界面报错。
         *
         * 更新是附加能力，读不到就当「无更新」处理，
         * 绝不能因为更新模块的问题让主功能不可用。
         */
        // eslint-disable-next-line no-console
        console.error("[renderer] 读取更新状态失败", error);
        if (mountedRef.current) {
          setState({ phase: "disabled", currentVersion: "unknown" });
        }
      });

    return () => {
      mountedRef.current = false;
    };
  }, []);

  /* ----------------------------- 订阅状态变化 ---------------------------- */

  useEffect(() => {
    const unsubscribe = window.wanya.update.onState((next) => {
      if (mountedRef.current) {
        setState(next);
      }
    });
    return unsubscribe;
  }, []);

  /* -------------------------------- 动作 -------------------------------- */

  const startDownload = useCallback(async (): Promise<void> => {
    try {
      await window.wanya.update.download();
    } catch (error) {
      /**
       * 下载启动失败要反映到界面上。
       *
       * 注意这里只更新 error 字段，不改 phase：
       * phase 由主进程权威管理，渲染层擅自改动会让两边状态错位，
       * 后续收到主进程推送时又跳回去，造成界面闪烁。
       */
      if (mountedRef.current) {
        setState((prev) =>
          prev
            ? {
                ...prev,
                phase: "failed",
                error: error instanceof Error ? error.message : "启动下载失败",
              }
            : prev,
        );
      }
    }
  }, []);

  const quit = useCallback(async (): Promise<void> => {
    await window.wanya.update.quit();
  }, []);

  const openFallback = useCallback(async (): Promise<void> => {
    const url = state?.fallbackUrl;
    if (!url) {
      return;
    }
    try {
      await window.wanya.shell.openExternal(url);
    } catch {
      // 打开失败时界面已展示了地址文字，用户可自行复制
    }
  }, [state?.fallbackUrl]);

  return {
    state,
    blocking: isBlocking(state?.phase ?? null),
    phase: state?.phase ?? "disabled",
    startDownload,
    quit,
    openFallback,
  };
}
