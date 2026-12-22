/* 递归下降 + 优先级爬升解析器，带错误恢复（一次报告多个错误） */
#include <errno.h>

#include "front.h"

/* ---------- 内存池 ---------- */

struct ArenaBlock {
    ArenaBlock *next;
    char data[];
};

void *arena_alloc(Arena *a, size_t n) {
    n = (n + 15) & ~(size_t)15;
    if (!a->head || a->used + n > a->cap) {
        size_t cap = n > 65536 ? n : 65536;
        ArenaBlock *b = xmalloc(sizeof(ArenaBlock) + cap);
        b->next = a->head;
        a->head = b;
        a->used = 0;
        a->cap = cap;
    }
    void *p = a->head->data + a->used;
    a->used += n;
    memset(p, 0, n);
    return p;
}

void arena_free(Arena *a) {
    ArenaBlock *b = a->head;
    while (b) {
        ArenaBlock *next = b->next;
        free(b);
        b = next;
    }
    a->head = NULL;
    a->used = a->cap = 0;
}

/* ---------- 基础设施 ---------- */

typedef Parser P;

static Node *expression(P *p);
static Node *statement(P *p);
static Node *block(P *p);
static Node *pattern(P *p);
static Node *fn_literal(P *p, Token start, const char *name, int name_len, bool is_method);

static void advance(P *p) {
    p->prev2 = p->prev;
    p->prev = p->cur;
    for (;;) {
        p->cur = lexer_next(&p->lex);
        if (p->cur.type != T_ERROR) break;
        p->panic = true; /* 词法错误已报告，抑制随后的连锁错误 */
    }
}

static void error_at(P *p, Token t, MsgId id, char *msg) {
    if (p->panic) {
        free(msg);
        return;
    }
    p->panic = true;
    if (t.type == T_EOF) p->incomplete = true;
    diag_add(p->diags, id, t.line, t.col, t.type == T_EOF || t.type == T_NEWLINE ? 1 : utf8_count(t.start, (size_t)t.len), msg);
}

/* 词法单元的显示文本（用于错误消息） */
/* 语义性的错误：报告但不进入恐慌模式（后面的代码照常解析） */
static void error_soft(P *p, Token t, MsgId id, char *msg) {
    if (p->panic) {
        free(msg);
        return;
    }
    diag_add(p->diags, id, t.line, t.col, t.type == T_EOF || t.type == T_NEWLINE || t.type == T_ERROR ? 1 : utf8_count(t.start, (size_t)t.len), msg);
}

static const char *tok_text(P *p, Token t) {
    static char buf[64];
    (void)p;
    if (t.type == T_EOF) return tr(LBL_EOF);
    if (t.type == T_NEWLINE) return tr(LBL_NEWLINE);
    if (t.type == T_IDENT || t.type == T_INT || t.type == T_FLOAT) {
        int n = t.len > 40 ? 40 : t.len;
        while (n > 0 && n < t.len && ((unsigned char)t.start[n] & 0xC0) == 0x80) n--;
        snprintf(buf, sizeof buf, "'%.*s'", n, t.start);
        return buf;
    }
    if (t.type == T_STRING || t.type == T_INTERP || t.type == T_RAWSTRING) return tr(LBL_STRING);
    snprintf(buf, sizeof buf, "'%s'", token_name(t.type));
    return buf;
}

static void error_expected(P *p, const char *what) {
    char *found = xstrdup(tok_text(p, p->cur));
    error_at(p, p->cur, E0108, trf(E0108, what, found));
    free(found);
}

static bool check(P *p, TokType t) { return p->cur.type == t; }

static bool match(P *p, TokType t) {
    if (p->cur.type != t) return false;
    advance(p);
    return true;
}

static bool expect(P *p, TokType t) {
    if (p->cur.type == t) {
        advance(p);
        return true;
    }
    char q[32];
    snprintf(q, sizeof q, "'%s'", token_name(t));
    error_expected(p, t == T_IDENT ? tr(LBL_IDENT) : q);
    return false;
}

static void skip_nl(P *p) {
    while (p->cur.type == T_NEWLINE || p->cur.type == T_SEMI) advance(p);
}

static void skip_newlines_only(P *p) {
    while (p->cur.type == T_NEWLINE) advance(p);
}

static Node *new_node(P *p, NodeKind kind, Token t) {
    Node *n = arena_alloc(p->arena, sizeof(Node));
    n->kind = (uint8_t)kind;
    n->line = t.line;
    n->col = t.col;
    n->pos = t.pos;
    n->end = t.end;
    n->depth = 1;
    return n;
}

static Node *node_from(P *p, NodeKind kind, Node *first) {
    Node *n = arena_alloc(p->arena, sizeof(Node));
    n->kind = (uint8_t)kind;
    n->line = first->line;
    n->col = first->col;
    n->pos = first->pos;
    n->end = first->end;
    n->depth = 1;
    return n;
}

/* 完成节点：记录结束位置并计算子树高度，超限时报错 */
static Node *finish(P *p, Node *n) {
    n->end = p->prev.end;
    int d = 0;
    if (n->a && n->a->depth > d) d = n->a->depth;
    if (n->b && n->b->depth > d) d = n->b->depth;
    if (n->c && n->c->depth > d) d = n->c->depth;
    for (int i = 0; i < n->n; i++)
        if (n->list[i] && n->list[i]->depth > d) d = n->list[i]->depth;
    if (d + 1 > MAX_AST_DEPTH) {
        Token t = p->prev;
        t.line = n->line;
        t.col = n->col;
        t.type = T_ERROR;
        t.len = 1;
        error_at(p, t, E0117, trf(E0117));
        /* 截断：把超限子树替换为 nil，保证后续阶段的递归深度有界 */
        n->kind = N_NIL;
        n->a = n->b = n->c = NULL;
        n->n = 0;
        n->depth = 1;
        return n;
    }
    n->depth = (uint16_t)(d + 1);
    return n;
}

typedef struct {
    Node **items;
    int n, cap;
} NodeVec;

static void vec_push(NodeVec *v, Node *n) {
    if (v->n == v->cap) {
        v->cap = v->cap ? v->cap * 2 : 8;
        v->items = xrealloc(v->items, sizeof(Node *) * (size_t)v->cap);
    }
    v->items[v->n++] = n;
}

static void vec_finish(P *p, NodeVec *v, Node *owner) {
    if (v->n) {
        owner->list = arena_alloc(p->arena, sizeof(Node *) * (size_t)v->n);
        memcpy(owner->list, v->items, sizeof(Node *) * (size_t)v->n);
    }
    owner->n = v->n;
    free(v->items);
    v->items = NULL;
    v->n = v->cap = 0;
}

static bool enter(P *p) {
    if (++p->depth > MAX_NEST_DEPTH) {
        error_at(p, p->cur, E0110, trf(E0110));
        return false;
    }
    return true;
}

static void leave(P *p) { p->depth--; }

static const char *arena_str(P *p, const char *s, int len) {
    char *d = arena_alloc(p->arena, (size_t)len + 1);
    memcpy(d, s, (size_t)len);
    d[len] = '\0';
    return d;
}

/* ---------- 表达式 ---------- */

static Node *string_node(P *p, Token t) {
    Node *n = new_node(p, N_STRING, t);
    if (t.type == T_RAWSTRING) {
        n->str = arena_str(p, t.start, t.len);
        n->len = t.len;
        return n;
    }
    StrBuf sb;
    sb_init(&sb);
    if (!lex_unescape(t.start, t.len, &sb)) {
        bool was = p->panic;
        p->panic = false;
        error_at(p, t, E0104, trf(E0104));
        p->panic = was;
    }
    n->str = arena_str(p, sb.data ? sb.data : "", (int)sb.len);
    n->len = (int)sb.len;
    sb_free(&sb);
    return n;
}

static Node *int_node(P *p, Token t) {
    Node *n = new_node(p, N_INT, t);
    char buf[80];
    int k = 0;
    for (int i = 0; i < t.len && k < 70; i++)
        if (t.start[i] != '_') buf[k++] = t.start[i];
    buf[k] = '\0';
    bool over = k >= 70;
    int base = 10;
    const char *digits = buf;
    if (k > 2 && buf[0] == '0' && (buf[1] | 0x20) == 'x') base = 16, digits += 2;
    else if (k > 2 && buf[0] == '0' && (buf[1] | 0x20) == 'b') base = 2, digits += 2;
    else if (k > 2 && buf[0] == '0' && (buf[1] | 0x20) == 'o') base = 8, digits += 2;
    errno = 0;
    unsigned long long v = strtoull(digits, NULL, base);
    if (errno == ERANGE) over = true;
    if (!over && v == (unsigned long long)INT64_MAX + 1 && base == 10 && p->prev2.type == T_MINUS &&
        p->prev2.end == t.pos && p->prev.pos == t.pos) {
        /* 仅当紧跟在负号之后时合法（即 INT64_MIN） */
        n->flag = 1;
        n->v.i = INT64_MIN;
    } else if (over || v > (unsigned long long)INT64_MAX) {
        error_soft(p, t, E0105, trf(E0105));
        n->v.i = 0;
    } else {
        n->v.i = (int64_t)v;
    }
    return n;
}

static Node *float_node(P *p, Token t) {
    Node *n = new_node(p, N_FLOAT, t);
    char *buf = xmalloc((size_t)t.len + 1);
    int k = 0;
    for (int i = 0; i < t.len; i++)
        if (t.start[i] != '_') buf[k++] = t.start[i];
    buf[k] = '\0';
    n->v.f = strtod(buf, NULL);
    free(buf);
    return n;
}

static Node *interp(P *p) {
    Node *n = new_node(p, N_INTERP, p->cur);
    NodeVec v = {0};
    for (;;) {
        Token t = p->cur;
        advance(p);
        Node *s = string_node(p, t);
        if (s->len > 0) vec_push(&v, s);
        if (t.type == T_STRING) break;
        Node *e = expression(p);
        vec_push(&v, e);
        if (p->cur.type != T_INTERP && p->cur.type != T_STRING) {
            error_expected(p, "'}'");
            break;
        }
    }
    vec_finish(p, &v, n);
    return finish(p, n);
}

static Node *list_literal(P *p) {
    Node *n = new_node(p, N_LIST, p->cur);
    advance(p);
    NodeVec v = {0};
    while (!check(p, T_RBRACKET) && !check(p, T_EOF)) {
        if (check(p, T_ELLIPSIS)) {
            Node *s = new_node(p, N_SPREAD, p->cur);
            advance(p);
            s->a = expression(p);
            vec_push(&v, finish(p, s));
        } else {
            vec_push(&v, expression(p));
        }
        if (!match(p, T_COMMA)) break;
    }
    vec_finish(p, &v, n);
    expect(p, T_RBRACKET);
    return finish(p, n);
}

static Node *map_literal(P *p) {
    Node *n = new_node(p, N_MAP, p->cur);
    advance(p);
    NodeVec v = {0};
    skip_newlines_only(p);
    while (!check(p, T_RBRACE) && !check(p, T_EOF)) {
        Node *pair = new_node(p, N_PAIR, p->cur);
        if (check(p, T_IDENT)) {
            /* 裸标识符键：{name: 1} 等价于 {"name": 1} */
            Node *k = new_node(p, N_STRING, p->cur);
            k->str = arena_str(p, p->cur.start, p->cur.len);
            k->len = p->cur.len;
            k->flag = 1;
            advance(p);
            pair->a = k;
        } else if (check(p, T_LBRACKET)) {
            /* 计算键：{[expr]: v} */
            advance(p);
            Node *k = new_node(p, N_PAREN, p->prev);
            k->a = expression(p);
            k->flag = 1;
            expect(p, T_RBRACKET);
            pair->a = finish(p, k);
        } else if (check(p, T_STRING) || check(p, T_RAWSTRING)) {
            Token t = p->cur;
            advance(p);
            pair->a = string_node(p, t);
        } else if (check(p, T_INT)) {
            Token t = p->cur;
            advance(p);
            pair->a = int_node(p, t);
        } else if (check(p, T_FLOAT)) {
            Token t = p->cur;
            advance(p);
            pair->a = float_node(p, t);
        } else if (check(p, T_TRUE) || check(p, T_FALSE)) {
            Node *k = new_node(p, N_BOOL, p->cur);
            k->v.i = check(p, T_TRUE);
            advance(p);
            pair->a = k;
        } else if (check(p, T_NIL)) {
            pair->a = new_node(p, N_NIL, p->cur);
            advance(p);
        } else {
            error_expected(p, tr(LBL_MAP_KEY));
            break;
        }
        if (!expect(p, T_COLON)) break;
        pair->b = expression(p);
        vec_push(&v, finish(p, pair));
        skip_newlines_only(p);
        if (!match(p, T_COMMA)) break;
        skip_newlines_only(p);
    }
    vec_finish(p, &v, n);
    skip_newlines_only(p);
    expect(p, T_RBRACE);
    return finish(p, n);
}

static Node *if_expr(P *p) {
    Node *n = new_node(p, N_IF, p->cur);
    if (!enter(p)) {
        advance(p);
        leave(p);
        return n;
    }
    advance(p);
    n->a = expression(p);
    n->b = block(p);
    if (match(p, T_ELSE)) {
        if (check(p, T_IF)) n->c = if_expr(p);
        else n->c = block(p);
    }
    leave(p);
    return finish(p, n);
}

static Node *match_expr(P *p) {
    Node *n = new_node(p, N_MATCH, p->cur);
    advance(p);
    n->a = expression(p);
    NodeVec v = {0};
    if (expect(p, T_LBRACE)) {
        skip_nl(p);
        while (!check(p, T_RBRACE) && !check(p, T_EOF)) {
            int before = p->cur.pos;
            Node *arm = new_node(p, N_ARM, p->cur);
            arm->a = pattern(p);
            if (match(p, T_IF)) arm->b = expression(p);
            bool stmt_arm = false;
            if (expect(p, T_ARROW)) {
                if (check(p, T_LBRACE)) {
                    arm->c = block(p);
                } else if (check(p, T_BREAK) || check(p, T_CONTINUE) || check(p, T_RETURN) || check(p, T_THROW)) {
                    /* 分支体是单条跳转语句：包成一个（flag=1 的）单语句块 */
                    Node *blk = new_node(p, N_BLOCK, p->cur);
                    blk->flag = 1;
                    NodeVec bv = {0};
                    Node *st = statement(p);
                    if (st) vec_push(&bv, st);
                    vec_finish(p, &bv, blk);
                    if (st) blk->end = st->end;
                    int d = st ? st->depth : 0;
                    blk->depth = (uint16_t)(d + 1);
                    arm->c = blk;
                    stmt_arm = true;
                } else {
                    arm->c = expression(p);
                }
            }
            {
                int keep_end = stmt_arm && arm->c ? arm->c->end : -1;
                finish(p, arm);
                if (keep_end >= 0) arm->end = keep_end;
                vec_push(&v, arm);
            }
            if (p->panic) {
                /* 恢复到下一个分支 */
                int depth = 0;
                while (!check(p, T_EOF)) {
                    if (depth == 0 && (check(p, T_NEWLINE) || check(p, T_COMMA) || check(p, T_RBRACE))) break;
                    if (check(p, T_LBRACE)) depth++;
                    if (check(p, T_RBRACE)) depth--;
                    advance(p);
                }
                p->panic = false;
            }
            if (!stmt_arm && !match(p, T_COMMA) && !check(p, T_NEWLINE) && !check(p, T_SEMI) && !check(p, T_RBRACE)) {
                error_expected(p, tr(LBL_NEWLINE));
            }
            skip_nl(p);
            if (p->cur.pos == before && !check(p, T_EOF)) advance(p);
        }
        expect(p, T_RBRACE);
    }
    vec_finish(p, &v, n);
    return finish(p, n);
}

/* 能否作为表达式的开头 */
static bool starts_expr(TokType t) {
    switch (t) {
    case T_IDENT: case T_INT: case T_FLOAT: case T_STRING: case T_INTERP: case T_RAWSTRING:
    case T_LPAREN: case T_LBRACKET: case T_LBRACE: case T_MINUS: case T_BANG: case T_TILDE:
    case T_FN: case T_IF: case T_MATCH: case T_THIS: case T_SUPER: case T_TRUE: case T_FALSE:
    case T_NIL: case T_YIELD:
        return true;
    default:
        return false;
    }
}

static Node *primary(P *p) {
    Token t = p->cur;
    switch (t.type) {
    case T_INT:
        advance(p);
        return int_node(p, t);
    case T_FLOAT:
        advance(p);
        return float_node(p, t);
    case T_STRING:
    case T_RAWSTRING:
        advance(p);
        return string_node(p, t);
    case T_INTERP:
        return interp(p);
    case T_TRUE:
    case T_FALSE: {
        advance(p);
        Node *n = new_node(p, N_BOOL, t);
        n->v.i = t.type == T_TRUE;
        return n;
    }
    case T_NIL:
        advance(p);
        return new_node(p, N_NIL, t);
    case T_IDENT: {
        advance(p);
        Node *n = new_node(p, N_IDENT, t);
        n->str = arena_str(p, t.start, t.len);
        n->len = t.len;
        return n;
    }
    case T_THIS:
        advance(p);
        return new_node(p, N_THIS, t);
    case T_SUPER: {
        advance(p);
        Node *n = new_node(p, N_SUPER, t);
        expect(p, T_DOT);
        if (check(p, T_IDENT)) {
            n->str = arena_str(p, p->cur.start, p->cur.len);
            n->len = p->cur.len;
            advance(p);
        } else {
            error_expected(p, tr(LBL_IDENT));
            n->str = "";
        }
        return finish(p, n);
    }
    case T_LPAREN: {
        advance(p);
        Node *n = new_node(p, N_PAREN, t);
        n->a = expression(p);
        expect(p, T_RPAREN);
        return finish(p, n);
    }
    case T_LBRACKET:
        return list_literal(p);
    case T_LBRACE:
        return map_literal(p);
    case T_FN:
        advance(p);
        return fn_literal(p, t, NULL, 0, false);
    case T_IF:
        return if_expr(p);
    case T_MATCH:
        return match_expr(p);
    case T_YIELD: {
        advance(p);
        Node *n = new_node(p, N_YIELD, t);
        if (starts_expr(p->cur.type)) n->a = expression(p);
        return finish(p, n);
    }
    default: {
        char *found = xstrdup(tok_text(p, t));
        error_at(p, t, E0109, trf(E0109, found));
        free(found);
        return new_node(p, N_NIL, t);
    }
    }
}

static Node *call_args(P *p, Node *callee) {
    Node *n = node_from(p, N_CALL, callee);
    n->a = callee;
    NodeVec v = {0};
    while (!check(p, T_RPAREN) && !check(p, T_EOF)) {
        if (check(p, T_ELLIPSIS)) {
            Node *s = new_node(p, N_SPREAD, p->cur);
            advance(p);
            s->a = expression(p);
            vec_push(&v, finish(p, s));
        } else {
            vec_push(&v, expression(p));
        }
        if (!match(p, T_COMMA)) break;
    }
    vec_finish(p, &v, n);
    expect(p, T_RPAREN);
    return finish(p, n);
}

static Node *postfix(P *p) {
    bool after_minus = p->neg_ctx;
    p->neg_ctx = false;
    Node *e = primary(p);
    if (e->kind == N_INT && e->flag == 1) {
        /* 9223372036854775808 只有作为一元负号的直接操作数才合法 */
        bool followed = check(p, T_LPAREN) || check(p, T_LBRACKET) || check(p, T_DOT) || check(p, T_STARSTAR);
        if (!after_minus || followed) {
            Token t = p->prev;
            t.line = e->line;
            t.col = e->col;
            error_soft(p, t, E0105, trf(E0105));
            e->flag = 0;
            e->v.i = 0;
        }
    }
    for (;;) {
        if (match(p, T_LPAREN)) {
            e = call_args(p, e);
        } else if (match(p, T_LBRACKET)) {
            Node *n = node_from(p, N_INDEX, e);
            n->a = e;
            n->b = expression(p);
            expect(p, T_RBRACKET);
            e = finish(p, n);
        } else if (match(p, T_DOT)) {
            Node *n = node_from(p, N_MEMBER, e);
            n->a = e;
            if (check(p, T_IDENT)) {
                n->str = arena_str(p, p->cur.start, p->cur.len);
                n->len = p->cur.len;
                advance(p);
            } else {
                error_expected(p, tr(LBL_IDENT));
                n->str = "";
            }
            e = finish(p, n);
        } else {
            break;
        }
        if (e->kind == N_NIL && p->panic) break; /* 深度超限后停止 */
    }
    return e;
}

static Node *unary(P *p) {
    if (check(p, T_MINUS) || check(p, T_BANG) || check(p, T_TILDE)) {
        Token t = p->cur;
        if (!enter(p)) {
            leave(p);
            advance(p);
            return new_node(p, N_NIL, t);
        }
        advance(p);
        p->neg_ctx = t.type == T_MINUS && p->cur.type == T_INT && p->cur.pos == t.end;
        Node *operand = unary(p);
        p->neg_ctx = false;
        leave(p);
        if (t.type == T_MINUS && operand->kind == N_INT && operand->flag == 1 && operand->pos == t.end) {
            /* -9223372036854775808 */
            operand->flag = 0;
            operand->pos = t.pos;
            operand->col = t.col;
            return operand;
        }
        Node *n = new_node(p, N_UNARY, t);
        n->op = (uint8_t)t.type;
        n->a = operand;
        return finish(p, n);
    }
    Node *base = postfix(p);
    if (check(p, T_STARSTAR)) {
        if (!enter(p)) {
            leave(p);
            advance(p);
            return base;
        }
        advance(p);
        Node *n = node_from(p, N_BINARY, base);
        n->op = T_STARSTAR;
        n->a = base;
        n->b = unary(p); /* 右结合 */
        leave(p);
        return finish(p, n);
    }
    return base;
}

static int binary_prec(TokType t) {
    switch (t) {
    case T_QQ: return 1;
    case T_OROR: return 2;
    case T_ANDAND: return 3;
    case T_EQEQ: case T_BANGEQ: return 4;
    case T_LT: case T_LE: case T_GT: case T_GE: case T_IN: case T_IS: return 5;
    case T_PIPE: return 6;
    case T_CARET: return 7;
    case T_AMP: return 8;
    case T_SHL: case T_SHR: return 9;
    case T_DOTDOT: case T_DOTDOTEQ: return 10;
    case T_PLUS: case T_MINUS: return 11;
    case T_STAR: case T_SLASH: case T_PERCENT: return 12;
    default: return 0;
    }
}

static Node *binary(P *p, int min_prec) {
    if (!enter(p)) {
        leave(p);
        return new_node(p, N_NIL, p->cur);
    }
    Node *left = unary(p);
    for (;;) {
        TokType op = p->cur.type;
        int prec = binary_prec(op);
        if (prec == 0 || prec < min_prec) break;
        advance(p);
        Node *right = binary(p, prec + 1);
        Node *n;
        if (op == T_DOTDOT || op == T_DOTDOTEQ) {
            n = node_from(p, N_RANGE, left);
            n->flag = op == T_DOTDOTEQ;
        } else if (op == T_ANDAND || op == T_OROR || op == T_QQ) {
            n = node_from(p, N_LOGICAL, left);
        } else {
            n = node_from(p, N_BINARY, left);
        }
        n->op = (uint8_t)op;
        n->a = left;
        n->b = right;
        left = finish(p, n);
        if (left->kind == N_NIL && p->panic) break;
    }
    leave(p);
    return left;
}

static Node *expression(P *p) { return binary(p, 1); }

/* ---------- 函数与模式 ---------- */

static Node *fn_literal(P *p, Token start, const char *name, int name_len, bool is_method) {
    Node *n = new_node(p, N_FN, start);
    n->str = name;
    n->len = name_len;
    (void)is_method;
    NodeVec v = {0};
    if (expect(p, T_LPAREN)) {
        bool seen_default = false;
        while (!check(p, T_RPAREN) && !check(p, T_EOF)) {
            Node *prm = new_node(p, N_PARAM, p->cur);
            if (match(p, T_ELLIPSIS)) prm->flag = 1;
            if (!check(p, T_IDENT)) {
                error_expected(p, tr(LBL_IDENT));
                break;
            }
            prm->str = arena_str(p, p->cur.start, p->cur.len);
            prm->len = p->cur.len;
            for (int i = 0; i < v.n; i++) {
                if (v.items[i]->len == prm->len && memcmp(v.items[i]->str, prm->str, (size_t)prm->len) == 0)
                    error_soft(p, p->cur, E0115, trf(E0115, prm->str));
            }
            advance(p);
            if (prm->flag == 0 && match(p, T_EQ)) {
                prm->a = expression(p);
                seen_default = true;
            } else if (prm->flag == 0 && seen_default) {
                error_soft(p, p->prev, E0118, trf(E0118));
            }
            vec_push(&v, finish(p, prm));
            if (prm->flag && !check(p, T_RPAREN)) {
                error_at(p, p->cur, E0114, trf(E0114));
                break;
            }
            if (!match(p, T_COMMA)) break;
        }
        expect(p, T_RPAREN);
    }
    if (v.n > 250) error_soft(p, start, E0214, trf(E0214));
    vec_finish(p, &v, n);
    if (match(p, T_ARROW)) {
        n->flag = 1;
        n->a = expression(p);
    } else {
        n->a = block(p);
    }
    return finish(p, n);
}

static Node *pat_literal(P *p) {
    Token t = p->cur;
    Node *lit = NULL;
    switch (t.type) {
    case T_MINUS: {
        advance(p);
        Token num = p->cur;
        if (num.type == T_INT) {
            advance(p);
            Node *in = int_node(p, num);
            if (in->flag == 1) {
                in->flag = 0;
            } else {
                in->v.i = -in->v.i;
            }
            in->pos = t.pos;
            in->col = t.col;
            lit = in;
        } else if (num.type == T_FLOAT) {
            advance(p);
            Node *fl = float_node(p, num);
            fl->v.f = -fl->v.f;
            fl->pos = t.pos;
            fl->col = t.col;
            lit = fl;
        } else {
            error_at(p, p->cur, E0113, trf(E0113));
            return new_node(p, N_PAT_WILD, t);
        }
        break;
    }
    case T_INT:
        advance(p);
        lit = int_node(p, t);
        break;
    case T_FLOAT:
        advance(p);
        lit = float_node(p, t);
        break;
    case T_STRING:
    case T_RAWSTRING:
        advance(p);
        lit = string_node(p, t);
        break;
    case T_TRUE:
    case T_FALSE:
        advance(p);
        lit = new_node(p, N_BOOL, t);
        lit->v.i = t.type == T_TRUE;
        break;
    case T_NIL:
        advance(p);
        lit = new_node(p, N_NIL, t);
        break;
    default:
        error_at(p, p->cur, E0113, trf(E0113));
        if (!check(p, T_ARROW) && !check(p, T_RBRACE) && !check(p, T_NEWLINE) && !check(p, T_EOF)) advance(p);
        return new_node(p, N_PAT_WILD, t);
    }
    if (lit->kind == N_INT && lit->flag == 1) {
        lit->flag = 0;
        error_soft(p, t, E0105, trf(E0105));
    }
    Node *n = node_from(p, N_PAT_LIT, lit);
    n->a = lit;
    return finish(p, n);
}

static Node *pat_primary(P *p) {
    Token t = p->cur;
    if (t.type == T_IDENT) {
        advance(p);
        if (t.len == 1 && t.start[0] == '_') return new_node(p, N_PAT_WILD, t);
        Node *n = new_node(p, N_PAT_BIND, t);
        n->str = arena_str(p, t.start, t.len);
        n->len = t.len;
        return n;
    }
    if (t.type == T_LBRACKET) {
        advance(p);
        Node *n = new_node(p, N_PAT_LIST, t);
        NodeVec v = {0};
        while (!check(p, T_RBRACKET) && !check(p, T_EOF)) {
            if (check(p, T_ELLIPSIS)) {
                Node *r = new_node(p, N_PAT_REST, p->cur);
                advance(p);
                if (check(p, T_IDENT)) {
                    if (!(p->cur.len == 1 && p->cur.start[0] == '_')) {
                        r->str = arena_str(p, p->cur.start, p->cur.len);
                        r->len = p->cur.len;
                    }
                    advance(p);
                }
                vec_push(&v, finish(p, r));
                if (!check(p, T_RBRACKET)) error_at(p, p->cur, E0114, trf(E0114));
                break;
            }
            vec_push(&v, pattern(p));
            if (!match(p, T_COMMA)) break;
        }
        if (v.n > 250) error_at(p, t, E0214, trf(E0214));
        vec_finish(p, &v, n);
        expect(p, T_RBRACKET);
        return finish(p, n);
    }
    if (t.type == T_LBRACE) {
        advance(p);
        Node *n = new_node(p, N_PAT_MAP, t);
        NodeVec v = {0};
        skip_newlines_only(p);
        while (!check(p, T_RBRACE) && !check(p, T_EOF)) {
            Node *pair = new_node(p, N_PAIR, p->cur);
            Token kt = p->cur;
            if (kt.type == T_IDENT) {
                advance(p);
                Node *k = new_node(p, N_STRING, kt);
                k->str = arena_str(p, kt.start, kt.len);
                k->len = kt.len;
                k->flag = 1;
                pair->a = k;
                if (match(p, T_COLON)) {
                    pair->b = pattern(p);
                } else {
                    /* {name} 简写：绑定同名变量 */
                    Node *b = new_node(p, N_PAT_BIND, kt);
                    b->str = k->str;
                    b->len = k->len;
                    pair->b = b;
                    pair->flag = 1;
                }
            } else if (kt.type == T_STRING || kt.type == T_RAWSTRING) {
                advance(p);
                pair->a = string_node(p, kt);
                if (!expect(p, T_COLON)) break;
                pair->b = pattern(p);
            } else {
                error_at(p, p->cur, E0113, trf(E0113));
                break;
            }
            vec_push(&v, finish(p, pair));
            skip_newlines_only(p);
            if (!match(p, T_COMMA)) break;
            skip_newlines_only(p);
        }
        if (v.n > 250) error_at(p, t, E0214, trf(E0214));
        vec_finish(p, &v, n);
        expect(p, T_RBRACE);
        return finish(p, n);
    }
    Node *lit = pat_literal(p);
    if (lit->kind == N_PAT_LIT && (check(p, T_DOTDOT) || check(p, T_DOTDOTEQ))) {
        /* 区间模式：1..10 / 1..=10 */
        bool incl = check(p, T_DOTDOTEQ);
        advance(p);
        Node *hi = pat_literal(p);
        if (hi->kind == N_PAT_LIT && lit->a->kind == N_INT && hi->a->kind == N_INT) {
            Node *r = node_from(p, N_RANGE, lit->a);
            r->a = lit->a;
            r->b = hi->a;
            r->flag = incl;
            r->op = incl ? T_DOTDOTEQ : T_DOTDOT;
            lit->a = finish(p, r);
            return finish(p, lit);
        }
        error_at(p, t, E0113, trf(E0113));
    }
    return lit;
}

static Node *pattern(P *p) {
    if (!enter(p)) {
        leave(p);
        return new_node(p, N_PAT_WILD, p->cur);
    }
    Node *first = pat_primary(p);
    if (check(p, T_PIPE)) {
        Node *n = node_from(p, N_PAT_ALT, first);
        NodeVec v = {0};
        vec_push(&v, first);
        bool ok = first->kind == N_PAT_LIT;
        while (match(p, T_PIPE)) {
            Node *alt = pat_primary(p);
            if (alt->kind != N_PAT_LIT) ok = false;
            vec_push(&v, alt);
        }
        if (!ok) error_at(p, p->prev, E0113, trf(E0113));
        vec_finish(p, &v, n);
        first = finish(p, n);
    }
    leave(p);
    return first;
}

/* ---------- 语句 ---------- */

static void end_stmt(P *p) {
    if (check(p, T_NEWLINE) || check(p, T_SEMI)) {
        advance(p);
        return;
    }
    if (check(p, T_RBRACE) || check(p, T_EOF)) return;
    /* 以 } 结尾的语句后面可以直接跟下一条语句 */
    if (p->prev.type == T_RBRACE) return;
    error_expected(p, tr(LBL_NEWLINE));
}

static void synchronize(P *p) {
    p->panic = false;
    int depth = 0;
    while (!check(p, T_EOF)) {
        if ((check(p, T_NEWLINE) || check(p, T_SEMI)) && depth == 0) {
            advance(p);
            break;
        }
        if (check(p, T_LBRACE)) depth++;
        if (check(p, T_RBRACE)) {
            if (depth == 0) break;
            depth--;
        }
        advance(p);
    }
    p->panic = false;
}

static Node *block(P *p) {
    Node *n = new_node(p, N_BLOCK, p->cur);
    if (!expect(p, T_LBRACE)) return n;
    if (!enter(p)) {
        leave(p);
        return n;
    }
    NodeVec v = {0};
    skip_nl(p);
    while (!check(p, T_RBRACE) && !check(p, T_EOF)) {
        int before = p->cur.pos;
        Node *s = statement(p);
        if (s) vec_push(&v, s);
        if (p->panic) synchronize(p);
        skip_nl(p);
        if (p->cur.pos == before && !check(p, T_EOF) && !check(p, T_RBRACE)) advance(p);
    }
    vec_finish(p, &v, n);
    expect(p, T_RBRACE);
    leave(p);
    return finish(p, n);
}

static Node *let_stmt(P *p) {
    Node *n = new_node(p, N_LET, p->cur);
    n->flag = p->cur.type == T_CONST;
    advance(p);
    if (!check(p, T_IDENT)) {
        error_expected(p, tr(LBL_IDENT));
        return n;
    }
    n->str = arena_str(p, p->cur.start, p->cur.len);
    n->len = p->cur.len;
    n->col = p->cur.col; /* 诊断指向变量名 */
    n->line = p->cur.line;
    advance(p);
    if (match(p, T_EQ)) {
        n->a = expression(p);
    } else if (n->flag) {
        error_soft(p, p->prev, E0216, trf(E0216, n->str));
    }
    finish(p, n);
    end_stmt(p);
    return n;
}

static Node *for_stmt(P *p) {
    Node *n = new_node(p, N_FOR, p->cur);
    advance(p);
    NodeVec v = {0};
    for (int i = 0; i < 2; i++) {
        if (!check(p, T_IDENT)) {
            error_expected(p, tr(LBL_IDENT));
            break;
        }
        Node *id = new_node(p, N_IDENT, p->cur);
        id->str = arena_str(p, p->cur.start, p->cur.len);
        id->len = p->cur.len;
        advance(p);
        vec_push(&v, id);
        if (i == 0 && !match(p, T_COMMA)) break;
    }
    vec_finish(p, &v, n);
    expect(p, T_IN);
    n->a = expression(p);
    n->b = block(p);
    return finish(p, n);
}

static Node *try_stmt(P *p) {
    Node *n = new_node(p, N_TRY, p->cur);
    advance(p);
    n->a = block(p);
    if (match(p, T_CATCH)) {
        if (check(p, T_IDENT)) {
            n->str = arena_str(p, p->cur.start, p->cur.len);
            n->len = p->cur.len;
            advance(p);
        }
        n->b = block(p);
    }
    if (match(p, T_FINALLY)) n->c = block(p);
    if (!n->b && !n->c) error_expected(p, "'catch'");
    return finish(p, n);
}

static Node *class_stmt(P *p) {
    Node *n = new_node(p, N_CLASS, p->cur);
    advance(p);
    if (!check(p, T_IDENT)) {
        error_expected(p, tr(LBL_IDENT));
        return n;
    }
    n->str = arena_str(p, p->cur.start, p->cur.len);
    n->len = p->cur.len;
    advance(p);
    if (match(p, T_LT)) {
        if (check(p, T_IDENT)) {
            Node *s = new_node(p, N_IDENT, p->cur);
            s->str = arena_str(p, p->cur.start, p->cur.len);
            s->len = p->cur.len;
            advance(p);
            n->a = s;
        } else {
            error_expected(p, tr(LBL_IDENT));
        }
    }
    NodeVec v = {0};
    if (expect(p, T_LBRACE)) {
        skip_nl(p);
        while (!check(p, T_RBRACE) && !check(p, T_EOF)) {
            int before = p->cur.pos;
            if (check(p, T_IDENT)) {
                Token name = p->cur;
                advance(p);
                vec_push(&v, fn_literal(p, name, arena_str(p, name.start, name.len), name.len, true));
            } else {
                error_expected(p, tr(LBL_METHOD));
            }
            if (p->panic) synchronize(p);
            skip_nl(p);
            if (p->cur.pos == before && !check(p, T_EOF) && !check(p, T_RBRACE)) advance(p);
        }
        expect(p, T_RBRACE);
    }
    vec_finish(p, &v, n);
    return finish(p, n);
}

static Node *import_stmt(P *p) {
    Node *n = new_node(p, N_IMPORT, p->cur);
    advance(p);
    if (!check(p, T_STRING) && !check(p, T_RAWSTRING)) {
        error_expected(p, tr(LBL_STRING));
        return n;
    }
    Token t = p->cur;
    advance(p);
    n->a = string_node(p, t);
    if (match(p, T_AS)) {
        if (check(p, T_IDENT)) {
            n->str = arena_str(p, p->cur.start, p->cur.len);
            n->len = p->cur.len;
            advance(p);
        } else {
            error_expected(p, tr(LBL_IDENT));
        }
    }
    finish(p, n);
    end_stmt(p);
    return n;
}

static Node *statement(P *p) {
    if (!enter(p)) {
        leave(p);
        return NULL;
    }
    Node *n = NULL;
    Token t = p->cur;
    switch (t.type) {
    case T_LET:
    case T_CONST:
        n = let_stmt(p);
        break;
    case T_FN: {
        advance(p);
        if (check(p, T_IDENT)) {
            Token name = p->cur;
            advance(p);
            n = new_node(p, N_FN_DECL, t);
            n->str = arena_str(p, name.start, name.len);
            n->len = name.len;
            n->a = fn_literal(p, t, n->str, n->len, false);
            finish(p, n);
            end_stmt(p);
        } else {
            /* 匿名函数表达式语句 */
            Node *f = fn_literal(p, t, NULL, 0, false);
            n = node_from(p, N_EXPR_STMT, f);
            n->a = f;
            finish(p, n);
            end_stmt(p);
        }
        break;
    }
    case T_CLASS:
        n = class_stmt(p);
        end_stmt(p);
        break;
    case T_IF:
        n = if_expr(p);
        end_stmt(p);
        break;
    case T_WHILE:
        n = new_node(p, N_WHILE, t);
        advance(p);
        n->a = expression(p);
        n->b = block(p);
        finish(p, n);
        end_stmt(p);
        break;
    case T_FOR:
        n = for_stmt(p);
        end_stmt(p);
        break;
    case T_BREAK:
    case T_CONTINUE:
        advance(p);
        n = new_node(p, t.type == T_BREAK ? N_BREAK : N_CONTINUE, t);
        end_stmt(p);
        break;
    case T_RETURN:
        advance(p);
        n = new_node(p, N_RETURN, t);
        if (starts_expr(p->cur.type)) n->a = expression(p);
        finish(p, n);
        end_stmt(p);
        break;
    case T_THROW:
        advance(p);
        n = new_node(p, N_THROW, t);
        n->a = expression(p);
        finish(p, n);
        end_stmt(p);
        break;
    case T_TRY:
        n = try_stmt(p);
        end_stmt(p);
        break;
    case T_IMPORT:
        n = import_stmt(p);
        break;
    case T_LBRACE:
        n = block(p);
        end_stmt(p);
        break;
    default: {
        Node *e = expression(p);
        TokType op = p->cur.type;
        if (op == T_EQ || op == T_PLUSEQ || op == T_MINUSEQ || op == T_STAREQ || op == T_SLASHEQ ||
            op == T_PERCENTEQ) {
            Token opt = p->cur;
            if (e->kind != N_IDENT && e->kind != N_INDEX && e->kind != N_MEMBER) {
                Token et = opt;
                et.line = e->line;
                et.col = e->col;
                et.type = T_ERROR;
                et.len = 1;
                error_soft(p, et, E0111, trf(E0111));
            }
            advance(p);
            n = node_from(p, N_ASSIGN, e);
            n->op = (uint8_t)op;
            n->a = e;
            n->b = expression(p);
            finish(p, n);
        } else {
            n = node_from(p, N_EXPR_STMT, e);
            n->a = e;
            finish(p, n);
        }
        end_stmt(p);
        break;
    }
    }
    leave(p);
    return n;
}

Node *parse_program(Parser *p, const char *src, size_t len, Arena *arena, DiagList *diags, bool keep_comments) {
    memset(p, 0, sizeof *p);
    p->arena = arena;
    p->diags = diags;
    lexer_init(&p->lex, src, len, diags);
    p->lex.keep_comments = keep_comments;
    Token t0 = {T_EOF, src, 0, 0, 0, 1, 1};
    Node *root = new_node(p, N_BLOCK, t0);
    /* 先整体校验 UTF-8，源码必须是合法的 UTF-8 */
    size_t bad;
    if (!utf8_valid(src, len, &bad)) {
        int line = 1, col = 1;
        for (size_t i = 0; i < bad; i++) {
            if (src[i] == '\n') {
                line++;
                col = 1;
            } else if (((unsigned char)src[i] & 0xC0) != 0x80) {
                col++;
            }
        }
        diag_add(diags, E0102, line, col, 1, trf(E0102));
        return root;
    }
    if (memchr(src, '\0', len)) {
        const char *z = memchr(src, '\0', len);
        int line = 1, col = 1;
        for (const char *q = src; q < z; q++) {
            if (*q == '\n') {
                line++;
                col = 1;
            } else if (((unsigned char)*q & 0xC0) != 0x80) {
                col++;
            }
        }
        diag_add(diags, E0101, line, col, 1, trf(E0101, "\\x00"));
        return root;
    }
    advance(p);
    NodeVec v = {0};
    skip_nl(p);
    while (!check(p, T_EOF)) {
        int before = p->cur.pos;
        if (check(p, T_RBRACE)) {
            error_at(p, p->cur, E0109, trf(E0109, "'}'"));
            advance(p);
            p->panic = false;
            skip_nl(p);
            continue;
        }
        Node *s = statement(p);
        if (s) vec_push(&v, s);
        if (p->panic) synchronize(p);
        skip_nl(p);
        if (p->cur.pos == before && !check(p, T_EOF)) advance(p);
        if (diags->count >= MAX_DIAGS) {
            diag_add(diags, E0116, p->cur.line, p->cur.col, 1, trf(E0116));
            break;
        }
    }
    vec_finish(p, &v, root);
    root->end = (int)len;
    return root;
}

void parser_free(Parser *p) { lexer_free(&p->lex); }
