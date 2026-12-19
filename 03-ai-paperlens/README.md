# PaperLens — 论文检索、分析与问答助手

面向文献调研的命令行工具。检索与分析算法全部从零实现，只依赖 Python 标准库（3.10+）；问答与综述功能可选接入 Claude，没有凭据时自动退回离线的抽取式回答。

## 功能

| 命令 | 说明 | 算法 |
|------|------|------|
| `search` | 检索论文 | BM25、TF-IDF 余弦、RRF 混合 |
| `ask` | 基于论文库回答问题，带 `[paper_id]` 引用 | RAG：检索 → 组装上下文 → Claude 生成 |
| `review` | 生成某主题的文献综述 | 同上 |
| `show` | 单篇论文的要点、关键词、引用关系、相似论文 | TextRank、TF-IDF |
| `rank` | 论文影响力排序 | 引用图 PageRank |
| `topics` | 主题聚类 | 球面 K-Means |
| `eval` | 三种检索方式的 Recall@k / MRR / nDCG@k | 20 条标注查询 |

## 使用

```bash
python -m paperlens list
python -m paperlens search "transformers for vision" --method bm25
python -m paperlens show attention
python -m paperlens rank
python -m paperlens topics -k 5
python -m paperlens eval
python -m paperlens ask --offline "How does retrieval help language models with factual knowledge?"
```

接入 Claude（模型 `claude-opus-5-5`）：

```bash
pip install anthropic
ant auth login          # 或设置 ANTHROPIC_API_KEY
python -m paperlens ask "注意力机制是怎样从机器翻译发展到视觉模型的？"
python -m paperlens review "generative models for images"
```

调用时启用了服务端 fallback：主模型因安全策略拒答时由 API 在同一次请求内改用备用模型。回答中引用的 `[paper_id]` 会与检索结果核对，不在其中的引用不会被标记为来源。

## 语料

`data/papers.json` 是 21 篇深度学习经典论文的演示语料。**摘要是为本项目重新撰写的概述，不是论文原文；引用关系是语料内部的简化子集。** 用 `--corpus your.json` 可换成自己的论文库，字段为 `id title authors year venue abstract cites`。

## 评测结果

`python -m paperlens eval` 在内置语料上的输出：

| method | recall@3 | mrr | ndcg@3 |
|--------|----------|-----|--------|
| bm25 | 0.975 | 1.0 | 0.981 |
| tfidf | 0.975 | 0.95 | 0.944 |
| hybrid | 0.975 | 0.975 | 0.962 |

语料只有 21 篇、查询 20 条，这组数字只能说明实现正确，不能据此比较三种方法的优劣。

## 局限

- 词干化是简单的后缀剥离，只支持英文语料；没有使用神经网络向量。
- Claude 调用路径在无凭据环境下只验证了参数被 SDK 接受以及出错时的降级，未做过真实 API 请求。
