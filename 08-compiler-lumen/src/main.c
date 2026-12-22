/* lumen 命令行入口：run / repl / check / fmt / disasm / test / serve / version */
#include <dirent.h>
#include <errno.h>
#include <signal.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <unistd.h>

#include "lumen.h"

enum { EXIT_OK = 0, EXIT_RUNTIME = 1, EXIT_USAGE = 2, EXIT_COMPILE = 65, EXIT_NOINPUT = 66, EXIT_LIMIT = 124 };

static void say(FILE *out, char *owned) {
    fprintf(out, "%s\n", owned);
    free(owned);
}

static int usage_error(char *owned) {
    fprintf(stderr, "lumen: ");
    say(stderr, owned);
    return EXIT_USAGE;
}

/* 读取源文件；"-" 表示标准输入 */
static char *load_source(const char *path, size_t *len) {
    char *src;
    if (strcmp(path, "-") == 0) {
        StrBuf sb;
        sb_init(&sb);
        char buf[8192];
        size_t n;
        while ((n = fread(buf, 1, sizeof buf, stdin)) > 0) {
            sb_append(&sb, buf, n);
            if (sb.len > 16u * 1024 * 1024) break;
        }
        if (!sb.data) sb_append(&sb, "", 0);
        *len = sb.len;
        return sb.data;
    }
    src = read_file(path, len);
    if (!src) {
        fprintf(stderr, "lumen: ");
        say(stderr, trf(E0501, path, strerror(errno)));
    }
    return src;
}

static void print_runtime_error(void) {
    StrBuf sb;
    sb_init(&sb);
    vm_error_text(&sb);
    fflush(stdout);
    if (sb.data) fputs(sb.data, stderr);
    sb_free(&sb);
}

/* 运行结束后根据 VM 状态决定退出码 */
static int finish_run(RunStatus st, DiagList *diags, const char *path, const char *src, size_t len) {
    if (st == RUN_COMPILE_ERROR) {
        diag_print(stderr, diags, path, src, len);
        return EXIT_COMPILE;
    }
    if (st == RUN_RUNTIME_ERROR) {
        if (vm.exit_requested) return vm.exit_code;
        bool limit = vm.fatal;
        print_runtime_error();
        return limit ? EXIT_LIMIT : EXIT_RUNTIME;
    }
    return EXIT_OK;
}

static bool parse_num(const char *s, long long *out) {
    if (!s || !*s) return false;
    char *end;
    errno = 0;
    long long v = strtoll(s, &end, 10);
    if (errno || *end || v < 0) return false;
    *out = v;
    return true;
}

/* 兜底计时器：个别原生函数（例如在超长字符串里做最坏情况的子串查找）不会回到解释循环，
 * VM 自己的超时检查够不着。设置了时间上限时，再过 1 秒仍未结束就由信号处理函数直接退出。 */
static char watchdog_msg[512];

static void on_watchdog(int sig) {
    (void)sig;
    size_t n = strlen(watchdog_msg);
    ssize_t w = write(2, watchdog_msg, n);
    (void)w;
    _exit(EXIT_LIMIT);
}

static void arm_watchdog(int timeout_ms) {
    if (timeout_ms <= 0) return;
    char *m = trf(E0405, istr(timeout_ms));
    snprintf(watchdog_msg, sizeof watchdog_msg, "%s[E0405]: %s\n", tr(LBL_ERROR), m);
    free(m);
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_watchdog;
    sigaction(SIGALRM, &sa, NULL);
    struct itimerval it;
    memset(&it, 0, sizeof it);
    long total = (long)timeout_ms + 1000;
    it.it_value.tv_sec = total / 1000;
    it.it_value.tv_usec = (total % 1000) * 1000;
    setitimer(ITIMER_REAL, &it, NULL);
}

static int cmd_run(int argc, char **argv) {
    Limits lim;
    limits_default(&lim);
    bool sandbox = false;
    const char *file = NULL;
    int rest = argc;
    /* 先看是否有 --sandbox，它决定默认限制 */
    for (int i = 0; i < argc; i++) {
        if (argv[i][0] != '-' || strcmp(argv[i], "-") == 0) break;
        if (strcmp(argv[i], "--sandbox") == 0) {
            sandbox = true;
            limits_sandbox(&lim);
        }
    }
    for (int i = 0; i < argc; i++) {
        const char *a = argv[i];
        if (a[0] != '-' || strcmp(a, "-") == 0) {
            file = a;
            rest = i + 1;
            break;
        }
        long long v;
        if (strcmp(a, "--sandbox") == 0) continue;
        if (i + 1 >= argc || !parse_num(argv[i + 1], &v)) return usage_error(trf(CLI_BAD_OPTION, a));
        if (strcmp(a, "--max-instructions") == 0) lim.max_instructions = v;
        else if (strcmp(a, "--max-heap-mb") == 0 && v <= 1024 * 1024) lim.max_heap = (size_t)v * 1024 * 1024;
        else if (strcmp(a, "--max-depth") == 0 && v <= 1000000) lim.max_depth = (int)v;
        else if (strcmp(a, "--max-output-kb") == 0 && v <= 1024 * 1024) lim.max_output = (size_t)v * 1024;
        else if (strcmp(a, "--timeout-ms") == 0 && v <= 86400000) lim.timeout_ms = (int)v;
        else return usage_error(trf(CLI_BAD_OPTION, a));
        i++;
    }
    if (!file) return usage_error(trf(CLI_MISSING_ARG, "run"));
    size_t len = 0;
    char *src = load_source(file, &len);
    if (!src) return EXIT_NOINPUT;
    arm_watchdog(lim.timeout_ms);
    vm_init(&lim, sandbox);
    vm.argc = argc - rest;
    vm.argv = argv + rest;
    const char *shown = strcmp(file, "-") == 0 ? "<stdin>" : file;
    vm.gc_disabled++;
    ObjModule *mod = module_new(string_cstr("main"), string_cstr(shown));
    vm_push(OBJ_VAL(mod));
    vm.gc_disabled--;
    DiagList diags;
    diag_init(&diags);
    RunStatus st = vm_run_source(mod, src, len, &diags, false, NULL);
    int code = finish_run(st, &diags, shown, src, len);
    fflush(stdout);
    diag_free(&diags);
    free(src);
    vm_free();
    return code;
}

/* ---------- check ---------- */

static int cmd_check(int argc, char **argv) {
    bool json = false;
    int nfiles = 0;
    for (int i = 0; i < argc; i++) {
        if (strcmp(argv[i], "--json") == 0) json = true;
        else if (argv[i][0] == '-' && strcmp(argv[i], "-") != 0) return usage_error(trf(CLI_BAD_OPTION, argv[i]));
        else nfiles++;
    }
    if (nfiles == 0) return usage_error(trf(CLI_MISSING_ARG, "check"));
    int result = EXIT_OK;
    StrBuf js;
    sb_init(&js);
    sb_puts(&js, "{\"files\":[");
    bool first = true;
    for (int i = 0; i < argc; i++) {
        if (strcmp(argv[i], "--json") == 0) continue;
        const char *file = argv[i];
        const char *shown = strcmp(file, "-") == 0 ? "<stdin>" : file;
        size_t len = 0;
        char *src = load_source(file, &len);
        if (!src) {
            result = EXIT_NOINPUT;
            continue;
        }
        Limits lim;
        limits_default(&lim);
        vm_init(&lim, true);
        vm.gc_disabled++;
        ObjModule *mod = module_new(string_cstr("main"), string_cstr(shown));
        DiagList diags;
        diag_init(&diags);
        lumen_compile(src, len, mod, &diags, false, NULL);
        if (json) {
            if (!first) sb_putc(&js, ',');
            first = false;
            sb_puts(&js, "{\"file\":");
            sb_json_str(&js, shown, strlen(shown));
            sb_printf(&js, ",\"ok\":%s,\"diagnostics\":", diags.count ? "false" : "true");
            diag_json(&js, &diags);
            sb_putc(&js, '}');
        } else if (diags.count) {
            diag_print(stderr, &diags, shown, src, len);
            say(stderr, trf(CLI_CHECK_FAIL, shown, istr(diags.count)));
        } else {
            say(stdout, trf(CLI_CHECK_OK, shown));
        }
        if (diags.count && result == EXIT_OK) result = EXIT_RUNTIME;
        diag_free(&diags);
        vm.gc_disabled--;
        vm_free();
        free(src);
    }
    if (json) {
        sb_printf(&js, "],\"ok\":%s}", result == EXIT_OK ? "true" : "false");
        printf("%s\n", js.data);
    }
    sb_free(&js);
    return result;
}

/* ---------- fmt ---------- */

static int cmd_fmt(int argc, char **argv) {
    bool check = false;
    int nfiles = 0;
    for (int i = 0; i < argc; i++) {
        if (strcmp(argv[i], "--check") == 0) check = true;
        else if (argv[i][0] == '-' && strcmp(argv[i], "-") != 0) return usage_error(trf(CLI_BAD_OPTION, argv[i]));
        else nfiles++;
    }
    if (nfiles == 0) return usage_error(trf(CLI_MISSING_ARG, "fmt"));
    int result = EXIT_OK;
    for (int i = 0; i < argc; i++) {
        if (strcmp(argv[i], "--check") == 0) continue;
        const char *file = argv[i];
        bool is_stdin = strcmp(file, "-") == 0;
        const char *shown = is_stdin ? "<stdin>" : file;
        size_t len = 0;
        char *src = load_source(file, &len);
        if (!src) {
            result = EXIT_NOINPUT;
            continue;
        }
        DiagList diags;
        diag_init(&diags);
        char *out = lumen_format(src, len, &diags);
        if (!out) {
            diag_print(stderr, &diags, shown, src, len);
            result = EXIT_COMPILE;
        } else {
            size_t olen = strlen(out);
            bool same = olen == len && memcmp(out, src, len) == 0;
            if (check) {
                if (!same) {
                    say(stdout, trf(CLI_FMT_WOULD, shown));
                    if (result == EXIT_OK) result = EXIT_RUNTIME;
                }
            } else if (is_stdin) {
                fwrite(out, 1, olen, stdout);
            } else if (!same) {
                FILE *fp = fopen(file, "wb");
                if (!fp || fwrite(out, 1, olen, fp) != olen || fclose(fp) != 0) {
                    fprintf(stderr, "lumen: ");
                    say(stderr, trf(E0505, file, strerror(errno)));
                    result = EXIT_NOINPUT;
                } else {
                    say(stdout, trf(CLI_FMT_DONE, shown));
                }
            }
            free(out);
        }
        diag_free(&diags);
        free(src);
    }
    return result;
}

/* ---------- disasm ---------- */

static int cmd_disasm(int argc, char **argv) {
    if (argc < 1) return usage_error(trf(CLI_MISSING_ARG, "disasm"));
    const char *file = argv[0];
    const char *shown = strcmp(file, "-") == 0 ? "<stdin>" : file;
    size_t len = 0;
    char *src = load_source(file, &len);
    if (!src) return EXIT_NOINPUT;
    Limits lim;
    limits_default(&lim);
    vm_init(&lim, true);
    vm.gc_disabled++;
    ObjModule *mod = module_new(string_cstr("main"), string_cstr(shown));
    DiagList diags;
    diag_init(&diags);
    ObjFunction *fn = lumen_compile(src, len, mod, &diags, false, NULL);
    int code = EXIT_OK;
    if (!fn) {
        diag_print(stderr, &diags, shown, src, len);
        code = EXIT_COMPILE;
    } else {
        StrBuf sb;
        sb_init(&sb);
        disassemble(&sb, fn);
        fputs(sb.data ? sb.data : "", stdout);
        sb_free(&sb);
    }
    diag_free(&diags);
    vm.gc_disabled--;
    vm_free();
    free(src);
    return code;
}

/* ---------- test ---------- */

static int cmp_names(const void *a, const void *b) { return strcmp(*(const char *const *)a, *(const char *const *)b); }

static bool is_test_file(const char *name) {
    size_t n = strlen(name);
    if (n < 4 || strcmp(name + n - 3, ".lm") != 0) return false;
    return strncmp(name, "test_", 5) == 0 || (n > 8 && strcmp(name + n - 8, "_test.lm") == 0);
}

static void run_test_file(const char *path, int *passed, int *failed) {
    size_t len = 0;
    char *src = load_source(path, &len);
    printf("%s\n", path);
    if (!src) {
        (*failed)++;
        printf("  [%s] %s\n", tr(CLI_TEST_FAIL), tr(CLI_TEST_LOAD_FAIL));
        return;
    }
    Limits lim;
    limits_default(&lim);
    vm_init(&lim, false);
    vm.gc_disabled++;
    ObjModule *mod = module_new(string_cstr("main"), string_cstr(path));
    vm_push(OBJ_VAL(mod));
    vm.gc_disabled--;
    DiagList diags;
    diag_init(&diags);
    RunStatus st = vm_run_source(mod, src, len, &diags, false, NULL);
    if (st != RUN_OK) {
        (*failed)++;
        printf("  [%s] %s\n", tr(CLI_TEST_FAIL), tr(CLI_TEST_LOAD_FAIL));
        fflush(stdout);
        if (st == RUN_COMPILE_ERROR) diag_print(stderr, &diags, path, src, len);
        else print_runtime_error();
    } else {
        /* 按声明顺序调用所有 test_ 开头的全局函数 */
        for (int i = 0; i < mod->count; i++) {
            ObjString *name = mod->slot_names[i];
            if (strncmp(name->chars, "test_", 5) != 0 || !IS_CLOSURE(mod->globals[i])) continue;
            vm_clear_error();
            vm_push(mod->globals[i]);
            Value out;
            if (vm_call_host(mod->globals[i], 0, &out)) {
                (*passed)++;
                printf("  [%s] %s\n", tr(CLI_TEST_PASS), name->chars);
            } else {
                (*failed)++;
                printf("  [%s] %s\n", tr(CLI_TEST_FAIL), name->chars);
                StrBuf sb;
                sb_init(&sb);
                vm_error_text(&sb);
                /* 缩进错误详情 */
                const char *p = sb.data ? sb.data : "";
                while (*p) {
                    const char *e = strchr(p, '\n');
                    size_t n = e ? (size_t)(e - p) : strlen(p);
                    printf("      %.*s\n", (int)n, p);
                    p += n + (e ? 1 : 0);
                }
                sb_free(&sb);
                if (vm.exit_requested) break;
            }
            mod = AS_MODULE(vm.stack[0]);
        }
    }
    diag_free(&diags);
    free(src);
    vm_free();
}

static int cmd_test(int argc, char **argv) {
    if (argc < 1) return usage_error(trf(CLI_MISSING_ARG, "test"));
    const char *target = argv[0];
    struct stat st;
    if (stat(target, &st) != 0) {
        fprintf(stderr, "lumen: ");
        say(stderr, trf(E0501, target, strerror(errno)));
        return EXIT_NOINPUT;
    }
    int passed = 0, failed = 0, files = 0;
    if (S_ISDIR(st.st_mode)) {
        DIR *d = opendir(target);
        if (!d) {
            fprintf(stderr, "lumen: ");
            say(stderr, trf(E0501, target, strerror(errno)));
            return EXIT_NOINPUT;
        }
        char **names = NULL;
        int n = 0, cap = 0;
        struct dirent *de;
        while ((de = readdir(d)) != NULL) {
            if (!is_test_file(de->d_name)) continue;
            if (n == cap) {
                cap = cap ? cap * 2 : 16;
                names = xrealloc(names, sizeof(char *) * (size_t)cap);
            }
            names[n++] = xstrdup(de->d_name);
        }
        closedir(d);
        if (n) qsort(names, (size_t)n, sizeof(char *), cmp_names);
        for (int i = 0; i < n; i++) {
            StrBuf path;
            sb_init(&path);
            sb_puts(&path, target);
            if (path.len && path.data[path.len - 1] != '/') sb_putc(&path, '/');
            sb_puts(&path, names[i]);
            run_test_file(path.data, &passed, &failed);
            files++;
            sb_free(&path);
            free(names[i]);
        }
        free(names);
        if (files == 0) {
            say(stderr, trf(CLI_TEST_NONE, target));
            return EXIT_NOINPUT;
        }
    } else {
        run_test_file(target, &passed, &failed);
        files = 1;
    }
    say(stdout, trf(CLI_TEST_SUMMARY, istr(passed), istr(failed), istr(files)));
    return failed ? EXIT_RUNTIME : EXIT_OK;
}

/* ---------- repl ---------- */

static bool read_line(StrBuf *line) {
    line->len = 0;
    int c;
    bool any = false;
    while ((c = fgetc(stdin)) != EOF) {
        any = true;
        if (c == '\n') break;
        sb_putc(line, (char)c);
        if (line->len > 1024 * 1024) break;
    }
    if (!line->data) sb_append(line, "", 0);
    line->data[line->len] = '\0';
    if (line->len && line->data[line->len - 1] == '\r') line->data[--line->len] = '\0';
    return any;
}

static ObjModule *repl_new_env(void) {
    Limits lim;
    limits_default(&lim);
    vm_init(&lim, false);
    vm.gc_disabled++;
    ObjModule *mod = module_new(string_cstr("repl"), string_cstr("<repl>"));
    vm_push(OBJ_VAL(mod));
    vm.gc_disabled--;
    return mod;
}

/* 执行一段输入。返回 true 表示输入不完整，需要继续读下一行 */
static bool repl_eval(const char *src, size_t len, bool allow_more) {
    ObjModule *mod = AS_MODULE(vm.stack[0]);
    DiagList diags;
    diag_init(&diags);
    bool incomplete = false;
    vm_clear_error();
    vm.sp = vm.stack + 1;
    RunStatus st = vm_run_source(mod, src, len, &diags, true, &incomplete);
    if (st == RUN_COMPILE_ERROR && incomplete && allow_more) {
        diag_free(&diags);
        return true;
    }
    if (st == RUN_COMPILE_ERROR) diag_print(stderr, &diags, "<repl>", src, len);
    else if (st == RUN_RUNTIME_ERROR && !vm.exit_requested) print_runtime_error();
    fflush(stdout);
    fflush(stderr);
    diag_free(&diags);
    return false;
}

static int cmd_repl(void) {
    bool tty = isatty(0);
    repl_new_env();
    if (tty) say(stdout, trf(REPL_BANNER, LUMEN_VERSION));
    char **history = NULL;
    int nhist = 0, chist = 0;
    StrBuf line, pending;
    sb_init(&line);
    sb_init(&pending);
    int code = EXIT_OK;
    for (;;) {
        if (tty) {
            fputs(pending.len ? "... " : ">>> ", stdout);
            fflush(stdout);
        }
        if (!read_line(&line)) {
            /* 输入结束：把还没执行的内容按原样执行一次（会报出语法错误） */
            if (pending.len) repl_eval(pending.data, pending.len, false);
            break;
        }
        const char *text = line.data;
        if (pending.len == 0) {
            const char *p = text;
            while (*p == ' ' || *p == '\t') p++;
            if (*p == '\0') continue;
            if (*p == ':') {
                char cmd[32] = {0};
                char arg[64] = {0};
                sscanf(p, "%31s %63s", cmd, arg);
                if (strcmp(cmd, ":quit") == 0 || strcmp(cmd, ":q") == 0 || strcmp(cmd, ":exit") == 0) break;
                if (strcmp(cmd, ":help") == 0 || strcmp(cmd, ":h") == 0) {
                    puts(tr(REPL_HELP));
                } else if (strcmp(cmd, ":history") == 0) {
                    if (nhist == 0) puts(tr(REPL_HISTORY_EMPTY));
                    for (int i = 0; i < nhist; i++) {
                        /* 多行输入：后续行缩进对齐 */
                        printf("%3d  ", i + 1);
                        for (const char *q = history[i]; *q; q++) {
                            putchar(*q);
                            if (*q == '\n' && q[1]) fputs("     ", stdout);
                        }
                        if (history[i][0] && history[i][strlen(history[i]) - 1] != '\n') putchar('\n');
                    }
                } else if (strcmp(cmd, ":reset") == 0) {
                    vm_free();
                    repl_new_env();
                    puts(tr(REPL_RESET));
                } else if (strcmp(cmd, ":lang") == 0) {
                    Lang l;
                    if (i18n_parse_lang(arg, &l)) {
                        i18n_set_lang(l);
                        say(stdout, trf(REPL_LANG_SET, i18n_lang_name(l)));
                    } else {
                        say(stderr, trf(CLI_BAD_LANG, arg));
                    }
                } else if (strcmp(cmd, ":redo") == 0) {
                    long long k;
                    if (parse_num(arg, &k) && k >= 1 && k <= nhist) {
                        repl_eval(history[k - 1], strlen(history[k - 1]), false);
                    } else {
                        say(stderr, trf(REPL_UNKNOWN_CMD, p));
                    }
                } else {
                    say(stderr, trf(REPL_UNKNOWN_CMD, cmd));
                }
                fflush(stdout);
                if (vm.exit_requested) break;
                continue;
            }
        } else if (line.len == 0) {
            /* 续行状态下的空行：取消当前输入 */
            pending.len = 0;
            say(stderr, trf(REPL_CANCELLED));
            continue;
        }
        sb_append(&pending, text, line.len);
        sb_putc(&pending, '\n');
        if (repl_eval(pending.data, pending.len, true)) continue;
        if (nhist == chist) {
            chist = chist ? chist * 2 : 16;
            history = xrealloc(history, sizeof(char *) * (size_t)chist);
        }
        history[nhist++] = xstrdup(pending.data);
        pending.len = 0;
        if (vm.exit_requested) {
            code = vm.exit_code;
            break;
        }
    }
    if (tty) puts(tr(REPL_BYE));
    for (int i = 0; i < nhist; i++) free(history[i]);
    free(history);
    sb_free(&line);
    sb_free(&pending);
    vm_free();
    return code;
}

/* ---------- 入口 ---------- */

static bool has_suffix(const char *s, const char *suf) {
    size_t n = strlen(s), m = strlen(suf);
    return n >= m && strcmp(s + n - m, suf) == 0;
}

int main(int argc, char **argv) {
    i18n_init_from_env();
    int i = 1;
    while (i < argc && strncmp(argv[i], "--lang", 6) == 0) {
        const char *v = NULL;
        if (argv[i][6] == '=') {
            v = argv[i] + 7;
        } else if (argv[i][6] == '\0' && i + 1 < argc) {
            v = argv[++i];
        }
        Lang l;
        if (!v || !i18n_parse_lang(v, &l)) return usage_error(trf(CLI_BAD_LANG, v ? v : ""));
        i18n_set_lang(l);
        i++;
    }
    if (i >= argc) {
        say(stdout, trf(CLI_USAGE, LUMEN_VERSION));
        return EXIT_USAGE;
    }
    const char *cmd = argv[i];
    char **rest = argv + i + 1;
    int nrest = argc - i - 1;
    /* 允许把 --lang 写在子命令之后 */
    for (int k = 0; k < nrest; k++) {
        if (strcmp(cmd, "run") == 0 && rest[k][0] != '-') break;
        const char *v = NULL;
        int used = 0;
        if (strncmp(rest[k], "--lang=", 7) == 0) {
            v = rest[k] + 7;
            used = 1;
        } else if (strcmp(rest[k], "--lang") == 0 && k + 1 < nrest) {
            v = rest[k + 1];
            used = 2;
        }
        if (!used) continue;
        Lang l;
        if (!i18n_parse_lang(v, &l)) return usage_error(trf(CLI_BAD_LANG, v));
        i18n_set_lang(l);
        for (int j = k; j + used < nrest; j++) rest[j] = rest[j + used];
        nrest -= used;
        k--;
    }
    if (strcmp(cmd, "help") == 0 || strcmp(cmd, "--help") == 0 || strcmp(cmd, "-h") == 0) {
        say(stdout, trf(CLI_USAGE, LUMEN_VERSION));
        return EXIT_OK;
    }
    if (strcmp(cmd, "version") == 0 || strcmp(cmd, "--version") == 0 || strcmp(cmd, "-v") == 0) {
        printf("lumen %s\n", LUMEN_VERSION);
        return EXIT_OK;
    }
    if (strcmp(cmd, "run") == 0) return cmd_run(nrest, rest);
    if (strcmp(cmd, "repl") == 0) return cmd_repl();
    if (strcmp(cmd, "check") == 0) return cmd_check(nrest, rest);
    if (strcmp(cmd, "fmt") == 0) return cmd_fmt(nrest, rest);
    if (strcmp(cmd, "disasm") == 0) return cmd_disasm(nrest, rest);
    if (strcmp(cmd, "test") == 0) return cmd_test(nrest, rest);
    if (strcmp(cmd, "i18n-check") == 0) return i18n_selfcheck(stdout) ? EXIT_RUNTIME : EXIT_OK;
    if (strcmp(cmd, "serve") == 0) {
        const char *host = "127.0.0.1";
        long long port = 3900, workers = 8;
        for (int k = 0; k < nrest; k++) {
            if (strcmp(rest[k], "--host") == 0 && k + 1 < nrest) host = rest[++k];
            else if (strcmp(rest[k], "--port") == 0 && k + 1 < nrest && parse_num(rest[k + 1], &port) && port > 0 && port < 65536) k++;
            else if (strcmp(rest[k], "--workers") == 0 && k + 1 < nrest && parse_num(rest[k + 1], &workers) && workers > 0 && workers <= 64) k++;
            else return usage_error(trf(CLI_BAD_OPTION, rest[k]));
        }
        return serve_main(host, (int)port, (int)workers);
    }
    if (has_suffix(cmd, ".lm") || strcmp(cmd, "-") == 0) return cmd_run(nrest + 1, argv + i);
    return usage_error(trf(CLI_UNKNOWN_CMD, cmd));
}
