"""数据集：元数据、权限、重命名 / 删除、SQL 视图、数据预览。"""
from __future__ import annotations

import json
import re
import sqlite3
import unicodedata

from . import db as dbm
from .auth import Principal, can_edit, can_read, require_role, VISIBILITIES
from .errors import AppError
from .sandbox import Sandbox

SQL_TYPES = {"integer": "INTEGER", "real": "REAL", "boolean": "INTEGER", "date": "TEXT", "datetime": "TEXT",
             "text": "TEXT"}
_ISO_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ISO_DT = re.compile(r"^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$")
MAX_NAME = 120


def clean_name(name, field="name", max_len=MAX_NAME) -> str:
    """校验显示名称：必须是非空字符串，去掉控制字符。"""
    if not isinstance(name, str):
        raise AppError("invalid_input", field=field)
    s = re.sub(r"[\x00-\x1f\x7f]+", " ", name).strip()
    if not s or len(s) > max_len:
        raise AppError("invalid_input", field=field)
    return s


def clean_text(text, field="description", max_len=2000) -> str:
    if text is None:
        return ""
    if not isinstance(text, str) or len(text) > max_len:
        raise AppError("invalid_input", field=field)
    return text.replace("\x00", "")


def clean_visibility(v) -> str:
    if v not in VISIBILITIES:
        raise AppError("invalid_input", field="visibility")
    return v


def make_table_name(meta, name: str, exclude_id=None) -> str:
    """由显示名称生成在 SQL 里使用的表名：保留字母数字（含中日文），其余变下划线，并保证唯一。"""
    s = unicodedata.normalize("NFKC", name)
    s = re.sub(r"\W+", "_", s, flags=re.UNICODE).strip("_")[:60].strip("_")
    if not s:
        s = "dataset"
    if s[0].isdigit():
        s = "t_" + s
    if s.lower().startswith(("sqlite_", "_insightdesk", "pragma_")):
        s = "t_" + s
    base, k = s, 2
    while meta.execute("SELECT 1 FROM datasets WHERE table_name = ? AND id IS NOT ?", (s, exclude_id)).fetchone():
        s = "%s_%d" % (base, k)
        k += 1
    return s


def validate_table_name(meta, table_name, exclude_id=None) -> str:
    """用户自己指定 SQL 表名时的校验。"""
    if not isinstance(table_name, str) or not re.match(r"^[^\W\d]\w{0,59}$", table_name, re.UNICODE):
        raise AppError("invalid_table_name")
    if table_name.lower().startswith(("sqlite_", "_insightdesk", "pragma_")):
        raise AppError("invalid_table_name")
    if meta.execute("SELECT 1 FROM datasets WHERE table_name = ? AND id IS NOT ?",
                    (table_name, exclude_id)).fetchone():
        raise AppError("name_taken", name=table_name)
    return table_name


def get_columns(meta, dataset_id: int) -> list[dict]:
    return [{"name": r["name"], "type": r["type"]} for r in meta.execute(
        "SELECT name, type FROM dataset_columns WHERE dataset_id = ? ORDER BY position", (dataset_id,))]


def set_columns(meta, dataset_id: int, columns: list[dict]):
    meta.execute("DELETE FROM dataset_columns WHERE dataset_id = ?", (dataset_id,))
    meta.executemany("INSERT INTO dataset_columns(dataset_id, position, name, type) VALUES (?,?,?,?)",
                     [(dataset_id, i, c["name"], c["type"]) for i, c in enumerate(columns)])


def get_dataset(meta, dataset_id, principal: Principal, edit: bool = False):
    """取数据集并检查权限。无权读取时同样返回 not_found，不泄露它是否存在。"""
    try:
        dataset_id = int(dataset_id)
    except (TypeError, ValueError):
        raise AppError("not_found") from None
    row = meta.execute("SELECT * FROM datasets WHERE id = ?", (dataset_id,)).fetchone()
    if not row or not can_read(principal, row):
        raise AppError("not_found")
    if edit and not can_edit(principal, row):
        raise AppError("forbidden")
    return row


def public(meta, row, principal: Principal, with_columns: bool = True) -> dict:
    owner = meta.execute("SELECT username, display_name FROM users WHERE id = ?", (row["owner_id"],)).fetchone()
    d = {
        "id": row["id"], "name": row["name"], "table_name": row["table_name"], "kind": row["kind"],
        "visibility": row["visibility"], "description": row["description"], "row_count": row["row_count"],
        "version": row["version"], "owner_id": row["owner_id"],
        "owner": owner["display_name"] if owner else "", "source_name": row["source_name"],
        "created_at": row["created_at"], "updated_at": row["updated_at"],
        "can_edit": can_edit(principal, row),
    }
    if row["kind"] == "view":
        d["sql"] = row["sql"]
    if with_columns:
        d["columns"] = get_columns(meta, row["id"])
        try:
            d["import_info"] = json.loads(row["import_info"] or "{}")
        except ValueError:
            d["import_info"] = {}
    return d


def list_datasets(app, principal: Principal) -> list[dict]:
    with app.meta() as m:
        rows = m.execute("SELECT * FROM datasets ORDER BY name COLLATE NOCASE, id").fetchall()
        return [public(m, r, principal) for r in rows if can_read(principal, r)]


def update_dataset(app, principal: Principal, dataset_id, body: dict, ip="") -> dict:
    with app.meta() as m:
        row = get_dataset(m, dataset_id, principal, edit=True)
        name = clean_name(body["name"]) if "name" in body else row["name"]
        desc = clean_text(body.get("description")) if "description" in body else row["description"]
        vis = clean_visibility(body["visibility"]) if "visibility" in body else row["visibility"]
        table_name = row["table_name"]
        if "table_name" in body and body["table_name"] != row["table_name"]:
            table_name = validate_table_name(m, body["table_name"], row["id"])
            if row["kind"] == "view":
                raise AppError("view_rename_unsupported")
            if _dependents(m, row["table_name"]):
                raise AppError("dataset_in_use", names=", ".join(_dependents(m, row["table_name"])))
            with app.data(readonly=False) as d:
                d.execute("PRAGMA legacy_alter_table = ON")
                d.execute("ALTER TABLE %s RENAME TO %s" % (dbm.qi(row["table_name"]), dbm.qi(table_name)))
        with dbm.tx(m):
            m.execute("UPDATE datasets SET name=?, description=?, visibility=?, table_name=?, updated_at=? "
                      "WHERE id=?", (name, desc, vis, table_name, dbm.now_iso(), row["id"]))
            app.audit(principal, "dataset.update", "dataset:%d" % row["id"],
                      {"name": name, "visibility": vis, "table_name": table_name}, ip, conn=m)
        app.bump()
        return public(m, m.execute("SELECT * FROM datasets WHERE id = ?", (row["id"],)).fetchone(), principal)


def _dependents(meta, table_name: str) -> list[str]:
    """哪些视图依赖这张表。"""
    out = []
    for r in meta.execute("SELECT name, depends FROM datasets WHERE kind = 'view'"):
        try:
            deps = json.loads(r["depends"] or "[]")
        except ValueError:
            deps = []
        if table_name.lower() in deps:
            out.append(r["name"])
    return out


def delete_dataset(app, principal: Principal, dataset_id, ip=""):
    with app.meta() as m:
        row = get_dataset(m, dataset_id, principal, edit=True)
        deps = _dependents(m, row["table_name"])
        if deps:
            raise AppError("dataset_in_use", names=", ".join(deps[:5]))
        with app.import_lock:
            with app.data(readonly=False) as d:
                d.execute("DROP %s IF EXISTS %s" % ("VIEW" if row["kind"] == "view" else "TABLE",
                                                    dbm.qi(row["table_name"])))
        with dbm.tx(m):
            m.execute("DELETE FROM datasets WHERE id = ?", (row["id"],))
            app.audit(principal, "dataset.delete", "dataset:%d" % row["id"], {"name": row["name"]}, ip, conn=m)
    app.bump()


def infer_result_types(columns: list[str], rows: list) -> list[str]:
    """根据查询结果的取值猜列类型（视图、SQL 结果转图表时使用）。"""
    types = []
    for i in range(len(columns)):
        kinds = set()
        for r in rows:
            v = r[i]
            if v is None:
                continue
            if isinstance(v, bool) or isinstance(v, int):
                kinds.add("integer")
            elif isinstance(v, float):
                kinds.add("real")
            elif isinstance(v, str):
                kinds.add("date" if _ISO_DATE.match(v) else "datetime" if _ISO_DT.match(v) else "text")
            else:
                kinds.add("text")
        if not kinds:
            types.append("text")
        elif kinds <= {"integer"}:
            types.append("integer")
        elif kinds <= {"integer", "real"}:
            types.append("real")
        elif len(kinds) == 1:
            types.append(kinds.pop())
        elif kinds <= {"date", "datetime"}:
            types.append("datetime")
        else:
            types.append("text")
    return types


def save_view(app, principal: Principal, body: dict, dataset_id=None, ip="") -> dict:
    """创建或修改 SQL 视图（计算列、跨数据集关联都通过它实现）。

    视图定义先在沙箱里以创建者的权限试运行：既验证它是一条合法的 SELECT，也保证创建者
    只能引用自己有权读取的数据集。之后别人查询这个视图时，授权回调仍会逐张检查底层表的权限。
    """
    require_role(principal, "editor")
    sql = body.get("sql")
    if not isinstance(sql, str) or not sql.strip():
        raise AppError("sql_empty")
    sql = sql.strip().rstrip(";").strip()
    sb = Sandbox(app, principal)
    res = sb.execute("SELECT * FROM (\n%s\n) LIMIT 500" % sql)
    if not res.columns:
        raise AppError("sql_error", detail="no columns")
    lowered = [c.lower() for c in res.columns]
    if len(set(lowered)) != len(lowered) or any(not c.strip() for c in res.columns):
        raise AppError("view_duplicate_columns")
    deps = res.tables
    with app.meta() as m:
        old = get_dataset(m, dataset_id, principal, edit=True) if dataset_id is not None else None
        if old is not None and old["kind"] != "view":
            raise AppError("invalid_input", field="kind")
        # 修改时没有提交的字段保持原值（不能因为漏传 visibility 就把共享的视图悄悄变成私有）
        name = clean_name(body.get("name")) if "name" in body or old is None else old["name"]
        vis = clean_visibility(body.get("visibility", "private")) if "visibility" in body or old is None \
            else old["visibility"]
        desc = clean_text(body.get("description")) if "description" in body or old is None else old["description"]
        if old is not None and old["table_name"].lower() in deps:
            raise AppError("view_self_reference")
        if old is not None:
            table_name = old["table_name"]
        elif body.get("table_name"):
            table_name = validate_table_name(m, body["table_name"])
        else:
            table_name = make_table_name(m, name)
        with app.import_lock:
            with app.data(readonly=False) as d:
                try:
                    with dbm.tx(d):
                        if old is not None:
                            d.execute("DROP VIEW IF EXISTS %s" % dbm.qi(table_name))
                        # execute() 一次只接受一条语句，定义里夹带的第二条语句会直接报错
                        d.execute("CREATE VIEW %s AS\n%s" % (dbm.qi(table_name), sql))
                        d.execute("SELECT * FROM %s LIMIT 0" % dbm.qi(table_name))
                except (sqlite3.Error, sqlite3.Warning) as e:
                    raise AppError("sql_error", detail=str(e)[:300]) from None
        cols = [{"name": c, "type": t} for c, t in zip(res.columns, infer_result_types(res.columns, res.rows))]
        now = dbm.now_iso()
        with dbm.tx(m):
            if old is None:
                cur = m.execute(
                    "INSERT INTO datasets(name, table_name, kind, owner_id, visibility, description, sql, depends,"
                    " created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                    (name, table_name, "view", principal.id, vis, desc, sql, json.dumps(deps), now, now))
                did = cur.lastrowid
            else:
                did = old["id"]
                m.execute("UPDATE datasets SET name=?, visibility=?, description=?, sql=?, depends=?, "
                          "version=version+1, updated_at=? WHERE id=?",
                          (name, vis, desc, sql, json.dumps(deps), now, did))
                m.execute("DELETE FROM profiles WHERE dataset_id = ?", (did,))
            set_columns(m, did, cols)
            app.audit(principal, "view.save", "dataset:%d" % did, {"name": name}, ip, conn=m)
        app.bump()
        return public(m, m.execute("SELECT * FROM datasets WHERE id = ?", (did,)).fetchone(), principal)


def dataset_rows(app, principal: Principal, dataset_id, limit=100, offset=0, sort=None, desc=False) -> dict:
    """数据预览（分页，可按一列排序）。走沙箱执行，因此视图底层表的权限同样被检查。"""
    with app.meta() as m:
        row = get_dataset(m, dataset_id, principal)
        cols = get_columns(m, row["id"])
    limit = max(1, min(int(limit), 500))
    offset = max(0, int(offset))
    sql = "SELECT * FROM %s" % dbm.qi(row["table_name"])
    if sort is not None:
        if sort not in [c["name"] for c in cols]:
            raise AppError("unknown_column", name=str(sort)[:100])
        sql += " ORDER BY %s %s" % (dbm.qi(sort), "DESC" if desc else "ASC")
    sql += " LIMIT %d OFFSET %d" % (limit + 1, offset)
    res = Sandbox(app, principal).execute(sql, limit=limit + 1)
    has_more = len(res.rows) > limit
    return {"columns": cols, "rows": res.rows[:limit], "offset": offset, "has_more": has_more,
            "row_count": row["row_count"]}


def storage_usage(app) -> dict:
    """存储占用：数据库文件、上传与报告目录，以及每个数据集占用的字节数（依赖 dbstat，没有时为 None）。"""
    import os

    def dir_size(path):
        total = 0
        for root, _dirs, files in os.walk(path):
            for f in files:
                try:
                    total += os.path.getsize(os.path.join(root, f))
                except OSError:
                    pass
        return total

    def file_size(path):
        return sum(os.path.getsize(p) for p in (path, path + "-wal") if os.path.exists(p))

    per = {}
    with app.data() as d:
        try:
            for r in d.execute("SELECT name, sum(pgsize) AS b FROM dbstat GROUP BY name"):
                per[r["name"].lower()] = r["b"]
        except sqlite3.Error:
            per = None
    with app.meta() as m:
        datasets = [{"id": r["id"], "name": r["name"], "kind": r["kind"], "row_count": r["row_count"],
                     "bytes": (per.get(r["table_name"].lower()) if per is not None and r["kind"] == "table"
                               else None)}
                    for r in m.execute("SELECT * FROM datasets ORDER BY name COLLATE NOCASE")]
    return {"meta_bytes": file_size(app.meta_path), "data_bytes": file_size(app.data_path),
            "uploads_bytes": dir_size(app.upload_dir), "reports_bytes": dir_size(app.report_dir),
            "datasets": datasets}

