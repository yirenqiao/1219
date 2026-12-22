# TeamDesk — 企业内部工单看板协作系统

一个完整的全栈应用：REST API + SQLite + 原生 JS 单页前端。不安装任何 npm 包，只用 Node.js 内置模块（`node:http`、`node:sqlite`、`node:crypto`、`node:test`），需要 Node >= 22.13。

## 运行

```bash
npm run seed    # 可选：写入演示数据，账号 admin@demo.local / demo-pass-1234
npm start       # http://localhost:3000 （自动读取同目录下的 .env，如果有）
npm test        # API 与加固测试（node:test）
npm run test:e2e  # 浏览器端到端测试，需要本机可 require('playwright')，否则自动跳过
```

不写演示数据时，打开页面注册的**第一个用户自动成为管理员**。

### 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` / `HOST` | `3000` / 所有地址 | 监听端口与地址 |
| `TEAMDESK_DB` | `teamdesk.db` | SQLite 数据库文件路径 |
| `TEAMDESK_SECRET` | 随机（重启失效） | JWT 签名密钥。`NODE_ENV=production` 时必须设置且不少于 32 个字符，否则**拒绝启动** |
| `NODE_ENV` | — | 设为 `production` 启用密钥强度检查 |
| `TEAMDESK_ALLOW_SIGNUP` | `true` | 设为 `false` 关闭自助注册（还没有任何用户时仍可注册首个管理员），之后由管理员在“用户管理”中开通账号 |
| `TEAMDESK_TRUST_PROXY` | `false` | 位于反向代理之后时设为 `true`，登录限流改用 `X-Forwarded-For` 最右侧地址识别客户端 |
| `TEAMDESK_ACCESS_LOG` | `true` | 是否输出访问日志 |
| `TEAMDESK_LANG` | `zh` | 仅 `npm run seed` 使用：演示数据的语言（`zh` / `ja` / `en`） |

完整示例见 [`.env.example`](.env.example)。

## 功能

- **看板**：四列（待处理 / 进行中 / 评审中 / 已完成），拖拽流转；也可以在工单对话框里用“状态”下拉框流转（只列出允许的下一步，键盘和触屏无需拖拽）。统计卡片、加载中与空状态提示。
- **筛选与导出**：搜索、按负责人（含“未指派”）、按优先级、“只看我负责的”；“导出 CSV”导出当前筛选结果（表头与状态名随界面语言，带 BOM 可直接用 Excel 打开，已防公式注入）。
- **截止日期**：工单可设截止日期，逾期未完成的卡片高亮，统计卡片显示逾期数量。
- **实时同步**：服务端通过 SSE 广播工单、评论与用户变更，多个浏览器窗口同时更新；断线自动重连并重新拉取数据。
- **工单状态机**：只允许相邻阶段流转；重新打开已完成工单需要管理员权限。
- **乐观锁**：更新必须携带 `version`，版本过期返回 409 和最新数据；界面会载入最新内容并提示，避免互相覆盖。
- **评论与活动记录**：评论可由作者或管理员删除；工单对话框内可展开“活动记录”，查看谁在何时改了什么（来自审计日志）。
- **账号**：修改显示名称；修改密码（需要当前密码，成功后其他设备上的登录立即失效）。
- **用户管理（管理员）**：查看用户、添加用户（生成一次性显示的临时密码）、修改角色、停用 / 启用、重置密码。被停用或被重置密码的用户立即掉线；不能停用自己，也不能移除或停用最后一名在职管理员。
- **权限**：首个注册用户为管理员；角色与账号状态每次请求从数据库读取，降权、停用立即生效。
- **审计日志**：注册、登录失败、工单增删改、评论删除、角色 / 状态变更、密码修改与重置全部留痕（含字段级前后值）。
- **三语界面**：中文 / 日本語 / English，见下文。
- **移动端**：375px 宽度下可正常使用（单列看板、表格横向滚动）。

### 语言选择

- 登录页和顶栏都有语言下拉框，可随时切换中文 / 日本語 / English，选择保存在浏览器 `localStorage`；首次访问按浏览器语言自动选择（不支持的语言回退到英文）。
- 界面文案集中在 `public/i18n.js`（键 → `[中文, 日本語, English]`）。
- 接口的错误信息集中在 `src/i18n.js`，按请求头 `Accept-Language`（支持 q 值）返回对应语言，前端会自动带上当前所选语言；未指定时为中文。响应里同时有稳定的 `code` 字段，便于程序判断。
- 时间按浏览器时区和所选语言格式化显示；截止日期是不带时区的日历日期，是否逾期按浏览器本地日期判断。

## 安全设计

| 项 | 实现 |
|----|------|
| 口令存储 | scrypt + 随机盐，常数时间比较；口令不做 trim；用户不存在时也执行等价计算，避免通过响应时间探测邮箱 |
| 令牌 | 手写 HS256 JWT（8 小时有效），固定算法（拒绝 `alg: none`），校验签名与过期；令牌带用户的 `token_version`，改密 / 重置密码后旧令牌全部失效 |
| 登录限流 | 同一 IP + 邮箱 5 分钟内失败 5 次后返回 429；同一 IP 累计失败 100 次同样拦截；修改密码时输错当前密码同样限流。计数器会清理过期记录并有容量上限 |
| SQL | 全部参数化；搜索使用字面量子串匹配 |
| XSS | 前端只用 `textContent` 写入用户内容；CSP `default-src 'self'`，无内联脚本与样式 |
| 输入 | 仅接受 JSON、请求体 64 KB 上限、字段类型 / 长度 / 控制字符校验；畸形 URL 返回 4xx，不会影响进程 |
| CSV 导出 | 以 `=` `+` `-` `@` 开头的单元格加 `'` 前缀，防止表格软件把内容当公式执行 |
| 静态文件 | 解析后的路径必须位于 `public/` 内 |
| 账号枚举 | 登录不区分“用户不存在”与“密码错误”；只有口令正确时才提示账号已停用 |

## API

所有接口返回 JSON；错误响应形如 `{ "error": "本地化文案", "code": "稳定的错误码" }`。除标注“公开”的接口外都需要 `Authorization: Bearer <token>`。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/health` | 公开。健康检查（含数据库探测），返回版本与运行时长 |
| GET | `/api/config` | 公开。登录页所需配置：`allow_signup` |
| POST | `/api/auth/register` | 公开。注册，返回 `user` 与 `token`；关闭自助注册后返回 403 `signup_closed` |
| POST | `/api/auth/login` | 公开。登录，返回 `user` 与 `token`；已停用账号返回 403 `account_disabled` |
| POST | `/api/auth/password` | 修改自己的密码：`current_password`、`new_password`；返回新 `token`，旧令牌全部失效 |
| GET PATCH | `/api/me` | 当前用户 / 修改自己的显示名称（`name`） |
| GET | `/api/users` | 用户列表（`id` `email` `name` `role` `active` `created_at`） |
| POST | `/api/users` | 管理员。创建用户（`email` `name` `role`），返回一次性的 `temp_password` |
| PATCH | `/api/users/:id/role` | 管理员。修改角色（`role`: `admin` / `member`） |
| PATCH | `/api/users/:id/active` | 管理员。停用 / 启用（`active`: `true` / `false`） |
| POST | `/api/users/:id/reset-password` | 管理员。重置密码，返回一次性的 `temp_password` |
| GET | `/api/tickets` | 列表，返回 `tickets` 与 `total`。参数：`status` `priority` `assignee`（用户 id 或 `none`）`mine=1` `q` `limit`（≤500）`offset`。看板同步用 `before=0` 开始按编号倒序翻页，后续传入返回的 `nextBefore`，为 null 时结束 |
| GET | `/api/tickets/export.csv` | 按同样的筛选参数导出 CSV（最多 20000 行，响应头 X-Total-Count 和 X-Exported-Count 表示匹配数和导出数，截断时界面会要求确认） |
| POST | `/api/tickets` | 创建：`title` `description` `priority` `assignee_id` `due_date`（`YYYY-MM-DD`） |
| GET | `/api/tickets/:id` | 详情：`ticket` `comments` `history`（活动记录）`transitions`（当前用户可流转到的状态） |
| PATCH | `/api/tickets/:id` | 更新（必须带 `version`）：上述字段与 `status`；`due_date: null` 表示清除。非法流转返回 422 `bad_transition`（含 `from` `to` `allowed`） |
| DELETE | `/api/tickets/:id` | 删除（管理员或创建人） |
| POST | `/api/tickets/:id/comments` | 评论（`body`） |
| DELETE | `/api/tickets/:id/comments/:cid` | 删除评论（作者或管理员） |
| GET | `/api/stats` | 状态与优先级分布、在职人员负载、平均解决时长 |
| GET | `/api/audit` | 管理员。审计日志（`limit` ≤200、`offset`），返回 `entries` 与 `total` |
| GET | `/api/events` | SSE 事件流：`ticket.created/updated/deleted`、`comment.created/deleted`、`users.changed`。同一用户最多 5 条并发连接，超出返回 429 |

## 部署

**直接运行**

```bash
cp .env.example .env      # 填入 TEAMDESK_SECRET（示例文件里有生成命令）
npm start
```

**Docker**

```bash
docker build -t teamdesk .
docker run -d --name teamdesk -p 3000:3000 -v teamdesk-data:/data \
  -e TEAMDESK_SECRET="$(node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))")" \
  teamdesk
```

镜像以非 root 用户运行，数据库位于 `/data` 卷，自带 `HEALTHCHECK`（调用 `/api/health`）。

**运维要点**

- **HTTPS**：服务本身只提供 HTTP，请放在 Nginx / Caddy 等反向代理之后终止 TLS，并设置 `TEAMDESK_TRUST_PROXY=true`。代理需要对 `/api/events` 关闭响应缓冲（服务端已发送 `X-Accel-Buffering: no`）并放宽读超时。
- **优雅停机**：收到 `SIGTERM` / `SIGINT` 后停止接收新连接、结束事件流、等待处理中的请求完成（最长 10 秒）再退出。
- **访问日志**：每个请求一行输出到标准输出：`时间 方法 路径 状态码 耗时`。不记录查询串、请求头、令牌和请求体。
- **数据库升级**：表结构版本记录在 `PRAGMA user_version`，启动时自动执行尚未应用的迁移（`src/db.js` 的 `MIGRATIONS`）；1.0.0 创建的 `teamdesk.db` 可以原地升级，数据保留。第 3 版迁移会在同一事务内重建工单表和评论表，以现有工单和审计历史中最大的编号为起点，防止已删除编号被复用。升级前建议备份并留出临时空间。数据库版本高于程序时拒绝启动。
- **备份**：数据库使用 WAL 模式，备份时用 `sqlite3 teamdesk.db ".backup backup.db"`，或停机后连同 `-wal` / `-shm` 文件一起复制。
- **首次上线建议**：注册首个管理员后把 `TEAMDESK_ALLOW_SIGNUP` 设为 `false`。

## 测试

- `npm test`：`test/api.test.js`（基础接口）与 `test/hardening.test.js`（账号与用户管理、截止日期、CSV、迁移、配置校验、优雅停机，以及畸形请求、字段类型错乱、权限矩阵、并发、SSE 等对抗性用例）。
- `npm run test:e2e`：`test/e2e.test.js` 用 Playwright 驱动真实的 Chromium，在临时端口和内存数据库上覆盖注册、三语切换、工单创建 / 编辑 / 拖拽 / 状态下拉框、非法流转提示、评论、两个浏览器之间的实时同步、用户管理、修改密码、XSS 载荷、离线提示、时区边界与 375px 布局。Playwright 不是项目依赖，没有安装时用例会被跳过。

## 局限

- **单实例**：登录限流与 SSE 订阅保存在进程内存中，SQLite 也是单机文件，不支持多实例横向扩展。
- **没有邮件**：不发送任何邮件，因此没有邮箱验证和自助找回密码；忘记密码只能由管理员重置，临时密码需要管理员线下转交，系统不会强制用户首次登录后修改。
- **没有单点登录 / 双因素认证**，也没有按项目或团队划分的权限：所有登录用户都能查看和编辑全部工单（删除仅限创建人或管理员）。
- **只有登录与改密有限流**：其他接口没有通用的速率限制，面向公网开放时请在反向代理层限流。
- **用户不能被删除**，只能停用（为了保留工单和审计记录里的关联）。
- **令牌存放在 `sessionStorage`**：关闭标签页即退出，新标签页需要重新登录；令牌有效期 8 小时，不自动续期。
- **看板一次加载全部工单**：适合几千张以内的规模；没有归档功能，已完成的工单会一直留在“已完成”列。
- **没有附件、@提醒、通知和自定义流程**；状态机的四个阶段是固定的。
- **工单编号可能被复用**：删除编号最大的工单后，下一张新工单会沿用该编号（活动记录已做隔离，不会串到新工单上；审计日志总表里两者编号相同）。
- **逾期按浏览器本地日期判断**，不同时区的成员在日期交界时看到的逾期状态可能相差一天。
- `node:sqlite` 在 Node 22 中仍标记为实验特性；`Dockerfile` 未在本仓库的 CI 中构建验证。
- 拖拽依赖 HTML5 Drag and Drop，触屏设备请使用工单对话框里的“状态”下拉框。
