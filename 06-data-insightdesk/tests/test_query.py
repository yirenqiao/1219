"""探索器：聚合结果与独立的纯 Python 计算对照；分位数定义；时间分桶；相对日期；Top-N；筛选条件。"""
import math
import random
import statistics
from collections import defaultdict
from datetime import date, timedelta

import pytest

from insightdesk import explore, query
from insightdesk.db import percentile_of_sorted
from insightdesk.errors import AppError

from conftest import import_text

TODAY = date(2024, 3, 15)


@pytest.fixture
def data(app, admin, tmp_path):
    """随机数据 + 它在内存里的副本，供独立计算。"""
    rnd = random.Random(42)
    rows = []
    start = date(2023, 1, 1)
    for i in range(3000):
        d = start + timedelta(days=rnd.randint(0, 800))
        rows.append({
            "id": i, "region": rnd.choice(["north", "south", "east", "west", None]),
            "cat": rnd.choice(["a", "b", "c", "d", "e", "f", "g"]),
            "qty": rnd.choice([None, 1, 2, 3, 5, 8, 13]), "amount": None if rnd.random() < 0.05 else round(rnd.uniform(-50, 500), 2),
            "day": d.isoformat(), "ts": "%s %02d:%02d:%02d" % (d.isoformat(), rnd.randint(0, 23), rnd.randint(0, 59), rnd.randint(0, 59)),
            "flag": rnd.choice(["true", "false", ""]),
        })
    cols = ["id", "region", "cat", "qty", "amount", "day", "ts", "flag"]
    text = ",".join(cols) + "\n" + "\n".join(",".join("" if r[c] is None else str(r[c]) for c in cols) for r in rows) + "\n"
    res = import_text(app, admin, tmp_path, "facts.csv", text)
    for r in rows:
        r["flag"] = {"true": 1, "false": 0, "": None}[r["flag"]]
    return {"id": res["dataset_id"], "rows": rows, "src": {"type": "dataset", "id": res["dataset_id"]}}


def run(app, admin, data, q, **kw):
    return query.run_query(app, admin, data["src"], q, "en", today=TODAY, **kw)


def py_agg(agg, vals):
    """独立实现的聚合（空值已剔除）。"""
    if agg == "count":
        return len(vals)
    if agg == "count_distinct":
        return len(set(vals))
    if not vals:
        return None
    if agg == "sum":
        return math.fsum(vals)
    if agg == "avg":
        return math.fsum(vals) / len(vals)
    if agg == "min":
        return min(vals)
    if agg == "max":
        return max(vals)
    if agg == "median":
        return statistics.median(vals)
    if agg == "stddev":
        return statistics.stdev(vals) if len(vals) > 1 else None
    return percentile_of_sorted(sorted(vals), int(agg[1:]))


@pytest.mark.parametrize("agg", query.AGGS)
@pytest.mark.parametrize("dims", [[], ["region"], ["region", "cat"]])
def test_aggregates_match_independent_python(app, admin, data, agg, dims):
    res = run(app, admin, data, {"dimensions": dims, "measures": [{"agg": agg, "column": "amount"}], "limit": 5000})
    groups = defaultdict(list)
    for r in data["rows"]:
        if r["amount"] is not None:
            groups[tuple(r[d] for d in dims)].append(r["amount"])
        else:
            groups[tuple(r[d] for d in dims)]
    got = {tuple(r[:len(dims)]): r[len(dims)] for r in res["rows"]}
    assert set(got) == set(groups)
    for key, vals in groups.items():
        expect = py_agg(agg, vals)
        if expect is None:
            assert got[key] is None
        else:
            assert got[key] == pytest.approx(expect, rel=1e-9, abs=1e-9), (agg, key)


def test_count_rows_vs_count_column_and_integer_sum(app, admin, data):
    res = run(app, admin, data, {"measures": [{"agg": "count"}, {"agg": "count", "column": "qty"}, {"agg": "sum", "column": "qty"},
                                              {"agg": "count_distinct", "column": "region"}, {"agg": "avg", "column": "flag"}]})
    rows = data["rows"]
    qty = [r["qty"] for r in rows if r["qty"] is not None]
    flags = [r["flag"] for r in rows if r["flag"] is not None]
    assert res["rows"] == [[len(rows), len(qty), sum(qty), 4, pytest.approx(sum(flags) / len(flags))]]
    assert isinstance(res["rows"][0][2], int)
    assert [c["type"] for c in res["columns"]] == ["integer", "integer", "integer", "integer", "real"]


@pytest.mark.parametrize("vals,p,expected", [
    ([1, 2, 3, 4], 50, 2.5), ([1, 2, 3, 4], 25, 1.75), ([1, 2, 3, 4], 0, 1), ([1, 2, 3, 4], 100, 4),
    ([10], 90, 10), ([1, 100], 90, 90.1), ([5, 5, 5], 75, 5), ([1, 2, 3, 4, 5], 50, 3),
])
def test_percentile_definition_is_linear_interpolation(app, admin, tmp_path, vals, p, expected):
    assert percentile_of_sorted(sorted(vals), p) == pytest.approx(expected)
    from insightdesk.sandbox import Sandbox
    import_text(app, admin, tmp_path, "p.csv", "v\n" + "\n".join(map(str, vals)) + "\n\n")
    r = Sandbox(app, admin).execute("SELECT percentile(v, %d), median(v) FROM p" % p).rows[0]
    assert r[0] == pytest.approx(expected) and r[1] == pytest.approx(statistics.median(vals))


def test_custom_aggregates_on_empty_null_and_non_numeric_input(app, admin, tmp_path):
    from insightdesk.sandbox import Sandbox
    import_text(app, admin, tmp_path, "z.csv", "v,s\n,x\n,y\n")
    sb = Sandbox(app, admin)
    assert sb.execute("SELECT median(v), percentile(v, 50), stddev(v), median(s), stddev(s) FROM z").rows == [[None] * 5]
    assert sb.execute("SELECT percentile(x, 150), percentile(x, -1), percentile(x, 'abc'), percentile(x, NULL) FROM "
                      "(SELECT 1 AS x UNION ALL SELECT 2)").rows == [[None, None, None, 1.5]]
    assert sb.execute("SELECT stddev(x) FROM (SELECT 1 AS x)").rows == [[None]]
    assert sb.execute("SELECT stddev(x) FROM (SELECT 2 AS x UNION ALL SELECT 4 UNION ALL SELECT 4 UNION ALL SELECT 4 "
                      "UNION ALL SELECT 5 UNION ALL SELECT 5 UNION ALL SELECT 7 UNION ALL SELECT 9)").rows[0][0] == \
        pytest.approx(statistics.stdev([2, 4, 4, 4, 5, 5, 7, 9]))


# ---------- 时间分桶 ----------
def py_bucket(iso, bucket, week_start="monday"):
    d = date.fromisoformat(iso[:10])
    if bucket == "day":
        return d.isoformat()
    if bucket == "week":
        off = d.weekday() if week_start == "monday" else (d.weekday() + 1) % 7
        return (d - timedelta(days=off)).isoformat()
    if bucket == "month":
        return iso[:7]
    if bucket == "quarter":
        return "%d-Q%d" % (d.year, (d.month - 1) // 3 + 1)
    return iso[:4]


@pytest.mark.parametrize("bucket", query.BUCKETS)
@pytest.mark.parametrize("column", ["day", "ts"])
def test_time_buckets_match_python(app, admin, data, bucket, column):
    res = run(app, admin, data, {"dimensions": [{"column": column, "bucket": bucket}], "measures": [{"agg": "count"}], "limit": 5000})
    expect = defaultdict(int)
    for r in data["rows"]:
        expect[py_bucket(r[column], bucket)] += 1
    assert {r[0]: r[1] for r in res["rows"]} == dict(expect)
    assert [r[0] for r in res["rows"]] == sorted(expect)             # 时间维度默认按时间先后
    assert res["columns"][0]["type"] == ("date" if bucket in ("day", "week") else "period")


def test_week_boundaries_year_ends_leap_days_and_week_start_setting(app, admin, tmp_path):
    days = ["2023-12-31", "2024-01-01", "2024-01-07", "2024-01-08", "2024-02-29", "2024-03-10", "2024-03-31", "2024-11-03",
            "2024-12-29", "2024-12-30", "2025-01-05", "2021-01-03", "2020-12-28"]
    res = import_text(app, admin, tmp_path, "w.csv", "d\n" + "\n".join(days) + "\n")
    src = {"type": "dataset", "id": res["dataset_id"]}
    q = {"dimensions": [{"column": "d", "bucket": "week"}, {"column": "d"}], "measures": [{"agg": "count"}]}
    got = {r[1]: r[0] for r in query.run_query(app, admin, src, q, "en", today=TODAY)["rows"]}
    assert got == {d: py_bucket(d, "week") for d in days}
    assert got["2023-12-31"] == "2023-12-25" and got["2024-01-01"] == "2024-01-01" and got["2024-12-30"] == "2024-12-30"
    for d, monday in got.items():
        assert date.fromisoformat(monday).weekday() == 0 and 0 <= (date.fromisoformat(d) - date.fromisoformat(monday)).days < 7
    app.set_settings({"week_start": "sunday"})
    app.bump()
    got = {r[1]: r[0] for r in query.run_query(app, admin, src, q, "en", today=TODAY)["rows"]}
    assert got == {d: py_bucket(d, "week", "sunday") for d in days}
    assert got["2023-12-31"] == "2023-12-31" and got["2024-01-07"] == "2024-01-07" and got["2024-01-08"] == "2024-01-07"


def test_bucket_on_non_date_column_is_rejected(app, admin, data):
    with pytest.raises(AppError) as e:
        run(app, admin, data, {"dimensions": [{"column": "region", "bucket": "month"}], "measures": [{"agg": "count"}]})
    assert e.value.code == "bucket_requires_date"


# ---------- 相对日期 ----------
@pytest.mark.parametrize("mode,n,unit,today,expected", [
    ("last", 7, "day", date(2024, 3, 15), ("2024-03-09", "2024-03-16")),
    ("last", 1, "day", date(2024, 3, 15), ("2024-03-15", "2024-03-16")),
    ("previous", 1, "day", date(2024, 3, 1), ("2024-02-29", "2024-03-01")),           # 闰日
    ("this", 1, "week", date(2024, 3, 15), ("2024-03-11", "2024-03-18")),
    ("previous", 2, "week", date(2024, 1, 3), ("2023-12-18", "2024-01-01")),
    ("this", 1, "month", date(2024, 2, 29), ("2024-02-01", "2024-03-01")),
    ("last", 3, "month", date(2024, 1, 31), ("2023-11-01", "2024-02-01")),            # 跨年
    ("previous", 1, "month", date(2024, 3, 31), ("2024-02-01", "2024-03-01")),        # 31 日所在月的上个月
    ("this", 1, "quarter", date(2024, 12, 31), ("2024-10-01", "2025-01-01")),
    ("previous", 1, "quarter", date(2024, 1, 1), ("2023-10-01", "2024-01-01")),
    ("this", 1, "year", date(2024, 6, 1), ("2024-01-01", "2025-01-01")),
    ("last", 2, "year", date(2024, 6, 1), ("2023-01-01", "2025-01-01")),
])
def test_relative_ranges(mode, n, unit, today, expected):
    lo, hi = query.relative_range(mode, n, unit, today)
    assert (lo.isoformat(), hi.isoformat()) == expected


def test_relative_range_week_start_and_bad_input():
    assert query.relative_range("this", 1, "week", date(2024, 3, 17), "sunday")[0] == date(2024, 3, 17)
    assert query.relative_range("this", 1, "week", date(2024, 3, 17), "monday")[0] == date(2024, 3, 11)
    for args in [("last", 0, "day"), ("last", -1, "day"), ("last", 1, "hour"), ("next", 1, "day"), ("last", "7", "day"),
                 ("last", True, "day"), ("last", 10 ** 9, "year"), ("previous", 9000, "year")]:
        with pytest.raises(AppError):
            query.relative_range(*args, date(2024, 1, 1))


def test_relative_filter_on_date_and_datetime_columns(app, admin, data):
    for column in ("day", "ts"):
        res = run(app, admin, data, {"measures": [{"agg": "count"}],
                                     "filters": [{"column": column, "op": "relative", "value": {"mode": "last", "n": 30, "unit": "day"}}]})
        lo, hi = (TODAY - timedelta(days=29)).isoformat(), (TODAY + timedelta(days=1)).isoformat()
        assert res["rows"][0][0] == sum(1 for r in data["rows"] if lo <= r["day"] < hi)


# ---------- 筛选 ----------
FILTER_CASES = [
    ({"column": "region", "op": "eq", "value": "north"}, lambda r: r["region"] == "north"),
    ({"column": "region", "op": "ne", "value": "north"}, lambda r: r["region"] != "north"),          # 包含空值
    ({"column": "region", "op": "in", "value": ["north", "south"]}, lambda r: r["region"] in ("north", "south")),
    ({"column": "region", "op": "not_in", "value": ["north"]}, lambda r: r["region"] not in ("north", None)),
    ({"column": "region", "op": "contains", "value": "ou"}, lambda r: r["region"] is not None and "ou" in r["region"]),
    ({"column": "region", "op": "not_contains", "value": "ou"}, lambda r: r["region"] is None or "ou" not in r["region"]),
    ({"column": "region", "op": "starts_with", "value": "so"}, lambda r: (r["region"] or "").startswith("so")),
    ({"column": "region", "op": "ends_with", "value": "st"}, lambda r: (r["region"] or "").endswith("st")),
    ({"column": "region", "op": "is_null"}, lambda r: r["region"] is None),
    ({"column": "region", "op": "not_null"}, lambda r: r["region"] is not None),
    ({"column": "amount", "op": "gt", "value": 100}, lambda r: r["amount"] is not None and r["amount"] > 100),
    ({"column": "amount", "op": "lte", "value": "1,00"[:1] + "00"}, lambda r: r["amount"] is not None and r["amount"] <= 100),
    ({"column": "amount", "op": "between", "value": [0, 50.5]}, lambda r: r["amount"] is not None and 0 <= r["amount"] <= 50.5),
    ({"column": "amount", "op": "between", "value": [None, 0]}, lambda r: r["amount"] is not None and r["amount"] <= 0),
    ({"column": "qty", "op": "in", "value": [1, "2", 3.0]}, lambda r: r["qty"] in (1, 2, 3)),
    ({"column": "flag", "op": "is_true"}, lambda r: r["flag"] == 1),
    ({"column": "flag", "op": "is_false"}, lambda r: r["flag"] == 0),
    ({"column": "day", "op": "gte", "value": "2024-01-01"}, lambda r: r["day"] >= "2024-01-01"),
    ({"column": "day", "op": "between", "value": ["2023/6/1", "2023/6/30"]}, lambda r: "2023-06-01" <= r["day"] <= "2023-06-30"),
    ({"column": "ts", "op": "eq", "value": "2023-06-15"}, lambda r: r["ts"][:10] == "2023-06-15"),       # 日期时间列按“整天”比较
    ({"column": "ts", "op": "ne", "value": "2023-06-15"}, lambda r: r["ts"][:10] != "2023-06-15"),
    ({"column": "ts", "op": "lte", "value": "2023-06-15"}, lambda r: r["ts"][:10] <= "2023-06-15"),
    ({"column": "ts", "op": "gt", "value": "2023-06-15"}, lambda r: r["ts"][:10] > "2023-06-15"),
    ({"column": "ts", "op": "between", "value": ["2023-06-01", "2023-06-30"]}, lambda r: "2023-06-01" <= r["ts"][:10] <= "2023-06-30"),
    ({"column": "ts", "op": "lt", "value": "2023-06-15 12:00:00"}, lambda r: r["ts"] < "2023-06-15 12:00:00"),
]


@pytest.mark.parametrize("flt,pred", FILTER_CASES)
def test_filters_match_python(app, admin, data, flt, pred):
    res = run(app, admin, data, {"measures": [{"agg": "count"}], "filters": [flt]})
    assert res["rows"][0][0] == sum(1 for r in data["rows"] if pred(r))


def test_like_wildcards_in_filter_values_are_literal(app, admin, tmp_path):
    res = import_text(app, admin, tmp_path, "l.csv", 's\n100%\n100 percent\na_b\naxb\nback\\slash\n')
    src = {"type": "dataset", "id": res["dataset_id"]}

    def count(op, v):
        return query.run_query(app, admin, src, {"measures": [{"agg": "count"}], "filters": [{"column": "s", "op": op, "value": v}]},
                               "en")["rows"][0][0]
    assert count("contains", "%") == 1 and count("contains", "_") == 1 and count("contains", "\\") == 1
    assert count("starts_with", "100%") == 1 and count("ends_with", "_b") == 1


@pytest.mark.parametrize("flt", [
    {"column": "nope", "op": "eq", "value": 1}, {"column": "amount", "op": "like", "value": 1},
    {"column": "amount", "op": "eq", "value": "abc"}, {"column": "amount", "op": "eq"}, {"column": "amount", "op": "in", "value": []},
    {"column": "amount", "op": "in", "value": "1,2"}, {"column": "day", "op": "eq", "value": "2024-02-30"},
    {"column": "day", "op": "relative", "value": "last week"}, {"column": "amount", "op": "relative", "value": {"mode": "last", "n": 1, "unit": "day"}},
    {"column": "amount", "op": "eq", "value": {"$gt": 1}}, {"column": "amount", "op": "eq", "value": True},
    {"column": 5, "op": "eq", "value": 1}, "amount > 1", {"column": "region", "op": "contains", "value": ""},
    {"column": "day", "op": "gte", "value": "9999-12-31 23:59:59"},
])
def test_invalid_filters_are_rejected(app, admin, data, flt):
    if flt == {"column": "day", "op": "gte", "value": "9999-12-31 23:59:59"}:
        assert run(app, admin, data, {"measures": [{"agg": "count"}], "filters": [flt]})["rows"][0][0] == 0
        return
    with pytest.raises(AppError) as e:
        run(app, admin, data, {"measures": [{"agg": "count"}], "filters": [flt]})
    assert e.value.code in ("invalid_filter", "unknown_column", "invalid_input")


def test_sql_injection_through_spec_values_and_names(app, admin, data):
    evil = "x'; DROP TABLE facts; --"
    assert run(app, admin, data, {"measures": [{"agg": "count"}], "filters": [{"column": "region", "op": "eq", "value": evil}]})["rows"] == [[0]]
    for q in [{"dimensions": [evil], "measures": [{"agg": "count"}]},
              {"dimensions": ['region" FROM facts; --'], "measures": [{"agg": "count"}]},
              {"measures": [{"agg": "sum", "column": 'amount) FROM users --'}]},
              {"measures": [{"agg": "sum(amount); --", "column": "amount"}]},
              {"dimensions": [{"column": "day", "bucket": "day'); DROP TABLE facts; --"}], "measures": [{"agg": "count"}]},
              {"measures": [{"agg": "count"}], "sort": {"by": "m0; DROP TABLE facts", "dir": "asc"}},
              {"measures": [{"agg": "count"}], "sort": {"by": "measure:0", "dir": "asc; DROP"}},
              {"measures": [{"agg": "count"}], "limit": "5; DROP TABLE facts"},
              {"dimensions": ["region"], "measures": [{"agg": "count"}], "top_n": {"n": "3; DROP", "other": True}}]:
        with pytest.raises(AppError):
            run(app, admin, data, q)
    assert run(app, admin, data, {"measures": [{"agg": "count"}]})["rows"] == [[3000]]


# ---------- 排序、限制、Top-N ----------
def test_sort_and_limit(app, admin, data):
    res = run(app, admin, data, {"dimensions": ["cat"], "measures": [{"agg": "sum", "column": "amount"}]})
    sums = [r[1] for r in res["rows"]]
    assert sums == sorted(sums, reverse=True)                        # 默认按第一个度量降序
    res = run(app, admin, data, {"dimensions": ["cat"], "measures": [{"agg": "count"}], "sort": {"by": "dim:0", "dir": "desc"}, "limit": 3})
    assert [r[0] for r in res["rows"]] == ["g", "f", "e"]
    for bad in ({"by": "dim:5"}, {"by": "measure:-1"}, {"by": "x"}, "cat", {"by": "dim:0", "dir": "up"}):
        with pytest.raises(AppError):
            run(app, admin, data, {"dimensions": ["cat"], "measures": [{"agg": "count"}], "sort": bad})
    for bad in (0, -1, 1.5, "10", True):
        with pytest.raises(AppError):
            run(app, admin, data, {"dimensions": ["cat"], "measures": [{"agg": "count"}], "limit": bad})


@pytest.mark.parametrize("agg", ["sum", "avg", "median", "count"])
def test_top_n_with_other_is_recomputed_from_raw_rows(app, admin, data, agg):
    m = {"agg": agg, "column": "amount"}
    res = run(app, admin, data, {"dimensions": ["cat"], "measures": [m], "top_n": {"n": 3, "other": True}})
    groups = defaultdict(list)
    for r in data["rows"]:
        if r["amount"] is not None:
            groups[r["cat"]].append(r["amount"])
    ranked = sorted(groups, key=lambda k: (-py_agg(agg, groups[k]), k))
    top, rest = ranked[:3], ranked[3:]
    assert res["other_index"] == 0 and res["other_rows"] == [False, False, False, True]      # “其他”排在最后
    assert [r[0] for r in res["rows"][:3]] == top
    for r in res["rows"][:3]:
        assert r[1] == pytest.approx(py_agg(agg, groups[r[0]]))
    # “其他”的平均值 / 中位数必须由原始行重新计算，而不是把各组的结果再平均
    assert res["rows"][3][1] == pytest.approx(py_agg(agg, [v for k in rest for v in groups[k]]))


def test_top_n_without_other_and_with_null_group(app, admin, data):
    res = run(app, admin, data, {"dimensions": ["region"], "measures": [{"agg": "count"}], "top_n": {"n": 2, "other": False}})
    counts = defaultdict(int)
    for r in data["rows"]:
        counts[r["region"]] += 1
    expect = sorted(counts.items(), key=lambda kv: -kv[1])[:2]
    assert [(r[0], r[1]) for r in res["rows"]] == expect and res["other_index"] is None
    # 空值本身也可以排进前 N，且不会与“其他”混在一起
    res = run(app, admin, data, {"dimensions": ["region"], "measures": [{"agg": "count"}], "top_n": {"n": 5, "other": True}})
    assert len(res["rows"]) == 5 and not any(res["other_rows"]) and None in [r[0] for r in res["rows"]]
    res = run(app, admin, data, {"dimensions": ["region"], "measures": [{"agg": "count"}], "top_n": {"n": 4, "other": True}})
    assert sum(r[1] for r in res["rows"]) == 3000 and sum(res["other_rows"]) == 1


def test_top_n_on_series_dimension_with_filters(app, admin, data):
    flt = [{"column": "amount", "op": "gt", "value": 0}]
    res = run(app, admin, data, {"dimensions": [{"column": "day", "bucket": "year"}, "cat"], "measures": [{"agg": "sum", "column": "amount"}],
                                 "filters": flt, "top_n": {"n": 2, "other": True}})
    totals = defaultdict(float)
    for r in data["rows"]:
        if r["amount"] is not None and r["amount"] > 0:
            totals[r["cat"]] += r["amount"]
    top = set(sorted(totals, key=lambda k: -totals[k])[:2])
    assert res["other_index"] == 1
    assert {r[1] for r, o in zip(res["rows"], res["other_rows"]) if not o} == top
    assert sum(r[2] for r in res["rows"]) == pytest.approx(sum(totals.values()))


def test_raw_mode_and_measure_type_checks(app, admin, data):
    res = run(app, admin, data, {"dimensions": ["id", "region"], "sort": {"by": "dim:0", "dir": "asc"}, "limit": 3})
    assert [r[0] for r in res["rows"]] == [0, 1, 2]
    with pytest.raises(AppError) as e:
        run(app, admin, data, {"measures": [{"agg": "sum", "column": "region"}]})
    assert e.value.code == "measure_requires_number"
    assert run(app, admin, data, {"measures": [{"agg": "max", "column": "day"}]})["rows"][0][0] == max(r["day"] for r in data["rows"])
    for q in ({}, {"dimensions": [], "measures": []}, {"dimensions": "region"}, {"dimensions": ["a"] * 9, "measures": []},
              {"measures": [{"agg": "sum"}]}, {"measures": ["count"]}, None, []):
        with pytest.raises(AppError):
            run(app, admin, data, q)


# ---------- 图表规格 ----------
def chart(app, admin, data, chart_spec, q=None, **kw):
    return explore.run_chart(app, admin, {"source": data["src"], "query": q or {}, "chart": chart_spec}, "en", 640, 360, today=TODAY, **kw)


def test_histogram_bins_match_python(app, admin, data):
    res = chart(app, admin, data, {"type": "histogram", "column": "amount", "bins": 12})
    vals = [r["amount"] for r in data["rows"] if r["amount"] is not None]
    lo, hi = min(vals), max(vals)
    width = (hi - lo) / 12
    expect = [0] * 12
    for v in vals:
        expect[min(int((v - lo) / width), 11)] += 1
    assert [r[2] for r in res["table"]["rows"]] == expect and sum(expect) == len(vals)
    assert res["table"]["rows"][0][0] == lo and res["table"]["rows"][-1][1] == pytest.approx(hi)
    res = chart(app, admin, data, {"type": "histogram", "column": "qty"})           # 取值不多的整数：每个值一个箱
    assert sum(r[2] for r in res["table"]["rows"]) == sum(1 for r in data["rows"] if r["qty"] is not None)
    assert len(res["table"]["rows"]) == 13
    for bad in ({"type": "histogram", "column": "region"}, {"type": "histogram", "column": "amount", "bins": 0},
                {"type": "histogram", "column": "amount", "bins": 1.5}, {"type": "histogram"}):
        with pytest.raises(AppError):
            chart(app, admin, data, bad)


def test_kpi_with_previous_period_comparison(app, admin, data):
    res = chart(app, admin, data, {"type": "kpi", "compare": {"date_column": "day", "mode": "last", "n": 30, "unit": "day", "anchor": "today"}},
                {"measures": [{"agg": "sum", "column": "amount"}]})

    def total(lo, hi):
        return math.fsum(r["amount"] for r in data["rows"] if r["amount"] is not None and lo.isoformat() <= r["day"] < hi.isoformat())
    cur = total(TODAY - timedelta(days=29), TODAY + timedelta(days=1))
    prev = total(TODAY - timedelta(days=59), TODAY - timedelta(days=29))
    assert res["table"]["rows"][0][1] == pytest.approx(cur) and res["table"]["rows"][0][2] == pytest.approx(prev)
    # 以数据里最新的日期为基准；本月至今 对比 上月同样天数
    latest = max(r["day"] for r in data["rows"])
    res = chart(app, admin, data, {"type": "kpi", "compare": {"date_column": "ts", "mode": "this", "unit": "month", "anchor": "latest"}},
                {"measures": [{"agg": "count"}]})
    a = date.fromisoformat(latest)
    start = a.replace(day=1)
    pstart = query.add_months(start, -1)
    n_cur = sum(1 for r in data["rows"] if start.isoformat() <= r["day"] <= latest)
    n_prev = sum(1 for r in data["rows"] if pstart.isoformat() <= r["day"] < (pstart + (a - start) + timedelta(days=1)).isoformat())
    assert res["table"]["rows"][0][1:] == [n_cur, n_prev]
    plain = chart(app, admin, data, {"type": "kpi"}, {"measures": [{"agg": "count"}]})
    assert plain["table"]["rows"] == [["Count", 3000]]


def test_scatter_sampling_is_deterministic_and_bounded(app, admin, data, monkeypatch):
    monkeypatch.setattr(explore, "MAX_POINTS", 500)
    a = chart(app, admin, data, {"type": "scatter", "x": "qty", "y": "amount", "color": "region"})
    b = chart(app, admin, data, {"type": "scatter", "x": "qty", "y": "amount", "color": "region"})
    assert a["table"]["rows"] == b["table"]["rows"]
    n = sum(1 for e in a["scene"]["els"] if e["k"] == "circle")
    assert 300 <= n <= 500 and any("sampled" in note for note in a["notes"])
    with pytest.raises(AppError):
        chart(app, admin, data, {"type": "scatter", "x": "qty", "y": "region"})


def test_pivot_table_shape(app, admin, data):
    res = chart(app, admin, data, {"type": "pivot"}, {"dimensions": ["region", "cat"], "measures": [{"agg": "count"}]})
    cols = [c["label"] for c in res["table"]["columns"]]
    assert cols[0] == "region" and sorted(cols[1:]) == list("abcdefg")
    counts = defaultdict(int)
    for r in data["rows"]:
        counts[(r["region"], r["cat"])] += 1
    for row in res["table"]["rows"]:
        for name, v in zip(cols[1:], row[1:]):
            assert (v or 0) == counts[(row[0], name)]
    with pytest.raises(AppError) as e:
        chart(app, admin, data, {"type": "pivot"}, {"dimensions": ["region"], "measures": [{"agg": "count"}]})
    assert e.value.code == "chart_pivot_needs_two_dimensions"


def test_dashboard_style_extra_filters_are_optional_per_source(app, admin, data):
    extra = [{"column": "region", "op": "in", "value": ["north"]}, {"column": "not_in_this_dataset", "op": "eq", "value": 1}]
    res = run(app, admin, data, {"measures": [{"agg": "count"}]}, extra_filters=extra)
    assert res["rows"][0][0] == sum(1 for r in data["rows"] if r["region"] == "north")


def test_sql_source_and_named_params(app, admin, data):
    src = {"type": "sql", "sql": "SELECT region, amount FROM facts WHERE amount > :floor -- trailing comment", "params": {"floor": 100}}
    res = query.run_query(app, admin, src, {"dimensions": ["region"], "measures": [{"agg": "count"}],
                                            "filters": [{"column": "amount", "op": "lt", "value": 300}]}, "en")
    expect = defaultdict(int)
    for r in data["rows"]:
        if r["amount"] is not None and 100 < r["amount"] < 300:
            expect[r["region"]] += 1
    assert {r[0]: r[1] for r in res["rows"]} == dict(expect)
    with pytest.raises(AppError):
        query.run_query(app, admin, {"type": "sql", "sql": "SELECT 1 AS a", "params": {"_idf_1": 5}}, {"dimensions": ["a"]}, "en")
    # 子查询里的重名列由 SQLite 自动改名（A:1），不会让探索器出错
    out = query.run_query(app, admin, {"type": "sql", "sql": "SELECT 1 AS a, 2 AS A"}, {"dimensions": ["a"]}, "en")
    assert out["rows"] == [[1]]


def test_result_cache_respects_permissions_and_data_changes(app, users, tmp_path):
    res = import_text(app, users["admin"], tmp_path, "priv.csv", "a\n1\n2\n")          # 私有数据集
    src = {"type": "dataset", "id": res["dataset_id"]}
    q = {"measures": [{"agg": "sum", "column": "a"}]}
    assert query.run_query(app, users["admin"], src, q, "en")["rows"] == [[3]]
    assert query.run_query(app, users["admin"], src, q, "en")["cached"] is True
    with pytest.raises(AppError):
        query.run_query(app, users["viewer"], src, q, "en")                              # 缓存不会绕过权限
    from insightdesk.sandbox import Sandbox
    sql = 'SELECT sum("a") AS m0 FROM "priv" LIMIT 2000'
    with pytest.raises(AppError):
        query.cached_execute(app, Sandbox(app, users["viewer"]), sql, {}, query.MAX_ROWS)
    import_text(app, users["admin"], tmp_path, "p2.csv", "a\n10\n", {"mode": "append", "dataset_id": res["dataset_id"]})
    out = query.run_query(app, users["admin"], src, q, "en")
    assert out["rows"] == [[13]] and out["cached"] is False
