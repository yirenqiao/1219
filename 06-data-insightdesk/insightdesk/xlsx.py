""".xlsx 的读取与写出，只用 zipfile + expat。

读取时的安全措施：
  * 压缩包条目数、解压后总大小、单个条目的压缩比都有上限（防 zip 炸弹）；
  * XML 中出现 DOCTYPE / 实体声明直接拒绝（防实体膨胀与外部实体）；
  * 只按名字读取压缩包成员，从不解压到磁盘。
写出时字符串一律写成 inlineStr 单元格，不生成公式，因此不存在公式注入。
"""
from __future__ import annotations

import math
import re
import struct
import zipfile
import zlib
from datetime import date, datetime, timedelta
from xml.parsers import expat
from xml.sax.saxutils import escape

from .errors import AppError
from .readers import MAX_COLUMNS, Source, detect_header

# 损坏的压缩包在打开 / 读取成员时可能抛出的各种异常（不止 BadZipFile）
ZIP_ERRORS = (zipfile.BadZipFile, zipfile.LargeZipFile, zlib.error, struct.error, EOFError, OSError, KeyError, NotImplementedError,
              RuntimeError, ValueError, OverflowError)
MAX_ENTRIES = 5000
MAX_UNCOMPRESSED = 1024 * 1024 * 1024      # 解压后总大小上限 1 GiB
MAX_RATIO = 200                            # 超过 8 MiB 的条目压缩比上限
RATIO_MIN_SIZE = 8 * 1024 * 1024
MAX_SHARED_CHARS = 300 * 1024 * 1024
MAX_SHEET_COLUMNS = 16384
EXCEL_MAX_ROWS = 1048576
EXCEL_MAX_CELL = 32767

_BUILTIN_DATE = {14: "date", 15: "date", 16: "date", 17: "date", 18: "time", 19: "time", 20: "time", 21: "time",
                 22: "datetime", 27: "date", 28: "date", 29: "date", 30: "date", 31: "date", 32: "time",
                 33: "time", 34: "date", 35: "date", 36: "date", 45: "time", 46: "time", 47: "time",
                 50: "date", 51: "date", 52: "date", 53: "date", 54: "date", 55: "time", 56: "time",
                 57: "date", 58: "date"}


def format_kind(code: str):
    """根据数字格式代码判断是不是日期 / 时间格式。返回 'date' / 'datetime' / 'time' / None。"""
    s = re.sub(r'"[^"]*"', "", code)
    s = re.sub(r"\\.", "", s)
    elapsed = bool(re.search(r"\[(h+|m+|s+)\]", s, re.I))
    s = re.sub(r"\[[^\]]*\]", "", s).lower()
    if s.strip() in ("", "general", "@"):
        return "time" if elapsed else None
    has_date = "y" in s or "d" in s
    has_time = "h" in s or "s" in s or elapsed
    if not has_date and not has_time:
        if "m" in s and not re.search(r"[0#?]", s):
            return "date"  # 只有月份
        return None
    if has_date and has_time:
        return "datetime"
    return "date" if has_date else "time"


def serial_to_text(value: float, kind: str, date1904: bool = False) -> str:
    """Excel 序列号 → ISO 文本。

    1900 日期系统有个著名的 bug：它认为 1900-02-29 存在（序列号 60）。
    因此序列号小于 60 时要多加一天；60 本身映射到 1900-02-28（与 openpyxl 的处理一致）。
    """
    if value != value or value < 0 or value > 2958465.99999:
        return _num_text(value)
    days = math.floor(value)
    secs = int(round((value - days) * 86400))
    if secs >= 86400:
        days, secs = days + 1, 0
    if kind == "time" and days == 0:
        return "%02d:%02d:%02d" % (secs // 3600, secs % 3600 // 60, secs % 60)
    if date1904:
        d = date(1904, 1, 1) + timedelta(days=days)
    else:
        if days == 0:
            return "%02d:%02d:%02d" % (secs // 3600, secs % 3600 // 60, secs % 60)
        if days < 60:
            days += 1
        d = date(1899, 12, 30) + timedelta(days=days)
    if kind == "date" or (kind != "time" and secs == 0 and kind != "datetime"):
        return d.isoformat()
    return "%s %02d:%02d:%02d" % (d.isoformat(), secs // 3600, secs % 3600 // 60, secs % 60)


def _num_text(f: float) -> str:
    if f != f or f in (float("inf"), float("-inf")):
        return ""
    if f == int(f) and abs(f) < 1e15:
        return str(int(f))
    return repr(f)


def _local(name: str) -> str:
    return name.rsplit(":", 1)[-1]


def _forbid(*_a):
    raise AppError("xlsx_unsafe_xml")


def _feed(stream, start=None, end=None, chars=None, chunk: int = 65536):
    """用 expat 流式解析；每喂一块数据就 yield 一次，方便调用方取走已经攒好的结果。"""
    p = expat.ParserCreate()
    p.buffer_text = True
    p.StartDoctypeDeclHandler = _forbid
    p.EntityDeclHandler = _forbid
    p.ExternalEntityRefHandler = _forbid
    if start:
        p.StartElementHandler = start
    if end:
        p.EndElementHandler = end
    if chars:
        p.CharacterDataHandler = chars
    try:
        while True:
            data = stream.read(chunk)
            if not data:
                break
            p.Parse(data, False)
            yield
        p.Parse(b"", True)
        yield
    except expat.ExpatError as e:
        raise AppError("xlsx_invalid", detail="XML: %s" % e) from None
    except ZIP_ERRORS as e:
        raise AppError("xlsx_invalid", detail=str(e)[:200]) from None
    except RecursionError:
        raise AppError("xlsx_invalid", detail="nesting too deep") from None


def open_zip(path: str) -> zipfile.ZipFile:
    try:
        zf = zipfile.ZipFile(path)
    except ZIP_ERRORS as e:
        raise AppError("xlsx_invalid", detail=str(e)[:200]) from None
    infos = zf.infolist()
    if len(infos) > MAX_ENTRIES:
        zf.close()
        raise AppError("xlsx_too_large")
    total = 0
    for zi in infos:
        total += zi.file_size
        if zi.flag_bits & 0x1:
            zf.close()
            raise AppError("xlsx_encrypted")
        if zi.file_size > RATIO_MIN_SIZE and zi.file_size / max(1, zi.compress_size) > MAX_RATIO:
            zf.close()
            raise AppError("xlsx_too_large")
    if total > MAX_UNCOMPRESSED:
        zf.close()
        raise AppError("xlsx_too_large")
    return zf


class Workbook:
    """打开一个 xlsx：解析工作表列表、共享字符串和样式，然后可以流式读取任一工作表。"""

    def __init__(self, path: str):
        self.zf = open_zip(path)
        names = set(self.zf.namelist())
        if "xl/workbook.xml" not in names:
            self.zf.close()
            raise AppError("xlsx_invalid", detail="xl/workbook.xml missing")
        try:
            self.date1904 = False
            self.sheets: list[tuple[str, str]] = []  # (名称, 包内路径)
            self._load_workbook(names)
            self.shared: list[str] = []
            if "xl/sharedStrings.xml" in names:
                self._load_shared()
            self.xf_kinds: list[str | None] = []
            if "xl/styles.xml" in names:
                self._load_styles()
        except Exception:
            self.zf.close()
            raise
        if not self.sheets:
            self.zf.close()
            raise AppError("xlsx_invalid", detail="no worksheets")

    def close(self):
        self.zf.close()

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()

    def _run(self, name, **handlers):
        try:
            with self.zf.open(name) as f:
                for _ in _feed(f, **handlers):
                    pass
        except ZIP_ERRORS as e:
            raise AppError("xlsx_invalid", detail=str(e)[:200]) from None

    def _load_workbook(self, names):
        rels: dict[str, str] = {}
        if "xl/_rels/workbook.xml.rels" in names:
            def rel_start(name, attrs):
                if _local(name) == "Relationship" and "Id" in attrs and "Target" in attrs:
                    rels[attrs["Id"]] = attrs["Target"]
            self._run("xl/_rels/workbook.xml.rels", start=rel_start)
        found = []

        def start(name, attrs):
            ln = _local(name)
            if ln == "sheet":
                rid = next((v for k, v in attrs.items() if _local(k) == "id" and k != "sheetId"), None)
                found.append((attrs.get("name", ""), rid))
            elif ln == "workbookPr" and attrs.get("date1904") in ("1", "true"):
                self.date1904 = True
        self._run("xl/workbook.xml", start=start)
        for i, (name, rid) in enumerate(found):
            target = rels.get(rid or "")
            if target:
                target = target.lstrip("/")
                if not target.startswith("xl/"):
                    target = "xl/" + target
            else:
                target = "xl/worksheets/sheet%d.xml" % (i + 1)
            if target in names and "/worksheets/" in target:  # 跳过图表工作表等非表格内容
                self.sheets.append((name or "Sheet%d" % (i + 1), target))

    def _load_shared(self):
        shared = self.shared
        state = {"si": False, "t": False, "skip": 0, "buf": [], "chars": 0}

        def start(name, attrs):
            ln = _local(name)
            if ln == "si":
                state["si"], state["buf"] = True, []
            elif ln == "rPh":
                state["skip"] += 1  # 日文的注音（振り仮名）不是单元格内容
            elif ln == "t" and state["si"] and not state["skip"]:
                state["t"] = True

        def end(name):
            ln = _local(name)
            if ln == "si":
                s = "".join(state["buf"])
                state["chars"] += len(s)
                if state["chars"] > MAX_SHARED_CHARS:
                    raise AppError("xlsx_too_large")
                shared.append(s)
                state["si"] = False
            elif ln == "rPh":
                state["skip"] -= 1
            elif ln == "t":
                state["t"] = False

        def chars(data):
            if state["t"]:
                state["buf"].append(data)
        self._run("xl/sharedStrings.xml", start=start, end=end, chars=chars)

    def _load_styles(self):
        custom: dict[int, str] = {}
        xfs: list[int] = []
        state = {"in_xfs": False}

        def start(name, attrs):
            ln = _local(name)
            if ln == "numFmt":
                try:
                    custom[int(attrs.get("numFmtId", "-1"))] = attrs.get("formatCode", "")
                except ValueError:
                    pass
            elif ln == "cellXfs":
                state["in_xfs"] = True
            elif ln == "xf" and state["in_xfs"]:
                try:
                    xfs.append(int(attrs.get("numFmtId", "0")))
                except ValueError:
                    xfs.append(0)

        def end(name):
            if _local(name) == "cellXfs":
                state["in_xfs"] = False
        self._run("xl/styles.xml", start=start, end=end)
        for fid in xfs:
            if fid in custom:
                self.xf_kinds.append(format_kind(custom[fid]))
            else:
                self.xf_kinds.append(_BUILTIN_DATE.get(fid))

    def sheet_names(self) -> list[str]:
        return [n for n, _ in self.sheets]

    def resolve_sheet(self, sheet) -> int:
        if sheet is None or sheet == "":
            return 0
        if isinstance(sheet, int) and not isinstance(sheet, bool):
            if 0 <= sheet < len(self.sheets):
                return sheet
        else:
            for i, (n, _) in enumerate(self.sheets):
                if n == sheet:
                    return i
        raise AppError("xlsx_sheet_not_found", sheet=str(sheet)[:80])

    def iter_rows(self, sheet_index: int = 0):
        """流式产出 (行号, [单元格文本或 None, ...])；整行为空的行被跳过。"""
        path = self.sheets[sheet_index][1]
        shared, kinds, d1904 = self.shared, self.xf_kinds, self.date1904
        out: list = []
        st = {"row": None, "rownum": 0, "col": 0, "ctype": "", "style": None, "cap": None, "buf": [],
              "next_col": 0, "skip": 0, "in_is": False}

        def start(name, attrs):
            ln = _local(name)
            if ln == "row":
                st["row"] = []
                try:
                    st["rownum"] = int(attrs.get("r", st["rownum"] + 1))
                except ValueError:
                    st["rownum"] += 1
                st["next_col"] = 0
            elif ln == "c" and st["row"] is not None:
                ref = attrs.get("r", "")
                col = 0
                for ch in ref:
                    o = ord(ch) | 0x20
                    if 97 <= o <= 122:
                        col = col * 26 + (o - 96)
                    else:
                        break
                col = col - 1 if col else st["next_col"]
                if col >= MAX_SHEET_COLUMNS:
                    raise AppError("xlsx_invalid", detail="bad cell reference %s" % ref[:20])
                if col >= MAX_COLUMNS:
                    raise AppError("too_many_columns", count=col + 1, max=MAX_COLUMNS)
                st["col"], st["next_col"] = col, col + 1
                st["ctype"] = attrs.get("t", "n")
                try:
                    st["style"] = int(attrs["s"]) if "s" in attrs else None
                except ValueError:
                    st["style"] = None
                st["buf"] = []
            elif ln == "v":
                st["cap"] = "v"
            elif ln == "is":
                st["in_is"] = True
            elif ln == "rPh":
                st["skip"] += 1
            elif ln == "t" and st["in_is"] and not st["skip"]:
                st["cap"] = "t"

        def chars(data):
            if st["cap"]:
                st["buf"].append(data)

        def end(name):
            ln = _local(name)
            if ln in ("v", "t"):
                st["cap"] = None
            elif ln == "rPh":
                st["skip"] -= 1
            elif ln == "is":
                st["in_is"] = False
            elif ln == "c" and st["row"] is not None:
                raw = "".join(st["buf"])
                st["buf"] = []
                t = st["ctype"]
                val = None
                if t == "s":
                    try:
                        val = shared[int(raw)]
                    except (ValueError, IndexError):
                        val = None
                elif t in ("inlineStr", "str"):
                    val = raw
                elif t == "b":
                    val = "TRUE" if raw.strip() in ("1", "true") else "FALSE"
                elif t == "e":
                    val = None  # 公式错误（#DIV/0! 等）按空值处理
                elif t == "d":
                    val = raw.strip()
                elif raw.strip():
                    try:
                        f = float(raw)
                        kind = kinds[st["style"]] if st["style"] is not None and st["style"] < len(kinds) else None
                        val = serial_to_text(f, kind, d1904) if kind else _num_text(f)
                    except ValueError:
                        val = raw
                if val is not None and val != "":
                    row = st["row"]
                    col = st["col"]
                    if col >= len(row):
                        row.extend([None] * (col + 1 - len(row)))
                    row[col] = val
            elif ln == "row":
                if st["row"]:
                    out.append((st["rownum"], st["row"]))
                st["row"] = None

        try:
            f = self.zf.open(path)
        except ZIP_ERRORS as e:
            raise AppError("xlsx_invalid", detail=str(e)[:200]) from None
        with f:
            for _ in _feed(f, start=start, end=end, chars=chars):
                if out:
                    yield from out
                    out.clear()


class XlsxSource(Source):
    fmt = "xlsx"

    def __init__(self, path: str, options: dict | None = None, filename: str = ""):
        o = dict(options or {})
        self.path = path
        with Workbook(path) as wb:
            self.sheet_names = wb.sheet_names()
            self.sheet_index = wb.resolve_sheet(o.get("sheet"))
            first = []
            for _, row in wb.iter_rows(self.sheet_index):
                first.append(row)
                if len(first) >= 200:
                    break
        if not first:
            raise AppError("empty_sheet", sheet=self.sheet_names[self.sheet_index])
        has_header = o["header"] if isinstance(o.get("header"), bool) else detect_header(first[:50])
        width = max(len(r) for r in first)
        self.header = [("" if c is None else c) for c in first[0]] + [""] * (width - len(first[0])) \
            if has_header else [""] * width
        self.has_header = has_header
        self.options = {"sheet": self.sheet_names[self.sheet_index], "header": has_header}
        self.check_width()

    def rows(self):
        with Workbook(self.path) as wb:
            skip = self.has_header
            for num, row in wb.iter_rows(self.sheet_index):
                if skip:
                    skip = False
                    continue
                yield num, row


# ---------- 写出 ----------
_ILLEGAL_XML = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")
_CT = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
       '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
       '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
       '<Default Extension="xml" ContentType="application/xml"/>'
       '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.'
       'spreadsheetml.sheet.main+xml"/>'
       '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.'
       'spreadsheetml.worksheet+xml"/>'
       '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.'
       'spreadsheetml.styles+xml"/></Types>')
_RELS = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
         '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
         '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/'
         'officeDocument" Target="xl/workbook.xml"/></Relationships>')
_WB_RELS = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/'
            'worksheet" Target="worksheets/sheet1.xml"/>'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/'
            'styles" Target="styles.xml"/></Relationships>')
_STYLES = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
           '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
           '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>'
           '<font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
           '<fills count="2"><fill><patternFill patternType="none"/></fill>'
           '<fill><patternFill patternType="gray125"/></fill></fills>'
           '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
           '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
           '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
           '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>'
           '</styleSheet>')


def _col_letters(i: int) -> str:
    s = ""
    i += 1
    while i:
        i, r = divmod(i - 1, 26)
        s = chr(65 + r) + s
    return s


def _xml_text(s: str) -> str:
    return escape(_ILLEGAL_XML.sub("", s[:EXCEL_MAX_CELL]))


def write_xlsx(fileobj, columns, rows, sheet_name: str = "Sheet1") -> dict:
    """把结果集写成 xlsx（流式）。返回 {'rows': 写入的数据行数, 'truncated': 是否因 Excel 行数上限被截断}。"""
    sheet_name = re.sub(r"[\[\]:*?/\\\x00-\x1f]", "_", sheet_name).strip("'")[:31] or "Sheet1"
    letters = [_col_letters(i) for i in range(len(columns))]
    written, truncated = 0, False
    with zipfile.ZipFile(fileobj, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", _CT)
        zf.writestr("_rels/.rels", _RELS)
        zf.writestr("xl/workbook.xml",
                    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
                    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
                    '<sheets><sheet name="%s" sheetId="1" r:id="rId1"/></sheets></workbook>'
                    % escape(sheet_name, {'"': "&quot;"}))
        zf.writestr("xl/_rels/workbook.xml.rels", _WB_RELS)
        zf.writestr("xl/styles.xml", _STYLES)
        with zf.open("xl/worksheets/sheet1.xml", "w", force_zip64=True) as w:
            w.write(b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                    b'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>')
            cells = "".join('<c r="%s1" t="inlineStr" s="1"><is><t xml:space="preserve">%s</t></is></c>'
                            % (letters[i], _xml_text(str(c))) for i, c in enumerate(columns))
            w.write(('<row r="1">%s</row>' % cells).encode("utf-8"))
            r = 1
            buf = []
            for row in rows:
                if r >= EXCEL_MAX_ROWS:
                    truncated = True
                    break
                r += 1
                parts = ['<row r="%d">' % r]
                for i, v in enumerate(row):
                    if v is None or i >= len(letters):
                        continue
                    if v is True or v is False:
                        parts.append('<c r="%s%d" t="b"><v>%d</v></c>' % (letters[i], r, v))
                    elif isinstance(v, int):
                        if abs(v) < 10 ** 15:
                            parts.append('<c r="%s%d"><v>%d</v></c>' % (letters[i], r, v))
                        else:  # 超过 15 位有效数字的整数写成文本，避免 Excel 丢精度
                            parts.append('<c r="%s%d" t="inlineStr"><is><t>%d</t></is></c>' % (letters[i], r, v))
                    elif isinstance(v, float):
                        if v == v and v not in (float("inf"), float("-inf")):
                            parts.append('<c r="%s%d"><v>%r</v></c>' % (letters[i], r, v))
                    else:
                        if isinstance(v, (bytes, bytearray, memoryview)):
                            v = "0x" + bytes(v[:64]).hex()
                        parts.append('<c r="%s%d" t="inlineStr"><is><t xml:space="preserve">%s</t></is></c>'
                                     % (letters[i], r, _xml_text(str(v))))
                parts.append("</row>")
                buf.append("".join(parts))
                written += 1
                if len(buf) >= 2000:
                    w.write("".join(buf).encode("utf-8"))
                    buf = []
            if buf:
                w.write("".join(buf).encode("utf-8"))
            w.write(b"</sheetData></worksheet>")
    return {"rows": written, "truncated": truncated}


def build_xlsx_bytes(sheets: dict) -> bytes:
    """测试与示例用：用多张工作表生成 xlsx 字节串。sheets = {名称: [[单元格, ...], ...]}。

    单元格可以是 str / int / float / bool / None / date / datetime（日期写成带日期格式的序列号）。
    字符串走共享字符串表，以便覆盖读取器的这条路径。
    """
    import io
    shared: dict[str, int] = {}
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        ct = _CT.replace('<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-'
                         'officedocument.spreadsheetml.worksheet+xml"/>', "")
        over = "".join('<Override PartName="/xl/worksheets/sheet%d.xml" ContentType="application/vnd.openxmlformats-'
                       'officedocument.spreadsheetml.worksheet+xml"/>' % (i + 1) for i in range(len(sheets)))
        over += ('<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-'
                 'officedocument.spreadsheetml.sharedStrings+xml"/>')
        zf.writestr("[Content_Types].xml", ct.replace("</Types>", over + "</Types>"))
        zf.writestr("_rels/.rels", _RELS)
        sheet_tags, rel_tags = [], []
        for i, name in enumerate(sheets):
            sheet_tags.append('<sheet name="%s" sheetId="%d" r:id="rId%d"/>'
                              % (escape(name, {'"': "&quot;"}), i + 1, i + 1))
            rel_tags.append('<Relationship Id="rId%d" Type="http://schemas.openxmlformats.org/officeDocument/2006/'
                            'relationships/worksheet" Target="worksheets/sheet%d.xml"/>' % (i + 1, i + 1))
        zf.writestr("xl/workbook.xml",
                    '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/'
                    'spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/'
                    'relationships"><sheets>%s</sheets></workbook>' % "".join(sheet_tags))
        zf.writestr("xl/_rels/workbook.xml.rels",
                    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/'
                    'package/2006/relationships">%s<Relationship Id="rId900" Type="http://schemas.openxmlformats.org/'
                    'officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId901" '
                    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" '
                    'Target="sharedStrings.xml"/></Relationships>' % "".join(rel_tags))
        # 样式：0 常规，1 日期（内置 14），2 日期时间（内置 22）
        zf.writestr("xl/styles.xml", _STYLES.replace(
            '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
            '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>',
            '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
            '<xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
            '<xf numFmtId="22" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'))
        for i, rows in enumerate(sheets.values()):
            parts = ['<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/'
                     'spreadsheetml/2006/main"><sheetData>']
            for r, row in enumerate(rows, 1):
                parts.append('<row r="%d">' % r)
                for c, v in enumerate(row):
                    ref = "%s%d" % (_col_letters(c), r)
                    if v is None:
                        continue
                    if isinstance(v, bool):
                        parts.append('<c r="%s" t="b"><v>%d</v></c>' % (ref, v))
                    elif isinstance(v, datetime):
                        serial = (v - datetime(1899, 12, 30)).total_seconds() / 86400
                        parts.append('<c r="%s" s="2"><v>%r</v></c>' % (ref, serial))
                    elif isinstance(v, date):
                        parts.append('<c r="%s" s="1"><v>%d</v></c>' % (ref, (v - date(1899, 12, 30)).days))
                    elif isinstance(v, (int, float)):
                        parts.append('<c r="%s"><v>%r</v></c>' % (ref, v))
                    else:
                        idx = shared.setdefault(str(v), len(shared))
                        parts.append('<c r="%s" t="s"><v>%d</v></c>' % (ref, idx))
                parts.append("</row>")
            parts.append("</sheetData></worksheet>")
            zf.writestr("xl/worksheets/sheet%d.xml" % (i + 1), "".join(parts))
        sst = "".join('<si><t xml:space="preserve">%s</t></si>' % _xml_text(s) for s in shared)
        zf.writestr("xl/sharedStrings.xml",
                    '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/'
                    'spreadsheetml/2006/main" count="%d" uniqueCount="%d">%s</sst>' % (len(shared), len(shared), sst))
    return out.getvalue()
