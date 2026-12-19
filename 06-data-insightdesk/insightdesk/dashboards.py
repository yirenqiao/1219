"""保存的查询、图表与仪表盘：增删改查、磁贴渲染、仪表盘级筛选、分享链接。"""
from __future__ import annotations

import hashlib
import json
import re
import secrets

from . import db as dbm
from . import markdown
from .auth import Principal, can_edit, can_read, require_role
from .datasets import clean_name, clean_text, clean_visibility, get_columns, get_dataset
from .errors import AppError
from .explore import run_chart, validate_spec
from .sandbox import Sandbox

MAX_TILES = 60
MAX_FILTERS = 12
FILTER_KINDS = ("select", "text", "date_range", "number_range")
_PARAM_NAME = re.compile(r"^[A-Za-z_]\w{0,39}$")


# ---------- 通用的“带所有者 / 共享范围的对象” ----------
def _get(meta, table: str, obj_id, principal: Principal, edit=False):
    try:
        obj_id = int(obj_id)
    except (TypeError, ValueError):
        raise AppError("not_found") from None
    row = meta.execute("SELECT * FROM %s WHERE id = ?" % table, (obj_id,)).fetchone()
    if not row or not can_read(principal, row):
        raise AppError("not_found")
    if edit and not can_edit(principal, row):
        raise AppError("forbidden")
    return row


def _owner_name(meta, owner_id) -> str:
    r = meta.execute("SELECT display_name FROM users WHERE id = ?", (owner_id,)).fetchone()
    return r["display_name"] if r else ""


def _base(meta, row, principal) -> dict:
    return {"id": row["id"], "name": row["name"], "visibility": row["visibility"], "owner_id": row["owner_id"],
            "owner": _owner_name(meta, row["owner_id"]), "created_at": row["created_at"],
            "updated_at": row["updated_at"], "can_edit": can_edit(principal, row)}


# ---------- 保存的查询 ----------
def clean_params(defs) -> list[dict]:
    if defs is None:
        return []
    if not isinstance(defs, list) or len(defs) > 30:
        raise AppError("invalid_input", field="params")
    out, seen = [], set()
    for d in defs:
        if not isinstance(d, dict) or not isinstance(d.get("name"), str) or not _PARAM_NAME.match(d["name"]) \
                or d["name"].startswith("_idf_") or d["name"] in seen:
            raise AppError("invalid_input", field="params")
        typ = d.get("type", "text")
        default = d.get("default")
        if typ not in ("text", "number", "date") or not (default is None or isinstance(default, (str, int, float))):
            raise AppError("invalid_input", field="params")
        seen.add(d["name"])
        out.append({"name": d["name"], "type": typ, "default": default,
                    "label": str(d.get("label") or "")[:80]})
    return out


def query_public(meta, row, principal) -> dict:
    d = _base(meta, row, principal)
    d.update({"description": row["description"], "sql": row["sql"], "params": json.loads(row["params"] or "[]")})
    return d


def list_queries(app, principal) -> list[dict]:
    with app.meta() as m:
        return [query_public(m, r, principal) for r in m.execute("SELECT * FROM queries ORDER BY name COLLATE NOCASE")
                if can_read(principal, r)]


def save_query(app, principal, body: dict, query_id=None, ip="") -> dict:
    require_role(principal, "editor")
    sql = body.get("sql")
    if not isinstance(sql, str) or not sql.strip():
        raise AppError("sql_empty")
    if len(sql) > 200000:
        raise AppError("sql_too_long", max=200000)
    now = dbm.now_iso()
    with app.meta() as m, dbm.tx(m):
        old = _get(m, "queries", query_id, principal, edit=True) if query_id is not None else None
        # 修改时没有提交的字段保持原值
        name = clean_name(body.get("name")) if "name" in body or old is None else old["name"]
        vis = clean_visibility(body.get("visibility", "private")) if "visibility" in body or old is None \
            else old["visibility"]
        desc = clean_text(body.get("description")) if "description" in body or old is None else old["description"]
        params = json.dumps(clean_params(body.get("params")), ensure_ascii=False) if "params" in body or old is None \
            else old["params"]
        if query_id is None:
            qid = m.execute("INSERT INTO queries(name, description, owner_id, visibility, sql, params, created_at,"
                            " updated_at) VALUES (?,?,?,?,?,?,?,?)",
                            (name, desc, principal.id, vis, sql, params, now, now)).lastrowid
        else:
            qid = old["id"]
            m.execute("UPDATE queries SET name=?, description=?, visibility=?, sql=?, params=?, updated_at=? "
                      "WHERE id=?", (name, desc, vis, sql, params, now, qid))
        app.audit(principal, "query.save", "query:%d" % qid, {"name": name}, ip, conn=m)
        out = query_public(m, m.execute("SELECT * FROM queries WHERE id = ?", (qid,)).fetchone(), principal)
    app.bump()
    return out


def delete_query(app, principal, query_id, ip=""):
    with app.meta() as m, dbm.tx(m):
        row = _get(m, "queries", query_id, principal, edit=True)
        m.execute("DELETE FROM queries WHERE id = ?", (row["id"],))
        app.audit(principal, "query.delete", "query:%d" % row["id"], {"name": row["name"]}, ip, conn=m)
    app.bump()


# ---------- 图表 ----------
def chart_public(meta, row, principal, with_spec=True) -> dict:
    d = _base(meta, row, principal)
    spec = json.loads(row["spec"])
    d["type"] = spec.get("chart", {}).get("type")
    if with_spec:
        d["spec"] = spec
    return d


def list_charts(app, principal) -> list[dict]:
    with app.meta() as m:
        return [chart_public(m, r, principal, False)
                for r in m.execute("SELECT * FROM charts ORDER BY name COLLATE NOCASE") if can_read(principal, r)]


def save_chart(app, principal, body: dict, chart_id=None, ip="") -> dict:
    require_role(principal, "editor")
    old = None
    if chart_id is not None:
        with app.meta() as m:
            old = _get(m, "charts", chart_id, principal, edit=True)
    name = clean_name(body.get("name")) if "name" in body or old is None else old["name"]
    vis = clean_visibility(body.get("visibility", "private")) if "visibility" in body or old is None else old["visibility"]
    spec = validate_spec(body.get("spec"))
    # 保存前试运行一次：规格有问题（列不存在、类型不对）当场报错，而不是等到仪表盘上才发现
    run_chart(app, principal, spec, "en", 400, 240)
    now = dbm.now_iso()
    with app.meta() as m, dbm.tx(m):
        if chart_id is None:
            cid = m.execute("INSERT INTO charts(name, owner_id, visibility, spec, created_at, updated_at) "
                            "VALUES (?,?,?,?,?,?)", (name, principal.id, vis, json.dumps(spec, ensure_ascii=False),
                                                    now, now)).lastrowid
        else:
            cid = _get(m, "charts", chart_id, principal, edit=True)["id"]
            m.execute("UPDATE charts SET name=?, visibility=?, spec=?, updated_at=? WHERE id=?",
                      (name, vis, json.dumps(spec, ensure_ascii=False), now, cid))
        app.audit(principal, "chart.save", "chart:%d" % cid, {"name": name}, ip, conn=m)
        return chart_public(m, m.execute("SELECT * FROM charts WHERE id = ?", (cid,)).fetchone(), principal)


def delete_chart(app, principal, chart_id, ip=""):
    with app.meta() as m, dbm.tx(m):
        row = _get(m, "charts", chart_id, principal, edit=True)
        m.execute("DELETE FROM charts WHERE id = ?", (row["id"],))
        app.audit(principal, "chart.delete", "chart:%d" % row["id"], {"name": row["name"]}, ip, conn=m)


# ---------- 仪表盘 ----------
def clean_tiles(meta, principal, tiles) -> list[dict]:
    if tiles is None:
        return []
    if not isinstance(tiles, list) or len(tiles) > MAX_TILES:
        raise AppError("invalid_input", field="tiles")
    out, seen = [], set()
    for tile in tiles:
        if not isinstance(tile, dict) or tile.get("type") not in ("chart", "text"):
            raise AppError("invalid_input", field="tiles")
        tid = tile.get("id")
        if not isinstance(tid, str) or not re.match(r"^[A-Za-z0-9_-]{1,32}$", tid) or tid in seen:
            tid = secrets.token_hex(6)
        seen.add(tid)
        w, h = tile.get("w", 6), tile.get("h", 2)
        if not isinstance(w, int) or isinstance(w, bool) or not 2 <= w <= 12 \
                or not isinstance(h, int) or isinstance(h, bool) or not 1 <= h <= 6:
            raise AppError("invalid_input", field="tiles.size")
        item = {"id": tid, "type": tile["type"], "w": w, "h": h,
                "title": clean_text(tile.get("title"), "tiles.title", 120).strip()}
        if tile["type"] == "chart":
            row = _get(meta, "charts", tile.get("chart_id"), principal)   # 只能放自己看得到的图表
            item["chart_id"] = row["id"]
        else:
            item["text"] = clean_text(tile.get("text"), "tiles.text", markdown.MAX_TEXT)
        out.append(item)
    return out


def clean_filters(meta, principal, filters) -> list[dict]:
    if filters is None:
        return []
    if not isinstance(filters, list) or len(filters) > MAX_FILTERS:
        raise AppError("invalid_input", field="filters")
    out, seen = [], set()
    for f in filters:
        if not isinstance(f, dict) or f.get("kind") not in FILTER_KINDS:
            raise AppError("invalid_input", field="filters")
        fid = f.get("id")
        if not isinstance(fid, str) or not re.match(r"^[A-Za-z0-9_-]{1,32}$", fid) or fid in seen:
            fid = secrets.token_hex(6)
        seen.add(fid)
        column = clean_name(f.get("column"), "filters.column", 100)
        item = {"id": fid, "kind": f["kind"], "column": column,
                "label": clean_text(f.get("label"), "filters.label", 80).strip() or column}
        if f.get("dataset_id") is not None:
            item["dataset_id"] = get_dataset(meta, f["dataset_id"], principal)["id"]
        if f.get("default") is not None:
            filter_to_query(item, f["default"])   # 校验默认值的形状
            item["default"] = f["default"]
        out.append(item)
    return out


def filter_to_query(fdef: dict, value):
    """把一个仪表盘筛选器的取值翻译成查询筛选条件；取值为空表示“不过滤”。"""
    col = fdef["column"]
    kind = fdef["kind"]
    if value is None or value == "" or value == [] or value == {}:
        return None
    if kind == "select":
        vals = value if isinstance(value, list) else [value]
        if len(vals) > 200 or not all(isinstance(v, (str, int, float)) and not isinstance(v, bool) for v in vals):
            raise AppError("invalid_filter", column=col)
        return {"column": col, "op": "in", "value": vals}
    if kind == "text":
        if not isinstance(value, str) or len(value) > 200:
            raise AppError("invalid_filter", column=col)
        return {"column": col, "op": "contains", "value": value}
    if not isinstance(value, dict):
        raise AppError("invalid_filter", column=col)
    if kind == "date_range":
        if isinstance(value.get("relative"), dict):
            return {"column": col, "op": "relative", "value": value["relative"]}
        lo, hi = value.get("from"), value.get("to")
        if not lo and not hi:
            return None
        return {"column": col, "op": "between", "value": [lo or None, hi or None]}
    lo, hi = value.get("min"), value.get("max")
    if lo in (None, "") and hi in (None, ""):
        return None
    return {"column": col, "op": "between", "value": [lo, hi]}


def filters_for(dash_row, values) -> list[dict]:
    """values: {筛选器 id: 取值}。未提供取值的筛选器使用它的默认值。只接受仪表盘上定义过的筛选器。"""
    defs = json.loads(dash_row["filters"] or "[]")
    values = values if isinstance(values, dict) else {}
    out = []
    for d in defs:
        v = values[d["id"]] if d["id"] in values else d.get("default")
        q = filter_to_query(d, v)
        if q:
            out.append(q)
    return out


def dashboard_public(meta, row, principal, full=True) -> dict:
    d = _base(meta, row, principal)
    d.update({"description": row["description"], "refresh_seconds": row["refresh_seconds"],
              "shared": bool(row["share_token_hash"]), "share_created_at": row["share_created_at"]})
    tiles = json.loads(row["tiles"] or "[]")
    d["tile_count"] = len(tiles)
    if full:
        for tile in tiles:
            if tile["type"] == "chart":
                c = meta.execute("SELECT name, spec FROM charts WHERE id = ?", (tile["chart_id"],)).fetchone()
                tile["chart_name"] = c["name"] if c else None
                tile["chart_type"] = json.loads(c["spec"]).get("chart", {}).get("type") if c else None
        d["tiles"] = tiles
        d["filters"] = json.loads(row["filters"] or "[]")
    return d


def list_dashboards(app, principal) -> list[dict]:
    with app.meta() as m:
        return [dashboard_public(m, r, principal, False)
                for r in m.execute("SELECT * FROM dashboards ORDER BY name COLLATE NOCASE")
                if can_read(principal, r)]


def save_dashboard(app, principal, body: dict, dash_id=None, ip="") -> dict:
    require_role(principal, "editor")
    now = dbm.now_iso()
    with app.meta() as m:
        old = _get(m, "dashboards", dash_id, principal, edit=True) if dash_id is not None else None
        name = clean_name(body.get("name")) if "name" in body or old is None else old["name"]
        desc = clean_text(body.get("description")) if "description" in body or old is None else old["description"]
        vis = clean_visibility(body.get("visibility", "private")) if "visibility" in body or old is None \
            else old["visibility"]
        tiles = json.dumps(clean_tiles(m, principal, body.get("tiles")), ensure_ascii=False) \
            if "tiles" in body or old is None else old["tiles"]
        filters = json.dumps(clean_filters(m, principal, body.get("filters")), ensure_ascii=False) \
            if "filters" in body or old is None else old["filters"]
        refresh = body.get("refresh_seconds", old["refresh_seconds"] if old else 0)
        if not isinstance(refresh, int) or isinstance(refresh, bool) or not (refresh == 0 or 10 <= refresh <= 86400):
            raise AppError("invalid_input", field="refresh_seconds")
        with dbm.tx(m):
            if old is None:
                did = m.execute("INSERT INTO dashboards(name, description, owner_id, visibility, tiles, filters,"
                                " refresh_seconds, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
                                (name, desc, principal.id, vis, tiles, filters, refresh, now, now)).lastrowid
            else:
                did = old["id"]
                m.execute("UPDATE dashboards SET name=?, description=?, visibility=?, tiles=?, filters=?,"
                          " refresh_seconds=?, updated_at=? WHERE id=?",
                          (name, desc, vis, tiles, filters, refresh, now, did))
            app.audit(principal, "dashboard.save", "dashboard:%d" % did, {"name": name}, ip, conn=m)
        return dashboard_public(m, m.execute("SELECT * FROM dashboards WHERE id = ?", (did,)).fetchone(), principal)


def delete_dashboard(app, principal, dash_id, ip=""):
    with app.meta() as m, dbm.tx(m):
        row = _get(m, "dashboards", dash_id, principal, edit=True)
        m.execute("DELETE FROM dashboards WHERE id = ?", (row["id"],))
        app.audit(principal, "dashboard.delete", "dashboard:%d" % row["id"], {"name": row["name"]}, ip, conn=m)


# ---------- 分享 ----------
def _hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def create_share(app, principal, dash_id, ip="") -> str:
    """生成（或重新生成）只读分享链接的令牌。数据库只保存它的 SHA-256，明文只在此刻返回一次。"""
    token = secrets.token_urlsafe(24)
    with app.meta() as m, dbm.tx(m):
        row = _get(m, "dashboards", dash_id, principal, edit=True)
        m.execute("UPDATE dashboards SET share_token_hash = ?, share_created_at = ? WHERE id = ?",
                  (_hash(token), dbm.now_iso(), row["id"]))
        app.audit(principal, "dashboard.share", "dashboard:%d" % row["id"], {"name": row["name"]}, ip, conn=m)
    return token


def revoke_share(app, principal, dash_id, ip=""):
    with app.meta() as m, dbm.tx(m):
        row = _get(m, "dashboards", dash_id, principal, edit=True)
        m.execute("UPDATE dashboards SET share_token_hash = NULL, share_created_at = NULL WHERE id = ?",
                  (row["id"],))
        app.audit(principal, "dashboard.unshare", "dashboard:%d" % row["id"], {"name": row["name"]}, ip, conn=m)


def resolve_share(app, token):
    """按分享令牌找到仪表盘，并构造一个“以所有者的数据权限、只读”的身份。所有者被停用或删除后链接失效。"""
    if not isinstance(token, str) or not re.match(r"^[A-Za-z0-9_-]{20,64}$", token):
        raise AppError("share_not_found")
    with app.meta() as m:
        row = m.execute("SELECT * FROM dashboards WHERE share_token_hash = ?", (_hash(token),)).fetchone()
        if not row:
            raise AppError("share_not_found")
        owner = m.execute("SELECT * FROM users WHERE id = ? AND active = 1", (row["owner_id"],)).fetchone()
        if not owner:
            raise AppError("share_not_found")
    return row, Principal(owner["id"], owner["username"], owner["role"], kind="share",
                          display_name=owner["display_name"])


def owner_principal(app, owner_id) -> Principal | None:
    """定时报告 / 告警以对象所有者的身份执行；所有者不存在或已停用时返回 None。"""
    with app.meta() as m:
        owner = m.execute("SELECT * FROM users WHERE id = ? AND active = 1", (owner_id,)).fetchone()
    if not owner:
        return None
    return Principal(owner["id"], owner["username"], owner["role"], display_name=owner["display_name"],
                     lang=owner["lang"])


# ---------- 渲染 ----------
def tile_size(tile: dict, width=None):
    """磁贴的像素尺寸：宽度由前端量出来传入（报告用固定版心），高度由“行高单位”决定。"""
    h = 120 * int(tile.get("h", 2)) + 40
    return width, h


def render_tile(app, principal, dash_row, tile: dict, values, lang: str, width=None, sandbox=None) -> dict:
    """渲染一个磁贴。出错时返回 {'error': 文案, 'code': 码}，不让一个磁贴拖垮整个仪表盘。"""
    out = {"id": tile["id"], "type": tile["type"], "title": tile.get("title") or ""}
    if tile["type"] == "text":
        out["blocks"] = markdown.parse(tile.get("text") or "")
        return out
    with app.meta() as m:
        c = m.execute("SELECT * FROM charts WHERE id = ?", (tile["chart_id"],)).fetchone()
    if not c:
        out.update({"error": AppError("chart_missing").message(lang), "code": "chart_missing"})
        return out
    out["title"] = out["title"] or c["name"]
    out["chart_id"] = c["id"]
    try:
        spec = json.loads(c["spec"])
        extra = filters_for(dash_row, values)
        _w, h = tile_size(tile)
        res = run_chart(app, principal, spec, lang, width, h, extra_filters=extra, sandbox=sandbox)
        res.pop("sql", None)
        out.update(res)
        # 表格类磁贴只带前 500 行，避免把上万行塞进页面
        if len(out["table"]["rows"]) > 500:
            out["table"] = dict(out["table"], rows=out["table"]["rows"][:500], clipped=True)
    except AppError as e:
        out.update({"error": e.message(lang), "code": e.code})
    return out


def get_tile(dash_row, tile_id: str) -> dict:
    for tile in json.loads(dash_row["tiles"] or "[]"):
        if tile["id"] == tile_id:
            return tile
    raise AppError("not_found")


def filter_options(app, principal, dash_row, filter_id: str) -> list:
    """下拉筛选器的候选值：取指定数据集里该列出现次数最多的 200 个值。"""
    defs = json.loads(dash_row["filters"] or "[]")
    f = next((d for d in defs if d["id"] == filter_id), None)
    if not f:
        raise AppError("not_found")
    if f["kind"] != "select" or not f.get("dataset_id"):
        return []
    with app.meta() as m:
        ds = get_dataset(m, f["dataset_id"], principal)
        cols = {c["name"].lower(): c["name"] for c in get_columns(m, ds["id"])}
    name = cols.get(f["column"].lower())
    if not name:
        return []
    sql = "SELECT %s AS v, count(*) AS n FROM %s WHERE %s IS NOT NULL GROUP BY 1 ORDER BY n DESC, 1 LIMIT 200" % (
        dbm.qi(name), dbm.qi(ds["table_name"]), dbm.qi(name))
    res = Sandbox(app, principal).execute(sql, limit=200)
    return [r[0] for r in res.rows]
