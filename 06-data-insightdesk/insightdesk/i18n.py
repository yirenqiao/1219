"""服务端三语文案与本地化格式（接口错误、命令行、图表、报告共用）。

文案表在 messages.py：键 → (中文, 日本語, English)。界面自己的文案在 static/locales.json。
"""
from __future__ import annotations

import locale
import math
import os
import re
import unicodedata

LANGS = ("zh", "ja", "en")
NAMES = {"zh": "中文", "ja": "日本語", "en": "English"}
DEFAULT = "zh"
_PLACEHOLDER = re.compile(r"\{(\w+)\}")
_MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def normalize_lang(value) -> str | None:
    """'zh-CN' / 'ja_JP.UTF-8' / 'EN' → 'zh' / 'ja' / 'en'；不认识的返回 None。"""
    if not isinstance(value, str):
        return None
    v = value.strip().lower().replace("_", "-")
    code = v.split("-")[0].split(".")[0]
    return code if code in LANGS else None


def negotiate(accept_language: str | None, default: str = DEFAULT) -> str:
    """按 Accept-Language（支持 q 值）选择语言。"""
    if not accept_language:
        return default
    best, best_q = None, -1.0
    for i, part in enumerate(accept_language.split(",")[:20]):
        piece = part.strip().split(";")
        q = 1.0
        for p in piece[1:]:
            p = p.strip()
            if p.startswith("q="):
                try:
                    q = float(p[2:])
                except ValueError:
                    q = 0.0
        code = normalize_lang(piece[0])
        if code and q > 0 and q > best_q:
            best, best_q = code, q
    return best or default


def system_lang(explicit: str | None = None, env=None) -> str:
    """命令行的语言：--lang > INSIGHTDESK_LANG > 系统区域设置 > 中文。"""
    env = os.environ if env is None else env
    for cand in (explicit, env.get("INSIGHTDESK_LANG")):
        code = normalize_lang(cand)
        if code:
            return code
    for var in ("LC_ALL", "LC_MESSAGES", "LANG"):
        code = normalize_lang(env.get(var))
        if code:
            return code
    try:
        code = normalize_lang(locale.getlocale()[0] or "")
        if code:
            return code
    except (ValueError, TypeError):
        pass
    return DEFAULT


def t(key: str, lang: str = DEFAULT, **params) -> str:
    from .messages import M
    entry = M.get(key)
    if entry is None:
        return key
    text = entry[LANGS.index(lang) if lang in LANGS else 0]
    if not params:
        return text
    return _PLACEHOLDER.sub(lambda m: str(params.get(m.group(1), "")), text)


# ---------- 数字 ----------
def _trim(s: str) -> str:
    if "." in s:
        s = s.rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


def fmt_number(v, lang: str = DEFAULT, max_decimals: int = 2) -> str:
    """完整数字：千分位分组，小数最多 max_decimals 位；过大 / 过小用科学计数法。"""
    if v is None:
        return "–"
    if isinstance(v, bool):
        return str(int(v))
    if isinstance(v, int):
        return "{:,}".format(v) if abs(v) < 10 ** 18 else "%.3e" % v
    if not isinstance(v, float):
        return str(v)
    if v != v or v in (float("inf"), float("-inf")):
        return "–"
    a = abs(v)
    if a >= 1e15 or (a != 0 and a < 10 ** -(max_decimals + 2)):
        return "%.3g" % v
    s = "{:,.{d}f}".format(v, d=max_decimals)
    return _trim(s)


_UNITS = {
    "en": [(1e12, "T"), (1e9, "B"), (1e6, "M"), (1e3, "K")],
    "zh": [(1e12, "万亿"), (1e8, "亿"), (1e4, "万")],
    "ja": [(1e12, "兆"), (1e8, "億"), (1e4, "万")],
}


def compact_unit(max_abs: float, lang: str):
    """为某个量级选择缩写单位，返回 (除数, 后缀)。"""
    for div, suffix in _UNITS.get(lang, _UNITS["en"]):
        if max_abs >= div:
            return div, suffix
    return 1.0, ""


def fmt_compact(v, lang: str = DEFAULT, decimals: int = 1, unit=None) -> str:
    """缩写数字：英文 12.3M，中文 1234.6万，日文 1234.6万 / 1.2億。"""
    if v is None or isinstance(v, bool) or not isinstance(v, (int, float)):
        return "–" if v is None else str(v)
    if v != v or v in (float("inf"), float("-inf")):
        return "–"
    a = abs(v)
    if a >= 1e16:
        return "%.2e" % v
    div, suffix = unit if unit is not None else compact_unit(a, lang)
    x = v / div
    if suffix == "" and a != 0 and a < 0.01:
        return "%.2g" % v
    s = "{:,.{d}f}".format(x, d=max(0, min(6, decimals)))
    return _trim(s) + suffix


def fmt_percent(v, lang: str = DEFAULT, decimals: int = 1) -> str:
    if v is None or not isinstance(v, (int, float)) or v != v or abs(v) == float("inf"):
        return "–"
    return _trim("{:,.{d}f}".format(v * 100, d=decimals)) + "%"


# ---------- 日期 ----------
def fmt_date(value, lang: str = DEFAULT, style: str = "full") -> str:
    """ISO 日期 / 月份（YYYY-MM）/ 季度（YYYY-Qn）/ 年份 → 本地化写法。style='short' 时省略年份。"""
    s = str(value)
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?", s)
    if m:
        y, mo, d = int(m[1]), int(m[2]), int(m[3])
        if not 1 <= mo <= 12:
            return s
        tm = " %s:%s" % (m[4], m[5]) if m[4] and (m[4], m[5]) != ("00", "00") else ""
        if lang == "en":
            base = "%s %d" % (_MONTHS_EN[mo - 1], d)
            return (base if style == "short" else "%s, %d" % (base, y)) + tm
        base = "%d月%d日" % (mo, d)
        return (base if style == "short" else "%d年%s" % (y, base)) + tm
    m = re.match(r"^(\d{4})-(\d{2})$", s)
    if m and 1 <= int(m[2]) <= 12:
        y, mo = int(m[1]), int(m[2])
        if lang == "en":
            return _MONTHS_EN[mo - 1] if style == "short" else "%s %d" % (_MONTHS_EN[mo - 1], y)
        return "%d月" % mo if style == "short" else "%d年%d月" % (y, mo)
    m = re.match(r"^(\d{4})-Q([1-4])$", s)
    if m:
        return "Q%s %s" % (m[2], m[1]) if lang == "en" else "%s年Q%s" % (m[1], m[2])
    m = re.match(r"^(\d{4})$", s)
    if m:
        return s if lang == "en" else s + "年"
    return s


def fmt_timestamp(iso_utc: str, lang: str = DEFAULT, tzname: str = "UTC") -> str:
    """把 'YYYY-MM-DDTHH:MM:SSZ' 换算到指定时区并本地化。"""
    from datetime import datetime, timezone
    try:
        dt = datetime.strptime(iso_utc, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        try:
            from zoneinfo import ZoneInfo
            dt = dt.astimezone(ZoneInfo(tzname))
        except Exception:
            tzname = "UTC"
        return "%s %s" % (fmt_date(dt.strftime("%Y-%m-%d %H:%M"), lang), tzname)
    except (ValueError, TypeError):
        return str(iso_utc)


def display_width(s: str) -> int:
    """终端显示宽度：中日文全角字符占两格。"""
    return sum(2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1 for ch in s)


def is_finite(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)
