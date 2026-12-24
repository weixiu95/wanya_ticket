/**
 * 任务运行相关的共享类型。
 *
 * 主进程推送的进度事件与界面渲染都用同一定义，避免两边字段错位。
 */

/** 运行状态 */
export type RunState = "idle" | "running" | "stopping";

/** 可执行技能的描述信息，供界面渲染技能列表 */
export interface SkillDescriptor {
  /** 技能 id */
  id: string;
  /** 展示名 */
  name: string;
  /** 一句话说明 */
  description: string;
  /** 预估耗时 */
  estimatedTime: string;
  /** 所属 App 展示名 */
  appName: string;
  /** 所属 App 包名 */
  packageName: string;
}

/** 进度阶段枚举；home 用于明星捐赠最后的「回到首页」节点 */
export type RunStage = "prepare" | "open" | "spin" | "ad" | "reward" | "done" | "home";

/**
 * 运行进度事件。
 * 用可辨识联合，便于界面穷举处理。
 */
export type RunProgressEvent =
  /** 任务开始 */
  | { type: "started"; skillId: string; skillName: string }
  /** 阶段进度 */
  | {
      type: "progress";
      stage: RunStage;
      current: number;
      total: number;
      message: string;
      /** 当前正在执行的技能 id（一次运行跨多个节点时，界面据此切换时间线流程） */
      skillId?: string;
    }
  /** 正在停止（已收到停止请求，技能在收尾） */
  | { type: "stopping" }
  /**
   * 队列中某个节点结束：界面把结束原因标在该任务标题右侧。
   * 用户要求（2026-12-22）：轮盘跑到「今天没有更多广告」等原因结束时，
   * 原因必须显示在对应任务上，而不是只混在底部备注里。
   */
  | {
      type: "step-end";
      skillId: string;
      /** 结束原因（人话），如「今天没有更多广告可以看了」 */
      reason: string;
      /** 该节点完成的轮数 */
      completed: number;
    }
  /** 任务结束 */
  | {
      type: "finished";
      completed: number;
      heartsGained: number;
      /**
       * 按奖励类型分组的获得量（用户反馈 2026-12-23：
       * 轮盘给爱心、星星广告给黄星、游戏券节点给游戏券，
       * 全部混进 heartsGained 会把「2 张游戏券」显示成「2 颗心」）。
       * heartsGained 保留，仅统计爱心类奖励，兼容旧数据。
       */
      rewardSummary?: Array<{ unit: string; amount: number }>;
      aborted: boolean;
      errorMessage?: string;
      /** 广告看完等原因提前结束，不算失败 */
      notice?: string;
    };
