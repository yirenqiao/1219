# InsightDesk — 自托管的数据分析与报表工具

把 CSV / Excel / JSON 文件导进来，看数据画像，不写代码地做图表，写 SQL 做更复杂的分析，拼成仪表盘分享给同事，再按计划自动出报告、发告警。类似一个精简版的 Metabase / Superset，但**只用 Python 标准库**（`sqlite3`、`http.server`、`csv`、`zipfile`、`xml` …）：没有 pandas，没有任何前端库和 CDN，图表是自己写的 SVG 代码画出来的。需要 Python >= 3.10。

界面、接口错误信息、命令行、生成的报告全部支持 **中文 / 日本語 / English**。

## 快速开始

```bash
python -m insightdesk serve          # 打开 http://localhost:8600 ，首次访问时创建管理员
```

登录后到“数据集”页点“**载入示例数据**”，会得到三套示例数据（电商订单、网站流量、员工花名册）、八张图表和一个示例仪表盘。数据默认存放在当前目录的 `data/` 下，可用 `--data-dir` 或 `INSIGHTDESK_DATA` 修改。

也可以安装成命令：

```bash
pip install .                        # 之后直接用 insightdesk serve / insightdesk import …
```

纯命令行的用法（适合放进 cron / CI）：

```bash
python -m insightdesk import sales.csv --name 销售 --type amount=real
python -m insightdesk query 'SELECT region, sum(amount) FROM "销售" GROUP BY 1'
python -m insightdesk profile 销售
python -m insightdesk report "月度经营概览" -o report.html --lang ja
python -m insightdesk backup -o backup.zip
```

## 功能

### 1. 数据导入

| 格式 | 说明 |
|------|------|
| CSV / TSV / 其他分隔文本 | 自动识别分隔符（`,` `;` Tab `\|`）、引号（`"` 或 `'`）、是否有表头、编码（UTF-8 含 BOM、UTF-16、GBK / GB18030、Shift_JIS、EUC-JP、Big5，兜底 Latin-1）；每一项都可以在预览里手动改 |
| JSON | 顶层数组（流式读取，不限大小）、JSON Lines、对象里包着的数组（≤ 64 MB）。嵌套对象用点号展开（`user.id`，最多三层），字段名中的点号和反斜线分别转义为 `\.` 和 `\\`，数组存成 JSON 文本。追加到旧数据集前请在预览里核对带点号或反斜线的列名 |
| Excel `.xlsx` / `.xlsm` | 用 `zipfile` + `expat` 自己解析：共享字符串、内联字符串、富文本（跳过日文注音）、数字、布尔、按数字格式识别的日期 / 时间、多工作表、空单元格、1904 日期系统。**不支持**旧版 `.xls` |

- **类型推断**：整数、小数、布尔、日期、日期时间、文本。能识别千分位（`1,234`）、货币符号（`¥` `$` `€` `元` `円`）、会计负数 `(1,234)`、百分数（`12.5%` → `0.125`）、全角数字；日期支持 `2024-01-05`、`2024/1/5`、`2024年1月5日`、`令和6年1月5日`、`Jan 5, 2024`、`5/1/2024`（按整列判断是 月/日 还是 日/月，无法判断时按 月/日）。带时区偏移的时间换算成 UTC 存储。
- 规则是“样本里**所有**非空值都能解析才算”，否则保守地当文本；`007` 这种前导零的编码、`+86…` 这样的号码不会被当成数字。
- **预览步骤**：看前 50 行，逐列改名、改类型、取消导入；然后选择新建数据集、**追加**到已有数据集（按列名对应）或**替换**已有数据集。
- **流式导入**：逐行读取、分批写入，一个事务内完成（失败整体回滚，原数据不受影响）。256 MB / 200 万行的 CSV 导入约 10 秒，内存占用几十 MB（见“性能”）。
- **错误行报告**：无法按所选类型解析的取值置空并列出（行号、列、原始值、原因），列数不对的行同样列出；报告有上限（前 200 条）但计数是精确的。
- 上限：单文件默认 1 GB（`INSIGHTDESK_MAX_UPLOAD_MB`），最多 1000 列，单个单元格 100 万字符。

### 2. 数据画像

每个数据集：行数、重复行数；每一列：类型、缺失率、去重数、最小 / 最大 / 均值 / 中位数 / 标准差 / 四分位数、最常见的取值、直方图、离群值个数（1.5 × IQR）、日期范围、文本长度。全部是**精确值**（对每列做一次分组扫描，不抽样）。

数据质量提示：混合类型、导入时被置空的取值、文本列里大部分是数字 / 日期、首尾空白、空字符串、常量列、整列为空、缺失率过高、疑似标识符、重复行。

### 3. 免写代码的探索器

选数据源（数据集、保存的查询或 SQL 工作台里的临时查询）→ 选维度、度量、筛选 → 实时出图。

- **度量**：计数、去重计数、合计、平均、最小、最大、中位数、第 25 / 75 / 90 / 95 / 99 百分位、标准差。分位数采用线性插值（与 numpy 默认、Excel `PERCENTILE.INC` 一致）。
- **时间分组**：日 / 周 / 月 / 季 / 年（每周从周一还是周日开始可在设置里改）。
- **筛选**：按列类型给出运算符（等于、介于、包含、开头是、为空 …），日期支持相对范围（最近 N 天 / 周 / 月、本期、之前 N 期）。
- **Top-N + “其他”**：“其他”一组是用原始行重新聚合的，所以平均值、中位数也是对的。
- **图表**：柱状图（分组 / 堆叠 / 横向）、折线图与面积图（真正的时间轴，缺的日期会留出间隔）、饼图 / 环形图、散点图（超过 3000 点时等间隔抽样）、直方图、热力图、指标卡（可与上一周期对比，带迷你走势线）、表格、透视表。
- 图表带坐标轴、取整的刻度、图例、悬停提示，随容器宽度重新布局，可下载 **SVG / PNG**，数据可导出 CSV / XLSX。
- 配色是一套固定顺序的 8 色分类色板和单色相的顺序色板；指标卡的涨跌用箭头和文字表达，不用红绿色。

### 4. SQL 工作台

结构浏览（点击插入表名 / 列名）、执行（Ctrl / ⌘ + Enter）与分页、`:name` 形式的参数、执行历史、保存查询（带参数类型与默认值）、执行计划、导出 CSV / XLSX / JSON、“结果转图表”，以及“**存为视图**”——计算列、跨数据集关联都通过视图实现，视图之后就像普通数据集一样可以探索和制图。

额外提供三个聚合函数：`median(x)`、`percentile(x, p)`、`stddev(x)`（样本标准差）。

**沙箱规则**（对包括管理员在内的所有人生效）：

1. 查询在**单独的只读连接**上执行：以 `mode=ro` 打开只存放用户数据的 `data.db`，并设置 `query_only`。账号、会话等应用自身的表在另一个文件 `meta.db` 里，这个连接里根本不存在。
2. 首个关键字必须是 `SELECT` / `WITH` / `VALUES` / `EXPLAIN`，一次只能执行一条语句。
3. SQLite 授权回调采用白名单：只放行 SELECT、读取**当前用户有权访问的数据集**、普通函数和递归 CTE。`ATTACH`、`PRAGMA`（包括 `pragma_*` 表值函数）、任何写操作、事务控制、`load_extension`、`sqlite_master`、`dbstat` 一律拒绝。查询视图时，视图底层的每张表同样要检查权限。
4. 可附加数据库数为 0；字符串 / BLOB 上限 50 MB；SQL 长度、表达式深度等都有上限。
5. 进度回调实现超时（默认 15 秒，`INSIGHTDESK_QUERY_TIMEOUT`）；单次最多取回 1 万行 / 20 MB；同时最多执行 8 条查询。

### 5. 仪表盘

- 12 列网格，磁贴可以是图表、指标卡、表格或“类 Markdown”文字（标题、粗体、斜体、列表、代码、链接）。
- 编辑模式：**拖动排序**、**拖动右下角缩放**，每个磁贴上也有对应的按钮（键盘和触屏可用）。
- **仪表盘级筛选器**（下拉、文字包含、日期范围含“最近 7 天”等预设、数值范围）：按列名作用到所有带这一列的磁贴，包括 SQL 来源的图表。
- 自动刷新（30 秒 – 1 小时）。
- **只读分享链接**：随机令牌，数据库里只存它的哈希，可随时撤销或重新生成；打开链接的人无需登录，数据按仪表盘所有者的权限读取。
- **导出为单个 HTML 报告**：样式内联、图表是内联 SVG、不含任何脚本和外部资源，离线可打开；页面和报告都有打印样式（磁贴不跨页）。

### 6. 定时报告与告警

- **定时报告**：每天 / 每周 / 每月的某个时间（带时区，正确处理夏令时），把仪表盘渲染成 HTML 文件存到报告目录，和（或）把 JSON 摘要 POST 到 Webhook。可手动立即执行，保留最近 100 次的记录与文件。
- **阈值告警**：定期执行一条保存的查询，取第一行第一列与阈值比较（如“退款率 > 5%”）。只在状态变化时（触发、恢复、出错）记录并通知，带历史。
- **Webhook**：只接受 `http(s)`、不允许内嵌账号口令；解析主机名后**默认拒绝内网 / 回环 / 链路本地等地址**，并用校验过的 IP 直接连接（防 DNS 重绑定）；不跟随重定向；失败按指数退避重试 3 次，每次尝试都有记录（只记协议和主机，不记完整地址）。

### 7. 管理

用户管理（添加用户时生成一次性显示的临时密码、改角色、停用 / 启用、重置密码）、审计日志、存储占用（含每个数据集的大小）、**备份下载**（SQLite 在线备份接口生成的一致性快照）与**恢复**、系统设置（站点名称、默认语言、默认时区、每周第一天）、Webhook 投递记录。

## 角色与共享

| 角色 | 能做什么 |
|------|----------|
| 查看者 viewer | 查看共享给自己的数据集、图表、仪表盘；用探索器临时分析；导出。不能保存任何东西，不能用 SQL 工作台 |
| 编辑者 editor | 以上全部 + 导入数据、SQL 工作台、保存查询 / 图表 / 仪表盘 / 视图、分享链接、定时报告与告警。只能修改自己创建的对象 |
| 管理员 admin | 以上全部 + 访问和修改所有对象、用户管理、审计、备份恢复、设置 |

数据集、查询、图表、仪表盘各有共享范围：**仅自己** / **所有登录用户** / **编辑者与管理员**。无权访问的对象一律返回 404（不透露它是否存在）。仪表盘共享了但其中某个图表用到的数据集没有共享时，那个磁贴会显示“无权访问”，不会把数据漏出去。

## 语言选择

| 位置 | 方式 |
|------|------|
| 网页界面 | 登录页和顶栏的语言下拉框；选择保存在浏览器 `localStorage` 并同步到账号；首次访问按浏览器语言自动选择（不支持的语言回落到英文） |
| 接口错误 | 按 `Accept-Language`（支持 q 值）返回，未指定时为中文；同时带稳定的 `code` 字段：`{"error": "请先登录", "code": "unauthorized"}` |
| 命令行 | `--lang zh\|ja\|en` > 环境变量 `INSIGHTDESK_LANG` > 系统区域设置（`LC_ALL` / `LANG`）> 中文 |
| 报告 | 网页导出跟随界面语言；定时报告与告警各自设置语言；`insightdesk report --lang` |

数字与日期的写法跟随语言：`12.3M` / `1,234.6万` / `1.2億`，`Jan 5, 2024` / `2024年1月5日`。界面文案在 `insightdesk/static/locales.json`，服务端文案在 `insightdesk/messages.py`；自动化测试检查每个键三种语言齐全、占位符一致、代码里用到的键都存在、没有无人使用的键。

## 命令行

| 命令 | 说明 |
|------|------|
| `serve [--host H] [--port P]` | 启动网页服务（默认 `127.0.0.1:8600`） |
| `import <文件> [--name N] [--mode create\|replace\|append] [--dataset D] [--type 列=类型] [--delimiter] [--encoding] [--sheet] [--header\|--no-header] [--visibility] [--owner]` | 导入文件，打印行数与错误行摘要 |
| `query "<sql>" [--format table\|csv\|json] [--limit N] [--param 名=值]` | 在只读沙箱里执行一条查询 |
| `export <数据集> \| --sql "<sql>" -o 文件 [--format csv\|json\|xlsx]` | 导出数据集或查询结果（格式默认取文件扩展名） |
| `profile <数据集> [--json]` | 打印数据画像与质量提示 |
| `report <仪表盘> -o 文件.html` | 把仪表盘导出成 HTML 报告；有磁贴失败时退出码为 1 |
| `user add <用户名> [--role R] [--password-stdin]`、`user passwd <用户名>`、`user list` | 账号管理；密码从提示或标准输入读取，不出现在命令行参数里 |
| `backup -o 文件.zip`、`restore <文件.zip> --yes` | 备份与恢复 |
| `samples` | 载入示例数据 |
| `version` | 版本号 |

通用选项：`--data-dir`、`--lang`。出错时把本地化的信息写到标准错误并返回 1；用法错误返回 2。

## 配置

全部通过环境变量（启动目录下的 `.env` 会被自动读取，见 [`.env.example`](.env.example)）：

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `INSIGHTDESK_DATA` | `./data` | 数据目录 |
| `INSIGHTDESK_HOST` / `INSIGHTDESK_PORT` | `127.0.0.1` / `8600` | 监听地址与端口 |
| `INSIGHTDESK_ALLOWED_HOSTS` | 监听本机时为 `localhost,127.0.0.1` | 允许的 `Host` 头（防 DNS 重绑定）；经反向代理对外服务时填对外域名 |
| `INSIGHTDESK_SECURE_COOKIE` / `INSIGHTDESK_TRUST_PROXY` | 关 | 位于 HTTPS 反向代理之后时打开 |
| `INSIGHTDESK_SESSION_HOURS` / `INSIGHTDESK_SESSION_IDLE_MINUTES` | `12` / `240` | 会话的绝对有效期与空闲超时 |
| `INSIGHTDESK_MAX_UPLOAD_MB` | `1024` | 上传大小上限 |
| `INSIGHTDESK_QUERY_TIMEOUT` | `15` | 单条查询超时（秒） |
| `INSIGHTDESK_MAX_RESULT_ROWS` / `INSIGHTDESK_MAX_EXPORT_ROWS` | `10000` / `1000000` | SQL 工作台取回行数 / 导出行数上限 |
| `INSIGHTDESK_REPORT_DIR` | 数据目录下的 `reports/` | 定时报告的输出目录 |
| `INSIGHTDESK_WEBHOOK_ALLOW_PRIVATE` | 关 | 允许 Webhook 指向内网 / 本机 |
| `INSIGHTDESK_WEBHOOK_RETRIES` / `INSIGHTDESK_WEBHOOK_BACKOFF` | `3` / `2` | 重试次数与退避基数（秒） |
| `INSIGHTDESK_SCHEDULER` / `INSIGHTDESK_SCHEDULER_TICK` | 开 / `20` | 后台调度与检查间隔（秒） |
| `INSIGHTDESK_ACCESS_LOG` | 开 | 访问日志 |
| `INSIGHTDESK_LANG` | — | 命令行输出语言 |

## 安全设计

| 项 | 实现 |
|----|------|
| 监听 | 默认只绑定 `127.0.0.1`；校验 `Host` 头 |
| 口令 | scrypt（N=16384, r=8, p=1）+ 随机盐，常数时间比较；最短 10 个字符；用户不存在时也做等价计算，登录失败不区分“用户不存在”与“密码错误” |
| 会话 | 服务端会话，Cookie 为 `HttpOnly; SameSite=Strict`（可加 `Secure`）；数据库只存令牌的 SHA-256；每次登录签发新令牌并作废旧的（防会话固定）；绝对过期 + 空闲过期；改密 / 重置密码后其他会话失效；角色与启用状态每次请求从数据库读取，降权、停用立即生效 |
| CSRF | 所有改动状态的请求必须带与会话绑定的 `X-CSRF-Token`；校验 `Origin` 与 `Sec-Fetch-Site`；登录前的接口要求自定义请求头 |
| 登录限流 | 同一 IP + 用户名 5 分钟内失败 5 次即拦截，同一 IP 累计 50 次同样拦截（返回 429 与 `Retry-After`）；修改密码时输错当前密码同样计数 |
| XSS | CSP `default-src 'self'`，没有任何内联脚本与内联样式；前端只用 `textContent` 和 `createElementNS` + `setAttribute`（白名单）写入内容，代码里不出现 `innerHTML`；文字磁贴由服务端解析成语法树再逐节点渲染，链接只允许 `http(s)` / `mailto` |
| SQL | 见上文“沙箱规则”；探索器生成的 SQL 里标识符全部加引号转义、取值全部参数绑定 |
| 上传 | 大小上限；落盘文件名是服务器生成的随机十六进制串，用户给的文件名只用于展示；xlsx 有条目数 / 解压大小 / 压缩比上限（防 zip 炸弹），XML 出现 DOCTYPE 或实体声明直接拒绝 |
| 导出 | CSV 里以 `=` `+` `-` `@`、制表符、回车开头的**文本**单元格加 `'` 前缀（数字不受影响）；XLSX 里字符串一律写成 inlineStr，不生成公式单元格 |
| Webhook | 见上文（防 SSRF） |
| 路径 | 静态文件按启动时扫描的文件名白名单提供；报告文件名由服务器生成并用正则 + 真实路径双重校验；备份恢复只读取压缩包里固定的三个成员，写到服务器自己命名的临时文件 |
| 文件权限 | 数据目录 `0700`，数据库文件 `0600` |
| 日志 | 访问日志只有 时间、方法、路径、状态码、耗时；不含查询串、Cookie、请求体，分享令牌被打码；审计日志不记录任何口令或令牌 |

## API

所有接口返回 JSON（下载除外）；错误形如 `{"error": "本地化文案", "code": "稳定的错误码"}`。除“公开”外都需要登录（会话 Cookie），改动状态的请求还需要 `X-CSRF-Token`（从 `GET /api/me` 获得）。

| 方法 | 路径 | 最低角色 | 说明 |
|------|------|----------|------|
| GET | `/health` | 公开 | 健康检查（探测两个数据库），返回状态、版本、运行时长 |
| GET | `/api/status` | 公开 | 是否需要初始化、是否已登录、站点名称 |
| POST | `/api/setup` | 公开 | 首次运行创建管理员；已有用户后固定返回 403 |
| POST | `/api/login`、`/api/logout` | 公开 / 查看者 | 登录、退出 |
| GET PATCH | `/api/me`；POST `/api/me/password` | 查看者 | 当前用户、改显示名称与语言、改密码 |
| GET | `/api/datasets`、`/api/datasets/:id`、`…/rows`、`…/profile`、`…/export?format=` | 查看者 | 列表、详情、分页预览（可排序）、画像（未缓存时返回 202 + 后台任务）、导出 |
| PATCH DELETE | `/api/datasets/:id` | 编辑者 | 改名称 / 说明 / 共享范围 / 表名；删除 |
| POST PUT | `/api/views`、`/api/views/:id` | 编辑者 | 创建 / 修改 SQL 视图 |
| POST | `/api/uploads?filename=`（请求体即文件）、`/api/uploads/:id/preview`、`…/commit`；DELETE `/api/uploads/:id` | 编辑者 | 上传暂存、预览、提交（返回后台任务） |
| GET | `/api/jobs/:id` | 查看者 | 后台任务的进度与结果（只能看自己的） |
| POST | `/api/samples` | 编辑者 | 载入示例数据 |
| POST | `/api/explore`、`/api/explore/export`、`/api/explore/columns` | 查看者 | 执行图表规格（返回表格数据 + 图表场景）、导出、列清单；规格里直接写 SQL 需要编辑者 |
| POST | `/api/sql/run`、`/api/sql/explain`、`/api/sql/export`；GET DELETE `/api/sql/history` | 编辑者 | SQL 工作台 |
| GET POST PUT DELETE | `/api/queries[/:id]`、`/api/charts[/:id]`；GET `/api/charts/:id/render` | 读：查看者；写：编辑者 | 保存的查询与图表 |
| GET POST PUT DELETE | `/api/dashboards[/:id]`；GET `…/tiles/:tid?f=&w=`、`…/filters/:fid/options`、`…/report?lang=&f=` | 读：查看者；写：编辑者 | 仪表盘、单个磁贴的数据、筛选器候选值、HTML 报告 |
| POST DELETE | `/api/dashboards/:id/share` | 编辑者 | 生成 / 撤销分享链接 |
| GET | `/api/share/:token`、`…/tiles/:tid`、`…/filters/:fid/options` | 公开（凭令牌） | 分享页用的只读接口 |
| GET POST PUT DELETE | `/api/schedules[/:id]`；POST `…/run`；GET `…/runs`；GET `/api/reports/:file` | 编辑者 | 定时报告、立即执行、历史、下载报告 |
| GET POST PUT DELETE | `/api/alerts[/:id]`；POST `…/check`；GET `…/events` | 编辑者 | 告警 |
| POST | `/api/webhooks/test` | 编辑者 | 发送一次测试推送 |
| GET POST PATCH | `/api/admin/users[/:id]`、`…/reset-password` | 管理员 | 用户管理 |
| GET | `/api/admin/audit`、`/api/admin/storage`、`/api/admin/deliveries` | 管理员 | 审计日志、存储占用、Webhook 记录 |
| GET PUT | `/api/admin/settings` | 管理员 | 系统设置 |
| POST | `/api/admin/backup`、`/api/admin/restore` | 管理员 | 下载备份、上传恢复 |

## 部署

**直接运行**

```bash
cp .env.example .env          # 按需修改
python -m insightdesk serve
```

**Docker**

```bash
docker build -t insightdesk .
docker run -d --name insightdesk -p 127.0.0.1:8600:8600 -v insightdesk-data:/data \
  -e INSIGHTDESK_ALLOWED_HOSTS=bi.example.com,localhost,127.0.0.1 insightdesk
```

镜像以非 root 用户（uid 10001）运行，数据在 `/data` 卷，自带 `HEALTHCHECK`。

**运维要点**

- **HTTPS**：服务本身只提供 HTTP。对外提供服务时请放在 Nginx / Caddy 之后终止 TLS，并设置 `INSIGHTDESK_ALLOWED_HOSTS`、`INSIGHTDESK_SECURE_COOKIE=1`、`INSIGHTDESK_TRUST_PROXY=1`。代理需要放宽请求体大小（上传）和读超时（长查询、导出）。
- **优雅停机**：收到 `SIGTERM` / `SIGINT` 后停止接收新连接、停止调度线程，等待处理中的请求和后台任务结束（最长 10 秒）再退出。
- **数据库升级**：`meta.db` 的表结构版本记录在 `PRAGMA user_version`，启动时自动执行尚未应用的迁移（`insightdesk/db.py` 的 `MIGRATIONS`，每一步在事务里执行，失败回滚）；早期版本的库可以原地升级。数据库版本高于程序时拒绝启动。
- **备份**：管理页面或 `insightdesk backup -o x.zip`，可以在服务运行时执行。备份里有口令哈希和全部数据，请妥善保管。
- **多进程**：没有做多实例协调。如果确实要让多个进程共用一个数据目录，只在其中一个进程里开调度（`INSIGHTDESK_SCHEDULER=0`）；登录限流和结果缓存是进程内的。

## 性能

`python scripts/benchmark.py`（生成 200 万行 × 10 列、256 MB 的 CSV；以下是开发机上一次运行的结果，4 核）：

| 步骤 | 耗时 |
|------|------|
| 导入（推断 + 转换 + 写入） | 9.6 秒 |
| 画像（10 列，全部精确值） | 12.1 秒（之后有缓存） |
| 按地区分组：计数 / 合计 / 平均 | 0.6 秒 |
| 按月 × 品类分组：合计 | 1.3 秒 |
| 按品类分组：中位数 + 第 95 百分位 | 2.1 秒 |
| 30 万个客户里取 Top 10 + 其他 | 1.9 秒 |
| SQL 工作台翻到第 100 万行 | 1.0 秒 |
| 7 个磁贴的仪表盘报告（冷缓存 / 热缓存） | 6.4 秒 / 0.04 秒 |

整个过程进程的峰值内存（RSS）约 82 MB。

## 测试

```bash
python -m pytest -q                    # 968 项
node --test tests/e2e.test.js          # 13 项浏览器端到端测试，约 30 秒；需要本机可 require('playwright')，否则自动跳过
python scripts/benchmark.py            # 性能基准（不属于测试套件）
```

如果浏览器策略禁止访问 `file://`，可使用 `INSIGHTDESK_E2E_INLINE_REPORT=1 node --test tests/e2e.test.js`。这会在断网浏览器中直接加载导出的 HTML 内容，保留页面渲染、网络请求和打印断言，跳过本地文件导航。

- `test_infer` / `test_readers` / `test_xlsx` / `test_importer`：类型推断与各种刁钻的文件——参差不齐的行、引号里的换行、重名 / 空名 / 超长列名、SQL 关键字和 emoji 当列名、5000 列、混合编码、千分位与货币符号、Excel 序列日期与 1900 闰年 bug、zip 炸弹与 XML 实体攻击、导入失败的回滚。
- `test_profile` / `test_query`：画像与每一种聚合都和**独立的纯 Python 计算**在随机数据上逐项对照；分位数定义、周边界、相对日期、Top-N“其他”的重新聚合。
- `test_charts`：刻度的性质（单调、覆盖数据、步长是 1/2/5×10^k）、极端数据（空、常数、负数、1e300、NaN）下 SVG 里不出现 NaN / Infinity、文字转义。
- `test_sandbox`：ATTACH、PRAGMA、各种写语句、读 `users` / `sessions` / `sqlite_master`、`load_extension`、递归 CTE 炸弹、三表笛卡尔积触发超时、内存炸弹。
- `test_api_auth`：**每个接口 × {匿名、查看者、编辑者、管理员、只持有分享令牌}** 的权限矩阵，对象级权限，CSRF，会话固定与过期，登录限流，安全响应头，访问日志。
- `test_api_flow` / `test_scheduler` / `test_db` / `test_cli`：完整的接口流程、公式注入、Webhook 的 SSRF 防护、夏令时切换日的调度、从早期表结构迁移、备份恢复、命令行的三语输出。
- `test_fuzz`：固定种子的模糊测试——随机图表规格、随机损坏的文件、随机请求体，只允许得到业务错误，不允许 500。换种子：`INSIGHTDESK_FUZZ_SEED=7 python -m pytest tests/test_fuzz.py`。
- `test_i18n`：三语完整性。
- `e2e.test.js`：首次初始化、三语切换、CSV / xlsx 导入、画像、探索器里逐个做出每种图表（断言 SVG 里的图元数量且没有 NaN）、SQL 工作台、搭建仪表盘（拖动排序与缩放）、筛选、分享链接在全新的浏览器上下文里只读打开、导出的报告断网可打开且没有控制台错误、查看者不能编辑、在数据集名 / 列名 / 单元格 / 图表标题 / 仪表盘文字里放 XSS 载荷（断言没有执行、没有 CSP 违规）、375px 布局。

## 目录结构

```
insightdesk/
  infer.py      类型推断与取值解析          readers.py   CSV / JSON 读取、编码与方言识别
  xlsx.py       xlsx 读取与写出             importer.py  上传暂存、预览、导入
  db.py         迁移与自定义聚合函数        app.py       应用上下文、读写锁、缓存、后台任务
  auth.py       口令、会话、限流、权限      sandbox.py   SQL 沙箱
  datasets.py   数据集与视图                profile.py   数据画像
  query.py      探索器 → SQL                explore.py   图表规格的执行
  charts.py     图表引擎（场景 → SVG）      markdown.py  文字磁贴的解析
  dashboards.py 查询 / 图表 / 仪表盘 / 分享  report.py    HTML 报告
  scheduler.py  定时报告与告警              webhook.py   Webhook 投递
  export.py     CSV / JSON / XLSX 导出      backup.py    备份与恢复
  server.py     HTTP 层                     api.py       REST 接口
  cli.py        命令行                      i18n.py / messages.py  三语文案与本地化格式
  samples.py    示例数据                    static/      前端（原生 JS，无依赖）
```

图表只有一套实现：服务端把查询结果变成“场景”（矩形、线、路径、圆、文字的坐标列表），浏览器按白名单把它画成 SVG，报告则由服务端直接序列化成 SVG 文本——所以网页上看到的和报告里的完全一致。

## 局限

- **单机、单进程**：SQLite + 进程内的限流、缓存、后台任务表，不支持横向扩展；后台任务（导入、画像）在进程重启后丢失，需要重新发起。同一时间只有一个导入在写数据。
- **数据规模**：在几百万行上工作良好；上亿行会很慢——没有列式存储，也不自动建索引。画像是精确计算，高基数的宽表要等一会儿；数值列的去重值会全部留在内存里算分位数（纯整数或纯浮点列每个不同取值使用 16 字节存放数值和次数，另有数组预留空间。混合数值类型会额外占用内存）。
- **SQL 沙箱的边界**：超时和长度上限能挡住失控的查询，但没有按用户限制内存或临时磁盘占用；一条在超时前就把排序临时文件写得很大的查询仍然可能短暂占用磁盘。
- **类型推断只看前 5000 行**：之后出现的不合类型的取值会被置空并报告（不会中断导入），需要时请在预览里把该列改成文本。单个字母的 `y` / `n` / `t` / `f` 会被当成布尔值。不识别以逗号作小数点的欧洲写法；`1/2/2024` 无法判断顺序时按 月/日 处理。
- **日期时间不带时区**：带偏移的值换算成 UTC 后存储，秒以下的精度被丢弃；相对日期（“今天”“本月”）按设置里的默认时区计算，不能按用户设置。
- **Excel**：不支持 `.xls`、加密文件；公式取文件里缓存的结果，没有缓存值的公式单元格为空；合并单元格只有左上角有值；1900 年 3 月 1 日之前的日期按 openpyxl 的方式处理（序列号 60 映射到 2 月 28 日）。
- **图表**：没有双轴、地图、漏斗等类型；每张图最多 12 个系列（热力图 60 行）、2000 个分类；散点图只给前三个分组上色，其余归入“其他”；只有浅色主题；提示框依赖鼠标悬停，触屏上请用“数据表”按钮看数值。文字宽度是估算的，极端字体下标签可能略有重叠。
- **仪表盘**：网格是“按顺序排列 + 宽高”，不是自由定位；筛选器按列名匹配，不同数据集里同名但含义不同的列会被一起过滤；分享链接的明文只在创建时显示一次。
- **权限模型**：只有三个固定角色和三档共享范围，没有用户组、行级 / 列级权限；分享链接和定时报告以所有者的权限读数据，所有者被停用后它们随之失效。用户不能被删除，只能停用。
- **没有邮件、单点登录、双因素认证**；忘记密码只能由管理员（或命令行）重置；临时密码不会强制首次登录后修改。
- **限流只覆盖登录与改密**；上传没有按用户的配额，只有单文件大小上限——面向不可信用户开放时请在反向代理层补上。
- **恢复备份**会替换全部数据并使所有人掉线；恢复期间服务短暂不可用。
- **未验证的部分**：`Dockerfile` 没有在本仓库里实际构建过；只在 Linux + Python 3.13 + SQLite 3.53 + Chromium 上测试过（代码按 3.10 的语法写，但没有在 3.10–3.12、macOS、Windows、Firefox、Safari 上跑过）；Webhook 的 HTTPS 路径（证书校验 + 固定 IP）没有对真实的外部服务测试过；经 HTTP 接口上传并导入过 169 MB / 150 万行的 CSV（上传 0.1 秒、导入 5 秒），但没有用真实浏览器上传过这么大的文件；自动刷新只有代码，没有自动化测试覆盖。
- 命令行里 argparse 自己生成的少数错误提示（如“invalid choice”）仍是英文。
