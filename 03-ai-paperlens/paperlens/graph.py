"""引用图导出：Graphviz DOT 与自包含的交互式 HTML。"""
from __future__ import annotations

import json
from html import escape
from pathlib import Path

from .analysis import citation_graph
from .i18n import get_lang, t
from .library import Paper
from .text import clip

_TEMPLATE = Path(__file__).resolve().parent / "static" / "graph.html"


def _dot_quote(text: str) -> str:
    text = text.replace("\\", "\\\\").replace('"', '\\"')
    return '"' + text.replace("\r", "").replace("\n", "\\n") + '"'


def to_dot(papers: list[Paper], max_nodes: int = 0) -> str:
    graph = citation_graph(papers, max_nodes)
    top = max((n["pagerank"] for n in graph["nodes"]), default=0) or 1
    lines = ["digraph paperlens {", "  rankdir=LR;",
             '  node [shape=box, style="rounded,filled", fillcolor="#eef3fb", color="#5b86e0", fontname="Helvetica"];',
             '  edge [color="#8a97a8"];']
    for n in graph["nodes"]:
        label = f"{n['id']}\n{clip(n['title'], 48)}"
        size = 10 + round(8 * (n["pagerank"] / top) ** 0.5, 1)
        lines.append(f"  {_dot_quote(n['id'])} [label={_dot_quote(label)}, fontsize={size}, "
                     f"tooltip={_dot_quote(clip(n['label'], 200))}];")
    for e in graph["edges"]:
        lines.append(f"  {_dot_quote(e['source'])} -> {_dot_quote(e['target'])};")
    lines.append("}")
    return "\n".join(lines) + "\n"


def json_for_script(obj) -> str:
    """序列化为可以安全放进 <script> 元素的 JSON：< > & 与行分隔符一律转成 \\uXXXX。"""
    text = json.dumps(obj, ensure_ascii=False)
    for ch in "<>&\u2028\u2029":
        text = text.replace(ch, f"\\u{ord(ch):04x}")
    return text


def to_html(papers: list[Paper], max_nodes: int = 300) -> str:
    graph = citation_graph(papers, max_nodes)
    shown, total = len(graph["nodes"]), graph["total"]
    strings = {
        "title": t("graph.title"),
        "meta": t("graph.meta", nodes=shown, edges=len(graph["edges"])) + (
            " · " + t("graph.truncated", shown=shown, total=total) if shown < total else ""),
        "filter": t("graph.filter"), "hint": t("graph.hint"), "empty": t("graph.empty"),
        "cites": t("out.cites"), "cited_by": t("out.cited_by"),
    }
    html = _TEMPLATE.read_text(encoding="utf-8")
    return (html.replace("__LANG__", get_lang()).replace("__TITLE__", escape(t("graph.title")))
            .replace("__STRINGS__", json_for_script(strings)).replace("__DATA__", json_for_script(graph)))
