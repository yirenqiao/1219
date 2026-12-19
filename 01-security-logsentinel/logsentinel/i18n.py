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
    "SCAN-002": ("Log4Shell 载荷位于 User-Agent", "User-Agent 内の Log4Shell ペイロード", "Log4Shell payload in User-Agent"),
    # 行为检测
    "BRUTE-001": ("登录暴力破解", "ログイン総当たり攻撃", "Login brute force"),
    "BRUTE-001.ev": ("{n} 次登录失败 / {window}", "ログイン失敗 {n} 回 / {window}", "{n} failed logins / {window}"),
    "BRUTE-002": ("爆破后登录成功（疑似账号被攻陷）", "総当たり後にログイン成功（アカウント侵害の疑い）",
                  "Successful login after brute force (possible account compromise)"),
    "BRUTE-002.ev": ("此前 {n} 次失败后成功: {path}", "{n} 回の失敗後に成功: {path}", "success after {n} failures: {path}"),
    "ENUM-001": ("目录/文件枚举扫描", "ディレクトリ/ファイル列挙スキャン", "Directory / file enumeration"),
    "ENUM-001.ev": ("{n} 个不同 404 路径 / {window}", "異なる 404 パス {n} 件 / {window}", "{n} distinct 404 paths / {window}"),
    "FLOOD-001": ("请求洪泛（疑似 DoS/爬取）", "リクエストフラッド（DoS/スクレイピングの疑い）", "Request flood (possible DoS / scraping)"),
    "FLOOD-001.ev": ("{n} 次请求 / {window}", "リクエスト {n} 件 / {window}", "{n} requests / {window}"),
    "ENTROPY-001": ("高熵超长查询参数", "高エントロピーの長大なクエリ文字列", "Long high-entropy query string"),
    "ENTROPY-001.ev": ("长度 {length}, 熵 {entropy}", "長さ {length}、エントロピー {entropy}", "length {length}, entropy {entropy}"),
    "ANOM-001": ("请求量统计离群", "リクエスト数の統計的外れ値", "Request volume outlier"),
    "ANOM-001.ev": ("{n} 次请求, 稳健 z={z} (中位数 {median})", "リクエスト {n} 件、ロバスト z={z}（中央値 {median}）",
                    "{n} requests, robust z={z} (median {median})"),
    # 报告与命令行
    "report.title": ("LogSentinel 威胁分析报告", "LogSentinel 脅威分析レポート", "LogSentinel Threat Analysis Report"),
    "report.range": ("时间范围", "対象期間", "Time range"),
    "report.requests": ("请求总数", "総リクエスト数", "Total requests"),
    "report.ips": ("独立 IP", "ユニーク IP", "Unique IPs"),
    "report.alerts": ("告警总数", "総アラート数", "Total alerts"),
    "report.high_ips": ("高危 IP", "高リスク IP", "High-risk IPs"),
    "report.timeline": ("流量时间线（每分钟；红色为告警占比）", "トラフィック推移（1 分単位、赤はアラートの割合）",
                        "Traffic timeline (per minute; red = share of alerts)"),
    "report.timeline_tip": ("{requests} 请求, {alerts} 告警", "リクエスト {requests} 件、アラート {alerts} 件",
                            "{requests} requests, {alerts} alerts"),
    "report.offenders": ("高风险来源", "高リスクの送信元", "Top offenders"),
    "report.categories": ("告警类别分布", "アラートのカテゴリ分布", "Alerts by category"),
    "report.details": ("告警明细（前 500 条）", "アラート詳細（先頭 500 件）", "Alert details (first 500)"),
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
    "cli.summary": ("请求 {requests} 条 | 独立 IP {ips} | 告警 {alerts} 条", "リクエスト {requests} 件 | ユニーク IP {ips} | アラート {alerts} 件",
                    "{requests} requests | {ips} unique IPs | {alerts} alerts"),
    "cli.categories": ("告警类别", "アラートカテゴリ", "Alert categories"),
    "cli.none": ("无", "なし", "none"),
    "cli.desc": ("Web 访问日志入侵检测", "Web アクセスログ侵入検知", "Web access log intrusion detection"),
    "cli.lang": ("界面语言", "表示言語", "interface language"),
    "cli.analyze": ("分析 combined 格式访问日志（- 表示标准输入）", "combined 形式のアクセスログを分析（- は標準入力）",
                    "analyze a combined-format access log (- for stdin)"),
    "cli.demo": ("生成模拟攻击日志并分析", "模擬攻撃ログを生成して分析", "generate a simulated attack log and analyze it"),
    "cli.save_log": ("把模拟日志写入该文件", "模擬ログをこのファイルに保存", "write the simulated log to this file"),
    "cli.html": ("输出 HTML 报告路径", "HTML レポートの出力先", "path for the HTML report"),
    "cli.json": ("输出 JSON 结果路径", "JSON 結果の出力先", "path for the JSON result"),
    "cli.blocklist": ("输出 nginx deny 封禁建议路径", "nginx deny リストの出力先", "path for the suggested nginx deny list"),
    "cli.seconds": ("秒", "秒", "seconds"),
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
