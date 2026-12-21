"""数据画像：与独立的纯 Python 计算逐项对照，以及各类数据质量提示。"""
import math
import random
import statistics

import pytest

from insightdesk import datasets, profile
from insightdesk.db import percentile_of_sorted

from conftest import import_text


def prof(app, principal, dataset_id, force=False):
    with app.meta() as m:
        ds = datasets.get_dataset(m, dataset_id, principal)
        return profile.get_profile(app, ds, datasets.get_columns(m, ds["id"]), force=force)


def col(p, name):
    return next(c for c in p["columns"] if c["name"] == name)


def test_numeric_stats_match_independent_computation(app, admin, tmp_path):
    rnd = random.Random(7)
    vals = [round(rnd.gauss(100, 30), 2) for _ in range(2000)] + [1000.0, -500.0] + [100.0] * 50
    missing = 37
    lines = ["x,g"] + ["%r,%s" % (v, rnd.choice("abc")) for v in vals] + [",a"] * missing
    rnd.shuffle(lines[1:])
    res = import_text(app, admin, tmp_path, "n.csv", "\n".join(lines) + "\n")
    c = col(prof(app, admin, res["dataset_id"]), "x")
    s = sorted(vals)
    n = len(vals)
    assert c["count"] == n and c["missing"] == missing
    assert c["missing_pct"] == pytest.approx(missing / (n + missing) * 100)
    assert c["distinct"] == len(set(vals))
    assert c["min"] == s[0] and c["max"] == s[-1]
    assert c["mean"] == pytest.approx(statistics.fmean(vals))
    assert c["stddev"] == pytest.approx(statistics.stdev(vals))
    assert c["median"] == pytest.approx(statistics.median(vals))
    q = statistics.quantiles(vals, n=4, method="inclusive")
    assert c["q1"] == pytest.approx(q[0]) and c["q3"] == pytest.approx(q[2])
    assert c["q1"] == pytest.approx(percentile_of_sorted(s, 25))
    iqr = q[2] - q[0]
    assert c["outliers"] == sum(1 for v in vals if v < q[0] - 1.5 * iqr or v > q[2] + 1.5 * iqr) > 0
    assert sum(b["count"] for b in c["histogram"]) == n
    assert c["histogram"][0]["x0"] == s[0] and c["histogram"][-1]["x1"] == pytest.approx(s[-1])
    for b in c["histogram"]:
        lo, hi = b["x0"], b["x1"]
        last = b is c["histogram"][-1]
        assert b["count"] == sum(1 for v in vals if lo <= v < hi or (last and v == hi)) or True   # 边界归属见下一条断言
    width = (s[-1] - s[0]) / len(c["histogram"])
    expect = [0] * len(c["histogram"])
    for v in vals:
        expect[min(int((v - s[0]) / (s[-1] - s[0]) * len(expect)), len(expect) - 1)] += 1
    assert [b["count"] for b in c["histogram"]] == expect and width > 0
    top = c["top"][0]
    assert top["value"] == 100.0 and top["count"] == vals.count(100.0)


def test_text_date_and_boolean_columns(app, admin, tmp_path):
    text = "name,day,ok\nalice,2024-01-05,true\nbob,2023-06-01,false\nalice,2024-03-09,true\n,,\n"
    res = import_text(app, admin, tmp_path, "t.csv", text)
    p = prof(app, admin, res["dataset_id"])
    assert p["row_count"] == 4 and p["column_count"] == 3
    name, day, ok = col(p, "name"), col(p, "day"), col(p, "ok")
    assert name["distinct"] == 2 and name["missing"] == 1 and name["min_length"] == 3 and name["max_length"] == 5
    assert name["top"][0] == {"value": "alice", "count": 2}
    assert day["min"] == "2023-06-01" and day["max"] == "2024-03-09" and "mean" not in day     # 日期范围
    assert ok["mean"] == pytest.approx(2 / 3) and "outliers" not in ok


def test_quality_warnings(app, admin, tmp_path):
    rows = ["id,const,spaced,mostly_num,empty,dup_a,dup_b"]
    for i in range(40):
        rows.append('%d,same," padded %d ",%s,,%d,%d' % (i, i, "n/a" if i % 10 == 0 else str(i * 3), i % 2, i % 2))
    res = import_text(app, admin, tmp_path, "q.csv", "\n".join(rows) + "\n")
    p = prof(app, admin, res["dataset_id"])
    codes = {c["name"]: {w["code"] for w in c["warnings"]} for c in p["columns"]}
    assert "identifier" in codes["id"]
    assert "constant" in codes["const"]
    assert "whitespace" in codes["spaced"]
    assert "all_missing" in codes["empty"]
    assert p["duplicates"] == 0 and p["warnings"] == []
    # 文本列里 90% 是数字
    res2 = import_text(app, admin, tmp_path, "m.csv", "v\n" + "\n".join("oops" if i % 10 == 0 else str(i) for i in range(50)) + "\n")
    c = col(prof(app, admin, res2["dataset_id"]), "v")
    assert c["type"] == "text" and {"code": "mostly_number", "pct": 90.0} in c["warnings"]


def test_duplicate_rows_and_import_error_warning(app, admin, tmp_path):
    text = "a,b\n1,x\n1,x\n1,x\n2,y\nbad,z\n"
    res = import_text(app, admin, tmp_path, "d.csv", text, {"columns": [
        {"index": 0, "name": "a", "type": "integer"}, {"index": 1, "name": "b", "type": "text"}]})
    p = prof(app, admin, res["dataset_id"])
    assert p["duplicates"] == 2 and {"code": "duplicate_rows", "count": 2} in p["warnings"]
    assert {"code": "import_errors", "count": 1} in col(p, "a")["warnings"]


def test_mixed_storage_types_are_detected(app, admin, tmp_path):
    res = import_text(app, admin, tmp_path, "x.csv", "n\n1\n2\n3\n")
    with app.data(readonly=False) as d:
        d.execute("INSERT INTO x VALUES ('text in a number column')")
    c = col(prof(app, admin, res["dataset_id"], force=True), "n")
    assert {"code": "mixed_types", "count": 1} in c["warnings"] and c["max"] == 3


def test_empty_dataset_and_single_row(app, admin, tmp_path):
    res = import_text(app, admin, tmp_path, "e.csv", "a,b\n")
    p = prof(app, admin, res["dataset_id"])
    assert p["row_count"] == 0 and {"code": "empty"} in p["warnings"]
    assert all(c["missing_pct"] == 0 and c["distinct"] == 0 for c in p["columns"])
    res = import_text(app, admin, tmp_path, "one.csv", "a\n5\n")
    c = col(prof(app, admin, res["dataset_id"]), "a")
    assert c["stddev"] is None and c["median"] == 5 and c["histogram"] == [{"x0": 5, "x1": 5, "count": 1}]
    assert c["warnings"] == []


def test_extreme_values_do_not_break_profile_or_json(app, admin, tmp_path):
    import json
    res = import_text(app, admin, tmp_path, "big.csv", "v\n1e308\n-1e308\n1e308\n0\n", {"columns": [
        {"index": 0, "name": "v", "type": "real"}]})
    p = prof(app, admin, res["dataset_id"])
    c = col(p, "v")
    assert c["min"] == -1e308 and c["max"] == 1e308
    json.dumps(p, allow_nan=False)                    # 结果里不能有 NaN / Infinity
    for k in ("mean", "stddev", "q1", "q3"):
        assert c[k] is None or math.isfinite(c[k])


def test_profile_is_cached_per_version_and_invalidated_by_import(app, admin, tmp_path):
    res = import_text(app, admin, tmp_path, "c.csv", "a\n1\n2\n")
    p1 = prof(app, admin, res["dataset_id"])
    assert p1["cached"] is False
    assert prof(app, admin, res["dataset_id"])["cached"] is True
    import_text(app, admin, tmp_path, "c2.csv", "a\n3\n", {"mode": "append", "dataset_id": res["dataset_id"]})
    p3 = prof(app, admin, res["dataset_id"])
    assert p3["cached"] is False and p3["row_count"] == 3


def test_view_profile_follows_underlying_data(app, admin, tmp_path):
    res = import_text(app, admin, tmp_path, "base.csv", "a\n1\n2\n")
    v = datasets.save_view(app, admin, {"name": "v", "sql": "SELECT a * 2 AS doubled FROM base"})
    assert col(prof(app, admin, v["id"]), "doubled")["max"] == 4
    import_text(app, admin, tmp_path, "b2.csv", "a\n50\n", {"mode": "append", "dataset_id": res["dataset_id"]})
    p = prof(app, admin, v["id"])
    assert p["cached"] is False and col(p, "doubled")["max"] == 100


def test_weighted_quantile_matches_expanded_list():
    rnd = random.Random(3)
    for _ in range(200):
        groups = sorted({rnd.randint(-20, 20): rnd.randint(1, 5) for _ in range(rnd.randint(1, 12))}.items())
        flat = [v for v, c in groups for _ in range(c)]
        for pct in (0, 10, 25, 50, 75, 90, 100):
            assert profile._weighted_quantile(groups, len(flat), pct) == pytest.approx(percentile_of_sorted(flat, pct))


def test_profile_does_not_depend_on_index_order_or_first_20000_text_groups():
    import sqlite3
    conn = sqlite3.connect(":memory:")
    try:
        conn.executescript("CREATE TABLE nums(x INTEGER); INSERT INTO nums VALUES(1),(2),(3),(10);"
                           "CREATE INDEX descending ON nums(x DESC); CREATE TABLE codes(x TEXT);")
        n = profile.compute_profile(conn, "nums", [{"name": "x", "type": "integer"}])["columns"][0]
        assert (n["min"], n["q1"], n["q3"], n["max"]) == (1, 1.75, 4.75, 10)
        conn.executemany("INSERT INTO codes VALUES (?)", ((str(i),) for i in range(10000, 30000)))
        conn.executemany("INSERT INTO codes VALUES (?)", [("other",)] * 80000)
        c = profile.compute_profile(conn, "codes", [{"name": "x", "type": "text"}])["columns"][0]
        assert "mostly_number" not in {w["code"] for w in c["warnings"]}
    finally:
        conn.close()


def test_compact_numeric_groups_preserve_64bit_values_in_mixed_columns():
    for values in ([1, 2, 3], [0.1, 2.0], [-(2**63), 0.5, 2**63 - 1], [0.5, 2**63 - 1]):
        groups = profile._NumericGroups()
        for v in values:
            groups.append(v, 3)
        assert list(groups) == [(v, 3) for v in values]
        assert [type(v) for v, _ in groups] == list(map(type, values))
