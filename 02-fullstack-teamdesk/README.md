# TeamDesk — 企业内部工单看板协作系统

一个完整的全栈应用：REST API + SQLite + 原生 JS 单页前端。不安装任何 npm 包，只用 Node.js 内置模块（`node:http`、`node:sqlite`、`node:crypto`、`node:test`），需要 Node >= 22.13。

## 运行

```bash
npm run seed    # 写入演示数据，账号 admin@demo.local / demo-pass-1234
npm start       # http://localhost:3000
npm test
```

环境变量：`PORT`、`TEAMDESK_DB`（数据库文件路径）、`TEAMDESK_SECRET`（JWT 签名密钥，生产环境必须设置）。

## 功能

- **看板**：四列（待处理 / 进行中 / 评审中 / 已完成），拖拽流转，搜索与按负责人筛选，统计卡片。
- **实时同步**：服务端通过 SSE 广播工单变更，多个浏览器窗口同时更新。
- **工单状态机**：只允许相邻阶段流转；重新打开已完成工单需要管理员权限。
- **乐观锁**：更新必须携带 `version`，版本过期返回 409 和最新数据，避免互相覆盖。
- **权限**：首个注册用户为管理员；角色每次请求从数据库读取，降权立即生效；不能移除最后一名管理员。
- **审计日志**：注册、登录失败、工单增删改、角色变更全部留痕（含字段级前后值）。

## 安全设计

| 项 | 实现 |
|----|------|
| 口令存储 | scrypt + 随机盐，常数时间比较 |
| 令牌 | 手写 HS256 JWT，固定算法（拒绝 `alg: none`），校验签名与过期 |
| 登录限流 | 同一 IP + 邮箱 5 分钟内失败 5 次后返回 429 |
| SQL | 全部参数化；`LIKE` 通配符转义 |
| XSS | 前端只用 `textContent` 写入用户内容；CSP `default-src 'self'` |
| 输入 | 仅接受 JSON、请求体 64 KB 上限、字段类型与长度校验 |
| 静态文件 | 解析后的路径必须位于 `public/` 内 |

## API

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/api/auth/register` `/api/auth/login` | 注册 / 登录，返回 token |
| GET | `/api/me` `/api/users` | 当前用户 / 用户列表 |
| PATCH | `/api/users/:id/role` | 修改角色（管理员） |
| GET POST | `/api/tickets` | 列表（`status` `priority` `assignee` `q` `limit` `offset`）/ 创建 |
| GET PATCH DELETE | `/api/tickets/:id` | 详情 / 更新（需 `version`）/ 删除 |
| POST | `/api/tickets/:id/comments` | 评论 |
| GET | `/api/stats` | 状态与优先级分布、人员负载、平均解决时长 |
| GET | `/api/audit` | 审计日志（管理员） |
| GET | `/api/events` | SSE 事件流 |

## 局限

- 登录限流与 SSE 订阅保存在进程内存中，只适用于单实例部署。
- `node:sqlite` 在 Node 22 中仍标记为实验特性。
- 没有邮件验证、找回密码和 HTTPS 终止（应放在反向代理之后）。
