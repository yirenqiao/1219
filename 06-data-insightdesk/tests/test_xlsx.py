"""xlsx 读取与写出：共享 / 内联字符串、日期格式、多工作表、1900 闰年 bug，以及恶意文件。"""
import io
import zipfile
from datetime import date, datetime

import pytest

from insightdesk import readers, xlsx
from insightdesk.errors import AppError

from conftest import write

NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
REL = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'


def raw_xlsx(sheet_xml, shared=None, styles=None, workbook=None, extra=None):
    """手工拼一个 xlsx，便于构造各种非常规结构。"""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", "<Types/>")
        zf.writestr("xl/workbook.xml", workbook or
                    '<workbook %s %s><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>' % (NS, REL))
        zf.writestr("xl/_rels/workbook.xml.rels",
                    '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>')
        zf.writestr("xl/worksheets/sheet1.xml", sheet_xml)
        if shared is not None:
            zf.writestr("xl/sharedStrings.xml", shared)
        if styles is not None:
            zf.writestr("xl/styles.xml", styles)
        for name, data in (extra or {}).items():
            zf.writestr(name, data)
    return buf.getvalue()


def read(tmp_path, data, options=None, name="t.xlsx"):
    src = readers.open_source(write(tmp_path, name, data, "wb"), name, options or {})
    return src, [r for _, r in src.rows()]


def test_basic_types_dates_and_multiple_sheets(tmp_path):
    data = xlsx.build_xlsx_bytes({
        "订单": [["id", "金额", "日期", "时间", "会员"], [1, 12.5, date(2024, 1, 5), datetime(2024, 1, 5, 13, 30, 15), True],
               [2, None, date(1999, 12, 31), None, False], [3, 1e20, None, None, None]],
        "Sheet 2": [["k", "v"], ["a", 1]],
    })
    src, rows = read(tmp_path, data)
    assert src.sheet_names == ["订单", "Sheet 2"] and src.header == ["id", "金额", "日期", "时间", "会员"]
    assert rows[0] == ["1", "12.5", "2024-01-05", "2024-01-05 13:30:15", "TRUE"]
    assert rows[1] == ["2", None, "1999-12-31", None, "FALSE"]       # 空单元格保持为空
    assert rows[2][:2] == ["3", "1e+20"]
    src2, rows2 = read(tmp_path, data, {"sheet": "Sheet 2"})
    assert rows2 == [["a", "1"]]
    assert read(tmp_path, data, {"sheet": 1})[1] == [["a", "1"]]
    with pytest.raises(AppError) as e:
        read(tmp_path, data, {"sheet": "nope"})
    assert e.value.code == "xlsx_sheet_not_found"


def test_shared_strings_rich_text_and_phonetic_runs(tmp_path):
    shared = ('<sst %s><si><t>plain</t></si>'
              '<si><r><t>rich </t></r><r><rPr><b/></rPr><t>text</t></r></si>'
              '<si><t>東京</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh><phoneticPr fontId="1"/></si>'
              '<si><t xml:space="preserve">  spaced  </t></si><si><t/></si></sst>' % NS)
    sheet = ('<worksheet %s><sheetData>'
             '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>'
             '<row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2" t="s"><v>4</v></c><c r="C2" t="s"><v>99</v></c></row>'
             '</sheetData></worksheet>' % NS)
    _, rows = read(tmp_path, raw_xlsx(sheet, shared), {"header": False})
    assert rows == [["plain", "rich text", "東京"], ["  spaced  "]]      # 注音不混进内容；越界的索引当空


def test_inline_strings_formula_strings_errors_and_missing_refs(tmp_path):
    sheet = ('<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>'
             '<x:row><x:c t="inlineStr"><x:is><x:t>a &amp; b</x:t></x:is></x:c><x:c t="str"><x:f>A1&amp;"!"</x:f><x:v>calc</x:v></x:c>'
             '<x:c t="e"><x:v>#DIV/0!</x:v></x:c><x:c><x:v>4.0</x:v></x:c></x:row>'
             '<x:row><x:c r="D2"><x:v>0.1</x:v></x:c><x:c r="B2" t="b"><x:v>1</x:v></x:c></x:row>'
             '<x:row r="9"/><x:row r="10"><x:c r="A10" t="d"><x:v>2024-03-01T00:00:00</x:v></x:c></x:row>'
             '</x:sheetData></x:worksheet>')
    _, rows = read(tmp_path, raw_xlsx(sheet), {"header": False})
    assert rows[0] == ["a & b", "calc", None, "4"]          # 带命名空间前缀、没有 r 属性也能读；公式取缓存值
    assert rows[1] == [None, "TRUE", None, "0.1"]
    assert rows[2] == ["2024-03-01T00:00:00"]              # 空行被跳过


@pytest.mark.parametrize("serial,kind,expected", [
    (1, "date", "1900-01-01"), (59, "date", "1900-02-28"), (60, "date", "1900-02-28"),     # 60 = 不存在的 1900-02-29
    (61, "date", "1900-03-01"), (45296, "date", "2024-01-05"), (45296.5, "datetime", "2024-01-05 12:00:00"),
    (45296.999999, "datetime", "2024-01-06 00:00:00"),       # 四舍五入到秒后进位
    (0.75, "time", "18:00:00"), (45296.25, "date", "2024-01-05"), (2958465, "date", "9999-12-31"),
])
def test_serial_dates_and_1900_leap_bug(serial, kind, expected):
    assert xlsx.serial_to_text(serial, kind) == expected


def test_serial_out_of_range_and_1904_system():
    assert xlsx.serial_to_text(-5, "date") == "-5"
    assert xlsx.serial_to_text(3e6, "date") == "3000000"
    assert xlsx.serial_to_text(0, "date", date1904=True) == "1904-01-01"
    assert xlsx.serial_to_text(43834, "date", date1904=True) == "2024-01-05"


@pytest.mark.parametrize("code,kind", [
    ("yyyy-mm-dd", "date"), ("m/d/yy h:mm", "datetime"), ("h:mm:ss AM/PM", "time"), ("[h]:mm", "time"),
    ('yyyy"年"m"月"d"日"', "date"), ("[$-411]ggge\"年\"m\"月\"d\"日\"", "date"), ("0.00", None), ("#,##0", None),
    ("General", None), ("0.00E+00", None), ('"day "0', None), ("[Red]0.0", None), ("@", None), ("mmm-yy", "date"),
    ("0%", None), ('#,##0.00" d"', None),
])
def test_number_format_classification(code, kind):
    assert xlsx.format_kind(code) == kind


def test_custom_and_builtin_date_styles_and_date1904(tmp_path):
    styles = ('<styleSheet %s><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy/mm/dd hh:mm"/></numFmts>'
              '<cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="2"/></cellXfs></styleSheet>' % NS)
    sheet = ('<worksheet %s><sheetData><row r="1"><c r="A1" s="1"><v>45296</v></c><c r="B1" s="2"><v>45296.5</v></c>'
             '<c r="C1" s="3"><v>45296</v></c><c r="D1" s="77"><v>7</v></c></row></sheetData></worksheet>' % NS)
    _, rows = read(tmp_path, raw_xlsx(sheet, styles=styles), {"header": False})
    assert rows == [["2024-01-05", "2024-01-05 12:00:00", "45296", "7"]]
    wb = '<workbook %s %s><workbookPr date1904="1"/><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>' % (NS, REL)
    _, rows = read(tmp_path, raw_xlsx(sheet, styles=styles, workbook=wb), {"header": False})
    assert rows[0][0] == "2028-01-06"


def test_writer_roundtrip_and_no_formulas(tmp_path):
    cols = ["id", "名前", "=danger", "big"]
    data = [[1, "山田", "=1+1", 2 ** 60], [2, None, "@cmd", 1.25], [3, "a\x00b\x0bc", "+x", float("nan")], [4, "<&>\"'", "-y", True]]
    p = tmp_path / "out.xlsx"
    with open(p, "wb") as f:
        info = xlsx.write_xlsx(f, cols, data, "My/Sheet*[1]")
    assert info == {"rows": 4, "truncated": False}
    with zipfile.ZipFile(p) as zf:
        sheet = zf.read("xl/worksheets/sheet1.xml").decode()
        assert "<f>" not in sheet and "<f " not in sheet          # 没有任何公式单元格
        assert 't="inlineStr"' in sheet
        assert b"My_Sheet__1_" in zf.read("xl/workbook.xml")
    src, rows = read(tmp_path, p.read_bytes(), name="out.xlsx")
    assert src.header == cols
    assert rows[0] == ["1", "山田", "=1+1", str(2 ** 60)]          # 超过 15 位有效数字的整数以文本保存，不丢精度
    assert rows[1] == ["2", None, "@cmd", "1.25"]
    assert rows[2] == ["3", "abc", "+x"]                            # 非法 XML 字符被去掉；NaN 留空
    assert rows[3] == ["4", "<&>\"'", "-y", "TRUE"]


def test_writer_truncates_at_excel_row_limit(tmp_path, monkeypatch):
    monkeypatch.setattr(xlsx, "EXCEL_MAX_ROWS", 4)
    with open(tmp_path / "o.xlsx", "wb") as f:
        info = xlsx.write_xlsx(f, ["a"], ([i] for i in range(10)))
    assert info == {"rows": 3, "truncated": True}


# ---------- 恶意 / 损坏的文件 ----------
def test_zip_bomb_is_rejected(tmp_path):
    sheet = b'<worksheet><sheetData>' + b'<row><c><v>1</v></c></row>' * 1 + b" " * (40 * 1024 * 1024) + b'</sheetData></worksheet>'
    data = raw_xlsx(sheet)
    assert len(data) < 200 * 1024                                   # 压缩后很小，解开 40 MB
    with pytest.raises(AppError) as e:
        read(tmp_path, data)
    assert e.value.code == "xlsx_too_large"


def test_total_uncompressed_size_limit(tmp_path, monkeypatch):
    monkeypatch.setattr(xlsx, "MAX_UNCOMPRESSED", 1000)
    with pytest.raises(AppError) as e:
        read(tmp_path, xlsx.build_xlsx_bytes({"S": [["a"], ["b" * 5000]]}))
    assert e.value.code == "xlsx_too_large"


def test_too_many_zip_entries(tmp_path, monkeypatch):
    monkeypatch.setattr(xlsx, "MAX_ENTRIES", 10)
    data = raw_xlsx("<worksheet/>", extra={"junk/%d" % i: "x" for i in range(20)})
    with pytest.raises(AppError) as e:
        read(tmp_path, data)
    assert e.value.code == "xlsx_too_large"


BILLION_LAUGHS = ('<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol">'
                  '<!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">'
                  '<!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">]>')
XXE = '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>'


@pytest.mark.parametrize("part", ["sheet", "shared", "styles", "workbook"])
@pytest.mark.parametrize("prolog", [BILLION_LAUGHS, XXE])
def test_xml_entity_attacks_are_rejected_in_every_part(tmp_path, part, prolog):
    ent = "&lol3;" if "lol" in prolog else "&xxe;"
    sheet = '<worksheet %s><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>' % NS
    shared = '<sst %s><si><t>x</t></si></sst>' % NS
    styles = '<styleSheet %s/>' % NS
    wb = None
    if part == "sheet":
        sheet = prolog + '<worksheet %s><sheetData><row><c t="inlineStr"><is><t>%s</t></is></c></row></sheetData></worksheet>' % (NS, ent)
    elif part == "shared":
        shared = prolog + '<sst %s><si><t>%s</t></si></sst>' % (NS, ent)
    elif part == "styles":
        styles = prolog + styles
    else:
        wb = prolog + '<workbook %s %s><sheets><sheet name="%s" sheetId="1" r:id="rId1"/></sheets></workbook>' % (NS, REL, "s")
    with pytest.raises(AppError) as e:
        read(tmp_path, raw_xlsx(sheet, shared, styles, wb))
    assert e.value.code == "xlsx_unsafe_xml"


@pytest.mark.parametrize("data", [b"", b"not a zip at all", b"PK\x03\x04" + b"\x00" * 50,
                                  xlsx.build_xlsx_bytes({"S": [["a"]]})[:300]])
def test_corrupt_files_give_clean_errors(tmp_path, data):
    with pytest.raises(AppError) as e:
        read(tmp_path, data)
    assert e.value.code in ("xlsx_invalid", "empty_file")


def test_structurally_wrong_packages(tmp_path):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("hello.txt", "hi")
    with pytest.raises(AppError) as e:
        read(tmp_path, buf.getvalue())
    assert e.value.code == "xlsx_invalid"
    for bad_sheet in ["<worksheet><sheetData><row><c><v>1</v></c></row>", "<<<>>>", "\x00\x01\x02"]:
        with pytest.raises(AppError) as e:
            read(tmp_path, raw_xlsx(bad_sheet))
        assert e.value.code == "xlsx_invalid"
    empty = '<worksheet %s><sheetData/></worksheet>' % NS
    with pytest.raises(AppError) as e:
        read(tmp_path, raw_xlsx(empty))
    assert e.value.code == "empty_sheet"


def test_path_traversal_targets_and_absurd_cell_refs(tmp_path):
    wb_rels_target = raw_xlsx("<worksheet/>", extra={})
    # 关系文件指向包外路径：只按名字在包内查找，找不到就没有工作表
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("xl/workbook.xml", '<workbook %s %s><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>' % (NS, REL))
        zf.writestr("xl/_rels/workbook.xml.rels", '<Relationships><Relationship Id="rId1" Target="../../../etc/passwd"/></Relationships>')
    with pytest.raises(AppError) as e:
        read(tmp_path, buf.getvalue())
    assert e.value.code == "xlsx_invalid"
    assert wb_rels_target
    for ref in ("XFD1", "ZZZZZZZZ1"):
        sheet = '<worksheet %s><sheetData><row r="1"><c r="%s"><v>1</v></c></row></sheetData></worksheet>' % (NS, ref)
        with pytest.raises(AppError) as e:
            read(tmp_path, raw_xlsx(sheet))
        assert e.value.code in ("too_many_columns", "xlsx_invalid")


def test_encrypted_flag_is_rejected(tmp_path):
    data = bytearray(xlsx.build_xlsx_bytes({"S": [["a"], ["b"]]}))
    # 把每个本地文件头和中央目录项的“加密”标志位置 1
    for sig, off in ((b"PK\x03\x04", 6), (b"PK\x01\x02", 8)):
        i = data.find(sig)
        while i >= 0:
            data[i + off] |= 1
            i = data.find(sig, i + 4)
    with pytest.raises(AppError) as e:
        read(tmp_path, bytes(data))
    assert e.value.code == "xlsx_encrypted"
