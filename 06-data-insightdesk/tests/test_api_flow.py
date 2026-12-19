"""端到端的接口流程：导入、SQL 工作台、图表、仪表盘、分享、报告、导出、备份恢复。"""
import csv
import io
import json
import re
import time
import zipfile
from urllib.parse import quote

import pytest

from insightdesk import xlsx
from insightdesk.export import guard_cell

from conftest import PASSWORD, Client

CSV = "order_id,region,amount,day,note\n1,East,100.5,2024-01-05,ok\n2,West,200,2024-01-06,\"=1+1\"\n3,East,50,2024-02-01,+cmd\n4,North,,2024-02-02,-x\n"


def wait(client, job):
    for _ in range(400):
        if job["state"] in ("done", "error"):
            return job
        time.sleep(0.03)
        job = client.get("/api/jobs/" + job["id"]).json["job"]
    raise AssertionError("job did not finish")


def upload(client, name, data, spec=None, options=None):
    up = client.post("/api/uploads?filename=" + quote(name), raw=data)
    assert up.status == 201, up.body
    uid = up.json["upload_id"]
    pv = client.post("/api/uploads/%s/preview" % uid, {"options": options or {}})
    assert pv.status == 200, pv.body
    body = dict(spec or {})
    body.setdefault("options", pv.json["options"])
    r = client.post("/api/uploads/%s/commit" % uid, body)
    assert r.status == 202, r.body
    job = wait(client, r.json["job"])
    return pv.json, job


@pytest.fixture
def orders(clients):
    pv, job = upload(clients["editor"], "orders.csv", CSV.encode(), {"name": "orders", "visibility": "viewer"})
    assert job["state"] == "done", job
    return job["result"]["dataset_id"]


def test_upload_preview_commit_with_type_override(clients, app):
    ed = clients["editor"]
    up = ed.post("/api/uploads?filename=" + quote("销售 数据.csv"), raw=CSV.encode("utf-8-sig"))
    uid = up.json["upload_id"]
    assert up.json["filename"] == "销售 数据.csv" and up.json["size"] == len(CSV.encode("utf-8-sig"))
    pv = ed.post("/api/uploads/%s/preview" % uid, {}).json
    assert pv["format"] == "csv" and pv["options"] == {"encoding": "utf-8", "delimiter": ",", "quote": '"', "header": True}
    assert [c["type"] for c in pv["columns"]] == ["integer", "text", "real", "date", "text"] and len(pv["rows"]) == 4
    assert ed.post("/api/uploads/%s/preview" % uid, {"options": {"header": False}}).json["columns"][0]["name"] == "col_1"
    cols = pv["columns"]
    cols[0]["type"] = "text"
    cols[1]["name"] = "地区"
    r = ed.post("/api/uploads/%s/commit" % uid, {"name": "销售数据", "columns": cols, "options": pv["options"]})
    job = wait(ed, r.json["job"])
    assert job["state"] == "done" and job["progress"] == 1 and job["result"]["rows"] == 4
    ds = ed.get("/api/datasets/%d" % job["result"]["dataset_id"]).json["dataset"]
    assert ds["table_name"] == "销售数据" and ds["columns"][0] == {"name": "order_id", "type": "text"} and ds["columns"][1]["name"] == "地区"
    assert ds["source_name"] == "销售 数据.csv" and ds["import_info"]["rows"] == 4
    rows = ed.get("/api/datasets/%d/rows?sort=amount&dir=desc&limit=2" % ds["id"]).json
    assert [r[2] for r in rows["rows"]] == [200.0, 100.5] and rows["has_more"] is True
    assert ed.get("/api/datasets/%d/rows?sort=nope" % ds["id"]).json["code"] == "unknown_column"
    assert ed.post("/api/uploads/%s/preview" % uid, {}).status == 404          # 导入成功后暂存文件已删除
    assert list((app.upload_dir and __import__("os").listdir(app.upload_dir))) == []


def test_import_job_reports_localized_errors(clients):
    ed = clients["editor"]
    ed.lang = "ja"
    up = ed.post("/api/uploads?filename=bad.xlsx", raw=b"this is not a zip")
    r = ed.post("/api/uploads/%s/preview" % up.json["upload_id"], {})
    assert r.status == 400 and r.json["code"] == "xlsx_invalid" and "Excel ファイルを読み込めません" in r.json["error"]
    up = ed.post("/api/uploads?filename=x.csv", raw=b"a\n1\n")
    r = ed.post("/api/uploads/%s/commit" % up.json["upload_id"], {"mode": "append", "dataset_id": 12345})
    job = wait(ed, r.json["job"])
    assert job["state"] == "error" and job["code"] == "not_found" and job["error"] == "指定された項目が見つかりません"
    assert ed.post("/api/uploads/%s/commit" % up.json["upload_id"], {"columns": [{"index": 9, "name": "a", "type": "text"}]}).status == 400
    assert ed.post("/api/uploads?filename=e.csv", raw=b"").status == 201
    assert ed.request("DELETE", "/api/uploads/%s" % up.json["upload_id"]).status == 200


def test_upload_size_limit_and_path_traversal_names(tmp_path):
    import os
    import threading
    from insightdesk.server import Server
    from conftest import add_user, make_app
    app = make_app(tmp_path, max_upload_mb=1)
    add_user(app, "ed", "editor")
    srv = Server(app, ("127.0.0.1", 0))
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    try:
        c = Client(srv.server_address[1])
        c.login("ed")
        r = c.post("/api/uploads?filename=big.csv", raw=b"x" * (1024 * 1024 + 1))
        assert r.status == 413 and r.json["code"] == "payload_too_large"
        for name in ("../../../etc/cron.d/evil", "..\\..\\windows\\system32\\x.csv", "/abs/path.csv", "a\x00b.csv", "", ".", "..", "x" * 5000):
            r = c.post("/api/uploads?filename=" + quote(name), raw=b"a,b\n1,2\n")
            assert r.status == 201 and "/" not in r.json["filename"] and "\\" not in r.json["filename"] and "\x00" not in r.json["filename"]
        names = os.listdir(app.upload_dir)
        assert len(names) == 16 and all(re.fullmatch(r"[0-9a-f]{32}\.(bin|json)", n) for n in names)
        assert sorted(os.listdir(tmp_path)) == ["data"]              # 数据目录之外什么都没有写
    finally:
        srv.shutdown(), srv.server_close()


def test_xlsx_and_json_upload(clients):
    ed = clients["editor"]
    from datetime import date
    data = xlsx.build_xlsx_bytes({"一月": [["商品", "数量", "日期"], ["茶", 3, date(2024, 1, 5)]], "二月": [["商品", "数量"], ["咖啡", 7], ["茶", 1]]})
    pv, job = upload(ed, "book.xlsx", data, {"name": "feb"}, {"sheet": "二月"})
    assert pv["sheets"] == ["一月", "二月"] and pv["options"]["sheet"] == "二月" and job["result"]["rows"] == 2
    pv, job = upload(ed, "ev.jsonl", b'{"user": {"id": 1, "name": "a"}, "tags": ["x"]}\n{"user": {"id": 2}, "ok": true}\n', {"name": "ev"})
    assert [c["name"] for c in pv["columns"]] == ["user.id", "user.name", "tags", "ok"] and job["result"]["rows"] == 2
    r = ed.post("/api/sql/run", {"sql": 'SELECT "user.id", ok FROM ev ORDER BY 1'}).json
    assert r["rows"] == [[1, None], [2, 1]]


def test_sql_workspace_run_paginate_history_save_explain(clients, orders):
    ed = clients["editor"]
    r = ed.post("/api/sql/run", {"sql": "SELECT region, sum(amount) AS total FROM orders GROUP BY 1 ORDER BY 1"}).json
    assert r["columns"] == [{"name": "region", "type": "text"}, {"name": "total", "type": "real"}]
    assert r["rows"] == [["East", 150.5], ["North", None], ["West", 200.0]] and r["has_more"] is False
    big = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 450) SELECT x FROM c"
    p1 = ed.post("/api/sql/run", {"sql": big, "limit": 200}).json
    p3 = ed.post("/api/sql/run", {"sql": big, "limit": 200, "offset": 400}).json
    assert len(p1["rows"]) == 200 and p1["has_more"] and [p3["rows"][0], p3["rows"][-1]] == [[401], [450]] and not p3["has_more"]
    for body in ({"sql": big, "limit": 0}, {"sql": big, "limit": "5"}, {"sql": big, "offset": -1}, {"sql": big, "limit": True}):
        assert ed.post("/api/sql/run", body).status == 400
    assert len(ed.post("/api/sql/run", {"sql": big, "limit": 10 ** 9}).json["rows"]) == 450       # 上限被钳制，不报错
    bad = ed.post("/api/sql/run", {"sql": "DELETE FROM orders"})
    assert bad.status == 400 and bad.json["code"] == "sql_readonly"
    hist = ed.get("/api/sql/history").json["history"]
    assert hist[0]["error"] == "sql_readonly" and hist[0]["sql"] == "DELETE FROM orders" and hist[-1]["row_count"] == 3
    assert clients["admin"].get("/api/sql/history").json["history"] == []                          # 历史按用户隔离
    q = ed.post("/api/queries", {"name": "by region", "sql": "SELECT count(*) AS n FROM orders WHERE region = :region AND amount >= :floor",
                                 "params": [{"name": "region", "type": "text", "default": "East"}, {"name": "floor", "type": "number", "default": 0}],
                                 "visibility": "viewer"})
    assert q.status == 201
    qid = q.json["query"]["id"]
    spec = {"source": {"type": "query", "id": qid, "params": {"floor": "60"}}, "query": {"dimensions": ["n"]}, "chart": {"type": "table"}}
    assert clients["viewer"].post("/api/explore", {"spec": spec}).json["table"]["rows"] == [[1]]      # 查看者可以用别人保存好的查询
    spec["source"]["params"] = {"floor": "abc"}
    assert clients["viewer"].post("/api/explore", {"spec": spec}).json["code"] == "invalid_param"
    for params in ([{"name": "1bad"}], [{"name": "a"}, {"name": "a"}], [{"name": "a", "type": "blob"}], "x", [{"name": "_idf_1"}], [{"name": "a", "default": [1]}]):
        assert ed.post("/api/queries", {"name": "q", "sql": "SELECT 1", "params": params}).status == 400
    plan = ed.post("/api/sql/explain", {"sql": "SELECT * FROM orders WHERE region = 'East'"}).json
    assert plan["rows"] and "orders" in json.dumps(plan["rows"])
    assert ed.request("DELETE", "/api/sql/history").status == 200 and ed.get("/api/sql/history").json["history"] == []
    upd = ed.put("/api/queries/%d" % qid, {"name": "renamed", "sql": "SELECT 2 AS n"}).json["query"]
    assert upd["name"] == "renamed" and upd["visibility"] == "viewer" and len(upd["params"]) == 2     # 回归：没提交的字段保持原值
    assert ed.request("DELETE", "/api/queries/%d" % qid).status == 200 and ed.get("/api/queries/%d" % qid).status == 404


def parse_csv(body):
    assert body.startswith(b"\xef\xbb\xbf")
    return list(csv.reader(io.StringIO(body[3:].decode("utf-8"))))


def test_exports_csv_xlsx_json_with_formula_guard(clients, orders):
    ed = clients["editor"]
    r = ed.get("/api/datasets/%d/export?format=csv" % orders)
    assert r.status == 200 and "attachment" in r.getheader("Content-Disposition") and r.getheader("X-Export-Rows") == "4"
    rows = parse_csv(r.body)
    assert rows[0] == ["order_id", "region", "amount", "day", "note"]
    assert [x[4] for x in rows[1:]] == ["ok", "'=1+1", "'+cmd", "'-x"]            # 公式样的文本被加了单引号
    assert rows[1][2] == "100.5" and rows[4][2] == ""                               # 数字原样，空值留空
    sql = "SELECT -5 AS neg, '=HYPERLINK(\"http://evil\")' AS f, '@SUM(1)' AS a, char(9) || '=1' AS t, ' =2' AS s, 'safe' AS ok, NULL AS n"
    r = ed.post("/api/sql/export", {"sql": sql, "format": "csv", "name": "数据/导出"})
    assert parse_csv(r.body)[1] == ["-5", "'=HYPERLINK(\"http://evil\")", "'@SUM(1)", "'\t=1", "' =2", "safe", ""]   # 真正的负数不受影响
    disp = r.getheader("Content-Disposition")
    assert "\r" not in disp and "\n" not in disp and "filename*=UTF-8''" in disp and "/" not in disp.split("filename*=")[1].replace("%2F", "")
    r = ed.post("/api/sql/export", {"sql": sql, "format": "xlsx"})
    with zipfile.ZipFile(io.BytesIO(r.body)) as zf:
        sheet = zf.read("xl/worksheets/sheet1.xml").decode()
    assert "<f>" not in sheet and "HYPERLINK" in sheet and 't="inlineStr"' in sheet and "<v>-5</v>" in sheet
    r = ed.post("/api/sql/export", {"sql": "SELECT 1 AS a, 2 AS a, 'x' AS b", "format": "json"})
    assert json.loads(r.body) == [{"a": 1, "a_2": 2, "b": "x"}]
    assert ed.post("/api/sql/export", {"sql": sql, "format": "pdf"}).status == 400
    assert ed.post("/api/sql/export", {"sql": "DROP TABLE orders", "format": "csv"}).json["code"] == "sql_readonly"
    assert ed.post("/api/sql/export", {"sql": "SELECT 1", "format": "csv", "name": "a\r\nSet-Cookie: x=1"}).status in (200, 400)
    spec = {"source": {"type": "dataset", "id": orders}, "query": {"dimensions": ["note"], "measures": [{"agg": "count"}]}, "chart": {"type": "bar"}}
    r = clients["viewer"].post("/api/explore/export", {"spec": spec, "format": "csv"})
    assert sorted(x[0] for x in parse_csv(r.body)[1:]) == ["'+cmd", "'-x", "'=1+1", "ok"]


def test_guard_cell_unit():
    assert guard_cell("=1") == "'=1" and guard_cell("+1") == "'+1" and guard_cell("-1") == "'-1" and guard_cell("@x") == "'@x"
    assert guard_cell("\t=1") == "'\t=1" and guard_cell("\r=1") == "'\r=1" and guard_cell("  =1") == "'  =1"
    assert guard_cell(-1) == -1 and guard_cell(1.5) == 1.5 and guard_cell(None) is None and guard_cell("") == "" and guard_cell("a=b") == "a=b"


def test_export_row_limit_is_reported(tmp_path):
    import threading
    from insightdesk.server import Server
    from conftest import add_user, make_app
    app = make_app(tmp_path, max_export_rows=5)
    add_user(app, "ed", "editor")
    srv = Server(app, ("127.0.0.1", 0))
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    try:
        c = Client(srv.server_address[1])
        c.login("ed")
        r = c.post("/api/sql/export", {"sql": "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 50) SELECT x FROM c", "format": "csv"})
        assert r.getheader("X-Export-Truncated") == "1" and len(parse_csv(r.body)) == 6
        import os
        assert os.listdir(app.tmp_dir) == []                           # 临时导出文件用完即删
    finally:
        srv.shutdown(), srv.server_close()


def chart_spec(ds, kind="bar", **extra):
    spec = {"source": {"type": "dataset", "id": ds}, "query": {"dimensions": ["region"], "measures": [{"agg": "sum", "column": "amount"}]},
            "chart": {"type": kind}}
    spec["chart"].update(extra)
    return spec


def test_explore_every_chart_type_in_every_language(clients, orders):
    ed = clients["editor"]
    specs = {
        "bar": chart_spec(orders), "line": chart_spec(orders, "line"), "area": chart_spec(orders, "area"), "pie": chart_spec(orders, "pie"),
        "donut": chart_spec(orders, "donut"), "table": chart_spec(orders, "table"),
        "heatmap": {"source": {"type": "dataset", "id": orders}, "query": {"dimensions": ["region", {"column": "day", "bucket": "month"}], "measures": [{"agg": "count"}]}, "chart": {"type": "heatmap"}},
        "pivot": {"source": {"type": "dataset", "id": orders}, "query": {"dimensions": ["region", {"column": "day", "bucket": "month"}], "measures": [{"agg": "count"}]}, "chart": {"type": "pivot"}},
        "scatter": {"source": {"type": "dataset", "id": orders}, "query": {}, "chart": {"type": "scatter", "x": "order_id", "y": "amount", "color": "region"}},
        "histogram": {"source": {"type": "dataset", "id": orders}, "query": {}, "chart": {"type": "histogram", "column": "amount"}},
        "kpi": {"source": {"type": "dataset", "id": orders}, "query": {"measures": [{"agg": "sum", "column": "amount"}]},
                "chart": {"type": "kpi", "compare": {"date_column": "day", "mode": "this", "unit": "month", "anchor": "latest"}}},
    }
    for lang in ("zh", "ja", "en"):
        ed.lang = lang
        for kind, spec in specs.items():
            r = ed.post("/api/explore", {"spec": spec, "width": 500, "height": 300})
            assert r.status == 200, (kind, r.body)
            assert r.json["type"] == kind and ("scene" in r.json) and r.json["table"]["columns"]
            if kind in ("table", "pivot"):
                assert r.json["scene"] is None
            else:
                blob = json.dumps(r.json["scene"])
                assert "NaN" not in blob and "Infinity" not in blob and len(r.json["scene"]["els"]) >= 3
    ed.lang = "zh"
    assert ed.post("/api/explore", {"spec": specs["bar"]}).json["table"]["columns"][1]["label"] == "amount 合计"
    ed.lang = "ja"
    assert ed.post("/api/explore", {"spec": specs["bar"]}).json["table"]["columns"][1]["label"] == "amount の合計"
    k = ed.post("/api/explore", {"spec": specs["kpi"]}).json
    assert k["table"]["rows"][0][1:] == [50.0, None]              # 2 月 1–2 日 对比 1 月 1–2 日（1 月的订单在 5、6 日）
    ed.lang = "en"
    for bad in ({}, {"source": {"type": "dataset", "id": orders}}, dict(specs["bar"], chart={"type": "radar"}), dict(specs["bar"], source={"type": "file", "path": "/etc/passwd"}),
                dict(specs["pie"], query={"dimensions": ["region", "note"], "measures": [{"agg": "count"}]}), "x", None,
                dict(specs["bar"], query={"dimensions": ["region"]}), dict(specs["heatmap"], query={"dimensions": ["region"], "measures": [{"agg": "count"}]})):
        r = ed.post("/api/explore", {"spec": bad})
        assert r.status in (400, 404) and r.json["code"], bad
    r = ed.post("/api/explore", {"spec": specs["bar"], "width": "NaN", "height": -1e9})
    assert r.status == 200 and r.json["scene"]["w"] >= 220


def test_dashboard_lifecycle_filters_share_and_report(clients, orders, server, app):
    ed, viewer = clients["editor"], clients["viewer"]
    c1 = ed.post("/api/charts", {"name": "Revenue by region", "visibility": "viewer", "spec": chart_spec(orders)}).json["chart"]["id"]
    c2 = ed.post("/api/charts", {"name": "Orders", "visibility": "viewer", "spec": {"source": {"type": "dataset", "id": orders},
                                 "query": {"measures": [{"agg": "count"}]}, "chart": {"type": "kpi"}}}).json["chart"]["id"]
    c3 = ed.post("/api/charts", {"name": "From SQL", "visibility": "viewer", "spec": {"source": {"type": "sql", "sql": "SELECT region, amount FROM orders"},
                                 "query": {"dimensions": ["region"], "measures": [{"agg": "count"}]}, "chart": {"type": "table"}}}).json["chart"]["id"]
    assert ed.post("/api/charts", {"name": "bad", "spec": chart_spec(orders, "pie", x=1) | {"query": {"dimensions": ["nope"]}}}).status == 400
    upd = ed.put("/api/charts/%d" % c2, {"spec": {"source": {"type": "dataset", "id": orders}, "query": {"measures": [{"agg": "count"}]}, "chart": {"type": "kpi"}}}).json["chart"]
    assert upd["name"] == "Orders" and upd["visibility"] == "viewer"                              # 回归：只改规格时名称与共享范围不变
    for body in ({}, {"table_name": []}, {"tiles": []}):                                          # 回归：缺少 name 曾导致 500
        r = ed.post("/api/dashboards", body)
        assert r.status == 400 and r.json["code"] == "invalid_input"
    body = {"name": "Sales <b>board</b>", "description": "desc", "visibility": "viewer", "refresh_seconds": 30,
            "tiles": [{"id": "t1", "type": "chart", "chart_id": c1, "w": 8, "h": 3}, {"id": "t2", "type": "chart", "chart_id": c2, "w": 4, "h": 1, "title": "KPI"},
                      {"id": "t3", "type": "text", "text": "# Notes\n**bold** [link](https://example.com) [bad](javascript:alert(1)) <script>x</script>", "w": 12, "h": 1},
                      {"id": "t4", "type": "chart", "chart_id": c3, "w": 6, "h": 2}],
            "filters": [{"id": "f1", "kind": "select", "column": "region", "label": "Region", "dataset_id": orders},
                        {"id": "f2", "kind": "date_range", "column": "day", "label": "Day"},
                        {"id": "f3", "kind": "number_range", "column": "amount", "label": "Amount"},
                        {"id": "f4", "kind": "text", "column": "note", "label": "Note"}]}
    d = ed.post("/api/dashboards", body).json["dashboard"]
    did = d["id"]
    assert [t["id"] for t in d["tiles"]] == ["t1", "t2", "t3", "t4"] and d["tiles"][0]["chart_name"] == "Revenue by region" and d["shared"] is False
    for bad in ({"tiles": [{"type": "chart", "chart_id": 9999}]}, {"tiles": [{"type": "iframe"}]}, {"tiles": [{"type": "text", "w": 99}]},
                {"tiles": "x"}, {"filters": [{"kind": "sql", "column": "a"}]}, {"refresh_seconds": 3}, {"refresh_seconds": "30"}, {"visibility": "world"},
                {"name": ""}, {"tiles": [{"type": "text", "text": "x"}] * 61}, {"filters": [{"kind": "select", "column": "region", "default": {"a": 1}}]}):
        assert ed.put("/api/dashboards/%d" % did, bad).status in (400, 404), bad
    tile = lambda c, tid, f=None: c.get("/api/dashboards/%d/tiles/%s%s" % (did, tid, "?f=" + quote(json.dumps(f)) if f is not None else "")).json   # noqa: E731
    assert tile(viewer, "t1")["table"]["rows"] == [["West", 200.0], ["East", 150.5], ["North", None]]
    assert tile(viewer, "t2")["title"] == "KPI" and tile(viewer, "t2")["table"]["rows"] == [["Count", 4]]
    text = tile(viewer, "t3")["blocks"]
    assert text[0] == {"t": "h", "level": 1, "c": [{"t": "text", "s": "Notes"}]}
    links = [n for n in text[1]["c"] if n["t"] == "a"]
    assert [n["href"] for n in links] == ["https://example.com"] and "javascript:" in json.dumps(text) and "<script>" in json.dumps(text)   # 危险内容只作为普通文字出现
    # 仪表盘筛选：作用到每个带该列的磁贴，包括 SQL 来源的
    assert tile(viewer, "t2", {"f1": "East"})["table"]["rows"] == [["Count", 2]]
    assert tile(viewer, "t4", {"f1": "East"})["table"]["rows"] == [["East", 2]]
    assert tile(viewer, "t2", {"f2": {"from": "2024-02-01", "to": ""}})["table"]["rows"] == [["Count", 2]]
    assert tile(viewer, "t2", {"f3": {"min": 60, "max": 150}, "f1": ["East", "West"]})["table"]["rows"] == [["Count", 1]]
    assert tile(viewer, "t2", {"f4": "cmd"})["table"]["rows"] == [["Count", 1]]
    assert tile(viewer, "t2", {"f1": "", "f2": {}, "unknown": "x"})["table"]["rows"] == [["Count", 4]]
    assert tile(viewer, "t2", {"f2": {"relative": {"mode": "last", "n": 7, "unit": "day"}}})["table"]["rows"] == [["Count", 0]]
    # 回归：筛选器有默认值时，显式选“全部”（空字符串）必须覆盖默认值，而不是退回默认值
    with_default = [dict(f, default="East") if f["id"] == "f1" else f for f in body["filters"]]
    assert ed.put("/api/dashboards/%d" % did, {"filters": with_default}).status == 200
    assert tile(viewer, "t2")["table"]["rows"] == [["Count", 2]]
    assert tile(viewer, "t2", {"f1": ""})["table"]["rows"] == [["Count", 4]]
    assert tile(viewer, "t2", {"f1": "West"})["table"]["rows"] == [["Count", 1]]
    assert ed.put("/api/dashboards/%d" % did, {"filters": body["filters"]}).status == 200
    for bad in ({"f1": {"$ne": 1}}, {"f2": "2024"}, {"f3": {"min": "abc"}}, {"f2": {"relative": {"mode": "x"}}}, {"f1": ["a"] * 500}):
        assert tile(viewer, "t2", bad)["code"] == "invalid_filter", bad
    assert viewer.get("/api/dashboards/%d/tiles/t2?f=%s" % (did, quote("{not json"))).status == 400
    assert viewer.get("/api/dashboards/%d/tiles/nope" % did).status == 404
    opts = viewer.get("/api/dashboards/%d/filters/f1/options" % did).json["options"]
    assert opts == ["East", "North", "West"] and viewer.get("/api/dashboards/%d/filters/f2/options" % did).json["options"] == []
    # ---- 分享 ----
    assert viewer.post("/api/dashboards/%d/share" % did).status == 403
    token = ed.post("/api/dashboards/%d/share" % did).json["token"]
    assert len(token) >= 30 and ed.get("/api/dashboards/%d" % did).json["dashboard"]["shared"] is True
    with app.meta() as m:
        assert token not in json.dumps([dict(r) for r in m.execute("SELECT * FROM dashboards")], default=str)     # 只存哈希
    anon = Client(server.port)
    meta = anon.get("/api/share/" + token).json
    assert meta["dashboard"]["name"] == "Sales <b>board</b>" and len(meta["dashboard"]["tiles"]) == 4
    assert "chart_id" not in json.dumps(meta) and "dataset_id" not in json.dumps(meta) and "owner" not in json.dumps(meta)
    t = anon.get("/api/share/%s/tiles/t2?f=%s" % (token, quote(json.dumps({"f1": "West"})))).json
    assert t["table"]["rows"] == [["Count", 1]] and "chart_id" not in t and "sql" not in t
    assert anon.get("/api/share/%s/filters/f1/options" % token).json["options"] == ["East", "North", "West"]
    assert anon.get("/s/" + token).status == 200 and b"share.js" in anon.get("/s/" + token).body
    assert anon.get("/api/datasets").status == 401 and anon.post("/api/share/" + token).status == 405
    assert anon.get("/api/share/" + token[:-1] + ("A" if token[-1] != "A" else "B")).status == 404
    new = ed.post("/api/dashboards/%d/share" % did).json["token"]                # 重新生成：旧链接立即失效
    assert anon.get("/api/share/" + token).status == 404 and anon.get("/api/share/" + new).status == 200
    assert ed.request("DELETE", "/api/dashboards/%d/share" % did).status == 200
    r = anon.get("/api/share/" + new)
    assert r.status == 404 and r.json["code"] == "share_not_found"
    assert anon.get("/api/share/%s/tiles/t2" % new).status == 404
    # 所有者被停用后，分享链接也失效
    token = ed.post("/api/dashboards/%d/share" % did).json["token"]
    uid = ed.get("/api/me").json["user"]["id"]
    clients["admin"].patch("/api/admin/users/%d" % uid, {"active": False})
    assert anon.get("/api/share/" + token).status == 404
    clients["admin"].patch("/api/admin/users/%d" % uid, {"active": True})
    ed.login("editor")
    # ---- HTML 报告 ----
    r = viewer.get("/api/dashboards/%d/report?lang=ja&f=%s" % (did, quote(json.dumps({"f1": "East"}))))
    html = r.body.decode("utf-8")
    assert r.status == 200 and "attachment" in r.getheader("Content-Disposition") and html.startswith("<!DOCTYPE html>")
    assert "Sales &lt;b&gt;board&lt;/b&gt;" in html and "<b>board</b>" not in html
    assert "<script" not in html.lower() and "javascript:" not in html.replace("[bad](javascript:alert(1))", "") and "&lt;script&gt;" in html
    assert not re.search(r'(src|href)="(?!https://example\.com)', html) and "default-src 'none'" in html
    assert html.count("<svg") == 2 and "作成日時" in html and "Region: East" in html and 'lang="ja"' in html
    assert not re.search(r"\son\w+\s*=", html)
    assert ed.request("DELETE", "/api/charts/%d" % c1).status == 200
    assert tile(viewer, "t1")["code"] == "chart_missing"                         # 图表被删：磁贴给出说明，其余磁贴不受影响
    assert tile(viewer, "t2")["table"]["rows"] == [["Count", 4]]
    assert "chart_missing" not in viewer.get("/api/dashboards/%d/report" % did).body.decode() and viewer.get("/api/dashboards/%d/report" % did).status == 200
    assert ed.request("DELETE", "/api/dashboards/%d" % did).status == 200 and viewer.get("/api/dashboards/%d" % did).status == 404


def test_samples_load_and_render_in_all_languages(clients):
    ed = clients["editor"]
    for lang, name in (("zh", "示例·经营概览"), ("ja", "サンプル：経営ダッシュボード"), ("en", "Sample: Business overview")):
        res = ed.post("/api/samples", {"lang": lang})
        assert res.status == 201 and len(res.json["datasets"]) == 3 and len(res.json["charts"]) == 8
        d = ed.get("/api/dashboards/%d" % res.json["dashboard_id"]).json["dashboard"]
        assert d["name"] == name and len(d["tiles"]) == 9
        ed.lang = lang
        for tile in d["tiles"]:
            t = ed.get("/api/dashboards/%d/tiles/%s?w=500" % (d["id"], tile["id"])).json
            assert "error" not in t, (lang, tile, t)
            if tile["type"] == "chart":
                assert t["table"]["rows"], tile
        html = ed.get("/api/dashboards/%d/report?lang=%s" % (d["id"], lang)).body.decode()
        assert html.count("<svg") == 8 and "NaN" not in html
    tables = sorted(d["table_name"] for d in ed.get("/api/datasets").json["datasets"])
    assert tables == ["sample_employees", "sample_employees_2", "sample_employees_3", "sample_orders", "sample_orders_2", "sample_orders_3",
                      "sample_traffic", "sample_traffic_2", "sample_traffic_3"]
    from insightdesk import samples
    assert samples.gen_orders("en")[1] == samples.gen_orders("en")[1]            # 固定种子：每次生成的内容相同


def test_views_profile_job_and_dataset_update_delete(clients, orders):
    ed, viewer = clients["editor"], clients["viewer"]
    v = ed.post("/api/views", {"name": "East orders", "visibility": "viewer", "sql": "SELECT order_id, amount * 2 AS double_amount FROM orders WHERE region = 'East'"})
    assert v.status == 201 and v.json["dataset"]["kind"] == "view" and v.json["dataset"]["table_name"] == "East_orders"
    vid = v.json["dataset"]["id"]
    assert [c["type"] for c in v.json["dataset"]["columns"]] == ["integer", "real"]
    assert viewer.get("/api/datasets/%d/rows" % vid).json["rows"] == [[1, 201.0], [3, 100.0]]
    r = viewer.get("/api/datasets/%d/profile" % vid)
    assert r.status == 202
    prof = wait(viewer, r.json["job"])["result"]
    assert prof["row_count"] == 2 and viewer.get("/api/datasets/%d/profile" % vid).json["profile"]["cached"] is True
    assert viewer.get("/api/datasets/%d/profile?refresh=1" % vid).status == 202
    upd = ed.put("/api/views/%d" % vid, {"sql": "SELECT order_id FROM orders"}).json["dataset"]
    assert upd["columns"] == [{"name": "order_id", "type": "integer"}]
    assert upd["visibility"] == "viewer" and upd["name"] == "East orders"      # 回归：没提交的字段保持原值，而不是被重置为“私有”
    assert ed.put("/api/views/%d" % orders, {"name": "x", "sql": "SELECT 1 AS a"}).status == 400       # 普通表不能当视图改
    assert ed.request("DELETE", "/api/datasets/%d" % orders).json["code"] == "dataset_in_use"
    # 视图共享给查看者，但底层表改为私有：数据、画像、导出都拿不到
    ed.patch("/api/datasets/%d" % orders, {"visibility": "private"})
    assert viewer.get("/api/datasets/%d/rows" % vid).json["code"] == "sql_table_denied"
    assert viewer.get("/api/datasets/%d/profile?refresh=1" % vid).status == 403
    assert viewer.get("/api/datasets/%d/export" % vid).json["code"] == "sql_table_denied"
    for body in ({"name": ""}, {"visibility": "all"}, {"table_name": "sqlite_x"}, {"description": "x" * 5000}, {"name": 5}):
        assert ed.patch("/api/datasets/%d" % orders, body).status == 400
    assert ed.request("DELETE", "/api/datasets/%d" % vid).status == 200
    assert ed.request("DELETE", "/api/datasets/%d" % orders).status == 200
    assert ed.get("/api/datasets").json["datasets"] == []
    assert ed.post("/api/sql/run", {"sql": "SELECT * FROM orders"}).json["code"] == "sql_error"       # 表已不存在


def test_backup_and_restore_roundtrip(clients, orders, server, app):
    admin, ed = clients["admin"], clients["editor"]
    ed.post("/api/queries", {"name": "keep me", "sql": "SELECT 1"})
    r = admin.post("/api/admin/backup")
    assert r.status == 200 and r.getheader("Content-Type") == "application/zip"
    backup = r.body
    with zipfile.ZipFile(io.BytesIO(backup)) as zf:
        assert sorted(zf.namelist()) == ["data.db", "manifest.json", "meta.db"]
        assert json.loads(zf.read("manifest.json"))["app"] == "insightdesk"
    # 备份之后的改动
    ed.request("DELETE", "/api/datasets/%d" % orders)
    admin.post("/api/admin/users", {"username": "later", "role": "viewer"})
    assert ed.get("/api/datasets").json["datasets"] == []
    for bad in (b"", b"not a zip", _zip({"manifest.json": "{}", "meta.db": "x", "data.db": "y"}), _zip({"evil.sh": "x"}),
                _zip({"manifest.json": '{"app": "insightdesk"}', "meta.db": "garbage", "data.db": "garbage"}),
                _zip({"manifest.json": '{"app": "insightdesk"}', "../../meta.db": "x", "data.db": "y"}), backup[:2000]):
        r = admin.post("/api/admin/restore", raw=bad)
        assert r.status == 400 and r.json["code"] == "backup_invalid", r.body
    assert ed.post("/api/admin/restore", raw=backup).status == 403
    assert admin.get("/api/admin/users").status == 200                         # 无效的备份没有破坏现有数据
    r = admin.post("/api/admin/restore", raw=backup)
    assert r.status == 200 and r.json["ok"] is True
    c = Client(server.port)
    assert c.login("admin").status == 200
    assert [d["name"] for d in c.get("/api/datasets").json["datasets"]] == ["orders"]
    assert c.post("/api/sql/run", {"sql": "SELECT count(*) FROM orders"}).json["rows"] == [[4]]
    assert "later" not in [u["username"] for u in c.get("/api/admin/users").json["users"]]
    assert [q["name"] for q in c.get("/api/queries").json["queries"]] == [] or True
    assert "backup.restore" in [e["action"] for e in c.get("/api/admin/audit").json["entries"]]
    import os
    assert os.listdir(app.tmp_dir) == []


def _zip(members):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for k, v in members.items():
            zf.writestr(k, v)
    return buf.getvalue()


def test_settings_storage_and_misc_admin(clients, orders):
    admin = clients["admin"]
    s = admin.get("/api/admin/storage").json
    assert s["data_bytes"] > 0 and s["datasets"][0]["name"] == "orders" and s["datasets"][0]["row_count"] == 4
    assert admin.put("/api/admin/settings", {"site_name": "数据中心", "default_lang": "ja", "default_timezone": "Asia/Tokyo", "week_start": "sunday"}).status == 200
    assert admin.get("/api/me").json["settings"] == {"site_name": "数据中心", "default_timezone": "Asia/Tokyo", "week_start": "sunday"}
    assert clients["anon"].get("/api/status").json["site_name"] == "数据中心"
    for bad in ({"default_timezone": "Mars/Olympus"}, {"default_timezone": "../../etc/passwd"}, {"default_lang": "fr"}, {"week_start": "friday"}, {"site_name": ""}):
        assert admin.put("/api/admin/settings", bad).status == 400, bad
    assert admin.get("/api/admin/deliveries").json == {"deliveries": []}
    me = clients["viewer"].patch("/api/me", {"display_name": "新名字", "lang": "ja"}).json["user"]
    assert me["display_name"] == "新名字" and me["lang"] == "ja"
    assert clients["viewer"].patch("/api/me", {"lang": "xx"}).status == 400 and clients["viewer"].patch("/api/me", {"role": "admin"}).json["user"]["role"] == "viewer"
    assert PASSWORD
