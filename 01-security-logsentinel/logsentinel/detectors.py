"""检测引擎：特征规则 + 需要跨请求关联的行为检测，并给每个来源 IP 打风险分。"""
from __future__ import annotations

import ipaddress
import math
import re
import statistics
from collections import Counter, deque
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

from .i18n import t
from .parser import LogEntry
from .rules import MAX_MATCH_LEN, SEVERITY_SCORE, RuleSet, default_ruleset

# 登录类路径：按“词”匹配，避免 /authors、/tokenizer 这类路径被当成登录接口
_LOGIN = re.compile(r"(?:log[-_]?in|sign[-_]?in|wp-login|(?<![a-z])auth(?:enticate|orize)?(?![a-z])"
                    r"|(?<![a-z])sessions?(?![a-z])|(?<![a-z])token(?![a-z]))")
_LOGIN_FAIL = (401, 403, 429)
_LOGIN_OK = (200, 201, 204, 302, 303)
# 身份协议里本来就是长串 base64 的参数，不参与熵检测
_TOKEN_PARAMS = frozenset((
    "samlrequest", "samlresponse", "relaystate", "id_token", "access_token", "refresh_token", "token",
    "code", "state", "jwt", "assertion", "client_assertion", "signature", "sig", "x-amz-signature",
    "x-amz-security-token", "x-amz-credential", "id_token_hint", "code_challenge", "nonce", "ticket",
    "wresult", "wctx", "request", "__viewstate", "__eventvalidation"))
_UNSAFE = re.compile(r"[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]")
LONG_TARGET = 8192
_NO_ALERTS: list = []


def safe_text(value: str, limit: int = 160) -> str:
    """证据会显示在终端、HTML、CSV 里：截断并把控制字符/双向控制符换成可见转义。"""
    value = value[:limit]
    return _UNSAFE.sub(lambda m: f"\\x{ord(m.group(0)):02x}" if ord(m.group(0)) < 256
                       else f"\\u{ord(m.group(0)):04x}", value)


def format_window(window: timedelta) -> str:
    seconds = window.total_seconds()
    if seconds >= 60 and seconds % 60 == 0:
        return t("unit.minutes", n=int(seconds // 60))
    return t("unit.seconds", n=f"{seconds:g}")


@dataclass(slots=True)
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
    source: str = ""

    def to_dict(self) -> dict:
        return {"kind": self.kind, "rule_id": self.rule_id, "name": self.name, "category": self.category,
                "severity": self.severity, "ip": self.ip, "time": self.time.isoformat(),
                "evidence": self.evidence, "line_no": self.line_no, "count": self.count, "source": self.source}


@dataclass
class Config:
    brute_window: timedelta = timedelta(minutes=5)
    brute_threshold: int = 8          # 窗口内登录失败次数
    scan_window: timedelta = timedelta(minutes=2)
    scan_threshold: int = 15          # 窗口内不同 404 路径数
    flood_window: timedelta = timedelta(seconds=10)
    flood_threshold: int = 100        # 窗口内请求数
    zscore_threshold: float = 3.0     # 请求量离群阈值（稳健 z 分数）
    allow: tuple = ()                 # 白名单网段（ipaddress.ip_network），命中的请求不参与检测
    since: datetime | None = None     # 只分析该时间之后（含）的请求
    until: datetime | None = None     # 只分析该时间之前（含）的请求
    max_alerts: int = 100_000         # 最多保留的告警明细条数；超出部分只计数，防止内存失控


def shannon_entropy(text: str) -> float:
    if not text:
        return 0.0
    counts = Counter(text)
    n = len(text)
    return -sum(c / n * math.log2(c / n) for c in counts.values())


def parse_networks(values) -> tuple:
    """把 '1.2.3.4' / '10.0.0.0/8' / '2001:db8::/32' 转成网段对象；非法值抛 ValueError。"""
    return tuple(ipaddress.ip_network(v.strip(), strict=False) for v in values)


class _SlidingWindow:
    """按 IP 维护时间滑动窗口，触发后进入冷却，避免同一波攻击重复告警。

    时间一律用 epoch 秒，不同时区、乱序的日志都能比较。轻微乱序（晚写入的旧请求）按窗口内
    最新时间处理；时间大幅回退（例如先读了较新的文件）则清空该 IP 的窗口重新计数。
    """

    def __init__(self, window: timedelta, threshold: int, distinct: bool = False):
        self.window, self.threshold, self.distinct = window.total_seconds(), threshold, distinct
        self.events: dict[str, deque] = {}
        self.keys: dict[str, Counter] = {}
        self.cooldown: dict[str, float] = {}

    def add(self, ip: str, ts: float, key: str = "") -> int | None:
        q = self.events.get(ip)
        if q is None:
            q = self.events[ip] = deque()
        elif q and ts < q[-1][0]:
            if q[-1][0] - ts > self.window:
                q.clear()
                self.cooldown.pop(ip, None)
                self.keys.pop(ip, None)
            else:
                ts = q[-1][0]
        q.append((ts, key))
        horizon = ts - self.window
        if self.distinct:
            keys = self.keys.get(ip)
            if keys is None:
                keys = self.keys[ip] = Counter()
            keys[key] += 1
            while q[0][0] < horizon:
                old = q.popleft()[1]
                if keys[old] <= 1:
                    del keys[old]
                else:
                    keys[old] -= 1
            size = len(keys)
        else:
            while q[0][0] < horizon:
                q.popleft()
            size = len(q)
        if size >= self.threshold and self.cooldown.get(ip, ts) <= ts:
            self.cooldown[ip] = ts + self.window
            return size
        return None

    def prune(self, now: float) -> None:
        """丢弃早已离开窗口的 IP 状态，长时间运行（watch）或海量来源时不至于无限增长。"""
        horizon = now - self.window
        for ip in [ip for ip, q in self.events.items() if not q or q[-1][0] < horizon]:
            del self.events[ip]
            self.keys.pop(ip, None)
            self.cooldown.pop(ip, None)


@dataclass
class AnalysisResult:
    total: int = 0                    # 实际参与分析的请求数
    alerts: list[Alert] = field(default_factory=list)
    alerts_total: int = 0             # 告警总数（可能多于 alerts 中保留的明细）
    by_category: Counter = field(default_factory=Counter)
    by_severity: Counter = field(default_factory=Counter)
    per_ip: dict[str, dict] = field(default_factory=dict)
    status_counts: Counter = field(default_factory=Counter)
    timeline: dict[int, list] = field(default_factory=dict)   # epoch 分钟 -> [请求数, 告警数]
    start: datetime | None = None
    end: datetime | None = None
    tz: timezone | None = None        # 展示用时区：取第一条日志的时区
    skipped_allow: int = 0            # 白名单跳过的请求数
    skipped_time: int = 0             # 时间范围之外的请求数
    parse: dict = field(default_factory=dict)   # 读取/解析统计，由调用方填入

    def local(self, when: datetime) -> datetime:
        return when.astimezone(self.tz) if self.tz is not None else when

    def high_risk_ips(self) -> int:
        return sum(1 for info in self.per_ip.values() if info["level"] in ("high", "critical"))

    def summary(self) -> dict:
        ranked = sorted(self.per_ip.items(), key=lambda kv: (-kv[1]["risk"], kv[0]))
        return {
            "total_requests": self.total,
            "unique_ips": len(self.per_ip),
            "time_range": [self.local(self.start).isoformat() if self.start else None,
                           self.local(self.end).isoformat() if self.end else None],
            "alerts_total": self.alerts_total,
            "alerts_stored": len(self.alerts),
            "alerts_by_category": dict(self.by_category.most_common()),
            "alerts_by_severity": {s: self.by_severity[s] for s in ("critical", "high", "medium", "low")
                                   if self.by_severity[s]},
            "status_counts": dict(sorted(self.status_counts.items())),
            "high_risk_ips": self.high_risk_ips(),
            "skipped_allowlisted": self.skipped_allow,
            "skipped_out_of_range": self.skipped_time,
            "input": dict(self.parse),
            "top_offenders": [
                {"ip": ip, "requests": info["requests"], "errors": info["errors"], "alerts": info["alerts"],
                 "risk": info["risk"], "level": info["level"], "categories": sorted(info["categories"])}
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


class Engine:
    """流式检测引擎：逐条 feed()，每次返回这一条请求新触发的告警；finish() 给出汇总结果。"""

    def __init__(self, config: Config | None = None, ruleset: RuleSet | None = None, store_alerts: bool = True):
        self.cfg = cfg = config or Config()
        self.ruleset = ruleset or default_ruleset()
        self.res = AnalysisResult()
        self.store_alerts = store_alerts
        self._behavior = self.ruleset.behavior
        self._brute = _SlidingWindow(cfg.brute_window, cfg.brute_threshold)
        self._scan = _SlidingWindow(cfg.scan_window, cfg.scan_threshold, distinct=True)
        self._flood = _SlidingWindow(cfg.flood_window, cfg.flood_threshold)
        self._fails: dict[str, list] = {}            # ip -> [连续失败次数, 最近一次失败时间]
        self._per_rule: dict[str, dict] = {}         # ip -> {规则: 命中次数}，用于收益递减
        self._raw_risk: dict[str, float] = {}
        self._critical: set[str] = set()
        self._allow_cache: dict[str, bool] = {}
        self._brute_w = cfg.brute_window.total_seconds()
        self._now = 0.0
        self._since_prune = 0
        self._bucket_key = None
        self._bucket: list | None = None

    # -- 内部工具 -----------------------------------------------------------

    def _allowed(self, ip: str) -> bool:
        cached = self._allow_cache.get(ip)
        if cached is None:
            try:
                addr = ipaddress.ip_address(ip)
                cached = any(addr.version == net.version and addr in net for net in self.cfg.allow)
            except ValueError:
                cached = False
            if len(self._allow_cache) >= 200_000:
                self._allow_cache.clear()
            self._allow_cache[ip] = cached
        return cached

    def _ip_info(self, ip: str) -> dict:
        info = self.res.per_ip.get(ip)
        if info is None:
            info = self.res.per_ip[ip] = {"requests": 0, "errors": 0, "alerts": 0, "risk": 0.0,
                                          "level": "none", "categories": set()}
        return info

    def _raise(self, out: list, kind: str, rule_id: str, name: str, category: str, severity: str,
               ip: str, time: datetime, evidence: str, line_no: int = 0, count: int = 1,
               source: str = "") -> None:
        res = self.res
        alert = Alert(kind, rule_id, name, category, severity, ip, time, safe_text(evidence),
                      line_no, count, source)
        out.append(alert)
        res.alerts_total += 1
        res.by_category[category] += 1
        res.by_severity[severity] += 1
        if self.store_alerts and len(res.alerts) < self.cfg.max_alerts:
            res.alerts.append(alert)
        info = self._ip_info(ip)
        info["alerts"] += 1
        info["categories"].add(category)
        # 风险评分：告警严重度求和，同一规则重复命中收益递减（÷√n）
        hits = self._per_rule.get(ip)
        if hits is None:
            hits = self._per_rule[ip] = {}
        n = hits[rule_id] = hits.get(rule_id, 0) + 1
        self._raw_risk[ip] = self._raw_risk.get(ip, 0.0) + SEVERITY_SCORE[severity] / math.sqrt(n)
        if severity == "critical":
            self._critical.add(ip)
        minute = int(time.timestamp()) // 60
        self.res.timeline.setdefault(minute, [0, 0])[1] += 1

    def _behave(self, out: list, rule_id: str, e: LogEntry, evidence: str, count: int = 1) -> None:
        category, severity = self._behavior[rule_id]
        self._raise(out, "behavior", rule_id, t(rule_id), category, severity, e.ip, e.time,
                    evidence, e.line_no, count, e.source)

    # -- 主流程 -------------------------------------------------------------

    def feed(self, e: LogEntry) -> list[Alert]:
        cfg, res = self.cfg, self.res
        if cfg.allow and self._allowed(e.ip):
            res.skipped_allow += 1
            return _NO_ALERTS
        when = e.time
        if when.tzinfo is None:                      # 直接调用 API 传入的无时区时间按 UTC
            when = e.time = when.replace(tzinfo=timezone.utc)
        if (cfg.since is not None and when < cfg.since) or (cfg.until is not None and when > cfg.until):
            res.skipped_time += 1
            return _NO_ALERTS
        ts = when.timestamp()
        if ts > self._now:
            self._now = ts
        res.total += 1
        if res.start is None:
            res.start = res.end = when
            res.tz = when.tzinfo
        elif when < res.start:
            res.start = when
        elif when > res.end:
            res.end = when
        res.status_counts[e.status] += 1
        minute = int(ts) // 60
        if minute != self._bucket_key:
            self._bucket_key = minute
            self._bucket = res.timeline.setdefault(minute, [0, 0])
        self._bucket[0] += 1
        info = self._ip_info(e.ip)
        info["requests"] += 1
        status = e.status
        if status >= 400:
            info["errors"] += 1
        out: list[Alert] = []
        behavior = self._behavior

        # 1) 特征规则
        for rule, evidence in self.ruleset.match(e):
            self._raise(out, "signature", rule.id, rule.name, rule.category, rule.severity,
                        e.ip, when, evidence, e.line_no, 1, e.source)

        # 2) 登录爆破：窗口内大量登录失败；紧接着出现成功登录则升级为“疑似攻陷”
        if e.method == "POST" and (status in _LOGIN_FAIL or status in _LOGIN_OK):
            path = e.path
            if _LOGIN.search(path.lower()):
                state = self._fails.get(e.ip)
                if state is not None and abs(ts - state[1]) > self._brute_w:
                    state = None                     # 上一轮失败已经过期，不再累计
                    del self._fails[e.ip]
                if status in _LOGIN_FAIL:
                    if state is None:
                        state = self._fails[e.ip] = [0, ts]
                    state[0] += 1
                    state[1] = ts
                    n = self._brute.add(e.ip, ts)
                    if n and "BRUTE-001" in behavior:
                        self._behave(out, "BRUTE-001", e,
                                     t("BRUTE-001.ev", n=n, window=format_window(cfg.brute_window)), n)
                elif state is not None and state[0] >= cfg.brute_threshold:
                    if "BRUTE-002" in behavior:
                        self._behave(out, "BRUTE-002", e, t("BRUTE-002.ev", n=state[0], path=path[:80]))
                    del self._fails[e.ip]

        # 3) 目录枚举：短时间内大量不同的 404 路径
        if status == 404:
            n = self._scan.add(e.ip, ts, e.path[:512])
            if n and "ENUM-001" in behavior:
                self._behave(out, "ENUM-001", e, t("ENUM-001.ev", n=n, window=format_window(cfg.scan_window)), n)

        # 4) 请求洪泛
        n = self._flood.add(e.ip, ts)
        if n and "FLOOD-001" in behavior:
            self._behave(out, "FLOOD-001", e, t("FLOOD-001.ev", n=n, window=format_window(cfg.flood_window)), n)

        # 5) 高熵超长参数：常见于编码载荷、数据外带
        target = e.target
        if len(target) > 200:
            if "ENTROPY-001" in behavior:
                query = _entropy_text(target.partition("?")[2])
                if len(query) > 200:
                    entropy = shannon_entropy(query[:MAX_MATCH_LEN])
                    if entropy > 5.2:
                        self._behave(out, "ENTROPY-001", e,
                                     t("ENTROPY-001.ev", length=len(query), entropy=f"{entropy:.2f}"))
            # 6) 超长请求目标：缓冲区溢出探测，或用填充把载荷挤出检测范围
            if len(target) > LONG_TARGET and "LONG-001" in behavior:
                self._behave(out, "LONG-001", e, t("LONG-001.ev", length=len(target)))

        self._since_prune += 1
        if self._since_prune >= 20_000:
            self.prune()
        return out or _NO_ALERTS

    def prune(self) -> None:
        self._since_prune = 0
        for window in (self._brute, self._scan, self._flood):
            window.prune(self._now)
        horizon = self._now - self._brute_w
        for ip in [ip for ip, state in self._fails.items() if state[1] < horizon]:
            del self._fails[ip]

    def compact(self, max_ips: int = 200_000) -> None:
        """watch 长时间运行时使用：来源过多就丢弃从未触发告警的 IP 的统计。"""
        if len(self.res.per_ip) > max_ips:
            self.res.per_ip = {ip: info for ip, info in self.res.per_ip.items() if info["alerts"]}

    def finish(self) -> AnalysisResult:
        res = self.res
        if "ANOM-001" in self._behavior:
            self._volume_outliers()
        for ip, info in res.per_ip.items():
            raw = self._raw_risk.get(ip, 0.0)
            # 类别越多样说明攻击越有针对性
            info["risk"] = round(raw * (1 + 0.15 * max(0, len(info["categories"]) - 1)), 1)
            info["level"] = risk_level(info["risk"])
        # 出现过 critical 告警的来源至少定为 high，不因告警条数少而被低估
        for ip in self._critical:
            if res.per_ip[ip]["level"] in ("low", "medium"):
                res.per_ip[ip]["level"] = "high"
        res.alerts.sort(key=lambda a: (a.time, a.source, a.line_no))
        return res

    def _volume_outliers(self) -> None:
        """用中位数/MAD 的稳健 z 分数找出请求量离群的 IP（对攻击者自身不敏感）。"""
        res = self.res
        volumes = [info["requests"] for info in res.per_ip.values()]
        if len(volumes) < 5:
            return
        med = statistics.median(volumes)
        mad = statistics.median(abs(v - med) for v in volumes) or 1.0
        category, severity = self._behavior["ANOM-001"]
        out: list = []
        for ip, info in list(res.per_ip.items()):
            z = 0.6745 * (info["requests"] - med) / mad
            if z >= self.cfg.zscore_threshold and info["requests"] >= 50:
                self._raise(out, "behavior", "ANOM-001", t("ANOM-001"), category, severity, ip, res.end,
                            t("ANOM-001.ev", n=info["requests"], z=f"{z:.1f}", median=f"{med:g}"))


def _entropy_text(query: str) -> str:
    """去掉身份协议的令牌类参数（SAML、OAuth、JWT、签名）后剩下的查询串。"""
    if len(query) <= 200:
        return query
    kept = []
    for pair in query.split("&"):
        name, _, value = pair.partition("=")
        if name.lower() in _TOKEN_PARAMS or value.startswith("eyJ"):
            continue
        kept.append(pair)
    return "&".join(kept)


def analyze(entries, config: Config | None = None, ruleset: RuleSet | None = None) -> AnalysisResult:
    engine = Engine(config, ruleset)
    feed = engine.feed
    for entry in entries:
        feed(entry)
    return engine.finish()
