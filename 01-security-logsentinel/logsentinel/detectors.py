"""行为检测：单条请求无法判定、需要跨请求关联的攻击模式。"""
from __future__ import annotations

import math
import statistics
from collections import Counter, defaultdict, deque
from dataclasses import dataclass, field
from datetime import datetime, timedelta

from .i18n import t
from .parser import LogEntry
from .rules import SEVERITY_SCORE, match_rules

LOGIN_HINTS = ("login", "signin", "auth", "session", "wp-login", "token")


@dataclass
class Alert:
    kind: str            # signature | behavior
    rule_id: str
    name: str
    category: str
    severity: str
    ip: str
    time: datetime
    evidence: str
    line_no: int = 0
    count: int = 1

    def to_dict(self) -> dict:
        d = self.__dict__.copy()
        d["time"] = self.time.isoformat()
        return d


@dataclass
class Config:
    brute_window: timedelta = timedelta(minutes=5)
    brute_threshold: int = 8          # 窗口内登录失败次数
    scan_window: timedelta = timedelta(minutes=2)
    scan_threshold: int = 15          # 窗口内不同 404 路径数
    flood_window: timedelta = timedelta(seconds=10)
    flood_threshold: int = 100        # 窗口内请求数
    zscore_threshold: float = 3.0     # 请求量离群阈值（稳健 z 分数）


def shannon_entropy(text: str) -> float:
    if not text:
        return 0.0
    counts = Counter(text)
    n = len(text)
    return -sum(c / n * math.log2(c / n) for c in counts.values())


class _SlidingWindow:
    """按 IP 维护时间滑动窗口，触发后进入冷却，避免同一波攻击重复告警。"""

    def __init__(self, window: timedelta, threshold: int, distinct: bool = False):
        self.window, self.threshold, self.distinct = window, threshold, distinct
        self.events: dict[str, deque] = defaultdict(deque)
        self.cooldown: dict[str, datetime] = {}

    def add(self, ip: str, time: datetime, key: str = "") -> int | None:
        q = self.events[ip]
        q.append((time, key))
        while q and time - q[0][0] > self.window:
            q.popleft()
        size = len({k for _, k in q}) if self.distinct else len(q)
        if size >= self.threshold and self.cooldown.get(ip, time) <= time:
            self.cooldown[ip] = time + self.window
            return size
        return None


@dataclass
class AnalysisResult:
    total: int = 0
    alerts: list[Alert] = field(default_factory=list)
    per_ip: dict[str, dict] = field(default_factory=dict)
    status_counts: Counter = field(default_factory=Counter)
    timeline: dict[str, dict] = field(default_factory=dict)
    start: datetime | None = None
    end: datetime | None = None

    def summary(self) -> dict:
        by_cat = Counter(a.category for a in self.alerts)
        by_sev = Counter(a.severity for a in self.alerts)
        ranked = sorted(self.per_ip.items(), key=lambda kv: -kv[1]["risk"])
        return {
            "total_requests": self.total,
            "unique_ips": len(self.per_ip),
            "time_range": [self.start.isoformat() if self.start else None,
                           self.end.isoformat() if self.end else None],
            "alerts_total": len(self.alerts),
            "alerts_by_category": dict(by_cat.most_common()),
            "alerts_by_severity": dict(by_sev),
            "status_counts": dict(sorted(self.status_counts.items())),
            "top_offenders": [
                {"ip": ip, **{k: v for k, v in info.items() if k != "categories"},
                 "categories": sorted(info["categories"])}
                for ip, info in ranked[:20] if info["risk"] > 0
            ],
        }


def risk_level(score: float) -> str:
    if score >= 60:
        return "critical"
    if score >= 25:
        return "high"
    if score >= 8:
        return "medium"
    return "low" if score > 0 else "none"


def analyze(entries, config: Config | None = None) -> AnalysisResult:
    cfg = config or Config()
    res = AnalysisResult()
    brute = _SlidingWindow(cfg.brute_window, cfg.brute_threshold)
    scan = _SlidingWindow(cfg.scan_window, cfg.scan_threshold, distinct=True)
    flood = _SlidingWindow(cfg.flood_window, cfg.flood_threshold)
    failed_logins: dict[str, int] = Counter()

    def ip_info(ip):
        return res.per_ip.setdefault(ip, {
            "requests": 0, "errors": 0, "alerts": 0, "risk": 0.0,
            "level": "none", "categories": set()})

    def raise_alert(alert: Alert):
        res.alerts.append(alert)
        info = ip_info(alert.ip)
        info["alerts"] += 1
        info["categories"].add(alert.category)
        bucket = res.timeline.setdefault(_bucket(alert.time), {"requests": 0, "alerts": 0})
        bucket["alerts"] += 1

    for e in entries:
        res.total += 1
        res.start = e.time if res.start is None else min(res.start, e.time)
        res.end = e.time if res.end is None else max(res.end, e.time)
        res.status_counts[e.status] += 1
        res.timeline.setdefault(_bucket(e.time), {"requests": 0, "alerts": 0})["requests"] += 1
        info = ip_info(e.ip)
        info["requests"] += 1
        if e.status >= 400:
            info["errors"] += 1

        # 1) 特征规则
        for rule, evidence in match_rules(e):
            raise_alert(Alert("signature", rule.id, rule.name, rule.category,
                              rule.severity, e.ip, e.time, evidence[:120], e.line_no))

        # 2) 登录爆破：窗口内大量登录失败；若随后出现成功登录则升级为“疑似攻陷”
        is_login = e.method == "POST" and any(h in e.path.lower() for h in LOGIN_HINTS)
        if is_login and e.status in (401, 403, 429):
            failed_logins[e.ip] += 1
            n = brute.add(e.ip, e.time)
            if n:
                raise_alert(Alert("behavior", "BRUTE-001", t("BRUTE-001"), "bruteforce", "high",
                                  e.ip, e.time, t("BRUTE-001.ev", n=n, window=cfg.brute_window), e.line_no, n))
        elif is_login and e.status in (200, 302) and failed_logins[e.ip] >= cfg.brute_threshold:
            raise_alert(Alert("behavior", "BRUTE-002", t("BRUTE-002"),
                              "bruteforce", "critical", e.ip, e.time,
                              t("BRUTE-002.ev", n=failed_logins[e.ip], path=e.path), e.line_no))
            failed_logins[e.ip] = 0

        # 3) 目录枚举：短时间内大量不同的 404 路径
        if e.status == 404:
            n = scan.add(e.ip, e.time, e.path)
            if n:
                raise_alert(Alert("behavior", "ENUM-001", t("ENUM-001"), "scanner", "medium",
                                  e.ip, e.time, t("ENUM-001.ev", n=n, window=cfg.scan_window), e.line_no, n))

        # 4) 请求洪泛
        n = flood.add(e.ip, e.time)
        if n:
            raise_alert(Alert("behavior", "FLOOD-001", t("FLOOD-001"), "flood", "medium",
                              e.ip, e.time, t("FLOOD-001.ev", n=n, window=cfg.flood_window), e.line_no, n))

        # 5) 高熵超长参数：常见于编码载荷、数据外带
        query = e.target.partition("?")[2]
        if len(query) > 200 and shannon_entropy(query) > 5.2:
            raise_alert(Alert("behavior", "ENTROPY-001", t("ENTROPY-001"), "anomaly", "low",
                              e.ip, e.time, t("ENTROPY-001.ev", length=len(query), entropy=f"{shannon_entropy(query):.2f}"), e.line_no))

    _volume_outliers(res, cfg, raise_alert)
    _score(res)
    res.alerts.sort(key=lambda a: (a.time, a.line_no))
    return res


def _bucket(t: datetime) -> str:
    return t.strftime("%Y-%m-%d %H:%M")


def _volume_outliers(res: AnalysisResult, cfg: Config, raise_alert) -> None:
    """用中位数/MAD 的稳健 z 分数找出请求量离群的 IP（对攻击者自身不敏感）。"""
    volumes = [info["requests"] for info in res.per_ip.values()]
    if len(volumes) < 5:
        return
    med = statistics.median(volumes)
    mad = statistics.median(abs(v - med) for v in volumes) or 1.0
    for ip, info in res.per_ip.items():
        z = 0.6745 * (info["requests"] - med) / mad
        if z >= cfg.zscore_threshold and info["requests"] >= 50:
            raise_alert(Alert("behavior", "ANOM-001", t("ANOM-001"), "anomaly", "low",
                              ip, res.end, t("ANOM-001.ev", n=info["requests"], z=f"{z:.1f}", median=f"{med:g}")))


def _score(res: AnalysisResult) -> None:
    """风险评分：告警严重度求和，同类告警收益递减；类别越多样说明攻击越有针对性。"""
    per_rule: dict[tuple[str, str], int] = Counter()
    for a in res.alerts:
        per_rule[(a.ip, a.rule_id)] += 1
        n = per_rule[(a.ip, a.rule_id)]
        res.per_ip[a.ip]["risk"] += SEVERITY_SCORE[a.severity] / math.sqrt(n)
    for info in res.per_ip.values():
        info["risk"] = round(info["risk"] * (1 + 0.15 * max(0, len(info["categories"]) - 1)), 1)
        info["level"] = risk_level(info["risk"])
    # 出现过 critical 告警的来源至少定为 high，不因告警条数少而被低估
    for ip in {a.ip for a in res.alerts if a.severity == "critical"}:
        if res.per_ip[ip]["level"] in ("low", "medium"):
            res.per_ip[ip]["level"] = "high"
