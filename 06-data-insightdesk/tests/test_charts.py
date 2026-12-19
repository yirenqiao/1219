"""图表引擎：刻度与比例尺的性质、各类图表在极端数据下的健壮性、SVG 序列化的安全性。"""
import math
import random
import re
import xml.etree.ElementTree as ET

import pytest

from insightdesk import charts
from insightdesk.errors import AppError

LANGS = ("zh", "ja", "en")
NUM = re.compile(r"-?\d+(?:\.\d+)?(?:e[+-]?\d+)?", re.I)


def assert_scene_ok(scene, w=None, h=None):
    """场景里所有数字都是有限的；序列化出的 SVG 是合法 XML，且不含 NaN / Infinity。"""
    assert math.isfinite(scene["w"]) and math.isfinite(scene["h"])
    for e in scene["els"]:
        for k, v in e.items():
            if isinstance(v, float) or (isinstance(v, int) and not isinstance(v, bool)):
                assert math.isfinite(v), (k, v, e)
        if e["k"] == "rect":
            assert e["w"] >= 0 and e["h"] >= 0, e
        if e["k"] == "circle":
            assert e["r"] >= 0
        if e["k"] == "path":
            assert re.fullmatch(r"[MLHVQAZmlhvqaz0-9eE .,+-]*", e["d"]), e["d"]
    svg = charts.scene_to_svg(scene, "t")
    assert "NaN" not in svg and "nan" not in svg.lower().replace("font-family", "") and "Infinity" not in svg and "inf" not in re.sub(r"<title>.*?</title>|<text[^>]*>.*?</text>", "", svg)
    root = ET.fromstring(svg)
    assert root.tag.endswith("svg")
    return svg


def marks(scene, kind):
    return [e for e in scene["els"] if e["k"] == kind and e.get("tip")]


def frame(cats, series, dim_type="text", bucket=None, raw=None):
    return {"cats": [str(c) for c in cats], "raw": list(raw if raw is not None else cats),
            "series": [{"name": n, "values": list(v)} for n, v in series],
            "dim": {"label": "dim", "type": dim_type, "bucket": bucket}, "dims": [{"label": "dim", "type": dim_type}] * (2 if len(series) > 1 else 1),
            "measures": [{"label": "measure"}], "single_measure": True}


# ---------- 刻度 ----------
@pytest.mark.parametrize("lo,hi", [(0, 1), (0, 100), (-5, 5), (3, 3), (0, 0), (-7, -7), (1e-9, 2e-9), (0, 1e12), (-1e300, 1e300), (1e300, 1e300),
                                   (5, 4), (0.1, 0.30000000000000004), (999, 1001), (-0.0, 0.0), (1e-320, 2e-320), (123456789, 123456790),
                                   (float("nan"), 5), (float("-inf"), float("inf")), (-1e308, 1e308), (1e15, 1e15 + 2)])
def test_nice_ticks_properties(lo, hi):
    ticks, t_lo, t_hi = charts.nice_ticks(lo, hi)
    assert len(ticks) >= 2 and all(math.isfinite(t) for t in ticks)
    assert all(b > a for a, b in zip(ticks, ticks[1:]))                  # 严格单调递增
    assert t_lo == ticks[0] and t_hi == ticks[-1] and t_hi > t_lo
    if all(isinstance(x, (int, float)) and math.isfinite(x) and abs(x) <= 1e300 for x in (lo, hi)):
        a, b = min(lo, hi), max(lo, hi)
        assert t_lo <= a + abs(a) * 1e-9 and t_hi >= b - abs(b) * 1e-9   # 覆盖数据范围
    assert len(ticks) <= 60


def test_nice_ticks_random_property():
    rnd = random.Random(1)
    for _ in range(3000):
        mag = 10 ** rnd.uniform(-12, 15)
        a, b = sorted([rnd.uniform(-1, 1) * mag, rnd.uniform(-1, 1) * mag])
        ticks, lo, hi = charts.nice_ticks(a, b, rnd.choice([2, 3, 5, 8]))
        assert lo <= a and hi >= b and all(y > x for x, y in zip(ticks, ticks[1:])) and 2 <= len(ticks) <= 30
        steps = [y - x for x, y in zip(ticks, ticks[1:])]
        assert max(steps) == pytest.approx(min(steps), rel=1e-6)          # 等间距
        base = steps[0] / 10 ** math.floor(math.log10(steps[0]) + 1e-9)
        assert round(base, 6) in (1, 2, 5, 10)                            # 步长是 1 / 2 / 5 × 10^k


@pytest.mark.parametrize("lang", LANGS)
def test_tick_labels_are_distinct(lang):
    for ticks in ([0, 250000, 500000, 750000, 1000000], [1000, 1001, 1002, 1003], [0, 0.0005, 0.001], [1e9, 1.5e9, 2e9],
                  [12340000, 12345000, 12350000], [-2, -1, 0, 1, 2], [0, 1e17, 2e17], [0, 5e-7, 1e-6]):
        f = charts.TickFormat(ticks, lang)
        labels = [f(t) for t in ticks]
        assert len(set(labels)) == len(labels), (lang, labels)
        assert all(len(s) <= 14 for s in labels), labels


def test_time_ticks_monotonic_within_range_and_bounded():
    from datetime import date
    rnd = random.Random(5)
    for _ in range(500):
        a = date(1990, 1, 1).toordinal() + rnd.randint(0, 20000)
        span = rnd.choice([0, 1, 5, 30, 90, 365, 900, 5000, 20000])
        for unit in ("day", "week", "month", "quarter", "year"):
            for lang in LANGS:
                ticks = charts.time_ticks(a, a + span, 8, lang, unit)
                assert 1 <= len(ticks) <= 9, (span, unit, len(ticks))
                xs = [x for x, _ in ticks]
                assert xs == sorted(set(xs)) and all(lbl for _, lbl in ticks)
                if len(ticks) > 1 or span > 400:
                    assert all(a - 1e-6 <= x <= a + span + 1e-6 for x in xs)
    assert charts.time_ticks(1, 3652059, 6, "en")                         # 公元 1 年到 9999 年也不出错
    assert charts.time_ticks(730000.5, 730000.5, 4, "ja")


def test_time_tick_labels_follow_language():
    from datetime import date
    a, b = date(2024, 1, 1).toordinal(), date(2024, 12, 31).toordinal()
    assert [l for _, l in charts.time_ticks(a, b, 13, "en", "month")][:2] == ["Jan", "Feb"]
    assert [l for _, l in charts.time_ticks(a, b, 13, "zh", "month")][:2] == ["1月", "2月"]
    assert [l for _, l in charts.time_ticks(a, b + 400, 4, "ja", "year")] == ["2024年", "2025年", "2026年"]
    assert [l for _, l in charts.time_ticks(a, b, 5, "en", "quarter")] == ["Q1 2024", "Q2 2024", "Q3 2024", "Q4 2024"]


# ---------- 各类图表 ----------
EXTREME_SERIES = [
    [], [None, None], [0, 0, 0], [5], [5, 5, 5], [-3, -3], [-5, 10, -15, 20], [1e300, -1e300, 0], [1e-12, 2e-12], [float("nan"), 1, 2],
    [float("inf"), 1], [1e308, 1e308], [0.1, 0.2, 0.30000000000000004], [10 ** 400, 1], [True, False], ["a", "b"], [1] * 500,
]


@pytest.mark.parametrize("kind", ["bar", "line", "area", "pie", "donut"])
@pytest.mark.parametrize("values", EXTREME_SERIES)
@pytest.mark.parametrize("opts", [{}, {"stacked": True}, {"horizontal": True}])
def test_cartesian_and_pie_survive_extreme_data(kind, values, opts):
    clean = [charts.num(v) for v in values]
    f = frame(["c%d" % i for i in range(len(values))], [("s1", clean), ("s2", list(reversed(clean)))][: 1 if kind in ("pie", "donut") else 2])
    for size in ((640, 340), (220, 120), (2400, 1600), (1, 1), (float("nan"), None), ("abc", -5)):
        scene = charts.build_chart(kind, f, opts, "en", *size)
        assert_scene_ok(scene)


def test_empty_data_shows_a_message_in_each_language():
    for lang, text in (("zh", "没有可显示的数据"), ("ja", "表示できるデータがありません"), ("en", "No data to display")):
        for kind in ("bar", "line", "area", "pie"):
            scene = charts.build_chart(kind, frame([], [("s", [])]), {}, lang)
            assert [e["s"] for e in scene["els"] if e["k"] == "text"] == [text]
        assert text in assert_scene_ok(charts.build_chart("scatter", {"points": []}, {}, lang))
        assert text in assert_scene_ok(charts.build_chart("histogram", {"bins": []}, {}, lang))


def test_bar_chart_geometry():
    f = frame(["a", "b", "c"], [("s", [10, 20, 5])])
    scene = charts.build_chart("bar", f, {}, "en", 600, 300)
    bars = marks(scene, "path")
    assert len(bars) == 3 and [b["tip"] for b in bars] == ["a\ns: 10", "b\ns: 20", "c\ns: 5"]
    assert_scene_ok(scene)
    # 堆叠：每个分类里各段首尾相接、总高度与数值成正比；负值向下堆
    f2 = frame(["a", "b"], [("x", [10, -5]), ("y", [30, -15]), ("z", [None, 20])])
    scene = charts.build_chart("bar", f2, {"stacked": True}, "en", 600, 300)
    rects = marks(scene, "rect")
    assert len(rects) == 5
    a = sorted([r for r in rects if r["tip"].startswith("a")], key=lambda r: -r["y"])
    assert a[0]["h"] * 3 == pytest.approx(a[1]["h"], rel=0.08) and a[0]["y"] == pytest.approx(a[1]["y"] + a[1]["h"], abs=1.5)
    zero_line = next(e for e in scene["els"] if e["k"] == "line" and e["stroke"] == charts.AXIS)
    neg = [r for r in rects if "-" in r["tip"].split(": ")[1]]
    assert all(r["y"] >= zero_line["y1"] - 0.5 for r in neg)              # 负值都画在零线以下
    # 分组：两个序列并排，不重叠
    scene = charts.build_chart("bar", frame(["a"], [("x", [1]), ("y", [2])]), {}, "en", 600, 300)
    xs = sorted(float(NUM.search(b["d"]).group()) for b in marks(scene, "path"))
    assert len(xs) == 2 and xs[1] - xs[0] >= 10


def test_bar_handles_many_categories_and_long_labels():
    cats = ["这是一个非常非常长的分类名称 %d" % i for i in range(300)]
    scene = charts.build_chart("bar", frame(cats, [("s", list(range(300)))]), {}, "zh", 500, 300)
    assert_scene_ok(scene)
    assert len(marks(scene, "path")) == 300
    labels = [e for e in scene["els"] if e["k"] == "text" and e["s"].startswith("这是")]
    assert 0 < len(labels) < 60 and all(len(e["s"]) <= 20 for e in labels)        # 抽稀并截断
    scene = charts.build_chart("bar", frame(cats[:40], [("s", list(range(40)))]), {"horizontal": True}, "zh", 500, 300)
    assert_scene_ok(scene)


def test_line_chart_time_axis_positions_reflect_real_gaps():
    raw = ["2024-01-01", "2024-01-02", "2024-01-10"]
    f = frame(raw, [("s", [1, 2, 3])], dim_type="date", raw=raw)
    scene = charts.build_chart("line", f, {}, "en", 700, 300)
    xs = [e["cx"] for e in marks(scene, "circle")]
    assert xs == sorted(xs) and (xs[2] - xs[1]) == pytest.approx(8 * (xs[1] - xs[0]), rel=0.02)
    # 乱序输入、月 / 季度 / 年 分桶、缺口
    for raw, bucket in ((["2024-03", "2024-01", "2024-02"], "month"), (["2024-Q3", "2023-Q4"], "quarter"), (["2021", "2024", "2019"], "year"),
                        (["2024-01-01 10:30:00", "2024-01-01 22:00:00"], None)):
        f = frame(raw, [("s", [1, None, 3][:len(raw)])], dim_type="period" if bucket else "datetime", bucket=bucket, raw=raw)
        assert_scene_ok(charts.build_chart("line", f, {}, "ja", 700, 300))
    # 解析不了的日期退回等距排列，而不是报错
    f = frame(["x", "2024-13-99", None], [("s", [1, 2, 3])], dim_type="date", raw=["x", "2024-13-99", None])
    assert_scene_ok(charts.build_chart("line", f, {}, "en"))


def test_line_gaps_stacked_area_and_negative_fallback():
    f = frame(list("abcde"), [("s", [1, 2, None, 4, 5])])
    scene = charts.build_chart("line", f, {}, "en")
    lines = [e for e in scene["els"] if e["k"] == "path" and e.get("stroke") == charts.PALETTE[0]]
    assert len(lines) == 2                                                     # 空值把折线断成两段
    f = frame(list("abc"), [("x", [1, 2, 3]), ("y", [3, 2, 1])])
    scene = charts.build_chart("area", f, {"stacked": True}, "en")
    assert_scene_ok(scene) and scene["notes"] == []
    f = frame(list("abc"), [("x", [1, -2, 3]), ("y", [3, 2, 1])])
    scene = charts.build_chart("area", f, {"stacked": True}, "zh")
    assert scene["notes"] and "负值" in scene["notes"][0]


def test_pie_slices_sum_to_full_circle_and_skip_non_positive():
    f = frame(list("abcd"), [("s", [50, 25, 25, 0])])
    f["series"][0]["values"][3] = -10
    scene = charts.build_chart("pie", f, {}, "en", 600, 300)
    slices = marks(scene, "path")
    assert len(slices) == 3 and "(50%)" in slices[0]["tip"] and scene["notes"]
    assert_scene_ok(scene)
    one = charts.build_chart("donut", frame(["only"], [("s", [7])]), {}, "en")
    assert len(marks(one, "path")) == 2 and "(100%)" in marks(one, "path")[0]["tip"]      # 整圆拆成两半画
    many = charts.build_chart("pie", frame(["c%d" % i for i in range(30)], [("s", [i + 1 for i in range(30)])]), {}, "en")
    tips = [m["tip"].split("\n")[0] for m in marks(many, "path")]
    assert len(tips) == 8 and tips[-1] == "Other"
    assert_scene_ok(many)


def test_scatter_histogram_heatmap_kpi_extremes():
    rnd = random.Random(2)
    pts = [(rnd.uniform(-1e6, 1e6), rnd.uniform(0, 1), rnd.choice(["a", "b", "c", "d", "e", None])) for _ in range(500)]
    scene = charts.build_chart("scatter", {"points": pts + [(None, 1, "a"), ("x", 2, "b"), (float("nan"), 1, None)], "x_label": "x", "y_label": "y"}, {}, "en")
    assert len(marks(scene, "circle")) == 500
    assert len({m["fill"] for m in marks(scene, "circle")}) == 4          # 前三组 + “其他”
    assert_scene_ok(scene)
    for pts in ([(1, 1, None)], [(1, 1, None), (1, 1, None)], [(1e300, -1e300, "a"), (-1e300, 1e300, "b")], [(0, 0, "😀<script>")]):
        assert_scene_ok(charts.build_chart("scatter", {"points": pts}, {}, "ja"))
    dates = [("2024-01-0%d" % i, i, None) for i in range(1, 8)] + [("bad", 1, None)]
    assert len(marks(charts.build_chart("scatter", {"points": dates, "x_time": True}, {}, "en"), "circle")) == 7
    for bins in ([(0, 1, 5)], [(0, 0, 5)], [(1, 2, 0), (2, 3, 0)], [(-1e300, 0, 3), (0, 1e300, 4)], [(0, 1, 1e300)], [(0, 1, None)],
                 [(i, i + 1, i * i) for i in range(200)]):
        assert_scene_ok(charts.build_chart("histogram", {"bins": bins, "label": "列"}, {}, "zh"))
    hm = frame(list("abc"), [("r1", [1, None, 3]), ("r2", [5, 5, 5])])
    scene = charts.build_chart("heatmap", hm, {}, "en", 500, 300)
    assert len(marks(scene, "rect")) == 5 and assert_scene_ok(scene)
    same = frame(list("ab"), [("r1", [2, 2]), ("r2", [2, 2])])
    assert_scene_ok(charts.build_chart("heatmap", same, {}, "en"))
    for data in ({"label": "营收", "value": 12345678}, {"label": "x", "value": None}, {"label": "x", "value": 0, "previous": 0},
                 {"label": "x", "value": 5, "previous": None}, {"label": "x", "value": 1e300, "previous": -1e300, "spark": [1, 1, 1]},
                 {"label": "x" * 500, "value": float("nan"), "previous": 3, "spark": [None, "a", 1]}, {"label": "r", "value": 0.0512, "previous": 0.04}):
        for fmt in ({}, {"format": "percent"}):
            assert_scene_ok(charts.build_chart("kpi", data, fmt, "zh", 300, 200))


@pytest.mark.parametrize("lang,expected", [("en", "12.3M"), ("zh", "1,234.6万"), ("ja", "1,234.6万")])
def test_kpi_number_follows_language(lang, expected):
    scene = charts.build_chart("kpi", {"label": "Revenue", "value": 12345678}, {}, lang, 300, 200)
    assert expected in [e["s"] for e in scene["els"] if e["k"] == "text"]


def test_kpi_delta_text_and_direction():
    up = charts.build_chart("kpi", {"label": "x", "value": 120, "previous": 100, "period_label": "p"}, {}, "en", 300, 200)
    texts = " | ".join(e["s"] for e in up["els"] if e["k"] == "text")
    assert "▲ Up 20%" in texts and "Previous period (p): 100" in texts
    down = charts.build_chart("kpi", {"label": "x", "value": 50, "previous": 100}, {}, "ja", 300, 200)
    assert any("▼ 減少 50%" in e["s"] for e in down["els"] if e["k"] == "text")
    flat = charts.build_chart("kpi", {"label": "x", "value": 5, "previous": 5}, {}, "zh", 300, 200)
    assert any("持平" in e["s"] for e in flat["els"] if e["k"] == "text")


def test_random_fuzz_never_emits_bad_numbers():
    rnd = random.Random(99)
    pool = [0, 1, -1, 0.5, 1e-9, 1e9, -1e12, 1e300, None, 3, 7, 42, -0.0, 1e-300, 123456.789]
    for _ in range(400):
        n = rnd.randint(0, 40)
        k = rnd.randint(1, 4)
        f = frame(["c%d" % i for i in range(n)], [("s%d" % j, [rnd.choice(pool) for _ in range(n)]) for j in range(k)])
        kind = rnd.choice(["bar", "line", "area", "pie", "donut", "heatmap"])
        if kind in ("pie", "donut"):
            f["series"] = f["series"][:1]
        if kind == "heatmap":
            f["dims"] = [{"label": "a"}, {"label": "b"}]
        opts = {"stacked": rnd.random() < 0.5, "horizontal": rnd.random() < 0.5}
        assert_scene_ok(charts.build_chart(kind, f, opts, rnd.choice(LANGS), rnd.choice([220, 375, 640, 1200]), rnd.choice([120, 300, 700])))


# ---------- 序列化安全 ----------
XSS = ['<img src=x onerror=window.__xss=1>', '<script>window.__xss=1</script>', '"><svg onload=window.__xss=1>', "javascript:alert(1)",
       "]]><script>1</script>", "&lt;b&gt;", "a\x00b\x1fc", "' onmouseover='alert(1)", "</text><script>x</script>", "\u202e反向"]


@pytest.mark.parametrize("payload", XSS)
def test_user_text_is_escaped_in_svg(payload):
    f = frame([payload, payload + "2"], [(payload, [1, 2]), (payload + "b", [2, 3])])
    for kind in ("bar", "line", "pie", "heatmap"):
        if kind == "pie":
            g = dict(f, series=f["series"][:1])
        else:
            g = f
        scene = charts.build_chart(kind, g, {}, "en")
        svg = charts.scene_to_svg(scene, payload)
        assert "<script" not in svg and "<img" not in svg and "onerror=" not in svg.replace("onerror=window", "X") or "&lt;" in svg
        assert not re.search(r"<(script|img|svg [^>]*onload)", svg[5:], re.I)
        root = ET.fromstring(svg.replace("\x00", "").replace("\x1f", ""))
        tags = {el.tag.split("}")[1] for el in root.iter()}
        assert tags <= {"svg", "title", "rect", "line", "path", "circle", "text"}
        for el in root.iter():
            assert not any(a.lower().startswith("on") or a in ("href", "style") for a in el.attrib), el.attrib


def test_scene_to_svg_only_emits_whitelisted_attributes_even_for_hostile_scenes():
    hostile = {"w": 100, "h": 100, "desc": '"><script>1</script>', "els": [
        {"k": "rect", "x": 1, "y": 1, "w": 5, "h": 5, "fill": '#fff" onload="alert(1)', "tip": "<b>tip</b>", "onclick": "alert(1)"},
        {"k": "text", "x": 1, "y": 1, "s": "<script>x</script>", "size": 10, "fill": "red", "anchor": 'start" onfocus="x'},
        {"k": "path", "d": 'M0 0" onload="x', "fill": "none"},
        {"k": "script", "s": "alert(1)"}, {"k": "foreignObject"}, {"k": "image", "href": "javascript:alert(1)"}]}
    svg = charts.scene_to_svg(hostile, "t")
    root = ET.fromstring(svg)
    for el in root.iter():
        assert el.tag.split("}")[1] in {"svg", "title", "rect", "text", "path"}
        assert not any(a.startswith("on") for a in el.attrib), el.attrib


def test_build_frame_shapes_and_limits():
    cols1 = [{"label": "d", "type": "text", "role": "dimension"}, {"label": "m1", "role": "measure"}, {"label": "m2", "role": "measure"}]
    f = charts.build_frame({"columns": cols1, "rows": [["a", 1, 2], [None, 3, 4], ["a", 9, 9]]}, "en")
    assert f["cats"] == ["a", "(empty)"] and [s["values"] for s in f["series"]] == [[9, 3], [9, 4]]
    cols2 = [{"label": "d", "type": "date", "role": "dimension"}, {"label": "s", "type": "boolean", "role": "dimension"}, {"label": "m", "role": "measure"}]
    f = charts.build_frame({"columns": cols2, "rows": [["2024-01-05", 1, 5], ["2024-01-05", 0, 6], ["2024-01-06", 1, 7]],
                            "other_index": 1, "other_rows": [False, True, False]}, "zh")
    assert f["cats"] == ["2024年1月5日", "2024年1月6日"] and [s["name"] for s in f["series"]] == ["是", "其他"]
    assert f["series"][0]["values"] == [5, 7] and f["series"][1]["values"] == [6, None] and f["series"][1]["other"] is True
    with pytest.raises(AppError) as e:
        charts.build_frame({"columns": cols2, "rows": [["d", "s%d" % i, 1] for i in range(13)]}, "en")
    assert e.value.code == "chart_too_many_series"
    with pytest.raises(AppError) as e:
        charts.build_frame({"columns": cols1[:2], "rows": [[i, 1] for i in range(charts.MAX_CATEGORIES + 1)]}, "en")
    assert e.value.code == "chart_too_many_points"
    with pytest.raises(AppError):
        charts.build_frame({"columns": cols1[:1], "rows": [["a"]]}, "en")
    f0 = charts.build_frame({"columns": cols1[1:], "rows": [[5, 6]]}, "en")
    assert_scene_ok(charts.build_chart("bar", f0, {}, "en"))
    assert_scene_ok(charts.build_chart("bar", charts.build_frame({"columns": cols1[1:], "rows": []}, "en"), {}, "en"))


def test_unknown_chart_type_and_text_helpers():
    with pytest.raises(AppError):
        charts.build_chart("radar", {}, {}, "en")
    assert charts.clip_text("abcdefghij", 30, 11).endswith("…") and charts.clip_text("ab", 300, 11) == "ab"
    assert charts.clip_text("中文中文中文", 1, 11) == "…"
    assert charts.text_width("中文", 10) == 20 and charts.text_width("ab", 10) == pytest.approx(11.2)
    assert charts.num(True) is None and charts.num("5") is None and charts.num(10 ** 400) == 1e300 and charts.num(-0.0) == 0
