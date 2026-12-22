/* 通用工具：字符串缓冲区、UTF-8、文件读取、诊断输出 */
#include <errno.h>
#include <math.h>

#include "lumen.h"

void *xmalloc(size_t n) {
    void *p = malloc(n ? n : 1);
    if (!p) {
        fprintf(stderr, "%s\n", tr(E0406));
        exit(70);
    }
    return p;
}

void *xrealloc(void *p, size_t n) {
    void *q = realloc(p, n ? n : 1);
    if (!q) {
        fprintf(stderr, "%s\n", tr(E0406));
        exit(70);
    }
    return q;
}

char *xstrdup(const char *s) {
    size_t n = strlen(s);
    char *p = xmalloc(n + 1);
    memcpy(p, s, n + 1);
    return p;
}

void sb_init(StrBuf *sb) {
    sb->data = NULL;
    sb->len = sb->cap = 0;
}

void sb_free(StrBuf *sb) {
    free(sb->data);
    sb_init(sb);
}

static void sb_reserve(StrBuf *sb, size_t extra) {
    if (sb->len + extra + 1 > sb->cap) {
        size_t cap = sb->cap ? sb->cap * 2 : 64;
        while (cap < sb->len + extra + 1) cap *= 2;
        sb->data = xrealloc(sb->data, cap);
        sb->cap = cap;
    }
}

void sb_append(StrBuf *sb, const char *s, size_t n) {
    sb_reserve(sb, n);
    if (n) memcpy(sb->data + sb->len, s, n);
    sb->len += n;
    sb->data[sb->len] = '\0';
}

void sb_puts(StrBuf *sb, const char *s) { sb_append(sb, s, strlen(s)); }

void sb_putc(StrBuf *sb, char c) { sb_append(sb, &c, 1); }

void sb_printf(StrBuf *sb, const char *fmt, ...) {
    va_list ap, ap2;
    va_start(ap, fmt);
    va_copy(ap2, ap);
    int n = vsnprintf(NULL, 0, fmt, ap);
    va_end(ap);
    if (n > 0) {
        sb_reserve(sb, (size_t)n);
        vsnprintf(sb->data + sb->len, (size_t)n + 1, fmt, ap2);
        sb->len += (size_t)n;
    }
    va_end(ap2);
}

void sb_json_str(StrBuf *sb, const char *s, size_t n) {
    sb_putc(sb, '"');
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        switch (c) {
        case '"': sb_puts(sb, "\\\""); break;
        case '\\': sb_puts(sb, "\\\\"); break;
        case '\n': sb_puts(sb, "\\n"); break;
        case '\r': sb_puts(sb, "\\r"); break;
        case '\t': sb_puts(sb, "\\t"); break;
        case '\b': sb_puts(sb, "\\b"); break;
        case '\f': sb_puts(sb, "\\f"); break;
        default:
            if (c < 0x20 || c == 0x7f) sb_printf(sb, "\\u%04x", c);
            else sb_putc(sb, (char)c);
        }
    }
    sb_putc(sb, '"');
}

/* ---------- UTF-8 ---------- */

int utf8_decode(const unsigned char *s, size_t n, uint32_t *cp) {
    if (n == 0) return 0;
    unsigned char c = s[0];
    if (c < 0x80) {
        *cp = c;
        return 1;
    }
    int len;
    uint32_t v, min;
    if ((c & 0xE0) == 0xC0) {
        len = 2;
        v = c & 0x1F;
        min = 0x80;
    } else if ((c & 0xF0) == 0xE0) {
        len = 3;
        v = c & 0x0F;
        min = 0x800;
    } else if ((c & 0xF8) == 0xF0) {
        len = 4;
        v = c & 0x07;
        min = 0x10000;
    } else {
        return 0;
    }
    if ((size_t)len > n) return 0;
    for (int i = 1; i < len; i++) {
        if ((s[i] & 0xC0) != 0x80) return 0;
        v = (v << 6) | (s[i] & 0x3F);
    }
    /* 拒绝过长编码、代理区和超出范围的码点 */
    if (v < min || v > 0x10FFFF || (v >= 0xD800 && v <= 0xDFFF)) return 0;
    *cp = v;
    return len;
}

int utf8_encode(uint32_t cp, char *out) {
    if (cp < 0x80) {
        out[0] = (char)cp;
        return 1;
    }
    if (cp < 0x800) {
        out[0] = (char)(0xC0 | (cp >> 6));
        out[1] = (char)(0x80 | (cp & 0x3F));
        return 2;
    }
    if (cp < 0x10000) {
        out[0] = (char)(0xE0 | (cp >> 12));
        out[1] = (char)(0x80 | ((cp >> 6) & 0x3F));
        out[2] = (char)(0x80 | (cp & 0x3F));
        return 3;
    }
    out[0] = (char)(0xF0 | (cp >> 18));
    out[1] = (char)(0x80 | ((cp >> 12) & 0x3F));
    out[2] = (char)(0x80 | ((cp >> 6) & 0x3F));
    out[3] = (char)(0x80 | (cp & 0x3F));
    return 4;
}

bool utf8_valid(const char *s, size_t n, size_t *bad) {
    size_t i = 0;
    while (i < n) {
        if ((unsigned char)s[i] < 0x80) {
            i++;
            continue;
        }
        uint32_t cp;
        int k = utf8_decode((const unsigned char *)s + i, n - i, &cp);
        if (k == 0) {
            if (bad) *bad = i;
            return false;
        }
        i += (size_t)k;
    }
    return true;
}

int utf8_count(const char *s, size_t n) {
    int c = 0;
    for (size_t i = 0; i < n; i++)
        if (((unsigned char)s[i] & 0xC0) != 0x80) c++;
    return c;
}

int cp_width(uint32_t cp) {
    if (cp == 0) return 0;
    if (cp < 0x1100) return 1;
    if ((cp >= 0x1100 && cp <= 0x115F) || (cp >= 0x2E80 && cp <= 0xA4CF) ||
        (cp >= 0xAC00 && cp <= 0xD7A3) || (cp >= 0xF900 && cp <= 0xFAFF) ||
        (cp >= 0xFE30 && cp <= 0xFE4F) || (cp >= 0xFF00 && cp <= 0xFF60) ||
        (cp >= 0xFFE0 && cp <= 0xFFE6) || (cp >= 0x1F300 && cp <= 0x1FAFF) ||
        (cp >= 0x20000 && cp <= 0x3FFFD))
        return 2;
    return 1;
}

char *read_file(const char *path, size_t *len) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    StrBuf sb;
    sb_init(&sb);
    char buf[8192];
    size_t n;
    while ((n = fread(buf, 1, sizeof buf, f)) > 0) {
        sb_append(&sb, buf, n);
        if (sb.len > 16u * 1024 * 1024) {
            fclose(f);
            sb_free(&sb);
            errno = EFBIG;
            return NULL;
        }
    }
    if (ferror(f)) {
        int e = errno ? errno : EIO;
        fclose(f);
        sb_free(&sb);
        errno = e;
        return NULL;
    }
    fclose(f);
    if (!sb.data) sb_append(&sb, "", 0);
    *len = sb.len;
    return sb.data;
}

void format_double(double d, char *buf, size_t n) {
    if (isnan(d)) {
        snprintf(buf, n, "nan");
        return;
    }
    if (isinf(d)) {
        snprintf(buf, n, d < 0 ? "-inf" : "inf");
        return;
    }
    for (int prec = 15; prec <= 17; prec++) {
        snprintf(buf, n, "%.*g", prec, d);
        if (strtod(buf, NULL) == d) break;
    }
    if (!strpbrk(buf, ".eE")) {
        size_t l = strlen(buf);
        if (l + 3 <= n) memcpy(buf + l, ".0", 3);
    }
}

/* ---------- 诊断 ---------- */

void diag_init(DiagList *dl) {
    dl->items = NULL;
    dl->count = dl->cap = 0;
}

void diag_free(DiagList *dl) {
    for (int i = 0; i < dl->count; i++) free(dl->items[i].msg);
    free(dl->items);
    diag_init(dl);
}

void diag_add(DiagList *dl, MsgId id, int line, int col, int len, char *msg) {
    if (dl->count > MAX_DIAGS) {
        free(msg);
        return;
    }
    if (dl->count == MAX_DIAGS && id != E0116) {
        /* 达到上限：只追加一次"错误过多"提示 */
        free(msg);
        msg = trf(E0116);
        id = E0116;
    }
    if (dl->count == dl->cap) {
        dl->cap = dl->cap ? dl->cap * 2 : 8;
        dl->items = xrealloc(dl->items, sizeof(Diag) * (size_t)dl->cap);
    }
    Diag *d = &dl->items[dl->count++];
    d->id = id;
    d->line = line;
    d->col = col;
    d->len = len < 1 ? 1 : len;
    d->msg = msg;
}

/* 找到第 line 行（从 1 起）的起止位置 */
static bool find_line(const char *src, size_t n, int line, size_t *start, size_t *end) {
    size_t i = 0;
    int cur = 1;
    while (cur < line && i < n) {
        if (src[i] == '\n') cur++;
        i++;
    }
    if (cur != line) return false;
    size_t e = i;
    while (e < n && src[e] != '\n') e++;
    *start = i;
    *end = e;
    return true;
}

void diag_render(StrBuf *sb, const DiagList *dl, const char *file, const char *src, size_t srclen) {
    for (int i = 0; i < dl->count; i++) {
        const Diag *d = &dl->items[i];
        sb_printf(sb, "%s[%s]: %s\n", tr(LBL_ERROR), msg_key(d->id), d->msg);
        sb_printf(sb, "  --> %s:%d:%d\n", file, d->line, d->col);
        size_t ls, le;
        if (src && find_line(src, srclen, d->line, &ls, &le)) {
            /* 过长的行只显示前 200 字节，避免刷屏 */
            size_t shown = le - ls;
            bool cut = false;
            if (shown > 200) {
                shown = 200;
                while (shown > 0 && ((unsigned char)src[ls + shown] & 0xC0) == 0x80) shown--;
                cut = true;
            }
            sb_printf(sb, "%5d | ", d->line);
            for (size_t k = 0; k < shown; k++) {
                char c = src[ls + k];
                sb_putc(sb, (c == '\t' || (unsigned char)c < 0x20) ? ' ' : c);
            }
            if (cut) sb_puts(sb, "…");
            sb_puts(sb, "\n      | ");
            /* 按显示宽度对齐插入符 */
            int col = 1;
            size_t k = 0;
            bool caret_ok = true;
            while (col < d->col) {
                if (k >= shown) {
                    caret_ok = (ls + k >= le) && !cut;
                    break;
                }
                uint32_t cp = ' ';
                int w = utf8_decode((const unsigned char *)src + ls + k, shown - k, &cp);
                if (w == 0) w = 1;
                int cw = cp_width(cp);
                for (int j = 0; j < cw; j++) sb_putc(sb, ' ');
                k += (size_t)w;
                col++;
            }
            if (caret_ok) {
                int carets = d->len > 60 ? 60 : d->len;
                for (int j = 0; j < carets; j++) sb_putc(sb, '^');
            }
            sb_putc(sb, '\n');
        }
    }
}

void diag_print(FILE *out, const DiagList *dl, const char *file, const char *src, size_t srclen) {
    StrBuf sb;
    sb_init(&sb);
    diag_render(&sb, dl, file, src, srclen);
    if (sb.len) fwrite(sb.data, 1, sb.len, out);
    sb_free(&sb);
}

void diag_json(StrBuf *sb, const DiagList *dl) {
    sb_putc(sb, '[');
    for (int i = 0; i < dl->count; i++) {
        const Diag *d = &dl->items[i];
        if (i) sb_putc(sb, ',');
        sb_printf(sb, "{\"code\":\"%s\",\"severity\":\"error\",\"line\":%d,\"column\":%d,\"length\":%d,\"message\":",
                  msg_key(d->id), d->line, d->col, d->len);
        sb_json_str(sb, d->msg, strlen(d->msg));
        sb_putc(sb, '}');
    }
    sb_putc(sb, ']');
}
