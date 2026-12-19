"""解析与输入：格式自动识别、IPv6、转义、压缩文件、异常输入。"""
import bz2
import gzip
import json
import lzma
from datetime import datetime, timedelta, timezone

import pytest

from helpers import entry, line, rule_ids, run_cli
from logsentinel.detectors import analyze
from logsentinel.inputs import InputError, iter_entries, open_source
from logsentinel.parser import (MAX_LINE_BYTES, ParseStats, deep_decode, normalize_ip, parse_iso, parse_line,
                                parse_lines, parse_timestamp, split_request, unescape_log)

UTC = timezone.utc


# ---------------------------------------------------------------- 文本格式

def test_common_format_without_referer_and_ua():
    e = parse_line('1.2.3.4 - bob [01/Dec/2026:09:00:00 +0000] "GET /a HTTP/1.0" 200 -')
    assert (e.ip, e.path, e.size, e.user_agent, e.referer) == ("1.2.3.4", "/a", 0, "-", "-")


def test_vhost_combined_uses_the_client_address_not_the_vhost():
    e = parse_line('example.com:443 9.9.9.9 - - [01/Dec/2026:09:00:00 +0000] "GET /.env HTTP/1.1" 404 0 "-" "x"')
    assert e.ip == "9.9.9.9" and e.path == "/.env"


def test_username_with_spaces_is_still_parsed():
    e = parse_line('1.2.3.4 - john smith [01/Dec/2026:09:00:00 +0000] "GET /a HTTP/1.1" 200 5 "-" "x"')
    assert e.ip == "1.2.3.4" and e.path == "/a"


@pytest.mark.parametrize("raw,expected", [
    ("2001:db8::1", "2001:db8::1"),
    ("2001:DB8:0:0:0:0:0:1", "2001:db8::1"),          # 同一地址的不同写法要归并
    ("[2001:db8::1]", "2001:db8::1"),
    ("::ffff:192.0.2.7", "192.0.2.7"),                # IPv4 映射地址
    ("fe80::1%eth0", "fe80::1"),
    ("192.0.2.7:51234", "192.0.2.7"),
    ("crawler-1.example.net", "crawler-1.example.net"),
])
def test_normalize_ip(raw, expected):
    assert normalize_ip(raw) == expected


@pytest.mark.parametrize("raw", ["1.1.1.1;}include", "<script>", "a b", "", "$(id)", "1.2.3.4/../x", "'", '"x"'])
def test_garbage_in_ip_field_makes_the_line_unparsable(raw):
    assert normalize_ip(raw) is None
    assert parse_line(line("/", ip=raw)) is None or " " in raw


def test_ipv6_client_end_to_end():
    res = analyze(parse_lines([line("/?x=${jndi:ldap://e/a}", ip="2001:DB8::BEEF")]))
    assert res.per_ip["2001:db8::beef"]["level"] == "high"


def test_time_zones_and_iso_timestamps():
    a = parse_timestamp("01/Dec/2026:18:00:00 +0900")
    b = parse_timestamp("01/Dec/2026:09:00:00 +0000")
    assert a == b and a.utcoffset() == timedelta(hours=9)
    assert parse_timestamp("2026-12-01T09:00:00+00:00") == b          # nginx $time_iso8601
    assert parse_timestamp("01/dec/2026:09:00:00 -0000") == b
    naive = parse_timestamp("01/Dec/2026:09:00:00")                    # 没写时区按 UTC，且一定带时区
    assert naive == b and naive.tzinfo is not None
    for bad in ["32/Dec/2026:09:00:00 +0000", "01/Foo/2026:09:00:00 +0000", "01/Dec/2026:25:00:00 +0000",
                "01/Dec/2026:09:00:00 +9999", "yesterday", "", "01/Dec/0000:00:00:00 +0000"]:
        assert parse_timestamp(bad) is None, bad


def test_parse_iso_variants():
    want = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)
    for text in ["2026-12-01T09:00:00Z", "2026-12-01 09:00:00", "2026-12-01T09:00:00+00:00",
                 "2026-12-01T18:00:00+0900", "2026-12-01T09:00:00.000Z", "2026-12-01T09:00:00,123456789Z"[:23] + "Z"]:
        assert parse_iso(text).replace(microsecond=0) == want, text
    assert parse_iso("2026-12-01") == datetime(2026, 12, 1, tzinfo=UTC)
    with pytest.raises(ValueError):
        parse_iso("not a date")


def test_request_with_spaces_keeps_the_whole_target():
    # 回归：原实现按空格切分后只取第二段，载荷在第一个空格处被截断
    assert split_request("GET /p?id=1 UNION SELECT 1,2 HTTP/1.1") == ("GET", "/p?id=1 UNION SELECT 1,2")
    assert split_request("GET /a") == ("GET", "/a")
    assert split_request("\\x16\\x03\\x01") == ("-", "\\x16\\x03\\x01")
    assert "SQLI-001" in rule_ids("/p?id=1 UNION SELECT 1,2")


def test_escaped_quote_does_not_hide_the_request():
    # 回归：Apache 把请求里的引号写成 \"，原正则在这里失配，整行被当成垃圾丢弃
    e = parse_line(line('/s?q=\\"><script>alert(1)</script>', ua='a \\"quoted\\" agent'))
    assert e is not None and e.status == 200 and e.user_agent == 'a \\"quoted\\" agent'
    assert "XSS-001" in rule_ids('/s?q=\\"><script>alert(1)</script>')


def test_request_ending_with_backslash_falls_back_to_plain_quoting():
    e = parse_line('1.2.3.4 - - [01/Dec/2026:09:00:00 +0000] "GET /a\\" 404 5 "-" "x"')
    assert e is not None and e.status == 404 and e.target == "/a\\"


def test_log_escapes_are_undone_before_matching():
    assert unescape_log(r"a\x22b\x27c") == "a\"b'c"
    assert unescape_log(r"\xE4\xB8\xAD") == "中"
    assert unescape_log(r"\x5Cx22") == r"\x22"                         # 字面反斜杠只还原一层
    assert unescape_log(r"a\"b\\c") == 'a"b\\c'
    assert "SQLI-002" in rule_ids(r"/p?id=1\x27 OR \x271\x27=\x271")


def test_deep_decode_handles_many_rounds_and_percent_u():
    assert deep_decode("..%252f..%252fetc") == "../../etc"
    assert deep_decode("%25252e%25252e%25252f") == "../"
    assert deep_decode("%2525252f") == "/"                             # 四重编码
    assert deep_decode("%u003cscript%u003e") == "<script>"
    assert deep_decode("100%") == "100%" and deep_decode("%zz%") == "%zz%"


def test_path_never_raises_on_weird_targets():
    # 回归：原实现用 urlsplit，遇到 "//[evil" 抛 ValueError，整个分析崩溃
    for target in ["//[evil", "http://[::1", "//[", "[", "http://h/p?x#y", "*", "", "?", "#", "http://host", "/a?b?c"]:
        e = entry(target or "-", status=404)
        assert isinstance(e.path, str)
    assert entry("http://example.com/admin/x?y=1").path == "/admin/x"
    res = analyze(parse_lines([line("//[evil", status=404), line("http://[::1", method="POST", status=401)]))
    assert res.total == 2


# ---------------------------------------------------------------- JSON Lines

def test_json_nginx_style():
    obj = {"time_iso8601": "2026-12-01T09:00:00+08:00", "remote_addr": "203.0.113.9", "request": "GET /.env HTTP/1.1",
           "status": "404", "body_bytes_sent": "153", "http_referer": "", "http_user_agent": "curl/8.5"}
    e = parse_line(json.dumps(obj), 7, "a.json")
    assert (e.ip, e.method, e.target, e.status, e.size, e.user_agent, e.referer, e.line_no, e.source) == \
        ("203.0.113.9", "GET", "/.env", 404, 153, "curl/8.5", "-", 7, "a.json")
    assert e.time == datetime(2026, 12, 1, 1, 0, tzinfo=UTC)


def test_json_method_and_uri_keys_with_separate_query():
    e = parse_line(json.dumps({"ts": 1764579600.25, "client_ip": "2001:db8::2", "method": "get", "uri": "/search",
                               "args": "q=%3Cscript%3E", "status": 200, "size": 12, "user_agent": "UA"}))
    assert (e.ip, e.method, e.target, e.user_agent) == ("2001:db8::2", "GET", "/search?q=%3Cscript%3E", "UA")
    assert e.time == datetime.fromtimestamp(1764579600.25, UTC)
    e = parse_line(json.dumps({"time_local": "01/Dec/2026:09:00:00 +0000", "remote_addr": "1.1.1.1",
                               "request_method": "POST", "path": "/login", "status": 401}))
    assert (e.method, e.path, e.status) == ("POST", "/login", 401)


def test_json_caddy_style():
    obj = {"level": "info", "ts": 1764579600.5, "logger": "http.log.access", "msg": "handled request",
           "request": {"remote_ip": "10.0.0.1", "remote_port": "5", "client_ip": "198.51.100.7", "proto": "HTTP/2.0",
                       "method": "GET", "host": "example.com", "uri": "/p?id=1%20UNION%20SELECT%201",
                       "headers": {"User-Agent": ["sqlmap/1.8"], "Referer": ["https://r.example/"]}},
           "duration": 0.001, "size": 2048, "status": 200}
    e = parse_line(json.dumps(obj))
    assert (e.ip, e.method, e.status, e.size, e.user_agent, e.referer) == \
        ("198.51.100.7", "GET", 200, 2048, "sqlmap/1.8", "https://r.example/")
    res = analyze([e])
    assert {a.rule_id for a in res.alerts} >= {"SQLI-001", "SCAN-001"}


def test_json_epoch_in_milliseconds_and_string():
    base = {"remote_addr": "1.1.1.1", "request": "GET / HTTP/1.1", "status": 200}
    for ts in (1764579600000, "1764579600", "1764579600.000", 1764579600):
        assert parse_line(json.dumps({**base, "ts": ts})).time == datetime.fromtimestamp(1764579600, UTC), ts
    assert parse_line(json.dumps({**base, "time": "2026-12-01 09:00:00"})).time.tzinfo is not None


def test_json_with_nginx_default_escaping_is_recovered():
    raw = ('{"time_local":"01/Dec/2026:09:00:00 +0000","remote_addr":"1.1.1.1",'
           '"request":"GET /s?q=\\x22><script> HTTP/1.1","status":200}')
    e = parse_line(raw)
    assert e is not None and e.target == '/s?q="><script>'


@pytest.mark.parametrize("raw", [
    "{", "{}", "[]", '{"a":1}', "null", '{"remote_addr":"1.1.1.1"}',
    '{"remote_addr":"1.1.1.1","ts":"x","request":"GET / HTTP/1.1","status":200}',
    '{"remote_addr":"1.1.1.1","ts":1e999,"request":"GET / HTTP/1.1","status":200}',
    '{"remote_addr":"1.1.1.1","ts":-5,"request":"GET / HTTP/1.1","status":200}',
    '{"remote_addr":"1.1.1.1","ts":1764579600,"request":"GET / HTTP/1.1","status":"abc"}',
    '{"remote_addr":"1.1.1.1","ts":1764579600,"request":"GET / HTTP/1.1","status":1e999}',
    '{"remote_addr":"1.1.1.1","ts":1764579600,"request":"GET / HTTP/1.1","status":true}',
    '{"remote_addr":"1.1.1.1","ts":1764579600,"request":"GET / HTTP/1.1","status":99999}',
    '{"remote_addr":["1.1.1.1"],"ts":1764579600,"request":"GET / HTTP/1.1","status":200}',
    '{"remote_addr":"<b>","ts":1764579600,"request":"GET / HTTP/1.1","status":200}',
    '{"remote_addr":"1.1.1.1","ts":1764579600,"request":{"uri":5},"status":200}',
    '{"remote_addr":"1.1.1.1","ts":1764579600,"uri":["/"],"status":200}',
    '{"remote_addr":"1.1.1.1","ts":' + "9" * 5000 + ',"request":"GET / HTTP/1.1","status":200}',
    "{" + '"a":[' * 100000,                                            # 深度嵌套：json 会抛 RecursionError
    "[" * 100000,
])
def test_malformed_json_lines_are_unparsed_not_crashes(raw):
    assert parse_line(raw) is None


def test_json_fields_of_wrong_type_do_not_crash():
    e = parse_line('{"remote_addr":"1.1.1.1","ts":1764579600,"request":"GET / HTTP/1.1","status":200,'
                   '"http_user_agent":{"x":1},"http_referer":[1,2],"body_bytes_sent":"n/a"}')
    assert e is not None and e.size == 0 and isinstance(e.user_agent, str) and isinstance(e.referer, str)
    analyze([e])


def test_mixed_formats_in_one_stream():
    stats = ParseStats()
    lines = [line("/.env", status=404),
             json.dumps({"ts": "2026-12-01T09:00:01Z", "remote_addr": "1.2.3.4", "request": "GET /a HTTP/1.1", "status": 200}),
             "garbage", "", "   "]
    entries = list(parse_lines(lines, stats))
    assert len(entries) == 2 and (stats.lines, stats.parsed, stats.unparsed, stats.blank) == (5, 2, 1, 2)
    assert stats.samples == [("", 3)]


# ---------------------------------------------------------------- 文件来源

def _entries(paths):
    stats = ParseStats()
    return list(iter_entries([str(p) for p in paths], stats)), stats


def test_gzip_bz2_xz_are_detected_by_content_not_extension(tmp_path):
    data = (line("/.env", status=404) + "\n" + line("/b") + "\n").encode()
    files = []
    for name, opener in (("a.log.gz", gzip.open), ("b.log.bz2", bz2.open), ("c.log.xz", lzma.open), ("rotated.1", gzip.open)):
        with opener(tmp_path / name, "wb") as fh:
            fh.write(data)
        files.append(tmp_path / name)
    (tmp_path / "plain.gz").write_bytes(data)                           # 扩展名骗人：其实没压缩
    files.append(tmp_path / "plain.gz")
    entries, stats = _entries(files)
    assert len(entries) == 10 and stats.unparsed == 0
    assert {e.source for e in entries} == {str(f) for f in files}
    assert [e.line_no for e in entries[:2]] == [1, 2]


def test_truncated_gzip_reports_a_localized_error(tmp_path):
    blob = gzip.compress((line("/a") + "\n").encode() * 2000)
    (tmp_path / "cut.gz").write_bytes(blob[: len(blob) // 2])
    with pytest.raises(InputError) as exc:
        _entries([tmp_path / "cut.gz"])
    assert "cut.gz" in str(exc.value)
    code, _, err = run_cli("analyze", tmp_path / "cut.gz", "--lang", "ja")
    assert code == 3 and "破損" in err and "Traceback" not in err


def test_missing_unreadable_and_directory_sources(tmp_path):
    for path in (tmp_path / "nope.log", tmp_path):
        with pytest.raises(InputError):
            open_source(str(path))


def test_non_utf8_bytes_bom_nul_padding_and_crlf(tmp_path):
    p = tmp_path / "weird.log"
    rows = [b"\xef\xbb\xbf" + line("/first").encode(),                   # BOM 不应污染第一行的 IP
            line("/caf\xe9?q=<script>").encode("latin-1"),               # 非 UTF-8 字节
            b"\x00" * 4096 + line("/after-nul").encode(),                # copytruncate 轮转留下的 NUL
            b"\xff\xfe\xfd\x80\x81 total garbage \xc3\x28",
            line("/crlf").encode() + b"\r",
            b"", b"\x00\x00"]
    p.write_bytes(b"\n".join(rows) + b"\n")
    entries, stats = _entries([p])
    assert [e.ip for e in entries] == ["1.2.3.4"] * 4
    assert [e.path for e in entries][0] == "/first" and entries[2].path == "/after-nul" and entries[3].path == "/crlf"
    assert stats.unparsed == 1 and stats.blank == 2
    assert "XSS-001" in {a.rule_id for a in analyze(entries).alerts}


def test_oversized_line_is_skipped_counted_and_does_not_swallow_neighbours(tmp_path):
    p = tmp_path / "huge.log"
    with open(p, "wb") as fh:
        fh.write(line("/before").encode() + b"\n")
        fh.write(line("/" + "A" * (3 * MAX_LINE_BYTES)).encode() + b"\n")
        fh.write(line("/.env", status=404).encode() + b"\n")
        fh.write(b"B" * (2 * MAX_LINE_BYTES))                             # 结尾没有换行的超长行
    entries, stats = _entries([p])
    assert [e.path for e in entries] == ["/before", "/.env"]
    assert (stats.lines, stats.oversized, stats.unparsed) == (4, 2, 0)


def test_empty_file_and_last_line_without_newline(tmp_path):
    (tmp_path / "empty.log").write_bytes(b"")
    (tmp_path / "nonl.log").write_text(line("/a") + "\n" + line("/b"))
    entries, stats = _entries([tmp_path / "empty.log", tmp_path / "nonl.log"])
    assert len(entries) == 2 and stats.lines == 2


def test_named_pipe_source_is_read_once_without_losing_data(tmp_path):
    # 回归（开发中发现）：为了探测压缩格式把来源打开两次，管道里的数据会在第一次探测时丢失
    import os
    import threading
    from helpers import run_cli
    fifo = tmp_path / "pipe"
    os.mkfifo(fifo)
    rows = [line("/.env", status=404), line("/?x=${jndi:ldap://e/a}", ip="203.0.113.5")]

    def writer(payload):
        with open(fifo, "wb") as fh:
            fh.write(payload)

    for payload in (("\n".join(rows) + "\n").encode(), gzip.compress(("\n".join(rows) + "\n").encode())):
        thread = threading.Thread(target=writer, args=(payload,), daemon=True)
        thread.start()
        code, out, err = run_cli("analyze", fifo, "--lang", "en")
        thread.join(5)
        assert code == 2 and "Read 2 lines: 0 unparsable" in out and err == ""


def test_sources_are_closed_after_reading(tmp_path):
    import gc
    import warnings
    p = tmp_path / "a.log.gz"
    with gzip.open(p, "wb") as fh:
        fh.write((line("/") + "\n").encode())
    with warnings.catch_warnings():
        warnings.simplefilter("error", ResourceWarning)
        _entries([p, p])
        gc.collect()


@pytest.mark.parametrize("stamp", ["01/Jan/0001:00:00:00 +1400", "31/Dec/9999:23:59:59 -1400", "0001-01-01T00:00:00+14:00"])
def test_extreme_years_are_rejected_instead_of_overflowing(stamp):
    # 回归：年份为 1 且时区为 +14:00 的时间戳在换算 UTC 时抛 OverflowError/ValueError，整个分析崩溃
    assert parse_timestamp(stamp) is None
    res = analyze(parse_lines([line("/.env", ts=stamp), line("/.env")]))
    assert res.total == 1
    bad = json.dumps({"remote_addr": "1.1.1.1", "request": "GET / HTTP/1.1", "status": 200, "ts": stamp})
    assert parse_line(bad) is None
    assert run_cli("analyze", "-", "--since", "0001-01-01T00:00:00+14:00", stdin=b"")[0] == 64
