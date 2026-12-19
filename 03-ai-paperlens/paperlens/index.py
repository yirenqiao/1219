"""检索：BM25、TF-IDF 余弦相似度，以及倒数排名融合（RRF）的混合检索。全部从零实现。"""
from __future__ import annotations

import json
import math
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

from .i18n import t
from .text import tokenize

DEFAULT_CORPUS = Path(__file__).resolve().parent.parent / "data" / "papers.json"


@dataclass
class Paper:
    id: str
    title: str
    authors: list[str]
    year: int
    venue: str
    abstract: str
    cites: list[str] = field(default_factory=list)

    @property
    def text(self) -> str:
        return f"{self.title}. {self.abstract}"

    @property
    def label(self) -> str:
        return f"{self.authors[0]} ({self.year}) {self.title}"


def load_corpus(path: str | Path = DEFAULT_CORPUS) -> list[Paper]:
    papers = [Paper(**row) for row in json.loads(Path(path).read_text(encoding="utf-8"))]
    ids = {p.id for p in papers}
    if len(ids) != len(papers):
        raise ValueError(t("err.duplicate"))
    for p in papers:
        p.cites = [c for c in p.cites if c in ids]  # 丢弃指向语料外的引用
    return papers


class Index:
    """对论文建立倒排统计，支持三种排序方式。标题词按 title_boost 加权。"""

    def __init__(self, papers: list[Paper], k1: float = 1.5, b: float = 0.75, title_boost: int = 2):
        self.papers = papers
        self.k1, self.b = k1, b
        self.tf: list[Counter] = [
            Counter(tokenize(p.abstract) + tokenize(p.title) * title_boost) for p in papers]
        self.doc_len = [sum(tf.values()) for tf in self.tf]
        self.avg_len = sum(self.doc_len) / max(1, len(papers))
        self.df: Counter = Counter(term for tf in self.tf for term in tf)
        n = len(papers)
        self.idf = {t: math.log(1 + (n - df + 0.5) / (df + 0.5)) for t, df in self.df.items()}
        self.vectors = [self._tfidf(tf) for tf in self.tf]

    def _tfidf(self, tf: Counter) -> dict[str, float]:
        vec = {t: (1 + math.log(c)) * self.idf[t] for t, c in tf.items() if t in self.idf}
        norm = math.sqrt(sum(w * w for w in vec.values())) or 1.0
        return {t: w / norm for t, w in vec.items()}

    def bm25(self, query: str) -> list[tuple[int, float]]:
        terms = tokenize(query)
        scores = []
        for i, tf in enumerate(self.tf):
            s = 0.0
            for t in terms:
                f = tf.get(t, 0)
                if f:
                    norm = f + self.k1 * (1 - self.b + self.b * self.doc_len[i] / self.avg_len)
                    s += self.idf[t] * f * (self.k1 + 1) / norm
            scores.append((i, s))
        return _rank(scores)

    def tfidf(self, query: str) -> list[tuple[int, float]]:
        q = self._tfidf(Counter(tokenize(query)))
        return _rank([(i, cosine(q, v)) for i, v in enumerate(self.vectors)])

    def hybrid(self, query: str, k: int = 60) -> list[tuple[int, float]]:
        """RRF：score(d) = Σ 1/(k + rank)。只依赖名次，无需对两种打分做归一化。"""
        fused: Counter = Counter()
        for ranking in (self.bm25(query), self.tfidf(query)):
            for rank, (i, _) in enumerate(ranking, 1):
                fused[i] += 1.0 / (k + rank)
        return _rank(list(fused.items()))

    def search(self, query: str, top_k: int = 5, method: str = "hybrid") -> list[tuple[Paper, float]]:
        if method not in ("bm25", "tfidf", "hybrid"):
            raise ValueError(t("err.method", method=method))
        ranking = getattr(self, method)(query)
        return [(self.papers[i], round(s, 4)) for i, s in ranking[:top_k]]

    def similar(self, paper_id: str, top_k: int = 5) -> list[tuple[Paper, float]]:
        idx = self.position(paper_id)
        sims = [(i, cosine(self.vectors[idx], v)) for i, v in enumerate(self.vectors) if i != idx]
        return [(self.papers[i], round(s, 4)) for i, s in _rank(sims)[:top_k]]

    def position(self, paper_id: str) -> int:
        for i, p in enumerate(self.papers):
            if p.id == paper_id:
                return i
        raise KeyError(t("err.not_found", id=paper_id, ids=", ".join(p.id for p in self.papers)))


def cosine(a: dict[str, float], b: dict[str, float]) -> float:
    if len(a) > len(b):
        a, b = b, a
    return sum(w * b.get(t, 0.0) for t, w in a.items())


def _rank(scores: list[tuple[int, float]]) -> list[tuple[int, float]]:
    """按分数降序；零分项剔除；同分按文档序，保证结果可复现。"""
    return sorted(((i, s) for i, s in scores if s > 0), key=lambda x: (-x[1], x[0]))
