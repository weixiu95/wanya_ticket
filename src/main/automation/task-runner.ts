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
import { RouletteSkill, ROULETTE_SKILL_META } from "./idolchamp-roulette";

/** 启动任务的参数 */
export interface StartRunParams {
  /** 目标设备序列号 */
  serial: string;
  /** 技能 id */
  skillId: string;
  /** 运行次数（轮盘次数），不传用默认值 */
  maxSpins?: number;
}

/** 全部可用技能（当前只有轮盘，后续在此追加） */
export const AVAILABLE_SKILLS: SkillDescriptor[] = [
  {
    id: ROULETTE_SKILL_META.id,
    name: ROULETTE_SKILL_META.name,
    description: ROULETTE_SKILL_META.description,
    estimatedTime: ROULETTE_SKILL_META.estimatedTime,
    appName: "IdolChamp",
    packageName: ROULETTE_SKILL_META.packageName,
  },
];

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

  constructor(devices: DeviceService) {
    this.devices = devices;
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
  } | null> {
    const logger = getLogger();

    if (this.isRunning()) {
      logger.warn("runner", "已有任务在运行，拒绝重复启动");
      return null;
    }

    if (params.skillId !== ROULETTE_SKILL_META.id) {
      logger.error("runner", "未知技能", { skillId: params.skillId });
      return null;
    }

    this.state = "running";
    this.stopRequested = false;

    const skill = AVAILABLE_SKILLS[0];
    logger.info("runner", "任务开始", {
      skill: skill?.name,
      serial: params.serial,
      maxSpins: params.maxSpins,
    });

    this.broadcast({
      type: "started",
      skillId: ROULETTE_SKILL_META.id,
      skillName: ROULETTE_SKILL_META.name,
    });

    /**
     * 拟人化节奏控制器。
     *
     * 这是用户明确要求的「点击前后加 1–6 秒随机延迟」的落地处：
     * 所有等待都走 HumanPacer，内部是高斯分布裁剪到 [1, 6] 秒，
     * 并每 8~15 次动作插入一次走神停顿。
     */
    const pacer = new HumanPacer();
    const driver = this.devices.getDriver();

    try {
      const roulette = new RouletteSkill({
        driver,
        serial: params.serial,
        logger,
        screenshot: async () => {
          const shot = await this.devices.screenshotBuffer(params.serial);
          return shot;
        },
        dumpUiXml: () => driver.dumpUiXml(params.serial),
        humanPause: async (ms?: number) => {
          if (this.stopRequested) {
            return false;
          }
          // 指定了时长就精确等待，否则走拟人化随机延迟
          const ok = ms !== undefined ? await sleepInterruptible(ms, () => this.stopRequested) : await pacer.afterAction();
          return ok;
        },
        isStopped: () => this.stopRequested,
        onProgress: (event) => {
          logger.info("runner", `进度: ${event.stage}`, {
            current: event.current,
            total: event.total,
            message: event.message,
          });
          this.broadcast({
            type: "progress",
            stage: event.stage,
            current: event.current,
            total: event.total,
            message: event.message,
          });
        },
      });

      const result = await roulette.run(params.maxSpins);

      this.state = "idle";
      this.stopRequested = false;

      this.broadcast({
        type: "finished",
        completed: result.completed,
        heartsGained: result.heartsGained,
        aborted: result.aborted,
        errorMessage: result.errorMessage,
      });

      logger.info("runner", "任务完成", {
        completed: result.completed,
        heartsGained: result.heartsGained,
        aborted: result.aborted,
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
