/**
 * 任务执行器。
 *
 * 职责：把「用户点了开始」变成一个真正在手机上跑起来的任务。
 *
 * 这层存在的意义（也是上一版失败的教训）：
 * 技能代码写完了但没有任何入口调用它，打包时被 tree-shaking 整个删掉，
 * 界面上也就看不到「开始」按钮。因此本模块是「技能」与「界面」之间的
 * 强制连接点——IPC 只能通过它来跑任务。
 *
 * 关键设计：
 * 1. 同一时间只允许一个任务（一台手机只能被一个任务占用）
 * 2. 停止请求只置标记，让技能在检查点自行收尾，保证能关闭弹窗
 * 3. 所有进度通过事件广播给界面，用户随时知道在做什么
 */

import { BrowserWindow } from "electron";
import { IPC_EVENT } from "../../shared/ipc";
import type { RunProgressEvent, RunState, SkillDescriptor } from "../../shared/run";
import { getLogger } from "../core/logger";
import type { DeviceService } from "../device/device-service";
import { HumanPacer } from "../device/human";
import type { TapPurpose } from "../safety/vote-guard";
import type { AiConfigStore } from "../ai/config-store";
import { decideWithAi, locateCloseInCrop, locateDonationTarget, resolveDecision } from "../ai/ai-decider";
import { RouletteSkill, ROULETTE_SKILL_META } from "./idolchamp-roulette";
import {
  DonationSkill,
  IDOLCHAMP_SKILL_METAS,
  MiniGameSkill,
  StarAdSkill,
  StarExchangeSkill,
  type SkillDeps,
  type SkillResult,
} from "./idolchamp-skills";

/** 启动任务的参数 */
export interface StartRunParams {
  /** 目标设备序列号 */
  serial: string;
  /** 技能 id */
  skillId: string;
  /** 运行次数（轮盘次数），不传用默认值 */
  maxSpins?: number;
}

/**
 * 全部可用技能。
 *
 * 界面上的节点顺序（从上往下）：
 *   1. 轮盘抽奖
 *   2. 星星广告
 *   3. 明星捐赠
 *   4. 获取游戏券
 *   5. 小游戏：寻找相同卡片
 *   6. 小游戏：大家快坐好
 * 后三项当前只有占位提示，不会执行手机点击。
 */
export const AVAILABLE_SKILLS: SkillDescriptor[] = IDOLCHAMP_SKILL_METAS.map((meta) => ({
  id: meta.id,
  name: meta.name,
  description: meta.description,
  estimatedTime: meta.estimatedTime,
  appName: "IdolChamp",
  packageName: meta.packageName,
}));

/**
 * 任务执行器。
 * 全局单例，由主进程创建并注入 IPC。
 */
export class TaskRunner {
  /** 当前状态 */
  private state: RunState = "idle";

  /** 是否已请求停止 */
  private stopRequested = false;

  /** 设备服务 */
  private readonly devices: DeviceService;

  /**
   * 大模型配置存储。
   *
   * 由主进程注入。这里持有它而不是每次都去 IPC 取，
   * 是因为任务运行中需要反复读取配置（每次 AI 兜底都要用），
   * 走 IPC 往返既慢又没必要。
   */
  private readonly aiConfig: AiConfigStore | null;

  constructor(devices: DeviceService, aiConfig: AiConfigStore | null = null) {
    this.devices = devices;
    this.aiConfig = aiConfig;
  }

  /** 当前是否在运行 */
  isRunning(): boolean {
    return this.state !== "idle";
  }

  /** 读取状态 */
  getState(): RunState {
    return this.state;
  }

  /**
   * 请求停止。
   *
   * 只置标记，不强行杀进程：让技能在下一个检查点自行退出，
   * 从而能执行收尾动作（关闭轮盘弹窗），否则界面会停在半开状态。
   */
  requestStop(): void {
    if (this.state !== "running") {
      return;
    }
    this.stopRequested = true;
    this.state = "stopping";
    getLogger().warn("runner", "用户请求停止任务");
    this.broadcast({ type: "stopping" });
  }

  /**
   * 启动任务。
   *
   * @returns 运行结果摘要；已有任务在跑时返回 null
   */
  async start(params: StartRunParams): Promise<{
    completed: number;
    heartsGained: number;
    aborted: boolean;
    errorMessage?: string;
    notice?: string;
  } | null> {
    const logger = getLogger();

    if (this.isRunning()) {
      logger.warn("runner", "已有任务在运行，拒绝重复启动");
      return null;
    }

    /**
     * 技能 ID 校验。
     *
     * 改成在 AVAILABLE_SKILLS 里查找，而不是只认轮盘。
     * 这样以后新增技能只需往清单里加一项，这里无需改动。
     */
    const skill = AVAILABLE_SKILLS.find((s) => s.id === params.skillId);
    if (!skill) {
      logger.error("runner", "未知技能", { skillId: params.skillId });
      return null;
    }

    this.state = "running";
    this.stopRequested = false;

    logger.info("runner", "任务开始", {
      skill: skill.name,
      serial: params.serial,
      maxSpins: params.maxSpins,
    });

    this.broadcast({
      type: "started",
      skillId: skill.id,
      skillName: skill.name,
    });

    /**
     * 拟人化节奏控制器。
     *
     * 这是用户明确要求的「点击前后加 1–6 秒随机延迟」的落地处：
     * 所有点击前后的普通等待由 HumanPacer 控制在 0.5–3 秒，
     * 并每 8~15 次动作插入一次 6–15 秒停顿。
     */
    const pacer = new HumanPacer();
    const driver = this.devices.getDriver();

    try {
      /**
       * 拟人化点击：点击前延迟 → 点击 → 点击后延迟。
       *
       * 点击前后普通等待按用户要求随机在 0.5–3 秒内。
       *
       * 为什么封装成方法：
       * 改造前项目里有 12 个点击点，其中 3 个完全没有延迟、4 个只有点击后延迟，
       * pacer.beforeAction() 从未被调用——用户要求的点击前延迟和走神停顿
       * 实际上都不存在。封装后任何新增点击都自动带上完整序列。
       *
       * 三步顺序的意义：
       * 1. beforeAction() 内部会递增动作计数，到达 8~15 次的倍数时
       *    先插入一次 6~15 秒走神停顿，再睡 0.5~3 秒。
       * 2. 点击本身带坐标抖动（由 jitterPoint 在调用方已处理）。
       * 3. afterAction() 再睡 0.5~3 秒，避免动作之间无谓拖延。
       *
       * @returns false 表示被用户中止，调用方应立即停止任务
       */
      const humanTap = async (
        x: number,
        y: number,
        purpose: TapPurpose,
      ): Promise<boolean> => {
        // 中止检查放在最前，避免用户点了停止还要再等一轮延迟
        if (this.stopRequested) {
          return false;
        }

        const startedAt = Date.now();

        // 第一步：点击前延迟（含走神停顿）
        if (!(await pacer.beforeAction())) {
          return false;
        }
        const beforeMs = Date.now() - startedAt;

        await driver.tap(params.serial, x, y, purpose);

        const afterStartedAt = Date.now();
        const ok = await pacer.afterAction();
        const afterMs = Date.now() - afterStartedAt;

        /**
         * 记录每次点击的实际延迟，用于验证「点击前后各 1–6 秒」真的生效。
         * 这是排查拟人化是否起作用的最直接证据——不带这条日志时，
         * 之前「beforeAction 从未被调用」的问题一整天都没被发现。
         */
        logger.debug("human", "拟人化点击", {
          purpose,
          actionCount: pacer.getActionCount(),
          beforeMs,
          afterMs,
          totalMs: beforeMs + afterMs,
        });

        return ok;
      };

      /**
       * 共用的拟人化等待。
       *
       * 指定了时长就精确等待，否则走拟人化随机延迟。
       * 抽成变量供所有技能复用，避免每个技能各写一份。
       */
      const humanPause = async (ms?: number): Promise<boolean> => {
        if (this.stopRequested) {
          return false;
        }
        const ok =
          ms !== undefined
            ? await sleepInterruptible(ms, () => this.stopRequested)
            : await pacer.afterAction();
        return ok;
      };

      /**
       * 共用的 AI 决策兜底。
       *
       * 每次调用都先读一次配置：用户可能在任务运行期间改了密钥，
       * 每次都重新读能保证改完立即生效（配置有内存缓存，开销极小）。
       */
      const aiDecide = this.aiConfig
        ? async (
            intent: "close-ad" | "claim-reward" | "dismiss-popup",
            nodes: import("../../shared/api").UiNode[],
          ): Promise<{ x: number; y: number } | null> => {
            if (this.stopRequested) {
              return null;
            }
            const config = this.aiConfig?.load();
            if (!config) {
              return null;
            }
            const decision = await decideWithAi(config, intent, nodes, logger);
            if (!decision) {
              return null;
            }
            /**
             * 必须用 resolveDecision 而不是 nodes[decision.index]：
             * decideWithAi 内部会筛选候选，序号是相对筛选后列表的。
             */
            const resolved = resolveDecision(nodes, decision);
            return resolved ? { x: resolved.x, y: resolved.y } : null;
          }
        : undefined;

      const aiDonation = this.aiConfig
        ? async (png: Buffer, target: import("../ai/ai-decider").DonationVisionTarget) => {
            if (this.stopRequested) {
              return null;
            }
            const config = this.aiConfig?.load();
            return config ? locateDonationTarget(config, png, target, logger) : null;
          }
        : undefined;

      const aiLook = this.aiConfig
        ? async (topPng: Buffer, bottomPng: Buffer) => {
            if (this.stopRequested) {
              return null;
            }
            const config = this.aiConfig?.load();
            if (!config) {
              return null;
            }
            return locateCloseInCrop(config, topPng, bottomPng, logger);
          }
        : undefined;

      /** 进度广播：把技能内部的阶段推进转发给界面 */
      const onProgress = (stage: string, current: number, total: number, message: string): void => {
        logger.info("runner", `进度: ${stage}`, { current, total, message });
        this.broadcast({
          type: "progress",
          stage: stage as RunProgressEvent extends { type: "progress"; stage: infer S } ? S : never,
          current,
          total,
          message,
        });
      };

      /* ------------------------- 从选中的节点开始，后面的接着做 ------------------------- */

      const skillIds = IDOLCHAMP_SKILL_METAS.map((meta) => meta.id);
      const startAt = skillIds.indexOf(params.skillId as (typeof skillIds)[number]);
      if (startAt < 0) {
        const message = `技能未加入执行流程：${params.skillId}`;
        logger.error("runner", message, { skillIds });
        this.state = "idle";
        this.broadcast({
          type: "finished",
          completed: 0,
          heartsGained: 0,
          aborted: false,
          errorMessage: message,
        });
        return { completed: 0, heartsGained: 0, aborted: false, errorMessage: message };
      }
      const queue = skillIds.slice(startAt);

      let completed = 0;
      let heartsGained = 0;
      let aborted = false;
      let errorMessage: string | undefined;
      const notices: string[] = [];

      const deps: SkillDeps = {
        driver,
        serial: params.serial,
        logger,
        dumpUiXml: () => driver.dumpUiXml(params.serial),
        screenshot: () => this.devices.screenshotBuffer(params.serial),
        humanPause,
        humanTap,
        isStopped: () => this.stopRequested,
        ...(aiDecide ? { aiDecide } : {}),
        ...(aiLook ? { aiLook } : {}),
        ...(aiDonation ? { aiDonation } : {}),
        onProgress,
      };

      for (const skillId of queue) {
        if (this.stopRequested) {
          aborted = true;
          break;
        }

        const stepName = AVAILABLE_SKILLS.find((item) => item.id === skillId)?.name ?? skillId;
        logger.info("runner", "开始节点", { skillId, stepName });
        onProgress("prepare", completed, params.maxSpins ?? 0, `开始：${stepName}`);

        const step = await this.runSkill(skillId, params.maxSpins, deps);
        completed += step.completed;
        heartsGained += step.heartsGained;
        if (step.notice) {
          notices.push(`${stepName}：${step.notice}`);
        }
        if (step.aborted) {
          aborted = true;
          break;
        }
        if (step.errorMessage?.includes("还在接入")) {
          notices.push(`${stepName}：${step.errorMessage}`);
          continue;
        }
        if (step.errorMessage) {
          errorMessage = `${stepName}：${step.errorMessage}`;
          break;
        }
      }

      const result = {
        completed,
        heartsGained,
        aborted,
        ...(errorMessage ? { errorMessage } : {}),
        ...(notices.length > 0 ? { notice: notices.join("；") } : {}),
      };

      this.state = "idle";
      this.stopRequested = false;

      this.broadcast({
        type: "finished",
        completed: result.completed,
        heartsGained: result.heartsGained,
        aborted: result.aborted,
        errorMessage: result.errorMessage,
        notice: result.notice,
      });

      logger.info("runner", "任务完成", {
        completed: result.completed,
        heartsGained: result.heartsGained,
        aborted: result.aborted,
        notice: result.notice,
      });

      return result;
    } catch (error) {
      this.state = "idle";
      this.stopRequested = false;

      const message = error instanceof Error ? error.message : String(error);
      logger.error("runner", "任务执行异常", undefined, error);

      this.broadcast({
        type: "finished",
        completed: 0,
        heartsGained: 0,
        aborted: false,
        errorMessage: message,
      });

      return { completed: 0, heartsGained: 0, aborted: false, errorMessage: message };
    } finally {
      // 无论成败都重置中断标记，避免影响下一次任务
      pacer.reset();
    }
  }

  /**
   * 跑一个节点。
   * 轮盘单独走截图定位，其余节点共用 UI 树。
   */
  private async runSkill(
    skillId: string,
    maxSpins: number | undefined,
    deps: SkillDeps,
  ): Promise<{
    completed: number;
    heartsGained: number;
    aborted: boolean;
    errorMessage?: string;
    notice?: string;
  }> {
    if (skillId === ROULETTE_SKILL_META.id) {
      const roulette = new RouletteSkill({
        driver: deps.driver,
        serial: deps.serial,
        logger: deps.logger,
        screenshot: async () => this.devices.screenshotBuffer(deps.serial),
        dumpUiXml: deps.dumpUiXml,
        humanPause: deps.humanPause,
        humanTap: deps.humanTap,
        isStopped: deps.isStopped,
        ...(deps.aiDecide ? { aiDecide: deps.aiDecide } : {}),
        ...(deps.aiLook ? { aiLook: deps.aiLook } : {}),
        onProgress: (event) => {
          deps.onProgress?.(event.stage, event.current, event.total, event.message);
        },
      });
      const outcome = await roulette.run(maxSpins);
      return {
        completed: outcome.completed,
        heartsGained: outcome.heartsGained,
        aborted: outcome.aborted,
        ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
        ...(outcome.notice ? { notice: outcome.notice } : {}),
      };
    }

    let outcome: SkillResult;
    switch (skillId) {
      case "idolchamp.minigame":
        outcome = await new MiniGameSkill(deps).run(maxSpins ?? 10);
        break;
      case "idolchamp.star-ad":
        outcome = await new StarAdSkill(deps).run(maxSpins ?? 5);
        break;
      case "idolchamp.star-exchange":
        outcome = await new StarExchangeSkill(deps).run(maxSpins ?? 10);
        break;
      case "idolchamp.donation":
        outcome = await new DonationSkill(deps).run(maxSpins ?? 5);
        break;
      case "idolchamp.game-ticket":
      case "idolchamp.match-cards":
      case "idolchamp.sit-down":
        outcome = {
          completed: 0,
          gained: 0,
          aborted: false,
          errorMessage: "这一步的手机操作还在接入，流程顺序已经排好。",
        };
        break;
      default:
        outcome = {
          completed: 0,
          gained: 0,
          aborted: false,
          errorMessage: `未知技能：${skillId}`,
        };
        break;
    }

    return {
      completed: outcome.completed,
      heartsGained: outcome.gained,
      aborted: outcome.aborted,
      ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
      ...(outcome.notice ? { notice: outcome.notice } : {}),
    };
  }

  /** 向所有窗口广播进度事件 */
  private broadcast(event: RunProgressEvent): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_EVENT.RUN_PROGRESS, event);
      }
    }
  }
}

/**
 * 可中断的精确等待。
 *
 * 为什么不用普通 setTimeout：用户点「停止」时若正卡在一次长等待里，
 * 会让人以为程序没响应。这里切成 100ms 小片，每片检查停止标记。
 */
async function sleepInterruptible(ms: number, shouldStop: () => boolean): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < ms) {
    if (shouldStop()) {
      return false;
    }
    const remain = ms - (Date.now() - startedAt);
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, remain)));
  }
  return !shouldStop();
}
