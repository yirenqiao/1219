/* 简单的进程内模糊测试器（配合 ASan/UBSan 构建使用）。
 * 三种输入：随机字节、词法单元大杂烩、对合法程序做变异。
 * 每个输入依次经过 check（编译）、fmt（并验证幂等）、沙箱 run 与反汇编。
 * 用法：fuzz <迭代次数> <种子> <语料目录>...   当前输入会先写到 $FUZZ_DUMP 以便复现。 */
#include <dirent.h>
#include <sys/stat.h>
#include <unistd.h>

#include "lumen.h"

static uint64_t rng_state = 88172645463325252ULL;

static uint64_t rnd(void) {
    rng_state ^= rng_state << 13;
    rng_state ^= rng_state >> 7;
    rng_state ^= rng_state << 17;
    return rng_state;
}

static int rnd_n(int n) { return n <= 0 ? 0 : (int)(rnd() % (uint64_t)n); }

static char **corpus;
static size_t *corpus_len;
static int ncorpus, ccorpus;

static void add_corpus(const char *path) {
    size_t len = 0;
    char *data = read_file(path, &len);
    if (!data) return;
    if (len == 0 || len > 20000) {
        free(data);
        return;
    }
    if (ncorpus == ccorpus) {
        ccorpus = ccorpus ? ccorpus * 2 : 64;
        corpus = xrealloc(corpus, sizeof(char *) * (size_t)ccorpus);
        corpus_len = xrealloc(corpus_len, sizeof(size_t) * (size_t)ccorpus);
    }
    corpus[ncorpus] = data;
    corpus_len[ncorpus++] = len;
}

static void scan_dir(const char *dir, int depth) {
    DIR *d = opendir(dir);
    if (!d || depth > 4) {
        if (d) closedir(d);
        return;
    }
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        if (de->d_name[0] == '.') continue;
        char path[2048];
        snprintf(path, sizeof path, "%s/%s", dir, de->d_name);
        struct stat st;
        if (stat(path, &st) != 0) continue;
        if (S_ISDIR(st.st_mode)) {
            scan_dir(path, depth + 1);
        } else {
            size_t n = strlen(path);
            if (n > 3 && strcmp(path + n - 3, ".lm") == 0) add_corpus(path);
        }
    }
    closedir(d);
}

static const char *const vocab[] = {
    "let", "const", "fn", "return", "if", "else", "while", "for", "in", "break", "continue", "match", "class",
    "this", "super", "try", "catch", "finally", "throw", "import", "as", "true", "false", "nil", "yield", "is",
    "(", ")", "[", "]", "{", "}", ",", ".", "..", "..=", "...", ":", ";", "=>", "+", "-", "*", "/", "%", "**",
    "&", "|", "^", "~", "<<", ">>", "!", "=", "==", "!=", "<", "<=", ">", ">=", "&&", "||", "??", "+=", "-=",
    "*=", "/=", "%=", "x", "y", "f", "g", "xs", "m", "init", "print", "len", "str", "Error", "math", "json",
    "re", "fs", "os", "time", "_", "0", "1", "2", "-1", "9223372036854775807", "1.5", "1e308", "0x7f",
    "\"s\"", "\"a${x}b\"", "\"${\"", "'q'", "`raw`", "\"\\u{4e2d}\"", "\"中文\"", "变量", "\n", "\n", "\n",
    "// c\n", "/* c */", "x.len()", "xs.push(1)", "[1, 2, 3]", "{a: 1}", "fn(x) => x", "fn() { yield 1 }",
    "x[0]", "x[1..2]", "f(...xs)", "match x { 1 => 2, _ => 3 }", "try { throw 1 } catch e { }",
    "for i in 0..3 { }", "while true { break }", "class A < B { init() { super.init() } }",
    "json.parse(\"[1]\")", "json.stringify(x)", "re.test(\"a*\", \"aa\")", "x.map(fn(v) => v)", "1 << 63",
    "1 / 0", "-9223372036854775808", "x ** 99", "\"x\" * 1000", "(0..1000000).to_list()", "sorted(xs)",
};
#define NVOCAB ((int)(sizeof vocab / sizeof vocab[0]))

static void gen_random_bytes(StrBuf *sb) {
    int n = rnd_n(300);
    for (int i = 0; i < n; i++) sb_putc(sb, (char)(rnd() & 0xff));
}

static void gen_printable(StrBuf *sb) {
    int n = rnd_n(300);
    static const char chars[] = "abcxyz_ 0123456789\n\t(){}[]<>=+-*/%!&|^~.,:;\"'`$\\?#@";
    for (int i = 0; i < n; i++) sb_putc(sb, chars[rnd_n((int)sizeof chars - 1)]);
}

static void gen_token_soup(StrBuf *sb) {
    int n = rnd_n(120);
    for (int i = 0; i < n; i++) {
        sb_puts(sb, vocab[rnd_n(NVOCAB)]);
        sb_putc(sb, rnd_n(6) == 0 ? '\n' : ' ');
    }
}

static void gen_mutation(StrBuf *sb) {
    if (ncorpus == 0) {
        gen_token_soup(sb);
        return;
    }
    int idx = rnd_n(ncorpus);
    sb_append(sb, corpus[idx], corpus_len[idx]);
    int muts = 1 + rnd_n(4);
    for (int k = 0; k < muts && sb->len > 0; k++) {
        size_t pos = (size_t)rnd_n((int)sb->len);
        switch (rnd_n(8)) {
        case 0: { /* 删除一段 */
            size_t n = (size_t)rnd_n(40) + 1;
            if (pos + n > sb->len) n = sb->len - pos;
            memmove(sb->data + pos, sb->data + pos + n, sb->len - pos - n);
            sb->len -= n;
            break;
        }
        case 1: { /* 复制一段到别处 */
            size_t n = (size_t)rnd_n(60) + 1;
            if (pos + n > sb->len) n = sb->len - pos;
            char *tmp = xmalloc(n);
            memcpy(tmp, sb->data + pos, n);
            sb_append(sb, tmp, n);
            free(tmp);
            break;
        }
        case 2: /* 翻转一个字节 */
            sb->data[pos] = (char)(sb->data[pos] ^ (1 << rnd_n(8)));
            break;
        case 3: /* 截断 */
            sb->len = pos;
            break;
        case 4:
        case 5: { /* 插入一个词法单元 */
            const char *tok = vocab[rnd_n(NVOCAB)];
            size_t tl = strlen(tok);
            sb_append(sb, tok, tl);
            memmove(sb->data + pos + tl, sb->data + pos, sb->len - tl - pos);
            memcpy(sb->data + pos, tok, tl);
            break;
        }
        case 6: { /* 用另一个语料的片段覆盖 */
            int other = rnd_n(ncorpus);
            size_t n = (size_t)rnd_n(80) + 1;
            size_t from = (size_t)rnd_n((int)corpus_len[other]);
            if (from + n > corpus_len[other]) n = corpus_len[other] - from;
            if (pos + n > sb->len) n = sb->len - pos;
            memcpy(sb->data + pos, corpus[other] + from, n);
            break;
        }
        default: /* 把一个字符换成括号类字符 */
            sb->data[pos] = "(){}[]\"\n$"[rnd_n(9)];
            break;
        }
        if (sb->data) sb->data[sb->len] = '\0';
    }
}

/* ---------- 按语法生成合法程序 ---------- */

static int var_counter;
static int loop_depth, fn_depth;

static void g_expr(StrBuf *sb, int d);
static void g_block(StrBuf *sb, int d, int n);

static void g_var(StrBuf *sb) {
    static const char *const vars[] = {"a", "b", "s", "xs", "m", "f", "obj", "g", "t"};
    if (var_counter > 0 && rnd_n(3) == 0) sb_printf(sb, "v%d", rnd_n(var_counter));
    else sb_puts(sb, vars[rnd_n(9)]);
}

static void g_atom(StrBuf *sb) {
    static const char *const atoms[] = {
        "0", "1", "2", "3", "-1", "7", "63", "64", "9223372036854775807", "-9223372036854775808", "0.5", "2.5", "1e308",
        "nil", "true", "false", "\"\"", "\"abc\"", "\"héllo 世界\"", "\"🌍\"", "[]", "{}", "\"k\"", "\"a,b,c\"",
        "math.pi", "math.nan", "math.inf", "math.max_int", "0..3", "1..=2", "\"\\n\"", "`raw`", "Error(\"e\")"};
    if (rnd_n(3) == 0) g_var(sb);
    else sb_puts(sb, atoms[rnd_n((int)(sizeof atoms / sizeof atoms[0]))]);
}

static void g_expr(StrBuf *sb, int d) {
    static const char *const binops[] = {"+", "-", "*", "/", "%", "**", "==", "!=", "<", "<=", ">", ">=", "&&", "||", "??",
                                         "&", "|", "^", "<<", ">>", "in", "..", "is"};
    static const char *const methods0[] = {"len", "upper", "lower", "trim", "reverse", "chars", "bytes", "keys", "values",
                                           "entries", "copy", "pop", "first", "last", "sum", "min", "max", "sort",
                                           "to_list", "is_empty", "lines", "next", "done", "clear", "split"};
    static const char *const methods1[] = {"push", "contains", "index_of", "split", "join", "repeat", "get", "has",
                                           "remove", "slice", "starts_with", "concat", "extend", "merge", "pad_start",
                                           "remove_at", "count", "code_at", "take"};
    static const char *const hof[] = {"map", "filter", "each", "any", "all", "find", "count", "flat_map", "sort_by", "map_values"};
    static const char *const fns1[] = {"len", "str", "repr", "int", "float", "bool", "type", "abs", "chr", "ord", "sorted",
                                       "range", "json.stringify", "json.parse", "math.sqrt", "math.floor", "min", "max"};
    if (d <= 0) {
        g_atom(sb);
        return;
    }
    switch (rnd_n(22)) {
    case 0: case 1: case 2:
        g_expr(sb, d - 1);
        sb_printf(sb, " %s ", binops[rnd_n((int)(sizeof binops / sizeof binops[0]))]);
        g_expr(sb, d - 1);
        break;
    case 3:
        sb_puts(sb, rnd_n(3) == 0 ? "!" : rnd_n(2) ? "-" : "~");
        g_expr(sb, d - 1);
        break;
    case 4:
        sb_putc(sb, '(');
        g_expr(sb, d - 1);
        sb_putc(sb, ')');
        break;
    case 5: {
        sb_putc(sb, '[');
        int n = rnd_n(4);
        for (int i = 0; i < n; i++) {
            if (i) sb_puts(sb, ", ");
            if (rnd_n(6) == 0) sb_puts(sb, "...");
            g_expr(sb, d - 1);
        }
        sb_putc(sb, ']');
        break;
    }
    case 6: {
        sb_putc(sb, '{');
        int n = rnd_n(3);
        for (int i = 0; i < n; i++) {
            if (i) sb_puts(sb, ", ");
            if (rnd_n(3) == 0) {
                sb_putc(sb, '[');
                g_expr(sb, d - 1);
                sb_puts(sb, "]: ");
            } else {
                sb_printf(sb, "k%d: ", rnd_n(3));
            }
            g_expr(sb, d - 1);
        }
        sb_putc(sb, '}');
        break;
    }
    case 7:
        g_expr(sb, d - 1);
        sb_putc(sb, '[');
        g_expr(sb, d - 1);
        sb_putc(sb, ']');
        break;
    case 8:
        g_expr(sb, d - 1);
        sb_printf(sb, ".%s()", methods0[rnd_n((int)(sizeof methods0 / sizeof methods0[0]))]);
        break;
    case 9:
        g_expr(sb, d - 1);
        sb_printf(sb, ".%s(", methods1[rnd_n((int)(sizeof methods1 / sizeof methods1[0]))]);
        g_expr(sb, d - 1);
        sb_putc(sb, ')');
        break;
    case 10:
        g_expr(sb, d - 1);
        sb_printf(sb, ".%s(fn(p, q = 1) => ", hof[rnd_n((int)(sizeof hof / sizeof hof[0]))]);
        if (rnd_n(2)) sb_puts(sb, "p");
        else g_expr(sb, d - 1);
        sb_putc(sb, ')');
        break;
    case 11:
        sb_printf(sb, "%s(", fns1[rnd_n((int)(sizeof fns1 / sizeof fns1[0]))]);
        g_expr(sb, d - 1);
        sb_putc(sb, ')');
        break;
    case 12:
        sb_puts(sb, "\"i=${");
        g_expr(sb, d - 1);
        sb_puts(sb, "} j=${");
        g_expr(sb, d - 1);
        sb_puts(sb, "}\"");
        break;
    case 13:
        sb_puts(sb, "if ");
        g_expr(sb, d - 1);
        sb_puts(sb, " { ");
        g_expr(sb, d - 1);
        sb_puts(sb, " } else { ");
        g_expr(sb, d - 1);
        sb_puts(sb, " }");
        break;
    case 14:
        sb_puts(sb, "match ");
        g_expr(sb, d - 1);
        sb_puts(sb, " { 0 | 1 => ");
        g_expr(sb, d - 1);
        sb_puts(sb, ", [p, ...q] if p != nil => [q, p], {k0: p} => p, \"abc\" => 1, 2..=7 => 2, p => ");
        g_expr(sb, d - 1);
        sb_puts(sb, " }");
        break;
    case 15:
        sb_puts(sb, "f(");
        {
            int n = rnd_n(4);
            for (int i = 0; i < n; i++) {
                if (i) sb_puts(sb, ", ");
                if (rnd_n(5) == 0) sb_puts(sb, "...");
                g_expr(sb, d - 1);
            }
        }
        sb_putc(sb, ')');
        break;
    case 16:
        sb_puts(sb, "(fn(p) { ");
        if (rnd_n(3) == 0) sb_puts(sb, "yield p; ");
        sb_puts(sb, "return ");
        g_expr(sb, d - 1);
        sb_puts(sb, " })(");
        g_expr(sb, d - 1);
        sb_putc(sb, ')');
        break;
    case 17:
        g_expr(sb, d - 1);
        sb_puts(sb, rnd_n(2) ? ".." : "..=");
        g_expr(sb, d - 1);
        break;
    case 18:
        sb_printf(sb, "obj.%s", rnd_n(2) ? "n" : rnd_n(2) ? "get()" : "bump(2)");
        break;
    case 19:
        sb_printf(sb, "re.%s(\"%s\", ", rnd_n(2) ? "find_all" : "test", rnd_n(2) ? "[a-c]+|\\\\d" : "(l+)(o)?$");
        g_expr(sb, d - 1);
        sb_putc(sb, ')');
        break;
    default:
        g_atom(sb);
        break;
    }
}

static void g_stmt(StrBuf *sb, int d) {
    switch (rnd_n(d <= 0 ? 6 : 18)) {
    case 0:
        sb_printf(sb, "let v%d = ", var_counter);
        g_expr(sb, 2);
        var_counter++;
        break;
    case 1:
        g_var(sb);
        sb_puts(sb, rnd_n(3) == 0 ? " += " : " = ");
        g_expr(sb, 2);
        break;
    case 2:
        sb_puts(sb, "print(");
        g_expr(sb, 3);
        sb_putc(sb, ')');
        break;
    case 3:
        sb_puts(sb, "xs[");
        g_expr(sb, 1);
        sb_puts(sb, "] = ");
        g_expr(sb, 2);
        break;
    case 4:
        sb_puts(sb, rnd_n(2) ? "m[" : "obj.n = m[");
        g_expr(sb, 1);
        sb_puts(sb, rnd_n(2) ? "] = " : "] ?? ");
        g_expr(sb, 2);
        break;
    case 5:
        g_expr(sb, 3);
        break;
    case 6:
        sb_puts(sb, "if ");
        g_expr(sb, 2);
        sb_puts(sb, " ");
        g_block(sb, d - 1, 2);
        if (rnd_n(2)) {
            sb_puts(sb, " else ");
            g_block(sb, d - 1, 2);
        }
        break;
    case 7: {
        int id = var_counter++;
        sb_printf(sb, "let v%d = 0\nwhile v%d < %d {\nv%d += 1\n", id, id, rnd_n(4), id);
        loop_depth++;
        for (int i = rnd_n(3); i > 0; i--) {
            g_stmt(sb, d - 1);
            sb_putc(sb, '\n');
        }
        loop_depth--;
        sb_puts(sb, "}");
        break;
    }
    case 8: {
        int id = var_counter;
        var_counter += 2;
        if (rnd_n(2)) sb_printf(sb, "for v%d in ", id);
        else sb_printf(sb, "for v%d, v%d in ", id, id + 1);
        switch (rnd_n(5)) {
        case 0: sb_puts(sb, "0..3"); break;
        case 1: sb_puts(sb, "xs"); break;
        case 2: sb_puts(sb, "m"); break;
        case 3: sb_puts(sb, "g(3)"); break;
        default: g_expr(sb, 1); break;
        }
        sb_putc(sb, ' ');
        loop_depth++;
        g_block(sb, d - 1, 2);
        loop_depth--;
        break;
    }
    case 9:
        sb_puts(sb, "try ");
        g_block(sb, d - 1, 2);
        if (rnd_n(4)) {
            sb_printf(sb, " catch e%d ", var_counter);
            g_block(sb, d - 1, 1);
        } else {
            sb_puts(sb, " finally ");
            g_block(sb, d - 1, 1);
            break;
        }
        if (rnd_n(2)) {
            sb_puts(sb, " finally ");
            g_block(sb, d - 1, 1);
        }
        break;
    case 10:
        sb_puts(sb, "throw ");
        g_expr(sb, 1);
        break;
    case 11: {
        int id = var_counter++;
        sb_printf(sb, "fn v%d(p, q = p, ...r) ", id);
        fn_depth++;
        int saved = loop_depth;
        loop_depth = 0;
        g_block(sb, d - 1, 3);
        loop_depth = saved;
        fn_depth--;
        break;
    }
    case 12:
        if (loop_depth > 0) sb_puts(sb, rnd_n(2) ? "break" : "continue");
        else sb_puts(sb, "a = a");
        break;
    case 13:
        if (fn_depth > 0) {
            sb_puts(sb, rnd_n(4) == 0 ? "yield " : "return ");
            g_expr(sb, 2);
        } else {
            sb_puts(sb, "t = [t, 1]");
        }
        break;
    case 14: {
        int id = var_counter++;
        sb_printf(sb, "class V%d < Counter {\nbump(k = 1) {\nsuper.bump(k)\nreturn ", id);
        g_expr(sb, 2);
        sb_printf(sb, "\n}\n}\nobj = V%d()", id);
        break;
    }
    case 15:
        sb_puts(sb, "match ");
        g_expr(sb, 2);
        sb_puts(sb, " {\n[p] => ");
        g_block(sb, d - 1, 1);
        sb_puts(sb, "\n{k1: p, k0} => print(p, k0)\n_ => ");
        if (loop_depth > 0 && rnd_n(2)) sb_puts(sb, "continue");
        else g_block(sb, d - 1, 1);
        sb_puts(sb, "\n}");
        break;
    case 16:
        sb_puts(sb, "{\n");
        g_stmt(sb, d - 1);
        sb_puts(sb, "\n}");
        break;
    default:
        sb_puts(sb, "t = fn() => ");
        g_expr(sb, 2);
        break;
    }
}

static void g_block(StrBuf *sb, int d, int n) {
    int saved = var_counter;
    sb_puts(sb, "{\n");
    for (int i = rnd_n(n + 1); i > 0; i--) {
        if (rnd_n(8) == 0) sb_puts(sb, "// c\n");
        g_stmt(sb, d);
        sb_putc(sb, rnd_n(6) == 0 ? ';' : '\n');
    }
    sb_puts(sb, "}");
    var_counter = saved;
}

static void gen_program(StrBuf *sb) {
    var_counter = 0;
    loop_depth = fn_depth = 0;
    sb_puts(sb, "let a = 1\nlet b = 2.5\nlet s = \"héllo\"\nlet xs = [1, 2, 3]\nlet m = {k0: 1, k1: [2]}\nlet t = nil\n"
                "fn f(x = 1, y = 2, ...r) { return [x, y, r] }\n"
                "fn g(n) { for i in 0..n { yield i } }\n"
                "class Counter {\n  init() { this.n = 0 }\n  bump(k = 1) { this.n += k; return this }\n  get() { return this.n }\n}\n"
                "let obj = Counter()\n");
    int n = 2 + rnd_n(10);
    for (int i = 0; i < n; i++) {
        bool guard = rnd_n(4) != 0;
        if (guard) sb_puts(sb, "try {\n");
        int saved = var_counter;
        g_stmt(sb, 3);
        if (guard) {
            var_counter = saved;
            sb_puts(sb, "\n} catch e {\nprint(type(e))\n}");
        }
        sb_putc(sb, '\n');
    }
}

/* ---------- 针对标准库（JSON、正则、通配符、数字转换、字符串方法）的生成器 ---------- */

/* 生成一个原始字符串字面量（反引号包围），内容取自给定字母表 */
static void g_raw(StrBuf *sb, const char *alphabet, int maxlen) {
    static const char *const cjk[] = {"中", "文", "あ", "🌍", "é", "　"};
    int n = rnd_n(maxlen + 1);
    int alen = (int)strlen(alphabet);
    sb_putc(sb, '`');
    for (int i = 0; i < n; i++) {
        if (rnd_n(12) == 0) sb_puts(sb, cjk[rnd_n(6)]);
        else sb_putc(sb, alphabet[rnd_n(alen)]);
    }
    sb_putc(sb, '`');
}

static void g_int_arg(StrBuf *sb) {
    static const char *const ints[] = {"0", "1", "-1", "2", "3", "7", "-7", "100", "1000000", "-1000000", "math.max_int",
                                       "math.min_int", "2.5", "nil", "\"x\"", "4294967296", "-4294967297", "63", "64"};
    sb_puts(sb, ints[rnd_n((int)(sizeof ints / sizeof ints[0]))]);
}

static void gen_stdlib(StrBuf *sb) {
    static const char re_chars[] = "ab|()[]*+?{},^$.\\dwsDWSbB-019:!xyz <>";
    static const char json_chars[] = "{}[]:,\"\\ntrufalse0123456789.-+eE \n\tx";
    static const char text_chars[] = "aabbcxyz019 \n-_.,<>";
    static const char glob_chars[] = "ab*?[]!-\\.xyz";
    static const char num_chars[] = "0123456789+-._eExXbBoOaAfFinNT ";
    static const char fmt_chars[] = "%YmdHMSjaAbBzZpcxX-: %%";
    static const char *const smeth[] = {"slice", "pad_start", "pad_end", "repeat", "code_at", "split", "index_of", "count",
                                        "contains", "starts_with", "ends_with", "replace", "trim", "lines", "chars", "reverse"};
    static const char *const lmeth[] = {"slice", "insert", "remove_at", "join", "index_of", "remove", "extend", "concat", "push"};
    sb_puts(sb, "fn t(f) { try { print(f()) } catch e { print(if e is Error { e.code } else { e }) } }\n"
                "let L = [3, 1, 2, \"a\", nil, [1], 2.5]\nlet S = \"héllo, 世界 🌍 abc\"\n");
    int n = 3 + rnd_n(14);
    for (int i = 0; i < n; i++) {
        sb_puts(sb, "t(fn() => ");
        switch (rnd_n(16)) {
        case 0: case 1:
            sb_puts(sb, "json.stringify(json.parse(");
            g_raw(sb, json_chars, 60);
            sb_puts(sb, rnd_n(3) == 0 ? "), 2)" : "))");
            break;
        case 2: case 3: case 4: {
            static const char *const fns[] = {"find_all", "test", "find", "split"};
            sb_printf(sb, "re.%s(", fns[rnd_n(4)]);
            g_raw(sb, re_chars, 24);
            sb_puts(sb, ", ");
            g_raw(sb, text_chars, 60);
            sb_putc(sb, ')');
            break;
        }
        case 5:
            sb_puts(sb, "re.replace(");
            g_raw(sb, re_chars, 20);
            sb_puts(sb, ", ");
            g_raw(sb, text_chars, 40);
            sb_puts(sb, ", ");
            g_raw(sb, "$0123456789ab-", 8);
            sb_putc(sb, ')');
            break;
        case 6:
            sb_puts(sb, "re.glob(");
            g_raw(sb, glob_chars, 16);
            sb_puts(sb, ", ");
            g_raw(sb, "abxyz.-[]*?", 30);
            sb_putc(sb, ')');
            break;
        case 7:
            sb_puts(sb, rnd_n(2) ? "int(" : "float(");
            g_raw(sb, num_chars, 24);
            sb_putc(sb, ')');
            break;
        case 8:
            sb_puts(sb, "time.format(");
            g_int_arg(sb);
            sb_puts(sb, ", ");
            g_raw(sb, fmt_chars, 20);
            sb_putc(sb, ')');
            break;
        case 9: case 10:
            sb_printf(sb, "S.%s(", smeth[rnd_n((int)(sizeof smeth / sizeof smeth[0]))]);
            for (int k = rnd_n(3); k > 0; k--) {
                if (rnd_n(2)) g_int_arg(sb);
                else g_raw(sb, text_chars, 6);
                if (k > 1) sb_puts(sb, ", ");
            }
            sb_putc(sb, ')');
            break;
        case 11:
            sb_printf(sb, "L.copy().%s(", lmeth[rnd_n((int)(sizeof lmeth / sizeof lmeth[0]))]);
            for (int k = rnd_n(3); k > 0; k--) {
                g_int_arg(sb);
                if (k > 1) sb_puts(sb, ", ");
            }
            sb_putc(sb, ')');
            break;
        case 12:
            sb_puts(sb, rnd_n(2) ? "S[" : "L[");
            g_int_arg(sb);
            if (rnd_n(2)) {
                sb_puts(sb, rnd_n(2) ? ".." : "..=");
                g_int_arg(sb);
            }
            sb_putc(sb, ']');
            break;
        case 13:
            sb_puts(sb, "range(");
            g_int_arg(sb);
            sb_puts(sb, ", ");
            g_int_arg(sb);
            sb_puts(sb, ", ");
            g_int_arg(sb);
            sb_puts(sb, rnd_n(2) ? ").len()" : ").contains(3)");
            break;
        case 14: {
            static const char *const ops[] = {"+", "-", "*", "/", "%", "**", "<<", ">>", "&", "|", "^", "<", "=="};
            g_int_arg(sb);
            sb_printf(sb, " %s ", ops[rnd_n(13)]);
            g_int_arg(sb);
            break;
        }
        default: {
            static const char *const fns[] = {"chr", "abs", "math.floor", "math.round", "math.sqrt", "str", "repr", "len",
                                              "math.gcd", "math.rand_int", "min", "max", "bool", "ord", "math.log"};
            sb_printf(sb, "%s(", fns[rnd_n(15)]);
            g_int_arg(sb);
            if (rnd_n(3) == 0) {
                sb_puts(sb, ", ");
                g_int_arg(sb);
            }
            sb_putc(sb, ')');
            break;
        }
        }
        sb_puts(sb, ")\n");
    }
}

static long stat_compiled, stat_ran_ok, stat_runtime_err, stat_limit, stat_formatted, stat_same_behaviour;

/* 把输出中 "fuzz.lm:行:列" 的数字部分删掉 */
static void strip_positions(StrBuf *sb) {
    if (!sb->data) return;
    StrBuf out;
    sb_init(&out);
    for (size_t i = 0; i < sb->len; i++) {
        sb_putc(&out, sb->data[i]);
        if (i >= 7 && memcmp(sb->data + i - 7, "fuzz.lm:", 8) == 0) {
            size_t k = i + 1;
            while (k < sb->len && ((sb->data[k] >= '0' && sb->data[k] <= '9') || sb->data[k] == ':')) k++;
            i = k - 1;
        }
    }
    sb_free(sb);
    *sb = out;
}

static void die(const char *what, const char *src, size_t len) {
    fprintf(stderr, "\nFUZZ FAILURE: %s\n--- input (%zu bytes) ---\n", what, len);
    fwrite(src, 1, len > 2000 ? 2000 : len, stderr);
    fprintf(stderr, "\n--- end ---\n");
    abort();
}

static void one_input(const char *src, size_t len, bool stress) {
    /* 1. 格式化 + 幂等性 */
    DiagList d;
    diag_init(&d);
    char *f1 = lumen_format(src, len, &d);
    if (f1) {
        stat_formatted++;
        if (lumen_format_fell_back) die("formatter output does not re-parse", src, len);
        DiagList d2;
        diag_init(&d2);
        char *f2 = lumen_format(f1, strlen(f1), &d2);
        if (!f2) die("formatted output has syntax errors", src, len);
        if (strcmp(f1, f2) != 0) {
            fprintf(stderr, "--- fmt pass 1 ---\n%s\n--- fmt pass 2 ---\n%s\n", f1, f2);
            die("formatter is not idempotent", src, len);
        }
        free(f2);
        diag_free(&d2);
    } else if (d.count == 0) {
        die("format failed without diagnostics", src, len);
    }
    diag_free(&d);

    /* 2. 编译 + 反汇编 + 沙箱运行 */
    Limits lim;
    limits_sandbox(&lim);
    lim.max_instructions = 300000;
    lim.max_heap = 24u * 1024 * 1024;
    lim.max_output = 32 * 1024;
    lim.timeout_ms = 3000;
    lim.max_depth = 200;
    lim.stack_slots = 1 << 14;
    vm_init(&lim, true);
    if (stress) vm.gc_stress = true;
    StrBuf out;
    sb_init(&out);
    vm.capture = &out;
    vm.gc_disabled++;
    ObjModule *mod = module_new(string_cstr("main"), string_cstr("fuzz.lm"));
    vm_push(OBJ_VAL(mod));
    vm.gc_disabled--;
    diag_init(&d);
    bool echo = rnd_n(8) == 0;
    RunStatus st = vm_run_source(mod, src, len, &d, echo, NULL);
    if (st == RUN_COMPILE_ERROR) {
        if (d.count == 0) die("compile failed without diagnostics", src, len);
        /* 诊断渲染也要健壮 */
        StrBuf r;
        sb_init(&r);
        diag_render(&r, &d, "fuzz.lm", src, len);
        diag_json(&r, &d);
        sb_free(&r);
    } else {
        stat_compiled++;
        if (st == RUN_OK) {
            stat_ran_ok++;
        } else {
            if (vm.fatal) stat_limit++;
            else stat_runtime_err++;
            StrBuf r;
            sb_init(&r);
            vm_error_text(&r);
            if (r.len == 0 && !vm.exit_requested) die("runtime error without text", src, len);
            sb_free(&r);
        }
        /* 格式化后的程序必须同样能通过编译 */
        if (f1) {
            DiagList d3;
            diag_init(&d3);
            vm.gc_disabled++;
            ObjModule *m2 = module_new(string_cstr("fmt"), string_cstr("fmt.lm"));
            ObjFunction *fn = lumen_compile(f1, strlen(f1), m2, &d3, false, NULL);
            if (!fn) {
                fprintf(stderr, "--- formatted ---\n%s\n", f1);
                die("formatted program no longer compiles", src, len);
            }
            StrBuf listing;
            sb_init(&listing);
            disassemble(&listing, fn);
            sb_free(&listing);
            vm.gc_disabled--;
            diag_free(&d3);
        }
    }
    bool first_fatal = vm.fatal;
    bool first_ok = st == RUN_OK;
    bool first_compiled = st != RUN_COMPILE_ERROR;
    char first_code[16];
    snprintf(first_code, sizeof first_code, "%s", st == RUN_RUNTIME_ERROR ? vm_error_code() : "");
    diag_free(&d);
    vm_free();
    /* 3. 格式化后的程序行为必须不变：同样的输出、同样的结局（触发资源限制的情况除外） */
    if (f1 && first_compiled && !first_fatal && !echo) {
        vm_init(&lim, true);
        StrBuf out2;
        sb_init(&out2);
        vm.capture = &out2;
        vm.gc_disabled++;
        ObjModule *m3 = module_new(string_cstr("main"), string_cstr("fuzz.lm"));
        vm_push(OBJ_VAL(m3));
        vm.gc_disabled--;
        diag_init(&d);
        RunStatus st2 = vm_run_source(m3, f1, strlen(f1), &d, false, NULL);
        if (!vm.fatal) {
            const char *code2 = st2 == RUN_RUNTIME_ERROR ? vm_error_code() : "";
            /* 调用栈文本里的行列号会随排版变化，比较前抹掉 */
            strip_positions(&out);
            strip_positions(&out2);
            bool same = (st2 == RUN_OK) == first_ok && strcmp(code2, first_code) == 0 && out.len == out2.len &&
                        (out.len == 0 || memcmp(out.data, out2.data, out.len) == 0);
            if (!same) {
                fprintf(stderr, "--- formatted ---\n%s\n--- output 1 (%s) ---\n%s\n--- output 2 (%s) ---\n%s\n", f1, first_code,
                        out.data ? out.data : "", code2, out2.data ? out2.data : "");
                die("formatting changed program behaviour", src, len);
            }
            stat_same_behaviour++;
        }
        diag_free(&d);
        sb_free(&out2);
        vm_free();
    }
    sb_free(&out);
    free(f1);
}

int main(int argc, char **argv) {
    long iters = argc > 1 ? atol(argv[1]) : 1000;
    if (argc > 2) rng_state ^= (uint64_t)atol(argv[2]) * 0x9E3779B97F4A7C15ULL;
    if (rng_state == 0) rng_state = 1;
    for (int i = 3; i < argc; i++) scan_dir(argv[i], 0);
    const char *dump = getenv("FUZZ_DUMP");
    if (!dump) dump = "build/fuzz_last_input.lm";
    i18n_set_lang((Lang)rnd_n(3));
    fprintf(stderr, "fuzz: %ld iterations, %d corpus files\n", iters, ncorpus);
    for (long it = 0; it < iters; it++) {
        StrBuf sb;
        sb_init(&sb);
        int kind = rnd_n(20);
        if (kind == 0) gen_random_bytes(&sb);
        else if (kind == 1) gen_printable(&sb);
        else if (kind <= 5) gen_token_soup(&sb);
        else if (kind <= 10) gen_mutation(&sb);
        else if (kind <= 14) gen_stdlib(&sb);
        else gen_program(&sb);
        if (!sb.data) sb_append(&sb, "", 0);
        FILE *f = fopen(dump, "wb");
        if (f) {
            fwrite(sb.data, 1, sb.len, f);
            fclose(f);
        }
        if (it % 500 == 0) i18n_set_lang((Lang)rnd_n(3));
        alarm(60); /* 单个输入卡住超过 60 秒视为挂起 */
        one_input(sb.data, sb.len, rnd_n(4) == 0);
        alarm(0);
        sb_free(&sb);
        if ((it + 1) % 2000 == 0) fprintf(stderr, "fuzz: %ld/%ld\n", it + 1, iters);
    }
    for (int i = 0; i < ncorpus; i++) free(corpus[i]);
    free(corpus);
    free(corpus_len);
    remove(dump);
    printf("fuzz: %ld iterations ok (formatted %ld, compiled %ld, ran ok %ld, runtime errors %ld, limit hits %ld, fmt-equivalent runs %ld)\n",
           iters, stat_formatted, stat_compiled, stat_ran_ok, stat_runtime_err, stat_limit, stat_same_behaviour);
    return 0;
}
