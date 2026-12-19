"""行为检测与评分：滑动窗口、乱序与多时区、白名单、时间范围、内存上限。"""
import time
from datetime import datetime, timedelta, timezone

from helpers import line
from logsentinel.detectors import (Config, Engine, _SlidingWindow, analyze, parse_networks, risk_level,
                                   safe_text, shannon_entropy)
from logsentinel.parser import LogEntry, parse_lines
from logsentinel.rules import RuleSet
from logsentinel.samples import generate

UTC = timezone.utc


def ts(seconds, tz="+0000", base=datetime(2026, 12, 1, 9, 0, 0)):
    return (base + timedelta(seconds=seconds)).strftime("%d/%b/%Y:%H:%M:%S ") + tz


def run(lines, **cfg):
    return analyze(parse_lines(lines), Config(**cfg))


def ids(lines, **cfg):
    return sorted({a.rule_id for a in run(lines, **cfg).alerts})


# ---------------------------------------------------------------- 滑动窗口

def test_window_fires_once_then_cools_down():
    w = _SlidingWindow(timedelta(seconds=10), 5)
    fired = [w.add("ip", t) for t in range(0, 30)]
    assert [i for i, n in enumerate(fired) if n] == [4, 14, 24]


def test_window_ignores_large_backward_time_jump():
    # 回归：先读到一条时间较晚的请求后，窗口永远不再淘汰旧事件，稀疏的正常流量被判成洪泛
    lines = [line("/x", ts=ts(3600))] + [line(f"/y{i}", ts=ts(i * 20)) for i in range(150)]
    assert ids(lines) == []
    assert ids(sorted(lines)) == []


def test_window_tolerates_small_reordering():
    # nginx 按请求完成时间写日志，相邻几行时间倒退一两秒是常态：攻击仍要被发现，也不能重复告警
    order = [3, 1, 2, 0, 5, 4] * 30
    lines = [line("/api/v1/items", ts=ts(i // 20 + order[i] % 3)) for i in range(180)]
    res = run(lines)
    assert [a.rule_id for a in res.alerts] == ["FLOOD-001"]


def test_mixed_time_zones_are_compared_by_instant():
    # 同一时刻在两台不同时区的服务器上各记一半：按绝对时间仍是 10 秒内 120 次请求
    lines = []
    for i in range(120):
        lines.append(line("/", ts=ts(i // 15) if i % 2 else ts(i // 15 + 9 * 3600, "+0900")))
    res = run(lines)
    assert [a.rule_id for a in res.alerts] == ["FLOOD-001"]
    assert len(res.timeline) == 1                                       # 回归：原实现按本地时间字符串分桶，会分成两桶
    assert res.end - res.start < timedelta(seconds=10)


def test_requests_hours_apart_in_local_clock_but_far_in_real_time_do_not_flood():
    lines = [line("/", ts=ts(i, "+0000")) for i in range(60)] + [line("/", ts=ts(i, "-0500")) for i in range(60)]
    assert ids(lines) == []


def test_distinct_window_is_linear_in_events():
    # 回归：原实现每次都重建整个集合，单个 IP 两万次 404 要 11 秒
    lines = [line(f"/missing/{i}", status=404, ts=ts(i * 60 // 20000)) for i in range(20000)]
    start = time.perf_counter()
    res = run(lines)
    assert time.perf_counter() - start < 3.0
    assert "ENUM-001" in {a.rule_id for a in res.alerts}


def test_enumeration_counts_distinct_paths_only():
    same = [line("/favicon.ico", status=404, ts=ts(i)) for i in range(60)]
    assert ids(same) == []
    different = [line(f"/dir{i}/", status=404, ts=ts(i)) for i in range(20)]
    assert ids(different) == ["ENUM-001"]


def test_window_state_is_pruned():
    w = _SlidingWindow(timedelta(seconds=10), 5)
    for i in range(1000):
        w.add(f"10.0.{i // 250}.{i % 250}", float(i))
    w.prune(1000.0)
    assert len(w.events) <= 11 and len(w.keys) == 0
    engine = Engine()
    for e in parse_lines(line("/", ip=f"10.1.{i // 250}.{i % 250}", ts=ts(i * 30)) for i in range(2000)):
        engine.feed(e)
    engine.prune()
    assert len(engine._flood.events) <= 2


# ---------------------------------------------------------------- 登录爆破

def _logins(n, status=401, start=0, step=2, path="/api/login", ip="1.2.3.4"):
    return [line(path, method="POST", status=status, ts=ts(start + i * step), ip=ip) for i in range(n)]


def test_bruteforce_then_success_is_critical():
    lines = _logins(10) + _logins(1, status=200, start=25)
    res = run(lines)
    assert [a.rule_id for a in res.alerts] == ["BRUTE-001", "BRUTE-002"]
    assert res.per_ip["1.2.3.4"]["level"] == "high"


def test_stale_failures_do_not_make_a_later_login_look_like_compromise():
    # 回归：失败计数永不过期，一小时内零星输错 8 次、19 天后正常登录，被报成 critical“疑似攻陷”
    lines = [line("/api/login", method="POST", status=401, ts=ts(i * 420)) for i in range(8)]
    lines.append(line("/api/login", method="POST", status=200, ts=ts(19 * 86400)))
    res = run(lines)
    assert res.alerts == [] and res.per_ip["1.2.3.4"]["level"] == "none"


def test_login_path_matching_is_word_based():
    # 回归：子串匹配把 /api/authors、/tokenizer 当成登录接口
    for path in ["/api/authors/5/books", "/api/tokenizer/run", "/api/authority", "/obsessions/list"]:
        assert ids(_logins(12, status=403, path=path)) == [], path
    for path in ["/api/login", "/user/sign_in", "/wp-login.php", "/oauth/token", "/api/v1/auth", "/sessions",
                 "/Account/LogIn", "/auth/authorize"]:
        assert "BRUTE-001" in ids(_logins(12, path=path)), path


def test_get_requests_and_other_statuses_are_not_login_failures():
    assert ids([line("/api/login", status=401, ts=ts(i)) for i in range(20)]) == []
    assert ids(_logins(20, status=500)) == []


# ---------------------------------------------------------------- 其他行为

def test_entropy_ignores_identity_tokens_but_flags_encoded_blobs():
    import base64
    import random
    blob = base64.b64encode(random.Random(3).randbytes(600)).decode().replace("+", "-").replace("/", "_")
    assert ids([line(f"/c?d={blob}")]) == ["ENTROPY-001"]
    for target in (f"/saml/sso?SAMLRequest={blob}&RelayState=abc", f"/cb?id_token={blob}", f"/x?jwt=eyJ{blob}",
                   "/q?ids=" + ",".join(str(i) for i in range(400)), "/q?text=" + "hello+world+" * 40):
        assert ids([line(target)]) == [], target[:40]


def test_oversized_target_raises_long_alert_even_if_payload_is_pushed_out_of_range():
    target = "/?a=" + "A" * 70000 + "%3Cscript%3E"
    res = run([line(target)])
    assert [a.rule_id for a in res.alerts] == ["LONG-001"]
    assert "XSS-001" in ids([line("/?a=" + "A" * 9000 + "%3Cscript%3E")])


def test_volume_outlier_needs_enough_peers():
    lines = [line("/", ip=f"10.0.0.{i}", ts=ts(i * 5)) for i in range(1, 30)]
    lines += [line(f"/p{i}", ip="10.9.9.9", ts=ts(i * 20)) for i in range(80)]
    res = run(sorted(lines, key=lambda s: s.split("[")[1]))
    assert [(a.rule_id, a.ip) for a in res.alerts] == [("ANOM-001", "10.9.9.9")]
    assert res.per_ip["10.9.9.9"]["level"] == "low"


# ---------------------------------------------------------------- 过滤

def test_allowlist_single_ip_cidr_v4_and_v6():
    attack = "/?x=${jndi:ldap://e/a}"
    lines = [line(attack, ip=ip) for ip in ("10.1.2.3", "10.200.0.1", "192.0.2.5", "192.0.2.6", "2001:db8:1::9", "2001:db9::1")]
    res = analyze(parse_lines(lines), Config(allow=parse_networks(["10.0.0.0/8", "192.0.2.5", "2001:db8::/32"])))
    assert sorted(res.per_ip) == ["192.0.2.6", "2001:db9::1"]
    assert res.skipped_allow == 4 and res.total == 2 and res.alerts_total == 2
    assert parse_networks(["10.1.2.3/8"])[0].prefixlen == 8             # 主机位不为零也接受


def test_since_until_filter_with_other_time_zone():
    lines = [line("/.env", status=404, ts=ts(i * 600)) for i in range(6)]     # 09:00 … 09:50 UTC
    since = datetime(2026, 12, 1, 18, 10, tzinfo=timezone(timedelta(hours=9)))   # = 09:10 UTC
    until = datetime(2026, 12, 1, 9, 30, tzinfo=UTC)
    res = analyze(parse_lines(lines), Config(since=since, until=until))
    assert res.total == 3 and res.skipped_time == 3
    assert res.start == datetime(2026, 12, 1, 9, 10, tzinfo=UTC) and res.end == until


def test_naive_datetimes_from_api_callers_are_treated_as_utc():
    naive = LogEntry(1, "1.2.3.4", datetime(2026, 12, 1, 9, 0, 0), "GET", "/.env", 404, 0, "-", "-")
    aware = LogEntry(2, "1.2.3.4", datetime(2026, 12, 1, 9, 0, 5, tzinfo=UTC), "GET", "/.git/config", 404, 0, "-", "-")
    res = analyze([naive, aware], Config(since=datetime(2026, 12, 1, tzinfo=UTC)))
    assert res.total == 2 and len(res.alerts) == 2 and res.alerts[0].time.tzinfo is not None


def test_disabled_behavior_rules_do_not_fire():
    lines = [line("/", ts=ts(i // 50)) for i in range(300)]
    assert ids(lines) == ["FLOOD-001"]
    res = analyze(parse_lines(lines), ruleset=RuleSet(disabled=["FLOOD-001"]))
    assert res.alerts == []


# ---------------------------------------------------------------- 评分

def test_risk_levels_are_monotonic_and_bounded_below():
    assert [risk_level(s) for s in (0, 0.5, 7.9, 8, 24.9, 25, 59.9, 60, 1e6)] == \
        ["none", "low", "low", "medium", "medium", "high", "high", "critical", "critical"]


def test_more_evidence_never_lowers_the_score():
    attack = "/p?id=1%20UNION%20SELECT%201"
    previous = 0.0
    for n in (1, 2, 5, 20, 100):
        res = run([line(attack, ts=ts(i * 30)) for i in range(n)])
        risk = res.per_ip["1.2.3.4"]["risk"]
        assert risk > previous
        previous = risk
    one = run([line(attack)]).per_ip["1.2.3.4"]["risk"]
    two_kinds = run([line(attack), line("/s?q=%3Cscript%3E", ts=ts(30))]).per_ip["1.2.3.4"]["risk"]
    assert two_kinds > 2 * one * 0.99                                    # 类别多样有加成
    assert run([line("/")]).per_ip["1.2.3.4"] == {"requests": 1, "errors": 0, "alerts": 0, "risk": 0.0,
                                                   "level": "none", "categories": set()}


def test_single_critical_alert_is_at_least_high_and_single_low_is_not():
    assert run([line("/?x=${jndi:ldap://e/a}")]).per_ip["1.2.3.4"]["level"] == "high"
    assert run([line("/wp-login.php")]).per_ip["1.2.3.4"]["level"] == "low"
    assert run([line("/.env", status=404)]).per_ip["1.2.3.4"]["level"] == "low"


def test_demo_levels_are_sane():
    res = analyze(parse_lines(generate()))
    levels = {ip: info["level"] for ip, info in res.per_ip.items() if info["alerts"]}
    assert set(levels) == {f"203.0.113.{n}" for n in (10, 20, 30, 40, 50, 60)}
    assert all(levels[f"203.0.113.{n}"] in ("high", "critical") for n in (10, 20, 30, 40, 50))
    assert res.high_risk_ips() == 5 and res.summary()["high_risk_ips"] == 5


def test_alert_storage_is_capped_but_counts_and_scores_are_not():
    lines = [line("/p?id=1%20UNION%20SELECT%201", ip=f"10.0.{i // 200}.{i % 200}", ts=ts(i)) for i in range(1000)]
    capped = analyze(parse_lines(lines), Config(max_alerts=50))
    full = analyze(parse_lines(lines))
    assert len(capped.alerts) == 50 and capped.alerts_total == full.alerts_total == 1000
    assert capped.summary()["alerts_by_category"] == full.summary()["alerts_by_category"] == {"sqli": 1000}
    assert capped.per_ip == full.per_ip


def test_alerts_are_sorted_and_carry_source_and_line():
    entries = list(parse_lines([line("/.env", ts=ts(50)), line("/.git/config", ts=ts(10))], source="a.log"))
    res = analyze(entries)
    assert [(a.line_no, a.source) for a in res.alerts] == [(2, "a.log"), (1, "a.log")]
    assert res.alerts[0].to_dict()["time"].startswith("2026-12-01T09:00:10")


def test_safe_text_neutralizes_terminal_and_bidi_control_characters():
    assert safe_text("a\x1b[2Jb\x07\r\n\u202ec\x9b") == "a\\x1b[2Jb\\x07\\x0d\\x0a\\u202ec\\x9b"
    assert len(safe_text("x" * 1000)) == 160
    res = run([line("/p?id=(select%20%1b[2J%1b]0;pwned%07%20from%20users)")])
    assert res.alerts and all("\x1b" not in a.evidence and "\x07" not in a.evidence for a in res.alerts)


def test_entropy():
    assert shannon_entropy("") == 0 and shannon_entropy("aaaa") == 0 and shannon_entropy("abcd") == 2
