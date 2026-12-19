"""基于特征的攻击签名规则。每条规则作用于解码后的请求目标或 User-Agent。"""
from __future__ import annotations

import re
from dataclasses import dataclass

from .parser import LogEntry

SEVERITY_SCORE = {"low": 1, "medium": 4, "high": 8, "critical": 15}


@dataclass(frozen=True)
class Rule:
    id: str
    name: str
    category: str
    severity: str
    pattern: re.Pattern
    field: str = "target"  # target | ua

    def match(self, entry: LogEntry) -> str | None:
        text = entry.decoded if self.field == "target" else entry.user_agent
        m = self.pattern.search(text)
        return m.group(0) if m else None


def _r(id_, name, category, severity, pattern, field="target"):
    return Rule(id_, name, category, severity, re.compile(pattern, re.I), field)


RULES: list[Rule] = [
    _r("SQLI-001", "SQL 注入：UNION 查询", "sqli", "high",
       r"union(\s|/\*.*?\*/)+(all(\s|/\*.*?\*/)+)?select"),
    _r("SQLI-002", "SQL 注入：布尔恒真条件", "sqli", "high",
       r"('|\")\s*(or|and)\s+('|\")?\w+('|\")?\s*=\s*('|\")?\w+"),
    _r("SQLI-003", "SQL 注入：时间盲注/堆叠查询", "sqli", "critical",
       r"(sleep\s*\(\s*\d+\s*\)|benchmark\s*\(|pg_sleep\s*\(|waitfor\s+delay|;\s*(drop|insert|update|delete)\s)"),
    _r("SQLI-004", "SQL 注入：系统表探测", "sqli", "high",
       r"(information_schema|sysobjects|pg_catalog|sqlite_master)"),
    _r("XSS-001", "XSS：脚本标签", "xss", "high", r"<\s*script[^>]*>"),
    _r("XSS-002", "XSS：事件处理器/伪协议", "xss", "medium",
       r"(on(error|load|click|mouseover|focus)\s*=|javascript\s*:|<\s*(img|svg|iframe)[^>]+(src|onload)\s*=)"),
    _r("LFI-001", "路径穿越", "traversal", "high", r"(\.\./|\.\.\\){2,}"),
    _r("LFI-002", "敏感系统文件读取", "traversal", "critical",
       r"(/etc/(passwd|shadow|hosts)|/proc/self/environ|boot\.ini|win\.ini)"),
    _r("RCE-001", "命令注入", "rce", "critical",
       r"([;|`]|\$\(|&&)\s*(cat|ls|id|whoami|uname|wget|curl|nc|bash|sh|python|perl|ping)\b"),
    _r("RCE-002", "Log4Shell (CVE-2021-44228)", "rce", "critical",
       r"\$\{\s*(jndi|\$\{[^}]*\}).{0,40}(ldap|rmi|dns|iiop)s?:"),
    _r("RCE-003", "PHP 代码执行/Webshell 探测", "rce", "critical",
       r"(eval\s*\(|base64_decode\s*\(|system\s*\(|passthru\s*\(|php://(input|filter)|/(shell|c99|r57|wso)\.php)"),
    _r("SSRF-001", "SSRF：云元数据/内网地址", "ssrf", "high",
       r"=(https?|gopher|file|dict)://(169\.254\.169\.254|127\.0\.0\.1|localhost|10\.\d+\.\d+\.\d+|metadata\.google)"),
    _r("PROBE-001", "敏感文件探测", "probe", "medium",
       r"/(\.env|\.git/(config|HEAD)|\.aws/credentials|wp-config\.php|id_rsa|\.htpasswd|backup\.(sql|zip|tar\.gz)|phpinfo\.php)"),
    _r("PROBE-002", "管理后台探测", "probe", "low",
       r"/(phpmyadmin|wp-admin|wp-login\.php|manager/html|actuator/(env|heapdump)|solr/admin|\.well-known/security)"),
    _r("SCAN-001", "已知扫描器 User-Agent", "scanner", "medium",
       r"(sqlmap|nikto|nmap|masscan|acunetix|nessus|dirbuster|gobuster|wpscan|nuclei|zgrab|hydra)", "ua"),
    _r("SCAN-002", "Log4Shell 载荷位于 User-Agent", "rce", "critical",
       r"\$\{\s*jndi\s*:", "ua"),
]


def match_rules(entry: LogEntry) -> list[tuple[Rule, str]]:
    hits = []
    for rule in RULES:
        evidence = rule.match(entry)
        if evidence:
            hits.append((rule, evidence))
    return hits
