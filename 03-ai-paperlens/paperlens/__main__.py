"""命令行入口：python -m paperlens <command>"""
from __future__ import annotations

import argparse
import sys

from . import analysis, i18n, qa
from .evaluate import evaluate
from .i18n import t
from .index import DEFAULT_CORPUS, Index, load_corpus


def _print_answer(ans: qa.Answer) -> None:
    if ans.mode == "offline":
        print(f"[{t('out.offline')}{': ' + ans.note if ans.note else ''}]\n")
    print(ans.text)
    print(f"\n{t('out.references')}:")
    for p in ans.sources:
        mark = "*" if p.id in ans.cited_ids else " "
        print(f" {mark} [{p.id}] {p.label} — {p.venue}")


def main(argv=None) -> int:
    argv = sys.argv[1:] if argv is None else list(argv)
    # 先确定语言，再构建解析器，这样 --help 也使用所选语言
    i18n.set_lang(i18n.detect(argv, "PAPERLENS_LANG"))
    ap = argparse.ArgumentParser(prog="paperlens", description=t("cli.desc"))
    ap.add_argument("--lang", choices=i18n.LANGS, help=t("cli.lang"))
    ap.add_argument("--corpus", default=str(DEFAULT_CORPUS), help=t("cli.corpus"))
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("search", help=t("cli.search"))
    s.add_argument("query")
    s.add_argument("-k", type=int, default=5)
    s.add_argument("--method", choices=["bm25", "tfidf", "hybrid"], default="hybrid")
    for name, helptext, arg in [("ask", t("cli.ask"), "question"),
                                ("review", t("cli.review"), "topic")]:
        sp = sub.add_parser(name, help=helptext)
        sp.add_argument(arg)
        sp.add_argument("-k", type=int, default=4 if name == "ask" else 8)
        sp.add_argument("--offline", action="store_true", help=t("cli.offline"))
    sub.add_parser("list", help=t("cli.list"))
    d = sub.add_parser("show", help=t("cli.show"))
    d.add_argument("paper_id")
    sub.add_parser("rank", help=t("cli.rank"))
    tp = sub.add_parser("topics", help=t("cli.topics"))
    tp.add_argument("-k", type=int, default=5)
    e = sub.add_parser("eval", help=t("cli.eval"))
    e.add_argument("-k", type=int, default=3)
    for sp in sub.choices.values():  # --lang 放在子命令前后都可以
        sp.add_argument("--lang", choices=i18n.LANGS, default=argparse.SUPPRESS, help=t("cli.lang"))
    args = ap.parse_args(argv)

    try:
        papers = load_corpus(args.corpus)
        index = Index(papers)
        if args.cmd == "search":
            for i, (p, score) in enumerate(index.search(args.query, args.k, args.method), 1):
                print(f"{i}. [{p.id}] {p.label}  (score {score})")
        elif args.cmd == "ask":
            _print_answer(qa.answer(index, args.question, args.k, args.offline))
        elif args.cmd == "review":
            _print_answer(qa.review(index, args.topic, args.k, args.offline))
        elif args.cmd == "list":
            for p in sorted(papers, key=lambda p: p.year):
                print(f"[{p.id:<9}] {p.year} {p.venue:<18} {p.title}")
        elif args.cmd == "show":
            p = papers[index.position(args.paper_id)]
            print(f"{p.title}\n{', '.join(p.authors)} — {p.venue} {p.year}\n")
            print(f"{t('out.key_points')}:")
            for sent in analysis.textrank_summary(p.abstract, 2):
                print(f"  • {sent}")
            print(f"\n{t('out.keywords')}:", ", ".join(term for term, _ in analysis.keywords(index, p.id)))
            cited_by = [q.id for q in papers if p.id in q.cites]
            print(f"{t('out.cites')}:", ", ".join(p.cites) or "—")
            print(f"{t('out.cited_by')}:", ", ".join(cited_by) or "—")
            print(f"\n{t('out.similar')}:")
            for q, s in index.similar(p.id, 3):
                print(f"  [{q.id}] {q.title}  (cos {s})")
        elif args.cmd == "rank":
            pr = analysis.pagerank(papers)
            counts = analysis.citation_counts(papers)
            print(f"{'PageRank':<10}{t('out.cited_by'):<10}{t('out.paper')}")
            for p in sorted(papers, key=lambda p: -pr[p.id]):
                print(f"{pr[p.id]:<10.4f}{counts[p.id]:<10}[{p.id}] {p.label}")
        elif args.cmd == "topics":
            for i, topic in enumerate(analysis.kmeans_topics(index, args.k), 1):
                print(f"{t('out.topic')} {i}: {', '.join(topic['terms'])}")
                for p in topic["papers"]:
                    print(f"    [{p.id}] {p.title}")
        elif args.cmd == "eval":
            report = evaluate(index, args.k)
            cols = list(next(iter(report.values())))
            print(f"{'method':<10}" + "".join(f"{c:<12}" for c in cols))
            for method, metrics in report.items():
                print(f"{method:<10}" + "".join(f"{metrics[c]:<12}" for c in cols))
    except (KeyError, ValueError, OSError) as err:
        print(f"{t('out.error')}: {err.args[0] if err.args else err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
