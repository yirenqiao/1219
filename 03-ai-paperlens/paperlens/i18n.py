"""界面语言：中文 (zh) / 日本語 (ja) / English (en)。"""
from __future__ import annotations

import locale
import os

LANGS = ("zh", "ja", "en")
_current = "zh"

# key -> (zh, ja, en)
MESSAGES: dict[str, tuple[str, str, str]] = {
    "cli.desc": ("论文检索、分析与问答助手", "論文の検索・分析・質問応答アシスタント", "Paper search, analysis and Q&A assistant"),
    "cli.lang": ("界面与回答语言", "表示と回答の言語", "interface and answer language"),
    "cli.corpus": ("论文语料 JSON 路径", "論文コーパス JSON のパス", "path to the paper corpus JSON"),
    "cli.search": ("检索论文", "論文を検索", "search papers"),
    "cli.ask": ("基于论文库回答问题（RAG）", "論文ライブラリに基づいて質問に回答（RAG）", "answer a question from the paper library (RAG)"),
    "cli.review": ("生成某主题的文献综述", "トピックの文献レビューを生成", "write a literature review on a topic"),
    "cli.offline": ("不调用 Claude，使用抽取式回答", "Claude を呼び出さず抽出型で回答", "do not call Claude; give an extractive answer"),
    "cli.list": ("列出全部论文", "全論文を一覧表示", "list all papers"),
    "cli.show": ("查看单篇论文：摘要要点、关键词、相似论文", "論文の詳細：要点・キーワード・類似論文", "show one paper: key points, keywords, similar papers"),
    "cli.rank": ("按引用图 PageRank 排序影响力", "引用グラフの PageRank で影響力を順位付け", "rank influence by citation-graph PageRank"),
    "cli.topics": ("K-Means 主题聚类", "K-Means によるトピッククラスタリング", "K-Means topic clustering"),
    "cli.eval": ("在标注查询集上评测三种检索方式", "ラベル付きクエリで 3 種の検索方式を評価", "evaluate the three retrieval methods on labeled queries"),
    "out.offline": ("离线抽取模式", "オフライン抽出モード", "offline extractive mode"),
    "out.references": ("参考文献", "参考文献", "References"),
    "out.key_points": ("要点 (TextRank)", "要点 (TextRank)", "Key points (TextRank)"),
    "out.keywords": ("关键词", "キーワード", "Keywords"),
    "out.cites": ("引用", "引用", "Cites"),
    "out.cited_by": ("被引", "被引用", "Cited by"),
    "out.similar": ("相似论文", "類似論文", "Similar papers"),
    "out.paper": ("论文", "論文", "Paper"),
    "out.topic": ("主题", "トピック", "Topic"),
    "out.error": ("错误", "エラー", "Error"),
    "err.not_found": ("未找到论文: {id}（可用 id: {ids}）", "論文が見つかりません: {id}（利用可能な id: {ids}）",
                      "paper not found: {id} (available ids: {ids})"),
    "err.duplicate": ("语料中存在重复的论文 id", "コーパスに重複した論文 id があります", "duplicate paper ids in the corpus"),
    "err.method": ("未知检索方式: {method}", "不明な検索方式: {method}", "unknown retrieval method: {method}"),
    "qa.no_sdk": ("未安装 anthropic SDK（pip install anthropic）", "anthropic SDK が未インストールです（pip install anthropic）",
                  "the anthropic SDK is not installed (pip install anthropic)"),
    "qa.auth": ("Claude API 凭据无效", "Claude API の認証情報が無効です", "invalid Claude API credentials"),
    "qa.rate": ("Claude API 触发限流", "Claude API のレート制限に達しました", "Claude API rate limit reached"),
    "qa.status": ("Claude API 返回错误 {code}", "Claude API がエラー {code} を返しました", "Claude API returned error {code}"),
    "qa.conn": ("无法连接 Claude API", "Claude API に接続できません", "cannot connect to the Claude API"),
    "qa.unavailable": ("Claude 不可用：{detail}", "Claude を利用できません：{detail}", "Claude is unavailable: {detail}"),
    "qa.refused": ("模型拒绝回答该请求", "モデルがこのリクエストへの回答を拒否しました", "the model declined to answer this request"),
    "qa.offline_flag": ("已指定离线模式", "オフラインモードが指定されました", "offline mode requested"),
    "qa.no_match": ("检索到的论文中没有与该问题直接相关的内容。", "検索された論文に、この質問に直接関係する内容はありません。",
                    "The retrieved papers contain nothing directly relevant to this question."),
    "qa.no_papers": ("语料库中没有检索到相关论文。", "コーパスから関連する論文が見つかりませんでした。",
                     "No relevant papers were found in the corpus."),
}


def detect(argv: list[str] | None, env_var: str) -> str:
    """语言优先级：--lang 参数 > 环境变量 > 系统区域设置 > 中文。"""
    argv = argv or []
    for i, arg in enumerate(argv):
        if arg == "--lang" and i + 1 < len(argv):
            return _normalize(argv[i + 1]) or "zh"
        if arg.startswith("--lang="):
            return _normalize(arg[7:]) or "zh"
    for candidate in (os.environ.get(env_var), locale.getlocale()[0], os.environ.get("LANG")):
        lang = _normalize(candidate)
        if lang:
            return lang
    return "zh"


def _normalize(value: str | None) -> str | None:
    value = (value or "").lower()
    if value.startswith(("zh", "chinese")):
        return "zh"
    if value.startswith(("ja", "japanese")):
        return "ja"
    if value.startswith(("en", "english")):
        return "en"
    return None


def set_lang(lang: str) -> None:
    global _current
    if lang not in LANGS:
        raise ValueError(f"unsupported language: {lang}")
    _current = lang


def get_lang() -> str:
    return _current


def t(key: str, **kwargs) -> str:
    return MESSAGES[key][LANGS.index(_current)].format(**kwargs)
