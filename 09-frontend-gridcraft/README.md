# GridCraft —— 离线优先的浏览器电子表格

GridCraft 是一个**完全在浏览器里运行**的电子表格应用：原生 JavaScript（ES 模块）+ CSS + HTML，**没有框架、没有构建步骤、没有任何 npm 依赖**。
文档保存在本机 IndexedDB，装好 Service Worker 之后断网也能打开、编辑、计算和保存；运行期间除了加载自身的静态文件外**不发任何网络请求**。
界面提供中文、日本語、English 三种语言。

> 这是作品集仓库中的第 09 个项目（前端工程）。仓库约定：零第三方依赖、三语、开箱可用。

---

## 快速开始

```bash
cd 09-frontend-gridcraft
node serve.js 4000          # 零依赖静态服务器（Node 22+），也可以换成任何静态文件服务器
# 浏览器打开 http://127.0.0.1:4000/
```

- 不需要 `npm install`，不需要打包。`serve.js` 只是按正确的 MIME 类型和安全响应头（CSP 等）把目录原样发出去。
- 必须通过 `http://`（或 https）访问：`file://` 下浏览器不允许 ES 模块 Worker 和 Service Worker。
- 首次打开会看到欢迎页：新建空白表格、导入文件，或者从 5 个模板开始（月度预算、销售报表、项目进度表、成绩册、贷款计算器，内容随语言本地化）。
- 语言默认跟随浏览器（`zh*` → 中文，`ja*` → 日语，其余 → 英语），可在右上角切换，选择会被记住。

## 功能

### 网格
- **Canvas 虚拟化渲染**：只绘制可见单元格，十万行 × 500 列的表滚动保持 60 fps（数据见“性能”一节）。
- 冻结行/列；拖动调整行高列宽、双击边界自动适应；隐藏/取消隐藏；插入/删除行列（公式、合并区域、条件格式、数据验证、图表区域、命名区域随之调整）。
- 多工作表：新建、重命名（公式里的表名同步改写）、拖动排序、复制、删除（引用变 `#REF!`，可撤销）、标签颜色。
- 选区：拖选、Shift 扩展、Ctrl/⌘ 多重选区、整行整列、全选；触摸设备上用两个圆形手柄调整选区。
- 填充柄：等差数字、日期、带数字后缀的文本（`Item 1` → `Item 2`）、三种语言的星期/月份序列，公式按相对引用平移。
- 复制/剪切/粘贴：应用内保留公式与格式；同时写入系统剪贴板的 **TSV + HTML 表格**，可与 Excel / Google Sheets 互相粘贴；选择性粘贴（值 / 公式 / 格式 / 转置）；剪切粘贴会让引用跟随移动。
- **撤销/重做**覆盖所有修改（单元格、格式、行列、合并、排序、筛选、图表、工作表、命名区域……），最多 2000 步（另有约 3000 万单元格的内存上限）。
- 查找与替换：区分大小写、整格匹配、正则表达式、跨工作表、在公式中查找。
- 排序（多关键字、可识别表头）；筛选（每列的值列表 + 条件，`SUBTOTAL` 自动忽略被筛掉的行）。
- 合并单元格、批注、数据验证（下拉列表 / 数值范围 / 文本长度 / 自定义公式）。

### 公式引擎
- 词法分析 → 递归下降语法分析 → AST 求值；依赖图 + **增量重算**；显式栈求值（十万级依赖链不会栈溢出）；循环引用检测（`#CIRC!`）。
- 相对/绝对/混合引用、区域、跨表引用、整列/整行引用（`A:A`、`1:3`）、命名区域。
- 运算符优先级与 Excel 一致（含 `-2^2 = 4`、`%` 后缀）；类型强制转换、比较规则（数字 < 文本 < 布尔）、错误值传播（`#DIV/0!` `#VALUE!` `#REF!` `#NAME?` `#N/A` `#NUM!`）。
- 动态数组与溢出：`SEQUENCE` `FILTER` `SORT` `SORTBY` `UNIQUE` `TRANSPOSE` `TEXTSPLIT`，以及任意区域运算（`=A1:A5*2`）；被占用时 `#SPILL!`。
- **207 个函数名（去掉 8 个纯别名后 199 个）**，见下方列表。
- 编辑栏/单元格内编辑：函数自动补全、参数提示、引用着色并在网格上高亮、编辑公式时用鼠标或方向键点选区域、F4 切换绝对引用、缺失的右括号自动补全。

### 格式
- 数字格式：常规、数值、货币（CNY / JPY / USD）、百分比、科学计数、日期时间、分数、文本，以及自定义格式代码子集（分段 `正;负;零;文本`、`0 # ?`、千分位与缩放逗号、`[Red]` 颜色、`[>100]` 条件、`yyyy mm dd hh ss AM/PM`、`[h]`、引号文本等）。
- 粗体/斜体/下划线/删除线、字号、文字与填充颜色、水平/垂直对齐、自动换行、边框（细/中/粗/虚线/点线 + 颜色）。
- 条件格式：按值、按文本、前/后 N 项、重复值、色阶、数据条。格式刷。
- 数字与日期的显示跟随所选语言（如 `@date` 在英语下是 `m/d/yyyy`，中文/日语下是 `yyyy/m/d`；星期与月份名称本地化）。

### 图表
- 折线、柱形/条形（并列与堆积）、面积、饼图/环形图、散点图 —— 全部由自己的 SVG 代码生成。
- 数据变化时实时重绘；可在表上拖动、缩放（鼠标或键盘）；配置对话框带实时预览；导出 PNG / SVG。

### 文件
- 自有 JSON 文档格式（带版本号与迁移，当前 v2，可读取 v1）。
- **CSV / TSV** 导入导出：编码探测（UTF-8 BOM、UTF-16、UTF-8、Shift_JIS、GBK）、分隔符探测、引号与字段内换行、在 Web Worker 中流式解码与解析。
- **XLSX 读写（从零实现）**：ZIP 容器 + deflate（浏览器的 `CompressionStream` / `DecompressionStream`）+ 自己的 XML 扫描器；支持值、公式（含共享公式）、共享字符串、基础样式与数字格式、多工作表、列宽行高、合并单元格、冻结窗格、隐藏行列、标签颜色、命名区域。
- 打印 / 导出 PDF：打印样式表 + 页面设置（区域、纸张方向、行号列标、网格线、标题、图表）。

### 持久化与离线
- 自动保存到 IndexedDB（按 512 行分块，只写脏块）；文档列表（新建、打开、重命名、复制、删除）。
- **崩溃安全**：每次提交先写操作日志，快照落盘后清理；重新打开时重放日志。
- 版本历史：手动保存版本 + 编辑期间约每 10 分钟自动快照（gzip 压缩，保留最近 30 个自动快照），可恢复。
- Service Worker 预缓存全部静态资源，可离线加载运行；可安装的 PWA（清单 + 代码生成的图标）。
- 存储配额不足时给出提示，数据留在内存，可一键导出或清理自动快照。
- **多标签页互斥**：同一文档只允许一个标签页编辑（Web Locks）；其它标签页为只读视图并随保存自动刷新，可一键接管编辑权。

### 体验
- 与 Excel / Google Sheets 习惯一致的快捷键、右键菜单、菜单栏 + 工具栏、状态栏（求和/平均/计数/最小/最大）、缩放（50%–300%）、明暗主题。
- 无障碍：`role="grid"` 语义、活动单元格播报（aria-live）、焦点管理、全键盘操作（菜单、工具栏、对话框、图表、工作表标签）。
- 响应式布局，窄屏和触摸设备可用。

## 键盘快捷键

`Mod` 在 Windows/Linux 上是 Ctrl，在 macOS 上是 ⌘。应用内按 `Mod+/` 或 `F1` 可查看完整列表。

| 按键 | 作用 |
| --- | --- |
| 方向键 / Shift+方向键 | 移动 / 扩展选区 |
| Mod+方向键 | 跳到数据区域边缘 |
| Enter / Shift+Enter、Tab / Shift+Tab | 确认并向下/上、右/左移动 |
| F2、Esc、Alt+Enter、F4 | 编辑、取消、单元格内换行、切换绝对引用 |
| Home / Mod+Home / Mod+End、PageUp / PageDown | 行首 / 表头 / 已用区域末尾、翻屏 |
| Delete | 清除内容 |
| Mod+Z / Mod+Y（或 Mod+Shift+Z） | 撤销 / 重做 |
| Mod+C / Mod+X / Mod+V / Mod+Shift+V | 复制 / 剪切 / 粘贴 / 选择性粘贴 |
| Mod+A、Mod+空格、Shift+空格 | 全选、选整列、选整行 |
| Mod+F / Mod+H | 查找 / 查找和替换 |
| Mod+B / Mod+I / Mod+U / Mod+5 | 粗体 / 斜体 / 下划线 / 删除线 |
| Mod+1 | 数字格式对话框 |
| Mod+Shift+\` / 1 / 3 / 4 / 5 | 常规 / 数值 / 日期 / 货币 / 百分比 |
| Mod+Shift+7 | 外侧框线 |
| Mod+Shift+K / E / R | 左对齐 / 居中 / 右对齐 |
| Mod+D / Mod+R | 向下 / 向右填充 |
| Mod+; / Mod+Shift+; | 插入当前日期 / 时间 |
| Alt+= | 自动求和 |
| Mod+Shift+= / Mod+- | 插入 / 删除行（整列选区时为列） |
| Mod+9 / Mod+0，加 Shift 取消 | 隐藏行 / 列 |
| Mod+Shift+L | 筛选开关 |
| Alt+↓ | 打开下拉列表或筛选菜单 |
| Shift+F2 | 编辑批注 |
| Shift+F11、Mod+PageDown / PageUp | 新建工作表、切换工作表 |
| Mod+\` | 显示公式 |
| Mod+Alt+= / - / 0 | 放大 / 缩小 / 重置缩放（也可 Ctrl+滚轮） |
| Mod+Alt+M | 合并 / 取消合并 |
| Mod+S | 保存一个版本（文档本身始终自动保存） |
| Mod+P、Mod+O、F9 | 打印、文档列表、重新计算 |
| Alt+F / E / V / I / O / D / H、Shift+F10 | 打开菜单栏菜单、右键菜单 |

## 函数列表（207 个名称）

函数名在三种语言下都是英文；参数分隔符固定为逗号。函数说明（自动补全与“函数列表”对话框中显示）已翻译成三种语言，参数名保持英文。

| 分类 | 函数 |
| --- | --- |
| 数学与三角（49） | ABS ACOS ASIN ATAN ATAN2 CEILING CEILING.MATH COMBIN COS COSH DEGREES EVEN EXP FACT FLOOR FLOOR.MATH GCD INT LCM LN LOG LOG10 MOD MROUND ODD PERMUT PI POWER PRODUCT QUOTIENT RADIANS RAND RANDBETWEEN ROUND ROUNDDOWN ROUNDUP SIGN SIN SINH SQRT SUBTOTAL SUM SUMIF SUMIFS SUMPRODUCT SUMSQ TAN TANH TRUNC |
| 统计（42） | AVEDEV AVERAGE AVERAGEA AVERAGEIF AVERAGEIFS CORREL COUNT COUNTA COUNTBLANK COUNTIF COUNTIFS COVAR DEVSQ FORECAST GEOMEAN HARMEAN INTERCEPT LARGE MAX MAXIFS MEDIAN MIN MINIFS MODE MODE.SNGL PERCENTILE PERCENTILE.INC QUARTILE QUARTILE.INC RANK RANK.EQ RSQ SLOPE SMALL STDEV STDEV.P STDEV.S STDEVP VAR VAR.P VAR.S VARP |
| 文本（31） | CHAR CLEAN CODE CONCAT CONCATENATE DOLLAR EXACT FIND FIXED LEFT LEN LOWER MID NUMBERVALUE PROPER REPLACE REPT RIGHT SEARCH SUBSTITUTE T TEXT TEXTAFTER TEXTBEFORE TEXTJOIN TEXTSPLIT TRIM UNICHAR UNICODE UPPER VALUE |
| 逻辑（11） | AND FALSE IF IFERROR IFNA IFS NOT OR SWITCH TRUE XOR |
| 查找与引用（16） | ADDRESS CHOOSE COLUMN COLUMNS HLOOKUP HYPERLINK INDEX INDIRECT LOOKUP MATCH OFFSET ROW ROWS VLOOKUP XLOOKUP XMATCH |
| 动态数组（6） | FILTER SEQUENCE SORT SORTBY TRANSPOSE UNIQUE |
| 日期与时间（23） | DATE DATEDIF DATEVALUE DAY DAYS DAYS360 EDATE EOMONTH HOUR ISOWEEKNUM MINUTE MONTH NETWORKDAYS NOW SECOND TIME TIMEVALUE TODAY WEEKDAY WEEKNUM WORKDAY YEAR YEARFRAC |
| 财务（13） | DDB FV IPMT IRR MIRR NPER NPV PMT PPMT PV RATE SLN SYD |
| 信息（16） | ERROR.TYPE ISBLANK ISERR ISERROR ISEVEN ISFORMULA ISLOGICAL ISNA ISNONTEXT ISNUMBER ISODD ISREF ISTEXT N NA TYPE |

别名（与主函数行为相同）：`MODE.SNGL` `VAR.S` `VAR.P` `STDEV.S` `STDEV.P` `RANK.EQ` `PERCENTILE.INC` `QUARTILE.INC` `CONCATENATE`≈`CONCAT`（后者可接收区域）等。

## 架构

```
index.html            页面骨架（无内联脚本/样式，meta CSP）
serve.js              零依赖静态服务器
sw.js                 Service Worker（预缓存 + stale-while-revalidate）
manifest.webmanifest  PWA 清单            icons/  由 tools/gen-icons.mjs 用代码画出的图标
css/                  app.css（明暗主题）、print*.css（打印）
src/
  main.js             入口
  worker.js           后台 Worker：工作簿镜像 + 计算引擎 + 文件导入导出 + IndexedDB 读写
  core/               纯逻辑（不依赖 DOM，可直接被 node --test 导入）
    formula/          lexer → parser → eval（求值/广播）→ engine（依赖图/增量重算/溢出）；functions/ 各类函数
    model.js          工作簿/工作表数据结构 + 可逆操作（op）
    commands.js       用户意图 → op（输入、清除、样式、粘贴、填充、排序、合并、工作表…）
    history.js        撤销/重做          refadjust.js  公式引用改写（插入/删除/复制/移动/改名）
    numfmt.js         数字格式引擎        parseinput.js 输入识别       dates.js  1900 日期系统
    csv.js zip.js xml.js xlsx.js htmltable.js docformat.js   文件格式
    layout.js         行列像素布局（稀疏 + 二分）   fill.js 填充序列   datatools.js 筛选/条件格式/验证
    chart.js          图表数据提取与 SVG 节点生成   templates.js 模板   locale.js 区域数据
  ui/                 app（控制器）、grid（Canvas 渲染与指针交互）、editor（编辑器/编辑栏）、menus、dialogs、
                      chartlayer、clipboard、storage（IndexedDB）、welcome、actions（动作与快捷键表）
  i18n/               zh.js / ja.js / en.js 三张消息表 + 运行时
tests/                unit（node --test）、e2e（Playwright）、perf（性能测量）、verify_xlsx.py
```

### 为什么用 Canvas 而不是 DOM 虚拟化

- 表格每一帧只需要画几百个可见单元格，Canvas 的开销与表的总大小无关；DOM 虚拟化在快速滚动时要不断创建/回收节点并触发布局，十万行 × 500 列、带合并单元格/冻结窗格/文本溢出/条件格式时很难稳定在 60 fps。
- 代价是无障碍和文本输入要自己做：这里用一个**常驻的透明 `<textarea>`** 停在活动单元格上接收键盘和输入法，用 `role="grid"` 容器 + aria-live 播报活动单元格。滚动用叠在画布上的原生滚动容器，保留了原生滚动条和触摸惯性滚动。
- 图表、编辑器、选区手柄是画布之上的普通 DOM 元素。

### 主线程与 Worker 的分工

- **主线程**持有工作簿模型（用于渲染和交互），所有修改都表示为可序列化、可逆的 **op**（`block` 写一块单元格、`ins`/`del` 行列、`rc` 行列属性、`meta` 工作表元数据……）。
- 每个事务的 op 同时发给 **Worker**。Worker 持有同一份工作簿的镜像和计算引擎：增量重算后只把变化的公式结果发回主线程。因此十万个公式的重算、50 MB CSV 的解码解析、XLSX 的解压与生成、IndexedDB 的序列化与读写都不占用主线程。
- 结果消息带序号与“文档代次”，主线程据此丢弃过期结果（例如结构性修改之前算出的位置已经失效）。
- 代价：数据在主线程和 Worker 各有一份（内存约翻倍）；公式结果的显示比输入晚一个消息往返（通常几毫秒）。

### 数值精度：为什么 `0.1+0.2` 显示 `0.3`

计算使用 IEEE 754 双精度浮点（与 Excel 相同），不是十进制运算。做了三件事来消除常见的浮点痕迹：

1. **显示**：常规格式最多显示 15 位有效数字（`0.30000000000000004` → `0.3`），与 Excel 一致。
2. **加减的零点吸附**：结果的量级小于操作数的 1e-15 倍时视为 0，所以 `=0.1+0.2-0.3` 得到 `0`。
3. **比较**：`=` 等比较按 15 位有效数字判断，`=0.1+0.2=0.3` 为 `TRUE`。`ROUND` 系列、`MOD`、`CEILING`/`FLOOR` 使用十进制意义上的舍入（`ROUND(2.675,2)=2.68`）。

存储的值仍是二进制浮点数，极端情况下（很多步累积、超过 15 位有效数字）与十进制运算会有差别。

### 日期

采用 Excel 的 1900 日期系统：序列值 1 = 1900-01-01，并**保留**了 1900 年 2 月 29 日（序列值 60）这个并不存在的日期，以便与 Excel 的序列值一致。不支持 1900 年以前的日期和 1904 日期系统。

## 安全

- **CSP**：`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self'; ...` —— 没有内联脚本、内联样式或事件属性；`serve.js` 还会以响应头形式下发同样的策略。
- 用户内容一律通过 `textContent` / 属性赋值 / Canvas 绘制输出；源码中没有 `innerHTML`、`eval`、`fetch`、`XMLHttpRequest`（有单元测试扫描源码做保证）。
- 导入的文件视为不可信：JSON 文档逐字段白名单校验；XML 遇到 `DOCTYPE` / `ENTITY` 直接拒绝（不解析 DTD，免疫 XXE 与实体膨胀）；ZIP 限制条目数、单条目大小和总解压大小，流式解压超限即中止（防 zip 炸弹）；剪贴板里的 HTML 只做纯字符串扫描提取表格文本，不交给浏览器解析。
- CSV 导入默认**不把 `=` 开头的内容当公式**；CSV 导出默认给以 `= + - @` 开头的文本加单引号前缀（公式注入防护，可在导出对话框关闭）。
- `HYPERLINK` 只返回显示文本，不生成可点击链接；没有任何能发起网络请求或执行外部程序的函数（`WEBSERVICE`、DDE 等一律是 `#NAME?` 或语法错误）。

## 测试

```bash
# 单元测试（纯逻辑，约 2 秒）
node --test tests/unit/*.test.mjs

# 端到端测试（需要预装的 Playwright + Chromium；未安装时自动跳过；约 70 秒）
node --test --test-concurrency=1 tests/e2e/*.test.mjs

# 独立校验某个导出的 XLSX 文件结构（Python 标准库）
python3 -I tests/verify_xlsx.py 某文件.xlsx

# 性能测量（打印 JSON；会生成约 50 MB 的临时 CSV，约 1 分钟）
node tests/perf/perf.mjs
```

`package.json` 里有对应的 `npm test` / `npm run test:e2e` / `npm run perf` 脚本（没有任何依赖，不需要 `npm install`）。
端到端测试会自己在 4020–4059 端口中找一个空闲端口启动 `serve.js`，结束后关闭。

**当前结果：单元测试 602 项全部通过（约 2.5 秒）；端到端测试 44 项（4 个套件、40 个子用例）全部通过（约 70 秒）。**

| 套件 | 内容 |
| --- | --- |
| `unit/formulas` | 515 条公式用例表：运算符、强制转换、空单元格、文本数字、错误传播、近似匹配查找、1900 闰年缺陷、财务函数等 |
| `unit/engine` | 增量重算、循环引用（含 INDIRECT/OFFSET 动态循环）、十万级依赖链、溢出与 `#SPILL!`、跨表、命名区域、易失函数 |
| `unit/refadjust` | 插入/删除/复制/移动/改名时的引用改写，模型层的撤销复原 |
| `unit/model` | **带种子的随机操作序列（6 个种子 × 250 步）全部撤销后与初始状态一致**、主副本镜像一致性、粘贴一百万单元格、填充序列、筛选/条件格式/验证、布局、文档格式迁移与恶意文档净化 |
| `unit/numfmt` | 数字格式、三种语言的日期格式、输入识别 |
| `unit/files` | CSV 解析与流式切分模糊测试、编码探测、ZIP/CRC、zip 炸弹、XXE、XLSX 往返与第三方风格文件、剪贴板 HTML 扫描 |
| `unit/fuzz` | 公式解析/求值模糊测试（随机字符流 2 万条、随机合法公式 6000 条、每个函数的各种参数组合）、深层嵌套、超大区域、数组炸弹、危险载荷 |
| `unit/chart` | 图表数据提取、刻度、各类型 SVG、转义 |
| `unit/i18n` | 三张消息表键集合与占位符一致、代码中用到的键都存在、模板三语生成、Service Worker 清单完整、CSP 与危险 API 扫描 |
| `e2e/core` | 键入与公式、自动补全/点选引用、填充柄、系统剪贴板复制粘贴、撤销重做、插入删除行列、排序筛选、格式、验证/批注/命名、查找替换、纯键盘操作、**输入法组合输入**、多重选区、工作表标签 |
| `e2e/files` | XLSX（含 Python 结构校验）/ JSON / CSV / TSV 导出再导入一致、编码探测、恶意文件、20 万行 CSV 流式导入 |
| `e2e/persist` | 自动保存与重载、**渲染进程崩溃后靠操作日志恢复**、Service Worker 离线、PWA 清单、双标签页互斥与接管、版本历史、配额耗尽 |
| `e2e/ui` | 三种语言切换与记忆、15 个模板×语言组合、图表全流程与导出、XSS 载荷、手机宽度与触摸、冻结/缩放/隐藏/打印 |

各端到端套件都断言：没有控制台错误、没有未捕获异常、没有 CSP 违规、没有发往站外的请求（离线用例中浏览器自身的断网提示除外）。

## 性能

测量环境：Playwright 自带的 headless Chromium（软件渲染），视口 1440×900，沙箱 Linux 容器。数值随机器不同会有明显差异，仅供参考；用 `node tests/perf/perf.mjs` 可以在你的机器上重新测量。

| 项目 | 结果 |
| --- | --- |
| 首次加载（无缓存）到可交互 | 约 150 ms（82 个请求，共约 830 KB，未压缩未打包） |
| 二次加载（Service Worker 缓存） | 约 130 ms，0 字节网络传输 |
| 100,000 行 × 500 列的表（约 149 万个非空单元格）纵向滚动 | 60 fps（p95 帧间隔 17 ms，最大 21 ms） |
| 同一张表横向滚动 | 60 fps |
| 画满数据的一帧（约 530 个可见单元格） | 约 4 ms |
| 100,000 个级联公式（`B(n)=B(n-1)+A(n)`）增量重算 | Worker 内约 110–160 ms，含消息往返约 120–170 ms；期间主线程最长帧间隔约 20 ms |
| 同上，首次建图 + 全量计算 | Worker 内约 100–160 ms（含装入 20 万单元格的往返共约 0.8 s） |
| 粘贴 1,000,000 个单元格（6.6 MB 的 TSV） | 约 0.6 s（主线程同步完成，这段时间界面无响应）；撤销约 0.1 s |
| 打开 51 MB 的 CSV（68 万行 × 8 列，544 万单元格） | 约 3.8–4.1 s；期间主线程最长帧间隔约 30 ms；导入后滚动 60 fps |
| 上述文档自动保存到 IndexedDB | 约 1.2 s（在 Worker 中进行） |
| 重新打开上述文档（从 IndexedDB） | 约 2.8 s |
| 内存：空白文档 / 149 万单元格的表 / 544 万单元格的 CSV | 主线程 JS 堆约 3 MB / 43 MB / 176 MB |

Worker 的堆大小没有测到（Worker 里没有 `performance.memory`）；因为它持有同一份数据的镜像，可以按“与主线程同一量级”估计，即总占用大约是上表的两倍。

## 局限（如实说明）

**没有验证过的事情**
- **没有用微软 Excel 或 Google Sheets 打开过导出的 XLSX**。已做的验证：五个模板（日语版）导出后，LibreOffice 能打开、另存后再导回内容一致；去掉文件里的缓存结果让 LibreOffice 重新计算，223 个公式的结果全部相同；openpyxl 能读取。这项验证是手工脚本做的，不在自动测试里；自动测试包含自身读写往返、读取手写的“第三方风格”文件和用 Python 解析校验结构。
- 与 Excel / Google Sheets 之间的剪贴板互通只按它们公开的格式（TSV + HTML 表格）实现并用模拟数据测试，没有和真实应用互相粘贴过。
- 只在 **Chromium** 上测试过。Firefox、Safari 未测试；应用依赖 ES 模块 Worker、`CompressionStream('deflate-raw')`、Web Locks、异步剪贴板 API 等较新的特性。
- 没有在真实的触摸设备上测试（只用 Playwright 的触摸模拟）；没有用真实的屏幕阅读器（NVDA / JAWS / VoiceOver）测试。
- 输入法只通过 CDP 模拟的组合事件测试过，没有用真实的中文/日文输入法手动验证。
- 真实的存储配额耗尽无法稳定复现，测试用的是故障注入（让 Worker 中的保存抛出 `QuotaExceededError`）。
- 没有测试过打印的实际纸面效果（只验证了生成的打印 DOM 和纸张方向切换）。

**功能上的限制**
- XLSX：不读写图表、条件格式、数据验证、批注、筛选条件、富文本、图片、主题色（主题色的单元格颜色会丢失）；不支持 ZIP64 和加密文件；动态数组公式按普通公式写出（Excel 打开后可能显示为带 `@` 的隐式交集公式）。
- 公式：不支持任意表达式之间的 `:` 区域运算符、隐式交集、结构化表引用、`LET`/`LAMBDA`、外部工作簿引用；整列引用转换为数组时会裁剪到已用范围；数组结果上限 200 万单元格；参数分隔符只能是逗号；语法错误的公式显示 `#ERROR!`（Excel 中不存在这个错误值）。参数个数不对时返回 `#N/A`。
- 文本向右溢出、合并单元格不会跨越冻结窗格的分界线；不支持单元格内富文本、多种字体；自动换行后行高不会自动增加（需手动“自动调整行高”）。
- 筛选条件不会在数据变化后自动重新应用（重新打开筛选菜单点确定即可）；每个工作表只有一个筛选区域；包含合并单元格的区域不能排序。
- 条件格式没有“使用公式”的规则类型；图表只能使用连续区域，没有组合图、次坐标轴、趋势线。
- 撤销历史不跨重新加载保留；样式表只增不减。
- 崩溃安全依赖操作日志：小事务（≤ 4000 个单元格）在提交时立即写日志；更大的事务靠随后约 50 ms 触发的快照保存，在此窗口内崩溃会丢失这一次操作。关闭页面时的最后一次保存不保证完成（已提交的小事务仍由日志保证）。
- 多标签页是“单写者 + 只读跟随”，不是实时协同编辑。
- 编码探测只覆盖 UTF-8 / UTF-16 / Shift_JIS / GBK；EUC-JP、Big5、EUC-KR 等可能被误判（导入对话框可手动指定列出的几种编码）。
- CSV 超过 1,048,576 行或 16,384 列的部分会被截断（有提示）；CSV 导出的是显示值（例如只显示日期的单元格会丢失时间部分）。
- 查找中的正则表达式在主线程执行，病态的表达式可能让页面卡住。
- 打印通过生成 DOM 表格实现，最多 5000 行 × 100 列；分页、页眉页脚由浏览器决定。
- 粘贴/填充/排序等大批量操作在主线程同步执行（一百万单元格约 0.6 秒），单次操作上限 400 万单元格。
- 命名区域只有工作簿级作用域；批注是纯文本。
- 函数说明已翻译，但**参数名没有翻译**（保持英文）。

## 许可

MIT。
