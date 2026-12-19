"""导入管线：预览、类型覆盖、建表 / 追加 / 替换、错误行报告、事务回滚、刁钻的列名与取值。"""
import json
import os
import sqlite3

import pytest

from insightdesk import datasets, importer, readers
from insightdesk.errors import AppError
from insightdesk.sandbox import Sandbox

from conftest import import_text, write


def q(app, principal, sql, params=None):
    return Sandbox(app, principal).execute(sql, params).rows


def test_preview_infers_types_and_commit_respects_overrides(app, admin, tmp_path):
    text = "id,price,when,flag,code,note\n1,\"1,200.50\",2024/1/5,yes,007,hello\n2,¥300,2024/1/6,no,008,\n"
    src = readers.open_source(write(tmp_path, "a.csv", text), "a.csv")
    a = importer.analyze(src)
    assert [c["type"] for c in a["columns"]] == ["integer", "real", "date", "boolean", "text", "text"]
    assert a["rows"][0][1] == "1,200.50" and a["columns"][4]["samples"] == ["007", "008"]
    cols = a["columns"]
    cols[0]["type"] = "text"            # 覆盖类型
    cols[4]["type"] = "integer"
    cols[5]["include"] = False          # 去掉一列
    cols[1]["name"] = "单价"             # 改名
    res = importer.run_import(app, admin, src, {"name": "orders", "columns": cols}, "a.csv")
    assert res["rows"] == 2 and res["errors"]["total"] == 0
    assert q(app, admin, 'SELECT id, "单价", "when", flag, code FROM orders ORDER BY 1') == [
        ["1", 1200.5, "2024-01-05", 1, 7], ["2", 300.0, "2024-01-06", 0, 8]]
    with app.meta() as m:
        assert [c["type"] for c in datasets.get_columns(m, res["dataset_id"])] == ["text", "real", "date", "boolean", "integer"]


def test_ragged_rows_and_bad_values_are_reported_not_fatal(app, admin, tmp_path):
    text = "a,b,c\n1,2,3\n4,5\n6,7,8,9,10\nx,2024,3\n10,11,12,,\n,,\n"
    res = import_text(app, admin, tmp_path, "r.csv", text, {"columns": [
        {"index": i, "name": n, "type": "integer"} for i, n in enumerate("abc")]})
    e = res["errors"]
    assert res["rows"] == 6 and e["short_rows"] == 1 and e["long_rows"] == 1      # 末尾多出的空字段不算
    assert e["total"] == 1 and e["by_column"] == {"a": 1}
    kinds = {(s["kind"], s["line"]) for s in e["samples"]}
    assert kinds == {("short_row", 3), ("long_row", 4), ("bad_value", 5)}
    assert q(app, admin, "SELECT a, b, c FROM r ORDER BY rowid") == [
        [1, 2, 3], [4, 5, None], [6, 7, 8], [None, 2024, 3], [10, 11, 12], [None, None, None]]


def test_error_samples_are_capped_but_counts_are_exact(app, admin, tmp_path):
    text = "n\n" + "bad\n" * 1000 + "5\n"
    res = import_text(app, admin, tmp_path, "c.csv", text, {"columns": [{"index": 0, "name": "n", "type": "integer"}]})
    assert res["errors"]["total"] == 1000 and len(res["errors"]["samples"]) == importer.MAX_ERROR_SAMPLES
    assert res["rows"] == 1001


def test_whitespace_only_cell_in_numeric_column_regression(app, admin, tmp_path):
    """回归：只有空白的单元格曾让数字解析抛 IndexError，整个导入失败。"""
    res = import_text(app, admin, tmp_path, "w.csv", 'n,m\n1,2\n"  ",3\n"()",4\n+,5\n',
                      {"columns": [{"index": 0, "name": "n", "type": "integer"}, {"index": 1, "name": "m", "type": "real"}]})
    assert res["rows"] == 4
    assert q(app, admin, "SELECT n FROM w ORDER BY rowid") == [[1], [None], [None], [None]]


def test_null_tokens_only_apply_to_typed_columns(app, admin, tmp_path):
    res = import_text(app, admin, tmp_path, "n.csv", "country,pop\nNA,1\nNULL,N/A\n,-\n")
    assert res["errors"]["total"] == 0
    assert q(app, admin, "SELECT country, pop FROM n ORDER BY rowid") == [["NA", 1], ["NULL", None], [None, None]]


def test_nasty_column_names(app, admin, tmp_path):
    header = ['select', 'from', 'a"b', "it's", "😀 emoji", "空 格", "", "", "dup", "DUP", "x" * 500, "rowid", "a;DROP TABLE t;--",
              "tab\there", "[bracket]", "`tick`", "%s"]
    text = ",".join('"%s"' % h.replace('"', '""') for h in header) + "\n" + ",".join(str(i) for i in range(len(header))) + "\n"
    res = import_text(app, admin, tmp_path, "names.csv", text)
    with app.meta() as m:
        cols = [c["name"] for c in datasets.get_columns(m, res["dataset_id"])]
    assert len(cols) == len(header) and len({c.lower() for c in cols}) == len(cols)
    assert cols[0] == "select" and cols[2] == 'a"b' and cols[4] == "😀 emoji" and cols[12] == "a;DROP TABLE t;--"
    assert all(len(c) <= 100 for c in cols)
    # 每一列都能用加引号的名字查出来
    from insightdesk.db import qi
    row = q(app, admin, "SELECT %s FROM names" % ", ".join(qi(c) for c in cols))[0]
    assert row == list(range(len(header)))
    # 画像与数据预览也不受影响
    from insightdesk import profile
    with app.meta() as m:
        ds = datasets.get_dataset(m, res["dataset_id"], admin)
        p = profile.get_profile(app, ds, datasets.get_columns(m, ds["id"]))
    assert p["row_count"] == 1 and len(p["columns"]) == len(header)
    assert datasets.dataset_rows(app, admin, res["dataset_id"], sort='a"b')["rows"][0][2] == 2


def test_dataset_names_become_safe_unique_table_names(app, admin, tmp_path):
    names = {}
    for i, name in enumerate(["销售 数据 2024", "销售-数据-2024", "123", "sqlite_master", "DROP TABLE x; --", "😀", "select", "Select"]):
        res = import_text(app, admin, tmp_path, "f%d.csv" % i, "a\n1\n", {"name": name})
        names[name] = res["table_name"]
    assert names["销售 数据 2024"] == "销售_数据_2024" and names["销售-数据-2024"] == "销售_数据_2024_2"
    assert names["123"] == "t_123" and names["sqlite_master"] == "t_sqlite_master"
    assert names["😀"] == "dataset" and names["Select"] == "Select_2"
    assert len({v.lower() for v in names.values()}) == len(names)
    for t in names.values():
        assert q(app, admin, 'SELECT count(*) FROM "%s"' % t) == [[1]]


def test_append_matches_by_name_and_uses_existing_types(app, admin, tmp_path):
    first = import_text(app, admin, tmp_path, "s.csv", "id,amount,day\n1,10.5,2024-01-01\n2,20,2024-01-02\n", {"name": "sales"})
    res = import_text(app, admin, tmp_path, "s2.csv", "DAY,ID,extra,amount\n2024/1/3,3,zzz,30\nbad,4,q,x\n",
                      {"mode": "append", "dataset_id": first["dataset_id"]})
    assert res["rows"] == 2 and res["row_count"] == 4
    assert res["errors"]["by_column"] == {"day": 1, "amount": 1}
    assert {w["code"]: w["names"] for w in res["warnings"]} == {"columns_ignored": ["extra"]}
    assert q(app, admin, "SELECT id, amount, day FROM sales ORDER BY id") == [
        [1, 10.5, "2024-01-01"], [2, 20.0, "2024-01-02"], [3, 30.0, "2024-01-03"], [4, None, None]]
    with app.meta() as m:
        row = datasets.get_dataset(m, first["dataset_id"], admin)
        assert row["version"] == 2 and row["row_count"] == 4
    with pytest.raises(AppError) as e:
        import_text(app, admin, tmp_path, "s3.csv", "foo,bar\n1,2\n", {"mode": "append", "dataset_id": first["dataset_id"]})
    assert e.value.code == "append_no_matching_columns"
    res = import_text(app, admin, tmp_path, "s4.csv", "id\n9\n", {"mode": "append", "dataset_id": first["dataset_id"]})
    assert {w["code"] for w in res["warnings"]} == {"columns_missing"}


def test_replace_swaps_schema_and_keeps_dependent_views(app, admin, tmp_path):
    first = import_text(app, admin, tmp_path, "p.csv", "k,v\na,1\nb,2\n", {"name": "p"})
    view = datasets.save_view(app, admin, {"name": "p_view", "sql": "SELECT k, v * 10 AS v10 FROM p"})
    assert q(app, admin, "SELECT * FROM p_view ORDER BY 1") == [["a", 10], ["b", 20]]
    res = import_text(app, admin, tmp_path, "p2.csv", "k,v,extra\nz,5,x\n", {"mode": "replace", "dataset_id": first["dataset_id"]})
    assert res["dataset_id"] == first["dataset_id"] and res["row_count"] == 1
    assert q(app, admin, "SELECT k, v, extra FROM p") == [["z", 5, "x"]]
    assert q(app, admin, "SELECT * FROM p_view") == [["z", 50]]          # 视图仍然可用
    with pytest.raises(AppError) as e:
        import_text(app, admin, tmp_path, "p3.csv", "a\n1\n", {"mode": "replace", "dataset_id": view["id"]})
    assert e.value.code == "view_not_importable"


def test_failed_import_rolls_back_and_leaves_no_orphans(app, admin, tmp_path):
    first = import_text(app, admin, tmp_path, "keep.csv", "a\n1\n2\n", {"name": "keep"})
    bad = "a\n" + "1\n" * 30000 + '2,"unterminated\n' + "x" * (2 * 1024 * 1024) + "\n"
    for mode in ("replace", "append"):
        with pytest.raises(AppError) as e:
            import_text(app, admin, tmp_path, "bad.csv", bad, {"mode": mode, "dataset_id": first["dataset_id"]})
        assert e.value.code == "csv_parse_error"
        assert q(app, admin, "SELECT count(*), sum(a) FROM keep") == [[2, 3]]
    with pytest.raises(AppError):
        import_text(app, admin, tmp_path, "bad.csv", bad, {"name": "brand_new"})
    with app.data() as d:
        tables = {r[0] for r in d.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert tables == {"keep", "_insightdesk_internal"}
    with app.meta() as m:
        assert m.execute("SELECT count(*) FROM datasets").fetchone()[0] == 1


def test_invalid_specs_are_rejected(app, admin, tmp_path):
    p = write(tmp_path, "v.csv", "a,b\n1,2\n")
    for spec, code in [
        ({"mode": "merge"}, "invalid_input"),
        ({"columns": []}, "invalid_input"),
        ({"columns": [{"index": 5, "name": "x", "type": "text"}]}, "invalid_input"),
        ({"columns": [{"index": 0, "name": "x", "type": "blob"}]}, "invalid_input"),
        ({"columns": [{"index": True, "name": "x", "type": "text"}]}, "invalid_input"),
        ({"columns": [{"index": 0, "name": 5, "type": "text"}]}, "invalid_input"),
        ({"columns": [{"index": 0, "name": "x", "type": "text", "include": False}]}, "no_columns_selected"),
        ({"name": ""}, None), ({"name": "x" * 500}, "invalid_input"), ({"visibility": "public"}, "invalid_input"),
        ({"table_name": "1abc"}, "invalid_table_name"), ({"table_name": "a b"}, "invalid_table_name"),
        ({"table_name": "sqlite_x"}, "invalid_table_name"), ({"mode": "append", "dataset_id": 999}, "not_found"),
        ({"mode": "replace"}, "not_found"),
    ]:
        if code is None:
            assert importer.import_file(app, admin, p, spec)["name"] == "v"      # 空名字回落到文件名
            continue
        with pytest.raises(AppError) as e:
            importer.import_file(app, admin, p, spec)
        assert e.value.code == code, spec


def test_same_source_column_can_be_imported_twice_with_different_types(app, admin, tmp_path):
    res = import_text(app, admin, tmp_path, "t.csv", "d\n2024-01-05\n", {"columns": [
        {"index": 0, "name": "d", "type": "date"}, {"index": 0, "name": "d", "type": "text"}]})
    with app.meta() as m:
        assert [c["name"] for c in datasets.get_columns(m, res["dataset_id"])] == ["d", "d_2"]


def test_json_import_types_surrogates_and_huge_ints(app, admin, tmp_path):
    recs = [{"id": 1, "ok": True, "score": 1.5, "name": "a", "big": 2 ** 70, "bad": "\ud800x", "nested": {"k": [1, 2]}},
            {"id": 2, "ok": False, "score": None, "name": None, "big": 5, "bad": "fine", "nested": {"k": []}}]
    p = write(tmp_path, "j.json", json.dumps(recs))
    res = importer.import_file(app, admin, p, {"name": "j"})
    rows = q(app, admin, 'SELECT id, ok, score, name, big, bad, "nested.k" FROM j ORDER BY id')
    assert rows[0][:4] == [1, 1, 1.5, "a"] and rows[1][:4] == [2, 0, None, None]
    assert rows[0][5] in ("?x", "\ufffdx") and rows[0][6] == "[1, 2]"
    with app.meta() as m:
        types = {c["name"]: c["type"] for c in datasets.get_columns(m, res["dataset_id"])}
    assert types["ok"] == "boolean" and types["score"] == "real" and types["big"] == "real"     # 2**70 超出 64 位整数


def test_integer_overflow_in_integer_column_is_an_error_row_not_a_crash(app, admin, tmp_path):
    res = import_text(app, admin, tmp_path, "o.csv", "n\n1\n99999999999999999999999\n-9223372036854775808\n",
                      {"columns": [{"index": 0, "name": "n", "type": "integer"}]})
    assert res["errors"]["total"] == 1
    assert q(app, admin, "SELECT n FROM o ORDER BY rowid") == [[1], [None], [-9223372036854775808]]


def test_gbk_and_shift_jis_files_import_correctly(app, admin, tmp_path):
    import_text(app, admin, tmp_path, "zh.csv", "姓名,城市,金额\n张三,北京,\"1,000\"\n李四,上海,2000\n", encoding="gbk")
    import_text(app, admin, tmp_path, "ja.csv", "氏名,部署,給与\n山田太郎,営業部,300000\nスズキ,開発部,450000\n", encoding="cp932")
    assert q(app, admin, 'SELECT "姓名", "金额" FROM zh ORDER BY rowid') == [["张三", 1000], ["李四", 2000]]
    assert q(app, admin, 'SELECT "氏名", "給与" FROM ja ORDER BY rowid') == [["山田太郎", 300000], ["スズキ", 450000]]


def test_xlsx_import_end_to_end(app, admin, tmp_path):
    from datetime import date
    from insightdesk import xlsx
    data = xlsx.build_xlsx_bytes({"Q1": [["地区", "销售额", "日期"], ["华东", 1200.5, date(2024, 1, 5)], ["华南", 800, date(2024, 1, 6)]],
                                  "Q2": [["地区", "销售额"], ["华北", 1]]})
    res = importer.import_file(app, admin, write(tmp_path, "book.xlsx", data, "wb"), {"name": "book"}, {"sheet": "Q1"})
    assert res["rows"] == 2
    with app.meta() as m:
        assert [c["type"] for c in datasets.get_columns(m, res["dataset_id"])] == ["text", "real", "date"]
    assert q(app, admin, 'SELECT "日期" FROM book ORDER BY 1') == [["2024-01-05"], ["2024-01-06"]]


def test_streaming_import_of_a_large_file_uses_bounded_memory(app, admin, tmp_path):
    """30 万行 / 约 12 MB：验证走的是流式路径（内存增量远小于文件大小的若干倍）。"""
    import tracemalloc
    p = tmp_path / "big.csv"
    with open(p, "w", encoding="utf-8") as f:
        f.write("id,amount,day,label\n")
        for i in range(300000):
            f.write("%d,%d.%02d,2024-%02d-%02d,label-%d\n" % (i, i % 997, i % 100, i % 12 + 1, i % 28 + 1, i % 50))
    size = os.path.getsize(p)
    tracemalloc.start()
    res = importer.import_file(app, admin, str(p), {"name": "big"})
    _cur, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    assert res["rows"] == 300000 and res["errors"]["total"] == 0
    assert peak < max(40 * 1024 * 1024, size * 3), "峰值 %.1f MB" % (peak / 1e6)
    assert q(app, admin, "SELECT count(*), min(id), max(id), count(DISTINCT label) FROM big") == [[300000, 0, 299999, 50]]


def test_upload_staging_ids_and_ownership(app, users, tmp_path):
    import io
    info = importer.save_upload(app, users["editor"], "../../etc/passwd\x00.csv", io.BytesIO(b"a,b\n1,2\n"), 8)
    assert info["filename"] == "passwd.csv"                       # 用户给的文件名只留最后一段
    files = sorted(os.listdir(app.upload_dir))
    assert files == [info["id"] + ".bin", info["id"] + ".json"]    # 磁盘上的名字完全由服务器生成
    assert importer.get_upload(app, users["editor"], info["id"])["size"] == 8
    with pytest.raises(AppError):
        importer.get_upload(app, users["viewer"], info["id"])      # 别人的上传看不到
    assert importer.get_upload(app, users["admin"], info["id"])
    for bad in ("../" + info["id"], info["id"] + "/..", "..", "", "A" * 32, info["id"][:-1], None, 5):
        with pytest.raises(AppError) as e:
            importer.get_upload(app, users["editor"], bad)
        assert e.value.code == "not_found"
    with pytest.raises(AppError) as e:
        importer.save_upload(app, users["editor"], "x.csv", io.BytesIO(b"abc"), 10)     # 实际内容比声明的短
    assert e.value.code == "upload_incomplete"
    assert len(os.listdir(app.upload_dir)) == 2
    with pytest.raises(AppError):
        importer.save_upload(app, users["viewer"], "x.csv", io.BytesIO(b"a"), 1)
    importer.cleanup_uploads(app, max_age=-1)
    assert os.listdir(app.upload_dir) == []


def test_viewer_cannot_import_and_editor_cannot_touch_others_datasets(app, users, tmp_path):
    with pytest.raises(AppError) as e:
        import_text(app, users["viewer"], tmp_path, "a.csv", "a\n1\n")
    assert e.value.code == "forbidden"
    res = import_text(app, users["admin"], tmp_path, "a.csv", "a\n1\n", {"visibility": "viewer"})
    for mode in ("append", "replace"):
        with pytest.raises(AppError) as e:
            import_text(app, users["editor"], tmp_path, "b.csv", "a\n2\n", {"mode": mode, "dataset_id": res["dataset_id"]})
        assert e.value.code == "forbidden"


def test_data_db_never_contains_app_tables(app, admin, tmp_path):
    import_text(app, admin, tmp_path, "a.csv", "a\n1\n")
    conn = sqlite3.connect(app.data_path)
    names = {r[0] for r in conn.execute("SELECT name FROM sqlite_master")}
    conn.close()
    assert not names & {"users", "sessions", "audit", "settings"}
