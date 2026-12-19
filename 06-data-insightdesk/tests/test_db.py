"""数据库层：迁移（含从早期表结构升级）、读写锁、结果缓存、配置解析。"""
import os
import sqlite3
import threading
import time

import pytest

from insightdesk import auth, backup
from insightdesk import db as dbm
from insightdesk.app import App, ResultCache, RWLock
from insightdesk.config import Config, load_env_file
from insightdesk.errors import AppError

from conftest import PASSWORD, add_user, import_text, make_app


def test_fresh_database_is_at_latest_version_with_restrictive_permissions(app):
    with app.meta() as m:
        assert m.execute("PRAGMA user_version").fetchone()[0] == dbm.SCHEMA_VERSION == 3
        assert m.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
        tables = {r[0] for r in m.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert {"users", "sessions", "datasets", "charts", "dashboards", "schedules", "alerts", "audit", "deliveries"} <= tables
    for p in (app.meta_path, app.data_path):
        assert os.stat(p).st_mode & 0o077 == 0            # 数据库文件只有属主可读写
    assert os.stat(app.data_dir).st_mode & 0o077 == 0


def test_upgrade_from_v1_database_keeps_data(tmp_path):
    """模拟 1.0 之前只有“账号 + 数据集”的早期库：原地升级，数据保留，新表可用。"""
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    conn = dbm.connect(str(data_dir / "meta.db"))
    assert dbm.migrate(conn, target=1) == 1
    conn.execute("INSERT INTO users(username, display_name, role, password_hash, created_at) VALUES ('old-admin', 'Old', 'admin', ?, '2020-01-01T00:00:00Z')",
                 (auth.hash_password(PASSWORD),))
    conn.execute("INSERT INTO datasets(name, table_name, owner_id, created_at, updated_at) VALUES ('legacy', 'legacy', 1, 'x', 'x')")
    conn.execute("INSERT INTO dataset_columns VALUES (1, 0, 'a', 'integer')")
    conn.execute("INSERT INTO settings VALUES ('site_name', '老系统')")
    assert conn.execute("SELECT count(*) FROM sqlite_master WHERE name = 'dashboards'").fetchone()[0] == 0
    conn.close()
    d = sqlite3.connect(str(data_dir / "data.db"))
    d.execute("CREATE TABLE legacy (a INTEGER)")
    d.execute("INSERT INTO legacy VALUES (41), (1)")
    d.commit()
    d.close()
    app = App(Config(data_dir=str(data_dir), scheduler=False))
    with app.meta() as m:
        assert m.execute("PRAGMA user_version").fetchone()[0] == dbm.SCHEMA_VERSION
        assert m.execute("SELECT username FROM users").fetchall()[0][0] == "old-admin"
        row, _token, _csrf = auth.login(m, "old-admin", PASSWORD, "", 1)
        admin = auth.principal_for_user(row)
    assert app.settings()["site_name"] == "老系统"
    from insightdesk.sandbox import Sandbox
    from insightdesk import dashboards
    assert Sandbox(app, admin).execute("SELECT sum(a) FROM legacy").rows == [[42]]
    c = dashboards.save_chart(app, admin, {"name": "c", "spec": {"source": {"type": "dataset", "id": 1}, "query": {"measures": [{"agg": "sum", "column": "a"}]}, "chart": {"type": "kpi"}}})
    assert dashboards.save_dashboard(app, admin, {"name": "d", "tiles": [{"type": "chart", "chart_id": c["id"]}]})["tile_count"] == 1
    App(Config(data_dir=str(data_dir), scheduler=False))          # 再次启动：迁移是幂等的


def test_each_migration_step_applies_in_order(tmp_path):
    conn = dbm.connect(str(tmp_path / "m.db"))
    for v in range(1, dbm.SCHEMA_VERSION + 1):
        assert dbm.migrate(conn, target=v) == v
        assert conn.execute("PRAGMA user_version").fetchone()[0] == v
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    conn.close()


def test_newer_database_is_refused(tmp_path):
    app = make_app(tmp_path)
    with app.meta() as m:
        m.execute("PRAGMA user_version = 99")
    with pytest.raises(RuntimeError) as e:
        make_app(tmp_path)
    assert "newer" in str(e.value)


def test_failed_migration_rolls_back(tmp_path, monkeypatch):
    conn = dbm.connect(str(tmp_path / "m.db"))
    dbm.migrate(conn, target=1)
    monkeypatch.setattr(dbm, "MIGRATIONS", dbm.MIGRATIONS[:1] + ["CREATE TABLE t1 (a); CREATE TABLE users (dup);"])
    monkeypatch.setattr(dbm, "SCHEMA_VERSION", 2)
    with pytest.raises(sqlite3.Error):
        dbm.migrate(conn)
    assert conn.execute("PRAGMA user_version").fetchone()[0] == 1
    assert conn.execute("SELECT count(*) FROM sqlite_master WHERE name = 't1'").fetchone()[0] == 0     # 半截的迁移被回滚


def test_foreign_keys_cascade_on_user_and_dashboard_delete(app, users):
    with app.meta() as m:
        auth.create_session(m, users["viewer"].id, "", 1)
        m.execute("INSERT INTO dashboards(name, owner_id, created_at, updated_at) VALUES ('d', ?, 'x', 'x')", (users["editor"].id,))
        m.execute("INSERT INTO schedules(name, owner_id, dashboard_id, frequency, time_of_day, created_at) VALUES ('s', ?, 1, 'daily', '08:00', 'x')", (users["editor"].id,))
        m.execute("DELETE FROM users WHERE id = ?", (users["viewer"].id,))
        assert m.execute("SELECT count(*) FROM sessions").fetchone()[0] == 0
        m.execute("DELETE FROM dashboards")
        assert m.execute("SELECT count(*) FROM schedules").fetchone()[0] == 0
        with pytest.raises(sqlite3.IntegrityError):
            m.execute("INSERT INTO users(username, display_name, role, password_hash, created_at) VALUES ('x1', 'x', 'superuser', 'h', 'x')")
        with pytest.raises(sqlite3.IntegrityError):
            m.execute("INSERT INTO users(username, display_name, role, password_hash, created_at) VALUES ('ADMIN', 'x', 'admin', 'h', 'x')")


def test_qi_quotes_identifiers():
    assert dbm.qi('a"b') == '"a""b"' and dbm.qi("select") == '"select"' and dbm.qi("") == '""'
    with pytest.raises(AppError):
        dbm.qi("a\x00b")


def test_rwlock_writer_excludes_readers_and_times_out():
    lock = RWLock()
    log = []
    with lock.read():
        with lock.read():                      # 读锁可以同时被多个线程持有
            pass
        with pytest.raises(AppError):
            with lock.write(timeout=0.1):
                pass
    def writer():
        with lock.write(timeout=2):
            log.append("w-start")
            time.sleep(0.15)
            log.append("w-end")
    def reader():
        time.sleep(0.05)
        with lock.read():
            log.append("r")
    ts = [threading.Thread(target=writer), threading.Thread(target=reader)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert log == ["w-start", "w-end", "r"]
    with lock.read():                          # 写锁超时后，锁仍然可以正常使用
        pass
    with lock.write(timeout=0.5):
        pass


def test_result_cache_lru_ttl_and_size_cap():
    c = ResultCache(max_entries=2, ttl=0.1, max_cells=10)
    c.put("a", 1, 1), c.put("b", 2, 1)
    assert c.get("a") == 1
    c.put("c", 3, 1)
    assert c.get("b") is None and c.get("a") == 1 and c.get("c") == 3      # 最久未用的被淘汰
    c.put("big", 9, 11)
    assert c.get("big") is None
    time.sleep(0.12)
    assert c.get("a") is None
    c.put("x", 1, 1), c.clear()
    assert c.get("x") is None


def test_config_from_env_and_env_file(tmp_path, monkeypatch):
    c = Config.from_env({})
    assert c.host == "127.0.0.1" and c.port == 8600 and c.webhook_allow_private is False and c.secure_cookie is False   # 默认值是安全的
    c = Config.from_env({"INSIGHTDESK_PORT": "abc", "INSIGHTDESK_QUERY_TIMEOUT": "-5", "INSIGHTDESK_MAX_UPLOAD_MB": "0", "INSIGHTDESK_SESSION_HOURS": "nan",
                         "INSIGHTDESK_ALLOWED_HOSTS": " BI.Example.com , ,x.test", "INSIGHTDESK_SECURE_COOKIE": "YES", "INSIGHTDESK_ACCESS_LOG": "0"})
    assert c.port == 8600 and c.query_timeout == 15.0 and c.max_upload_mb == 1024 and c.session_hours == 12.0     # 非法值回落到默认值
    assert c.allowed_hosts == ("bi.example.com", "x.test") and c.secure_cookie is True and c.access_log is False
    env = tmp_path / ".env"
    env.write_text("# comment\nIDTEST_A=1\nIDTEST_B = \"quoted value\"\nbroken line\nIDTEST_C='x=y'\nIDTEST_KEEP=from-file\n")
    monkeypatch.setenv("IDTEST_KEEP", "from-env")
    for k in ("IDTEST_A", "IDTEST_B", "IDTEST_C"):
        monkeypatch.delenv(k, raising=False)
    load_env_file(str(env))
    assert os.environ["IDTEST_A"] == "1" and os.environ["IDTEST_B"] == "quoted value" and os.environ["IDTEST_C"] == "x=y"
    assert os.environ["IDTEST_KEEP"] == "from-env"            # 已有的环境变量优先
    load_env_file(str(tmp_path / "missing.env"))
    for k in ("IDTEST_A", "IDTEST_B", "IDTEST_C"):
        monkeypatch.delenv(k, raising=False)


def test_backup_is_consistent_while_writes_continue(tmp_path):
    app = make_app(tmp_path)
    admin = add_user(app, "admin", "admin")
    import_text(app, admin, tmp_path, "a.csv", "n\n" + "\n".join(map(str, range(5000))) + "\n", {"name": "nums"})
    stop = threading.Event()

    def writer():
        i = 0
        while not stop.is_set():
            app.audit(admin, "noise", "", {"i": i})
            i += 1
    t = threading.Thread(target=writer)
    t.start()
    try:
        paths = [backup.create_backup(app, str(tmp_path / ("b%d.zip" % i))) for i in range(3)]
    finally:
        stop.set()
        t.join()
    import zipfile
    for p in paths:
        out = tmp_path / ("x-" + os.path.basename(p))
        with zipfile.ZipFile(p) as zf:
            zf.extractall(out)
        for name in ("meta.db", "data.db"):
            c = sqlite3.connect(str(out / name))
            assert c.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
            c.close()
        c = sqlite3.connect(str(out / "data.db"))
        assert c.execute("SELECT count(*) FROM nums").fetchone()[0] == 5000
        c.close()
    assert os.listdir(app.tmp_dir) == []


def test_restore_rejects_backup_without_admin_or_from_the_future(tmp_path):
    import zipfile
    app = make_app(tmp_path)
    add_user(app, "admin", "admin")
    good = backup.create_backup(app, str(tmp_path / "good.zip"))

    def rebuild(mutate, name):
        work = tmp_path / name
        with zipfile.ZipFile(good) as zf:
            zf.extractall(work)
        c = sqlite3.connect(str(work / "meta.db"))
        mutate(c)
        c.commit()
        c.close()
        out = str(tmp_path / (name + ".zip"))
        with zipfile.ZipFile(out, "w") as zf:
            for n in ("manifest.json", "meta.db", "data.db"):
                zf.write(work / n, n)
        return out
    for mutate, name in ((lambda c: c.execute("UPDATE users SET active = 0"), "noadmin"), (lambda c: c.execute("PRAGMA user_version = 50"), "future"),
                         (lambda c: c.execute("DROP TABLE users"), "nousers")):
        with pytest.raises(AppError) as e:
            backup.restore_backup(app, rebuild(mutate, name))
        assert e.value.code == "backup_invalid", name
    with app.meta() as m:
        assert m.execute("SELECT count(*) FROM users WHERE active = 1").fetchone()[0] == 1     # 现有数据没被动过
    assert backup.restore_backup(app, good)["schema_version"] == dbm.SCHEMA_VERSION
    assert os.listdir(app.tmp_dir) == []
