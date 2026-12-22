# Lumen — 一门小而完整的编程语言

Lumen 是一门动态类型的脚本语言，连同它的全部工具链一起，用 **C11 从零写成，只依赖 libc / POSIX**，没有任何第三方库。一个 `lumen` 可执行文件里包含：

- 手写的词法分析器和解析器（带错误恢复，一次能报出多个错误，并指出行、列和出错位置）
- AST → 字节码编译器（带常量折叠）和栈式虚拟机
- 精确的标记-清除垃圾回收器
- 标准库：字符串、列表、map、数学、JSON、时间、正则表达式、文件与系统访问
- 沙箱：指令数、内存、调用深度、输出量、运行时间五种限制
- 工具：运行、交互环境（REPL）、静态检查、**代码格式化器**、字节码反汇编、测试运行器
- 一个网页版 Playground（HTTP 服务器和前端页面都内嵌在二进制里）

所有诊断信息、命令行输出和网页界面都支持 **中文 / 日本語 / English**。

```
// 你好，Lumen
class Shape {
    init(name) { this.name = name }
    describe() { return "${this.name}，面积 ${this.area()}" }
}

class Rect < Shape {
    init(w, h) {
        super.init("矩形")
        this.w = w
        this.h = h
    }
    area() { return this.w * this.h }
}

fn classify(v) {
    return match v {
        0 => "零"
        [first, ...rest] => "列表，开头是 ${first}"
        {type: "circle", r} => "半径 ${r} 的圆"
        n if type(n) == "int" && n < 0 => "负数"
        _ => "其他"
    }
}

print(Rect(3, 4).describe())                       // 矩形，面积 12
print([0, [1, 2], {type: "circle", r: 2}, -5].map(classify))
```

## 目录

- [快速开始](#快速开始)
- [语言速览](#语言速览)
- [工具](#工具)
- [Playground](#playground)
- [沙箱与限制](#沙箱与限制)
- [嵌入到 C 程序](#嵌入到-c-程序)
- [三种语言](#三种语言)
- [测试](#测试)
- [基准测试](#基准测试)
- [实现概览](#实现概览)
- [局限](#局限)

## 快速开始

需要：C11 编译器（gcc 或 clang）、GNU make、POSIX 系统（在 Linux 上开发和测试）。

```sh
make                              # 生成 ./lumen
./lumen run examples/01_hello.lm  # 运行程序（也可以写成 ./lumen examples/01_hello.lm）
./lumen repl                      # 交互环境
./lumen serve                     # 启动 Playground，浏览器打开 http://127.0.0.1:3900/
./lumen help                      # 全部命令
```

安装到系统：`make install PREFIX=/usr/local`（只安装一个文件 `$PREFIX/bin/lumen`；`make uninstall` 删除）。

用 Docker：`docker build -t lumen . && docker run --rm -p 3900:3900 lumen`（多阶段构建，以非 root 用户运行 Playground）。

`examples/` 目录里的程序都可以直接运行：

| 文件 | 内容 |
|------|------|
| `01_hello.lm` | 变量、插值、基本运算 |
| `02_closures.lm` | 闭包、高阶函数、柯里化 |
| `03_classes.lm` | 类与继承 |
| `04_patterns.lm` | 模式匹配，含一个小表达式求值器 |
| `05_json.lm` | JSON 解析与生成 |
| `06_errors.lm` | 异常、自定义错误、`finally`、调用栈 |
| `07_algorithms.lm` | 快排、二分查找、素数筛、最大公约数 |
| `08_cjk_text.lm` | 中日文文本处理、中文标识符 |
| `09_generators.lm` | 生成器与惰性序列 |
| `10_collections.lm` | 列表与 map、词频统计 |
| `11_regex.lm` | 正则表达式与通配符 |
| `12_limits.lm` | 死循环（用来演示沙箱限制） |
| `modules_demo.lm` | 模块导入（需要文件访问） |
| `files_demo.lm` | 文件读写 |
| `embedding/host.c` | 把解释器嵌入 C 程序 |

## 语言速览

完整的参考手册在 [docs/language.md](docs/language.md)。这里是一份速览。

```
// 变量与常量；换行或分号结束语句
let count = 0
const LIMIT = 10

// 整数是 64 位的，溢出会报错（E0304），不会悄悄回绕
print(2 ** 62, 7 / 2, 7 % 2, 7.0 / 2)        // 4611686018427387904 3 1 3.5

// 字符串是 UTF-8，长度、下标、切片都按"字"（码点）算
let s = "こんにちは、世界 🌍"
print(len(s), s[6..8], s[-1])                 // 10 世界 🌍
print("插值：${count + 1}，${s.upper()}")

// 列表、map、区间
let xs = [3, 1, 2]
let user = {name: "小明", tags: ["a", "b"]}
xs.push(4)
print(xs.sort(), user["name"], (1..=5).to_list(), [0, ...xs])

// if 和 match 是表达式
let kind = if count % 2 == 0 { "偶数" } else { "奇数" }

// 循环
for i, x in xs { print(i, x) }
for key, value in user { print(key, value) }
while count < LIMIT { count += 1 }

// 函数：默认参数、可变参数、闭包
fn make_counter(step = 1) {
    let n = 0
    return fn() {
        n += step
        return n
    }
}
fn sum(...nums) { return nums.reduce(fn(a, b) => a + b, 0) }

// 异常
try {
    print([1, 2][5])
} catch e {
    print(e.code, e.message)                  // E0307 下标 5 越界（长度为 2）
} finally {
    print("清理")
}

// 生成器
fn naturals() {
    let n = 0
    while true {
        yield n
        n += 1
    }
}
print(naturals().take(5))                     // [0, 1, 2, 3, 4]

// 模块
import "./lib/geometry.lm" as geo
```

语言特性一览：

| 类别 | 内容 |
|------|------|
| 类型 | `nil`、布尔、64 位整数、浮点数、UTF-8 字符串、列表、map、区间、函数、类、模块、生成器 |
| 变量 | `let` / `const`，块作用域，未定义的名字在编译期报错 |
| 运算符 | 算术、比较、逻辑（短路）、位运算、`**`、`??`、`in`、`is`、区间 `..` / `..=` |
| 控制流 | `if/else`、`while`、`for … in`、`break`、`continue`、`match`（字面量、多选、区间、列表 / map 解构、守卫） |
| 函数 | 一等函数、闭包、默认参数、可变参数、调用时展开 `f(...xs)`、箭头函数 |
| 面向对象 | 类、方法、`init`、单继承、`super`、`is` |
| 异常 | `try/catch/finally`、`throw` 任意值、带错误码和调用栈（文件:行:列）的 `Error` |
| 模块 | `import "文件" as 名字`，按文件缓存，检测循环导入 |
| 生成器 | `yield`，可用于 `for`，支持无限序列 |
| 标准库 | 字符串 / 列表 / map 方法、`math`、`json`、`time`、`re`、`fs`、`os` |

## 工具

所有工具都在同一个 `lumen` 可执行文件里。全局选项 `--lang zh|ja|en` 选择输出语言。

| 命令 | 作用 |
|------|------|
| `lumen run <文件> [参数...]` | 运行程序。`lumen <文件.lm>` 是简写，`-` 表示从标准输入读 |
| `lumen repl` | 交互环境 |
| `lumen check <文件>... [--json]` | 只做语法和编译期检查，不运行 |
| `lumen fmt <文件>... [--check]` | 格式化源文件 |
| `lumen disasm <文件>` | 显示编译出的字节码 |
| `lumen test <目录或文件>` | 运行测试 |
| `lumen serve [--host H] [--port P] [--workers N]` | 启动 Playground |
| `lumen version` / `lumen help` | 版本 / 帮助 |

**退出码**：`0` 成功；`1` 运行时错误、检查发现问题、测试失败或 `fmt --check` 发现未格式化的文件；`2` 命令行用法错误；`65` 语法 / 编译错误；`66` 读不到输入文件；`124` 触发资源限制；`os.exit(n)` 则是 `n`。

### 错误信息长什么样

```
$ lumen run demo.lm
错误[E0303]: 除以零
调用栈：
  at divide (demo.lm:2:12)
  at <main> (demo.lm:5:7)

$ lumen check demo2.lm
错误[E0109]: 此处需要表达式，却遇到 ')'
  --> demo2.lm:1:9
    1 | let a = )
      |         ^
错误[E0109]: 此处需要表达式，却遇到 ')'
  --> demo2.lm:4:10
    4 | print(1 +)
      |          ^
demo2.lm：2 个错误
```

每个错误都有稳定的错误码（`E0109` 等，见 [docs/language.md](docs/language.md#13-错误码一览)），换语言时错误码不变。解析器遇到语法错误后会跳到下一条语句继续分析，一次最多报告 50 个错误；语法全部正确之后才会报告编译期错误（未定义的变量、给常量赋值等）。

`lumen check --json` 输出便于编辑器或 CI 使用的 JSON：

```json
{"files":[{"file":"demo2.lm","ok":false,"diagnostics":[
  {"code":"E0109","severity":"error","line":1,"column":9,"length":1,"message":"此处需要表达式，却遇到 ')'"},
  {"code":"E0109","severity":"error","line":4,"column":10,"length":1,"message":"此处需要表达式，却遇到 ')'"}]}],"ok":false}
```

行号和列号从 1 开始，列按码点计。

### REPL

```
$ lumen repl
Lumen 1.0.0 交互环境 - 输入 :help 查看帮助，:quit 退出
>>> let xs = [1, 2, 3]
>>> xs.map(fn(x) {
...     return x * x
... })
[1, 4, 9]
>>> :history
```

- 表达式的结果自动显示；括号或代码块没闭合时自动进入续行（空行取消）。
- 出错后环境保留，可以继续输入。
- 命令：`:help`、`:quit`、`:history`（本次会话输入过的内容）、`:redo N`（重新执行第 N 条）、`:reset`（清空环境）、`:lang zh|ja|en`。
- 没有行编辑和方向键历史（那需要 readline 之类的库）；可以配合 `rlwrap lumen repl` 使用。

### 格式化器

`lumen fmt` 根据语法树重新排版：4 空格缩进、运算符两侧加空格、一行一条语句、连续空行压成一行、超过 100 列的列表 / map / 参数自动逐项换行。

- **保留注释**（行注释、块注释、行尾注释都在）。
- **幂等**：对已经格式化的代码再跑一次，结果完全相同。
- 字符串和数字字面量原样保留，不改变程序含义。
- 有语法错误的文件不会被改动（退出码 65）。
- `--check` 只检查不修改，适合放进 CI；文件名写 `-` 时从标准输入读、向标准输出写。

### 测试运行器

`lumen test <目录>` 会运行目录里所有 `test_*.lm` 和 `*_test.lm` 文件：先执行文件顶层代码，再依次调用每个名字以 `test_` 开头的顶层函数，用 `assert`、`assert_eq`、`assert_throws` 做断言。

```
// test_math.lm
fn test_addition() {
    assert_eq(1 + 1, 2)
}

fn test_overflow_is_an_error() {
    assert_throws(fn() => math.max_int + 1, "E0304")
}
```

```
$ lumen test .
./test_math.lm
  [通过] test_addition
  [通过] test_overflow_is_an_error
2 个通过，0 个失败（共 1 个文件）
```

每个文件在全新的解释器里运行，互不影响；任何测试失败时退出码为 1。

### 反汇编

```
$ lumen disasm examples/02_closures.lm
== <script> (arity=0, upvalues=0, max_stack=10, 186 bytes) ==
0000     2  CLOSURE              0 ; <fn make_counter>
0003     |  DEF_GLOBAL           0 ; make_counter
...
```

## Playground

```sh
./lumen serve                 # 默认只监听 127.0.0.1:3900
./lumen serve --port 3950 --workers 16
```

浏览器里可以：

- 在带**行号和语法高亮**的编辑器里写代码（高亮用的分词器是自己写的 JS）
- 点"运行"或按 **Ctrl+Enter** 执行，右侧显示输出
- 出错时在下方列出**本地化的诊断信息**，并在行号栏**标红出错的行**；点击诊断跳到出错位置
- 从 **12 个示例**里挑选
- 一键**格式化**、查看**字节码**
- **分享**：把代码编码进网址的 `#` 部分，复制给别人即可打开同样的代码（代码不经过服务器保存）
- 切换界面语言（中文 / 日本語 / English），默认跟随浏览器语言，并记住你的选择

安全设计：

- 每次运行都在一个 **fork 出来的子进程**里以沙箱模式执行，并设置了 rlimit（CPU 时间、地址空间、禁止写文件、禁止创建进程、限制文件描述符数量）。父进程从不解析或执行用户代码，所以恶意程序最多弄坏自己的子进程。
- 父进程还有一道墙上时钟：子进程超时未结束就被强制杀掉，页面会收到一条正常的"超出时间限制"错误。
- 服务器是单线程事件循环，能同时处理几百个连接；同时运行的子进程数有上限（`--workers`，默认 8），其余请求排队。
- 请求头上限 8KB、请求体上限 256KB，读写各有 10 秒超时，慢客户端不会拖住别人。
- 响应带严格的 CSP（`default-src 'none'; script-src 'self'; …`），页面没有任何内联脚本或内联样式；所有程序输出都用 `textContent` 写入页面。
- 带 `Origin` 头的跨站 POST 会被拒绝。
- 默认只监听本机。**如果要对公网开放，请放在反向代理后面并自行加上访问频率限制和 HTTPS**——这两样服务器本身没有。

接口（都是 `POST`，请求体就是源码文本，`?lang=zh|ja|en` 选择诊断语言，返回 JSON）：`/api/run`、`/api/check`、`/api/format`、`/api/disasm`。

## 沙箱与限制

`lumen run --sandbox <文件>` 用和 Playground 相同的方式运行不可信的代码：

- `fs`、`os`、`import`、`time.sleep` 全部禁用（调用时抛出 `E0420`），`input()` 恒返回 `nil`；
- 语言里本来就没有创建进程或访问网络的接口；
- 启用下表中的默认限制。

| 限制 | 选项 | 沙箱默认值 | 普通模式默认值 | 触发时的错误 |
|------|------|-----------|----------------|--------------|
| 指令数 | `--max-instructions N` | 5000 万 | 不限 | `E0401` |
| 堆内存 | `--max-heap-mb N` | 64 MiB | 不限 | `E0403` |
| 调用深度 | `--max-depth N` | 500 | 10000 | `E0402` |
| 输出量 | `--max-output-kb N` | 256 KiB | 不限 | `E0404` |
| 运行时间 | `--timeout-ms N` | 3000 毫秒 | 不限 | `E0405` |

这些选项不加 `--sandbox` 也可以单独使用（值为 0 表示不限）。触发指令数、内存、输出或时间限制时，程序被干净地终止并返回退出码 124；这类错误**不能被 `try/catch` 捕获**，否则恶意程序可以把超时吞掉继续跑。调用过深（`E0402`）是普通错误，可以捕获。

其他固定上限：单个字符串或列表的一次分配不超过 1 GiB；源文件不超过 16 MB；嵌套不超过 200 层；每个函数最多 255 个局部变量槽位。

## 嵌入到 C 程序

解释器的全部代码都在 `src/` 里（除 `main.c` 外），可以直接和你的 C 程序一起编译。`examples/embedding/host.c` 是一个完整的例子（`make embed-demo` 构建并运行），核心只有几行：

```c
#include "lumen.h"

Limits limits;
limits_sandbox(&limits);              // 或 limits_default(&limits)
vm_init(&limits, true);               // true = 沙箱模式

StrBuf output;
sb_init(&output);
vm.capture = &output;                 // 捕获程序输出

vm.gc_disabled++;                     // 创建对象期间暂停 GC
define_builtin("host_square", OBJ_VAL(native_new(host_square, "host_square", 1, 1)));
ObjModule *module = module_new(string_cstr("script"), string_cstr("<script>"));
vm_push(OBJ_VAL(module));
vm.gc_disabled--;

DiagList diags;
diag_init(&diags);
RunStatus status = vm_run_source(module, source, strlen(source), &diags, false, NULL);
// RUN_OK / RUN_COMPILE_ERROR（看 diags）/ RUN_RUNTIME_ERROR（用 vm_error_text 取错误文本）
vm_free();
```

需要知道的限制：解释器状态是**进程内唯一的全局变量**，同一时刻只能有一个实例，也不是线程安全的；`src/lumen.h` 是内部头文件，没有承诺过稳定的 ABI。

## 三种语言

| 位置 | 如何选择语言 |
|------|--------------|
| 命令行 | `--lang zh\|ja\|en`；否则看环境变量 `LUMEN_LANG`；再否则看 `LC_ALL` / `LC_MESSAGES` / `LANG`；都没有则用英文 |
| REPL | 同上，另外可以用 `:lang` 随时切换 |
| Playground | 右上角下拉框；默认取浏览器语言；选择会被记住；诊断信息按所选语言返回 |

编译错误、运行时错误、限制错误、命令行帮助和提示、REPL 消息、网页界面全部有三种语言的版本。消息表在 `src/msgs_zh.h`、`src/msgs_ja.h`、`src/msgs_en.h`（界面文案在 `web/i18n.js`），自动化测试会检查三张表的键集合完全一致、占位符完全一致。

## 测试

```sh
make test       # 全部功能测试：正常模式 + GC 压力模式，外加格式化器、命令行、沙箱、健壮性、C 单元测试；有 node 时再跑前端单元测试和服务器滥用测试
make asan       # 用 AddressSanitizer + UndefinedBehaviorSanitizer 重新编译并跑同一套测试
make valgrind   # 在 valgrind 下跑一组有代表性的命令
make fuzz       # 模糊测试（ASan 构建），FUZZ_ITERS=20000 FUZZ_SEED=1 可调
make e2e        # 浏览器端到端测试（需要 node 和 Playwright；没有时自动跳过）
```

测试的组成：

| 部分 | 内容 |
|------|------|
| `tests/lang/*.lm` + `.out` | 黄金测试：程序的标准输出必须与期望文件逐字节相同 |
| `tests/errors/*.lm` + `.expect` | 期望出错的程序：检查退出码、错误码和出错位置 |
| `tests/unit/test_*.lm` | 用 Lumen 自己写的单元测试（`lumen test`），覆盖运算、字符串、集合、函数、类、模式、异常、生成器、标准库 |
| `tests/modules/` | 模块导入、循环导入、导入出错 |
| `tests/fmt/` | 格式化器的期望输出 |
| `tools/unit_test.c` | C 层单元测试：词法分析器、UTF-8、消息表、格式化器 |
| `tests/run.sh` | 总入口；以上语言测试在**正常模式和 `LUMEN_GC_STRESS=1`（每次分配都触发 GC）下各跑一遍**；再跑格式化幂等性（`fmt(fmt(x)) == fmt(x)`，且格式化后的程序行为不变）、命令行、沙箱和健壮性测试 |
| `tests/web_unit.test.js` | 界面文案三语一致性、高亮分词器 |
| `tests/server.test.js` | 服务器接口与滥用测试（死循环、内存炸弹、输出洪水、超大请求、慢客户端、200 个并发运行……） |
| `tests/e2e.test.js` | Playwright 驱动真实浏览器的端到端测试 |
| `tools/fuzz.c` | 模糊测试器：随机字节、词法单元杂烩、合法程序变异、按语法生成的程序 |

最近一次完整运行的结果（Linux x86-64，gcc 13 / clang 18）：

| 命令 | 结果 |
|------|------|
| `make test`（gcc 13） | `tests/run.sh`：626 项通过，0 失败（其中语言测试在正常模式和 GC 压力模式下各跑一遍：每遍 162 项检查 + 99 个 Lumen 单元测试；格式化器 67 项、命令行 67 项、沙箱 25 项、健壮性 28 项、C 单元测试 114 项、嵌入示例 1 项）；前端单元测试 211 项通过；服务器接口与滥用测试 89 项通过 |
| `make CC=clang test`（clang 18） | 与上面相同：626 + 211 + 89，全部通过 |
| `make asan` | ASan + UBSan 构建下：C 单元测试 114 项、`tests/run.sh` 511 项、服务器测试 89 项全部通过；没有任何 sanitizer 报告，退出时没有内存泄漏 |
| `make valgrind` | 45 条有代表性的命令，0 个错误，0 字节泄漏 |
| `make fuzz` | 默认 20000 次迭代通过；开发过程中最后一版代码另外累计跑了约 20 万次迭代（4 个种子 × 5 万次），无崩溃、无挂起、无 sanitizer 报告 |
| `make e2e` | Chromium 中 47 个检查点全部通过 |

两个编译器下都以 `-std=c11 -Wall -Wextra -Wpedantic -Werror` 编译，没有警告。

`tests/unit/test_regress.lm` 等处记录了对抗性测试中发现并修复的真实缺陷。

## 基准测试

`make bench` 运行 `bench/` 下的四个程序，各跑 3 次取最快的一次，并与同一台机器上的 `python3` 对比（两边程序逻辑相同，并且会先核对输出一致）。

在一台 4 核 Intel Xeon 2.30GHz 的 Linux 虚拟机上（gcc 13 `-O2`，CPython 3.13.18），连续两次运行的结果：

| 程序 | 内容 | Lumen | python3 | python 用时 / Lumen 用时 |
|------|------|-------|---------|--------------------------|
| `fib` | 递归计算 fib(30) | 71~72 ms | 82~85 ms | 约 1.15~1.2 倍（Lumen 略快） |
| `loops` | 500 万次循环里的整数 / 浮点运算 | 172~179 ms | 303~306 ms | 约 1.7 倍（Lumen 较快） |
| `strings` | 20 万次插值、`join`、`split`、2 万次 `+=` 拼接 | 385~403 ms | 71~72 ms | 约 0.18 倍（**Lumen 慢 5 倍多**） |
| `maps` | 30 万次 map 插入 / 查找 / 删除、词频统计 | 133~142 ms | 125~127 ms | 约 0.9 倍（Lumen 略慢） |

字符串基准明显落后，原因很具体：Lumen 的所有字符串都是驻留的，每创建一个字符串都要算哈希、查驻留表；`s += "ab"` 每次都要拷贝并重新哈希整个字符串（CPython 对这种写法有原地扩容的优化），大量存活的小字符串也让每次 GC 更贵。

怎么读这些数字：Lumen 是一个没有 JIT、没有内联缓存、没有针对性优化的朴素字节码解释器；CPython 则是优化了三十年的成熟实现。这里只是为了说明"量级差不多"，不代表一般情况下谁更快。时间包含进程启动（Lumen 每次启动要编译一小段用 Lumen 写的前导库）。

## 实现概览

```
源码 ──lexer.c──▶ 词法单元 ──parser.c──▶ AST ──compiler.c──▶ 字节码 ──vm.c──▶ 运行
                                         │
                                         └──fmt.c──▶ 格式化后的源码
```

| 文件 | 内容 |
|------|------|
| `src/lexer.c` | 词法分析：UTF-8 标识符、字符串插值、Go 风格的换行规则 |
| `src/parser.c` | 递归下降 + 优先级爬升；错误恢复；限制嵌套深度（十万层括号也只是一条干净的错误） |
| `src/compiler.c` | AST → 字节码；跟踪真实栈深度；常量折叠；`try/finally` 用"内联 finally 块 + 静态异常表"实现 |
| `src/vm.c` | 栈式虚拟机：调用、闭包（上值）、类、异常展开、生成器、模块导入、各项限制 |
| `src/memory.c` | 分配器与标记-清除 GC（灰色工作栈，不递归；驻留字符串表是弱引用） |
| `src/object.c` | 对象、全部驻留的字符串、两种自己实现的哈希表（开放寻址表、保持插入顺序的 map） |
| `src/lib_core.c` | 全局函数、字符串 / 列表 / map / 区间方法；高阶方法（`map`、`filter`、带比较函数的 `sort` 等）是用 Lumen 自身写的前导库 |
| `src/lib_ext.c` | `math`、`json`、`time`、`re`、`fs`、`os` |
| `src/regex.c` | 正则引擎：解析成语法树 → 编译成指令 → Pike VM（不回溯） |
| `src/fmt.c` | 格式化器 |
| `src/disasm.c` | 反汇编 |
| `src/server.c` | Playground 的 HTTP 服务器（poll 事件循环 + fork 沙箱子进程） |
| `src/i18n.c`、`src/msgs_*.h` | 三语消息表 |
| `src/main.c` | 命令行、REPL、测试运行器 |
| `web/` | Playground 前端（构建时由 `tools/embed.c` 嵌入二进制） |

一些实现上的选择：

- **值**是 16 字节的带标签联合体；整数和浮点数不分配内存。
- **整数溢出**用编译器内建的溢出检查指令检测。
- **GC 只在分配对象时触发**（缓冲区扩容不会），这让原生函数里"刚创建的对象在下一次对象分配之前是安全的"成为一条简单可靠的规则。`LUMEN_GC_STRESS=1` 让每次对象分配都做一次完整回收，测试套件靠它来暴露遗漏的根。
- **生成器**挂起时把自己的栈帧拷到堆上，并把仍然打开的上值改指向这块保存区；恢复时再指回栈上。
- **调用 Lumen 函数不使用 C 栈**（解释循环不重入），所以调用深度只受 `--max-depth` 限制，深递归不会让解释器崩溃。

## 局限

说清楚没做到的地方：

**语言**

- 没有尾调用优化；没有运算符重载、静态方法、访问控制、多继承；`print(对象)` 的显示形式不能自定义。
- 生成器只能向外 `yield`，不能向里回送值（没有 `send`）；没有 `async/await`。
- `let` 不支持解构（解构只能在 `match` 里做）；没有三元运算符（用 `if` 表达式）。
- 模式里的标识符总是绑定，不能直接和已有变量比较（要用守卫）。
- 整数只有 64 位，没有大整数；溢出是错误。
- `upper()` / `lower()` 只转换 ASCII 字母；字符串比较按码点顺序，不做语言相关的排序；没有 Unicode 规范化，"字符"指码点而不是字形簇（带组合符号或 ZWJ 的 emoji 会算成多个字符）。
- `==` 比较嵌套很深（超过 64 层）、自引用或元素极多（一次比较超过约 200 万个节点）的容器时会退化为"不相等"，而不是继续比下去。
- 正则不支持反向引用、环视、命名分组、忽略大小写和 `\x`/`\u` 转义；`^` `$` 总是按行匹配；最多 9 个捕获组。
- `time.format` / `time.date` 只有 UTC，没有时区和日期解析；`math.random` 不是密码学安全的，且每次启动种子相同。
- 在引用点之后才用 `let`/`fn` 重新定义内置函数名（如 `print`）时，之前编译的引用仍指向内置函数。
- 单个函数编译后的跳转距离不能超过 65535 字节（非常长的函数体或循环体会报 `E0207`）。

**工具**

- REPL 没有行编辑、补全和方向键历史。
- 格式化器的排版规则是固定的，不可配置；它不会折行过长的二元表达式和方法链，只会给列表 / map / 调用参数逐项换行；夹在表达式中间的注释会被移到该语句的行尾或下一行（不会丢失）。
- `lumen check` 只做语法和名字解析层面的检查，没有类型检查。
- `lumen test` 没有按名字筛选、并行运行、覆盖率统计。
- 没有调试器、语言服务器（LSP）、包管理器。

**运行时与性能**

- 朴素的字节码解释器，没有 JIT；所有字符串都驻留，反复拼接长字符串是 O(n²)。
- GC 是"全停顿"的非分代标记-清除，堆很大时停顿会变长。
- 解释器状态是全局的：一个进程里只能有一个实例，不支持多线程。
- 个别原生函数（例如在极长的字符串里做最坏情况的子串查找）执行期间不会检查超时。`lumen run` 设置了时间上限时有一个兜底计时器，Playground 由父进程强制终止子进程；这两种兜底生效时，程序此前尚未刷新的输出会丢失。
- 指令数限制每 1024 条指令检查一次，所以统计值和触发点都是近似的。

**Playground**

- 服务器没有 HTTPS、没有访问频率限制、没有账号；只支持 IPv4。对公网开放前请放到反向代理后面。
- 不支持 `Transfer-Encoding: chunked` 的请求体（浏览器的 `fetch` 不会这样发）。
- 编辑器是"透明 textarea 叠在高亮层上"的轻量实现：没有自动缩进、括号匹配、多光标；几千行以上的代码每次按键都会整体重新高亮，会变慢。
- 分享链接把代码放在网址里，代码太长（编码后超过约 6 万字符）时无法分享。
- 沙箱依赖 rlimit 和"语言里没有危险接口"，没有使用 seccomp、命名空间或 chroot；以 root 身份运行时 `RLIMIT_NPROC` 不生效（但语言本身没有创建进程的途径）。

**平台与验证范围**

- 只在 Linux x86-64 上用 gcc 13 和 clang 18 构建和测试过。代码只用了 C11 和 POSIX 接口，但没有在 macOS、BSD 或其他架构上验证过；不支持 Windows。
- `Dockerfile` 没有实际构建过（开发环境里没有 Docker）。
- 浏览器端到端测试只跑了 Chromium。
- **文档语言**：`README.md` 和 `docs/language.md` 只有中文版；日文和英文用户可以依靠三语的命令行帮助（`lumen --lang ja help`）、诊断信息和 Playground 界面，但没有对应语言的长文档。源码注释是中文。
