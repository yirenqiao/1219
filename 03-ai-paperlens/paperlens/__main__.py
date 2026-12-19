"""命令行入口：python -m paperlens <command>"""
from __future__ import annotations

import argparse
import sys

from . import analysis, qa
from .evaluate import evaluate
from .index import DEFAULT_CORPUS, Index, load_corpus


def _print_answer(ans: qa.Answer) -> None:
    if ans.mode == "offline":
        print(f"[离线抽取模式{'：' + ans.note if ans.note else ''}]\n")
    print(ans.text)
    print("\n参考文献:")
    for p in ans.sources:
        mark = "*" if p.id in ans.cited_ids else " "
        print(f" {mark} [{p.id}] {p.label} — {p.venue}")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="paperlens", description="论文检索、分析与问答助手")
    ap.add_argument("--corpus", default=str(DEFAULT_CORPUS), help="论文语料 JSON 路径")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("search", help="检索论文")
    s.add_argument("query")
    s.add_argument("-k", type=int, default=5)
    s.add_argument("--method", choices=["bm25", "tfidf", "hybrid"], default="hybrid")
    for name, helptext, arg in [("ask", "基于论文库回答问题（RAG）", "question"),
                                ("review", "生成某主题的文献综述", "topic")]:
        sp = sub.add_parser(name, help=helptext)
        sp.add_argument(arg)
        sp.add_argument("-k", type=int, default=4 if name == "ask" else 8)
        sp.add_argument("--offline", action="store_true", help="不调用 Claude，使用抽取式回答")
    sub.add_parser("list", help="列出全部论文")
    d = sub.add_parser("show", help="查看单篇论文：摘要要点、关键词、相似论文")
    d.add_argument("paper_id")
    sub.add_parser("rank", help="按引用图 PageRank 排序影响力")
    t = sub.add_parser("topics", help="K-Means 主题聚类")
    t.add_argument("-k", type=int, default=5)
    e = sub.add_parser("eval", help="在标注查询集上评测三种检索方式")
    e.add_argument("-k", type=int, default=3)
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
            print("要点 (TextRank):")
            for sent in analysis.textrank_summary(p.abstract, 2):
                print(f"  • {sent}")
            print("\n关键词:", ", ".join(t for t, _ in analysis.keywords(index, p.id)))
            cited_by = [q.id for q in papers if p.id in q.cites]
            print("引用:", ", ".join(p.cites) or "—")
            print("被引:", ", ".join(cited_by) or "—")
            print("\n相似论文:")
            for q, s in index.similar(p.id, 3):
                print(f"  [{q.id}] {q.title}  (cos {s})")
        elif args.cmd == "rank":
            pr = analysis.pagerank(papers)
            counts = analysis.citation_counts(papers)
            print(f"{'PageRank':<10}{'被引':<6}论文")
            for p in sorted(papers, key=lambda p: -pr[p.id]):
                print(f"{pr[p.id]:<10.4f}{counts[p.id]:<8}[{p.id}] {p.label}")
        elif args.cmd == "topics":
            for i, topic in enumerate(analysis.kmeans_topics(index, args.k), 1):
                print(f"主题 {i}: {', '.join(topic['terms'])}")
                for p in topic["papers"]:
                    print(f"    [{p.id}] {p.title}")
        elif args.cmd == "eval":
            report = evaluate(index, args.k)
            cols = list(next(iter(report.values())))
            print(f"{'method':<10}" + "".join(f"{c:<12}" for c in cols))
            for method, metrics in report.items():
                print(f"{method:<10}" + "".join(f"{metrics[c]:<12}" for c in cols))
    except (KeyError, ValueError, OSError) as err:
        print(f"错误: {err.args[0] if err.args else err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
