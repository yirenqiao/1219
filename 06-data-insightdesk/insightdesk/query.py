"""免写代码的探索器：把“维度 / 度量 / 筛选 / 时间分桶 / 排序 / Top-N”的描述编译成 SQL 并在沙箱里执行。

所有标识符都来自数据源的列清单并加引号转义，所有取值都走命名参数绑定，不拼接进 SQL。
"""
from __future__ import annotations

import json
import math
from datetime import date, datetime, timedelta, timezone

from . import db as dbm
from . import infer
from .auth import Principal, can_read
from .datasets import get_columns, get_dataset, infer_result_types
from .errors import AppError
from .i18n import t
from .sandbox import Sandbox

AGGS = ("count", "count_distinct", "sum", "avg", "min", "max", "median", "p25", "p75", "p90", "p95", "p99", "stddev")
NUMERIC_AGGS = ("sum", "avg", "median", "p25", "p75", "p90", "p95", "p99", "stddev")
BUCKETS = ("day", "week", "month", "quarter", "year")
OPS = ("eq", "ne", "gt", "gte", "lt", "lte", "between", "in", "not_in", "contains", "not_contains", "starts_with",
       "ends_with", "is_null", "not_null", "is_true", "is_false", "relative")
UNITS = ("day", "week", "month", "quarter", "year")
NUMERIC = ("integer", "real", "boolean")
MAX_DIMS = 4
MAX_MEASURES = 8
MAX_FILTERS = 30
MAX_ROWS = 10000
DEFAULT_ROWS = 2000


# ---------- 日期工具 ----------
def today_in(tzname: str) -> date:
    try:
        from zoneinfo import ZoneInfo
        return datetime.now(ZoneInfo(tzname)).date()
    except Exception:
        return datetime.now(timezone.utc).date()


def add_months(d: date, n: int) -> date:
    """把“某月 1 日”向前 / 向后移动 n 个月。"""
    idx = d.year * 12 + (d.month - 1) + n
    y, m = divmod(idx, 12)
    if not 1 <= y <= 9999:
        raise AppError("invalid_filter", column="date")
    return date(y, m + 1, 1)


def period_start(d: date, unit: str, week_start: str = "monday") -> date:
    if unit == "day":
        return d
    if unit == "week":
        offset = d.weekday() if week_start != "sunday" else (d.weekday() + 1) % 7
        return d - timedelta(days=offset)
    if unit == "month":
        return d.replace(day=1)
    if unit == "quarter":
        return date(d.year, (d.month - 1) // 3 * 3 + 1, 1)
    if unit == "year":
        return date(d.year, 1, 1)
    raise AppError("invalid_filter", column="unit")


def shift_period(start: date, unit: str, n: int) -> date:
    try:
        if unit == "day":
            return start + timedelta(days=n)
        if unit == "week":
            return start + timedelta(days=7 * n)
    except OverflowError:
        raise AppError("invalid_filter", column="date") from None
    return add_months(start, n * {"month": 1, "quarter": 3, "year": 12}[unit])


def relative_range(mode: str, n: int, unit: str, today: date, week_start: str = "monday"):
    """相对日期 → [起, 止) 的日期区间。

    last N：包含当前周期在内的最近 N 个周期（最近 7 天 = 今天及之前 6 天）；
    this：当前周期；previous N：不含当前周期的前 N 个周期。
    """
    if unit not in UNITS or mode not in ("last", "this", "previous"):
        raise AppError("invalid_filter", column="relative")
    if not isinstance(n, int) or isinstance(n, bool) or not 1 <= n <= 10000:
        raise AppError("invalid_filter", column="relative")
    cur = period_start(today, unit, week_start)
    nxt = shift_period(cur, unit, 1)
    if mode == "this":
        return cur, nxt
    if mode == "last":
        return shift_period(cur, unit, -(n - 1)), nxt
    return shift_period(cur, unit, -n), cur


def bucket_expr(col_sql: str, bucket: str, week_start: str = "monday") -> str:
    """ISO 文本日期的分桶表达式。周以起始日表示；月是 YYYY-MM；季度是 YYYY-Qn。"""
    d = "substr(%s, 1, 10)" % col_sql
    if bucket == "day":
        return d
    if bucket == "week":
        # 'weekday 0' 把日期推到下一个（或当天的）周日，再减 6 天就是该周的周一
        return "date(%s, 'weekday %d', '-6 days')" % (d, 6 if week_start == "sunday" else 0)
    if bucket == "month":
        return "substr(%s, 1, 7)" % col_sql
    if bucket == "quarter":
        return ("(substr(%s, 1, 4) || '-Q' || ((CAST(substr(%s, 6, 2) AS INTEGER) + 2) / 3))"
                % (col_sql, col_sql))
    if bucket == "year":
        return "substr(%s, 1, 4)" % col_sql
    raise AppError("invalid_input", field="bucket")


# ---------- 数据源 ----------
class Source:
    """查询的数据来源：一个数据集，或一段 SQL（保存的查询 / 工作台里的临时查询）。"""

    def __init__(self, from_sql: str, columns: list[dict], params: dict, label: str, kind: str, ref=None):
        self.from_sql, self.columns, self.params, self.label, self.kind, self.ref = \
            from_sql, columns, params, label, kind, ref
        self.by_name = {c["name"].lower(): c for c in columns}

    def col(self, name) -> dict:
        if not isinstance(name, str) or name.lower() not in self.by_name:
            raise AppError("unknown_column", name=str(name)[:100])
        return self.by_name[name.lower()]


def resolve_params(defs, given) -> dict:
    """把保存的查询的参数定义与传入值合并成绑定字典；数字 / 日期类型的参数做类型转换。"""
    out = {}
    given = given if isinstance(given, dict) else {}
    for d in defs or []:
        if not isinstance(d, dict) or not isinstance(d.get("name"), str):
            continue
        name = d["name"]
        v = given.get(name, d.get("default"))
        typ = d.get("type", "text")
        try:
            if v is None or v == "":
                v = None
            elif typ == "number":
                v = infer.parse_real(v) if not isinstance(v, (int, float)) or isinstance(v, bool) else v
                if isinstance(v, float) and v == int(v) and abs(v) < 2 ** 53:
                    v = int(v)
            elif typ == "date":
                v = infer.parse_date(v)
            else:
                v = str(v)
        except (ValueError, OverflowError):
            raise AppError("invalid_param", name=name[:60]) from None
        out[name] = v
    for k, v in given.items():
        if isinstance(k, str) and k not in out and (v is None or isinstance(v, (str, int, float))):
            out[k] = v
    return out


def resolve_source(app, principal: Principal, sandbox: Sandbox, src) -> Source:
    if not isinstance(src, dict):
        raise AppError("invalid_input", field="source")
    kind = src.get("type")
    if kind == "dataset":
        with app.meta() as m:
            row = get_dataset(m, src.get("id"), principal)
            cols = get_columns(m, row["id"])
        return Source(dbm.qi(row["table_name"]), cols, {}, row["name"], "dataset", row["id"])
    if kind == "query":
        with app.meta() as m:
            q = m.execute("SELECT * FROM queries WHERE id = ?", (src.get("id"),)).fetchone() \
                if isinstance(src.get("id"), int) else None
            if not q or not can_read(principal, q):
                raise AppError("not_found")
        sql, label = q["sql"], q["name"]
        try:
            defs = json.loads(q["params"] or "[]")
        except ValueError:
            defs = []
        params = resolve_params(defs, src.get("params"))
    elif kind == "sql":
        sql, label = src.get("sql"), ""
        if not isinstance(sql, str) or not sql.strip():
            raise AppError("sql_empty")
        params = resolve_params([], src.get("params"))
    else:
        raise AppError("invalid_input", field="source.type")
    sql = sql.strip().rstrip(";").strip()
    for k in params:
        if k.startswith("_idf_"):
            raise AppError("invalid_param", name=k[:60])
    from_sql = "(\n%s\n)" % sql
    key = ("src", app.generation, sql, json.dumps(params, sort_keys=True, default=str))
    hit = app.cache.get(key)
    if hit and set(hit[1]) <= set(sandbox.allowed):
        cols = hit[0]
    else:
        res = sandbox.execute("SELECT * FROM %s LIMIT 200" % from_sql, params, limit=200)
        lowered = [c.lower() for c in res.columns]
        if len(set(lowered)) != len(lowered):
            raise AppError("view_duplicate_columns")
        cols = [{"name": c, "type": ty} for c, ty in zip(res.columns, infer_result_types(res.columns, res.rows))]
        app.cache.put(key, (cols, res.tables), len(cols))
    return Source(from_sql, cols, params, label, kind, src.get("id"))


# ---------- 编译 ----------
class Compiler:
    def __init__(self, source: Source, lang: str, today: date, week_start: str = "monday"):
        self.src, self.lang, self.today, self.week_start = source, lang, today, week_start
        self.params = dict(source.params)
        self._n = 0

    def bind(self, value) -> str:
        self._n += 1
        name = "_idf_%d" % self._n
        self.params[name] = value
        return ":" + name

    # ---- 取值转换 ----
    def _coerce(self, col: dict, v):
        typ = col["type"]
        try:
            if isinstance(v, bool) and typ != "boolean":
                raise ValueError
            if typ == "integer":
                return infer.parse_integer(v) if not isinstance(v, float) else infer.parse_real(v)
            if typ == "real":
                return infer.parse_real(v)
            if typ == "boolean":
                return infer.parse_boolean(v)
            if typ == "date":
                return infer.parse_date(v)
            if typ == "datetime":
                if not isinstance(v, str):
                    raise ValueError
                s = v.strip()
                return infer.parse_date(s) if len(s) <= 10 else infer.parse_datetime(s)
            if isinstance(v, (str, int, float)):
                return v if isinstance(v, str) else str(v)
            raise ValueError
        except (ValueError, OverflowError, TypeError):
            raise AppError("invalid_filter", column=col["name"]) from None

    @staticmethod
    def _next_day(d: str) -> str:
        try:
            return (date.fromisoformat(d[:10]) + timedelta(days=1)).isoformat()
        except (ValueError, OverflowError):
            raise AppError("invalid_filter", column="date") from None

    def filter_sql(self, f: dict):
        """把一个筛选条件编译成 SQL 片段；optional 的条件在列不存在时返回 None。"""
        if not isinstance(f, dict):
            raise AppError("invalid_input", field="filters")
        name = f.get("column")
        if f.get("optional") and (not isinstance(name, str) or name.lower() not in self.src.by_name):
            return None
        col = self.src.col(name)
        c = dbm.qi(col["name"])
        op, v = f.get("op"), f.get("value")
        typ = col["type"]
        if op not in OPS:
            raise AppError("invalid_filter", column=col["name"])
        if op == "is_null":
            return "%s IS NULL" % c
        if op == "not_null":
            return "%s IS NOT NULL" % c
        if op == "is_true":
            return "%s = 1" % c
        if op == "is_false":
            return "%s = 0" % c
        is_dt = typ == "datetime"
        if op == "relative":
            if typ not in ("date", "datetime") or not isinstance(v, dict):
                raise AppError("invalid_filter", column=col["name"])
            lo, hi = relative_range(v.get("mode", "last"), v.get("n", 1), v.get("unit"), self.today,
                                    self.week_start)
            return "(%s >= %s AND %s < %s)" % (c, self.bind(lo.isoformat()), c, self.bind(hi.isoformat()))
        if op in ("in", "not_in"):
            if not isinstance(v, list) or not v or len(v) > 500:
                raise AppError("invalid_filter", column=col["name"])
            marks = ", ".join(self.bind(self._coerce(col, x)) for x in v)
            return "%s %s (%s)" % (c, "IN" if op == "in" else "NOT IN", marks)
        if op in ("contains", "not_contains", "starts_with", "ends_with"):
            if not isinstance(v, (str, int, float)) or isinstance(v, bool) or v == "":
                raise AppError("invalid_filter", column=col["name"])
            esc = str(v).replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            pat = {"contains": "%" + esc + "%", "not_contains": "%" + esc + "%",
                   "starts_with": esc + "%", "ends_with": "%" + esc}[op]
            neg = "NOT " if op == "not_contains" else ""
            sql = "%s %sLIKE %s ESCAPE '\\'" % (c, neg, self.bind(pat))
            return "(%s OR %s IS NULL)" % (sql, c) if neg else sql
        if op == "between":
            lo, hi = v if isinstance(v, list) and len(v) == 2 else (v, f.get("value2"))
            parts = []
            if lo is not None and lo != "":
                parts.append("%s >= %s" % (c, self.bind(self._coerce(col, lo))))
            if hi is not None and hi != "":
                hv = self._coerce(col, hi)
                if is_dt and len(hv) == 10:  # 截止到“某一天”要包含这一整天
                    parts.append("%s < %s" % (c, self.bind(self._next_day(hv))))
                else:
                    parts.append("%s <= %s" % (c, self.bind(hv)))
            if not parts:
                return None
            return "(" + " AND ".join(parts) + ")"
        if v is None or v == "":
            raise AppError("invalid_filter", column=col["name"])
        val = self._coerce(col, v)
        if is_dt and len(val) == 10:
            nxt = self._next_day(val)
            if op == "eq":
                return "(%s >= %s AND %s < %s)" % (c, self.bind(val), c, self.bind(nxt))
            if op == "ne":
                return "(%s < %s OR %s >= %s OR %s IS NULL)" % (c, self.bind(val), c, self.bind(nxt), c)
            if op == "gt":
                return "%s >= %s" % (c, self.bind(nxt))
            if op == "lte":
                return "%s < %s" % (c, self.bind(nxt))
        sym = {"eq": "=", "ne": "!=", "gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[op]
        if op == "ne":
            return "(%s != %s OR %s IS NULL)" % (c, self.bind(val), c)
        return "%s %s %s" % (c, sym, self.bind(val))

    def where(self, filters) -> str:
        if filters is None:
            return ""
        if not isinstance(filters, list) or len(filters) > MAX_FILTERS:
            raise AppError("invalid_input", field="filters")
        parts = [p for p in (self.filter_sql(f) for f in filters) if p]
        return (" WHERE " + " AND ".join(parts)) if parts else ""

    def dim(self, d) -> dict:
        if isinstance(d, str):
            d = {"column": d}
        if not isinstance(d, dict):
            raise AppError("invalid_input", field="dimensions")
        col = self.src.col(d.get("column"))
        bucket = d.get("bucket") or None
        expr = dbm.qi(col["name"])
        typ = col["type"]
        label = col["name"]
        if bucket:
            if bucket not in BUCKETS:
                raise AppError("invalid_input", field="bucket")
            if typ not in ("date", "datetime"):
                raise AppError("bucket_requires_date", name=col["name"])
            expr = bucket_expr(expr, bucket, self.week_start)
            label = t("bucket.label", self.lang, col=col["name"], bucket=t("bucket." + bucket, self.lang))
            typ = "date" if bucket in ("day", "week") else "period"
        return {"expr": expr, "label": label, "type": typ, "bucket": bucket, "column": col["name"]}

    def measure(self, m) -> dict:
        if not isinstance(m, dict) or m.get("agg") not in AGGS:
            raise AppError("invalid_input", field="measures")
        agg = m["agg"]
        cname = m.get("column")
        if agg == "count" and not cname:
            return {"expr": "count(*)", "label": t("agg.count_rows", self.lang), "agg": agg, "type": "integer"}
        col = self.src.col(cname)
        c = dbm.qi(col["name"])
        if agg in NUMERIC_AGGS and col["type"] not in NUMERIC:
            raise AppError("measure_requires_number", name=col["name"], agg=t("aggname." + agg, self.lang))
        if agg == "count":
            expr = "count(%s)" % c
        elif agg == "count_distinct":
            expr = "count(DISTINCT %s)" % c
        elif agg in ("sum", "avg", "min", "max", "median", "stddev"):
            expr = "%s(%s)" % (agg, c)
        else:
            expr = "percentile(%s, %d)" % (c, int(agg[1:]))
        typ = "integer" if agg in ("count", "count_distinct") or (
            agg in ("sum", "min", "max") and col["type"] in ("integer", "boolean")) else \
            col["type"] if agg in ("min", "max") else "real"
        return {"expr": expr, "label": t("agg." + agg, self.lang, col=col["name"]), "agg": agg, "type": typ,
                "column": col["name"]}


def compile_query(source: Source, q: dict, lang: str, today: date, week_start: str = "monday",
                  extra_filters=None, default_limit: int = DEFAULT_ROWS):
    """返回 (sql, 参数, 结果列描述)。"""
    if not isinstance(q, dict):
        raise AppError("invalid_input", field="query")
    cp = Compiler(source, lang, today, week_start)
    dims_in = q.get("dimensions") or []
    meas_in = q.get("measures") or []
    if not isinstance(dims_in, list) or not isinstance(meas_in, list):
        raise AppError("invalid_input", field="query")
    if len(dims_in) > MAX_DIMS or len(meas_in) > MAX_MEASURES:
        raise AppError("too_many_fields")
    dims = [cp.dim(d) for d in dims_in]
    meas = [cp.measure(m) for m in meas_in]
    if not dims and not meas:
        raise AppError("query_empty")
    filters = list(q.get("filters") or []) if isinstance(q.get("filters") or [], list) else None
    if filters is None:
        raise AppError("invalid_input", field="filters")
    filters += [dict(f, optional=True) for f in (extra_filters or []) if isinstance(f, dict)]
    limit = q.get("limit", default_limit)
    if not isinstance(limit, int) or isinstance(limit, bool) or limit < 1:
        raise AppError("invalid_input", field="limit")
    limit = min(limit, MAX_ROWS)

    def where():
        return cp.where(filters)   # 每调用一次生成一套新的绑定参数（Top-N 的 CTE 里要再用一遍）

    cols_meta = [{"key": "d%d" % i, "label": d["label"], "type": d["type"], "role": "dimension",
                  "bucket": d["bucket"], "column": d["column"]} for i, d in enumerate(dims)]
    cols_meta += [{"key": "m%d" % i, "label": m["label"], "type": m["type"], "role": "measure",
                   "agg": m["agg"], "column": m.get("column")} for i, m in enumerate(meas)]

    # ---- 明细模式：没有度量，直接取列 ----
    if not meas:
        sql = "SELECT %s FROM %s%s" % (", ".join("%s AS d%d" % (d["expr"], i) for i, d in enumerate(dims)),
                                       source.from_sql, where())
        order = _order_clause(q.get("sort"), dims, meas, None, raw=True)
        return sql + order + " LIMIT %d" % limit, cp.params, cols_meta, None

    top = q.get("top_n")
    top_idx = None
    select_dims = ["%s AS d%d" % (d["expr"], i) for i, d in enumerate(dims)]
    group = [str(i + 1) for i in range(len(dims))]
    prefix = ""
    w_main = where()
    if top and dims:
        if not isinstance(top, dict) or not isinstance(top.get("n"), int) or isinstance(top.get("n"), bool) \
                or not 1 <= top["n"] <= 1000:
            raise AppError("invalid_input", field="top_n")
        top_idx = top.get("dimension", 0 if len(dims) == 1 else len(dims) - 1)
        if not isinstance(top_idx, int) or isinstance(top_idx, bool) or not 0 <= top_idx < len(dims):
            raise AppError("invalid_input", field="top_n.dimension")
        te = dims[top_idx]["expr"]
        prefix = "WITH _idf_top AS (SELECT %s AS k FROM %s%s GROUP BY 1 ORDER BY %s DESC, 1 LIMIT %d) " % (
            te, source.from_sql, where(), meas[0]["expr"], top["n"])
        in_top = ("(%s IN (SELECT k FROM _idf_top) OR (%s IS NULL AND EXISTS "
                  "(SELECT 1 FROM _idf_top WHERE k IS NULL)))" % (te, te))
        if top.get("other"):
            select_dims[top_idx] = "CASE WHEN %s THEN %s END AS d%d" % (in_top, te, top_idx)
            select_dims.append("CASE WHEN %s THEN 0 ELSE 1 END AS _idf_other" % in_top)
            group.append(str(len(dims) + 1))
        else:
            w_main = (w_main + " AND " if w_main else " WHERE ") + in_top
    has_other = bool(top and dims and top.get("other"))
    select = select_dims + ["%s AS m%d" % (m["expr"], i) for i, m in enumerate(meas)]
    sql = "%sSELECT %s FROM %s%s" % (prefix, ", ".join(select), source.from_sql, w_main)
    if group:
        sql += " GROUP BY " + ", ".join(group)
    sql += _order_clause(q.get("sort"), dims, meas, "_idf_other" if has_other else None,
                         other_primary=has_other and top_idx == 0)
    sql += " LIMIT %d" % limit
    return sql, cp.params, cols_meta, (top_idx if has_other else None)


def _order_clause(sort, dims, meas, other_col, raw=False, other_primary=False) -> str:
    parts = []
    if sort:
        if not isinstance(sort, dict) or sort.get("dir", "asc") not in ("asc", "desc"):
            raise AppError("invalid_input", field="sort")
        by = sort.get("by", "")
        try:
            kind, _, idx = str(by).partition(":")
            idx = int(idx)
            key = {"dim": "d", "measure": "m"}[kind] + str(idx)
            if not 0 <= idx < len(dims if kind == "dim" else meas):
                raise ValueError
        except (ValueError, KeyError):
            raise AppError("invalid_input", field="sort") from None
        parts.append("%s %s" % (key, sort.get("dir", "asc").upper()))
    elif not raw:
        if dims and (dims[0]["bucket"] or dims[0]["type"] in ("date", "datetime")):
            parts.append("d0 ASC")       # 时间维度默认按时间先后
        elif meas:
            parts.append("m0 DESC")      # 其余默认按第一个度量从大到小
    if other_col and other_primary:
        parts.insert(0, other_col + " ASC")   # “其他”永远排在最后
    elif other_col:
        parts.append(other_col + " ASC")
    # 追加维度列作为稳定的次级排序，保证结果可复现
    for i in range(len(dims) if not raw else 0):
        k = "d%d" % i
        if not any(p.startswith(k + " ") for p in parts):
            parts.append(k + " ASC")
    return (" ORDER BY " + ", ".join(parts)) if parts else ""


def cached_execute(app, sandbox: Sandbox, sql: str, params: dict, limit: int):
    """带缓存的沙箱执行。命中缓存时仍然检查：结果涉及的表必须都在当前身份的可读范围内。"""
    key = ("q", app.generation, sql, json.dumps(params, sort_keys=True, default=str), limit)
    hit = app.cache.get(key)
    if hit is not None and set(hit["tables"]) <= set(sandbox.allowed):
        return hit["columns"], hit["rows"], True
    res = sandbox.execute(sql, params, limit=limit)
    app.cache.put(key, {"columns": res.columns, "rows": res.rows, "tables": res.tables},
                  len(res.rows) * max(1, len(res.columns)))
    return res.columns, res.rows, False


def run_query(app, principal: Principal, source_spec, q: dict, lang: str, today: date | None = None,
              extra_filters=None, sandbox: Sandbox | None = None, default_limit: int = DEFAULT_ROWS) -> dict:
    """执行探索器查询，返回 {'columns': [...], 'rows': [...], 'other_index': ..., 'sql': ...}。"""
    settings = app.settings()
    today = today or today_in(settings["default_timezone"])
    sandbox = sandbox or Sandbox(app, principal)
    source = resolve_source(app, principal, sandbox, source_spec)
    sql, params, cols, other_idx = compile_query(source, q, lang, today, settings["week_start"], extra_filters,
                                                 default_limit)
    _names, rows, cached = cached_execute(app, sandbox, sql, params, MAX_ROWS)
    n_dims = sum(1 for c in cols if c["role"] == "dimension")
    out_rows = []
    other_rows = []
    for r in rows:
        r = list(r)
        if other_idx is not None:
            flag = r.pop(n_dims)   # _idf_other 紧跟在维度列之后
            other_rows.append(bool(flag))
        out_rows.append(r)
    return {"columns": cols, "rows": out_rows, "other_index": other_idx, "other_rows": other_rows,
            "sql": sql, "source": source, "cached": cached, "truncated": len(rows) >= MAX_ROWS}


def is_finite_number(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)
