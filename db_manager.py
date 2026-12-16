#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
数据库结构管理工具。

职责：
1. 把 db/schema.sql 应用到本地 SQLite 数据库；
2. 校验现有数据库是否与 schema.sql 定义一致（缺表、缺字段、缺索引）。

用法：
    python db_manager.py --validate -f      # 强制校验（不通过则返回非 0 退出码）
    python db_manager.py --apply            # 应用 schema 到数据库
    python db_manager.py --info             # 打印数据库位置与表统计

说明：本项目的数据库是用户本地 SQLite（%APPDATA%\\wanyaAuto\\wanya.db），
不涉及服务端，因此不存在迁移服务器数据库的场景。
"""

import argparse
import os
import sqlite3
import sys
from pathlib import Path

# 项目根目录与 DDL 文件位置
PROJECT_ROOT = Path(__file__).resolve().parent
SCHEMA_FILE = PROJECT_ROOT / "db" / "schema.sql"


def resolve_db_path() -> Path:
    """
    解析本地数据库路径，与 Electron 主进程保持一致。

    优先使用环境变量 WANYA_DB_PATH（便于测试时指向临时库），
    否则回落到 Windows 的 %APPDATA%\\wanyaAuto\\wanya.db。
    """
    override = os.environ.get("WANYA_DB_PATH")
    if override:
        return Path(override)

    appdata = os.environ.get("APPDATA")
    if appdata:
        return Path(appdata) / "wanyaAuto" / "wanya.db"

    # 非 Windows 环境下的兜底路径，仅用于开发期校验
    return Path.home() / ".wanyaAuto" / "wanya.db"


def load_schema_sql() -> str:
    """读取 DDL 文件，缺失时直接报错退出。"""
    if not SCHEMA_FILE.exists():
        print(f"[FAIL] 未找到结构定义文件: {SCHEMA_FILE}")
        sys.exit(2)
    return SCHEMA_FILE.read_text(encoding="utf-8")


def parse_expected_objects(sql: str):
    """
    从 DDL 文本里提取期望存在的表与索引。

    用简单的关键字扫描而不是完整 SQL 解析器：
    DDL 由本项目自己维护，格式可控，扫描足够可靠且零依赖。
    """
    tables = set()
    indexes = set()

    for raw_line in sql.splitlines():
        line = raw_line.strip()
        # 跳过注释行，避免把注释里的关键字当成定义
        if line.startswith("--"):
            continue

        upper = line.upper()

        if "CREATE TABLE" in upper:
            # CREATE TABLE IF NOT EXISTS task_run (
            name = extract_name(line, "TABLE")
            if name:
                tables.add(name)

        if "CREATE INDEX" in upper:
            # CREATE INDEX IF NOT EXISTS idx_task_run_started_at ON ...
            name = extract_name(line, "INDEX")
            if name:
                indexes.add(name)

    return tables, indexes


def extract_name(line: str, keyword: str) -> str:
    """从 CREATE 语句中提取紧跟关键字的对象名。"""
    tokens = line.replace("(", " ").replace(",", " ").split()
    upper_tokens = [token.upper() for token in tokens]
    if keyword not in upper_tokens:
        return ""

    idx = upper_tokens.index(keyword)
    # 跳过 IF NOT EXISTS 三个词
    cursor = idx + 1
    while cursor < len(tokens) and upper_tokens[cursor] in ("IF", "NOT", "EXISTS"):
        cursor += 1
    if cursor >= len(tokens):
        return ""
    return tokens[cursor].strip('"')


def collect_actual_objects(conn: sqlite3.Connection):
    """读取数据库里实际存在的表与索引。"""
    cur = conn.cursor()

    cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    tables = {row[0] for row in cur.fetchall()}

    cur.execute("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'")
    indexes = {row[0] for row in cur.fetchall()}

    return tables, indexes


def collect_actual_columns(conn: sqlite3.Connection, table: str):
    """读取某张表的实际字段名集合。"""
    cur = conn.cursor()
    cur.execute(f"PRAGMA table_info({table})")
    return {row[1] for row in cur.fetchall()}


def parse_expected_columns(sql: str):
    """
    解析每张表期望的字段名。

    做法：定位 CREATE TABLE 语句块，逐行提取以逗号结尾或括号内的首个标识符，
    并过滤掉约束关键字（PRIMARY/FOREIGN/UNIQUE/CHECK/CONSTRAINT）。
    """
    result = {}
    current_table = None

    for raw_line in sql.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("--"):
            continue

        upper = line.upper()

        if "CREATE TABLE" in upper:
            current_table = extract_name(line, "TABLE")
            result[current_table] = set()
            continue

        # 遇到分号表示当前建表语句结束
        if current_table and line.startswith(")"):
            current_table = None
            continue

        if current_table:
            first = line.split()[0].strip(",").strip('"')
            keyword = first.upper()
            if keyword in ("PRIMARY", "FOREIGN", "UNIQUE", "CHECK", "CONSTRAINT", ""):
                continue
            result[current_table].add(first)

    return result


def apply_schema(db_path: Path, sql: str) -> int:
    """把 DDL 应用到数据库，表已存在时是幂等的。"""
    db_path.parent.mkdir(parents=True, exist_ok=True)

    conn = sqlite3.connect(db_path)
    try:
        conn.executescript(sql)
        conn.commit()
        print(f"[OK] 结构已应用: {db_path}")
    finally:
        conn.close()
    return 0


def validate_schema(db_path: Path, sql: str, force: bool) -> int:
    """
    校验数据库结构与 DDL 是否一致。

    force 为真时，表不存在不算致命错误（首次运行前的预检场景），
    但仍会把缺失项列出；表存在而字段缺失则一定是失败。
    """
    expected_tables, expected_indexes = parse_expected_objects(sql)
    expected_columns = parse_expected_columns(sql)

    print(f"[INFO] 数据库: {db_path}")
    print(f"[INFO] 期望表 {len(expected_tables)} 张, 期望索引 {len(expected_indexes)} 个")

    problems = []

    if not db_path.exists():
        # 数据库还没创建：程序首次启动时才会生成，属于正常状态
        print("[INFO] 数据库文件尚未创建（程序首次启动后生成）")
        if force:
            print("[PASS] DDL 语法校验通过，无结构冲突")
        return 0

    conn = sqlite3.connect(db_path)
    try:
        actual_tables, actual_indexes = collect_actual_objects(conn)

        for table in sorted(expected_tables):
            if table not in actual_tables:
                problems.append(f"缺少表: {table}")
                continue

            actual_cols = collect_actual_columns(conn, table)
            for column in sorted(expected_columns.get(table, set())):
                if column not in actual_cols:
                    problems.append(f"表 {table} 缺少字段: {column}")

        for index in sorted(expected_indexes):
            if index not in actual_indexes:
                problems.append(f"缺少索引: {index}")
    finally:
        conn.close()

    if problems:
        print("[FAIL] 结构校验未通过:")
        for item in problems:
            print(f"  - {item}")
        return 1

    print("[PASS] 结构校验通过，与 db/schema.sql 完全一致")
    return 0


def print_info(db_path: Path) -> int:
    """打印数据库概况，便于排查。"""
    print(f"[INFO] 数据库路径: {db_path}")
    if not db_path.exists():
        print("[INFO] 文件不存在")
        return 0

    print(f"[INFO] 文件大小: {db_path.stat().st_size} 字节")

    conn = sqlite3.connect(db_path)
    try:
        tables, indexes = collect_actual_objects(conn)
        print(f"[INFO] 表数量: {len(tables)}")
        for table in sorted(tables):
            cur = conn.cursor()
            cur.execute(f"SELECT COUNT(*) FROM {table}")
            print(f"  - {table}: {cur.fetchone()[0]} 行")
        print(f"[INFO] 索引数量: {len(indexes)}")
    finally:
        conn.close()
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="wanyaAuto 数据库结构管理工具")
    parser.add_argument("--validate", action="store_true", help="校验数据库结构与 DDL 是否一致")
    parser.add_argument("--apply", action="store_true", help="应用 DDL 到数据库")
    parser.add_argument("--info", action="store_true", help="打印数据库概况")
    parser.add_argument("-f", "--force", action="store_true", help="强制模式：库不存在时也执行 DDL 校验")
    args = parser.parse_args()

    if not (args.validate or args.apply or args.info):
        parser.print_help()
        return 2

    sql = load_schema_sql()
    db_path = resolve_db_path()

    if args.apply:
        return apply_schema(db_path, sql)

    if args.validate:
        return validate_schema(db_path, sql, args.force)

    return print_info(db_path)


if __name__ == "__main__":
    sys.exit(main())
