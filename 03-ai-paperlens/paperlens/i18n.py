"""界面语言：中文 (zh) / 日本語 (ja) / English (en)。"""
from __future__ import annotations

import contextlib
import locale
import os
import threading

LANGS = ("zh", "ja", "en")
_current = "zh"
_local = threading.local()     # Web 服务按请求切换语言时使用，互不影响

# key -> (zh, ja, en)
MESSAGES: dict[str, tuple[str, str, str]] = {
    # ---- 命令行帮助
    "cli.desc": ("论文检索、分析与问答助手", "論文の検索・分析・質問応答アシスタント", "Paper search, analysis and Q&A assistant"),
    "cli.epilog": ("论文库默认位于 ~/.paperlens/library.json（可用 --corpus 或环境变量 PAPERLENS_LIBRARY 指定）；不存在时使用内置演示语料。",
                   "ライブラリの既定の場所は ~/.paperlens/library.json です（--corpus または環境変数 PAPERLENS_LIBRARY で変更可能）。存在しない場合は内蔵のデモコーパスを使用します。",
                   "The library lives at ~/.paperlens/library.json by default (override with --corpus or PAPERLENS_LIBRARY); the built-in demo corpus is used when it does not exist."),
    "cli.version": ("显示版本号并退出", "バージョンを表示して終了", "show the version number and exit"),
    "cli.commands": ("命令", "コマンド", "commands"),
    "cli.lang": ("界面与回答语言", "表示と回答の言語", "interface and answer language"),
    "cli.corpus": ("论文库 JSON 文件路径", "論文ライブラリ JSON ファイルのパス", "path to the paper library JSON file"),
    "cli.json": ("以 JSON 输出，便于脚本处理", "スクリプト向けに JSON で出力", "print JSON for scripting"),
    "cli.k": ("返回的结果数（默认 5）", "返す結果の件数（既定 5）", "number of results to return (default 5)"),
    "cli.k_sources": ("检索多少篇论文作为依据", "根拠として検索する論文の数", "number of papers to retrieve as evidence"),
    "cli.k_topics": ("主题数（默认 5）", "トピック数（既定 5）", "number of topics (default 5)"),
    "cli.k_eval": ("评测的截断位置 k（默认 3）", "評価のカットオフ k（既定 3）", "evaluation cutoff k (default 3)"),
    "cli.method": ("检索方式（默认 hybrid）", "検索方式（既定 hybrid）", "retrieval method (default hybrid)"),
    "cli.top": ("只显示前 N 篇", "上位 N 件のみ表示", "show only the top N papers"),
    "cli.queries": ("自定义标注查询的 JSON 文件：[{\"query\": ..., \"relevant\": [id, ...]}]",
                    "独自のラベル付きクエリの JSON ファイル：[{\"query\": ..., \"relevant\": [id, ...]}]",
                    "JSON file with your own labeled queries: [{\"query\": ..., \"relevant\": [id, ...]}]"),
    "cli.output": ("写入文件而不是标准输出", "標準出力ではなくファイルに書き出す", "write to a file instead of standard output"),
    "cli.review_output": ("把综述保存为 Markdown 文件", "レビューを Markdown ファイルに保存", "save the review as a Markdown file"),
    "cli.graph_format": ("输出格式：dot（Graphviz）或 html（交互式页面）；默认按输出文件扩展名判断",
                         "出力形式：dot（Graphviz）または html（インタラクティブなページ）。既定では出力ファイルの拡張子から判断",
                         "output format: dot (Graphviz) or html (interactive page); inferred from the output file extension by default"),
    "cli.max_nodes": ("只保留 PageRank 最高的 N 篇（html 默认 300）", "PageRank 上位 N 件のみ残す（html の既定は 300）",
                      "keep only the N papers with the highest PageRank (html default: 300)"),
    "cli.search": ("检索论文", "論文を検索", "search papers"),
    "cli.ask": ("基于论文库回答问题（RAG）", "論文ライブラリに基づいて質問に回答（RAG）", "answer a question from the paper library (RAG)"),
    "cli.review": ("生成某主题的文献综述", "トピックの文献レビューを生成", "write a literature review on a topic"),
    "cli.chat": ("多轮交互式问答", "対話形式で複数ターンの質問応答", "interactive multi-turn Q&A"),
    "cli.offline": ("不调用 Claude，使用抽取式回答", "Claude を呼び出さず抽出型で回答", "do not call Claude; give an extractive answer"),
    "cli.list": ("列出全部论文", "全論文を一覧表示", "list all papers"),
    "cli.show": ("查看单篇论文：摘要要点、关键词、相似论文", "論文の詳細：要点・キーワード・類似論文", "show one paper: key points, keywords, similar papers"),
    "cli.rank": ("按引用图 PageRank 排序影响力", "引用グラフの PageRank で影響力を順位付け", "rank influence by citation-graph PageRank"),
    "cli.topics": ("K-Means 主题聚类", "K-Means によるトピッククラスタリング", "K-Means topic clustering"),
    "cli.eval": ("在标注查询集上评测三种检索方式", "ラベル付きクエリで 3 種の検索方式を評価", "evaluate the three retrieval methods on labeled queries"),
    "cli.graph": ("导出引用图（DOT 或交互式 HTML）", "引用グラフを書き出す（DOT またはインタラクティブ HTML）", "export the citation graph (DOT or interactive HTML)"),
    "cli.info": ("显示当前论文库的位置与统计", "現在のライブラリの場所と統計を表示", "show where the current library is and its statistics"),
    "cli.init": ("创建自己的论文库", "自分の論文ライブラリを作成", "create your own paper library"),
    "cli.add": ("向论文库添加一篇论文", "ライブラリに論文を 1 件追加", "add a paper to the library"),
    "cli.remove": ("从论文库删除论文", "ライブラリから論文を削除", "remove papers from the library"),
    "cli.import": ("从 BibTeX / JSON / CSV 文件导入论文", "BibTeX / JSON / CSV ファイルから論文をインポート", "import papers from a BibTeX / JSON / CSV file"),
    "cli.export": ("把论文库导出为 BibTeX / JSON / Markdown", "ライブラリを BibTeX / JSON / Markdown にエクスポート", "export the library to BibTeX / JSON / Markdown"),
    "cli.serve": ("启动本地 Web 界面", "ローカル Web UI を起動", "start the local web UI"),
    "cli.init_demo": ("以内置演示语料作为初始内容", "内蔵のデモコーパスを初期内容にする", "start from a copy of the built-in demo corpus"),
    "cli.init_force": ("覆盖已存在的论文库", "既存のライブラリを上書き", "overwrite an existing library"),
    "cli.add_title": ("标题（必填）", "タイトル（必須）", "title (required)"),
    "cli.add_id": ("论文 id；省略时自动生成", "論文 id。省略時は自動生成", "paper id; generated automatically when omitted"),
    "cli.add_authors": ("作者，可给多个", "著者（複数指定可）", "authors (one or more)"),
    "cli.add_year": ("发表年份", "発表年", "publication year"),
    "cli.add_venue": ("期刊或会议", "ジャーナルまたは会議", "journal or conference"),
    "cli.add_abstract": ("摘要", "要旨", "abstract"),
    "cli.add_abstract_file": ("从文件读取摘要（- 表示标准输入）", "要旨をファイルから読み込む（- は標準入力）", "read the abstract from a file (- for standard input)"),
    "cli.add_cites": ("它引用的论文 id，可给多个", "引用している論文の id（複数指定可）", "ids of the papers it cites (one or more)"),
    "cli.import_format": ("文件格式；默认按扩展名判断", "ファイル形式。既定では拡張子から判断", "file format; inferred from the extension by default"),
    "cli.import_update": ("id 已存在时用导入的内容覆盖（默认跳过）", "id が既に存在する場合はインポート内容で上書き（既定はスキップ）",
                          "overwrite papers whose id already exists (skipped by default)"),
    "cli.import_encoding": ("文件编码（默认 UTF-8）", "ファイルの文字コード（既定 UTF-8）", "file encoding (default UTF-8)"),
    "cli.import_dry": ("只报告将导入什么，不写入", "インポート内容を報告するだけで書き込まない", "report what would be imported without writing"),
    "cli.export_format": ("导出格式；默认按输出文件扩展名判断，否则为 json", "出力形式。既定では出力ファイルの拡張子から判断し、なければ json",
                          "export format; inferred from the output file extension, otherwise json"),
    "cli.serve_host": ("监听地址（默认 127.0.0.1）", "待ち受けアドレス（既定 127.0.0.1）", "address to listen on (default 127.0.0.1)"),
    "cli.serve_port": ("端口（默认 8765，0 表示自动选择）", "ポート（既定 8765、0 は自動選択）", "port (default 8765; 0 picks a free one)"),
    "cli.serve_remote": ("允许监听非本机地址（界面没有登录保护）", "ローカル以外のアドレスでの待ち受けを許可（UI に認証はありません）",
                         "allow listening on a non-loopback address (the UI has no authentication)"),
    "cli.serve_open": ("启动后打开浏览器", "起動後にブラウザを開く", "open the browser after starting"),
    "cli.serve_verbose": ("打印访问日志", "アクセスログを表示", "print the access log"),
    # ---- argparse 自身的文案
    "argparse.usage": ("用法: ", "使い方: ", "usage: "),
    "argparse.positional": ("位置参数", "位置引数", "positional arguments"),
    "argparse.options": ("选项", "オプション", "options"),
    "argparse.help": ("显示帮助并退出", "ヘルプを表示して終了", "show this help message and exit"),
    "argparse.required": ("缺少必需的参数: %s", "必須の引数がありません: %s", "the following arguments are required: %s"),
    "argparse.unrecognized": ("无法识别的参数: %s", "認識できない引数: %s", "unrecognized arguments: %s"),
    "argparse.choice": ("无效的取值 %(value)r（可选: %(choices)s）", "無効な値 %(value)r（選択肢: %(choices)s）",
                        "invalid choice: %(value)r (choose from %(choices)s)"),
    "argparse.one_arg": ("需要一个参数值", "引数の値が 1 つ必要です", "expected one argument"),
    "argparse.some_arg": ("至少需要一个参数值", "引数の値が 1 つ以上必要です", "expected at least one argument"),
    "argparse.argument": ("参数 %(argument_name)s: %(message)s", "引数 %(argument_name)s: %(message)s",
                          "argument %(argument_name)s: %(message)s"),
    "argparse.ambiguous": ("选项 %(option)s 有歧义，可能是 %(matches)s", "オプション %(option)s は曖昧です。候補: %(matches)s",
                           "ambiguous option: %(option)s could match %(matches)s"),
    # ---- 输出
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
    "out.anonymous": ("佚名", "著者不明", "Anonymous"),
    "out.no_year": ("年份不详", "年不明", "n.d."),
    "out.no_abstract": ("（无摘要）", "（要旨なし）", "(no abstract)"),
    "out.not_in_library": ("不在库中", "ライブラリ外", "not in library"),
    "out.builtin_notice": ("提示：尚未建立自己的论文库，当前使用内置演示语料。运行 paperlens init 或 paperlens import <文件> 可创建 {path}",
                           "注意：自分のライブラリがまだないため、内蔵のデモコーパスを使用しています。paperlens init または paperlens import <ファイル> で {path} を作成できます",
                           "Note: you have no library yet, so the built-in demo corpus is being used. Run paperlens init or paperlens import <file> to create {path}"),
    "out.empty_library": ("论文库是空的。用 paperlens add 或 paperlens import 添加论文。", "ライブラリは空です。paperlens add または paperlens import で論文を追加してください。",
                          "The library is empty. Add papers with paperlens add or paperlens import."),
    "out.no_results": ("没有检索到匹配的论文。", "一致する論文は見つかりませんでした。", "No matching papers were found."),
    "out.written": ("已写入 {path}", "{path} に書き出しました", "Wrote {path}"),
    "out.created": ("已创建论文库 {path}", "ライブラリ {path} を作成しました", "Created library {path}"),
    # ---- 错误
    "err.not_found": ("未找到论文: {id}", "論文が見つかりません: {id}", "paper not found: {id}"),
    "err.not_found_hint": ("未找到论文: {id}（相近的 id: {ids}）", "論文が見つかりません: {id}（近い id: {ids}）",
                           "paper not found: {id} (similar ids: {ids})"),
    "err.duplicate_id": ("论文 id 重复: {id}", "論文 id が重複しています: {id}", "duplicate paper id: {id}"),
    "err.method": ("未知检索方式: {method}", "不明な検索方式: {method}", "unknown retrieval method: {method}"),
    "err.positive": ("{name} 必须是正整数", "{name} は正の整数でなければなりません", "{name} must be a positive integer"),
    "err.positive_arg": ("必须是正整数: {value}", "正の整数を指定してください: {value}", "must be a positive integer: {value}"),
    "err.port": ("端口必须在 0–65535 之间: {value}", "ポートは 0〜65535 の範囲で指定してください: {value}", "the port must be between 0 and 65535: {value}"),
    "err.where": ("第 {n} 条", "{n} 件目", "entry {n}"),
    "err.not_list": ("论文库应当是论文对象的 JSON 数组", "ライブラリは論文オブジェクトの JSON 配列でなければなりません",
                     "the library must be a JSON array of paper objects"),
    "err.not_object": ("{where}：不是一个对象", "{where}：オブジェクトではありません", "{where}: not an object"),
    "err.no_id": ("{where}：缺少 id", "{where}：id がありません", "{where}: missing id"),
    "err.bad_id": ("{where}：id 不合法: {id}（只能包含字母、数字和 _ . : + -，不能有空白，最长 80 个字符）",
                   "{where}：id が不正です: {id}（英数字と _ . : + - のみ、空白不可、80 文字まで）",
                   "{where}: invalid id: {id} (letters, digits and _ . : + - only, no whitespace, at most 80 characters)"),
    "err.no_title": ("{where}：缺少标题", "{where}：タイトルがありません", "{where}: missing title"),
    "err.year": ("{where}：年份必须是整数，而不是 {value!r}", "{where}：年は整数でなければなりません（{value!r}）",
                 "{where}: the year must be an integer, not {value!r}"),
    "err.year_range": ("{where}：年份超出范围: {value}", "{where}：年が範囲外です: {value}", "{where}: year out of range: {value}"),
    "err.field_type": ("{where}：字段 {field} 的类型不正确", "{where}：フィールド {field} の型が正しくありません",
                       "{where}: field {field} has the wrong type"),
    "err.no_file": ("文件不存在: {path}", "ファイルが存在しません: {path}", "file not found: {path}"),
    "err.is_dir": ("这是一个目录，不是文件: {path}", "ファイルではなくディレクトリです: {path}", "this is a directory, not a file: {path}"),
    "err.permission": ("没有权限访问: {path}", "アクセス権限がありません: {path}", "permission denied: {path}"),
    "err.too_large": ("文件过大: {path}", "ファイルが大きすぎます: {path}", "file too large: {path}"),
    "err.encoding": ("文件不是 UTF-8 编码: {path}", "ファイルが UTF-8 ではありません: {path}", "the file is not UTF-8 encoded: {path}"),
    "err.unknown_encoding": ("未知的编码: {encoding}", "不明な文字コード: {encoding}", "unknown encoding: {encoding}"),
    "err.decode": ("无法按 {encoding} 解码该文件", "{encoding} としてファイルをデコードできません", "the file cannot be decoded as {encoding}"),
    "err.bad_json": ("{path} 不是合法的 JSON: {detail}", "{path} は正しい JSON ではありません: {detail}", "{path} is not valid JSON: {detail}"),
    "err.bad_csv": ("CSV 解析失败: {detail}", "CSV の解析に失敗しました: {detail}", "failed to parse the CSV: {detail}"),
    "err.csv_header": ("CSV 首行必须是列名，且至少包含 title 列", "CSV の 1 行目は列名で、少なくとも title 列が必要です",
                       "the first CSV row must be a header containing at least a title column"),
    "err.bad_queries": ("标注文件格式不正确，应为 [{\"query\": \"...\", \"relevant\": [\"id\", ...]}, ...]",
                        "ラベルファイルの形式が正しくありません。[{\"query\": \"...\", \"relevant\": [\"id\", ...]}, ...] としてください",
                        "malformed labels file; expected [{\"query\": \"...\", \"relevant\": [\"id\", ...]}, ...]"),
    "err.unknown_format": ("无法判断 {path} 的格式，请用 --format 指定（{formats}）", "{path} の形式を判断できません。--format で指定してください（{formats}）",
                           "cannot tell the format of {path}; pass --format ({formats})"),
    "err.no_library": ("论文库不存在: {path}。先运行 paperlens init 创建。", "ライブラリが存在しません: {path}。先に paperlens init で作成してください。",
                       "library not found: {path}. Create it first with paperlens init."),
    "err.builtin_readonly": ("内置演示语料是只读的；请先用 paperlens init 创建自己的论文库", "内蔵のデモコーパスは読み取り専用です。paperlens init で自分のライブラリを作成してください",
                             "the built-in demo corpus is read-only; create your own library with paperlens init"),
    "err.os": ("无法访问文件 {path}: {detail}", "ファイル {path} にアクセスできません: {detail}", "cannot access file {path}: {detail}"),
    "err.unexpected": ("发生意外错误（{kind}: {detail}）。设置 PAPERLENS_DEBUG=1 可查看完整堆栈。",
                       "予期しないエラーが発生しました（{kind}: {detail}）。PAPERLENS_DEBUG=1 を設定するとスタックトレースを表示します。",
                       "an unexpected error occurred ({kind}: {detail}). Set PAPERLENS_DEBUG=1 to see the full traceback."),
    # ---- 论文库管理
    "init.exists": ("论文库已存在: {path}（加 --force 覆盖）", "ライブラリは既に存在します: {path}（--force で上書き）",
                    "the library already exists: {path} (use --force to overwrite)"),
    "init.done": ("已创建论文库 {path}（{n} 篇论文）", "ライブラリ {path} を作成しました（論文 {n} 件）", "Created library {path} ({n} papers)"),
    "add.abstract_both": ("--abstract 与 --abstract-file 只能二选一", "--abstract と --abstract-file は同時に指定できません",
                          "use either --abstract or --abstract-file, not both"),
    "add.done": ("已添加 [{id}] {title}（库中共 {n} 篇）", "[{id}] {title} を追加しました（合計 {n} 件）", "Added [{id}] {title} ({n} papers in the library)"),
    "add.unknown_cites": ("注意：这些被引用的 id 不在库中，引用关系已保留，但在引用图中会被忽略: {ids}",
                          "注意：次の引用先 id はライブラリにありません。引用は保持されますが、引用グラフでは無視されます: {ids}",
                          "Note: these cited ids are not in the library; they are kept but ignored in the citation graph: {ids}"),
    "remove.missing": ("论文库中没有这些 id: {ids}", "ライブラリに次の id はありません: {ids}", "these ids are not in the library: {ids}"),
    "remove.done": ("已删除 {n} 篇（库中剩余 {left} 篇）", "{n} 件を削除しました（残り {left} 件）", "Removed {n} papers ({left} left in the library)"),
    "remove.dangling": ("注意：仍有 {n} 篇论文引用了已删除的论文；这些引用会保留，但在引用图中被忽略",
                        "注意：削除した論文を引用している論文が {n} 件あります。引用は保持されますが、引用グラフでは無視されます",
                        "Note: {n} papers still cite the removed papers; those citations are kept but ignored in the citation graph"),
    "imp.done": ("导入完成：新增 {added} 篇，更新 {updated} 篇，跳过 {skipped} 条（库中共 {total} 篇）",
                 "インポート完了：追加 {added} 件、更新 {updated} 件、スキップ {skipped} 件（合計 {total} 件）",
                 "Import finished: {added} added, {updated} updated, {skipped} skipped ({total} papers in the library)"),
    "imp.dry": ("试运行（未写入）：将新增 {added} 篇，更新 {updated} 篇，跳过 {skipped} 条（之后库中共 {total} 篇）",
                "ドライラン（書き込みなし）：追加 {added} 件、更新 {updated} 件、スキップ {skipped} 件の予定（実行後の合計 {total} 件）",
                "Dry run (nothing written): would add {added}, update {updated}, skip {skipped} ({total} papers afterwards)"),
    "imp.more_skipped": ("  ……另有 {n} 条被跳过", "  ……ほかに {n} 件をスキップ", "  ... and {n} more skipped"),
    "imp.exists": ("{where}：id 已存在，已跳过: {id}（加 --update 可覆盖）", "{where}：id が既に存在するためスキップ: {id}（--update で上書き）",
                   "{where}: id already exists, skipped: {id} (use --update to overwrite)"),
    "imp.dup_in_file": ("{where}：文件内 id 重复: {id}", "{where}：ファイル内で id が重複しています: {id}", "{where}: duplicate id within the file: {id}"),
    "imp.bib_broken": ("第 {line} 行的 BibTeX 条目（{key}）无法解析，可能是花括号或引号不配对", "{line} 行目の BibTeX エントリ（{key}）を解析できません。波括弧または引用符の対応が取れていない可能性があります",
                       "the BibTeX entry at line {line} ({key}) could not be parsed; braces or quotes are probably unbalanced"),
    "imp.where_bib": ("第 {line} 行的条目 {key}", "{line} 行目のエントリ {key}", "entry {key} at line {line}"),
    "imp.where_csv": ("CSV 第 {n} 行", "CSV の {n} 行目", "CSV row {n}"),
    "imp.encoding_guess": ("注意：文件不是 UTF-8，已按 latin-1 读取；如有乱码请用 --encoding 指定编码（如 gb18030、shift_jis）",
                           "注意：ファイルが UTF-8 ではないため latin-1 として読み込みました。文字化けする場合は --encoding で文字コード（shift_jis、gb18030 など）を指定してください",
                           "Note: the file is not UTF-8 and was read as latin-1; if text looks garbled, pass --encoding (e.g. gb18030, shift_jis)"),
    "exp.md_title": ("论文库", "論文ライブラリ", "Paper library"),
    "exp.md_count": ("共 {n} 篇论文。", "論文 {n} 件。", "{n} papers."),
    "info.library": ("论文库: {path}（{source}）", "ライブラリ: {path}（{source}）", "Library: {path} ({source})"),
    "info.source.flag": ("由 --corpus 指定", "--corpus で指定", "set by --corpus"),
    "info.source.env": ("由 PAPERLENS_LIBRARY 指定", "PAPERLENS_LIBRARY で指定", "set by PAPERLENS_LIBRARY"),
    "info.source.user": ("用户论文库", "ユーザーライブラリ", "user library"),
    "info.source.builtin": ("内置演示语料", "内蔵デモコーパス", "built-in demo corpus"),
    "info.counts": ("论文 {papers} 篇，库内引用关系 {citations} 条", "論文 {papers} 件、ライブラリ内の引用 {citations} 件",
                    "{papers} papers, {citations} citations within the library"),
    "info.years": ("年份范围: {lo}–{hi}", "年の範囲: {lo}〜{hi}", "Years: {lo}–{hi}"),
    "eval.no_queries": ("当前论文库不包含任何标注查询（共 {total} 条）对应的论文，无法评测。内置标注只适用于演示语料；可用 --queries 提供自己的标注。",
                        "現在のライブラリには、ラベル付きクエリ（全 {total} 件）に対応する論文が 1 件もないため評価できません。内蔵のラベルはデモコーパス専用です。--queries で独自のラベルを指定できます。",
                        "None of the {total} labeled queries refers to a paper in this library, so nothing can be evaluated. The built-in labels only fit the demo corpus; supply your own with --queries."),
    "eval.partial": ("注意：{total} 条标注查询中只有 {used} 条适用于当前论文库", "注意：ラベル付きクエリ {total} 件のうち、現在のライブラリに該当するのは {used} 件のみです",
                     "Note: only {used} of the {total} labeled queries apply to this library"),
    "review.title": ("文献综述：{topic}", "文献レビュー：{topic}", "Literature review: {topic}"),
    # ---- 多轮问答
    "chat.welcome": ("PaperLens 问答（论文库 {n} 篇）。输入问题后回车；/sources 查看上一轮的来源，/clear 清空对话，/quit 退出。",
                     "PaperLens 質問応答（ライブラリ {n} 件）。質問を入力して Enter。/sources で直前の出典を表示、/clear で会話を消去、/quit で終了。",
                     "PaperLens chat ({n} papers in the library). Type a question and press Enter; /sources shows the last sources, /clear resets the conversation, /quit exits."),
    "chat.prompt": ("问> ", "質問> ", "ask> "),
    "chat.cleared": ("对话已清空。", "会話を消去しました。", "Conversation cleared."),
    "chat.no_sources": ("还没有可显示的来源。", "表示できる出典はまだありません。", "No sources to show yet."),
    "chat.help": ("命令：/sources 查看上一轮的来源  /clear 清空对话  /quit 退出", "コマンド：/sources 直前の出典を表示  /clear 会話を消去  /quit 終了",
                  "Commands: /sources show the last sources  /clear reset the conversation  /quit exit"),
    "chat.unknown": ("未知命令 {cmd}；输入 /help 查看可用命令。", "不明なコマンド {cmd}。/help で利用可能なコマンドを表示します。",
                     "Unknown command {cmd}; type /help to list the commands."),
    "chat.bye": ("再见。", "終了します。", "Goodbye."),
    # ---- 引用图
    "graph.title": ("PaperLens 引用图", "PaperLens 引用グラフ", "PaperLens citation graph"),
    "graph.meta": ("{nodes} 篇论文，{edges} 条引用", "論文 {nodes} 件、引用 {edges} 件", "{nodes} papers, {edges} citations"),
    "graph.truncated": ("仅显示 PageRank 最高的 {shown} 篇（共 {total} 篇）", "PageRank 上位 {shown} 件のみ表示（全 {total} 件）",
                        "showing the top {shown} of {total} papers by PageRank"),
    "graph.filter": ("按 id、作者或标题筛选", "id・著者・タイトルで絞り込み", "Filter by id, author or title"),
    "graph.hint": ("点击节点查看论文；拖动节点或画布，滚轮缩放。箭头从引用方指向被引用方，节点越大 PageRank 越高。",
                   "ノードをクリックすると論文を表示します。ノードや背景はドラッグ、ホイールで拡大縮小。矢印は引用元から引用先へ向かい、ノードが大きいほど PageRank が高くなります。",
                   "Click a node to see the paper; drag nodes or the canvas, scroll to zoom. Arrows point from the citing paper to the cited one; larger nodes have higher PageRank."),
    "graph.empty": ("论文库是空的。", "ライブラリは空です。", "The library is empty."),
    # ---- 问答
    "qa.no_sdk": ("未安装 anthropic SDK（pip install anthropic）", "anthropic SDK が未インストールです（pip install anthropic）",
                  "the anthropic SDK is not installed (pip install anthropic)"),
    "qa.auth": ("Claude API 凭据无效", "Claude API の認証情報が無効です", "invalid Claude API credentials"),
    "qa.rate": ("Claude API 触发限流", "Claude API のレート制限に達しました", "Claude API rate limit reached"),
    "qa.status": ("Claude API 返回错误 {code}", "Claude API がエラー {code} を返しました", "Claude API returned error {code}"),
    "qa.conn": ("无法连接 Claude API", "Claude API に接続できません", "cannot connect to the Claude API"),
    "qa.unavailable": ("Claude 不可用：{detail}", "Claude を利用できません：{detail}", "Claude is unavailable: {detail}"),
    "qa.refused": ("模型拒绝回答该请求", "モデルがこのリクエストへの回答を拒否しました", "the model declined to answer this request"),
    "qa.empty": ("Claude 返回了空回答", "Claude の回答が空でした", "Claude returned an empty answer"),
    "qa.offline_flag": ("已指定离线模式", "オフラインモードが指定されました", "offline mode requested"),
    "qa.no_match": ("检索到的论文中没有与该问题直接相关的内容。", "検索された論文に、この質問に直接関係する内容はありません。",
                    "The retrieved papers contain nothing directly relevant to this question."),
    "qa.no_papers": ("语料库中没有检索到相关论文。", "コーパスから関連する論文が見つかりませんでした。",
                     "No relevant papers were found in the corpus."),
    # ---- Web 服务
    "serve.running": ("PaperLens 已启动：{url}（按 Ctrl-C 停止）", "PaperLens を起動しました：{url}（Ctrl-C で停止）", "PaperLens is running at {url} (press Ctrl-C to stop)"),
    "serve.stopped": ("服务已停止。", "サーバーを停止しました。", "Server stopped."),
    "serve.remote_refused": ("拒绝监听非本机地址 {host}：界面没有登录保护。确实需要时请加 --allow-remote。",
                             "ローカル以外のアドレス {host} での待ち受けを拒否しました。UI に認証がないためです。必要な場合は --allow-remote を付けてください。",
                             "refusing to listen on non-loopback address {host}: the UI has no authentication. Pass --allow-remote if you really need this."),
    "serve.remote_warning": ("警告：服务对网络上的其他机器可见，且没有登录保护。", "警告：サーバーはネットワーク上の他のマシンから見える状態で、認証もありません。",
                             "Warning: the server is reachable from other machines on the network and has no authentication."),
    "serve.bind_failed": ("无法监听 {host}:{port}：{detail}", "{host}:{port} で待ち受けできません：{detail}", "cannot listen on {host}:{port}: {detail}"),
    "web.err.not_found": ("没有这个地址", "このアドレスは存在しません", "Not found"),
    "web.err.method": ("不支持的请求方法", "サポートされていないリクエストメソッドです", "Method not allowed"),
    "web.err.host": ("拒绝该 Host 头的请求", "この Host ヘッダーのリクエストは拒否されました", "Requests with this Host header are refused"),
    "web.err.origin": ("拒绝跨站请求", "クロスサイトリクエストは拒否されました", "Cross-site requests are refused"),
    "web.err.length": ("缺少有效的 Content-Length", "有効な Content-Length がありません", "A valid Content-Length is required"),
    "web.err.too_large": ("请求体过大（上限 {n} KB）", "リクエスト本文が大きすぎます（上限 {n} KB）", "Request body too large (limit {n} KB)"),
    "web.err.ctype": ("请求体必须是 application/json", "リクエスト本文は application/json でなければなりません", "The request body must be application/json"),
    "web.err.bad_json": ("请求体不是合法的 JSON 对象", "リクエスト本文が正しい JSON オブジェクトではありません", "The request body is not a valid JSON object"),
    "web.err.bad_param": ("参数 {name} 不合法", "パラメータ {name} が不正です", "Invalid parameter: {name}"),
    "web.err.too_long": ("输入过长（上限 {n} 个字符）", "入力が長すぎます（上限 {n} 文字）", "Input too long (limit {n} characters)"),
    "web.err.no_question": ("请输入问题", "質問を入力してください", "Please enter a question"),
    "web.err.internal": ("服务器内部错误（{detail}）", "サーバー内部エラー（{detail}）", "Internal server error ({detail})"),
    "web.err.network": ("无法连接到 PaperLens 服务", "PaperLens サーバーに接続できません", "Cannot reach the PaperLens server"),
    # ---- Web 界面
    "web.app.subtitle": ("论文检索、分析与问答", "論文の検索・分析・質問応答", "Paper search, analysis and Q&A"),
    "web.lang.label": ("语言", "言語", "Language"),
    "web.tab.search": ("检索", "検索", "Search"),
    "web.tab.rank": ("影响力", "影響力", "Influence"),
    "web.tab.topics": ("主题", "トピック", "Topics"),
    "web.tab.ask": ("问答", "質問応答", "Ask"),
    "web.loading": ("加载中…", "読み込み中…", "Loading…"),
    "web.none": ("无", "なし", "None"),
    "web.no_year": ("年份不详", "年不明", "n.d."),
    "web.no_abstract": ("（无摘要）", "（要旨なし）", "(no abstract)"),
    "web.paper": ("论文", "論文", "Paper"),
    "web.topic": ("主题", "トピック", "Topic"),
    "web.abstract": ("摘要", "要旨", "Abstract"),
    "web.key_points": ("要点 (TextRank)", "要点 (TextRank)", "Key points (TextRank)"),
    "web.keywords": ("关键词", "キーワード", "Keywords"),
    "web.cites": ("引用", "引用", "Cites"),
    "web.cited_by": ("被引", "被引用", "Cited by"),
    "web.similar": ("相似论文", "類似論文", "Similar papers"),
    "web.info.papers": ("{n} 篇论文", "論文 {n} 件", "{n} papers"),
    "web.info.builtin": ("内置演示语料", "内蔵デモコーパス", "built-in demo corpus"),
    "web.info.builtin_tip": ("尚未建立自己的论文库；用 paperlens init 或 paperlens import 创建", "自分のライブラリがまだありません。paperlens init または paperlens import で作成できます",
                             "You have no library yet; create one with paperlens init or paperlens import"),
    "web.empty.library": ("论文库是空的。用 paperlens add 或 paperlens import 添加论文。", "ライブラリは空です。paperlens add または paperlens import で論文を追加してください。",
                          "The library is empty. Add papers with paperlens add or paperlens import."),
    "web.search.placeholder": ("输入关键词或一句话描述；留空则浏览全部论文", "キーワードまたは文章を入力。空欄なら全論文を表示", "Keywords or a sentence; leave empty to browse all papers"),
    "web.search.method": ("检索方式", "検索方式", "Retrieval method"),
    "web.search.button": ("检索", "検索", "Search"),
    "web.search.more": ("加载更多", "さらに読み込む", "Load more"),
    "web.search.score": ("得分", "スコア", "score"),
    "web.search.count": ("{n} 条结果", "{n} 件の結果", "{n} results"),
    "web.search.browse": ("全部 {n} 篇论文（按年份从新到旧）", "全 {n} 件の論文（新しい順）", "All {n} papers (newest first)"),
    "web.search.none": ("没有检索到匹配的论文。换个说法或换一种检索方式试试。", "一致する論文は見つかりませんでした。言い換えるか、検索方式を変えてみてください。",
                        "No matching papers. Try different wording or another retrieval method."),
    "web.method.hybrid": ("混合 (RRF)", "ハイブリッド (RRF)", "Hybrid (RRF)"),
    "web.method.bm25": ("BM25", "BM25", "BM25"),
    "web.method.tfidf": ("TF-IDF 余弦", "TF-IDF コサイン", "TF-IDF cosine"),
    "web.rank.intro": ("按引用图上的 PageRank 排序；只统计论文库内部的引用。", "引用グラフ上の PageRank 順。ライブラリ内の引用のみを集計します。",
                       "Ordered by PageRank on the citation graph; only citations within the library count."),
    "web.rank.truncated": ("仅显示前 {n} 篇（共 {total} 篇）", "上位 {n} 件のみ表示（全 {total} 件）", "Showing the top {n} of {total} papers"),
    "web.topics.k": ("主题数", "トピック数", "Number of topics"),
    "web.topics.button": ("重新聚类", "再クラスタリング", "Recluster"),
    "web.topics.size": ("{n} 篇", "{n} 件", "{n} papers"),
    "web.ask.placeholder": ("就论文库提一个问题，例如：注意力机制是怎样从机器翻译发展到视觉模型的？", "ライブラリについて質問してください。例：注意機構は機械翻訳から視覚モデルへどのように発展しましたか？",
                            "Ask a question about the library, e.g. How did attention move from machine translation to vision models?"),
    "web.ask.offline": ("离线模式（不调用 Claude）", "オフラインモード（Claude を呼び出さない）", "Offline mode (do not call Claude)"),
    "web.ask.k": ("检索篇数", "検索する論文数", "Papers to retrieve"),
    "web.ask.button": ("提问", "質問する", "Ask"),
    "web.ask.hint": ("未勾选离线模式时会把问题和检索到的论文发送给 Claude API；不可用时自动退回离线抽取式回答。Ctrl+Enter 提交。",
                     "オフラインモードを選ばない場合、質問と検索された論文を Claude API に送信します。利用できないときは自動的にオフライン抽出型の回答に切り替わります。Ctrl+Enter で送信。",
                     "Unless offline mode is ticked, the question and the retrieved papers are sent to the Claude API; if it is unavailable, an offline extractive answer is returned instead. Ctrl+Enter submits."),
    "web.ask.empty": ("请先输入问题。", "先に質問を入力してください。", "Please enter a question first."),
    "web.ask.waiting": ("正在检索并生成回答…", "検索して回答を生成しています…", "Retrieving papers and generating an answer…"),
    "web.ask.mode.claude": ("由 Claude 生成", "Claude が生成", "Answered by Claude"),
    "web.ask.mode.offline": ("离线抽取式回答", "オフライン抽出型の回答", "Offline extractive answer"),
    "web.ask.sources": ("检索到的来源", "検索された出典", "Retrieved sources"),
    "web.ask.cited": ("已引用", "引用済み", "cited"),
    "web.detail.hint": ("点击任意论文标题，在这里查看要点、关键词、引用关系和相似论文。", "論文タイトルをクリックすると、要点・キーワード・引用関係・類似論文をここに表示します。",
                        "Click any paper title to see its key points, keywords, citations and similar papers here."),
    "web.detail.not_in_library": ("（不在库中）", "（ライブラリ外）", "(not in library)"),
}

_ARGPARSE = {values[2]: key for key, values in MESSAGES.items() if key.startswith("argparse.")}


def localize_argparse() -> None:
    """让 argparse 自带的提示（用法、缺少参数、无效取值……）也跟随界面语言。
    没有收录的提示保持英文原样。"""
    import argparse

    def translate(message: str) -> str:
        key = _ARGPARSE.get(message)
        return MESSAGES[key][LANGS.index(get_lang())] if key else message

    argparse._ = translate  # type: ignore[attr-defined]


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
    return getattr(_local, "lang", None) or _current


@contextlib.contextmanager
def use(lang: str):
    """仅在当前线程内临时切换语言（Web 服务按请求选择语言）。"""
    previous = getattr(_local, "lang", None)
    _local.lang = lang if lang in LANGS else None
    try:
        yield
    finally:
        _local.lang = previous


def t(key: str, /, **kwargs) -> str:
    text = MESSAGES[key][LANGS.index(get_lang())]
    return text.format(**kwargs) if kwargs else text
