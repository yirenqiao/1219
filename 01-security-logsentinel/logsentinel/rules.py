"""基于特征的攻击签名规则。每条规则作用于归一化后的请求目标、原始目标或请求头。"""
from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass

from .i18n import LANGS, get_lang, t
from .parser import LogEntry, deep_decode, unescape_log

SEVERITY_SCORE = {"low": 1, "medium": 4, "high": 8, "critical": 15}
SEVERITIES = ("low", "medium", "high", "critical")
FIELDS = ("target", "raw", "ua", "referer", "headers")

# 参与规则匹配的最大长度。常见服务器的请求行上限是 8K，超出部分不再匹配，
# 但超长请求本身会触发 LONG-001，所以“先填充再放载荷”不会无声无息地溜过去。
MAX_MATCH_LEN = 16384

# 行为检测规则（实现见 detectors.py）：id -> (类别, 默认级别)
BEHAVIOR_RULES: dict[str, tuple[str, str]] = {
    "BRUTE-001": ("bruteforce", "high"),
    "BRUTE-002": ("bruteforce", "critical"),
    "ENUM-001": ("scanner", "medium"),
    "FLOOD-001": ("flood", "medium"),
    "ENTROPY-001": ("anomaly", "low"),
    "LONG-001": ("anomaly", "low"),
    "ANOM-001": ("anomaly", "low"),
}

_WS = re.compile(r"\s+")
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,39}")
_CATEGORY = re.compile(r"[a-z0-9][a-z0-9_-]{0,23}")


class RuleError(ValueError):
    """规则文件有问题；消息已按当前语言本地化。"""


@dataclass(frozen=True)
class Rule:
    id: str
    category: str
    severity: str
    pattern: re.Pattern
    field: str = "target"            # target | raw | ua | referer | headers
    hints: tuple = ()                # 预筛：小写文本里至少出现其中之一才值得跑正则
    names: tuple | None = None       # 自定义规则的名称 (zh, ja, en)；内置规则走 i18n
    custom: bool = False

    @property
    def name(self) -> str:
        """规则名称，随当前界面语言变化。"""
        if self.names:
            return self.names[LANGS.index(get_lang())]
        return t(self.id)

    def match(self, entry: LogEntry) -> str | None:
        for text in _field_texts(self.field, entry):
            m = self.pattern.search(text)
            if m:
                return m.group(0)
        return None


def _field_texts(field: str, entry: LogEntry) -> tuple:
    if field == "target":
        return (normalize(entry.target),)
    if field == "raw":
        return (entry.target[:MAX_MATCH_LEN],)
    if field == "ua":
        return (entry.user_agent[:MAX_MATCH_LEN],)
    if field == "referer":
        return (entry.referer[:MAX_MATCH_LEN],)
    return (entry.user_agent[:MAX_MATCH_LEN], entry.referer[:MAX_MATCH_LEN])


def strip_sql_comments(text: str) -> str:
    """把 /* ... */ 换成空格（MySQL 的 /*!50000 ... */ 保留内容）。线性时间，不用正则。"""
    if "/*" not in text:
        return text
    out, pos = [], 0
    while True:
        start = text.find("/*", pos)
        if start < 0:
            break
        end = text.find("*/", start + 2)
        if end < 0:
            break
        out.append(text[pos:start])
        inner = text[start + 2:end]
        out.append(" " + inner[1:].lstrip("0123456789") + " " if inner.startswith("!") else " ")
        pos = end + 2
    out.append(text[pos:])
    return "".join(out)


def _ws_repl(m: re.Match) -> str:
    return "\n" if "\n" in m.group(0) or "\r" in m.group(0) else " "


def normalize(target: str) -> str:
    """归一化请求目标，抹平常见的绕过手法后再交给规则匹配。

    还原日志转义 → 多轮 URL 解码 → Unicode 兼容归一（全角字符）→ 去掉 NUL →
    SQL 注释换成空格 → 连续空白压成一个（含换行的压成换行，供命令注入规则当分隔符）。
    """
    text = target[:MAX_MATCH_LEN * 4]
    text = deep_decode(unescape_log(text))
    if not text.isascii():
        text = unicodedata.normalize("NFKC", text).replace("\ufffd", " ")
    if "\x00" in text:
        text = text.replace("\x00", "")
    text = strip_sql_comments(text)
    text = _WS.sub(_ws_repl, text)
    return text[:MAX_MATCH_LEN]


def _r(id_, category, severity, pattern, field="target", hints=()):
    return Rule(id_, category, severity, re.compile(pattern, re.I), field, tuple(hints))


_LOG4SHELL = (r"\$\{\s*jndi\s*:"
              r"|\$\{\s*\$\{\s*(?:::-|lower:|upper:|env:|sys:|date:|base64:)"
              r"|\$\{\s*(?:lower|upper)\s*:\s*j\s*\}")

# 说明：归一化后连续空白只剩一个字符，所以下面的 \s* / \s+ 不会回溯爆炸；
# 所有“任意字符”量词都有上界。tests/test_redos.py 对每条规则做了 5 万字符级的计时。
RULES: list[Rule] = [
    _r("SQLI-001", "sqli", "high",
       r"\bunion[\s(]+(?:(?:all|distinct)[\s(]+)?select\b", hints=("union",)),
    _r("SQLI-002", "sqli", "high",
       r"""['"]\s*(?:or|and)(?:\s+|(?=['"(]))['"(]?\s*\w*['")]?\s*(?:=|<>|!=|<|>|\blike\b)\s*['"]?\w*"""
       r"""|\b(?:or|and)\s+(?:\d+\s*=\s*\d+|'[^']{0,40}'\s*=\s*'|"[^"]{0,40}"\s*=\s*")"""
       r"""|['"]\s*(?:--|#)[\s+-]*$""",
       hints=("or", "and", "--", "#")),
    _r("SQLI-003", "sqli", "critical",
       r"(?<![.\w])sleep\s*\(\s*\d+(?:\.\d+)?\s*\)|\bbenchmark\s*\(\s*\d+\s*,|\bpg_sleep\s*\("
       r"|\bwaitfor\s+delay\b"
       r"|;\s*(?:drop\s+(?:table|database)\b|insert\s+into\b|update\s+\w+\s+set\b|delete\s+from\b"
       r"|truncate\s+table\b|exec(?:ute)?\s+(?:xp_|sp_|master\b)|shutdown\b"
       r"|select\s+(?:\*|\d|@@|null\b|\w+\())",
       hints=("sleep", "benchmark", "waitfor", ";")),
    _r("SQLI-004", "sqli", "high",
       r"(?:information_schema|sysobjects|pg_catalog|sqlite_master|mysql\.user\b)",
       hints=("information_schema", "sysobjects", "pg_catalog", "sqlite_master", "mysql.user")),
    _r("SQLI-005", "sqli", "high",
       r"\(\s*select\s+.{1,80}?\s+from\s+\w"
       r"|\bselect\s+(?:\*|count\s*\(\s*\*\s*\)|[\w.`]+(?:\s*,\s*[\w.`]+)+)\s+from\s+[\w.`]+",
       hints=("select",)),
    _r("SQLI-006", "sqli", "high",
       r"\b(?:extractvalue|updatexml|load_file|utl_http\.request|dbms_pipe\.receive_message)\s*\("
       r"|\bxp_cmdshell\b|\binto\s+(?:out|dump)file\b|@@(?:version|datadir|hostname)\b"
       r"|\bconcat\s*\(\s*0x[0-9a-f]",
       hints=("extractvalue", "updatexml", "load_file", "utl_http", "dbms_pipe", "xp_cmdshell",
              "outfile", "dumpfile", "@@", "concat")),
    _r("XSS-001", "xss", "high", r"<\s*/?\s*script\b", hints=("script",)),
    _r("XSS-002", "xss", "medium",
       r"(?<![\w?&])on(?:error|load|click|dblclick|mouse[a-z]{2,6}|focus(?:in)?|blur|toggle|begin|start"
       r"|animation[a-z]{3,9}|pointer[a-z]{2,6}|submit|change|input|key(?:down|up|press)|wheel"
       r"|pageshow|hashchange)\s*="
       r"|(?:java\s?|vb)script\s*:\s*(?:[\w$.]{1,60}\s*[(`\[=]|//)"
       r"|<\s*(?:img|svg|iframe|body|video|audio|object|embed|details|math|input|marquee|link|meta|base|form|a)\b"
       r"[^<>]{0,200}?(?<!\w)(?:src|href|data|action|formaction|srcdoc|style|on[a-z]{3,20})\s*="
       r"|data\s*:\s*text/html",
       hints=("on", "script", "<", "data")),
    _r("LFI-001", "traversal", "high", r"(?:(?<!\.)\.{2,};?[/\\]+){2,}", hints=("..",)),
    _r("LFI-002", "traversal", "critical",
       r"/etc/(?:passwd|shadow|hosts|group)(?![\w-])|/proc/(?:self|\d{1,7})/(?:environ|cmdline|maps)\b"
       r"|(?<![\w-])(?:boot|win)\.ini\b|\bc:[/\\]+windows[/\\]|/windows/system32"
       r"|/\.ssh/(?:id_[rd]sa|authorized_keys)\b|/web-inf/web\.xml",
       hints=("/etc/", "/proc/", ".ini", "windows", "/.ssh/", "web-inf")),
    _r("LFI-003", "traversal", "high",
       r"%(?:25)*c0%(?:25)*(?:a[ef]|2f|5c)|%(?:25)*c1%(?:25)*[19]c|%(?:25)*e0%(?:25)*80%(?:25)*af",
       field="raw", hints=("c0%", "c1%", "e0%")),
    _r("RCE-001", "rce", "critical",
       # 1) 命令替换：$(cmd) 或 `cmd`（前面是空白的反引号多半是 Markdown 行内代码，不算）
       r"(?:\$\(|(?<!\s)`)\s?(?:cat|ls|id|whoami|uname|wget|curl|nc|ncat|bash|sh|zsh|python\d?|perl|php|ruby"
       r"|ping|nslookup|dig|sleep|echo|pwd|hostname|ifconfig|env|powershell|cmd)\b"
       # 2) 分隔符 + 命令 + 像样的参数（路径、选项、IP、URL、变量、域名）
       r"|(?:;|\|\|?|&&|\n)\s?(?:cat|more|less|head|tail|wget|curl|nc|ncat|bash|sh|zsh|python\d?|perl|php|ruby"
       r"|ping|nslookup|dig|rm|chmod|chown|echo|type|powershell(?:\.exe)?|cmd(?:\.exe)?|certutil|tftp|busybox)"
       r"\s+(?:-{1,2}\w|/\w|[\w.~-]{0,64}/|\d{1,3}\.\d{1,3}\.|https?:|\$[\w({]|[\w-]{1,64}\.[a-z]{2,})"
       # 3) 分隔符 + 不带参数的侦察命令
       r"|(?:;|\|\|?|&&|\n)\s?(?:whoami|uname|hostname|ifconfig|ipconfig|printenv)\s?(?:$|[;|&#)'\"`\n]|\s+-\w)"
       r"|(?:(?<![a-z])[;|]|\|\||&&|\n)\s?(?:id|ls|pwd|env)\s?(?:$|[;|&#)'\"`\n]|\s+-\w)",
       hints=(";", "|", "`", "$(", "&&", "\n")),
    _r("RCE-002", "rce", "critical", _LOG4SHELL, hints=("${",)),
    _r("RCE-003", "rce", "critical",
       r"\b(?:eval|assert|system|passthru|shell_exec|exec|popen|proc_open|call_user_func|create_function)"
       r"\s*\(\s*(?:\$_?\w|base64_decode|gzinflate|gzuncompress|str_rot13|chr\s*\(|['\"])"
       r"|\bbase64_decode\s*\(|\$_(?:get|post|request|cookie|server|files)\s*\["
       r"|php://(?:input|filter|stdin)|(?:phar|expect)://"
       r"|/(?:shell|cmd|c99|r57|wso|b374k|alfa|webshell)\d{0,3}\.(?:php\d?|phtml|jspx?|aspx?)\b|<\?(?:php|=)",
       hints=("eval", "assert", "system", "passthru", "exec", "popen", "call_user_func", "create_function",
              "base64_decode", "$_", "://", ".php", ".phtml", ".jsp", ".asp", "<?")),
    _r("RCE-004", "rce", "high",
       r"\{\{\s*\d{1,6}\s*[*+-]\s*['\"]?\d{1,6}['\"]?\s*\}\}|\$\{\s*\d{1,6}\s*[*+]\s*\d{1,6}\s*\}"
       r"|#\{\s*\d{1,6}\s*\*\s*\d{1,6}\s*\}|<%=\s*\d{1,6}\s*\*"
       r"|\{\{[^{}]{0,60}(?:__class__|__globals__|__subclasses__|config\.items)",
       hints=("{{", "${", "#{", "<%=")),
    _r("SSRF-001", "ssrf", "high",
       r"\b(?:https?|gopher|dict|ftp)://(?:169\.254\.169\.254|metadata\.google|100\.100\.100\.200|\[fd00:ec2::254\])"
       # 回调类参数（OAuth 的 redirect_uri 等）指向本机是正常用法，不算 SSRF
       r"|(?:^|[?&;])(?!(?:redirect|callback|return|next|continue|post_logout|origin|referr?er|redir|success"
       r"|cancel|back)\w{0,30}=)[\w.\[\]-]{1,60}=\s*(?:(?:https?|gopher|dict|ftp)://(?:localhost\b|127\.\d"
       r"|10\.\d{1,3}\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[::1?\]|0x[0-9a-f]{2,8}\b"
       r"|\d{8,10}(?:[:/]|$))|file:///)",
       hints=("://",)),
    _r("PROBE-001", "probe", "medium",
       r"/(?:\.env(?:\.[\w-]{1,20})?(?![\w-])|\.git/(?:config|head|index)\b|\.svn/entries\b|\.aws/credentials"
       r"|\.ds_store\b|wp-config\.php|id_rsa\b|\.htpasswd|\.bash_history"
       r"|(?:backup|dump|db|database)\.(?:sql|zip|tar\.gz|tgz|rar|7z|bak)\b|phpinfo\.php)",
       hints=("/.env", "/.git/", "/.svn/", "/.aws/", "/.ds_store", "wp-config", "id_rsa", ".htpasswd",
              ".bash_history", "backup.", "dump.", "db.", "database.", "phpinfo")),
    _r("PROBE-002", "probe", "low",
       r"/(?:phpmyadmin|wp-admin|wp-login\.php|xmlrpc\.php|manager/html|actuator/(?:env|heapdump|gateway|jolokia)"
       r"|solr/admin|_ignition/execute-solution|vendor/phpunit|hnap1|boaform)",
       hints=("phpmyadmin", "wp-admin", "wp-login", "xmlrpc", "manager/html", "actuator/", "solr/admin",
              "_ignition", "phpunit", "hnap1", "boaform")),
    _r("SCAN-001", "scanner", "medium",
       r"\b(?:sqlmap|nikto|nmap|masscan|acunetix|nessus|openvas|dirbuster|gobuster|feroxbuster|ffuf|wfuzz"
       r"|wpscan|nuclei|zgrab|hydra|havij|arachni|w3af|joomscan|whatweb|dirsearch|zmeu|l9explore)\b", "ua"),
    _r("SCAN-002", "rce", "critical", _LOG4SHELL, "headers", hints=("${",)),
    _r("SCAN-003", "rce", "critical", r"\(\)\s+\{\s*[\w:]{0,10}\s*;\s*\}\s*[;>]", "headers", hints=("()",)),
]


class RuleSet:
    """一组生效的规则：内置规则去掉被禁用的，加上自定义规则。"""

    def __init__(self, rules: list[Rule] | None = None, disabled=(), behavior_severity: dict | None = None):
        self.disabled = frozenset(disabled)
        self.rules = [r for r in (RULES if rules is None else rules) if r.id not in self.disabled]
        self.behavior = {rid: (cat, (behavior_severity or {}).get(rid, sev))
                         for rid, (cat, sev) in BEHAVIOR_RULES.items() if rid not in self.disabled}
        self._target = [r for r in self.rules if r.field == "target"]
        self._raw = [r for r in self.rules if r.field == "raw"]
        self._ua = [r for r in self.rules if r.field in ("ua", "headers")]
        self._referer = [r for r in self.rules if r.field in ("referer", "headers")]
        self._ua_cache: dict[str, tuple] = {}
        self._target_cache: dict[str, tuple] = {}
        self.cache_targets = True

    @staticmethod
    def _scan(rules: list[Rule], text: str, hits: list) -> None:
        low = text.lower()
        for rule in rules:
            if rule.hints:
                for hint in rule.hints:
                    if hint in low:
                        break
                else:
                    continue
            m = rule.pattern.search(text)
            if m:
                hits.append((rule, m.group(0)))

    def match(self, entry: LogEntry) -> list[tuple[Rule, str]]:
        target = entry.target
        cached = self._target_cache.get(target) if self.cache_targets else None
        if cached is None:
            found: list = []
            if self._target:
                self._scan(self._target, normalize(target), found)
            if self._raw:
                self._scan(self._raw, target[:MAX_MATCH_LEN], found)
            cached = tuple(found)
            if self.cache_targets and len(target) <= 512:    # 真实流量里 URL 高度重复；只缓存短目标，内存有界
                if len(self._target_cache) >= 50000:
                    self._target_cache.clear()
                self._target_cache[target] = cached
        hits: list[tuple[Rule, str]] = list(cached)
        if self._ua:
            ua = entry.user_agent
            cached = self._ua_cache.get(ua)
            if cached is None:                       # UA 重复度极高，按字符串缓存匹配结果
                found: list = []
                if ua != "-":
                    self._scan(self._ua, ua[:MAX_MATCH_LEN], found)
                if len(self._ua_cache) >= 20000:
                    self._ua_cache.clear()
                cached = self._ua_cache[ua] = tuple(found)
            hits.extend(cached)
        if self._referer and entry.referer != "-":
            seen = {rule.id for rule, _ in hits}
            found = []
            self._scan(self._referer, entry.referer[:MAX_MATCH_LEN], found)
            hits.extend(h for h in found if h[0].id not in seen)
        return hits

    def catalog(self) -> list[dict]:
        """供 `rules` 子命令与文档使用的规则清单。"""
        rows = [{"id": r.id, "kind": "signature", "category": r.category, "severity": r.severity,
                 "field": r.field, "name": r.name, "custom": r.custom} for r in self.rules]
        rows += [{"id": rid, "kind": "behavior", "category": cat, "severity": sev, "field": "-",
                  "name": t(rid), "custom": False} for rid, (cat, sev) in self.behavior.items()]
        return rows


_DEFAULT: RuleSet | None = None


def default_ruleset() -> RuleSet:
    global _DEFAULT
    if _DEFAULT is None:
        _DEFAULT = RuleSet()
    return _DEFAULT


def match_rules(entry: LogEntry, ruleset: RuleSet | None = None) -> list[tuple[Rule, str]]:
    return (ruleset or default_ruleset()).match(entry)


# ---------------------------------------------------------------- 规则文件

def _names(value, rule_id: str) -> tuple:
    if isinstance(value, str) and value.strip():
        return (value.strip(),) * 3
    if isinstance(value, dict) and value:
        unknown = set(value) - set(LANGS)
        if unknown or not all(isinstance(v, str) and v.strip() for v in value.values()):
            raise RuleError(t("rules.err.name", id=rule_id))
        fallback = value.get("en") or next(iter(value.values()))
        return tuple(value.get(lang, fallback).strip() for lang in LANGS)
    if value is None:
        return (rule_id,) * 3
    raise RuleError(t("rules.err.name", id=rule_id))


def _custom_rule(spec, index: int, taken: set) -> Rule:
    if not isinstance(spec, dict):
        raise RuleError(t("rules.err.rule_type", n=index))
    unknown = set(spec) - {"id", "name", "category", "severity", "pattern", "field", "case_sensitive"}
    if unknown:
        raise RuleError(t("rules.err.unknown_key", name=", ".join(sorted(map(str, unknown))), where=f"rules[{index}]"))
    rule_id = spec.get("id")
    if not isinstance(rule_id, str) or not _ID.fullmatch(rule_id):
        raise RuleError(t("rules.err.id", n=index))
    if rule_id in taken:
        raise RuleError(t("rules.err.duplicate", id=rule_id))
    severity = spec.get("severity", "medium")
    if severity not in SEVERITIES:
        raise RuleError(t("rules.err.severity", id=rule_id, value=str(severity), choices=", ".join(SEVERITIES)))
    category = spec.get("category", "custom")
    if not isinstance(category, str) or not _CATEGORY.fullmatch(category):
        raise RuleError(t("rules.err.category", id=rule_id))
    field = spec.get("field", "target")
    if field not in FIELDS:
        raise RuleError(t("rules.err.field", id=rule_id, value=str(field), choices=", ".join(FIELDS)))
    pattern = spec.get("pattern")
    if not isinstance(pattern, str) or not pattern or len(pattern) > 2000:
        raise RuleError(t("rules.err.pattern", id=rule_id))
    case_sensitive = spec.get("case_sensitive", False)
    if not isinstance(case_sensitive, bool):
        raise RuleError(t("rules.err.case", id=rule_id))
    try:
        compiled = re.compile(pattern, 0 if case_sensitive else re.I)
    except (re.error, RecursionError, OverflowError) as exc:
        raise RuleError(t("rules.err.regex", id=rule_id, reason=str(exc))) from None
    if compiled.search(""):
        raise RuleError(t("rules.err.empty_match", id=rule_id))
    return Rule(rule_id, category, severity, compiled, field, (), _names(spec.get("name"), rule_id), True)


def build_ruleset(config) -> RuleSet:
    """由已解析的 JSON 对象构造规则集；任何问题都抛出本地化的 RuleError。"""
    if not isinstance(config, dict):
        raise RuleError(t("rules.err.top"))
    unknown = set(config) - {"disable", "severity", "rules"}
    if unknown:
        raise RuleError(t("rules.err.unknown_key", name=", ".join(sorted(map(str, unknown))), where="/"))
    builtin = {r.id: r for r in RULES}
    known = set(builtin) | set(BEHAVIOR_RULES)

    disable = config.get("disable", [])
    if not isinstance(disable, list) or not all(isinstance(x, str) for x in disable):
        raise RuleError(t("rules.err.disable_type"))
    for rule_id in disable:
        if rule_id not in known:
            raise RuleError(t("rules.err.unknown_rule", id=rule_id))

    overrides = config.get("severity", {})
    if not isinstance(overrides, dict):
        raise RuleError(t("rules.err.severity_type"))
    for rule_id, severity in overrides.items():
        if rule_id not in known:
            raise RuleError(t("rules.err.unknown_rule", id=rule_id))
        if severity not in SEVERITIES:
            raise RuleError(t("rules.err.severity", id=rule_id, value=str(severity), choices=", ".join(SEVERITIES)))

    specs = config.get("rules", [])
    if not isinstance(specs, list):
        raise RuleError(t("rules.err.rules_type"))
    rules = [Rule(r.id, r.category, overrides.get(r.id, r.severity), r.pattern, r.field, r.hints)
             for r in RULES]
    taken = set(known)
    for index, spec in enumerate(specs):
        rule = _custom_rule(spec, index, taken)
        taken.add(rule.id)
        rules.append(rule)
    return RuleSet(rules, disable, {k: v for k, v in overrides.items() if k in BEHAVIOR_RULES})


def load_rules_file(path: str) -> RuleSet:
    try:
        with open(path, encoding="utf-8-sig") as fh:
            config = json.load(fh)
    except OSError as exc:
        raise RuleError(t("rules.err.read", path=path, reason=exc.strerror or str(exc))) from None
    except (ValueError, RecursionError) as exc:
        raise RuleError(t("rules.err.json", path=path, reason=str(exc))) from None
    return build_ruleset(config)
