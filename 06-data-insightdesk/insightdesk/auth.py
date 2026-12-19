"""账号、口令、会话、CSRF、登录限流与对象级权限判断。"""
from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import threading
import time
from base64 import b64decode, b64encode

from . import db as dbm
from .errors import AppError

ROLES = ("viewer", "editor", "admin")
RANK = {"viewer": 1, "editor": 2, "admin": 3}
VISIBILITIES = ("private", "viewer", "editor")
COOKIE = "insightdesk_session"
_SCRYPT = dict(n=2 ** 14, r=8, p=1, dklen=32, maxmem=64 * 1024 * 1024)
USERNAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._@-]{1,63}$")
MIN_PASSWORD = 10
MAX_PASSWORD = 256


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode("utf-8"), salt=salt, **_SCRYPT)
    return "scrypt$%d$%d$%d$%s$%s" % (_SCRYPT["n"], _SCRYPT["r"], _SCRYPT["p"],
                                      b64encode(salt).decode(), b64encode(dk).decode())


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, n, r, p, salt, dk = stored.split("$")
        if algo != "scrypt":
            return False
        expect = b64decode(dk)
        got = hashlib.scrypt(password.encode("utf-8"), salt=b64decode(salt), n=int(n), r=int(r), p=int(p),
                             dklen=len(expect), maxmem=64 * 1024 * 1024)
        return hmac.compare_digest(got, expect)
    except (ValueError, TypeError):
        return False


# 用户不存在时也做一次等价计算，避免通过响应时间探测用户名
_DUMMY_HASH = hash_password("insightdesk-dummy-password")


def validate_username(name) -> str:
    if not isinstance(name, str) or not USERNAME_RE.match(name):
        raise AppError("invalid_username")
    return name


def validate_password(pw) -> str:
    if not isinstance(pw, str) or len(pw) < MIN_PASSWORD:
        raise AppError("weak_password", min=MIN_PASSWORD)
    if len(pw) > MAX_PASSWORD:
        raise AppError("invalid_input", field="password")
    return pw


class Principal:
    """一次请求的身份。kind: user（登录用户）/ share（分享链接，以仪表盘所有者的数据权限只读执行）/ system。"""

    def __init__(self, id, username, role, kind="user", display_name="", lang="zh", csrf="", token_hash=""):
        self.id, self.username, self.role, self.kind = id, username, role, kind
        self.display_name = display_name or username
        self.lang, self.csrf, self.token_hash = lang, csrf, token_hash

    @property
    def rank(self) -> int:
        return RANK.get(self.role, 0)

    @property
    def is_admin(self) -> bool:
        return self.role == "admin"

    def public(self) -> dict:
        return {"id": self.id, "username": self.username, "display_name": self.display_name, "role": self.role,
                "lang": self.lang}


SYSTEM = Principal(None, "system", "admin", kind="system")


def can_read(p: Principal, obj) -> bool:
    """obj 是带 owner_id / visibility 的行。管理员和所有者总能读；其余看共享范围。"""
    if p.is_admin or (obj["owner_id"] is not None and obj["owner_id"] == p.id):
        return True
    vis = obj["visibility"]
    return vis == "viewer" or (vis == "editor" and p.rank >= RANK["editor"])


def can_edit(p: Principal, obj) -> bool:
    if p.kind == "share":
        return False
    if p.is_admin:
        return True
    return p.rank >= RANK["editor"] and obj["owner_id"] is not None and obj["owner_id"] == p.id


def require_role(p: Principal | None, role: str):
    if p is None:
        raise AppError("unauthorized")
    if p.kind == "share" or p.rank < RANK[role]:
        raise AppError("forbidden")


def principal_for_user(row) -> Principal:
    return Principal(row["id"], row["username"], row["role"], display_name=row["display_name"], lang=row["lang"])


# ---------- 用户 ----------
def create_user(conn, username, password, role="viewer", display_name=None, lang="zh") -> int:
    validate_username(username)
    validate_password(password)
    if role not in ROLES:
        raise AppError("invalid_input", field="role")
    display_name = (display_name or username).strip()[:80] or username
    if conn.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone():
        raise AppError("name_taken", name=username)
    cur = conn.execute(
        "INSERT INTO users(username, display_name, role, password_hash, lang, created_at) VALUES (?,?,?,?,?,?)",
        (username, display_name, role, hash_password(password), lang if lang in ("zh", "ja", "en") else "zh",
         dbm.now_iso()))
    return cur.lastrowid


def set_password(conn, user_id: int, password: str, keep_token_hash: str = ""):
    """修改口令，并让该用户的其他会话全部失效。"""
    validate_password(password)
    conn.execute("UPDATE users SET password_hash = ? WHERE id = ?", (hash_password(password), user_id))
    conn.execute("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?", (user_id, keep_token_hash))


def count_active_admins(conn, exclude_id=None) -> int:
    return conn.execute("SELECT count(*) FROM users WHERE role = 'admin' AND active = 1 AND id IS NOT ?",
                        (exclude_id,)).fetchone()[0]


# ---------- 会话 ----------
def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def create_session(conn, user_id: int, ip: str, hours: float):
    """登录成功后总是签发全新的会话标识（防会话固定）。数据库里只存令牌的 SHA-256。"""
    token = secrets.token_urlsafe(32)
    csrf = secrets.token_urlsafe(24)
    now = time.time()
    conn.execute("DELETE FROM sessions WHERE expires_at < ?", (now,))
    conn.execute("INSERT INTO sessions(token_hash, user_id, csrf, created_at, expires_at, last_seen_at, ip) "
                 "VALUES (?,?,?,?,?,?,?)", (_hash_token(token), user_id, csrf, now, now + hours * 3600, now, ip))
    conn.execute("UPDATE users SET last_login_at = ? WHERE id = ?", (dbm.now_iso(), user_id))
    return token, csrf


def load_session(conn, token: str, idle_minutes: float) -> Principal | None:
    """按 Cookie 里的令牌取出身份。角色与启用状态每次都从数据库读取，降权 / 停用立即生效。"""
    if not token or len(token) > 200:
        return None
    th = _hash_token(token)
    row = conn.execute(
        "SELECT s.*, u.username, u.display_name, u.role, u.active, u.lang FROM sessions s "
        "JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?", (th,)).fetchone()
    if not row:
        return None
    now = time.time()
    if row["expires_at"] < now or now - row["last_seen_at"] > idle_minutes * 60 or not row["active"]:
        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (th,))
        return None
    if now - row["last_seen_at"] > 60:
        conn.execute("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?", (now, th))
    return Principal(row["user_id"], row["username"], row["role"], display_name=row["display_name"],
                     lang=row["lang"], csrf=row["csrf"], token_hash=th)


def destroy_session(conn, token: str):
    if token:
        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (_hash_token(token),))


def login(conn, username, password, ip: str, hours: float):
    if not isinstance(username, str) or not isinstance(password, str) or len(password) > MAX_PASSWORD:
        raise AppError("bad_credentials")
    row = conn.execute("SELECT * FROM users WHERE username = ?", (username[:64],)).fetchone()
    ok = verify_password(password, row["password_hash"] if row else _DUMMY_HASH)
    if not row or not ok:
        raise AppError("bad_credentials")
    if not row["active"]:
        raise AppError("account_disabled")  # 只有口令正确时才透露账号已停用
    token, csrf = create_session(conn, row["id"], ip, hours)
    return row, token, csrf


class RateLimiter:
    """登录失败限流：同一 IP + 用户名在窗口内失败 5 次即拦截；同一 IP 累计 50 次同样拦截。"""

    def __init__(self, per_key: int = 5, per_ip: int = 50, window: float = 300.0, max_keys: int = 20000):
        self.per_key, self.per_ip, self.window, self.max_keys = per_key, per_ip, window, max_keys
        self._hits: dict[str, list[float]] = {}
        self._lock = threading.Lock()

    def _recent(self, key, now):
        lst = [t for t in self._hits.get(key, ()) if now - t < self.window]
        if lst:
            self._hits[key] = lst
        else:
            self._hits.pop(key, None)
        return lst

    def check(self, ip: str, username: str):
        """被限流时抛出 AppError('rate_limited')，带 retry_after 秒数。"""
        now = time.monotonic()
        with self._lock:
            for key, cap in (("u:%s|%s" % (ip, username.lower()[:64]), self.per_key), ("i:" + ip, self.per_ip)):
                lst = self._recent(key, now)
                if len(lst) >= cap:
                    raise AppError("rate_limited", retry_after=max(1, int(self.window - (now - lst[0])) + 1))

    def fail(self, ip: str, username: str):
        now = time.monotonic()
        with self._lock:
            if len(self._hits) > self.max_keys:  # 容量上限：先清掉过期的，仍然超限就整体清空
                for k in list(self._hits):
                    self._recent(k, now)
                if len(self._hits) > self.max_keys:
                    self._hits.clear()
            for key in ("u:%s|%s" % (ip, username.lower()[:64]), "i:" + ip):
                self._hits.setdefault(key, []).append(now)

    def reset(self, ip: str, username: str):
        with self._lock:
            self._hits.pop("u:%s|%s" % (ip, username.lower()[:64]), None)
