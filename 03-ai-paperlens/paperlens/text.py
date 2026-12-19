"""文本预处理：分词、停用词、轻量词干化、分句。"""
from __future__ import annotations

import re

STOPWORDS = frozenset("""
a an the and or but if of to in on at by for with from as is are was were be been being this that these
those it its their they them we our you your he she his her not no nor so than then there here which who
whom whose what when where why how can could may might must shall should will would do does did done has
have had having into over under between both each more most other some such only own same too very also
about against during before after above below up down out off again further once all any few s t via per
paper work show shows shown propose proposed present presents using used use based approach method model
models results new
""".split())

_WORD = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_SENT = re.compile(r"(?<=[.!?])\s+(?=[A-Z])")
_SUFFIXES = ("ization", "ations", "ation", "ments", "ment", "ness", "ings", "ing", "ies", "ers", "er", "ed", "es", "s")


def stem(word: str) -> str:
    """去掉常见屈折后缀；只求同一词的不同形态归并，不追求语言学上的精确。"""
    for suf in _SUFFIXES:
        if word.endswith(suf) and len(word) - len(suf) >= 4:
            return word[: -len(suf)] + ("y" if suf == "ies" else "")
    return word


def tokenize(text: str) -> list[str]:
    tokens = []
    for raw in _WORD.findall(text.lower()):
        for part in raw.split("-"):
            if part and part not in STOPWORDS and (len(part) > 1 or part.isdigit()):
                tokens.append(stem(part))
    return tokens


def sentences(text: str) -> list[str]:
    return [s.strip() for s in _SENT.split(text.strip()) if s.strip()]
