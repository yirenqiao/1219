"""生成自包含的 HTML 报告与防火墙封禁建议。"""
from __future__ import annotations

import html
import json

from .detectors import AnalysisResult
from .i18n import get_lang, t

_COLORS = {"critical": "#c0392b", "high": "#e67e22", "medium": "#d4ac0d", "low": "#2980b9", "none": "#7f8c8d"}

_CSS = """
body{font-family:-apple-system,"Segoe UI","PingFang SC",sans-serif;margin:0;background:#0f1419;color:#e6e6e6}
main{max-width:1100px;margin:0 auto;padding:24px}
h1{font-size:22px}h2{font-size:16px;margin-top:32px;color:#9fb3c8}
.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}
.card{background:#1a2129;border-radius:8px;padding:16px}
.card b{display:block;font-size:26px;margin-top:4px}
table{width:100%;border-collapse:collapse;font-size:13px;background:#1a2129;border-radius:8px;overflow:hidden}
th,td{padding:8px 10px;text-align:left;border-bottom:1px solid #26303b}
th{background:#222c37;color:#9fb3c8}
code{font-family:ui-monospace,Menlo,monospace;color:#f5b041;word-break:break-all}
.tag{display:inline-block;padding:1px 8px;border-radius:10px;color:#fff;font-size:12px}
.bars{display:flex;align-items:flex-end;gap:2px;height:120px;background:#1a2129;padding:12px;border-radius:8px}
.bar{flex:1;background:#34495e;position:relative;min-width:2px}
.bar i{position:absolute;bottom:0;left:0;right:0;background:#c0392b}
"""


def _tag(level: str) -> str:
    return f'<span class="tag" style="background:{_COLORS.get(level, "#555")}">{html.escape(level)}</span>'


def render_html(res: AnalysisResult) -> str:
    s = res.summary()
    esc = html.escape
    cards = "".join(
        f'<div class="card">{esc(label)}<b>{value}</b></div>'
        for label, value in [(t("report.requests"), s["total_requests"]), (t("report.ips"), s["unique_ips"]),
                             (t("report.alerts"), s["alerts_total"]),
                             (t("report.high_ips"), sum(1 for o in s["top_offenders"] if o["level"] in ("high", "critical")))])
    peak = max((b["requests"] for b in res.timeline.values()), default=1)
    bars = "".join(
        f'<div class="bar" title="{esc(k)}: {esc(t("report.timeline_tip", requests=b["requests"], alerts=b["alerts"]))}" '
        f'style="height:{max(2, b["requests"] * 100 // peak)}%">'
        f'<i style="height:{min(100, b["alerts"] * 100 // max(1, b["requests"]))}%"></i></div>'
        for k, b in sorted(res.timeline.items()))
    offenders = "".join(
        f'<tr><td><code>{esc(o["ip"])}</code></td><td>{_tag(o["level"])}</td><td>{o["risk"]}</td>'
        f'<td>{o["requests"]}</td><td>{o["alerts"]}</td><td>{esc(", ".join(o["categories"]))}</td></tr>'
        for o in s["top_offenders"])
    cats = "".join(f"<tr><td>{esc(c)}</td><td>{n}</td></tr>" for c, n in s["alerts_by_category"].items())
    alerts = "".join(
        f'<tr><td>{esc(a.time.strftime("%m-%d %H:%M:%S"))}</td><td>{_tag(a.severity)}</td>'
        f'<td>{esc(a.rule_id)}</td><td>{esc(a.name)}</td><td><code>{esc(a.ip)}</code></td>'
        f'<td><code>{esc(a.evidence)}</code></td></tr>'
        for a in res.alerts[:500])
    def head(*keys):
        return "<tr>" + "".join(f"<th>{esc(t(k))}</th>" for k in keys) + "</tr>"

    lang = {"zh": "zh", "ja": "ja", "en": "en"}[get_lang()]
    return f"""<!doctype html><html lang="{lang}"><head><meta charset="utf-8">
<title>{esc(t("report.title"))}</title><style>{_CSS}</style></head><body><main>
<h1>{esc(t("report.title"))}</h1>
<p>{esc(t("report.range"))}: {esc(str(s["time_range"][0]))} — {esc(str(s["time_range"][1]))}</p>
<div class="cards">{cards}</div>
<h2>{esc(t("report.timeline"))}</h2><div class="bars">{bars}</div>
<h2>{esc(t("report.offenders"))}</h2><table>{head("col.ip", "col.level", "col.risk", "col.requests", "col.alerts", "col.categories")}{offenders}</table>
<h2>{esc(t("report.categories"))}</h2><table>{head("col.category", "col.count")}{cats}</table>
<h2>{esc(t("report.details"))}</h2><table>{head("col.time", "col.severity", "col.rule", "col.name", "col.source", "col.evidence")}{alerts}</table>
</main></body></html>"""


def render_json(res: AnalysisResult) -> str:
    return json.dumps({"summary": res.summary(), "alerts": [a.to_dict() for a in res.alerts]},
                      ensure_ascii=False, indent=2)


def render_blocklist(res: AnalysisResult, min_level: str = "high") -> str:
    """输出可审阅后导入的 nginx deny 列表。"""
    order = ["low", "medium", "high", "critical"]
    keep = set(order[order.index(min_level):])
    lines = [f"deny {ip};  # risk={info['risk']} {','.join(sorted(info['categories']))}"
             for ip, info in sorted(res.per_ip.items(), key=lambda kv: -kv[1]["risk"])
             if info["level"] in keep]
    return "\n".join(lines) + ("\n" if lines else "")
