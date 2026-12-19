"""SQL 沙箱：所有用户可控的查询（SQL 工作台、探索器、图表、仪表盘、告警）都从这里执行。

多层防护，任何一层单独失效都不至于出事：
  1. 连接以 mode=ro 打开 data.db，并设置 query_only —— 物理上只读，且 meta.db（用户、会话）不在这个连接里；
  2. 首个关键字必须是 SELECT / WITH / VALUES / EXPLAIN，且一次只能执行一条语句；
  3. sqlite 授权回调采用白名单：只放行 SELECT、读取“当前身份有权访问的数据集”的列、普通函数和递归 CTE；
     ATTACH、PRAGMA、任何写操作、事务控制、load_extension、sqlite_master 一律拒绝；
  4. 可附加数据库数量限制为 0，字符串 / BLOB 长度、SQL 长度、表达式深度等都有上限；
  5. 进度回调实现超时，取回的行数与总字节数有上限，并发执行数有上限。
"""
from __future__ import annotations

import re
import sqlite3
import threading
import time
from contextlib import contextmanager
from urllib.parse import quote

from . import db as dbm
from .auth import Principal, can_read
from .errors import AppError

MAX_RESULT_BYTES = 20 * 1024 * 1024
MAX_SQL_LENGTH = 200_000
MAX_CELL_CHARS = 100_000
_DENIED_FUNCTIONS = {"load_extension", "readfile", "writefile", "edit", "fts3_tokenizer", "sqlite_dbpage",
                     "zipfile", "fsdir", "fileio_ls", "lsmode"}
_ALLOWED_FIRST = {"select", "with", "values", "explain"}
_LIMITS = [
    ("SQLITE_LIMIT_ATTACHED", 0),
    ("SQLITE_LIMIT_LENGTH", 50 * 1024 * 1024),
    ("SQLITE_LIMIT_SQL_LENGTH", 1024 * 1024),
    ("SQLITE_LIMIT_EXPR_DEPTH", 200),
    ("SQLITE_LIMIT_COMPOUND_SELECT", 100),
    ("SQLITE_LIMIT_LIKE_PATTERN_LENGTH", 1000),
    ("SQLITE_LIMIT_FUNCTION_ARG", 100),
    ("SQLITE_LIMIT_TRIGGER_DEPTH", 10),
]
_slots = threading.BoundedSemaphore(8)


def first_keyword(sql: str) -> str:
    """跳过开头的空白与注释，返回第一个关键字（小写）。"""
    i, n = 0, len(sql)
    while i < n:
        ch = sql[i]
        if ch.isspace() or ch == ";":
            i += 1
        elif sql.startswith("--", i):
            j = sql.find("\n", i)
            i = n if j < 0 else j + 1
        elif sql.startswith("/*", i):
            j = sql.find("*/", i + 2)
            i = n if j < 0 else j + 2
        elif ch == "(":
            i += 1  # (SELECT ...) UNION ...
        else:
            m = re.match(r"[A-Za-z_]+", sql[i:])
            return m.group(0).lower() if m else ch
    return ""


def allowed_tables(app, principal: Principal) -> dict:
    """当前身份可以读取的数据集：{小写表名: 数据集行}。"""
    with app.meta() as m:
        rows = m.execute("SELECT * FROM datasets").fetchall()
    return {r["table_name"].lower(): r for r in rows if can_read(principal, r)}


def clean_value(v):
    """把 SQLite 取回的值变成可以安全放进 JSON 的值。"""
    if v is None or isinstance(v, str):
        if v is not None and len(v) > MAX_CELL_CHARS:
            return v[:MAX_CELL_CHARS] + "…"
        return v
    if isinstance(v, float):
        if v != v:
            return None
        if v in (float("inf"), float("-inf")):
            return "Infinity" if v > 0 else "-Infinity"
        return v
    if isinstance(v, int):
        return v
    if isinstance(v, (bytes, bytearray, memoryview)):
        b = bytes(v[:32])
        return "0x" + b.hex() + ("…" if len(v) > 32 else "")
    return str(v)


class Result:
    __slots__ = ("columns", "rows", "has_more", "truncated", "elapsed_ms", "tables")

    def __init__(self, columns, rows, has_more, truncated, elapsed_ms, tables):
        self.columns, self.rows, self.has_more = columns, rows, has_more
        self.truncated, self.elapsed_ms, self.tables = truncated, elapsed_ms, tables


class Sandbox:
    def __init__(self, app, principal: Principal, allowed: dict | None = None):
        self.app = app
        self.principal = principal
        self.allowed = allowed_tables(app, principal) if allowed is None else allowed

    # ---- 连接 ----
    def _open(self, timeout: float, state: dict) -> sqlite3.Connection:
        conn = sqlite3.connect("file:%s?mode=ro" % quote(self.app.data_path), uri=True, timeout=5,
                               isolation_level=None, check_same_thread=False, cached_statements=0)
        try:
            conn.execute("PRAGMA query_only = ON")
            conn.execute("PRAGMA trusted_schema = OFF")
            conn.execute("PRAGMA busy_timeout = 5000")
            if hasattr(conn, "setlimit"):
                for name, value in _LIMITS:
                    if hasattr(sqlite3, name):
                        conn.setlimit(getattr(sqlite3, name), value)
            dbm.register_functions(conn)
            allowed = self.allowed
            tables: set = state["tables"]
            real = {r[0].lower() for r in conn.execute("SELECT name FROM sqlite_master")}

            def authorizer(action, arg1, arg2, dbname, source):
                if action == sqlite3.SQLITE_SELECT or action == sqlite3.SQLITE_RECURSIVE:
                    return sqlite3.SQLITE_OK
                if action == sqlite3.SQLITE_READ:
                    name = (arg1 or "").lower()
                    if name in allowed and (dbname in (None, "main")):
                        tables.add(name)
                        return sqlite3.SQLITE_OK
                    # count(*) 这类“不读任何列”的引用，对 CTE 也会以 (名字, '', None) 的形式回调。
                    # 只有当这个名字确实不是库里的对象、也不是内部表 / 虚拟表前缀时才放行。
                    if not arg2 and dbname is None and name and name not in real \
                            and not name.startswith(("sqlite_", "pragma_")):
                        return sqlite3.SQLITE_OK
                    state["denied"] = ("table", arg1 or "")
                    return sqlite3.SQLITE_DENY
                if action == sqlite3.SQLITE_FUNCTION:
                    if (arg2 or "").lower() in _DENIED_FUNCTIONS:
                        state["denied"] = ("function", arg2 or "")
                        return sqlite3.SQLITE_DENY
                    return sqlite3.SQLITE_OK
                state["denied"] = ("action", str(action))
                return sqlite3.SQLITE_DENY

            deadline = time.monotonic() + timeout

            def progress():
                if time.monotonic() > deadline or state.get("cancel"):
                    state["timed_out"] = True
                    return 1
                return 0

            conn.set_progress_handler(progress, 2000)
            conn.set_authorizer(authorizer)  # 必须放在最后：上面那些 PRAGMA 是我们自己执行的
        except Exception:
            conn.close()
            raise
        return conn

    def _translate(self, e: Exception, state: dict) -> AppError:
        msg = str(e)
        if state.get("timed_out") or "interrupted" in msg:
            return AppError("query_timeout", seconds=state.get("timeout", 0))
        if state.get("denied") and ("not authorized" in msg or "prohibited" in msg or "denied" in msg):
            kind, name = state["denied"]
            if kind == "table":
                return AppError("sql_table_denied", name=name[:100])
            if kind == "function":
                return AppError("sql_function_denied", name=name[:100])
            return AppError("sql_readonly")
        if "readonly" in msg or "read-only" in msg or "not authorized" in msg or "too many attached" in msg \
                or "authorization denied" in msg:
            return AppError("sql_readonly")
        if isinstance(e, (sqlite3.ProgrammingError, sqlite3.Warning)):
            if "one statement" in msg:
                return AppError("sql_single_statement")
            if "binding" in msg or "parameter" in msg or "bindings" in msg:
                return AppError("sql_params", detail=msg[:300])
        if isinstance(e, sqlite3.InterfaceError):
            return AppError("sql_params", detail=msg[:300])
        return AppError("sql_error", detail=msg[:500])

    @staticmethod
    def _check_params(params):
        if params is None:
            return ()
        vals = params.values() if isinstance(params, dict) else params
        if not isinstance(params, (dict, list, tuple)):
            raise AppError("sql_params", detail="params must be an object or array")
        for v in vals:
            if not (v is None or isinstance(v, (str, int, float))):
                raise AppError("sql_params", detail="unsupported parameter value")
            if isinstance(v, int) and not isinstance(v, bool) and abs(v) > 2 ** 63 - 1:
                raise AppError("sql_params", detail="integer out of range")
        return params

    @contextmanager
    def cursor(self, sql: str, params=None, timeout: float | None = None):
        """执行一条语句并交出 (列名列表, 游标, state)。超时在取数阶段同样生效。"""
        if not isinstance(sql, str) or not sql.strip():
            raise AppError("sql_empty")
        if len(sql) > MAX_SQL_LENGTH:
            raise AppError("sql_too_long", max=MAX_SQL_LENGTH)
        if "\x00" in sql:
            raise AppError("sql_error", detail="NUL character in SQL")
        if first_keyword(sql) not in _ALLOWED_FIRST:
            raise AppError("sql_readonly")
        params = self._check_params(params)
        timeout = float(timeout if timeout is not None else self.app.config.query_timeout)
        state = {"tables": set(), "timeout": timeout}
        if not _slots.acquire(timeout=10):
            raise AppError("busy", status=409)
        conn = None
        try:
            try:
                conn = self._open(timeout, state)
                cur = conn.execute(sql, params)
                cols = [d[0] for d in cur.description] if cur.description else []
                yield cols, cur, state
            except AppError:
                raise
            except (sqlite3.Error, sqlite3.Warning, OverflowError, ValueError) as e:
                raise self._translate(e, state) from None
        finally:
            if conn is not None:
                conn.close()
            _slots.release()

    def execute(self, sql: str, params=None, limit: int = 1000, offset: int = 0,
                timeout: float | None = None) -> Result:
        """执行并取回一页结果。offset 通过跳过前面的行实现，因此不需要改写用户的 SQL。"""
        t0 = time.monotonic()
        limit = max(1, int(limit))
        offset = max(0, int(offset))
        with self.cursor(sql, params, timeout) as (cols, cur, state):
            rows, size, truncated, has_more = [], 0, False, False
            skipped = 0
            while skipped < offset:
                chunk = cur.fetchmany(min(5000, offset - skipped))
                if not chunk:
                    break
                skipped += len(chunk)
            while True:
                chunk = cur.fetchmany(500)
                if not chunk:
                    break
                for r in chunk:
                    if len(rows) >= limit:
                        has_more = True
                        break
                    row = [clean_value(v) for v in r]
                    size += sum(len(v) if isinstance(v, str) else 8 for v in row)
                    rows.append(row)
                    if size > MAX_RESULT_BYTES:
                        truncated = has_more = True
                        break
                if has_more:
                    break
            return Result(cols, rows, has_more, truncated, int((time.monotonic() - t0) * 1000),
                          sorted(state["tables"]))

    def columns_of(self, sql: str, params=None) -> list[str]:
        """只取结果的列名（不取数据）。"""
        with self.cursor(sql, params) as (cols, _cur, _state):
            return cols

    def explain(self, sql: str, params=None) -> Result:
        if not isinstance(sql, str) or not sql.strip():
            raise AppError("sql_empty")
        if first_keyword(sql) == "explain":
            return self.execute(sql, params, limit=2000)
        return self.execute("EXPLAIN QUERY PLAN " + sql, params, limit=2000)
