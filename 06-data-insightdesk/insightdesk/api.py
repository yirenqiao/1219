"""REST 接口。每个处理函数接收 Request，返回可序列化的对象或 Response。

路由表在 build_routes()：每条路由声明所需的最低角色（public / viewer / editor / admin），
鉴权、CSRF 与请求体解析由 server.py 统一完成，处理函数里只做对象级的权限判断。
"""
from __future__ import annotations

import json
import os
import secrets
import sqlite3
import time

from . import __version__, auth, backup, dashboards, datasets, explore, importer, profile, samples, scheduler
from . import db as dbm
from . import webhook
from .errors import AppError
from .export import FORMATS, export_rows
from .i18n import LANGS, NAMES
from .report import render_dashboard
from .sandbox import Sandbox, allowed_tables
from .server import Response, Route, download, dumps, session_cookie

ID = r"(?P<id>\d{1,12})"


def health(app) -> Response:
    try:
        with app.meta() as m:
            m.execute("SELECT 1").fetchone()
        with app.data() as d:
            d.execute("SELECT 1").fetchone()
        ok = True
    except sqlite3.Error:
        ok = False
    body = {"status": "ok" if ok else "error", "version": __version__, "uptime_seconds": int(time.time() - app.started)}
    return Response(200 if ok else 503, dumps(body))


def _user_count(app) -> int:
    with app.meta() as m:
        return m.execute("SELECT count(*) FROM users").fetchone()[0]


# ---------- 公开接口 ----------
def status(req):
    s = req.app.settings()
    with req.app.meta() as m:
        signed_in = auth.load_session(m, req.token, req.app.config.session_idle_minutes) is not None
    return {"setup_required": _user_count(req.app) == 0, "authenticated": signed_in, "site_name": s["site_name"], "version": __version__,
            "default_lang": s["default_lang"], "langs": [{"code": c, "name": NAMES[c]} for c in LANGS]}


def setup(req):
    """首次运行：创建第一个管理员。已有用户后此接口永久关闭。"""
    b = req.body()
    app = req.app
    with app.meta() as m:
        m.execute("BEGIN IMMEDIATE")
        try:
            if m.execute("SELECT count(*) FROM users").fetchone()[0] > 0:
                raise AppError("setup_done")
            uid = auth.create_user(m, b.get("username"), b.get("password"), "admin", b.get("display_name"),
                                   b.get("lang") if b.get("lang") in LANGS else req.lang)
            token, csrf = auth.create_session(m, uid, req.ip, app.config.session_hours)
            app.audit(None, "setup", "user:%d" % uid, {"username": b.get("username")}, req.ip, conn=m)
            m.execute("COMMIT")
        except BaseException:
            m.execute("ROLLBACK")
            raise
        row = m.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
    req.set_cookie = session_cookie(app, token)
    return 201, {"user": auth.principal_for_user(row).public(), "csrf": csrf}


def login(req):
    b = req.body()
    app, limiter = req.app, req.handler.server.limiter
    username = b.get("username") if isinstance(b.get("username"), str) else ""
    limiter.check(req.ip, username)
    with app.meta() as m:
        try:
            row, token, csrf = auth.login(m, b.get("username"), b.get("password"), req.ip, app.config.session_hours)
        except AppError as e:
            if e.code == "bad_credentials":
                limiter.fail(req.ip, username)
                app.audit(None, "login.failed", "", {"username": username[:64]}, req.ip, conn=m)
            raise
        # 登录成功：作废这个浏览器之前带来的会话（如果有），防止旧标识继续可用
        auth.destroy_session(m, req.token)
        app.audit(auth.principal_for_user(row), "login", "", {}, req.ip, conn=m)
    limiter.reset(req.ip, username)
    req.set_cookie = session_cookie(app, token)
    return {"user": auth.principal_for_user(row).public(), "csrf": csrf}


# ---------- 当前用户 ----------
def logout(req):
    with req.app.meta() as m:
        auth.destroy_session(m, req.token)
    req.set_cookie = session_cookie(req.app, None)
    return {"ok": True}


def me(req):
    s = req.app.settings()
    return {"user": req.principal.public(), "csrf": req.principal.csrf,
            "settings": {"site_name": s["site_name"], "default_timezone": s["default_timezone"],
                         "week_start": s["week_start"]},
            "limits": {"max_upload_mb": req.app.config.max_upload_mb,
                       "max_result_rows": req.app.config.max_result_rows},
            "version": __version__}


def me_update(req):
    b = req.body()
    with req.app.meta() as m:
        if "display_name" in b:
            m.execute("UPDATE users SET display_name = ? WHERE id = ?",
                      (datasets.clean_name(b["display_name"], "display_name", 80), req.principal.id))
        if "lang" in b:
            if b["lang"] not in LANGS:
                raise AppError("invalid_input", field="lang")
            m.execute("UPDATE users SET lang = ? WHERE id = ?", (b["lang"], req.principal.id))
        row = m.execute("SELECT * FROM users WHERE id = ?", (req.principal.id,)).fetchone()
    return {"user": auth.principal_for_user(row).public()}


def me_password(req):
    b = req.body()
    app, limiter = req.app, req.handler.server.limiter
    key = "pw:" + req.principal.username
    limiter.check(req.ip, key)
    with app.meta() as m:
        row = m.execute("SELECT * FROM users WHERE id = ?", (req.principal.id,)).fetchone()
        cur = b.get("current_password")
        if not isinstance(cur, str) or not auth.verify_password(cur, row["password_hash"]):
            limiter.fail(req.ip, key)
            raise AppError("bad_current_password")
        auth.validate_password(b.get("new_password"))
        with dbm.tx(m):
            auth.set_password(m, row["id"], b["new_password"], keep_token_hash=req.principal.token_hash)
            app.audit(req.principal, "password.change", "user:%d" % row["id"], {}, req.ip, conn=m)
    return {"ok": True}


# ---------- 数据集 ----------
def datasets_list(req):
    return {"datasets": datasets.list_datasets(req.app, req.principal)}


def _dataset(req, edit=False):
    with req.app.meta() as m:
        row = datasets.get_dataset(m, req.args["id"], req.principal, edit)
        cols = datasets.get_columns(m, row["id"])
    return row, cols


def _check_view_access(req, row):
    """视图的画像等“不经过沙箱”的操作：要求当前用户对视图依赖的每张表都有读权限。"""
    if row["kind"] != "view":
        return
    try:
        deps = json.loads(row["depends"] or "[]")
    except ValueError:
        deps = []
    allowed = allowed_tables(req.app, req.principal)
    if any(d not in allowed for d in deps):
        raise AppError("forbidden")


def dataset_get(req):
    with req.app.meta() as m:
        row = datasets.get_dataset(m, req.args["id"], req.principal)
        return {"dataset": datasets.public(m, row, req.principal)}


def dataset_update(req):
    return {"dataset": datasets.update_dataset(req.app, req.principal, req.args["id"], req.body(), req.ip)}


def dataset_delete(req):
    datasets.delete_dataset(req.app, req.principal, req.args["id"], req.ip)
    return {"ok": True}


def dataset_rows(req):
    return datasets.dataset_rows(req.app, req.principal, req.args["id"], req.q_int("limit", 100, 1, 500),
                                 req.q_int("offset", 0, 0, 10 ** 9), req.q("sort"), req.q("dir") == "desc")


def dataset_profile(req):
    row, cols = _dataset(req)
    _check_view_access(req, row)
    app = req.app
    force = req.q("refresh") == "1"
    with app.meta() as m:
        key = profile.dataset_version_key(m, row)
        cached = m.execute("SELECT version FROM profiles WHERE dataset_id = ?", (row["id"],)).fetchone()
    if cached and cached["version"] == key and not force:
        return {"profile": profile.get_profile(app, row, cols)}

    def work(job):
        with app.lock.read():
            def progress(p):
                job.progress = p
            return profile.get_profile(app, row, cols, force=True, progress=progress)

    job = app.jobs.start("profile", req.principal.id, work)
    return 202, {"job": job.public(req.lang)}


def _export_response(req, fmt, name, columns, rows):
    if fmt not in FORMATS:
        raise AppError("invalid_input", field="format")
    path = os.path.join(req.app.tmp_dir, "export-%s%s" % (secrets.token_hex(8), FORMATS[fmt][1]))
    try:
        with open(path, "wb") as f:
            info = export_rows(fmt, columns, rows, f, req.app.config.max_export_rows, name)
    except BaseException:
        try:
            os.remove(path)
        except OSError:
            pass
        raise
    resp = download(path, FORMATS[fmt][0], name + FORMATS[fmt][1])
    resp.headers["X-Export-Rows"] = str(info["rows"])
    resp.headers["X-Export-Truncated"] = "1" if info["truncated"] else "0"
    return resp


def dataset_export(req):
    row, _cols = _dataset(req)
    sb = Sandbox(req.app, req.principal)
    with sb.cursor("SELECT * FROM %s" % dbm.qi(row["table_name"]), timeout=req.app.config.query_timeout * 8) \
            as (cols, cur, _st):
        resp = _export_response(req, req.q("format", "csv"), row["name"], cols, cur)
    req.app.audit(req.principal, "dataset.export", "dataset:%d" % row["id"], {"format": req.q("format", "csv")},
                  req.ip)
    return resp


def view_create(req):
    return 201, {"dataset": datasets.save_view(req.app, req.principal, req.body(), ip=req.ip)}


def view_update(req):
    return {"dataset": datasets.save_view(req.app, req.principal, req.body(), req.args["id"], req.ip)}


# ---------- 导入 ----------
def upload_create(req):
    info = importer.save_upload(req.app, req.principal, req.q("filename", "upload"), req.stream, req.length)
    return 201, {"upload_id": info["id"], "filename": info["filename"], "size": info["size"]}


def upload_preview(req):
    return importer.preview(req.app, req.principal, req.args["uid"], req.body().get("options"))


def upload_commit(req):
    job = importer.commit(req.app, req.principal, req.args["uid"], req.body(), req.ip)
    return 202, {"job": job.public(req.lang)}


def upload_delete(req):
    importer.get_upload(req.app, req.principal, req.args["uid"])
    importer.delete_upload(req.app, req.args["uid"])
    return {"ok": True}


def job_get(req):
    job = req.app.jobs.get(req.args["jid"])
    if not job or (job.user_id != req.principal.id and not req.principal.is_admin):
        raise AppError("not_found")
    return {"job": job.public(req.lang)}


def samples_load(req):
    lang = req.body().get("lang")
    return 201, samples.load_samples(req.app, req.principal, lang if lang in LANGS else req.lang, req.ip)


# ---------- 探索器 ----------
def _spec_guard(req, spec):
    """临时执行的规格里直接写 SQL 需要编辑者权限（查看者只能用数据集或别人保存好的查询）。"""
    if isinstance(spec, dict) and isinstance(spec.get("source"), dict) and spec["source"].get("type") == "sql":
        auth.require_role(req.principal, "editor")


def explore_run(req):
    b = req.body()
    spec = b.get("spec")
    _spec_guard(req, spec)
    res = explore.run_chart(req.app, req.principal, spec, req.lang, b.get("width"), b.get("height"))
    if req.principal.rank < auth.RANK["editor"]:
        res.pop("sql", None)
    return res


def explore_columns(req):
    """某个数据源（数据集 / 保存的查询 / 临时 SQL）有哪些列，探索器用它来填充下拉框。"""
    from .query import resolve_source
    src = req.body().get("source")
    _spec_guard(req, {"source": src})
    source = resolve_source(req.app, req.principal, Sandbox(req.app, req.principal), src)
    return {"columns": source.columns, "label": source.label}


def explore_export(req):
    b = req.body()
    spec = b.get("spec")
    _spec_guard(req, spec)
    res = explore.run_chart(req.app, req.principal, spec, req.lang, 400, 300)
    cols = [c["label"] for c in res["table"]["columns"]]
    name = datasets.clean_name(b.get("name") or "export", "name", 80)
    return _export_response(req, b.get("format", "csv"), name, cols, res["table"]["rows"])


# ---------- SQL 工作台 ----------
def _history(req, sql, ms, rows, error):
    with req.app.meta() as m:
        m.execute("INSERT INTO query_history(user_id, ts, sql, duration_ms, row_count, error) VALUES (?,?,?,?,?,?)",
                  (req.principal.id, dbm.now_iso(), sql[:20000], ms, rows, error))
        m.execute("DELETE FROM query_history WHERE user_id = ? AND id NOT IN (SELECT id FROM query_history "
                  "WHERE user_id = ? ORDER BY id DESC LIMIT 200)", (req.principal.id, req.principal.id))


def sql_run(req):
    b = req.body()
    sql = b.get("sql")
    limit = b.get("limit", 200)
    offset = b.get("offset", 0)
    if not isinstance(limit, int) or isinstance(limit, bool) or not isinstance(offset, int) \
            or isinstance(offset, bool) or limit < 1 or offset < 0 or offset > 5_000_000:
        raise AppError("invalid_input", field="limit")
    limit = min(limit, req.app.config.max_result_rows)
    t0 = time.monotonic()
    try:
        res = Sandbox(req.app, req.principal).execute(sql, b.get("params"), limit=limit, offset=offset)
    except AppError as e:
        if isinstance(sql, str) and sql.strip() and offset == 0:
            _history(req, sql, int((time.monotonic() - t0) * 1000), None, e.code)
        raise
    if offset == 0:
        _history(req, sql, res.elapsed_ms, len(res.rows), None)
    types = datasets.infer_result_types(res.columns, res.rows)
    return {"columns": [{"name": c, "type": t} for c, t in zip(res.columns, types)], "rows": res.rows,
            "has_more": res.has_more, "truncated": res.truncated, "elapsed_ms": res.elapsed_ms, "offset": offset,
            "limit": limit}


def sql_explain(req):
    b = req.body()
    res = Sandbox(req.app, req.principal).explain(b.get("sql"), b.get("params"))
    return {"columns": res.columns, "rows": res.rows}


def sql_export(req):
    b = req.body()
    name = datasets.clean_name(b.get("name") or "query", "name", 80)
    sb = Sandbox(req.app, req.principal)
    with sb.cursor(b.get("sql"), b.get("params"), timeout=req.app.config.query_timeout * 8) as (cols, cur, _st):
        resp = _export_response(req, b.get("format", "csv"), name, cols, cur)
    req.app.audit(req.principal, "sql.export", "", {"format": b.get("format", "csv")}, req.ip)
    return resp


def sql_history(req):
    with req.app.meta() as m:
        rows = m.execute("SELECT id, ts, sql, duration_ms, row_count, error FROM query_history WHERE user_id = ? "
                         "ORDER BY id DESC LIMIT 100", (req.principal.id,)).fetchall()
    return {"history": [dict(r) for r in rows]}


def sql_history_clear(req):
    with req.app.meta() as m:
        m.execute("DELETE FROM query_history WHERE user_id = ?", (req.principal.id,))
    return {"ok": True}


# ---------- 保存的查询 / 图表 ----------
def queries_list(req):
    return {"queries": dashboards.list_queries(req.app, req.principal)}


def query_get(req):
    with req.app.meta() as m:
        return {"query": dashboards.query_public(m, dashboards._get(m, "queries", req.args["id"], req.principal),
                                                 req.principal)}


def query_create(req):
    return 201, {"query": dashboards.save_query(req.app, req.principal, req.body(), ip=req.ip)}


def query_update(req):
    return {"query": dashboards.save_query(req.app, req.principal, req.body(), req.args["id"], req.ip)}


def query_delete(req):
    dashboards.delete_query(req.app, req.principal, req.args["id"], req.ip)
    return {"ok": True}


def charts_list(req):
    return {"charts": dashboards.list_charts(req.app, req.principal)}


def chart_get(req):
    with req.app.meta() as m:
        return {"chart": dashboards.chart_public(m, dashboards._get(m, "charts", req.args["id"], req.principal),
                                                 req.principal)}


def chart_create(req):
    _spec_guard(req, req.body().get("spec"))
    return 201, {"chart": dashboards.save_chart(req.app, req.principal, req.body(), ip=req.ip)}


def chart_update(req):
    return {"chart": dashboards.save_chart(req.app, req.principal, req.body(), req.args["id"], req.ip)}


def chart_delete(req):
    dashboards.delete_chart(req.app, req.principal, req.args["id"], req.ip)
    return {"ok": True}


def chart_render(req):
    with req.app.meta() as m:
        row = dashboards._get(m, "charts", req.args["id"], req.principal)
    res = explore.run_chart(req.app, req.principal, json.loads(row["spec"]), req.lang, req.q("w"), req.q("h"))
    res.pop("sql", None)
    res["title"] = row["name"]
    return res


# ---------- 仪表盘 ----------
def dashboards_list(req):
    return {"dashboards": dashboards.list_dashboards(req.app, req.principal)}


def _dash(req, edit=False):
    with req.app.meta() as m:
        return dashboards._get(m, "dashboards", req.args["id"], req.principal, edit)


def dashboard_get(req):
    with req.app.meta() as m:
        row = dashboards._get(m, "dashboards", req.args["id"], req.principal)
        return {"dashboard": dashboards.dashboard_public(m, row, req.principal)}


def dashboard_create(req):
    return 201, {"dashboard": dashboards.save_dashboard(req.app, req.principal, req.body(), ip=req.ip)}


def dashboard_update(req):
    return {"dashboard": dashboards.save_dashboard(req.app, req.principal, req.body(), req.args["id"], req.ip)}


def dashboard_delete(req):
    dashboards.delete_dashboard(req.app, req.principal, req.args["id"], req.ip)
    return {"ok": True}


def dashboard_tile(req):
    row = _dash(req)
    tile = dashboards.get_tile(row, req.args["tid"])
    return dashboards.render_tile(req.app, req.principal, row, tile, req.q_json("f"), req.lang, req.q("w"))


def dashboard_filter_options(req):
    return {"options": dashboards.filter_options(req.app, req.principal, _dash(req), req.args["fid"])}


def dashboard_report(req):
    row = _dash(req)
    lang = req.q("lang") if req.q("lang") in LANGS else req.lang
    html, _summary = render_dashboard(req.app, req.principal, row, req.q_json("f"), lang)
    path = os.path.join(req.app.tmp_dir, "report-%s.html" % secrets.token_hex(8))
    with open(path, "w", encoding="utf-8") as f:
        f.write(html)
    return download(path, "text/html; charset=utf-8", row["name"] + ".html")


def dashboard_share(req):
    token = dashboards.create_share(req.app, req.principal, req.args["id"], req.ip)
    return 201, {"token": token, "path": "/s/" + token}


def dashboard_unshare(req):
    dashboards.revoke_share(req.app, req.principal, req.args["id"], req.ip)
    return {"ok": True}


# ---------- 分享链接（匿名、只读） ----------
def share_get(req):
    row, _p = dashboards.resolve_share(req.app, req.args["token"])
    tiles = [{"id": t["id"], "type": t["type"], "w": t["w"], "h": t["h"]} for t in json.loads(row["tiles"] or "[]")]
    filters = [{k: f.get(k) for k in ("id", "kind", "label", "default")} | {"has_options": bool(f.get("dataset_id"))}
               for f in json.loads(row["filters"] or "[]")]
    return {"dashboard": {"name": row["name"], "description": row["description"], "tiles": tiles,
                          "filters": filters, "refresh_seconds": row["refresh_seconds"]},
            "site_name": req.app.settings()["site_name"]}


def share_tile(req):
    row, p = dashboards.resolve_share(req.app, req.args["token"])
    tile = dashboards.get_tile(row, req.args["tid"])
    out = dashboards.render_tile(req.app, p, row, tile, req.q_json("f"), req.lang, req.q("w"))
    out.pop("chart_id", None)
    return out


def share_filter_options(req):
    row, p = dashboards.resolve_share(req.app, req.args["token"])
    return {"options": dashboards.filter_options(req.app, p, row, req.args["fid"])}


# ---------- 定时报告与告警 ----------
def schedules_list(req):
    return {"schedules": scheduler.list_schedules(req.app, req.principal)}


def schedule_create(req):
    return 201, {"schedule": scheduler.save_schedule(req.app, req.principal, req.body(), ip=req.ip)}


def schedule_update(req):
    return {"schedule": scheduler.save_schedule(req.app, req.principal, req.body(), req.args["id"], req.ip)}


def schedule_delete(req):
    scheduler.delete_schedule(req.app, req.principal, req.args["id"], req.ip)
    return {"ok": True}


def schedule_run(req):
    with req.app.meta() as m:
        row = scheduler._get_owned(m, "schedules", req.args["id"], req.principal, edit=True)
    return {"run": scheduler.run_schedule(req.app, row, sleep=lambda s: time.sleep(min(s, 1.0)))}


def schedule_runs(req):
    return {"runs": scheduler.list_runs(req.app, req.principal, req.args["id"])}


def report_download(req):
    name = req.args["file"]
    path = scheduler.report_path(req.app, name)
    with req.app.meta() as m:
        run = m.execute("SELECT schedule_id FROM schedule_runs WHERE file_name = ?", (name,)).fetchone()
        if not run:
            raise AppError("not_found")
        scheduler._get_owned(m, "schedules", run["schedule_id"], req.principal)
    if not os.path.isfile(path):
        raise AppError("not_found")
    return download(path, "text/html; charset=utf-8", name, delete=False)


def alerts_list(req):
    return {"alerts": scheduler.list_alerts(req.app, req.principal)}


def alert_create(req):
    return 201, {"alert": scheduler.save_alert(req.app, req.principal, req.body(), ip=req.ip)}


def alert_update(req):
    return {"alert": scheduler.save_alert(req.app, req.principal, req.body(), req.args["id"], req.ip)}


def alert_delete(req):
    scheduler.delete_alert(req.app, req.principal, req.args["id"], req.ip)
    return {"ok": True}


def alert_check(req):
    with req.app.meta() as m:
        row = scheduler._get_owned(m, "alerts", req.args["id"], req.principal, edit=True)
    result = scheduler.check_alert(req.app, row, sleep=lambda s: time.sleep(min(s, 1.0)))
    with req.app.meta() as m:
        row = m.execute("SELECT * FROM alerts WHERE id = ?", (row["id"],)).fetchone()
        return {"result": result, "alert": scheduler.alert_public(m, row, req.principal)}


def alert_events(req):
    return {"events": scheduler.alert_events(req.app, req.principal, req.args["id"])}


def webhook_test(req):
    url = req.body().get("url")
    webhook.validate_url(url or "", req.app.config.webhook_allow_private)
    if not url:
        raise AppError("webhook_invalid_url")
    payload = {"event": "test", "message": "InsightDesk webhook test", "sent_at": dbm.now_iso()}
    try:
        code = webhook.post_once(url, json.dumps(payload).encode("utf-8"), req.app.config.webhook_allow_private, 8)
    except AppError:
        raise
    except Exception as e:
        raise AppError("webhook_failed", detail=type(e).__name__) from None
    if not 200 <= code < 300:
        raise AppError("webhook_failed", detail="HTTP %d" % code)
    return {"ok": True, "status": code}


# ---------- 管理 ----------
def _user_public(r) -> dict:
    return {"id": r["id"], "username": r["username"], "display_name": r["display_name"], "role": r["role"],
            "active": bool(r["active"]), "lang": r["lang"], "created_at": r["created_at"],
            "last_login_at": r["last_login_at"]}


def users_list(req):
    with req.app.meta() as m:
        return {"users": [_user_public(r) for r in m.execute("SELECT * FROM users ORDER BY id")]}


def _temp_password() -> str:
    return secrets.token_urlsafe(12)


def user_create(req):
    b = req.body()
    temp = b.get("password") or _temp_password()
    with req.app.meta() as m, dbm.tx(m):
        uid = auth.create_user(m, b.get("username"), temp, b.get("role", "viewer"), b.get("display_name"),
                               b.get("lang") if b.get("lang") in LANGS else req.app.settings()["default_lang"])
        req.app.audit(req.principal, "user.create", "user:%d" % uid,
                      {"username": b.get("username"), "role": b.get("role", "viewer")}, req.ip, conn=m)
        row = m.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
    out = {"user": _user_public(row)}
    if not b.get("password"):
        out["temp_password"] = temp   # 只在创建时返回一次
    return 201, out


def user_update(req):
    b = req.body()
    uid = int(req.args["id"])
    with req.app.meta() as m, dbm.tx(m):
        row = m.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
        if not row:
            raise AppError("not_found")
        role = b.get("role", row["role"])
        active = b.get("active", bool(row["active"]))
        if role not in auth.ROLES or not isinstance(active, bool):
            raise AppError("invalid_input", field="role")
        name = datasets.clean_name(b["display_name"], "display_name", 80) if "display_name" in b \
            else row["display_name"]
        losing_admin = row["role"] == "admin" and row["active"] and (role != "admin" or not active)
        if losing_admin:
            if uid == req.principal.id:
                raise AppError("cannot_change_self")
            if auth.count_active_admins(m, exclude_id=uid) < 1:
                raise AppError("last_admin")
        if uid == req.principal.id and not active:
            raise AppError("cannot_change_self")
        m.execute("UPDATE users SET role = ?, active = ?, display_name = ? WHERE id = ?",
                  (role, int(active), name, uid))
        if not active:
            m.execute("DELETE FROM sessions WHERE user_id = ?", (uid,))
        req.app.audit(req.principal, "user.update", "user:%d" % uid,
                      {"role": [row["role"], role], "active": [bool(row["active"]), active]}, req.ip, conn=m)
        return {"user": _user_public(m.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone())}


def user_reset_password(req):
    uid = int(req.args["id"])
    temp = _temp_password()
    with req.app.meta() as m, dbm.tx(m):
        row = m.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
        if not row:
            raise AppError("not_found")
        keep = req.principal.token_hash if uid == req.principal.id else ""
        auth.set_password(m, uid, temp, keep_token_hash=keep)
        req.app.audit(req.principal, "user.reset_password", "user:%d" % uid, {}, req.ip, conn=m)
    return {"temp_password": temp}


def audit_list(req):
    limit, offset = req.q_int("limit", 50, 1, 200), req.q_int("offset", 0, 0, 10 ** 9)
    with req.app.meta() as m:
        total = m.execute("SELECT count(*) FROM audit").fetchone()[0]
        rows = m.execute("SELECT * FROM audit ORDER BY id DESC LIMIT ? OFFSET ?", (limit, offset)).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        try:
            d["detail"] = json.loads(d["detail"] or "{}")
        except ValueError:
            d["detail"] = {}
        out.append(d)
    return {"entries": out, "total": total}


def storage(req):
    return datasets.storage_usage(req.app)


def settings_get(req):
    return {"settings": req.app.settings()}


def settings_put(req):
    b = req.body()
    vals = {}
    if "site_name" in b:
        vals["site_name"] = datasets.clean_name(b["site_name"], "site_name", 60)
    if "default_lang" in b:
        if b["default_lang"] not in LANGS:
            raise AppError("invalid_input", field="default_lang")
        vals["default_lang"] = b["default_lang"]
    if "default_timezone" in b:
        scheduler.get_zone(b["default_timezone"])
        vals["default_timezone"] = b["default_timezone"]
    if "week_start" in b:
        if b["week_start"] not in ("monday", "sunday"):
            raise AppError("invalid_input", field="week_start")
        vals["week_start"] = b["week_start"]
    req.app.set_settings(vals)
    req.app.bump()
    req.app.audit(req.principal, "settings.update", "", vals, req.ip)
    return {"settings": req.app.settings()}


def backup_create(req):
    path = backup.create_backup(req.app)
    req.app.audit(req.principal, "backup.create", "", {}, req.ip)
    return download(path, "application/zip", "insightdesk-backup-%s.zip" % time.strftime("%Y%m%d-%H%M%S"))


def backup_restore(req):
    """恢复备份：上传的 zip 先写到服务器命名的临时文件，校验通过后才替换数据库。本路由持有写锁。"""
    app = req.app
    path = os.path.join(app.tmp_dir, "restore-%s.zip" % secrets.token_hex(8))
    try:
        left = req.length
        if left <= 0:
            raise AppError("backup_invalid", detail="empty upload")
        with open(path, "wb") as f:
            while left > 0:
                chunk = req.stream.read(min(1 << 20, left))
                if not chunk:
                    raise AppError("upload_incomplete")
                f.write(chunk)
                left -= len(chunk)
        info = backup.restore_backup(app, path)
    finally:
        try:
            os.remove(path)
        except OSError:
            pass
    app.audit(None, "backup.restore", "", {"by": req.principal.username, "backup_created_at": info["created_at"]},
              req.ip)
    return {"ok": True, "restored": info}


def deliveries_list(req):
    with req.app.meta() as m:
        return {"deliveries": [dict(r) for r in m.execute("SELECT * FROM deliveries ORDER BY id DESC LIMIT 200")]}


def build_routes() -> list[Route]:
    R = Route
    UID = r"(?P<uid>[0-9a-f]{32})"
    TOK = r"(?P<token>[A-Za-z0-9_-]{20,64})"
    TID = r"(?P<tid>[A-Za-z0-9_-]{1,32})"
    return [
        R("GET", "/api/status", status, "public"),
        R("POST", "/api/setup", setup, "public"),
        R("POST", "/api/login", login, "public"),
        R("POST", "/api/logout", logout),
        R("GET", "/api/me", me),
        R("PATCH", "/api/me", me_update),
        R("POST", "/api/me/password", me_password),
        # 数据集
        R("GET", "/api/datasets", datasets_list),
        R("GET", "/api/datasets/" + ID, dataset_get),
        R("PATCH", "/api/datasets/" + ID, dataset_update, "editor"),
        R("DELETE", "/api/datasets/" + ID, dataset_delete, "editor"),
        R("GET", "/api/datasets/" + ID + "/rows", dataset_rows),
        R("GET", "/api/datasets/" + ID + "/profile", dataset_profile),
        R("GET", "/api/datasets/" + ID + "/export", dataset_export),
        R("POST", "/api/views", view_create, "editor"),
        R("PUT", "/api/views/" + ID, view_update, "editor"),
        # 导入
        R("POST", "/api/uploads", upload_create, "editor", raw=True),
        R("POST", "/api/uploads/" + UID + "/preview", upload_preview, "editor"),
        R("POST", "/api/uploads/" + UID + "/commit", upload_commit, "editor"),
        R("DELETE", "/api/uploads/" + UID, upload_delete, "editor"),
        R("GET", r"/api/jobs/(?P<jid>[A-Za-z0-9_-]{8,32})", job_get),
        R("POST", "/api/samples", samples_load, "editor"),
        # 探索器与 SQL
        R("POST", "/api/explore", explore_run),
        R("POST", "/api/explore/export", explore_export),
        R("POST", "/api/explore/columns", explore_columns),
        R("POST", "/api/sql/run", sql_run, "editor"),
        R("POST", "/api/sql/explain", sql_explain, "editor"),
        R("POST", "/api/sql/export", sql_export, "editor"),
        R("GET", "/api/sql/history", sql_history, "editor"),
        R("DELETE", "/api/sql/history", sql_history_clear, "editor"),
        R("GET", "/api/queries", queries_list),
        R("POST", "/api/queries", query_create, "editor"),
        R("GET", "/api/queries/" + ID, query_get),
        R("PUT", "/api/queries/" + ID, query_update, "editor"),
        R("DELETE", "/api/queries/" + ID, query_delete, "editor"),
        R("GET", "/api/charts", charts_list),
        R("POST", "/api/charts", chart_create, "editor"),
        R("GET", "/api/charts/" + ID, chart_get),
        R("PUT", "/api/charts/" + ID, chart_update, "editor"),
        R("DELETE", "/api/charts/" + ID, chart_delete, "editor"),
        R("GET", "/api/charts/" + ID + "/render", chart_render),
        # 仪表盘
        R("GET", "/api/dashboards", dashboards_list),
        R("POST", "/api/dashboards", dashboard_create, "editor"),
        R("GET", "/api/dashboards/" + ID, dashboard_get),
        R("PUT", "/api/dashboards/" + ID, dashboard_update, "editor"),
        R("DELETE", "/api/dashboards/" + ID, dashboard_delete, "editor"),
        R("GET", "/api/dashboards/" + ID + "/tiles/" + TID, dashboard_tile),
        R("GET", "/api/dashboards/" + ID + "/filters/(?P<fid>[A-Za-z0-9_-]{1,32})/options", dashboard_filter_options),
        R("GET", "/api/dashboards/" + ID + "/report", dashboard_report),
        R("POST", "/api/dashboards/" + ID + "/share", dashboard_share, "editor"),
        R("DELETE", "/api/dashboards/" + ID + "/share", dashboard_unshare, "editor"),
        R("GET", "/api/share/" + TOK, share_get, "public", share=True),
        R("GET", "/api/share/" + TOK + "/tiles/" + TID, share_tile, "public", share=True),
        R("GET", "/api/share/" + TOK + "/filters/(?P<fid>[A-Za-z0-9_-]{1,32})/options", share_filter_options,
          "public", share=True),
        # 定时报告与告警
        R("GET", "/api/schedules", schedules_list, "editor"),
        R("POST", "/api/schedules", schedule_create, "editor"),
        R("PUT", "/api/schedules/" + ID, schedule_update, "editor"),
        R("DELETE", "/api/schedules/" + ID, schedule_delete, "editor"),
        R("POST", "/api/schedules/" + ID + "/run", schedule_run, "editor"),
        R("GET", "/api/schedules/" + ID + "/runs", schedule_runs, "editor"),
        R("GET", r"/api/reports/(?P<file>report-\d+-\d{8}-\d{6}-[0-9a-f]{8}\.html)", report_download, "editor"),
        R("GET", "/api/alerts", alerts_list, "editor"),
        R("POST", "/api/alerts", alert_create, "editor"),
        R("PUT", "/api/alerts/" + ID, alert_update, "editor"),
        R("DELETE", "/api/alerts/" + ID, alert_delete, "editor"),
        R("POST", "/api/alerts/" + ID + "/check", alert_check, "editor"),
        R("GET", "/api/alerts/" + ID + "/events", alert_events, "editor"),
        R("POST", "/api/webhooks/test", webhook_test, "editor"),
        # 管理
        R("GET", "/api/admin/users", users_list, "admin"),
        R("POST", "/api/admin/users", user_create, "admin"),
        R("PATCH", "/api/admin/users/" + ID, user_update, "admin"),
        R("POST", "/api/admin/users/" + ID + "/reset-password", user_reset_password, "admin"),
        R("GET", "/api/admin/audit", audit_list, "admin"),
        R("GET", "/api/admin/storage", storage, "admin"),
        R("GET", "/api/admin/settings", settings_get, "admin"),
        R("PUT", "/api/admin/settings", settings_put, "admin"),
        R("POST", "/api/admin/backup", backup_create, "admin"),
        R("POST", "/api/admin/restore", backup_restore, "admin", exclusive=True, raw=True),
        R("GET", "/api/admin/deliveries", deliveries_list, "admin"),
    ]
