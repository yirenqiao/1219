# FlowForge — 工作流调度与任务编排平台

一个紧凑版的 Airflow / Jenkins：用 JSON 文件描述由若干任务组成的工作流（DAG），按 cron 定时或手动触发，并行执行、失败重试、超时终止，实时查看状态和日志。只用 Go 标准库写成（`go.mod` 里没有任何 `require`），编译出来是**一个二进制文件**，网页界面和时区数据都内嵌其中；不需要数据库，运行记录和日志就是数据目录里的普通文件。命令行、接口错误信息和网页界面都支持 **中文 / 日本語 / English**。

需要 Go 1.24+ 才能编译；运行在 Linux 上（macOS、FreeBSD 可以编译运行，但崩溃后清理遗留进程的功能只在 Linux 上有；不支持 Windows）。

## 快速开始

```bash
make build                                  # 或：go build -o flowforge .
./flowforge server --workflows examples     # 启动，默认 http://127.0.0.1:3500
```

首次启动会生成访问令牌并**打印一次**，同时保存在 `data/token`（权限 0600）。用浏览器打开 <http://127.0.0.1:3500>，粘贴令牌登录；之后可以在“工作流”页触发 `flaky-retry`，看任务图实时变色、日志滚动输出。

不启动服务也能用：

```bash
./flowforge validate examples                                   # 校验工作流文件
./flowforge run examples/etl-daily.json -p rows=500             # 在前台本地执行一个工作流（适合 CI）
./flowforge cron '*/15 9-17 * * mon-fri' --tz Asia/Tokyo -n 5   # 解释 cron 表达式并列出接下来的触发时间
```

`examples/` 里有 4 个在普通 Linux 机器上可以直接运行的示例：

| 文件 | 演示内容 |
|------|----------|
| `etl-daily.json` | 抽取 → 校验 → 两路并行转换 → 汇总报表 → 无论成败都清理（依赖、并行、上游输出引用、`always`） |
| `backup-with-cleanup.json` | 打包、校验、只保留最近 N 份；失败时删除半成品（`on_failure`、`queue` 并发策略） |
| `http-healthcheck.json` | `http` 任务探测接口，核对响应，失败时告警（默认探测 FlowForge 自己的健康检查接口） |
| `flaky-retry.json` | 前两次必定失败的任务（指数退避重试）、任务超时、并行度限制 |

## 工作流文件

工作流目录（默认 `./workflows`）里每个 `.json` 文件是一个工作流。服务每 2 秒检查一次目录，**修改后自动生效，不需要重启**：

- 已经在跑的运行按触发时的定义跑完（每次运行都保存了一份定义快照），新的运行才使用新定义；删除文件也不影响进行中的运行和历史记录。
- 文件有错误时，界面、`flowforge list` 和服务日志里会给出具体到字段的本地化错误，其他文件不受影响；如果这个文件之前有过有效的版本，**上一个有效版本继续生效**（改错一个字符不会让线上的调度消失）。
- 不认识的字段会报错而不是被悄悄忽略；一次会列出全部问题，而不是只报第一个。

```json
{
  "id": "etl-daily",
  "name": "每日销售数据 ETL",
  "description": "……",
  "schedule": "30 2 * * *",
  "timezone": "Asia/Shanghai",
  "concurrency": "skip",
  "max_parallel": 2,
  "timeout": "10m",
  "catchup": true,
  "params": [
    { "name": "date", "default": "", "description": "业务日期", "required": false }
  ],
  "env": { "WORK": "/tmp/etl-{{run.id}}" },
  "tasks": [
    { "id": "extract", "command": "./extract.sh \"$FF_PARAM_DATE\"", "timeout": "2m" },
    { "id": "load", "depends_on": ["extract"], "retries": 2, "retry_delay": "5s",
      "command": "./load.sh {{tasks.extract.output | quote}}" },
    { "id": "notify", "type": "http", "depends_on": ["load"], "when": "always",
      "method": "POST", "url": "https://hooks.example.com/etl",
      "headers": { "Content-Type": "application/json" },
      "body": "{\"status\": \"{{tasks.load.status}}\"}" }
  ]
}
```

### 工作流字段

| 字段 | 默认值 | 说明 |
|------|--------|------|
| `id` | 必填 | 字母、数字、`_`、`-`，以字母或数字开头，最长 64 个字符；目录内唯一 |
| `name` / `description` | `id` / 空 | 显示用 |
| `schedule` | 无（仅手动触发） | 5 字段 cron 表达式，见下文 |
| `timezone` | 服务器本机时区 | IANA 时区名，如 `Asia/Tokyo`；cron 按这个时区的挂钟时间计算 |
| `params` | 无 | 运行参数：`name`（字母数字下划线）、`default`、`description`、`required`。定时触发使用默认值，所以有 `schedule` 时必填参数必须有默认值 |
| `env` | 无 | 所有 shell 任务共用的环境变量，值可以用模板（但不能引用任务结果） |
| `max_parallel` | 4 | 一次运行内同时执行的任务数上限（1–256）。等待重试的任务也占一个名额 |
| `concurrency` | `allow` | 上一次运行未结束时新的触发怎么办：`allow` 并行运行；`skip` 跳过（手动触发返回 409）；`queue` 排队，逐个执行 |
| `timeout` | 不限 | 整个运行的超时。到时终止所有任务进程，运行状态为 `timeout` |
| `catchup` | `true` | 服务停机期间错过的调度是否补跑（最多一次），见“调度语义” |
| `tasks` | 必填 | 至少 1 个，最多 500 个 |

### 任务字段

| 字段 | 默认值 | 说明 |
|------|--------|------|
| `id` | 必填 | 规则同工作流 id，工作流内唯一 |
| `name` | 空 | 显示用 |
| `type` | `shell` | `shell` 或 `http` |
| `depends_on` | 无 | 上游任务 id 列表。未知的 id、自依赖、循环依赖都会在加载时报错（循环会给出完整路径，如 `a → b → c → a`） |
| `when` | `on_success` | `on_success`：上游全部成功才执行；`on_failure`：上游有失败时才执行（清理、告警）；`always`：上游结束后总是执行 |
| `retries` | 0 | 失败后的重试次数（0–20）。超时也会重试；模板错误这类确定性失败不重试 |
| `retry_delay` / `retry_backoff` / `retry_max_delay` | `1s` / `2` / `5m` | 第 n 次重试前等待 `retry_delay × retry_backoff^(n-1)`，不超过 `retry_max_delay` |
| `timeout` | shell 不限；http `30s` | 单次尝试的超时 |
| `command` | shell 必填 | 用 `sh -c` 执行，在独立的进程组里 |
| `dir` | 工作流文件所在目录 | 工作目录；相对路径以工作流文件所在目录为准 |
| `env` | 无 | 该任务的环境变量，覆盖全局的同名变量 |
| `method` / `url` | `GET` / http 必填 | `GET` `POST` `PUT` `PATCH` `DELETE` `HEAD`；只允许 http / https |
| `headers` / `body` | 无 | 请求头与请求体 |
| `expect_status` | 任意 2xx | 一个状态码或状态码数组 |

时长写作 `"30s"`、`"5m"`、`"1h30m"`、`"7d"`，或以秒为单位的数字，最长 7 天。

### 任务如何执行

- **shell 任务**：`sh -c <command>`，标准输出和标准错误都进日志。任务的 **output** 是标准输出的最后一个非空行（最多 4096 字节，去掉控制字符），下游可以引用。退出码非 0、被信号终止都算失败。
- **进程组**：每次尝试在自己的进程组里运行。超时或取消时先向**整个进程组**发 `SIGTERM`，等待 `--kill-grace`（默认 5 秒）后发 `SIGKILL`，子进程、孙进程一并终止。命令正常结束后，组里残留的后台进程同样会被清理——任务不能用来启动常驻进程。
- **http 任务**：output 是响应体的最后一个非空行；`{{tasks.x.exit_code}}` 是 HTTP 状态码。最多跟随 5 次重定向；响应体最多读取 1 MB，其中前 64 KB 写入日志。
- **环境变量**：继承服务进程的环境（**去掉 `FLOWFORGE_TOKEN`**），再加上 `env`，以及：

  | 变量 | 内容 |
  |------|------|
  | `FF_PARAM_<参数名大写>` | 运行参数 |
  | `FF_OUTPUT_<任务 id 大写，- 换成 _>` | 每个上游任务的 output |
  | `FLOWFORGE_RUN_ID` `FLOWFORGE_WORKFLOW_ID` `FLOWFORGE_TASK_ID` `FLOWFORGE_ATTEMPT` | 当前运行、工作流、任务和第几次尝试 |

- **跳过的传播**：上游失败（或因上游失败被跳过）时，`on_success` 的下游被跳过；`on_failure` 任务因为上游都成功而没有执行时，依赖它的下游同样被跳过，但不算失败。只要有任务失败或超时，整个运行就是 `failed`——清理任务成功不会把它变成成功。
- **日志**：每个任务一个文件，默认上限 10 MB（`--log-max-bytes`），超出后继续读走输出但不再保存，并在日志末尾写一行说明。

### 模板

`command`、`dir`、`env`、`url`、`headers`、`body` 里可以使用：

| 写法 | 含义 |
|------|------|
| `{{params.NAME}}` | 运行参数 |
| `{{tasks.ID.output}}` / `.status` / `.exit_code` | 上游任务的输出、状态、退出码（必须是直接或间接的上游，否则加载时报错） |
| `{{run.id}}` `{{run.workflow_id}}` `{{run.task_id}}` `{{run.attempt}}` `{{run.trigger}}` | 运行信息 |
| `{{run.scheduled_at}}` `{{run.date}}` | 计划时间（RFC 3339）和日期（`YYYY-MM-DD`），按工作流时区；手动触发时是触发时间 |
| `{{… \| quote}}` | 把值变成 shell 的单引号字面量 |
| `\{{` | 字面的 `{{`（例如 `docker ps --format '\{{.Names}}'`） |

引用未声明的参数、不存在的任务、不是上游的任务，都会在**加载时**报错并指出字段位置。模板只渲染一遍，参数值里的 `{{…}}` 不会被再次展开。

> **注意命令注入**：`{{params.x}}` 和 `{{tasks.x.output}}` 是原样拼进 shell 命令的。如果值可能来自不可信的来源（接口传入的参数、HTTP 响应），请改用环境变量 `"$FF_PARAM_X"` / `"$FF_OUTPUT_X"`，或加上 `| quote`。`flowforge validate` 和工作流详情页会对未加引号的引用给出提示。

## cron 语法

```
分(0-59)  时(0-23)  日(1-31)  月(1-12 或 jan-dec)  周(0-7 或 sun-sat，0 和 7 都是周日)
```

每个字段支持 `*`、列表 `1,15`、范围 `9-17`、步长 `*/5`、`10-50/10`、`5/20`（从 5 到最大值，步长 20）；另有 `@hourly` `@daily`（`@midnight`）`@weekly` `@monthly` `@yearly`（`@annually`）。永远不会触发的表达式（如 `0 0 30 2 *`）在加载时报错。

语义与 Vixie cron 一致：

- **日与周**：两个字段都不以 `*` 开头时，满足**任意一个**就触发（`0 0 13 * 5` = 每月 13 日，以及每个周五）；否则两个都要满足（`0 0 */2 * 1` = 奇数日且是周一）。
- **夏令时**：小时字段以 `*` 开头的任务完全按真实时间计算（被跳过的一小时不触发，重复的一小时触发两次，间隔始终均匀）。固定钟点的任务每个日历日恰好触发一次：落在被跳过的区间里就顺延到跳变之后（纽约 3 月的 `30 2 * * *` 当天在 03:30 触发），落在重复区间里只在第一次触发。

不确定时用 `flowforge cron '<表达式>' --tz <时区>` 看一下。

### 调度语义

- 调度器每秒检查一次，到点触发（标记为“定时”）。在保存调度时间时一并记录待入队标记，入队后清除。若中途退出，重启后按工作流和计划时间查找已持久化的运行记录，避免重复创建。队列满或存储暂时失败时，保留该时刻并每 10 秒重试。并发策略要求跳过时不会重试。去重以保留的运行记录为准，已经开始但中断的运行仍按原有恢复规则处理。
- **停机补跑**：服务停机期间错过的调度**不会逐个重放**；重启后只补跑最近错过的那一次（标记为“补跑”，`scheduled_at` 是它原本的时间）。工作流设 `"catchup": false`，或启动时加 `--no-catchup`，则完全不补。
- **暂停 / 恢复**：按工作流暂停定时调度（手动触发不受影响），状态持久化；恢复后不补跑暂停期间错过的调度。
- 修改 `schedule` 或 `timezone`、文件删除后重新出现，都从当前时间重新开始计算，不补跑。
- **时钟跳变**：时钟回拨时，已经触发过的时刻不会重复触发（等时间追上后继续）；回退超过 2 小时则认为之前的时钟是错的，从当前时间重新开始。时钟向前跳按“停机”处理，最多补跑一次。

## 命令行

```
flowforge [--lang zh|ja|en] <命令> [选项]
```

| 命令 | 说明 |
|------|------|
| `server` | 启动调度服务、REST API 和网页界面 |
| `validate <file\|dir>...` | 校验工作流文件；全部有效返回 0，否则返回 1（警告不影响退出码） |
| `run <file> [-p k=v]... [--kill-grace D]` | 在前台本地执行一个工作流：不需要服务端、不写数据目录，任务输出带 `[任务]` 前缀实时打印。退出码：0 成功，1 失败或超时，2 文件无效或用法错误，130 被 Ctrl-C 取消 |
| `cron <expr> [-n N] [--tz ZONE]` | 解释表达式并列出接下来 N 次触发时间 |
| `list` | 列出服务端的工作流（及加载失败的文件） |
| `trigger <workflow> [-p k=v]... [--wait]` | 触发一次运行；`--wait` 等到结束，成功返回 0，否则返回 1 |
| `runs [--workflow ID] [--status S] [--limit N]` | 列出运行记录 |
| `logs <run> [task] [-f]` | 查看日志；不指定任务时输出整个运行（每行带任务前缀）；`-f` 持续跟随直到结束 |
| `cancel <run>` / `retry <run>` | 取消运行 / 重试其中未成功的任务 |
| `version` / `help` | 版本 / 帮助 |

`list`、`trigger` 等客户端命令的服务地址取自 `--server` 或 `FLOWFORGE_URL`（默认 `http://127.0.0.1:3500`）；令牌依次取自 `FLOWFORGE_TOKEN`、`--token-file`、`<数据目录>/token`（数据目录由 `--data` 或 `FLOWFORGE_DATA` 指定，默认 `./data`）。

### `server` 的选项

| 选项 | 环境变量 | 默认值 | 说明 |
|------|----------|--------|------|
| `--addr` | `FLOWFORGE_ADDR` | `127.0.0.1:3500` | 监听地址 |
| `--workflows` | `FLOWFORGE_WORKFLOWS` | `./workflows` | 工作流目录 |
| `--data` | `FLOWFORGE_DATA` | `./data` | 数据目录（同一时间只能被一个服务进程使用） |
| — | `FLOWFORGE_TOKEN` | 自动生成 | 访问令牌，至少 16 个字符。只能通过环境变量设置，避免出现在进程列表里 |
| `--allowed-hosts` | `FLOWFORGE_ALLOWED_HOSTS` | 无 | 允许用来访问的域名，逗号分隔 |
| `--max-active-runs` | `FLOWFORGE_MAX_ACTIVE_RUNS` | 32 | 同时执行的运行数，超出的排队（排队上限 1000，再多返回 429） |
| `--log-max-bytes` | `FLOWFORGE_LOG_MAX_BYTES` | `10MB` | 单个任务日志的上限 |
| `--retention-runs` | `FLOWFORGE_RETENTION_RUNS` | 200 | 每个工作流保留的已结束运行数，0 不限 |
| `--retention-age` | `FLOWFORGE_RETENTION_AGE` | `30d` | 已结束运行的最长保留时间，0 不限 |
| `--kill-grace` | `FLOWFORGE_KILL_GRACE` | `5s` | `SIGTERM` 与 `SIGKILL` 之间的等待 |
| `--shutdown-grace` | `FLOWFORGE_SHUTDOWN_GRACE` | `30s` | 停机时等待运行中任务的时间 |
| `--reload-interval` | `FLOWFORGE_RELOAD_INTERVAL` | `2s` | 检查工作流目录的间隔 |
| `--no-catchup` | `FLOWFORGE_CATCHUP=false` | 补跑 | 不补跑停机期间错过的调度 |
| `--no-access-log` | `FLOWFORGE_ACCESS_LOG=false` | 输出 | 不输出访问日志 |

优先级：命令行 > 环境变量 > 当前目录下的 `.env` > 默认值。示例见 [`.env.example`](.env.example)。

## 语言选择

| 位置 | 方式 |
|------|------|
| 命令行 | `--lang zh\|ja\|en`（可写在命令前后）→ 环境变量 `FLOWFORGE_LANG` → 系统语言（`LC_ALL` / `LC_MESSAGES` / `LANG`）→ 默认中文 |
| 网页界面 | 登录页和顶栏的语言下拉框，选择保存在浏览器里；首次访问按浏览器语言，不支持的语言回退到英文 |
| 接口 | 按请求头 `Accept-Language`（支持 q 值）返回对应语言的 `error`；未指定时使用服务端的语言。`code` 字段是稳定的机器可读错误码，不随语言变化 |
| 任务日志里 `[flowforge]` 开头的说明行 | 服务端启动时的语言（日志是落盘的文件，不随查看者变化） |

后端文案在 `internal/i18n/catalog_*.go`，界面文案在 `web/static/i18n.js`，格式都是 键 → `[中文, 日本語, English]`。测试会检查每个键三种语言齐全、占位符一致，以及代码里用到的键都存在。

## REST API

除 `GET /api/health` 和静态界面外，所有接口都需要 `Authorization: Bearer <令牌>`。响应是 JSON；错误形如 `{"error": "本地化文案", "code": "稳定的错误码"}`。带请求体的 `POST` 必须是 `Content-Type: application/json`，上限 1 MB。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/health` | 公开。`{"status":"ok"}`；数据目录最近有读写错误时为 `degraded` |
| GET | `/api/version` | 版本、运行时长 |
| GET | `/api/stats` | 工作流与运行的计数、24 小时 / 7 天成功率、最近 14 天每日结果、即将到来的调度 |
| GET | `/api/workflows` | 工作流列表（含下次运行时间、最近一次运行、是否暂停）和加载失败的文件 `errors` |
| GET | `/api/workflows/:id` | 详情：任务定义、参数、接下来 5 次调度、cron 的文字说明、安全提示 `warnings` |
| POST | `/api/workflows/validate` | 请求体是一份工作流 JSON；返回 `valid`、`issues`、`warnings`，不保存 |
| POST | `/api/workflows/:id/pause` `/resume` | 暂停 / 恢复定时调度 |
| POST | `/api/workflows/:id/trigger` | 触发。请求体可省略，或 `{"params": {"名称": 字符串\|数字\|布尔}}`。返回 201 和 `run`；`skip` 策略下已有运行时返回 409 `run_skipped` |
| GET | `/api/runs` | 运行列表，按创建时间倒序。参数：`workflow`、`status`（可逗号分隔多个）、`trigger`、`q`（匹配运行 id 或工作流）、`limit`（1–200，默认 50）、`offset`。返回 `runs`、`total` |
| GET | `/api/runs/:id` | 运行详情：每个任务的状态、尝试次数、耗时、输出、错误、日志大小 |
| POST | `/api/runs/:id/cancel` | 取消（202）。排队中的直接取消，执行中的终止进程组；已结束返回 409 |
| POST | `/api/runs/:id/retry` | 重试失败的任务：新建一次运行，已成功的任务沿用原结果不再执行，使用原运行的定义快照和参数 |
| GET | `/api/runs/:id/tasks/:task/log` | 日志的原始字节（`text/plain`）。`offset`（负数表示从末尾往前）、`limit`（默认 1 MB，最大 4 MB）；`download=1` 下载完整日志。响应头 `X-Log-Start` `X-Log-Next` `X-Log-Size` `X-Log-Complete` `X-Log-Truncated` |
| GET | `/api/runs/:id/tasks/:task/log/stream` | SSE 实时日志：`start` → 若干 `chunk {offset, next, text}` → `end`。`offset` 同上 |
| GET | `/api/events` | SSE 事件流：`run`（运行的完整状态，每次变化推送；短时间内的多次变化会合并成最新的一份）、`workflows`（定义或暂停状态变化）、`resync`（有事件被丢弃，请重新拉取）。`?run=<id>` 只订阅一次运行 |

运行状态：`queued` `running` `success` `failed` `timeout` `cancelled` `interrupted`；任务状态另有 `pending` `retrying` `skipped`。SSE 连接上限 64 条，超出返回 429。

浏览器里的 `EventSource` 无法带请求头，所以界面用 `fetch` 流式读取 SSE，令牌始终在 `Authorization` 头里，不会出现在 URL 中。

## 网页界面

- **登录**：输入令牌；可选“在这台设备上记住”（否则关闭标签页即退出）。
- **仪表盘**：工作流数、正在运行 / 排队、24 小时与 7 天成功率、最近的运行、最近 14 天结果柱状图、即将到来的调度、加载失败的文件。
- **工作流**：列表（搜索、按定时 / 暂停 / 最近未成功筛选）、触发（对话框里填写参数）、暂停 / 恢复；详情页有任务依赖图（分层布局的 SVG，按最近一次运行的状态着色）、配置、任务定义、最近的运行。
- **运行记录**：按工作流、状态、触发方式筛选，搜索，分页，筛选条件保存在地址里。
- **运行详情**：任务图和任务表实时更新；点击节点或按钮查看该任务的日志；取消运行、重试失败的任务。
- **日志查看器**：实时输出、自动滚动（向上滚动自动关闭）、加载更早的内容、下载完整日志。打开时只加载末尾 256 KB，窗口内最多保留约 200 万个字符，所以几十 MB 的日志也不会拖垮页面。ANSI 颜色等转义序列会被去掉。
- 实时连接断开时顶部出现提示并自动重连，期间退回到轮询；375px 宽度可用；全部操作可以用键盘完成（任务图的节点可以 Tab 聚焦、Enter 选中）；跟随系统的深色模式。
- 调度时间按工作流声明的时区显示并标注时区名，其他时间按浏览器时区显示。

## 安全模型

FlowForge 的职责就是执行 shell 命令，所以**能访问接口的人等于能以服务进程的身份执行工作流里的命令**。

| 项 | 实现 |
|----|------|
| 监听地址 | 默认 `127.0.0.1`。监听非本机地址时必须由运维人员通过 `FLOWFORGE_TOKEN` 显式设置令牌（≥16 个字符），否则**拒绝启动**——数据目录里已有自动生成的令牌也不行 |
| 令牌 | 自动生成的是 256 位随机数，保存为 0600 的文件，只在首次启动时打印。比较的是两边的 SHA-256 摘要（常数时间，不泄露长度）。同一来源地址每分钟错 20 次后封禁一分钟（期间正确的令牌也不放行，否则可借此判断是否猜中） |
| 鉴权范围 | 除健康检查和静态文件外的每个接口，包括两个 SSE 接口；令牌只接受 `Authorization` 头，不接受查询串 |
| DNS 重绑定 | 校验 `Host` 头：只接受 IP 字面量、`localhost` 和 `--allowed-hosts` 列出的域名，其余返回 403 |
| 跨站请求 | 不使用 Cookie，不返回任何 CORS 头；带请求体的请求必须是 `application/json` |
| XSS | 界面只用 `textContent` 和文本节点写入内容，全文件没有 `innerHTML`；CSP `default-src 'self'`，没有内联脚本、内联样式和外部资源；日志以 `text/plain` + `nosniff` 返回 |
| 路径穿越 | 工作流 id、任务 id、运行 id 都必须匹配 `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`，才会被用来拼路径；静态文件只从内嵌的固定列表里取 |
| 请求限制 | 请求体 1 MB、请求头 64 KB、读请求头 10 秒超时、SSE 64 条；畸形请求返回 4xx，不影响进程 |
| 访问日志 | 标准输出，一行一个 JSON：时间、方法、路径、状态码、字节数、耗时、来源地址。不记录查询串、请求头、令牌和请求体 |
| 任务环境 | 任务进程的环境变量里去掉了 `FLOWFORGE_TOKEN` |
| 数据目录 | 目录 0700、文件 0600；错误响应不包含服务器路径（细节只写入服务端日志） |
| 命令注入 | 见上文“模板”一节的提示：不可信的值用环境变量或 `\| quote` 传递 |

**没有做的**：没有 TLS（放在反向代理之后）、只有一个令牌没有用户和角色、没有审计日志、任务没有沙箱——任务与服务是同一个系统用户，可以读到数据目录里的令牌文件。详见“局限”。

## 部署

**直接运行**

```bash
make build
cp .env.example .env        # 按需修改
./flowforge server
```

数据目录的结构：

```
data/token                               访问令牌
data/scheduler.json                      暂停状态与调度游标
data/runs/<工作流>/<运行>/run.json         运行与任务状态
data/runs/<工作流>/<运行>/definition.json  触发时的定义快照
data/runs/<工作流>/<运行>/logs/<任务>.log   任务日志
```

备份就是复制这个目录。状态文件都是“写临时文件再改名”，读者不会看到写了一半的内容。

**Docker**

```bash
docker build -t flowforge .
docker run -d --name flowforge -p 127.0.0.1:3500:3500 \
  -e FLOWFORGE_TOKEN="$(openssl rand -hex 32)" \
  -v flowforge-data:/data -v "$PWD/workflows:/workflows:ro" flowforge
```

镜像是多阶段构建，以非 root 用户运行，`tini` 作 1 号进程（转发信号、回收孤儿进程），带 `HEALTHCHECK`。任务在容器里执行，需要的工具（数据库客户端等）请自行加进镜像。

**运维要点**

- **优雅停机**：收到 `SIGTERM` / `SIGINT` 后停止调度和接受新的触发（接口返回 503），等待运行中的任务最多 `--shutdown-grace`，之后中断它们（状态为 `interrupted`），保存状态后退出。再发一次信号立即中断。
- **崩溃恢复**：服务被 `kill -9` 或宕机后重启，上次没结束的运行标记为 `interrupted`，可以在界面上“重试失败的任务”。Linux 上还会清理上次遗留的任务进程组（只有确认进程带着对应运行的标记时才会发信号，不会误杀进程号被复用的无关进程）。损坏的状态文件会被隔离（改名为 `.corrupt-*`）而不是让启动失败。
- **反向代理**：对 `/api/events` 和 `…/log/stream` 关闭响应缓冲（服务端已发送 `X-Accel-Buffering: no`）并放宽读超时；通过域名访问时设置 `--allowed-hosts`。
- **磁盘写满**：任务照常执行、日志被丢弃，触发新的运行返回 500，`/api/health` 变为 `degraded`，界面上有提示；腾出空间后自动恢复。
- **保留策略**：每次运行结束后和每小时清理一次，只删除已结束的运行。

## 开发与测试

```bash
make lint         # go vet + gofmt 检查
make test         # go test -race ./...（单元测试 + 集成测试）
make test-short   # 跳过 1 GB 输出、编译二进制的集成测试等耗时用例
make e2e          # 浏览器端到端测试：node --test test/e2e.test.js
```

代码结构：

| 包 | 职责 |
|----|------|
| `internal/cron` | cron 解析、下一次触发时间（含夏令时）、文字说明 |
| `internal/workflow` | 工作流文件的解析与校验（DAG、模板）、模板渲染、目录热加载 |
| `internal/store` | 文件持久化：运行状态的原子写入、日志（带上限）、保留策略、损坏文件隔离 |
| `internal/engine` | 执行器（并行调度、重试、超时、取消、进程组）、运行管理（并发策略、排队、重试失败任务、崩溃恢复）、事件总线 |
| `internal/scheduler` | cron 调度、暂停 / 恢复、补跑、时钟跳变处理 |
| `internal/server` | REST API、SSE、鉴权与各项防护、内嵌的静态文件 |
| `internal/cli` | 命令行（服务端与客户端命令） |
| `internal/i18n` | 三语文案、语言协商、可本地化的错误 |
| `web/static` | 单页前端（原生 JS，无构建步骤） |

测试覆盖的重点：

- **cron**：与逐分钟暴力枚举对比的性质测试（8 个时区，含夏令时和半小时偏移）、纽约与柏林的春秋两次切换、2 月 29 日（含跨 2100 年）、日与周的“或 / 且”语义、各种非法表达式。
- **工作流**：每个字段填入十几种错误类型的值、循环依赖路径、模板引用检查、热加载与“沿用上一个有效版本”；两个模糊测试（`FuzzParse`、`FuzzRender`）。
- **引擎**：并行度上限确实被遵守、指数退避、超时杀掉孙进程和忽略 `SIGTERM` 的进程、运行中取消、条件与跳过传播、1 GB 输出、二进制 / 超长行输出、逃出进程组的后台进程、500 个并发触发、运行途中修改 / 删除定义、多次运行后没有协程 / 文件描述符 / 僵尸进程泄漏。
- **存储**：截断与乱码的状态文件、`/dev/full` 模拟磁盘写满、并发读写的原子性、保留策略。
- **调度器**：用假时钟验证准点触发、停机补跑、暂停、时钟前后跳变、夏令时。
- **服务端**：每条路由的鉴权矩阵（含 SSE）、Host 校验、畸形请求目标、路径穿越、超大请求体、每个字段的错误类型、访问日志不含敏感信息。
- **集成**：编译出真正的二进制，`kill -9` 后重启检查状态与遗留进程，优雅停机，命令行客户端全流程。
- **端到端**（`test/e2e.test.js`，Node 内置测试框架 + Playwright）：登录、三语切换、工作流列表与任务图、带参数触发并实时看到成功、实时日志、失败后重试、取消、暂停 / 恢复、XSS 载荷（工作流名、任务名、参数、文件名、日志）、令牌不进 URL、375px 布局、50 MB 日志、200 个任务的运行、服务不可达与恢复。Playwright 不是项目依赖：本机无法 `require('playwright')` 或启动不了 Chromium 时用例自动跳过。

## 局限

- **单机单实例**：状态在本地文件和进程内存里，数据目录有锁，不能多实例共享，也没有主备切换。服务停机期间不会调度。
- **任务只在服务所在的机器上执行**，没有远程执行器 / 工作节点，也没有资源配额（CPU、内存）和沙箱。任务与服务是同一个系统用户：它能读到数据目录里的令牌文件、能给服务进程发信号。请只运行你信任的工作流文件，并用专门的低权限用户运行服务。
- **只有一个令牌**，没有用户、角色和审计日志；谁触发、谁取消不留记录。没有 TLS，面向网络开放时必须放在提供 TLS 的反向代理之后。令牌错误限流按来源地址计，经过反向代理后所有客户端共用一个地址。
- **工作流只能通过文件定义**，界面和接口不能创建或编辑（这是有意的：能调用接口的人不应该能写入任意命令）。
- **进程组的边界**：用 `setsid` 等方式主动脱离进程组的后台进程不会被超时和取消杀掉。崩溃后清理遗留进程只在 Linux 上有，而且依赖进程环境里的 `FLOWFORGE_RUN_ID` 标记——任务里用 `env -i` 清空环境的子进程不会被识别。
- **命令正常结束后，同组的后台进程会被立即杀掉**，不能用任务来启动守护进程。
- **`{{params.x}}` / `{{tasks.x.output}}` 是原样替换**，不加 `| quote` 或不改用环境变量时存在命令注入的可能；工具只给出提示，不会阻止。
- **调度精度是秒级**（每秒检查一次），cron 的最小粒度是分钟。时钟回拨超过 2 小时会重置调度游标，极端情况下同一时刻可能再触发一次。
- **状态落盘有最多约 25 毫秒的延迟**（任务开始 / 结束这类高频变化被合并写入；进程组号和运行的开始 / 结束是立即写入的）。进程崩溃时这段时间内的变化会丢失，对应的任务重启后显示为“被中断”。
- **没有任务级的“从某个任务开始重跑”**：重试是“重跑所有未成功的任务”。没有子工作流、动态生成任务、跨工作流依赖和传感器（等待外部条件）。
- **output 只是一行文本**（最多 4096 字节），不是结构化数据；任务之间传递大量数据请用文件。
- **等待重试的任务占用并行名额**：`max_parallel: 1` 时一个任务在退避等待期间其他任务不会开始。
- **日志**：stdout 与 stderr 分别读取后写入同一个文件，两者之间的先后顺序在极短的时间内可能与真实顺序略有出入；没有日志轮转和集中收集，超过上限的输出直接丢弃。界面的日志窗口只保留最近约 200 万个字符，更早的内容需要下载。
- **内存**：所有运行记录的摘要都在内存里（由保留策略约束，默认每个工作流 200 条）；一次运行最多 500 个任务。
- **通知**：没有内置的邮件 / IM 通知，需要自己写一个 `on_failure` 的任务。
- `Dockerfile` 没有在本仓库的环境里实际构建过（构建环境没有运行中的 Docker 守护进程）；macOS / FreeBSD 只验证了能编译，测试只在 Linux 上跑过。
