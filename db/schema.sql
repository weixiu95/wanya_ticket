-- =============================================================================
-- wanyaAuto 本地数据库结构定义
-- -----------------------------------------------------------------------------
-- 本文件是 SQLite 表结构的唯一权威定义，必须与 src/main/core/db.ts 中的
-- SCHEMA_SQL 保持一致。每次修改表结构，两处必须同步更新。
--
-- 校验方式：python db_manager.py --validate -f
-- 数据库位置：%APPDATA%\wanyaAuto\wanya.db（用户本地，不上传服务器）
-- =============================================================================

-- -----------------------------------------------------------------------------
-- task_run：一次完整的任务运行记录
-- 用途：统计产出、失败复盘、断点恢复
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS task_run (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,  -- 自增主键
  app_id            TEXT    NOT NULL,                    -- App 标识，例如 idolchamp
  app_name          TEXT    NOT NULL,                    -- App 展示名
  device_serial     TEXT    NOT NULL,                    -- 设备序列号
  started_at        INTEGER NOT NULL,                    -- 开始时间戳（毫秒）
  finished_at       INTEGER,                             -- 结束时间戳，进行中为 NULL
  status            TEXT    NOT NULL,                    -- running/success/failed/aborted
  skill_ids         TEXT    NOT NULL,                    -- 勾选的技能 id 列表（JSON）
  actions_done      INTEGER NOT NULL DEFAULT 0,          -- 累计动作次数
  hearts_gained     INTEGER NOT NULL DEFAULT 0,          -- 累计获得心数
  error_message     TEXT                                 -- 失败原因
);

-- 按开始时间倒序查询是历史列表的主要访问路径
CREATE INDEX IF NOT EXISTS idx_task_run_started_at ON task_run (started_at DESC);

-- -----------------------------------------------------------------------------
-- task_step：运行中的步骤明细
-- 用途：失败时定位具体卡在哪一步
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS task_step (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,       -- 自增主键
  run_id        INTEGER NOT NULL,                        -- 归属运行记录
  step_name     TEXT    NOT NULL,                        -- 步骤名
  status        TEXT    NOT NULL,                        -- ok/failed/skipped
  detail        TEXT,                                    -- 补充说明
  happened_at   INTEGER NOT NULL,                        -- 发生时间戳（毫秒）
  FOREIGN KEY (run_id) REFERENCES task_run (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_step_run_id ON task_step (run_id);

-- -----------------------------------------------------------------------------
-- daily_stat：按天聚合统计
-- 用途：今日产出展示、每日次数上限控制
-- 主键为（日期 + App），保证每个 App 每天只有一行，用 UPSERT 累加
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS daily_stat (
  stat_date     TEXT    NOT NULL,                        -- 日期，格式 YYYY-MM-DD（本地时区）
  app_id        TEXT    NOT NULL,                        -- App 标识
  run_count     INTEGER NOT NULL DEFAULT 0,              -- 当日运行次数
  actions_done  INTEGER NOT NULL DEFAULT 0,              -- 当日动作总数
  hearts_gained INTEGER NOT NULL DEFAULT 0,              -- 当日获得心数
  PRIMARY KEY (stat_date, app_id)
);
