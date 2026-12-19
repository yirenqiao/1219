"""结果导出：CSV / JSON / XLSX。"""
from __future__ import annotations

import csv
import io
import json

from .errors import AppError
from .xlsx import write_xlsx

FORMATS = {"csv": ("text/csv; charset=utf-8", ".csv"),
           "json": ("application/json; charset=utf-8", ".json"),
           "xlsx": ("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xlsx")}
_FORMULA_START = ("=", "+", "-", "@", "\t", "\r")


def guard_cell(v):
    """防公式注入：以 = + - @ 制表符 回车 开头的“文本”单元格前面加一个单引号。

    数字类型的值（包括负数）不受影响；只有字符串才会被表格软件当成公式解析。
    """
    if isinstance(v, str) and v and (v[0] in _FORMULA_START or v.lstrip()[:1] in ("=", "+", "-", "@")):
        return "'" + v
    return v


def _plain(v):
    if isinstance(v, (bytes, bytearray, memoryview)):
        return "0x" + bytes(v[:64]).hex()
    if isinstance(v, float) and (v != v or v in (float("inf"), float("-inf"))):
        return None
    return v


def export_rows(fmt: str, columns, rows, fileobj, max_rows: int, sheet_name: str = "Sheet1") -> dict:
    """把行流写进二进制文件对象。返回 {'rows': 行数, 'truncated': 是否因行数上限截断}。"""
    if fmt not in FORMATS:
        raise AppError("invalid_input", field="format")
    count, truncated = 0, False

    def limited():
        nonlocal count, truncated
        for r in rows:
            if count >= max_rows:
                truncated = True
                return
            count += 1
            yield [_plain(v) for v in r]

    if fmt == "csv":
        fileobj.write(b"\xef\xbb\xbf")   # BOM：让 Excel 直接识别为 UTF-8
        text = io.TextIOWrapper(fileobj, encoding="utf-8", newline="", write_through=True)
        w = csv.writer(text)
        w.writerow([guard_cell(str(c)) for c in columns])
        for r in limited():
            w.writerow(["" if v is None else guard_cell(v) for v in r])
        text.flush()
        text.detach()
    elif fmt == "json":
        fileobj.write(b"[")
        first = True
        names = _unique(columns)
        for r in limited():
            fileobj.write((b"\n" if first else b",\n") +
                          json.dumps(dict(zip(names, r)), ensure_ascii=False).encode("utf-8"))
            first = False
        fileobj.write(b"\n]\n")
    else:
        info = write_xlsx(fileobj, columns, limited(), sheet_name)
        truncated = truncated or info["truncated"]
    return {"rows": count, "truncated": truncated}


def _unique(columns) -> list[str]:
    """JSON 对象的键不能重复：重名列加序号。"""
    out, seen = [], {}
    for c in columns:
        c = str(c)
        n = seen.get(c, 0)
        seen[c] = n + 1
        out.append(c if n == 0 else "%s_%d" % (c, n + 1))
    return out
