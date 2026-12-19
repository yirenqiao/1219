"""列类型推断与取值解析。

逻辑类型共六种：integer / real / boolean / date / datetime / text。
存储约定：boolean 存 0/1，date 存 'YYYY-MM-DD'，datetime 存 'YYYY-MM-DD HH:MM:SS'（带时区偏移的会先换算成 UTC）。
所有解析函数在无法解析时抛出 ValueError，由导入器记入“错误行报告”。
"""
from __future__ import annotations

import re
import unicodedata
from datetime import date, datetime, timedelta, timezone

TYPES = ("integer", "real", "boolean", "date", "datetime", "text")

# 在非文本列里被当作“缺失值”的记号（文本列保持原样，避免把 "NA" 这种真实取值吃掉）
NULL_TOKENS = frozenset(["", "null", "NULL", "Null", "NA", "N/A", "n/a", "NaN", "nan", "#N/A", "None", "none", "-", "—"])

INT64_MAX = 2 ** 63 - 1
_CURRENCY = "¥￥$€£₩"
_CURRENCY_SUFFIX = ("元", "円", "圆")
_INT_RE = re.compile(r"^[+-]?\d+$")
_INT_GROUP_RE = re.compile(r"^[+-]?\d{1,3}(,\d{3})+$")
_REAL_RE = re.compile(r"^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$")
_REAL_GROUP_RE = re.compile(r"^[+-]?\d{1,3}(,\d{3})+(\.\d*)?$")

TRUE_WORDS = frozenset(["true", "t", "yes", "y", "是", "真", "对", "はい", "○", "〇", "✓", "✔", "on"])
FALSE_WORDS = frozenset(["false", "f", "no", "n", "否", "假", "错", "いいえ", "×", "✗", "✘", "off"])


def _normalize(s: str) -> str:
    """去掉首尾空白；含非 ASCII 字符时做 NFKC 归一化（全角数字、全角符号 → 半角）。"""
    s = s.strip()
    if not s.isascii():
        s = unicodedata.normalize("NFKC", s).strip()
    return s


def _strip_number_decor(s: str):
    """剥掉货币符号、括号负数、百分号。返回 (纯数字串, 是否负, 是否百分比)。"""
    neg = False
    pct = False
    if len(s) > 2 and s[0] == "(" and s[-1] == ")":  # 会计格式的负数 (1,234)
        neg = True
        s = s[1:-1].strip()
    # 注意：空串 in "任何字符串" 恒为真，所以必须先判断长度
    if len(s) >= 2 and s[0] in "+-" and s[1] in _CURRENCY:  # -$5
        s = s[0] + s[2:].lstrip()
    if s and s[0] in _CURRENCY:
        s = s[1:].lstrip()
    for suf in _CURRENCY_SUFFIX:
        if s.endswith(suf):
            s = s[: -len(suf)].rstrip()
            break
    if s.endswith("%"):
        pct = True
        s = s[:-1].rstrip()
    return s, neg, pct


def parse_integer(value) -> int:
    """解析整数：支持千分位、货币符号、括号负数、全角数字。超出 64 位范围视为失败。"""
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, int):
        v = value
    elif isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")) or value != int(value):
            raise ValueError("not an integer")
        v = int(value)
    else:
        s = value
        try:
            if "_" in s:
                raise ValueError
            v = int(s)
        except ValueError:
            s, neg, pct = _strip_number_decor(_normalize(str(value)))
            if pct:
                raise ValueError("not an integer") from None
            if _INT_RE.match(s):
                v = int(s)
            elif _INT_GROUP_RE.match(s):
                v = int(s.replace(",", ""))
            elif "e" not in s.lower() and _REAL_RE.match(s) and float(s) == int(float(s)):
                v = int(float(s))  # "12.0" 可以当整数
            else:
                raise ValueError("not an integer") from None
            if neg:
                v = -v
    if not -INT64_MAX - 1 <= v <= INT64_MAX:
        raise ValueError("integer out of range")
    return v


def parse_real(value) -> float:
    """解析实数：支持千分位、科学计数法、货币符号、百分号（12.5% → 0.125）。NaN / Infinity 视为失败。"""
    if isinstance(value, bool):
        return float(value)
    if isinstance(value, (int, float)):
        v = float(value)
    else:
        s = value
        try:
            if "_" in s or "n" in s or "N" in s or "i" in s or "I" in s:  # 排除 1_000、nan、inf
                raise ValueError
            v = float(s)
        except (ValueError, OverflowError):
            s, neg, pct = _strip_number_decor(_normalize(str(value)))
            if _REAL_RE.match(s):
                v = float(s)
            elif _REAL_GROUP_RE.match(s) or _INT_GROUP_RE.match(s):
                v = float(s.replace(",", ""))
            else:
                raise ValueError("not a number") from None
            if neg:
                v = -v
            if pct:
                v = v / 100.0
    if v != v or v in (float("inf"), float("-inf")):
        raise ValueError("not a finite number")
    return v


def parse_boolean(value) -> int:
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, (int, float)):
        if value in (0, 1):
            return int(value)
        raise ValueError("not a boolean")
    s = _normalize(str(value)).lower()
    if s in TRUE_WORDS or s == "1":
        return 1
    if s in FALSE_WORDS or s == "0":
        return 0
    raise ValueError("not a boolean")


# ---------- 日期 ----------
_MONTHS = {m: i + 1 for i, m in enumerate(
    ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"])}
_MONTHS.update({m: i + 1 for i, m in enumerate(
    ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october",
     "november", "december"])})
_MONTHS["sept"] = 9
# 日本年号：起始年份减一（令和元年 = 2019）
_ERAS = {"令和": 2018, "平成": 1988, "昭和": 1925, "大正": 1911, "明治": 1867,
         "R": 2018, "H": 1988, "S": 1925}

_D_YMD = re.compile(r"^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$")
_D_CJK = re.compile(r"^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?$")
_D_ERA = re.compile(r"^(令和|平成|昭和|大正|明治)\s*(元|\d{1,2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?$")
_D_ERA_SHORT = re.compile(r"^([RHS])(\d{1,2})[./](\d{1,2})[./](\d{1,2})$")
_D_XXY = re.compile(r"^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$")
_D_MON_D_Y = re.compile(r"^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$")
_D_D_MON_Y = re.compile(r"^(\d{1,2})(?:st|nd|rd|th)?[\s-]+([A-Za-z]{3,9})\.?,?[\s-]+(\d{4})$")
_D_COMPACT = re.compile(r"^(\d{4})(\d{2})(\d{2})$")
_T_RE = re.compile(
    r"^(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?\s*(am|pm|AM|PM|上午|下午|午前|午後)?\s*(Z|[+-]\d{2}:?\d{2})?$")
_T_CJK = re.compile(r"^(上午|下午|午前|午後)?\s*(\d{1,2})\s*[时時点]\s*(?:(\d{1,2})\s*分)?\s*(?:(\d{1,2})\s*秒)?$")
_T_PREFIX = re.compile(r"^(上午|下午|午前|午後)\s*(\d{1,2}:\d{2}(?::\d{2})?)$")


def _mk_date(y: int, m: int, d: int) -> date:
    if not 1 <= y <= 9999:
        raise ValueError("year out of range")
    return date(y, m, d)  # 非法日期（2 月 30 日等）在这里抛 ValueError


def _parse_date_part(s: str, order: str = "mdy", compact: bool = False) -> date:
    m = _D_YMD.match(s)
    if m:
        return _mk_date(int(m[1]), int(m[2]), int(m[3]))
    m = _D_CJK.match(s)
    if m:
        return _mk_date(int(m[1]), int(m[2]), int(m[3]))
    m = _D_XXY.match(s)
    if m:
        a, b, y = int(m[1]), int(m[2]), int(m[3])
        if order == "dmy":
            return _mk_date(y, b, a)
        return _mk_date(y, a, b)
    m = _D_MON_D_Y.match(s)
    if m and m[1].lower() in _MONTHS:
        return _mk_date(int(m[3]), _MONTHS[m[1].lower()], int(m[2]))
    m = _D_D_MON_Y.match(s)
    if m and m[2].lower() in _MONTHS:
        return _mk_date(int(m[3]), _MONTHS[m[2].lower()], int(m[1]))
    m = _D_ERA.match(s)
    if m:
        n = 1 if m[2] == "元" else int(m[2])
        return _mk_date(_ERAS[m[1]] + n, int(m[3]), int(m[4]))
    m = _D_ERA_SHORT.match(s)
    if m:
        return _mk_date(_ERAS[m[1]] + int(m[2]), int(m[3]), int(m[4]))
    if compact:
        m = _D_COMPACT.match(s)
        if m:
            return _mk_date(int(m[1]), int(m[2]), int(m[3]))
    raise ValueError("not a date")


def _parse_time_part(s: str):
    """返回 (时, 分, 秒, 相对 UTC 的偏移分钟数或 None)。"""
    s = s.strip()
    m = _T_PREFIX.match(s)
    if m:
        s = m[2] + (" am" if m[1] in ("上午", "午前") else " pm")
    m = _T_RE.match(s)
    if m:
        h, mi, sec = int(m[1]), int(m[2]), int(m[3] or 0)
        ap = (m[4] or "").lower()
        if ap:
            if not 1 <= h <= 12:
                raise ValueError("bad hour")
            pm = ap in ("pm", "下午", "午後")
            h = (h % 12) + (12 if pm else 0)
        off = None
        if m[5]:
            if m[5] == "Z":
                off = 0
            else:
                z = m[5].replace(":", "")
                off = (int(z[1:3]) * 60 + int(z[3:5])) * (1 if z[0] == "+" else -1)
    else:
        m = _T_CJK.match(s)
        if not m:
            raise ValueError("not a time")
        h, mi, sec = int(m[2]), int(m[3] or 0), int(m[4] or 0)
        if m[1]:
            if not 0 <= h <= 12:
                raise ValueError("bad hour")
            h = (h % 12) + (12 if m[1] in ("下午", "午後") else 0)
        off = None
    if not (0 <= h <= 23 and 0 <= mi <= 59 and 0 <= sec <= 59):
        raise ValueError("bad time")
    return h, mi, sec, off


def parse_date(value, order: str = "mdy") -> str:
    """解析日期，返回 'YYYY-MM-DD'。带时间部分的值也接受（丢弃时间）。显式指定为日期时接受 YYYYMMDD。"""
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    s = value if isinstance(value, str) else str(value)
    if len(s) == 10 and s[4] == "-" and s[7] == "-":
        try:
            date.fromisoformat(s)
            return s
        except ValueError:
            pass
    s = _normalize(s)
    try:
        return _parse_date_part(s, order, compact=True).isoformat()
    except ValueError:
        return parse_datetime(s, order)[:10]


def parse_datetime(value, order: str = "mdy") -> str:
    """解析日期时间，返回 'YYYY-MM-DD HH:MM:SS'。只有日期时补 00:00:00；带时区偏移时换算成 UTC。"""
    if isinstance(value, datetime):
        dt = value
        if dt.tzinfo is not None:
            dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
        return dt.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(value, date):
        return value.isoformat() + " 00:00:00"
    s = value if isinstance(value, str) else str(value)
    if len(s) == 19 and s[4] == "-" and s[7] == "-" and s[13] == ":" and s[16] == ":" and s[10] in " T":
        try:
            datetime.fromisoformat(s)
            return s if s[10] == " " else s[:10] + " " + s[11:]
        except ValueError:
            pass
    s = _normalize(s)
    # 把日期与时间拆开：ISO 的 T、空格，或“日”之后
    dpart, tpart = s, ""
    m = re.match(r"^(\d{4}-\d{1,2}-\d{1,2})[T ](.+)$", s)
    if m:
        dpart, tpart = m[1], m[2]
    else:
        m = re.match(r"^(.*?日)\s*(.+)$", s)
        if m:
            dpart, tpart = m[1], m[2]
        else:
            # 从左到右找第一个能让两边都成立的空格（"Jan 5, 2024 3:00 PM"）
            for i, ch in enumerate(s):
                if ch in " T" and i > 5:
                    try:
                        _parse_date_part(s[:i].strip(), order)
                        _parse_time_part(s[i + 1:])
                    except ValueError:
                        continue
                    dpart, tpart = s[:i].strip(), s[i + 1:]
                    break
    d = _parse_date_part(dpart, order)
    if not tpart:
        return d.isoformat() + " 00:00:00"
    h, mi, sec, off = _parse_time_part(tpart)
    dt = datetime(d.year, d.month, d.day, h, mi, sec)
    if off:
        try:
            dt = dt - timedelta(minutes=off)
        except OverflowError:
            raise ValueError("datetime out of range") from None
    return dt.strftime("%Y-%m-%d %H:%M:%S")


def converter(type_name: str, order: str = "mdy"):
    """返回某种类型的“字符串 → 存储值”函数（text 原样返回）。"""
    if type_name == "integer":
        return parse_integer
    if type_name == "real":
        return parse_real
    if type_name == "boolean":
        return parse_boolean
    if type_name == "date":
        return (lambda v: parse_date(v, order)) if order != "mdy" else parse_date
    if type_name == "datetime":
        return (lambda v: parse_datetime(v, order)) if order != "mdy" else parse_datetime
    if type_name == "text":
        return lambda v: v if isinstance(v, str) else str(v)
    raise ValueError("unknown type: %r" % (type_name,))


# ---------- 推断 ----------
def _looks_like_code(s: str) -> bool:
    """以 0 开头的多位数字（邮编、工号）或带 + 的长号码不应被当成数字。"""
    t = s.strip()
    if t[:1] in "+-":
        if t[0] == "+" and len(t) >= 9 and t[1:].isdigit():
            return True
        t = t[1:]
    return len(t) > 1 and t[0] == "0" and t[1:2].isdigit()


def detect_date_order(values) -> str:
    """对 1/2/2024 这类写法判断是 月/日/年 还是 日/月/年：出现大于 12 的一段就能确定，否则默认 mdy。"""
    for v in values:
        m = _D_XXY.match(_normalize(str(v)).split(" ")[0]) if v else None
        if m:
            if int(m[1]) > 12:
                return "dmy"
            if int(m[2]) > 12:
                return "mdy"
    return "mdy"


def infer_type(values, sample_limit: int = 20000):
    """根据样本推断列类型，返回 (类型, 日期顺序)。

    规则是“全部非缺失值都能解析才算”，否则回落到 text——宁可保守，也不悄悄丢数据。
    只含 0/1 的列判为 integer 而不是 boolean。
    """
    vals = []
    for v in values:
        if v is None:
            continue
        if not isinstance(v, str):
            v = "true" if v is True else "false" if v is False else str(v)
        s = v.strip()
        if s in NULL_TOKENS:
            continue
        vals.append(s)
        if len(vals) >= sample_limit:
            break
    if not vals:
        return "text", "mdy"

    def all_ok(fn):
        try:
            for s in vals:
                fn(s)
        except (ValueError, OverflowError):
            return False
        return True

    if not any(_looks_like_code(s) for s in vals):
        def strict_int(s):  # 推断时 "12.0" 不算整数，避免后面出现 12.5 时整列报错
            if "." in s:
                raise ValueError
            parse_integer(s)

        if all_ok(strict_int):
            return "integer", "mdy"
        if all_ok(parse_real):
            return "real", "mdy"
    if all(_normalize(s).lower() in TRUE_WORDS or _normalize(s).lower() in FALSE_WORDS for s in vals):
        return "boolean", "mdy"
    order = detect_date_order(vals)

    def date_only(s):
        _parse_date_part(_normalize(s), order)

    if all_ok(date_only):
        return "date", order
    if all_ok(lambda s: parse_datetime(s, order)):
        return "datetime", order
    return "text", "mdy"


def classify_value(v) -> str:
    """单个字符串看起来像什么类型（数据质量检查“文本列里大部分是数字”时使用）。"""
    s = v.strip() if isinstance(v, str) else str(v)
    if s == "":
        return "empty"
    for name, fn in (("integer", parse_integer), ("real", parse_real)):
        if _looks_like_code(s):
            break
        try:
            fn(s)
            return name
        except (ValueError, OverflowError):
            pass
    try:
        _parse_date_part(_normalize(s))
        return "date"
    except ValueError:
        pass
    return "text"
