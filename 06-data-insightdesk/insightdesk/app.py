"""应用上下文：路径、数据库连接、读写锁、结果缓存、后台任务、设置与审计。"""
from __future__ import annotations

import json
import os
import secrets
import sqlite3
import threading
import time
from collections import OrderedDict
from contextlib import contextmanager

from . import db as dbm
from .config import Config
from .errors import AppError

DEFAULT_SETTINGS = {
    "site_name": "InsightDesk",
    "default_lang": "zh",
    "default_timezone": "UTC",
    "week_start": "monday",   # monday / sunday
}


class RWLock:
    """读写锁（写者优先）。普通请求持读锁；恢复备份等需要独占数据库文件的操作持写锁。"""

    def __init__(self):
        self._cond = threading.Condition()
        self._readers = 0
        self._writer = False
        self._waiting_writers = 0

    @contextmanager
    def read(self):
        with self._cond:
            while self._writer or self._waiting_writers:
                self._cond.wait()
            self._readers += 1
        try:
            yield
        finally:
            with self._cond:
                self._readers -= 1
                self._cond.notify_all()

    @contextmanager
    def write(self, timeout: float = 30.0):
        deadline = time.monotonic() + timeout
        with self._cond:
            self._waiting_writers += 1
            try:
                while self._writer or self._readers:
                    left = deadline - time.monotonic()
                    if left <= 0:
                        raise AppError("busy", status=409)
                    self._cond.wait(left)
                self._writer = True
            finally:
                self._waiting_writers -= 1
                if not self._writer:
                    self._cond.notify_all()
        try:
            yield
        finally:
            with self._cond:
                self._writer = False
                self._cond.notify_all()


class ResultCache:
    """查询结果的 LRU 缓存。键里带“数据代数”，任何数据变更都会让旧条目自然失效。"""

    def __init__(self, max_entries: int = 200, ttl: float = 300.0, max_cells: int = 200000):
        self.max_entries, self.ttl, self.max_cells = max_entries, ttl, max_cells
        self._d: OrderedDict = OrderedDict()
        self._lock = threading.Lock()

    def get(self, key):
        with self._lock:
            item = self._d.get(key)
            if not item:
                return None
            if time.monotonic() - item[0] > self.ttl:
                del self._d[key]
                return None
            self._d.move_to_end(key)
            return item[1]

    def put(self, key, value, cells: int):
        if cells > self.max_cells:
            return
        with self._lock:
            self._d[key] = (time.monotonic(), value)
            self._d.move_to_end(key)
            while len(self._d) > self.max_entries:
                self._d.popitem(last=False)

    def clear(self):
        with self._lock:
            self._d.clear()


class Job:
    def __init__(self, kind: str, user_id):
        self.id = secrets.token_urlsafe(12)
        self.kind = kind
        self.user_id = user_id
        self.state = "queued"       # queued / running / done / error
        self.progress = 0.0         # 0–1
        self.rows = 0
        self.result = None
        self.error = None           # AppError
        self.created = time.time()

    def public(self, lang: str) -> dict:
        d = {"id": self.id, "kind": self.kind, "state": self.state, "progress": round(self.progress, 4),
             "rows": self.rows, "result": self.result}
        if self.error is not None:
            d["error"] = self.error.message(lang)
            d["code"] = self.error.code
        return d


class Jobs:
    """进程内的后台任务表（导入、画像）。完成的任务保留一小时供界面查询结果。"""

    def __init__(self):
        self._jobs: dict[str, Job] = {}
        self._lock = threading.Lock()
        self.threads: list[threading.Thread] = []

    def start(self, kind: str, user_id, fn) -> Job:
        job = Job(kind, user_id)
        with self._lock:
            now = time.time()
            for k in [k for k, j in self._jobs.items() if j.state in ("done", "error") and now - j.created > 3600]:
                del self._jobs[k]
            self._jobs[job.id] = job

        def run():
            job.state = "running"
            try:
                job.result = fn(job)
                job.progress = 1.0
                job.state = "done"
            except AppError as e:
                job.error, job.state = e, "error"
            except sqlite3.Error as e:
                job.error, job.state = AppError("database_error", detail=str(e)[:300]), "error"
            except Exception as e:  # 后台线程里不能让异常静默消失
                import traceback
                traceback.print_exc()
                job.error, job.state = AppError("internal", detail=type(e).__name__), "error"

        t = threading.Thread(target=run, name="job-" + kind, daemon=True)
        self.threads = [x for x in self.threads if x.is_alive()] + [t]
        t.start()
        return job

    def get(self, job_id: str) -> Job | None:
        with self._lock:
            return self._jobs.get(job_id)

    def wait_all(self, timeout: float = 10.0):
        deadline = time.monotonic() + timeout
        for t in list(self.threads):
            t.join(max(0.0, deadline - time.monotonic()))


class App:
    def __init__(self, config: Config | None = None):
        self.config = config or Config.from_env()
        self.data_dir = os.path.abspath(self.config.data_dir)
        self.upload_dir = os.path.join(self.data_dir, "uploads")
        self.report_dir = os.path.abspath(self.config.report_dir) if self.config.report_dir \
            else os.path.join(self.data_dir, "reports")
        self.tmp_dir = os.path.join(self.data_dir, "tmp")
        for d in (self.data_dir, self.upload_dir, self.report_dir, self.tmp_dir):
            os.makedirs(d, mode=0o700, exist_ok=True)
        self.meta_path = os.path.join(self.data_dir, "meta.db")
        self.data_path = os.path.join(self.data_dir, "data.db")
        self.lock = RWLock()
        self.import_lock = threading.Lock()   # 同一时间只允许一个写入 data.db 的导入任务
        self.cache = ResultCache()
        self.jobs = Jobs()
        self.generation = 0
        self.started = time.time()
        self._init_databases()

    def _init_databases(self):
        conn = dbm.connect(self.meta_path)
        try:
            conn.execute("PRAGMA journal_mode = WAL")
            dbm.migrate(conn)
        finally:
            conn.close()
        conn = dbm.connect(self.data_path)
        try:
            conn.execute("PRAGMA journal_mode = WAL")
            # 确保文件确实被创建（只读连接无法创建数据库）
            conn.execute("CREATE TABLE IF NOT EXISTS _insightdesk_internal (k TEXT PRIMARY KEY, v TEXT)")
        finally:
            conn.close()
        for p in (self.meta_path, self.data_path):
            try:
                os.chmod(p, 0o600)
            except OSError:
                pass

    # ---- 连接 ----
    @contextmanager
    def meta(self):
        conn = dbm.connect(self.meta_path)
        try:
            yield conn
        finally:
            conn.close()

    @contextmanager
    def data(self, readonly: bool = True):
        conn = dbm.connect(self.data_path, readonly=readonly)
        try:
            dbm.register_functions(conn)
            yield conn
        finally:
            conn.close()

    def bump(self):
        """数据发生变化：让结果缓存整体失效。"""
        self.generation += 1
        self.cache.clear()

    # ---- 设置 ----
    def settings(self) -> dict:
        out = dict(DEFAULT_SETTINGS)
        with self.meta() as m:
            for r in m.execute("SELECT key, value FROM settings"):
                if r["key"] in out:
                    out[r["key"]] = r["value"]
        return out

    def set_settings(self, values: dict):
        with self.meta() as m, dbm.tx(m):
            for k, v in values.items():
                if k in DEFAULT_SETTINGS:
                    m.execute("INSERT INTO settings(key, value) VALUES(?, ?) "
                              "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (k, str(v)))

    # ---- 审计 ----
    def audit(self, principal, action: str, target: str = "", detail: dict | None = None, ip: str = "",
              conn=None):
        """写一条审计记录。detail 里绝不放口令、令牌等敏感内容。"""
        row = (dbm.now_iso(), getattr(principal, "id", None), getattr(principal, "username", None) or "",
               action, target, json.dumps(detail or {}, ensure_ascii=False)[:4000], ip or "")
        sql = "INSERT INTO audit(ts, user_id, username, action, target, detail, ip) VALUES (?,?,?,?,?,?,?)"
        if conn is not None:
            conn.execute(sql, row)
        else:
            with self.meta() as m:
                m.execute(sql, row)
