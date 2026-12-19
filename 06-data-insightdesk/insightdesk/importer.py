"""数据导入：上传暂存 → 预览（推断类型）→ 提交（建表 / 追加 / 替换）。

上传的文件只会写到数据目录下的 uploads/<随机 32 位十六进制>.bin，文件名完全由服务器生成；
用户提供的文件名只作为展示和判断格式用，从不参与拼接路径。
"""
from __future__ import annotations

import json
import os
import re
import secrets
import sqlite3
import time

from . import db as dbm
from . import infer
from .auth import Principal, require_role
from .datasets import (SQL_TYPES, clean_name, clean_text, clean_visibility, get_columns, get_dataset,
                       make_table_name, set_columns, validate_table_name)
from .errors import AppError
from .readers import MAX_COLUMNS, Source, clean_column_names, open_source

PREVIEW_ROWS = 50
INFER_ROWS = 5000
BATCH = 20000
MAX_ERROR_SAMPLES = 200
UPLOAD_TTL = 24 * 3600
_ID_RE = re.compile(r"^[0-9a-f]{32}$")


# ---------- 上传暂存 ----------
def _paths(app, upload_id: str):
    if not isinstance(upload_id, str) or not _ID_RE.match(upload_id):
        raise AppError("not_found")
    base = os.path.join(app.upload_dir, upload_id)
    return base + ".bin", base + ".json"


def safe_filename(name) -> str:
    """只保留文件名的最后一段，去掉控制字符；仅用于展示与判断扩展名。"""
    s = str(name or "").replace("\\", "/").split("/")[-1]
    s = re.sub(r"[\x00-\x1f\x7f]", "", s).strip()[:200]
    return s or "upload"


def save_upload(app, principal: Principal, filename, stream, length: int) -> dict:
    """把请求体流式写入暂存区。length 已由 HTTP 层校验不超过上限。"""
    require_role(principal, "editor")
    cleanup_uploads(app)
    upload_id = secrets.token_hex(16)
    data_path, info_path = _paths(app, upload_id)
    filename = safe_filename(filename)
    left = length
    try:
        with open(data_path, "wb") as f:
            while left > 0:
                chunk = stream.read(min(1 << 20, left))
                if not chunk:
                    raise AppError("upload_incomplete")
                f.write(chunk)
                left -= len(chunk)
        os.chmod(data_path, 0o600)
        info = {"id": upload_id, "filename": filename, "size": length, "user_id": principal.id,
                "created": time.time()}
        with open(info_path, "w", encoding="utf-8") as f:
            json.dump(info, f)
    except BaseException:
        for p in (data_path, info_path):
            try:
                os.remove(p)
            except OSError:
                pass
        raise
    return info


def register_local_file(app, principal: Principal, path: str) -> dict:
    """命令行导入：直接引用本地文件，不复制。"""
    return {"id": None, "filename": os.path.basename(path), "size": os.path.getsize(path),
            "user_id": principal.id, "path": path}


def get_upload(app, principal: Principal, upload_id: str) -> dict:
    data_path, info_path = _paths(app, upload_id)
    try:
        with open(info_path, "r", encoding="utf-8") as f:
            info = json.load(f)
    except (OSError, ValueError):
        raise AppError("not_found") from None
    if info.get("user_id") != principal.id and not principal.is_admin:
        raise AppError("not_found")
    if not os.path.exists(data_path):
        raise AppError("not_found")
    info["path"] = data_path
    return info


def delete_upload(app, upload_id: str):
    try:
        for p in _paths(app, upload_id):
            try:
                os.remove(p)
            except OSError:
                pass
    except AppError:
        pass


def cleanup_uploads(app, max_age: float = UPLOAD_TTL):
    """清理过期的暂存文件。"""
    now = time.time()
    try:
        names = os.listdir(app.upload_dir)
    except OSError:
        return
    for n in names:
        p = os.path.join(app.upload_dir, n)
        try:
            if now - os.path.getmtime(p) > max_age:
                os.remove(p)
        except OSError:
            pass


# ---------- 预览 ----------
def _to_text(v) -> str | None:
    if v is None:
        return None
    if isinstance(v, str):
        return v
    if v is True:
        return "true"
    if v is False:
        return "false"
    return str(v)


def analyze(source: Source, infer_rows: int = INFER_ROWS) -> dict:
    """读取开头的若干行，给出列名、推断的类型与预览数据。"""
    names = clean_column_names(source.header)
    width = len(names)
    cols: list[list] = [[] for _ in range(width)]
    preview = []
    n = 0
    for _line, row in source.rows():
        if n < PREVIEW_ROWS:
            texts = [_to_text(v) for v in row[:width]]
            preview.append([None if t is None else t[:500] for t in texts] + [None] * (width - len(row)))
        for i in range(min(width, len(row))):
            cols[i].append(row[i])
        n += 1
        if n >= infer_rows:
            break
    columns = []
    for i, name in enumerate(names):
        typ, order = infer.infer_type(cols[i])
        samples = []
        for v in cols[i]:
            t = _to_text(v)
            if t is not None and t.strip() != "":
                samples.append(t[:80])
                if len(samples) >= 3:
                    break
        columns.append({"index": i, "source_name": str(source.header[i] or "")[:200], "name": name, "type": typ,
                        "date_order": order, "samples": samples, "include": True})
    out = {"format": source.fmt, "options": source.options, "columns": columns, "rows": preview,
           "sampled_rows": n}
    if getattr(source, "sheet_names", None):
        out["sheets"] = source.sheet_names
    return out


def preview(app, principal: Principal, upload_id: str, options: dict | None) -> dict:
    require_role(principal, "editor")
    info = get_upload(app, principal, upload_id)
    options = options if isinstance(options, dict) else {}
    source = open_source(info["path"], info["filename"], options)
    out = analyze(source)
    out.update({"upload_id": upload_id, "filename": info["filename"], "size": info["size"]})
    return out


# ---------- 提交 ----------
def _build_plan(source: Source, columns_spec, analysis=None):
    """把用户在预览里做的选择变成导入计划：[(源列序号, 列名, 类型, 日期顺序)]。"""
    width = len(source.header)
    if columns_spec is None:
        analysis = analysis or analyze(source)
        columns_spec = analysis["columns"]
    if not isinstance(columns_spec, list) or not columns_spec:
        raise AppError("invalid_input", field="columns")
    plan, raw_names = [], []
    for c in columns_spec:
        if not isinstance(c, dict):
            raise AppError("invalid_input", field="columns")
        if c.get("include") is False:
            continue
        idx = c.get("index")
        if not isinstance(idx, int) or isinstance(idx, bool) or not 0 <= idx < width:
            raise AppError("invalid_input", field="columns.index")
        typ = c.get("type", "text")
        if typ not in infer.TYPES:
            raise AppError("invalid_input", field="columns.type")
        order = c.get("date_order") if c.get("date_order") in ("mdy", "dmy") else "mdy"
        name = c.get("name")
        if not isinstance(name, str):
            raise AppError("invalid_input", field="columns.name")
        raw_names.append(name)
        plan.append([idx, None, typ, order])
    if not plan:
        raise AppError("no_columns_selected")
    if len(plan) > MAX_COLUMNS:
        raise AppError("too_many_columns", count=len(plan), max=MAX_COLUMNS)
    for p, name in zip(plan, clean_column_names(raw_names)):
        p[1] = name
    return [tuple(p) for p in plan]


class ErrorLog:
    """收集导入过程中的问题，最后生成“错误行报告”。"""

    def __init__(self):
        self.total = 0
        self.by_column: dict[str, int] = {}
        self.samples: list[dict] = []
        self.short_rows = 0
        self.long_rows = 0

    def cell(self, line, column, value, typ):
        self.total += 1
        self.by_column[column] = self.by_column.get(column, 0) + 1
        if len(self.samples) < MAX_ERROR_SAMPLES:
            self.samples.append({"line": line, "column": column, "value": str(value)[:120], "type": typ,
                                 "kind": "bad_value"})

    def shape(self, line, got, expected):
        if got < expected:
            self.short_rows += 1
        else:
            self.long_rows += 1
        if len(self.samples) < MAX_ERROR_SAMPLES:
            self.samples.append({"line": line, "kind": "short_row" if got < expected else "long_row",
                                 "got": got, "expected": expected})

    def public(self) -> dict:
        return {"total": self.total, "by_column": self.by_column, "samples": self.samples,
                "short_rows": self.short_rows, "long_rows": self.long_rows}


def _scrub(v):
    """孤立的代理字符无法编码成 UTF-8，写库前替换掉。"""
    if isinstance(v, str):
        return v.encode("utf-8", "replace").decode("utf-8")
    return v


def _insert_rows(conn, table: str, plan, source: Source, job=None, limit_rows: int | None = None):
    """核心循环：逐行转换并批量插入。返回 (行数, ErrorLog)。"""
    width = len(source.header)
    steps = []
    for idx, name, typ, order in plan:
        steps.append((idx, name, typ, infer.converter(typ, order), typ == "text"))
    sql = "INSERT INTO %s (%s) VALUES (%s)" % (
        dbm.qi(table), ", ".join(dbm.qi(p[1]) for p in plan), ", ".join("?" * len(plan)))
    log = ErrorLog()
    null_tokens = infer.NULL_TOKENS
    batch, total = [], 0
    progress = getattr(source, "progress", None)

    def flush():
        conn.execute("SAVEPOINT imp_batch")
        try:
            conn.executemany(sql, batch)
        except (UnicodeEncodeError, sqlite3.InterfaceError, OverflowError):
            conn.execute("ROLLBACK TO imp_batch")
            conn.executemany(sql, [tuple(_scrub(v) for v in r) for r in batch])
        conn.execute("RELEASE imp_batch")

    for line, row in source.rows():
        n = len(row)
        if n != width:
            # 末尾多出来的全是空单元格（很多导出工具会多写分隔符）不算问题
            if n < width or any(v not in (None, "") for v in row[width:]):
                log.shape(line, n, width)
        out = []
        for idx, name, typ, conv, is_text in steps:
            v = row[idx] if idx < n else None
            if v is None or v == "":
                out.append(None)
            elif is_text:
                out.append(v if type(v) is str else conv(_to_text(v)))
            else:
                try:
                    out.append(conv(v))
                except (ValueError, OverflowError, TypeError):
                    s = v.strip() if isinstance(v, str) else v
                    if not (isinstance(s, str) and s in null_tokens):
                        log.cell(line, name, v, typ)
                    out.append(None)
        batch.append(out)
        if len(batch) >= BATCH:
            flush()
            total += len(batch)
            batch = []
            if job is not None:
                job.rows = total
                if progress:
                    job.progress = min(0.99, progress())
        if limit_rows is not None and total + len(batch) >= limit_rows:
            break
    if batch:
        flush()
        total += len(batch)
    if job is not None:
        job.rows = total
    return total, log


def run_import(app, principal: Principal, source: Source, spec: dict, source_name: str = "", job=None,
               ip: str = "") -> dict:
    """执行导入。spec: mode(create/replace/append)、dataset_id、name、table_name、description、visibility、columns。"""
    require_role(principal, "editor")
    mode = spec.get("mode", "create")
    if mode not in ("create", "replace", "append"):
        raise AppError("invalid_input", field="mode")
    plan = _build_plan(source, spec.get("columns"))
    warnings = []
    # 从“确定表名”到“写完元数据”全程持有导入锁：否则两个同名的新建导入会选中同一个表名
    if not app.import_lock.acquire(timeout=600):
        raise AppError("import_busy")
    try:
        with app.meta() as m:
            target = None
            if mode in ("replace", "append"):
                target = get_dataset(m, spec.get("dataset_id"), principal, edit=True)
                if target["kind"] != "table":
                    raise AppError("view_not_importable")
                table = target["table_name"]
                name, vis, desc = target["name"], target["visibility"], target["description"]
            else:
                name = clean_name(spec.get("name") or os.path.splitext(source_name)[0] or "dataset")
                vis = clean_visibility(spec.get("visibility", "private"))
                desc = clean_text(spec.get("description"))
                table = validate_table_name(m, spec["table_name"]) if spec.get("table_name") \
                    else make_table_name(m, name)
            if mode == "append":
                # 追加：按列名（不区分大小写）对到已有的列上，类型以已有数据集为准
                existing = get_columns(m, target["id"])
                by_name = {c["name"].lower(): c for c in existing}
                mapped, ignored = [], []
                for idx, cname, _typ, order in plan:
                    c = by_name.get(cname.lower())
                    if c is None:
                        ignored.append(cname)
                    else:
                        mapped.append((idx, c["name"], c["type"], order))
                if not mapped:
                    raise AppError("append_no_matching_columns")
                if ignored:
                    warnings.append({"code": "columns_ignored", "names": ignored[:20]})
                missing = [c["name"] for c in existing if c["name"].lower() not in {p[1].lower() for p in mapped}]
                if missing:
                    warnings.append({"code": "columns_missing", "names": missing[:20]})
                plan = mapped
                final_columns = existing
            else:
                final_columns = [{"name": p[1], "type": p[2]} for p in plan]

        with app.data(readonly=False) as d:
            d.execute("BEGIN IMMEDIATE")
            try:
                if mode == "replace":
                    d.execute("DROP TABLE IF EXISTS %s" % dbm.qi(table))
                if mode != "append":
                    d.execute("CREATE TABLE %s (%s)" % (dbm.qi(table), ", ".join(
                        "%s %s" % (dbm.qi(c["name"]), SQL_TYPES[c["type"]]) for c in final_columns)))
                rows, log = _insert_rows(d, table, plan, source, job)
                row_count = d.execute("SELECT count(*) FROM %s" % dbm.qi(table)).fetchone()[0]
                d.execute("COMMIT")
            except BaseException:
                try:
                    d.execute("ROLLBACK")
                except sqlite3.Error:
                    pass
                raise

        extra = sorted(getattr(source, "extra_keys", ()) or ())
        if extra:
            warnings.append({"code": "json_extra_keys", "names": extra[:20]})
        errors = log.public()
        info = {"format": source.fmt, "options": source.options, "mode": mode, "rows": rows,
                "errors_total": errors["total"], "errors_by_column": errors["by_column"],
                "short_rows": errors["short_rows"], "long_rows": errors["long_rows"], "at": dbm.now_iso()}
        now = dbm.now_iso()
        with app.meta() as m:
            try:
                with dbm.tx(m):
                    if target is None:
                        cur = m.execute(
                            "INSERT INTO datasets(name, table_name, kind, owner_id, visibility, description, row_count,"
                            " source_name, import_info, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                            (name, table, "table", principal.id, vis, desc, row_count, source_name[:200],
                             json.dumps(info, ensure_ascii=False), now, now))
                        did = cur.lastrowid
                    else:
                        did = target["id"]
                        if mode == "append":
                            # 追加时把历史上各列的解析失败数累加起来，画像里的“混合类型”提示依赖它
                            try:
                                old = json.loads(target["import_info"] or "{}")
                            except ValueError:
                                old = {}
                            merged = dict(old.get("errors_by_column") or {})
                            for k, v in errors["by_column"].items():
                                merged[k] = merged.get(k, 0) + v
                            info["errors_by_column"] = merged
                        m.execute("UPDATE datasets SET row_count=?, version=version+1, source_name=?, import_info=?,"
                                  " updated_at=? WHERE id=?",
                                  (row_count, source_name[:200], json.dumps(info, ensure_ascii=False), now, did))
                        m.execute("DELETE FROM profiles WHERE dataset_id = ?", (did,))
                    if mode != "append":
                        set_columns(m, did, final_columns)
                    app.audit(principal, "dataset.import", "dataset:%d" % did,
                              {"name": name, "mode": mode, "rows": rows, "errors": errors["total"]}, ip, conn=m)
            except Exception:
                if target is None:  # 元数据没写成：把刚建的表清掉，避免留下孤儿表
                    try:
                        with app.data(readonly=False) as d:
                            d.execute("DROP TABLE IF EXISTS %s" % dbm.qi(table))
                    except sqlite3.Error:
                        pass
                raise
    finally:
        app.import_lock.release()
    app.bump()
    return {"dataset_id": did, "name": name, "table_name": table, "mode": mode, "rows": rows,
            "row_count": row_count, "errors": errors, "warnings": warnings}


def commit(app, principal: Principal, upload_id: str, spec: dict, ip: str = ""):
    """网页端提交：启动后台任务，返回 Job。导入成功后删除暂存文件。"""
    require_role(principal, "editor")
    if not isinstance(spec, dict):
        raise AppError("invalid_input", field="body")
    info = get_upload(app, principal, upload_id)
    options = spec.get("options") if isinstance(spec.get("options"), dict) else {}
    source = open_source(info["path"], info["filename"], options)
    _build_plan(source, spec.get("columns")) if spec.get("columns") is not None else None  # 提前校验，错误直接返回

    def work(job):
        with app.lock.read():
            result = run_import(app, principal, source, spec, info["filename"], job, ip)
        delete_upload(app, upload_id)
        return result

    return app.jobs.start("import", principal.id, work)


def import_file(app, principal: Principal, path: str, spec: dict | None = None, options: dict | None = None):
    """同步导入一个本地文件（命令行与示例数据使用）。"""
    source = open_source(path, os.path.basename(path), options or {})
    return run_import(app, principal, source, dict(spec or {}), os.path.basename(path))
