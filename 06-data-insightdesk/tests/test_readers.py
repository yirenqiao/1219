"""文件读取：编码与分隔符识别、表头识别、列名整理、各种刁钻的 CSV / JSON。"""
import io
import json

import pytest

from insightdesk import readers
from insightdesk.errors import AppError

from conftest import write


def rows_of(src):
    return [r for _, r in src.rows()]


# ---------- 编码 ----------
ZH = "姓名,城市,金额\n张三,北京,100\n李四,上海,200\n王五,广州市天河区,300\n"
JA = "氏名,部署,給与\n山田太郎,営業部,300000\n佐藤花子,開発部,450000\nスズキ,カスタマーサポート,280000\n"


@pytest.mark.parametrize("text,codec,expected", [
    (ZH, "utf-8", "utf-8"), (ZH, "utf-8-sig", "utf-8"), (ZH, "gbk", "gbk"), (ZH, "gb18030", "gbk"),
    (JA, "cp932", "shift_jis"), (JA, "utf-16", "utf-16"), (ZH, "utf-16-le", "utf-16-le"),
    (JA, "utf-16-be", "utf-16-be"), ("a,b\n1,2\n", "ascii", "utf-8"),
    ("name,city\nJosé,Málaga\nZoë,Zürich\n", "cp1252", "latin-1"),
])
def test_detect_encoding(text, codec, expected):
    assert readers.detect_encoding(text.encode(codec)) == expected


def test_japanese_kanji_only_shift_jis_is_not_mistaken_for_gbk():
    text = "氏名,部署\n山田太郎,営業部\n佐藤花子,開発部\n鈴木一郎,経理部\n" * 5
    assert readers.detect_encoding(text.encode("cp932")) == "shift_jis"


def test_mostly_utf8_with_a_few_bad_bytes_stays_utf8(tmp_path):
    raw = ("名称,值\n" + "正常的中文内容,1\n" * 200).encode("utf-8") + b"bad\xff\xfebytes,2\n"
    p = write(tmp_path, "mixed.csv", raw, "wb")
    src = readers.CsvSource(p)
    assert src.encoding == "utf-8"
    rows = rows_of(src)
    assert len(rows) == 201 and "\ufffd" in rows[-1][0]      # 坏字节被替换，而不是让整个导入失败


def test_sample_cut_in_the_middle_of_a_multibyte_char(tmp_path, monkeypatch):
    monkeypatch.setattr(readers, "SAMPLE_BYTES", 10)
    p = write(tmp_path, "cut.csv", "列一,列二\n数据,数据\n")
    src = readers.CsvSource(p)
    assert src.encoding == "utf-8" and rows_of(src) == [["数据", "数据"]]


@pytest.mark.parametrize("codec,enc", [("utf-8-sig", "utf-8"), ("gbk", "gbk"), ("cp932", "shift_jis"), ("utf-16", "utf-16")])
def test_csv_roundtrip_in_each_encoding(tmp_path, codec, enc):
    text = JA if codec == "cp932" else ZH
    p = write(tmp_path, "f.csv", text.encode(codec), "wb")
    src = readers.CsvSource(p)
    assert src.encoding == enc
    assert src.header[0] in ("姓名", "氏名")        # BOM 不会粘在第一个列名上
    assert len(rows_of(src)) == 3


def test_explicit_encoding_overrides_detection(tmp_path):
    p = write(tmp_path, "f.csv", "a,b\né,ü\n".encode("cp1252"), "wb")
    assert rows_of(readers.CsvSource(p, {"encoding": "latin-1"})) == [["é", "ü"]]


# ---------- 方言 ----------
@pytest.mark.parametrize("delim", [",", "\t", ";", "|"])
def test_delimiter_detection(tmp_path, delim):
    text = delim.join(["id", "name", "note"]) + "\n" + delim.join(["1", "a", "x y"]) + "\n" + delim.join(["2", "b", "z"]) + "\n"
    src = readers.CsvSource(write(tmp_path, "f.txt", text))
    assert src.delimiter == delim and src.header == ["id", "name", "note"]


def test_delimiter_inside_quotes_does_not_confuse_sniffer(tmp_path):
    text = 'id;text\n1;"a, b, c, d"\n2;"e, f"\n3;"g"\n'
    src = readers.CsvSource(write(tmp_path, "f.csv", text))
    assert src.delimiter == ";" and rows_of(src)[0] == ["1", "a, b, c, d"]


def test_tsv_extension_prefers_tab(tmp_path):
    src = readers.CsvSource(write(tmp_path, "f.tsv", "a\tb\n1,5\t2,5\n"), filename="f.tsv")
    assert src.delimiter == "\t"


def test_single_quote_dialect(tmp_path):
    src = readers.CsvSource(write(tmp_path, "f.csv", "a,b\n'x, y',1\n'z',2\n"))
    assert src.quote == "'" and rows_of(src) == [["x, y", "1"], ["z", "2"]]


def test_embedded_newlines_and_escaped_quotes(tmp_path):
    text = 'id,comment\n1,"line one\nline two"\n2,"He said ""hi"", twice"\n3,"\r\nleading break"\n'
    src = readers.CsvSource(write(tmp_path, "f.csv", text))
    assert rows_of(src) == [["1", "line one\nline two"], ["2", 'He said "hi", twice'], ["3", "\r\nleading break"]]


def test_crlf_cr_and_blank_lines(tmp_path):
    src = readers.CsvSource(write(tmp_path, "f.csv", "a,b\r\n1,2\r\n\r\n3,4\r\n"))
    assert rows_of(src) == [["1", "2"], ["3", "4"]]
    src = readers.CsvSource(write(tmp_path, "g.csv", "a,b\r1,2\r3,4\r"))
    assert rows_of(src) == [["1", "2"], ["3", "4"]]


def test_single_column_file(tmp_path):
    src = readers.CsvSource(write(tmp_path, "f.csv", "name\nalice\nbob\n"))
    assert src.header == ["name"] and rows_of(src) == [["alice"], ["bob"]]


def test_header_detection(tmp_path):
    assert readers.CsvSource(write(tmp_path, "a.csv", "x,y\n1,2\n")).has_header is True
    assert readers.CsvSource(write(tmp_path, "b.csv", "1,2\n3,4\n")).has_header is False
    assert readers.CsvSource(write(tmp_path, "c.csv", "2024-01-01,a\n2024-01-02,b\n")).has_header is False
    src = readers.CsvSource(write(tmp_path, "d.csv", "1,2\n3,4\n"), {"header": True})
    assert src.header == ["1", "2"] and rows_of(src) == [["3", "4"]]
    src = readers.CsvSource(write(tmp_path, "e.csv", "x,y\n1,2\n"), {"header": False})
    assert rows_of(src) == [["x", "y"], ["1", "2"]]


def test_header_narrower_than_data_gets_extra_columns(tmp_path):
    src = readers.CsvSource(write(tmp_path, "f.csv", "a,b\n1,2,3\n4,5,6\n"))
    assert len(src.header) == 3


def test_empty_and_whitespace_files(tmp_path):
    for i, content in enumerate(["", "   \n\n", "\ufeff"]):
        with pytest.raises(AppError) as e:
            readers.open_source(write(tmp_path, "e%d.csv" % i, content), "e.csv")
        assert e.value.code == "empty_file"


def test_field_larger_than_limit_reports_line(tmp_path, monkeypatch):
    import csv
    monkeypatch.setattr(readers, "MAX_FIELD_CHARS", 1000)
    csv.field_size_limit(1000)
    try:
        src = readers.CsvSource(write(tmp_path, "f.csv", "a,b\n1,2\n3," + "x" * 5000 + "\n"))
        with pytest.raises(AppError) as e:
            rows_of(src)
        assert e.value.code == "csv_parse_error"
    finally:
        csv.field_size_limit(1024 * 1024)


def test_nul_bytes_do_not_crash(tmp_path):
    src = readers.CsvSource(write(tmp_path, "f.csv", b"a,b\n1,x\x00y\n2,z\n", "wb"))
    assert len(rows_of(src)) == 2


def test_too_many_columns_is_rejected_cleanly(tmp_path):
    text = ",".join("c%d" % i for i in range(5000)) + "\n" + ",".join("1" for _ in range(5000)) + "\n"
    with pytest.raises(AppError) as e:
        readers.CsvSource(write(tmp_path, "wide.csv", text))
    assert e.value.code == "too_many_columns" and e.value.params["count"] == 5000


# ---------- 列名 ----------
def test_clean_column_names():
    names = readers.clean_column_names(["  a  ", "A", "a", "", None, "select", "名前", "😀", "x\ty\nz", "rowid",
                                        "q" * 300, "q" * 300, 'he said "hi"', "a_2"])
    assert names[0] == "a" and names[1] == "A_2" and names[2] == "a_3"       # 大小写不敏感去重
    assert names[3] == "col_4" and names[4] == "col_5"
    assert names[5] == "select" and names[6] == "名前" and names[7] == "😀"
    assert names[8] == "x y z" and names[9] == "rowid_"
    assert len(names[10]) == 100 and len(names[11]) == 100 and names[10] != names[11]
    assert names[12] == 'he said "hi"'
    assert len({n.lower() for n in names}) == len(names)
    assert names[13] not in names[:13]


def test_clean_column_names_dedupe_never_collides():
    names = readers.clean_column_names(["a", "a", "a_2", "A_2", "a_3"])
    assert len({n.lower() for n in names}) == 5


# ---------- JSON ----------
def test_json_array_of_objects(tmp_path):
    data = [{"id": 1, "name": "a", "tags": ["x", "y"], "meta": {"k": 1, "deep": {"z": True}}}, {"id": 2, "extra": None}]
    src = readers.open_source(write(tmp_path, "f.json", json.dumps(data)), "f.json")
    assert src.header == ["id", "name", "tags", "meta.k", "meta.deep.z", "extra"]
    assert rows_of(src) == [[1, "a", '["x", "y"]', 1, True, None], [2, None, None, None, None, None]]


def test_json_lines_and_blank_lines(tmp_path):
    text = '{"a": 1, "b": "x"}\n\n{"a": 2, "c": 3}\n'
    src = readers.open_source(write(tmp_path, "f.jsonl", text), "f.jsonl")
    assert src.mode == "lines" and src.header == ["a", "b", "c"]
    assert rows_of(src) == [[1, "x", None], [2, None, 3]]


def test_json_lines_detected_without_extension(tmp_path):
    src = readers.open_source(write(tmp_path, "f.json", '{"a": 1}\n{"a": 2}\n'), "f.json")
    assert src.mode == "lines" and len(rows_of(src)) == 2


def test_json_wrapped_array_and_single_object(tmp_path):
    src = readers.open_source(write(tmp_path, "f.json", json.dumps({"total": 2, "data": [{"a": 1}, {"a": 2}]}, indent=2)),
                              "f.json")
    assert src.mode == "wrapped" and rows_of(src) == [[1], [2]]
    src = readers.open_source(write(tmp_path, "g.json", json.dumps({"a": 1, "b": {"c": 2}}, indent=2)), "g.json")
    assert src.header == ["a", "b.c"] and rows_of(src) == [[1, 2]]


def test_json_array_of_arrays_and_scalars(tmp_path):
    src = readers.open_source(write(tmp_path, "f.json", "[[1, 2, 3], [4, 5, 6]]"), "f.json")
    assert len(src.header) == 3 and rows_of(src) == [[1, 2, 3], [4, 5, 6]]
    src = readers.open_source(write(tmp_path, "g.json", "[1, 2, 3]"), "g.json")
    assert src.header == ["value"] and rows_of(src) == [[1], [2], [3]]


def test_streaming_json_array_across_chunk_boundaries():
    data = [{"i": i, "s": "x" * (i % 7), "n": i * 1.5} for i in range(500)] + [12345, 678]
    text = json.dumps(data)
    for chunk in (1, 2, 3, 7, 64, 1000):
        assert list(readers.iter_json_array(io.StringIO(text), chunk_size=chunk)) == data
    assert list(readers.iter_json_array(io.StringIO("  [ ]  "))) == []
    assert list(readers.iter_json_array(io.StringIO("[1,22,333]"), chunk_size=1)) == [1, 22, 333]   # 数字不会被分块截短


@pytest.mark.parametrize("text", ['[{"a": 1}, {"a": ', '[1, 2', '{"a": 1', "[1, 2}}", "nonsense", '[{"a": 1} {"a": 2}'[:12] + "!!"])
def test_malformed_json_is_a_clean_error(tmp_path, text):
    with pytest.raises(AppError) as e:
        src = readers.open_source(write(tmp_path, "f.json", text), "f.json")
        rows_of(src)
    assert e.value.code in ("json_parse_error", "empty_file")


def test_deeply_nested_json_does_not_crash(tmp_path):
    text = "[" * 100000 + "]" * 100000
    with pytest.raises(AppError) as e:
        rows_of(readers.open_source(write(tmp_path, "f.json", text), "f.json"))
    assert e.value.code == "json_parse_error"


def test_json_keys_first_seen_late_are_reported(tmp_path, monkeypatch):
    monkeypatch.setattr(readers, "JSON_KEY_SAMPLE", 2)
    text = '{"a": 1}\n{"a": 2}\n{"a": 3, "late": 9}\n'
    src = readers.open_source(write(tmp_path, "f.jsonl", text), "f.jsonl")
    assert src.header == ["a"] and len(rows_of(src)) == 3 and src.extra_keys == {"late"}


def test_format_detection(tmp_path):
    assert readers.detect_format("x.CSV", "") == "csv"
    assert readers.detect_format("x.ndjson", "") == "json"
    assert readers.detect_format("x.xlsx", "") == "xlsx"
    with pytest.raises(AppError) as e:
        readers.detect_format("old.xls", "")
    assert e.value.code == "xls_not_supported"
    assert readers.detect_format("noext", write(tmp_path, "a", '[{"a":1}]')) == "json"
    assert readers.detect_format("noext", write(tmp_path, "b", b"PK\x03\x04rest", "wb")) == "xlsx"
    assert readers.detect_format("noext", write(tmp_path, "c", "a,b\n")) == "csv"


def test_wrapped_json_is_independent_of_layout(tmp_path):
    doc = {"data": [{"id": 1}, {"id": 2}]}
    for indent in (None, 2):
        path = write(tmp_path, "data.json", json.dumps(doc, indent=indent) + "\n")
        assert rows_of(readers.JsonSource(path)) == [[1], [2]]
    path = write(tmp_path, "single.jsonl", json.dumps(doc))
    assert readers.JsonSource(path, filename="single.jsonl").mode == "lines"


def test_json_paths_preserve_literal_dots_and_backslashes(tmp_path):
    data = [{"user.id": 12, "user": {"id": 34}}, {"user": {"id": 42}}, {r"user\.id": 56}]
    src = readers.JsonSource(write(tmp_path, "data.json", json.dumps(data)))
    assert src.header == [r"user\.id", "user.id", r"user\\\.id"]
    assert rows_of(src) == [[12, 34, None], [None, 42, None], [None, None, 56]]


@pytest.mark.parametrize("text", ["[1 2]", "[,1]", "[1,]", "[1,,2]", "[1][2]", "[{} {}]", "[1] garbage"])
def test_streaming_array_rejects_bad_separators_and_trailing_data(text):
    for size in (1, 100):
        with pytest.raises(ValueError):
            list(readers.iter_json_array(io.StringIO(text), chunk_size=size))


def test_streaming_numbers_split_inside_decimals_and_exponents():
    for size in range(1, 10):
        assert list(readers.iter_json_array(io.StringIO("[1.5,2e-3,-4.0E+2]"), chunk_size=size)) == [1.5, .002, -400]
