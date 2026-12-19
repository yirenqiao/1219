"""运行配置：全部来自环境变量（可由 .env 文件提供），带安全的默认值。"""
from __future__ import annotations

import os
from dataclasses import dataclass, field


def _bool(v, default=False):
    if v is None or v == "":
        return default
    return str(v).strip().lower() in ("1", "true", "yes", "on")


def _int(v, default, lo=None, hi=None):
    try:
        n = int(v)
    except (TypeError, ValueError):
        return default
    if lo is not None and n < lo or hi is not None and n > hi:
        return default
    return n


def _float(v, default, lo=None):
    try:
        n = float(v)
    except (TypeError, ValueError):
        return default
    return default if n != n or (lo is not None and n < lo) else n


def load_env_file(path: str = ".env") -> None:
    """读取简单的 KEY=VALUE 文件；已经存在的环境变量不会被覆盖。"""
    try:
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k, v = k.strip(), v.strip()
                if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                    v = v[1:-1]
                if k and k not in os.environ:
                    os.environ[k] = v
    except OSError:
        pass


@dataclass
class Config:
    data_dir: str = "data"
    host: str = "127.0.0.1"
    port: int = 8600
    secure_cookie: bool = False          # 部署在 HTTPS 反向代理之后时打开
    trust_proxy: bool = False            # 用 X-Forwarded-For 最右侧地址识别客户端
    allowed_hosts: tuple = ()            # 允许的 Host 头；为空且监听回环地址时只接受 localhost / 127.0.0.1
    max_upload_mb: int = 1024
    query_timeout: float = 15.0          # 单条查询的超时（秒）
    max_result_rows: int = 10000         # SQL 工作台单次最多取回的行数
    max_export_rows: int = 1000000
    session_hours: float = 12.0
    session_idle_minutes: float = 240.0
    webhook_allow_private: bool = False  # 是否允许 Webhook 指向内网 / 回环地址
    webhook_retries: int = 3
    webhook_backoff: float = 2.0
    report_dir: str = ""
    access_log: bool = True
    scheduler: bool = True
    scheduler_tick: float = 20.0
    extra: dict = field(default_factory=dict)

    @classmethod
    def from_env(cls, env=None, **overrides) -> "Config":
        e = os.environ if env is None else env
        c = cls(
            data_dir=e.get("INSIGHTDESK_DATA") or "data",
            host=e.get("INSIGHTDESK_HOST") or "127.0.0.1",
            port=_int(e.get("INSIGHTDESK_PORT"), 8600, 0, 65535),
            secure_cookie=_bool(e.get("INSIGHTDESK_SECURE_COOKIE")),
            trust_proxy=_bool(e.get("INSIGHTDESK_TRUST_PROXY")),
            allowed_hosts=tuple(h.strip().lower() for h in (e.get("INSIGHTDESK_ALLOWED_HOSTS") or "").split(",")
                                if h.strip()),
            max_upload_mb=_int(e.get("INSIGHTDESK_MAX_UPLOAD_MB"), 1024, 1, 1024 * 1024),
            query_timeout=_float(e.get("INSIGHTDESK_QUERY_TIMEOUT"), 15.0, 0.05),
            max_result_rows=_int(e.get("INSIGHTDESK_MAX_RESULT_ROWS"), 10000, 1, 1000000),
            max_export_rows=_int(e.get("INSIGHTDESK_MAX_EXPORT_ROWS"), 1000000, 1, 100000000),
            session_hours=_float(e.get("INSIGHTDESK_SESSION_HOURS"), 12.0, 0.01),
            session_idle_minutes=_float(e.get("INSIGHTDESK_SESSION_IDLE_MINUTES"), 240.0, 0.01),
            webhook_allow_private=_bool(e.get("INSIGHTDESK_WEBHOOK_ALLOW_PRIVATE")),
            webhook_retries=_int(e.get("INSIGHTDESK_WEBHOOK_RETRIES"), 3, 1, 10),
            webhook_backoff=_float(e.get("INSIGHTDESK_WEBHOOK_BACKOFF"), 2.0, 0.0),
            report_dir=e.get("INSIGHTDESK_REPORT_DIR") or "",
            access_log=_bool(e.get("INSIGHTDESK_ACCESS_LOG"), True),
            scheduler=_bool(e.get("INSIGHTDESK_SCHEDULER"), True),
            scheduler_tick=_float(e.get("INSIGHTDESK_SCHEDULER_TICK"), 20.0, 0.05),
        )
        for k, v in overrides.items():
            if v is not None:
                setattr(c, k, v)
        return c
