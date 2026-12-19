"""检索评测：在带标注的查询集上比较三种检索方式的 Recall@k、MRR、nDCG@k。"""
from __future__ import annotations

import math

from .index import Index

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


def evaluate(index: Index, k: int = 3) -> dict[str, dict[str, float]]:
    report = {}
    for method in ("bm25", "tfidf", "hybrid"):
        recall = mrr = ndcg = 0.0
        for query, relevant in QUERIES:
            ranked = [p.id for p, _ in index.search(query, top_k=len(index.papers), method=method)]
            recall += len(relevant & set(ranked[:k])) / len(relevant)
            first = next((r for r, pid in enumerate(ranked, 1) if pid in relevant), None)
            mrr += 1.0 / first if first else 0.0
            dcg = sum(1 / math.log2(r + 1) for r, pid in enumerate(ranked[:k], 1) if pid in relevant)
            ideal = sum(1 / math.log2(r + 1) for r in range(1, min(k, len(relevant)) + 1))
            ndcg += dcg / ideal
        n = len(QUERIES)
        report[method] = {f"recall@{k}": round(recall / n, 3), "mrr": round(mrr / n, 3),
                          f"ndcg@{k}": round(ndcg / n, 3)}
    return report
