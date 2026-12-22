/* 核心标准库：全局函数、字符串 / 列表 / map / 区间 / 生成器的方法，以及用 Lumen 自身编写的前导库 */
#include <errno.h>
#include <math.h>

#include "lumen.h"

#define ARG_ERR(fn, want) vm_error(E0310, fn, want)
#define SELF_STR() AS_STRING(args[-1])
#define SELF_LIST() AS_LIST(args[-1])
#define SELF_MAP() AS_MAP(args[-1])

static bool sb_too_big(StrBuf *sb) {
    if (sb->len > ((size_t)1 << 30) || (vm.limits.max_heap && sb->len > vm.limits.max_heap)) {
        sb_free(sb);
        return !vm_fatal(E0403, istr((long long)(vm.limits.max_heap ? vm.limits.max_heap : ((size_t)1 << 30))));
    }
    return false;
}

static bool sb_to_value(StrBuf *sb, Value *out) {
    if (sb_too_big(sb)) return false;
    ObjString *s = string_copy(sb->data ? sb->data : "", sb->len);
    sb_free(sb);
    *out = OBJ_VAL(s);
    return true;
}

/* ---------- 全局函数 ---------- */

static bool n_print(int argc, Value *args, Value *out) {
    (void)out;
    StrBuf sb;
    sb_init(&sb);
    for (int i = 0; i < argc; i++) {
        if (i) sb_putc(&sb, ' ');
        value_to_sb(&sb, args[i], false);
    }
    sb_putc(&sb, '\n');
    vm_write(sb.data, sb.len);
    sb_free(&sb);
    return true;
}

static bool n_write(int argc, Value *args, Value *out) {
    (void)out;
    StrBuf sb;
    sb_init(&sb);
    for (int i = 0; i < argc; i++) value_to_sb(&sb, args[i], false);
    if (sb.len) vm_write(sb.data, sb.len);
    sb_free(&sb);
    return true;
}

static bool n_len(int argc, Value *args, Value *out) {
    (void)argc;
    Value v = args[0];
    if (IS_STRING(v)) *out = INT_VAL(AS_STRING(v)->nchars);
    else if (IS_LIST(v)) *out = INT_VAL(AS_LIST(v)->count);
    else if (IS_MAP(v)) *out = INT_VAL(AS_MAP(v)->count);
    else if (IS_RANGE(v)) *out = INT_VAL(range_len(AS_RANGE(v)));
    else return ARG_ERR("len", "string/list/map/range");
    return true;
}

static bool n_type(int argc, Value *args, Value *out) {
    (void)argc;
    *out = OBJ_VAL(string_cstr(value_type_name(args[0])));
    return true;
}

static bool n_str(int argc, Value *args, Value *out) {
    (void)argc;
    StrBuf sb;
    sb_init(&sb);
    value_to_sb(&sb, args[0], false);
    return sb_to_value(&sb, out);
}

static bool n_repr(int argc, Value *args, Value *out) {
    (void)argc;
    StrBuf sb;
    sb_init(&sb);
    value_to_sb(&sb, args[0], true);
    return sb_to_value(&sb, out);
}

static bool parse_int_text(const char *s, int len, int64_t *out) {
    int i = 0;
    while (i < len && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r')) i++;
    while (len > i && (s[len - 1] == ' ' || s[len - 1] == '\t' || s[len - 1] == '\n' || s[len - 1] == '\r')) len--;
    bool neg = false;
    if (i < len && (s[i] == '+' || s[i] == '-')) neg = s[i++] == '-';
    int base = 10;
    if (i + 1 < len && s[i] == '0' && (s[i + 1] | 0x20) == 'x') base = 16, i += 2;
    else if (i + 1 < len && s[i] == '0' && (s[i + 1] | 0x20) == 'b') base = 2, i += 2;
    else if (i + 1 < len && s[i] == '0' && (s[i + 1] | 0x20) == 'o') base = 8, i += 2;
    if (i >= len) return false;
    uint64_t v = 0;
    uint64_t limit = neg ? (uint64_t)INT64_MAX + 1 : (uint64_t)INT64_MAX;
    for (; i < len; i++) {
        int c = (unsigned char)s[i];
        int d;
        if (c >= '0' && c <= '9') d = c - '0';
        else if ((c | 0x20) >= 'a' && (c | 0x20) <= 'f') d = (c | 0x20) - 'a' + 10;
        else if (c == '_') continue;
        else return false;
        if (d >= base) return false;
        if (v > (limit - (uint64_t)d) / (uint64_t)base) return false;
        v = v * (uint64_t)base + (uint64_t)d;
    }
    *out = neg ? (int64_t)((uint64_t)0 - v) : (int64_t)v;
    return true;
}

static bool n_int(int argc, Value *args, Value *out) {
    (void)argc;
    Value v = args[0];
    if (IS_INT(v)) {
        *out = v;
        return true;
    }
    if (IS_FLOAT(v)) {
        double d = AS_FLOAT(v);
        if (isnan(d) || d >= 9223372036854775808.0 || d < -9223372036854775808.0)
            return vm_error(E0317, "float", "int");
        *out = INT_VAL((int64_t)d);
        return true;
    }
    if (IS_BOOL(v)) {
        *out = INT_VAL(AS_BOOL(v) ? 1 : 0);
        return true;
    }
    if (IS_STRING(v)) {
        int64_t r;
        if (!parse_int_text(AS_STRING(v)->chars, AS_STRING(v)->len, &r)) return vm_error(E0317, "string", "int");
        *out = INT_VAL(r);
        return true;
    }
    return vm_error(E0317, value_type_name(v), "int");
}

static bool n_float(int argc, Value *args, Value *out) {
    (void)argc;
    Value v = args[0];
    if (IS_NUM(v)) {
        *out = FLOAT_VAL(AS_NUM(v));
        return true;
    }
    if (IS_STRING(v)) {
        ObjString *s = AS_STRING(v);
        char *end;
        const char *p = s->chars;
        while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
        if (*p == '\0' || (int)strlen(s->chars) != s->len) return vm_error(E0317, "string", "float");
        /* 拒绝十六进制浮点等 strtod 的扩展写法 */
        for (const char *q = p; *q; q++)
            if (*q == 'x' || *q == 'X' || *q == 'p' || *q == 'P') return vm_error(E0317, "string", "float");
        double d = strtod(p, &end);
        while (*end == ' ' || *end == '\t' || *end == '\n' || *end == '\r') end++;
        if (end == p || *end != '\0') return vm_error(E0317, "string", "float");
        *out = FLOAT_VAL(d);
        return true;
    }
    return vm_error(E0317, value_type_name(v), "float");
}

static bool n_bool(int argc, Value *args, Value *out) {
    (void)argc;
    *out = BOOL_VAL(value_truthy(args[0]));
    return true;
}

static bool n_range(int argc, Value *args, Value *out) {
    for (int i = 0; i < argc; i++)
        if (!IS_INT(args[i])) return ARG_ERR("range", "int");
    int64_t start = 0, end, step = 1;
    if (argc == 1) {
        end = AS_INT(args[0]);
    } else {
        start = AS_INT(args[0]);
        end = AS_INT(args[1]);
        if (argc == 3) step = AS_INT(args[2]);
    }
    if (step == 0) return ARG_ERR("range", "step != 0");
    *out = OBJ_VAL(range_new(start, end, step));
    return true;
}

static bool n_assert(int argc, Value *args, Value *out) {
    (void)out;
    if (value_truthy(args[0])) return true;
    StrBuf sb;
    sb_init(&sb);
    if (argc > 1) value_to_sb(&sb, args[1], false);
    vm_error(E0330, sb.data ? sb.data : "");
    sb_free(&sb);
    return false;
}

static void sb_truncated_repr(StrBuf *sb, Value v) {
    value_to_sb(sb, v, true);
    if (sb->len > 200) {
        size_t cut = 200;
        while (cut > 0 && ((unsigned char)sb->data[cut] & 0xC0) == 0x80) cut--;
        sb->data[cut] = '\0';
        sb->len = cut;
        sb_puts(sb, "...");
    }
}

static bool n_assert_eq(int argc, Value *args, Value *out) {
    (void)out;
    (void)argc;
    if (values_equal(args[0], args[1])) return true;
    StrBuf a, b;
    sb_init(&a);
    sb_init(&b);
    sb_truncated_repr(&a, args[1]);
    sb_truncated_repr(&b, args[0]);
    vm_error(E0331, a.data, b.data);
    sb_free(&a);
    sb_free(&b);
    return false;
}

static bool n_chr(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_INT(args[0])) return ARG_ERR("chr", "int");
    int64_t cp = AS_INT(args[0]);
    if (cp < 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return ARG_ERR("chr", "0..0x10FFFF");
    char buf[4];
    int n = utf8_encode((uint32_t)cp, buf);
    *out = OBJ_VAL(string_copy(buf, (size_t)n));
    return true;
}

static bool n_ord(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_STRING(args[0]) || AS_STRING(args[0])->nchars != 1) return ARG_ERR("ord", "string (1 char)");
    uint32_t cp = 0;
    utf8_decode((const unsigned char *)AS_STRING(args[0])->chars, (size_t)AS_STRING(args[0])->len, &cp);
    *out = INT_VAL(cp);
    return true;
}

static bool n_input(int argc, Value *args, Value *out) {
    if (vm.sandbox) {
        *out = NIL_VAL;
        return true;
    }
    if (argc > 0) {
        StrBuf sb;
        sb_init(&sb);
        value_to_sb(&sb, args[0], false);
        if (sb.len) vm_write(sb.data, sb.len);
        sb_free(&sb);
        fflush(stdout);
    }
    StrBuf line;
    sb_init(&line);
    int c;
    bool any = false;
    while ((c = fgetc(stdin)) != EOF) {
        any = true;
        if (c == '\n') break;
        sb_putc(&line, (char)c);
        if (line.len > 1024 * 1024) break;
    }
    if (!any) {
        sb_free(&line);
        *out = NIL_VAL;
        return true;
    }
    if (line.len && line.data[line.len - 1] == '\r') line.data[--line.len] = '\0';
    if (!utf8_valid(line.data ? line.data : "", line.len, NULL)) {
        sb_free(&line);
        return vm_error(E0345);
    }
    return sb_to_value(&line, out);
}

/* 比较两个值（数字或字符串）；类型不可比时抛错 */
static bool cmp_values(Value a, Value b, int *out) {
    if (IS_NUM(a) && IS_NUM(b)) {
        if (IS_INT(a) && IS_INT(b)) {
            *out = (AS_INT(a) > AS_INT(b)) - (AS_INT(a) < AS_INT(b));
        } else {
            double x = AS_NUM(a), y = AS_NUM(b);
            *out = (x > y) - (x < y);
        }
        return true;
    }
    if (IS_STRING(a) && IS_STRING(b)) {
        ObjString *x = AS_STRING(a), *y = AS_STRING(b);
        int n = x->len < y->len ? x->len : y->len;
        int c = memcmp(x->chars, y->chars, (size_t)n);
        if (c == 0) c = (x->len > y->len) - (x->len < y->len);
        *out = (c > 0) - (c < 0);
        return true;
    }
    return vm_error(E0321, value_type_name(a), value_type_name(b));
}

static bool min_max(const char *name, int argc, Value *args, Value *out, int sign) {
    Value *items = args;
    int n = argc;
    if (argc == 1 && IS_LIST(args[0])) {
        items = AS_LIST(args[0])->items;
        n = AS_LIST(args[0])->count;
    }
    if (n == 0) return ARG_ERR(name, "non-empty");
    Value best = items[0];
    for (int i = 1; i < n; i++) {
        int c;
        if (!cmp_values(items[i], best, &c)) return false;
        if (c * sign > 0) best = items[i];
    }
    if (n == 1 && !IS_NUM(best) && !IS_STRING(best)) return ARG_ERR(name, "number/string");
    *out = best;
    return true;
}

static bool n_min(int argc, Value *args, Value *out) { return min_max("min", argc, args, out, -1); }
static bool n_max(int argc, Value *args, Value *out) { return min_max("max", argc, args, out, 1); }

static bool n_abs(int argc, Value *args, Value *out) {
    (void)argc;
    if (IS_INT(args[0])) {
        if (AS_INT(args[0]) == INT64_MIN) return vm_error(E0304);
        *out = INT_VAL(AS_INT(args[0]) < 0 ? -AS_INT(args[0]) : AS_INT(args[0]));
        return true;
    }
    if (IS_FLOAT(args[0])) {
        *out = FLOAT_VAL(fabs(AS_FLOAT(args[0])));
        return true;
    }
    return ARG_ERR("abs", "number");
}

/* ---------- 字符串方法 ---------- */

/* p 处空白字符的字节数（含全角空格），不是空白返回 0 */
static int ws_len(const char *p, const char *end) {
    if (p >= end) return 0;
    unsigned char c = (unsigned char)*p;
    if (c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f') return 1;
    if (end - p >= 3 && c == 0xE3 && (unsigned char)p[1] == 0x80 && (unsigned char)p[2] == 0x80) return 3;
    return 0;
}

static bool s_len(int argc, Value *args, Value *out) {
    (void)argc;
    *out = INT_VAL(SELF_STR()->nchars);
    return true;
}

static bool s_case(Value *args, Value *out, bool upper) {
    ObjString *s = SELF_STR();
    char *buf = xmalloc((size_t)s->len + 1);
    for (int i = 0; i < s->len; i++) {
        char c = s->chars[i];
        if (upper && c >= 'a' && c <= 'z') c = (char)(c - 32);
        else if (!upper && c >= 'A' && c <= 'Z') c = (char)(c + 32);
        buf[i] = c;
    }
    *out = OBJ_VAL(string_take(buf, (size_t)s->len));
    return true;
}

static bool s_upper(int argc, Value *args, Value *out) {
    (void)argc;
    return s_case(args, out, true);
}

static bool s_lower(int argc, Value *args, Value *out) {
    (void)argc;
    return s_case(args, out, false);
}

static bool s_trim_impl(Value *args, Value *out, bool left, bool right) {
    ObjString *s = SELF_STR();
    const char *a = s->chars, *b = s->chars + s->len;
    int w;
    if (left)
        while ((w = ws_len(a, b)) > 0) a += w;
    if (right) {
        for (;;) {
            if (b > a && ws_len(b - 1, b) == 1) b--;
            else if (b - a >= 3 && ws_len(b - 3, b) == 3) b -= 3;
            else break;
        }
    }
    *out = OBJ_VAL(string_copy(a, (size_t)(b - a)));
    return true;
}

static bool s_trim(int argc, Value *args, Value *out) {
    (void)argc;
    return s_trim_impl(args, out, true, true);
}
static bool s_trim_start(int argc, Value *args, Value *out) {
    (void)argc;
    return s_trim_impl(args, out, true, false);
}
static bool s_trim_end(int argc, Value *args, Value *out) {
    (void)argc;
    return s_trim_impl(args, out, false, true);
}

/* 在 [from, len) 中查找子串，返回字节偏移或 -1 */
static int find_bytes(const char *h, int hlen, const char *n, int nlen, int from) {
    if (nlen == 0) return from <= hlen ? from : -1;
    for (int i = from; i + nlen <= hlen; i++) {
        if (h[i] == n[0] && memcmp(h + i, n, (size_t)nlen) == 0) return i;
    }
    return -1;
}

static bool s_split(int argc, Value *args, Value *out) {
    ObjString *s = SELF_STR();
    if (argc > 0 && !IS_NIL(args[0]) && !IS_STRING(args[0])) return ARG_ERR("split", "string");
    ObjList *l = list_new();
    vm_push(OBJ_VAL(l));
    if (argc == 0 || IS_NIL(args[0])) {
        /* 按空白切分，忽略连续空白 */
        const char *p = s->chars, *end = s->chars + s->len;
        while (p < end) {
            int w;
            while ((w = ws_len(p, end)) > 0) p += w;
            if (p >= end) break;
            const char *q = p;
            while (q < end && ws_len(q, end) == 0) q++;
            ObjString *part = string_copy(p, (size_t)(q - p));
            list_append(l, OBJ_VAL(part));
            p = q;
        }
    } else {
        ObjString *sep = AS_STRING(args[0]);
        if (sep->len == 0) {
            int i = 0;
            while (i < s->len) {
                int j = i + 1;
                while (j < s->len && ((unsigned char)s->chars[j] & 0xC0) == 0x80) j++;
                ObjString *part = string_copy(s->chars + i, (size_t)(j - i));
                list_append(l, OBJ_VAL(part));
                i = j;
            }
        } else {
            int i = 0;
            for (;;) {
                int j = find_bytes(s->chars, s->len, sep->chars, sep->len, i);
                ObjString *part = string_copy(s->chars + i, (size_t)((j < 0 ? s->len : j) - i));
                list_append(l, OBJ_VAL(part));
                if (j < 0) break;
                i = j + sep->len;
            }
        }
    }
    *out = OBJ_VAL(l);
    return true;
}

static bool s_contains(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_STRING(args[0])) return ARG_ERR("contains", "string");
    ObjString *s = SELF_STR(), *n = AS_STRING(args[0]);
    *out = BOOL_VAL(find_bytes(s->chars, s->len, n->chars, n->len, 0) >= 0);
    return true;
}

static bool s_starts_with(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_STRING(args[0])) return ARG_ERR("starts_with", "string");
    ObjString *s = SELF_STR(), *n = AS_STRING(args[0]);
    *out = BOOL_VAL(n->len <= s->len && memcmp(s->chars, n->chars, (size_t)n->len) == 0);
    return true;
}

static bool s_ends_with(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_STRING(args[0])) return ARG_ERR("ends_with", "string");
    ObjString *s = SELF_STR(), *n = AS_STRING(args[0]);
    *out = BOOL_VAL(n->len <= s->len && memcmp(s->chars + s->len - n->len, n->chars, (size_t)n->len) == 0);
    return true;
}

static bool s_index_of(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_STRING(args[0])) return ARG_ERR("index_of", "string");
    ObjString *s = SELF_STR(), *n = AS_STRING(args[0]);
    int b = find_bytes(s->chars, s->len, n->chars, n->len, 0);
    *out = INT_VAL(b < 0 ? -1 : utf8_count(s->chars, (size_t)b));
    return true;
}

static bool s_count(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_STRING(args[0])) return ARG_ERR("count", "string");
    ObjString *s = SELF_STR(), *n = AS_STRING(args[0]);
    int64_t c = 0;
    if (n->len > 0) {
        int i = 0;
        while ((i = find_bytes(s->chars, s->len, n->chars, n->len, i)) >= 0) {
            c++;
            i += n->len;
        }
    }
    *out = INT_VAL(c);
    return true;
}

static bool s_replace(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_STRING(args[0]) || !IS_STRING(args[1])) return ARG_ERR("replace", "string");
    ObjString *s = SELF_STR(), *a = AS_STRING(args[0]), *b = AS_STRING(args[1]);
    if (a->len == 0) {
        *out = OBJ_VAL(s);
        return true;
    }
    StrBuf sb;
    sb_init(&sb);
    int i = 0;
    for (;;) {
        int j = find_bytes(s->chars, s->len, a->chars, a->len, i);
        if (j < 0) break;
        sb_append(&sb, s->chars + i, (size_t)(j - i));
        sb_append(&sb, b->chars, (size_t)b->len);
        i = j + a->len;
        if (sb_too_big(&sb)) return false;
    }
    sb_append(&sb, s->chars + i, (size_t)(s->len - i));
    return sb_to_value(&sb, out);
}

static bool s_repeat(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_INT(args[0])) return ARG_ERR("repeat", "int");
    ObjString *s = SELF_STR();
    int64_t n = AS_INT(args[0]);
    if (n < 0 || s->len == 0) n = 0; /* 空串重复任意次仍是空串：不能按 n 循环 */
    if (s->len > 0 && n > (int64_t)((size_t)1 << 30) / s->len) return mem_check(((size_t)1 << 30) + 1);
    size_t total = (size_t)s->len * (size_t)n;
    if (!mem_check(total)) return false;
    char *buf = xmalloc(total + 1);
    for (int64_t i = 0; i < n; i++) memcpy(buf + (size_t)i * (size_t)s->len, s->chars, (size_t)s->len);
    *out = OBJ_VAL(string_take(buf, total));
    return true;
}

static bool s_chars(int argc, Value *args, Value *out) {
    (void)argc;
    ObjString *s = SELF_STR();
    ObjList *l = list_new();
    vm_push(OBJ_VAL(l));
    int i = 0;
    while (i < s->len) {
        int j = i + 1;
        while (j < s->len && ((unsigned char)s->chars[j] & 0xC0) == 0x80) j++;
        ObjString *ch = string_copy(s->chars + i, (size_t)(j - i));
        list_append(l, OBJ_VAL(ch));
        i = j;
    }
    *out = OBJ_VAL(l);
    return true;
}

static bool s_bytes(int argc, Value *args, Value *out) {
    (void)argc;
    ObjString *s = SELF_STR();
    ObjList *l = list_new();
    for (int i = 0; i < s->len; i++) list_append(l, INT_VAL((unsigned char)s->chars[i]));
    *out = OBJ_VAL(l);
    return true;
}

static bool s_reverse(int argc, Value *args, Value *out) {
    (void)argc;
    ObjString *s = SELF_STR();
    char *buf = xmalloc((size_t)s->len + 1);
    int w = 0;
    int i = s->len;
    while (i > 0) {
        int j = i - 1;
        while (j > 0 && ((unsigned char)s->chars[j] & 0xC0) == 0x80) j--;
        memcpy(buf + w, s->chars + j, (size_t)(i - j));
        w += i - j;
        i = j;
    }
    *out = OBJ_VAL(string_take(buf, (size_t)s->len));
    return true;
}

static bool s_pad(const char *name, int argc, Value *args, Value *out, bool start) {
    if (!IS_INT(args[0])) return ARG_ERR(name, "int");
    ObjString *s = SELF_STR();
    ObjString *fill = NULL;
    if (argc > 1) {
        if (!IS_STRING(args[1]) || AS_STRING(args[1])->nchars != 1) return ARG_ERR(name, "string (1 char)");
        fill = AS_STRING(args[1]);
    }
    int64_t width = AS_INT(args[0]);
    if (width <= s->nchars) {
        *out = OBJ_VAL(s);
        return true;
    }
    int64_t pad = width - s->nchars;
    int flen = fill ? fill->len : 1;
    if (pad > ((int64_t)1 << 28)) return mem_check(((size_t)1 << 30) + 1);
    if (!mem_check((size_t)pad * (size_t)flen + (size_t)s->len)) return false;
    StrBuf sb;
    sb_init(&sb);
    if (!start) sb_append(&sb, s->chars, (size_t)s->len);
    for (int64_t i = 0; i < pad; i++) sb_append(&sb, fill ? fill->chars : " ", (size_t)flen);
    if (start) sb_append(&sb, s->chars, (size_t)s->len);
    return sb_to_value(&sb, out);
}

static bool s_pad_start(int argc, Value *args, Value *out) { return s_pad("pad_start", argc, args, out, true); }
static bool s_pad_end(int argc, Value *args, Value *out) { return s_pad("pad_end", argc, args, out, false); }

/* 解析 slice(a, b) 的参数：负数从末尾算，结果钳制到 [0, len] */
static bool slice_args(const char *name, int argc, Value *args, int64_t len, int64_t *lo, int64_t *hi) {
    if (!IS_INT(args[0]) || (argc > 1 && !IS_INT(args[1]) && !IS_NIL(args[1]))) return ARG_ERR(name, "int");
    int64_t a = AS_INT(args[0]);
    int64_t b = argc > 1 && IS_INT(args[1]) ? AS_INT(args[1]) : len;
    if (a < 0) a += len;
    if (b < 0) b += len;
    if (a < 0) a = 0;
    if (b > len) b = len;
    if (a > b) a = b;
    *lo = a;
    *hi = b;
    return true;
}

static bool s_slice(int argc, Value *args, Value *out) {
    ObjString *s = SELF_STR();
    int64_t lo = 0, hi = 0;
    if (!slice_args("slice", argc, args, s->nchars, &lo, &hi)) return false;
    int a = string_byte_offset(s, (int)lo), b = string_byte_offset(s, (int)hi);
    *out = OBJ_VAL(string_copy(s->chars + a, (size_t)(b - a)));
    return true;
}

static bool s_is_empty(int argc, Value *args, Value *out) {
    (void)argc;
    *out = BOOL_VAL(SELF_STR()->len == 0);
    return true;
}

static bool s_lines(int argc, Value *args, Value *out) {
    (void)argc;
    ObjString *s = SELF_STR();
    ObjList *l = list_new();
    vm_push(OBJ_VAL(l));
    int i = 0;
    while (i < s->len) {
        int j = i;
        while (j < s->len && s->chars[j] != '\n') j++;
        int e = j;
        if (e > i && s->chars[e - 1] == '\r') e--;
        ObjString *part = string_copy(s->chars + i, (size_t)(e - i));
        list_append(l, OBJ_VAL(part));
        i = j + 1;
    }
    *out = OBJ_VAL(l);
    return true;
}

static bool s_code_at(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_INT(args[0])) return ARG_ERR("code_at", "int");
    ObjString *s = SELF_STR();
    int64_t i = AS_INT(args[0]);
    if (i < 0) i += s->nchars;
    if (i < 0 || i >= s->nchars) return vm_error(E0307, istr(AS_INT(args[0])), istr(s->nchars));
    int off = string_byte_offset(s, (int)i);
    uint32_t cp = 0;
    utf8_decode((const unsigned char *)s->chars + off, (size_t)(s->len - off), &cp);
    *out = INT_VAL(cp);
    return true;
}

static bool s_class(Value *args, Value *out, int kind) {
    ObjString *s = SELF_STR();
    bool ok = s->len > 0;
    for (int i = 0; ok && i < s->len; i++) {
        unsigned char c = (unsigned char)s->chars[i];
        if (kind == 0) ok = c >= '0' && c <= '9';
        else if (kind == 1) ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c >= 0x80;
        else ok = ws_len(s->chars + i, s->chars + s->len) > 0 || (c & 0xC0) == 0x80;
    }
    *out = BOOL_VAL(ok);
    return true;
}

static bool s_is_digit(int argc, Value *args, Value *out) {
    (void)argc;
    return s_class(args, out, 0);
}
static bool s_is_alpha(int argc, Value *args, Value *out) {
    (void)argc;
    return s_class(args, out, 1);
}
static bool s_is_space(int argc, Value *args, Value *out) {
    (void)argc;
    return s_class(args, out, 2);
}

/* ---------- 列表方法 ---------- */

static bool l_len(int argc, Value *args, Value *out) {
    (void)argc;
    *out = INT_VAL(SELF_LIST()->count);
    return true;
}

static bool l_push(int argc, Value *args, Value *out) {
    ObjList *l = SELF_LIST();
    for (int i = 0; i < argc; i++) list_append(l, args[i]);
    *out = args[-1];
    return true;
}

static bool l_pop(int argc, Value *args, Value *out) {
    (void)argc;
    ObjList *l = SELF_LIST();
    if (l->count == 0) return vm_error(E0307, "-1", "0");
    *out = l->items[--l->count];
    return true;
}

static bool l_insert(int argc, Value *args, Value *out) {
    (void)argc;
    ObjList *l = SELF_LIST();
    if (!IS_INT(args[0])) return ARG_ERR("insert", "int");
    int64_t i = AS_INT(args[0]);
    if (i < 0) i += l->count + 1;
    if (i < 0 || i > l->count) return vm_error(E0307, istr(AS_INT(args[0])), istr(l->count));
    list_insert(l, (int)i, args[1]);
    *out = args[-1];
    return true;
}

static bool l_remove_at(int argc, Value *args, Value *out) {
    (void)argc;
    ObjList *l = SELF_LIST();
    if (!IS_INT(args[0])) return ARG_ERR("remove_at", "int");
    int64_t i = AS_INT(args[0]);
    if (i < 0) i += l->count;
    if (i < 0 || i >= l->count) return vm_error(E0307, istr(AS_INT(args[0])), istr(l->count));
    *out = list_remove_at(l, (int)i);
    return true;
}

static bool l_remove(int argc, Value *args, Value *out) {
    (void)argc;
    ObjList *l = SELF_LIST();
    for (int i = 0; i < l->count; i++) {
        if (values_equal(l->items[i], args[0])) {
            list_remove_at(l, i);
            *out = BOOL_VAL(true);
            return true;
        }
    }
    *out = BOOL_VAL(false);
    return true;
}

static bool l_contains(int argc, Value *args, Value *out) {
    (void)argc;
    ObjList *l = SELF_LIST();
    *out = BOOL_VAL(false);
    for (int i = 0; i < l->count; i++) {
        if (values_equal(l->items[i], args[0])) {
            *out = BOOL_VAL(true);
            break;
        }
    }
    return true;
}

static bool l_index_of(int argc, Value *args, Value *out) {
    (void)argc;
    ObjList *l = SELF_LIST();
    *out = INT_VAL(-1);
    for (int i = 0; i < l->count; i++) {
        if (values_equal(l->items[i], args[0])) {
            *out = INT_VAL(i);
            break;
        }
    }
    return true;
}

static bool l_join(int argc, Value *args, Value *out) {
    ObjList *l = SELF_LIST();
    if (argc > 0 && !IS_STRING(args[0])) return ARG_ERR("join", "string");
    ObjString *sep = argc > 0 ? AS_STRING(args[0]) : NULL;
    StrBuf sb;
    sb_init(&sb);
    for (int i = 0; i < l->count; i++) {
        if (i && sep) sb_append(&sb, sep->chars, (size_t)sep->len);
        value_to_sb(&sb, l->items[i], false);
        if (sb_too_big(&sb)) return false;
    }
    return sb_to_value(&sb, out);
}

static bool l_reverse(int argc, Value *args, Value *out) {
    (void)argc;
    ObjList *l = SELF_LIST();
    for (int i = 0, j = l->count - 1; i < j; i++, j--) {
        Value t = l->items[i];
        l->items[i] = l->items[j];
        l->items[j] = t;
    }
    *out = args[-1];
    return true;
}

static bool l_slice(int argc, Value *args, Value *out) {
    int64_t lo = 0, hi = 0;
    if (!slice_args("slice", argc, args, SELF_LIST()->count, &lo, &hi)) return false;
    ObjList *r = list_new();
    ObjList *l = SELF_LIST();
    for (int64_t i = lo; i < hi; i++) list_append(r, l->items[i]);
    *out = OBJ_VAL(r);
    return true;
}

static bool l_concat(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_LIST(args[0])) return ARG_ERR("concat", "list");
    if (!mem_check(((size_t)SELF_LIST()->count + (size_t)AS_LIST(args[0])->count) * sizeof(Value))) return false;
    ObjList *r = list_new();
    ObjList *a = SELF_LIST(), *b = AS_LIST(args[0]);
    for (int i = 0; i < a->count; i++) list_append(r, a->items[i]);
    for (int i = 0; i < b->count; i++) list_append(r, b->items[i]);
    *out = OBJ_VAL(r);
    return true;
}

static bool l_extend(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_LIST(args[0])) return ARG_ERR("extend", "list");
    ObjList *a = SELF_LIST(), *b = AS_LIST(args[0]);
    int n = b->count;
    if (!mem_check((size_t)n * sizeof(Value))) return false;
    for (int i = 0; i < n; i++) list_append(a, b->items[i]);
    *out = args[-1];
    return true;
}

static bool l_clear(int argc, Value *args, Value *out) {
    (void)argc;
    SELF_LIST()->count = 0;
    *out = args[-1];
    return true;
}

static bool l_first(int argc, Value *args, Value *out) {
    (void)argc;
    ObjList *l = SELF_LIST();
    *out = l->count ? l->items[0] : NIL_VAL;
    return true;
}

static bool l_last(int argc, Value *args, Value *out) {
    (void)argc;
    ObjList *l = SELF_LIST();
    *out = l->count ? l->items[l->count - 1] : NIL_VAL;
    return true;
}

static bool l_is_empty(int argc, Value *args, Value *out) {
    (void)argc;
    *out = BOOL_VAL(SELF_LIST()->count == 0);
    return true;
}

static bool l_copy(int argc, Value *args, Value *out) {
    (void)argc;
    ObjList *r = list_new();
    ObjList *l = SELF_LIST();
    for (int i = 0; i < l->count; i++) list_append(r, l->items[i]);
    *out = OBJ_VAL(r);
    return true;
}

static bool l_sum(int argc, Value *args, Value *out) {
    (void)argc;
    ObjList *l = SELF_LIST();
    Value acc = INT_VAL(0);
    for (int i = 0; i < l->count; i++) {
        int rc = num_arith(OP_ADD, acc, l->items[i], &acc);
        if (rc < 0) return ARG_ERR("sum", "list of numbers");
        if (rc > 0) return vm_error((MsgId)rc);
    }
    *out = acc;
    return true;
}

static bool l_min(int argc, Value *args, Value *out) {
    (void)argc;
    ObjList *l = SELF_LIST();
    if (l->count == 0) {
        *out = NIL_VAL;
        return true;
    }
    return min_max("min", 1, args - 1, out, -1);
}

static bool l_max(int argc, Value *args, Value *out) {
    (void)argc;
    ObjList *l = SELF_LIST();
    if (l->count == 0) {
        *out = NIL_VAL;
        return true;
    }
    return min_max("max", 1, args - 1, out, 1);
}

/* 稳定的归并排序（默认顺序：数字或字符串） */
static bool merge_sort(Value *a, Value *tmp, int n) {
    if (n < 2) return true;
    int mid = n / 2;
    if (!merge_sort(a, tmp, mid) || !merge_sort(a + mid, tmp, n - mid)) return false;
    int i = 0, j = mid, k = 0;
    while (i < mid && j < n) {
        int c;
        if (!cmp_values(a[j], a[i], &c)) return false;
        tmp[k++] = c < 0 ? a[j++] : a[i++];
    }
    while (i < mid) tmp[k++] = a[i++];
    while (j < n) tmp[k++] = a[j++];
    memcpy(a, tmp, sizeof(Value) * (size_t)n);
    return true;
}

static bool l_sort_native(int argc, Value *args, Value *out) {
    (void)argc;
    ObjList *l = SELF_LIST();
    if (l->count == 1 && !IS_NUM(l->items[0]) && !IS_STRING(l->items[0])) {
        int c;
        if (!cmp_values(l->items[0], l->items[0], &c)) return false;
    }
    if (l->count > 1) {
        Value *tmp = xmalloc(sizeof(Value) * (size_t)l->count);
        bool ok = merge_sort(l->items, tmp, l->count);
        free(tmp);
        if (!ok) return false;
    }
    *out = args[-1];
    return true;
}

/* ---------- map 方法 ---------- */

static bool m_len(int argc, Value *args, Value *out) {
    (void)argc;
    *out = INT_VAL(SELF_MAP()->count);
    return true;
}

static bool m_collect(Value *args, Value *out, int what) {
    ObjList *l = list_new();
    vm_push(OBJ_VAL(l));
    ObjMap *m = SELF_MAP();
    for (int i = 0; i < m->used; i++) {
        if (IS_UNDEF(m->entries[i].key)) continue;
        if (what == 0) {
            list_append(l, m->entries[i].key);
        } else if (what == 1) {
            list_append(l, m->entries[i].value);
        } else {
            ObjList *pair = list_new();
            m = SELF_MAP();
            list_append(pair, m->entries[i].key);
            list_append(pair, m->entries[i].value);
            list_append(l, OBJ_VAL(pair));
        }
    }
    *out = OBJ_VAL(l);
    return true;
}

static bool m_keys(int argc, Value *args, Value *out) {
    (void)argc;
    return m_collect(args, out, 0);
}
static bool m_values(int argc, Value *args, Value *out) {
    (void)argc;
    return m_collect(args, out, 1);
}
static bool m_entries(int argc, Value *args, Value *out) {
    (void)argc;
    return m_collect(args, out, 2);
}

static bool m_has(int argc, Value *args, Value *out) {
    (void)argc;
    Value tmp;
    *out = BOOL_VAL(map_get(SELF_MAP(), args[0], &tmp));
    return true;
}

static bool m_get(int argc, Value *args, Value *out) {
    if (!map_get(SELF_MAP(), args[0], out)) *out = argc > 1 ? args[1] : NIL_VAL;
    return true;
}

static bool m_set(int argc, Value *args, Value *out) {
    (void)argc;
    if (!map_set(SELF_MAP(), args[0], args[1])) return vm_error(E0313, value_type_name(args[0]));
    *out = args[-1];
    return true;
}

static bool m_remove(int argc, Value *args, Value *out) {
    (void)argc;
    Value old = NIL_VAL;
    if (map_get(SELF_MAP(), args[0], &old)) map_delete(SELF_MAP(), args[0]);
    *out = old;
    return true;
}

static bool m_clear(int argc, Value *args, Value *out) {
    (void)argc;
    map_clear(SELF_MAP());
    *out = args[-1];
    return true;
}

static bool m_merge(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_MAP(args[0])) return ARG_ERR("merge", "map");
    ObjMap *a = SELF_MAP(), *b = AS_MAP(args[0]);
    if (a != b) {
        for (int i = 0; i < b->used; i++)
            if (!IS_UNDEF(b->entries[i].key)) map_set(a, b->entries[i].key, b->entries[i].value);
    }
    *out = args[-1];
    return true;
}

static bool m_copy(int argc, Value *args, Value *out) {
    (void)argc;
    ObjMap *r = map_new();
    ObjMap *m = SELF_MAP();
    for (int i = 0; i < m->used; i++)
        if (!IS_UNDEF(m->entries[i].key)) map_set(r, m->entries[i].key, m->entries[i].value);
    *out = OBJ_VAL(r);
    return true;
}

static bool m_is_empty(int argc, Value *args, Value *out) {
    (void)argc;
    *out = BOOL_VAL(SELF_MAP()->count == 0);
    return true;
}

/* ---------- 区间与生成器 ---------- */

static bool r_to_list(int argc, Value *args, Value *out) {
    (void)argc;
    ObjRange *r = AS_RANGE(args[-1]);
    int64_t n = range_len(r);
    if (n > ((int64_t)1 << 26)) return mem_check(((size_t)1 << 30) + 1);
    if (!mem_check((size_t)n * sizeof(Value))) return false;
    ObjList *l = list_new();
    r = AS_RANGE(args[-1]);
    for (int64_t i = 0; i < n; i++) list_append(l, INT_VAL(r->start + i * r->step));
    *out = OBJ_VAL(l);
    return true;
}

static bool r_len(int argc, Value *args, Value *out) {
    (void)argc;
    *out = INT_VAL(range_len(AS_RANGE(args[-1])));
    return true;
}

static bool r_start(int argc, Value *args, Value *out) {
    (void)argc;
    *out = INT_VAL(AS_RANGE(args[-1])->start);
    return true;
}
static bool r_end(int argc, Value *args, Value *out) {
    (void)argc;
    *out = INT_VAL(AS_RANGE(args[-1])->end);
    return true;
}
static bool r_step(int argc, Value *args, Value *out) {
    (void)argc;
    *out = INT_VAL(AS_RANGE(args[-1])->step);
    return true;
}

static bool r_contains(int argc, Value *args, Value *out) {
    (void)argc;
    ObjRange *r = AS_RANGE(args[-1]);
    *out = BOOL_VAL(false);
    if (IS_INT(args[0])) {
        int64_t x = AS_INT(args[0]);
        if (r->step > 0 && x >= r->start && x < r->end)
            *out = BOOL_VAL(((uint64_t)x - (uint64_t)r->start) % (uint64_t)r->step == 0);
        else if (r->step < 0 && x <= r->start && x > r->end)
            *out = BOOL_VAL(((uint64_t)r->start - (uint64_t)x) % ((uint64_t)0 - (uint64_t)r->step) == 0);
    }
    return true;
}

static bool g_next_placeholder(int argc, Value *args, Value *out) {
    (void)argc;
    (void)args;
    (void)out;
    return vm_error(E0318);
}

static bool g_done(int argc, Value *args, Value *out) {
    (void)argc;
    *out = BOOL_VAL(AS_GENERATOR(args[-1])->state == GEN_DONE);
    return true;
}

/* ---------- 前导库（Lumen 源码） ---------- */

static const char PRELUDE[] =
    "class Error {\n"
    "  init(message = \"\", code = nil) {\n"
    "    this.message = message\n"
    "    this.code = code\n"
    "    this.stack = nil\n"
    "  }\n"
    "}\n"
    "class __List {\n"
    "  map(f) {\n"
    "    let out = []\n"
    "    for x in this { out.push(f(x)) }\n"
    "    return out\n"
    "  }\n"
    "  filter(f) {\n"
    "    let out = []\n"
    "    for x in this { if f(x) { out.push(x) } }\n"
    "    return out\n"
    "  }\n"
    "  reduce(f, ...init) {\n"
    "    let start = 0\n"
    "    let acc = nil\n"
    "    if init.len() > 0 { acc = init[0] } else {\n"
    "      if this.len() == 0 { throw Error(\"reduce: empty list without initial value\") }\n"
    "      acc = this[0]\n"
    "      start = 1\n"
    "    }\n"
    "    let i = start\n"
    "    while i < this.len() {\n"
    "      acc = f(acc, this[i])\n"
    "      i += 1\n"
    "    }\n"
    "    return acc\n"
    "  }\n"
    "  each(f) {\n"
    "    for x in this { f(x) }\n"
    "    return this\n"
    "  }\n"
    "  find(f) {\n"
    "    for x in this { if f(x) { return x } }\n"
    "    return nil\n"
    "  }\n"
    "  find_index(f) {\n"
    "    for i, x in this { if f(x) { return i } }\n"
    "    return -1\n"
    "  }\n"
    "  any(f) {\n"
    "    for x in this { if f(x) { return true } }\n"
    "    return false\n"
    "  }\n"
    "  all(f) {\n"
    "    for x in this { if !f(x) { return false } }\n"
    "    return true\n"
    "  }\n"
    "  count(f) {\n"
    "    let n = 0\n"
    "    for x in this { if f(x) { n += 1 } }\n"
    "    return n\n"
    "  }\n"
    "  flat_map(f) {\n"
    "    let out = []\n"
    "    for x in this { out.extend(f(x)) }\n"
    "    return out\n"
    "  }\n"
    "  zip(other) {\n"
    "    let out = []\n"
    "    let n = min(this.len(), other.len())\n"
    "    for i in 0..n { out.push([this[i], other[i]]) }\n"
    "    return out\n"
    "  }\n"
    "  sort(cmp = nil) {\n"
    "    if cmp == nil { return this.__sort() }\n"
    "    let n = this.len()\n"
    "    if n < 2 { return this }\n"
    "    let src = this.copy()\n"
    "    let dst = this.copy()\n"
    "    let width = 1\n"
    "    while width < n {\n"
    "      let lo = 0\n"
    "      while lo < n {\n"
    "        let mid = min(lo + width, n)\n"
    "        let hi = min(lo + 2 * width, n)\n"
    "        let i = lo\n"
    "        let j = mid\n"
    "        let k = lo\n"
    "        while i < mid && j < hi {\n"
    "          if cmp(src[j], src[i]) < 0 {\n"
    "            dst[k] = src[j]\n"
    "            j += 1\n"
    "          } else {\n"
    "            dst[k] = src[i]\n"
    "            i += 1\n"
    "          }\n"
    "          k += 1\n"
    "        }\n"
    "        while i < mid {\n"
    "          dst[k] = src[i]\n"
    "          i += 1\n"
    "          k += 1\n"
    "        }\n"
    "        while j < hi {\n"
    "          dst[k] = src[j]\n"
    "          j += 1\n"
    "          k += 1\n"
    "        }\n"
    "        lo += 2 * width\n"
    "      }\n"
    "      let t = src\n"
    "      src = dst\n"
    "      dst = t\n"
    "      width *= 2\n"
    "    }\n"
    "    for i in 0..n { this[i] = src[i] }\n"
    "    return this\n"
    "  }\n"
    "  sort_by(key) {\n"
    "    let keyed = this.map(fn(x) => [key(x), x])\n"
    "    keyed.sort(fn(a, b) {\n"
    "      if a[0] < b[0] { return -1 }\n"
    "      if a[0] > b[0] { return 1 }\n"
    "      return 0\n"
    "    })\n"
    "    for i in 0..this.len() { this[i] = keyed[i][1] }\n"
    "    return this\n"
    "  }\n"
    "}\n"
    "class __Map {\n"
    "  each(f) {\n"
    "    for k, v in this { f(k, v) }\n"
    "    return this\n"
    "  }\n"
    "  map_values(f) {\n"
    "    let out = {}\n"
    "    for k, v in this { out[k] = f(v) }\n"
    "    return out\n"
    "  }\n"
    "  filter(f) {\n"
    "    let out = {}\n"
    "    for k, v in this { if f(k, v) { out[k] = v } }\n"
    "    return out\n"
    "  }\n"
    "}\n"
    "class __Range {\n"
    "  map(f) { return this.to_list().map(f) }\n"
    "  filter(f) { return this.to_list().filter(f) }\n"
    "  each(f) {\n"
    "    for x in this { f(x) }\n"
    "    return this\n"
    "  }\n"
    "}\n"
    "class __Generator {\n"
    "  to_list() {\n"
    "    let out = []\n"
    "    for x in this { out.push(x) }\n"
    "    return out\n"
    "  }\n"
    "  take(n) {\n"
    "    let out = []\n"
    "    if n <= 0 { return out }\n"
    "    for x in this {\n"
    "      out.push(x)\n"
    "      if out.len() >= n { break }\n"
    "    }\n"
    "    return out\n"
    "  }\n"
    "}\n"
    "fn sorted(xs, cmp = nil) {\n"
    "  let out = []\n"
    "  for x in xs { out.push(x) }\n"
    "  return out.sort(cmp)\n"
    "}\n"
    "fn assert_throws(f, code = nil) {\n"
    "  let caught = nil\n"
    "  let threw = false\n"
    "  try { f() } catch e {\n"
    "    threw = true\n"
    "    caught = e\n"
    "  }\n"
    "  assert(threw, \"expected an exception\")\n"
    "  if code != nil {\n"
    "    assert_eq(caught.code, code)\n"
    "  }\n"
    "  return caught\n"
    "}\n";

bool run_prelude(void) {
    vm.gc_disabled++;
    ObjModule *m = module_new(string_cstr("prelude"), string_cstr("<prelude>"));
    vm_push(OBJ_VAL(m));
    vm.gc_disabled--;
    DiagList diags;
    diag_init(&diags);
    RunStatus st = vm_run_source(m, PRELUDE, sizeof PRELUDE - 1, &diags, false, NULL);
    if (st != RUN_OK) {
        diag_print(stderr, &diags, "<prelude>", PRELUDE, sizeof PRELUDE - 1);
        if (st == RUN_RUNTIME_ERROR) {
            StrBuf sb;
            sb_init(&sb);
            vm_error_text(&sb);
            fprintf(stderr, "%s", sb.data ? sb.data : "");
            sb_free(&sb);
        }
        diag_free(&diags);
        return false;
    }
    diag_free(&diags);
    static const struct {
        const char *name;
        int tm;
    } classes[] = {{"__List", TM_LIST}, {"__Map", TM_MAP}, {"__Range", TM_RANGE}, {"__Generator", TM_GENERATOR}};
    vm.gc_disabled++;
    for (int i = 0; i < m->count; i++) {
        Value v = m->globals[i];
        ObjString *name = m->slot_names[i];
        bool internal = false;
        for (size_t k = 0; k < sizeof classes / sizeof classes[0]; k++) {
            if (strcmp(name->chars, classes[k].name) == 0 && IS_CLASS(v)) {
                table_add_all(&AS_CLASS(v)->methods, &vm.type_methods[classes[k].tm]);
                internal = true;
            }
        }
        if (internal || IS_UNDEF(v)) continue;
        define_builtin(name->chars, v);
        if (strcmp(name->chars, "Error") == 0 && IS_CLASS(v)) vm.error_class = AS_CLASS(v);
    }
    vm.gc_disabled--;
    vm_pop();
    return vm.error_class != NULL;
}

void stdlib_init(void) {
#define FN(name, fn, min, max) define_builtin(name, OBJ_VAL(native_new(fn, name, min, max)))
    FN("print", n_print, 0, -1);
    FN("write", n_write, 0, -1);
    FN("len", n_len, 1, 1);
    FN("type", n_type, 1, 1);
    FN("str", n_str, 1, 1);
    FN("repr", n_repr, 1, 1);
    FN("int", n_int, 1, 1);
    FN("float", n_float, 1, 1);
    FN("bool", n_bool, 1, 1);
    FN("range", n_range, 1, 3);
    FN("assert", n_assert, 1, 2);
    FN("assert_eq", n_assert_eq, 2, 2);
    FN("chr", n_chr, 1, 1);
    FN("ord", n_ord, 1, 1);
    FN("input", n_input, 0, 1);
    FN("min", n_min, 1, -1);
    FN("max", n_max, 1, -1);
    FN("abs", n_abs, 1, 1);
#undef FN
#define SM(name, fn, min, max) define_method(TM_STRING, name, fn, min, max)
    SM("len", s_len, 0, 0);
    SM("upper", s_upper, 0, 0);
    SM("lower", s_lower, 0, 0);
    SM("trim", s_trim, 0, 0);
    SM("trim_start", s_trim_start, 0, 0);
    SM("trim_end", s_trim_end, 0, 0);
    SM("split", s_split, 0, 1);
    SM("contains", s_contains, 1, 1);
    SM("starts_with", s_starts_with, 1, 1);
    SM("ends_with", s_ends_with, 1, 1);
    SM("index_of", s_index_of, 1, 1);
    SM("count", s_count, 1, 1);
    SM("replace", s_replace, 2, 2);
    SM("repeat", s_repeat, 1, 1);
    SM("chars", s_chars, 0, 0);
    SM("bytes", s_bytes, 0, 0);
    SM("reverse", s_reverse, 0, 0);
    SM("pad_start", s_pad_start, 1, 2);
    SM("pad_end", s_pad_end, 1, 2);
    SM("slice", s_slice, 1, 2);
    SM("is_empty", s_is_empty, 0, 0);
    SM("lines", s_lines, 0, 0);
    SM("code_at", s_code_at, 1, 1);
    SM("is_digit", s_is_digit, 0, 0);
    SM("is_alpha", s_is_alpha, 0, 0);
    SM("is_space", s_is_space, 0, 0);
#undef SM
#define LM(name, fn, min, max) define_method(TM_LIST, name, fn, min, max)
    LM("len", l_len, 0, 0);
    LM("push", l_push, 1, -1);
    LM("pop", l_pop, 0, 0);
    LM("insert", l_insert, 2, 2);
    LM("remove_at", l_remove_at, 1, 1);
    LM("remove", l_remove, 1, 1);
    LM("contains", l_contains, 1, 1);
    LM("index_of", l_index_of, 1, 1);
    LM("join", l_join, 0, 1);
    LM("reverse", l_reverse, 0, 0);
    LM("slice", l_slice, 1, 2);
    LM("concat", l_concat, 1, 1);
    LM("extend", l_extend, 1, 1);
    LM("clear", l_clear, 0, 0);
    LM("first", l_first, 0, 0);
    LM("last", l_last, 0, 0);
    LM("is_empty", l_is_empty, 0, 0);
    LM("copy", l_copy, 0, 0);
    LM("sum", l_sum, 0, 0);
    LM("min", l_min, 0, 0);
    LM("max", l_max, 0, 0);
    LM("__sort", l_sort_native, 0, 0);
#undef LM
#define MM(name, fn, min, max) define_method(TM_MAP, name, fn, min, max)
    MM("len", m_len, 0, 0);
    MM("keys", m_keys, 0, 0);
    MM("values", m_values, 0, 0);
    MM("entries", m_entries, 0, 0);
    MM("has", m_has, 1, 1);
    MM("get", m_get, 1, 2);
    MM("set", m_set, 2, 2);
    MM("remove", m_remove, 1, 1);
    MM("clear", m_clear, 0, 0);
    MM("merge", m_merge, 1, 1);
    MM("copy", m_copy, 0, 0);
    MM("is_empty", m_is_empty, 0, 0);
#undef MM
    define_method(TM_RANGE, "to_list", r_to_list, 0, 0);
    define_method(TM_RANGE, "len", r_len, 0, 0);
    define_method(TM_RANGE, "start", r_start, 0, 0);
    define_method(TM_RANGE, "end", r_end, 0, 0);
    define_method(TM_RANGE, "step", r_step, 0, 0);
    define_method(TM_RANGE, "contains", r_contains, 1, 1);
    define_method(TM_GENERATOR, "next", g_next_placeholder, 0, 0);
    define_method(TM_GENERATOR, "done", g_done, 0, 0);
    Value nx;
    if (table_get(&vm.type_methods[TM_GENERATOR], string_cstr("next"), &nx)) AS_NATIVE(nx)->special = 1;
}
