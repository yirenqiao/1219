"""仪表盘文字磁贴用的“类 Markdown”解析器。

只输出结构化的语法树（标题、段落、列表、粗体、斜体、行内代码、链接、分隔线、代码块），
从不输出 HTML 字符串：浏览器端用 textContent 逐节点渲染，报告端渲染时逐段转义。
链接只允许 http / https / mailto，其余（javascript:、data: 等）按普通文字处理。
"""
from __future__ import annotations

import re
from html import escape

MAX_TEXT = 20000
_INLINE = re.compile(r"(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\s]+\))")
_SAFE_URL = re.compile(r"^(https?://|mailto:)[^\s<>\"']+$", re.I)


def parse_inline(text: str, depth: int = 0) -> list[dict]:
    out = []
    pos = 0
    for m in _INLINE.finditer(text):
        if m.start() > pos:
            out.append({"t": "text", "s": text[pos:m.start()]})
        tok = m.group(0)
        if tok[0] == "`":
            out.append({"t": "code", "s": tok[1:-1]})
        elif tok.startswith("**"):
            out.append({"t": "b", "c": parse_inline(tok[2:-2], depth + 1) if depth < 3 else
                        [{"t": "text", "s": tok[2:-2]}]})
        elif tok[0] == "*":
            out.append({"t": "i", "c": parse_inline(tok[1:-1], depth + 1) if depth < 3 else
                        [{"t": "text", "s": tok[1:-1]}]})
        else:
            label, _, url = tok[1:-1].partition("](")
            if _SAFE_URL.match(url):
                out.append({"t": "a", "href": url, "c": [{"t": "text", "s": label}]})
            else:
                out.append({"t": "text", "s": tok})
        pos = m.end()
    if pos < len(text):
        out.append({"t": "text", "s": text[pos:]})
    return out


def parse(text) -> list[dict]:
    if not isinstance(text, str):
        return []
    text = text[:MAX_TEXT].replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    blocks: list[dict] = []
    para: list[str] = []
    lines = text.split("\n")
    i = 0

    def flush():
        if para:
            blocks.append({"t": "p", "c": parse_inline(" ".join(para))})
            para.clear()

    while i < len(lines):
        line = lines[i]
        s = line.strip()
        if s.startswith("```"):
            flush()
            code = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith("```"):
                code.append(lines[i])
                i += 1
            blocks.append({"t": "code", "s": "\n".join(code)})
        elif not s:
            flush()
        elif re.match(r"^#{1,3}\s+\S", s):
            flush()
            level = len(s) - len(s.lstrip("#"))
            blocks.append({"t": "h", "level": level, "c": parse_inline(s[level:].strip())})
        elif re.match(r"^(-{3,}|\*{3,})$", s):
            flush()
            blocks.append({"t": "hr"})
        elif re.match(r"^[-*+]\s+\S", s) or re.match(r"^\d{1,3}[.)]\s+\S", s):
            flush()
            ordered = s[0].isdigit()
            items = []
            while i < len(lines):
                cur = lines[i].strip()
                m = re.match(r"^\d{1,3}[.)]\s+(.*)$", cur) if ordered else re.match(r"^[-*+]\s+(.*)$", cur)
                if not m:
                    break
                items.append(parse_inline(m.group(1)))
                i += 1
            blocks.append({"t": "ol" if ordered else "ul", "items": items})
            continue
        else:
            para.append(s)
        i += 1
    flush()
    return blocks


def _inline_html(nodes) -> str:
    out = []
    for n in nodes:
        t = n["t"]
        if t == "text":
            out.append(escape(n["s"]))
        elif t == "code":
            out.append("<code>%s</code>" % escape(n["s"]))
        elif t == "b":
            out.append("<strong>%s</strong>" % _inline_html(n["c"]))
        elif t == "i":
            out.append("<em>%s</em>" % _inline_html(n["c"]))
        elif t == "a":
            out.append('<a href="%s" rel="noopener noreferrer">%s</a>' % (escape(n["href"], quote=True),
                                                                          _inline_html(n["c"])))
    return "".join(out)


def to_html(blocks) -> str:
    out = []
    for b in blocks:
        t = b["t"]
        if t == "h":
            lv = min(4, b["level"] + 1)
            out.append("<h%d>%s</h%d>" % (lv, _inline_html(b["c"]), lv))
        elif t == "p":
            out.append("<p>%s</p>" % _inline_html(b["c"]))
        elif t in ("ul", "ol"):
            out.append("<%s>%s</%s>" % (t, "".join("<li>%s</li>" % _inline_html(it) for it in b["items"]), t))
        elif t == "hr":
            out.append("<hr>")
        elif t == "code":
            out.append("<pre><code>%s</code></pre>" % escape(b["s"]))
    return "".join(out)
