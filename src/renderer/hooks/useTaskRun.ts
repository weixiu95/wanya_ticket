/**
 * 任务运行状态钩子。
 *
 * 职责：
 * 1. 加载可用技能清单；
 * 2. 启动 / 停止任务；
 * 3. 订阅主进程推送的进度事件，实时更新界面；
 * 4. 组件卸载时取消订阅，避免监听器泄漏。
 *
 * 设计原则：界面上「用户点了开始之后能看到什么」全靠这个钩子，
 * 因此每个阶段都必须给出人话文案，不能只显示内部状态码。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { RunProgressEvent, RunStage, SkillDescriptor } from "../../shared/run";
import type { RunResult } from "../../shared/api";

/** 运行状态 */
export type TaskState = "idle" | "running" | "stopping";

/** 当前进度 */
export interface TaskProgress {
  /** 阶段 */
  stage: RunStage;
  /** 当前第几次 */
  current: number;
  /** 总次数 */
  total: number;
  /** 阶段文案 */
  message: string;
}

/** 钩子返回值 */
export interface UseTaskRunResult {
  /** 可用技能清单 */
  skills: SkillDescriptor[];
  /** 技能清单是否加载完成 */
  skillsLoaded: boolean;
  /** 当前选中的技能 id */
  selectedSkillId: string | null;
  /** 切换技能 */
  selectSkill: (skillId: string) => void;
  /** 计划次数 */
  maxSpins: number;
  /** 修改计划次数 */
  setMaxSpins: (value: number) => void;
  /** 运行状态 */
  state: TaskState;
  /** 当前进度，未开始时为 null */
  progress: TaskProgress | null;
  /** 上次运行结果 */
  lastResult: RunResult | null;
  /** 进度条下的备注，例如今天没有更多广告 */
  remarks: string[];
  /** 错误信息 */
  error: string | null;
  /** 启动任务 */
  start: (serial: string) => Promise<void>;
  /** 停止任务 */
  stop: () => Promise<void>;
  /** 清除错误与上次结果 */
  reset: () => void;
}

/** 把阶段码翻译成用户能看懂的中文 */
function stageLabel(stage: RunStage): string {
  switch (stage) {
    case "prepare":
      return "准备中";
    case "open":
      return "打开轮盘";
    case "spin":
      return "抽奖中";
    case "ad":
      return "处理广告";
    case "reward":
      return "领取奖励";
    case "done":
      return "收尾";
    default:
      return "运行中";
  }
}

/** 把未知异常转成可读文案 */
function toMessage(error: unknown): string {
  if (error instanceof Error) {
    // Electron 的 IPC 错误会带上 "Error invoking remote method..." 前缀，截掉更友好
    return error.message
      .replace(/^Error invoking remote method '[^']+':\s*/, "")
      .replace(/^Error:\s*/, "");
  }
  return String(error);
}

/** 任务运行钩子 */
export function useTaskRun(): UseTaskRunResult {
  const [skills, setSkills] = useState<SkillDescriptor[]>([]);
  const [skillsLoaded, setSkillsLoaded] = useState(false);
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [maxSpins, setMaxSpins] = useState(10);
  const [state, setState] = useState<TaskState>("idle");
  const [progress, setProgress] = useState<TaskProgress | null>(null);
  const [lastResult, setLastResult] = useState<RunResult | null>(null);
  const [remarks, setRemarks] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  // 组件是否已卸载，防止异步回调在卸载后 setState
  const mountedRef = useRef(true);

  /* ------------------------------ 加载技能清单 ------------------------------ */

  useEffect(() => {
    mountedRef.current = true;

    void window.wanya.run
      .listSkills()
      .then((list) => {
        if (!mountedRef.current) {
          return;
        }
        setSkills(list);
        // 默认选中第一个技能，省掉用户一次点击
        setSelectedSkillId(list[0]?.id ?? null);
        setSkillsLoaded(true);
      })
      .catch((err: unknown) => {
        if (mountedRef.current) {
          setError(`加载技能清单失败：${toMessage(err)}`);
          setSkillsLoaded(true);
        }
      });

    return () => {
      mountedRef.current = false;
    };
  }, []);

  /* ------------------------------ 订阅进度事件 ------------------------------ */

  useEffect(() => {
    const unsubscribe = window.wanya.run.onProgress((event: RunProgressEvent) => {
      if (!mountedRef.current) {
        return;
      }

      switch (event.type) {
        case "started":
          setState("running");
          setProgress(null);
          setLastResult(null);
          setRemarks([]);
          setError(null);
          break;

        case "progress":
          setProgress({
            stage: event.stage,
            current: event.current,
            total: event.total,
            message: event.message,
          });
          // 阶段结束后进度文案会被下一步盖住，备注要留在进度条下面
          if (event.message.includes("没有更多广告")) {
            setRemarks((prev) => (prev.includes(event.message) ? prev : [...prev, event.message]));
          }
          break;

        case "stopping":
          setState("stopping");
          break;

        case "finished":
          setState("idle");
          setProgress(null);
          setLastResult({
            completed: event.completed,
            heartsGained: event.heartsGained,
            aborted: event.aborted,
            errorMessage: event.errorMessage,
            notice: event.notice,
          });
          if (event.errorMessage) {
            setError(event.errorMessage);
          }
          break;

        default:
          break;
      }
    });

    return unsubscribe;
  }, []);

  /* -------------------------------- 操作 --------------------------------- */

  const selectSkill = useCallback((skillId: string) => {
    setSelectedSkillId(skillId);
    setLastResult(null);
    setRemarks([]);
    setError(null);
  }, []);

  const start = useCallback(
    async (serial: string): Promise<void> => {
      if (!selectedSkillId) {
        setError("请先选择一个技能");
        return;
      }

      setError(null);
      setLastResult(null);
      // 乐观置为 running，让按钮立刻变成「停止」，避免用户重复点击
      setState("running");

      try {
        const result = await window.wanya.run.start(serial, selectedSkillId, maxSpins);
        if (!mountedRef.current) {
          return;
        }
        if (result === null) {
          // 主进程拒绝启动（已有任务在跑），回落为 idle
          setState("idle");
          setError("已有任务在运行，请先停止");
        }
      } catch (err) {
        if (mountedRef.current) {
          setState("idle");
          setError(toMessage(err));
        }
      }
    },
    [selectedSkillId, maxSpins],
  );

  const stop = useCallback(async (): Promise<void> => {
    setState("stopping");
    try {
      await window.wanya.run.stop();
    } catch (err) {
      if (mountedRef.current) {
        setError(toMessage(err));
        setState("running");
      }
    }
  }, []);

  const reset = useCallback(() => {
    setError(null);
    setLastResult(null);
    setProgress(null);
    setRemarks([]);
  }, []);

  return {
    skills,
    skillsLoaded,
    selectedSkillId,
    selectSkill,
    maxSpins,
    setMaxSpins,
    state,
    progress,
    remarks,
    lastResult,
    error,
    start,
    stop,
    reset,
  };
}

/** 导出阶段文案函数，供组件复用 */
export { stageLabel };
