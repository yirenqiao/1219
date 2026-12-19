"""导入（BibTeX / JSON / CSV）与导出（BibTeX / JSON / Markdown）。"""
from __future__ import annotations

import csv
import io
import json
from dataclasses import dataclass, field
from pathlib import Path

from . import bibtex
from .i18n import t
from .library import (LibraryError, Paper, dump_papers, make_id, paper_from_dict, sanitize_id, valid_id)

IMPORT_FORMATS = ("bibtex", "json", "csv")
EXPORT_FORMATS = ("bibtex", "json", "markdown")
_EXT = {".bib": "bibtex", ".bibtex": "bibtex", ".json": "json", ".csv": "csv", ".md": "markdown",
        ".markdown": "markdown"}
_CSV_ALIASES = {"key": "id", "citekey": "id", "author": "authors", "journal": "venue", "booktitle": "venue",
                "summary": "abstract", "references": "cites", "citations": "cites", "link": "url"}


def guess_format(path: str | Path, allowed: tuple[str, ...]) -> str:
    fmt = _EXT.get(Path(path).suffix.lower())
    if fmt not in allowed:
        raise LibraryError(t("err.unknown_format", path=path, formats=", ".join(allowed)))
    return fmt


def decode(data: bytes, encoding: str | None = None) -> tuple[str, str]:
    """把文件字节解码为文本，返回 (文本, 实际使用的编码)。
    未指定编码时先试 UTF-8（容忍 BOM）；失败则退回 latin-1 并由调用方提示。"""
    if encoding:
        try:
            return data.decode(encoding).lstrip("\ufeff"), encoding
        except LookupError as err:
            raise LibraryError(t("err.unknown_encoding", encoding=encoding)) from err
        except UnicodeDecodeError as err:
            raise LibraryError(t("err.decode", encoding=encoding)) from err
    try:
        return data.decode("utf-8-sig"), "utf-8"
    except UnicodeDecodeError:
        return data.decode("latin-1"), "latin-1"


@dataclass
class ImportResult:
    added: list[Paper] = field(default_factory=list)
    updated: list[Paper] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)     # 已本地化的原因说明
    encoding: str = "utf-8"


def _rows_bibtex(text: str) -> tuple[list[tuple[str, dict]], list[str]]:
    entries, problems = bibtex.parse(text)
    notes = [t("imp.bib_broken", line=line, key=key or "?") for line, key in problems]
    return [(t("imp.where_bib", line=e.line, key=e.key or "?"), bibtex.entry_to_row(e)) for e in entries], notes


def _rows_json(text: str) -> tuple[list[tuple[str, dict]], list[str]]:
    try:
        rows = json.loads(text) if text.strip() else []
    except (json.JSONDecodeError, RecursionError) as err:
        raise LibraryError(t("err.bad_json", path="JSON", detail=err)) from err
    if isinstance(rows, dict) and isinstance(rows.get("papers"), list):
        rows = rows["papers"]
    if not isinstance(rows, list):
        raise LibraryError(t("err.not_list"))
    return [(t("err.where", n=n), row) for n, row in enumerate(rows, 1)], []


def _rows_csv(text: str) -> tuple[list[tuple[str, dict]], list[str]]:
    csv.field_size_limit(16 * 1024 * 1024)
    try:
        sample = text[:4096]
        delimiter = "\t" if sample.count("\t") > sample.count(",") else (
            ";" if sample.split("\n", 1)[0].count(";") > sample.split("\n", 1)[0].count(",") else ",")
        reader = csv.reader(io.StringIO(text, newline=""), delimiter=delimiter)
        table = [(n, row) for n, row in enumerate(reader, 1) if any(cell.strip() for cell in row)]
    except csv.Error as err:
        raise LibraryError(t("err.bad_csv", detail=err)) from err
    if not table:
        return [], []
    header = [_CSV_ALIASES.get(h.strip().lower(), h.strip().lower()) for h in table[0][1]]
    if "title" not in header:
        raise LibraryError(t("err.csv_header"))
    rows = []
    for n, cells in table[1:]:   # n 是记录序号（与表格软件里的行号一致，含表头）
        row = {}
        for name, cell in zip(header, cells):
            if name and cell.strip() and name not in row:
                row[name] = cell.strip()
        rows.append((t("imp.where_csv", n=n), row))
    return rows, []


def import_text(text: str, fmt: str, papers: list[Paper], update: bool = False) -> ImportResult:
    """把文本中的论文并入 papers（就地修改）。单条记录有问题只跳过该条并记录原因。"""
    rows, notes = {"bibtex": _rows_bibtex, "json": _rows_json, "csv": _rows_csv}[fmt](text)
    result = ImportResult(skipped=list(notes))
    by_id = {p.id: i for i, p in enumerate(papers)}
    batch: set[str] = set()
    taken = set(by_id)                                    # 已占用的 id（库内 + 本次导入），自动生成时避开
    for where, row in rows:
        try:
            if not isinstance(row, dict):
                raise LibraryError(t("err.not_object", where=where))
            row = dict(row)
            raw_id = row.get("id")
            raw_id = str(raw_id).strip() if isinstance(raw_id, (str, int)) and not isinstance(raw_id, bool) else ""
            if raw_id and not valid_id(raw_id):
                raw_id = sanitize_id(raw_id)
            row["id"] = raw_id or "x"                     # 先占位通过校验，再生成正式 id
            paper = paper_from_dict(row, where)
            if not raw_id:
                paper.id = make_id(paper.title, paper.authors, paper.year, taken)
            if paper.id in batch:
                raise LibraryError(t("imp.dup_in_file", where=where, id=paper.id))
            if paper.id in by_id:
                if not update:
                    result.skipped.append(t("imp.exists", where=where, id=paper.id))
                    continue
                papers[by_id[paper.id]] = paper
                result.updated.append(paper)
            else:
                by_id[paper.id] = len(papers)
                papers.append(paper)
                result.added.append(paper)
            batch.add(paper.id)
            taken.add(paper.id)
        except LibraryError as err:
            result.skipped.append(str(err))
    return result


# ---------------------------------------------------------------- 导出

def _md(text: str) -> str:
    """转义 Markdown / HTML 特殊字符，论文字段不会被渲染成标记。"""
    out = []
    for ch in " ".join(text.split()):
        out.append("\\" + ch if ch in "\\`*_[]<>#|~" else ("&amp;" if ch == "&" else ch))
    return "".join(out)


def to_markdown(papers: list[Paper], title: str | None = None) -> str:
    lines = [f"# {title or t('exp.md_title')}", "", t("exp.md_count", n=len(papers)), ""]
    for p in sorted(papers, key=lambda p: (-(p.year or 0), p.id)):
        lines.append(f"## {_md(p.title)}")
        lines.append("")
        meta = [f"`{p.id}`"]
        if p.authors:
            meta.append(_md(", ".join(p.authors)))
        if p.venue:
            meta.append(f"*{_md(p.venue)}*")
        meta.append(p.year_text)
        lines.append(" · ".join(meta))
        if p.doi or p.url:
            lines.append("")
            lines.append(" · ".join(x for x in (f"DOI: {_md(p.doi)}" if p.doi else "", f"<{p.url}>"
                                                if p.url and " " not in p.url and ">" not in p.url else _md(p.url)) if x))
        if p.abstract:
            lines += ["", _md(p.abstract)]
        if p.cites:
            lines += ["", f"{t('out.cites')}: " + ", ".join(f"`{c}`" for c in p.cites)]
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def export_text(papers: list[Paper], fmt: str) -> str:
    if fmt == "bibtex":
        return bibtex.dump(papers)
    if fmt == "json":
        return dump_papers(papers)
    if fmt == "markdown":
        return to_markdown(papers)
    raise LibraryError(t("err.unknown_format", path=fmt, formats=", ".join(EXPORT_FORMATS)))
