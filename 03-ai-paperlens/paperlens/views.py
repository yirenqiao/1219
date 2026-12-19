"""把检索与分析结果整理成可直接 JSON 序列化的结构，命令行（--json）与 Web API 共用。"""
from __future__ import annotations

from . import analysis
from .index import Index, Paper
from .text import clip


def brief(p: Paper) -> dict:
    return {"id": p.id, "title": p.title, "authors": p.authors, "year": p.year, "venue": p.venue}


def search(index: Index, query: str, top_k: int, method: str) -> list[dict]:
    return [{**brief(p), "score": score, "snippet": clip(p.abstract, 240)}
            for p, score in index.search(query, top_k, method)]


def detail(index: Index, paper_id: str, similar: int = 3) -> dict:
    p = index.get(paper_id)
    known = set(index.known_cites(p))
    return {
        **brief(p), "abstract": p.abstract, "doi": p.doi, "url": p.url,
        "key_points": [clip(s) for s in analysis.textrank_summary(p.abstract, 2)],
        "keywords": [term for term, _ in analysis.keywords(index, p.id)],
        "cites": [{"id": c, "in_library": c in known,
                   "title": index.get(c).title if c in known else ""} for c in p.cites if c != p.id],
        "cited_by": [{"id": c, "title": index.get(c).title} for c in index.cited_by(p.id)],
        "similar": [{**brief(q), "score": s} for q, s in index.similar(p.id, similar)],
    }


def rank(papers: list[Paper], limit: int = 0) -> list[dict]:
    pr = analysis.pagerank(papers)
    counts = analysis.citation_counts(papers)
    ordered = sorted(papers, key=lambda p: -pr[p.id])
    if limit > 0:
        ordered = ordered[:limit]
    return [{**brief(p), "pagerank": round(pr[p.id], 6), "cited_by": counts[p.id]} for p in ordered]


def topics(index: Index, k: int) -> list[dict]:
    return [{"terms": topic["terms"], "size": len(topic["papers"]),
             "papers": [brief(p) for p in topic["papers"]]} for topic in analysis.kmeans_topics(index, k)]
