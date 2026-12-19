"""模糊测试（固定种子）：随机的图表规格、随机的文件内容、随机的请求体，只允许得到“干净的业务错误”，绝不允许 500 或未捕获的异常。"""
import io
import json
import os
import random
import threading
import zipfile

import pytest

from insightdesk import explore, importer, readers, xlsx
from insightdesk.errors import AppError

from conftest import import_text, write

SEED = int(os.environ.get("INSIGHTDESK_FUZZ_SEED", "0"))      # 换种子多跑几轮：INSIGHTDESK_FUZZ_SEED=7 pytest tests/test_fuzz.py

HOSTILE_COLS = ["d0", "m0", "k", "_idf_other", "x", "y", "c", "b", "select", 'quo"te', "<img src=x onerror=window.__xss=1>", "日付", "😀", "a b", "%s", ":p"]


@pytest.fixture
def weird(app, admin, tmp_path):
    """列名专门挑会和生成的 SQL 别名撞车的。"""
    rnd = random.Random(11)
    header = ",".join('"%s"' % c.replace('"', '""') for c in HOSTILE_COLS)
    rows = []
    for i in range(300):
        rows.append(",".join([str(rnd.randint(0, 9)), "%.2f" % rnd.uniform(-5, 5), rnd.choice("abc"), str(rnd.randint(0, 1)), str(i), "%.1f" % rnd.gauss(0, 1),
                              rnd.choice(["u", "v", ""]), str(rnd.randint(1, 3)), rnd.choice(["p", "q"]), "t%d" % (i % 4), '"<b>%d</b>"' % (i % 3),
                              "2024-%02d-%02d" % (rnd.randint(1, 12), rnd.randint(1, 28)), rnd.choice(["🙂", "🙃"]), str(rnd.random()), "100%", ":x"]))
    res = import_text(app, admin, tmp_path, "weird.csv", header + "\n" + "\n".join(rows) + "\n")
    return res["dataset_id"]


def test_columns_named_like_internal_aliases_do_not_confuse_generated_sql(app, admin, weird):
    src = {"type": "dataset", "id": weird}

    def run(q, chart="table", **extra):
        return explore.run_chart(app, admin, {"source": src, "query": q, "chart": dict({"type": chart}, **extra)}, "en", 500, 300)
    r = run({"dimensions": ["k"], "measures": [{"agg": "sum", "column": "m0"}, {"agg": "count", "column": "d0"}], "top_n": {"n": 2, "other": True}})
    assert len(r["table"]["rows"]) == 3 and r["table"]["rows"][-1][0] == "Other"
    assert sum(row[2] for row in r["table"]["rows"]) == 300
    r = run({"dimensions": ["d0", "_idf_other"], "measures": [{"agg": "avg", "column": "m0"}], "sort": {"by": "measure:0", "dir": "asc"}, "top_n": {"n": 1, "other": True}})
    assert r["table"]["rows"]
    r = run({"dimensions": ["d0"], "measures": [{"agg": "max", "column": "m0"}], "sort": {"by": "dim:0", "dir": "desc"}})
    assert [row[0] for row in r["table"]["rows"]] == sorted({row[0] for row in r["table"]["rows"]}, reverse=True)
    r = run({}, "scatter", x="x", y="y", color="c")
    assert len([e for e in r["scene"]["els"] if e["k"] == "circle"]) == 300
    r = run({}, "histogram", column="b")
    assert sum(row[2] for row in r["table"]["rows"]) == 300
    for col in HOSTILE_COLS:
        r = run({"dimensions": [col], "measures": [{"agg": "count"}], "filters": [{"column": col, "op": "not_null"}]}, "bar")
        assert r["scene"]["els"], col
        assert sum(row[1] for row in r["table"]["rows"]) <= 300
    r = run({"dimensions": [{"column": "日付", "bucket": "quarter"}, "😀"], "measures": [{"agg": "median", "column": "y"}]}, "heatmap")
    assert len(r["table"]["rows"]) == 8


def _random_spec(rnd, dataset_id):
    cols = HOSTILE_COLS * 3 + ["nope", None]
    junk = [None, "", 0, -1, 1.5, True, "x", [], {}, [1, "a"], {"a": 1}, "'; DROP TABLE weird; --", 10 ** 30, float("1e308"), "2024-01-01", "😀" * 50]

    def pick(options, p_junk=0.02):
        return rnd.choice(junk) if rnd.random() < p_junk else rnd.choice(options)

    def dim():
        d = {"column": pick(cols)}
        if rnd.random() < 0.3:
            d["bucket"] = pick(["day", "week", "month", "quarter", "year", "hour"])
        return d if rnd.random() < 0.8 else pick(cols)

    def measure():
        return {"agg": pick(["count", "count", "min", "max", "count_distinct", "sum", "avg", "median", "p95", "stddev", "mode"]), "column": pick(cols)}

    def flt():
        return {"column": pick(cols), "op": pick(["eq", "ne", "gt", "lt", "between", "in", "contains", "is_null", "relative", "is_true", "regex"]),
                "value": pick(junk + [3, "a", [1, 2], {"mode": "last", "n": 3, "unit": "day"}], 0)}
    q = {}
    if rnd.random() < 0.9:
        q["dimensions"] = [dim() for _ in range(rnd.randint(0, 3))]
    if rnd.random() < 0.9:
        q["measures"] = [measure() for _ in range(rnd.randint(0, 3))]
    if rnd.random() < 0.5:
        q["filters"] = [flt() for _ in range(rnd.randint(0, 3))]
    if rnd.random() < 0.3:
        q["sort"] = pick([{"by": "dim:0", "dir": "asc"}, {"by": "measure:0", "dir": "desc"}, {"by": "measure:9"}])
    if rnd.random() < 0.3:
        q["limit"] = pick([1, 10, 100000])
    if rnd.random() < 0.3:
        q["top_n"] = pick([{"n": 2, "other": True}, {"n": 1, "other": False}, {"n": 0}, {"n": 3, "dimension": 1}])
    chart = {"type": pick(list(explore.charts.CHART_TYPES), 0.05)}
    for key in ("x", "y", "color", "column"):
        if rnd.random() < 0.5:
            chart[key] = pick(cols)
    if rnd.random() < 0.3:
        chart["bins"] = pick([1, 5, 200])
    if rnd.random() < 0.3:
        chart["compare"] = pick([{"date_column": "日付", "mode": "last", "n": 7, "unit": "day", "anchor": "latest"}, {"date_column": "k"}, {"date_column": "日付", "unit": "eon"}])
    for key in ("stacked", "horizontal", "format"):
        if rnd.random() < 0.3:
            chart[key] = pick([True, False, "percent"])
    source = pick([{"type": "dataset", "id": dataset_id}] * 6 + [{"type": "sql", "sql": 'SELECT d0, m0, "日付" FROM weird'}, {"type": "sql", "sql": "SELECT"},
                                                                {"type": "query", "id": 99}, {"type": "dataset", "id": "1"}], 0.05)
    return {"source": source, "query": pick([q], 0.03), "chart": pick([chart], 0.03)}


def test_random_chart_specs_never_crash(app, admin, weird):
    rnd = random.Random(2024 + SEED)
    ok = errors = 0
    codes = set()
    for i in range(1500):
        spec = _random_spec(rnd, weird)
        try:
            out = explore.run_chart(app, admin, spec, rnd.choice(["zh", "ja", "en"]), rnd.choice([None, 300, 900, "x"]), rnd.choice([None, 200]))
            blob = json.dumps(out, allow_nan=False)                 # 结果必须是合法 JSON（没有 NaN / Infinity）
            assert "NaN" not in blob
            ok += 1
        except AppError as e:
            assert e.message("en") and e.status in (400, 404, 408), (spec, e.code)
            codes.add(e.code)
            errors += 1
    assert ok > 50 and errors > 300, (ok, errors)
    assert "internal" not in codes and "database_error" not in codes
    from insightdesk.sandbox import Sandbox
    assert Sandbox(app, admin).execute("SELECT count(*) FROM weird").rows == [[300]]


def test_random_bytes_as_every_file_format(app, admin, tmp_path):
    rnd = random.Random(7 + SEED)
    good_xlsx = xlsx.build_xlsx_bytes({"S": [["a", "b"], [1, "x"], [2, "y"]]})
    good_json = json.dumps([{"a": i, "b": {"c": "x" * (i % 5)}} for i in range(30)]).encode()
    good_csv = ("a,b,c\n" + "\n".join('%d,"q%d",2024-01-%02d' % (i, i, i % 28 + 1) for i in range(60)) + "\n").encode()
    imported = failed = 0
    for i in range(400):
        base, name = rnd.choice([(good_xlsx, "f.xlsx"), (good_json, "f.json"), (good_csv, "f.csv"), (good_json, "f.jsonl"), (good_csv, "f.tsv")])
        data = bytearray(base)
        mode = rnd.random()
        if mode < 0.35:                       # 随机翻转若干字节
            for _ in range(rnd.randint(1, 30)):
                data[rnd.randrange(len(data))] = rnd.randrange(256)
        elif mode < 0.55:                     # 截断
            data = data[: rnd.randrange(len(data))]
        elif mode < 0.7:                      # 纯随机
            data = bytearray(rnd.randbytes(rnd.randint(0, 3000)))
        elif mode < 0.85:                     # 插入控制字符、引号、超长行
            pos = rnd.randrange(len(data))
            data[pos:pos] = rnd.choice([b'"', b"\x00" * 50, b"\r\r\n", b"," * 3000, b"\xef\xbb\xbf", b"\xff\xfe", b'"' * 7, b"{[" * 200])
        p = write(tmp_path, "%d-%s" % (i, name), bytes(data), "wb")
        try:
            res = importer.import_file(app, admin, p, {"name": "fuzz %d" % i})
            assert res["rows"] >= 0
            imported += 1
        except AppError as e:
            assert e.code not in ("internal", "database_error"), (name, e.code, e.params)
            assert e.message("zh")
            failed += 1
    assert imported > 80 and failed > 80, (imported, failed)
    with app.meta() as m:
        n = m.execute("SELECT count(*) FROM datasets").fetchone()[0]
    with app.data() as d:
        tables = d.execute("SELECT count(*) FROM sqlite_master WHERE type = 'table'").fetchone()[0]
    assert n == imported and tables == imported + 1               # 失败的导入没有留下孤儿表


def test_xlsx_structural_fuzz(tmp_path):
    """随机改写 xlsx 包内的 XML 片段。"""
    rnd = random.Random(3 + SEED)
    base = xlsx.build_xlsx_bytes({"S": [["a", "b", "c"], [1, "x", 2.5], [2, "y", None]]})
    with zipfile.ZipFile(io.BytesIO(base)) as zf:
        members = {n: zf.read(n) for n in zf.namelist()}
    tokens = [b"<c", b"</c>", b"<v>", b"</v>", b'r="A1"', b't="s"', b's="1"', b"<row", b"<sheetData>", b"<si>", b"<t", b'numFmtId="14"', b"rId1"]
    repl = [b"", b"<c", b"<v>99999999999</v>", b'r="ZZZ999999999"', b't="zz"', b's="-1"', b's="99999999999999999999"', b"<row r='x'", b"&bogus;", b"<![CDATA[x]]>",
            b"\x00", b'r="A0"', b'r=""', b"<v>1e999</v>", b"<v>-5</v>", b"<v>nan</v>", b"<is><t>x</t></is>", b'numFmtId="abc"', b"rId404"]
    for i in range(300):
        m = dict(members)
        for _ in range(rnd.randint(1, 3)):
            name = rnd.choice(list(m))
            tok = rnd.choice(tokens)
            if tok in m[name]:
                m[name] = m[name].replace(tok, rnd.choice(repl), rnd.randint(1, 3))
        if rnd.random() < 0.15:
            del m[rnd.choice(list(m))]
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for n, data in m.items():
                zf.writestr(n, data)
        p = write(tmp_path, "s%d.xlsx" % i, buf.getvalue(), "wb")
        try:
            src = readers.open_source(p, "s.xlsx", {})
            rows = list(src.rows())
            assert len(rows) <= 3
        except AppError as e:
            assert e.code in ("xlsx_invalid", "xlsx_unsafe_xml", "empty_sheet", "too_many_columns", "xlsx_sheet_not_found", "empty_file"), e.code


def test_random_request_bodies_never_cause_500(server, clients, weird):
    rnd = random.Random(5 + SEED)
    junk = [None, "", 0, -1, 1.5, True, "x", [], {}, [1], {"a": 1}, "x" * 3000, {"$gt": ""}, "../../etc/passwd", "\x00", 2 ** 70, [[[]]], "<script>", "' OR 1=1 --"]
    fields = ["name", "sql", "spec", "tiles", "filters", "visibility", "params", "dashboard_id", "query_id", "op", "threshold", "frequency", "time_of_day",
              "timezone", "webhook_url", "username", "role", "active", "display_name", "lang", "password", "current_password", "new_password", "source",
              "format", "options", "columns", "mode", "dataset_id", "url", "site_name", "default_timezone", "week_start", "limit", "offset", "description",
              "table_name", "refresh_seconds", "interval_minutes", "weekday", "day_of_month", "save_html", "enabled", "width", "height", "default_lang"]
    from test_api_auth import concrete
    admin = clients["admin"]
    routes = [r for r in server.routes if r.method != "GET" and r.regex.pattern not in ("^/api/logout$", "^/api/admin/restore$", "^/api/me/password$", "^/api/login$")]
    statuses = {}
    for i in range(600):
        route = rnd.choice(routes)
        path = concrete(route).replace("999999", str(rnd.choice([1, 2, 999999])))
        body = {f: rnd.choice(junk) for f in rnd.sample(fields, rnd.randint(0, 8))}
        if route.raw:
            r = admin.request(route.method, path + "?filename=" + rnd.choice(["a.csv", "b.xlsx", "c.json", ""]), raw=rnd.randbytes(rnd.randint(0, 200)))
        else:
            r = admin.request(route.method, path, rnd.choice([body, body, body, junk[rnd.randrange(len(junk))]]))
        statuses[r.status] = statuses.get(r.status, 0) + 1
        assert r.status < 500, (route.method, path, body, r.body[:300])
        if r.status >= 400:
            assert r.json and r.json["code"] and r.json["error"], (path, r.body[:200])
    assert sum(statuses.values()) == 600 and statuses.get(400, 0) > 200, statuses
    assert admin.get("/api/me").status == 200


def test_concurrent_imports_queries_and_edits(app, users, tmp_path, weird):
    """导入（写）与查询（读）并发：读不被阻塞，写互相排队，最后数据一致。"""
    from insightdesk.sandbox import Sandbox
    admin = users["admin"]
    errors = []
    base = import_text(app, admin, tmp_path, "base.csv", "n\n1\n", {"name": "counter"})["dataset_id"]

    def appender(i):
        try:
            p = write(tmp_path, "app%d.csv" % i, "n\n" + "\n".join(str((i + 1) * 1000 + j) for j in range(500)) + "\n")
            importer.import_file(app, admin, p, {"mode": "append", "dataset_id": base})
        except Exception as e:      # noqa: BLE001
            errors.append(("append", repr(e)))

    def creator(i):
        try:
            import_text(app, admin, tmp_path, "new%d.csv" % i, "a\n1\n2\n", {"name": "same name"})      # 同名：表名自动加序号
        except Exception as e:      # noqa: BLE001
            errors.append(("create", repr(e)))

    def reader():
        try:
            for _ in range(30):
                n = Sandbox(app, admin).execute("SELECT count(*) FROM counter").rows[0][0]
                assert (n - 1) % 500 == 0, n                      # 永远看不到导入了一半的数据
                explore.run_chart(app, admin, {"source": {"type": "dataset", "id": weird}, "query": {"dimensions": ["k"], "measures": [{"agg": "count"}]},
                                               "chart": {"type": "bar"}}, "en")
        except Exception as e:      # noqa: BLE001
            errors.append(("read", repr(e)))
    threads = [threading.Thread(target=appender, args=(i,)) for i in range(6)] + [threading.Thread(target=creator, args=(i,)) for i in range(6)] + \
        [threading.Thread(target=reader) for _ in range(4)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert errors == []
    assert Sandbox(app, admin).execute("SELECT count(*), count(DISTINCT n) FROM counter").rows == [[3001, 3001]]
    with app.meta() as m:
        row = m.execute("SELECT row_count, version FROM datasets WHERE id = ?", (base,)).fetchone()
        names = sorted(r[0] for r in m.execute("SELECT table_name FROM datasets WHERE name = 'same name'"))
    assert tuple(row) == (3001, 7)
    assert names == ["same_name"] + ["same_name_%d" % i for i in range(2, 7)]
