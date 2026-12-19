"""SQLite 访问层：两个数据库文件、迁移、自定义聚合函数。

  meta.db  —— 应用自身的表（用户、会话、数据集元数据、图表、仪表盘、审计……）
  data.db  —— 用户导入的数据表与 SQL 视图

把用户数据放在单独的文件里，是 SQL 沙箱的第一道防线：用户查询所用的只读连接
根本打不开 meta.db，users / sessions 表在那个连接里不存在。
"""
from __future__ import annotations

import math
import sqlite3
from datetime import datetime, timezone
from urllib.parse import quote

from .errors import AppError


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def qi(name: str) -> str:
    """把标识符安全地写进 SQL：双引号包裹，内部的双引号翻倍。含 NUL 的名字直接拒绝。"""
    if "\x00" in name:
        raise AppError("invalid_input", field="name")
    return '"' + name.replace('"', '""') + '"'


# ---------- 迁移 ----------
# 每个元素是一个版本的全部语句；数据库当前版本记录在 PRAGMA user_version。
# 只允许在末尾追加，已经发布的版本不得修改。
MIGRATIONS = [
    # v1：账号、会话、数据集
    """
    CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin','editor','viewer')),
        password_hash TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        lang TEXT NOT NULL DEFAULT 'zh',
        created_at TEXT NOT NULL,
        last_login_at TEXT
    );
    CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        csrf TEXT NOT NULL,
        created_at REAL NOT NULL,
        expires_at REAL NOT NULL,
        last_seen_at REAL NOT NULL,
        ip TEXT
    );
    CREATE INDEX sessions_user ON sessions(user_id);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        user_id INTEGER,
        username TEXT,
        action TEXT NOT NULL,
        target TEXT,
        detail TEXT,
        ip TEXT
    );
    CREATE TABLE datasets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        table_name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        kind TEXT NOT NULL DEFAULT 'table' CHECK (kind IN ('table','view')),
        owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','viewer','editor')),
        description TEXT NOT NULL DEFAULT '',
        row_count INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        sql TEXT,
        depends TEXT NOT NULL DEFAULT '[]',
        source_name TEXT NOT NULL DEFAULT '',
        import_info TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE TABLE dataset_columns (
        dataset_id INTEGER NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        PRIMARY KEY (dataset_id, position)
    );
    CREATE TABLE profiles (
        dataset_id INTEGER PRIMARY KEY REFERENCES datasets(id) ON DELETE CASCADE,
        version TEXT NOT NULL,
        computed_at TEXT NOT NULL,
        data TEXT NOT NULL
    );
    """,
    # v2：保存的查询、图表、仪表盘
    """
    CREATE TABLE queries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','viewer','editor')),
        sql TEXT NOT NULL,
        params TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE TABLE query_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        ts TEXT NOT NULL,
        sql TEXT NOT NULL,
        duration_ms INTEGER,
        row_count INTEGER,
        error TEXT
    );
    CREATE INDEX query_history_user ON query_history(user_id, id);
    CREATE TABLE charts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','viewer','editor')),
        spec TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE TABLE dashboards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','viewer','editor')),
        tiles TEXT NOT NULL DEFAULT '[]',
        filters TEXT NOT NULL DEFAULT '[]',
        refresh_seconds INTEGER NOT NULL DEFAULT 0,
        share_token_hash TEXT,
        share_created_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX dashboards_share ON dashboards(share_token_hash) WHERE share_token_hash IS NOT NULL;
    """,
    # v3：定时报告、告警、Webhook 投递记录
    """
    CREATE TABLE schedules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        dashboard_id INTEGER NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
        frequency TEXT NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
        time_of_day TEXT NOT NULL,
        weekday INTEGER NOT NULL DEFAULT 0,
        day_of_month INTEGER NOT NULL DEFAULT 1,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        lang TEXT NOT NULL DEFAULT 'zh',
        save_html INTEGER NOT NULL DEFAULT 1,
        webhook_url TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at TEXT,
        last_run_at TEXT,
        last_status TEXT,
        created_at TEXT NOT NULL
    );
    CREATE TABLE schedule_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        schedule_id INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL,
        file_name TEXT,
        message TEXT
    );
    CREATE TABLE alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        query_id INTEGER NOT NULL REFERENCES queries(id) ON DELETE CASCADE,
        params TEXT NOT NULL DEFAULT '{}',
        op TEXT NOT NULL CHECK (op IN ('>','>=','<','<=','==','!=')),
        threshold REAL NOT NULL,
        interval_minutes INTEGER NOT NULL DEFAULT 60,
        webhook_url TEXT NOT NULL DEFAULT '',
        lang TEXT NOT NULL DEFAULT 'zh',
        enabled INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL DEFAULT 'unknown',
        last_value REAL,
        last_checked_at TEXT,
        next_check_at TEXT,
        created_at TEXT NOT NULL
    );
    CREATE TABLE alert_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        alert_id INTEGER NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
        ts TEXT NOT NULL,
        value REAL,
        state TEXT NOT NULL,
        message TEXT
    );
    CREATE TABLE deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        kind TEXT NOT NULL,
        ref_id INTEGER,
        target TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        status_code INTEGER,
        ok INTEGER NOT NULL,
        error TEXT
    );
    """,
]
SCHEMA_VERSION = len(MIGRATIONS)


def migrate(conn: sqlite3.Connection, target: int | None = None) -> int:
    """把 meta.db 升级到最新版本（或测试指定的版本）。数据库比程序新时拒绝启动。"""
    target = SCHEMA_VERSION if target is None else target
    current = conn.execute("PRAGMA user_version").fetchone()[0]
    if current > SCHEMA_VERSION:
        raise RuntimeError("database schema version %d is newer than this program (%d)" % (current, SCHEMA_VERSION))
    for v in range(current, target):
        conn.execute("BEGIN IMMEDIATE")
        try:
            for stmt in _split_statements(MIGRATIONS[v]):
                conn.execute(stmt)
            conn.execute("PRAGMA user_version = %d" % (v + 1))
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    return target


def _split_statements(script: str):
    buf = ""
    for line in script.splitlines():
        buf += line + "\n"
        if sqlite3.complete_statement(buf):
            if buf.strip():
                yield buf.strip()
            buf = ""
    if buf.strip():
        yield buf.strip()


def connect(path: str, readonly: bool = False) -> sqlite3.Connection:
    """打开一个受信任的连接（应用自身使用）。自动提交模式，事务用 tx() 显式控制。"""
    if readonly:
        conn = sqlite3.connect("file:%s?mode=ro" % quote(path), uri=True, timeout=30, isolation_level=None,
                               check_same_thread=False)
    else:
        conn = sqlite3.connect(path, timeout=30, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 30000")
    return conn


class tx:
    """with tx(conn): 开启立即写事务，异常时回滚。"""

    def __init__(self, conn):
        self.conn = conn

    def __enter__(self):
        self.conn.execute("BEGIN IMMEDIATE")
        return self.conn

    def __exit__(self, et, ev, tb):
        if et is None:
            self.conn.execute("COMMIT")
        else:
            try:
                self.conn.execute("ROLLBACK")
            except sqlite3.Error:
                pass
        return False


# ---------- 自定义聚合 ----------
def percentile_of_sorted(vals, p: float):
    """线性插值分位数（与 numpy 默认、Excel PERCENTILE.INC 相同）。vals 必须已排序且非空，p 取 0–100。"""
    n = len(vals)
    if n == 1:
        return vals[0]
    k = (n - 1) * p / 100.0
    lo = math.floor(k)
    hi = min(lo + 1, n - 1)
    return vals[lo] + (vals[hi] - vals[lo]) * (k - lo)


class _Percentile:
    def __init__(self):
        self.vals = []
        self.p = None

    def step(self, value, p=50.0):
        if self.p is None and p is not None:
            self.p = p
        if isinstance(value, (int, float)) and value == value:
            self.vals.append(value)

    def finalize(self):
        if not self.vals:
            return None
        try:
            p = float(self.p if self.p is not None else 50.0)
        except (TypeError, ValueError):
            return None
        if not 0 <= p <= 100:
            return None
        self.vals.sort()
        return percentile_of_sorted(self.vals, p)


class _Median(_Percentile):
    def step(self, value):  # type: ignore[override]
        if isinstance(value, (int, float)) and value == value:
            self.vals.append(value)


class _Stddev:
    """样本标准差（n-1），Welford 递推，数值稳定。"""

    def __init__(self):
        self.n, self.mean, self.m2 = 0, 0.0, 0.0

    def step(self, value):
        if isinstance(value, (int, float)) and value == value:
            self.n += 1
            d = value - self.mean
            self.mean += d / self.n
            self.m2 += d * (value - self.mean)

    def finalize(self):
        if self.n < 2:
            return None
        v = self.m2 / (self.n - 1)
        return math.sqrt(v) if v == v and v >= 0 and v != float("inf") else None


def register_functions(conn: sqlite3.Connection) -> None:
    """注册 median(x)、percentile(x, p)、stddev(x)。不依赖 SQLite 的可选编译项，行为在各平台一致。"""
    conn.create_aggregate("median", 1, _Median)
    conn.create_aggregate("percentile", 2, _Percentile)
    conn.create_aggregate("stddev", 1, _Stddev)
