"""检索增强问答（RAG）：检索相关论文 → 组装上下文 → 由 Claude 生成带引用的回答。

未安装 anthropic SDK 或没有可用凭据时，自动退回到离线的抽取式回答，保证工具始终可用。
"""
from __future__ import annotations

import re
from dataclasses import dataclass

from .analysis import textrank_summary
from .index import Index, Paper
from .text import sentences, tokenize

MODEL = "claude-opus-5-5"

SYSTEM_PROMPT = """You are a research assistant helping a reader understand a small library of papers.
Answer the question using only the papers provided inside <papers>. They were selected by a retrieval
step, so some may be irrelevant to the question; ignore those.
Support each claim with a citation in the form [paper_id], using the id attribute of the paper it comes
from. If the provided papers do not contain enough information to answer, say so plainly instead of
drawing on outside knowledge, because the reader relies on every statement being traceable to a source.
Reply in the same language the question is written in."""

REVIEW_PROMPT = """Write a short literature review on the topic below, using only the papers provided
inside <papers>. Organize it by theme rather than paper by paper, explain how the works build on each
other (each paper lists the ids it cites), and note open problems the papers themselves point to.
Cite with [paper_id]. Reply in the same language the topic is written in."""


@dataclass
class Answer:
    text: str
    sources: list[Paper]
    mode: str          # "claude" | "offline"
    note: str = ""

    @property
    def cited_ids(self) -> list[str]:
        known = {p.id for p in self.sources}
        return [c for c in dict.fromkeys(re.findall(r"\[([a-z0-9]+)\]", self.text)) if c in known]


def format_context(papers: list[Paper]) -> str:
    blocks = []
    for p in papers:
        blocks.append(
            f'<paper id="{p.id}" year="{p.year}" venue="{p.venue}" cites="{",".join(p.cites)}">\n'
            f"<title>{p.title}</title>\n<authors>{', '.join(p.authors)}</authors>\n"
            f"<abstract>{p.abstract}</abstract>\n</paper>")
    return "<papers>\n" + "\n".join(blocks) + "\n</papers>"


def _ask_claude(system: str, user: str) -> str:
    import anthropic

    client = anthropic.Anthropic()
    # 服务端 fallback：主模型因安全策略拒答时，由 API 在同一次调用内改用备用模型重试。
    response = client.beta.messages.create(
        model=MODEL,
        max_tokens=16000,
        betas=["server-side-fallback-2026-07-01"],
        fallbacks="default",
        system=system,
        messages=[{"role": "user", "content": user}],
    )
    if response.stop_reason == "refusal":
        raise RuntimeError("模型拒绝回答该请求")
    return "".join(block.text for block in response.content if block.type == "text").strip()


def _generate(system: str, user: str) -> tuple[str | None, str]:
    """返回 (回答, 说明)。回答为 None 表示需要走离线路径。"""
    try:
        import anthropic
    except ImportError:
        return None, "未安装 anthropic SDK（pip install anthropic）"
    try:
        return _ask_claude(system, user), ""
    except anthropic.AuthenticationError:
        return None, "Claude API 凭据无效"
    except anthropic.RateLimitError:
        return None, "Claude API 触发限流"
    except anthropic.APIStatusError as err:
        return None, f"Claude API 返回错误 {err.status_code}"
    except anthropic.APIConnectionError:
        return None, "无法连接 Claude API"
    except (anthropic.AnthropicError, RuntimeError) as err:  # 含未配置凭据的情况
        return None, f"Claude 不可用：{err}"


def _offline_answer(question: str, papers: list[Paper]) -> str:
    """抽取式回答：从检索到的论文中挑出与问题词重叠最多的句子，并标注来源。"""
    q = set(tokenize(question))
    scored = []
    for rank, p in enumerate(papers):
        for sent in sentences(p.abstract):
            overlap = len(q & set(tokenize(sent)))
            if overlap:
                scored.append((-overlap, rank, sent, p.id))
    if not scored:
        return "检索到的论文中没有与该问题直接相关的内容。"
    return "\n".join(f"- {sent} [{pid}]" for _, _, sent, pid in sorted(scored)[:4])


def answer(index: Index, question: str, top_k: int = 4, offline: bool = False) -> Answer:
    sources = [p for p, _ in index.search(question, top_k=top_k)]
    if not sources:
        return Answer("语料库中没有检索到相关论文。", [], "offline")
    text, note = (None, "已指定离线模式") if offline else _generate(
        SYSTEM_PROMPT, f"{format_context(sources)}\n\nQuestion: {question}")
    if text is None:
        return Answer(_offline_answer(question, sources), sources, "offline", note)
    return Answer(text, sources, "claude")


def review(index: Index, topic: str, top_k: int = 8, offline: bool = False) -> Answer:
    sources = sorted((p for p, _ in index.search(topic, top_k=top_k)), key=lambda p: p.year)
    if not sources:
        return Answer("语料库中没有检索到相关论文。", [], "offline")
    text, note = (None, "已指定离线模式") if offline else _generate(
        REVIEW_PROMPT, f"{format_context(sources)}\n\nTopic: {topic}")
    if text is None:  # 离线：按时间线列出每篇的 TextRank 要点
        lines = [f"- {p.year} {p.title} [{p.id}]: {' '.join(textrank_summary(p.abstract, 1))}" for p in sources]
        return Answer("\n".join(lines), sources, "offline", note)
    return Answer(text, sources, "claude")
