"""BibTeX 解析与生成（不依赖第三方库）。

解析器尽量宽容：容忍条目之间的任意文字、@comment / @preamble、@string 宏与 # 拼接、
花括号或引号定界的值、嵌套花括号、跨行字段、字段间缺失的逗号。一个条目写坏了（如花括号不配对）
只影响它自己：记录一条带行号的问题，然后从下一个 @ 开头的行继续。
"""
from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field

_MONTHS = {m: m.capitalize() for m in "jan feb mar apr may jun jul aug sep oct nov dec".split()}
_ENTRY_START = re.compile(r"@\s*([A-Za-z]+)\s*([{(])")
_LINE_ENTRY = re.compile(r"\n[ \t]*@\s*[A-Za-z]+\s*[{(]")
_NAME = re.compile(r"[^\s=,{}()\"#%]+")


@dataclass
class Entry:
    type: str
    key: str
    fields: dict[str, str] = field(default_factory=dict)
    line: int = 0


class _Broken(Exception):
    def __init__(self, pos: int, resume: int):
        self.pos, self.resume = pos, resume


class _Parser:
    def __init__(self, text: str):
        self.s = text
        self.n = len(text)
        self.macros = dict(_MONTHS)
        self._line_pos, self._line_no = 0, 1

    def line(self, pos: int) -> int:
        """pos 所在的行号。条目按位置递增访问，增量计数避免每次从头数换行。"""
        if pos < self._line_pos:
            self._line_pos, self._line_no = 0, 1
        self._line_no += self.s.count("\n", self._line_pos, pos)
        self._line_pos = pos
        return self._line_no

    def ws(self, i: int) -> int:
        while i < self.n and (self.s[i].isspace() or self.s[i] == "%"):
            if self.s[i] == "%":   # 条目内的行注释
                j = self.s.find("\n", i)
                i = self.n if j < 0 else j
            else:
                i += 1
        return i

    def _next_entry(self, i: int) -> int:
        m = _LINE_ENTRY.search(self.s, i)
        return m.start() + 1 if m else self.n

    def braced(self, i: int) -> tuple[str, int]:
        """读取从 s[i] == '{' 开始的配对花括号内容。值中间出现以 @type{ 开头的新行，说明花括号没配对。"""
        depth, j, start = 0, i, i
        while j < self.n:
            ch = self.s[j]
            if ch == "\\" and j + 1 < self.n:
                j += 2
                continue
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    return self.s[start + 1:j], j + 1
            elif ch == "\n" and _LINE_ENTRY.match(self.s, j):
                raise _Broken(start, j + 1)
            j += 1
        raise _Broken(start, self.n)

    def quoted(self, i: int) -> tuple[str, int]:
        depth, j = 0, i + 1
        while j < self.n:
            ch = self.s[j]
            if ch == "\\" and j + 1 < self.n:
                j += 2
                continue
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth = max(0, depth - 1)
            elif ch == '"' and depth == 0:
                return self.s[i + 1:j], j + 1
            elif ch == "\n" and _LINE_ENTRY.match(self.s, j):
                raise _Broken(i, j + 1)
            j += 1
        raise _Broken(i, self.n)

    def value(self, i: int) -> tuple[str, int]:
        parts = []
        while True:
            i = self.ws(i)
            if i >= self.n:
                raise _Broken(i, self.n)
            ch = self.s[i]
            if ch == "{":
                part, i = self.braced(i)
            elif ch == '"':
                part, i = self.quoted(i)
            else:
                m = _NAME.match(self.s, i)
                if not m:
                    raise _Broken(i, self._next_entry(i))
                word, i = m.group(), m.end()
                part = word if word.isdigit() else self.macros.get(word.lower(), word)
            parts.append(part)
            i = self.ws(i)
            if i < self.n and self.s[i] == "#":
                i += 1
                continue
            return "".join(parts), i

    def fields(self, i: int, close: str) -> tuple[dict[str, str], int]:
        out: dict[str, str] = {}
        while True:
            i = self.ws(i)
            while i < self.n and self.s[i] == ",":
                i = self.ws(i + 1)
            if i >= self.n:
                raise _Broken(i, self.n)
            if self.s[i] == close:
                return out, i + 1
            m = _NAME.match(self.s, i)
            if not m:
                raise _Broken(i, self._next_entry(i))
            name, i = m.group().lower(), self.ws(m.end())
            if i >= self.n or self.s[i] != "=":
                raise _Broken(i, self._next_entry(i))
            val, i = self.value(i + 1)
            out.setdefault(name, val)

    def parse(self) -> tuple[list[Entry], list[tuple[int, str]]]:
        entries: list[Entry] = []
        problems: list[tuple[int, str]] = []   # (行号, 条目键)
        i = 0
        while True:
            m = _ENTRY_START.search(self.s, i)
            if not m:
                break
            kind, close = m.group(1).lower(), "}" if m.group(2) == "{" else ")"
            start, i = m.start(), m.end()
            key = ""
            try:
                if kind in ("comment", "preamble"):
                    if m.group(2) == "{":
                        _, i = self.braced(m.end() - 1)
                    else:
                        j = self.s.find(")", i)
                        i = self.n if j < 0 else j + 1
                    continue
                if kind == "string":
                    macros, i = self.fields(i, close)
                    self.macros.update(macros)
                    continue
                i = self.ws(i)
                km = re.compile(r"[^,\s{}()=\"]*").match(self.s, i)
                key, i = km.group(), self.ws(km.end())
                if i < self.n and self.s[i] == "=":   # 没有键，直接是字段
                    key, i = "", km.start()
                fields, i = self.fields(i, close)
                entries.append(Entry(kind, key, fields, self.line(start)))
            except _Broken as err:
                problems.append((self.line(start), key))
                i = max(err.resume, m.end())
        return entries, problems


def parse(text: str) -> tuple[list[Entry], list[tuple[int, str]]]:
    """解析 BibTeX 文本，返回 (条目列表, 无法解析的条目 [(行号, 键)])。"""
    text = text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    return _Parser(text).parse()


# ---------------------------------------------------------------- LaTeX → Unicode

_COMBINING = {"`": "\u0300", "'": "\u0301", "^": "\u0302", "~": "\u0303", '"': "\u0308", "=": "\u0304",
              ".": "\u0307", "u": "\u0306", "v": "\u030c", "H": "\u030b", "c": "\u0327", "k": "\u0328",
              "r": "\u030a", "d": "\u0323", "b": "\u0331"}
_SYMBOLS = {"ss": "ß", "o": "ø", "O": "Ø", "ae": "æ", "AE": "Æ", "aa": "å", "AA": "Å", "l": "ł", "L": "Ł",
            "i": "ı", "j": "ȷ", "oe": "œ", "OE": "Œ", "dh": "ð", "DH": "Ð", "th": "þ", "TH": "Þ",
            "textendash": "–", "textemdash": "—", "ldots": "…", "dots": "…", "textquoteright": "’",
            "textquoteleft": "‘", "textbackslash": "\\", "textasciitilde": "~", "textasciicircum": "^",
            "copyright": "©", "S": "§", "P": "¶", "pounds": "£", "LaTeX": "LaTeX", "TeX": "TeX"}
_ACCENT = re.compile(
    r"\\([`'^~\"=.])\s*(?:\{\s*(\\?[A-Za-z])\s*\}|(\\?[A-Za-z]))"      # \"o  \"{o}  \'{\i}
    r"|\\([uvHckrdb])(?:\s*\{\s*(\\?[A-Za-z])\s*\}|\s+([A-Za-z]))")       # \v{s}  \c c
_COMMAND_ARG = re.compile(r"\\(?:emph|textit|textbf|textsc|texttt|textrm|textsf|textsl|mathrm|mathit|mathbf|"
                          r"mbox|text|url|uppercase|lowercase)\s*\{")
_SYMBOL = re.compile(r"\\([A-Za-z]+)\s*(?:\{\})?")
_ESCAPED = re.compile(r"\\([&%$#_{}])")


def _accent(m: re.Match) -> str:
    mark = m.group(1) or m.group(4)
    base = m.group(2) or m.group(3) or m.group(5) or m.group(6)
    base = {"\\i": "i", "\\j": "j"}.get(base, base.lstrip("\\"))
    return unicodedata.normalize("NFC", base + _COMBINING[mark])


_PROTECT = {ch: chr(0xE000 + n) for n, ch in enumerate("&%$#_{}\\~^-")}   # 转换过程中暂存字面字符
_RESTORE = {ord(v): k for k, v in _PROTECT.items()}


def _symbol(m: re.Match) -> str:
    out = _SYMBOLS.get(m.group(1))
    if out is None:
        return m.group(0)
    return "".join(_PROTECT.get(ch, ch) for ch in out)


def latex_to_text(value: str) -> str:
    """把常见的 LaTeX 写法转成普通文本：重音、特殊字母、转义符、格式命令、破折号。"""
    if "\\" in value:
        value = _ACCENT.sub(_accent, value)
        value = _COMMAND_ARG.sub("{", value)
        value = _ESCAPED.sub(lambda m: _PROTECT[m.group(1)], value)
        value = _SYMBOL.sub(_symbol, value)
        value = value.replace("\\ ", " ").replace("\\,", " ").replace("\\-", "").replace("\\/", "")
        value = value.replace("\\\\", " ")
    value = value.replace("---", "—").replace("--", "–").replace("~", " ").replace("``", "“").replace("''", "”")
    value = value.replace("{", "").replace("}", "").replace("$", "")
    return " ".join(value.translate(_RESTORE).split())


def split_authors(value: str) -> list[str]:
    """按顶层的 and 拆分作者，并把「姓, 名」改写为「名 姓」。"""
    names, depth, start, i = [], 0, 0, 0
    low = value.lower()
    while i < len(value):
        ch = value[i]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth = max(0, depth - 1)
        elif depth == 0 and ch.isspace():
            m = re.compile(r"\s+and\s+").match(low, i)
            if m:
                names.append(value[start:i])
                start = i = m.end()
                continue
        i += 1
    names.append(value[start:])
    out = []
    for raw in names:
        raw = raw.strip()
        if not raw:
            continue
        if not (raw.startswith("{") and raw.endswith("}")) and "," in raw:
            parts = [p.strip() for p in raw.split(",")]
            raw = " ".join(p for p in ([parts[-1]] + [parts[0]] + parts[1:-1]) if p)
        name = latex_to_text(raw)
        if name.lower() == "others":
            name = "et al."
        if name and name not in out:
            out.append(name)
    return out


def entry_to_row(entry: Entry) -> dict:
    """BibTeX 条目 → 论文字段（id 为原始键，尚未校验）。"""
    f = entry.fields
    year_src = f.get("year") or f.get("date") or ""
    year = re.search(r"(?<!\d)\d{4}(?!\d)", latex_to_text(year_src))
    venue = (f.get("journal") or f.get("journaltitle") or f.get("booktitle") or f.get("school")
             or f.get("institution") or f.get("howpublished") or f.get("publisher") or "")
    if not venue and (f.get("archiveprefix") or f.get("eprinttype") or "").lower() == "arxiv":
        venue = "arXiv"
    cites = re.split(r"[,;\s]+", f.get("cites", "").replace("{", "").replace("}", ""))
    return {
        "id": entry.key,
        "title": latex_to_text(f.get("title", "")),
        "authors": split_authors(f.get("author") or f.get("editor") or ""),
        "year": int(year.group()) if year else None,     # 「in press」之类的写法按年份缺失处理
        "venue": latex_to_text(venue),
        "abstract": latex_to_text(f.get("abstract", "")),
        "cites": [c for c in cites if c],
        "doi": latex_to_text(f.get("doi", "")),
        "url": f.get("url", "").replace("{", "").replace("}", "").replace("\\_", "_").replace("\\%", "%").strip(),
    }


# ---------------------------------------------------------------- 生成

_TEX_ESCAPE = {"\\": r"\textbackslash{}", "&": r"\&", "%": r"\%", "$": r"\$", "#": r"\#", "_": r"\_",
               "{": r"\{", "}": r"\}", "~": r"\textasciitilde{}", "^": r"\textasciicircum{}"}


def tex_escape(value: str) -> str:
    return re.sub(r"-(?=-)", "-{}", "".join(_TEX_ESCAPE.get(ch, ch) for ch in value))


def dump(papers) -> str:
    """把论文导出为 BibTeX。cites 是非标准字段，用于在导入时还原引用关系。"""
    blocks = []
    for p in papers:
        lines = [f"@article{{{p.id},", f"  title = {{{tex_escape(p.title)}}},"]
        if p.authors:
            lines.append(f"  author = {{{' and '.join('{' + tex_escape(a) + '}' if ',' in a or ' and ' in a.lower() else tex_escape(a) for a in p.authors)}}},")
        if p.year is not None:
            lines.append(f"  year = {{{p.year}}},")
        if p.venue:
            lines.append(f"  journal = {{{tex_escape(p.venue)}}},")
        if p.doi:
            lines.append(f"  doi = {{{tex_escape(p.doi)}}},")
        if p.url:
            lines.append(f"  url = {{{p.url.replace('{', '%7B').replace('}', '%7D')}}},")
        if p.cites:
            lines.append(f"  cites = {{{', '.join(p.cites)}}},")
        if p.abstract:
            lines.append(f"  abstract = {{{tex_escape(p.abstract)}}},")
        lines.append("}")
        blocks.append("\n".join(lines))
    return "\n\n".join(blocks) + ("\n" if blocks else "")
