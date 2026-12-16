/**
 * 本地数据库（SQLite）。
 *
 * 用途：记录任务执行历史、每次运行的产出统计、设备使用情况。
 * 数据全部存在用户自己电脑上，不上传任何服务器，这是隐私承诺的一部分。
 *
 * 选型说明：用 better-sqlite3 而不是 node:sqlite，因为前者是成熟稳定的
 * 原生模块，支持事务与预备语句，性能远好于文件式存储；且 electron-builder
 * 能正确处理它的原生依赖重编译。
 *
 * 安全说明：所有 SQL 一律使用参数化查询（? 占位符），
 * 绝不拼接字符串，从根源上杜绝 SQL 注入。
 */

import Database from "better-sqlite3";
import { getLogger } from "./logger";

/** 数据库句柄，全局单例 */
let db: Database.Database | null = null;

/**
 * 建表语句。
 * 表名与字段名统一 snake_case，符合项目命名规范。
 *
 * - task_run：一次完整的任务运行记录，用于统计与断点恢复
 * - task_step：运行中的每一步明细，便于失败复盘
 * - daily_stat：按天聚合的产出，用于「今日已攒多少」展示与每日上限控制
 */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task_run (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id            TEXT    NOT NULL,
  app_name          TEXT    NOT NULL,
  device_serial     TEXT    NOT NULL,
  started_at        INTEGER NOT NULL,
  finished_at       INTEGER,
  status            TEXT    NOT NULL,
  skill_ids         TEXT    NOT NULL,
  actions_done      INTEGER NOT NULL DEFAULT 0,
  hearts_gained     INTEGER NOT NULL DEFAULT 0,
  error_message     TEXT
);

CREATE INDEX IF NOT EXISTS idx_task_run_started_at ON task_run (started_at DESC);

CREATE TABLE IF NOT EXISTS task_step (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id        INTEGER NOT NULL,
  step_name     TEXT    NOT NULL,
  status        TEXT    NOT NULL,
  detail        TEXT,
  happened_at   INTEGER NOT NULL,
  FOREIGN KEY (run_id) REFERENCES task_run (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_step_run_id ON task_step (run_id);

CREATE TABLE IF NOT EXISTS daily_stat (
  stat_date     TEXT    NOT NULL,
  app_id        TEXT    NOT NULL,
  run_count     INTEGER NOT NULL DEFAULT 0,
  actions_done  INTEGER NOT NULL DEFAULT 0,
  hearts_gained INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (stat_date, app_id)
);
`;

/**
 * 初始化数据库，创建表结构。
 * 使用 WAL 模式提升并发读写性能并降低写入时的锁等待。
 */
export function initDatabase(dbFile: string): void {
  const logger = getLogger();

  try {
    db = new Database(dbFile);

    // WAL 模式：读写不互斥，适合「界面查询 + 后台写入」并存场景
    db.pragma("journal_mode = WAL");
    // 平衡安全与性能：断电最多丢失一次事务，但不会损坏数据库
    db.pragma("synchronous = NORMAL");
    // 开启外键约束，保证 task_step 随 task_run 级联删除
    db.pragma("foreign_keys = ON");

    db.exec(SCHEMA_SQL);
    logger.info("db", "数据库初始化完成", { dbFile });
  } catch (error) {
    // 数据库失败不能阻断程序启动，降级为「无历史记录」模式继续运行
    logger.error("db", "数据库初始化失败，本次运行将不记录历史", { dbFile }, error);
    db = null;
  }
}

/** 获取数据库句柄，未初始化返回 null 由调用方降级处理 */
export function getDatabase(): Database.Database | null {
  return db;
}

/** 关闭数据库连接，程序退出时调用，确保 WAL 文件正确合并 */
export function closeDatabase(): void {
  if (db) {
    try {
      db.close();
      getLogger().info("db", "数据库连接已关闭");
    } catch {
      // 退出流程中忽略异常
    }
    db = null;
  }
}

/* -------------------------------------------------------------------------- */
/*                                  数据访问                                   */
/* -------------------------------------------------------------------------- */

/** 一次任务运行的记录结构 */
export interface TaskRunRecord {
  /** 自增主键 */
  id: number;
  /** 归属 App 标识，例如 "idolchamp" */
  appId: string;
  /** App 展示名 */
  appName: string;
  /** 设备序列号 */
  deviceSerial: string;
  /** 开始时间戳 */
  startedAt: number;
  /** 结束时间戳，未结束为 null */
  finishedAt: number | null;
  /** 状态：running / success / failed / aborted */
  status: string;
  /** 本次勾选的技能 id 列表（JSON 字符串） */
  skillIds: string;
  /** 累计动作次数 */
  actionsDone: number;
  /** 累计获得的心数 */
  heartsGained: number;
  /** 失败原因 */
  errorMessage: string | null;
}

/** 新建一次运行记录，返回自增 id */
export function createTaskRun(params: {
  appId: string;
  appName: string;
  deviceSerial: string;
  skillIds: string[];
}): number | null {
  if (!db) {
    return null;
  }
  try {
    // 全部使用占位符传参，杜绝注入
    const stmt = db.prepare(
      `INSERT INTO task_run (app_id, app_name, device_serial, started_at, status, skill_ids)
       VALUES (?, ?, ?, ?, 'running', ?)`,
    );
    const result = stmt.run(
      params.appId,
      params.appName,
      params.deviceSerial,
      Date.now(),
      JSON.stringify(params.skillIds),
    );
    return Number(result.lastInsertRowid);
  } catch (error) {
    getLogger().error("db", "创建运行记录失败", undefined, error);
    return null;
  }
}

/** 结束一次运行记录，写入结果与统计 */
export function finishTaskRun(params: {
  runId: number;
  status: "success" | "failed" | "aborted";
  actionsDone: number;
  heartsGained: number;
  errorMessage?: string;
}): void {
  if (!db) {
    return;
  }
  try {
    const stmt = db.prepare(
      `UPDATE task_run
         SET finished_at = ?, status = ?, actions_done = ?, hearts_gained = ?, error_message = ?
       WHERE id = ?`,
    );
    stmt.run(
      Date.now(),
      params.status,
      params.actionsDone,
      params.heartsGained,
      params.errorMessage ?? null,
      params.runId,
    );
  } catch (error) {
    getLogger().error("db", "更新运行记录失败", { runId: params.runId }, error);
  }
}

/** 记录一步明细 */
export function appendTaskStep(params: {
  runId: number;
  stepName: string;
  status: "ok" | "failed" | "skipped";
  detail?: string;
}): void {
  if (!db) {
    return;
  }
  try {
    const stmt = db.prepare(
      `INSERT INTO task_step (run_id, step_name, status, detail, happened_at) VALUES (?, ?, ?, ?, ?)`,
    );
    stmt.run(params.runId, params.stepName, params.status, params.detail ?? null, Date.now());
  } catch (error) {
    getLogger().error("db", "写入步骤记录失败", { runId: params.runId }, error);
  }
}

/**
 * 更新当日聚合统计。
 * 使用 UPSERT（ON CONFLICT）实现「存在则累加、不存在则插入」，
 * 避免先查后写的竞态问题。
 */
export function bumpDailyStat(params: {
  appId: string;
  heartsGained: number;
  actionsDone: number;
}): void {
  if (!db) {
    return;
  }
  try {
    // 用本地日期作为统计键，用户关心的是「今天」而不是 UTC 日期
    const today = new Date();
    const statDate = [
      today.getFullYear(),
      String(today.getMonth() + 1).padStart(2, "0"),
      String(today.getDate()).padStart(2, "0"),
    ].join("-");

    const stmt = db.prepare(
      `INSERT INTO daily_stat (stat_date, app_id, run_count, actions_done, hearts_gained)
       VALUES (?, ?, 1, ?, ?)
       ON CONFLICT (stat_date, app_id) DO UPDATE SET
         run_count     = run_count + 1,
         actions_done  = actions_done + excluded.actions_done,
         hearts_gained = hearts_gained + excluded.hearts_gained`,
    );
    stmt.run(statDate, params.appId, params.actionsDone, params.heartsGained);
  } catch (error) {
    getLogger().error("db", "更新每日统计失败", { appId: params.appId }, error);
  }
}

/** 读取今日某 App 的统计，用于每日上限判断与界面展示 */
export function getTodayStat(appId: string): {
  runCount: number;
  actionsDone: number;
  heartsGained: number;
} {
  const empty = { runCount: 0, actionsDone: 0, heartsGained: 0 };
  if (!db) {
    return empty;
  }
  try {
    const today = new Date();
    const statDate = [
      today.getFullYear(),
      String(today.getMonth() + 1).padStart(2, "0"),
      String(today.getDate()).padStart(2, "0"),
    ].join("-");

    const row = db
      .prepare(
        `SELECT run_count, actions_done, hearts_gained FROM daily_stat WHERE stat_date = ? AND app_id = ?`,
      )
      .get(statDate, appId) as
      | { run_count: number; actions_done: number; hearts_gained: number }
      | undefined;

    if (!row) {
      return empty;
    }
    return {
      runCount: row.run_count,
      actionsDone: row.actions_done,
      heartsGained: row.hearts_gained,
    };
  } catch (error) {
    getLogger().error("db", "读取每日统计失败", { appId }, error);
    return empty;
  }
}

/** 读取最近的运行记录，供界面历史列表展示 */
export function listRecentRuns(limit = 20): TaskRunRecord[] {
  if (!db) {
    return [];
  }
  try {
    const rows = db
      .prepare(
        `SELECT id, app_id, app_name, device_serial, started_at, finished_at,
                status, skill_ids, actions_done, hearts_gained, error_message
           FROM task_run
          ORDER BY started_at DESC
          LIMIT ?`,
      )
      .all(limit) as Array<{
      id: number;
      app_id: string;
      app_name: string;
      device_serial: string;
      started_at: number;
      finished_at: number | null;
      status: string;
      skill_ids: string;
      actions_done: number;
      hearts_gained: number;
      error_message: string | null;
    }>;

    // 字段名从 snake_case 映射为 camelCase，与前端类型保持一致
    return rows.map((row) => ({
      id: row.id,
      appId: row.app_id,
      appName: row.app_name,
      deviceSerial: row.device_serial,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      status: row.status,
      skillIds: row.skill_ids,
      actionsDone: row.actions_done,
      heartsGained: row.hearts_gained,
      errorMessage: row.error_message,
    }));
  } catch (error) {
    getLogger().error("db", "读取运行记录失败", undefined, error);
    return [];
  }
}
