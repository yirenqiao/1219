"""文献分析：引用图 PageRank、TextRank 抽取式摘要、关键词、K-Means 主题聚类。"""
from __future__ import annotations

from collections import Counter

from .index import Index, Paper, cosine
from .text import sentences, tokenize


def pagerank(papers: list[Paper], damping: float = 0.85, iters: int = 100, tol: float = 1e-9) -> dict[str, float]:
    """引用图上的 PageRank。无出链的论文（悬挂节点）把权重均分给所有节点。"""
    ids = [p.id for p in papers]
    n = len(ids)
    out = {p.id: p.cites for p in papers}
    rank = dict.fromkeys(ids, 1.0 / n)
    for _ in range(iters):
        dangling = sum(rank[i] for i in ids if not out[i])
        nxt = dict.fromkeys(ids, (1 - damping) / n + damping * dangling / n)
        for src in ids:
            for dst in out[src]:
                nxt[dst] += damping * rank[src] / len(out[src])
        delta = sum(abs(nxt[i] - rank[i]) for i in ids)
        rank = nxt
        if delta < tol:
            break
    return rank


def citation_counts(papers: list[Paper]) -> Counter:
    return Counter(c for p in papers for c in p.cites)


def textrank_summary(text: str, n: int = 2) -> list[str]:
    """TextRank：以句间词重叠相似度建图并做 PageRank，取得分最高的 n 句（保持原文顺序）。"""
    sents = sentences(text)
    if len(sents) <= n:
        return sents
    bags = [Counter(tokenize(s)) for s in sents]

    def sim(a: Counter, b: Counter) -> float:
        overlap = sum((a & b).values())
        return overlap / (1 + len(a) + len(b)) if overlap else 0.0

    m = len(sents)
    w = [[sim(bags[i], bags[j]) if i != j else 0.0 for j in range(m)] for i in range(m)]
    score = [1.0 / m] * m
    for _ in range(50):
        new = []
        for i in range(m):
            s = sum(w[j][i] / (sum(w[j]) or 1.0) * score[j] for j in range(m))
            new.append(0.15 / m + 0.85 * s)
        score = new
    top = sorted(sorted(range(m), key=lambda i: -score[i])[:n])
    return [sents[i] for i in top]


def keywords(index: Index, paper_id: str, n: int = 8) -> list[tuple[str, float]]:
    vec = index.vectors[index.position(paper_id)]
    return [(t, round(w, 3)) for t, w in sorted(vec.items(), key=lambda kv: (-kv[1], kv[0]))[:n]]


def _kmeans_once(vecs: list[dict], k: int, seed: int, iters: int) -> tuple[float, list[int], list[dict]]:
    centers = [dict(vecs[seed])]
    while len(centers) < k:  # 最远点法：下一个中心取与已有中心最不相似的文档
        far = min(range(len(vecs)), key=lambda i: max(cosine(vecs[i], c) for c in centers))
        centers.append(dict(vecs[far]))
    assign = [-1] * len(vecs)
    for _ in range(iters):
        new_assign = [max(range(k), key=lambda c: cosine(v, centers[c])) for v in vecs]
        if new_assign == assign:
            break
        assign = new_assign
        for c in range(k):
            total: Counter = Counter()
            for i, a in enumerate(assign):
                if a == c:
                    total.update(vecs[i])
            if total:
                norm = sum(w * w for w in total.values()) ** 0.5
                centers[c] = {t: w / norm for t, w in total.items()}
    cohesion = sum(cosine(v, centers[a]) for v, a in zip(vecs, assign))
    return cohesion, assign, centers


def kmeans_topics(index: Index, k: int = 4, iters: int = 50) -> list[dict]:
    """球面 K-Means（余弦相似度）。以每篇文档轮流作为首个中心各跑一次，取簇内凝聚度最高的
    一次结果：不依赖随机数，输出可复现。"""
    vecs = index.vectors
    k = min(k, len(vecs))
    _, assign, centers = max((_kmeans_once(vecs, k, seed, iters) for seed in range(len(vecs))),
                             key=lambda r: r[0])
    topics = []
    for c in range(k):
        members = [index.papers[i] for i, a in enumerate(assign) if a == c]
        if members:
            terms = [t for t, _ in sorted(centers[c].items(), key=lambda kv: -kv[1])[:6]]
            topics.append({"terms": terms, "papers": members})
    return sorted(topics, key=lambda t: -len(t["papers"]))
