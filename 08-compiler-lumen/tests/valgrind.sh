#!/bin/sh
# 在 valgrind (memcheck) 下运行一组有代表性的命令：任何内存错误或泄漏都算失败
BIN=${1:-./lumen}
cd "$(dirname "$0")/.." || exit 1
if ! command -v valgrind > /dev/null 2>&1; then
    echo "[valgrind] SKIPPED: valgrind is not installed"
    exit 0
fi
TMP=$(mktemp -d "${TMPDIR:-/tmp}/lumen-vg.XXXXXX") || exit 1
trap 'rm -rf "$TMP"' EXIT INT TERM
VG="valgrind -q --error-exitcode=99 --leak-check=full --show-leak-kinds=all --errors-for-leak-kinds=all"
pass=0
fail=0
vg() { # vg <期望退出码> <描述> <参数...>
    want=$1; what=$2; shift 2
    $VG "$BIN" "$@" > "$TMP/out" 2> "$TMP/err" < /dev/null
    code=$?
    if [ "$code" = "$want" ] && ! grep -q "^==" "$TMP/err"; then pass=$((pass + 1))
    else fail=$((fail + 1)); echo "FAIL: $what (exit $code, want $want)"; grep "^==" "$TMP/err" | head -12; fi
}
for f in examples/0*.lm examples/1[01]*.lm examples/modules_demo.lm tests/lang/*.lm tests/modules/main.lm tests/modules/throws_user.lm; do
    vg 0 "run $f" run "$f"
done
vg 0 "unit tests" test tests/unit
vg 1 "failing tests" test tests/cli/test_fail.lm
for f in tests/errors/runtime_div_zero.lm tests/errors/runtime_stack_overflow.lm tests/errors/runtime_uncaught_custom.lm tests/modules/cycle_a.lm tests/modules/bad_syntax_user.lm; do
    vg 1 "run $f" run "$f"
done
for f in tests/errors/syntax_multiple_errors.lm tests/errors/compile_undefined.lm tests/errors/invalid_utf8.lm tests/errors/syntax_unterminated_string.lm; do
    vg 65 "run $f" run "$f"
done
vg 1 "check --json" check --json tests/errors/compile_const_assign.lm examples/03_classes.lm
vg 0 "fmt --check" fmt --check tests/fmt/basic.expected
vg 1 "fmt --check dirty" fmt --check tests/fmt/comments.lm
vg 0 "disasm" disasm examples/09_generators.lm
vg 124 "sandbox loop" run --sandbox --max-instructions 200000 examples/12_limits.lm
printf 'let xs = []\nwhile true { xs.push("x" * 100) }\n' > "$TMP/bomb.lm"
vg 124 "sandbox memory" run --sandbox --max-heap-mb 4 "$TMP/bomb.lm"
printf 'while true { print("flood") }\n' > "$TMP/flood.lm"
vg 124 "sandbox output" run --sandbox "$TMP/flood.lm"
printf 'os.exit(4)\n' > "$TMP/exit.lm"
vg 4 "os.exit" run "$TMP/exit.lm"
vg 0 "help" --lang ja help
vg 0 "i18n-check" i18n-check
awk 'BEGIN { for (i = 0; i < 100000; i++) printf "("; printf "\n" }' > "$TMP/deep.lm"
vg 65 "100k parens" run "$TMP/deep.lm"
head -c 5000 /dev/urandom > "$TMP/garbage.lm"
vg 1 "garbage check" check "$TMP/garbage.lm"
printf 'let a = 1\nfn f(x) {\n return x + a\n}\nf(2)\n[1,\n2]\n1/0\n:history\n:reset\na\n' > "$TMP/repl.txt"
$VG "$BIN" repl < "$TMP/repl.txt" > "$TMP/out" 2> "$TMP/err"
if [ $? = 0 ] && ! grep -q "^==" "$TMP/err" && grep -q "^3$" "$TMP/out"; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL: repl"; grep "^==" "$TMP/err" | head; fi
LUMEN_GC_STRESS=1 $VG "$BIN" run tests/lang/gc_heavy.lm > "$TMP/out" 2> "$TMP/err"
if [ $? = 0 ] && ! grep -q "^==" "$TMP/err"; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL: gc stress under valgrind"; grep "^==" "$TMP/err" | head; fi
echo "[valgrind] $pass passed, $fail failed"
[ $fail = 0 ]
