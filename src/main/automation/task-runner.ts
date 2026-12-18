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
import { decideWithAi, locateCloseInCrop, resolveDecision } from "../ai/ai-decider";
import { cleanHome } from "./home-cleaner";
import { classifyAdEntryWithAi } from "./ad-entry";
import { DonationSkill } from "./idolchamp-donation";
import { GameTicketSkill } from "./idolchamp-ticket";
import { IDOLCHAMP_PACKAGE, RouletteSkill, ROULETTE_SKILL_META } from "./idolchamp-roulette";
import {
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
 * 前四项已接入真机操作；后两项当前只有占位提示，不会执行手机点击。
 */
export const AVAILABLE_SKILLS: SkillDescriptor[] = IDOLCHAMP_SKILL_METAS.map((meta) => ({
  id: meta.id,
  name: meta.name,
  description: meta.description,
  estimatedTime: meta.estimatedTime,
  appName: "IdolChamp",
  packageName: meta.packageName,
}));

/** 真正会操作手机的技能：开始前要先确保 IdolChamp 首页没有弹层遮挡 */
const CLEAN_HOME_SKILLS = new Set([
  "idolchamp.roulette",
  "idolchamp.star-ad",
  "idolchamp.donation",
  "idolchamp.game-ticket",
  "idolchamp.minigame",
  "idolchamp.star-exchange",
]);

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
     * 拟人化节奏控制器（六个节点任务共用）。
     *
     * 规则按用户最新要求：
     *   - 每个动作（点击/上滑/下滑/输入/收键盘）后随机停 0.5~1.5 秒；
     *   - 累计 8~15 个动作时，这一次停顿改为 2~7 秒长停顿，
     *     随后计数清零并重新抽取间隔。
     */
    const pacer = new HumanPacer();
    const driver = this.devices.getDriver();

    try {
      /**
       * 拟人化点击：点击 → 动作后随机停顿。
       *
       * 点击本身立即执行（不再在点击前额外空等，避免叠加模型响应后太长），
       * 点击后由 HumanPacer.afterAction() 停 0.5~1.5 秒；累计到 8~15 个动作时
       * 这一次换成 2~7 秒长停顿并清零重抽。
       *
       * 封装成方法是为了让所有新增点击都自动带上同一套节奏，
       * 不会出现某个点击点漏掉延迟、或各写一套不同数值的问题。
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
        await driver.tap(params.serial, x, y, purpose);

        const afterStartedAt = Date.now();
        const ok = await pacer.afterAction();
        const afterMs = Date.now() - afterStartedAt;

        // 记录每次点击后的实际停顿，排查节奏是否生效
        logger.debug("human", "拟人化点击", {
          purpose,
          actionCount: pacer.getActionCount(),
          afterMs,
          totalMs: Date.now() - startedAt,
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

      /**
       * 广告入口画面识别：区分「正在寻找广告」「广告不足弹窗」「其它画面」。
       * 受 VPN / 网络影响时点了观看并不代表广告已经开始，要用它来确认。
       */
      const aiAdEntry = this.aiConfig
        ? async (png: Buffer) => {
            if (this.stopRequested) {
              return null;
            }
            const config = this.aiConfig?.load();
            if (!config) {
              return null;
            }
            return classifyAdEntryWithAi(config, png, logger);
          }
        : undefined;

      /** 当前正在执行的技能 id；一次运行从某节点开始后会依次切换后续节点 */
      let activeSkillId: string = params.skillId;

      /** 进度广播：把技能内部的阶段推进转发给界面 */
      const onProgress = (stage: string, current: number, total: number, message: string): void => {
        logger.info("runner", `进度: ${stage}`, { current, total, message });
        this.broadcast({
          type: "progress",
          stage: stage as RunProgressEvent extends { type: "progress"; stage: infer S } ? S : never,
          current,
          total,
          message,
          skillId: activeSkillId,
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
        ...(aiAdEntry ? { aiAdEntry } : {}),
        onProgress,
      };

      for (const skillId of queue) {
        if (this.stopRequested) {
          aborted = true;
          break;
        }

        // 队列换到下一个节点：同步进度事件里的技能 id，界面时间线随之切到这个节点的流程
        activeSkillId = skillId;

        const stepName = AVAILABLE_SKILLS.find((item) => item.id === skillId)?.name ?? skillId;
        logger.info("runner", "开始节点", { skillId, stepName });
        onProgress("prepare", completed, params.maxSpins ?? 0, `开始：${stepName}`);

        /**
         * 进入 IdolChamp 后先确保首页干净：冷启动/回首页经常弹活动、签到弹层，
         * 顶部蒙层会盖住「今日任務」三个图标。用截图判断图标是否完整可见，
         * 不全就点顶部蒙层，最多点 3 次，干净了才开始执行这个节点。
         * 占位节点不碰手机，不需要清理。
         */
        if (CLEAN_HOME_SKILLS.has(skillId)) {
          try {
            const foreground = await driver.getForegroundPackage(params.serial).catch(() => null);
            if (foreground === IDOLCHAMP_PACKAGE) {
              onProgress("prepare", completed, params.maxSpins ?? 0, "检查并清理首页弹层");
              const cleaned = await cleanHome(
                {
                  screenshot: () => this.devices.screenshotBuffer(params.serial),
                  humanTap,
                  humanPause,
                  isStopped: () => this.stopRequested,
                  logger,
                  dumpUiXml: () => driver.dumpUiXml(params.serial),
                },
                {
                  onStatus: (message) =>
                    onProgress("prepare", completed, params.maxSpins ?? 0, message),
                },
              );
              if (cleaned.aborted) {
                aborted = true;
                break;
              }
              if (!cleaned.clean) {
                logger.warn("runner", "清理首页弹层后今日任务图标仍不完整，继续执行", {
                  skillId,
                  taps: cleaned.taps,
                });
              }
            }
          } catch (error) {
            logger.warn("runner", "清理首页弹层异常，继续执行任务", {
              skillId,
              reason: error instanceof Error ? error.message.slice(0, 80) : String(error),
            });
          }
          if (this.stopRequested) {
            aborted = true;
            break;
          }
        }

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
        ...(deps.aiAdEntry ? { aiAdEntry: deps.aiAdEntry } : {}),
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
        outcome = await new DonationSkill({
          driver: deps.driver,
          serial: deps.serial,
          logger: deps.logger,
          dumpUiXml: deps.dumpUiXml,
          screenshot: () => this.devices.screenshotBuffer(deps.serial),
          loadAiConfig: () => this.aiConfig?.load() ?? null,
          isStopped: deps.isStopped,
          ...(deps.onProgress ? { onProgress: deps.onProgress } : {}),
        }).run();
        break;
      case "idolchamp.game-ticket":
        outcome = await new GameTicketSkill(deps).run(maxSpins ?? 10);
        break;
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
