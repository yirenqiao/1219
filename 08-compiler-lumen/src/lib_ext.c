/* 扩展标准库：math、json、time、re（正则 / 通配符）、fs、os。
 * fs 与 os 在沙箱模式下全部禁用。 */
#include <dirent.h>
#include <errno.h>
#include <math.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "lumen.h"

#define ARG_ERR(fn, want) vm_error(E0310, fn, want)

static bool sb_value(StrBuf *sb, Value *out) {
    if (sb->len > ((size_t)1 << 30) || (vm.limits.max_heap && sb->len > vm.limits.max_heap)) {
        sb_free(sb);
        return vm_fatal(E0403, istr((long long)(vm.limits.max_heap ? vm.limits.max_heap : ((size_t)1 << 30))));
    }
    ObjString *s = string_copy(sb->data ? sb->data : "", sb->len);
    sb_free(sb);
    *out = OBJ_VAL(s);
    return true;
}

/* ---------- math ---------- */

#define MATH1(cname, lname, expr)                                \
    static bool cname(int argc, Value *args, Value *out) {       \
        (void)argc;                                              \
        if (!IS_NUM(args[0])) return ARG_ERR(lname, "number");   \
        double x = AS_NUM(args[0]);                              \
        *out = FLOAT_VAL(expr);                                  \
        return true;                                             \
    }

MATH1(math_sqrt, "math.sqrt", sqrt(x))
MATH1(math_sin, "math.sin", sin(x))
MATH1(math_cos, "math.cos", cos(x))
MATH1(math_tan, "math.tan", tan(x))
MATH1(math_asin, "math.asin", asin(x))
MATH1(math_acos, "math.acos", acos(x))
MATH1(math_atan, "math.atan", atan(x))
MATH1(math_exp, "math.exp", exp(x))
MATH1(math_log, "math.log", log(x))
MATH1(math_log2, "math.log2", log2(x))
MATH1(math_log10, "math.log10", log10(x))

static Value float_to_num(double d) {
    if (d >= -9.2e18 && d <= 9.2e18) return INT_VAL((int64_t)d);
    return FLOAT_VAL(d);
}

#define MATH_ROUND(cname, lname, fn)                             \
    static bool cname(int argc, Value *args, Value *out) {       \
        (void)argc;                                              \
        if (IS_INT(args[0])) {                                   \
            *out = args[0];                                      \
            return true;                                         \
        }                                                        \
        if (!IS_FLOAT(args[0])) return ARG_ERR(lname, "number"); \
        double d = fn(AS_FLOAT(args[0]));                        \
        *out = isnan(d) ? FLOAT_VAL(d) : float_to_num(d);        \
        return true;                                             \
    }

MATH_ROUND(math_floor, "math.floor", floor)
MATH_ROUND(math_ceil, "math.ceil", ceil)
MATH_ROUND(math_round, "math.round", round)
MATH_ROUND(math_trunc, "math.trunc", trunc)

static bool math_pow(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_NUM(args[0]) || !IS_NUM(args[1])) return ARG_ERR("math.pow", "number");
    *out = FLOAT_VAL(pow(AS_NUM(args[0]), AS_NUM(args[1])));
    return true;
}

static bool math_atan2(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_NUM(args[0]) || !IS_NUM(args[1])) return ARG_ERR("math.atan2", "number");
    *out = FLOAT_VAL(atan2(AS_NUM(args[0]), AS_NUM(args[1])));
    return true;
}

static bool math_is_nan(int argc, Value *args, Value *out) {
    (void)argc;
    *out = BOOL_VAL(IS_FLOAT(args[0]) && isnan(AS_FLOAT(args[0])));
    return true;
}

static bool math_sign(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_NUM(args[0])) return ARG_ERR("math.sign", "number");
    double x = AS_NUM(args[0]);
    *out = INT_VAL((x > 0) - (x < 0));
    return true;
}

static bool math_gcd(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_INT(args[0]) || !IS_INT(args[1])) return ARG_ERR("math.gcd", "int");
    uint64_t a = AS_INT(args[0]) < 0 ? (uint64_t)0 - (uint64_t)AS_INT(args[0]) : (uint64_t)AS_INT(args[0]);
    uint64_t b = AS_INT(args[1]) < 0 ? (uint64_t)0 - (uint64_t)AS_INT(args[1]) : (uint64_t)AS_INT(args[1]);
    while (b) {
        uint64_t t = a % b;
        a = b;
        b = t;
    }
    if (a > (uint64_t)INT64_MAX) return vm_error(E0304);
    *out = INT_VAL((int64_t)a);
    return true;
}

static uint64_t rng_next(void) {
    uint64_t x = vm.rng;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    vm.rng = x;
    return x * 0x2545F4914F6CDD1DULL;
}

static bool math_random(int argc, Value *args, Value *out) {
    (void)argc;
    (void)args;
    *out = FLOAT_VAL((double)(rng_next() >> 11) / 9007199254740992.0);
    return true;
}

static bool math_seed(int argc, Value *args, Value *out) {
    (void)argc;
    (void)out;
    if (!IS_INT(args[0])) return ARG_ERR("math.seed", "int");
    vm.rng = (uint64_t)AS_INT(args[0]) * 0x9E3779B97F4A7C15ULL + 0x1234567;
    if (vm.rng == 0) vm.rng = 0x9E3779B97F4A7C15ULL;
    return true;
}

static bool math_rand_int(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_INT(args[0]) || !IS_INT(args[1])) return ARG_ERR("math.rand_int", "int");
    int64_t lo = AS_INT(args[0]), hi = AS_INT(args[1]);
    if (lo > hi) return ARG_ERR("math.rand_int", "lo <= hi");
    uint64_t span = (uint64_t)hi - (uint64_t)lo + 1;
    uint64_t r = rng_next();
    *out = INT_VAL((int64_t)((uint64_t)lo + (span == 0 ? r : r % span)));
    return true;
}

/* ---------- json ---------- */

typedef struct {
    const char *s;
    int len, pos;
    int depth;
    MsgId err;
} JP;

static bool json_fail(JP *p, MsgId what) {
    if (!p->err) {
        p->err = what;
        vm_error(E0340, istr(utf8_count(p->s, (size_t)p->pos)), tr(what));
    }
    return false;
}

static void json_ws(JP *p) {
    while (p->pos < p->len && (p->s[p->pos] == ' ' || p->s[p->pos] == '\t' || p->s[p->pos] == '\n' || p->s[p->pos] == '\r'))
        p->pos++;
}

static int hex4(JP *p) {
    if (p->pos + 4 > p->len) return -1;
    int v = 0;
    for (int i = 0; i < 4; i++) {
        int c = (unsigned char)p->s[p->pos + i];
        int d = c >= '0' && c <= '9' ? c - '0' : (c | 0x20) >= 'a' && (c | 0x20) <= 'f' ? (c | 0x20) - 'a' + 10 : -1;
        if (d < 0) return -1;
        v = v * 16 + d;
    }
    p->pos += 4;
    return v;
}

/* 解析字符串字面量，结果压栈 */
static bool json_string(JP *p) {
    p->pos++;
    StrBuf sb;
    sb_init(&sb);
    for (;;) {
        if (p->pos >= p->len) {
            sb_free(&sb);
            return json_fail(p, LBL_JSON_EOF);
        }
        unsigned char c = (unsigned char)p->s[p->pos];
        if (c == '"') {
            p->pos++;
            break;
        }
        if (c < 0x20) {
            sb_free(&sb);
            return json_fail(p, LBL_JSON_STRING);
        }
        if (c != '\\') {
            sb_putc(&sb, (char)c);
            p->pos++;
            continue;
        }
        p->pos++;
        if (p->pos >= p->len) {
            sb_free(&sb);
            return json_fail(p, LBL_JSON_EOF);
        }
        char e = p->s[p->pos++];
        switch (e) {
        case '"': sb_putc(&sb, '"'); break;
        case '\\': sb_putc(&sb, '\\'); break;
        case '/': sb_putc(&sb, '/'); break;
        case 'b': sb_putc(&sb, '\b'); break;
        case 'f': sb_putc(&sb, '\f'); break;
        case 'n': sb_putc(&sb, '\n'); break;
        case 'r': sb_putc(&sb, '\r'); break;
        case 't': sb_putc(&sb, '\t'); break;
        case 'u': {
            int hi = hex4(p);
            if (hi < 0) {
                sb_free(&sb);
                return json_fail(p, LBL_JSON_STRING);
            }
            uint32_t cp = (uint32_t)hi;
            if (hi >= 0xD800 && hi <= 0xDBFF) {
                /* 代理对 */
                if (p->pos + 1 < p->len && p->s[p->pos] == '\\' && p->s[p->pos + 1] == 'u') {
                    p->pos += 2;
                    int lo = hex4(p);
                    if (lo < 0xDC00 || lo > 0xDFFF) {
                        sb_free(&sb);
                        return json_fail(p, LBL_JSON_STRING);
                    }
                    cp = 0x10000 + (((uint32_t)hi - 0xD800) << 10) + ((uint32_t)lo - 0xDC00);
                } else {
                    sb_free(&sb);
                    return json_fail(p, LBL_JSON_STRING);
                }
            } else if (hi >= 0xDC00 && hi <= 0xDFFF) {
                sb_free(&sb);
                return json_fail(p, LBL_JSON_STRING);
            }
            char buf[4];
            int k = utf8_encode(cp, buf);
            sb_append(&sb, buf, (size_t)k);
            break;
        }
        default:
            sb_free(&sb);
            return json_fail(p, LBL_JSON_STRING);
        }
    }
    ObjString *s = string_copy(sb.data ? sb.data : "", sb.len);
    sb_free(&sb);
    vm_push(OBJ_VAL(s));
    return true;
}

/* 解析一个值，结果压栈（因此始终可达） */
static bool json_value(JP *p) {
    json_ws(p);
    if (p->pos >= p->len) return json_fail(p, LBL_JSON_EOF);
    if (vm.sp + 8 >= vm.stack_end) return json_fail(p, LBL_JSON_DEPTH);
    char c = p->s[p->pos];
    if (c == '{') {
        if (++p->depth > 200) return json_fail(p, LBL_JSON_DEPTH);
        p->pos++;
        ObjMap *m = map_new();
        vm_push(OBJ_VAL(m));
        json_ws(p);
        if (p->pos < p->len && p->s[p->pos] == '}') {
            p->pos++;
            p->depth--;
            return true;
        }
        for (;;) {
            json_ws(p);
            if (p->pos >= p->len) return json_fail(p, LBL_JSON_EOF);
            if (p->s[p->pos] != '"') return json_fail(p, LBL_JSON_UNEXPECTED);
            if (!json_string(p)) return false;
            json_ws(p);
            if (p->pos >= p->len) return json_fail(p, LBL_JSON_EOF);
            if (p->s[p->pos] != ':') return json_fail(p, LBL_JSON_UNEXPECTED);
            p->pos++;
            if (!json_value(p)) return false;
            map_set(AS_MAP(vm.sp[-3]), vm.sp[-2], vm.sp[-1]);
            vm.sp -= 2;
            json_ws(p);
            if (p->pos >= p->len) return json_fail(p, LBL_JSON_EOF);
            if (p->s[p->pos] == ',') {
                p->pos++;
                continue;
            }
            if (p->s[p->pos] == '}') {
                p->pos++;
                break;
            }
            return json_fail(p, LBL_JSON_UNEXPECTED);
        }
        p->depth--;
        return true;
    }
    if (c == '[') {
        if (++p->depth > 200) return json_fail(p, LBL_JSON_DEPTH);
        p->pos++;
        ObjList *l = list_new();
        vm_push(OBJ_VAL(l));
        json_ws(p);
        if (p->pos < p->len && p->s[p->pos] == ']') {
            p->pos++;
            p->depth--;
            return true;
        }
        for (;;) {
            if (!json_value(p)) return false;
            list_append(AS_LIST(vm.sp[-2]), vm.sp[-1]);
            vm.sp--;
            json_ws(p);
            if (p->pos >= p->len) return json_fail(p, LBL_JSON_EOF);
            if (p->s[p->pos] == ',') {
                p->pos++;
                continue;
            }
            if (p->s[p->pos] == ']') {
                p->pos++;
                break;
            }
            return json_fail(p, LBL_JSON_UNEXPECTED);
        }
        p->depth--;
        return true;
    }
    if (c == '"') return json_string(p);
    if (c == '-' || (c >= '0' && c <= '9')) {
        int start = p->pos;
        bool is_float = false;
        if (p->s[p->pos] == '-') p->pos++;
        int digits = 0;
        while (p->pos < p->len && p->s[p->pos] >= '0' && p->s[p->pos] <= '9') {
            p->pos++;
            digits++;
        }
        if (digits == 0) return json_fail(p, LBL_JSON_NUMBER);
        if (digits > 1 && p->s[p->pos - digits] == '0') {
            p->pos = start;
            return json_fail(p, LBL_JSON_NUMBER);
        }
        if (p->pos < p->len && p->s[p->pos] == '.') {
            is_float = true;
            p->pos++;
            int fd = 0;
            while (p->pos < p->len && p->s[p->pos] >= '0' && p->s[p->pos] <= '9') {
                p->pos++;
                fd++;
            }
            if (fd == 0) return json_fail(p, LBL_JSON_NUMBER);
        }
        if (p->pos < p->len && (p->s[p->pos] == 'e' || p->s[p->pos] == 'E')) {
            is_float = true;
            p->pos++;
            if (p->pos < p->len && (p->s[p->pos] == '+' || p->s[p->pos] == '-')) p->pos++;
            int ed = 0;
            while (p->pos < p->len && p->s[p->pos] >= '0' && p->s[p->pos] <= '9') {
                p->pos++;
                ed++;
            }
            if (ed == 0) return json_fail(p, LBL_JSON_NUMBER);
        }
        int n = p->pos - start;
        char stack_buf[64];
        char *buf = n < 63 ? stack_buf : xmalloc((size_t)n + 1);
        memcpy(buf, p->s + start, (size_t)n);
        buf[n] = '\0';
        Value v;
        if (!is_float) {
            errno = 0;
            long long ll = strtoll(buf, NULL, 10);
            if (errno == ERANGE) v = FLOAT_VAL(strtod(buf, NULL));
            else v = INT_VAL((int64_t)ll);
        } else {
            v = FLOAT_VAL(strtod(buf, NULL));
        }
        if (buf != stack_buf) free(buf);
        vm_push(v);
        return true;
    }
    if (p->len - p->pos >= 4 && memcmp(p->s + p->pos, "true", 4) == 0) {
        p->pos += 4;
        vm_push(BOOL_VAL(true));
        return true;
    }
    if (p->len - p->pos >= 5 && memcmp(p->s + p->pos, "false", 5) == 0) {
        p->pos += 5;
        vm_push(BOOL_VAL(false));
        return true;
    }
    if (p->len - p->pos >= 4 && memcmp(p->s + p->pos, "null", 4) == 0) {
        p->pos += 4;
        vm_push(NIL_VAL);
        return true;
    }
    return json_fail(p, LBL_JSON_UNEXPECTED);
}

static bool json_parse(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_STRING(args[0])) return ARG_ERR("json.parse", "string");
    JP p;
    p.s = AS_STRING(args[0])->chars;
    p.len = AS_STRING(args[0])->len;
    p.pos = 0;
    p.depth = 0;
    p.err = 0;
    if (!json_value(&p)) return false;
    json_ws(&p);
    if (p.pos < p.len) return json_fail(&p, LBL_JSON_TRAILING);
    *out = vm.sp[-1];
    return true;
}

typedef struct {
    StrBuf sb;
    Obj *stack[201];
    int depth;
    int indent;
    bool failed;
} JS;

static void json_newline(JS *j, int level) {
    if (j->indent <= 0) return;
    sb_putc(&j->sb, '\n');
    for (int i = 0; i < level * j->indent; i++) sb_putc(&j->sb, ' ');
}

static bool json_write(JS *j, Value v) {
    if (j->sb.len > vm_print_limit()) {
        j->failed = true;
        return vm_fatal(E0403, istr((long long)vm_print_limit()));
    }
    char buf[64];
    switch (v.type) {
    case VAL_NIL:
        sb_puts(&j->sb, "null");
        return true;
    case VAL_BOOL:
        sb_puts(&j->sb, AS_BOOL(v) ? "true" : "false");
        return true;
    case VAL_INT:
        sb_printf(&j->sb, "%lld", (long long)AS_INT(v));
        return true;
    case VAL_FLOAT:
        if (isnan(AS_FLOAT(v)) || isinf(AS_FLOAT(v))) {
            sb_puts(&j->sb, "null");
        } else {
            format_double(AS_FLOAT(v), buf, sizeof buf);
            sb_puts(&j->sb, buf);
        }
        return true;
    default:
        break;
    }
    if (IS_STRING(v)) {
        sb_json_str(&j->sb, AS_STRING(v)->chars, (size_t)AS_STRING(v)->len);
        return true;
    }
    if (IS_LIST(v) || IS_MAP(v)) {
        Obj *o = AS_OBJ(v);
        for (int i = 0; i < j->depth; i++)
            if (j->stack[i] == o) return vm_error(E0341, tr(LBL_JSON_CYCLE));
        if (j->depth >= 200) return vm_error(E0341, tr(LBL_JSON_DEPTH));
        j->stack[j->depth++] = o;
        if (IS_LIST(v)) {
            ObjList *l = AS_LIST(v);
            sb_putc(&j->sb, '[');
            for (int i = 0; i < l->count; i++) {
                if (i) sb_putc(&j->sb, ',');
                json_newline(j, j->depth);
                if (!json_write(j, l->items[i])) return false;
            }
            if (l->count) json_newline(j, j->depth - 1);
            sb_putc(&j->sb, ']');
        } else {
            ObjMap *m = AS_MAP(v);
            sb_putc(&j->sb, '{');
            bool first = true;
            for (int i = 0; i < m->used; i++) {
                if (IS_UNDEF(m->entries[i].key)) continue;
                if (!first) sb_putc(&j->sb, ',');
                first = false;
                json_newline(j, j->depth);
                Value k = m->entries[i].key;
                if (IS_STRING(k)) {
                    sb_json_str(&j->sb, AS_STRING(k)->chars, (size_t)AS_STRING(k)->len);
                } else {
                    StrBuf ks;
                    sb_init(&ks);
                    value_to_sb(&ks, k, false);
                    sb_json_str(&j->sb, ks.data ? ks.data : "", ks.len);
                    sb_free(&ks);
                }
                sb_putc(&j->sb, ':');
                if (j->indent > 0) sb_putc(&j->sb, ' ');
                if (!json_write(j, m->entries[i].value)) return false;
            }
            if (!first) json_newline(j, j->depth - 1);
            sb_putc(&j->sb, '}');
        }
        j->depth--;
        return true;
    }
    return vm_error(E0341, value_type_name(v));
}

static bool json_stringify(int argc, Value *args, Value *out) {
    JS j;
    sb_init(&j.sb);
    j.depth = 0;
    j.indent = 0;
    j.failed = false;
    if (argc > 1 && !IS_NIL(args[1])) {
        if (!IS_INT(args[1]) || AS_INT(args[1]) < 0 || AS_INT(args[1]) > 16) return ARG_ERR("json.stringify", "indent 0..16");
        j.indent = (int)AS_INT(args[1]);
    }
    if (!json_write(&j, args[0])) {
        sb_free(&j.sb);
        return false;
    }
    return sb_value(&j.sb, out);
}

/* ---------- time ---------- */

static bool time_now(int argc, Value *args, Value *out) {
    (void)argc;
    (void)args;
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    *out = FLOAT_VAL((double)ts.tv_sec + (double)ts.tv_nsec / 1e9);
    return true;
}

static bool time_clock(int argc, Value *args, Value *out) {
    (void)argc;
    (void)args;
    *out = FLOAT_VAL(now_ms() / 1000.0);
    return true;
}

static bool time_millis(int argc, Value *args, Value *out) {
    (void)argc;
    (void)args;
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    *out = INT_VAL((int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000);
    return true;
}

static bool get_tm(const char *name, Value v, struct tm *tm) {
    if (!IS_NUM(v)) return ARG_ERR(name, "number");
    double d = AS_NUM(v);
    if (!(d > -6.2e10 && d < 2.5e11)) return ARG_ERR(name, "timestamp in range");
    time_t t = (time_t)floor(d);
    if (!gmtime_r(&t, tm)) return ARG_ERR(name, "timestamp in range");
    return true;
}

static bool time_format(int argc, Value *args, Value *out) {
    struct tm tm;
    if (!get_tm("time.format", args[0], &tm)) return false;
    const char *fmt = "%Y-%m-%d %H:%M:%S";
    if (argc > 1) {
        if (!IS_STRING(args[1]) || AS_STRING(args[1])->len > 200) return ARG_ERR("time.format", "string");
        fmt = AS_STRING(args[1])->chars;
        if ((int)strlen(fmt) != AS_STRING(args[1])->len) return ARG_ERR("time.format", "string");
    }
    if (fmt[0] == '\0') {
        *out = OBJ_VAL(string_copy("", 0));
        return true;
    }
    char buf[1024];
    size_t n = strftime(buf, sizeof buf, fmt, &tm);
    if (n == 0) return ARG_ERR("time.format", "shorter format");
    if (!utf8_valid(buf, n, NULL)) return vm_error(E0345);
    *out = OBJ_VAL(string_copy(buf, n));
    return true;
}

static bool time_date(int argc, Value *args, Value *out) {
    (void)argc;
    struct tm tm;
    if (!get_tm("time.date", args[0], &tm)) return false;
    ObjMap *m = map_new();
    vm_push(OBJ_VAL(m));
    static const char *const names[] = {"year", "month", "day", "hour", "minute", "second", "weekday", "yearday"};
    int vals[] = {tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec, tm.tm_wday, tm.tm_yday + 1};
    for (int i = 0; i < 8; i++) {
        ObjString *k = string_cstr(names[i]);
        map_set(m, OBJ_VAL(k), INT_VAL(vals[i]));
    }
    *out = OBJ_VAL(m);
    return true;
}

static bool sandbox_denied(const char *name) {
    if (vm.sandbox) {
        vm_error(E0420, name);
        return true;
    }
    return false;
}

static bool time_sleep(int argc, Value *args, Value *out) {
    (void)argc;
    (void)out;
    if (sandbox_denied("time.sleep")) return false;
    if (!IS_NUM(args[0])) return ARG_ERR("time.sleep", "number");
    double s = AS_NUM(args[0]);
    if (!(s >= 0) || s > 86400) return ARG_ERR("time.sleep", "0..86400");
    struct timespec ts;
    ts.tv_sec = (time_t)s;
    ts.tv_nsec = (long)((s - (double)ts.tv_sec) * 1e9);
    nanosleep(&ts, NULL);
    return true;
}

/* ---------- re ---------- */

static Regex *get_regex(const char *name, Value pat) {
    if (!IS_STRING(pat)) {
        ARG_ERR(name, "string");
        return NULL;
    }
    const char *err = NULL;
    Regex *re = regex_compile(AS_STRING(pat)->chars, (size_t)AS_STRING(pat)->len, &err);
    if (!re) vm_error(E0342, err ? err : "?");
    return re;
}

static bool re_test(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_STRING(args[1])) return ARG_ERR("re.test", "string");
    Regex *re = get_regex("re.test", args[0]);
    if (!re) return false;
    int caps[2];
    int rc = regex_search(re, AS_STRING(args[1])->chars, (size_t)AS_STRING(args[1])->len, 0, caps, 2);
    regex_free(re);
    if (rc < 0) return vm_error(E0343);
    *out = BOOL_VAL(rc == 1);
    return true;
}

/* 构造匹配结果 map：{match, start, end, groups} */
static Value match_object(Regex *re, ObjString *s, int *caps) {
    ObjMap *m = map_new();
    vm_push(OBJ_VAL(m));
    ObjString *k = string_cstr("match");
    vm_push(OBJ_VAL(k));
    ObjString *text = string_copy(s->chars + caps[0], (size_t)(caps[1] - caps[0]));
    map_set(m, OBJ_VAL(k), OBJ_VAL(text));
    vm_pop();
    k = string_cstr("start");
    map_set(m, OBJ_VAL(k), INT_VAL(utf8_count(s->chars, (size_t)caps[0])));
    k = string_cstr("end");
    map_set(m, OBJ_VAL(k), INT_VAL(utf8_count(s->chars, (size_t)caps[1])));
    ObjList *groups = list_new();
    vm_push(OBJ_VAL(groups));
    for (int g = 1; g < regex_ngroups(re); g++) {
        if (caps[2 * g] >= 0 && caps[2 * g + 1] >= caps[2 * g]) {
            ObjString *gs = string_copy(s->chars + caps[2 * g], (size_t)(caps[2 * g + 1] - caps[2 * g]));
            list_append(groups, OBJ_VAL(gs));
        } else {
            list_append(groups, NIL_VAL);
        }
    }
    k = string_cstr("groups");
    map_set(m, OBJ_VAL(k), OBJ_VAL(groups));
    vm_pop();
    vm_pop();
    return OBJ_VAL(m);
}

static bool re_find(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_STRING(args[1])) return ARG_ERR("re.find", "string");
    Regex *re = get_regex("re.find", args[0]);
    if (!re) return false;
    ObjString *s = AS_STRING(args[1]);
    int caps[20];
    int rc = regex_search(re, s->chars, (size_t)s->len, 0, caps, 20);
    if (rc < 0) {
        regex_free(re);
        return vm_error(E0343);
    }
    *out = rc == 1 ? match_object(re, s, caps) : NIL_VAL;
    regex_free(re);
    return true;
}

/* 空匹配之后前进一个码点，避免死循环 */
static size_t next_char(ObjString *s, size_t pos) {
    pos++;
    while (pos < (size_t)s->len && ((unsigned char)s->chars[pos] & 0xC0) == 0x80) pos++;
    return pos;
}

static bool re_find_all(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_STRING(args[1])) return ARG_ERR("re.find_all", "string");
    Regex *re = get_regex("re.find_all", args[0]);
    if (!re) return false;
    ObjString *s = AS_STRING(args[1]);
    ObjList *l = list_new();
    vm_push(OBJ_VAL(l));
    size_t pos = 0;
    while (pos <= (size_t)s->len) {
        int caps[20];
        int rc = regex_search(re, s->chars, (size_t)s->len, pos, caps, 20);
        if (rc < 0) {
            regex_free(re);
            return vm_error(E0343);
        }
        if (rc == 0) break;
        ObjString *m = string_copy(s->chars + caps[0], (size_t)(caps[1] - caps[0]));
        list_append(l, OBJ_VAL(m));
        pos = caps[1] > caps[0] ? (size_t)caps[1] : next_char(s, (size_t)caps[1]);
    }
    regex_free(re);
    *out = OBJ_VAL(l);
    return true;
}

static bool re_replace(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_STRING(args[1]) || !IS_STRING(args[2])) return ARG_ERR("re.replace", "string");
    Regex *re = get_regex("re.replace", args[0]);
    if (!re) return false;
    ObjString *s = AS_STRING(args[1]), *rep = AS_STRING(args[2]);
    StrBuf sb;
    sb_init(&sb);
    size_t pos = 0, last = 0;
    while (pos <= (size_t)s->len) {
        int caps[20];
        int rc = regex_search(re, s->chars, (size_t)s->len, pos, caps, 20);
        if (rc < 0 || sb.len > vm_print_limit()) {
            regex_free(re);
            sb_free(&sb);
            return rc < 0 ? vm_error(E0343) : vm_fatal(E0403, istr((long long)vm_print_limit()));
        }
        if (rc == 0) break;
        sb_append(&sb, s->chars + last, (size_t)caps[0] - last);
        for (int i = 0; i < rep->len; i++) {
            char c = rep->chars[i];
            if (c == '$' && i + 1 < rep->len && rep->chars[i + 1] >= '0' && rep->chars[i + 1] <= '9') {
                int g = rep->chars[++i] - '0';
                if (g < regex_ngroups(re) && caps[2 * g] >= 0)
                    sb_append(&sb, s->chars + caps[2 * g], (size_t)(caps[2 * g + 1] - caps[2 * g]));
            } else if (c == '$' && i + 1 < rep->len && rep->chars[i + 1] == '$') {
                sb_putc(&sb, '$');
                i++;
            } else {
                sb_putc(&sb, c);
            }
        }
        last = (size_t)caps[1];
        if (caps[1] > caps[0]) {
            pos = (size_t)caps[1];
        } else {
            pos = next_char(s, (size_t)caps[1]);
        }
    }
    if (last < (size_t)s->len) sb_append(&sb, s->chars + last, (size_t)s->len - last);
    regex_free(re);
    return sb_value(&sb, out);
}

static bool re_split(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_STRING(args[1])) return ARG_ERR("re.split", "string");
    Regex *re = get_regex("re.split", args[0]);
    if (!re) return false;
    ObjString *s = AS_STRING(args[1]);
    ObjList *l = list_new();
    vm_push(OBJ_VAL(l));
    size_t pos = 0, last = 0;
    while (pos <= (size_t)s->len) {
        int caps[20];
        int rc = regex_search(re, s->chars, (size_t)s->len, pos, caps, 20);
        if (rc < 0) {
            regex_free(re);
            return vm_error(E0343);
        }
        if (rc == 0) break;
        if (caps[1] == caps[0]) {
            /* 空匹配不作为分隔符 */
            pos = next_char(s, (size_t)caps[1]);
            continue;
        }
        ObjString *part = string_copy(s->chars + last, (size_t)caps[0] - last);
        list_append(l, OBJ_VAL(part));
        last = pos = (size_t)caps[1];
    }
    ObjString *tail = string_copy(s->chars + last, (size_t)s->len - last);
    list_append(l, OBJ_VAL(tail));
    regex_free(re);
    *out = OBJ_VAL(l);
    return true;
}

static bool re_glob(int argc, Value *args, Value *out) {
    (void)argc;
    if (!IS_STRING(args[0]) || !IS_STRING(args[1])) return ARG_ERR("re.glob", "string");
    ObjString *p = AS_STRING(args[0]), *s = AS_STRING(args[1]);
    if ((int64_t)p->len * (int64_t)s->len > 400000000LL) return vm_error(E0343);
    *out = BOOL_VAL(glob_match(p->chars, (size_t)p->len, s->chars, (size_t)s->len));
    return true;
}

/* ---------- fs ---------- */

static const char *path_arg(const char *name, Value v) {
    if (!IS_STRING(v) || (int)strlen(AS_STRING(v)->chars) != AS_STRING(v)->len || AS_STRING(v)->len == 0) {
        ARG_ERR(name, "path string");
        return NULL;
    }
    return AS_STRING(v)->chars;
}

static bool fs_read(int argc, Value *args, Value *out) {
    (void)argc;
    if (sandbox_denied("fs.read")) return false;
    const char *path = path_arg("fs.read", args[0]);
    if (!path) return false;
    size_t len = 0;
    char *data = read_file(path, &len);
    if (!data) return vm_error(E0505, path, strerror(errno));
    if (!utf8_valid(data, len, NULL)) {
        free(data);
        return vm_error(E0345);
    }
    if (!mem_check(len)) {
        free(data);
        return false;
    }
    *out = OBJ_VAL(string_take(data, len));
    return true;
}

static bool fs_write_impl(const char *name, Value *args, const char *mode) {
    if (sandbox_denied(name)) return false;
    const char *path = path_arg(name, args[0]);
    if (!path) return false;
    if (!IS_STRING(args[1])) return ARG_ERR(name, "string");
    FILE *f = fopen(path, mode);
    if (!f) return vm_error(E0505, path, strerror(errno));
    ObjString *s = AS_STRING(args[1]);
    size_t n = fwrite(s->chars, 1, (size_t)s->len, f);
    int e = errno;
    if (fclose(f) != 0 || n != (size_t)s->len) return vm_error(E0505, path, strerror(e ? e : EIO));
    return true;
}

static bool fs_write(int argc, Value *args, Value *out) {
    (void)argc;
    (void)out;
    return fs_write_impl("fs.write", args, "wb");
}

static bool fs_append(int argc, Value *args, Value *out) {
    (void)argc;
    (void)out;
    return fs_write_impl("fs.append", args, "ab");
}

static bool fs_exists(int argc, Value *args, Value *out) {
    (void)argc;
    if (sandbox_denied("fs.exists")) return false;
    const char *path = path_arg("fs.exists", args[0]);
    if (!path) return false;
    struct stat st;
    *out = BOOL_VAL(stat(path, &st) == 0);
    return true;
}

static bool fs_is_dir(int argc, Value *args, Value *out) {
    (void)argc;
    if (sandbox_denied("fs.is_dir")) return false;
    const char *path = path_arg("fs.is_dir", args[0]);
    if (!path) return false;
    struct stat st;
    *out = BOOL_VAL(stat(path, &st) == 0 && S_ISDIR(st.st_mode));
    return true;
}

static bool fs_remove(int argc, Value *args, Value *out) {
    (void)argc;
    (void)out;
    if (sandbox_denied("fs.remove")) return false;
    const char *path = path_arg("fs.remove", args[0]);
    if (!path) return false;
    if (remove(path) != 0) return vm_error(E0505, path, strerror(errno));
    return true;
}

static bool fs_mkdir(int argc, Value *args, Value *out) {
    (void)argc;
    (void)out;
    if (sandbox_denied("fs.mkdir")) return false;
    const char *path = path_arg("fs.mkdir", args[0]);
    if (!path) return false;
    if (mkdir(path, 0777) != 0 && errno != EEXIST) return vm_error(E0505, path, strerror(errno));
    return true;
}

static int cmp_cstr(const void *a, const void *b) { return strcmp(*(const char *const *)a, *(const char *const *)b); }

static bool fs_list_dir(int argc, Value *args, Value *out) {
    (void)argc;
    if (sandbox_denied("fs.list_dir")) return false;
    const char *path = path_arg("fs.list_dir", args[0]);
    if (!path) return false;
    DIR *d = opendir(path);
    if (!d) return vm_error(E0505, path, strerror(errno));
    char **names = NULL;
    int n = 0, cap = 0;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        if (strcmp(de->d_name, ".") == 0 || strcmp(de->d_name, "..") == 0) continue;
        if (!utf8_valid(de->d_name, strlen(de->d_name), NULL)) continue;
        if (n == cap) {
            cap = cap ? cap * 2 : 16;
            names = xrealloc(names, sizeof(char *) * (size_t)cap);
        }
        names[n++] = xstrdup(de->d_name);
    }
    closedir(d);
    if (n) qsort(names, (size_t)n, sizeof(char *), cmp_cstr);
    ObjList *l = list_new();
    vm_push(OBJ_VAL(l));
    for (int i = 0; i < n; i++) {
        ObjString *s = string_cstr(names[i]);
        list_append(l, OBJ_VAL(s));
        free(names[i]);
    }
    free(names);
    *out = OBJ_VAL(l);
    return true;
}

/* ---------- os ---------- */

static bool os_args(int argc, Value *args, Value *out) {
    (void)argc;
    (void)args;
    if (sandbox_denied("os.args")) return false;
    ObjList *l = list_new();
    vm_push(OBJ_VAL(l));
    for (int i = 0; i < vm.argc; i++) {
        if (!utf8_valid(vm.argv[i], strlen(vm.argv[i]), NULL)) continue;
        ObjString *s = string_cstr(vm.argv[i]);
        list_append(l, OBJ_VAL(s));
    }
    *out = OBJ_VAL(l);
    return true;
}

static bool os_env(int argc, Value *args, Value *out) {
    (void)argc;
    if (sandbox_denied("os.env")) return false;
    const char *name = path_arg("os.env", args[0]);
    if (!name) return false;
    const char *v = getenv(name);
    if (!v || !utf8_valid(v, strlen(v), NULL)) {
        *out = NIL_VAL;
        return true;
    }
    *out = OBJ_VAL(string_cstr(v));
    return true;
}

static bool os_exit(int argc, Value *args, Value *out) {
    (void)out;
    if (sandbox_denied("os.exit")) return false;
    int code = 0;
    if (argc > 0) {
        if (!IS_INT(args[0])) return ARG_ERR("os.exit", "int");
        code = (int)(AS_INT(args[0]) & 0xff);
    }
    vm.exit_requested = true;
    vm.exit_code = code;
    /* 用不可捕获的异常展开整个调用栈，由宿主负责真正退出 */
    vm.fatal = true;
    vm.has_exc = true;
    vm.exc = NIL_VAL;
    return false;
}

static bool os_cwd(int argc, Value *args, Value *out) {
    (void)argc;
    (void)args;
    if (sandbox_denied("os.cwd")) return false;
    char buf[4096];
    if (!getcwd(buf, sizeof buf)) return vm_error(E0505, ".", strerror(errno));
    if (!utf8_valid(buf, strlen(buf), NULL)) return vm_error(E0345);
    *out = OBJ_VAL(string_cstr(buf));
    return true;
}

static bool os_platform(int argc, Value *args, Value *out) {
    (void)argc;
    (void)args;
    if (sandbox_denied("os.platform")) return false;
    *out = OBJ_VAL(string_cstr("posix"));
    return true;
}

/* ---------- 注册 ---------- */

static ObjModule *new_native_module(const char *name) {
    ObjModule *m = module_new(string_cstr(name), string_cstr("<native>"));
    m->native = true;
    m->state = 2;
    define_builtin(name, OBJ_VAL(m));
    return m;
}

static void mod_fn(ObjModule *m, const char *display, const char *name, NativeFn fn, int min, int max) {
    module_define(m, name, OBJ_VAL(native_new(fn, display, min, max)));
}

void stdlib_ext_init(void) {
    ObjModule *m = new_native_module("math");
    module_define(m, "pi", FLOAT_VAL(3.14159265358979323846));
    module_define(m, "e", FLOAT_VAL(2.71828182845904523536));
    module_define(m, "inf", FLOAT_VAL((double)INFINITY));
    module_define(m, "nan", FLOAT_VAL((double)NAN));
    module_define(m, "max_int", INT_VAL(INT64_MAX));
    module_define(m, "min_int", INT_VAL(INT64_MIN));
    mod_fn(m, "math.sqrt", "sqrt", math_sqrt, 1, 1);
    mod_fn(m, "math.sin", "sin", math_sin, 1, 1);
    mod_fn(m, "math.cos", "cos", math_cos, 1, 1);
    mod_fn(m, "math.tan", "tan", math_tan, 1, 1);
    mod_fn(m, "math.asin", "asin", math_asin, 1, 1);
    mod_fn(m, "math.acos", "acos", math_acos, 1, 1);
    mod_fn(m, "math.atan", "atan", math_atan, 1, 1);
    mod_fn(m, "math.atan2", "atan2", math_atan2, 2, 2);
    mod_fn(m, "math.exp", "exp", math_exp, 1, 1);
    mod_fn(m, "math.log", "log", math_log, 1, 1);
    mod_fn(m, "math.log2", "log2", math_log2, 1, 1);
    mod_fn(m, "math.log10", "log10", math_log10, 1, 1);
    mod_fn(m, "math.pow", "pow", math_pow, 2, 2);
    mod_fn(m, "math.floor", "floor", math_floor, 1, 1);
    mod_fn(m, "math.ceil", "ceil", math_ceil, 1, 1);
    mod_fn(m, "math.round", "round", math_round, 1, 1);
    mod_fn(m, "math.trunc", "trunc", math_trunc, 1, 1);
    mod_fn(m, "math.is_nan", "is_nan", math_is_nan, 1, 1);
    mod_fn(m, "math.sign", "sign", math_sign, 1, 1);
    mod_fn(m, "math.gcd", "gcd", math_gcd, 2, 2);
    mod_fn(m, "math.random", "random", math_random, 0, 0);
    mod_fn(m, "math.seed", "seed", math_seed, 1, 1);
    mod_fn(m, "math.rand_int", "rand_int", math_rand_int, 2, 2);

    m = new_native_module("json");
    mod_fn(m, "json.parse", "parse", json_parse, 1, 1);
    mod_fn(m, "json.stringify", "stringify", json_stringify, 1, 2);

    m = new_native_module("time");
    mod_fn(m, "time.now", "now", time_now, 0, 0);
    mod_fn(m, "time.clock", "clock", time_clock, 0, 0);
    mod_fn(m, "time.millis", "millis", time_millis, 0, 0);
    mod_fn(m, "time.format", "format", time_format, 1, 2);
    mod_fn(m, "time.date", "date", time_date, 1, 1);
    mod_fn(m, "time.sleep", "sleep", time_sleep, 1, 1);

    m = new_native_module("re");
    mod_fn(m, "re.test", "test", re_test, 2, 2);
    mod_fn(m, "re.find", "find", re_find, 2, 2);
    mod_fn(m, "re.find_all", "find_all", re_find_all, 2, 2);
    mod_fn(m, "re.replace", "replace", re_replace, 3, 3);
    mod_fn(m, "re.split", "split", re_split, 2, 2);
    mod_fn(m, "re.glob", "glob", re_glob, 2, 2);

    m = new_native_module("fs");
    mod_fn(m, "fs.read", "read", fs_read, 1, 1);
    mod_fn(m, "fs.write", "write", fs_write, 2, 2);
    mod_fn(m, "fs.append", "append", fs_append, 2, 2);
    mod_fn(m, "fs.exists", "exists", fs_exists, 1, 1);
    mod_fn(m, "fs.is_dir", "is_dir", fs_is_dir, 1, 1);
    mod_fn(m, "fs.remove", "remove", fs_remove, 1, 1);
    mod_fn(m, "fs.mkdir", "mkdir", fs_mkdir, 1, 1);
    mod_fn(m, "fs.list_dir", "list_dir", fs_list_dir, 1, 1);

    m = new_native_module("os");
    mod_fn(m, "os.args", "args", os_args, 0, 0);
    mod_fn(m, "os.env", "env", os_env, 1, 1);
    mod_fn(m, "os.exit", "exit", os_exit, 0, 1);
    mod_fn(m, "os.cwd", "cwd", os_cwd, 0, 0);
    mod_fn(m, "os.platform", "platform", os_platform, 0, 0);
}
