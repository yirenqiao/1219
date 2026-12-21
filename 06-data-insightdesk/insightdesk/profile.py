"""数据画像：每列的类型、缺失率、去重数、分布统计、最常见取值、直方图、离群值，以及数据质量提示。

实现思路：对每一列执行一次 `SELECT 列, count(*) FROM 表 GROUP BY 列`。
分组结果按列值有序返回，于是去重数、最常见取值、最小 / 最大值、精确分位数、均值 / 标准差、
直方图、IQR 离群值都可以在同一次扫描里算出来，而且都是精确值，不需要抽样。
"""
from __future__ import annotations

import heapq
import json
import math
import sqlite3
import time
from array import array

from . import db as dbm
from . import infer
from .errors import AppError

TOP_N = 10
HIST_BINS = 20
MAX_DUP_CHECK_COLUMNS = 300


class _NumericGroups:
    """按值升序存放分组。纯整数或纯浮点列每组仅需两个 64 位数。"""

    def __init__(self):
        self.values = array("q")
        self.counts = array("Q")

    def append(self, value, count):
        if isinstance(self.values, array):
            if not self.values and isinstance(value, float):
                self.values = array("d")
            elif (self.values.typecode == "d") != isinstance(value, float):
                # 混合类型保留原值，避免将 64 位整数转为浮点数丢精度。
                self.values = list(self.values)
        self.values.append(value)
        self.counts.append(count)

    def __iter__(self):
        return zip(self.values, self.counts)

    def __len__(self):
        return len(self.counts)


def _weighted_quantile(groups, total: int, p: float):
    """groups 是按值升序排列的 (值, 次数)。返回线性插值的分位数（定义同 percentile_of_sorted）。"""
    if total == 0:
        return None
    k = (total - 1) * p / 100.0
    lo_i = math.floor(k)
    hi_i = min(lo_i + 1, total - 1)
    lo_v = hi_v = None
    seen = 0
    for v, c in groups:
        if lo_v is None and seen + c > lo_i:
            lo_v = v
        if seen + c > hi_i:
            hi_v = v
            break
        seen += c
    if lo_v is None or hi_v is None:
        return None
    return lo_v + (hi_v - lo_v) * (k - lo_i)


def _numeric_stats(groups: _NumericGroups, total: int) -> dict:
    mean = 0.0
    try:
        s = math.fsum(v * c for v, c in groups)
        mean = s / total
        var = math.fsum(c * (v - mean) ** 2 for v, c in groups) / (total - 1) if total > 1 else None
        std = math.sqrt(var) if var is not None else None
    except OverflowError:
        s = mean = std = None
    q1 = _weighted_quantile(groups, total, 25)
    med = _weighted_quantile(groups, total, 50)
    q3 = _weighted_quantile(groups, total, 75)
    lo, hi = groups.values[0], groups.values[-1]
    out = {"min": lo, "max": hi, "mean": mean, "sum": s, "stddev": std, "q1": q1, "median": med, "q3": q3}
    # IQR 离群值：落在 [Q1 - 1.5·IQR, Q3 + 1.5·IQR] 之外
    outliers = 0
    if q1 is not None and q3 is not None:
        iqr = q3 - q1
        lo_f, hi_f = q1 - 1.5 * iqr, q3 + 1.5 * iqr
        outliers = sum(c for v, c in groups if v < lo_f or v > hi_f)
    out["outliers"] = outliers
    # 等宽直方图
    bins = []
    span = hi - lo
    if span > 0 and math.isfinite(span):
        nb = min(HIST_BINS, max(1, len(groups)))
        counts = [0] * nb
        for v, c in groups:
            i = int((v - lo) / span * nb)
            counts[min(max(i, 0), nb - 1)] += c
        bins = [{"x0": lo + span * i / nb, "x1": lo + span * (i + 1) / nb, "count": counts[i]} for i in range(nb)]
    else:
        bins = [{"x0": lo, "x1": hi, "count": total}]
    out["histogram"] = bins
    for k in ("mean", "sum", "stddev", "q1", "median", "q3"):
        if out[k] is not None and not math.isfinite(out[k]):
            out[k] = None
    return out


def profile_column(conn, table: str, col: dict, row_count: int, deadline: float) -> dict:
    name, typ = col["name"], col["type"]
    cur = conn.execute("SELECT %s, count(*) FROM %s GROUP BY 1 ORDER BY 1 ASC" % (dbm.qi(name), dbm.qi(table)))
    nulls = 0
    distinct = 0
    numeric = _NumericGroups()
    text_count = 0          # 文本取值的行数
    text_min = text_max = None
    top: list = []          # 小顶堆 (次数, 序号, 值)
    lengths_sum = 0
    len_min = len_max = None
    spaces = 0              # 首尾带空白的行数
    empty_strings = 0
    looks = {"integer": 0, "real": 0, "date": 0, "text": 0}
    looks_checked = 0
    seq = 0
    while True:
        chunk = cur.fetchmany(5000)
        if not chunk:
            break
        if time.monotonic() > deadline:
            raise AppError("profile_timeout")
        for v, c in chunk:
            if v is None:
                nulls += c
                continue
            distinct += 1
            seq += 1
            if len(top) < TOP_N:
                heapq.heappush(top, (c, -seq, v))
            elif c > top[0][0]:
                heapq.heapreplace(top, (c, -seq, v))
            if isinstance(v, (int, float)):
                if isinstance(v, float) and not math.isfinite(v):
                    continue
                numeric.append(v, c)
            elif isinstance(v, str):
                text_count += c
                if text_min is None:
                    text_min = v
                text_max = v
                n = len(v)
                lengths_sum += n * c
                len_min = n if len_min is None or n < len_min else len_min
                len_max = n if len_max is None or n > len_max else len_max
                if n == 0:
                    empty_strings += c
                elif v[0].isspace() or v[-1].isspace():
                    spaces += c
                if typ == "text":
                    looks_checked += 1
                    kind = infer.classify_value(v)
                    if kind in looks:
                        looks[kind] += c
    non_null = row_count - nulls
    out = {
        "name": name, "type": typ, "count": non_null, "missing": nulls,
        "missing_pct": (nulls / row_count * 100) if row_count else 0.0,
        "distinct": distinct,
        "top": [{"value": v if not isinstance(v, bytes) else "0x" + v[:16].hex(), "count": c}
                for c, _s, v in sorted(top, key=lambda x: (-x[0], -x[1]))],
        "warnings": [],
    }
    numeric_total = sum(numeric.counts)
    if typ in ("integer", "real", "boolean") and numeric:
        out.update(_numeric_stats(numeric, numeric_total))
    elif typ in ("date", "datetime") and text_min is not None:
        out["min"], out["max"] = text_min, text_max
    elif typ == "text" and text_min is not None:
        out["min_length"], out["max_length"] = len_min, len_max
        out["avg_length"] = lengths_sum / text_count if text_count else None
    # ---- 数据质量提示 ----
    w = out["warnings"]
    expected_numeric = typ in ("integer", "real", "boolean")
    mixed = text_count if expected_numeric else (numeric_total if typ in ("date", "datetime", "text") else 0)
    if mixed and non_null:
        w.append({"code": "mixed_types", "count": mixed})
    elif typ == "text" and looks_checked >= 5:
        # 文本列里绝大多数取值其实是数字 / 日期：多半是混进了几个脏值，或导入时类型选错了
        checked_rows = max(1, sum(looks.values()))
        num_share = (looks["integer"] + looks["real"]) / checked_rows
        date_share = looks["date"] / checked_rows
        if num_share >= 0.8:
            w.append({"code": "mostly_number", "pct": round(num_share * 100, 1)})
        elif date_share >= 0.8:
            w.append({"code": "mostly_date", "pct": round(date_share * 100, 1)})
    if spaces:
        w.append({"code": "whitespace", "count": spaces})
    if empty_strings:
        w.append({"code": "empty_strings", "count": empty_strings})
    if row_count > 1 and non_null == row_count and distinct == 1:
        w.append({"code": "constant"})
    if row_count > 0 and nulls == row_count:
        w.append({"code": "all_missing"})
    elif row_count and nulls / row_count >= 0.5:
        w.append({"code": "many_missing", "pct": round(nulls / row_count * 100, 1)})
    if row_count >= 10 and distinct == row_count and nulls == 0 and typ in ("integer", "text"):
        w.append({"code": "identifier"})
    if typ == "boolean" or distinct <= 2:
        out.pop("outliers", None)   # 只有两种取值的列谈不上离群
    if out.get("outliers"):
        w.append({"code": "outliers", "count": out["outliers"]})
    return out


def compute_profile(conn, table: str, columns: list[dict], import_info: dict | None = None,
                    timeout: float = 600.0, progress=None) -> dict:
    """在受信任的只读连接上计算整张表的画像。"""
    deadline = time.monotonic() + timeout
    t0 = time.monotonic()
    row_count = conn.execute("SELECT count(*) FROM %s" % dbm.qi(table)).fetchone()[0]
    cols = []
    for i, c in enumerate(columns):
        cols.append(profile_column(conn, table, c, row_count, deadline))
        if progress:
            progress((i + 1) / (len(columns) + 1))
    warnings = []
    duplicates = None
    if row_count > 1 and len(columns) <= MAX_DUP_CHECK_COLUMNS:
        distinct_rows = conn.execute("SELECT count(*) FROM (SELECT DISTINCT * FROM %s)" % dbm.qi(table)).fetchone()[0]
        duplicates = row_count - distinct_rows
        if duplicates:
            warnings.append({"code": "duplicate_rows", "count": duplicates})
    # 导入时解析失败（被置空）的取值也属于“混合类型”
    by_col = (import_info or {}).get("errors_by_column") or {}
    for c in cols:
        n = by_col.get(c["name"])
        if n and not any(x["code"] == "mixed_types" for x in c["warnings"]):
            c["warnings"].insert(0, {"code": "import_errors", "count": n})
    if row_count == 0:
        warnings.append({"code": "empty"})
    return {"row_count": row_count, "column_count": len(columns), "duplicates": duplicates, "columns": cols,
            "warnings": warnings, "elapsed_ms": int((time.monotonic() - t0) * 1000)}


def dataset_version_key(meta, row) -> str:
    """画像缓存的键：表用自身版本号；视图还要带上所依赖数据集的版本。"""
    version = "v2:" + str(row["version"])
    if row["kind"] != "view":
        return version
    try:
        deps = json.loads(row["depends"] or "[]")
    except ValueError:
        deps = []
    parts = [version]
    for d in sorted(deps):
        r = meta.execute("SELECT version FROM datasets WHERE table_name = ?", (d,)).fetchone()
        parts.append("%s:%s" % (d, r["version"] if r else "x"))
    return "|".join(parts)


def get_profile(app, row, columns, force: bool = False, progress=None) -> dict:
    """取画像；缓存按数据集版本失效。row 是已经做过权限检查的数据集行。"""
    with app.meta() as m:
        key = dataset_version_key(m, row)
        cached = m.execute("SELECT * FROM profiles WHERE dataset_id = ?", (row["id"],)).fetchone()
        if cached and cached["version"] == key and not force:
            data = json.loads(cached["data"])
            data["computed_at"] = cached["computed_at"]
            data["cached"] = True
            return data
    try:
        info = json.loads(row["import_info"] or "{}")
    except ValueError:
        info = {}
    with app.data() as d:
        try:
            data = compute_profile(d, row["table_name"], columns, info, progress=progress)
        except sqlite3.Error as e:
            raise AppError("sql_error", detail=str(e)[:300]) from None
    now = dbm.now_iso()
    with app.meta() as m:
        m.execute("INSERT INTO profiles(dataset_id, version, computed_at, data) VALUES (?,?,?,?) "
                  "ON CONFLICT(dataset_id) DO UPDATE SET version=excluded.version, "
                  "computed_at=excluded.computed_at, data=excluded.data",
                  (row["id"], key, now, json.dumps(data, ensure_ascii=False)))
    data["computed_at"] = now
    data["cached"] = False
    return data
