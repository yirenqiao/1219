"""三语完整性：每个键三种语言齐全、占位符一致；代码里用到的键都存在；语言协商与本地化格式。"""
import glob
import json
import os
import re

import pytest

from insightdesk import i18n, profile, query
from insightdesk.messages import M

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PKG = os.path.join(ROOT, "insightdesk")
STATIC = os.path.join(PKG, "static")
PLACEHOLDER = re.compile(r"\{(\w+)\}")


def ui_table():
    with open(os.path.join(STATIC, "locales.json"), encoding="utf-8") as f:
        return json.load(f)


@pytest.mark.parametrize("name,table", [("server", M), ("ui", ui_table())])
def test_every_key_has_three_nonempty_translations_with_same_placeholders(name, table):
    assert len(table) > 100
    for key, entry in table.items():
        assert len(entry) == 3, key
        sets = []
        for text in entry:
            assert isinstance(text, str) and text.strip(), "%s 有空的译文" % key
            sets.append(sorted(set(PLACEHOLDER.findall(text))))
        assert sets[0] == sets[1] == sets[2], "%s 三种语言的占位符不一致：%r" % (key, sets)


def test_translations_are_actually_translated():
    """中文和日文里不应整句照搬英文（品牌名、纯符号等少数键除外）。"""
    same = [k for k, (zh, ja, en) in list(M.items()) + list(ui_table().items())
            if (zh == en or ja == en) and re.search(r"[A-Za-z]{4,}", en) and not re.fullmatch(r"[\W\dA-Z{}a-z·]*\{.*", en)
            and k not in ("import.file_info", "report.relative")]
    assert same == [], same


def _python_keys():
    keys = set()
    for path in glob.glob(os.path.join(PKG, "*.py")):
        if path.endswith("messages.py"):
            continue
        src = open(path, encoding="utf-8").read()
        for m in re.finditer(r'(?<![\w.])t\(\s*"([\w.]+)"', src):
            if not m.group(1).endswith("."):
                keys.add(m.group(1))
        for m in re.finditer(r'AppError\(\s*"(\w+)"', src):
            keys.add("err." + m.group(1))
        if path.endswith("cli.py"):
            for m in re.finditer(r'(?<![\w.])T\(\s*"(\w+)"', src):
                keys.add("cli." + m.group(1))
        # 写在条件表达式里的键：t("a" if x else "b", lang)
        for m in re.finditer(r'(?<![\w.])t\(((?:"[\w.]+"|[^,()"])+?),\s*(?:self\.)?lang', src):
            for k in re.findall(r'"([\w.]+)"', m.group(1)):
                if "." in k and not k.endswith("."):
                    keys.add(k)
    # 动态拼接的键：逐个枚举
    keys |= {"agg." + a for a in query.AGGS} | {"aggname." + a for a in query.NUMERIC_AGGS}
    keys |= {"bucket." + b for b in query.BUCKETS} | {"unit." + u for u in query.UNITS}
    keys |= {"type." + x for x in ("integer", "real", "boolean", "date", "datetime", "text")}
    keys |= {"role." + r for r in ("admin", "editor", "viewer")} | {"relmode." + r for r in ("last", "this", "previous")}
    src = open(profile.__file__, encoding="utf-8").read()
    keys |= {"quality." + c for c in re.findall(r'"code": "(\w+)"', src)}
    return keys


def test_every_key_used_in_python_exists():
    missing = sorted(k for k in _python_keys() if k not in M)
    assert missing == []


JS_DYNAMIC = {
    "admin.tab_": ["users", "audit", "storage", "settings", "deliveries"],
    "datasets.tab_": ["preview", "profile", "columns", "settings"],
    "agg.": list(query.AGGS), "bucket.": list(query.BUCKETS), "unit.": list(query.UNITS),
    "relmode.": ["last", "this", "previous"],
    "charttype.": ["bar", "line", "area", "pie", "donut", "scatter", "histogram", "heatmap", "kpi", "table", "pivot"],
    "dash.preset_": ["custom", "last7", "last30", "this_month", "prev_month", "this_year"],
    "filterkind.": ["select", "text", "date_range", "number_range"],
    "freq.": ["daily", "weekly", "monthly"],
    "import.delim_": ["comma", "tab", "semicolon", "pipe"],
    "import.err_": ["short_row", "long_row", "bad_value"],
    "import.hint_": ["create", "append", "replace"],
    "import.json_mode_": ["array", "lines", "wrapped"],
    "import.warn_": ["columns_ignored", "columns_missing", "json_extra_keys"],
    "op.": list(query.OPS),
    "role.": ["admin", "editor", "viewer"], "sql.ptype_": ["text", "number", "date"],
    "state.": ["ok", "firing", "error", "unknown", "partial"],
    "type.": ["integer", "real", "boolean", "date", "datetime", "text"],
    "vis.": ["private", "viewer", "editor"], "weekday.": [str(i) for i in range(7)],
    "quality.": re.findall(r'"code": "(\w+)"', open(profile.__file__, encoding="utf-8").read()),
}


def test_every_key_used_in_javascript_and_html_exists():
    table = ui_table()
    namespaces = {k.split(".")[0] for k in table}
    used, dynamic = set(), set()
    for path in glob.glob(os.path.join(STATIC, "*.js")) + glob.glob(os.path.join(STATIC, "*.html")):
        src = open(path, encoding="utf-8").read()
        for m in re.finditer(r"""(?<![\w.$])t\(\s*'([\w.]+)'""", src):
            (dynamic if m.group(1)[-1] in "._" else used).add(m.group(1))
        for m in re.finditer(r'data-i18n(?:-aria-label)?="([\w.]+)"', src):
            used.add(m.group(1))
        # 任何长得像文案键的字符串字面量（覆盖三元表达式、键数组等写法）
        for m in re.finditer(r"'([a-z]+\.[a-z0-9_]+)'", src):
            if m.group(1).split(".")[0] in namespaces and not m.group(1).endswith("_"):
                used.add(m.group(1))
    assert sorted(k for k in used if k not in table) == []
    assert dynamic <= set(JS_DYNAMIC), "有未在测试里登记的动态键前缀：%r" % (dynamic - set(JS_DYNAMIC))
    for prefix, members in JS_DYNAMIC.items():
        for mname in members:
            assert prefix + mname in table, prefix + mname
    # 数据质量提示的代码来自服务端，界面必须都认识
    src = open(profile.__file__, encoding="utf-8").read()
    for code in re.findall(r'"code": "(\w+)"', src):
        assert "quality." + code in table


def test_no_unused_ui_keys():
    """文案表里不留没人用的键（否则会越攒越多，译文也没人维护）。"""
    table = ui_table()
    blob = "".join(open(p, encoding="utf-8").read() for p in
                   glob.glob(os.path.join(STATIC, "*.js")) + glob.glob(os.path.join(STATIC, "*.html")))
    dyn = {p + m for p, ms in JS_DYNAMIC.items() for m in ms}
    unused = [k for k in table if k not in dyn and ("'" + k + "'") not in blob and ('"' + k + '"') not in blob]
    assert unused == []


def test_negotiate_accept_language():
    assert i18n.negotiate("ja,en;q=0.8") == "ja"
    assert i18n.negotiate("fr-FR,zh-CN;q=0.9,en;q=0.5") == "zh"
    assert i18n.negotiate("en;q=0.2, ja;q=0.9") == "ja"
    assert i18n.negotiate("fr, de") == "zh"
    assert i18n.negotiate(None) == "zh"
    assert i18n.negotiate("en;q=0, ja") == "ja"
    assert i18n.negotiate("x" * 5000 + ",,,;;;q=abc") == "zh"


def test_system_lang_precedence():
    assert i18n.system_lang("ja", {"INSIGHTDESK_LANG": "en"}) == "ja"
    assert i18n.system_lang(None, {"INSIGHTDESK_LANG": "en", "LANG": "ja_JP.UTF-8"}) == "en"
    assert i18n.system_lang(None, {"LANG": "ja_JP.UTF-8"}) == "ja"
    assert i18n.system_lang(None, {"LC_ALL": "zh_CN.UTF-8", "LANG": "en_US.UTF-8"}) == "zh"
    assert i18n.system_lang("xx", {"INSIGHTDESK_LANG": "??"}) in i18n.LANGS


def test_number_and_date_formats_follow_language():
    assert i18n.fmt_compact(12345678, "en") == "12.3M"
    assert i18n.fmt_compact(12345678, "zh") == "1,234.6万"
    assert i18n.fmt_compact(123456789, "ja") == "1.2億"
    assert i18n.fmt_compact(999, "zh") == "999"
    assert i18n.fmt_compact(-2500, "en") == "-2.5K"
    assert i18n.fmt_number(1234567.891, "en") == "1,234,567.89"
    assert i18n.fmt_number(0.5, "ja") == "0.5"
    assert i18n.fmt_number(None, "en") == "–"
    assert i18n.fmt_number(float("nan"), "en") == "–"
    assert i18n.fmt_percent(0.1234, "en") == "12.3%"
    assert i18n.fmt_date("2024-01-05", "en") == "Jan 5, 2024"
    assert i18n.fmt_date("2024-01-05", "zh") == "2024年1月5日"
    assert i18n.fmt_date("2024-01-05", "ja", "short") == "1月5日"
    assert i18n.fmt_date("2024-03", "en") == "Mar 2024"
    assert i18n.fmt_date("2024-03", "ja") == "2024年3月"
    assert i18n.fmt_date("2024-Q2", "en") == "Q2 2024"
    assert i18n.fmt_date("2024-Q2", "zh") == "2024年Q2"
    assert i18n.fmt_date("2024", "ja") == "2024年"
    assert i18n.fmt_date("garbage", "en") == "garbage"
    assert i18n.fmt_date("2024-13-45", "en") == "2024-13-45"


def test_t_falls_back_to_key_and_fills_placeholders():
    assert i18n.t("no.such.key", "en") == "no.such.key"
    assert i18n.t("err.weak_password", "en", min=10) == "Passwords must be at least 10 characters long"
    assert "10" in i18n.t("err.weak_password", "ja", min=10)
    assert i18n.t("err.not_found", "xx") == M["err.not_found"][0]
