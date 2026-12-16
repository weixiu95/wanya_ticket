/**
 * 任务运行面板。
 *
 * 这是用户的核心操作区：选择技能 → 设次数 → 点开始 → 看进度。
 *
 * 信息层级设计（对小白友好）：
 * 1. 未连接手机时整块禁用并说明原因，不让用户点了没反应；
 * 2. 运行中突出显示「正在做什么 + 第几次/共几次」，而不是只转圈；
 * 3. 结束后面板直接给出结果（完成几次、得多少心），不用去翻日志。
 */

import { useEffect } from "react";
import type { UseTaskRunResult } from "../hooks/useTaskRun";
import { stageLabel } from "../hooks/useTaskRun";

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
  const selected = task.skills.find((s) => s.id === task.selectedSkillId) ?? null;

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

        {task.skillsLoaded && task.skills.length === 0 && (
          <p className="text-sm text-muted mb-0">暂无可运行的技能。</p>
        )}

        {task.skills.map((skill) => {
          const active = skill.id === task.selectedSkillId;
          return (
            <button
              key={skill.id}
              type="button"
              className="skill-item"
              onClick={() => task.selectSkill(skill.id)}
              disabled={busy}
              aria-pressed={active}
              style={{
                // 选中态用主色边框 + 浅底，未选中用默认边框
                borderColor: active ? "var(--color-primary)" : "var(--border-default)",
                background: active ? "var(--color-info-bg)" : "var(--bg-surface)",
                cursor: busy ? "not-allowed" : "pointer",
              }}
            >
              <div className="skill-item-head">
                <span className="skill-item-name">{skill.name}</span>
                <span className="badge badge--neutral">{skill.estimatedTime}</span>
              </div>
              <p className="skill-item-desc">{skill.description}</p>
              <p className="skill-item-meta">
                {skill.appName} · {skill.packageName}
              </p>
            </button>
          );
        })}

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
                max={10}
                step={1}
                value={task.maxSpins}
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
              开始运行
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

        {/* 运行进度：这是运行中用户最需要看到的信息 */}
        {task.progress && (
          <div
            className="hint hint--info"
            style={{ marginTop: "var(--space-4)" }}
            role="status"
            aria-live="polite"
          >
            <span className="hint-icon" aria-hidden="true">
              {task.state === "stopping" ? "…" : "▶"}
            </span>
            <div className="hint-content">
              <p className="hint-title">
                {stageLabel(task.progress.stage)}
                {task.progress.total > 0 && (
                  <span className="text-muted" style={{ fontWeight: 400 }}>
                    {" "}
                    · 第 {task.progress.current} / 共 {task.progress.total} 次
                  </span>
                )}
              </p>
              <p className="hint-detail">{task.progress.message}</p>
              {/* 进度条：用 width 百分比表示，比纯文字更直观 */}
              {task.progress.total > 0 && (
                <div className="progress-track" aria-hidden="true">
                  <div
                    className="progress-bar"
                    style={{
                      width: `${Math.min(
                        100,
                        Math.round((task.progress.current / task.progress.total) * 100),
                      )}%`,
                    }}
                  />
                </div>
              )}
            </div>
          </div>
        )}

        {/* 错误提示 */}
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
                {task.lastResult.heartsGained > 0 && `，获得 ${task.lastResult.heartsGained} 颗心`}
                {task.lastResult.aborted && "（已手动停止）"}
              </p>
              <p className="hint-detail">
                {task.lastResult.completed === 0
                  ? "这次没有完成任何一次抽奖，可查看下方日志了解原因。"
                  : "详细过程可在日志目录中查看。"}
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
