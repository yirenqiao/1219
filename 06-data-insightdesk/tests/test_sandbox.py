"""SQL 沙箱：只读、权限、逃逸尝试、超时与资源上限。"""
import os
import sqlite3
import threading
import time

import pytest

from insightdesk import datasets
from insightdesk.errors import AppError
from insightdesk.sandbox import Sandbox, first_keyword

from conftest import import_text, make_app


@pytest.fixture
def world(app, users, tmp_path):
    """admin 的私有表 secret、对所有人共享的表 pub、只对编辑者共享的表 team。"""
    import_text(app, users["admin"], tmp_path, "secret.csv", "k,v\na,1\nb,2\n", {"name": "secret"})
    import_text(app, users["admin"], tmp_path, "pub.csv", "k,v\nx,10\ny,20\n", {"name": "pub", "visibility": "viewer"})
    import_text(app, users["admin"], tmp_path, "team.csv", "k\ntt\n", {"name": "team", "visibility": "editor"})
    return app


def run(app, principal, sql, params=None, **kw):
    return Sandbox(app, principal).execute(sql, params, **kw)


def denied(app, principal, sql, codes=("sql_readonly", "sql_table_denied", "sql_function_denied", "sql_single_statement", "sql_error")):
    with pytest.raises(AppError) as e:
        run(app, principal, sql)
    assert e.value.code in codes, (sql, e.value.code, e.value.params)
    return e.value


def test_basic_select_and_dataset_permissions(world, users):
    assert run(world, users["admin"], "SELECT v FROM secret ORDER BY 1").rows == [[1], [2]]
    assert run(world, users["viewer"], "SELECT sum(v) FROM pub").rows == [[30]]
    assert run(world, users["editor"], "SELECT k FROM team").rows == [["tt"]]
    for who, sql in [("viewer", "SELECT * FROM secret"), ("editor", "SELECT * FROM secret"), ("viewer", "SELECT * FROM team"),
                     ("viewer", "SELECT count(*) FROM secret"), ("viewer", "SELECT 1 FROM secret LIMIT 1"),
                     ("viewer", "SELECT (SELECT max(v) FROM secret)"), ("viewer", "SELECT * FROM pub WHERE EXISTS (SELECT 1 FROM secret)"),
                     ("viewer", "SELECT * FROM pub JOIN secret USING (k)"), ("viewer", 'SELECT * FROM "SECRET"'),
                     ("viewer", "SELECT * FROM main.secret"), ("viewer", "WITH s AS (SELECT * FROM secret) SELECT count(*) FROM s"),
                     ("viewer", "SELECT * FROM pub UNION ALL SELECT * FROM secret"),
                     ("viewer", "SELECT rowid FROM secret"), ("viewer", "SELECT typeof(v) FROM secret")]:
        assert denied(world, users[who], sql).code == "sql_table_denied", sql


@pytest.mark.parametrize("sql", [
    "INSERT INTO pub VALUES ('z', 1)", "UPDATE pub SET v = 0", "DELETE FROM pub", "DROP TABLE pub", "ALTER TABLE pub ADD COLUMN x",
    "CREATE TABLE t (a)", "CREATE TEMP TABLE t (a)", "CREATE VIEW v AS SELECT 1", "CREATE INDEX i ON pub(k)", "REPLACE INTO pub VALUES ('z', 1)",
    "CREATE TRIGGER tr AFTER INSERT ON pub BEGIN SELECT 1; END", "CREATE VIRTUAL TABLE vt USING fts5(x)",
    "ATTACH DATABASE ':memory:' AS m", "ATTACH DATABASE 'file:x?mode=memory' AS m", "DETACH DATABASE main",
    "PRAGMA table_info(pub)", "PRAGMA database_list", "PRAGMA writable_schema = 1", "PRAGMA query_only = OFF", "PRAGMA journal_mode = DELETE",
    "PRAGMA trusted_schema = ON", "pragma user_version = 5",
    "BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT s", "VACUUM", "ANALYZE", "REINDEX",
    "WITH x AS (SELECT 1) INSERT INTO pub SELECT 'q', 1 FROM x", "WITH x AS (SELECT 1) DELETE FROM pub",
    "SELECT 1; DROP TABLE pub", "SELECT 1; SELECT 2", ";;DROP TABLE pub", "/* c */ DELETE FROM pub", "-- c\nUPDATE pub SET v = 1",
    "EXPLAIN DELETE FROM pub", "SELECT * FROM pub; --\nDELETE FROM pub",
])
def test_writes_and_control_statements_are_rejected_even_for_admin(world, users, sql):
    denied(world, users["admin"], sql)
    assert run(world, users["admin"], "SELECT count(*), sum(v) FROM pub").rows == [[2, 30]]


def test_attach_and_vacuum_into_cannot_create_or_read_files(world, users, tmp_path):
    target = tmp_path / "stolen.db"
    for sql in ["ATTACH DATABASE '%s' AS x" % target, "VACUUM INTO '%s'" % target, "VACUUM main INTO '%s'" % target,
                "ATTACH DATABASE '%s' AS meta" % world.meta_path]:
        denied(world, users["admin"], sql)
    assert not target.exists()


@pytest.mark.parametrize("sql", [
    "SELECT * FROM sqlite_master", "SELECT * FROM sqlite_schema", "SELECT count(*) FROM sqlite_master", "SELECT sql FROM main.sqlite_master",
    "SELECT * FROM sqlite_temp_master", "SELECT * FROM temp.sqlite_master", "SELECT * FROM pragma_table_info('secret')",
    "SELECT * FROM pragma_database_list", "SELECT * FROM pragma_table_list", "SELECT name FROM pragma_function_list",
    "SELECT * FROM dbstat", "SELECT count(*) FROM dbstat", "SELECT * FROM sqlite_dbpage", "SELECT * FROM _insightdesk_internal",
    "SELECT * FROM users", "SELECT password_hash FROM users", "SELECT * FROM sessions", "SELECT count(*) FROM sessions",
    "SELECT * FROM audit", "SELECT * FROM main.users", "SELECT * FROM sqlite_stat1", "SELECT * FROM sqlite_sequence",
])
def test_internal_and_application_tables_are_unreachable(world, users, sql):
    for who in ("admin", "viewer"):
        denied(world, users[who], sql, ("sql_table_denied", "sql_readonly", "sql_error"))


@pytest.mark.parametrize("sql", [
    "SELECT load_extension('/tmp/evil.so')", "SELECT load_extension('evil', 'init')", "SELECT readfile('/etc/passwd')",
    "SELECT writefile('/tmp/x', 'y')", "SELECT edit('x')", "SELECT fts3_tokenizer('simple')",
])
def test_dangerous_functions_are_blocked(world, users, sql):
    denied(world, users["admin"], sql, ("sql_function_denied", "sql_error"))


def test_ctes_subqueries_window_functions_and_json_work(world, users):
    v = users["viewer"]
    assert run(world, v, "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 5) SELECT sum(x), count(*) FROM c").rows == [[15, 5]]
    assert run(world, v, "WITH t AS (SELECT k, v FROM pub) SELECT count(*) FROM t").rows == [[2]]
    assert run(world, v, "SELECT k, sum(v) OVER (ORDER BY k) FROM pub").rows == [["x", 10], ["y", 30]]
    assert run(world, v, "SELECT a.k, b.k FROM pub a JOIN pub b ON a.v < b.v").rows == [["x", "y"]]
    assert run(world, v, "VALUES (1, 'a'), (2, 'b')").rows == [[1, "a"], [2, "b"]]
    assert run(world, v, "SELECT json_extract('{\"a\": [1, 2]}', '$.a[1]'), upper('x'), date('2024-01-31', '+1 month')").rows == [[2, "X", "2024-03-02"]]
    assert run(world, v, "select K from PUB order by 1 limit 1").rows == [["x"]]
    assert run(world, v, "  -- leading comment\n /* and block */ SELECT 1").rows == [[1]]
    assert run(world, v, "SELECT 1;").rows == [[1]]


def test_cte_named_like_a_forbidden_table_does_not_grant_access(world, users):
    v = users["viewer"]
    assert run(world, v, "WITH secret AS (SELECT 1 AS n) SELECT n FROM secret").rows == [[1]]     # 自己定义的 CTE，没有读真表
    denied(world, v, "WITH s AS (SELECT 1) SELECT count(*) FROM secret")
    denied(world, v, "WITH pub2 AS (SELECT * FROM secret) SELECT * FROM pub2")


def test_views_require_access_to_underlying_tables(world, users):
    admin, viewer = users["admin"], users["viewer"]
    view = datasets.save_view(world, admin, {"name": "leaky", "sql": "SELECT k, v FROM secret", "visibility": "viewer"})
    assert run(world, admin, "SELECT count(*) FROM leaky").rows == [[2]]
    for sql in ("SELECT * FROM leaky", "SELECT count(*) FROM leaky", "SELECT k FROM leaky LIMIT 1"):
        assert denied(world, viewer, sql).code == "sql_table_denied"      # 视图共享了，但底层表没有共享
    with pytest.raises(AppError):
        datasets.dataset_rows(world, viewer, view["id"])
    ok = datasets.save_view(world, admin, {"name": "fine", "sql": "SELECT k, v * 2 AS dbl FROM pub", "visibility": "viewer"})
    assert run(world, viewer, "SELECT dbl FROM fine ORDER BY 1").rows == [[20], [40]]
    assert datasets.dataset_rows(world, viewer, ok["id"])["rows"] == [["x", 20], ["y", 40]]


def test_view_creation_cannot_smuggle_statements_or_forbidden_tables(world, users):
    editor = users["editor"]
    for sql in ["SELECT 1 AS a; DROP TABLE pub", "DROP TABLE pub", "SELECT * FROM secret", "SELECT 1 AS a) UNION SELECT k FROM (SELECT k FROM secret",
                "SELECT * FROM users", "SELECT 1 AS a /*", "SELECT * FROM sqlite_master",
                "SELECT 1 AS a; ATTACH ':memory:' AS x", "", "   ", None, "INSERT INTO pub VALUES ('q', 1) RETURNING k"]:
        with pytest.raises(AppError):
            datasets.save_view(world, editor, {"name": "evil", "sql": sql})
    with world.data() as d:
        assert [r[0] for r in d.execute("SELECT name FROM sqlite_master WHERE type = 'view'")] == []
    assert run(world, users["admin"], "SELECT count(*) FROM pub").rows == [[2]]
    v = datasets.save_view(world, editor, {"name": "mine", "sql": "SELECT k AS key FROM pub -- comment at the end"})
    with pytest.raises(AppError) as e:
        datasets.save_view(world, editor, {"name": "mine", "sql": "SELECT key FROM mine"}, v["id"])
    assert e.value.code == "view_self_reference"
    with pytest.raises(AppError):
        datasets.save_view(world, users["viewer"], {"name": "v", "sql": "SELECT 1 AS a"})


@pytest.mark.parametrize("sql", [
    "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c",
    "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c ORDER BY x DESC",
    "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 3000) SELECT count(*) FROM c a, c b, c d",
    "WITH RECURSIVE c(x) AS (SELECT randomblob(1000) UNION ALL SELECT randomblob(1000) FROM c) SELECT count(DISTINCT x) FROM c",
    "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT median(x) FROM c",
])
def test_runaway_queries_hit_the_timeout(world, users, sql):
    t0 = time.monotonic()
    with pytest.raises(AppError) as e:
        run(world, users["viewer"], sql, timeout=0.4)
    assert e.value.code == "query_timeout"
    assert time.monotonic() - t0 < 5


def test_huge_cross_join_on_real_table_times_out(world, users, tmp_path):
    import_text(world, users["admin"], tmp_path, "n.csv", "n\n" + "\n".join(str(i) for i in range(3000)) + "\n", {"name": "nums"})
    with pytest.raises(AppError) as e:
        run(world, users["admin"], "SELECT count(*) FROM nums a, nums b, nums c WHERE a.n + b.n + c.n = -1", timeout=0.4)
    assert e.value.code == "query_timeout"
    assert run(world, users["admin"], "SELECT count(*) FROM nums").rows == [[3000]]      # 之后仍然可用


@pytest.mark.parametrize("sql", [
    "SELECT zeroblob(2000000000)", "SELECT hex(zeroblob(60000000))", "SELECT replace(hex(zeroblob(1000000)), '0', hex(zeroblob(100)))",
    "SELECT group_concat(hex(randomblob(500000))) FROM (WITH RECURSIVE c(x) AS "
    "(SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 200) SELECT x FROM c)",
])
def test_memory_bombs_are_capped(world, users, sql):
    with pytest.raises(AppError) as e:
        run(world, users["viewer"], sql, timeout=5)
    assert e.value.code in ("sql_error", "query_timeout")


def test_oversized_printf_is_harmless(world, users):
    assert run(world, users["viewer"], "SELECT length(printf('%.*c', 2000000000, 'x'))").rows == [[None]]


def test_row_and_size_limits_and_pagination(world, users):
    big = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 2500) SELECT x FROM c"
    r = run(world, users["viewer"], big, limit=1000)
    assert len(r.rows) == 1000 and r.has_more and r.rows[0] == [1]
    r = run(world, users["viewer"], big, limit=1000, offset=2000)
    assert [r.rows[0], r.rows[-1]] == [[2001], [2500]] and not r.has_more
    assert run(world, users["viewer"], big, limit=10, offset=99999).rows == []
    wide = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 400) SELECT hex(zeroblob(400000)) FROM c"
    r = run(world, users["viewer"], wide, limit=1000)
    assert r.truncated and r.has_more and len(r.rows) < 400                 # 结果总字节数有上限
    assert len(r.rows[0][0]) <= 100001                                      # 单元格也会被截短


def test_values_are_json_safe(world, users):
    import json
    r = run(world, users["viewer"], "SELECT 1e999, -1e999, x'00ff', 9223372036854775807, 0.1, NULL, '', zeroblob(100)").rows[0]
    assert r == ["Infinity", "-Infinity", "0x00ff", 9223372036854775807, 0.1, None, "", "0x" + "00" * 32 + "…"]
    json.dumps(r, allow_nan=False)


def test_params_named_positional_and_invalid(world, users):
    v = users["viewer"]
    assert run(world, v, "SELECT v FROM pub WHERE k = :k", {"k": "y", "unused": 1}).rows == [[20]]
    assert run(world, v, "SELECT ? + ?", [1, 2]).rows == [[3]]
    for sql, params in [("SELECT :a", {}), ("SELECT :a", None), ("SELECT ?", []), ("SELECT :a", {"a": [1]}), ("SELECT :a", {"a": {"x": 1}}),
                        ("SELECT :a", "abc"), ("SELECT :a", {"a": 2 ** 70}), ("SELECT ?, ?", [1])]:
        with pytest.raises(AppError) as e:
            run(world, v, sql, params)
        assert e.value.code == "sql_params", (sql, params)
    assert run(world, v, "SELECT :a", {"a": "'; DROP TABLE pub; --"}).rows == [["'; DROP TABLE pub; --"]]


@pytest.mark.parametrize("sql", ["", "   ", ";", "-- only a comment", "/* unterminated", None, 5, "SELECT 1\x00; DROP TABLE pub", "x" * 300000,
                                 "SELEC 1", "SELECT * FROM nope", "SELECT nope FROM pub", "SELECT 1 +", "(SELECT 1)"])
def test_garbage_input_is_a_clean_error(world, users, sql):
    with pytest.raises(AppError) as e:
        run(world, users["viewer"], sql)
    assert e.value.code in ("sql_empty", "sql_readonly", "sql_error", "sql_too_long", "sql_table_denied")


def test_first_keyword():
    assert first_keyword("  \n-- c\n/* d */ select 1") == "select"
    assert first_keyword("WITH x AS (") == "with"
    assert first_keyword("/* unterminated") == ""
    assert first_keyword(";;; DROP") == "drop"
    assert first_keyword("((SELECT 1))") == "select"
    assert first_keyword("123") == "1"


def test_sandbox_connection_is_physically_read_only(world, users):
    """即使绕过授权回调，连接本身也是只读的。"""
    sb = Sandbox(world, users["admin"])
    conn = sb._open(5, {"tables": set()})
    try:
        conn.set_authorizer(None)
        for sql in ("DELETE FROM pub", "CREATE TABLE x (a)", "ATTACH ':memory:' AS m"):
            with pytest.raises(sqlite3.Error):
                conn.execute(sql)
        with pytest.raises(sqlite3.Error):
            conn.execute("SELECT * FROM users")              # meta.db 根本不在这个连接里
    finally:
        conn.close()


def test_explain_goes_through_the_same_checks(world, users):
    plan = Sandbox(world, users["viewer"]).explain("SELECT * FROM pub WHERE k = 'x'")
    assert plan.rows and any("pub" in str(c) for row in plan.rows for c in row)
    with pytest.raises(AppError):
        Sandbox(world, users["viewer"]).explain("SELECT * FROM secret")
    with pytest.raises(AppError):
        Sandbox(world, users["viewer"]).explain("DELETE FROM pub")
    for bad in (None, 5, "", [], {}):          # 回归：非字符串的 sql 曾导致 500
        with pytest.raises(AppError) as e:
            Sandbox(world, users["viewer"]).explain(bad)
        assert e.value.code == "sql_empty"


def test_concurrent_queries_are_isolated(world, users):
    errors, results = [], []

    def work(i):
        try:
            who = users["viewer"] if i % 2 else users["admin"]
            if i % 2:
                try:
                    run(world, who, "SELECT * FROM secret")
                    errors.append("viewer read secret")
                except AppError:
                    pass
                results.append(run(world, who, "SELECT sum(v) FROM pub").rows[0][0])
            else:
                results.append(run(world, who, "SELECT sum(v) FROM secret").rows[0][0])
        except Exception as e:          # noqa: BLE001
            errors.append(repr(e))
    threads = [threading.Thread(target=work, args=(i,)) for i in range(24)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == [] and sorted(set(results)) == [3, 30]


def test_deleting_and_renaming_datasets(world, users, tmp_path):
    admin = users["admin"]
    with world.meta() as m:
        pub = m.execute("SELECT id FROM datasets WHERE table_name = 'pub'").fetchone()[0]
    datasets.save_view(world, admin, {"name": "dep", "sql": "SELECT k FROM pub"})
    for fn in (lambda: datasets.delete_dataset(world, admin, pub), lambda: datasets.update_dataset(world, admin, pub, {"table_name": "pub2"})):
        with pytest.raises(AppError) as e:
            fn()
        assert e.value.code == "dataset_in_use"
    with world.meta() as m:
        dep = m.execute("SELECT id FROM datasets WHERE table_name = 'dep'").fetchone()[0]
    datasets.delete_dataset(world, admin, dep)
    out = datasets.update_dataset(world, admin, pub, {"table_name": "renamed", "name": "新名字", "visibility": "private"})
    assert out["table_name"] == "renamed"
    assert run(world, admin, "SELECT count(*) FROM renamed").rows == [[2]]
    denied(world, admin, "SELECT * FROM pub")
    denied(world, users["viewer"], "SELECT * FROM renamed")
    for bad in ("sqlite_master", "1x", "a b", "secret", "", "x" * 80, 'a"b'):
        with pytest.raises(AppError):
            datasets.update_dataset(world, admin, pub, {"table_name": bad})
    datasets.delete_dataset(world, admin, pub)
    with world.data() as d:
        assert "renamed" not in [r[0] for r in d.execute("SELECT name FROM sqlite_master")]


def test_sandbox_does_not_leave_temp_files_in_data_dir(tmp_path):
    app = make_app(tmp_path)
    from conftest import add_user
    admin = add_user(app, "root", "admin")
    import_text(app, admin, tmp_path, "a.csv", "a\n1\n")
    before = set(os.listdir(app.data_dir))
    run(app, admin, "SELECT * FROM a ORDER BY 1")
    assert set(os.listdir(app.data_dir)) - before <= {"data.db-shm", "data.db-wal"}
