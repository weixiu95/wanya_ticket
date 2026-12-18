/**
 * 任务执行时间线。
 *
 * ══ 为什么需要这个组件 ══
 * 改造前运行中只有一行文字「处理广告 · 第 1 / 共 10 次」和一根进度条，
 * 用户看不出程序到底在干什么、走到哪一步、还剩几步。
 * 轮盘任务内部有 6 个阶段（清弹窗 → 开轮盘 → 点广告 → 关广告 → 领奖励 → 收尾），
 * 其中中间三步每轮重复，纯文字完全无法传达这种结构。
 *
 * 本组件用「纵向节点时间线 + 顶部总结进度 + 循环计数器」三件套表达：
 * - 纵向时间线：一眼看清整条流水线，已完成的打勾、当前的在闪、未到的灰着
 * - 顶部总结进度：第几次 / 共几次，以及整体百分比
 * - 循环计数器：中间三步每轮重复，单独标出「本轮第 1 / 共 10 次」
 *
 * 设计取舍：不用横向 stepper，因为 6 个节点横向排布在 1280px 宽窗口里
 * 文字会被挤成两行，中文标签尤其难读；纵向排布可容纳说明文案，信息密度更高。
 */

import { useEffect, useState } from "react";
import type { StageTimings, TaskProgress, TaskState } from "../hooks/useTaskRun";
import type { RunStage } from "../../shared/run";

/* -------------------------------------------------------------------------- */
/*                                  节点定义                                   */
/* -------------------------------------------------------------------------- */

/** 一个流程节点 */
interface FlowStep {
  /** 对应的运行阶段 */
  stage: RunStage;
  /** 节点标题 */
  label: string;
  /** 一句话说明，告诉用户这一步做什么 */
  hint: string;
  /**
   * 是否属于「每轮重复」的循环体。
   *
   * 循环体的三个节点（点广告 / 关广告 / 领奖励）会在每一轮重新走到，
   * 界面上需要额外标注当前是第几轮，否则用户会困惑「怎么又回到这一步了」。
   */
  loop: boolean;
}

/**
 * 各技能的流程定义。
 *
 * ══ 为什么必须按技能区分 ══
 *
 * 改造前这里只有一份写死的轮盘流程（清理弹窗 → 打开轮盘 → 点广告 → 关广告 → 领奖）。
 * 现在有 5 个技能，若继续共用这一份，选「小游戏」时时间线仍会显示
 * 「打开轮盘页面」，用户会以为程序跑错了任务。
 *
 * 因此按技能 id 分别定义流程，每个技能的节点名称与它实际做的事一致。
 *
 * 顺序必须与该技能实际推进的 stage 顺序一致：
 *   prepare → open → spin → ad → reward → done
 * 「已完成 / 当前 / 未开始」的判定完全依赖这个顺序。
 */
const SKILL_FLOWS: Record<string, FlowStep[]> = {
  /* ---- 轮盘抽奖（已真机验证，流程最完整）---- */
  "idolchamp.roulette": [
    { stage: "prepare", label: "清理首页弹窗", hint: "关掉活动弹窗，避免挡住任务入口", loop: false },
    { stage: "open", label: "打开轮盘页面", hint: "通过截图定位轮盘图标并进入", loop: false },
    { stage: "spin", label: "点击观看广告", hint: "找到「觀看廣告並玩輪盤」按钮并点击", loop: true },
    { stage: "ad", label: "等待并关闭广告", hint: "单条 75 秒预算，找不到关闭控件就重启重试", loop: true },
    { stage: "reward", label: "领取轮盘奖励", hint: "先确认广告真的结束，再读奖励数量并确认", loop: true },
    { stage: "done", label: "收尾归还界面", hint: "关闭轮盘弹窗，把手机交还给你", loop: false },
  ],

  /* ---- 小游戏 ---- */
  "idolchamp.minigame": [
    { stage: "prepare", label: "返回首页", hint: "确保停在 IdolChamp 首页", loop: false },
    { stage: "open", label: "进入小游戏", hint: "点击首页的「玩遊戲」入口", loop: false },
    { stage: "spin", label: "开始一局游戏", hint: "点击开始按钮，看广告换一次机会", loop: true },
    { stage: "ad", label: "处理游戏前广告", hint: "识别广告类型并关闭", loop: true },
    { stage: "reward", label: "尝试通关", hint: "在游戏安全区内点击推进（打地鼠 / 拍照）", loop: true },
    { stage: "done", label: "退出小游戏", hint: "把界面交还给你", loop: false },
  ],

  /* ---- 星星广告 ---- */
  "idolchamp.star-ad": [
    { stage: "prepare", label: "打开商店", hint: "点击首页右上角的商店图标", loop: false },
    { stage: "open", label: "进入免费", hint: "不在免费分页时先点「免费」", loop: false },
    { stage: "spin", label: "点击看视频得星", hint: "点 Watch a video and get Star", loop: true },
    { stage: "ad", label: "观看并关闭广告", hint: "单条 75 秒预算，找不到关闭控件就重启重试", loop: true },
    { stage: "reward", label: "确认得星", hint: "核对星星余额真的增加，关掉广告不等于得星", loop: true },
    { stage: "done", label: "收尾归还界面", hint: "退出该页面", loop: false },
  ],

  /* ---- 5 星兑换 ---- */
  "idolchamp.star-exchange": [
    { stage: "prepare", label: "定位兑换入口", hint: "在星星页面找「兌換」按钮", loop: false },
    { stage: "open", label: "点击兑换", hint: "发起 5 星换 1 心", loop: false },
    { stage: "spin", label: "处理确认弹窗", hint: "若出现二次确认则点确定", loop: true },
    { stage: "ad", label: "等待结算", hint: "等待兑换结果返回", loop: true },
    { stage: "reward", label: "核对爱心数量", hint: "确认爱心增加", loop: true },
    { stage: "done", label: "收尾", hint: "回到上一页", loop: false },
  ],

  /* ---- 获取游戏券（真机实测：首页「小游戲」→ 观看广告获取游戏券）---- */
  "idolchamp.game-ticket": [
    { stage: "prepare", label: "清理首页弹窗", hint: "关掉活动弹窗，避免挡住任务入口", loop: false },
    { stage: "open", label: "打开小游戏页面", hint: "点首页「今日任務」里的「小游戲」", loop: false },
    { stage: "spin", label: "点击观看广告获取游戏券", hint: "点顶部卡片里的看广告按钮", loop: true },
    { stage: "ad", label: "等待并关闭广告", hint: "单条 75 秒预算，找不到关闭控件就重启重试", loop: true },
    { stage: "reward", label: "确认游戏券到账", hint: "核对「今日剩余游戏券」张数真的增加", loop: true },
    { stage: "done", label: "收尾", hint: "把界面交还给你", loop: false },
  ],

  /* ---- 小游戏：寻找相同卡片 ---- */
  "idolchamp.match-cards": [
    { stage: "prepare", label: "进入小游戏", hint: "从首页打开游戏列表", loop: false },
    { stage: "open", label: "选择寻找相同卡片", hint: "点进这一个游戏", loop: false },
    { stage: "spin", label: "消耗游戏券开始", hint: "用已有的游戏机会开一局", loop: true },
    { stage: "ad", label: "翻开卡片", hint: "找出图案相同的一对", loop: true },
    { stage: "reward", label: "完成本局", hint: "配对完成后结算", loop: true },
    { stage: "done", label: "退出游戏", hint: "回到上一页", loop: false },
  ],

  /* ---- 小游戏：大家快坐好 ---- */
  "idolchamp.sit-down": [
    { stage: "prepare", label: "进入小游戏", hint: "从首页打开游戏列表", loop: false },
    { stage: "open", label: "选择大家快坐好", hint: "点进这一个游戏", loop: false },
    { stage: "spin", label: "消耗游戏券开始", hint: "用已有的游戏机会开一局", loop: true },
    { stage: "ad", label: "完成入座", hint: "按游戏提示把角色安排坐好", loop: true },
    { stage: "reward", label: "完成本局", hint: "入座完成后结算", loop: true },
    { stage: "done", label: "退出游戏", hint: "回到上一页", loop: false },
  ],

  /* ---- 明星捐赠 ---- */
  "idolchamp.donation": [
    { stage: "prepare", label: "滑到明星捐赠", hint: "在首页一直往下滑，直到底部出现明星捐赠", loop: false },
    { stage: "open", label: "打开第一个专区", hint: "点明星捐赠下面的第一张卡片", loop: false },
    { stage: "spin", label: "滑到贡献区域", hint: "继续往下，直到出现输入框和贡献按钮", loop: false },
    { stage: "ad", label: "按黄星填数", hint: "不超过当前黄星、并且是 5 的倍数", loop: false },
    { stage: "reward", label: "点击贡献", hint: "弹出不可回收提示", loop: false },
    { stage: "done", label: "确认参与", hint: "点确认，完成这一笔捐赠", loop: false },
    { stage: "home", label: "回到首页", hint: "返回首页并滑回顶部，把手机交还给你", loop: false },
  ],
};

/** 未知技能时的兜底流程（保持与 RunStage 顺序一致） */
const DEFAULT_FLOW: FlowStep[] = [
  { stage: "prepare", label: "准备", hint: "检查环境与界面状态", loop: false },
  { stage: "open", label: "进入入口", hint: "打开目标页面", loop: false },
  { stage: "spin", label: "执行操作", hint: "点击目标按钮", loop: true },
  { stage: "ad", label: "处理广告", hint: "识别并关闭广告", loop: true },
  { stage: "reward", label: "领取结果", hint: "确认奖励到账", loop: true },
  { stage: "done", label: "收尾", hint: "归还界面", loop: false },
];

/**
 * 取指定技能的流程。
 *
 * @param skillId 技能 id；未选技能时传 null
 */
function resolveFlow(skillId: string | null): FlowStep[] {
  if (!skillId) {
    return DEFAULT_FLOW;
  }
  return SKILL_FLOWS[skillId] ?? DEFAULT_FLOW;
}

/** 节点在某个时刻的状态 */
type StepState = "done" | "active" | "pending" | "failed";

/* -------------------------------------------------------------------------- */
/*                                  辅助函数                                   */
/* -------------------------------------------------------------------------- */

/**
 * 计算每个节点当前应显示的状态。
 *
 * 规则：
 * - 阶段序号小于当前阶段 → 已完成
 * - 等于当前阶段 → 进行中
 * - 大于当前阶段 → 未开始
 *
 * 有个容易踩的边界：循环体每轮回到 spin 时，reward 会从「已完成」退回「未开始」。
 * 这是正确的——本轮确实还没到领奖励那一步，用户需要看到「本轮进度」而不是
 * 「历史最远进度」。
 *
 * @param stage 当前阶段；未开始时传 null
 * @param failed 是否已失败（失败时当前节点标红）
 */
function resolveStepStates(
  flow: FlowStep[],
  stage: RunStage | null,
  failed: boolean,
  finished = false,
): StepState[] {
  if (!stage) {
    return flow.map(() => "pending");
  }

  const currentIndex = flow.findIndex((step) => step.stage === stage);
  // 未知阶段（理论上不会发生）时全部按未开始处理，不让界面报错
  if (currentIndex < 0) {
    return flow.map(() => "pending");
  }

  return flow.map((_step, index) => {
    if (index < currentIndex) {
      return "done";
    }
    if (index === currentIndex) {
      if (failed) {
        return "failed";
      }
      // 任务已经结束：最后到达的节点也按已完成展示，方便回看每个节点用时
      return finished ? "done" : "active";
    }
    return "pending";
  });
}

/** 把毫秒格式化成「用时 N 秒」 */
function formatElapsed(ms: number): string {
  return `用时 ${Math.max(1, Math.round(ms / 1000))} 秒`;
}

/* -------------------------------------------------------------------------- */
/*                                  组件                                       */
/* -------------------------------------------------------------------------- */

interface TaskTimelineProps {
  /** 运行状态 */
  state: TaskState;
  /** 当前进度；未开始为 null */
  progress: TaskProgress | null;
  /** 计划次数，用于未开始时预览总轮数 */
  plannedTotal: number;
  /** 是否已失败 */
  failed: boolean;
  /**
   * 当前选中的技能 id。
   *
   * 时间线按技能显示不同的流程节点 ——
   * 选「小游戏」时不该显示「打开轮盘页面」这类无关步骤。
   * 未选技能时传 null，退回通用流程。
   */
  skillId?: string | null;
  /** 进度条下保留的备注，例如今天没有更多广告 */
  remarks?: string[];
  /** 各节点累计用时（毫秒），由 useTaskRun 统计 */
  stageTimings?: StageTimings | null;
  /** 失败原因，失败后以红字显示在进度条下方（例如“无广告，建议更换节点再重试”） */
  failureText?: string | null;
}

/** 渲染任务时间线 */
export function TaskTimeline({
  state,
  progress,
  plannedTotal,
  failed,
  skillId = null,
  remarks = [],
  stageTimings = null,
  failureText = null,
}: TaskTimelineProps): React.JSX.Element {
  const running = state === "running" || state === "stopping";
  const total = progress?.total ?? plannedTotal;
  const current = progress?.current ?? 0;

  // 当前节点用时每秒刷新一次，让「用时 N 秒」跟着走
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!running) {
      return;
    }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  // 按技能取流程定义，并把当前阶段映射成各节点的状态
  const flow = resolveFlow(skillId);
  // 结束后 progress 会被清空，用最后到达的阶段保留节点状态与用时
  const displayStage = progress?.stage ?? (state === "idle" ? stageTimings?.lastStage ?? null : null);
  const finished = state === "idle" && !progress && displayStage !== null;
  const rawStepStates = resolveStepStates(flow, displayStage, failed, finished);
  // 结束后：只要这个阶段记录过用时，就按已完成展示并保留「用时 N 秒」，
  // 这样跑完整个队列（后面跟着占位节点）时前面每个节点的用时都还在。
  const stepStates = rawStepStates.map((raw, index) => {
    if (state !== "idle" || progress) {
      return raw;
    }
    const step = flow[index];
    if (!step) {
      return raw;
    }
    if (failed && raw === "failed") {
      return "failed";
    }
    const recorded = (stageTimings?.totals[step.stage] ?? 0) > 0;
    if (recorded || raw === "done" || raw === "active") {
      return "done";
    }
    return raw;
  });

  /**
   * 整体完成度。
   *
   * 未开始时为 0；运行中以「已完成轮数 / 总轮数」计算。
   * 为什么不用当前轮次算：current 表示「正在处理第几次」，
   * 直接用会导致进度条一开始就是 10%，而实际上一次都还没完成。
   */
  const completedRounds = Math.max(0, current - 1);
  const percent =
    total > 0 ? Math.min(100, Math.round((completedRounds / total) * 100)) : 0;

  // 只有运行到循环体阶段时才显示「本轮」标注，避免前置阶段出现无意义的轮次
  const inLoop = progress
    ? flow.find((step) => step.stage === progress.stage)?.loop ?? false
    : false;

  return (
    <div className="timeline" role="status" aria-live="polite">
      {/* ---- 顶部：总结进度 ---- */}
      <div className="timeline-head">
        <div className="timeline-head-left">
          <span className="timeline-title">
            {state === "idle" && !progress ? "任务流程" : "执行进度"}
          </span>
          {running && (
            <span className="timeline-live">
              <span className="timeline-live-dot" aria-hidden="true" />
              {state === "stopping" ? "正在停止" : "进行中"}
            </span>
          )}
          {failed && !running && <span className="timeline-failed-tag">已中断</span>}
        </div>

        {/* 轮次计数：只有有总轮数时才显示 */}
        {total > 0 && (
          <span className="timeline-rounds mono">
            {current > 0 ? `第 ${Math.min(current, total)}` : "第 0"}
            <span className="timeline-rounds-sep"> / 共 </span>
            {total} 次
          </span>
        )}
      </div>

      {/* ---- 总体进度条 ---- */}
      <div
        className="timeline-progress"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <div className="timeline-progress-fill" style={{ width: `${percent}%` }} />
        {/**
         * 轮次刻度：总轮数不多时（≤10）画分隔线，
         * 让「已完成 3 / 共 10」这种进度在视觉上有可数的格子感。
         */}
        {total > 0 &&
          total <= 10 &&
          Array.from({ length: total - 1 }, (_item, index) => (
            <span
              key={index}
              className="timeline-progress-tick"
              style={{ left: `${((index + 1) / total) * 100}%` }}
              aria-hidden="true"
            />
          ))}
      </div>

      {progress?.message.includes("已用") && (
        <p className="timeline-elapsed">{progress.message}</p>
      )}
      {remarks.map((remark) => (
        <p className="timeline-note" key={remark}>
          {remark}
        </p>
      ))}
      {/* 失败原因用红字留在进度条下方，任务停下后仍能看到为什么停、下一步怎么做 */}
      {!running && failed && failureText && (
        <p className="timeline-note timeline-note--error" role="alert">
          {failureText}
        </p>
      )}

      {/* ---- 纵向节点时间线 ---- */}
      <ol className="timeline-list">
        {flow.map((step, index) => {
          const stepState = stepStates[index] ?? "pending";
          const isActive = stepState === "active";
          const isLoopStep = step.loop;
          // 节点用时：已结算的累计值 + 当前进行中这一段的实时值
          const baseMs = stageTimings?.totals[step.stage] ?? 0;
          const liveMs =
            stageTimings?.activeStage === step.stage && stageTimings.activeStartedAt !== null
              ? Math.max(0, now - stageTimings.activeStartedAt)
              : 0;
          const elapsedMs = baseMs + liveMs;
          const showElapsed =
            elapsedMs > 0 && (stepState === "done" || stepState === "active" || stepState === "failed");

          return (
            <li
              key={step.stage}
              className={`timeline-step timeline-step--${stepState}`}
            >
              {/* 左侧：节点圆点 + 连接线 */}
              <span className="timeline-rail" aria-hidden="true">
                <span className="timeline-node">
                  {/* 已完成显示对勾，进行中显示脉冲圆点，失败显示叉 */}
                  {stepState === "done" && <span className="timeline-check">✓</span>}
                  {stepState === "failed" && <span className="timeline-cross">×</span>}
                  {isActive && <span className="timeline-pulse" />}
                </span>
                {index < flow.length - 1 && <span className="timeline-line" />}
              </span>

              {/* 右侧：文案 */}
              <span className="timeline-body">
                <span className="timeline-label">
                  {step.label}
                  {/* 循环体标注：只在运行到循环阶段时出现，说明这是每轮重复的步骤 */}
                  {isLoopStep && inLoop && isActive && (
                    <span className="timeline-loop-tag">本轮</span>
                  )}
                  {/* 每个节点都显示已用秒数：进行中实时走，结束后保留每个节点总用时 */}
                  {showElapsed && (
                    <span className="timeline-time">{formatElapsed(elapsedMs)}</span>
                  )}
                </span>
                {/* 进行中的节点显示实时文案，其余显示静态说明 */}
                <span className="timeline-hint">
                  {isActive && progress ? progress.message : step.hint}
                </span>
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
