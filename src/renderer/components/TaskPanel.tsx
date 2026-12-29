/**
 * 任务运行面板。
 *
 * 这是用户的核心操作区：选择技能 → 设次数 → 点开始 → 看进度。
 *
 * 信息层级设计（对小白友好）：
 * 1. 未连接手机时整块禁用并说明原因，不让用户点了没反应；
 * 2. 运行中用时间线展示「走到哪个节点 + 本轮第几次」，而不是只转圈；
 * 3. 结束后面板直接给出结果（完成几次、得多少心），不用去翻日志。
 */

import { useEffect } from "react";
import type { UseTaskRunResult } from "../hooks/useTaskRun";
import { TaskTimeline } from "./TaskTimeline";

interface TaskPanelProps {
  /** 任务运行状态与操作 */
  task: UseTaskRunResult;
  /** 目标设备序列号，未连接时为 null */
  serial: string | null;
  /** 设备是否就绪（已授权） */
  deviceReady: boolean;
  /** 当前前台包名，用于提示用户先打开 App */
  foregroundPackage: string | null;
  /** 目标 App 包名 */
  targetPackage: string;
}

/**
 * 专区页从上往下的固定流程。
 *
 * 节点 ID 与主进程技能清单保持一致，缺项仍用文案显示并由运行前校验报错。
 * 包名那一行不放进来，节点上只留名称和这一步在做什么。
 */
const FLOW_STEPS: Array<{
  id: string;
  name: string;
  description: string;
  estimatedTime: string;
}> = [
  {
    id: "idolchamp.roulette",
    name: "轮盘抽奖",
    description: "看广告转轮盘，最多 10 次，随机获得粉色爱心",
    estimatedTime: "约 18 分钟",
  },
  {
    id: "idolchamp.star-ad",
    name: "星星广告",
    description: "首页右上角商店的「免费」里看视频，每看一个给一颗黄色星星",
    estimatedTime: "约 22 分钟",
  },
  {
    id: "idolchamp.donation",
    name: "明星捐赠",
    description: "首页滑到底，进第一个专区，按黄星数量填 5 的倍数并确认",
    estimatedTime: "约 2 分钟",
  },
  {
    id: "idolchamp.game-ticket",
    name: "获取游戏券",
    description: "首页「小游戲」里点「观看广告获取游戏券」，每看一条充 1 张",
    estimatedTime: "约 16 分钟",
  },
  {
    id: "idolchamp.mini-games",
    name: "小游戏",
    description: "用游戏券玩小游戏，下拉选择「寻找相同卡片」或「大家快坐好」",
    estimatedTime: "约 10 分钟",
  },
];

/**
 * 真机实测单轮耗时（秒），2026-12-24 从 dev-console17/18/19 日志统计：
 * 广告链修复后每条广告完整播完 + 关窗 + 冷却，轮盘 65~114s、
 * 星星 108s 到账间隔 + 切页 ≈130s、游戏券 ≈95s。
 * 估算徽标随「运行次数」滑块缩放，不再写死。
 */
const PER_ROUND_SEC: Record<string, number> = {
  "idolchamp.roulette": 105,
  "idolchamp.star-ad": 130,
  "idolchamp.game-ticket": 95,
  /** 小游戏一轮（最多 7 关）实测约 2.5 分钟 */
  "idolchamp.mini-games": 150,
};

/** 与次数无关的固定耗时（秒）：捐赠单次 */
const FIXED_SEC: Record<string, number> = {
  "idolchamp.donation": 100,
};

/** 按运行次数生成估算文案 */
function formatEstimate(skillId: string, spins: number): string | null {
  const fixed = FIXED_SEC[skillId];
  if (fixed !== undefined) {
    return fixed < 60 ? `约 ${fixed} 秒` : `约 ${Math.round(fixed / 60)} 分钟`;
  }
  const per = PER_ROUND_SEC[skillId];
  if (per === undefined) {
    return null;
  }
  const totalSec = per * Math.max(1, spins);
  if (totalSec < 60) {
    return `约 ${Math.round(totalSec / 10) * 10} 秒`;
  }
  return `约 ${Math.round(totalSec / 60)} 分钟`;
}

/** 把接口技能并进固定顺序；接口里没有的步骤仍显示在时间线上 */
function buildFlow(skills: UseTaskRunResult["skills"]): UseTaskRunResult["skills"] {
  const byId = new Map(skills.map((skill) => [skill.id, skill]));
  return FLOW_STEPS.map((step) => {
    const remote = byId.get(step.id);
    if (!remote) {
      return {
        id: step.id,
        name: step.name,
        description: step.description,
        estimatedTime: step.estimatedTime,
        appName: "IdolChamp",
        packageName: "com.nwz.ichampclient",
      };
    }
    return {
      ...remote,
      name: step.name,
      description: step.description,
      estimatedTime: step.estimatedTime,
    };
  });
}

/** 纵向流程：进度条 + 从上往下的编号节点 */
function FlowTrack({
  skills,
  selectedId,
  runningId,
  stepReasons,
  remarks,
  busy,
  running,
  maxSpins,
  onSelect,
}: {
  skills: UseTaskRunResult["skills"];
  selectedId: string | null;
  /** 队列当前实际执行到哪个节点；运行中高亮跟它走 */
  runningId: string | null;
  /** 各节点结束原因（标在标题右侧） */
  stepReasons: Record<string, string>;
  /** 各节点的备注（skillId → 备注列表），如「今天没有更多广告」，标在对应任务标题右侧 */
  remarks: Record<string, string[]>;
  busy: boolean;
  running: boolean;
  /** 运行次数滑块值，用于按单轮实测耗时动态缩放估算 */
  maxSpins: number;
  onSelect: (skillId: string) => void;
}): React.JSX.Element {
  const steps = buildFlow(skills);
  /**
   * 高亮位置：运行中/停止中用队列实际推进到的节点，
   * 空闲时回到用户选中的节点。
   * 真机实测（2026-12-22）：轮盘结束流转后下方已是星星流程，
   * 上方仍高亮用户点击的轮盘——必须用 runningId 修正。
   */
  const focusId = running && runningId ? runningId : selectedId;
  const activeIndex = Math.max(
    0,
    steps.findIndex((step) => step.id === focusId),
  );
  const percent = Math.round(((activeIndex + 1) / steps.length) * 100);

  return (
    <div className="flow">
      <div
        className="flow-progress"
        role="progressbar"
        aria-valuemin={1}
        aria-valuemax={steps.length}
        aria-valuenow={activeIndex + 1}
        aria-label={`当前第 ${activeIndex + 1} 步，共 ${steps.length} 步`}
      >
        <div className="flow-progress-fill" style={{ width: `${percent}%` }} />
      </div>
      <ol className="flow-list">
        {steps.map((step, index) => {
          const active = index === activeIndex;
          const passed = index < activeIndex;
          const stateClass = active ? "flow-node--active" : passed ? "flow-node--done" : "";
          const reason = stepReasons[step.id];
          const note = remarks[step.id]?.[0] ?? null;
          return (
            <li key={step.id} className="flow-item">
              <button
                type="button"
                className={`flow-node ${stateClass} ${running && active ? "flow-node--live" : ""}`}
                onClick={() => onSelect(step.id)}
                disabled={busy}
                aria-pressed={active}
              >
                <span className="flow-rail" aria-hidden="true">
                  <span className="flow-index">{index + 1}</span>
                  {index < steps.length - 1 && <span className="flow-line" />}
                </span>
                <span className="flow-body">
                  <span className="flow-head">
                    <span className="flow-name">{step.name}</span>
                    {/*
                      标题右侧徽标优先级：备注（如今天没有更多广告）>
                      结束原因 > 预估耗时。备注属于产生它的任务，
                      队列流到下一个任务也不会跑到下一个标题那里。
                    */}
                    {note ? (
                      <span className="badge badge--warning flow-reason" title={note} data-full={note}>
                        {note.replace(/^备注：/, "").replace(/，这一阶段结束$/, "")}
                      </span>
                    ) : reason ? (
                      <span className="badge badge--warning flow-reason" title={reason} data-full={reason}>
                        {reason}
                      </span>
                    ) : (
                      <span className="badge badge--neutral">
                        {formatEstimate(step.id, maxSpins) ?? step.estimatedTime}
                      </span>
                    )}
                  </span>
                  <span className="flow-desc">{step.description}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** 运行中/停止中的统称，用于禁用输入控件 */
function isBusy(state: UseTaskRunResult["state"]): boolean {
  return state === "running" || state === "stopping";
}

/** 渲染任务运行面板 */
export function TaskPanel({
  task,
  serial,
  deviceReady,
  foregroundPackage,
  targetPackage,
}: TaskPanelProps): React.JSX.Element {
  const busy = isBusy(task.state);
  const flowSteps = buildFlow(task.skills);
  const selected = flowSteps.find((item) => item.id === task.selectedSkillId) ?? null;

  // 前台不是目标 App 时提醒用户，避免点了开始才发现程序在别的页面瞎点
  const inTargetApp = foregroundPackage === targetPackage;

  /**
   * 键盘快捷键：Ctrl+Enter 开始 / Esc 停止。
   * 提升效率，也让「卡住时怎么停」有一个明确的答案。
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.ctrlKey && event.key === "Enter" && !busy && serial) {
        event.preventDefault();
        void task.start(serial);
      }
      if (event.key === "Escape" && busy) {
        event.preventDefault();
        void task.stop();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, serial, task]);

  return (
    <div className="card">
      <div className="card-header">
        <h3 className="card-title">开始运行</h3>
        {/* 状态徽标：让用户一眼知道现在能不能点 */}
        {task.state === "running" && (
          <span className="badge badge--success">
            <span className="dot dot--pulse" aria-hidden="true" />
            运行中
          </span>
        )}
        {task.state === "stopping" && (
          <span className="badge badge--warning">
            <span className="dot" aria-hidden="true" />
            正在停止
          </span>
        )}
        {task.state === "idle" && <span className="badge badge--neutral">待命</span>}
      </div>

      <div className="card-body">
        {/* 技能列表：当前只有一个，但仍按列表渲染，后续追加无需改结构 */}
        {!task.skillsLoaded && <p className="text-sm text-muted mb-0">正在加载技能…</p>}

        {task.skillsLoaded && (
          <FlowTrack
            skills={task.skills}
            selectedId={task.selectedSkillId}
            runningId={task.runningSkillId}
            stepReasons={task.stepReasons}
            remarks={task.remarks}
            busy={busy}
            running={busy}
            maxSpins={task.maxSpins}
            onSelect={task.selectSkill}
          />
        )}
        {selected && !busy && (
          <p className="text-xs text-faint" style={{ margin: "var(--space-2) 0 0" }}>
            如需自定义做任务，就点对应的节点，就会从这一步开始，后面的步骤会接着做。
          </p>
        )}

        {/*
         * 小游戏选择（2026-12-28 用户要求）：任务 5/6 合并后，
         * 选中「小游戏」节点时出现下拉单选，默认「寻找相同卡片」。
         * 游戏券两种游戏通用，一轮消耗一张。
         */}
        {selected?.id === "idolchamp.mini-games" && (
          <div className="row row--between game-select-row">
            <label className="text-sm" htmlFor="game-choice">
              玩哪个小游戏
            </label>
            <div className="game-select-wrap">
              <select
                id="game-choice"
                className="game-select"
                value={task.game}
                onChange={(event) => task.setGame(event.target.value as "match-cards" | "sit-down")}
                disabled={busy}
              >
                <option value="match-cards">寻找相同卡片</option>
                <option value="sit-down">大家快坐好</option>
              </select>
              <span className="game-select-chevron" aria-hidden="true">
                ▾
              </span>
            </div>
          </div>
        )}

        {/* 次数选择 */}
        {selected && (
          <div className="row row--between" style={{ marginTop: "var(--space-4)" }}>
            <label className="text-sm" htmlFor="max-spins">
              运行次数
            </label>
            <div className="row" style={{ gap: "var(--space-2)" }}>
              <input
                id="max-spins"
                type="range"
                min={1}
                max={selected.id === "idolchamp.mini-games" ? 14 : 10}
                step={1}
                value={Math.min(task.maxSpins, selected.id === "idolchamp.mini-games" ? 14 : 10)}
                onChange={(event) => task.setMaxSpins(Number(event.target.value))}
                disabled={busy}
                style={{ width: 140, accentColor: "var(--color-primary)" }}
              />
              <span className="mono text-sm" style={{ minWidth: 46, textAlign: "right" }}>
                {task.maxSpins} 次
              </span>
            </div>
          </div>
        )}

        {/* 前置条件提示 */}
        {!deviceReady && (
          <p
            className="text-sm"
            style={{ color: "var(--color-warning)", marginTop: "var(--space-4)", marginBottom: 0 }}
          >
            请先连接手机并完成授权，然后才能开始。
          </p>
        )}

        {deviceReady && !inTargetApp && (
          <p
            className="text-sm"
            style={{ color: "var(--color-warning)", marginTop: "var(--space-4)", marginBottom: 0 }}
          >
            手机上当前不在 {selected?.appName ?? "目标应用"}，请先打开它并停在首页。
          </p>
        )}

        {/* 操作按钮 */}
        <div className="row" style={{ marginTop: "var(--space-4)" }}>
          {!busy ? (
            <button
              type="button"
              className="btn btn--primary btn--lg"
              onClick={() => serial && void task.start(serial)}
              disabled={!deviceReady || !selected || !serial}
              title={deviceReady ? "Ctrl+Enter 也可开始" : "请先连接手机"}
            >
              从这一步开始
            </button>
          ) : (
            <button
              type="button"
              className="btn btn--danger btn--lg"
              onClick={() => void task.stop()}
              disabled={task.state === "stopping"}
              title="Esc 也可停止"
            >
              {task.state === "stopping" ? "正在停止…" : "停止"}
            </button>
          )}

          {task.lastResult && !busy && (
            <button type="button" className="btn btn--ghost btn--sm" onClick={task.reset}>
              清除结果
            </button>
          )}
        </div>

        {/* 任务时间线：始终显示，未开始时是流程预览，运行中实时高亮当前节点 */}
        <TaskTimeline
          state={task.state}
          progress={task.progress}
          plannedTotal={task.maxSpins}
          failed={Boolean(task.lastResult?.errorMessage)}
          skillId={task.progress?.skillId ?? task.stageTimings.lastSkillId ?? task.selectedSkillId}
          stageTimings={task.stageTimings}
          failureText={task.lastResult?.errorMessage ?? null}
        />

        {/* 错误提示 */}
        {/*
          「提前完成」横幅只在任务自然结束时显示。
          用户反馈（2026-12-23）：手动停止时，队列里前一个节点
          留下的 notice（如「黄色星星不足 5 颗」）也被渲染成
          「提前完成」，与实际的停止原因完全对不上。
          被停止/出错时不显示这条，真实原因由结果横幅与节点徽标体现。
        */}
        {task.lastResult?.notice && !busy && !task.lastResult.aborted && !task.lastResult.errorMessage && (
          <div className="hint hint--info" style={{ marginTop: "var(--space-4)" }}>
            <span className="hint-icon" aria-hidden="true">
              ✓
            </span>
            <div className="hint-content">
              <p className="hint-title">提前完成</p>
              <p className="hint-detail selectable">{task.lastResult.notice}</p>
            </div>
          </div>
        )}

        {task.error && (
          <div className="hint hint--error" style={{ marginTop: "var(--space-4)" }} role="alert">
            <span className="hint-icon" aria-hidden="true">
              ×
            </span>
            <div className="hint-content">
              <p className="hint-title">运行遇到问题</p>
              <p className="hint-detail selectable">{task.error}</p>
            </div>
          </div>
        )}

        {/* 结果汇总 */}
        {task.lastResult && !busy && (
          <div
            className={`hint ${
              task.lastResult.errorMessage ? "hint--warning" : "hint--info"
            }`}
            style={{ marginTop: "var(--space-4)" }}
          >
            <span className="hint-icon" aria-hidden="true">
              {task.lastResult.errorMessage ? "!" : "✓"}
            </span>
            <div className="hint-content">
              <p className="hint-title">
                本次完成 {task.lastResult.completed} 次
                {/*
                  奖励按类型显示（用户反馈 2026-12-23）：
                  轮盘=颗心、星星广告=颗黄星、游戏券=张游戏券，
                  不再把所有 gained 一律写成「颗心」。
                  旧数据没有 rewardSummary 时回退到 heartsGained。
                */}
                {task.lastResult.rewardSummary && task.lastResult.rewardSummary.length > 0
                  ? `，获得 ${task.lastResult.rewardSummary
                      .map((r) => `${r.amount} ${r.unit}`)
                      .join("、")}`
                  : task.lastResult.heartsGained > 0 && `，获得 ${task.lastResult.heartsGained} 颗心`}
                {task.lastResult.aborted && "（已手动停止）"}
              </p>
              <p className="hint-detail">
                {task.lastResult.aborted
                  ? "这次任务被你手动停止了，已完成的次数和奖励如上；详细过程可在日志目录中查看。"
                  : task.lastResult.completed === 0
                    ? "这次没有完成任何一次任务，可前往配置专区查看日志了解原因。"
                    : "详细过程可在日志目录中查看。"}
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
