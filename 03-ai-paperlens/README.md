# PaperLens — 论文检索、分析与问答助手

面向文献调研的命令行工具，附带一个本地 Web 界面。检索与分析算法全部从零实现，只依赖 Python 标准库（3.10+）；问答与综述功能可选接入 Claude，没有凭据时自动退回离线的抽取式回答。界面、帮助与报错支持中文 / 日本語 / English，论文和查询可以是英文、中文或日文。

## 安装

```bash
pip install .            # 安装后得到 paperlens 命令
pip install ".[claude]"  # 同时安装可选的 anthropic SDK
python -m paperlens ...  # 不安装也可以在仓库目录里直接运行
paperlens --version
```

## 功能一览

| 命令 | 说明 | 算法 / 要点 |
|------|------|-------------|
| `search` | 检索论文 | BM25、TF-IDF 余弦、RRF 混合（倒排索引） |
| `ask` | 基于论文库回答问题，带 `[paper_id]` 引用 | RAG：检索 → 组装上下文 → Claude 生成 |
| `chat` | 多轮交互式问答 | 每轮重新检索，此前的问答作为对话历史 |
| `review` | 生成某主题的文献综述，可用 `-o` 存为 Markdown | 同 `ask` |
| `show` | 单篇论文的要点、关键词、引用关系、相似论文 | TextRank、TF-IDF |
| `rank` | 论文影响力排序 | 引用图 PageRank |
| `topics` | 主题聚类 | 球面 K-Means |
| `graph` | 导出引用图 | Graphviz DOT / 自包含的交互式 HTML |
| `eval` | 三种检索方式的 Recall@k / MRR / nDCG@k | 内置 20 条标注查询，或 `--queries` 自带标注 |
| `list` / `info` | 列出论文 / 显示当前论文库的位置与统计 | |
| `init` `add` `remove` | 建库、添加、删除 | 原子写入 + 文件锁 |
| `import` / `export` | 导入 BibTeX、JSON、CSV / 导出 BibTeX、JSON、Markdown | 自带 BibTeX 解析器 |
| `serve` | 本地 Web 界面 | `http.server`，单页应用内嵌在包里，无外部资源 |

每个命令都可以 `paperlens <命令> --help` 查看参数。

## 快速开始

没有建立自己的论文库时，所有只读命令使用内置演示语料（会在标准错误输出里提示一次）：

```bash
paperlens list
paperlens search "transformers for vision" --method bm25
paperlens show attention
paperlens rank -n 10
paperlens topics -k 5
paperlens eval
paperlens ask --offline "How does retrieval help language models with factual knowledge?"
paperlens serve --open
```

## 自己的论文库

论文库是一个 JSON 文件，默认位于 `~/.paperlens/library.json`。查找顺序：`--corpus 文件`（可写在子命令前或后）> 环境变量 `PAPERLENS_LIBRARY` > 默认位置 > 内置演示语料。`paperlens info` 会告诉你当前用的是哪一个。

```bash
paperlens init                      # 建一个空库；init --demo 则以演示语料为起点
paperlens add --title "Attention Is All You Need" --authors "A. Vaswani" "N. Shazeer" \
              --year 2017 --venue NeurIPS --abstract "..." --cites bahdanau
paperlens add --title "..." --abstract-file abstract.txt     # 摘要从文件读取，- 表示标准输入
paperlens import refs.bib           # 也支持 .json 与 .csv；--update 覆盖同 id 的论文，--dry-run 只预览
paperlens import refs.bib --encoding gb18030
paperlens remove vaswani2017attention
paperlens export -o library.bib     # 格式按扩展名判断：.bib / .json / .md；不带 -o 则输出到标准输出
```

`add` 与 `import` 在库不存在时会自动创建它；内置演示语料是只读的，永远不会被修改。

### 文件格式

```json
[
  {
    "id": "vaswani2017attention",
    "title": "Attention Is All You Need",
    "authors": ["A. Vaswani", "N. Shazeer"],
    "year": 2017,
    "venue": "NeurIPS",
    "abstract": "……",
    "cites": ["bahdanau"],
    "doi": "10.48550/arXiv.1706.03762",
    "url": "https://arxiv.org/abs/1706.03762"
  }
]
```

- 必填只有 `id` 和 `title`。`year` 必须是整数（可缺省），`authors` / `cites` 是字符串数组，`doi` / `url` 可选；其余未知字段会原样保留。
- `id` 只能包含字母、数字（含中日文）和 `_ . : + -`，不能有空白，最长 80 个字符，库内唯一。`add` 省略 `--id` 时自动生成，形如 `vaswani2017attention`，重名时追加 `-2`、`-3`。
- `cites` 里指向库外论文的 id 会保留（以后把那篇论文加进来就自动连上），但在 PageRank、被引计数和引用图里被忽略；自引同样被忽略。
- 写入是原子的（先写临时文件再替换），并用 `library.json.lock` 做跨进程互斥，多个 `add` 同时运行不会互相覆盖。
- 校验失败（重复 id、缺标题、年份不是整数、JSON 损坏……）会给出指明第几条的本地化错误，文件保持原样。

### 导入细节

- **BibTeX**：支持花括号 / 引号定界、嵌套花括号、跨行字段、`@string` 宏与 `#` 拼接、`@comment` / `@preamble`、圆括号条目、字段间缺逗号、BOM 与 CRLF。作者按 `and` 拆分，`姓, 名` 改写为 `名 姓`；常见 LaTeX 写法（`\"o`、`\'{e}`、`\c{c}`、`\ss`、`\&`、`--` 等）转成 Unicode。`journal` / `booktitle` 等映射为 `venue`；没有 `abstract`、`year` 的条目照常导入。键里的非法字符（如 `DBLP:conf/nips/X17` 的斜杠）替换为 `-`。非标准字段 `cites = {a, b}` 用来保存引用关系，`export` 会写出它，因此导出再导入不丢信息。某个条目写坏了（如花括号不配对）只跳过它自己，并报告行号。
- **CSV**：首行为列名，至少要有 `title`；可识别 `id`(`key`) `authors`(`author`) `year` `venue`(`journal`) `abstract` `cites` `doi` `url`。作者用 `;` 或 ` and ` 分隔，`cites` 用空格、逗号或分号分隔；带引号的字段可以包含逗号和换行。
- **JSON**：与库文件格式相同；没有 `id` 的记录会自动生成。
- 文件默认按 UTF-8 读取；不是 UTF-8 时退回 latin-1 并给出提示，可用 `--encoding`（如 `gb18030`、`shift_jis`）指定。
- 已存在的 id 默认跳过，`--update` 改为覆盖。被跳过的记录逐条列出原因；一条都没导入成功时退出码为 1。

## 检索与中日文支持

文本先做 NFKC 归一化（全角字母数字、半角片假名与常规写法等价）并去掉拉丁字母的变音符号。英文按单词切分并做后缀剥离；中文、日文、韩文按字符二元组（bigram）切分，纯平假名的助词类片段被丢弃，片假名长词额外保留整词。分句同时识别 `. ! ?` 与 `。！？`。因此：

```bash
paperlens search "注意力机制 机器翻译"
paperlens search "画像認識 ニューラルネットワーク"
paperlens ask --offline "注意力机制对机器翻译有什么帮助？"
```

## 问答、综述与多轮对话

```bash
pip install anthropic
ant auth login          # 或设置 ANTHROPIC_API_KEY
paperlens ask "注意力机制是怎样从机器翻译发展到视觉模型的？"
paperlens review "generative models for images" -o review.md
paperlens chat
```

- 使用模型 `claude-opus-5-5`，并启用了服务端 fallback：主模型因安全策略拒答时由 API 在同一次请求内改用备用模型。
- 回答中引用的 `[paper_id]`（也识别 `[a, b]` 这种写法）会与检索结果核对，不在其中的引用不会被标记为来源。
- 论文内容放进提示词前会做 XML 转义，摘要里的 `</papers>` 之类的文字无法伪造上下文结构；系统提示也要求模型把论文内容当作资料而不是指令。
- 未安装 SDK、没有凭据、限流、网络错误、模型拒答或返回空内容时，自动退回离线抽取式回答，并在输出里注明原因。`--offline` 则完全不发请求。
- `chat` 每轮重新检索；追问（如“为什么？”）会带上上一轮的来源，此前最多 6 轮问答作为对话历史传给模型。`/sources` 查看上一轮的来源，`/clear` 清空对话，`/quit` 退出；Ctrl-C、Ctrl-D 也能干净退出。离线模式下同样可用。

## 脚本化

`search` `show` `rank` `topics` `eval` `ask` `review` `list` `info` 都支持 `--json`，结果输出到标准输出，提示与错误走标准错误输出：

```bash
paperlens search "diffusion" -k 3 --json | jq '.results[].id'
paperlens ask --offline --json "What is dropout?" | jq -r '.answer'
paperlens graph -o citations.dot && dot -Tsvg citations.dot -o citations.svg
paperlens graph -o citations.html       # 自包含的交互式页面：拖动、缩放、点击查看、筛选
```

退出码：0 成功；1 输入或数据有问题（消息已本地化）；2 参数错误或意外故障；130 被 Ctrl-C 中断。设置 `PAPERLENS_DEBUG=1` 可在意外故障时看到完整堆栈。

用自己的标注评测检索质量：

```bash
paperlens eval --queries labels.json    # [{"query": "...", "relevant": ["id1", "id2"]}, ...]
```

标注里不在当前库中的 id 会被忽略；一条相关论文都不在库里的查询整条跳过，并提示实际用了多少条。

## Web 界面

```bash
paperlens serve                 # http://127.0.0.1:8765/
paperlens serve --port 0 --open # 自动选端口并打开浏览器
```

页面包含检索（可选方式，留空则浏览全部）、论文详情（要点、关键词、引用 / 被引、相似论文）、影响力排序、主题聚类和问答框（离线或 Claude，显示由哪种方式作答以及引用了哪些来源），右上角可切换中文 / 日本語 / English，选择保存在浏览器里。库文件被 `add` / `import` 修改后，刷新页面即可看到，不需要重启服务。

安全方面：默认只监听 `127.0.0.1`，监听其他地址必须显式加 `--allow-remote`（界面没有登录机制）；服务端没有任何读取文件系统的路由；绑定本机地址时校验 `Host` 头，`POST` 必须是同源的 `application/json`；请求体上限 64 KB；页面带严格的 CSP，所有来自论文库和用户的文字都只通过 `textContent` 写入页面。

JSON API（均可加 `lang=zh|ja|en`）：`GET /api/info`、`/api/messages`、`/api/papers?offset=&limit=`、`/api/search?q=&method=&k=`、`/api/paper?id=`、`/api/rank?limit=`、`/api/topics?k=`，以及 `POST /api/ask`（`{"question": "...", "offline": true, "k": 4}`）。

## 语言

界面语言的优先级：`--lang zh|ja|en`（可写在子命令前或后）> 环境变量 `PAPERLENS_LANG` > 系统区域设置 > 中文。命令行输出、`--help`、参数错误、导出的引用图页面，以及 Claude 的回答语言都跟随它；Web 界面在页面上单独选择。

## 语料

`paperlens/data/papers.json` 是 21 篇深度学习经典论文的演示语料。**摘要是为本项目重新撰写的概述，不是论文原文；引用关系是语料内部的简化子集。**

## 评测结果

`paperlens eval` 在内置语料上的输出：

| method | recall@3 | mrr | ndcg@3 |
|--------|----------|-----|--------|
| bm25 | 0.975 | 1.0 | 0.981 |
| tfidf | 0.975 | 0.95 | 0.944 |
| hybrid | 0.975 | 0.975 | 0.962 |

语料只有 21 篇、查询 20 条，这组数字只能说明实现正确，不能据此比较三种方法的优劣。

## 性能

在一个随机生成的 5,000 篇论文库上（单核，Python 3.13）：读取并校验约 0.07 秒，建索引约 0.9 秒，单次查询 6–12 毫秒（13 万字符的查询约 20 毫秒），相似论文约 20 毫秒，PageRank 约 0.13 秒，`topics -k 5` 约 3.4 秒。每条命令都会重新读库、建索引，所以 5,000 篇时每次调用有约 1 秒的固定开销；`serve` 只在库文件变化时重建。

## 测试

```bash
pip install pytest
python -m pytest
```

## 局限

- 没有使用神经网络向量：检索是词面匹配，同义改写（“车” 与 “汽车”、“LLM” 与 “language model”）匹配不上。
- 英文词干化是简单的后缀剥离。中日文用字符二元组而不是真正的分词：单个汉字的查询匹配不到更长的词，关键词和主题词里会出现跨词边界的片段（如“于注”），纯平假名的词无法检索；繁体与简体、新旧字形不互通。
- 离线回答是从摘要里抽句子，不是生成；它不理解问题，只看词的重合。
- 只处理题录和摘要，不读 PDF 全文，也不会联网抓取元数据或引用关系；`cites` 需要自己提供（BibTeX 里用非标准的 `cites` 字段）。
- BibTeX 导出一律写成 `@article` + `journal`，不区分会议与期刊；LaTeX 转换只覆盖常见写法，数学公式只是去掉 `$`。CSV 里一个单元格写多位作者时必须用 `;` 或 ` and ` 分隔。
- 库是单个 JSON 文件，每次命令整体读写：几千篇没有问题，几十万篇就不合适了。K-Means 在超过 60 篇时只从少量起点重启，结果是确定的，但不保证最优。
- 文件锁在 Windows 上走 `msvcrt` 分支，这条分支没有在 Windows 上实际运行过；`library.json.lock` 文件会留在库旁边。
- Web 界面是只读的（增删论文请用命令行），没有登录机制，问答框是单轮的；不要用 `--allow-remote` 把它暴露到不可信的网络。引用图页面默认只画 PageRank 最高的 300 篇。
- “正在使用内置演示语料”的提示每次运行命令都会出现一次，直到建立自己的库。
- Claude 调用路径只用假的 SDK 对象验证了请求参数、多轮消息的组织方式和各类出错时的降级，**没有对真实 API 发起过请求**。
