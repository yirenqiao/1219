"""检索评测：在带标注的查询集上比较三种检索方式的 Recall@k、MRR、nDCG@k。"""
from __future__ import annotations

import json
import math

from .i18n import t
from .index import Index
from .library import LibraryError, read_text

# (查询, 相关论文 id 集合)。查询有意避开标题原词，考察的是摘要语义匹配。
QUERIES: list[tuple[str, set[str]]] = [
    ("how to stop gradients from vanishing in recurrent networks", {"lstm"}),
    ("regularization technique that randomly removes units", {"dropout"}),
    ("translation without recurrence using self-attention", {"attention"}),
    ("soft alignment between source and target words", {"bahdanau"}),
    ("skip connections make very deep networks trainable", {"resnet"}),
    ("generator and discriminator minimax game", {"gan"}),
    ("generate images by iteratively removing noise", {"ddpm"}),
    ("combining a retriever with a text generator for factual answers", {"rag", "dpr"}),
    ("dense embeddings versus BM25 for passage retrieval", {"dpr"}),
    ("masked language model pre-training bidirectional", {"bert"}),
    ("prompting with a few examples and no gradient updates", {"gpt3"}),
    ("parameter-efficient fine-tuning with frozen weights", {"lora"}),
    ("zero-shot image classification from captions", {"clip"}),
    ("image patches as tokens", {"vit"}),
    ("learning to play Atari from pixels", {"dqn"}),
    ("tree search with policy and value networks", {"alphago"}),
    ("adaptive learning rate optimizer with moment estimates", {"adam"}),
    ("word vectors that solve analogies", {"word2vec"}),
    ("normalizing layer inputs to allow higher learning rates", {"batchnorm"}),
    ("GPU-trained convolutional network for ImageNet", {"alexnet", "resnet"}),
]


def load_queries(path) -> list[tuple[str, set[str]]]:
    """读取自定义标注：JSON 数组，每项为 {"query": "...", "relevant": ["id", ...]}。"""
    try:
        rows = json.loads(read_text(path))
    except FileNotFoundError as err:
        raise LibraryError(t("err.no_file", path=path)) from err
    except json.JSONDecodeError as err:
        raise LibraryError(t("err.bad_json", path=path, detail=err)) from err
    queries = []
    if not isinstance(rows, list):
        raise LibraryError(t("err.bad_queries"))
    for row in rows:
        if (not isinstance(row, dict) or not isinstance(row.get("query"), str)
                or not isinstance(row.get("relevant"), list)
                or not all(isinstance(r, str) for r in row["relevant"])):
            raise LibraryError(t("err.bad_queries"))
        queries.append((row["query"], set(row["relevant"])))
    return queries


def evaluate(index: Index, k: int = 3, queries: list[tuple[str, set[str]]] | None = None) -> dict[str, dict[str, float]]:
    """返回 {方法: 指标}。标注里不在当前论文库中的 id 会被忽略；一条相关论文都不在库里的查询
    整条跳过。实际参与评测的查询数记录在返回值的 queries_used 属性上（可能为 0）。"""
    if k <= 0:
        raise ValueError(t("err.positive", name="k"))
    queries = QUERIES if queries is None else queries
    known = {p.id for p in index.papers}
    usable = [(q, rel & known) for q, rel in queries if rel & known]
    report = Report()
    report.queries_used, report.queries_total = len(usable), len(queries)
    for method in ("bm25", "tfidf", "hybrid"):
        recall = mrr = ndcg = 0.0
        for query, relevant in usable:
            ranked = [p.id for p, _ in index.search(query, top_k=len(index.papers), method=method)]
            recall += len(relevant & set(ranked[:k])) / len(relevant)
            first = next((r for r, pid in enumerate(ranked, 1) if pid in relevant), None)
            mrr += 1.0 / first if first else 0.0
            dcg = sum(1 / math.log2(r + 1) for r, pid in enumerate(ranked[:k], 1) if pid in relevant)
            ideal = sum(1 / math.log2(r + 1) for r in range(1, min(k, len(relevant)) + 1))
            ndcg += dcg / ideal
        n = len(usable) or 1
        report[method] = {f"recall@{k}": round(recall / n, 3), "mrr": round(mrr / n, 3),
                          f"ndcg@{k}": round(ndcg / n, 3)}
    return report


class Report(dict):
    """评测结果；额外带上实际使用的查询数。"""
    queries_used = 0
    queries_total = 0
