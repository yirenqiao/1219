"""输入来源：普通文件、gzip/bzip2/xz 压缩文件、标准输入；逐行读取并限制单行长度。"""
from __future__ import annotations

import bz2
import gzip
import lzma
import os
import stat
import sys
import zlib
from typing import Iterator

from .i18n import t
from .parser import MAX_LINE_BYTES, LogEntry, ParseStats, parse_line

_MAGIC = ((b"\x1f\x8b", gzip.open), (b"BZh", bz2.open), (b"\xfd7zXZ\x00", lzma.open))
_READ_ERRORS = (OSError, EOFError, zlib.error, lzma.LZMAError)


class InputError(Exception):
    """输入/输出相关的可预期错误；消息已按当前语言本地化。"""


def display_name(path: str) -> str:
    return t("input.stdin") if path == "-" else path


def _os_error(path: str, exc: BaseException) -> InputError:
    name = display_name(path)
    if isinstance(exc, FileNotFoundError):
        return InputError(t("err.not_found", path=name))
    if isinstance(exc, IsADirectoryError):
        return InputError(t("err.is_dir", path=name))
    if isinstance(exc, PermissionError):
        return InputError(t("err.permission", path=name))
    if isinstance(exc, (EOFError, gzip.BadGzipFile, zlib.error, lzma.LZMAError)):
        return InputError(t("err.corrupt", path=name))
    reason = getattr(exc, "strerror", None) or str(exc) or type(exc).__name__
    return InputError(t("err.read", path=name, reason=reason))


class _Source:
    """解压流与底层文件一起关闭（GzipFile 不会替我们关掉传进去的文件对象）。"""

    def __init__(self, stream, raw=None):
        self.stream, self.raw = stream, raw
        self.readline = stream.readline

    def close(self) -> None:
        for fh in (self.stream, self.raw):
            if fh is not None:
                try:
                    fh.close()
                except _READ_ERRORS:
                    pass


def open_source(path: str) -> _Source:
    """以二进制方式打开来源，按文件头（而不是扩展名）识别压缩格式。

    只打开一次、用 peek 看文件头而不消费数据，所以命名管道、进程替换 <(...) 也能用。
    """
    try:
        if path == "-":
            raw = sys.stdin.buffer
        else:
            if os.path.isdir(path):
                raise IsADirectoryError(path)
            raw = open(path, "rb")
        head = raw.peek(6)[:6] if hasattr(raw, "peek") else b""
        for magic, opener in _MAGIC:
            if head.startswith(magic):
                return _Source(opener(raw, "rb"), None if path == "-" else raw)
        return _Source(raw)
    except _READ_ERRORS as exc:
        raise _os_error(path, exc) from None


def check_sources(paths: list[str]) -> None:
    """分析开始前先确认每个来源都能打开，避免跑到一半才失败。管道等非普通文件不预先打开。"""
    for path in paths:
        if path == "-":
            continue
        try:
            mode = os.stat(path).st_mode
            if stat.S_ISDIR(mode):
                raise IsADirectoryError(path)
            if stat.S_ISREG(mode):
                with open(path, "rb"):
                    pass
        except OSError as exc:
            raise _os_error(path, exc) from None


def iter_raw_lines(stream, stats: ParseStats) -> Iterator[tuple[int, str]]:
    """产出 (行号, 文本)。超长行整行丢弃（计入 oversized），不会把它读进内存。"""
    readline = stream.readline
    limit = MAX_LINE_BYTES
    line_no = 0
    while True:
        raw = readline(limit)
        if not raw:
            return
        line_no += 1
        stats.lines += 1
        if len(raw) >= limit and raw[-1:] != b"\n":
            stats.oversized += 1
            while True:                              # 丢弃这一行剩下的部分
                rest = readline(limit)
                if not rest or rest[-1:] == b"\n":
                    break
            continue
        text = raw.decode("utf-8", "replace").rstrip("\r\n")
        if line_no == 1:
            text = text.lstrip("\ufeff")
        if not text.strip("\x00 \t"):                # 空行；copytruncate 轮转还会留下成片的 NUL
            stats.blank += 1
            continue
        yield line_no, text.lstrip("\x00")


def iter_entries(paths: list[str], stats: ParseStats) -> Iterator[LogEntry]:
    """依次读取所有来源并解析。读取失败抛 InputError。"""
    for path in paths:
        name = display_name(path)
        stream = open_source(path)
        try:
            for line_no, text in iter_raw_lines(stream, stats):
                entry = parse_line(text, line_no, name)
                if entry is None:
                    stats.note_unparsed(name, line_no)
                else:
                    stats.parsed += 1
                    yield entry
        except _READ_ERRORS as exc:
            raise _os_error(path, exc) from None
        finally:
            if path != "-":
                stream.close()


def write_text(path: str, content: str, encoding: str = "utf-8") -> None:
    try:
        with open(path, "w", encoding=encoding, newline="") as fh:
            fh.write(content)
    except OSError as exc:
        if isinstance(exc, FileNotFoundError):
            reason = t("reason.no_dir")
        elif isinstance(exc, PermissionError):
            reason = t("reason.permission")
        elif isinstance(exc, IsADirectoryError):
            reason = t("reason.is_dir")
        else:
            reason = exc.strerror or str(exc)
        raise InputError(t("err.write", path=path, reason=reason)) from None
