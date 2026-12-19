"""定时报告、告警与 Webhook：下次运行时间（含夏令时）、SSRF 防护、重试与日志、报告文件路径。"""
import http.server
import json
import os
import socket
import threading
from datetime import datetime, timedelta, timezone

import pytest

from insightdesk import dashboards, scheduler, webhook
from insightdesk.errors import AppError

from conftest import add_user, import_text, make_app

UTC = timezone.utc


def nr(freq, tod, tz, after, weekday=0, dom=1):
    return scheduler.next_run(freq, tod, weekday, dom, tz, after)


def test_next_run_daily_basic_and_timezone():
    after = datetime(2024, 3, 15, 12, 0, tzinfo=UTC)
    assert nr("daily", "13:00", "UTC", after) == datetime(2024, 3, 15, 13, 0, tzinfo=UTC)
    assert nr("daily", "12:00", "UTC", after) == datetime(2024, 3, 16, 12, 0, tzinfo=UTC)      # 严格晚于 after
    assert nr("daily", "09:00", "Asia/Tokyo", after) == datetime(2024, 3, 16, 0, 0, tzinfo=UTC)
    assert nr("daily", "08:30", "Asia/Shanghai", after) == datetime(2024, 3, 16, 0, 30, tzinfo=UTC)
    assert nr("daily", "23:59", "America/Los_Angeles", after) == datetime(2024, 3, 16, 6, 59, tzinfo=UTC)


def test_next_run_across_dst_spring_forward_and_fall_back():
    ny = "America/New_York"
    # 2024-03-10 02:00 拨到 03:00：02:30 这个时刻不存在，顺延到 03:30（EDT）= 07:30 UTC，且只运行一次
    first = nr("daily", "02:30", ny, datetime(2024, 3, 9, 12, 0, tzinfo=UTC))
    assert first == datetime(2024, 3, 10, 7, 30, tzinfo=UTC)
    second = nr("daily", "02:30", ny, first)
    assert second == datetime(2024, 3, 11, 6, 30, tzinfo=UTC)
    # 2024-11-03 02:00 拨回 01:00：01:30 出现两次，只在第一次（EDT，05:30 UTC）运行
    first = nr("daily", "01:30", ny, datetime(2024, 11, 2, 12, 0, tzinfo=UTC))
    assert first == datetime(2024, 11, 3, 5, 30, tzinfo=UTC)
    assert nr("daily", "01:30", ny, first) == datetime(2024, 11, 4, 6, 30, tzinfo=UTC)
    # 夏令时前后，本地 09:00 对应的 UTC 时刻差一小时
    assert nr("daily", "09:00", ny, datetime(2024, 3, 9, 0, 0, tzinfo=UTC)).hour == 14
    assert nr("daily", "09:00", ny, datetime(2024, 3, 10, 12, 0, tzinfo=UTC)).hour == 13
    # 连续推进一整年：每天恰好一次，间隔 23–25 小时
    t = datetime(2024, 1, 1, tzinfo=UTC)
    runs = []
    for _ in range(366):
        t = nr("daily", "02:30", ny, t)
        runs.append(t)
    gaps = {(b - a) for a, b in zip(runs, runs[1:])}
    assert gaps <= {timedelta(hours=23), timedelta(hours=24), timedelta(hours=25)} and len({r.astimezone(scheduler.get_zone(ny)).date() for r in runs}) == 366


def test_next_run_weekly_and_monthly_edge_cases():
    after = datetime(2024, 3, 15, 12, 0, tzinfo=UTC)                       # 周五
    assert nr("weekly", "08:00", "UTC", after, weekday=0) == datetime(2024, 3, 18, 8, 0, tzinfo=UTC)
    assert nr("weekly", "13:00", "UTC", after, weekday=4) == datetime(2024, 3, 15, 13, 0, tzinfo=UTC)
    assert nr("weekly", "11:00", "UTC", after, weekday=4) == datetime(2024, 3, 22, 11, 0, tzinfo=UTC)
    assert nr("weekly", "00:30", "Asia/Tokyo", datetime(2024, 3, 17, 14, 0, tzinfo=UTC), weekday=0) == datetime(2024, 3, 17, 15, 30, tzinfo=UTC)   # 东京的周一凌晨 = UTC 的周日
    assert nr("monthly", "06:00", "UTC", after, dom=1) == datetime(2024, 4, 1, 6, 0, tzinfo=UTC)
    assert nr("monthly", "06:00", "UTC", after, dom=31) == datetime(2024, 3, 31, 6, 0, tzinfo=UTC)
    assert nr("monthly", "06:00", "UTC", datetime(2024, 3, 31, 7, 0, tzinfo=UTC), dom=31) == datetime(2024, 4, 30, 6, 0, tzinfo=UTC)   # 4 月没有 31 日
    assert nr("monthly", "06:00", "UTC", datetime(2024, 1, 31, 7, 0, tzinfo=UTC), dom=30) == datetime(2024, 2, 29, 6, 0, tzinfo=UTC)   # 闰年 2 月
    assert nr("monthly", "06:00", "UTC", datetime(2023, 1, 31, 7, 0, tzinfo=UTC), dom=29) == datetime(2023, 2, 28, 6, 0, tzinfo=UTC)
    assert nr("monthly", "06:00", "UTC", datetime(2024, 12, 31, 7, 0, tzinfo=UTC), dom=15) == datetime(2025, 1, 15, 6, 0, tzinfo=UTC)
    for args in [("daily", "25:00", "UTC"), ("daily", "9:00", "UTC"), ("daily", "", "UTC"), ("daily", "09:00", "Not/AZone"),
                 ("daily", "09:00", ""), ("daily", "09:00", "../../etc/passwd"), ("hourly", "09:00", "UTC"), ("daily", None, "UTC")]:
        with pytest.raises(AppError):
            nr(*args, after)


# ---------- Webhook 目标校验 ----------
@pytest.mark.parametrize("url", [
    "file:///etc/passwd", "ftp://example.com/x", "gopher://example.com", "javascript:alert(1)", "data:text/plain,x", "//example.com/x",
    "http://", "https://user:pass@example.com/hook", "http://exa mple.com", "http://example.com\r\nX: 1", "", "   ", None, 5, "x" * 3000,
    "http://[::1", "http://example.com:99999/", "http:/example.com", "ws://example.com",
])
def test_webhook_url_syntax_rejections(url):
    with pytest.raises(AppError) as e:
        webhook.parse_url(url)
    assert e.value.code == "webhook_invalid_url"


def fake_resolver(mapping):
    def resolve(host, port, type=None):
        if host not in mapping:
            raise socket.gaierror("nope")
        return [(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port)) for ip in mapping[host]]
    return resolve


@pytest.mark.parametrize("ip", ["127.0.0.1", "127.8.8.8", "10.0.0.5", "172.16.3.4", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.1.1",
                                "::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "224.0.0.1", "255.255.255.255", "198.18.0.1",
                                "192.0.2.1", "::", "64:ff9b::7f00:1"])
def test_webhook_blocks_internal_addresses(ip):
    r = fake_resolver({"hook.example": [ip]})
    with pytest.raises(AppError) as e:
        webhook.resolve_target("http://hook.example/x", False, r)
    assert e.value.code == "webhook_private_address"
    assert webhook.resolve_target("http://hook.example/x", True, r)[4] == ip          # 明确允许内网时才放行


def test_webhook_resolution_rules():
    r = fake_resolver({"good.example": ["93.184.216.34"], "mixed.example": ["93.184.216.34", "10.0.0.1"], "v6.example": ["2606:4700::1111"]})
    assert webhook.resolve_target("https://good.example/a/b?c=1", False, r) == ("https", "good.example", 443, "/a/b?c=1", "93.184.216.34")
    assert webhook.resolve_target("http://good.example:8080", False, r)[2:4] == (8080, "/")
    assert webhook.resolve_target("http://v6.example/", False, r)[4] == "2606:4700::1111"
    with pytest.raises(AppError) as e:
        webhook.resolve_target("http://mixed.example/", False, r)       # 只要有一个解析结果指向内网就拒绝（防 DNS 轮询绕过）
    assert e.value.code == "webhook_private_address"
    with pytest.raises(AppError) as e:
        webhook.resolve_target("http://unknown.example/", False, r)
    assert e.value.code == "webhook_unresolvable"
    # 各种“看起来不像回环”的写法，系统解析后都是 127.0.0.1
    for url in ("http://127.0.0.1/", "http://localhost/", "http://2130706433/", "http://0x7f.1/", "http://127.1/", "http://[::1]/",
                "http://[::ffff:7f00:1]/", "http://0/", "http://169.254.169.254/latest/meta-data/"):
        with pytest.raises(AppError) as e:
            webhook.resolve_target(url, False)
        assert e.value.code in ("webhook_private_address", "webhook_unresolvable", "webhook_invalid_url"), url
    assert webhook.validate_url("", False) == "" and webhook.validate_url(None, False) == ""
    assert webhook.target_label("https://hooks.example.com/services/T000/SECRET?token=abc") == "https://hooks.example.com:443"
    assert webhook.target_label("nonsense") == "(invalid)"


class Hook(http.server.BaseHTTPRequestHandler):
    received = []
    plan = []          # 依次返回的状态码

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        Hook.received.append((self.path, self.headers.get("Content-Type"), json.loads(body)))
        code = Hook.plan.pop(0) if Hook.plan else 200
        self.send_response(code)
        if code in (301, 302, 307):
            self.send_header("Location", "http://127.0.0.1:1/internal")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *a):
        pass


@pytest.fixture
def hook():
    Hook.received, Hook.plan = [], []
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Hook)
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    yield "http://127.0.0.1:%d/hook?k=v" % srv.server_address[1]
    srv.shutdown()
    srv.server_close()


@pytest.fixture
def world(tmp_path):
    app = make_app(tmp_path, webhook_allow_private=True, webhook_retries=3, webhook_backoff=0.0)
    admin = add_user(app, "admin", "admin")
    editor = add_user(app, "editor", "editor")
    ds = import_text(app, editor, tmp_path, "o.csv", "status,amount\nok,10\nok,20\nrefunded,5\nok,15\n", {"name": "orders"})["dataset_id"]
    chart = dashboards.save_chart(app, editor, {"name": "Total", "spec": {"source": {"type": "dataset", "id": ds},
                                  "query": {"measures": [{"agg": "sum", "column": "amount"}]}, "chart": {"type": "kpi"}}})
    dash = dashboards.save_dashboard(app, editor, {"name": "日报 / Daily: <b>x</b>", "tiles": [{"id": "k", "type": "chart", "chart_id": chart["id"]},
                                                                                              {"id": "t", "type": "text", "text": "hello"}]})
    q = dashboards.save_query(app, editor, {"name": "refund rate", "sql": "SELECT avg(status = 'refunded') FROM orders WHERE amount >= :min",
                                            "params": [{"name": "min", "type": "number", "default": 0}]})
    return {"app": app, "admin": admin, "editor": editor, "ds": ds, "dash": dash["id"], "query": q["id"], "tmp": tmp_path}


def test_webhook_delivery_retries_then_succeeds_and_logs(world, hook):
    app = world["app"]
    Hook.plan = [500, 503, 200]
    sleeps = []
    assert webhook.deliver(app, "test", 7, hook, {"event": "x", "名字": "值"}, sleep=sleeps.append) is True
    assert [r[0] for r in Hook.received] == ["/hook?k=v"] * 3 and Hook.received[0][2] == {"event": "x", "名字": "值"}
    assert Hook.received[0][1].startswith("application/json") and len(sleeps) == 2
    with app.meta() as m:
        rows = [dict(r) for r in m.execute("SELECT * FROM deliveries ORDER BY id")]
    assert [(r["attempt"], r["status_code"], r["ok"]) for r in rows] == [(1, 500, 0), (2, 503, 0), (3, 200, 1)]
    assert all("hook?k=v" not in r["target"] and r["target"].startswith("http://127.0.0.1:") for r in rows)     # 不记录路径与查询串


def test_webhook_gives_up_after_retries_and_does_not_follow_redirects(world, hook):
    app = world["app"]
    Hook.plan = [302, 302, 302]
    assert webhook.deliver(app, "test", 1, hook, {}, sleep=lambda s: None) is False
    assert len(Hook.received) == 3                                    # 3xx 视为失败；没有去请求 Location
    assert webhook.deliver(app, "test", 2, "http://127.0.0.1:1/closed", {}, sleep=lambda s: None) is False
    app.config.webhook_allow_private = False
    before = len(Hook.received)
    assert webhook.deliver(app, "test", 3, hook, {}, sleep=lambda s: None) is False
    assert len(Hook.received) == before                               # 禁止内网时根本不会发出请求
    with app.meta() as m:
        last = [dict(r) for r in m.execute("SELECT * FROM deliveries WHERE ref_id = 3")]
    assert len(last) == 1 and last[0]["error"] == "webhook_private_address"      # 地址不被允许：不重试


def test_schedule_validation_and_private_webhook_rejected_by_default(world):
    app, ed = world["app"], world["editor"]
    base = {"name": "s", "dashboard_id": world["dash"], "frequency": "daily", "time_of_day": "08:00"}
    app.config.webhook_allow_private = False
    for extra, code in [({"webhook_url": "http://127.0.0.1:9/x"}, "webhook_private_address"), ({"webhook_url": "file:///etc/passwd"}, "webhook_invalid_url"),
                        ({"webhook_url": "http://169.254.169.254/latest"}, "webhook_private_address"), ({"save_html": False}, "schedule_needs_output"),
                        ({"timezone": "Nowhere/Land"}, "invalid_timezone"), ({"time_of_day": "8am"}, "invalid_input"), ({"frequency": "yearly"}, "invalid_input"),
                        ({"weekday": 7}, "invalid_input"), ({"day_of_month": 0}, "invalid_input"), ({"dashboard_id": 999}, "not_found"), ({"name": ""}, "invalid_input")]:
        with pytest.raises(AppError) as e:
            scheduler.save_schedule(app, ed, dict(base, **extra))
        assert e.value.code == code, extra
    with pytest.raises(AppError):
        scheduler.save_alert(app, ed, {"name": "a", "query_id": world["query"], "op": ">", "threshold": 1, "webhook_url": "http://localhost/x"})
    s = scheduler.save_schedule(app, ed, dict(base, timezone="Asia/Tokyo", lang="ja"))
    assert s["next_run_at"] > datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ") and s["enabled"] and s["lang"] == "ja"


def test_run_due_renders_report_file_and_posts_summary(world, hook):
    app, ed = world["app"], world["editor"]
    s = scheduler.save_schedule(app, ed, {"name": "daily", "dashboard_id": world["dash"], "frequency": "daily", "time_of_day": "08:00",
                                          "timezone": "UTC", "lang": "en", "webhook_url": hook})
    now = datetime(2030, 1, 1, 9, 0, tzinfo=UTC)
    assert scheduler.run_due(app, datetime(2020, 1, 1, tzinfo=UTC))["schedules"] == 0            # 还没到时间
    assert scheduler.run_due(app, now, sleep=lambda x: None) == {"schedules": 1, "alerts": 0}
    assert scheduler.run_due(app, now, sleep=lambda x: None)["schedules"] == 0                     # 同一时刻不会重复运行
    runs = scheduler.list_runs(app, ed, s["id"])
    assert len(runs) == 1 and runs[0]["status"] == "ok"
    name = runs[0]["file_name"]
    assert os.listdir(app.report_dir) == [name] and name.startswith("report-%d-20300101-090000-" % world["dash"])
    html = open(os.path.join(app.report_dir, name), encoding="utf-8").read()
    assert "<svg" in html and "50" in html and "&lt;b&gt;x&lt;/b&gt;" in html and "<script" not in html
    path, _ctype, payload = Hook.received[0]
    assert payload["event"] == "report" and payload["file"] == name and payload["dashboard"]["name"] == "日报 / Daily: <b>x</b>"
    assert payload["tiles"][0] == {"title": "Total", "type": "kpi", "value": 50}
    with app.meta() as m:
        row = m.execute("SELECT * FROM schedules WHERE id = ?", (s["id"],)).fetchone()
    assert row["next_run_at"] == "2030-01-02T08:00:00Z" and row["last_status"] == "ok"
    # 关停期间错过的多次运行只补跑一次
    assert scheduler.run_due(app, datetime(2030, 1, 20, 12, 0, tzinfo=UTC), sleep=lambda x: None)["schedules"] == 1
    with app.meta() as m:
        assert m.execute("SELECT next_run_at FROM schedules").fetchone()[0] == "2030-01-21T08:00:00Z"
    # 停用的计划不运行
    scheduler.save_schedule(app, ed, {"name": "daily", "dashboard_id": world["dash"], "frequency": "daily", "time_of_day": "08:00", "enabled": False}, s["id"])
    assert scheduler.run_due(app, datetime(2040, 1, 1, tzinfo=UTC))["schedules"] == 0


def test_schedule_failure_modes_are_recorded_not_raised(world, hook):
    app, ed, admin = world["app"], world["editor"], world["admin"]
    s = scheduler.save_schedule(app, ed, {"name": "s", "dashboard_id": world["dash"], "frequency": "daily", "time_of_day": "08:00", "webhook_url": hook, "lang": "zh"})
    with app.meta() as m:
        row = m.execute("SELECT * FROM schedules WHERE id = ?", (s["id"],)).fetchone()
    Hook.plan = [500, 500, 500]
    run = scheduler.run_schedule(app, row, sleep=lambda x: None)
    assert run["status"] == "partial" and "Webhook 推送失败" in run["message"] and run["file_name"]      # 文件已生成，只是推送失败
    # 数据集被删：磁贴失败，报告仍然生成并标记为部分成功
    from insightdesk import datasets
    datasets.delete_dataset(app, ed, world["ds"])
    run = scheduler.run_schedule(app, row, sleep=lambda x: None)
    assert run["status"] == "partial" and "1 个磁贴" in run["message"]
    # 所有者被停用
    with app.meta() as m:
        m.execute("UPDATE users SET active = 0 WHERE id = ?", (ed.id,))
    run = scheduler.run_schedule(app, row, sleep=lambda x: None)
    assert run["status"] == "error" and run["file_name"] is None and "所有者" in run["message"]
    assert [r["status"] for r in scheduler.list_runs(app, admin, s["id"])] == ["error", "partial", "partial"]
    # 删除计划时连同报告文件一起清理
    assert len(os.listdir(app.report_dir)) == 2
    scheduler.delete_schedule(app, admin, s["id"])
    assert os.listdir(app.report_dir) == []


def test_report_retention_keeps_only_recent_runs(world, monkeypatch):
    app, ed = world["app"], world["editor"]
    monkeypatch.setattr(scheduler, "KEEP_RUNS", 3)
    s = scheduler.save_schedule(app, ed, {"name": "s", "dashboard_id": world["dash"], "frequency": "daily", "time_of_day": "08:00"})
    with app.meta() as m:
        row = m.execute("SELECT * FROM schedules WHERE id = ?", (s["id"],)).fetchone()
    for i in range(6):
        scheduler.run_schedule(app, row, datetime(2030, 1, 1, 9, i, tzinfo=UTC))
    assert len(scheduler.list_runs(app, ed, s["id"])) == 3 and len(os.listdir(app.report_dir)) == 3


@pytest.mark.parametrize("name", ["../meta.db", "..%2fmeta.db", "report-1-20240101-000000-deadbeef.html/../../meta.db", "/etc/passwd", "report.html",
                                  "report-1-20240101-000000-DEADBEEF.html", "report-1-20240101-000000-deadbeef.html\x00.txt", "", None, 5,
                                  "report-1-20240101-000000-deadbeef.htm", "meta.db"])
def test_report_path_rejects_traversal(world, name):
    with pytest.raises(AppError) as e:
        scheduler.report_path(world["app"], name)
    assert e.value.code == "not_found"


def test_report_download_requires_schedule_access(world, tmp_path):
    import threading as th
    from insightdesk.server import Server
    from conftest import Client
    app, ed = world["app"], world["editor"]
    add_user(app, "other", "editor")
    s = scheduler.save_schedule(app, ed, {"name": "s", "dashboard_id": world["dash"], "frequency": "daily", "time_of_day": "08:00"})
    with app.meta() as m:
        row = m.execute("SELECT * FROM schedules WHERE id = ?", (s["id"],)).fetchone()
    name = scheduler.run_schedule(app, row)["file_name"]
    open(os.path.join(app.report_dir, "report-9-20240101-000000-deadbeef.html"), "w").write("orphan")
    srv = Server(app, ("127.0.0.1", 0))
    th.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    try:
        port = srv.server_address[1]
        owner, other = Client(port), Client(port)
        owner.login("editor"), other.login("other")
        r = owner.get("/api/reports/" + name)
        assert r.status == 200 and r.body.startswith(b"<!DOCTYPE html>")
        assert os.path.exists(os.path.join(app.report_dir, name))                 # 下载不会删除报告文件
        assert other.get("/api/reports/" + name).status == 404
        assert owner.get("/api/reports/report-9-20240101-000000-deadbeef.html").status == 404     # 不属于任何运行记录的文件不提供
        for bad in ("..%2f..%2fmeta.db", "../meta.db", "%2e%2e/meta.db"):
            assert owner.get("/api/reports/" + bad).status == 404
        run = owner.post("/api/schedules/%d/run" % s["id"]).json["run"]
        assert run["status"] == "ok" and other.post("/api/schedules/%d/run" % s["id"]).status == 404
    finally:
        srv.shutdown(), srv.server_close()


def test_alert_lifecycle_fires_resolves_and_notifies_on_transitions_only(world, hook):
    app, ed = world["app"], world["editor"]
    a = scheduler.save_alert(app, ed, {"name": "退款率", "query_id": world["query"], "op": ">", "threshold": 0.2, "interval_minutes": 15,
                                       "webhook_url": hook, "lang": "zh"})
    assert a["state"] == "unknown"
    t0 = datetime(2030, 1, 1, 0, 0, tzinfo=UTC)
    assert scheduler.run_due(app, t0, sleep=lambda x: None)["alerts"] == 1
    events = scheduler.alert_events(app, ed, a["id"])
    assert events[0]["state"] == "firing" and events[0]["value"] == 0.25 and "退款率" in events[0]["message"] and "0.25 > 阈值 0.2" in events[0]["message"]
    assert Hook.received[-1][2]["event"] == "alert.firing" and Hook.received[-1][2]["value"] == 0.25
    n = len(Hook.received)
    assert scheduler.run_due(app, t0 + timedelta(minutes=5))["alerts"] == 0             # 还没到检查间隔
    assert scheduler.run_due(app, t0 + timedelta(minutes=16), sleep=lambda x: None)["alerts"] == 1
    assert len(Hook.received) == n and len(scheduler.alert_events(app, ed, a["id"])) == 1    # 状态没变：不重复通知
    # 数据变化后恢复
    import_text(app, ed, world["tmp"], "more.csv", "status,amount\nok,1\nok,2\nok,3\nok,4\n", {"mode": "append", "dataset_id": world["ds"]})
    scheduler.run_due(app, t0 + timedelta(minutes=40), sleep=lambda x: None)
    events = scheduler.alert_events(app, ed, a["id"])
    assert [e["state"] for e in events] == ["ok", "firing"] and Hook.received[-1][2]["event"] == "alert.resolved"
    with app.meta() as m:
        row = dict(m.execute("SELECT * FROM alerts").fetchone())
    assert row["state"] == "ok" and row["last_value"] == 0.125 and row["next_check_at"] == "2030-01-01T00:55:00Z"
    # 带参数的告警
    b = scheduler.save_alert(app, ed, {"name": "big only", "query_id": world["query"], "params": {"min": 5}, "op": ">=", "threshold": 0.25})
    with app.meta() as m:
        res = scheduler.check_alert(app, m.execute("SELECT * FROM alerts WHERE id = ?", (b["id"],)).fetchone())
    assert res["state"] == "firing" and res["value"] == 0.25 and res["delivered"] is None


def test_alert_error_states(world):
    app, ed = world["app"], world["editor"]
    q_text = dashboards.save_query(app, ed, {"name": "text", "sql": "SELECT 'hello'"})["id"]
    q_empty = dashboards.save_query(app, ed, {"name": "empty", "sql": "SELECT amount FROM orders WHERE 1 = 0"})["id"]
    q_bad = dashboards.save_query(app, ed, {"name": "bad", "sql": "SELECT * FROM missing_table"})["id"]
    q_slow = dashboards.save_query(app, ed, {"name": "slow", "sql": "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c"})["id"]
    app.config.query_timeout = 0.3
    for qid in (q_text, q_empty, q_bad, q_slow):
        a = scheduler.save_alert(app, ed, {"name": "a%d" % qid, "query_id": qid, "op": ">", "threshold": 1, "lang": "en"})
        with app.meta() as m:
            res = scheduler.check_alert(app, m.execute("SELECT * FROM alerts WHERE id = ?", (a["id"],)).fetchone())
        assert res["state"] == "error" and res["value"] is None and res["message"]
    for body in ({"op": "=>"}, {"threshold": "1"}, {"threshold": float("nan")}, {"threshold": True}, {"interval_minutes": 0}, {"query_id": 999}, {"params": "x"}):
        with pytest.raises(AppError):
            scheduler.save_alert(app, ed, dict({"name": "x", "query_id": q_text, "op": ">", "threshold": 1}, **body))


def test_scheduler_thread_runs_and_stops_cleanly(world):
    app, ed = world["app"], world["editor"]
    app.config.scheduler_tick = 0.05
    a = scheduler.save_alert(app, ed, {"name": "t", "query_id": world["query"], "op": ">", "threshold": 0.2})
    th = scheduler.SchedulerThread(app)
    th.start()
    import time
    for _ in range(100):
        time.sleep(0.05)
        if scheduler.alert_events(app, ed, a["id"]):
            break
    th.stop()
    th.join(3)
    assert not th.is_alive() and scheduler.alert_events(app, ed, a["id"])[0]["state"] == "firing"


def test_housekeeping(world):
    import time
    app = world["app"]
    with app.meta() as m:
        m.execute("INSERT INTO sessions(token_hash, user_id, csrf, created_at, expires_at, last_seen_at) VALUES ('old', ?, 'c', 0, 1, 0)", (world["admin"].id,))
        m.execute("INSERT INTO sessions(token_hash, user_id, csrf, created_at, expires_at, last_seen_at) VALUES ('new', ?, 'c', 0, ?, 0)", (world["admin"].id, time.time() + 999))
    scheduler.housekeeping(app)
    with app.meta() as m:
        assert [r[0] for r in m.execute("SELECT token_hash FROM sessions")] == ["new"]
