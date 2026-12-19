"""命令行：参数解析与各子命令的实现。"""
from __future__ import annotations

import argparse
import json
import os
import sys
import unicodedata
from pathlib import Path

from . import __version__, analysis, exchange, graph, i18n, library, qa, views
from .evaluate import evaluate, load_queries
from .i18n import t
from .index import METHODS, Index
from .library import LibraryError, Paper

_notice_shown = False     # 「正在使用内置演示语料」的提示每个进程只出现一次
_WRITE_COMMANDS = ("init", "add", "remove", "import")


# ---------------------------------------------------------------- 输出工具

def _width(text: str) -> int:
    return sum(2 if unicodedata.east_asian_width(ch) in "WF" else 1 for ch in text)


def _pad(text: str, width: int) -> str:
    """按终端显示宽度左对齐（中日文字符占两列）。"""
    return text + " " * max(0, width - _width(text))


def _emit(obj) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def _err(message: str) -> None:
    print(message, file=sys.stderr)


def _fix_streams() -> None:
    """终端编码不是 UTF-8 时，无法编码的字符用替代符输出，而不是抛 UnicodeEncodeError。"""
    for stream in (sys.stdout, sys.stderr):
        encoding = (getattr(stream, "encoding", "") or "").lower().replace("-", "")
        if encoding != "utf8" and hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(errors="replace")
            except (ValueError, OSError):
                pass


def _print_answer(ans: qa.Answer) -> None:
    if ans.mode == "offline":
        print(f"[{t('out.offline')}{': ' + ans.note if ans.note else ''}]\n")
    print(ans.text)
    if ans.sources:
        print(f"\n{t('out.references')}:")
        _print_sources(ans)


def _print_sources(ans: qa.Answer) -> None:
    cited = set(ans.cited_ids)
    for p in ans.sources:
        mark = "*" if p.id in cited else " "
        print(f" {mark} [{p.id}] {p.label}" + (f" — {p.venue}" if p.venue else ""))


def _answer_markdown(title: str, ans: qa.Answer) -> str:
    lines = [f"# {title}", ""]
    if ans.mode == "offline":
        lines += [f"> {t('out.offline')}{': ' + ans.note if ans.note else ''}", ""]
    lines += [ans.text, ""]
    if ans.sources:
        lines += [f"## {t('out.references')}", ""]
        for p in ans.sources:
            lines.append(f"- `[{p.id}]` {exchange._md(p.label)}" + (f" — *{exchange._md(p.venue)}*" if p.venue else ""))
    return "\n".join(lines).rstrip() + "\n"


# ---------------------------------------------------------------- 参数解析

def _positive(value: str) -> int:
    try:
        number = int(value)
    except ValueError:
        number = 0
    if number <= 0:
        raise argparse.ArgumentTypeError(t("err.positive_arg", value=value))
    return number


def _port(value: str) -> int:
    try:
        number = int(value)
    except ValueError:
        number = -1
    if not 0 <= number <= 65535:
        raise argparse.ArgumentTypeError(t("err.port", value=value))
    return number


class _Formatter(argparse.HelpFormatter):
    def add_usage(self, usage, actions, groups, prefix=None):
        super().add_usage(usage, actions, groups, prefix=t("argparse.usage") if prefix is None else prefix)


class _Parser(argparse.ArgumentParser):
    def __init__(self, *args, **kwargs):
        kwargs.setdefault("formatter_class", _Formatter)
        kwargs["add_help"] = False
        super().__init__(*args, **kwargs)
        self._positionals.title = t("argparse.positional")
        self._optionals.title = t("argparse.options")
        self.add_argument("-h", "--help", action="help", default=argparse.SUPPRESS, help=t("argparse.help"))

    def error(self, message):
        self.print_usage(sys.stderr)
        self.exit(2, f"{self.prog}: {t('out.error')}: {message}\n")


def build_parser() -> argparse.ArgumentParser:
    i18n.localize_argparse()
    ap = _Parser(prog="paperlens", description=t("cli.desc"), epilog=t("cli.epilog"))
    ap.add_argument("--version", action="version", version=f"paperlens {__version__}", help=t("cli.version"))
    ap.add_argument("--lang", choices=i18n.LANGS, help=t("cli.lang"))
    ap.add_argument("--corpus", metavar="FILE", help=t("cli.corpus"))
    sub = ap.add_subparsers(dest="cmd", required=True, title=t("cli.commands"), metavar="COMMAND")

    def command(name: str, json_flag: bool = False) -> argparse.ArgumentParser:
        sp = sub.add_parser(name, help=t(f"cli.{name}"), description=t(f"cli.{name}"))
        if json_flag:
            sp.add_argument("--json", action="store_true", help=t("cli.json"))
        return sp

    s = command("search", True)
    s.add_argument("query")
    s.add_argument("-k", type=_positive, default=5, help=t("cli.k"))
    s.add_argument("--method", choices=METHODS, default="hybrid", help=t("cli.method"))
    for name, arg in (("ask", "question"), ("review", "topic")):
        sp = command(name, True)
        sp.add_argument(arg)
        sp.add_argument("-k", type=_positive, default=4 if name == "ask" else 8, help=t("cli.k_sources"))
        sp.add_argument("--offline", action="store_true", help=t("cli.offline"))
    sub.choices["review"].add_argument("-o", "--output", metavar="FILE", help=t("cli.review_output"))
    c = command("chat")
    c.add_argument("-k", type=_positive, default=4, help=t("cli.k_sources"))
    c.add_argument("--offline", action="store_true", help=t("cli.offline"))
    command("list", True)
    d = command("show", True)
    d.add_argument("paper_id")
    r = command("rank", True)
    r.add_argument("-n", "--top", type=_positive, default=None, help=t("cli.top"))
    tp = command("topics", True)
    tp.add_argument("-k", type=_positive, default=5, help=t("cli.k_topics"))
    e = command("eval", True)
    e.add_argument("-k", type=_positive, default=3, help=t("cli.k_eval"))
    e.add_argument("--queries", metavar="FILE", help=t("cli.queries"))
    g = command("graph")
    g.add_argument("--format", choices=("dot", "html"), help=t("cli.graph_format"))
    g.add_argument("-o", "--output", metavar="FILE", help=t("cli.output"))
    g.add_argument("--max-nodes", type=_positive, default=None, help=t("cli.max_nodes"))
    command("info", True)
    ini = command("init")
    ini.add_argument("--demo", action="store_true", help=t("cli.init_demo"))
    ini.add_argument("--force", action="store_true", help=t("cli.init_force"))
    a = command("add")
    a.add_argument("--title", required=True, help=t("cli.add_title"))
    a.add_argument("--id", help=t("cli.add_id"))
    a.add_argument("--authors", "--author", nargs="+", action="extend", default=[], metavar="NAME",
                   help=t("cli.add_authors"))
    a.add_argument("--year", help=t("cli.add_year"))
    a.add_argument("--venue", default="", help=t("cli.add_venue"))
    a.add_argument("--abstract", default="", help=t("cli.add_abstract"))
    a.add_argument("--abstract-file", metavar="FILE", help=t("cli.add_abstract_file"))
    a.add_argument("--cites", nargs="+", action="extend", default=[], metavar="ID", help=t("cli.add_cites"))
    a.add_argument("--doi", default="", help="DOI")
    a.add_argument("--url", default="", help="URL")
    rm = command("remove")
    rm.add_argument("paper_ids", nargs="+", metavar="paper_id")
    im = command("import")
    im.add_argument("file")
    im.add_argument("--format", choices=exchange.IMPORT_FORMATS, help=t("cli.import_format"))
    im.add_argument("--update", action="store_true", help=t("cli.import_update"))
    im.add_argument("--encoding", help=t("cli.import_encoding"))
    im.add_argument("--dry-run", action="store_true", help=t("cli.import_dry"))
    ex = command("export")
    ex.add_argument("--format", choices=exchange.EXPORT_FORMATS, help=t("cli.export_format"))
    ex.add_argument("-o", "--output", metavar="FILE", help=t("cli.output"))
    sv = command("serve")
    sv.add_argument("--host", default="127.0.0.1", help=t("cli.serve_host"))
    sv.add_argument("--port", type=_port, default=8765, help=t("cli.serve_port"))
    sv.add_argument("--allow-remote", action="store_true", help=t("cli.serve_remote"))
    sv.add_argument("--open", action="store_true", help=t("cli.serve_open"))
    sv.add_argument("--verbose", action="store_true", help=t("cli.serve_verbose"))
    for sp in sub.choices.values():  # --lang / --corpus 放在子命令前后都可以
        sp.add_argument("--lang", choices=i18n.LANGS, default=argparse.SUPPRESS, help=t("cli.lang"))
        sp.add_argument("--corpus", metavar="FILE", default=argparse.SUPPRESS, help=t("cli.corpus"))
    return ap


# ---------------------------------------------------------------- 子命令：管理论文库

def _write_file(path: str, text: str) -> None:
    target = Path(path).expanduser()
    if target.is_dir():
        raise LibraryError(t("err.is_dir", path=target))
    library.ensure_writable(target)
    library.atomic_write(target, text)
    _err(t("out.written", path=target))


def _cmd_init(args) -> int:
    path = library.resolve_writable(args.corpus)
    library.ensure_writable(path)
    with library.locked(path):
        if path.exists() and not args.force:
            raise LibraryError(t("init.exists", path=path))
        papers = library.load_corpus(library.BUILTIN_CORPUS) if args.demo else []
        library.save_corpus(path, papers)
    print(t("init.done", path=path, n=len(papers)))
    return 0


def _cmd_add(args) -> int:
    path = library.resolve_writable(args.corpus)
    abstract = args.abstract
    if args.abstract_file:
        if args.abstract:
            raise LibraryError(t("add.abstract_both"))
        abstract = sys.stdin.read() if args.abstract_file == "-" else library.read_text(Path(args.abstract_file))
    created = not path.exists()
    with library.edit(path, create=True) as papers:
        ids = {p.id for p in papers}
        row = {"id": args.id or "x", "title": args.title, "authors": [a for raw in args.authors for a in raw.split(";")],
               "year": args.year, "venue": args.venue, "abstract": abstract,
               "cites": [c for raw in args.cites for c in raw.replace(",", " ").split()], "doi": args.doi, "url": args.url}
        paper = library.paper_from_dict(row, "add")
        if not args.id:
            paper.id = library.make_id(paper.title, paper.authors, paper.year, ids)
        elif paper.id in ids:
            raise LibraryError(t("err.duplicate_id", id=paper.id))
        papers.append(paper)
        unknown = [c for c in paper.cites if c not in ids and c != paper.id]
    if created:
        _err(t("out.created", path=path))
    print(t("add.done", id=paper.id, title=paper.title, n=len(papers)))
    if unknown:
        _err(t("add.unknown_cites", ids=", ".join(unknown)))
    return 0


def _cmd_remove(args) -> int:
    path = library.resolve_writable(args.corpus)
    with library.edit(path) as papers:
        wanted = list(dict.fromkeys(args.paper_ids))
        present = {p.id for p in papers}
        missing = [pid for pid in wanted if pid not in present]
        if missing:
            raise LibraryError(t("remove.missing", ids=", ".join(missing)))
        papers[:] = [p for p in papers if p.id not in wanted]
        dangling = sum(1 for p in papers if set(p.cites) & set(wanted))
    print(t("remove.done", n=len(wanted), left=len(papers)))
    if dangling:
        _err(t("remove.dangling", n=dangling))
    return 0


def _cmd_import(args) -> int:
    source = Path(args.file).expanduser()
    fmt = args.format or exchange.guess_format(source, exchange.IMPORT_FORMATS)
    try:
        data = source.read_bytes()
    except FileNotFoundError:
        raise LibraryError(t("err.no_file", path=source)) from None
    text, encoding = exchange.decode(data, args.encoding)
    if encoding == "latin-1" and not args.encoding:
        _err(t("imp.encoding_guess"))
    path = library.resolve_writable(args.corpus)
    created = not path.exists()
    if args.dry_run:
        papers = library.load_corpus(path) if path.exists() else []
        result = exchange.import_text(text, fmt, papers, args.update)
    else:
        with library.edit(path, create=True) as papers:
            result = exchange.import_text(text, fmt, papers, args.update)
        if created:
            _err(t("out.created", path=path))
    for reason in result.skipped[:50]:
        _err(f"  - {reason}")
    if len(result.skipped) > 50:
        _err(t("imp.more_skipped", n=len(result.skipped) - 50))
    print(t("imp.dry" if args.dry_run else "imp.done", added=len(result.added), updated=len(result.updated),
            skipped=len(result.skipped), total=len(papers)))
    return 0 if (result.added or result.updated or not result.skipped) else 1


# ---------------------------------------------------------------- 子命令：只读

def _cmd_export(args, papers) -> int:
    fmt = args.format or (exchange.guess_format(args.output, exchange.EXPORT_FORMATS) if args.output else "json")
    text = exchange.export_text(papers, fmt)
    if args.output:
        _write_file(args.output, text)
    else:
        sys.stdout.write(text)
    return 0


def _cmd_graph(args, papers) -> int:
    fmt = args.format
    if not fmt:
        suffix = Path(args.output).suffix.lower() if args.output else ""
        fmt = "html" if suffix in (".html", ".htm") else "dot"
    text = (graph.to_html(papers, args.max_nodes or 300) if fmt == "html"
            else graph.to_dot(papers, args.max_nodes or 0))
    if args.output:
        _write_file(args.output, text)
    else:
        sys.stdout.write(text)
    return 0


def _cmd_chat(args, index: Index) -> int:
    try:
        import readline  # noqa: F401  有 readline 时获得行编辑与历史
    except ImportError:
        pass
    session = qa.Chat(index, args.k, args.offline)
    print(t("chat.welcome", n=len(index.papers)))
    try:
        while True:
            try:
                line = input(t("chat.prompt")).strip()
            except EOFError:
                print()
                break
            if not line:
                continue
            if line.startswith("/"):
                name = line[1:].split()[0].lower() if line[1:].split() else ""
                if name in ("quit", "exit", "q"):
                    break
                if name == "clear":
                    session.clear()
                    print(t("chat.cleared"))
                elif name == "sources":
                    if session.turns and session.last_sources:
                        _print_sources(session.turns[-1][1])
                    else:
                        print(t("chat.no_sources"))
                elif name in ("help", "?"):
                    print(t("chat.help"))
                else:
                    print(t("chat.unknown", cmd=line.split()[0]))
                continue
            ans = session.ask(line)
            if ans.mode == "offline" and ans.sources:
                print(f"[{t('out.offline')}{': ' + ans.note if ans.note else ''}]")
            print(ans.text)
            cited = ans.cited_ids
            if cited:
                print(f"({t('out.references')}: {', '.join(cited)} · /sources)")
            print()
    except KeyboardInterrupt:
        print()
    print(t("chat.bye"))
    return 0


def _cmd_serve(args, path: Path) -> int:
    from . import server as web

    httpd = web.make_server(path, args.host, args.port, args.allow_remote, args.verbose)
    host, port = httpd.server_address[:2]
    shown = f"[{host}]" if ":" in host else host
    url = f"http://{shown}:{port}/"
    print(t("serve.running", url=url), flush=True)
    if httpd.allow_remote:
        _err(t("serve.remote_warning"))
    if args.open:
        import webbrowser
        webbrowser.open(url)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print()
    finally:
        httpd.server_close()
    print(t("serve.stopped"))
    return 0


def _show(index: Index, paper_id: str) -> None:
    info = views.detail(index, paper_id)
    p = index.get(paper_id)
    print(p.title)
    print(f"{', '.join(p.authors) or t('out.anonymous')} — {' '.join(x for x in (p.venue, p.year_text) if x)}")
    print(f"id: {p.id}" + (f"  DOI: {p.doi}" if p.doi else "") + (f"  {p.url}" if p.url else ""))
    print(f"\n{t('out.key_points')}:")
    for sent in info["key_points"] or [t("out.no_abstract")]:
        print(f"  • {sent}")
    print(f"\n{t('out.keywords')}:", ", ".join(info["keywords"]) or "—")
    cites = [c["id"] if c["in_library"] else f"{c['id']} ({t('out.not_in_library')})" for c in info["cites"]]
    print(f"{t('out.cites')}:", ", ".join(cites) or "—")
    print(f"{t('out.cited_by')}:", ", ".join(c["id"] for c in info["cited_by"]) or "—")
    print(f"\n{t('out.similar')}:")
    for q in info["similar"]:
        print(f"  [{q['id']}] {q['title']}  (cos {q['score']})")
    if not info["similar"]:
        print("  —")


def _run(args) -> int:
    global _notice_shown
    if args.cmd == "init":
        return _cmd_init(args)
    if args.cmd == "add":
        return _cmd_add(args)
    if args.cmd == "remove":
        return _cmd_remove(args)
    if args.cmd == "import":
        return _cmd_import(args)

    path, source = library.resolve(args.corpus)
    if source == "builtin" and not _notice_shown:
        _notice_shown = True
        _err(t("out.builtin_notice", path=library.user_library_path()))
    if args.cmd == "serve":
        return _cmd_serve(args, path)
    papers = library.load_corpus(path)
    as_json = getattr(args, "json", False)
    if args.cmd == "export":
        return _cmd_export(args, papers)
    if args.cmd == "graph":
        return _cmd_graph(args, papers)
    if args.cmd == "info":
        cited = sum(analysis.citation_counts(papers).values())
        years = [p.year for p in papers if p.year is not None]
        data = {"version": __version__, "library": str(path), "source": source, "papers": len(papers),
                "citations": cited, "year_min": min(years, default=None), "year_max": max(years, default=None),
                "language": i18n.get_lang()}
        if as_json:
            _emit(data)
        else:
            print(t("info.library", path=path, source=t(f"info.source.{source}")))
            print(t("info.counts", papers=len(papers), citations=cited))
            if years:
                print(t("info.years", lo=min(years), hi=max(years)))
        return 0
    if not papers and not as_json:
        _err(t("out.empty_library"))
    if args.cmd == "list":
        ordered = sorted(papers, key=lambda p: (p.year or 0, p.id))
        if as_json:
            _emit([p.to_dict() for p in ordered])
        else:
            wid = min(24, max((_width(p.id) for p in papers), default=2))
            wven = min(22, max((_width(p.venue) for p in papers), default=0))
            for p in ordered:
                print(f"[{_pad(p.id, wid)}] {_pad(p.year_text, 5)}{_pad(p.venue, wven)} {p.title}")
        return 0

    index = Index(papers)
    if args.cmd == "search":
        if as_json:
            _emit({"query": args.query, "method": args.method,
                   "results": views.search(index, args.query, args.k, args.method)})
        else:
            hits = index.search(args.query, args.k, args.method)
            for i, (p, score) in enumerate(hits, 1):
                print(f"{i}. [{p.id}] {p.label}  (score {score})")
            if not hits and papers:
                _err(t("out.no_results"))
    elif args.cmd in ("ask", "review"):
        if args.cmd == "ask":
            ans = qa.answer(index, args.question, args.k, args.offline)
        else:
            ans = qa.review(index, args.topic, args.k, args.offline)
        if getattr(args, "output", None):
            _write_file(args.output, _answer_markdown(t("review.title", topic=args.topic), ans))
        if as_json:
            _emit(ans.to_dict())
        elif not getattr(args, "output", None):
            _print_answer(ans)
    elif args.cmd == "chat":
        return _cmd_chat(args, index)
    elif args.cmd == "show":
        if as_json:
            _emit(views.detail(index, args.paper_id))
        else:
            _show(index, args.paper_id)
    elif args.cmd == "rank":
        rows = views.rank(papers, args.top or 0)
        if as_json:
            _emit(rows)
        else:
            by_id = {p.id: p for p in papers}
            print(f"{_pad('PageRank', 10)}{_pad(t('out.cited_by'), 10)}{t('out.paper')}")
            for row in rows:
                print(f"{row['pagerank']:<10.4f}{row['cited_by']:<10}[{row['id']}] {by_id[row['id']].label}")
    elif args.cmd == "topics":
        if as_json:
            _emit(views.topics(index, args.k))
        else:
            for i, topic in enumerate(analysis.kmeans_topics(index, args.k), 1):
                print(f"{t('out.topic')} {i}: {', '.join(topic['terms'])}")
                for p in topic["papers"]:
                    print(f"    [{p.id}] {p.title}")
    elif args.cmd == "eval":
        queries = load_queries(Path(args.queries)) if args.queries else None
        report = evaluate(index, args.k, queries)
        if as_json:
            _emit({"k": args.k, "queries_used": report.queries_used, "queries_total": report.queries_total,
                   "metrics": dict(report)})
        if report.queries_used == 0:
            _err(t("eval.no_queries", total=report.queries_total))
            return 1
        if report.queries_used < report.queries_total:
            _err(t("eval.partial", used=report.queries_used, total=report.queries_total))
        if not as_json:
            cols = list(next(iter(report.values())))
            print(f"{'method':<10}" + "".join(f"{c:<12}" for c in cols))
            for method, metrics in report.items():
                print(f"{method:<10}" + "".join(f"{metrics[c]:<12}" for c in cols))
    return 0


def main(argv=None) -> int:
    argv = sys.argv[1:] if argv is None else list(argv)
    _fix_streams()
    # 先确定语言，再构建解析器，这样 --help 也使用所选语言
    i18n.set_lang(i18n.detect(argv, "PAPERLENS_LANG"))
    args = build_parser().parse_args(argv)
    try:
        return _run(args)
    except KeyboardInterrupt:
        _err("")
        return 130
    except BrokenPipeError:   # 例如 paperlens list | head
        try:
            sys.stdout = open(os.devnull, "w")
        except OSError:
            pass
        return 0
    except (LibraryError, KeyError, ValueError) as err:
        _err(f"{t('out.error')}: {err.args[0] if err.args else err}")
        return 1
    except OSError as err:
        target = err.filename or ""
        _err(f"{t('out.error')}: {t('err.os', path=target, detail=err.strerror or err)}")
        return 1
    except Exception as err:  # noqa: BLE001  不把堆栈甩给用户；PAPERLENS_DEBUG=1 时原样抛出
        if os.environ.get("PAPERLENS_DEBUG"):
            raise
        _err(f"{t('out.error')}: {t('err.unexpected', kind=type(err).__name__, detail=err)}")
        return 2


__all__ = ["main", "build_parser"]
