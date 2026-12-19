"""定时报告与阈值告警。"""
from __future__ import annotations

import calendar
import json
import os
import re
import secrets
import threading
import time
from datetime import datetime, timedelta, timezone

from . import db as dbm
from . import webhook
from .auth import Principal, can_edit, can_read, require_role
from .dashboards import _get, owner_principal
from .datasets import clean_name
from .errors import AppError
from .i18n import LANGS, fmt_number, t
from .query import resolve_params
from .report import render_dashboard
from .sandbox import Sandbox

OPS = {">": lambda a, b: a > b, ">=": lambda a, b: a >= b, "<": lambda a, b: a < b, "<=": lambda a, b: a <= b,
       "==": lambda a, b: a == b, "!=": lambda a, b: a != b}
KEEP_RUNS = 100
_TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")


def get_zone(name):
    try:
        from zoneinfo import ZoneInfo
        if not isinstance(name, str) or not name or len(name) > 64:
            raise ValueError
        return ZoneInfo(name)
    except Exception:
        raise AppError("invalid_timezone", name=str(name)[:64]) from None


def parse_utc(s: str) -> datetime:
    return datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def next_run(frequency: str, time_of_day: str, weekday: int, day_of_month: int, tzname: str,
             after: datetime) -> datetime:
    """计算 after 之后的下一次运行时间（UTC）。

    时间按计划所在时区的“墙上时钟”解释，夏令时切换时：
      * 不存在的时刻（春季拨快，如 02:30）顺延到切换后的对应时刻（03:30）；
      * 出现两次的时刻（秋季拨慢）只在第一次出现时运行一次。
    每月 31 日这样的设置，在没有这一天的月份改为当月最后一天。
    """
    tz = get_zone(tzname)
    m = _TIME_RE.match(time_of_day or "")
    if not m:
        raise AppError("invalid_input", field="time_of_day")
    hh, mm = int(m.group(1)), int(m.group(2))
    local = after.astimezone(tz)
    d = local.date()
    for _ in range(0, 800):
        ok = frequency == "daily" or (frequency == "weekly" and d.weekday() == weekday) or (
            frequency == "monthly" and d.day == min(day_of_month, calendar.monthrange(d.year, d.month)[1]))
        if ok:
            cand = datetime(d.year, d.month, d.day, hh, mm, tzinfo=tz)   # fold=0：重复时刻取第一次
            cand_utc = cand.astimezone(timezone.utc)
            if cand_utc > after:
                return cand_utc
        d += timedelta(days=1)
    raise AppError("invalid_input", field="schedule")


# ---------- 定时报告 ----------
def schedule_public(meta, row, principal) -> dict:
    dash = meta.execute("SELECT name FROM dashboards WHERE id = ?", (row["dashboard_id"],)).fetchone()
    return {"id": row["id"], "name": row["name"], "dashboard_id": row["dashboard_id"],
            "dashboard": dash["name"] if dash else "", "frequency": row["frequency"],
            "time_of_day": row["time_of_day"], "weekday": row["weekday"], "day_of_month": row["day_of_month"],
            "timezone": row["timezone"], "lang": row["lang"], "save_html": bool(row["save_html"]),
            "webhook_url": row["webhook_url"] if can_edit(principal, _as_obj(row)) else "",
            "has_webhook": bool(row["webhook_url"]),
            "enabled": bool(row["enabled"]), "next_run_at": row["next_run_at"], "last_run_at": row["last_run_at"],
            "last_status": row["last_status"], "owner_id": row["owner_id"],
            "can_edit": can_edit(principal, _as_obj(row))}


def _as_obj(row) -> dict:
    """定时报告 / 告警没有共享范围：只有所有者和管理员能看、能改。"""
    return {"owner_id": row["owner_id"], "visibility": "private"}


def _get_owned(meta, table, obj_id, principal, edit=False):
    try:
        obj_id = int(obj_id)
    except (TypeError, ValueError):
        raise AppError("not_found") from None
    row = meta.execute("SELECT * FROM %s WHERE id = ?" % table, (obj_id,)).fetchone()
    if not row or not can_read(principal, _as_obj(row)):
        raise AppError("not_found")
    if edit and not can_edit(principal, _as_obj(row)):
        raise AppError("forbidden")
    return row


def list_schedules(app, principal) -> list[dict]:
    require_role(principal, "editor")
    with app.meta() as m:
        return [schedule_public(m, r, principal) for r in m.execute("SELECT * FROM schedules ORDER BY id")
                if can_read(principal, _as_obj(r))]


def save_schedule(app, principal, body: dict, schedule_id=None, ip="") -> dict:
    require_role(principal, "editor")
    name = clean_name(body.get("name"))
    freq = body.get("frequency")
    if freq not in ("daily", "weekly", "monthly"):
        raise AppError("invalid_input", field="frequency")
    tod = body.get("time_of_day")
    if not isinstance(tod, str) or not _TIME_RE.match(tod):
        raise AppError("invalid_input", field="time_of_day")
    weekday, dom = body.get("weekday", 0), body.get("day_of_month", 1)
    if not isinstance(weekday, int) or isinstance(weekday, bool) or not 0 <= weekday <= 6:
        raise AppError("invalid_input", field="weekday")
    if not isinstance(dom, int) or isinstance(dom, bool) or not 1 <= dom <= 31:
        raise AppError("invalid_input", field="day_of_month")
    tzname = body.get("timezone") or app.settings()["default_timezone"]
    get_zone(tzname)
    lang = body.get("lang") if body.get("lang") in LANGS else app.settings()["default_lang"]
    save_html = bool(body.get("save_html", True))
    url = webhook.validate_url(body.get("webhook_url") or "", app.config.webhook_allow_private)
    if not save_html and not url:
        raise AppError("schedule_needs_output")
    enabled = bool(body.get("enabled", True))
    now = datetime.now(timezone.utc)
    nxt = next_run(freq, tod, weekday, dom, tzname, now).strftime("%Y-%m-%dT%H:%M:%SZ")
    with app.meta() as m, dbm.tx(m):
        dash = _get(m, "dashboards", body.get("dashboard_id"), principal)
        vals = (name, dash["id"], freq, tod, weekday, dom, tzname, lang, int(save_html), url, int(enabled), nxt)
        if schedule_id is None:
            sid = m.execute(
                "INSERT INTO schedules(name, dashboard_id, frequency, time_of_day, weekday, day_of_month, timezone,"
                " lang, save_html, webhook_url, enabled, next_run_at, owner_id, created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", vals + (principal.id, dbm.now_iso())).lastrowid
        else:
            sid = _get_owned(m, "schedules", schedule_id, principal, edit=True)["id"]
            m.execute("UPDATE schedules SET name=?, dashboard_id=?, frequency=?, time_of_day=?, weekday=?,"
                      " day_of_month=?, timezone=?, lang=?, save_html=?, webhook_url=?, enabled=?, next_run_at=?"
                      " WHERE id=?", vals + (sid,))
        app.audit(principal, "schedule.save", "schedule:%d" % sid, {"name": name}, ip, conn=m)
        return schedule_public(m, m.execute("SELECT * FROM schedules WHERE id = ?", (sid,)).fetchone(), principal)


def delete_schedule(app, principal, schedule_id, ip=""):
    with app.meta() as m:
        row = _get_owned(m, "schedules", schedule_id, principal, edit=True)
        files = [r["file_name"] for r in m.execute(
            "SELECT file_name FROM schedule_runs WHERE schedule_id = ? AND file_name IS NOT NULL", (row["id"],))]
        with dbm.tx(m):
            m.execute("DELETE FROM schedules WHERE id = ?", (row["id"],))
            app.audit(principal, "schedule.delete", "schedule:%d" % row["id"], {"name": row["name"]}, ip, conn=m)
    for f in files:
        _remove_report(app, f)


def report_path(app, file_name: str) -> str:
    """报告文件名由服务器生成且只含安全字符；这里再校验一次，确保路径落在报告目录内。"""
    if not isinstance(file_name, str) or not re.match(r"^report-\d+-\d{8}-\d{6}-[0-9a-f]{8}\.html$", file_name):
        raise AppError("not_found")
    path = os.path.realpath(os.path.join(app.report_dir, file_name))
    if os.path.dirname(path) != os.path.realpath(app.report_dir):
        raise AppError("not_found")
    return path


def _remove_report(app, file_name):
    try:
        os.remove(report_path(app, file_name))
    except (OSError, AppError):
        pass


def run_schedule(app, row, now: datetime | None = None, sleep=time.sleep) -> dict:
    """执行一次定时报告：渲染 HTML → 写入报告目录 → 推送 Webhook。返回这次运行的记录。"""
    now = now or datetime.now(timezone.utc)
    started = dbm.now_iso()
    status, message, file_name = "ok", "", None
    lang = row["lang"] if row["lang"] in LANGS else "zh"
    try:
        principal = owner_principal(app, row["owner_id"])
        if principal is None:
            raise AppError("owner_inactive")
        with app.meta() as m:
            dash = m.execute("SELECT * FROM dashboards WHERE id = ?", (row["dashboard_id"],)).fetchone()
        if not dash or not can_read(principal, dash):
            raise AppError("not_found")
        html, summary = render_dashboard(app, principal, dash, None, lang)
        if row["save_html"]:
            file_name = "report-%d-%s-%s.html" % (dash["id"], now.strftime("%Y%m%d-%H%M%S"), secrets.token_hex(4))
            path = report_path(app, file_name)
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                f.write(html)
            os.replace(tmp, path)
        failed = [x for x in summary["tiles"] if x.get("error")]
        if failed:
            status, message = "partial", t("schedule.tiles_failed", lang, n=len(failed))
        if row["webhook_url"]:
            payload = dict(summary, event="report", schedule={"id": row["id"], "name": row["name"]},
                           file=file_name)
            if not webhook.deliver(app, "schedule", row["id"], row["webhook_url"], payload, sleep):
                status = "partial"
                message = (message + " " if message else "") + t("schedule.webhook_failed", lang)
    except AppError as e:
        status, message = "error", e.message(lang)
    except Exception as e:   # 报告失败不能把调度线程带崩
        status, message = "error", "%s: %s" % (type(e).__name__, str(e)[:200])
    finished = dbm.now_iso()
    with app.meta() as m, dbm.tx(m):
        rid = m.execute("INSERT INTO schedule_runs(schedule_id, started_at, finished_at, status, file_name, message)"
                        " VALUES (?,?,?,?,?,?)", (row["id"], started, finished, status, file_name, message)).lastrowid
        m.execute("UPDATE schedules SET last_run_at = ?, last_status = ? WHERE id = ?", (finished, status, row["id"]))
        old = m.execute("SELECT id, file_name FROM schedule_runs WHERE schedule_id = ? ORDER BY id DESC "
                        "LIMIT -1 OFFSET ?", (row["id"], KEEP_RUNS)).fetchall()
        for r in old:
            m.execute("DELETE FROM schedule_runs WHERE id = ?", (r["id"],))
    for r in old:
        if r["file_name"]:
            _remove_report(app, r["file_name"])
    return {"id": rid, "status": status, "message": message, "file_name": file_name, "started_at": started,
            "finished_at": finished}


def list_runs(app, principal, schedule_id) -> list[dict]:
    with app.meta() as m:
        row = _get_owned(m, "schedules", schedule_id, principal)
        return [dict(r) for r in m.execute(
            "SELECT id, started_at, finished_at, status, file_name, message FROM schedule_runs "
            "WHERE schedule_id = ? ORDER BY id DESC LIMIT 100", (row["id"],))]


# ---------- 告警 ----------
def alert_public(meta, row, principal) -> dict:
    q = meta.execute("SELECT name FROM queries WHERE id = ?", (row["query_id"],)).fetchone()
    editable = can_edit(principal, _as_obj(row))
    return {"id": row["id"], "name": row["name"], "query_id": row["query_id"], "query": q["name"] if q else "",
            "params": json.loads(row["params"] or "{}"), "op": row["op"], "threshold": row["threshold"],
            "interval_minutes": row["interval_minutes"], "webhook_url": row["webhook_url"] if editable else "",
            "has_webhook": bool(row["webhook_url"]), "lang": row["lang"], "enabled": bool(row["enabled"]),
            "state": row["state"], "last_value": row["last_value"], "last_checked_at": row["last_checked_at"],
            "next_check_at": row["next_check_at"], "owner_id": row["owner_id"], "can_edit": editable}


def list_alerts(app, principal) -> list[dict]:
    require_role(principal, "editor")
    with app.meta() as m:
        return [alert_public(m, r, principal) for r in m.execute("SELECT * FROM alerts ORDER BY id")
                if can_read(principal, _as_obj(r))]


def save_alert(app, principal, body: dict, alert_id=None, ip="") -> dict:
    require_role(principal, "editor")
    name = clean_name(body.get("name"))
    op = body.get("op")
    if op not in OPS:
        raise AppError("invalid_input", field="op")
    thr = body.get("threshold")
    if isinstance(thr, bool) or not isinstance(thr, (int, float)) or thr != thr or abs(thr) == float("inf"):
        raise AppError("invalid_input", field="threshold")
    interval = body.get("interval_minutes", 60)
    if not isinstance(interval, int) or isinstance(interval, bool) or not 1 <= interval <= 10080:
        raise AppError("invalid_input", field="interval_minutes")
    params = body.get("params") or {}
    if not isinstance(params, dict) or len(json.dumps(params)) > 4000:
        raise AppError("invalid_input", field="params")
    lang = body.get("lang") if body.get("lang") in LANGS else app.settings()["default_lang"]
    url = webhook.validate_url(body.get("webhook_url") or "", app.config.webhook_allow_private)
    enabled = bool(body.get("enabled", True))
    now = dbm.now_iso()
    with app.meta() as m, dbm.tx(m):
        q = _get(m, "queries", body.get("query_id"), principal)
        vals = (name, q["id"], json.dumps(params), op, float(thr), interval, url, lang, int(enabled))
        if alert_id is None:
            aid = m.execute("INSERT INTO alerts(name, query_id, params, op, threshold, interval_minutes, webhook_url,"
                            " lang, enabled, next_check_at, owner_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                            vals + (now, principal.id, now)).lastrowid
        else:
            aid = _get_owned(m, "alerts", alert_id, principal, edit=True)["id"]
            m.execute("UPDATE alerts SET name=?, query_id=?, params=?, op=?, threshold=?, interval_minutes=?,"
                      " webhook_url=?, lang=?, enabled=?, next_check_at=? WHERE id=?", vals + (now, aid))
        app.audit(principal, "alert.save", "alert:%d" % aid, {"name": name}, ip, conn=m)
        return alert_public(m, m.execute("SELECT * FROM alerts WHERE id = ?", (aid,)).fetchone(), principal)


def delete_alert(app, principal, alert_id, ip=""):
    with app.meta() as m, dbm.tx(m):
        row = _get_owned(m, "alerts", alert_id, principal, edit=True)
        m.execute("DELETE FROM alerts WHERE id = ?", (row["id"],))
        app.audit(principal, "alert.delete", "alert:%d" % row["id"], {"name": row["name"]}, ip, conn=m)


def alert_events(app, principal, alert_id) -> list[dict]:
    with app.meta() as m:
        row = _get_owned(m, "alerts", alert_id, principal)
        return [dict(r) for r in m.execute("SELECT id, ts, value, state, message FROM alert_events "
                                           "WHERE alert_id = ? ORDER BY id DESC LIMIT 200", (row["id"],))]


def evaluate_alert(app, row, principal: Principal):
    """运行告警的查询，取第一行第一列作为指标值。返回 (值, 新状态, 说明)。"""
    lang = row["lang"] if row["lang"] in LANGS else "zh"
    with app.meta() as m:
        q = m.execute("SELECT * FROM queries WHERE id = ?", (row["query_id"],)).fetchone()
    if not q or not can_read(principal, q):
        return None, "error", AppError("not_found").message(lang)
    try:
        params = resolve_params(json.loads(q["params"] or "[]"), json.loads(row["params"] or "{}"))
        res = Sandbox(app, principal).execute(q["sql"], params, limit=1)
    except AppError as e:
        return None, "error", e.message(lang)
    v = res.rows[0][0] if res.rows and res.rows[0] else None
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None, "error", t("alert.not_numeric", lang)
    firing = OPS[row["op"]](v, row["threshold"])
    msg = t("alert.msg_firing" if firing else "alert.msg_ok", lang, name=row["name"], value=fmt_number(v, lang, 4),
            op=row["op"], threshold=fmt_number(row["threshold"], lang, 4))
    return v, "firing" if firing else "ok", msg


def check_alert(app, row, now: datetime | None = None, sleep=time.sleep) -> dict:
    """检查一次告警。只在状态发生变化时记录事件并通知，避免同一个问题反复刷屏。"""
    now = now or datetime.now(timezone.utc)
    principal = owner_principal(app, row["owner_id"])
    lang = row["lang"] if row["lang"] in LANGS else "zh"
    if principal is None:
        value, state, msg = None, "error", AppError("owner_inactive").message(lang)
    else:
        value, state, msg = evaluate_alert(app, row, principal)
    changed = state != row["state"]
    ts = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    nxt = (now + timedelta(minutes=row["interval_minutes"])).strftime("%Y-%m-%dT%H:%M:%SZ")
    with app.meta() as m, dbm.tx(m):
        m.execute("UPDATE alerts SET state=?, last_value=?, last_checked_at=?, next_check_at=? WHERE id=?",
                  (state, value, ts, nxt, row["id"]))
        if changed:
            m.execute("INSERT INTO alert_events(alert_id, ts, value, state, message) VALUES (?,?,?,?,?)",
                      (row["id"], ts, value, state, msg))
            m.execute("DELETE FROM alert_events WHERE alert_id = ? AND id NOT IN (SELECT id FROM alert_events "
                      "WHERE alert_id = ? ORDER BY id DESC LIMIT 500)", (row["id"], row["id"]))
    delivered = None
    # 从“未知”首次变为正常不需要通知；触发、恢复、出错都通知
    if changed and row["webhook_url"] and not (state == "ok" and row["state"] == "unknown"):
        payload = {"event": "alert." + ("resolved" if state == "ok" else state),
                   "alert": {"id": row["id"], "name": row["name"]}, "state": state, "value": value,
                   "op": row["op"], "threshold": row["threshold"], "message": msg, "checked_at": ts}
        delivered = webhook.deliver(app, "alert", row["id"], row["webhook_url"], payload, sleep)
    return {"value": value, "state": state, "message": msg, "changed": changed, "delivered": delivered}


# ---------- 调度循环 ----------
def run_due(app, now: datetime | None = None, sleep=time.sleep) -> dict:
    """执行所有到期的定时报告与告警检查。可重复调用；测试里直接传入 now。"""
    now = now or datetime.now(timezone.utc)
    ts = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    done = {"schedules": 0, "alerts": 0}
    with app.meta() as m:
        due = m.execute("SELECT * FROM schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?"
                        " ORDER BY next_run_at", (ts,)).fetchall()
    for row in due:
        try:
            nxt = next_run(row["frequency"], row["time_of_day"], row["weekday"], row["day_of_month"],
                           row["timezone"], now).strftime("%Y-%m-%dT%H:%M:%SZ")
        except AppError:
            nxt = None
        with app.meta() as m:
            # 先把下次运行时间推后再执行：即使执行中途进程退出，也不会在重启后对同一时刻重复运行
            cur = m.execute("UPDATE schedules SET next_run_at = ? WHERE id = ? AND next_run_at = ?",
                            (nxt, row["id"], row["next_run_at"]))
            if cur.rowcount != 1:
                continue
        run_schedule(app, row, now, sleep)
        done["schedules"] += 1
    with app.meta() as m:
        due = m.execute("SELECT * FROM alerts WHERE enabled = 1 AND (next_check_at IS NULL OR next_check_at <= ?)",
                        (ts,)).fetchall()
    for row in due:
        check_alert(app, row, now, sleep)
        done["alerts"] += 1
    return done


def housekeeping(app):
    """顺手做的清理：过期会话、过期的上传暂存文件、过长的查询历史。"""
    from .importer import cleanup_uploads
    cleanup_uploads(app)
    with app.meta() as m:
        m.execute("DELETE FROM sessions WHERE expires_at < ?", (time.time(),))
        m.execute("DELETE FROM query_history WHERE id NOT IN (SELECT id FROM query_history ORDER BY id DESC "
                  "LIMIT 5000)")
        m.execute("DELETE FROM deliveries WHERE id NOT IN (SELECT id FROM deliveries ORDER BY id DESC LIMIT 5000)")


class SchedulerThread(threading.Thread):
    def __init__(self, app):
        super().__init__(name="scheduler", daemon=True)
        self.app = app
        self._halt = threading.Event()

    def stop(self):
        self._halt.set()

    def run(self):
        last_housekeeping = 0.0
        while not self._halt.wait(self.app.config.scheduler_tick):
            try:
                with self.app.lock.read():
                    run_due(self.app, sleep=lambda s: self._halt.wait(s))
                    if time.monotonic() - last_housekeeping > 3600:
                        housekeeping(self.app)
                        last_housekeeping = time.monotonic()
            except Exception:
                import traceback
                traceback.print_exc()
