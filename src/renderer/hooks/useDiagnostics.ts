/**
 * 设备诊断数据钩子。
 *
 * 职责：
 * 1. 首次挂载时主动拉取一次诊断报告；
 * 2. 订阅主进程推送的设备变化事件，保持界面实时；
 * 3. 暴露手动操作（重新检测、重启服务、关闭冲突进程）并统一处理错误；
 * 4. 组件卸载时取消订阅，避免监听器泄漏。
 *
 * 所有异步操作都带 loading 与 error 状态，界面据此给出明确的视觉反馈，
 * 不能让用户点了按钮却不知道有没有生效。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { DiagnosticReport } from "../../shared/types";

/** 钩子返回值 */
export interface UseDiagnosticsResult {
  /** 最新诊断报告，首次加载前为 null */
  report: DiagnosticReport | null;
  /** 是否正在执行某个操作 */
  busy: boolean;
  /** 当前进行中的操作名，用于按钮显示「正在重启…」 */
  busyAction: string | null;
  /** 最近一次操作的错误信息 */
  error: string | null;
  /** 手动刷新；force 控制是否跳过冲突检测缓存 */
  refresh: (force?: boolean) => Promise<void>;
  /** 重启 adb 服务 */
  restartAdb: () => Promise<void>;
  /** 结束冲突的 adb 进程 */
  killConflicting: () => Promise<void>;
  /** 清除错误提示 */
  clearError: () => void;
}

/** 把未知异常转成可读文案 */
function toMessage(error: unknown): string {
  if (error instanceof Error) {
    // Electron 的 IPC 错误会带上 "Error invoking remote method..." 前缀，截掉更友好
    return error.message.replace(/^Error invoking remote method '[^']+':\s*/, "").replace(/^Error:\s*/, "");
  }
  return String(error);
}

/** 设备诊断钩子 */
export function useDiagnostics(): UseDiagnosticsResult {
  const [report, setReport] = useState<DiagnosticReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 用 ref 记录组件是否已卸载，防止异步回调在卸载后 setState 报警告
  const mountedRef = useRef(true);

  /**
   * 包装一次异步操作，统一处理 loading / error / 卸载。
   * 抽成内部函数是为了让三个操作共享同一套状态管理逻辑，避免重复代码。
   */
  const runAction = useCallback(
    async (actionName: string, action: () => Promise<DiagnosticReport>): Promise<void> => {
      setBusy(true);
      setBusyAction(actionName);
      setError(null);
      try {
        const next = await action();
        if (mountedRef.current) {
          setReport(next);
        }
      } catch (err) {
        if (mountedRef.current) {
          setError(toMessage(err));
        }
      } finally {
        if (mountedRef.current) {
          setBusy(false);
          setBusyAction(null);
        }
      }
    },
    [],
  );

  /**
   * 手动刷新。
   * @param force 是否跳过冲突检测缓存。用户主动点击时传 true 以拿到实时结果。
   */
  const refresh = useCallback(
    (force = true) => runAction("检测中", () => window.wanya.device.diagnose(force)),
    [runAction],
  );

  const restartAdb = useCallback(
    () => runAction("重启服务中", () => window.wanya.device.restartAdb()),
    [runAction],
  );

  const killConflicting = useCallback(
    () => runAction("处理中", () => window.wanya.device.killConflictingAdb()),
    [runAction],
  );

  const clearError = useCallback(() => setError(null), []);

  useEffect(() => {
    mountedRef.current = true;

    // 首次拉取：不强制刷新冲突检测（首次必然真实检测一次，之后走缓存），
    // 失败也要落一个错误提示，不能让界面停在空白
    void refresh(false);

    // 订阅主进程推送的设备变化
    const unsubscribe = window.wanya.device.onChanged((next) => {
      if (mountedRef.current) {
        setReport(next);
      }
    });

    return () => {
      mountedRef.current = false;
      unsubscribe();
    };
  }, [refresh]);

  return { report, busy, busyAction, error, refresh, restartAdb, killConflicting, clearError };
}
