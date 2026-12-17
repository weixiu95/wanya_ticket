/**
 * 启动崩溃断路器。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 这个机制解决什么
 *
 * 自动更新链路里有两种会把用户彻底卡死的情况：
 *
 * 1. **新载荷启动即崩**：漏打包了 adb、依赖缺失、原生模块不匹配。
 *    表现是「双击 → 闪一下就没了」，用户完全不知道发生了什么。
 *
 * 2. **版本判定出错导致无限重启**：装上 → 重启 → 又认为要更新 → 再重启。
 *    表现是「程序反复自己弹出来又消失」，比崩溃更吓人。
 *
 * 两种情况用户都不会去看日志，只会认为「这软件坏了」然后删掉。
 *
 * ══ 对策：启动标记 + 自动回滚 ══
 *
 * 每轮启动时在用户数据目录写一个标记文件（记录版本与尝试次数）。
 * 程序正常进入主界面后立即删除标记。于是：
 *
 *   标记仍在  → 说明上次启动没走到「成功」，是异常中断
 *   标记不在  → 上次是正常启动
 *
 * 连续出现 N 次「标记仍在」就判定这个版本不可用，
 * 自动回滚到上一版本（若存在），并把标记清掉让程序能正常打开。
 *
 * 保留次数取 2 而不是 1：单次失败可能是用户自己强杀、断电等偶发原因，
 * 直接回滚会误杀一个其实正常的版本。
 * ═══════════════════════════════════════════════════════════════════════════
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";
import type { Logger } from "../core/logger";
import { PayloadManager } from "./payload-manager";

/** 标记文件名 */
const MARK_FILE = "boot-attempt.json";

/** 连续失败多少次判定版本不可用 */
const MAX_FAILED_ATTEMPTS = 2;

/** 标记文件内容 */
interface BootMark {
  /** 本次尝试的版本 */
  version: string;
  /** 已连续失败的次数 */
  attempts: number;
  /** 首次失败时间（ISO），便于排查 */
  firstFailureAt?: string;
}

/** 断路器执行结果 */
export interface BootGuardResult {
  /** 是否触发了回滚 */
  rollbackTriggered: boolean;
  /**
   * 是否必须禁止本次的载荷切换。
   *
   * ══ 这个字段修掉了一个实测重现的无限重启 ══
   *
   * 场景：清单声称新版是 9.9.9，但下发的载荷实际仍是 1.0.1
   * （发布时拿错文件、或清单被篡改）。
   *
   * 于是形成闭环：
   *   启动 1.0.1 → 看到 active.json 写着 9.9.9 → 拉起载荷
   *   → 载荷起来还是 1.0.1 → 又看到 9.9.9 → 再拉起……
   * 真机日志（每 18 秒一轮）：19:39:09 / 19:39:27 / 19:39:46 / 19:40:04
   * 全是 version=1.0.1 → 切换到 9.9.9，用户永远打不开程序。
   *
   * 因此当断路器判定「同一版本反复启动失败」时，必须连带禁止载荷切换，
   * 并把 active.json 清掉——否则回滚失败就照样循环下去。
   */
  blockPayloadSwitch: boolean;
  /** 失败的版本 */
  failedVersion?: string;
  /** 回滚到的版本 */
  rolledBackTo?: string;
}

/**
 * 执行启动检查。
 *
 * 必须在创建窗口之前调用：若判定要回滚，应该尽早切回旧版本，
 * 而不是先渲染一个即将被替换的界面。
 *
 * @param userDataDir 用户数据目录
 * @param logger 日志器
 * @returns 是否触发回滚
 */
export function guardRepeatedBootFailure(
  userDataDir: string,
  logger: Logger,
): BootGuardResult {
  const markPath = join(userDataDir, MARK_FILE);

  try {
    const previous = readMark(markPath);

    if (previous) {
      /**
       * 标记还在 = 上次没有走到「启动成功」。
       * 递增计数，达到阈值就回滚。
       */
      const attempts = previous.attempts + 1;

      if (attempts >= MAX_FAILED_ATTEMPTS) {
        logger.error("update", "连续启动失败，判定当前版本不可用", {
          version: previous.version,
          attempts,
        });

        const rolledBackTo = tryRollback(userDataDir, previous.version, logger);

        if (rolledBackTo) {
          /**
           * 回滚成功：清掉标记。
           *
           * 为什么必须清：回滚后的旧版本要能正常打开程序。
           * 若标记还留着，旧版本启动时会再次判定「又失败一次」，
           * 于是在旧版本上继续触发回滚，陷入另一种循环。
           */
          clearMark(markPath);
          return {
            rollbackTriggered: true,
            // 已判定该版本不可用，同时禁止任何载荷切换，彻底切断循环
            blockPayloadSwitch: true,
            failedVersion: previous.version,
            rolledBackTo,
          };
        }

        /**
         * 回滚失败（没有可用的上一版本）：退而清除标记，
         * 让用户至少还能打开程序并看到更新弹窗，而不是被彻底锁死。
         *
         * 同时必须禁止载荷切换——否则「启动 → 切换 → 又失败」的循环仍在。
         */
        logger.warn("update", "无可回滚版本，清除标记并禁止载荷切换");
        clearMark(markPath);
        return {
          rollbackTriggered: false,
          blockPayloadSwitch: true,
          failedVersion: previous.version,
        };
      }

      logger.warn("update", "检测到上次启动未正常完成", {
        version: previous.version,
        attempts,
      });
      writeMark(markPath, { ...previous, attempts });
      return {
        rollbackTriggered: false,
        // 仅一次失败，仍在容忍范围内，暂不禁止切换
        blockPayloadSwitch: false,
        failedVersion: previous.version,
      };
    }

    return { rollbackTriggered: false, blockPayloadSwitch: false };
  } catch {
    // 断路器自身出错绝不能阻断启动，也不做额外限制
    return { rollbackTriggered: false, blockPayloadSwitch: false };
  }
}

/**
 * 记录一次启动尝试。
 *
 * 在进入主界面之前调用，表示「我现在开始尝试启动这个版本」。
 *
 * @param userDataDir 用户数据目录
 * @param version 当前版本
 */
export function markBootAttempt(userDataDir: string, version: string): void {
  const markPath = join(userDataDir, MARK_FILE);
  try {
    const existing = readMark(markPath);
    // 同版本才累加；换了版本说明是新安装，重新计数
    const attempts = existing && existing.version === version ? existing.attempts : 0;
    writeMark(markPath, {
      version,
      attempts,
      firstFailureAt: existing?.firstFailureAt ?? new Date().toISOString(),
    });
  } catch {
    // 写标记失败不影响启动
  }
}

/**
 * 标记「启动成功」。
 *
 * 在窗口真正显示、用户能看到界面之后调用。
 * 此时可以确信这个版本是能跑的，清掉标记让下次启动不必再走失败判定。
 */
export function markBootSuccess(userDataDir: string): void {
  clearMark(join(userDataDir, MARK_FILE));
}

/**
 * 载荷切换断路器。
 *
 * ══ 它防的是哪种循环 ══
 *
 * 真机实测重现（日志每 18 秒一轮，用户永远打不开程序）：
 *
 *   19:39:09 version=1.0.1 → 切换到 9.9.9
 *   19:39:27 version=1.0.1 → 切换到 9.9.9
 *   19:39:46 version=1.0.1 → 切换到 9.9.9
 *
 * 成因：清单声称新版是 9.9.9，但下发的载荷实际仍是 1.0.1
 * （发布时拿错文件、或清单被篡改）。于是：
 *   active.json 写着 9.9.9 → 启动载荷 → 载荷起来还是 1.0.1
 *   → 又看到 9.9.9 → 再启动……永不收敛。
 *
 * ══ 为什么用「切换次数上限」而不是判断版本是否一致 ══
 *
 * 判断版本一致性需要知道「载荷的真实版本」，但 portable exe 会自解压到
 * %TEMP%\wanyaAuto-<ver>\ 再运行，新进程拿不回自己的载荷目录。
 * 环境变量注入在 portable 自解压过程中也可能丢失（实测就丢了）。
 *
 * 而「对同一个目标版本最多切换 N 次」不依赖任何版本推断，
 * 对**任何原因**造成的循环都有效：坏清单、环境变量失效、文件损坏……
 * 只要循环存在，就一定会被次数上限截断。这是最可靠的兜底。
 *
 * 上限取 2：允许一次正常切换 + 一次重试（应对偶发启动失败），
 * 第 3 次就判定该版本不可用，清除 active.json 让程序跑当前二进制。
 */

/** 切换记录文件名 */
const SWITCH_FILE = "switch-attempts.json";

/** 对同一目标版本最多切换几次 */
const MAX_SWITCH_ATTEMPTS = 2;

/** 切换记录内容 */
interface SwitchRecord {
  /** 目标版本 */
  targetVersion: string;
  /** 已尝试次数 */
  attempts: number;
  /** 首次尝试时间（ISO） */
  firstAttemptAt: string;
}

/** 切换判定结果 */
export interface SwitchGuardResult {
  /** 是否允许切换 */
  allowed: boolean;
  /** 拒绝原因（allowed=false 时有值） */
  reason?: string;
}

/**
 * 判断是否允许切换到指定载荷版本。
 *
 * 允许时自动累加计数；拒绝时不做任何改动。
 *
 * @param userDataDir 用户数据目录
 * @param targetVersion 准备切换到的版本
 * @param logger 日志器
 */
export function guardPayloadSwitch(
  userDataDir: string,
  targetVersion: string,
  logger: Logger,
): SwitchGuardResult {
  const switchPath = join(userDataDir, SWITCH_FILE);

  try {
    const previous = readSwitchRecord(switchPath);

    /**
     * 目标版本变了说明是新的一次更新（例如用户手动换了新版本），
     * 计数重新开始——不能拿旧版本的失败次数去否决新版本。
     */
    const attempts =
      previous && previous.targetVersion === targetVersion ? previous.attempts + 1 : 1;

    if (attempts > MAX_SWITCH_ATTEMPTS) {
      logger.error("update", "同一版本反复切换失败，判定载荷版本不一致", {
        targetVersion,
        attempts: attempts - 1,
        likely: "清单版本号与载荷实际版本不符",
      });

      /**
       * 关键动作：清除 active.json。
       *
       * 不清的话，即使本次拒绝切换，下次启动还会读到同一条记录、
       * 再判定一次，用户依然打不开程序。
       * 清掉之后程序会安心跑当前二进制，并把版本检查重新走一遍。
       */
      clearSwitchBlock(userDataDir, logger);
      return {
        allowed: false,
        reason: `版本 ${targetVersion} 已切换 ${attempts - 1} 次仍未生效，可能是发布包版本号有误`,
      };
    }

    writeSwitchRecord(switchPath, {
      targetVersion,
      attempts,
      firstAttemptAt: previous?.firstAttemptAt ?? new Date().toISOString(),
    });

    return { allowed: true };
  } catch {
    /**
     * 断路器自身出错时放行。
     *
     * 这里与「启动崩溃断路器」的取舍不同：
     * 那边误放行会导致程序打不开，所以宁可保守；
     * 这边误拦截会导致用户收不到更新（但程序可用），
     * 而误拦截的代价更小，且真有循环时下一次启动仍会被拦。
     */
    return { allowed: true };
  }
}

/**
 * 切换成功后清除计数。
 *
 * 正常情况下载荷切换完成后，新进程会正常启动并清掉这个文件，
 * 避免把「上一次成功的切换」也算进失败次数。
 */
export function clearSwitchRecord(userDataDir: string): void {
  try {
    const switchPath = join(userDataDir, SWITCH_FILE);
    if (existsSync(switchPath)) {
      rmSync(switchPath, { force: true });
    }
  } catch {
    // 忽略
  }
}

/** 读取切换记录 */
function readSwitchRecord(switchPath: string): SwitchRecord | null {
  try {
    if (!existsSync(switchPath)) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(switchPath, "utf8")) as Partial<SwitchRecord>;
    if (typeof parsed.targetVersion !== "string") {
      return null;
    }
    return {
      targetVersion: parsed.targetVersion,
      attempts: typeof parsed.attempts === "number" ? parsed.attempts : 0,
      firstAttemptAt:
        typeof parsed.firstAttemptAt === "string"
          ? parsed.firstAttemptAt
          : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

/** 写入切换记录 */
function writeSwitchRecord(switchPath: string, record: SwitchRecord): void {
  writeFileSync(switchPath, JSON.stringify(record, null, 2), "utf8");
}

/**
 * 清除 active.json 与切换记录，让程序回到「跑当前二进制」的状态。
 *
 * 这是循环的最终出口：即使前面所有判定都失效，只要执行到这里，
 * 下次启动就不会再尝试切换到那个有问题的载荷。
 */
function clearSwitchBlock(userDataDir: string, logger: Logger): void {
  try {
    const activePath = join(userDataDir, "active.json");
    if (existsSync(activePath)) {
      rmSync(activePath, { force: true });
      logger.warn("update", "已清除 active.json，停止载荷切换循环");
    }
    const switchPath = join(userDataDir, SWITCH_FILE);
    if (existsSync(switchPath)) {
      rmSync(switchPath, { force: true });
    }
  } catch {
    // 忽略
  }
}

/* -------------------------------------------------------------------------- */
/*                                内部工具                                    */
/* -------------------------------------------------------------------------- */

/** 读取标记文件；不存在或损坏返回 null */
function readMark(markPath: string): BootMark | null {
  try {
    if (!existsSync(markPath)) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(markPath, "utf8")) as Partial<BootMark>;
    if (typeof parsed.version !== "string" || !semver.valid(parsed.version)) {
      return null;
    }
    return {
      version: parsed.version,
      attempts: typeof parsed.attempts === "number" ? parsed.attempts : 0,
      firstFailureAt:
        typeof parsed.firstFailureAt === "string" ? parsed.firstFailureAt : undefined,
    };
  } catch {
    return null;
  }
}

/** 写入标记文件 */
function writeMark(markPath: string, mark: BootMark): void {
  writeFileSync(markPath, JSON.stringify(mark, null, 2), "utf8");
}

/** 删除标记文件 */
function clearMark(markPath: string): void {
  try {
    if (existsSync(markPath)) {
      rmSync(markPath, { force: true });
    }
  } catch {
    // 忽略
  }
}

/**
 * 尝试回滚到上一版本。
 *
 * @returns 回滚后的版本号；无法回滚返回 null
 */
function tryRollback(
  userDataDir: string,
  failedVersion: string,
  logger: Logger,
): string | null {
  try {
    const manager = new PayloadManager(userDataDir, failedVersion);
    const current = manager.readActive();

    // 没有 previousVersion 说明这是首次安装的版本，无处可退
    const target = current?.previousVersion;
    if (!target) {
      logger.warn("update", "没有可回滚的上一版本", { failedVersion });
      return null;
    }

    if (!manager.isInstalled(target)) {
      logger.warn("update", "上一版本载荷已不在磁盘上", { target });
      return null;
    }

    const ok = manager.activate(target, manager.payloadExePath(target));
    if (!ok) {
      return null;
    }

    logger.info("update", "已回滚到上一版本", { from: failedVersion, to: target });
    return target;
  } catch {
    return null;
  }
}
