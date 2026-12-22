/* 把 Lumen 嵌入 C 程序的最小示例：make embed-demo && build/embed_demo
 * 演示：注册一个原生函数、在沙箱限制下运行脚本、捕获输出、处理错误。
 * 注意：解释器状态是进程内唯一的全局变量 vm，同一时刻只能有一个实例，且不是线程安全的。 */
#include "lumen.h"

/* 原生函数：args[0..argc) 是参数；出错时先调用 vm_error 再返回 false */
static bool host_square(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_INT(args[0])) return vm_error(E0310, "host_square", "int");
    int64_t r;
    if (__builtin_mul_overflow(AS_INT(args[0]), AS_INT(args[0]), &r)) return vm_error(E0304);
    *out = INT_VAL(r);
    return true;
}

static int run_script(const char *title, const char *src) {
    Limits limits;
    limits_sandbox(&limits); /* 沙箱默认限制：指令数、堆、输出、时间、调用深度 */
    limits.max_instructions = 2000000;
    vm_init(&limits, true); /* true = 沙箱模式：fs / os / import 全部禁用 */

    StrBuf output;
    sb_init(&output);
    vm.capture = &output; /* 程序输出写进缓冲区而不是标准输出 */

    /* 创建对象期间暂停 GC，创建完压栈使其可达 */
    vm.gc_disabled++;
    define_builtin("host_square", OBJ_VAL(native_new(host_square, "host_square", 1, 1)));
    ObjModule *module = module_new(string_cstr("script"), string_cstr("<script>"));
    vm_push(OBJ_VAL(module));
    vm.gc_disabled--;

    DiagList diags;
    diag_init(&diags);
    RunStatus status = vm_run_source(module, src, strlen(src), &diags, false, NULL);

    printf("== %s ==\n", title);
    if (output.len) fwrite(output.data, 1, output.len, stdout);
    if (status == RUN_COMPILE_ERROR) {
        diag_print(stdout, &diags, "<script>", src, strlen(src));
    } else if (status == RUN_RUNTIME_ERROR) {
        StrBuf text;
        sb_init(&text);
        vm_error_text(&text);
        printf("[%s%s] %s", vm_error_code(), vm.fatal ? ", limit" : "", text.data);
        sb_free(&text);
    }
    diag_free(&diags);
    sb_free(&output);
    vm_free();
    return status == RUN_OK ? 0 : 1;
}

int main(void) {
    i18n_set_lang(LANG_ZH);
    int failures = 0;
    failures += run_script("正常运行", "print(\"7 的平方是\", host_square(7))\nprint([1, 2, 3].map(host_square))");
    failures += run_script("运行时错误", "print(host_square(\"x\"))") == 1 ? 0 : 1;
    failures += run_script("语法错误", "let x = )") == 1 ? 0 : 1;
    failures += run_script("死循环被限制终止", "while true { }") == 1 ? 0 : 1;
    failures += run_script("沙箱禁止访问文件", "fs.read(\"/etc/passwd\")") == 1 ? 0 : 1;
    return failures;
}
