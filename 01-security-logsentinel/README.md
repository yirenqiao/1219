# LogSentinel — Web 访问日志入侵检测引擎

读取 Nginx/Apache combined 格式的访问日志，找出攻击行为并给每个来源 IP 打风险分。纯防御用途，仅依赖 Python 标准库（3.10+）。

## 检测能力

**特征规则（16 条，`logsentinel/rules.py`）**：SQL 注入、XSS、路径穿越、命令注入、Log4Shell、PHP Webshell、SSRF、敏感文件与后台探测、扫描器 User-Agent。匹配前对请求做最多 3 轮 URL 解码，`..%252f` 这类双重编码绕过同样会被识别。

**行为检测（`logsentinel/detectors.py`）**：单条请求看不出、需要跨请求关联的模式。

| 规则 | 说明 |
|------|------|
| BRUTE-001 | 滑动窗口内同一 IP 大量登录失败 |
| BRUTE-002 | 爆破之后出现登录成功（疑似账号已被攻陷） |
| ENUM-001 | 短时间内访问大量不同的 404 路径（目录枚举） |
| FLOOD-001 | 请求洪泛 |
| ENTROPY-001 | 高熵超长查询参数（编码载荷、数据外带） |
| ANOM-001 | 请求量离群（基于中位数/MAD 的稳健 z 分数） |

**风险评分**：按告警严重度累加，同一规则重复命中收益递减（÷√n），命中的攻击类别越多加权越高；出现过 critical 告警的来源至少定为 high。

## 使用

```bash
python -m logsentinel demo --html report.html --save-log sample.log   # 模拟日志演示
python -m logsentinel analyze /var/log/nginx/access.log \
    --html report.html --json result.json --blocklist deny.conf
tail -n 5000 access.log | python -m logsentinel analyze -              # 从标准输入读取
```

存在 high/critical 来源时进程退出码为 2，便于接入定时任务或 CI 告警。`--blocklist` 输出 nginx `deny` 列表，供人工审阅后导入。

## 局限

- 只解析 combined 格式；规则是正则签名，会有漏报和误报，不能替代 WAF。
- 访问日志不含请求体，POST 载荷中的攻击看不到。
- 阈值（`--brute-threshold` 等）需按站点流量调整。
