"""界面语言：中文 (zh) / 日本語 (ja) / English (en)。"""
from __future__ import annotations

import locale
import os

LANGS = ("zh", "ja", "en")
_current = "zh"

# key -> (zh, ja, en)
MESSAGES: dict[str, tuple[str, str, str]] = {
    # 特征规则
    "SQLI-001": ("SQL 注入：UNION 查询", "SQLインジェクション：UNION クエリ", "SQL injection: UNION query"),
    "SQLI-002": ("SQL 注入：布尔恒真条件", "SQLインジェクション：常に真となる条件", "SQL injection: boolean tautology"),
    "SQLI-003": ("SQL 注入：时间盲注/堆叠查询", "SQLインジェクション：時間ベース/複文クエリ", "SQL injection: time-based blind / stacked queries"),
    "SQLI-004": ("SQL 注入：系统表探测", "SQLインジェクション：システムテーブルの探索", "SQL injection: system table probing"),
    "XSS-001": ("XSS：脚本标签", "XSS：script タグ", "XSS: script tag"),
    "XSS-002": ("XSS：事件处理器/伪协议", "XSS：イベントハンドラ/疑似プロトコル", "XSS: event handler / pseudo-protocol"),
    "LFI-001": ("路径穿越", "パストラバーサル", "Path traversal"),
    "LFI-002": ("敏感系统文件读取", "機密システムファイルの読み取り", "Sensitive system file read"),
    "RCE-001": ("命令注入", "コマンドインジェクション", "Command injection"),
    "RCE-002": ("Log4Shell (CVE-2021-44228)", "Log4Shell (CVE-2021-44228)", "Log4Shell (CVE-2021-44228)"),
    "RCE-003": ("PHP 代码执行/Webshell 探测", "PHP コード実行/Webshell の探索", "PHP code execution / webshell probing"),
    "SSRF-001": ("SSRF：云元数据/内网地址", "SSRF：クラウドメタデータ/内部アドレス", "SSRF: cloud metadata / internal address"),
    "PROBE-001": ("敏感文件探测", "機密ファイルの探索", "Sensitive file probing"),
    "PROBE-002": ("管理后台探测", "管理画面の探索", "Admin panel probing"),
    "SCAN-001": ("已知扫描器 User-Agent", "既知スキャナーの User-Agent", "Known scanner User-Agent"),
    "SCAN-002": ("Log4Shell 载荷位于请求头（User-Agent / Referer）", "リクエストヘッダー（User-Agent / Referer）内の Log4Shell ペイロード",
                 "Log4Shell payload in request headers (User-Agent / Referer)"),
    "SCAN-003": ("Shellshock 载荷位于请求头", "リクエストヘッダー内の Shellshock ペイロード", "Shellshock payload in request headers"),
    "SQLI-005": ("SQL 注入：子查询 / SELECT 语句", "SQLインジェクション：サブクエリ / SELECT 文", "SQL injection: subquery / SELECT statement"),
    "SQLI-006": ("SQL 注入：危险函数 / 报错注入", "SQLインジェクション：危険な関数 / エラーベース", "SQL injection: dangerous functions / error-based"),
    "LFI-003": ("路径穿越：超长 UTF-8 编码绕过", "パストラバーサル：冗長な UTF-8 エンコードによる回避", "Path traversal: overlong UTF-8 encoding evasion"),
    "RCE-004": ("模板注入探测（SSTI）", "テンプレートインジェクションの探索（SSTI）", "Template injection probing (SSTI)"),
    # 行为检测
    "BRUTE-001": ("登录暴力破解", "ログイン総当たり攻撃", "Login brute force"),
    "BRUTE-001.ev": ("{window}内登录失败 {n} 次", "{window}間にログイン失敗 {n} 回", "{n} failed logins within {window}"),
    "BRUTE-002": ("爆破后登录成功（疑似账号被攻陷）", "総当たり後にログイン成功（アカウント侵害の疑い）",
                  "Successful login after brute force (possible account compromise)"),
    "BRUTE-002.ev": ("此前 {n} 次失败后成功: {path}", "{n} 回の失敗後に成功: {path}", "success after {n} failures: {path}"),
    "ENUM-001": ("目录/文件枚举扫描", "ディレクトリ/ファイル列挙スキャン", "Directory / file enumeration"),
    "ENUM-001.ev": ("{window}内访问 {n} 个不同的 404 路径", "{window}間に異なる 404 パス {n} 件", "{n} distinct 404 paths within {window}"),
    "FLOOD-001": ("请求洪泛（疑似 DoS/爬取）", "リクエストフラッド（DoS/スクレイピングの疑い）", "Request flood (possible DoS / scraping)"),
    "FLOOD-001.ev": ("{window}内 {n} 次请求", "{window}間にリクエスト {n} 件", "{n} requests within {window}"),
    "LONG-001": ("超长请求目标", "異常に長いリクエストターゲット", "Oversized request target"),
    "LONG-001.ev": ("请求目标长 {length} 字符", "リクエストターゲットの長さ {length} 文字", "request target is {length} characters long"),
    "ENTROPY-001": ("高熵超长查询参数", "高エントロピーの長大なクエリ文字列", "Long high-entropy query string"),
    "ENTROPY-001.ev": ("长度 {length}, 熵 {entropy}", "長さ {length}、エントロピー {entropy}", "length {length}, entropy {entropy}"),
    "ANOM-001": ("请求量统计离群", "リクエスト数の統計的外れ値", "Request volume outlier"),
    "ANOM-001.ev": ("{n} 次请求, 稳健 z={z} (中位数 {median})", "リクエスト {n} 件、ロバスト z={z}（中央値 {median}）",
                    "{n} requests, robust z={z} (median {median})"),
    # 单位、级别、类别
    "unit.seconds": ("{n} 秒", "{n} 秒", "{n} s"),
    "unit.minutes": ("{n} 分钟", "{n} 分", "{n} min"),
    "unit.hours": ("{n} 小时", "{n} 時間", "{n} h"),
    "unit.days": ("{n} 天", "{n} 日", "{n} d"),
    "sev.critical": ("严重", "緊急", "critical"),
    "sev.high": ("高危", "高", "high"),
    "sev.medium": ("中危", "中", "medium"),
    "sev.low": ("低危", "低", "low"),
    "sev.none": ("无", "なし", "none"),
    "cat.sqli": ("SQL 注入", "SQLインジェクション", "SQL injection"),
    "cat.xss": ("XSS", "XSS", "XSS"),
    "cat.traversal": ("路径穿越", "パストラバーサル", "path traversal"),
    "cat.rce": ("远程代码执行", "リモートコード実行", "remote code execution"),
    "cat.ssrf": ("SSRF", "SSRF", "SSRF"),
    "cat.probe": ("敏感资源探测", "機密リソースの探索", "probing"),
    "cat.scanner": ("扫描器", "スキャナー", "scanner"),
    "cat.bruteforce": ("暴力破解", "総当たり攻撃", "brute force"),
    "cat.flood": ("请求洪泛", "リクエストフラッド", "flood"),
    "cat.anomaly": ("异常行为", "異常な挙動", "anomaly"),
    "cat.custom": ("自定义", "カスタム", "custom"),
    "kind.signature": ("特征", "シグネチャ", "signature"),
    "kind.behavior": ("行为", "ふるまい", "behavior"),
    # 报告
    "report.title": ("LogSentinel 威胁分析报告", "LogSentinel 脅威分析レポート", "LogSentinel Threat Analysis Report"),
    "report.range": ("时间范围", "対象期間", "Time range"),
    "report.requests": ("请求总数", "総リクエスト数", "Total requests"),
    "report.ips": ("独立 IP", "ユニーク IP", "Unique IPs"),
    "report.alerts": ("告警总数", "総アラート数", "Total alerts"),
    "report.high_ips": ("高危 IP", "高リスク IP", "High-risk IPs"),
    "report.timeline": ("流量时间线（每格 {step}；红色为告警占比）", "トラフィック推移（1 本あたり {step}、赤はアラートの割合）",
                        "Traffic timeline ({step} per bar; red = share of alerts)"),
    "report.timeline_tip": ("{requests} 请求, {alerts} 告警", "リクエスト {requests} 件、アラート {alerts} 件",
                            "{requests} requests, {alerts} alerts"),
    "report.offenders": ("高风险来源", "高リスクの送信元", "Top offenders"),
    "report.categories": ("告警类别分布", "アラートのカテゴリ分布", "Alerts by category"),
    "report.severities": ("告警级别分布", "アラートの重大度分布", "Alerts by severity"),
    "report.statuses": ("HTTP 状态码分布", "HTTP ステータスコードの分布", "HTTP status codes"),
    "report.details": ("告警明细", "アラート詳細", "Alert details"),
    "report.details_cut": ("这里只显示前 {shown} 条（共 {total} 条）；完整明细请用 --json 或 --csv 导出。",
                           "ここには先頭 {shown} 件のみ表示しています（全 {total} 件）。すべての明細は --json または --csv で出力してください。",
                           "Showing the first {shown} of {total} alerts; export with --json or --csv for the full list."),
    "report.min_severity": ("明细已按 --min-severity 过滤，只包含“{level}”及以上级别。",
                            "明細は --min-severity により「{level}」以上のものに絞り込まれています。",
                            "Details are filtered by --min-severity: only \"{level}\" and above are listed."),
    "report.alerts_capped": ("告警共 {total} 条，明细只保留了前 {stored} 条（统计与评分仍包含全部告警）。",
                             "アラートは全 {total} 件ですが、明細として保持しているのは先頭 {stored} 件のみです（集計とスコアには全件を含みます）。",
                             "{total} alerts in total; only the first {stored} are kept in detail (counts and scores cover all of them)."),
    "report.none": ("无", "なし", "none"),
    "report.input": ("读取 {lines} 行：无法解析 {unparsed} 行，超长跳过 {oversized} 行，白名单跳过 {allow} 条，时间范围外 {range} 条",
                     "読み込み {lines} 行：解析不能 {unparsed} 行、長すぎるためスキップ {oversized} 行、許可リストによる除外 {allow} 件、期間外 {range} 件",
                     "Read {lines} lines: {unparsed} unparsable, {oversized} oversized and skipped, {allow} allow-listed, {range} outside the time range"),
    "report.generated": ("生成时间 {time} · LogSentinel {version}", "作成日時 {time} · LogSentinel {version}",
                         "Generated {time} · LogSentinel {version}"),
    "col.ip": ("IP", "IP", "IP"),
    "col.level": ("等级", "レベル", "Level"),
    "col.risk": ("风险分", "リスク値", "Risk"),
    "col.requests": ("请求", "リクエスト", "Requests"),
    "col.alerts": ("告警", "アラート", "Alerts"),
    "col.categories": ("攻击类别", "攻撃カテゴリ", "Attack categories"),
    "col.category": ("类别", "カテゴリ", "Category"),
    "col.count": ("数量", "件数", "Count"),
    "col.time": ("时间", "時刻", "Time"),
    "col.severity": ("级别", "重大度", "Severity"),
    "col.rule": ("规则", "ルール", "Rule"),
    "col.name": ("名称", "名称", "Name"),
    "col.source": ("来源", "送信元", "Source"),
    "col.evidence": ("证据", "証拠", "Evidence"),
    "col.status": ("状态码", "ステータス", "Status"),
    "col.line": ("日志位置", "ログ上の位置", "Log location"),
    "col.kind": ("类型", "種別", "Type"),
    "col.field": ("匹配字段", "対象フィールド", "Field"),
    # 命令行
    "cli.summary": ("请求 {requests} 条 | 独立 IP {ips} | 告警 {alerts} 条", "リクエスト {requests} 件 | ユニーク IP {ips} | アラート {alerts} 件",
                    "{requests} requests | {ips} unique IPs | {alerts} alerts"),
    "cli.categories": ("告警类别", "アラートカテゴリ", "Alert categories"),
    "cli.severities": ("告警级别", "アラートの重大度", "Alert severities"),
    "cli.none": ("无", "なし", "none"),
    "cli.unparsed_examples": ("无法解析的行示例：{where}", "解析できなかった行の例：{where}", "Examples of unparsable lines: {where}"),
    "cli.hidden": ("另有 {n} 条低于“{level}”的告警未列入导出明细（--min-severity）",
                   "「{level}」未満のアラート {n} 件は出力される明細から除外されています（--min-severity）",
                   "{n} alerts below \"{level}\" are left out of the exported details (--min-severity)"),
    "cli.high_risk": ("高危来源 {n} 个（高危或严重；存在时退出码为 2）", "高リスクの送信元：{n} 件（「高」または「緊急」。存在する場合の終了コードは 2）",
                      "{n} high-risk sources (high or critical; exit code is 2 when any exist)"),
    "cli.interrupted": ("已中断。", "中断しました。", "Interrupted."),
    "cli.error": ("{prog}: 错误：{message}", "{prog}: エラー：{message}", "{prog}: error: {message}"),
    "cli.desc": ("Web 访问日志入侵检测", "Web アクセスログ侵入検知", "Web access log intrusion detection"),
    "cli.epilog": ("退出码：0 未发现高危来源；2 存在高危来源；3 输入/输出错误；4 规则文件错误；64 命令行用法错误。",
                   "終了コード：0 高リスクの送信元なし、2 高リスクの送信元あり、3 入出力エラー、4 ルールファイルのエラー、64 コマンドラインの誤り。",
                   "Exit codes: 0 no high-risk source; 2 high-risk sources found; 3 input/output error; 4 rules file error; 64 usage error."),
    "cli.commands": ("子命令", "サブコマンド", "subcommands"),
    "cli.version": ("显示版本号并退出", "バージョンを表示して終了", "show the version and exit"),
    "cli.lang": ("界面语言", "表示言語", "interface language"),
    "cli.analyze": ("分析访问日志（combined / common / JSON Lines，自动识别；支持 .gz/.bz2/.xz）",
                    "アクセスログを分析（combined / common / JSON Lines を自動判別、.gz/.bz2/.xz に対応）",
                    "analyze access logs (combined / common / JSON Lines, auto-detected; .gz/.bz2/.xz supported)"),
    "cli.logfiles": ("一个或多个日志文件；- 表示标准输入", "1 つ以上のログファイル（- は標準入力）", "one or more log files; - reads standard input"),
    "cli.demo": ("生成模拟攻击日志并分析", "模擬攻撃ログを生成して分析", "generate a simulated attack log and analyze it"),
    "cli.watch": ("持续跟随日志文件并实时输出新告警（Ctrl-C 结束）", "ログファイルを追跡し、新しいアラートをリアルタイムに表示（Ctrl-C で終了）",
                  "follow a growing log file and print new alerts as they happen (Ctrl-C to stop)"),
    "cli.watch_file": ("要跟随的日志文件；- 表示标准输入", "追跡するログファイル（- は標準入力）", "log file to follow; - reads standard input"),
    "cli.interval": ("没有新内容时的轮询间隔，单位秒（默认 1）", "新しい行がないときのポーリング間隔（秒、既定値 1）",
                     "polling interval in seconds when idle (default 1)"),
    "cli.from_start": ("从文件开头读起，而不是只看新增内容", "新しい行だけでなく、ファイルの先頭から読み込む",
                       "start from the beginning of the file instead of only new lines"),
    "cli.output_format": ("告警输出格式：text 便于阅读，json 为每行一个 JSON 对象", "アラートの出力形式：text は読みやすい形式、json は 1 行 1 JSON オブジェクト",
                          "alert output format: text for humans, json for one JSON object per line"),
    "cli.rules": ("列出当前生效的全部检测规则", "現在有効な検知ルールを一覧表示", "list all detection rules currently in effect"),
    "cli.rules_file": ("JSON 规则文件：添加自定义特征规则、禁用内置规则或调整级别", "JSON ルールファイル：カスタムシグネチャの追加、組み込みルールの無効化、重大度の変更",
                       "JSON rules file: add custom signature rules, disable built-in ones or change severities"),
    "cli.min_severity": ("只输出该级别及以上的告警明细（默认 low，即全部）", "この重大度以上のアラート明細のみ出力（既定値 low＝すべて）",
                         "only output alert details at or above this severity (default low = everything)"),
    "cli.allow_ip": ("白名单 IP 或 CIDR 网段（IPv4/IPv6），可重复指定；命中的请求不参与检测",
                     "許可リストに入れる IP または CIDR（IPv4/IPv6）。複数回指定可。該当するリクエストは検知の対象外",
                     "allow-listed IP or CIDR range (IPv4/IPv6), repeatable; matching requests are excluded from detection"),
    "cli.since": ("只分析该时间之后的请求（ISO 8601，如 2026-12-01T09:00:00+08:00；不带时区按 UTC）",
                  "この時刻以降のリクエストのみ分析（ISO 8601、例 2026-12-01T09:00:00+09:00。タイムゾーン省略時は UTC）",
                  "only analyze requests at or after this time (ISO 8601, e.g. 2026-12-01T09:00:00+00:00; UTC if no zone)"),
    "cli.until": ("只分析该时间之前的请求（格式同 --since）", "この時刻以前のリクエストのみ分析（形式は --since と同じ）",
                  "only analyze requests at or before this time (same format as --since)"),
    "cli.quiet": ("不在终端打印摘要（仍会写出指定的文件，退出码不变）", "概要を端末に表示しない（指定したファイルは出力され、終了コードも変わりません）",
                  "do not print the summary (files are still written, exit code unchanged)"),
    "cli.save_log": ("把模拟日志写入该文件", "模擬ログをこのファイルに保存", "write the simulated log to this file"),
    "cli.group_output": ("输出文件", "出力ファイル", "output files"),
    "cli.group_thresholds": ("行为检测阈值", "ふるまい検知のしきい値", "behavior detection thresholds"),
    "cli.html": ("输出 HTML 报告路径", "HTML レポートの出力先", "path for the HTML report"),
    "cli.json": ("输出 JSON 结果路径", "JSON 結果の出力先", "path for the JSON result"),
    "cli.csv": ("输出告警明细 CSV 路径", "アラート明細 CSV の出力先", "path for the CSV export of alerts"),
    "cli.blocklist": ("输出封禁建议列表路径", "ブロックリスト案の出力先", "path for the suggested blocklist"),
    "cli.blocklist_format": ("封禁列表格式：nginx 为 deny 指令，plain 为每行一个 IP（默认 nginx）",
                             "ブロックリストの形式：nginx は deny ディレクティブ、plain は 1 行 1 IP（既定値 nginx）",
                             "blocklist format: nginx deny directives, or plain with one IP per line (default nginx)"),
    "cli.blocklist_level": ("列入封禁列表的最低风险等级（默认 high）", "ブロックリストに含める最低リスクレベル（既定値 high）",
                            "minimum risk level to include in the blocklist (default high)"),
    "cli.brute_threshold": ("登录爆破：窗口内登录失败次数（默认 8）", "ログイン総当たり：ウィンドウ内のログイン失敗回数（既定値 8）",
                            "brute force: failed logins within the window (default 8)"),
    "cli.brute_window": ("登录爆破窗口，秒（默认 300）", "ログイン総当たりのウィンドウ（秒、既定値 300）", "brute force window in seconds (default 300)"),
    "cli.scan_threshold": ("目录枚举：窗口内不同 404 路径数（默认 15）", "ディレクトリ列挙：ウィンドウ内の異なる 404 パス数（既定値 15）",
                           "enumeration: distinct 404 paths within the window (default 15)"),
    "cli.scan_window": ("目录枚举窗口，秒（默认 120）", "ディレクトリ列挙のウィンドウ（秒、既定値 120）", "enumeration window in seconds (default 120)"),
    "cli.flood_threshold": ("请求洪泛：窗口内请求数（默认 100）", "リクエストフラッド：ウィンドウ内のリクエスト数（既定値 100）",
                            "flood: requests within the window (default 100)"),
    "cli.flood_window": ("请求洪泛窗口，秒（默认 10）", "リクエストフラッドのウィンドウ（秒、既定値 10）", "flood window in seconds (default 10)"),
    # 错误与警告
    "input.stdin": ("<标准输入>", "<標準入力>", "<stdin>"),
    "err.not_found": ("找不到文件：{path}", "ファイルが見つかりません：{path}", "file not found: {path}"),
    "err.is_dir": ("{path} 是目录，不是日志文件", "{path} はディレクトリです。ログファイルを指定してください", "{path} is a directory, not a log file"),
    "err.permission": ("没有权限读取：{path}", "読み取り権限がありません：{path}", "permission denied: {path}"),
    "err.corrupt": ("压缩文件已损坏或不完整：{path}", "圧縮ファイルが破損しているか、途中で切れています：{path}",
                    "compressed file is corrupt or truncated: {path}"),
    "err.read": ("读取 {path} 失败：{reason}", "{path} の読み込みに失敗しました：{reason}", "failed to read {path}: {reason}"),
    "err.write": ("写入 {path} 失败：{reason}", "{path} への書き込みに失敗しました：{reason}", "failed to write {path}: {reason}"),
    "reason.no_dir": ("所在目录不存在", "出力先のディレクトリが存在しません", "the directory does not exist"),
    "reason.permission": ("没有写入权限", "書き込み権限がありません", "permission denied"),
    "reason.is_dir": ("该路径是一个目录", "指定されたパスはディレクトリです", "the path is a directory"),
    "err.positive_int": ("需要正整数，收到的是 {value}", "正の整数を指定してください（指定値：{value}）", "expected a positive integer, got {value}"),
    "err.positive_number": ("需要正数，收到的是 {value}", "正の数を指定してください（指定値：{value}）", "expected a positive number, got {value}"),
    "err.timestamp": ("无法识别的时间 {value}，请使用 ISO 8601 格式，例如 2026-12-01T09:00:00+08:00",
                      "時刻 {value} を解釈できません。ISO 8601 形式（例：2026-12-01T09:00:00+09:00）で指定してください",
                      "cannot parse time {value}; use ISO 8601, e.g. 2026-12-01T09:00:00+00:00"),
    "err.network": ("{value} 不是合法的 IP 地址或 CIDR 网段", "{value} は有効な IP アドレスまたは CIDR ではありません",
                    "{value} is not a valid IP address or CIDR range"),
    "err.range": ("--since 不能晚于 --until", "--since には --until より前の時刻を指定してください", "--since must not be later than --until"),
    "err.stdin_twice": ("标准输入（-）只能指定一次", "標準入力（-）は 1 回しか指定できません", "standard input (-) can only be given once"),
    "err.nothing_parsed": ("错误：没有任何一行能被解析，请确认日志是 combined / common / JSON Lines 格式。未做任何检测。",
                           "エラー：解析できた行が 1 行もありません。ログが combined / common / JSON Lines 形式か確認してください。検知は行われていません。",
                           "error: not a single line could be parsed; check that the log is in combined / common / JSON Lines format. Nothing was analyzed."),
    "err.watch_compressed": ("watch 不能跟随压缩文件：{path}", "watch は圧縮ファイルを追跡できません：{path}", "watch cannot follow a compressed file: {path}"),
    "warn.mostly_unparsed": ("警告：{lines} 行中有 {unparsed} 行无法解析，结果可能不完整，请检查日志格式。",
                             "警告：{lines} 行中 {unparsed} 行を解析できませんでした。結果が不完全な可能性があります。ログ形式を確認してください。",
                             "warning: {unparsed} of {lines} lines could not be parsed; results may be incomplete, check the log format."),
    # 规则
    "rules.custom": ("自定义", "カスタム", "custom"),
    "rules.count": ("共 {total} 条规则：特征 {signature} 条（其中自定义 {custom} 条），行为 {behavior} 条",
                    "ルール合計 {total} 件：シグネチャ {signature} 件（うちカスタム {custom} 件）、ふるまい {behavior} 件",
                    "{total} rules: {signature} signature ({custom} custom), {behavior} behavior"),
    "rules.disabled": ("已禁用：{ids}", "無効化されたルール：{ids}", "Disabled: {ids}"),
    "rules.err.read": ("无法读取规则文件 {path}：{reason}", "ルールファイル {path} を読み込めません：{reason}", "cannot read rules file {path}: {reason}"),
    "rules.err.json": ("规则文件 {path} 不是合法的 JSON：{reason}", "ルールファイル {path} は有効な JSON ではありません：{reason}",
                       "rules file {path} is not valid JSON: {reason}"),
    "rules.err.top": ("规则文件的顶层必须是 JSON 对象", "ルールファイルの最上位は JSON オブジェクトでなければなりません",
                      "the top level of a rules file must be a JSON object"),
    "rules.err.unknown_key": ("规则文件中有无法识别的字段 {name}（位置：{where}）", "ルールファイルに不明なキー {name} があります（場所：{where}）",
                              "unknown key {name} in rules file (at {where})"),
    "rules.err.disable_type": ("disable 必须是规则 ID 字符串组成的数组", "disable はルール ID（文字列）の配列で指定してください",
                               "\"disable\" must be an array of rule ID strings"),
    "rules.err.severity_type": ("severity 必须是“规则 ID → 级别”的对象", "severity は「ルール ID → 重大度」のオブジェクトで指定してください",
                                "\"severity\" must be an object mapping rule IDs to severities"),
    "rules.err.rules_type": ("rules 必须是数组", "rules は配列で指定してください", "\"rules\" must be an array"),
    "rules.err.unknown_rule": ("不存在的规则 ID：{id}（可用 rules 子命令查看全部规则）", "存在しないルール ID です：{id}（rules サブコマンドで一覧を確認できます）",
                               "unknown rule ID: {id} (run the rules subcommand to list them)"),
    "rules.err.rule_type": ("rules[{n}] 必须是 JSON 对象", "rules[{n}] は JSON オブジェクトで指定してください", "rules[{n}] must be a JSON object"),
    "rules.err.id": ("rules[{n}] 的 id 无效：需要 1–40 个字母、数字或 _ . -，且以字母或数字开头",
                     "rules[{n}] の id が無効です。英数字と _ . - からなる 1〜40 文字で、先頭は英数字にしてください",
                     "rules[{n}] has an invalid id: use 1-40 letters, digits or _ . -, starting with a letter or digit"),
    "rules.err.duplicate": ("规则 ID 重复或与内置规则冲突：{id}", "ルール ID が重複しているか、組み込みルールと衝突しています：{id}",
                            "duplicate rule ID or clash with a built-in rule: {id}"),
    "rules.err.severity": ("规则 {id} 的级别 {value} 无效，可选值：{choices}", "ルール {id} の重大度 {value} は無効です。指定できる値：{choices}",
                           "rule {id} has an invalid severity {value}; choose from: {choices}"),
    "rules.err.category": ("规则 {id} 的 category 无效：需要 1–24 个小写字母、数字或 _ -", "ルール {id} の category が無効です。英小文字・数字・_ - からなる 1〜24 文字で指定してください",
                           "rule {id} has an invalid category: use 1-24 lowercase letters, digits or _ -"),
    "rules.err.field": ("规则 {id} 的 field {value} 无效，可选值：{choices}", "ルール {id} の field {value} は無効です。指定できる値：{choices}",
                        "rule {id} has an invalid field {value}; choose from: {choices}"),
    "rules.err.pattern": ("规则 {id} 缺少 pattern，或 pattern 不是 1–2000 字符的字符串", "ルール {id} に pattern がないか、1〜2000 文字の文字列ではありません",
                          "rule {id} has no pattern, or it is not a string of 1-2000 characters"),
    "rules.err.case": ("规则 {id} 的 case_sensitive 必须是 true 或 false", "ルール {id} の case_sensitive は true か false で指定してください",
                       "rule {id}: case_sensitive must be true or false"),
    "rules.err.regex": ("规则 {id} 的正则表达式无法编译：{reason}", "ルール {id} の正規表現をコンパイルできません：{reason}",
                        "rule {id} has a regular expression that does not compile: {reason}"),
    "rules.err.empty_match": ("规则 {id} 的正则能匹配空字符串，会命中所有请求", "ルール {id} の正規表現は空文字列にマッチするため、すべてのリクエストに一致してしまいます",
                              "rule {id} has a regular expression that matches the empty string and would hit every request"),
    "rules.err.name": ("规则 {id} 的 name 必须是字符串，或只含 zh / ja / en 键的对象", "ルール {id} の name は文字列、または zh / ja / en のみをキーとするオブジェクトで指定してください",
                       "rule {id}: name must be a string or an object with only zh / ja / en keys"),
    # watch
    "watch.start": ("正在监视 {path}，按 Ctrl-C 结束…", "{path} を監視しています。Ctrl-C で終了します…", "Watching {path}; press Ctrl-C to stop..."),
    "watch.stopped": ("已停止：处理 {lines} 行（无法解析 {unparsed} 行），输出告警 {alerts} 条。",
                      "停止しました：{lines} 行を処理（解析不能 {unparsed} 行）、アラート {alerts} 件を出力。",
                      "Stopped: {lines} lines processed ({unparsed} unparsable), {alerts} alerts printed."),
    # argparse 自带文案（键为 "argparse." + 英文原文）
    "argparse.usage: ": ("用法：", "使い方: ", "usage: "),
    "argparse.positional arguments": ("位置参数", "位置引数", "positional arguments"),
    "argparse.options": ("选项", "オプション", "options"),
    "argparse.optional arguments": ("选项", "オプション", "optional arguments"),
    "argparse.show this help message and exit": ("显示本帮助并退出", "このヘルプを表示して終了", "show this help message and exit"),
    "argparse.the following arguments are required: %s": ("缺少必需的参数：%s", "次の引数は必須です: %s", "the following arguments are required: %s"),
    "argparse.unrecognized arguments: %s": ("无法识别的参数：%s", "認識できない引数です: %s", "unrecognized arguments: %s"),
    "argparse.argument %(argument_name)s: %(message)s": ("参数 %(argument_name)s：%(message)s", "引数 %(argument_name)s: %(message)s",
                                                         "argument %(argument_name)s: %(message)s"),
    "argparse.invalid choice: %(value)r (choose from %(choices)s)": ("无效的取值 %(value)r（可选：%(choices)s）", "無効な値 %(value)r です（選択肢: %(choices)s）",
                                                                    "invalid choice: %(value)r (choose from %(choices)s)"),
    "argparse.expected one argument": ("需要一个值", "値を 1 つ指定してください", "expected one argument"),
    "argparse.expected at least one argument": ("至少需要一个值", "値を 1 つ以上指定してください", "expected at least one argument"),
    "argparse.expected at most one argument": ("最多只能有一个值", "値は 1 つまでです", "expected at most one argument"),
    "argparse.invalid %(type)s value: %(value)r": ("无效的值：%(value)r", "無効な値です: %(value)r", "invalid %(type)s value: %(value)r"),
    "argparse.ambiguous option: %(option)s could match %(matches)s": ("选项 %(option)s 有歧义，可能是：%(matches)s", "オプション %(option)s は曖昧です（候補: %(matches)s）",
                                                                      "ambiguous option: %(option)s could match %(matches)s"),
    "argparse.ignored explicit argument %r": ("该选项不接受取值 %r", "このオプションに値 %r は指定できません", "ignored explicit argument %r"),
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


def label(prefix: str, value: str) -> str:
    """级别/类别等枚举值的显示名；没有翻译的（如自定义类别）原样返回。"""
    entry = MESSAGES.get(f"{prefix}.{value}")
    return entry[LANGS.index(_current)] if entry else value


def _argparse_gettext(message):
    if not isinstance(message, str):             # 3.12 及更早的 argparse 会传入 None
        return message
    entry = MESSAGES.get("argparse." + message)
    return entry[LANGS.index(_current)] if entry else message


def install_argparse() -> None:
    """让 argparse 自带的 usage / 错误提示也跟随界面语言（标准库没有附带翻译）。"""
    import argparse
    argparse._ = _argparse_gettext
