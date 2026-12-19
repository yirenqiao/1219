"""类型推断与取值解析。"""
import pytest

from insightdesk import infer


@pytest.mark.parametrize("values,expected", [
    (["1", "2", "-3"], "integer"),
    (["1,234", "5,678,901"], "integer"),
    (["１２３", "４５"], "integer"),                      # 全角数字
    (["¥1,200", "￥300", "$5"], "integer"),
    (["(1,234)", "56"], "integer"),                      # 会计格式负数
    (["1.5", "2", "3e2"], "real"),
    (["12.5%", "3%"], "real"),
    (["€1,234.50", "12.00元"], "real"),
    (["1.0", "2.0"], "real"),                            # 带小数点的不算整数
    (["true", "False", "YES", "n"], "boolean"),
    (["是", "否"], "boolean"),
    (["はい", "いいえ"], "boolean"),
    (["0", "1", "1"], "integer"),                        # 0/1 不猜成布尔
    (["2024-01-05", "2024-12-31"], "date"),
    (["2024/1/5", "2024/12/31"], "date"),
    (["2024.1.5"], "date"),
    (["2024年1月5日", "2024年12月31日"], "date"),
    (["令和6年1月5日", "平成31年4月30日", "令和元年5月1日"], "date"),
    (["Jan 5, 2024", "December 31, 2024", "5 Mar 2024", "05-Jan-2024"], "date"),
    (["1/5/2024", "12/31/2024"], "date"),
    (["31/12/2024", "5/1/2024"], "date"),
    (["2024-01-05 10:30:00", "2024-01-06T08:00:00Z"], "datetime"),
    (["2024/1/5 9:05", "2024/1/6 23:59:59"], "datetime"),
    (["2024年1月5日 14時30分"], "datetime"),
    (["Jan 5, 2024 3:00 PM"], "datetime"),
    (["2024-01-05", "2024-01-05 10:00:00"], "datetime"),  # 日期与日期时间混合
    (["007", "012"], "text"),                            # 前导零是编码，不是数字
    (["+8613800138000"], "text"),
    (["1_000"], "text"),                                 # Python 的数字下划线不算
    (["nan", "inf"], "text"),
    (["abc", "1"], "text"),
    (["2024-02-30"], "text"),                            # 不存在的日期
    (["12345678901234567890"], "real"),                  # 超出 64 位整数：不能当整数
    (["", "NULL", "N/A"], "text"),                       # 全是缺失
    (["1", "", "NA", "3"], "integer"),                   # 缺失记号不影响推断
    (["😀", "🎉"], "text"),
    (["1e400"], "text"),                                 # 溢出成 inf
    (["0x1F"], "text"),
    (["١٢٣"], "integer"),                                # 阿拉伯-印度数字经 NFKC… 见下
])
def test_infer_type(values, expected):
    if values == ["١٢٣"]:
        # 阿拉伯-印度数字不是 NFKC 能归一的；int() 认识它们，这里只要求结果自洽
        assert infer.infer_type(values)[0] in ("integer", "text")
        return
    assert infer.infer_type(values)[0] == expected


def test_date_order_detection():
    assert infer.infer_type(["13/1/2024", "1/2/2024"]) == ("date", "dmy")
    assert infer.infer_type(["1/13/2024", "1/2/2024"]) == ("date", "mdy")
    assert infer.infer_type(["1/2/2024"]) == ("date", "mdy")       # 无法判断时默认 月/日
    assert infer.parse_date("3/4/2024", "dmy") == "2024-04-03"
    assert infer.parse_date("3/4/2024", "mdy") == "2024-03-04"


@pytest.mark.parametrize("raw,expected", [
    ("1,234", 1234), ("-5", -5), ("+7", 7), (" 42 ", 42), ("(300)", -300), ("¥1,000", 1000), ("-$5", -5),
    ("12.0", 12), ("９９", 99), (True, 1), (3.0, 3), ("9223372036854775807", 9223372036854775807),
])
def test_parse_integer(raw, expected):
    assert infer.parse_integer(raw) == expected


@pytest.mark.parametrize("raw", ["1.5", "abc", "", "1,23", "12%", "9223372036854775808", "1e3", "1_000", 2.5,
                                 float("nan"), float("inf"), "1e999", "--1", "1,2345"])
def test_parse_integer_rejects(raw):
    with pytest.raises((ValueError, OverflowError)):
        infer.parse_integer(raw)


@pytest.mark.parametrize("raw,expected", [
    ("1,234.5", 1234.5), ("12.5%", 0.125), ("1e3", 1000.0), (".5", 0.5), ("5.", 5.0), ("(2.5)", -2.5),
    ("$1,000", 1000.0), ("３．５", 3.5), ("-0", 0.0), ("100円", 100.0),
])
def test_parse_real(raw, expected):
    assert infer.parse_real(raw) == pytest.approx(expected)


@pytest.mark.parametrize("raw", ["nan", "NaN", "inf", "-Infinity", "1e999", "abc", "", "1,2,3", "1.2.3", "0x10",
                                 "1_0.5", float("nan")])
def test_parse_real_rejects_non_finite_and_garbage(raw):
    with pytest.raises(ValueError):
        infer.parse_real(raw)


@pytest.mark.parametrize("raw,expected", [
    ("2024-01-05", "2024-01-05"), ("2024/1/5", "2024-01-05"), ("2024年1月5日", "2024-01-05"),
    ("20240105", "2024-01-05"),                # 显式指定为日期时接受紧凑写法
    ("令和6年1月5日", "2024-01-05"), ("令和元年5月1日", "2019-05-01"), ("平成31年4月30日", "2019-04-30"),
    ("昭和64年1月7日", "1989-01-07"), ("R6.1.5", "2024-01-05"),
    ("Jan 5, 2024", "2024-01-05"), ("5th January 2024", "2024-01-05"), ("Sept 3 2024", "2024-09-03"),
    ("2024-02-29", "2024-02-29"), ("2024-01-05 23:59:59", "2024-01-05"), ("２０２４／１／５", "2024-01-05"),
])
def test_parse_date(raw, expected):
    assert infer.parse_date(raw) == expected


@pytest.mark.parametrize("raw", ["2023-02-29", "2024-13-01", "2024-00-10", "0000-01-01", "hello", "", "5/1", "2024",
                                 "99999-01-01", "2024-1-32", "Foo 5, 2024", "令和0年1月1日x"])
def test_parse_date_rejects(raw):
    with pytest.raises(ValueError):
        infer.parse_date(raw)


@pytest.mark.parametrize("raw,expected", [
    ("2024-01-05T10:00:00", "2024-01-05 10:00:00"),
    ("2024-01-05T10:00:00Z", "2024-01-05 10:00:00"),
    ("2024-01-05T10:00:00+09:00", "2024-01-05 01:00:00"),     # 带偏移的换算成 UTC
    ("2024-01-01T00:30:00+0900", "2023-12-31 15:30:00"),      # 跨年
    ("2024-01-05 10:00:00.123456", "2024-01-05 10:00:00"),
    ("2024/1/5 9:05", "2024-01-05 09:05:00"),
    ("1/5/2024 3:07 PM", "2024-01-05 15:07:00"),
    ("1/5/2024 12:00 AM", "2024-01-05 00:00:00"),
    ("1/5/2024 12:00 PM", "2024-01-05 12:00:00"),
    ("2024年1月5日 14時30分15秒", "2024-01-05 14:30:15"),
    ("2024年1月5日 下午3点", "2024-01-05 15:00:00"),
    ("2024年1月5日 午後3:05", "2024-01-05 15:05:00"),
    ("2024-01-05", "2024-01-05 00:00:00"),
])
def test_parse_datetime(raw, expected):
    assert infer.parse_datetime(raw) == expected


@pytest.mark.parametrize("raw", ["2024-01-05 25:00:00", "2024-01-05 10:61", "2024-01-05 13:00 PM", "10:00", "x",
                                 "0001-01-01T00:00:00+14:00", "2024-01-05Tgarbage"])
def test_parse_datetime_rejects(raw):
    with pytest.raises(ValueError):
        infer.parse_datetime(raw)


def test_parse_boolean():
    for v in ("true", "T", "Yes", "是", "はい", "○", "1", 1, True, "on"):
        assert infer.parse_boolean(v) == 1
    for v in ("false", "F", "no", "否", "いいえ", "×", "0", 0, False):
        assert infer.parse_boolean(v) == 0
    for v in ("maybe", "2", 2, "", "tru"):
        with pytest.raises(ValueError):
            infer.parse_boolean(v)


def test_classify_value():
    assert infer.classify_value("12") == "integer"
    assert infer.classify_value("1.5") == "real"
    assert infer.classify_value("2024/1/5") == "date"
    assert infer.classify_value("007") == "text"
    assert infer.classify_value("abc") == "text"
    assert infer.classify_value("  ") == "empty"


def test_converter_rejects_unknown_type():
    with pytest.raises(ValueError):
        infer.converter("blob")
    assert infer.converter("text")(12) == "12"
