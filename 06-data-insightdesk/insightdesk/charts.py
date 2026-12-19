"""图表引擎：把查询结果变成“场景”（一组带坐标的图元），再序列化为 SVG。

场景是纯数据（矩形、线、路径、圆、文字），有两个消费者：
  * 浏览器端用 createElementNS + setAttribute 按白名单逐个画出来（不经过 innerHTML）；
  * 服务端用 scene_to_svg() 转成 SVG 文本，嵌进离线 HTML 报告。
两边共用同一套比例尺、刻度和布局，所以网页上看到的和报告里的一致。

所有坐标在写入场景前都经过有限性检查：出现 NaN / Infinity 会直接抛 ChartError，
由 build_chart() 兜底成一张“无法绘制”的占位图，绝不会把非法数字写进 SVG。
"""
from __future__ import annotations

import math
import unicodedata
from datetime import date, timedelta
from xml.sax.saxutils import escape, quoteattr

from .errors import AppError
from .i18n import compact_unit, fmt_compact, fmt_date, fmt_number, fmt_percent, t

# 分类色板（固定顺序，相邻色在常见色觉缺陷下仍可区分）与单色相顺序色板
PALETTE = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"]
OTHER_COLOR = "#9a9a9a"
SEQUENTIAL = ["#cce3fd", "#b6d5f8", "#9dc8f7", "#84b9f3", "#6aabf1", "#519ced", "#338ced", "#257de0", "#2370cd",
              "#1b64be", "#1757ac", "#0f4a96", "#0e3d7e"]
TEXT = "#191919"
TEXT2 = "#666666"
GRID = "#e6e6e6"
AXIS = "#bdbdbd"
SURFACE = "#ffffff"
FONT = "system-ui, -apple-system, 'Segoe UI', 'Hiragino Sans', 'Noto Sans CJK SC', 'Microsoft YaHei', sans-serif"

CHART_TYPES = ("table", "pivot", "bar", "line", "area", "pie", "donut", "scatter", "histogram", "heatmap", "kpi")
MAX_SERIES = 12
MAX_CATEGORIES = 2000
BIG = 1e300
OTHER = object()   # “其他”分组的哨兵


class ChartError(Exception):
    pass


def num(v):
    """取出可用于绘图的数值：非数字、NaN、Infinity 返回 None，极端大数截断到 ±1e300。"""
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    f = float(v) if not isinstance(v, int) or abs(v) < 10 ** 300 else (BIG if v > 0 else -BIG)
    if f != f or f in (float("inf"), float("-inf")):
        return None
    return max(-BIG, min(BIG, f))


def _r(x) -> float:
    if isinstance(x, bool) or not isinstance(x, (int, float)) or not math.isfinite(x):
        raise ChartError("non-finite coordinate")
    return round(float(x), 2)


def text_width(s: str, size: float) -> float:
    """估算文字宽度：全角字符按 1em，其余按 0.56em。"""
    w = 0.0
    for ch in s:
        w += 1.0 if unicodedata.east_asian_width(ch) in ("W", "F") else 0.56
    return w * size


def clip_text(s: str, max_px: float, size: float) -> str:
    if text_width(s, size) <= max_px:
        return s
    out = ""
    for ch in s:
        if text_width(out + ch + "…", size) > max_px:
            break
        out += ch
    return (out + "…") if out else "…"


class Scene:
    def __init__(self, w: float, h: float, desc: str = ""):
        self.w, self.h, self.desc = _r(w), _r(h), desc
        self.els: list[dict] = []
        self.notes: list[str] = []

    def rect(self, x, y, w, h, fill, tip=None, op=None, rx=None):
        if w < 0:
            x, w = x + w, -w
        if h < 0:
            y, h = y + h, -h
        e = {"k": "rect", "x": _r(x), "y": _r(y), "w": _r(w), "h": _r(h), "fill": fill}
        if rx:
            e["rx"] = _r(rx)
        self._extra(e, tip, op)

    def line(self, x1, y1, x2, y2, stroke=GRID, sw=1, dash=None):
        e = {"k": "line", "x1": _r(x1), "y1": _r(y1), "x2": _r(x2), "y2": _r(y2), "stroke": stroke, "sw": _r(sw)}
        if dash:
            e["dash"] = dash
        self.els.append(e)

    def path(self, points_or_d, fill="none", stroke=None, sw=None, tip=None, op=None, closed=False):
        """points_or_d：[(x, y), ...] 折线，或已经由 _r() 处理过数字的路径字符串。"""
        if isinstance(points_or_d, str):
            d = points_or_d
        else:
            d = " ".join("%s%s %s" % ("M" if i == 0 else "L", _fmt(_r(x)), _fmt(_r(y)))
                         for i, (x, y) in enumerate(points_or_d)) + (" Z" if closed else "")
        e = {"k": "path", "d": d, "fill": fill}
        if stroke:
            e["stroke"] = stroke
            e["sw"] = _r(sw or 1)
        self._extra(e, tip, op)

    def circle(self, cx, cy, r, fill, tip=None, op=None, stroke=None, sw=None):
        e = {"k": "circle", "cx": _r(cx), "cy": _r(cy), "r": _r(r), "fill": fill}
        if stroke:
            e["stroke"] = stroke
            e["sw"] = _r(sw or 1)
        self._extra(e, tip, op)

    def text(self, x, y, s, size=11, fill=TEXT2, anchor="start", weight=None, rot=None):
        e = {"k": "text", "x": _r(x), "y": _r(y), "s": str(s), "size": _r(size), "fill": fill, "anchor": anchor}
        if weight:
            e["weight"] = weight
        if rot:
            e["rot"] = _r(rot)
        self.els.append(e)

    def _extra(self, e, tip, op):
        if tip:
            e["tip"] = str(tip)[:400]
        if op is not None:
            e["op"] = _r(op)
        self.els.append(e)

    def to_dict(self) -> dict:
        return {"w": self.w, "h": self.h, "desc": self.desc, "els": self.els, "notes": self.notes}


def _fmt(x: float) -> str:
    s = "%.2f" % x
    return s.rstrip("0").rstrip(".") if "." in s else s


def scene_to_svg(scene: dict, title: str = "") -> str:
    """场景 → 独立的 SVG 文本。所有文字经过转义，属性只来自白名单。"""
    w, h = scene["w"], scene["h"]
    out = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %s %s" width="%s" height="%s" role="img" '
           'font-family=%s>' % (_fmt(w), _fmt(h), _fmt(w), _fmt(h), quoteattr(FONT))]
    label = (title + " — " if title else "") + (scene.get("desc") or "")
    if label:
        out.append("<title>%s</title>" % escape(label))
    out.append('<rect x="0" y="0" width="%s" height="%s" fill="%s"/>' % (_fmt(w), _fmt(h), SURFACE))
    for e in scene["els"]:
        k = e["k"]
        tip = "<title>%s</title>" % escape(e["tip"]) if e.get("tip") else ""
        op = ' opacity="%s"' % _fmt(e["op"]) if "op" in e else ""
        if k == "rect":
            rx = ' rx="%s"' % _fmt(e["rx"]) if "rx" in e else ""
            out.append('<rect x="%s" y="%s" width="%s" height="%s"%s fill=%s%s>%s</rect>' % (
                _fmt(e["x"]), _fmt(e["y"]), _fmt(e["w"]), _fmt(e["h"]), rx, quoteattr(e["fill"]), op, tip))
        elif k == "line":
            dash = ' stroke-dasharray=%s' % quoteattr(e["dash"]) if e.get("dash") else ""
            out.append('<line x1="%s" y1="%s" x2="%s" y2="%s" stroke=%s stroke-width="%s"%s/>' % (
                _fmt(e["x1"]), _fmt(e["y1"]), _fmt(e["x2"]), _fmt(e["y2"]), quoteattr(e["stroke"]),
                _fmt(e["sw"]), dash))
        elif k == "path":
            stroke = ' stroke=%s stroke-width="%s" stroke-linejoin="round" stroke-linecap="round"' % (
                quoteattr(e["stroke"]), _fmt(e["sw"])) if e.get("stroke") else ""
            out.append('<path d=%s fill=%s%s%s>%s</path>' % (quoteattr(e["d"]), quoteattr(e["fill"]), stroke, op,
                                                              tip))
        elif k == "circle":
            stroke = ' stroke=%s stroke-width="%s"' % (quoteattr(e["stroke"]), _fmt(e["sw"])) \
                if e.get("stroke") else ""
            out.append('<circle cx="%s" cy="%s" r="%s" fill=%s%s%s>%s</circle>' % (
                _fmt(e["cx"]), _fmt(e["cy"]), _fmt(e["r"]), quoteattr(e["fill"]), stroke, op, tip))
        elif k == "text":
            weight = ' font-weight=%s' % quoteattr(str(e["weight"])) if e.get("weight") else ""
            rot = ' transform="rotate(%s %s %s)"' % (_fmt(e["rot"]), _fmt(e["x"]), _fmt(e["y"])) \
                if e.get("rot") else ""
            out.append('<text x="%s" y="%s" font-size="%s" fill=%s text-anchor=%s%s%s>%s</text>' % (
                _fmt(e["x"]), _fmt(e["y"]), _fmt(e["size"]), quoteattr(e["fill"]), quoteattr(e["anchor"]),
                weight, rot, escape(e["s"])))
    out.append("</svg>")
    return "".join(out)


# ---------- 比例尺与刻度 ----------
def nice_ticks(lo: float, hi: float, count: int = 5):
    """给数值范围选“好看”的刻度（1 / 2 / 5 × 10^k）。返回 (刻度列表, 新下界, 新上界)，保证上界 > 下界。"""
    lo = 0.0 if lo is None else max(-BIG, min(BIG, float(lo)))
    hi = 0.0 if hi is None else max(-BIG, min(BIG, float(hi)))
    if not (math.isfinite(lo) and math.isfinite(hi)):
        lo, hi = 0.0, 1.0
    if lo > hi:
        lo, hi = hi, lo
    if hi - lo <= abs(hi) * 1e-12 or hi == lo:
        # 常数数据：围绕它撑开一个范围
        if hi == 0:
            lo, hi = 0.0, 1.0
        elif hi > 0:
            lo, hi = 0.0, hi * 1.2 if hi * 1.2 > hi else hi + 1.0
        else:
            lo, hi = lo * 1.2 if lo * 1.2 < lo else lo - 1.0, 0.0
    span = hi - lo
    raw = span / max(1, count)
    try:
        mag = 10.0 ** math.floor(math.log10(raw))
    except (ValueError, OverflowError):
        mag = 0.0
    if not (mag > 0 and math.isfinite(mag)):
        return [lo, hi], lo, hi
    norm = raw / mag
    step = (1 if norm <= 1 else 2 if norm <= 2 else 5 if norm <= 5 else 10) * mag
    if not (step > 0 and math.isfinite(step)) or span / step > 1000:
        return [lo, hi], lo, hi
    start = math.floor(lo / step)
    end = math.ceil(hi / step)
    ticks = []
    for i in range(int(start), int(end) + 1):
        v = i * step
        if not math.isfinite(v):
            continue
        # 消除 0.1 + 0.2 式的浮点尾巴
        ticks.append(float("%.12g" % v))
        if len(ticks) > 50:
            break
    if len(ticks) < 2 or not ticks[-1] > ticks[0]:
        return [lo, hi], lo, hi
    return ticks, ticks[0], ticks[-1]


class TickFormat:
    """为一组刻度选统一的缩写单位和小数位，保证相邻刻度的标签不会重复。"""

    def __init__(self, ticks, lang: str):
        self.lang = lang
        m = max((abs(x) for x in ticks), default=0.0)
        self.unit = compact_unit(m, lang)
        step = min((abs(b - a) for a, b in zip(ticks, ticks[1:]) if b != a), default=0.0)
        dec = 0
        if step > 0:
            rel = step / self.unit[0]
            if rel < 1:
                dec = min(6, int(math.ceil(-math.log10(rel) - 1e-9)))
        self.dec = dec
        self.sci = m >= 1e16 or (0 < m < 1e-4)

    def __call__(self, v: float) -> str:
        if self.sci:
            return "0" if v == 0 else "%.3g" % v
        return fmt_compact(v, self.lang, self.dec, self.unit)


def _parse_time(v):
    """把 ISO 日期 / 月份 / 季度 / 年份文本换成“序数日”（浮点）。失败返回 None。"""
    if not isinstance(v, str):
        return None
    try:
        n = len(v)
        if n == 4:
            return float(date(int(v), 1, 1).toordinal())
        if n == 7 and v[4] == "-":
            if v[5] == "Q":
                return float(date(int(v[:4]), (int(v[6]) - 1) * 3 + 1, 1).toordinal())
            return float(date(int(v[:4]), int(v[5:7]), 1).toordinal())
        if n >= 10:
            o = float(date(int(v[:4]), int(v[5:7]), int(v[8:10])).toordinal())
            if n >= 16:
                o += (int(v[11:13]) * 3600 + int(v[14:16]) * 60) / 86400.0
            return o
    except (ValueError, IndexError):
        return None
    return None


def time_ticks(lo: float, hi: float, max_ticks: int, lang: str, min_unit: str = "day"):
    """时间轴刻度：按跨度从 天 / 周 / 月 / 季 / 年 里选一个不超过 max_ticks 个刻度的步长。返回 [(序数日, 标签)]。"""
    max_ticks = max(2, max_ticks)
    span = max(hi - lo, 0.0)
    cands = [("day", 1), ("day", 2), ("day", 7), ("day", 14), ("month", 1), ("month", 2), ("month", 3),
             ("month", 6), ("year", 1), ("year", 2), ("year", 5), ("year", 10), ("year", 20), ("year", 50),
             ("year", 100), ("year", 500), ("year", 1000)]
    order = {"day": 0, "week": 0, "month": 1, "quarter": 1, "year": 2}
    floor = order.get(min_unit, 0)
    approx = {"day": 1.0, "month": 30.44, "year": 365.25}
    choice = cands[-1]
    for unit, step in cands:
        if order[unit] < floor:
            continue
        if min_unit == "quarter" and unit == "month" and step % 3:
            continue
        if span / (approx[unit] * step) + 1 <= max_ticks:
            choice = (unit, step)
            break
    unit, step = choice
    try:
        d0, d1 = date.fromordinal(max(1, int(math.floor(lo)))), date.fromordinal(max(1, int(math.floor(hi))))
    except (ValueError, OverflowError):
        return []
    same_year = d0.year == d1.year
    out = []
    if unit == "day":
        d = d0 if d0.toordinal() >= lo else d0 + timedelta(days=1)
        while d <= d1 and len(out) < 200:
            out.append((float(d.toordinal()), fmt_date(d.isoformat(), lang, "short" if same_year else "full")))
            try:
                d += timedelta(days=step)
            except OverflowError:
                break
    elif unit == "month":
        idx = d0.year * 12 + d0.month - 1
        if d0.day > 1 or d0.toordinal() < lo:
            idx += 1
        idx += (-idx) % step
        while len(out) < 200:
            y, m = divmod(idx, 12)
            if y > 9999:
                break
            d = date(y, m + 1, 1)
            if d > d1:
                break
            if min_unit == "quarter":
                label = fmt_date("%04d-Q%d" % (y, m // 3 + 1), lang)
            else:
                label = fmt_date("%04d-%02d" % (y, m + 1), lang, "short" if same_year else "full")
            out.append((float(d.toordinal()), label))
            idx += step
    else:
        y = d0.year if d0 == date(d0.year, 1, 1) and d0.toordinal() >= lo else d0.year + 1
        y += (-y) % step
        while y <= min(d1.year, 9999) and len(out) < 200:
            out.append((float(date(y, 1, 1).toordinal()), fmt_date("%04d" % y, lang)))
            y += step
    if not out:
        # 跨度不足一个步长：至少标出起点
        s = d0.isoformat()
        label = fmt_date(s[:4], lang) if min_unit == "year" else \
            fmt_date(s[:7], lang) if min_unit in ("month", "quarter") else fmt_date(s, lang)
        out.append((float(d0.toordinal()), label))
    return out


# ---------- 数据整理 ----------
def dim_label(v, col: dict, lang: str) -> str:
    if v is OTHER:
        return t("chart.other", lang)
    if v is None or v == "":
        return t("chart.empty", lang)
    typ = col.get("type")
    if typ in ("date", "period", "datetime"):
        return fmt_date(v, lang)
    if typ == "boolean" and v in (0, 1):
        return t("chart.yes" if v else "chart.no", lang)
    if isinstance(v, float):
        return fmt_number(v, lang, 4)
    return str(v)


def build_frame(result: dict, lang: str, max_series: int = MAX_SERIES) -> dict:
    """把查询结果整理成“分类 × 序列”的矩阵。

    1 个维度 + N 个度量：每个度量一条序列；2 个维度 + 1 个度量：第二个维度的每个取值一条序列。
    """
    cols = result["columns"]
    dims = [i for i, c in enumerate(cols) if c["role"] == "dimension"]
    meas = [i for i, c in enumerate(cols) if c["role"] == "measure"]
    if not meas:
        raise AppError("chart_needs_measure")
    rows = result["rows"]
    other_idx = result.get("other_index")
    other_rows = result.get("other_rows") or []

    def raw(r_i, d_i):
        if other_idx == d_i and r_i < len(other_rows) and other_rows[r_i]:
            return OTHER
        return rows[r_i][dims[d_i]]

    if len(dims) > 2:
        raise AppError("chart_too_many_dimensions")
    if len(dims) == 2 and len(meas) > 1:
        raise AppError("chart_too_many_measures")
    cats, cat_index = [], {}
    if not dims:
        cats = [OTHER]  # 占位
        series = [{"name": cols[m]["label"], "values": [num(rows[0][m]) if rows else None]} for m in meas]
        return {"cats": [""], "raw": [None], "series": series, "dim": None, "dims": [], "measures":
                [cols[m] for m in meas], "single_measure": len(meas) == 1}
    if len(rows) > MAX_CATEGORIES * (max_series if len(dims) == 2 else 1):
        raise AppError("chart_too_many_points", max=MAX_CATEGORIES)
    for i in range(len(rows)):
        k = raw(i, 0)
        if k not in cat_index:
            cat_index[k] = len(cats)
            cats.append(k)
    if len(cats) > MAX_CATEGORIES:
        raise AppError("chart_too_many_points", max=MAX_CATEGORIES)
    d0 = cols[dims[0]]
    if len(dims) == 1:
        series = []
        for m in meas:
            vals = [None] * len(cats)
            for i, r in enumerate(rows):
                vals[cat_index[raw(i, 0)]] = num(r[m])
            series.append({"name": cols[m]["label"], "values": vals})
    else:
        s_index, s_keys = {}, []
        for i in range(len(rows)):
            k = raw(i, 1)
            if k not in s_index:
                s_index[k] = len(s_keys)
                s_keys.append(k)
        if len(s_keys) > max_series:
            raise AppError("chart_too_many_series", count=len(s_keys), max=max_series)
        d1 = cols[dims[1]]
        series = [{"name": dim_label(k, d1, lang), "values": [None] * len(cats), "other": k is OTHER}
                  for k in s_keys]
        m = meas[0]
        for i, r in enumerate(rows):
            series[s_index[raw(i, 1)]]["values"][cat_index[raw(i, 0)]] = num(r[m])
    return {"cats": [dim_label(k, d0, lang) for k in cats], "raw": cats, "series": series, "dim": d0,
            "dims": [cols[d] for d in dims], "measures": [cols[m] for m in meas],
            "single_measure": len(meas) == 1}


def _series_colors(series) -> list[str]:
    out, i = [], 0
    for s in series:
        if s.get("other"):
            out.append(OTHER_COLOR)
        else:
            out.append(PALETTE[i % len(PALETTE)] if i < len(PALETTE) else OTHER_COLOR)
            i += 1
    return out


def _legend(sc: Scene, items, x: float, y: float, max_w: float) -> float:
    """在 (x, y) 处画图例（自动换行），返回占用的高度。"""
    cx, cy, row_h = x, y, 18
    for color, label in items:
        label = clip_text(label, 160, 11)
        w = 16 + text_width(label, 11) + 14
        if cx + w > x + max_w and cx > x:
            cx, cy = x, cy + row_h
        sc.rect(cx, cy + 3, 10, 10, color, rx=2)
        sc.text(cx + 15, cy + 12, label, 11, TEXT2)
        cx += w
    return (cy - y) + row_h + 4


def _empty(sc: Scene, lang: str):
    sc.text(sc.w / 2, sc.h / 2, t("chart.no_data", lang), 13, TEXT2, "middle")


def _bar_path(x, y, w, h, r, direction):
    """数据端圆角、基线端直角的柱形路径。direction: up / down / right / left。"""
    x, y, w, h = _r(x), _r(y), _r(w), _r(h)
    r = max(0.0, min(r, w / 2 if direction in ("up", "down") else h / 2,
                     h if direction in ("up", "down") else w))
    f = _fmt
    if r < 0.5:
        return "M%s %s h%s v%s h%s Z" % (f(x), f(y), f(w), f(h), f(-w))
    if direction == "up":
        return "M%s %s v%s q0 %s %s %s h%s q%s 0 %s %s v%s Z" % (
            f(x), f(y + h), f(-(h - r)), f(-r), f(r), f(-r), f(w - 2 * r), f(r), f(r), f(r), f(h - r))
    if direction == "down":
        return "M%s %s v%s q0 %s %s %s h%s q%s 0 %s %s v%s Z" % (
            f(x), f(y), f(h - r), f(r), f(r), f(r), f(w - 2 * r), f(r), f(r), f(-r), f(-(h - r)))
    if direction == "right":
        return "M%s %s h%s q%s 0 %s %s v%s q0 %s %s %s h%s Z" % (
            f(x), f(y), f(w - r), f(r), f(r), f(r), f(h - 2 * r), f(r), f(-r), f(r), f(-(w - r)))
    return "M%s %s h%s q%s 0 %s %s v%s q0 %s %s %s h%s Z" % (
        f(x + w), f(y), f(-(w - r)), f(-r), f(-r), f(r), f(h - 2 * r), f(r), f(r), f(r), f(w - r))


def _value_extent(series, stacked: bool, include_zero: bool):
    lo = hi = None
    n = max((len(s["values"]) for s in series), default=0)
    if stacked:
        for i in range(n):
            pos = sum(v for s in series for v in [s["values"][i]] if v is not None and v > 0)
            neg = sum(v for s in series for v in [s["values"][i]] if v is not None and v < 0)
            pos, neg = min(pos, BIG), max(neg, -BIG)
            hi = pos if hi is None or pos > hi else hi
            lo = neg if lo is None or neg < lo else lo
    else:
        for s in series:
            for v in s["values"]:
                if v is None:
                    continue
                lo = v if lo is None or v < lo else lo
                hi = v if hi is None or v > hi else hi
    if lo is None:
        return None
    if include_zero:
        lo, hi = min(lo, 0.0), max(hi, 0.0)
    return lo, hi


def _tip(cat: str, name: str, v, lang: str) -> str:
    val = fmt_number(v, lang, 4)
    return "%s\n%s: %s" % (cat, name, val) if cat != "" else "%s: %s" % (name, val)


def _cat_axis_labels(sc: Scene, labels, pos, band: float, y: float, bottom_room: float):
    """画分类轴标签：放不下时先抽稀，标签长且拥挤时旋转。"""
    n = len(labels)
    if not n:
        return
    widest = max(text_width(clip_text(s, 110, 11), 11) for s in labels)
    if widest + 8 <= band:
        for i, s in enumerate(labels):
            sc.text(pos(i), y + 16, clip_text(s, band - 4, 11), 11, TEXT2, "middle")
        return
    rotate = bottom_room >= 50
    need = 16 if rotate else widest + 10
    stride = max(1, int(math.ceil(need / max(band, 0.01))))
    for i in range(0, n, stride):
        s = clip_text(labels[i], 90 if rotate else 110, 11)
        if rotate:
            sc.text(pos(i) + 3, y + 12, s, 11, TEXT2, "end", rot=-38)
        else:
            sc.text(pos(i), y + 16, s, 11, TEXT2, "middle")


# ---------- 各类图表 ----------
def chart_bar(frame, opts, lang, w, h) -> Scene:
    series, cats = frame["series"], frame["cats"]
    stacked = bool(opts.get("stacked")) and len(series) > 1
    horiz = bool(opts.get("horizontal"))
    sc = Scene(w, h)
    ext = _value_extent(series, stacked, True)
    if ext is None or not cats:
        _empty(sc, lang)
        return sc
    ticks, lo, hi = nice_ticks(ext[0], ext[1], 5 if (h if not horiz else w) > 220 else 3)
    tf = TickFormat(ticks, lang)
    colors = _series_colors(series)
    top = 10.0
    if len(series) > 1:
        top += _legend(sc, list(zip(colors, [s["name"] for s in series])), 8, 6, w - 16)
    else:
        sc.text(8, top + 8, clip_text(series[0]["name"], w - 16, 11), 11, TEXT2)
        top += 18
    n, k = len(cats), len(series)
    span = hi - lo
    if not horiz:
        left = min(w * 0.35, max(text_width(tf(v), 11) for v in ticks) + 12)
        crowded = n > 1 and (w - left - 12) / n < max(text_width(clip_text(c, 110, 11), 11) for c in cats) + 8
        bottom = 58.0 if crowded and n <= 60 and h > 200 else 26.0
        pw, ph = w - left - 12, h - top - bottom
        if pw < 20 or ph < 20:
            _empty(sc, lang)
            return sc

        def Y(v):
            return top + ph - (v - lo) / span * ph
        for tv in ticks:
            sc.line(left, Y(tv), left + pw, Y(tv), GRID)
            sc.text(left - 6, Y(tv) + 4, tf(tv), 11, TEXT2, "end")
        band = pw / n
        inner = band * 0.72
        bw = min(28.0, inner) if stacked else min(24.0, inner / k)
        group_w = bw if stacked else bw * k
        for i, cat in enumerate(cats):
            x0 = left + band * i + (band - group_w) / 2
            pos_base = neg_base = 0.0
            for j, s in enumerate(series):
                v = s["values"][i]
                if v is None:
                    continue
                if stacked:
                    base = pos_base if v >= 0 else neg_base
                    y1, y2 = Y(base), Y(base + v)
                    if v >= 0:
                        pos_base += v
                    else:
                        neg_base += v
                    gap = 1.0 if abs(y2 - y1) > 3 else 0.0
                    sc.rect(x0, min(y1, y2) + gap, bw, max(abs(y2 - y1) - gap, 0.5), colors[j],
                            _tip(cat, s["name"], v, lang))
                else:
                    y1, y2 = Y(0.0), Y(v)
                    hgt = max(abs(y2 - y1), 0.5)
                    gapx = 1.0 if bw > 4 and k > 1 else 0.0
                    sc.path(_bar_path(x0 + bw * j + gapx / 2, min(y1, y2), bw - gapx, hgt, 4,
                                      "up" if v >= 0 else "down"), colors[j], tip=_tip(cat, s["name"], v, lang))
                    if n * k <= 12 and bw >= 14:
                        sc.text(x0 + bw * j + bw / 2, (y2 - 5) if v >= 0 else (y2 + 13),
                                fmt_compact(v, lang), 10, TEXT, "middle")
        sc.line(left, Y(0.0), left + pw, Y(0.0), AXIS)
        _cat_axis_labels(sc, cats, lambda i: left + band * i + band / 2, band, top + ph, bottom)
    else:
        label_w = min(w * 0.4, max(text_width(clip_text(c, 150, 11), 11) for c in cats) + 12)
        left, bottom = label_w, 24.0
        pw, ph = w - left - 28, h - top - bottom
        if pw < 20 or ph < 20:
            _empty(sc, lang)
            return sc

        def X(v):
            return left + (v - lo) / span * pw
        max_ticks = max(2, int(pw // 70))
        show = ticks if len(ticks) <= max_ticks else ticks[::int(math.ceil(len(ticks) / max_ticks))]
        for tv in show:
            sc.line(X(tv), top, X(tv), top + ph, GRID)
            sc.text(X(tv), top + ph + 15, tf(tv), 11, TEXT2, "middle")
        band = ph / n
        inner = band * 0.72
        bw = min(28.0, inner) if stacked else min(24.0, inner / k)
        group_w = bw if stacked else bw * k
        stride = max(1, int(math.ceil(13 / max(band, 0.01))))
        for i, cat in enumerate(cats):
            y0 = top + band * i + (band - group_w) / 2
            if i % stride == 0:
                sc.text(left - 6, top + band * i + band / 2 + 4, clip_text(cat, label_w - 10, 11), 11, TEXT2, "end")
            pos_base = neg_base = 0.0
            for j, s in enumerate(series):
                v = s["values"][i]
                if v is None:
                    continue
                if stacked:
                    base = pos_base if v >= 0 else neg_base
                    x1, x2 = X(base), X(base + v)
                    if v >= 0:
                        pos_base += v
                    else:
                        neg_base += v
                    gap = 1.0 if abs(x2 - x1) > 3 else 0.0
                    sc.rect(min(x1, x2), y0, max(abs(x2 - x1) - gap, 0.5), bw, colors[j],
                            _tip(cat, s["name"], v, lang))
                else:
                    x1, x2 = X(0.0), X(v)
                    gapy = 1.0 if bw > 4 and k > 1 else 0.0
                    sc.path(_bar_path(min(x1, x2), y0 + bw * j + gapy / 2, max(abs(x2 - x1), 0.5), bw - gapy, 4,
                                      "right" if v >= 0 else "left"), colors[j], tip=_tip(cat, s["name"], v, lang))
                    if n * k <= 14 and bw >= 11 and v >= 0:
                        sc.text(x2 + 4, y0 + bw * j + bw / 2 + 4, fmt_compact(v, lang), 10, TEXT)
        sc.line(X(0.0), top, X(0.0), top + ph, AXIS)
    sc.desc = t("chart.desc_bar", lang, n=n, k=k)
    return sc


def chart_line(frame, opts, lang, w, h, area=False) -> Scene:
    series, cats, raw = frame["series"], frame["cats"], frame["raw"]
    sc = Scene(w, h)
    stacked = area and bool(opts.get("stacked")) and len(series) > 1
    if stacked and any(v is not None and v < 0 for s in series for v in s["values"]):
        stacked = False
        sc.notes.append(t("chart.note_no_stack_negative", lang))
    ext = _value_extent(series, stacked, area or bool(opts.get("zero", False)))
    if ext is None or not cats:
        _empty(sc, lang)
        return sc
    ticks, lo, hi = nice_ticks(ext[0], ext[1], 5 if h > 220 else 3)
    tf = TickFormat(ticks, lang)
    colors = _series_colors(series)
    top = 10.0
    if len(series) > 1:
        top += _legend(sc, list(zip(colors, [s["name"] for s in series])), 8, 6, w - 16)
    else:
        sc.text(8, top + 8, clip_text(series[0]["name"], w - 16, 11), 11, TEXT2)
        top += 18
    left = min(w * 0.35, max(text_width(tf(v), 11) for v in ticks) + 12)
    n = len(cats)
    # 时间轴：按真实日期定位（缺失的日期会留出间隔），否则等距排列
    dim = frame["dim"] or {}
    xs = None
    if dim.get("type") in ("date", "period", "datetime"):
        parsed = [_parse_time(v) for v in raw]
        if all(p is not None for p in parsed) and n > 0:
            xs = parsed
    is_time = xs is not None
    crowded = (not is_time) and n > 1 and (w - left - 16) / n < max(text_width(clip_text(c, 110, 11), 11)
                                                                    for c in cats) + 8
    bottom = 58.0 if crowded and n <= 60 and h > 200 else 26.0
    pw, ph = w - left - 16, h - top - bottom
    if pw < 20 or ph < 20:
        _empty(sc, lang)
        return sc
    span = hi - lo

    def Y(v):
        return top + ph - (v - lo) / span * ph
    for tv in ticks:
        sc.line(left, Y(tv), left + pw, Y(tv), GRID)
        sc.text(left - 6, Y(tv) + 4, tf(tv), 11, TEXT2, "end")
    if is_time:
        x_lo, x_hi = min(xs), max(xs)
        x_span = x_hi - x_lo

        def X(i):
            return left + (pw / 2 if x_span <= 0 else (xs[i] - x_lo) / x_span * pw)
        order = sorted(range(n), key=lambda i: xs[i])
        bucket = dim.get("bucket") or "day"
        for xv, label in time_ticks(x_lo, x_hi, int(pw // 84), lang, bucket):
            px = left + (pw / 2 if x_span <= 0 else (xv - x_lo) / x_span * pw)
            sc.line(px, top + ph, px, top + ph + 4, AXIS)
            sc.text(px, top + ph + 17, label, 11, TEXT2, "middle")
    else:
        step = pw / max(1, n - 1) if n > 1 else 0.0

        def X(i):
            return left + (pw / 2 if n == 1 else step * i)
        order = list(range(n))
        _cat_axis_labels(sc, cats, X, pw / max(1, n), top + ph, bottom)
    sc.line(left, top + ph, left + pw, top + ph, AXIS)
    base_line = Y(max(lo, min(hi, 0.0)))
    cum = [0.0] * n
    dense = n > max(12, pw / 14)   # 点太密时不画圆点，只保留悬停热区
    hit = n * len(series) <= 2500
    for j, s in enumerate(series):
        segs, cur = [], []
        lower = list(cum)
        for i in order:
            v = s["values"][i]
            if v is None:
                if stacked:
                    v = 0.0
                else:
                    if cur:
                        segs.append(cur)
                    cur = []
                    continue
            yv = v + (cum[i] if stacked else 0.0)
            if stacked:
                cum[i] = yv
            cur.append((i, X(i), Y(yv)))
        if cur:
            segs.append(cur)
        for seg in segs:
            pts = [(x, y) for _i, x, y in seg]
            if area:
                if stacked:
                    poly = pts + [(X(i), Y(lower[i])) for i, _x, _y in reversed(seg)]
                else:
                    poly = pts + [(pts[-1][0], base_line), (pts[0][0], base_line)]
                if len(pts) > 1:
                    sc.path(poly, colors[j], op=0.55 if stacked else 0.12, closed=True)
            if len(pts) > 1:
                sc.path(pts, "none", colors[j], 2)
        for i in order:
            v = s["values"][i]
            if v is None:
                continue
            yv = (cum[i] if stacked else v)
            tip = _tip(cats[i], s["name"], v, lang)
            if not dense:
                sc.circle(X(i), Y(yv), 3.5, colors[j], tip, stroke=SURFACE, sw=1.5)
            elif hit:
                sc.circle(X(i), Y(yv), 5, colors[j], tip, op=0)
    sc.desc = t("chart.desc_line", lang, n=n, k=len(series))
    return sc


def _arc(cx, cy, r_out, r_in, a0, a1) -> str:
    """扇形 / 环形路径。角度为弧度，0 在 12 点方向，顺时针。"""
    f = _fmt

    def pt(r, a):
        return _r(cx + r * math.sin(a)), _r(cy - r * math.cos(a))
    large = 1 if (a1 - a0) > math.pi else 0
    x0, y0 = pt(r_out, a0)
    x1, y1 = pt(r_out, a1)
    d = "M%s %s A%s %s 0 %d 1 %s %s" % (f(x0), f(y0), f(_r(r_out)), f(_r(r_out)), large, f(x1), f(y1))
    if r_in > 0:
        x2, y2 = pt(r_in, a1)
        x3, y3 = pt(r_in, a0)
        d += " L%s %s A%s %s 0 %d 0 %s %s Z" % (f(x2), f(y2), f(_r(r_in)), f(_r(r_in)), large, f(x3), f(y3))
    else:
        d += " L%s %s Z" % (f(_r(cx)), f(_r(cy)))
    return d


def chart_pie(frame, opts, lang, w, h, donut=False) -> Scene:
    sc = Scene(w, h)
    s = frame["series"][0]
    items = []
    dropped = 0
    for i, (cat, v) in enumerate(zip(frame["cats"], s["values"])):
        if v is None or v <= 0:
            dropped += 1 if v is not None and v < 0 else 0
            continue
        items.append([cat, v, frame["raw"][i] is OTHER])
    if dropped:
        sc.notes.append(t("chart.note_negative_dropped", lang, n=dropped))
    if not items:
        _empty(sc, lang)
        return sc
    # 最多 8 个扇区：多出来的并入“其他”
    if len(items) > 8:
        head = [it for it in items if not it[2]][:7]
        rest = sum(it[1] for it in items if it not in head)
        items = head + [[t("chart.other", lang), min(rest, BIG), True]]
    total = sum(it[1] for it in items)
    if not (total > 0 and math.isfinite(total)):
        _empty(sc, lang)
        return sc
    colors, ci = [], 0
    for it in items:
        if it[2]:
            colors.append(OTHER_COLOR)
        else:
            colors.append(PALETTE[ci % len(PALETTE)])
            ci += 1
    side = w >= 420
    legend_w = min(220.0, w * 0.42) if side else w - 16
    plot_w = w - legend_w - 16 if side else w
    legend_rows = len(items)
    plot_h = h if side else h - min(h * 0.45, legend_rows * 18 + 8)
    r = max(10.0, min(plot_w, plot_h) / 2 - 10)
    cx, cy = plot_w / 2, plot_h / 2
    r_in = r * 0.58 if donut else 0.0
    a = 0.0
    for (cat, v, _o), color in zip(items, colors):
        frac = v / total
        a1 = a + frac * 2 * math.pi
        tip = "%s\n%s: %s (%s)" % (cat, s["name"], fmt_number(v, lang, 4), fmt_percent(frac, lang))
        if frac >= 0.9999:
            # 整圆不能用一段弧表示，拆成两半
            mid = a + math.pi
            sc.path(_arc(cx, cy, r, r_in, a, mid), color, tip=tip)
            sc.path(_arc(cx, cy, r, r_in, mid, a + 2 * math.pi), color, tip=tip)
        else:
            sc.path(_arc(cx, cy, r, r_in, a, a1), color, SURFACE, 2, tip=tip)
        if frac >= 0.06 and r > 40:
            mid = (a + a1) / 2
            lr = (r + r_in) / 2 if donut else r * 0.66
            sc.text(cx + lr * math.sin(mid), cy - lr * math.cos(mid) + 4, fmt_percent(frac, lang, 0), 11,
                    "#ffffff" if color not in ("#f2a600", "#ee7fac", "#00b894") else TEXT, "middle", weight=600)
        a = a1
    if donut and r_in > 34:
        sc.text(cx, cy - 2, fmt_compact(total, lang), min(22.0, r_in * 0.42), TEXT, "middle", weight=600)
        sc.text(cx, cy + 15, clip_text(s["name"], r_in * 1.7, 10), 10, TEXT2, "middle")
    lx = plot_w + 8 if side else 8
    ly = max(8.0, (h - legend_rows * 18) / 2) if side else plot_h + 4
    for (cat, v, _o), color in zip(items, colors):
        if ly + 14 > h:
            break
        sc.rect(lx, ly + 3, 10, 10, color, rx=2)
        val = "%s · %s" % (fmt_compact(v, lang), fmt_percent(v / total, lang))
        room = legend_w - 22 - text_width(val, 11) - 8
        sc.text(lx + 15, ly + 12, clip_text(cat, max(30.0, room), 11), 11, TEXT)
        sc.text(lx + legend_w - 4, ly + 12, val, 11, TEXT2, "end")
        ly += 18
    sc.desc = t("chart.desc_pie", lang, n=len(items))
    return sc


def chart_scatter(data: dict, opts, lang, w, h) -> Scene:
    """data: {'points': [(x, y, 分组标签或 None)], 'x_label', 'y_label', 'x_time': bool, 'sampled': bool}"""
    sc = Scene(w, h)
    pts = []
    for x, y, g in data["points"]:
        xv = _parse_time(x) if data.get("x_time") else num(x)
        yv = num(y)
        if xv is not None and yv is not None:
            pts.append((xv, yv, g, x))
    if not pts:
        _empty(sc, lang)
        return sc
    groups: dict = {}
    for p in pts:
        groups[p[2]] = groups.get(p[2], 0) + 1
    # 散点图里任意两组颜色都会相邻出现，所以只给前三组分配颜色，其余归入“其他”
    ranked = sorted((g for g in groups if g is not None), key=lambda g: (-groups[g], str(g)))[:3]
    color_of = {g: PALETTE[i] for i, g in enumerate(ranked)}
    has_groups = any(g is not None for g in groups)
    top = 10.0
    if has_groups:
        items = [(color_of[g], str(g)) for g in ranked]
        if len(groups) > len(ranked):
            items.append((OTHER_COLOR, t("chart.other", lang)))
        top += _legend(sc, items, 8, 6, w - 16)
    top += 14.0   # 给纵轴标题留一行
    yt, y_lo, y_hi = nice_ticks(min(p[1] for p in pts), max(p[1] for p in pts), 5 if h > 220 else 3)
    ytf = TickFormat(yt, lang)
    left = min(w * 0.35, max(text_width(ytf(v), 11) for v in yt) + 12)
    bottom = 40.0
    pw, ph = w - left - 16, h - top - bottom
    if pw < 20 or ph < 20:
        _empty(sc, lang)
        return sc
    if data.get("x_time"):
        x_lo, x_hi = min(p[0] for p in pts), max(p[0] for p in pts)
        if x_hi <= x_lo:
            x_lo, x_hi = x_lo - 1, x_hi + 1
        xticks = time_ticks(x_lo, x_hi, int(pw // 84), lang)
    else:
        xt, x_lo, x_hi = nice_ticks(min(p[0] for p in pts), max(p[0] for p in pts), max(2, int(pw // 70)))
        xtf = TickFormat(xt, lang)
        xticks = [(v, xtf(v)) for v in xt]

    def X(v):
        return left + (v - x_lo) / (x_hi - x_lo) * pw

    def Y(v):
        return top + ph - (v - y_lo) / (y_hi - y_lo) * ph
    for tv in yt:
        sc.line(left, Y(tv), left + pw, Y(tv), GRID)
        sc.text(left - 6, Y(tv) + 4, ytf(tv), 11, TEXT2, "end")
    for xv, label in xticks:
        sc.line(X(xv), top, X(xv), top + ph, GRID)
        sc.text(X(xv), top + ph + 15, label, 11, TEXT2, "middle")
    sc.line(left, top + ph, left + pw, top + ph, AXIS)
    sc.line(left, top, left, top + ph, AXIS)
    sc.text(left + pw / 2, h - 6, clip_text(data.get("x_label", ""), pw, 11), 11, TEXT2, "middle")
    sc.text(left, top - 5, clip_text(data.get("y_label", ""), pw, 11), 11, TEXT2)
    xl, yl = data.get("x_label", "x"), data.get("y_label", "y")
    for xv, yv, g, x_raw in pts:
        color = color_of.get(g, OTHER_COLOR if has_groups else PALETTE[0])
        xs = fmt_date(x_raw, lang) if data.get("x_time") else fmt_number(xv, lang, 4)
        tip = "%s: %s\n%s: %s" % (xl, xs, yl, fmt_number(yv, lang, 4))
        if g is not None:
            tip = "%s\n%s" % (g, tip)
        sc.circle(X(xv), Y(yv), 3.5, color, tip, op=0.75, stroke=SURFACE, sw=1)
    if data.get("sampled"):
        sc.notes.append(t("chart.note_sampled", lang, n=len(pts)))
    sc.desc = t("chart.desc_scatter", lang, n=len(pts))
    return sc


def chart_histogram(data: dict, opts, lang, w, h) -> Scene:
    """data: {'bins': [(x0, x1, count)], 'label': 列名}"""
    sc = Scene(w, h)
    bins = [(num(a), num(b), num(c)) for a, b, c in data["bins"]]
    bins = [b for b in bins if None not in b]
    if not bins:
        _empty(sc, lang)
        return sc
    yt, y_lo, y_hi = nice_ticks(0.0, max(b[2] for b in bins), 5 if h > 220 else 3)
    ytf = TickFormat(yt, lang)
    x_lo, x_hi = bins[0][0], bins[-1][1]
    if not x_hi > x_lo:
        x_lo, x_hi = x_lo - 0.5, x_hi + 0.5
    top, bottom = 26.0, 40.0
    left = min(w * 0.35, max(text_width(ytf(v), 11) for v in yt) + 12)
    pw, ph = w - left - 16, h - top - bottom
    if pw < 20 or ph < 20:
        _empty(sc, lang)
        return sc
    sc.text(8, 16, t("chart.count_axis", lang), 11, TEXT2)

    def X(v):
        return left + (v - x_lo) / (x_hi - x_lo) * pw

    def Y(v):
        return top + ph - (v - y_lo) / (y_hi - y_lo) * ph
    for tv in yt:
        sc.line(left, Y(tv), left + pw, Y(tv), GRID)
        sc.text(left - 6, Y(tv) + 4, ytf(tv), 11, TEXT2, "end")
    for a, b, c in bins:
        xa, xb = (X(a), X(b)) if b > a else (left, left + pw)
        gap = 1.0 if xb - xa > 3 else 0.0
        tip = "%s – %s\n%s: %s" % (fmt_number(a, lang, 4), fmt_number(b, lang, 4), t("chart.count_axis", lang),
                                   fmt_number(int(c), lang))
        sc.rect(xa + gap / 2, Y(c), max(xb - xa - gap, 0.5), max(Y(0.0) - Y(c), 0.0), PALETTE[0], tip)
    sc.line(left, Y(0.0), left + pw, Y(0.0), AXIS)
    xt, _a, _b = nice_ticks(x_lo, x_hi, max(2, int(pw // 80)))
    xtf = TickFormat(xt, lang)
    for tv in xt:
        if x_lo - 1e-9 * abs(x_hi - x_lo) <= tv <= x_hi + 1e-9 * abs(x_hi - x_lo):
            sc.line(X(tv), top + ph, X(tv), top + ph + 4, AXIS)
            sc.text(X(tv), top + ph + 17, xtf(tv), 11, TEXT2, "middle")
    sc.text(left + pw / 2, h - 6, clip_text(data.get("label", ""), pw, 11), 11, TEXT2, "middle")
    sc.desc = t("chart.desc_histogram", lang, n=len(bins))
    return sc


def chart_heatmap(frame, opts, lang, w, h) -> Scene:
    sc = Scene(w, h)
    xs, series = frame["cats"], frame["series"]
    if len(frame["dims"]) < 2:
        raise AppError("chart_heatmap_needs_two_dimensions")
    vals = [v for s in series for v in s["values"] if v is not None]
    if not vals or not xs:
        _empty(sc, lang)
        return sc
    v_lo, v_hi = min(vals), max(vals)
    top, bottom = 34.0, 30.0
    left = min(w * 0.35, max(text_width(clip_text(s["name"], 130, 11), 11) for s in series) + 12)
    pw, ph = w - left - 12, h - top - bottom
    if pw < 20 or ph < 20:
        _empty(sc, lang)
        return sc
    cw, ch = pw / len(xs), ph / len(series)

    def color(v):
        if v_hi <= v_lo:
            return SEQUENTIAL[6]
        i = int((v - v_lo) / (v_hi - v_lo) * (len(SEQUENTIAL) - 1) + 0.5)
        return SEQUENTIAL[max(0, min(len(SEQUENTIAL) - 1, i))]
    # 图例：从小到大的色阶
    sc.text(8, 16, fmt_compact(v_lo, lang), 10, TEXT2)
    lx = 8 + text_width(fmt_compact(v_lo, lang), 10) + 6
    for i in range(0, len(SEQUENTIAL), 2):
        sc.rect(lx, 7, 14, 10, SEQUENTIAL[i])
        lx += 14
    sc.text(lx + 6, 16, fmt_compact(v_hi, lang), 10, TEXT2)
    measure = frame["measures"][0]["label"]
    sc.text(w - 8, 16, clip_text(measure, w / 2, 11), 11, TEXT2, "end")
    for j, s in enumerate(series):
        y = top + ch * j
        if ch >= 11 or j % max(1, int(math.ceil(12 / max(ch, 0.01)))) == 0:
            sc.text(left - 6, y + ch / 2 + 4, clip_text(s["name"], left - 10, 11), 11, TEXT2, "end")
        for i, v in enumerate(s["values"]):
            if v is None:
                continue
            c = color(v)
            gap = 1.0 if cw > 4 and ch > 4 else 0.0
            sc.rect(left + cw * i + gap / 2, y + gap / 2, max(cw - gap, 0.5), max(ch - gap, 0.5), c,
                    "%s / %s\n%s: %s" % (xs[i], s["name"], measure, fmt_number(v, lang, 4)), rx=2 if gap else None)
            label = fmt_compact(v, lang)
            if cw >= text_width(label, 10) + 6 and ch >= 16:
                dark = SEQUENTIAL.index(c) >= 6
                sc.text(left + cw * i + cw / 2, y + ch / 2 + 4, label, 10, "#ffffff" if dark else TEXT, "middle")
    _cat_axis_labels(sc, xs, lambda i: left + cw * i + cw / 2, cw, top + ph - 2, bottom)
    sc.desc = t("chart.desc_heatmap", lang, n=len(xs), k=len(series))
    return sc


def chart_kpi(data: dict, opts, lang, w, h) -> Scene:
    """data: {'label', 'value', 'previous'(可选), 'period_label'(可选), 'spark': [数值](可选)}"""
    sc = Scene(w, h)
    v = num(data.get("value"))
    label = data.get("label", "")
    sc.text(14, 24, clip_text(label, w - 28, 13), 13, TEXT2)
    size = max(20.0, min(40.0, h * 0.28, w / 7))
    val = t("chart.no_value", lang) if v is None else \
        fmt_percent(v, lang, 2) if opts.get("format") == "percent" else fmt_compact(v, lang, 1 if abs(v) >= 1000
                                                                                    else 2)
    y = 24 + size + 6
    sc.text(14, y, val, size, TEXT, weight=700)
    prev = num(data.get("previous")) if "previous" in data else None
    if "previous" in data:
        y += 22
        if v is None or prev is None:
            sc.text(14, y, t("chart.kpi_no_compare", lang), 12, TEXT2)
        else:
            diff = v - prev
            arrow = "▲" if diff > 0 else "▼" if diff < 0 else "■"
            if prev != 0:
                change = fmt_percent(abs(diff) / abs(prev), lang)
            else:
                change = fmt_compact(abs(diff), lang)
            prev_s = fmt_percent(prev, lang, 2) if opts.get("format") == "percent" else fmt_compact(prev, lang)
            # 涨跌用箭头 + 文字表达，不用红绿色：指标上涨是好是坏取决于它是什么
            word = t("chart.kpi_up" if diff > 0 else "chart.kpi_down" if diff < 0 else "chart.kpi_flat", lang)
            sc.text(14, y, "%s %s %s" % (arrow, word, change if diff else ""), 13, TEXT, weight=600)
            y += 18
            sc.text(14, y, clip_text(t("chart.kpi_previous", lang, value=prev_s,
                                       period=data.get("period_label", "")), w - 28, 11), 11, TEXT2)
    spark = [num(x) for x in data.get("spark") or []]
    spark = [x for x in spark if x is not None]
    if len(spark) >= 2 and h - y > 44:
        s_lo, s_hi = min(spark), max(spark)
        sy0, sh = y + 14, min(48.0, h - y - 26)
        pts = []
        for i, x in enumerate(spark):
            px = 14 + (w - 28) * i / (len(spark) - 1)
            py = sy0 + sh - ((x - s_lo) / (s_hi - s_lo) * sh if s_hi > s_lo else sh / 2)
            pts.append((px, py))
        sc.path(pts, "none", PALETTE[0], 2)
        sc.circle(pts[-1][0], pts[-1][1], 3.5, PALETTE[0], stroke=SURFACE, sw=1.5)
    sc.desc = "%s: %s" % (label, val)
    return sc


def error_scene(message: str, w: float = 480, h: float = 200) -> dict:
    sc = Scene(max(120.0, w), max(80.0, h), message)
    sc.text(sc.w / 2, sc.h / 2, clip_text(message, sc.w - 24, 12), 12, TEXT2, "middle")
    return sc.to_dict()


def clamp_size(width, height, default_w=640.0, default_h=340.0):
    def one(v, d, lo, hi):
        try:
            f = float(v)
        except (TypeError, ValueError):
            return d
        return d if not math.isfinite(f) else max(lo, min(hi, f))
    return one(width, default_w, 220.0, 2400.0), one(height, default_h, 120.0, 1600.0)


def build_chart(kind: str, payload, opts: dict | None, lang: str, width=None, height=None) -> dict:
    """统一入口。payload 是 build_frame() 的输出，或散点 / 直方图 / 指标卡各自的数据。"""
    opts = opts if isinstance(opts, dict) else {}
    w, h = clamp_size(width, height)
    try:
        if kind == "bar":
            sc = chart_bar(payload, opts, lang, w, h)
        elif kind in ("line", "area"):
            sc = chart_line(payload, opts, lang, w, h, area=kind == "area")
        elif kind in ("pie", "donut"):
            sc = chart_pie(payload, opts, lang, w, h, donut=kind == "donut")
        elif kind == "scatter":
            sc = chart_scatter(payload, opts, lang, w, h)
        elif kind == "histogram":
            sc = chart_histogram(payload, opts, lang, w, h)
        elif kind == "heatmap":
            sc = chart_heatmap(payload, opts, lang, w, h)
        elif kind == "kpi":
            sc = chart_kpi(payload, opts, lang, w, min(h, 220.0))
        else:
            raise AppError("invalid_input", field="chart.type")
        return sc.to_dict()
    except (ChartError, ZeroDivisionError, OverflowError, ValueError) as e:
        return error_scene(t("chart.render_failed", lang) + (" (%s)" % type(e).__name__), w, h)
