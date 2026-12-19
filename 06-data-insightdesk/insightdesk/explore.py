"""图表规格的执行：校验 → 查询（走沙箱）→ 整理成表格数据 + 图表场景。

探索器预览、保存的图表、仪表盘磁贴、分享链接、离线报告都走 run_chart() 这一个入口。
"""
from __future__ import annotations

import math
from datetime import date, timedelta

from . import charts
from . import db as dbm
from .auth import Principal
from .errors import AppError
from .i18n import fmt_date, t
from .query import (MAX_ROWS, NUMERIC, Compiler, cached_execute, relative_range, resolve_source, run_query,
                    shift_period, today_in)
from .sandbox import Sandbox

MAX_POINTS = 3000
SPEC_MAX_BYTES = 200_000


def validate_spec(spec) -> dict:
    """保存图表前的结构校验（不执行查询）。"""
    if not isinstance(spec, dict):
        raise AppError("invalid_input", field="spec")
    chart = spec.get("chart")
    if not isinstance(chart, dict) or chart.get("type") not in charts.CHART_TYPES:
        raise AppError("invalid_input", field="chart.type")
    if not isinstance(spec.get("source"), dict) or spec["source"].get("type") not in ("dataset", "query", "sql"):
        raise AppError("invalid_input", field="source")
    if not isinstance(spec.get("query", {}), dict):
        raise AppError("invalid_input", field="query")
    import json
    if len(json.dumps(spec)) > SPEC_MAX_BYTES:
        raise AppError("invalid_input", field="spec")
    return spec


def _table(cols, rows):
    return {"columns": cols, "rows": rows}


def _apply_other_labels(result: dict, lang: str) -> list:
    idx = result.get("other_index")
    if idx is None:
        return result["rows"]
    label = t("chart.other", lang)
    out = []
    for r, flag in zip(result["rows"], result["other_rows"]):
        if flag:
            r = list(r)
            r[idx] = label
        out.append(r)
    return out


def _scatter(app, sandbox, source, chart, q, lang, today, week_start, extra_filters):
    cp = Compiler(source, lang, today, week_start)
    xc, yc = source.col(chart.get("x")), source.col(chart.get("y"))
    if yc["type"] not in NUMERIC:
        raise AppError("measure_requires_number", name=yc["name"], agg=t("chart.axis_y", lang))
    x_time = xc["type"] in ("date", "datetime")
    if not x_time and xc["type"] not in NUMERIC:
        raise AppError("measure_requires_number", name=xc["name"], agg=t("chart.axis_x", lang))
    cc = source.col(chart["color"]) if chart.get("color") else None
    filters = list(q.get("filters") or []) + [dict(f, optional=True) for f in (extra_filters or [])]
    where = cp.where(filters)
    cond = "%s IS NOT NULL AND %s IS NOT NULL" % (dbm.qi(xc["name"]), dbm.qi(yc["name"]))
    where = (where + " AND " + cond) if where else " WHERE " + cond
    sel = "%s AS x, %s AS y" % (dbm.qi(xc["name"]), dbm.qi(yc["name"]))
    if cc:
        sel += ", %s AS c" % dbm.qi(cc["name"])
    _c, rows, _ = cached_execute(app, sandbox, "SELECT count(*) FROM %s%s" % (source.from_sql, where),
                                 cp.params, 1)
    n = rows[0][0] if rows else 0
    sampled = n > MAX_POINTS
    if sampled:
        # 数据太多时等间隔抽样（确定性的：同样的数据总是抽到同样的点）
        k = int(math.ceil(n / MAX_POINTS))
        sql = ("SELECT x, y%s FROM (SELECT %s, row_number() OVER () AS _idf_rn FROM %s%s) "
               "WHERE _idf_rn %% %d = 0 LIMIT %d" % (", c" if cc else "", sel, source.from_sql, where, k,
                                                    MAX_POINTS))
    else:
        sql = "SELECT %s FROM %s%s LIMIT %d" % (sel, source.from_sql, where, MAX_POINTS)
    _c, rows, _ = cached_execute(app, sandbox, sql, cp.params, MAX_POINTS)
    pts = []
    for r in rows:
        g = None
        if cc:
            g = charts.dim_label(r[2], cc, lang)
        pts.append((r[0], r[1], g))
    data = {"points": pts, "x_label": xc["name"], "y_label": yc["name"], "x_time": x_time, "sampled": sampled}
    cols = [{"label": xc["name"], "type": xc["type"], "role": "dimension"},
            {"label": yc["name"], "type": yc["type"], "role": "measure"}]
    if cc:
        cols.append({"label": cc["name"], "type": cc["type"], "role": "dimension"})
    return data, _table(cols, [list(r) for r in rows[:1000]]), sql


def _histogram(app, sandbox, source, chart, q, lang, today, week_start, extra_filters):
    cp = Compiler(source, lang, today, week_start)
    col = source.col(chart.get("column"))
    if col["type"] not in NUMERIC:
        raise AppError("measure_requires_number", name=col["name"], agg=t("charttype.histogram", lang))
    c = dbm.qi(col["name"])
    filters = list(q.get("filters") or []) + [dict(f, optional=True) for f in (extra_filters or [])]
    where = cp.where(filters)
    cond = "typeof(%s) IN ('integer', 'real')" % c
    where = (where + " AND " + cond) if where else " WHERE " + cond
    _c, rows, _ = cached_execute(app, sandbox, "SELECT min(%s), max(%s), count(%s) FROM %s%s" % (
        c, c, c, source.from_sql, where), cp.params, 1)
    lo, hi, n = rows[0] if rows else (None, None, 0)
    cols = [{"label": t("chart.bin_from", lang), "type": "real", "role": "dimension"},
            {"label": t("chart.bin_to", lang), "type": "real", "role": "dimension"},
            {"label": t("chart.count_axis", lang), "type": "integer", "role": "measure"}]
    if not n or not isinstance(lo, (int, float)) or not isinstance(hi, (int, float)) \
            or not (math.isfinite(lo) and math.isfinite(hi)):
        return {"bins": [], "label": col["name"]}, _table(cols, []), ""
    bins = chart.get("bins")
    if bins is not None and (not isinstance(bins, int) or isinstance(bins, bool) or not 1 <= bins <= 200):
        raise AppError("invalid_input", field="bins")
    if not bins:
        bins = max(5, min(40, int(math.ceil(math.log2(max(n, 2)))) + 1))   # Sturges 公式
    lo, hi = float(lo), float(hi)
    if col["type"] in ("integer", "boolean") and hi - lo + 1 <= bins:
        bins, width = int(hi - lo + 1), 1.0   # 整数且取值不多：每个值一个箱
    else:
        width = (hi - lo) / bins
    if not (width > 0 and math.isfinite(width)):
        bins, width = 1, 1.0
    p_lo, p_w = cp.bind(lo), cp.bind(width)
    sql = "SELECT CAST((%s - %s) / %s AS INTEGER) AS b, count(*) FROM %s%s GROUP BY 1" % (
        c, p_lo, p_w, source.from_sql, where)
    _c, rows, _ = cached_execute(app, sandbox, sql, cp.params, 100000)
    counts = [0] * bins
    for b, cnt in rows:
        if isinstance(b, int):
            counts[min(max(b, 0), bins - 1)] += cnt    # 最大值正好落在右边界上，归入最后一个箱
    out = [(lo + width * i, lo + width * (i + 1), counts[i]) for i in range(bins)]
    return {"bins": out, "label": col["name"]}, _table(cols, [list(b) for b in out]), sql


def _kpi(app, principal, sandbox, source_spec, source, chart, q, lang, today, week_start, extra_filters):
    measures = q.get("measures") or []
    if len(measures) < 1:
        raise AppError("chart_needs_measure")
    base_q = {"measures": measures[:1], "filters": list(q.get("filters") or [])}
    compare = chart.get("compare")
    cols = [{"label": t("chart.kpi_metric", lang), "type": "text", "role": "dimension"},
            {"label": t("chart.kpi_value", lang), "type": "real", "role": "measure"}]
    if not compare:
        res = run_query(app, principal, source_spec, base_q, lang, today, extra_filters, sandbox)
        value = res["rows"][0][0] if res["rows"] else None
        label = res["columns"][0]["label"]
        return {"label": label, "value": value}, _table(cols, [[label, value]]), res["sql"]
    if not isinstance(compare, dict):
        raise AppError("invalid_input", field="compare")
    dcol = source.col(compare.get("date_column"))
    if dcol["type"] not in ("date", "datetime"):
        raise AppError("bucket_requires_date", name=dcol["name"])
    mode, n, unit = compare.get("mode", "last"), compare.get("n", 30), compare.get("unit", "day")
    anchor = today
    if compare.get("anchor") == "latest":
        # 以数据里最新的日期为“今天”：对不再更新的历史数据很有用
        cp = Compiler(source, lang, today, week_start)
        filters = list(q.get("filters") or []) + [dict(f, optional=True) for f in (extra_filters or [])]
        _c, rows, _ = cached_execute(app, sandbox, "SELECT max(substr(%s, 1, 10)) FROM %s%s" % (
            dbm.qi(dcol["name"]), source.from_sql, cp.where(filters)), cp.params, 1)
        try:
            anchor = date.fromisoformat(rows[0][0]) if rows and rows[0][0] else today
        except (ValueError, TypeError):
            anchor = today
    start, end = relative_range(mode, n, unit, anchor, week_start)
    periods = 1 if mode == "this" else n
    # 当前周期只算到“今天”为止，上一周期取同样长度，保证两边可比（月初到今天 对比 上月同期）
    if mode != "previous":
        end = min(end, anchor + timedelta(days=1))
    prev_start = shift_period(start, unit, -periods)
    prev_end = min(start, prev_start + (end - start))

    def value_for(lo, hi):
        f = base_q["filters"] + [{"column": dcol["name"], "op": "gte", "value": lo.isoformat()},
                                 {"column": dcol["name"], "op": "lt", "value": hi.isoformat()}]
        return run_query(app, principal, source_spec, {"measures": measures[:1], "filters": f}, lang, today,
                         extra_filters, sandbox)
    cur = value_for(start, end)
    prev = value_for(prev_start, prev_end)
    label = cur["columns"][0]["label"]
    value = cur["rows"][0][0] if cur["rows"] else None
    previous = prev["rows"][0][0] if prev["rows"] else None
    days = (end - start).days
    spark = []
    if days >= 2:
        bucket = "day" if days <= 92 else "week" if days <= 400 else "month"
        sq = {"dimensions": [{"column": dcol["name"], "bucket": bucket}], "measures": measures[:1],
              "filters": base_q["filters"] + [{"column": dcol["name"], "op": "gte", "value": start.isoformat()},
                                              {"column": dcol["name"], "op": "lt", "value": end.isoformat()}]}
        spark = [r[1] for r in run_query(app, principal, source_spec, sq, lang, today, extra_filters,
                                         sandbox)["rows"]]
    last = end - timedelta(days=1)
    period_label = fmt_date(prev_start.isoformat(), lang) + " – " + \
        fmt_date((prev_end - timedelta(days=1)).isoformat(), lang)
    cur_label = fmt_date(start.isoformat(), lang) + " – " + fmt_date(last.isoformat(), lang)
    data = {"label": "%s · %s" % (label, cur_label), "value": value, "previous": previous,
            "period_label": period_label, "spark": spark}
    cols.append({"label": t("chart.kpi_prev_value", lang), "type": "real", "role": "measure"})
    return data, _table(cols, [[label, value, previous]]), cur["sql"]


def run_chart(app, principal: Principal, spec: dict, lang: str, width=None, height=None, extra_filters=None,
              today: date | None = None, sandbox: Sandbox | None = None) -> dict:
    """执行一个图表规格。返回 {'type', 'table': {...}, 'scene': {...} 或 None, 'notes': [...], 'sql'}。"""
    validate_spec(spec)
    chart = spec["chart"]
    kind = chart["type"]
    q = spec.get("query") or {}
    settings = app.settings()
    today = today or today_in(settings["default_timezone"])
    week_start = settings["week_start"]
    sandbox = sandbox or Sandbox(app, principal)
    notes: list[str] = []
    scene = None
    if kind in ("scatter", "histogram", "kpi"):
        source = resolve_source(app, principal, sandbox, spec["source"])
        if kind == "scatter":
            data, table, sql = _scatter(app, sandbox, source, chart, q, lang, today, week_start, extra_filters)
        elif kind == "histogram":
            data, table, sql = _histogram(app, sandbox, source, chart, q, lang, today, week_start, extra_filters)
        else:
            data, table, sql = _kpi(app, principal, sandbox, spec["source"], source, chart, q, lang, today,
                                    week_start, extra_filters)
        scene = charts.build_chart(kind, data, chart, lang, width, height)
    else:
        res = run_query(app, principal, spec["source"], q, lang, today, extra_filters, sandbox)
        sql = res["sql"]
        rows = _apply_other_labels(res, lang)
        table = _table([{k: c.get(k) for k in ("label", "type", "role", "bucket")} for c in res["columns"]], rows)
        if res["truncated"]:
            notes.append(t("chart.note_truncated", lang, n=MAX_ROWS))
        if kind == "pivot":
            frame = charts.build_frame(res, lang, max_series=100)
            if len(frame["dims"]) < 2:
                raise AppError("chart_pivot_needs_two_dimensions")
            cols = [{"label": frame["dims"][0]["label"], "type": frame["dims"][0]["type"], "role": "dimension"}]
            cols += [{"label": s["name"], "type": "real", "role": "measure"} for s in frame["series"]]
            prow = []
            for i, raw in enumerate(frame["raw"]):
                first = t("chart.other", lang) if raw is charts.OTHER else raw
                prow.append([first] + [s["values"][i] for s in frame["series"]])
            table = _table(cols, prow)
            table["corner"] = "%s \\ %s" % (frame["dims"][0]["label"], frame["dims"][1]["label"])
        elif kind != "table":
            frame = charts.build_frame(res, lang, max_series=60 if kind == "heatmap" else charts.MAX_SERIES)
            if kind in ("pie", "donut") and (len(frame["dims"]) > 1 or not frame["single_measure"]):
                raise AppError("chart_pie_shape")
            scene = charts.build_chart(kind, frame, chart, lang, width, height)
    if scene is not None:
        notes += scene.pop("notes", [])
    return {"type": kind, "table": table, "scene": scene, "notes": notes, "sql": sql}
