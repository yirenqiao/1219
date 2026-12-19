# PulseWatch — 自托管的可用性监控与告警系统

PulseWatch 定时检查你的网站、接口、端口、域名解析和定时任务是否正常，出问题时自动记录故障事件并发通知，
同时提供一个可以公开给用户看的状态页。类似精简版的 Uptime Kuma / Statuspage，装在自己的机器上。

- **零第三方依赖**：只需要 JDK 21。HTTP 服务、JSON、时间序列存储、图表全部自己实现；构建只用 `javac` 和 `jar`。
- **一个 jar 包**：服务端、网页界面、命令行都在 `pulsewatch.jar` 里。
- **三种语言**：中文 / 日本語 / English —— 网页界面、接口错误信息、命令行输出、通知内容、公开状态页全部支持。

## 快速开始

需要 JDK 21（`java -version` 显示 21.x）。

```bash
cd 07-sre-pulsewatch
make build                                   # 生成 build/pulsewatch.jar
java -jar build/pulsewatch.jar serve --demo  # 启动，并生成演示数据
```

打开 <http://127.0.0.1:3800> ，第一次访问会让你创建管理员账号（密码至少 10 位），之后就能看到一个已经有内容的界面。

`--demo` 做了三件事，全部只涉及本机：

1. 在 `127.0.0.1:3801`（HTTP）和 `3802`（TCP）上启动一个内置的"演示目标"；
2. 创建 8 个指向它的监控（正常、慢、时好时坏、一直坏、TCP、DNS、心跳各一种）、一个写文件的通知渠道、一条告警规则、一个维护窗口，并开启公开状态页；
3. 生成 30 天的**合成**历史数据和几条已关闭的故障事件。

演示数据的名称都带 `[DEMO]` 前缀和 `demo` 标签，历史曲线是程序生成的，不是真实测量值。不想要演示数据就去掉 `--demo`，从空白开始。

不加 `--demo` 的正式用法：

```bash
java -jar build/pulsewatch.jar serve --data /var/lib/pulsewatch --lang zh
```

## 功能

**监控类型**

| 类型 | 检查内容 |
|------|----------|
| HTTP(S) | 请求方法、请求头、请求体；期望的状态码集合（如 `200-299,301`）；响应内容必须包含 / 不能包含关键字，或匹配正则；慢响应阈值；是否跟随重定向（最多 5 次）；TLS 证书剩余天数预警；可关闭证书校验 |
| TCP | 能否在超时内连上指定主机和端口 |
| DNS | 域名能否解析；可选地要求结果里包含指定 IP |
| 心跳（推送） | 给你一个唯一地址，定时任务每次跑完请求一下；超过"间隔 + 宽限时间"没收到就判定宕机 |

每个监控可以单独设置检查间隔、超时、判定宕机前的重试次数、标签，可以暂停和恢复。

**调度与状态判定**

- 每次检查在一个虚拟线程里执行，并发数有上限；同一个监控上一次检查没结束时跳过本轮，不会重叠；首次调度带随机抖动。
- 状态：正常 / 宕机 / 降级（慢或证书快到期）/ 已暂停 / 等待检查。连续失败超过重试次数才判定宕机。
- 宕机时自动开启故障事件，恢复时自动关闭并记录持续时间。
- 短时间内反复上下线会被识别为"抖动"：期间不再重复通知，也不会把一次故障切成一串小事件。

**存储（自己实现，不依赖数据库）**

- 检查结果写入只追加的分段文件，每条记录带校验和。断电导致的不完整尾部在下次启动时自动截掉；中间损坏的记录被跳过，其余照常可读。
- 自动汇总成 1 分钟和 1 小时的统计桶（最小 / 平均 / 最大 / 95 分位 / 可用率），原始数据和汇总数据分别按保留期清理。
- 配置（监控、用户、渠道、规则等）存成 JSON 文件，写入时先写临时文件再原子改名；带版本号，升级时自动迁移；文件损坏时回退到上次启动时的备份，没有备份则拒绝启动而不是悄悄清空。

**告警**

- 通知渠道：通用 Webhook（JSON）、Slack 兼容 Webhook、写入本地文件。每个渠道可以单独指定通知语言，有"发送测试"按钮。
- 规则按"全部监控 / 指定监控 / 指定标签"匹配，可选事件：宕机、恢复、证书即将到期、持续慢响应 N 分钟；宕机未确认时可按间隔重复提醒。
- 维护窗口（一次性，或每周重复；按所选时区计算，考虑夏令时）期间不发通知，但会在投递日志里留下"已抑制"的记录。
- 投递失败按指数退避重试，重启后未完成的继续；投递日志可在界面查看。

**网页界面**

仪表盘、监控列表（搜索、按状态和标签筛选）、监控详情（响应时间图、90 天可用率色条、最近检查、相关事件、证书信息）、
新建 / 编辑表单、事件（确认、备注）、告警（渠道、规则、投递日志）、维护窗口、用户与角色、API 令牌、审计日志、设置。
状态变化通过 SSE 实时推送，不用手动刷新。小屏幕下导航收成菜单、表格变成卡片；可以只用键盘操作。

**公开状态页**（`/status`，默认关闭）

在"设置"里开启并选择要公开的监控、分组。页面只显示名称、当前状态、90 天可用率和故障历史，不包含地址、主机名、错误细节等内部信息。

**其它**：REST API、API 令牌、Prometheus 格式的 `/metrics`、`/health`、配置导入导出、备份恢复、审计日志。

## 角色与权限

| 角色 | 能做什么 |
|------|----------|
| 只读 viewer | 查看所有监控、事件、规则。看不到请求头的值、请求体、心跳地址、Webhook 地址 |
| 编辑者 editor | 另外可以管理监控、告警规则、维护窗口，确认事件、写备注 |
| 管理员 admin | 另外可以管理通知渠道、用户、API 令牌、设置、公开状态页，查看审计日志，导入导出和备份 |

## 配置

命令行选项优先于环境变量，环境变量优先于默认值。完整示例见 [`.env.example`](.env.example)。

| 选项 | 环境变量 | 默认值 | 说明 |
|------|----------|--------|------|
| `--host` | `PULSEWATCH_HOST` | `127.0.0.1` | 监听地址。默认只有本机能访问 |
| `--port` | `PULSEWATCH_PORT` | `3800` | 监听端口 |
| `--data` | `PULSEWATCH_DATA_DIR` | `./data` | 数据目录 |
| `--lang` | `PULSEWATCH_LANG` | 系统语言 | 命令行输出语言：`zh` / `ja` / `en` |
| `--deny-private-targets` | `PULSEWATCH_DENY_PRIVATE_TARGETS` | 关 | 拒绝检查内网 / 回环 / 链路本地地址（见"安全"） |
| `--secure-cookie` | `PULSEWATCH_SECURE_COOKIE` | 关 | 给会话 Cookie 加 `Secure`，部署在 HTTPS 之后时打开 |
| `--trust-proxy` | `PULSEWATCH_TRUST_PROXY` | 关 | 信任反向代理传来的 `X-Forwarded-For` |
| `--max-concurrency` | `PULSEWATCH_MAX_CONCURRENCY` | `64` | 同时进行的检查数上限 |
| `--min-interval` | `PULSEWATCH_MIN_INTERVAL_SEC` | `5` | 允许的最小检查间隔（秒） |
| `--access-log` | `PULSEWATCH_ACCESS_LOG` | `stdout` | 访问日志：`stdout` / `off` / 文件路径 |
| `--demo` / `--demo-port` | `PULSEWATCH_DEMO_PORT` | 关 / `3801` | 演示模式及演示目标端口 |
| — | `PULSEWATCH_MAX_MONITORS` | `2000` | 监控数量上限 |

数据保留期、抖动判定参数、通知默认语言、实例名称、公开状态页在界面的"设置"页里改。

收到 `SIGTERM` / Ctrl+C 时会停止调度、等在途检查结束、把所有数据刷到磁盘后退出。

## 命令行

```text
java -jar build/pulsewatch.jar <命令> [选项]

serve                          启动服务
check <url>                    做一次 HTTP 检查并打印结果
monitor list|add|pause|resume|remove
export [--out FILE]            导出配置（JSON）
import <FILE>                  导入配置（同名条目跳过；--apply-settings 同时导入设置）
user add|passwd|list           管理用户
backup <FILE.zip>              备份数据目录
restore <FILE.zip>             恢复到空的数据目录（--force 覆盖）
seed-demo                      只生成演示数据，不启动服务
version / help
```

退出码：`0` 成功；`1` 一般错误；`2` `check` 的结果是宕机；`3` 数据目录正被运行中的服务占用；`64` 用法错误。

`monitor`、`user`、`export`、`import`、`backup`、`restore` 直接读写数据目录，所以**服务运行时不能用**（会得到退出码 3）。
服务运行时请用界面或 API；`monitor` 子命令也可以加 `--server http://127.0.0.1:3800 --token pw_xxx` 通过 API 操作运行中的服务。

```bash
# 例：检查一个地址，在脚本里按退出码判断
java -jar build/pulsewatch.jar check https://example.internal/health --keyword ok --timeout 5 || echo "有问题"

# 例：离线创建第一个管理员
echo 'a-long-password' | java -jar build/pulsewatch.jar user add alice --role admin --password-stdin
```

## API 概览

所有接口返回 JSON。出错时返回 `{"error":{"code":"...","message":"...","field":"..."}}`：`code` 是稳定的错误码，
`message` 按请求头 `Accept-Language` 给出中文 / 日文 / 英文。

认证方式二选一：浏览器会话（Cookie，写操作要带 `X-CSRF-Token`），或 API 令牌（`Authorization: Bearer pw_...`，在界面的"API 令牌"页创建）。

| 方法与路径 | 最低角色 | 说明 |
|------------|----------|------|
| `GET /health` | 公开 | 存活检查 |
| `GET /metrics` | viewer | Prometheus 文本格式的指标 |
| `GET /api/session`、`POST /api/setup`、`POST /api/login`、`POST /api/logout` | 公开 | 会话与首次设置 |
| `PUT /api/account/password` | viewer | 修改自己的密码 |
| `GET /api/dashboard` | viewer | 仪表盘汇总 |
| `GET /api/monitors`、`GET /api/monitors/{id}` | viewer | 监控及当前状态 |
| `GET /api/monitors/{id}/series?range=1h\|24h\|7d\|30d` | viewer | 响应时间序列 |
| `GET /api/monitors/{id}/uptime?days=90`、`/checks?limit=30` | viewer | 每日可用率、最近检查 |
| `POST /api/monitors`、`PUT`/`DELETE /api/monitors/{id}` | editor | 增删改（`PUT` 带 `version` 可防止并发覆盖） |
| `POST /api/monitors/{id}/pause\|resume\|check` | editor | 暂停、恢复、立即检查 |
| `GET /api/incidents`、`GET /api/incidents/{id}` | viewer | 故障事件 |
| `POST /api/incidents/{id}/ack`、`/notes` | editor | 确认、添加备注 |
| `GET /api/channels`、`/rules`、`/maintenance`、`/deliveries` | viewer | 渠道（非管理员看到的地址已打码）、规则、维护窗口、投递日志 |
| `POST`/`PUT`/`DELETE /api/rules`、`/api/maintenance` | editor | 管理规则和维护窗口 |
| `POST`/`PUT`/`DELETE /api/channels`、`POST /api/channels/{id}/test` | admin | 管理渠道、发送测试通知 |
| `/api/users`、`/api/tokens`、`/api/audit`、`/api/settings` | admin | 用户、令牌、审计日志、设置 |
| `GET /api/export`、`POST /api/import`、`GET /api/admin/backup` | admin | 导出、导入、下载备份 |
| `GET /api/events` | viewer（仅浏览器会话） | SSE 实时事件流 |
| `GET`/`POST /api/push/{token}` | 公开（令牌即凭据） | 心跳上报 |
| `GET /api/public/status` | 公开（需先开启） | 公开状态页数据 |

```bash
# 例：用 API 令牌创建监控、抓取指标
curl -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
     -d '{"name":"官网","type":"http","url":"https://example.internal/","intervalSec":60}' \
     http://127.0.0.1:3800/api/monitors
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3800/metrics
```

## 安全

- 默认只监听 `127.0.0.1`。要让别的机器访问，请放在提供 HTTPS 的反向代理之后，并打开 `--secure-cookie`。
- 首次访问创建管理员；密码用 PBKDF2-HMAC-SHA256（21 万次迭代、随机盐）保存；API 令牌只保存 SHA-256 哈希。
- 会话 Cookie 带 `HttpOnly` 和 `SameSite=Strict`；每次登录都换新的会话 id；改密码、改角色、停用账号会让相关会话立即失效。
- 写请求需要 CSRF 令牌，并校验 `Origin`；接口只接受 `application/json`。
- 同一来源连续 5 次登录失败后锁定 10 分钟。
- 严格的内容安全策略（不允许内联脚本和样式）；界面里所有用户输入都按纯文本显示。
- **检查目标的地址策略**：默认**允许**内网和回环地址，因为监控内网服务本来就是主要用途——这意味着有"编辑者"权限的人可以让服务器去请求内网地址并看到是否成功、状态码和耗时。
  如果编辑者不完全可信，或服务暴露在公网，请打开 `--deny-private-targets`：之后会拒绝回环、私有网段、链路本地（含云厂商的元数据地址 169.254.169.254）等地址，Webhook 渠道同样受限。
- 所有修改操作都记入审计日志（`数据目录/audit.log`，界面上也能看）。

## 目录结构与架构

```text
src/main/java/pulsewatch/
  Main.java                 入口
  cli/                      命令行
  core/                     配置、校验、检查器（HTTP/TCP/DNS）、状态机、调度引擎、维护窗口、导入导出、演示数据
  alert/                    告警规则求值、通知投递与重试、通知文案
  store/                    分段日志、时间序列存储与汇总、JSON 文档库、审计日志
  web/                      HTTP 服务、认证与会话、REST API、SSE
  i18n/ util/               三语消息表加载、JSON、密码学小工具等
src/main/resources/pulsewatch/
  i18n/messages_{zh,ja,en}.properties      服务端文案
  web/                                     前端（原生 JS 模块 + CSS + 三语 JSON）
src/test/java/pulsewatch/test/             自带的小测试运行器和全部测试
e2e/e2e.test.js                            浏览器端到端测试（Playwright）
```

数据目录里的内容：`meta.json`（配置）、`ops.json`（事件、投递日志、运行状态）、`ts/`（时间序列）、`audit.log`、`notify/`（文件渠道的输出）。

## 测试

```bash
make test     # 单元 + 集成测试（自带运行器，不需要 JUnit）；约 30 秒
make e2e      # 浏览器端到端测试；需要 Node.js 和已安装的 Playwright，没有则自动跳过
make clean    # 删除构建产物和本地数据目录
./build.sh test StoreTest          # 只跑名字里含 StoreTest 的测试
```

测试只访问本机：检查目标、Webhook 接收端都是测试自己在回环地址的临时端口上起的服务，不会连外部主机。

最近一次运行的结果（Linux、OpenJDK 21.0.13、4 核）：

- `make test`：115 项全部通过。覆盖 JSON 解析；分段存储（尾部撕裂、中段损坏、文件头损坏、段轮转）；汇总计算与崩溃后重算；
  文档库的原子写、损坏回退、版本迁移、并发更新；状态机；跨夏令时的维护窗口；各类检查器和各种恶劣目标（不回应、乱码、无限响应体、慢速滴漏、重定向环、灾难性正则）；
  告警规则（假时钟）、重试退避、抖动抑制；角色 × 接口授权矩阵（47 个接口 × 4 种身份）；CSRF、会话固定、登录限速、路径穿越、畸形 / 超大请求、慢速连接、XSS 载荷、SSRF 开关；
  命令行退出码和三语输出；三语文案的键集合与占位符一致性。
- `make e2e`：26 步全部通过（Chromium）。覆盖首次设置、登录、建监控、目标停掉后变宕机并出现事件、确认与备注、目标恢复、切换日文和英文、
  渠道 / 规则 / 维护窗口 / 令牌 / 用户页面、公开状态页、只读角色、手机尺寸布局、XSS 载荷不执行、全程无控制台错误和 CSP 违规、优雅退出。
- 编译带 `-Xlint:all -Werror`，无告警。

**一次性的压力实测**（不在自动测试里）：500 个监控、间隔 1 秒，目标是同一进程里的演示服务，`-Xmx512m`，观察 60 秒：
实际每秒完成约 500 次检查，没有跳过；调度延迟平均不到 0.01 毫秒、最大 3 毫秒；CPU 约占一个核的 28%（含演示目标自己的开销）；
进程常驻内存约 300 MB（堆内使用约 105 MB）；列出 500 个监控的接口约 16 毫秒。之后连续 3 次 `kill -9` 再重启，每次都能正常启动、数据可读。
这只是一台机器上一分钟的结果，目标又在本机，不能当作生产环境的容量保证。

## 局限

下面这些是**没做**或**没验证**的，请在使用前了解：

**没做的功能**

- 没有 ICMP ping（需要原始套接字权限）；没有邮件、短信、电话、PagerDuty 等通知方式，只有 Webhook、Slack 兼容 Webhook 和写文件。
- 没有内置 HTTPS，需要靠反向代理；没有单点登录、两步验证、自助找回密码（忘记密码用 `user passwd` 命令重置）。
- 只能单机运行，没有集群和高可用；没有从多个地点探测。
- HTTP 检查只用 HTTP/1.1；只读取响应的前 1 MB 做内容检查；耗时是"到读完响应体（或读满 1 MB）"的总时间，不区分 DNS / 连接 / TLS 各阶段。
- DNS 检查用的是 JVM 自带的解析（有几十秒缓存），不能指定 DNS 服务器，也不能查 A / AAAA 以外的记录类型。
- 维护窗口只抑制通知：期间的失败仍然计入可用率和故障事件。
- 公开状态页不能自定义样式和域名，不能手写公告。
- 导入配置时同名条目一律跳过，不会更新已有条目；导入不包含用户和历史数据（要完整迁移请用备份 / 恢复）。
- 删除监控后，它的历史数据只是不再显示，磁盘上的记录要等保留期到了才随段文件一起清理。

**已知的技术限制**

- 会话保存在内存里：服务重启后所有人需要重新登录。登录限速的计数同样在内存里。
- 崩溃（不是正常退出）时最多丢失最近约 2 秒的检查结果；运行状态每 15 秒落盘一次，崩溃后"当前状态"可能回到 15 秒前，下一轮检查会纠正。
- 合并多个时间桶时，图上的 95 分位取的是各桶 95 分位的最大值，是上界而不是精确值。
- 可用率按小时粒度统计，90 天色条按 UTC 自然日划分，不随浏览器时区变化。
- 系统时钟被往回拨时，这段时间的检查结果会落进已经汇总过的时间桶，不会反映在汇总图里（原始记录仍在）。
- 地址策略检查和实际发起连接是两次独立的域名解析，`--deny-private-targets` 不能防御 DNS 重绑定。
- HTTP 服务基于 JDK 自带的 `com.sun.net.httpserver`，每个处理中的请求占一个线程（上限 600）。只发半个请求头的慢连接会在 10 秒后被断开，
  但大量这类连接仍能在这 10 秒内占满线程；暴露到不可信网络时请务必放在反向代理之后。请求行本身不合法时，返回的是 JDK 自带的 400 页面，不是 JSON。
- 运行中下载的备份里，正在写入的段文件末尾可能有半条记录，恢复后会被自动截掉（丢最后一两秒的数据）。
- 命令行的离线命令和运行中的服务互斥（见上文）。

**没有验证的**

- `Dockerfile` 写好了但**没有实际构建过**（编写时的环境里没有 Docker 守护进程）。
- 只在 Linux + OpenJDK 21 上跑过；没在 macOS、Windows 或其它 JDK 版本上试过。
- 浏览器端只测了 Chromium；没有用读屏软件做过无障碍测试。
- Slack 兼容负载只发给过本地的接收端，从未发给真实的 Slack；通知和检查都没有对真实的外部 HTTPS 主机试过（HTTPS 检查是对本机自签名证书的服务测的）。
- 压力测试只有上面那一次 60 秒；没有做过长时间运行（数天）的稳定性测试，也没有在数据量很大（GB 级）时测过启动时间、保留期清理和备份耗时。
- 版本迁移机制只有 v1 → v2 这一次迁移，用构造的旧文件测过，没有经历过真实的版本升级。
