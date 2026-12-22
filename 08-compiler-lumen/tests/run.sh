#!/bin/sh
# Lumen 测试总入口：sh tests/run.sh <lumen 可执行文件>
# 依次在"正常模式"和"GC 压力模式"（LUMEN_GC_STRESS=1）下运行黄金测试、错误测试、单元测试、
# 格式化器幂等性测试，再运行命令行与沙箱测试。
BIN=${1:-./lumen}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
case "$BIN" in /*) ;; *) BIN="$ROOT/$BIN" ;; esac
TMP=$(mktemp -d "${TMPDIR:-/tmp}/lumen-test.XXXXXX") || exit 1
trap 'rm -rf "$TMP"' EXIT INT TERM
cd "$ROOT" || exit 1
unset LUMEN_LANG LC_ALL LC_MESSAGES
LANG=C
export LANG

pass=0
fail=0
ok() { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); echo "FAIL: $*"; }

# 运行程序并与期望输出比较：golden <源文件> <期望输出文件>
golden() {
    "$BIN" run "$1" > "$TMP/out" 2> "$TMP/err"
    code=$?
    if [ $code -ne 0 ]; then bad "$mode $1 (exit $code): $(head -3 "$TMP/err")"; return; fi
    if cmp -s "$TMP/out" "$2"; then ok; else bad "$mode $1: output differs from $2"; diff "$2" "$TMP/out" | head -5; fi
}

run_language_suite() {
    for f in tests/lang/*.lm; do golden "$f" "${f%.lm}.out"; done
    for f in examples/[0-9]*.lm; do
        name=$(basename "$f" .lm)
        [ -f "tests/examples_out/$name.out" ] && golden "$f" "tests/examples_out/$name.out"
    done
    golden examples/modules_demo.lm tests/examples_out/modules_demo.out
    golden tests/modules/main.lm tests/modules/main.out
    golden tests/modules/throws_user.lm tests/modules/throws_user.out

    # 期望出错的程序：.expect 第一行是退出码，其余每行是 stderr 中必须出现的片段
    for f in tests/errors/*.lm; do
        exp="${f%.lm}.expect"
        "$BIN" run "$f" > "$TMP/out" 2> "$TMP/err"
        code=$?
        want=$(head -1 "$exp")
        good=1
        [ "$code" = "$want" ] || good=0
        tail -n +2 "$exp" > "$TMP/needles"
        while IFS= read -r needle; do
            [ -z "$needle" ] && continue
            grep -qF -- "$needle" "$TMP/err" || { good=0; echo "  missing: $needle"; }
        done < "$TMP/needles"
        if [ $good = 1 ]; then ok; else bad "$mode $f (exit $code, want $want): $(head -2 "$TMP/err")"; fi
    done

    # 导入相关的错误
    "$BIN" run tests/modules/cycle_a.lm > "$TMP/out" 2> "$TMP/err"
    if [ $? = 1 ] && grep -q "E0502" "$TMP/err"; then ok; else bad "$mode import cycle"; fi
    "$BIN" run tests/modules/self_import.lm > "$TMP/out" 2> "$TMP/err"
    if [ $? = 1 ] && grep -q "E0502" "$TMP/err" && ! grep -q unreachable "$TMP/out"; then ok; else bad "$mode self import"; fi
    "$BIN" run tests/modules/bad_syntax_user.lm > "$TMP/out" 2> "$TMP/err"
    if [ $? = 1 ] && grep -q "E0501" "$TMP/err" && grep -q "E0503" "$TMP/out"; then ok; else bad "$mode import errors"; fi

    # Lumen 自身编写的单元测试
    "$BIN" test tests/unit > "$TMP/out" 2> "$TMP/err"
    code=$?
    n=$(grep -c '\[pass\]' "$TMP/out")
    nf=$(grep -c '\[FAIL\]' "$TMP/out")
    pass=$((pass + n))
    fail=$((fail + nf))
    if [ $code -ne 0 ] || [ "$n" -lt 90 ]; then bad "$mode unit tests (exit $code, $n passed)"; grep -A4 '\[FAIL\]' "$TMP/out" | head -20; fi
}

run_fmt_suite() {
    # 幂等性：fmt(fmt(x)) == fmt(x)；格式化后的程序行为不变
    for f in tests/lang/*.lm examples/*.lm examples/lib/*.lm tests/unit/*.lm tests/fmt/*.lm tests/modules/*.lm tests/modules/sub/*.lm; do
        case "$f" in */bad_syntax.lm) continue ;; esac
        [ -f "$f" ] || continue
        "$BIN" fmt - < "$f" > "$TMP/f1" 2> "$TMP/err" || { bad "fmt $f: $(head -2 "$TMP/err")"; continue; }
        "$BIN" fmt - < "$TMP/f1" > "$TMP/f2" 2> "$TMP/err" || { bad "fmt(fmt) $f: $(head -2 "$TMP/err")"; continue; }
        if cmp -s "$TMP/f1" "$TMP/f2"; then ok; else bad "fmt not idempotent: $f"; diff "$TMP/f1" "$TMP/f2" | head -6; fi
        exp=""
        case "$f" in
            tests/lang/*) exp="${f%.lm}.out" ;;
            examples/[0-9]*) exp="tests/examples_out/$(basename "$f" .lm).out" ;;
        esac
        if [ -n "$exp" ] && [ -f "$exp" ]; then
            cp "$TMP/f1" "$TMP/prog.lm"
            "$BIN" run "$TMP/prog.lm" > "$TMP/out" 2> "$TMP/err"
            # 调用栈里带文件名的示例只比较与路径无关的部分
            sed "s#$TMP/prog.lm#SRC#g" "$TMP/out" > "$TMP/out1"
            sed "s#$f#SRC#g" "$exp" > "$TMP/exp1"
            if cmp -s "$TMP/out1" "$TMP/exp1"; then ok; else bad "fmt changed behaviour: $f"; diff "$TMP/exp1" "$TMP/out1" | head -5; fi
        fi
        if [ -f "${f%.lm}.expected" ]; then
            if cmp -s "$TMP/f1" "${f%.lm}.expected"; then ok; else bad "fmt output: $f"; diff "${f%.lm}.expected" "$TMP/f1" | head -8; fi
        fi
    done
    # 单元测试文件格式化后仍然全部通过
    mkdir -p "$TMP/unitfmt"
    for f in tests/unit/*.lm; do "$BIN" fmt - < "$f" > "$TMP/unitfmt/$(basename "$f")"; done
    if "$BIN" test "$TMP/unitfmt" > "$TMP/out" 2>&1; then ok; else bad "formatted unit tests fail"; grep -A3 FAIL "$TMP/out" | head; fi
}

expect_exit() { # expect_exit <期望退出码> <描述> <命令...>
    want=$1; what=$2; shift 2
    "$@" > "$TMP/out" 2> "$TMP/err"
    code=$?
    if [ "$code" = "$want" ]; then ok; else bad "$what: exit $code, want $want: $(head -2 "$TMP/err")"; fi
}
has() { # has <文件> <片段> <描述>
    if grep -qF -- "$2" "$1"; then ok; else bad "$3: missing '$2'"; head -3 "$1"; fi
}

run_cli_suite() {
    expect_exit 0 "i18n-check" "$BIN" i18n-check
    has "$TMP/out" "0 problem(s)" "i18n-check"
    expect_exit 0 "version" "$BIN" version
    has "$TMP/out" "lumen 1." "version"
    expect_exit 2 "no args" "$BIN"
    expect_exit 0 "help en" "$BIN" --lang en help
    has "$TMP/out" "Usage:" "help en"
    expect_exit 0 "help zh" "$BIN" --lang zh help
    has "$TMP/out" "用法：" "help zh"
    expect_exit 0 "help ja" "$BIN" help --lang=ja
    has "$TMP/out" "使い方：" "help ja"
    LUMEN_LANG=ja "$BIN" help > "$TMP/out" 2>&1; has "$TMP/out" "使い方：" "LUMEN_LANG"
    LANG=zh_CN.UTF-8 "$BIN" help > "$TMP/out" 2>&1; has "$TMP/out" "用法：" "LANG fallback"
    LANG=ja_JP.UTF-8 LUMEN_LANG=en "$BIN" help > "$TMP/out" 2>&1; has "$TMP/out" "Usage:" "LUMEN_LANG beats LANG"
    expect_exit 2 "bad lang" "$BIN" --lang xx help
    expect_exit 2 "unknown command" "$BIN" frobnicate
    has "$TMP/err" "frobnicate" "unknown command"
    expect_exit 66 "missing file" "$BIN" run "$TMP/nope.lm"
    expect_exit 2 "run without file" "$BIN" run
    expect_exit 2 "bad option" "$BIN" run --bogus 1 x.lm

    # 三种语言的诊断
    for l in en zh ja; do
        "$BIN" --lang $l run tests/errors/runtime_div_zero.lm > "$TMP/out" 2> "$TMP/err"
        case $l in en) w="division by zero" ;; zh) w="除以零" ;; ja) w="ゼロによる除算" ;; esac
        has "$TMP/err" "$w" "runtime message $l"
        "$BIN" --lang $l check tests/errors/syntax_expected_expr.lm > "$TMP/out" 2> "$TMP/err"
        case $l in en) w="expected an expression" ;; zh) w="此处需要表达式" ;; ja) w="式が必要です" ;; esac
        has "$TMP/err" "$w" "syntax message $l"
    done

    # check
    expect_exit 0 "check ok" "$BIN" check examples/01_hello.lm
    expect_exit 1 "check bad" "$BIN" check tests/errors/syntax_multiple_errors.lm
    n=$(grep -c '^error\[' "$TMP/err")
    if [ "$n" -ge 3 ]; then ok; else bad "error recovery reported only $n errors"; fi
    expect_exit 1 "check --json" "$BIN" check --json tests/errors/compile_undefined.lm examples/01_hello.lm
    has "$TMP/out" '"code":"E0201"' "check json code"
    has "$TMP/out" '"line":2,"column":12' "check json position"
    has "$TMP/out" '"ok":false' "check json ok flag"
    if command -v python3 > /dev/null 2>&1; then
        if python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert len(d["files"])==2 and d["files"][1]["ok"]' "$TMP/out"; then ok; else bad "check --json is not valid JSON"; fi
    fi
    # check 不会执行程序
    printf 'print("SHOULD NOT RUN")\n' > "$TMP/norun.lm"
    "$BIN" check "$TMP/norun.lm" > "$TMP/out" 2>&1
    if grep -q "SHOULD NOT RUN" "$TMP/out"; then bad "check executed the program"; else ok; fi

    # fmt
    printf 'let   x=1\nif x>0{print( x )}\n' > "$TMP/ugly.lm"
    expect_exit 1 "fmt --check dirty" "$BIN" fmt --check "$TMP/ugly.lm"
    expect_exit 0 "fmt in place" "$BIN" fmt "$TMP/ugly.lm"
    expect_exit 0 "fmt --check clean" "$BIN" fmt --check "$TMP/ugly.lm"
    printf 'let x = 1\nif x > 0 {\n    print(x)\n}\n' > "$TMP/pretty.lm"
    if cmp -s "$TMP/ugly.lm" "$TMP/pretty.lm"; then ok; else bad "fmt result unexpected"; cat "$TMP/ugly.lm"; fi
    expect_exit 65 "fmt syntax error" "$BIN" fmt --check tests/errors/syntax_expected_expr.lm

    # disasm
    expect_exit 0 "disasm" "$BIN" disasm examples/02_closures.lm
    has "$TMP/out" "CLOSURE" "disasm closure"
    has "$TMP/out" "== make_counter" "disasm function header"
    has "$TMP/out" "RETURN" "disasm return"
    # 常量折叠：1 + 2 * 3 直接编译为常量 7
    printf 'print(1 + 2 * 3)\n' > "$TMP/fold.lm"
    "$BIN" disasm "$TMP/fold.lm" > "$TMP/out" 2>&1
    has "$TMP/out" "INT8                 7" "constant folding"
    if grep -q "ADD\|MUL" "$TMP/out"; then bad "constant folding left arithmetic"; else ok; fi

    # test 子命令
    expect_exit 1 "test with failures" "$BIN" test tests/cli/test_fail.lm
    has "$TMP/out" "1 passed, 2 failed" "test summary"
    has "$TMP/out" "E0331" "test failure detail"
    expect_exit 66 "test missing dir" "$BIN" test "$TMP/none"

    # REPL：多行输入、表达式回显、错误后继续、历史与命令
    printf 'let a = 2\nfn sq(x) {\n  return x * x\n}\nsq(a) + 1\n"s" + 1\na\n:history\n:lang zh\n1/0\n:help\n:nope\n:reset\na\n[1,\n2]\n:quit\n' | "$BIN" --lang en repl > "$TMP/out" 2> "$TMP/err"
    has "$TMP/out" "5" "repl echo"
    has "$TMP/out" "[1, 2]" "repl multiline list"
    has "$TMP/out" "  3  sq(a) + 1" "repl history"
    has "$TMP/out" "显示本帮助" "repl help zh"
    has "$TMP/err" "E0301" "repl runtime error"
    has "$TMP/err" "除以零" "repl lang switch"
    has "$TMP/err" "E0201" "repl reset forgets variables"
    has "$TMP/err" ":nope" "repl unknown command"
    printf 'let x = (1 +\n' | "$BIN" repl > "$TMP/out" 2> "$TMP/err"
    has "$TMP/err" "E010" "repl incomplete input at EOF"
    printf 'os.exit(7)\nprint("no")\n' | "$BIN" repl > "$TMP/out" 2>&1
    if [ $? = 7 ] && ! grep -q no "$TMP/out"; then ok; else bad "repl os.exit"; fi

    # 命令行参数、退出码、标准输入
    printf 'print(os.args())\nos.exit(3)\n' > "$TMP/args.lm"
    expect_exit 3 "os.exit code" "$BIN" run "$TMP/args.lm" a "b c"
    has "$TMP/out" '["a", "b c"]' "os.args"
    printf 'print(1 + 1)\n' | "$BIN" run - > "$TMP/out" 2>&1; has "$TMP/out" "2" "run from stdin"
    printf 'let l = input()\nprint(l.upper(), input())\n' > "$TMP/in.lm"
    printf 'héllo\n' | "$BIN" "$TMP/in.lm" > "$TMP/out" 2>&1; has "$TMP/out" "HéLLO nil" "input()"
    # 文件读写
    printf 'let p = os.args()[0]\nfs.write(p, "一\\n")\nfs.append(p, "二\\n")\nprint(fs.read(p).lines(), fs.exists(p), fs.is_dir(p))\nfs.remove(p)\nprint(fs.exists(p))\ntry { fs.read(p) } catch e { print(e.code) }\nprint(fs.list_dir(os.args()[1]).contains("in.lm"))\n' > "$TMP/fs.lm"
    "$BIN" "$TMP/fs.lm" "$TMP/data.txt" "$TMP" > "$TMP/out" 2>&1
    has "$TMP/out" '["一", "二"] true false' "fs read/write"
    has "$TMP/out" "E0505" "fs error code"
    printf '\377\376' > "$TMP/bin.dat"
    printf 'try { fs.read(os.args()[0]) } catch e { print(e.code) }\n' > "$TMP/fsbin.lm"
    "$BIN" "$TMP/fsbin.lm" "$TMP/bin.dat" > "$TMP/out" 2>&1; has "$TMP/out" "E0345" "fs.read invalid utf-8"
}

sandbox_case() { # sandbox_case <描述> <期望退出码> <期望错误码> <程序文本> [额外选项...]
    what=$1; want=$2; ecode=$3; prog=$4; shift 4
    printf '%s\n' "$prog" > "$TMP/sb.lm"
    start=$(date +%s)
    "$BIN" run --sandbox "$@" "$TMP/sb.lm" > "$TMP/out" 2> "$TMP/err"
    code=$?
    end=$(date +%s)
    if [ "$code" = "$want" ] && { [ -z "$ecode" ] || grep -q "$ecode" "$TMP/err"; } && [ $((end - start)) -le 20 ]; then ok
    else bad "sandbox $what: exit $code (want $want), $(head -1 "$TMP/err"), $((end - start))s"; fi
}

run_sandbox_suite() {
    sandbox_case "infinite loop" 124 "E0401\|E0405" 'while true { }'
    sandbox_case "timeout" 124 "E0405" 'let n = 0
while true { n += 1 }' --max-instructions 0 --timeout-ms 300
    sandbox_case "instruction limit" 124 "E0401" 'let n = 0
while true { n += 1 }' --max-instructions 100000
    sandbox_case "uncatchable limit" 124 "E0401" 'while true { try { while true { } } catch e { } finally { print("x") } }' --max-instructions 200000
    sandbox_case "memory bomb list" 124 "E0403" 'let xs = []
while true { xs.push([1, 2, 3, 4, 5, 6, 7, 8]) }'
    sandbox_case "memory bomb string" 124 "E0403" 'let s = "x"
while true { s = s + s }'
    sandbox_case "memory bomb repeat" 124 "E0403" 'print(len("x" * 1000000000))'
    sandbox_case "memory bomb range" 124 "E0403" 'print((0..100000000000).to_list().len())'
    sandbox_case "memory bomb map" 124 "E0403" 'let m = {}
let i = 0
while true { m[i] = "v${i}"; i += 1 }'
    sandbox_case "memory dag print" 124 "E040" 'let a = [1]
for i in 0..40 { a = [a, a] }
print(a)'
    sandbox_case "memory dag json" 124 "E040" 'let a = [1]
for i in 0..40 { a = [a, a] }
print(json.stringify(a).len())'
    sandbox_case "output flood" 124 "E0404" 'while true { print("spam spam spam spam spam spam") }'
    sandbox_case "deep recursion" 1 "E0402" 'fn f(n) { return f(n + 1) }
f(0)'
    sandbox_case "recursion caught then loop" 124 "E0401\|E0405" 'fn f(n) { return f(n + 1) }
while true { try { f(0) } catch e { } }'
    sandbox_case "fs disabled" 1 "E0420" 'fs.read("/etc/passwd")'
    sandbox_case "fs write disabled" 1 "E0420" 'fs.write("/tmp/lumen_should_not_exist", "x")'
    sandbox_case "os disabled" 1 "E0420" 'print(os.env("HOME"))'
    sandbox_case "exit disabled" 1 "E0420" 'os.exit(0)'
    sandbox_case "import disabled" 1 "E0420" 'import "./x.lm"'
    sandbox_case "sleep disabled" 1 "E0420" 'time.sleep(100)'
    sandbox_case "regex bomb" 0 "" 'print(re.test("(a*)*b", "a" * 5000))'
    sandbox_case "generator flood" 124 "E040" 'fn g() { while true { yield [1, 2, 3] } }
let keep = []
for x in g() { keep.push(x) }'
    sandbox_case "uninterruptible native (watchdog)" 124 "E0405" 'let h = "a" * 3000000
print(h.replace("a" * 1500000 + "b", "x").len())' --timeout-ms 500
    [ -e /tmp/lumen_should_not_exist ] && bad "sandbox wrote a file"
    # 沙箱里正常的程序照常运行
    expect_exit 0 "sandbox normal program" "$BIN" run --sandbox examples/07_algorithms.lm
    # 输出限制：超限前的输出仍然保留
    printf 'for i in 0..100000 { print("line ${i}") }\n' > "$TMP/flood.lm"
    "$BIN" run --sandbox --max-output-kb 1 "$TMP/flood.lm" > "$TMP/out" 2> "$TMP/err"
    sz=$(wc -c < "$TMP/out")
    if [ "$sz" -le 1024 ] && [ "$sz" -gt 900 ] && grep -q E0404 "$TMP/err"; then ok; else bad "output limit kept $sz bytes"; fi
}

run_robustness_suite() {
    # 十万层括号：必须是干净的错误而不是栈溢出
    awk 'BEGIN { for (i = 0; i < 100000; i++) printf "("; printf "1"; for (i = 0; i < 100000; i++) printf ")"; printf "\n" }' > "$TMP/deep.lm"
    expect_exit 65 "100k parens" "$BIN" run "$TMP/deep.lm"
    has "$TMP/err" "E0110" "100k parens code"
    expect_exit 65 "100k parens fmt" "$BIN" fmt --check "$TMP/deep.lm"
    awk 'BEGIN { for (i = 0; i < 100000; i++) printf "["; printf "\n" }' > "$TMP/deep2.lm"
    expect_exit 1 "100k brackets check" "$BIN" check "$TMP/deep2.lm"
    awk 'BEGIN { for (i = 0; i < 100000; i++) printf "{"; printf "\n" }' > "$TMP/deep3.lm"
    expect_exit 1 "100k braces check" "$BIN" check "$TMP/deep3.lm"
    awk 'BEGIN { printf "let x = "; for (i = 0; i < 100000; i++) printf "-"; printf "1\n" }' > "$TMP/deep4.lm"
    expect_exit 1 "100k unary minus" "$BIN" check "$TMP/deep4.lm"
    awk 'BEGIN { printf "let x = 1"; for (i = 0; i < 100000; i++) printf " + 1"; printf "\n" }' > "$TMP/long.lm"
    expect_exit 1 "100k-term sum" "$BIN" check "$TMP/long.lm"
    has "$TMP/err" "E0117" "long chain code"
    awk 'BEGIN { printf "let x = a"; for (i = 0; i < 100000; i++) printf ".b"; printf "\n" }' > "$TMP/chain.lm"
    expect_exit 1 "100k member chain" "$BIN" check "$TMP/chain.lm"
    awk 'BEGIN { printf "let x = 2"; for (i = 0; i < 100000; i++) printf " ** 2"; printf "\n" }' > "$TMP/pow.lm"
    expect_exit 1 "100k power chain" "$BIN" check "$TMP/pow.lm"
    awk 'BEGIN { for (i = 0; i < 5000; i++) printf "if a { "; printf "\n" }' > "$TMP/ifs.lm"
    expect_exit 1 "nested ifs" "$BIN" check "$TMP/ifs.lm"
    awk 'BEGIN { printf "let s = \""; for (i = 0; i < 3000; i++) printf "${\""; printf "\n" }' > "$TMP/interp.lm"
    expect_exit 1 "nested interpolation" "$BIN" check "$TMP/interp.lm"
    awk 'BEGIN { printf "let x = match 1 { "; for (i = 0; i < 3000; i++) printf "[[[["; printf "\n" }' > "$TMP/pat.lm"
    expect_exit 1 "nested patterns" "$BIN" check "$TMP/pat.lm"
    # 巨大的字面量
    awk 'BEGIN { printf "let s = \""; for (i = 0; i < 2000000; i++) printf "x"; printf "\"\nprint(len(s))\n" }' > "$TMP/bigstr.lm"
    "$BIN" run "$TMP/bigstr.lm" > "$TMP/out" 2>&1; has "$TMP/out" "2000000" "2MB string literal"
    awk 'BEGIN { printf "let xs = ["; for (i = 0; i < 100000; i++) printf "%d,", i; printf "]\nprint(xs.len(), xs.sum())\n" }' > "$TMP/biglist.lm"
    "$BIN" run "$TMP/biglist.lm" > "$TMP/out" 2>&1; has "$TMP/out" "100000 4999950000" "100k-element list literal"
    awk 'BEGIN { printf "let m = {"; for (i = 0; i < 20000; i++) printf "k%d: %d,", i, i; printf "}\nprint(m.len(), m[\"k19999\"])\n" }' > "$TMP/bigmap.lm"
    "$BIN" run "$TMP/bigmap.lm" > "$TMP/out" 2>&1; has "$TMP/out" "20000 19999" "20k-entry map literal"
    awk 'BEGIN { printf "let n = "; for (i = 0; i < 5000; i++) printf "9"; printf "\n" }' > "$TMP/bignum.lm"
    expect_exit 65 "5000-digit integer" "$BIN" run "$TMP/bignum.lm"
    has "$TMP/err" "E0105" "huge integer code"
    awk 'BEGIN { printf "print(1"; for (i = 0; i < 400; i++) printf "0"; printf ".0)\n" }' > "$TMP/bigfloat.lm"
    "$BIN" run "$TMP/bigfloat.lm" > "$TMP/out" 2>&1; has "$TMP/out" "inf" "huge float literal"
    awk 'BEGIN { for (i = 0; i < 3000; i++) printf "let v%d = %d\n", i, i; printf "print(v2999)\n" }' > "$TMP/manyglobals.lm"
    "$BIN" run "$TMP/manyglobals.lm" > "$TMP/out" 2>&1; has "$TMP/out" "2999" "3000 globals"
    awk 'BEGIN { printf "fn f() {\n"; for (i = 0; i < 300; i++) printf "let v%d = %d\n", i, i; printf "}\n" }' > "$TMP/manylocals.lm"
    expect_exit 65 "300 locals" "$BIN" run "$TMP/manylocals.lm"
    has "$TMP/err" "E0208" "too many locals code"
    awk 'BEGIN { printf "fn f(x) {\n"; for (i = 0; i < 9000; i++) printf "if x { x = x + 1 }\n"; printf "}\n" }' > "$TMP/bigfn.lm"
    "$BIN" check "$TMP/bigfn.lm" > "$TMP/out" 2> "$TMP/err"
    code=$?
    if [ $code = 0 ] || grep -q E0207 "$TMP/err"; then ok; else bad "big function: exit $code"; fi
    awk 'BEGIN { printf "while true {\n"; for (i = 0; i < 9000; i++) printf "print(1, 2, 3)\n"; printf "}\n" }' > "$TMP/bigloop.lm"
    expect_exit 1 "loop body too large" "$BIN" check "$TMP/bigloop.lm"
    has "$TMP/err" "E0207" "jump too far code"
    # 随机二进制垃圾
    head -c 20000 /dev/urandom > "$TMP/garbage.lm"
    "$BIN" check "$TMP/garbage.lm" > "$TMP/out" 2> "$TMP/err"; code=$?
    if [ $code = 1 ]; then ok; else bad "garbage input: exit $code"; fi
    # 错误数量有上限
    awk 'BEGIN { for (i = 0; i < 5000; i++) printf "let = )\n" }' > "$TMP/manyerr.lm"
    "$BIN" check "$TMP/manyerr.lm" > "$TMP/out" 2> "$TMP/err"
    n=$(grep -c '^error\[' "$TMP/err")
    if [ "$n" -le 51 ] && grep -q E0116 "$TMP/err"; then ok; else bad "error cap: $n errors"; fi
    # 超长的一行不会刷屏
    awk 'BEGIN { printf "let x = \""; for (i = 0; i < 100000; i++) printf "y"; printf "\" @\n" }' > "$TMP/longline.lm"
    "$BIN" check "$TMP/longline.lm" > "$TMP/out" 2> "$TMP/err"
    sz=$(wc -c < "$TMP/err")
    if [ "$sz" -lt 2000 ]; then ok; else bad "diagnostic for long line is $sz bytes"; fi
}

for mode in normal gc-stress; do
    if [ $mode = gc-stress ]; then LUMEN_GC_STRESS=1; export LUMEN_GC_STRESS; fi
    before=$((pass + fail))
    run_language_suite
    echo "[$mode] language suite: $((pass + fail - before)) checks, $fail failure(s) so far"
done
unset LUMEN_GC_STRESS
before=$((pass + fail)); run_fmt_suite; echo "[fmt] $((pass + fail - before)) checks, $fail failure(s) so far"
before=$((pass + fail)); run_cli_suite; echo "[cli] $((pass + fail - before)) checks, $fail failure(s) so far"
before=$((pass + fail)); run_sandbox_suite; echo "[sandbox] $((pass + fail - before)) checks, $fail failure(s) so far"
before=$((pass + fail)); run_robustness_suite; echo "[robustness] $((pass + fail - before)) checks, $fail failure(s) so far"
if [ -x "$ROOT/build/unit_tests" ] && [ -z "$SKIP_C_UNIT" ]; then
    if "$ROOT/build/unit_tests" > "$TMP/out" 2>&1; then
        n=$(grep -c '^ok' "$TMP/out"); pass=$((pass + n)); echo "[c-unit] $n checks"
    else
        bad "C unit tests"; tail -5 "$TMP/out"
    fi
fi

if [ -x "$ROOT/build/embed_demo" ] && [ -z "$SKIP_C_UNIT" ]; then
    "$ROOT/build/embed_demo" > "$TMP/out" 2>&1
    code=$?
    if [ $code = 0 ] && grep -qF "[1, 4, 9]" "$TMP/out" && grep -qF "E0401, limit" "$TMP/out" && grep -qF "E0420" "$TMP/out"; then
        ok; echo "[embed] 1 check"
    else
        bad "embedding demo (exit $code)"; head -5 "$TMP/out"
    fi
fi

echo "TOTAL: $pass passed, $fail failed"
[ $fail = 0 ]
