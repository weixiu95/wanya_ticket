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
import { answerVisualQuiz, decideWithAi, locateCloseInCrop, locateTextWithVision, resolveDecision } from "../ai/ai-decider";
import { cleanHome } from "./home-cleaner";
import { classifyAdEntryWithAi } from "./ad-entry";
import { DonationSkill } from "./idolchamp-donation";
import { GameTicketSkill } from "./idolchamp-ticket";
import { MatchCardsSkill } from "./idolchamp-match-cards";
import { SitDownSkill } from "./idolchamp-sit-down";
import { IDOLCHAMP_PACKAGE, RouletteSkill, ROULETTE_SKILL_META } from "./idolchamp-roulette";
import {
  IDOLCHAMP_SKILL_METAS,
  StarAdSkill,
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
  /**
   * 「小游戏」节点里选择玩哪个（界面下拉单选，2026-12-28 用户要求）。
   * match-cards=寻找相同卡片（默认）；sit-down=大家快坐好（2026-12-29 已接入）。
   */
  game?: "match-cards" | "sit-down";
}

/**
 * 全部可用技能。
 *
 * 界面上的节点顺序（从上往下）：
 *   1. 轮盘抽奖
 *   2. 星星广告
 *   3. 明星捐赠
 *   4. 获取游戏券
 *   5. 小游戏（下拉选：寻找相同卡片 / 大家快坐好，默认前者）
 * 五个节点均已接入真机操作（大家快坐好 2026-12-29 接入）。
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
  "idolchamp.mini-games",
]);

/**
 * 把底层的 adb 报错翻译成用户能行动的提示。
 *
 * ══ 真机实测（2026-12-25 Z 用户，小米15）══
 * 截图、识别、定位全部正常，但每条 `shell input swipe`（点击）都被
 * 手机拒绝——这是小米/红米没开「USB 调试（安全设置）」的教科书症状：
 * 该开关控制注入事件权限，没开时 adb 能连能截屏，唯独点不动。
 * 旧版把原始命令甩成红字（"adb 命令失败: -s xxx shell input swipe…"），
 * 用户完全看不懂。这里识别错误特征，换成带操作指引的提示。
 */
function friendlyAdbFailure(raw: string, error: unknown): string {
  const stderr =
    error && typeof error === "object" && "stderr" in error
      ? String((error as { stderr?: unknown }).stderr ?? "")
      : "";
  const text = `${raw}\n${stderr}`;
  if (
    /shell input (swipe|tap|text|keyevent)/.test(text) &&
    /(INJECT_EVENTS|Security exception|not allowed|requires|Operation not permitted|Permission denial)/i.test(text)
  ) {
    return "手机拒绝了点击操作：小米/红米请在「开发者选项」里打开「USB 调试（安全设置）」（需登录小米账号），其他品牌请打开「允许模拟点击」类开关后重新插拔数据线";
  }
  if (/shell input (swipe|tap|text|keyevent)/.test(text) && /offline|device not found|unauthorized/i.test(text)) {
    return "手机连接中断，请检查数据线是否松动、是否弹出了「允许 USB 调试」授权框，重新插拔后再点运行";
  }
  return raw;
}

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
    rewardSummary?: Array<{ unit: string; amount: number }>;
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

    /**
     * 任务运行期间暂停设备轮询诊断（用户反馈 2026-12-22：
     * 非广告节点动辄 10~20 秒）。诊断每 ~2.6 秒跑一轮 adb 命令，
     * 和任务的截图/dump 抢同一条 USB 通道，把 screencap 从 2 秒
     * 拖到 6 秒、dump 拖到 11.5 秒。任务结束（含异常）在 finally 恢复。
     */
    this.devices.pausePolling();

    try {
      /**
       * 拟人化点击：点击 → 动作后随机停顿。
       *
       * 点击本身立即执行（不再在点击前额外空等，避免叠加模型响应后太长），
       * 点击后由 HumanPacer.afterAction() 停 0.1~0.8 秒；累计到 8~15 个动作时
       * 这一次换成 1.5~4.5 秒长停顿并清零重抽。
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
       * 视觉答题兜底（Rapidata 这类图片选项题）。
       * 传入的是已缩放的整屏截图，返回截图内像素坐标。
       */
      const aiQuiz = this.aiConfig
        ? async (png: Buffer, screen: { width: number; height: number }) => {
            if (this.stopRequested) {
              return null;
            }
            const config = this.aiConfig?.load();
            if (!config) {
              return null;
            }
            return answerVisualQuiz(config, png, screen, logger);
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

      /**
       * 视觉找「Google Play」按钮（样式无关兜底）。
       * 像素识别器按样式写（暗底/白底/蓝条），平台换皮肤就会漏认；
       * 复用三层定位的 locateTextWithVision，关键词固定 Google Play。
       */
      const aiPlayLocate = this.aiConfig
        ? async (png: Buffer, screen: { width: number; height: number }) => {
            if (this.stopRequested) {
              return null;
            }
            const config = this.aiConfig?.load();
            if (!config) {
              return null;
            }
            return locateTextWithVision(config, png, ["Google Play"], screen, logger);
          }
        : undefined;

      /**
       * 三层文字定位的第 3 层：固定按钮文案的视觉模型定位。
       * DOM 打分与截图模板都没命中时，技能层（tapByText）才调到这里。
       */
      const aiLocateText = this.aiConfig
        ? async (
            png: Buffer,
            keywords: string[],
            screen: { width: number; height: number },
          ) => {
            if (this.stopRequested) {
              return null;
            }
            const config = this.aiConfig?.load();
            if (!config) {
              return null;
            }
            return locateTextWithVision(config, png, keywords, screen, logger);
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
      /**
       * 按奖励单位分组（用户反馈 2026-12-23）：轮盘的「颗心」、
       * 星星广告的「颗黄星」、游戏券的「张游戏券」不能再混成一个
       * 「颗心」显示。heartsGained 只累计爱心类，供旧数据/统计沿用。
       */
      const rewards = new Map<string, number>();
      let aborted = false;
      let errorMessage: string | undefined;
      const notices: string[] = [];

      const deps: SkillDeps = {
        driver,
        serial: params.serial,
        logger,
        dumpUiXml: (timeoutMs?: number) => driver.dumpUiXml(params.serial, timeoutMs),
        screenshot: () => this.devices.screenshotBuffer(params.serial),
        humanPause,
        humanTap,
        isStopped: () => this.stopRequested,
        ...(aiDecide ? { aiDecide } : {}),
        ...(aiLook ? { aiLook } : {}),
        ...(aiQuiz ? { aiQuiz } : {}),
        ...(aiAdEntry ? { aiAdEntry } : {}),
        ...(aiLocateText ? { aiLocateText } : {}),
        ...(aiPlayLocate ? { aiPlayLocate } : {}),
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
         * 用户规则（2026-12-22）：每一步任务开始前必须回到首页顶部。
         * 上一个节点可能停在商店 / 小游戏 / 捐赠内页，甚至首页已经滑到中部，
         * 直接跑下一个节点会找不到入口。先退到 MainActivity 再滑回顶部。
         *
         * 例外（2026-12-28）：「小游戏」节点若已停在 GameShopActivity
         * （任务4结束页面本来就停留在这里），回首页反而多一跳；
         * 技能内部自带「在商店页直接点按钮，不在才回首页重进」两段式。
         */
        let skipHomePrep = false;
        if (skillId === "idolchamp.mini-games") {
          const desc = await driver
            .getForegroundWindowDescription(params.serial)
            .catch(() => "");
          skipHomePrep = /GameShopActivity/i.test(desc);
          if (skipHomePrep) {
            logger.info("runner", "已停在小游戏商店页，跳过回首页与弹层清理");
          }
        }
        if (CLEAN_HOME_SKILLS.has(skillId) && !skipHomePrep) {
          await this.returnHomeTop(params.serial, driver, logger, () => this.stopRequested);
        }

        /**
         * 进入 IdolChamp 后先确保首页干净：冷启动/回首页经常弹活动、签到弹层，
         * 顶部蒙层会盖住「今日任務」三个图标。用截图判断图标是否完整可见，
         * 不全就点顶部蒙层，最多点 3 次，干净了才开始执行这个节点。
         * 占位节点不碰手机，不需要清理。
         */
        /**
         * 本节点开始前是否已完成首页弹层清理。
         * 清理成功才置 true，轮盘技能据此跳过自己那份 cleanHome 预检。
         */
        let homePrepared = false;
        if (CLEAN_HOME_SKILLS.has(skillId) && !skipHomePrep) {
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
                  dumpUiXml: (timeoutMs?: number) => driver.dumpUiXml(params.serial, timeoutMs),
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
              if (cleaned.clean) {
                homePrepared = true;
              } else {
                logger.warn("runner", "清理首页弹层后今日任务图标仍不完整，继续执行", {
                  skillId,
                  taps: cleaned.taps,
                });
              }
              /**
               * 顶部蒙层是盲点击（2026-12-31 模拟器实测）：没有蒙层时点到
               * 首页顶部横幅会跳进投票页，后续任务全在错误页面上白跑。
               * 清理结束后校验前台，若被点离首页则按返回键拉回来。
               */
              const afterDesc = await driver
                .getForegroundWindowDescription(params.serial)
                .catch(() => "");
              if (afterDesc && !/MainActivity/i.test(afterDesc)) {
                logger.warn("runner", "清理弹层时点离了首页，按返回键回到首页", {
                  window: afterDesc.slice(-60),
                });
                await this.returnHomeTop(params.serial, driver, logger, () => this.stopRequested);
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

        const step = await this.runSkill(skillId, params.maxSpins, deps, homePrepared, params.game);
        completed += step.completed;
        if (step.heartsGained > 0) {
          const unit = step.rewardUnit ?? "颗心";
          rewards.set(unit, (rewards.get(unit) ?? 0) + step.heartsGained);
          if (unit === "颗心") {
            heartsGained += step.heartsGained;
          }
        }
        if (step.notice) {
          notices.push(`${stepName}：${step.notice}`);
        }
        /**
         * 节点结束：把该任务的具体结束原因标到界面任务标题右侧。
         * 用户要求（2026-12-22）：轮盘跑到「今天没有更多广告」等原因结束时，
         * 原因要显示在对应任务上，然后才能进入下一个任务。
         */
        const stepReason = step.notice ?? step.errorMessage;
        if (stepReason) {
          this.broadcast({
            type: "step-end",
            skillId,
            reason: stepReason,
            completed: step.completed,
          });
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

      const rewardSummary = [...rewards.entries()].map(([unit, amount]) => ({ unit, amount }));
      const result = {
        completed,
        heartsGained,
        ...(rewardSummary.length > 0 ? { rewardSummary } : {}),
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
        rewardSummary,
        aborted: result.aborted,
        errorMessage: result.errorMessage,
        notice: result.notice,
      });

      logger.info("runner", "任务完成", {
        completed: result.completed,
        heartsGained: result.heartsGained,
        rewardSummary,
        aborted: result.aborted,
        notice: result.notice,
      });

      return result;
    } catch (error) {
      this.state = "idle";
      this.stopRequested = false;

      const raw = error instanceof Error ? error.message : String(error);
      const message = friendlyAdbFailure(raw, error);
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
      // 恢复设备轮询，界面设备状态重新刷新
      this.devices.resumePolling();
    }
  }

  /**
   * 节点开始前回到首页顶部。
   *
   * 两步：
   * 1. 前台不是 MainActivity（停在商店/小游戏/捐赠内页）→ 连按返回键退出，
   *    最多 5 次；仍退不出去就 launchApp 把应用拉回首页；
   * 2. 已在首页后向下大幅滑动（内容往下走 = 回到顶部），重复 3 次，
   *    覆盖上一个节点把列表滑到中下部的情况。
   *
   * 每步都检查停止标记，用户点停止时立刻放弃。
   */
  private async returnHomeTop(
    serial: string,
    driver: import("../device/adb").AdbDriver,
    logger: ReturnType<typeof getLogger>,
    isStopped: () => boolean,
  ): Promise<void> {
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (isStopped()) {
          return;
        }
        const desc = await driver
          .getForegroundWindowDescription(serial)
          .catch(() => "");
        if (!desc || /MainActivity/i.test(desc)) {
          break;
        }
        logger.info("runner", "上一节点停在别的页面，按返回键回首页", {
          attempt: attempt + 1,
          window: desc.slice(-60),
        });
        await driver.back(serial).catch(() => undefined);
        await sleepInterruptible(1_200, isStopped);
      }
      // 返回键退不出去（比如卡在广告页）：直接拉回应用首页
      const foreground = await driver.getForegroundPackage(serial).catch(() => null);
      if (foreground && foreground !== IDOLCHAMP_PACKAGE) {
        logger.warn("runner", "返回键没能回应用，重新拉起 IdolChamp", { foreground });
        await driver.launchApp(serial, IDOLCHAMP_PACKAGE).catch(() => undefined);
        await sleepInterruptible(2_500, isStopped);
      }
      if (isStopped()) {
        return;
      }
      /**
       * 滑回页面顶部：手指从上往下拖（起点 25% → 终点 75%），
       * 内容随手指向下移动 = 页面滚回顶部。滑 3 次足够覆盖长列表。
       */
      const { width, height } = await driver.getSpec(serial).catch(() => ({ width: 1236, height: 2664 }));
      const cx = Math.round(width / 2);
      for (let i = 0; i < 3; i += 1) {
        if (isStopped()) {
          return;
        }
        await driver
          .swipe(serial, cx, Math.round(height * 0.25), cx, Math.round(height * 0.75), 350)
          .catch(() => undefined);
        await sleepInterruptible(400, isStopped);
      }
      logger.debug("runner", "已回到首页顶部");
    } catch (error) {
      logger.warn("runner", "回首页顶部异常，继续执行任务", {
        reason: error instanceof Error ? error.message.slice(0, 80) : String(error),
      });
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
    homePrepared = false,
    game: "match-cards" | "sit-down" = "match-cards",
  ): Promise<{
    completed: number;
    heartsGained: number;
    rewardUnit?: string;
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
        // 队列路径已在节点开始前 returnHomeTop + cleanHome，技能层不必重复
        homePrepared,
        ...(deps.aiDecide ? { aiDecide: deps.aiDecide } : {}),
        ...(deps.aiLook ? { aiLook: deps.aiLook } : {}),
        ...(deps.aiQuiz ? { aiQuiz: deps.aiQuiz } : {}),
        ...(deps.aiPlayLocate ? { aiPlayLocate: deps.aiPlayLocate } : {}),
        ...(deps.aiAdEntry ? { aiAdEntry: deps.aiAdEntry } : {}),
        onProgress: (event) => {
          deps.onProgress?.(event.stage, event.current, event.total, event.message);
        },
      });
      const outcome = await roulette.run(maxSpins);
      return {
        completed: outcome.completed,
        heartsGained: outcome.heartsGained,
        rewardUnit: "颗心",
        aborted: outcome.aborted,
        ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
        ...(outcome.notice ? { notice: outcome.notice } : {}),
      };
    }

    let outcome: SkillResult;
    switch (skillId) {
      case "idolchamp.star-ad":
        outcome = await new StarAdSkill(deps).run(maxSpins ?? 5);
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
      case "idolchamp.mini-games":
        /**
         * 合并节点（2026-12-28 用户要求）：下拉选「寻找相同卡片」或「大家快坐好」。
         * 游戏券两种游戏通用，一轮消耗一张；寻找相同卡片已接入真机操作，
         * 大家快坐好 2026-12-29 接入：打 1~4 关，第 5 关故意输（人工过不了，
         * 防机器识别），每轮过 4 关自动发 10 心。
         */
        /**
         * 小游戏轮数不跟全局次数走（2027-01-02 用户纠正）：
         * 游戏券日上限固定 14 张 = 系统每日送 4 + 看广告得 10，
         * 一轮耗一张。整队从轮盘起跑时前端传的是轮盘的次数（10），
         * 若照抄会把每天白剩的 4 张券扔掉——所以取
         * max(用户次数, 14)：用户拖到 14 以上照用户，拖低了也跑满券数。
         */
        const gameRounds = Math.max(maxSpins ?? 0, 14);
        outcome =
          game === "sit-down"
            ? await new SitDownSkill(deps).run(gameRounds)
            : await new MatchCardsSkill(deps).run(gameRounds);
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
      ...(outcome.rewardUnit ? { rewardUnit: outcome.rewardUnit } : {}),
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
