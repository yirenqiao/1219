# LogSentinel — Web 访问日志入侵检测引擎

读取 Nginx / Apache / Caddy 的访问日志，找出攻击行为并给每个来源 IP 打风险分；可以事后分析一批日志，也可以像 `tail -f` 一样盯着正在写入的日志实时告警。纯防御用途，仅依赖 Python 标准库（3.10+），界面支持中文、日语、英语。

## 安装

```bash
pip install .            # 安装后得到 logsentinel 命令
logsentinel --version
```

不安装也能用：在本目录下执行 `python -m logsentinel ...`，效果相同。

## 快速开始

```bash
logsentinel demo --html report.html --save-log sample.log      # 用内置的模拟攻击日志演示
logsentinel analyze /var/log/nginx/access.log \
    --html report.html --json result.json --csv alerts.csv --blocklist deny.conf
logsentinel analyze access.log access.log.1 access.log.2.gz    # 多个文件，压缩的直接读
tail -n 5000 access.log | logsentinel analyze -                # 从标准输入读取
logsentinel watch /var/log/nginx/access.log                    # 实时监视，Ctrl-C 结束
logsentinel rules                                              # 查看全部检测规则
```

## 检测能力

**特征规则（21 条，`logsentinel/rules.py`）**：SQL 注入（UNION、布尔恒真、时间盲注/堆叠查询、系统表、子查询、危险函数）、XSS、路径穿越（含超长 UTF-8 编码）、命令注入、Log4Shell、PHP 代码执行/Webshell、模板注入、SSRF、敏感文件与后台探测、扫描器 User-Agent、请求头里的 Log4Shell / Shellshock 载荷。完整清单以 `logsentinel rules` 的输出为准。

匹配前先把请求归一化，下面这些绕过写法都会被还原：最多 5 轮 URL 解码（`..%252f`、`%25252f`）、IIS 的 `%uXXXX`、日志自身的转义（nginx 的 `\x22`、Apache 的 `\"`）、加号代替空格、大小写混写、`/**/` 与 `/*!50000 ... */` 注释、制表符/换行/`%a0` 充当空白、NUL 截断、全角字符。

**行为检测（`logsentinel/detectors.py`）**：单条请求看不出、需要跨请求关联的模式。

| 规则 | 说明 |
|------|------|
| BRUTE-001 | 滑动窗口内同一 IP 大量登录失败（POST 到登录类路径，返回 401/403/429） |
| BRUTE-002 | 爆破之后紧接着出现登录成功（疑似账号已被攻陷） |
| ENUM-001 | 短时间内访问大量不同的 404 路径（目录枚举） |
| FLOOD-001 | 请求洪泛 |
| ENTROPY-001 | 高熵超长查询参数（编码载荷、数据外带）；SAML、OAuth、JWT、签名类参数不计入 |
| LONG-001 | 请求目标超过 8192 字符（溢出探测，或用填充把载荷挤出检测范围） |
| ANOM-001 | 请求量离群（基于中位数/MAD 的稳健 z 分数） |

窗口按绝对时间计算，不同时区的日志可以混在一起分析；相邻几行时间倒退（服务器按请求完成时间写日志）不影响计数。

**风险评分**：按告警严重度累加（low 1 / medium 4 / high 8 / critical 15），同一规则重复命中收益递减（÷√n），命中的攻击类别越多加权越高。分数 ≥8 为 medium，≥25 为 high，≥60 为 critical；出现过 critical 告警的来源至少定为 high。分数没有上限，只用于排序和定级。

## 命令与选项

所有子命令都接受 `--lang {zh,ja,en}` 和 `--rules-file FILE`。

### `analyze LOGFILE [LOGFILE ...]` — 分析日志

| 选项 | 说明 |
|------|------|
| `LOGFILE` | 一个或多个日志文件；`-` 表示标准输入。gzip / bzip2 / xz 按文件头自动识别（不看扩展名），命名管道和 `<(...)` 也可以 |
| `--since TIME` / `--until TIME` | 只分析这段时间内的请求。ISO 8601，如 `2026-12-01T09:00:00+08:00`、`2026-12-01`；不带时区按 UTC |
| `--allow-ip IP/CIDR` | 白名单，可重复；支持单个 IP 和网段，IPv4 / IPv6 均可。命中的请求完全不参与检测 |
| `--min-severity LEVEL` | 只导出该级别及以上的告警明细（`low` / `medium` / `high` / `critical`，默认 `low`）。只影响明细，不影响统计、评分和退出码 |
| `--html FILE` | 自包含的 HTML 报告 |
| `--json FILE` | JSON 结果（汇总 + 告警明细） |
| `--csv FILE` | 告警明细 CSV（UTF-8 带 BOM，Excel 可直接打开；列名是固定的英文字段名） |
| `--blocklist FILE` | 封禁建议列表，供人工审阅后导入 |
| `--blocklist-format {nginx,plain}` | `nginx` 输出 `deny IP;` 指令，`plain` 每行一个 IP（适合 ipset、fail2ban 等），默认 `nginx` |
| `--blocklist-level {medium,high,critical}` | 列入封禁列表的最低风险等级，默认 `high` |
| `-q`, `--quiet` | 不在终端打印摘要（文件照常写出，退出码不变） |
| `--brute-threshold N` / `--brute-window SEC` | 登录爆破：窗口内失败次数（默认 8）与窗口秒数（默认 300） |
| `--scan-threshold N` / `--scan-window SEC` | 目录枚举：窗口内不同 404 路径数（默认 15）与窗口秒数（默认 120） |
| `--flood-threshold N` / `--flood-window SEC` | 请求洪泛：窗口内请求数（默认 100）与窗口秒数（默认 10） |

终端摘要的第一行会说明读了多少行、多少行无法解析（并给出前几处位置）、多少行因超长被跳过、多少条被白名单或时间范围排除。

### `demo` — 模拟日志演示

生成一份带六类攻击者的模拟日志并分析。选项与 `analyze` 相同（没有 `LOGFILE`），另有 `--save-log FILE` 把模拟日志保存下来。

### `watch LOGFILE` — 实时监视

跟随一个正在增长的日志文件，每出现一条新告警就打印一行，Ctrl-C（或 SIGTERM）后打印统计并以退出码 0 结束。

| 选项 | 说明 |
|------|------|
| `LOGFILE` | 要跟随的文件；`-` 表示标准输入（例如 `tail -F a.log \| logsentinel watch -`） |
| `--from-start` | 从文件开头读起；默认只看启动之后新写入的内容 |
| `--interval SEC` | 没有新内容时的轮询间隔，默认 1 秒 |
| `--output-format {text,json}` | `text` 便于阅读；`json` 每行一个 JSON 对象，便于接入其他系统 |
| `--min-severity`、`--allow-ip`、各阈值选项 | 含义同 `analyze` |

日志轮转不需要重启：文件被截断（copytruncate）、被改名后重建、或者短暂不存在，都会自动接上。建议优先改名并通知写入端重新打开文件。对 copytruncate，读取器还会核对旧偏移前最多 256 字节，若截断后重写的该段完全相同，仍可能漏行。告警输出到标准输出，启动提示和结束统计输出到标准错误。

### `rules` — 列出规则

列出当前生效的全部规则：ID、类型（特征/行为）、类别、级别、匹配字段、名称。加上 `--rules-file` 可以确认自定义配置是否按预期生效。

## 自定义规则文件

`--rules-file` 指向一个 JSON 文件，三个字段都可省略：

```json
{
  "disable": ["PROBE-002"],
  "severity": {"SQLI-004": "medium", "FLOOD-001": "high"},
  "rules": [
    {
      "id": "ACME-001",
      "name": {"zh": "内部接口探测", "ja": "内部 API の探索", "en": "Internal API probing"},
      "category": "acme",
      "severity": "critical",
      "pattern": "/internal/(debug|admin)\\b",
      "field": "target",
      "case_sensitive": false
    }
  ]
}
```

- `disable`：禁用内置规则，特征规则和行为规则都可以（例如站点本身是 WordPress，就禁用 `PROBE-002`）。
- `severity`：调整内置规则的级别。
- `rules`：追加特征规则。`id`、`pattern` 必填；`name` 可以是字符串，也可以是按语言区分的对象；`severity` 默认 `medium`，`category` 默认 `custom`，`field` 默认 `target`。
- `field` 可选值：`target`（归一化后的请求目标）、`raw`（原始请求目标）、`ua`、`referer`、`headers`（UA 和 Referer）。

规则文件会完整校验：未知字段、不存在的规则 ID、重复 ID、非法级别、编译不了的正则、能匹配空字符串的正则等，都会给出指明位置的错误信息并以退出码 4 结束，不会带着错误配置继续跑。

## 支持的日志格式

逐行自动识别，同一个文件里混用也可以：

- **combined / common**（Nginx、Apache 默认格式），以及 Apache 的 **vhost_combined**（行首多一个 `主机:端口`）。时间戳支持 `01/Dec/2026:09:00:00 +0800` 和 ISO 8601。
- **JSON Lines**，每行一个对象。识别的键：
  - 客户端地址：`remote_addr`、`client_ip`、`remote_ip`、`clientip`、`ip`
  - 时间：`time_iso8601`、`time_local`、`ts`、`time`、`timestamp`、`@timestamp`、`msec`（ISO 8601、CLF 格式，或秒/毫秒/微秒级的 Unix 时间）
  - 请求：`request`（`"GET /path HTTP/1.1"`），或 `method` + `request_uri` / `uri` / `url` / `path`（可另带 `args` / `query_string`）
  - 其他：`status`、`body_bytes_sent` / `bytes_sent` / `size`、`http_user_agent` / `user_agent`、`http_referer` / `referer`
  - Caddy 的结构化日志（请求信息在 `request` 对象里，请求头在 `request.headers`）同样支持。

客户端地址可以是 IPv4、IPv6（各种写法会归并成同一个地址，`::ffff:1.2.3.4` 视同 `1.2.3.4`）或主机名。时间没写时区的一律按 UTC。

## 界面语言

三种语言覆盖全部输出：终端摘要、帮助与错误信息、HTML 报告、规则名称与告警证据。优先级从高到低：

1. `--lang zh|ja|en`
2. 环境变量 `LOGSENTINEL_LANG`（如 `export LOGSENTINEL_LANG=ja`）
3. 系统区域设置（`LANG` 等）
4. 以上都没有时使用中文

JSON 与 CSV 里的字段名、级别、类别是固定的英文标识，方便脚本处理；其中的规则名称和证据文本跟随所选语言。

## 退出码

| 退出码 | 含义 |
|--------|------|
| 0 | 没有 high / critical 来源 |
| 2 | 存在 high / critical 来源（便于定时任务或 CI 告警） |
| 3 | 输入/输出错误：文件不存在、无权限、是目录、压缩包损坏、输出写不了，或者**一行都没能解析**（多半是格式不对，此时不会报“没有威胁”） |
| 4 | 规则文件有问题 |
| 64 | 命令行用法错误 |
| 130 | 分析过程中被 Ctrl-C 中断 |

## 性能

在本机（Python 3.13，单核）分析一份 30 万行、62 MB 的合成日志（约 1.4 万个 IP，5% 为攻击流量），含写出 HTML、JSON、CSV：约 6 秒，峰值内存约 60 MB。这份合成日志的正常 URL 只有一百多种，命中了规则匹配缓存；关掉缓存（相当于每个 URL 都不重复）要 12–15 秒。内存主要随独立 IP 数增长，大约每个 IP 1 KB；告警明细最多保留 10 万条，超出的只计数。

## 测试

```bash
pip install pytest
python -m pytest
```

测试覆盖：一百多条真实感的良性请求不得误报、攻击与绕过变体必须命中、每条正则对 6 万字符恶意输入的耗时上限（ReDoS）、HTML 报告的转义（把报告重新解析一遍，只允许模板自己的标签）、CSV 公式注入、乱序与多时区日志、畸形 JSON、压缩文件与管道、`watch` 的轮转与信号处理、三语文案完整性。

## 局限

- 规则是正则签名加统计阈值，一定有漏报和误报，**不能替代 WAF**，封禁列表也应当人工审阅后再用。
- 访问日志不含请求体和大部分请求头，POST 载荷、Cookie、`X-Forwarded-For` 里的攻击看不到。
- 有些正常内容和攻击长得一样，会被报出来：例如在技术站点搜索 `<script>` 标签、`eval('...')`、带引号的 `"a" and b=c`，或者文档路径里出现 `information_schema`。已经排除的常见情况（`javascript: the good parts`、`time.sleep(5)`、OAuth 回调到 `localhost`、Markdown 行内代码等）见 `tests/corpus.py`。
- 为了不误伤 Markdown 行内代码和 `fields=name|id` 这类参数，命令注入规则放过了两种写法：前面是空白的反引号，以及紧跟在字母后面的 `;id`、`|ls` 等（`whoami`、`uname`、带参数的命令不受影响）。HTML 实体编码（`&#x3c;script`）不解码。
- 登录爆破只看 POST 到登录类路径且返回 401/403/429 的请求。登录失败也返回 200 的应用、HTTP Basic 认证（GET + 401）、每次间隔超过窗口的慢速爆破，检测不到。
- 站点在反向代理或 CDN 后面、日志里记的是代理地址时，所有请求会被算到同一个 IP 上；请先让服务器记录真实客户端地址。
- 规则只匹配请求目标的前 16384 个字符（解码后）；更长的请求会触发 LONG-001，但其中的具体载荷不再识别。单行超过 1 MiB 的日志整行跳过并计数。
- 阈值（`--brute-threshold` 等）是通用默认值，需要按站点流量调整。WordPress、phpMyAdmin 等站点自身的后台路径会命中探测类规则，请用规则文件禁用。
- 自定义规则里的正则由使用者负责，写出回溯爆炸的正则会拖慢分析；内置规则都有耗时测试。
- `watch` 的状态只在内存里，重启后窗口计数从零开始；它不计算 ANOM-001（需要全量数据），也不能跟随压缩文件。日志被截断后如果在一个轮询间隔内又写回到比原来更长，那一小段新内容会漏掉。
- 没有时区的时间戳按 UTC 处理；如果日志实际是本地时间，`--since` / `--until` 需要自行换算。
- 30 万个以上独立 IP 同时出现时内存会升到几百 MB。
