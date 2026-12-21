"""把各种文件读成“表头 + 行流”。

每种格式提供一个 Source：header 是原始列名列表，rows() 逐行产出 (行号, 值列表)，
全程流式读取，不会把整个文件载入内存（JSON 的“外层包了一层对象”的写法除外，有大小上限）。
"""
from __future__ import annotations

import codecs
import csv
import io
import json
import os
import re
from collections import Counter

from . import infer
from .errors import AppError

SAMPLE_BYTES = 256 * 1024
MAX_COLUMNS = 1000
MAX_NAME_LEN = 100
MAX_FIELD_CHARS = 1024 * 1024       # 单个单元格 1M 字符上限
MAX_WRAPPED_JSON = 64 * 1024 * 1024  # 非流式 JSON（外层是对象）的大小上限
JSON_KEY_SAMPLE = 10000

# 界面上可选的编码 → Python 编解码器
ENCODINGS = {
    "utf-8": "utf-8-sig", "utf-16": "utf-16", "utf-16-le": "utf-16-le", "utf-16-be": "utf-16-be",
    "gbk": "gb18030", "big5": "big5hkscs", "shift_jis": "cp932", "euc-jp": "euc_jp", "euc-kr": "cp949",
    "latin-1": "cp1252",
}
DELIMITERS = {",": ",", "\t": "\t", ";": ";", "|": "|", "tab": "\t", "comma": ",", "semicolon": ";", "pipe": "|",
              "space": " ", " ": " "}
RESERVED_COLUMN_NAMES = {"rowid", "_rowid_", "oid"}

csv.field_size_limit(MAX_FIELD_CHARS)


# ---------- 编码 ----------
def detect_encoding(sample: bytes) -> str:
    """猜测文本编码，返回 ENCODINGS 的键。

    顺序：BOM → 无 BOM 的 UTF-16（看 NUL 字节分布）→ UTF-8（允许极少量坏字节）→
    按双字节的字节分布区分 GBK 与 Shift_JIS → 兜底 latin-1。
    """
    if sample.startswith(codecs.BOM_UTF8):
        return "utf-8"
    if sample.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        return "utf-16"
    if len(sample) >= 4:
        even = sample[0::2].count(0) / max(1, len(sample[0::2]))
        odd = sample[1::2].count(0) / max(1, len(sample[1::2]))
        if odd > 0.3 and even < 0.05:
            return "utf-16-le"
        if even > 0.3 and odd < 0.05:
            return "utf-16-be"
    if sample.isascii():
        return "utf-8"
    # 样本可能在多字节字符中间被截断，用增量解码器并忽略末尾的残缺
    try:
        codecs.getincrementaldecoder("utf-8")("strict").decode(sample, False)
        return "utf-8"
    except UnicodeDecodeError:
        pass
    text = sample.decode("utf-8", "replace")
    bad = text.count("\ufffd")
    good = sum(1 for ch in text if ord(ch) > 127) - bad
    if good > 0 and bad / (bad + good) < 0.02:
        return "utf-8"  # 基本是 UTF-8，只混进了几个坏字节：按 UTF-8 读，坏字节替换为 �

    def decodes(codec):
        try:
            codecs.getincrementaldecoder(codec)("strict").decode(sample, False)
            return True
        except UnicodeDecodeError:
            return False

    # 统计“像 GB2312 的双字节”占比：GB2312 的首尾字节都在 0xA1-0xFE；
    # Shift_JIS 的首字节在 0x81-0x9F / 0xE0-0xEF，尾字节常小于 0xA1，且半角片假名是单字节 0xA1-0xDF。
    gb_pairs = other = 0
    i, n = 0, len(sample)
    while i < n - 1:
        b = sample[i]
        if b < 0x80:
            i += 1
            continue
        if 0xA1 <= b <= 0xF7 and 0xA1 <= sample[i + 1] <= 0xFE:
            gb_pairs += 1
        else:
            other += 1
        i += 2
    gb_ratio = gb_pairs / max(1, gb_pairs + other)
    can_gbk, can_sjis = decodes("gb18030"), decodes("cp932")
    if can_gbk and can_sjis:
        if gb_ratio >= 0.9:
            # EUC-JP 与 GB2312 字节结构相同；出现大量假名区（0xA4/0xA5 开头）时更可能是 EUC-JP
            kana = sum(1 for j in range(0, n - 1) if sample[j] in (0xA4, 0xA5) and sample[j + 1] >= 0xA1)
            if decodes("euc_jp") and kana / max(1, gb_pairs) > 0.25:
                return "euc-jp"
            return "gbk"
        return "shift_jis"
    if can_sjis:
        return "shift_jis"
    if can_gbk:
        return "gbk"
    if decodes("big5hkscs"):
        return "big5"
    return "latin-1"


def read_sample(path: str, encoding: str | None):
    """读取文件开头的一段并解码。返回 (文本, 编码名, 样本是否就是整个文件)。"""
    with open(path, "rb") as f:
        raw = f.read(SAMPLE_BYTES)
        whole = not f.read(1)
    enc = encoding if encoding in ENCODINGS else detect_encoding(raw)
    text = codecs.getincrementaldecoder(ENCODINGS[enc])("replace").decode(raw, whole)
    if text.startswith("\ufeff"):
        text = text[1:]
    if not whole:
        cut = max(text.rfind("\n"), text.rfind("\r"))
        if cut > 0:
            text = text[: cut + 1]
    return text, enc, whole


# ---------- CSV 方言 ----------
def _try_parse(sample: str, delimiter: str, quote: str, limit: int = 300):
    rows = []
    try:
        for row in csv.reader(io.StringIO(sample, newline=""), delimiter=delimiter, quotechar=quote):
            if row:
                rows.append(row)
                if len(rows) >= limit:
                    break
    except csv.Error:
        pass
    return rows


def sniff_quote(sample: str) -> str:
    if '"' in sample:
        return '"'
    lines = [ln for ln in sample.splitlines()[:50] if ln.strip()]
    wrapped = sum(1 for ln in lines if re.search(r"(^|[,;\t|])'[^']*'([,;\t|]|$)", ln))
    return "'" if lines and wrapped >= max(2, len(lines) // 2) else '"'


def sniff_delimiter(sample: str, quote: str = '"', prefer: str | None = None) -> str:
    """对每个候选分隔符按引号规则试解析，选“各行列数最一致且列数最多”的那个。"""
    best, best_key = ",", (0.0, 0)
    for d in (",", "\t", ";", "|"):
        rows = _try_parse(sample, d, quote)
        if not rows:
            continue
        counts = Counter(len(r) for r in rows)
        width, freq = max(counts.items(), key=lambda kv: (kv[1], kv[0]))
        if width < 2:
            continue
        key = (round(freq / len(rows), 2) + (0.001 if d == prefer else 0), width)
        if key > best_key:
            best, best_key = d, key
    return best


def detect_header(rows) -> bool:
    """第一行是否是表头：第一行出现数字 / 日期样式的单元格，或全部为空，就认为不是。"""
    if not rows:
        return False
    first = [("" if c is None else str(c)).strip() for c in rows[0]]
    if not any(first):
        return False
    for cell in first:
        if cell and infer.classify_value(cell) != "text":
            return False
    return True


def clean_column_names(raw) -> list[str]:
    """把原始列名整理成可用的、互不重复的列名（大小写不敏感）。

    去控制字符与首尾空白、空名补 col_N、超长截断、与 rowid 冲突的加下划线、重名加 _2 _3。
    SQL 关键字、emoji、引号都允许——生成 SQL 时统一加引号转义。
    """
    names, seen = [], set()
    for i, name in enumerate(raw):
        s = "" if name is None else str(name)
        s = re.sub(r"[\x00-\x1f\x7f\u2028\u2029]+", " ", s)
        s = re.sub(r"\s+", " ", s).strip()[:MAX_NAME_LEN].strip()
        if not s:
            s = "col_%d" % (i + 1)
        if s.lower() in RESERVED_COLUMN_NAMES:
            s += "_"
        base, k = s, 2
        while s.lower() in seen:
            suffix = "_%d" % k
            s = base[: MAX_NAME_LEN - len(suffix)] + suffix
            k += 1
        seen.add(s.lower())
        names.append(s)
    return names


class Source:
    """一个可重复遍历的表格数据源。"""
    fmt = ""
    header: list[str]
    options: dict

    def rows(self):
        raise NotImplementedError

    def check_width(self):
        if len(self.header) > MAX_COLUMNS:
            raise AppError("too_many_columns", count=len(self.header), max=MAX_COLUMNS)
        if not self.header:
            raise AppError("empty_file")


class CsvSource(Source):
    fmt = "csv"

    def __init__(self, path: str, options: dict | None = None, filename: str = ""):
        o = dict(options or {})
        self.path = path
        sample, enc, whole = read_sample(path, o.get("encoding"))
        if not sample.strip():
            raise AppError("empty_file")
        quote = o.get("quote") if o.get("quote") in ('"', "'") else sniff_quote(sample)
        delim = DELIMITERS.get(o.get("delimiter") or "")
        if not delim:
            prefer = "\t" if filename.lower().endswith((".tsv", ".tab")) else None
            delim = sniff_delimiter(sample, quote, prefer)
        first_rows = _try_parse(sample, delim, quote, 50)
        if not first_rows:
            raise AppError("empty_file")
        has_header = o["header"] if isinstance(o.get("header"), bool) else detect_header(first_rows)
        width = max(len(r) for r in first_rows)
        if has_header:
            self.header = list(first_rows[0])
            # 数据行比表头宽时，给多出来的列补名字，避免无声丢列
            widths = Counter(len(r) for r in first_rows[1:])
            if widths:
                common = max(widths.items(), key=lambda kv: (kv[1], kv[0]))[0]
                if common > len(self.header):
                    self.header += [""] * (common - len(self.header))
        else:
            self.header = [""] * width
        self.has_header = has_header
        self.encoding, self.delimiter, self.quote = enc, delim, quote
        self.options = {"encoding": enc, "delimiter": delim, "quote": quote, "header": has_header}
        self.replaced_chars = 0
        self.check_width()

    def rows(self):
        codec = ENCODINGS[self.encoding]
        raw = open(self.path, "rb")
        self._raw, self._size = raw, max(1, os.fstat(raw.fileno()).st_size)
        with io.TextIOWrapper(raw, encoding=codec, errors="replace", newline="") as f:
            reader = csv.reader(f, delimiter=self.delimiter, quotechar=self.quote)
            skip = self.has_header
            try:
                for row in reader:
                    if not row:
                        continue
                    if skip:
                        skip = False
                        continue
                    yield reader.line_num, row
            except csv.Error as e:
                raise AppError("csv_parse_error", line=reader.line_num, detail=str(e)) from None


def _csv_progress(self) -> float:
    """已读取的字节占比（近似值，用于进度条）。"""
    try:
        return self._raw.tell() / self._size
    except (ValueError, AttributeError, OSError):
        return 0.0


CsvSource.progress = _csv_progress


def _flatten(obj: dict, prefix: str = "", depth: int = 0, out: dict | None = None) -> dict:
    out = {} if out is None else out
    for k, v in obj.items():
        # 路径分隔符与字段名内的点号必须可区分，跨行也使用相同映射。
        key = prefix + str(k).replace("\\", "\\\\").replace(".", "\\.")
        if isinstance(v, dict) and depth < 2 and v:
            _flatten(v, key + ".", depth + 1, out)
        elif isinstance(v, (dict, list)):
            out[key] = json.dumps(v, ensure_ascii=False)
        else:
            out[key] = v
    return out


def iter_json_array(f, chunk_size: int = 1 << 20, max_element: int = 64 << 20):
    """流式遍历顶层 JSON 数组的元素：分块读入，用 raw_decode 逐个切出元素。"""
    dec = json.JSONDecoder()
    buf, pos, eof = "", 0, False
    state = "start"
    ws = " \t\r\n"
    while True:
        while pos < len(buf) and buf[pos] in ws:
            pos += 1
        if pos >= len(buf):
            if eof:
                if state == "done":
                    return
                raise ValueError("unexpected end of JSON array")
            more = f.read(chunk_size)
            eof = not more
            buf, pos = buf[pos:] + more, 0
            continue
        ch = buf[pos]
        if state == "start":
            if ch != "[":
                raise ValueError("expected '['")
            state, pos = "first", pos + 1
            continue
        if state == "done":
            raise ValueError("unexpected data after JSON array")
        if ch == "]" and state in ("first", "separator"):
            state, pos = "done", pos + 1
            continue
        if state == "separator":
            if ch != ",":
                raise ValueError("expected ',' or ']'")
            state, pos = "value", pos + 1
            continue
        if ch in ",]":
            raise ValueError("expected JSON array element")
        try:
            obj, end = dec.raw_decode(buf, pos)
            # raw_decode 在小数点或指数被分块截断时会先返回整数部分。
            complete = eof or end < len(buf)
            if end < len(buf) and buf[end] not in ws + ",]":
                if not eof and len(buf) - end <= 2 and re.fullmatch(r"\.|[eE][+-]?", buf[end:]):
                    complete = False
                else:
                    raise ValueError("expected delimiter after JSON value")
        except json.JSONDecodeError:
            if eof:
                raise
            complete = False
        if not complete:
            if len(buf) - pos > max_element:
                raise ValueError("JSON element too large")
            more = f.read(chunk_size)
            eof = not more
            buf, pos = buf[pos:] + more, 0
            continue
        if end - pos > max_element:
            raise ValueError("JSON element too large")
        yield obj
        state, pos = "separator", end


class JsonSource(Source):
    """JSON 数组 / JSON Lines / 外层对象里包着的数组。嵌套对象用点号展开（最多三层），数组存成 JSON 文本。"""
    fmt = "json"

    def __init__(self, path: str, options: dict | None = None, filename: str = ""):
        o = dict(options or {})
        self.path = path
        with open(path, "rb") as f:
            raw = f.read(SAMPLE_BYTES)
        enc = o.get("encoding") if o.get("encoding") in ENCODINGS else detect_encoding(raw)
        if enc in ("gbk", "shift_jis", "latin-1", "big5", "euc-jp", "euc-kr") and "encoding" not in o:
            enc = "utf-8"  # JSON 规范要求 Unicode 编码；除非用户明确指定，否则不猜本地编码
        self.encoding = enc
        head = raw.decode(ENCODINGS[enc], "replace").lstrip("\ufeff \t\r\n")
        if not head:
            raise AppError("empty_file")
        mode = o.get("json_mode")
        if mode not in ("array", "lines", "wrapped"):
            if filename.lower().endswith((".jsonl", ".ndjson")):
                mode = "lines"
            elif head[0] == "[":
                mode = "array"
            elif head[0] == "{":
                # 超过包装对象上限时沿用逐行解析，避免为格式探测加载整个大对象。
                mode = "lines" if self._has_multiple_records(head) else "wrapped"
            else:
                raise AppError("json_parse_error", detail="expected '[' or '{'")
        self.mode = mode
        if mode == "wrapped" and os.path.getsize(path) > MAX_WRAPPED_JSON:
            raise AppError("json_too_large", max_mb=MAX_WRAPPED_JSON >> 20)
        self._wrapped_cache = None
        keys, seen = [], set()
        self.positional = False
        n = 0
        for _, rec in self._records():
            if isinstance(rec, dict):
                for k in rec:
                    if k not in seen:
                        seen.add(k)
                        keys.append(k)
            elif isinstance(rec, list):
                self.positional = True
                while len(keys) < len(rec):
                    keys.append("")
            elif "value" not in seen:
                seen.add("value")
                keys.append("value")
            n += 1
            if n >= JSON_KEY_SAMPLE or len(keys) > MAX_COLUMNS:
                break
        if n == 0:
            raise AppError("empty_file")
        self.header = keys
        self._index = {k: i for i, k in enumerate(keys)}
        self.extra_keys: set[str] = set()
        self.options = {"encoding": enc, "json_mode": mode}
        self.check_width()

    def _has_multiple_records(self, head: str) -> bool:
        """单行对象也可能包装数组。只在首行是完整对象且还有记录时推断 JSON Lines。"""
        if os.path.getsize(self.path) > MAX_WRAPPED_JSON:
            return self._first_line_is_object(head)
        with open(self.path, encoding=ENCODINGS[self.encoding], errors="replace") as f:
            for line in f:
                first = line.lstrip("\ufeff").strip()
                if not first:
                    continue
                return self._first_line_is_object(first) and any(line.strip() for line in f)
        return False

    @staticmethod
    def _first_line_is_object(text: str) -> bool:
        try:
            return isinstance(json.loads(text.partition("\n")[0]), dict)
        except (ValueError, RecursionError):
            return False

    def _records(self):
        """产出 (序号, 展平后的记录)。"""
        codec = ENCODINGS[self.encoding]
        try:
            if self.mode == "lines":
                with open(self.path, "r", encoding=codec, errors="replace") as f:
                    for i, line in enumerate(f, 1):
                        line = line.strip().lstrip("\ufeff")
                        if not line:
                            continue
                        try:
                            rec = json.loads(line)
                        except ValueError as e:
                            raise AppError("json_parse_error", detail="line %d: %s" % (i, e)) from None
                        yield i, (_flatten(rec) if isinstance(rec, dict) else rec)
            elif self.mode == "array":
                with open(self.path, "r", encoding=codec, errors="replace") as f:
                    for i, rec in enumerate(iter_json_array(f), 1):
                        yield i, (_flatten(rec) if isinstance(rec, dict) else rec)
            else:
                if self._wrapped_cache is None:
                    with open(self.path, "r", encoding=codec, errors="replace") as f:
                        doc = json.load(f)
                    arr = None
                    if isinstance(doc, dict):
                        # 取第一个“元素是对象的数组”；找不到就把整个对象当作一条记录
                        for v in doc.values():
                            if isinstance(v, list) and v and all(isinstance(x, (dict, list)) for x in v[:20]):
                                arr = v
                                break
                        if arr is None:
                            arr = [doc]
                    else:
                        arr = doc if isinstance(doc, list) else [doc]
                    self._wrapped_cache = arr
                for i, rec in enumerate(self._wrapped_cache, 1):
                    yield i, (_flatten(rec) if isinstance(rec, dict) else rec)
        except RecursionError:
            raise AppError("json_parse_error", detail="nesting too deep") from None
        except ValueError as e:
            raise AppError("json_parse_error", detail=str(e)[:200]) from None

    def rows(self):
        index, width = self._index, len(self.header)
        for i, rec in self._records():
            if isinstance(rec, dict):
                row = [None] * width
                for k, v in rec.items():
                    j = index.get(k)
                    if j is None:
                        if len(self.extra_keys) < 50:
                            self.extra_keys.add(str(k)[:MAX_NAME_LEN])
                    else:
                        row[j] = v
            elif isinstance(rec, list):
                row = [json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else v for v in rec]
            else:
                row = [rec]
            yield i, row


def detect_format(filename: str, path: str) -> str:
    """按扩展名判断格式；没有可用扩展名时看文件开头。"""
    ext = os.path.splitext(filename.lower())[1]
    if ext in (".csv", ".tsv", ".tab", ".txt"):
        return "csv"
    if ext in (".json", ".jsonl", ".ndjson"):
        return "json"
    if ext in (".xlsx", ".xlsm"):
        return "xlsx"
    if ext == ".xls":
        raise AppError("xls_not_supported")
    with open(path, "rb") as f:
        head = f.read(8)
    if head.startswith(b"PK\x03\x04"):
        return "xlsx"
    if head.lstrip()[:1] in (b"[", b"{"):
        return "json"
    return "csv"


def open_source(path: str, filename: str, options: dict | None = None) -> Source:
    fmt = (options or {}).get("format") or detect_format(filename, path)
    if os.path.getsize(path) == 0:
        raise AppError("empty_file")
    if fmt == "xlsx":
        from .xlsx import XlsxSource
        return XlsxSource(path, options, filename)
    if fmt == "json":
        return JsonSource(path, options, filename)
    return CsvSource(path, options, filename)
