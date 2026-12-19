import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from paperlens import analysis, qa
from paperlens.__main__ import main
from paperlens.evaluate import evaluate
from paperlens.index import Index, Paper, load_corpus
from paperlens.text import sentences, stem, tokenize


@pytest.fixture(scope="module")
def index():
    return Index(load_corpus())


def test_tokenize_and_stem():
    assert tokenize("The Transformers are pre-trained models.") == ["transform", "pre", "train"]
    assert stem("networks") == stem("network")
    assert len(sentences("One. Two is here. Three!")) == 3


def test_corpus_is_consistent():
    papers = load_corpus()
    by_id = {p.id: p for p in papers}
    for p in papers:
        for cited in p.cites:
            # 允许 1 年误差：预印本之间会互相引用（如 seq2seq 与 bahdanau）
            assert by_id[cited].year <= p.year + 1, f"{p.id} 引用了更晚发表的 {cited}"


@pytest.mark.parametrize("method", ["bm25", "tfidf", "hybrid"])
def test_search_finds_expected_paper(index, method):
    assert index.search("residual shortcut connections deep networks", 1, method)[0][0].id == "resnet"
    assert index.search("zzzz qqqq", 3, method) == []


def test_retrieval_quality_does_not_regress(index):
    report = evaluate(index, k=3)
    for metrics in report.values():
        assert metrics["recall@3"] >= 0.9 and metrics["mrr"] >= 0.9


def test_similar_papers(index):
    assert index.similar("rag", 1)[0][0].id == "dpr"
    with pytest.raises(KeyError):
        index.similar("missing")


def test_pagerank_is_a_distribution_and_rewards_citations():
    papers = load_corpus()
    pr = analysis.pagerank(papers)
    assert abs(sum(pr.values()) - 1) < 1e-6
    assert pr["attention"] > pr["lora"]
    # 三节点链 a→b→c：c 得分最高
    chain = [Paper("a", "", ["x"], 2000, "", "", ["b"]), Paper("b", "", ["x"], 1999, "", "", ["c"]),
             Paper("c", "", ["x"], 1998, "", "", [])]
    r = analysis.pagerank(chain)
    assert r["c"] > r["b"] > r["a"]


def test_textrank_summary_keeps_original_order():
    text = load_corpus()[0].abstract
    summary = analysis.textrank_summary(text, 2)
    assert len(summary) == 2
    assert text.index(summary[0]) < text.index(summary[1])


def test_topics_partition_the_corpus(index):
    topics = analysis.kmeans_topics(index, 5)
    ids = [p.id for t in topics for p in t["papers"]]
    assert sorted(ids) == sorted(p.id for p in index.papers)
    together = next(t for t in topics if "gan" in [p.id for p in t["papers"]])
    assert "ddpm" in [p.id for p in together["papers"]]


def test_offline_answer_cites_retrieved_sources(index):
    ans = qa.answer(index, "How does dropout prevent overfitting?", offline=True)
    assert ans.mode == "offline"
    assert "dropout" in ans.cited_ids
    assert set(ans.cited_ids) <= {p.id for p in ans.sources}


def test_claude_path_is_used_when_available(index, monkeypatch):
    seen = {}

    def fake(system, user):
        seen["user"] = user
        return "Dropout randomly drops units [dropout]. Unknown [notapaper]."

    monkeypatch.setattr(qa, "_generate", lambda s, u: (fake(s, u), ""))
    ans = qa.answer(index, "How does dropout prevent overfitting?")
    assert ans.mode == "claude"
    assert ans.cited_ids == ["dropout"]          # 不在检索结果中的引用被过滤
    assert '<paper id="dropout"' in seen["user"] and "Question:" in seen["user"]


def test_cli(capsys):
    assert main(["search", "diffusion image synthesis", "-k", "1"]) == 0
    assert "[ddpm]" in capsys.readouterr().out
    assert main(["show", "nope"]) == 1
    assert main(["review", "attention in machine translation", "--offline"]) == 0
    assert "[bahdanau]" in capsys.readouterr().out


def test_three_languages(capsys, monkeypatch):
    from paperlens import i18n

    for key, values in i18n.MESSAGES.items():
        assert len(values) == 3 and all(values), key
    expected = {"zh": ("参考文献", "未找到论文"), "ja": ("オフライン抽出モード", "論文が見つかりません"),
                "en": ("References", "paper not found")}
    try:
        for lang, (label, error) in expected.items():
            assert main(["ask", "--offline", "--lang", lang, "How does dropout prevent overfitting?"]) == 0
            assert label in capsys.readouterr().out
            assert main(["--lang", lang, "show", "nope"]) == 1
            assert error in capsys.readouterr().err
        # 回答语言跟随所选语言
        prompts = []
        monkeypatch.setattr(qa, "_generate", lambda s, u: (prompts.append(s), ("ok", ""))[1])
        i18n.set_lang("ja")
        qa.answer(Index(load_corpus()), "dropout")
        assert "Reply in Japanese." in prompts[0] and "{language}" not in prompts[0]
    finally:
        i18n.set_lang("zh")
