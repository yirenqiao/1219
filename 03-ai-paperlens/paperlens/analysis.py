"""文献分析：引用图 PageRank、TextRank 抽取式摘要、关键词、K-Means 主题聚类。"""
from __future__ import annotations

from collections import Counter

from .i18n import t
from .index import Index, Paper, cosine
from .text import sentences, tokenize

MAX_TOPICS = 50
_MAX_SENTENCES = 200      # TextRank 是 O(句数²)，超长文本只取前若干句
_KMEANS_BUDGET = 60_000   # 大语料下限制「重启次数 × 文档数 × 簇数」，避免平方级耗时


def citation_edges(papers: list[Paper]) -> dict[str, list[str]]:
    """引用图的出边：只保留指向库内论文的引用，去重，去掉自引。"""
    ids = {p.id for p in papers}
    return {p.id: [c for c in dict.fromkeys(p.cites) if c in ids and c != p.id] for p in papers}


def pagerank(papers: list[Paper], damping: float = 0.85, iters: int = 100, tol: float = 1e-9) -> dict[str, float]:
    """引用图上的 PageRank。无出链的论文（悬挂节点）把权重均分给所有节点；结果总和恒为 1。"""
    out = citation_edges(papers)
    ids = list(out)
    n = len(ids)
    if n == 0:
        return {}
    rank = dict.fromkeys(ids, 1.0 / n)
    for _ in range(iters):
        dangling = sum(rank[i] for i in ids if not out[i])
        nxt = dict.fromkeys(ids, (1 - damping) / n + damping * dangling / n)
        for src in ids:
            targets = out[src]
            if targets:
                share = damping * rank[src] / len(targets)
                for dst in targets:
                    nxt[dst] += share
        delta = sum(abs(nxt[i] - rank[i]) for i in ids)
        rank = nxt
        if delta < tol:
            break
    return rank


def citation_counts(papers: list[Paper]) -> Counter:
    """库内被引次数（每篇论文对同一目标只计一次，不计自引）。"""
    return Counter(c for targets in citation_edges(papers).values() for c in targets)


def textrank_summary(text: str, n: int = 2) -> list[str]:
    """TextRank：以句间词重叠相似度建图并做 PageRank，取得分最高的 n 句（保持原文顺序）。"""
    if n <= 0:
        return []
    sents = sentences(text)[:_MAX_SENTENCES]
    if len(sents) <= n:
        return sents
    bags = [Counter(tokenize(s)) for s in sents]

    def sim(a: Counter, b: Counter) -> float:
        overlap = sum((a & b).values())
        return overlap / (1 + len(a) + len(b)) if overlap else 0.0

    m = len(sents)
    w = [[0.0] * m for _ in range(m)]
    for i in range(m):
        for j in range(i + 1, m):
            w[i][j] = w[j][i] = sim(bags[i], bags[j])
    totals = [sum(row) or 1.0 for row in w]
    score = [1.0 / m] * m
    for _ in range(50):
        score = [0.15 / m + 0.85 * sum(w[j][i] / totals[j] * score[j] for j in range(m) if w[j][i])
                 for i in range(m)]
    top = sorted(sorted(range(m), key=lambda i: (-score[i], i))[:n])
    return [sents[i] for i in top]


def keywords(index: Index, paper_id: str, n: int = 8) -> list[tuple[str, float]]:
    vec = index.vectors[index.position(paper_id)]
    return [(t, round(w, 3)) for t, w in sorted(vec.items(), key=lambda kv: (-kv[1], kv[0]))[:max(n, 0)]]


def _kmeans_once(vecs: list[dict], k: int, seed: int, iters: int) -> tuple[float, list[int], list[dict]]:
    centers = [dict(vecs[seed])]
    nearest = [cosine(v, centers[0]) for v in vecs]   # 每篇文档与已选中心的最大相似度
    while len(centers) < k:  # 最远点法：下一个中心取与已有中心最不相似的文档
        far = min(range(len(vecs)), key=nearest.__getitem__)
        centers.append(dict(vecs[far]))
        nearest[far] = float("inf")
        for i, v in enumerate(vecs):
            s = cosine(v, centers[-1])
            if s > nearest[i]:
                nearest[i] = s
    assign = [-1] * len(vecs)
    for _ in range(iters):
        new_assign = [max(range(k), key=lambda c: cosine(v, centers[c])) for v in vecs]
        if new_assign == assign:
            break
        assign = new_assign
        totals: list[dict] = [{} for _ in range(k)]
        for v, a in zip(vecs, assign):
            total = totals[a]
            for term, w in v.items():
                total[term] = total.get(term, 0.0) + w
        for c, total in enumerate(totals):
            if total:
                norm = sum(w * w for w in total.values()) ** 0.5 or 1.0
                centers[c] = {term: w / norm for term, w in total.items()}
    cohesion = sum(cosine(v, centers[a]) for v, a in zip(vecs, assign))
    return cohesion, assign, centers


def kmeans_topics(index: Index, k: int = 4, iters: int = 50) -> list[dict]:
    """球面 K-Means（余弦相似度）。以不同文档作为首个中心各跑一次，取簇内凝聚度最高的一次结果：
    不依赖随机数，输出可复现。小语料（≤60 篇）每篇都当一次起点；大语料只取等间隔的少量起点，
    并限制迭代次数，使总耗时与语料规模近似线性。"""
    if k <= 0:
        raise ValueError(t("err.positive", name="k"))
    vecs = index.vectors
    n = len(vecs)
    if n == 0:
        return []
    k = min(k, n, MAX_TOPICS)
    if n <= 60:
        seeds = range(n)
    else:
        restarts = max(1, min(8, _KMEANS_BUDGET // (n * k)))
        seeds = range(0, n, max(1, n // restarts))[:restarts]
        iters = min(iters, max(8, 20 * _KMEANS_BUDGET // (n * k)))
    best = None
    for seed in seeds:
        run = _kmeans_once(vecs, k, seed, iters)
        if best is None or run[0] > best[0]:
            best = run
    _, assign, centers = best
    topics = []
    for c in range(k):
        members = [index.papers[i] for i, a in enumerate(assign) if a == c]
        if members:
            terms = [term for term, _ in sorted(centers[c].items(), key=lambda kv: (-kv[1], kv[0]))[:6]]
            topics.append({"terms": terms, "papers": members})
    return sorted(topics, key=lambda topic: -len(topic["papers"]))


def citation_graph(papers: list[Paper], max_nodes: int = 0) -> dict:
    """引用图的节点与边。max_nodes > 0 时只保留 PageRank 最高的若干篇及它们之间的边。"""
    edges = citation_edges(papers)
    pr = pagerank(papers)
    counts = citation_counts(papers)
    keep = sorted(papers, key=lambda p: -pr[p.id])
    if max_nodes > 0:
        keep = keep[:max_nodes]
    kept = {p.id for p in keep}
    nodes = [{"id": p.id, "title": p.title, "label": p.label, "year": p.year,
              "pagerank": round(pr[p.id], 6), "cited_by": counts[p.id]} for p in keep]
    links = [{"source": src, "target": dst} for src in edges if src in kept for dst in edges[src] if dst in kept]
    return {"nodes": nodes, "edges": links, "total": len(papers)}
