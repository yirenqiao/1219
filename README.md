# 计算机能力展示项目集

按计算机行业的不同工种各做一个可运行的完整项目。三个项目都**零第三方运行时依赖**，克隆后即可运行和测试。

| # | 方向 | 项目 | 技术栈 | 看点 |
|---|------|------|--------|------|
| 01 | 网络安全 | [LogSentinel](01-security-logsentinel/) — Web 日志入侵检测引擎 | Python 标准库 | 攻击签名规则、多重编码绕过对抗、暴力破解/扫描/洪泛的滑动窗口行为检测、风险评分、HTML 报告 |
| 02 | 全栈 / 企业内部系统 | [TeamDesk](02-fullstack-teamdesk/) — 工单看板协作系统 | Node.js 内置模块 + SQLite + 原生 JS | REST API、手写 JWT 与 scrypt、RBAC、状态机、乐观锁、审计日志、SSE 实时同步、拖拽看板 |
| 03 | AI 应用 / 论文研究 | [PaperLens](03-ai-paperlens/) — 论文检索与问答助手 | Python 标准库（可选 Claude API） | 从零实现 BM25 / TF-IDF / RRF 混合检索、PageRank、TextRank、K-Means、检索评测、RAG 问答 |

## 快速运行

```bash
# 01 网络安全：生成一份带攻击流量的模拟日志并分析
cd 01-security-logsentinel && python -m logsentinel demo --html report.html

# 02 全栈：写入演示数据并启动（Node >= 22.13），浏览器打开 http://localhost:3000
cd 02-fullstack-teamdesk && npm run seed && npm start

# 03 AI：检索评测与离线问答
cd 03-ai-paperlens && python -m paperlens eval && python -m paperlens ask --offline "How does dropout prevent overfitting?"
```

## 测试

```bash
(cd 01-security-logsentinel && python -m pytest -q)   # 8 项
(cd 02-fullstack-teamdesk && npm test)                # 13 项
(cd 03-ai-paperlens && python -m pytest -q)           # 13 项
```
