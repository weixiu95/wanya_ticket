/**
 * 拟人化动作模块。
 *
 * 需求原话是「点击前后加 1–6 秒随机延迟」。直接均匀随机是不够的：
 * 均匀分布本身就是一个统计指纹——真人不会每次都精确落在 1~6 秒的均匀区间里。
 *
 * 这里做了四层拟人化：
 * 1. 高斯分布延迟：均值 0.45 秒、标准差 0.18 秒，裁剪到 [0.1, 0.8] 秒。
 *    绝大多数操作更快，仍保留自然波动。
 * 2. 「走神」停顿：累计 8~15 次动作后，把这一次短停换成一次 1.5~4.5 秒长停顿，
 *    随后计数清零并重新抽取间隔。加上大模型响应时间后不能再等太久。
 * 3. 坐标抖动：在元素 bounds 内围绕质心做高斯抖动，不打几何中心。
 * 4. 按压时长随机：60~140ms，机械点击通常固定为 0ms 或固定值。
 */

import {
  HUMAN_DELAY_MAX_MS,
  HUMAN_DELAY_MEAN_MS,
  HUMAN_DELAY_MIN_MS,
  HUMAN_DELAY_SD_MS,
  HUMAN_IDLE_ACTION_MAX,
  HUMAN_IDLE_ACTION_MIN,
  HUMAN_IDLE_MAX_MS,
  HUMAN_IDLE_MIN_MS,
  HUMAN_TAP_PRESS_MAX_MS,
  HUMAN_TAP_PRESS_MIN_MS,
} from "../../shared/constants";
import type { Rect } from "../device/ui-parser";

/**
 * 生成高斯分布随机数（Box-Muller 变换）。
 * 相比 Math.random() 的均匀分布，高斯分布能模拟真人的节奏集中性。
 */
function gaussian(mean: number, sd: number): number {
  // 两个独立均匀分布 -> 两个独立标准正态分布，这里只需要一个
  const u1 = Math.random() || Number.EPSILON;
  const u2 = Math.random();
  const z0 = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return mean + sd * z0;
}

/** 生成 [min, max] 闭区间内的整数均匀随机数 */
function uniformInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/**
 * 生成一次拟人化延迟时长（毫秒）。
 * 高斯裁剪到 [100, 800]，确保每次普通等待符合用户设定（0.1~0.8 秒）。
 */
export function humanDelayMs(): number {
  const value = gaussian(HUMAN_DELAY_MEAN_MS, HUMAN_DELAY_SD_MS);
  return Math.round(Math.min(HUMAN_DELAY_MAX_MS, Math.max(HUMAN_DELAY_MIN_MS, value)));
}

/** 生成一次按压时长（毫秒），均匀分布在 60~140 之间 */
export function humanPressMs(): number {
  return uniformInt(HUMAN_TAP_PRESS_MIN_MS, HUMAN_TAP_PRESS_MAX_MS);
}

/**
 * 在矩形区域内生成一个抖动后的点击点。
 *
 * 策略：以质心为中心做高斯抖动，标准差取宽高的 12%，
 * 再裁剪到矩形内缩 15% 的安全区，避免点到元素边缘导致命中失败。
 * 对按钮而言，落在边缘容易刚好压在相邻元素上，内缩是必要的保险。
 */
export function jitterPoint(rect: Rect): { x: number; y: number } {
  const centerX = rect.x + rect.width / 2;
  const centerY = rect.y + rect.height / 2;

  // 内缩安全区：小元素至少留 2px，大元素按比例内缩
  const insetX = Math.max(2, rect.width * 0.15);
  const insetY = Math.max(2, rect.height * 0.15);
  const minX = rect.x + insetX;
  const maxX = rect.x + rect.width - insetX;
  const minY = rect.y + insetY;
  const maxY = rect.y + rect.height - insetY;

  // 高斯抖动，标准差取安全区宽高的 25%，让绝大多数点集中在中心附近
  const jitteredX = gaussian(centerX, Math.max(1, (maxX - minX) * 0.25));
  const jitteredY = gaussian(centerY, Math.max(1, (maxY - minY) * 0.25));

  return {
    x: Math.round(Math.min(maxX, Math.max(minX, jitteredX))),
    y: Math.round(Math.min(maxY, Math.max(minY, jitteredY))),
  };
}

/** 可被中断的休眠器，用于「暂停/停止」即时生效 */
export class InterruptibleSleeper {
  /** 是否已被请求中断 */
  private interrupted = false;

  /** 等待结束的 resolve 引用，用于提前唤醒 */
  private wakeUp: (() => void) | null = null;

  /**
   * 休眠指定毫秒。
   * @returns true 表示正常睡满，false 表示被中断
   */
  async sleep(ms: number): Promise<boolean> {
    // 已处于中断状态时直接返回，不进入等待
    if (this.interrupted) {
      return false;
    }

    const completed = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.wakeUp = null;
        resolve(true);
      }, ms);

      // 保存唤醒函数，供 interrupt() 提前结束等待
      this.wakeUp = () => {
        clearTimeout(timer);
        this.wakeUp = null;
        resolve(false);
      };
    });

    return completed;
  }

  /** 请求中断当前等待，下一次 sleep 也会立即返回 */
  interrupt(): void {
    this.interrupted = true;
    if (this.wakeUp) {
      this.wakeUp();
    }
  }

  /** 重置中断标记，开始新一轮任务前调用 */
  reset(): void {
    this.interrupted = false;
    this.wakeUp = null;
  }
}

/**
 * 拟人化节奏控制器。
 * 负责统计动作次数并决定何时插入「走神」长停顿，
 * 同时把暂停/停止信号传递给所有等待点。
 *
 * 节奏规则（按用户要求，所有任务共用）：
 *   - 每个动作（点击/上滑/下滑/输入/收键盘）后随机停 0.1~0.8 秒；
 *   - 每累计 8~15 个动作，把这一次停顿换成 1.5~4.5 秒长停顿，
 *     然后动作计数清零、重新抽取下一个 8~15 的间隔。
 */
export class HumanPacer {
  /** 自上次长停顿以来累计的动作次数 */
  private actionCount = 0;

  /** 下一次插入走神停顿的动作序号 */
  private nextIdleAt = uniformInt(HUMAN_IDLE_ACTION_MIN, HUMAN_IDLE_ACTION_MAX);

  /** 可中断休眠器 */
  private readonly sleeper = new InterruptibleSleeper();

  /**
   * 动作后的延迟。
   * 绝大多数动作后停 0.1~0.8 秒；累计到 8~15 个动作时改为 1.5~4.5 秒长停顿，
   * 停顿完计数清零并重抽下一次间隔。
   * @returns false 表示被用户中断，调用方应立即停止任务
   */
  async afterAction(): Promise<boolean> {
    this.actionCount += 1;

    if (this.actionCount >= this.nextIdleAt) {
      const idleMs = uniformInt(HUMAN_IDLE_MIN_MS, HUMAN_IDLE_MAX_MS);
      this.actionCount = 0;
      this.nextIdleAt = uniformInt(HUMAN_IDLE_ACTION_MIN, HUMAN_IDLE_ACTION_MAX);
      return this.sleeper.sleep(idleMs);
    }

    return this.sleeper.sleep(humanDelayMs());
  }

  /** 立即中断所有等待（用户点暂停或停止时调用） */
  interrupt(): void {
    this.sleeper.interrupt();
  }

  /** 重置节奏状态，新一轮任务开始时调用 */
  reset(): void {
    this.actionCount = 0;
    this.nextIdleAt = uniformInt(HUMAN_IDLE_ACTION_MIN, HUMAN_IDLE_ACTION_MAX);
    this.sleeper.reset();
  }

/** 已执行动作次数，用于界面展示与统计 */
  getActionCount(): number {
    return this.actionCount;
  }
}
