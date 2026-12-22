/* 源码格式化器：基于 AST 重新排版，保留注释与（最多一行的）空行，输出是幂等的。
 * 字面量按源码原样拷贝；列表 / map / 调用参数在一行放不下或内部有注释时逐项换行。 */
#include "front.h"

#define FMT_WIDTH 100
#define FMT_INDENT 4

typedef struct {
    StrBuf out;
    const char *src;
    size_t len;
    Comment *comments;
    int ncomments;
    int next; /* 下一个尚未输出的注释 */
    int *line_starts;
    int nlines;
    int indent;
} F;

static void fexpr(F *f, Node *n);
static void fblock(F *f, Node *n);
static void fpattern(F *f, Node *n);
static void fstmt(F *f, Node *n);

static int line_of(F *f, int pos) {
    int lo = 0, hi = f->nlines - 1, best = 0;
    while (lo <= hi) {
        int mid = (lo + hi) / 2;
        if (f->line_starts[mid] <= pos) {
            best = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return best + 1;
}

static void put(F *f, const char *s) { sb_puts(&f->out, s); }

static void put_raw(F *f, int pos, int end) {
    if (pos < 0) pos = 0;
    if (end > (int)f->len) end = (int)f->len;
    if (end > pos) sb_append(&f->out, f->src + pos, (size_t)(end - pos));
}

static void put_indent(F *f) {
    for (int i = 0; i < f->indent * FMT_INDENT; i++) sb_putc(&f->out, ' ');
}

static void newline(F *f) {
    /* 去掉行尾空白 */
    while (f->out.len > 0 && (f->out.data[f->out.len - 1] == ' ' || f->out.data[f->out.len - 1] == '\t')) f->out.len--;
    sb_putc(&f->out, '\n');
}

/* 当前输出行已有的字节数 */
static int column(F *f) {
    int n = 0;
    for (size_t i = f->out.len; i > 0 && f->out.data[i - 1] != '\n'; i--) n++;
    return n;
}

static void put_comment(F *f, Comment *c) {
    int end = c->end;
    /* 行注释去掉行尾空白 */
    while (end > c->pos && (f->src[end - 1] == ' ' || f->src[end - 1] == '\t' || f->src[end - 1] == '\r')) end--;
    put_raw(f, c->pos, end);
}

/* ---------- 语句 / 条目列表 ---------- */

typedef void (*ItemFn)(F *f, Node *n);

/* 输出 pos 之前所有还没输出的注释，每条独占一行。last_line 用来决定是否保留空行 */
static void flush_comments(F *f, int pos, int *last_line) {
    while (f->next < f->ncomments && f->comments[f->next].pos < pos) {
        Comment *c = &f->comments[f->next++];
        if (*last_line > 0 && c->line - *last_line > 1) newline(f);
        put_indent(f);
        put_comment(f, c);
        newline(f);
        int end_line = line_of(f, c->end > c->pos ? c->end - 1 : c->pos);
        if (end_line > *last_line) *last_line = end_line;
    }
}

/* 条目输出完之后：把条目内部遗留的注释和同一行的行尾注释接在后面 */
static void trailing_comments(F *f, Node *item, int *last_line) {
    int end_line = line_of(f, item->end > item->pos ? item->end - 1 : item->pos);
    bool first = true;
    while (f->next < f->ncomments) {
        Comment *c = &f->comments[f->next];
        bool inner = c->pos < item->end;
        bool same_line = c->pos >= item->end && c->line == end_line;
        if (same_line) {
            /* 条目和注释之间还有别的代码（比如外层的 }）时，这条注释不属于本条目 */
            for (int k = item->end; k < c->pos; k++) {
                char ch = f->src[k];
                if (ch != ' ' && ch != '\t' && ch != ';' && ch != ',' && ch != '\r') {
                    same_line = false;
                    break;
                }
            }
        }
        if (!inner && !same_line) break;
        f->next++;
        if (first) {
            put(f, "  ");
            put_comment(f, c);
            first = false;
        } else {
            newline(f);
            put_indent(f);
            put_comment(f, c);
        }
        int cl = line_of(f, c->end > c->pos ? c->end - 1 : c->pos);
        if (cl > end_line) end_line = cl;
    }
    if (end_line > *last_line) *last_line = end_line;
}

static void fitems(F *f, Node **list, int n, int end_pos, ItemFn fn) {
    int last_line = 0;
    for (int i = 0; i < n; i++) {
        Node *item = list[i];
        if (!item) continue;
        flush_comments(f, item->pos, &last_line);
        if (last_line > 0 && item->line - last_line > 1) newline(f);
        put_indent(f);
        fn(f, item);
        trailing_comments(f, item, &last_line);
        newline(f);
    }
    flush_comments(f, end_pos, &last_line);
}

/* ---------- 逐项换行的序列（列表、map、参数） ---------- */

/* 序列内部、且不在任何元素内部的位置上是否有注释 */
static bool gap_comment(F *f, Node *n, Node **items, int count) {
    for (int i = f->next; i < f->ncomments; i++) {
        Comment *c = &f->comments[i];
        if (c->pos >= n->end) break;
        if (c->pos < n->pos) continue;
        bool inside = false;
        for (int k = 0; k < count; k++) {
            if (items[k] && c->pos >= items[k]->pos && c->pos < items[k]->end) {
                inside = true;
                break;
            }
        }
        if (!inside) return true;
    }
    return false;
}

/* 输出 open item, item close。先尝试单行；首行超宽或元素之间有注释时逐项换行 */
static void fsequence(F *f, Node *n, Node **items, int count, const char *open, const char *close, ItemFn fn) {
    if (count == 0) {
        bool has_c = gap_comment(f, n, items, 0);
        put(f, open);
        if (has_c) {
            newline(f);
            f->indent++;
            int ll = 0;
            flush_comments(f, n->end, &ll);
            f->indent--;
            put_indent(f);
        }
        put(f, close);
        return;
    }
    bool broken = gap_comment(f, n, items, count);
    if (!broken) {
        /* 试排：只看第一行的宽度 */
        size_t mark = f->out.len;
        int saved_next = f->next;
        int col = column(f);
        put(f, open);
        for (int i = 0; i < count; i++) {
            if (i) put(f, ", ");
            fn(f, items[i]);
        }
        put(f, close);
        int first_line = 0;
        for (size_t i = mark; i < f->out.len && f->out.data[i] != '\n'; i++) first_line++;
        if (col + first_line <= FMT_WIDTH) return;
        f->out.len = mark;
        f->out.data[mark] = '\0';
        f->next = saved_next;
        broken = true;
    }
    put(f, open);
    newline(f);
    f->indent++;
    int last_line = 0;
    for (int i = 0; i < count; i++) {
        flush_comments(f, items[i]->pos, &last_line);
        put_indent(f);
        fn(f, items[i]);
        put(f, ",");
        newline(f);
        last_line = 0;
    }
    flush_comments(f, n->end, &last_line);
    f->indent--;
    put_indent(f);
    put(f, close);
}

/* ---------- 表达式 ---------- */

static const char *op_text(int op) { return token_name((TokType)op); }

static void fpair(F *f, Node *n) {
    Node *k = n->a;
    if (k->kind == N_STRING) put_raw(f, k->pos, k->end);
    else fexpr(f, k);
    put(f, ": ");
    fexpr(f, n->b);
}

static void fparam(F *f, Node *p) {
    if (p->flag) put(f, "...");
    put(f, p->str);
    if (p->a) {
        put(f, " = ");
        fexpr(f, p->a);
    }
}

static void ffn_tail(F *f, Node *n) {
    put(f, "(");
    for (int i = 0; i < n->n; i++) {
        if (i) put(f, ", ");
        fparam(f, n->list[i]);
    }
    put(f, ")");
    if (n->flag) {
        put(f, " => ");
        if (n->a) fexpr(f, n->a);
    } else {
        put(f, " ");
        if (n->a) fblock(f, n->a);
        else put(f, "{}");
    }
}

static void fif(F *f, Node *n) {
    put(f, "if ");
    fexpr(f, n->a);
    put(f, " ");
    if (n->b) fblock(f, n->b);
    if (n->c) {
        put(f, " else ");
        if (n->c->kind == N_IF) fif(f, n->c);
        else fblock(f, n->c);
    }
}

static void farm(F *f, Node *arm) {
    if (arm->a) fpattern(f, arm->a);
    if (arm->b) {
        put(f, " if ");
        fexpr(f, arm->b);
    }
    put(f, " => ");
    if (!arm->c) return;
    if (arm->c->kind == N_BLOCK && arm->c->flag == 1 && arm->c->n == 1) fstmt(f, arm->c->list[0]);
    else if (arm->c->kind == N_BLOCK) fblock(f, arm->c);
    else fexpr(f, arm->c);
}

static void fexpr(F *f, Node *n) {
    if (!n) return;
    switch (n->kind) {
    case N_NIL:
        put(f, "nil");
        break;
    case N_BOOL:
        put(f, n->v.i ? "true" : "false");
        break;
    case N_INT:
    case N_FLOAT:
    case N_STRING:
    case N_INTERP:
        put_raw(f, n->pos, n->end);
        break;
    case N_IDENT:
        put(f, n->str);
        break;
    case N_THIS:
        put(f, "this");
        break;
    case N_SUPER:
        put(f, "super.");
        put(f, n->str);
        break;
    case N_PAREN:
        put(f, n->flag ? "[" : "(");
        fexpr(f, n->a);
        put(f, n->flag ? "]" : ")");
        break;
    case N_LIST:
        fsequence(f, n, n->list, n->n, "[", "]", fexpr);
        break;
    case N_MAP:
        fsequence(f, n, n->list, n->n, "{", "}", fpair);
        break;
    case N_PAIR:
        fpair(f, n);
        break;
    case N_SPREAD:
        put(f, "...");
        fexpr(f, n->a);
        break;
    case N_UNARY:
        put(f, op_text(n->op));
        fexpr(f, n->a);
        break;
    case N_BINARY:
    case N_LOGICAL:
        fexpr(f, n->a);
        put(f, " ");
        put(f, op_text(n->op));
        put(f, " ");
        fexpr(f, n->b);
        break;
    case N_RANGE:
        fexpr(f, n->a);
        put(f, n->flag ? "..=" : "..");
        fexpr(f, n->b);
        break;
    case N_CALL:
        fexpr(f, n->a);
        {
            /* 参数序列的"范围"从被调用者之后开始，避免把被调用者里的注释算作间隙注释 */
            Node span = *n;
            span.pos = n->a ? n->a->end : n->pos;
            fsequence(f, &span, n->list, n->n, "(", ")", fexpr);
        }
        break;
    case N_INDEX:
        fexpr(f, n->a);
        put(f, "[");
        fexpr(f, n->b);
        put(f, "]");
        break;
    case N_MEMBER:
        fexpr(f, n->a);
        put(f, ".");
        put(f, n->str);
        break;
    case N_FN:
        put(f, "fn");
        ffn_tail(f, n);
        break;
    case N_IF:
        fif(f, n);
        break;
    case N_MATCH: {
        put(f, "match ");
        fexpr(f, n->a);
        put(f, " {");
        if (n->n == 0 && !gap_comment(f, n, NULL, 0)) {
            put(f, "}");
            break;
        }
        newline(f);
        f->indent++;
        fitems(f, n->list, n->n, n->end, farm);
        f->indent--;
        put_indent(f);
        put(f, "}");
        break;
    }
    case N_BLOCK:
        fblock(f, n);
        break;
    case N_YIELD:
        put(f, "yield");
        if (n->a) {
            put(f, " ");
            fexpr(f, n->a);
        }
        break;
    default:
        break;
    }
}

static void fpat_pair(F *f, Node *pair) {
    Node *k = pair->a;
    put_raw(f, k->pos, k->end);
    if (!pair->flag) {
        put(f, ": ");
        fpattern(f, pair->b);
    }
}

static void fpattern(F *f, Node *n) {
    if (!n) return;
    switch (n->kind) {
    case N_PAT_WILD:
        put(f, "_");
        break;
    case N_PAT_BIND:
        put(f, n->str);
        break;
    case N_PAT_LIT:
        fexpr(f, n->a);
        break;
    case N_PAT_ALT:
        for (int i = 0; i < n->n; i++) {
            if (i) put(f, " | ");
            fpattern(f, n->list[i]);
        }
        break;
    case N_PAT_LIST:
        put(f, "[");
        for (int i = 0; i < n->n; i++) {
            if (i) put(f, ", ");
            fpattern(f, n->list[i]);
        }
        put(f, "]");
        break;
    case N_PAT_REST:
        put(f, "...");
        if (n->str) put(f, n->str);
        break;
    case N_PAT_MAP:
        put(f, "{");
        for (int i = 0; i < n->n; i++) {
            if (i) put(f, ", ");
            fpat_pair(f, n->list[i]);
        }
        put(f, "}");
        break;
    default:
        break;
    }
}

/* ---------- 语句 ---------- */

static void fmethod(F *f, Node *m) {
    put(f, m->str ? m->str : "");
    ffn_tail(f, m);
}

static void fstmt(F *f, Node *n) {
    switch (n->kind) {
    case N_LET:
        put(f, n->flag ? "const " : "let ");
        put(f, n->str ? n->str : "");
        if (n->a) {
            put(f, " = ");
            fexpr(f, n->a);
        }
        break;
    case N_ASSIGN:
        fexpr(f, n->a);
        put(f, " ");
        put(f, op_text(n->op));
        put(f, " ");
        fexpr(f, n->b);
        break;
    case N_EXPR_STMT:
        fexpr(f, n->a);
        break;
    case N_WHILE:
        put(f, "while ");
        fexpr(f, n->a);
        put(f, " ");
        fblock(f, n->b);
        break;
    case N_FOR:
        put(f, "for ");
        for (int i = 0; i < n->n; i++) {
            if (i) put(f, ", ");
            put(f, n->list[i]->str);
        }
        put(f, " in ");
        fexpr(f, n->a);
        put(f, " ");
        fblock(f, n->b);
        break;
    case N_BREAK:
        put(f, "break");
        break;
    case N_CONTINUE:
        put(f, "continue");
        break;
    case N_RETURN:
        put(f, "return");
        if (n->a) {
            put(f, " ");
            fexpr(f, n->a);
        }
        break;
    case N_THROW:
        put(f, "throw ");
        fexpr(f, n->a);
        break;
    case N_TRY:
        put(f, "try ");
        fblock(f, n->a);
        if (n->b) {
            put(f, " catch ");
            if (n->str) {
                put(f, n->str);
                put(f, " ");
            }
            fblock(f, n->b);
        }
        if (n->c) {
            put(f, " finally ");
            fblock(f, n->c);
        }
        break;
    case N_FN_DECL:
        put(f, "fn ");
        put(f, n->str);
        ffn_tail(f, n->a);
        break;
    case N_CLASS:
        put(f, "class ");
        put(f, n->str ? n->str : "");
        if (n->a) {
            put(f, " < ");
            put(f, n->a->str);
        }
        put(f, " {");
        if (n->n == 0 && !gap_comment(f, n, NULL, 0)) {
            put(f, "}");
            break;
        }
        newline(f);
        f->indent++;
        fitems(f, n->list, n->n, n->end, fmethod);
        f->indent--;
        put_indent(f);
        put(f, "}");
        break;
    case N_IMPORT:
        put(f, "import ");
        if (n->a) put_raw(f, n->a->pos, n->a->end);
        if (n->str) {
            put(f, " as ");
            put(f, n->str);
        }
        break;
    default:
        fexpr(f, n);
        break;
    }
}

static void fblock(F *f, Node *n) {
    if (!n) {
        put(f, "{}");
        return;
    }
    if (n->kind != N_BLOCK) {
        fexpr(f, n);
        return;
    }
    if (n->n == 0 && !gap_comment(f, n, NULL, 0)) {
        put(f, "{}");
        return;
    }
    put(f, "{");
    newline(f);
    f->indent++;
    fitems(f, n->list, n->n, n->end, fstmt);
    f->indent--;
    put_indent(f);
    put(f, "}");
}

static bool parses_cleanly(const char *src, size_t len) {
    DiagList d;
    diag_init(&d);
    Arena arena = {0};
    Parser p;
    parse_program(&p, src, len, &arena, &d, false);
    parser_free(&p);
    arena_free(&arena);
    bool ok = d.count == 0;
    diag_free(&d);
    return ok;
}

/* 供模糊测试观察：上一次格式化是否触发了"输出无法重新解析"的保底回退 */
bool lumen_format_fell_back;

char *lumen_format(const char *src, size_t len, DiagList *diags) {
    Arena arena = {0};
    Parser parser;
    Node *root = parse_program(&parser, src, len, &arena, diags, true);
    lumen_format_fell_back = false;
    if (diags->count > 0) {
        parser_free(&parser);
        arena_free(&arena);
        return NULL;
    }
    F f;
    memset(&f, 0, sizeof f);
    sb_init(&f.out);
    f.src = src;
    f.len = len;
    f.comments = parser.lex.comments;
    f.ncomments = parser.lex.ncomments;
    /* 行首偏移表 */
    int cap = 64;
    f.line_starts = xmalloc(sizeof(int) * (size_t)cap);
    f.line_starts[f.nlines++] = 0;
    for (size_t i = 0; i < len; i++) {
        if (src[i] == '\n') {
            if (f.nlines == cap) {
                cap *= 2;
                f.line_starts = xrealloc(f.line_starts, sizeof(int) * (size_t)cap);
            }
            f.line_starts[f.nlines++] = (int)i + 1;
        }
    }
    /* shebang 行原样保留 */
    size_t start = 0;
    if (len >= 3 && (unsigned char)src[0] == 0xEF && (unsigned char)src[1] == 0xBB && (unsigned char)src[2] == 0xBF) start = 3;
    if (start + 1 < len && src[start] == '#' && src[start + 1] == '!') {
        size_t e = start;
        while (e < len && src[e] != '\n') e++;
        size_t t = e;
        while (t > start && (src[t - 1] == '\r' || src[t - 1] == ' ' || src[t - 1] == '\t')) t--;
        sb_append(&f.out, src + start, t - start);
        sb_putc(&f.out, '\n');
    }
    fitems(&f, root->list, root->n, (int)len + 1, fstmt);
    if (!f.out.data) sb_append(&f.out, "", 0);
    free(f.line_starts);
    parser_free(&parser);
    arena_free(&arena);
    /* 保底：格式化结果必须仍能通过解析，否则原样返回，绝不破坏用户的代码 */
    if (!parses_cleanly(f.out.data, f.out.len)) {
        lumen_format_fell_back = true;
        if (getenv("LUMEN_FMT_DEBUG")) fprintf(stderr, "--- unparsable formatter output ---\n%s\n---\n", f.out.data);
        sb_free(&f.out);
        char *copy = xmalloc(len + 1);
        memcpy(copy, src, len);
        copy[len] = '\0';
        return copy;
    }
    return f.out.data;
}
