"""输出：自包含 HTML 报告、JSON、CSV 与封禁列表。"""
from __future__ import annotations

import csv
import html
import io
import ipaddress
import json
from datetime import datetime, timezone

from . import __version__
from .detectors import AnalysisResult
from .i18n import get_lang, label, t
from .rules import SEVERITIES

_COLORS = {"critical": "#c0392b", "high": "#e67e22", "medium": "#d4ac0d", "low": "#2980b9", "none": "#7f8c8d"}
_STEPS = (1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10080, 43200)
MAX_BARS = 120
HTML_ALERT_LIMIT = 500

_CSS = """
body{font-family:-apple-system,"Segoe UI","PingFang SC","Hiragino Sans","Noto Sans CJK SC",sans-serif;margin:0;background:#0f1419;color:#e6e6e6}
main{max-width:1100px;margin:0 auto;padding:24px}
h1{font-size:22px}h2{font-size:16px;margin-top:32px;color:#9fb3c8}
p.meta{color:#9fb3c8;font-size:13px;margin:4px 0}
.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-top:16px}
.card{background:#1a2129;border-radius:8px;padding:16px}
.card b{display:block;font-size:26px;margin-top:4px}
table{width:100%;border-collapse:collapse;font-size:13px;background:#1a2129;border-radius:8px;overflow:hidden}
th,td{padding:8px 10px;text-align:left;border-bottom:1px solid #26303b;vertical-align:top}
th{background:#222c37;color:#9fb3c8}
td.empty{color:#7f8c8d;text-align:center}
code{font-family:ui-monospace,Menlo,monospace;color:#f5b041;word-break:break-all}
.tag{display:inline-block;padding:1px 8px;border-radius:10px;color:#fff;font-size:12px;white-space:nowrap}
.bars{display:flex;align-items:flex-end;gap:2px;height:120px;background:#1a2129;padding:12px;border-radius:8px}
.bar{flex:1;background:#34495e;position:relative;min-width:2px}
.bar i{position:absolute;bottom:0;left:0;right:0;background:#c0392b}
@media(max-width:700px){.cards{grid-template-columns:repeat(2,1fr)}}
@media print{body{background:#fff;color:#000}.card,table,.bars{background:#f4f4f4}th{background:#ddd;color:#000}code{color:#804000}}
"""


def filter_alerts(res: AnalysisResult, min_severity: str = "low") -> list:
    """按最低级别筛选要展示/导出的告警明细（不影响风险评分）。"""
    if min_severity == "low":
        return res.alerts
    keep = set(SEVERITIES[SEVERITIES.index(min_severity):])
    return [a for a in res.alerts if a.severity in keep]


def _tag(level: str) -> str:
    return (f'<span class="tag" style="background:{_COLORS.get(level, "#555")}">'
            f'{html.escape(label("sev", level))}</span>')


def timeline_bars(res: AnalysisResult) -> tuple[int, list[tuple[datetime, int, int]]]:
    """把按分钟的时间线合并成不超过 MAX_BARS 根柱子，返回 (每根柱子的分钟数, [(起始时间, 请求, 告警)])。"""
    if not res.timeline:
        return 1, []
    first, last = min(res.timeline), max(res.timeline)
    span = last - first + 1
    step = next((s for s in _STEPS if span <= s * MAX_BARS), None) or -(-span // MAX_BARS)
    origin = first - first % step
    buckets = [[0, 0] for _ in range((last - origin) // step + 1)]
    for minute, (requests, alerts) in res.timeline.items():
        slot = buckets[(minute - origin) // step]
        slot[0] += requests
        slot[1] += alerts
    tz = res.tz or timezone.utc
    return step, [(datetime.fromtimestamp((origin + i * step) * 60, tz), r, a)
                  for i, (r, a) in enumerate(buckets)]


def format_step(minutes: int) -> str:
    if minutes % 1440 == 0:
        return t("unit.days", n=minutes // 1440)
    if minutes % 60 == 0:
        return t("unit.hours", n=minutes // 60)
    return t("unit.minutes", n=minutes)


def input_line(res: AnalysisResult) -> str:
    p = res.parse
    return t("report.input", lines=p.get("lines", res.total), unparsed=p.get("unparsed", 0),
             oversized=p.get("oversized", 0), allow=res.skipped_allow, range=res.skipped_time)


def render_html(res: AnalysisResult, min_severity: str = "low") -> str:
    s = res.summary()
    esc = html.escape
    shown = filter_alerts(res, min_severity)
    cards = "".join(
        f'<div class="card">{esc(name)}<b>{value}</b></div>'
        for name, value in [(t("report.requests"), s["total_requests"]), (t("report.ips"), s["unique_ips"]),
                            (t("report.alerts"), s["alerts_total"]), (t("report.high_ips"), s["high_risk_ips"])])
    step, series = timeline_bars(res)
    peak = max((r for _, r, _ in series), default=1) or 1
    bars = "".join(
        f'<div class="bar" title="{esc(when.strftime("%Y-%m-%d %H:%M"))}: '
        f'{esc(t("report.timeline_tip", requests=r, alerts=a))}" '
        f'style="height:{max(2, r * 100 // peak) if r else 0}%">'
        f'<i style="height:{min(100, a * 100 // max(1, r))}%"></i></div>'
        for when, r, a in series)

    def empty(cols: int) -> str:
        return f'<tr><td class="empty" colspan="{cols}">{esc(t("report.none"))}</td></tr>'

    offenders = "".join(
        f'<tr><td><code>{esc(o["ip"])}</code></td><td>{_tag(o["level"])}</td><td>{o["risk"]}</td>'
        f'<td>{o["requests"]}</td><td>{o["alerts"]}</td>'
        f'<td>{esc(", ".join(label("cat", c) for c in o["categories"]))}</td></tr>'
        for o in s["top_offenders"]) or empty(6)
    cats = "".join(f'<tr><td>{esc(label("cat", c))}</td><td>{n}</td></tr>'
                   for c, n in s["alerts_by_category"].items()) or empty(2)
    sevs = "".join(f"<tr><td>{_tag(level)}</td><td>{n}</td></tr>"
                   for level, n in s["alerts_by_severity"].items()) or empty(2)
    statuses = "".join(f"<tr><td>{code}</td><td>{n}</td></tr>" for code, n in s["status_counts"].items()) or empty(2)
    alerts = "".join(
        f'<tr><td>{esc(res.local(a.time).strftime("%Y-%m-%d %H:%M:%S"))}</td><td>{_tag(a.severity)}</td>'
        f'<td>{esc(a.rule_id)}</td><td>{esc(a.name)}</td><td><code>{esc(a.ip)}</code></td>'
        f'<td><code>{esc(a.evidence)}</code></td>'
        f'<td>{esc(f"{a.source}:{a.line_no}" if a.source and a.line_no else str(a.line_no or ""))}</td></tr>'
        for a in shown[:HTML_ALERT_LIMIT]) or empty(7)

    def head(*keys):
        return "<tr>" + "".join(f"<th>{esc(t(k))}</th>" for k in keys) + "</tr>"

    start, end = s["time_range"]
    period = f"{esc(start)} — {esc(end)}" if start else esc(t("report.none"))
    notes = []
    if len(shown) > HTML_ALERT_LIMIT:
        notes.append(t("report.details_cut", shown=HTML_ALERT_LIMIT, total=len(shown)))
    if min_severity != "low":
        notes.append(t("report.min_severity", level=label("sev", min_severity)))
    if s["alerts_total"] > s["alerts_stored"]:
        notes.append(t("report.alerts_capped", stored=s["alerts_stored"], total=s["alerts_total"]))
    notes_html = "".join(f'<p class="meta">{esc(n)}</p>' for n in notes)
    generated = datetime.now(timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M:%S %z")
    return f"""<!doctype html><html lang="{get_lang()}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{esc(t("report.title"))}</title><style>{_CSS}</style></head><body><main>
<h1>{esc(t("report.title"))}</h1>
<p class="meta">{esc(t("report.range"))}: {period}</p>
<p class="meta">{esc(input_line(res))}</p>
<p class="meta">{esc(t("report.generated", time=generated, version=__version__))}</p>
<div class="cards">{cards}</div>
<h2>{esc(t("report.timeline", step=format_step(step)))}</h2><div class="bars">{bars}</div>
<h2>{esc(t("report.offenders"))}</h2><table>{head("col.ip", "col.level", "col.risk", "col.requests", "col.alerts", "col.categories")}{offenders}</table>
<h2>{esc(t("report.categories"))}</h2><table>{head("col.category", "col.count")}{cats}</table>
<h2>{esc(t("report.severities"))}</h2><table>{head("col.severity", "col.count")}{sevs}</table>
<h2>{esc(t("report.statuses"))}</h2><table>{head("col.status", "col.count")}{statuses}</table>
<h2>{esc(t("report.details"))}</h2>{notes_html}<table>{head("col.time", "col.severity", "col.rule", "col.name", "col.source", "col.evidence", "col.line")}{alerts}</table>
</main></body></html>"""


def render_json(res: AnalysisResult, min_severity: str = "low") -> str:
    shown = filter_alerts(res, min_severity)
    return json.dumps({
        "tool": "logsentinel", "version": __version__, "language": get_lang(),
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "min_severity": min_severity,
        "summary": res.summary(),
        "alerts": [a.to_dict() for a in shown],
    }, ensure_ascii=False, indent=2)


def csv_cell(value) -> str:
    """防 CSV/公式注入：以 = + - @ 或制表符/回车开头的单元格前面加单引号，表格软件就不会当公式执行。"""
    text = str(value)
    if text and (text[0] in "=+-@\t\r" or text.lstrip(" \t\r\n")[:1] in ("=", "+", "-", "@")):
        return "'" + text
    return text


CSV_COLUMNS = ("time", "severity", "rule_id", "name", "category", "kind", "ip", "evidence", "count", "source", "line_no")


def render_csv(res: AnalysisResult, min_severity: str = "low") -> str:
    """告警明细 CSV。列名是固定的英文字段名（与 JSON 一致），便于脚本处理。"""
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\r\n")
    writer.writerow(CSV_COLUMNS)
    for a in filter_alerts(res, min_severity):
        row = a.to_dict()
        writer.writerow([csv_cell(row[c]) if isinstance(row[c], str) else row[c] for c in CSV_COLUMNS])
    return buf.getvalue()


def _blockable(ip: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return False            # 主机名不能直接写进封禁列表
    return not (addr.is_loopback or addr.is_unspecified)


def render_blocklist(res: AnalysisResult, min_level: str = "high", fmt: str = "nginx") -> str:
    """输出可审阅后导入的封禁列表：nginx 的 deny 指令，或每行一个 IP 的纯文本。"""
    order = ["low", "medium", "high", "critical"]
    keep = set(order[order.index(min_level):])
    ranked = [(ip, info) for ip, info in sorted(res.per_ip.items(), key=lambda kv: (-kv[1]["risk"], kv[0]))
              if info["level"] in keep and _blockable(ip)]
    if fmt == "plain":
        lines = [ip for ip, _ in ranked]
    else:
        lines = [f"deny {ip};  # risk={info['risk']} {','.join(sorted(info['categories']))}"
                 for ip, info in ranked]
    return "\n".join(lines) + ("\n" if lines else "")
