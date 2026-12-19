"""备份与恢复。

备份用 SQLite 的在线备份接口分别复制 meta.db 与 data.db（复制期间持有导入锁，保证两者相互一致），
打成一个 zip 下载。恢复时先在临时目录里完整校验，再独占数据库替换文件。
"""
from __future__ import annotations

import json
import os
import secrets
import sqlite3
import zipfile

from . import __version__
from . import db as dbm
from .errors import AppError

MEMBERS = ("manifest.json", "meta.db", "data.db")
MAX_RESTORE_BYTES = 64 * 1024 * 1024 * 1024


def _backup_db(src_path: str, dest_path: str):
    src = sqlite3.connect(src_path, timeout=30)
    dst = sqlite3.connect(dest_path)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()


def create_backup(app, dest_path: str | None = None) -> str:
    """生成备份 zip，返回文件路径（默认放在数据目录的 tmp 下，由调用方负责删除）。"""
    token = secrets.token_hex(8)
    tmp_meta = os.path.join(app.tmp_dir, "bk-%s-meta.db" % token)
    tmp_data = os.path.join(app.tmp_dir, "bk-%s-data.db" % token)
    dest_path = dest_path or os.path.join(app.tmp_dir, "bk-%s.zip" % token)
    try:
        with app.import_lock:
            _backup_db(app.meta_path, tmp_meta)
            _backup_db(app.data_path, tmp_data)
        manifest = {"app": "insightdesk", "version": __version__, "schema_version": dbm.SCHEMA_VERSION,
                    "created_at": dbm.now_iso()}
        with zipfile.ZipFile(dest_path, "w", zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
            zf.writestr("manifest.json", json.dumps(manifest))
            zf.write(tmp_meta, "meta.db")
            zf.write(tmp_data, "data.db")
        os.chmod(dest_path, 0o600)
    finally:
        for p in (tmp_meta, tmp_data):
            try:
                os.remove(p)
            except OSError:
                pass
    return dest_path


def _check_db(path: str):
    conn = sqlite3.connect("file:%s?mode=ro" % path.replace("?", "%3f").replace("#", "%23"), uri=True)
    try:
        row = conn.execute("PRAGMA integrity_check").fetchone()
        if not row or row[0] != "ok":
            raise AppError("backup_invalid", detail="integrity_check failed")
        return conn.execute("PRAGMA user_version").fetchone()[0]
    except sqlite3.Error as e:
        raise AppError("backup_invalid", detail=str(e)[:200]) from None
    finally:
        conn.close()


def restore_backup(app, zip_path: str, require_admin: bool = True) -> dict:
    """从备份 zip 恢复。调用方必须已经持有 app.lock 的写锁（或确定没有其他访问者，如命令行）。

    网页端恢复要求备份里至少有一名启用的管理员，否则恢复完就没人能登录；
    命令行不做这个要求（还没创建任何账号时做的备份也应该能恢复，之后可以用 user add 补建）。
    """
    token = secrets.token_hex(8)
    tmp_meta = os.path.join(app.tmp_dir, "rs-%s-meta.db" % token)
    tmp_data = os.path.join(app.tmp_dir, "rs-%s-data.db" % token)
    try:
        try:
            zf = zipfile.ZipFile(zip_path)
        except (zipfile.BadZipFile, OSError):
            raise AppError("backup_invalid", detail="not a zip file") from None
        with zf:
            names = zf.namelist()
            if sorted(names) != sorted(MEMBERS):
                raise AppError("backup_invalid", detail="unexpected contents")
            if sum(zi.file_size for zi in zf.infolist()) > MAX_RESTORE_BYTES:
                raise AppError("backup_invalid", detail="too large")
            try:
                manifest = json.loads(zf.read("manifest.json")[:65536].decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                raise AppError("backup_invalid", detail="bad manifest") from None
            if not isinstance(manifest, dict) or manifest.get("app") != "insightdesk":
                raise AppError("backup_invalid", detail="bad manifest")
            # 成员内容写到服务器自己命名的临时文件，不使用压缩包里的任何路径
            for member, dest in (("meta.db", tmp_meta), ("data.db", tmp_data)):
                try:
                    with zf.open(member) as src, open(dest, "wb") as out:
                        while True:
                            chunk = src.read(1 << 20)
                            if not chunk:
                                break
                            out.write(chunk)
                except (zipfile.BadZipFile, OSError, EOFError) as e:
                    raise AppError("backup_invalid", detail=str(e)[:200]) from None
        version = _check_db(tmp_meta)
        _check_db(tmp_data)
        if version > dbm.SCHEMA_VERSION or version < 1:
            raise AppError("backup_invalid", detail="schema version %d not supported" % version)
        conn = sqlite3.connect(tmp_meta)
        try:
            admins = conn.execute("SELECT count(*) FROM users WHERE role = 'admin' AND active = 1").fetchone()[0]
        except sqlite3.Error as e:
            raise AppError("backup_invalid", detail=str(e)[:200]) from None
        finally:
            conn.close()
        if admins < 1 and require_admin:
            raise AppError("backup_invalid", detail="backup has no active administrator")
        for target, src in ((app.meta_path, tmp_meta), (app.data_path, tmp_data)):
            for suffix in ("-wal", "-shm"):
                try:
                    os.remove(target + suffix)
                except OSError:
                    pass
            os.replace(src, target)
        app._init_databases()   # 重新设置 WAL，并把旧版本的备份迁移到当前表结构
        app.bump()
        return {"schema_version": version, "created_at": manifest.get("created_at")}
    finally:
        # 校验时打开过这两个临时库，可能留下 -wal / -shm 伴生文件，一并清掉
        for p in (tmp_meta, tmp_data):
            for suffix in ("", "-wal", "-shm"):
                try:
                    os.remove(p + suffix)
                except OSError:
                    pass
