"""把仪表盘导出成一个自包含的 HTML 报告文件。

报告不含任何脚本，也不引用任何外部资源：样式内联，图表是内联 SVG（悬停提示用 SVG 的 <title>），
并带有一条 `default-src 'none'` 的 CSP，离线双击就能打开，打印时每个磁贴不跨页。
"""
from __future__ import annotations

import json
from html import escape

from . import db as dbm
from . import markdown
from .charts import scene_to_svg
from .dashboards import filters_for, render_tile
from .i18n import fmt_date, fmt_number, fmt_timestamp, t
from .sandbox import Sandbox

REPORT_WIDTH = 1120
MAX_TABLE_ROWS = 200

_CSS = """
*{box-sizing:border-box}
body{margin:0;background:#f4f5f7;color:#191919;font:14px/1.5 system-ui,-apple-system,'Segoe UI','Hiragino Sans',
'Noto Sans CJK SC','Microsoft YaHei',sans-serif}
.page{max-width:1160px;margin:0 auto;padding:24px 20px 40px}
header h1{font-size:24px;margin:0 0 4px}
header p{margin:2px 0;color:#666}
.meta{font-size:12px;color:#666}
.filters{margin:10px 0 0;padding:0;list-style:none;display:flex;flex-wrap:wrap;gap:6px}
.filters li{background:#e8eefb;border-radius:12px;padding:2px 10px;font-size:12px}
.grid{display:grid;grid-template-columns:repeat(12,1fr);gap:14px;margin-top:18px}
.tile{background:#fff;border:1px solid #e3e5e8;border-radius:8px;padding:12px 14px;min-width:0;overflow:hidden;
break-inside:avoid;page-break-inside:avoid}
.tile h2{font-size:14px;margin:0 0 8px;font-weight:600}
.tile svg{display:block;width:100%;height:auto}
.tile .note{font-size:12px;color:#666;margin:6px 0 0}
.tile .error{color:#a12622;font-size:13px}
.tile .scroll{overflow:auto;max-height:420px}
table{border-collapse:collapse;width:100%;font-size:12.5px}
th,td{border-bottom:1px solid #eceef0;padding:4px 8px;text-align:left;white-space:nowrap}
th{background:#f7f8fa;font-weight:600}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.text h2,.text h3,.text h4{margin:6px 0}
.text p{margin:6px 0}
.text code,.text pre{background:#f1f2f4;border-radius:4px;padding:1px 4px;font-size:12.5px}
.text pre{padding:8px;overflow:auto}
footer{margin-top:20px;font-size:12px;color:#888}
@media (max-width:760px){.grid{display:block}.tile{margin-bottom:12px}}
@media print{body{background:#fff}.page{max-width:none;padding:0}.tile{border-color:#ccc}
.tile .scroll{max-height:none;overflow:visible}.grid{gap:10px}}
"""


def _cell(v, col, lang) -> str:
    if v is None:
        return "<td></td>"
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return '<td class="num">%s</td>' % escape(fmt_number(v, lang, 4))
    if col.get("type") in ("date", "period") and col.get("role") == "dimension":
        return "<td>%s</td>" % escape(fmt_date(v, lang))
    return "<td>%s</td>" % escape(str(v))


def table_html(table: dict, lang: str) -> str:
    cols = table["columns"]
    rows = table["rows"][:MAX_TABLE_ROWS]
    head = "".join('<th class="%s">%s</th>' % ("num" if c.get("role") == "measure" else "", escape(str(c["label"])))
                   for c in cols)
    body = "".join("<tr>%s</tr>" % "".join(_cell(v, cols[i] if i < len(cols) else {}, lang)
                                           for i, v in enumerate(r)) for r in rows)
    more = ""
    if len(table["rows"]) > MAX_TABLE_ROWS or table.get("clipped"):
        more = '<p class="note">%s</p>' % escape(t("report.rows_clipped", lang, n=len(rows)))
    return '<div class="scroll"><table><thead><tr>%s</tr></thead><tbody>%s</tbody></table></div>%s' % (
        head, body, more)


def tile_html(tile: dict, rendered: dict, lang: str) -> str:
    span = max(2, min(12, int(tile.get("w", 6))))
    title = rendered.get("title") or ""
    parts = ['<section class="tile" style="grid-column:span %d">' % span]
    if title:
        parts.append("<h2>%s</h2>" % escape(title))
    if rendered.get("error"):
        parts.append('<p class="error">%s</p>' % escape(rendered["error"]))
    elif rendered["type"] == "text":
        parts.append('<div class="text">%s</div>' % markdown.to_html(rendered["blocks"]))
    elif rendered.get("scene"):
        parts.append(scene_to_svg(rendered["scene"], title))
    else:
        parts.append(table_html(rendered["table"], lang))
    for note in rendered.get("notes") or []:
        parts.append('<p class="note">%s</p>' % escape(note))
    parts.append("</section>")
    return "".join(parts)


def _filter_summary(dash_row, values, lang) -> list[str]:
    out = []
    labels = {d["column"]: d["label"] for d in json.loads(dash_row["filters"] or "[]")}
    for f in filters_for(dash_row, values):
        v = f["value"]
        if f["op"] == "relative":
            v = t("report.relative", lang, n=v.get("n", 1), unit=t("unit." + str(v.get("unit")), lang),
                  mode=t("relmode." + str(v.get("mode", "last")), lang))
        elif isinstance(v, list):
            v = (" – " if f["op"] == "between" else ", ").join("…" if x is None else str(x) for x in v)
        out.append("%s: %s" % (labels.get(f["column"], f["column"]), v))
    return out


def render_dashboard(app, principal, dash_row, values, lang: str):
    """渲染全部磁贴，返回 (HTML 文本, 摘要)。摘要用于 Webhook 推送。"""
    tiles = json.loads(dash_row["tiles"] or "[]")
    sandbox = Sandbox(app, principal)
    settings = app.settings()
    parts, summary = [], []
    for tile in tiles:
        width = REPORT_WIDTH * int(tile.get("w", 6)) / 12 - 40
        r = render_tile(app, principal, dash_row, tile, values, lang, width, sandbox)
        parts.append(tile_html(tile, r, lang))
        item = {"title": r.get("title") or "", "type": r.get("type")}
        if r.get("error"):
            item["error"] = r["error"]
        elif r["type"] == "kpi":
            row = r["table"]["rows"][0] if r["table"]["rows"] else []
            item["value"] = row[1] if len(row) > 1 else None
            if len(row) > 2:
                item["previous"] = row[2]
        elif r["type"] != "text":
            item["rows"] = len(r["table"]["rows"])
        summary.append(item)
    now = dbm.now_iso()
    chips = "".join("<li>%s</li>" % escape(s) for s in _filter_summary(dash_row, values, lang))
    html = (
        '<!DOCTYPE html>\n<html lang="%(lang)s"><head><meta charset="utf-8">'
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; '
        'img-src data:">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        '<meta name="generator" content="InsightDesk">'
        "<title>%(title)s</title><style>%(css)s</style></head><body><div class=\"page\">"
        "<header><h1>%(title)s</h1>%(desc)s<p class=\"meta\">%(generated)s</p>%(chips)s</header>"
        '<main class="grid">%(tiles)s</main><footer>%(footer)s</footer></div></body></html>\n'
    ) % {
        "lang": {"zh": "zh-CN", "ja": "ja", "en": "en"}.get(lang, "en"),
        "title": escape(dash_row["name"]),
        "css": _CSS,
        "desc": "<p>%s</p>" % escape(dash_row["description"]) if dash_row["description"] else "",
        "generated": escape(t("report.generated", lang, time=fmt_timestamp(now, lang, settings["default_timezone"]))),
        "chips": '<ul class="filters">%s</ul>' % chips if chips else "",
        "tiles": "".join(parts) or "<p>%s</p>" % escape(t("report.empty", lang)),
        "footer": escape(t("report.footer", lang, site=settings["site_name"])),
    }
    return html, {"dashboard": {"id": dash_row["id"], "name": dash_row["name"]}, "generated_at": now,
                  "tiles": summary}
