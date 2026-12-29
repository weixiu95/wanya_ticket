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
  /** 当前正在执行的节点 id（队列跨多个任务时用来切换时间线流程） */
  skillId?: string;
}

/**
 * 各节点用时统计（毫秒）。
 *
 * ══ 每轮清零（2026-12-21 用户指出）══
 * 旧实现把同一阶段跨轮累加：第 2 轮广告 146 秒，第 3 轮显示 162 秒
 * （= 上一轮 146 + 本轮 16），跑 10 轮会滚到几百秒，完全失真。
 * 现在进度事件的 current（轮次）一变，totals 整体清空重新计时，
 * 每个节点显示的永远是「本轮该节点用时」。
 *
 * 当前正在进行的阶段由 activeStage + activeStartedAt 实时计算，结束后并入 totals。
 */
export interface StageTimings {
  totals: Partial<Record<RunStage, number>>;
  activeStage: RunStage | null;
  activeStartedAt: number | null;
  /** 最后一次进入的阶段；结束后界面仍靠它保留所用时间和节点状态 */
  lastStage: RunStage | null;
  /** 最后执行的节点 id；结束后界面仍显示该节点的流程与用时 */
  lastSkillId: string | null;
  /** 当前计的是第几轮的用时；轮次变化即清零重计 */
  lastRound: number | null;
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
  /** 「小游戏」节点选玩哪个（下拉单选，默认寻找相同卡片） */
  game: "match-cards" | "sit-down";
  /** 切换小游戏选择 */
  setGame: (game: "match-cards" | "sit-down") => void;
  /** 运行状态 */
  state: TaskState;
  /** 当前进度，未开始时为 null */
  progress: TaskProgress | null;
  /** 上次运行结果 */
  lastResult: RunResult | null;
  /** 进度条下的备注，按所属任务归组（skillId → 备注列表），显示在对应任务标题右侧 */
  remarks: Record<string, string[]>;
  /** 当前实际正在执行的节点 id（队列会自动流转到下一个任务，界面高亮跟它走） */
  runningSkillId: string | null;
  /** 各节点结束原因（skillId → 原因文案），标在任务标题右侧 */
  stepReasons: Record<string, string>;
  /** 每个节点累计用了多少秒 */
  stageTimings: StageTimings;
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
    case "home":
      return "回到首页";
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
  const [game, setGame] = useState<"match-cards" | "sit-down">("match-cards");
  const [state, setState] = useState<TaskState>("idle");
  const [progress, setProgress] = useState<TaskProgress | null>(null);
  const [lastResult, setLastResult] = useState<RunResult | null>(null);
  const [remarks, setRemarks] = useState<Record<string, string[]>>({});
  const [error, setError] = useState<string | null>(null);
  /**
   * 当前实际执行的节点 id。
   * 用户点「从这一步开始」后队列会自动流转到后面的任务，
   * 界面顶部高亮必须跟这个值走，而不是停留在用户点击的 selectedSkillId
   * （真机实测 2026-12-22：轮盘误判结束后下方已是星星流程，上方仍高亮轮盘）。
   */
  const [runningSkillId, setRunningSkillId] = useState<string | null>(null);
  /** 各节点结束原因，标在任务标题右侧 */
  const [stepReasons, setStepReasons] = useState<Record<string, string>>({});
  const [stageTimings, setStageTimings] = useState<StageTimings>({
    totals: {},
    activeStage: null,
    activeStartedAt: null,
    lastStage: null,
    lastSkillId: null,
    lastRound: null,
  });

  // 组件是否已卸载，防止异步回调在卸载后 setState
  const mountedRef = useRef(true);

  /** 最后一次收到事件时正在执行的节点（finished 时用来补标结束原因） */
  const lastRunningSkillRef = useRef<string | null>(null);

  /** 用时统计的实时值；进度事件很密，放 ref 里累加，再一次性同步到 state */
  const timingsRef = useRef<StageTimings>({
    totals: {},
    activeStage: null,
    activeStartedAt: null,
    lastStage: null,
    lastSkillId: null,
    lastRound: null,
  });

  /** 把 ref 里的最新用时同步给界面 */
  const publishTimings = (): void => {
    const current = timingsRef.current;
    setStageTimings({
      totals: { ...current.totals },
      activeStage: current.activeStage,
      activeStartedAt: current.activeStartedAt,
      lastStage: current.lastStage,
      lastSkillId: current.lastSkillId,
      lastRound: current.lastRound,
    });
  };

  /** 清空用时（开始新任务、切换技能、清除结果时调用） */
  const resetTimings = (): void => {
    timingsRef.current = { totals: {}, activeStage: null, activeStartedAt: null, lastStage: null, lastSkillId: null, lastRound: null };
    publishTimings();
  };

  /** 把当前阶段的这一段用时并入累计值 */
  const finishActiveTiming = (now: number): void => {
    const current = timingsRef.current;
    if (current.activeStage && current.activeStartedAt !== null) {
      const elapsed = Math.max(0, now - current.activeStartedAt);
      current.totals[current.activeStage] = (current.totals[current.activeStage] ?? 0) + elapsed;
      current.activeStartedAt = null;
    }
  };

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
          setRemarks({});
          setError(null);
          setStepReasons({});
          setRunningSkillId(event.skillId);
          lastRunningSkillRef.current = event.skillId;
          resetTimings();
          break;

        case "progress": {
          // 队列流转到下一个任务时，顶部高亮跟着切过去
          if (event.skillId) {
            setRunningSkillId((prev) => (prev === event.skillId ? prev : event.skillId!));
            lastRunningSkillRef.current = event.skillId;
          }
          // 同一阶段内的多条进度文案不重置计时；阶段切换才结算上一段
          const timings = timingsRef.current;
          const switchedSkill = Boolean(event.skillId) && event.skillId !== timings.lastSkillId;
          if (switchedSkill) {
            // 队列切到下一个节点：时间线换成新节点的流程，用时从 0 重新统计
            timings.totals = {};
            timings.activeStage = event.stage;
            timings.activeStartedAt = Date.now();
            timings.lastStage = event.stage;
            timings.lastSkillId = event.skillId ?? null;
            timings.lastRound = event.current;
            publishTimings();
          } else {
            /**
             * ══ 新一轮判定：重新进入一个「本轮已经跑完并记过用时」的节点 ══
             *
             * 上一版用 event.current（轮次号）变化来清零，但漏了一个坑：
             * 轮盘/星星任务的前置节点（清理弹窗、打开商店）都以 current=0
             * 上报，一进循环体 current 就变成 1。这个 0→1 的跳变被误当成
             * 「新一轮开始」，把刚记好的 prepare/open 用时全清了——于是
             * 用户看到「清理首页弹窗」「打开轮盘页面」跑完后没有用时（图1）。
             *
             * 正确的信号是「重入」：同一轮内每个节点只出现一次，只有循环
             * 转回起点重新跑时才会再次进入一个 totals 里已记过用时的 stage。
             * 检测到重入才清零，本轮已完成的节点用时全程保留。
             */
            const reentered = timings.totals[event.stage] !== undefined;
            if (reentered) {
              // 上一轮末尾未结算的残段属于上一轮，直接丢弃不并入
              timings.totals = {};
              timings.lastRound = event.current;
              timings.activeStage = event.stage;
              timings.activeStartedAt = Date.now();
              timings.lastStage = event.stage;
              publishTimings();
            } else if (timings.activeStage !== event.stage) {
              finishActiveTiming(Date.now());
              timings.activeStage = event.stage;
              timings.activeStartedAt = Date.now();
              timings.lastStage = event.stage;
              publishTimings();
            }
          }
          setProgress({
            stage: event.stage,
            current: event.current,
            total: event.total,
            message: event.message,
            ...(event.skillId ? { skillId: event.skillId } : {}),
          });
          // 阶段结束后进度文案会被下一步盖住，备注要留在进度条下面。
          // 用户要求（2026-12-22）：备注必须挂在**产生它的任务**上，
          // 队列流转到下一个任务后不能再显示在下一个任务的进度里。
          if (event.message.includes("没有更多广告")) {
            const owner = event.skillId ?? lastRunningSkillRef.current ?? "";
            setRemarks((prev) => {
              const list = prev[owner] ?? [];
              return list.includes(event.message)
                ? prev
                : { ...prev, [owner]: [...list, event.message] };
            });
          }
          break;
        }

        case "stopping":
          setState("stopping");
          break;

        case "step-end":
          // 某个任务结束：原因标在该任务标题右侧
          setStepReasons((prev) => ({ ...prev, [event.skillId]: event.reason }));
          break;

        case "finished":
          // 把最后一段用时结算掉；lastStage 保留，结束后仍能显示各节点用了多少秒
          finishActiveTiming(Date.now());
          timingsRef.current.activeStage = null;
          timingsRef.current.activeStartedAt = null;
          publishTimings();
          setState("idle");
          setProgress(null);
          /**
           * 整体结束但最后一个节点没发过 step-end（被停止、或异常中断）时，
           * 用最终错误/中止状态补标到当前节点，避免标题右侧空白看不出停在哪。
           */
          setStepReasons((prev) => {
            const last = lastRunningSkillRef.current;
            if (!last || prev[last]) {
              return prev;
            }
            const tail = event.errorMessage
              ? event.errorMessage
              : event.aborted
                ? "已手动停止"
                : event.notice
                  ? event.notice
                  : "已结束";
            return { ...prev, [last]: tail };
          });
          setRunningSkillId(null);
          lastRunningSkillRef.current = null;
          setLastResult({
            completed: event.completed,
            heartsGained: event.heartsGained,
            ...(event.rewardSummary ? { rewardSummary: event.rewardSummary } : {}),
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
    /**
     * 运行次数上限联动（2026-12-28 用户要求，同日补正）：
     * 「小游戏」节点上限 14（每日游戏券约 14 张，一轮耗一张），
     * 其余节点维持 10。
     * 用户指出（图1）：选中小游戏后滑块上限虽变成 14，但值仍停在 10，
     * 等于默认只跑 10 次——进入小游戏时必须把次数直接顶到 14；
     * 从小游戏切走时再把超出的值收敛回 10。
     */
    if (skillId === "idolchamp.mini-games") {
      setMaxSpins(14);
    } else {
      setMaxSpins((prev) => (prev > 10 ? 10 : prev));
    }
    setLastResult(null);
    setRemarks({});
    setError(null);
    setProgress(null);
    setStepReasons({});
    setRunningSkillId(null);
    resetTimings();
  }, []);

  const start = useCallback(
    async (serial: string): Promise<void> => {
      if (!selectedSkillId) {
        setError("请先选择一个技能");
        return;
      }

      setError(null);
      setLastResult(null);
      setStepReasons({});
      setRunningSkillId(selectedSkillId);
      lastRunningSkillRef.current = selectedSkillId;
      resetTimings();
      // 乐观置为 running，让按钮立刻变成「停止」，避免用户重复点击
      setState("running");

      try {
        const result = await window.wanya.run.start(serial, selectedSkillId, maxSpins, game);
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
    [selectedSkillId, maxSpins, game],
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
    setRemarks({});
    setStepReasons({});
    setRunningSkillId(null);
    resetTimings();
  }, []);

  return {
    skills,
    skillsLoaded,
    selectedSkillId,
    selectSkill,
    maxSpins,
    setMaxSpins,
    game,
    setGame,
    state,
    progress,
    remarks,
    runningSkillId,
    stepReasons,
    stageTimings,
    lastResult,
    error,
    start,
    stop,
    reset,
  };
}

/** 导出阶段文案函数，供组件复用 */
export { stageLabel };
