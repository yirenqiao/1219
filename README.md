# 计算机能力展示项目集

按计算机行业的不同工种各做一个可运行的完整项目。每个项目都**零第三方运行时依赖**，克隆后即可运行和测试，并且都支持**中文 / 日本語 / English** 三种界面语言。

| # | 方向 | 项目 | 技术栈 | 主要功能 |
|---|------|------|--------|----------|
| 01 | 网络安全 | [LogSentinel](01-security-logsentinel/) — Web 日志入侵检测引擎 | Python 标准库 | 21 条攻击特征规则 + 7 条行为检测、多种日志格式与压缩文件、白名单、自定义规则、实时监控、HTML / JSON / CSV 报告与封禁列表 |
| 02 | 全栈 / 企业内部系统 | [TeamDesk](02-fullstack-teamdesk/) — 工单看板协作系统 | Node.js 内置模块 + SQLite + 原生 JS | 看板与实时同步、账号与用户管理、权限、状态机、乐观锁、截止日期、操作历史、审计日志、CSV 导出、Docker 部署 |
| 03 | AI 应用 / 论文研究 | [PaperLens](03-ai-paperlens/) — 论文检索与问答助手 | Python 标准库（可选 Claude API） | 自建论文库（BibTeX 导入导出）、中日英文检索、影响力排序、摘要、主题聚类、多轮问答、本地网页界面 |
| 04 | 平台工程 / DevOps | [FlowForge](04-platform-flowforge/) — 工作流调度与任务编排平台 | Go 标准库（单个可执行文件，内嵌网页界面） | 用 JSON 定义带依赖关系的任务流、cron 定时与手动触发、并行执行、重试与超时、运行历史、任务关系图与实时日志、命令行与 REST API |
| 05 | 数据库 / 系统编程 | [StrataDB](05-database-stratadb/) — 兼容 Redis 协议的持久化键值数据库 | Rust 标准库（单个可执行文件，内嵌管理界面） | 自己实现的 LSM 树存储引擎（预写日志、崩溃恢复、分层合并、快照）、Redis 字符串类命令与事务、过期时间、在线备份与校验、压测工具、网页管理界面、Prometheus 指标 |
| 06 | 数据分析 / 商业智能 | [InsightDesk](06-data-insightdesk/) — 自托管数据分析与报表工具 | Python 标准库 + SQLite + 原生 JS | 导入 CSV / JSON / xlsx、数据质量画像、免写代码的图表探索（11 种图表）、只读 SQL 工作台、仪表盘与分享链接、定时报告与告警、用户与权限、备份恢复、命令行 |
| 07 | 运维 / 可观测性（SRE） | [PulseWatch](07-sre-pulsewatch/) — 可用性监控与告警系统 | Java 21（只用 JDK，单个 jar，内嵌网页界面） | HTTP / TCP / DNS / 心跳监控、自动开关故障事件、告警规则与通知渠道、维护窗口、响应时间图表、公开状态页、用户与权限、API 令牌、Prometheus 指标、命令行 |
| 08 | 编译器 / 编程语言 | [Lumen](08-compiler-lumen/) — 自己设计的小型编程语言 | C11（只用 libc / POSIX，单个可执行文件，内嵌网页） | 编译器与字节码虚拟机、垃圾回收、类 / 闭包 / 模式匹配 / 异常 / 生成器 / 模块、标准库、交互环境、代码检查与格式化、测试运行器、带资源限制的沙箱、浏览器里写代码并运行的页面 |
| 09 | 前端工程 | [GridCraft](09-frontend-gridcraft/) — 断网也能用的浏览器电子表格 | 原生 JavaScript（无框架、无构建步骤） | 约 200 个函数的公式引擎、10 万行流畅滚动、图表、筛选排序与条件格式、CSV / Excel 读写、自动保存与历史版本、离线使用、5 个模板 |

## 快速运行

```bash
# 01 网络安全：生成一份带攻击流量的模拟日志并分析
cd 01-security-logsentinel && python -m logsentinel demo --html report.html

# 02 全栈：写入演示数据并启动（Node >= 22.13），浏览器打开 http://localhost:3000
#    账号 admin@demo.local / demo-pass-1234
cd 02-fullstack-teamdesk && npm run seed && npm start

# 03 AI：打开本地网页界面，或直接用命令行
cd 03-ai-paperlens && python -m paperlens serve
cd 03-ai-paperlens && python -m paperlens ask --offline "How does dropout prevent overfitting?"

# 04 平台工程：编译并启动（Go >= 1.24），按终端提示的地址和令牌登录
cd 04-platform-flowforge && make build && ./flowforge server --workflows examples

# 05 数据库：编译并启动（Rust / cargo），之后可以用任何 Redis 客户端连 6380 端口，管理界面地址和令牌见终端输出
cd 05-database-stratadb && cargo build --release && ./target/release/stratadb server --dir ./data

# 06 数据分析：启动后打开 http://localhost:8600 ，首次访问创建管理员，再到“数据集”页点“载入示例数据”
cd 06-data-insightdesk && python -m insightdesk serve

# 07 运维监控：编译并以演示模式启动（JDK 21），打开 http://127.0.0.1:3800 ，首次访问创建管理员
cd 07-sre-pulsewatch && make build && java -jar build/pulsewatch.jar serve --demo

# 08 编程语言：编译（gcc 或 clang），运行示例，或打开网页版（地址见终端输出）
cd 08-compiler-lumen && make && ./lumen run examples/03_classes.lm
cd 08-compiler-lumen && ./lumen serve

# 09 前端：启动静态服务器（Node >= 22），打开 http://127.0.0.1:4000 ，可从模板开始
cd 09-frontend-gridcraft && node serve.js 4000
```

## 语言选择

| 项目 | 切换方式 |
|------|----------|
| LogSentinel | `--lang zh\|ja\|en`，或环境变量 `LOGSENTINEL_LANG` |
| TeamDesk | 页面上的语言下拉框（会记住选择）；演示数据用 `TEAMDESK_LANG=ja npm run seed` |
| PaperLens | `--lang zh\|ja\|en`，或环境变量 `PAPERLENS_LANG`；网页界面右上角下拉框 |
| FlowForge | `--lang zh\|ja\|en`，或环境变量 `FLOWFORGE_LANG`；网页界面右上角下拉框 |
| StrataDB | `--lang zh\|ja\|en`，或环境变量 `STRATADB_LANG`；管理界面右上角下拉框（Redis 协议本身的错误信息保持英文，以兼容客户端） |
| InsightDesk | 网页界面右上角下拉框（会记住选择）；命令行 `--lang zh\|ja\|en`；导出的报告跟随所选语言 |
| PulseWatch | 网页界面右上角下拉框（会记住选择）；命令行 `--lang zh\|ja\|en` 或环境变量 `PULSEWATCH_LANG`；通知内容和公开状态页同样三语 |
| Lumen | `--lang zh\|ja\|en`，或环境变量 `LUMEN_LANG`；网页版右上角下拉框（会记住选择）；报错信息同样三语 |
| GridCraft | 右上角下拉框（会记住选择），默认跟随浏览器语言；模板内容、数字和日期格式随语言变化 |

## 测试

```bash
(cd 01-security-logsentinel && python -m pytest -q)   # 442 项
(cd 02-fullstack-teamdesk && npm test)                # 41 项接口测试
(cd 02-fullstack-teamdesk && npm run test:e2e)        # 18 项浏览器端到端测试（需要 Playwright，没有则自动跳过）
(cd 03-ai-paperlens && python -m pytest -q)           # 105 项
(cd 04-platform-flowforge && make test)               # 142 项（含竞态检测）
(cd 04-platform-flowforge && make e2e)                # 16 项浏览器端到端测试
(cd 05-database-stratadb && cargo test)               # 150 项（约 3.5 分钟，含崩溃与损坏测试）
(cd 05-database-stratadb && make e2e)                 # 8 项浏览器端到端测试
(cd 06-data-insightdesk && python -m pytest -q)       # 956 项
(cd 06-data-insightdesk && node --test tests/e2e.test.js)  # 13 项浏览器端到端测试
(cd 07-sre-pulsewatch && make test)                   # 115 项
(cd 07-sre-pulsewatch && make e2e)                    # 26 步浏览器端到端测试
(cd 08-compiler-lumen && make test)                   # 926 项（语言与工具 626、网页单元 211、服务器 89）
(cd 08-compiler-lumen && make asan)                   # 用内存与未定义行为检查工具再跑一遍，600 项
(cd 08-compiler-lumen && make e2e)                    # 47 个浏览器端到端检查点
(cd 09-frontend-gridcraft && npm test)                # 602 项
(cd 09-frontend-gridcraft && npm run test:e2e)        # 44 项浏览器端到端测试
```

各项目的完整命令、配置项和已知局限见各自目录下的 README。
