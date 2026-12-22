"""检索：BM25、TF-IDF 余弦相似度，以及倒数排名融合（RRF）的混合检索。全部从零实现。"""
from __future__ import annotations

import difflib
import math
from collections import Counter, defaultdict
from functools import cached_property

from .i18n import t
from .library import DEFAULT_CORPUS, Paper, load_corpus  # noqa: F401  （对外保持旧的导入路径）
from .text import tokenize

METHODS = ("bm25", "tfidf", "hybrid")


class Index:
    """对论文建立倒排索引，支持三种排序方式。标题词按 title_boost 加权。

    查询只遍历查询词的倒排表，耗时与命中文档数成正比，而不是与语料规模成正比。
    """

    def __init__(self, papers: list[Paper], k1: float = 1.5, b: float = 0.75, title_boost: int = 2):
        self.papers = papers
        self.k1, self.b = k1, b
        self.tf: list[Counter] = [
            Counter(tokenize(p.abstract) + tokenize(p.title) * title_boost) for p in papers]
        self.doc_len = [sum(tf.values()) for tf in self.tf]
        self.avg_len = (sum(self.doc_len) / len(papers)) if papers else 0.0
        self.df: Counter = Counter(term for tf in self.tf for term in tf)
        n = len(papers)
        self.idf = {t: math.log(1 + (n - df + 0.5) / (df + 0.5)) for t, df in self.df.items()}
        self.vectors = [self._tfidf(tf) for tf in self.tf]
        self.postings: dict[str, list[tuple[int, int]]] = defaultdict(list)       # term -> [(doc, tf)]
        self.weights: dict[str, list[tuple[int, float]]] = defaultdict(list)      # term -> [(doc, tfidf)]
        for i, tf in enumerate(self.tf):
            for term, f in tf.items():
                self.postings[term].append((i, f))
            for term, w in self.vectors[i].items():
                self.weights[term].append((i, w))
        self._pos = {p.id: i for i, p in enumerate(papers)}
        self._ids = {p.id for p in papers}

    @cached_property
    def newest_first(self) -> tuple[Paper, ...]:
        """索引重建时缓存随之失效，命令行检索无须预先排序。"""
        return tuple(sorted(self.papers, key=lambda p: (-(p.year or 0), p.id)))

    def _tfidf(self, tf: Counter) -> dict[str, float]:
        vec = {t: (1 + math.log(c)) * self.idf[t] for t, c in tf.items() if t in self.idf}
        norm = math.sqrt(sum(w * w for w in vec.values())) or 1.0
        return {t: w / norm for t, w in vec.items()}

    def bm25(self, query: str) -> list[tuple[int, float]]:
        scores: dict[int, float] = defaultdict(float)
        avg = self.avg_len or 1.0
        for term, qf in Counter(tokenize(query)).items():
            idf = self.idf.get(term)
            if idf is None:
                continue
            for i, f in self.postings[term]:
                norm = f + self.k1 * (1 - self.b + self.b * self.doc_len[i] / avg)
                scores[i] += qf * idf * f * (self.k1 + 1) / norm
        return _rank(scores.items())

    def _accumulate(self, vec: dict[str, float]) -> dict[int, float]:
        scores: dict[int, float] = defaultdict(float)
        for term, qw in vec.items():
            for i, w in self.weights.get(term, ()):
                scores[i] += qw * w
        return scores

    def tfidf(self, query: str) -> list[tuple[int, float]]:
        return _rank(self._accumulate(self._tfidf(Counter(tokenize(query)))).items())

    def hybrid(self, query: str, k: int = 60) -> list[tuple[int, float]]:
        """RRF：score(d) = Σ 1/(k + rank)。只依赖名次，无需对两种打分做归一化。"""
        fused: Counter = Counter()
        for ranking in (self.bm25(query), self.tfidf(query)):
            for rank, (i, _) in enumerate(ranking, 1):
                fused[i] += 1.0 / (k + rank)
        return _rank(fused.items())

    def search(self, query: str, top_k: int = 5, method: str = "hybrid") -> list[tuple[Paper, float]]:
        if method not in METHODS:
            raise ValueError(t("err.method", method=method))
        if top_k <= 0:
            return []
        ranking = getattr(self, method)(query)
        return [(self.papers[i], round(s, 4)) for i, s in ranking[:top_k]]

    def similar(self, paper_id: str, top_k: int = 5) -> list[tuple[Paper, float]]:
        idx = self.position(paper_id)
        if top_k <= 0:
            return []
        scores = self._accumulate(self.vectors[idx])
        scores.pop(idx, None)
        return [(self.papers[i], round(min(s, 1.0), 4)) for i, s in _rank(scores.items())[:top_k]]

    def position(self, paper_id: str) -> int:
        pos = self._pos.get(paper_id)
        if pos is None:  # 大小写不敏感的唯一匹配也接受
            folded = [i for pid, i in self._pos.items() if pid.lower() == paper_id.lower()]
            if len(folded) == 1:
                return folded[0]
            near = difflib.get_close_matches(paper_id, list(self._pos)[:5000], n=5, cutoff=0.5)
            if near:
                raise KeyError(t("err.not_found_hint", id=paper_id, ids=", ".join(near)))
            raise KeyError(t("err.not_found", id=paper_id))
        return pos

    def get(self, paper_id: str) -> Paper:
        return self.papers[self.position(paper_id)]

    def known_cites(self, paper: Paper) -> list[str]:
        """库内存在的被引用 id（去掉自引与指向库外的引用）。"""
        return [c for c in paper.cites if c in self._ids and c != paper.id]

    def cited_by(self, paper_id: str) -> list[str]:
        return [p.id for p in self.papers if paper_id in p.cites and p.id != paper_id]


def cosine(a: dict[str, float], b: dict[str, float]) -> float:
    if len(a) > len(b):
        a, b = b, a
    return sum(w * b.get(t, 0.0) for t, w in a.items())


def _rank(scores) -> list[tuple[int, float]]:
    """按分数降序；零分项剔除；同分按文档序，保证结果可复现。"""
    return sorted(((i, s) for i, s in scores if s > 0), key=lambda x: (-x[1], x[0]))
