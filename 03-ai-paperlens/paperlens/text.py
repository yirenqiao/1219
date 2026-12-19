"""文本预处理：分词、停用词、轻量词干化、分句。

英文按单词切分并做后缀剥离；中文、日文（以及韩文）没有空格分词，采用字符二元组（bigram）：
不需要词典，召回稳定，足以支撑 BM25 / TF-IDF 检索。所有文本先做 NFKC 归一化，
因此全角字母数字、半角片假名与其常规写法等价。
"""
from __future__ import annotations

import re
import unicodedata

STOPWORDS = frozenset("""
a an the and or but if of to in on at by for with from as is are was were be been being this that these
those it its their they them we our you your he she his her not no nor so than then there here which who
whom whose what when where why how can could may might must shall should will would do does did done has
have had having into over under between both each more most other some such only own same too very also
about against during before after above below up down out off again further once all any few s t via per
paper work show shows shown propose proposed present presents using used use based approach method model
models results new
""".split())

# 中日文里几乎不携带主题信息的二元组（相当于英文停用词）
CJK_STOPWORDS = frozenset("""
我们 本文 一种 一个 提出 方法 进行 通过 可以 以及 并且 但是 因此 由于 对于 其中 这种 这些 这个 那些
什么 如何 怎么 怎样 为什么 是否 能够 使用 基于 研究 论文 结果 表明 一些 没有 不是 就是 还是 或者 而且
本稿 本研 提案 手法 我々 結果 示す 用い 行う 行っ 論文 研究 およ ため こと もの
""".split())

_CJK = (r"\u3005\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff"
        r"\uac00-\ud7af\U00020000-\U0002fa1f")
_LATIN = r"a-z0-9\u00df-\u00f6\u00f8-\u024f\u0370-\u03ff\u0400-\u04ff"
_TOKEN = re.compile(rf"[{_CJK}]+|[{_LATIN}]+(?:-[{_LATIN}]+)*")
_KATAKANA_RUN = re.compile(r"[\u30a1-\u30fa\u30fc\u31f0-\u31ff]{3,}")
_ACCENTED = re.compile(r"[\u00c0-\u024f]")
_SENT = re.compile(
    r"(?<=[.!?])\s+(?=[A-Z\u00c0-\u00de" + _CJK + r"])"       # 英文句末 + 空白 + 大写或中日文开头
    r"|(?<=[。！？｡])(?![。！？｡”’」』）)\]】])\s*"                # 中日文句末标点（后面没有收尾引号）
    r"|(?<=[。！？｡][”’」』）】])\s*"                              # 句末标点 + 收尾引号
    r"|\s*\n\s*\n\s*")                                           # 空行分段
_SUFFIXES = ("ization", "ations", "ation", "ments", "ment", "ness", "ings", "ing", "ies", "ers", "er", "ed", "es", "s")
_STEMMABLE = re.compile(r"[a-z]+")


def stem(word: str) -> str:
    """去掉常见屈折后缀；只求同一词的不同形态归并，不追求语言学上的精确。"""
    for suf in _SUFFIXES:
        if word.endswith(suf) and len(word) - len(suf) >= 4:
            return word[: -len(suf)] + ("y" if suf == "ies" else "")
    return word


def normalize(text: str) -> str:
    """NFKC 归一化 + 小写 + 去掉拉丁字母的变音符号（é→e）。假名的浊点不受影响。"""
    text = unicodedata.normalize("NFKC", text).lower()
    if _ACCENTED.search(text):
        text = _ACCENTED.sub(_strip_accent, text)
    return text


def _strip_accent(match: re.Match) -> str:
    ch = match.group()
    base = "".join(c for c in unicodedata.normalize("NFD", ch) if not unicodedata.combining(c))
    return base or ch


def _is_hiragana(ch: str) -> bool:
    return "\u3041" <= ch <= "\u309f"


def _is_han(ch: str) -> bool:
    return not ("\u3040" <= ch <= "\u30ff" or "\u31f0" <= ch <= "\u31ff" or "\uac00" <= ch <= "\ud7af")


_PARTICLES = frozenset("のにをはがでともへやかてっ")


def _cjk_tokens(run: str) -> list[str]:
    """中日文连续串 → 字符二元组。

    纯平假名多为助词、活用词尾，不成词：以平假名开头的二元组一律丢弃，
    「汉字+平假名」（学ぶ、用い）保留。片假名长词额外保留整词，提高外来语的匹配精度。
    """
    if len(run) == 1:
        return [] if _is_hiragana(run) else [run]
    out = []
    for a, b in zip(run, run[1:]):
        if _is_hiragana(a) or (_is_hiragana(b) and (b in _PARTICLES or not _is_han(a))):
            continue
        gram = a + b
        if gram not in CJK_STOPWORDS:
            out.append(gram)
    out.extend(_KATAKANA_RUN.findall(run))
    return out


def tokenize(text: str) -> list[str]:
    tokens: list[str] = []
    for raw in _TOKEN.findall(normalize(text)):
        if raw[0] >= "\u3005":
            tokens.extend(_cjk_tokens(raw))
            continue
        for part in raw.split("-"):
            if part and part not in STOPWORDS and (len(part) > 1 or part.isdigit()):
                tokens.append(stem(part) if _STEMMABLE.fullmatch(part) else part)
    return tokens


def sentences(text: str) -> list[str]:
    """分句：支持英文 . ! ? 以及中日文 。！？（含收尾引号）和空行分段。"""
    return [s.strip() for s in _SENT.split(text.strip()) if s and s.strip()]


def clip(text: str, limit: int = 400) -> str:
    """把过长的文本截断到 limit 个字符并加省略号（用于展示没有句读的超长摘要）。"""
    text = " ".join(text.split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"
