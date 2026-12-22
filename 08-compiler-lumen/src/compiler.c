/* AST → 字节码编译器。跟踪真实栈深度，因此块表达式可以出现在任意位置；
 * try/finally 通过内联 finally 块 + 静态异常表实现。 */
#include <assert.h>

#include "front.h"

typedef struct {
    const char *name;
    int len;
    int slot;
    int scope;
    bool captured;
    bool is_const;
    int hidden; /* >0 时名字不可见（内联 finally 块期间隐藏 try 体内的局部变量） */
} Local;

typedef struct {
    uint8_t index;
    bool is_local;
    bool is_const;
} UpvalRef;

typedef struct TryCtx {
    struct TryCtx *enclosing;
    Node *finally;
    int range_start;
    int depth;
    int level;
    int nlocals;
    int *entries;
    int nentries, centries;
} TryCtx;

typedef struct Loop {
    struct Loop *enclosing;
    int start;
    int depth;
    int *breaks;
    int nbreaks, cbreaks;
    TryCtx *tryctx;
} Loop;

typedef enum { FT_SCRIPT, FT_FUNCTION, FT_METHOD, FT_INIT } FnType;

#define MAX_LOCALS 256

typedef struct FnState {
    struct FnState *enclosing;
    ObjFunction *fn;
    FnType type;
    Local locals[MAX_LOCALS];
    int nlocals;
    int scope;
    int depth;
    UpvalRef upvalues[256];
    Loop *loop;
    TryCtx *tryctx;
    bool has_yield;
} FnState;

typedef struct ClassState {
    struct ClassState *enclosing;
    bool has_super;
} ClassState;

typedef struct {
    int slot, line, col, len;
} PendingRef;

static struct {
    FnState *fs;
    ClassState *cls;
    ObjModule *mod;
    DiagList *diags;
    bool repl;
    int line, col;
    PendingRef *pending;
    int npending, cpending;
} C;

static void expr(Node *n);
static void stmt(Node *n);
static void block_stmt(Node *n);
static void block_value(Node *n);
static void function(Node *n, FnType type);

/* ---------- 诊断 ---------- */

static void cerror(int line, int col, int len, MsgId id, char *msg) {
    /* finally 块会被编译多次，同一位置的同一错误只报一次 */
    for (int i = 0; i < C.diags->count; i++) {
        Diag *d = &C.diags->items[i];
        if (d->id == id && d->line == line && d->col == col) {
            free(msg);
            return;
        }
    }
    diag_add(C.diags, id, line, col, len, msg);
}

static void node_error(Node *n, MsgId id, char *msg) {
    cerror(n->line, n->col, n->kind == N_IDENT || n->kind == N_LET ? utf8_count(n->str ? n->str : "", (size_t)n->len) : 1, id, msg);
}

/* ---------- 发射 ---------- */

static void set_pos(Node *n) {
    C.line = n->line;
    C.col = n->col;
}

static int here(void) { return C.fs->fn->count; }

static void emit_byte(uint8_t b) {
    ObjFunction *fn = C.fs->fn;
    if (fn->count == fn->cap) {
        int ncap = fn->cap ? fn->cap * 2 : 64;
        fn->code = GROW_ARRAY(uint8_t, fn->code, fn->cap, ncap);
        fn->cap = ncap;
    }
    if (fn->nlines == 0 || fn->lines[fn->nlines - 1].line != C.line || fn->lines[fn->nlines - 1].col != C.col) {
        if (fn->nlines == fn->clines) {
            int ncap = fn->clines ? fn->clines * 2 : 16;
            fn->lines = GROW_ARRAY(LineInfo, fn->lines, fn->clines, ncap);
            fn->clines = ncap;
        }
        fn->lines[fn->nlines].pc = fn->count;
        fn->lines[fn->nlines].line = C.line;
        fn->lines[fn->nlines].col = C.col;
        fn->nlines++;
    }
    fn->code[fn->count++] = b;
}

static void adj(int n) {
    FnState *fs = C.fs;
    fs->depth += n;
    assert(fs->depth >= 0);
    if (fs->depth > fs->fn->max_stack) fs->fn->max_stack = fs->depth;
}

static void emit_op(OpCode op) {
    emit_byte((uint8_t)op);
    if (op_effects[op] != 99) adj(op_effects[op]);
}

static void emit_u8(OpCode op, int a) {
    emit_op(op);
    emit_byte((uint8_t)a);
}

static void cerror(int line, int col, int len, MsgId id, char *msg);

static void emit_u16(OpCode op, int a) {
    if (a > 0xffff) {
        cerror(C.line, C.col, 1, E0209, trf(E0209));
        a = 0;
    }
    emit_op(op);
    emit_byte((uint8_t)(a >> 8));
    emit_byte((uint8_t)a);
}

static int emit_jump(OpCode op) {
    emit_op(op);
    emit_byte(0xff);
    emit_byte(0xff);
    return here() - 2;
}

static void too_large(void) { cerror(C.line, C.col, 1, E0207, trf(E0207)); }

static void patch_jump(int at) {
    int off = here() - at - 2;
    if (off > 0xffff) {
        too_large();
        off = 0;
    }
    C.fs->fn->code[at] = (uint8_t)(off >> 8);
    C.fs->fn->code[at + 1] = (uint8_t)off;
}

static void emit_loop(int start) {
    emit_op(OP_LOOP);
    int off = here() - start + 2;
    if (off > 0xffff) {
        too_large();
        off = 0;
    }
    emit_byte((uint8_t)(off >> 8));
    emit_byte((uint8_t)off);
}

static int add_const(Value v) {
    ObjFunction *fn = C.fs->fn;
    int from = fn->nconsts > 256 ? fn->nconsts - 256 : 0;
    for (int i = from; i < fn->nconsts; i++) {
        Value c = fn->consts[i];
        if (c.type != v.type) continue;
        if ((IS_INT(v) && AS_INT(c) == AS_INT(v)) || (IS_OBJ(v) && AS_OBJ(c) == AS_OBJ(v)) ||
            (IS_FLOAT(v) && memcmp(&c.as.f, &v.as.f, sizeof(double)) == 0))
            return i;
    }
    if (fn->nconsts >= (1 << 24) - 1) {
        cerror(C.line, C.col, 1, E0209, trf(E0209));
        return 0;
    }
    if (fn->nconsts == fn->cconsts) {
        int ncap = fn->cconsts ? fn->cconsts * 2 : 16;
        fn->consts = GROW_ARRAY(Value, fn->consts, fn->cconsts, ncap);
        fn->cconsts = ncap;
    }
    fn->consts[fn->nconsts] = v;
    return fn->nconsts++;
}

static void cerror(int line, int col, int len, MsgId id, char *msg);

/* 按下标加载常量；下标超过 16 位时用 24 位操作数的指令 */
static void emit_const_index(int k) {
    if (k <= 0xffff) {
        emit_op(OP_CONST);
        emit_byte((uint8_t)(k >> 8));
        emit_byte((uint8_t)k);
    } else {
        emit_op(OP_CONST24);
        emit_byte((uint8_t)(k >> 16));
        emit_byte((uint8_t)(k >> 8));
        emit_byte((uint8_t)k);
    }
}

static int str_const(const char *s, int len) { return add_const(OBJ_VAL(string_copy(s, (size_t)len))); }

static void emit_const(Value v) {
    if (IS_INT(v) && AS_INT(v) >= -128 && AS_INT(v) <= 127) {
        emit_u8(OP_INT8, (int)(AS_INT(v) & 0xff));
        return;
    }
    if (IS_INT(v) || IS_FLOAT(v)) {
        /* 数字直接内联在指令流里，不占用常量表 */
        uint64_t bits;
        if (IS_INT(v)) bits = (uint64_t)AS_INT(v);
        else memcpy(&bits, &v.as.f, sizeof bits);
        emit_op(IS_INT(v) ? OP_INT64 : OP_FLOAT64);
        for (int i = 7; i >= 0; i--) emit_byte((uint8_t)(bits >> (i * 8)));
        return;
    }
    emit_const_index(add_const(v));
}

/* 弹出 n 个栈槽；close 为真时同时关闭其中被捕获的上值 */
static void emit_pop_n(int n, bool close) {
    while (n > 0) {
        int k = n > 255 ? 255 : n;
        if (k == 1 && !close) {
            emit_op(OP_POP);
        } else {
            emit_u8(close ? OP_UNWIND : OP_POPN, k);
            adj(-k);
        }
        n -= k;
    }
}

static void emit_slide(int n) {
    while (n > 0) {
        int k = n > 255 ? 255 : n;
        emit_u8(OP_SLIDE, k);
        adj(-k);
        n -= k;
    }
}

/* ---------- 作用域与变量 ---------- */

static void begin_scope(void) { C.fs->scope++; }

/* 结束作用域；返回被移除的局部变量数，并通过 any_captured 报告是否有被捕获的 */
static int drop_scope(bool *any_captured) {
    FnState *fs = C.fs;
    int n = 0;
    bool cap = false;
    while (fs->nlocals > 0 && fs->locals[fs->nlocals - 1].scope >= fs->scope) {
        if (fs->locals[fs->nlocals - 1].captured) cap = true;
        fs->nlocals--;
        n++;
    }
    fs->scope--;
    if (any_captured) *any_captured = cap;
    return n;
}

static void end_scope(void) {
    bool cap;
    int n = drop_scope(&cap);
    emit_pop_n(n, cap);
}

static void end_scope_value(void) {
    int n = drop_scope(NULL);
    emit_slide(n);
}

static bool local_visible(FnState *fs, int i) { return fs->locals[i].hidden == 0; }

static void add_local(const char *name, int len, int slot, bool is_const, Node *at) {
    FnState *fs = C.fs;
    if (fs->nlocals >= MAX_LOCALS || slot > 255) {
        if (at) node_error(at, E0208, trf(E0208));
        else cerror(C.line, C.col, 1, E0208, trf(E0208));
        if (fs->nlocals >= MAX_LOCALS) return;
        slot = 255;
    }
    if (len > 0) {
        for (int i = fs->nlocals - 1; i >= 0 && fs->locals[i].scope >= fs->scope; i--) {
            if (local_visible(fs, i) && fs->locals[i].len == len && memcmp(fs->locals[i].name, name, (size_t)len) == 0) {
                if (at) node_error(at, E0202, trf(E0202, name));
                break;
            }
        }
    }
    Local *l = &fs->locals[fs->nlocals++];
    l->name = name;
    l->len = len;
    l->slot = slot;
    l->scope = fs->scope;
    l->captured = false;
    l->is_const = is_const;
    l->hidden = 0;
}

static int resolve_local(FnState *fs, const char *name, int len) {
    for (int i = fs->nlocals - 1; i >= 0; i--) {
        if (!local_visible(fs, i)) continue;
        if (fs->locals[i].len == len && memcmp(fs->locals[i].name, name, (size_t)len) == 0) return i;
    }
    return -1;
}

static int add_upvalue(FnState *fs, int index, bool is_local, bool is_const) {
    int n = fs->fn->upvalue_count;
    for (int i = 0; i < n; i++)
        if (fs->upvalues[i].index == index && fs->upvalues[i].is_local == is_local) return i;
    if (n >= 255) {
        cerror(C.line, C.col, 1, E0208, trf(E0208));
        return 0;
    }
    fs->upvalues[n].index = (uint8_t)index;
    fs->upvalues[n].is_local = is_local;
    fs->upvalues[n].is_const = is_const;
    return fs->fn->upvalue_count++;
}

static int resolve_upvalue(FnState *fs, const char *name, int len) {
    if (!fs->enclosing) return -1;
    int li = resolve_local(fs->enclosing, name, len);
    if (li >= 0) {
        fs->enclosing->locals[li].captured = true;
        return add_upvalue(fs, fs->enclosing->locals[li].slot, true, fs->enclosing->locals[li].is_const);
    }
    int ui = resolve_upvalue(fs->enclosing, name, len);
    if (ui >= 0) return add_upvalue(fs, ui, false, fs->enclosing->upvalues[ui].is_const);
    return -1;
}

typedef enum { V_LOCAL, V_UPVALUE, V_GLOBAL, V_BUILTIN } VarKind;

typedef struct {
    VarKind kind;
    int index;
    bool is_const;
} VarRef;

static VarRef resolve_var(const char *name, int len, Node *at) {
    VarRef r;
    FnState *fs = C.fs;
    int li = resolve_local(fs, name, len);
    if (li >= 0) {
        r.kind = V_LOCAL;
        r.index = fs->locals[li].slot;
        r.is_const = fs->locals[li].is_const;
        return r;
    }
    int ui = resolve_upvalue(fs, name, len);
    if (ui >= 0) {
        r.kind = V_UPVALUE;
        r.index = ui;
        r.is_const = fs->upvalues[ui].is_const;
        return r;
    }
    ObjString *s = string_copy(name, (size_t)len);
    int slot = module_slot(C.mod, s, false);
    if (slot >= 0 && (C.mod->flags[slot] & GF_DECLARED)) {
        r.kind = V_GLOBAL;
        r.index = slot;
        r.is_const = (C.mod->flags[slot] & GF_CONST) != 0;
        return r;
    }
    Value bi;
    if (table_get(&vm.builtin_names, s, &bi)) {
        r.kind = V_BUILTIN;
        r.index = (int)AS_INT(bi);
        r.is_const = true;
        return r;
    }
    /* 可能是稍后才声明的全局变量：先登记，编译结束时统一检查 */
    slot = module_slot(C.mod, s, true);
    if (slot > 65535) {
        cerror(C.line, C.col, 1, E0209, trf(E0209));
        slot = 0;
    }
    if (C.npending == C.cpending) {
        C.cpending = C.cpending ? C.cpending * 2 : 16;
        C.pending = xrealloc(C.pending, sizeof(PendingRef) * (size_t)C.cpending);
    }
    PendingRef *pr = &C.pending[C.npending++];
    pr->slot = slot;
    pr->line = at ? at->line : C.line;
    pr->col = at ? at->col : C.col;
    pr->len = utf8_count(name, (size_t)len);
    r.kind = V_GLOBAL;
    r.index = slot;
    r.is_const = false;
    return r;
}

static void load_var(const char *name, int len, Node *at) {
    VarRef r = resolve_var(name, len, at);
    switch (r.kind) {
    case V_LOCAL: emit_u8(OP_GET_LOCAL, r.index); break;
    case V_UPVALUE: emit_u8(OP_GET_UPVALUE, r.index); break;
    case V_GLOBAL: emit_u16(OP_GET_GLOBAL, r.index); break;
    case V_BUILTIN: emit_u16(OP_GET_BUILTIN, r.index); break;
    }
}

static void store_var(Node *id) {
    VarRef r = resolve_var(id->str, id->len, id);
    if (r.is_const && r.kind != V_BUILTIN) node_error(id, E0203, trf(E0203, id->str));
    switch (r.kind) {
    case V_LOCAL: emit_u8(OP_SET_LOCAL, r.index); break;
    case V_UPVALUE: emit_u8(OP_SET_UPVALUE, r.index); break;
    case V_GLOBAL: emit_u16(OP_SET_GLOBAL, r.index); break;
    case V_BUILTIN:
        node_error(id, E0203, trf(E0203, id->str));
        emit_op(OP_POP);
        break;
    }
}

static bool at_global_scope(void) { return C.fs->type == FT_SCRIPT && C.fs->scope == 0; }

/* 声明全局变量并返回槽位 */
static int declare_global(const char *name, int len, bool is_const, Node *at) {
    ObjString *s = string_copy(name, (size_t)len);
    int slot = module_slot(C.mod, s, true);
    if (slot > 65535) {
        cerror(C.line, C.col, 1, E0209, trf(E0209));
        return 0;
    }
    if (C.mod->flags[slot] & GF_THIS_UNIT) {
        if (at) node_error(at, E0202, trf(E0202, name));
    }
    C.mod->flags[slot] = (uint8_t)(GF_DECLARED | GF_THIS_UNIT | (is_const ? GF_CONST : 0));
    return slot;
}

/* 把栈顶的值定义为变量（全局：弹出写入；局部：原地成为局部变量） */
static void define_var(const char *name, int len, bool is_const, Node *at) {
    if (at_global_scope()) {
        int slot = declare_global(name, len, is_const, at);
        emit_u16(OP_DEF_GLOBAL, slot);
    } else {
        add_local(name, len, C.fs->depth - 1, is_const, at);
    }
}

/* ---------- 常量折叠 ---------- */

static OpCode binop_code(int tok) {
    switch (tok) {
    case T_PLUS: return OP_ADD;
    case T_MINUS: return OP_SUB;
    case T_STAR: return OP_MUL;
    case T_SLASH: return OP_DIV;
    case T_PERCENT: return OP_MOD;
    case T_STARSTAR: return OP_POW;
    case T_AMP: return OP_BAND;
    case T_PIPE: return OP_BOR;
    case T_CARET: return OP_BXOR;
    case T_SHL: return OP_SHL;
    case T_SHR: return OP_SHR;
    case T_EQEQ: return OP_EQ;
    case T_BANGEQ: return OP_NE;
    case T_LT: return OP_LT;
    case T_LE: return OP_LE;
    case T_GT: return OP_GT;
    case T_GE: return OP_GE;
    case T_IN: return OP_IN;
    case T_IS: return OP_IS;
    default: return OP_ADD;
    }
}

static bool const_eval(Node *n, Value *out) {
    switch (n->kind) {
    case N_INT:
        if (n->flag) return false;
        *out = INT_VAL(n->v.i);
        return true;
    case N_FLOAT:
        *out = FLOAT_VAL(n->v.f);
        return true;
    case N_BOOL:
        *out = BOOL_VAL(n->v.i != 0);
        return true;
    case N_PAREN:
        if (n->flag) return false;
        return const_eval(n->a, out);
    case N_UNARY: {
        Value v;
        if (!const_eval(n->a, &v)) return false;
        if (n->op == T_MINUS) {
            if (IS_INT(v)) {
                if (AS_INT(v) == INT64_MIN) return false;
                *out = INT_VAL(-AS_INT(v));
                return true;
            }
            if (IS_FLOAT(v)) {
                *out = FLOAT_VAL(-AS_FLOAT(v));
                return true;
            }
            return false;
        }
        if (n->op == T_BANG) {
            *out = BOOL_VAL(!value_truthy(v));
            return true;
        }
        if (n->op == T_TILDE && IS_INT(v)) {
            *out = INT_VAL(~AS_INT(v));
            return true;
        }
        return false;
    }
    case N_BINARY: {
        Value a, b;
        if (n->op == T_IN || n->op == T_IS) return false;
        if (!const_eval(n->a, &a) || !const_eval(n->b, &b)) return false;
        if (!IS_NUM(a) || !IS_NUM(b)) return false;
        return num_arith(binop_code(n->op), a, b, out) == 0;
    }
    default:
        return false;
    }
}

/* ---------- try 上下文 ---------- */

static void push_try(TryCtx *ctx, Node *finally) {
    FnState *fs = C.fs;
    memset(ctx, 0, sizeof *ctx);
    ctx->enclosing = fs->tryctx;
    ctx->finally = finally;
    ctx->range_start = here();
    ctx->depth = fs->depth;
    ctx->level = ctx->enclosing ? ctx->enclosing->level + 1 : 1;
    ctx->nlocals = fs->nlocals;
    fs->tryctx = ctx;
}

static void close_range(TryCtx *ctx) {
    ObjFunction *fn = C.fs->fn;
    if (here() > ctx->range_start) {
        if (fn->nhandlers == fn->chandlers) {
            int ncap = fn->chandlers ? fn->chandlers * 2 : 4;
            fn->handlers = GROW_ARRAY(Handler, fn->handlers, fn->chandlers, ncap);
            fn->chandlers = ncap;
        }
        Handler *h = &fn->handlers[fn->nhandlers];
        h->start = ctx->range_start;
        h->end = here();
        h->handler = -1;
        h->depth = ctx->depth;
        h->level = ctx->level;
        if (ctx->nentries == ctx->centries) {
            ctx->centries = ctx->centries ? ctx->centries * 2 : 4;
            ctx->entries = xrealloc(ctx->entries, sizeof(int) * (size_t)ctx->centries);
        }
        ctx->entries[ctx->nentries++] = fn->nhandlers++;
    }
    ctx->range_start = here();
}

/* try 体结束：关闭范围，把所有表项指向处理器地址 */
static void pop_try(TryCtx *ctx) {
    close_range(ctx);
    C.fs->tryctx = ctx->enclosing;
}

static void bind_handlers(TryCtx *ctx) {
    for (int i = 0; i < ctx->nentries; i++) C.fs->fn->handlers[ctx->entries[i]].handler = here();
    free(ctx->entries);
    ctx->entries = NULL;
    ctx->nentries = 0;
}

/* 提前离开（return / break / continue）时，由内向外内联执行 finally 块，直到 stop 为止 */
static void inline_finally(TryCtx *stop) {
    FnState *fs = C.fs;
    TryCtx *saved = fs->tryctx;
    for (TryCtx *ctx = saved; ctx != stop; ctx = ctx->enclosing) {
        close_range(ctx);
        if (ctx->finally) {
            int from = ctx->nlocals, to = fs->nlocals;
            fs->tryctx = ctx->enclosing;
            /* finally 块看不到 try 体内声明的局部变量 */
            for (int i = from; i < to; i++) fs->locals[i].hidden++;
            block_stmt(ctx->finally);
            for (int i = from; i < to; i++) fs->locals[i].hidden--;
        }
    }
    fs->tryctx = saved;
}

static void reopen_ranges(TryCtx *stop) {
    for (TryCtx *ctx = C.fs->tryctx; ctx != stop; ctx = ctx->enclosing) ctx->range_start = here();
}

/* ---------- 表达式 ---------- */

static void args_to_list(Node *call) {
    emit_u16(OP_LIST, 0);
    adj(1);
    for (int i = 0; i < call->n; i++) {
        Node *a = call->list[i];
        if (a->kind == N_SPREAD) {
            expr(a->a);
            emit_op(OP_LIST_EXTEND);
        } else {
            expr(a);
            emit_op(OP_LIST_APPEND);
        }
    }
}

static bool has_spread(Node *n) {
    for (int i = 0; i < n->n; i++)
        if (n->list[i]->kind == N_SPREAD) return true;
    return false;
}

static void call_expr(Node *n) {
    Node *callee = n->a;
    bool spread = has_spread(n) || n->n > 250;
    if (callee->kind == N_MEMBER) {
        expr(callee->a);
        int name = str_const(callee->str, callee->len);
        if (spread) {
            args_to_list(n);
            set_pos(callee);
            emit_u16(OP_INVOKE_SPREAD, name);
        } else {
            for (int i = 0; i < n->n; i++) expr(n->list[i]);
            C.line = callee->line;
            C.col = callee->col;
            emit_u16(OP_INVOKE, name);
            emit_byte((uint8_t)n->n);
            adj(-n->n);
        }
        return;
    }
    if (callee->kind == N_SUPER && !spread) {
        if (!C.cls || !C.cls->has_super) {
            node_error(callee, E0211, trf(E0211));
            emit_op(OP_NIL);
            return;
        }
        load_var("this", 4, callee);
        for (int i = 0; i < n->n; i++) expr(n->list[i]);
        load_var("super", 5, callee);
        set_pos(callee);
        emit_u16(OP_SUPER_INVOKE, str_const(callee->str, callee->len));
        emit_byte((uint8_t)n->n);
        adj(-(n->n + 1));
        return;
    }
    expr(callee);
    if (spread) {
        args_to_list(n);
        set_pos(n);
        emit_op(OP_CALL_SPREAD);
    } else {
        for (int i = 0; i < n->n; i++) expr(n->list[i]);
        set_pos(n);
        emit_u8(OP_CALL, n->n);
        adj(-n->n);
    }
}

static void if_expr(Node *n, bool want_value) {
    expr(n->a);
    int else_jump = emit_jump(OP_JUMP_IF_FALSE);
    int d = C.fs->depth;
    if (want_value) block_value(n->b);
    else block_stmt(n->b);
    if (!n->c && !want_value) {
        patch_jump(else_jump);
        return;
    }
    int end_jump = emit_jump(OP_JUMP);
    patch_jump(else_jump);
    C.fs->depth = d;
    if (n->c) {
        if (n->c->kind == N_IF) {
            set_pos(n->c);
            if_expr(n->c, want_value);
        } else if (want_value) {
            block_value(n->c);
        } else {
            block_stmt(n->c);
        }
    } else {
        emit_op(OP_NIL);
    }
    patch_jump(end_jump);
}

/* ----- 模式匹配 ----- */

typedef struct {
    int *jumps;
    int n, cap;
    int base;
} FailList;

static void fail_add(FailList *f, int j) {
    if (f->n == f->cap) {
        f->cap = f->cap ? f->cap * 2 : 8;
        f->jumps = xrealloc(f->jumps, sizeof(int) * (size_t)f->cap);
    }
    f->jumps[f->n++] = j;
}

/* 栈顶是布尔值：为假则跳到失败出口（先把栈恢复到 base） */
static void fail_if_false(FailList *f) {
    FnState *fs = C.fs;
    if (fs->depth - 1 == f->base) {
        fail_add(f, emit_jump(OP_JUMP_IF_FALSE));
        return;
    }
    int ok = emit_jump(OP_JUMP_IF_TRUE);
    int d = fs->depth;
    emit_pop_n(d - f->base, false);
    fail_add(f, emit_jump(OP_JUMP));
    patch_jump(ok);
    fs->depth = d;
}

static void collect_bindings(Node *p) {
    switch (p->kind) {
    case N_PAT_BIND:
        emit_op(OP_NIL);
        add_local(p->str, p->len, C.fs->depth - 1, false, p);
        break;
    case N_PAT_REST:
        if (p->str) {
            emit_op(OP_NIL);
            add_local(p->str, p->len, C.fs->depth - 1, false, p);
        }
        break;
    case N_PAT_LIST:
        for (int i = 0; i < p->n; i++) collect_bindings(p->list[i]);
        break;
    case N_PAT_MAP:
        for (int i = 0; i < p->n; i++) collect_bindings(p->list[i]->b);
        break;
    default:
        break;
    }
}

static void pat_literal_value(Node *lit) {
    Value v;
    if (lit->kind == N_STRING) {
        emit_const_index(str_const(lit->str, lit->len));
    } else if (lit->kind == N_NIL) {
        emit_op(OP_NIL);
    } else if (const_eval(lit, &v)) {
        if (IS_BOOL(v)) emit_op(AS_BOOL(v) ? OP_TRUE : OP_FALSE);
        else emit_const(v);
    } else {
        emit_op(OP_NIL);
    }
}

/* 栈顶为待匹配的值；匹配成功后该值被消耗 */
static void compile_pattern(Node *p, FailList *f) {
    set_pos(p);
    switch (p->kind) {
    case N_PAT_WILD:
        emit_op(OP_POP);
        break;
    case N_PAT_BIND: {
        int li = resolve_local(C.fs, p->str, p->len);
        emit_u8(OP_SET_LOCAL, li >= 0 ? C.fs->locals[li].slot : 0);
        break;
    }
    case N_PAT_LIT:
        if (p->a->kind == N_RANGE) {
            pat_literal_value(p->a->a);
            pat_literal_value(p->a->b);
            emit_u8(OP_RANGE, p->a->flag);
            emit_op(OP_IN);
        } else {
            pat_literal_value(p->a);
            emit_op(OP_EQ);
        }
        fail_if_false(f);
        break;
    case N_PAT_ALT: {
        /* v 留在栈上，逐个比较 */
        int n_ok = 0;
        int *oks = xmalloc(sizeof(int) * (size_t)p->n);
        for (int i = 0; i < p->n; i++) {
            Node *alt = p->list[i];
            if (alt->kind != N_PAT_LIT) continue;
            emit_op(OP_DUP);
            if (alt->a->kind == N_RANGE) {
                pat_literal_value(alt->a->a);
                pat_literal_value(alt->a->b);
                emit_u8(OP_RANGE, alt->a->flag);
                emit_op(OP_IN);
            } else {
                pat_literal_value(alt->a);
                emit_op(OP_EQ);
            }
            if (i < p->n - 1) {
                oks[n_ok++] = emit_jump(OP_JUMP_IF_TRUE_KEEP);
                emit_op(OP_POP);
            }
        }
        for (int i = 0; i < n_ok; i++) patch_jump(oks[i]);
        free(oks);
        fail_if_false(f);
        emit_op(OP_POP);
        break;
    }
    case N_PAT_LIST: {
        int count = p->n;
        bool rest = count > 0 && p->list[count - 1]->kind == N_PAT_REST;
        if (rest) count--;
        emit_op(OP_IS_LIST_LEN);
        emit_byte((uint8_t)count);
        emit_byte(rest ? 1 : 0);
        fail_if_false(f);
        for (int i = 0; i < count; i++) {
            emit_op(OP_DUP);
            emit_const(INT_VAL(i));
            emit_op(OP_GET_INDEX);
            compile_pattern(p->list[i], f);
        }
        if (rest && p->list[count]->str) {
            Node *r = p->list[count];
            emit_op(OP_DUP);
            emit_u8(OP_LIST_REST, count);
            int li = resolve_local(C.fs, r->str, r->len);
            emit_u8(OP_SET_LOCAL, li >= 0 ? C.fs->locals[li].slot : 0);
        }
        emit_op(OP_POP);
        break;
    }
    case N_PAT_MAP:
        for (int i = 0; i < p->n; i++) {
            Node *pair = p->list[i];
            int k = str_const(pair->a->str, pair->a->len);
            emit_u16(OP_MAP_HAS, k);
            fail_if_false(f);
            emit_op(OP_DUP);
            emit_const_index(k);
            emit_op(OP_GET_INDEX);
            compile_pattern(pair->b, f);
        }
        if (p->n == 0) {
            /* {} 匹配任意 map */
            emit_u16(OP_MAP_HAS, 0xffff);
            fail_if_false(f);
        }
        emit_op(OP_POP);
        break;
    default:
        emit_op(OP_POP);
        break;
    }
}

static void match_expr(Node *n) {
    FnState *fs = C.fs;
    expr(n->a);
    int subj = fs->depth - 1;
    begin_scope();
    add_local("", 0, subj, false, n);
    int *ends = n->n ? xmalloc(sizeof(int) * (size_t)n->n) : NULL;
    int nends = 0;
    for (int i = 0; i < n->n; i++) {
        Node *arm = n->list[i];
        if (!arm->a) continue;
        set_pos(arm);
        begin_scope();
        int before = fs->nlocals;
        collect_bindings(arm->a);
        int nb = fs->nlocals - before;
        FailList f = {0};
        f.base = fs->depth;
        emit_u8(OP_GET_LOCAL, subj);
        compile_pattern(arm->a, &f);
        if (arm->b) {
            expr(arm->b);
            fail_add(&f, emit_jump(OP_JUMP_IF_FALSE));
        }
        if (!arm->c) emit_op(OP_NIL);
        else if (arm->c->kind == N_BLOCK) block_value(arm->c);
        else expr(arm->c);
        bool cap = false;
        for (int k = before; k < fs->nlocals; k++)
            if (fs->locals[k].captured) cap = true;
        (void)cap;
        drop_scope(NULL);
        emit_slide(nb);
        ends[nends++] = emit_jump(OP_JUMP);
        /* 失败出口 */
        fs->depth = f.base;
        for (int k = 0; k < f.n; k++) patch_jump(f.jumps[k]);
        free(f.jumps);
        emit_pop_n(nb, true);
    }
    set_pos(n);
    emit_op(OP_MATCH_FAIL);
    emit_op(OP_NIL);
    for (int i = 0; i < nends; i++) patch_jump(ends[i]);
    free(ends);
    drop_scope(NULL);
    emit_slide(1);
}

static void expr(Node *n) {
    set_pos(n);
    switch (n->kind) {
    case N_NIL:
        emit_op(OP_NIL);
        break;
    case N_BOOL:
        emit_op(n->v.i ? OP_TRUE : OP_FALSE);
        break;
    case N_INT:
        if (n->flag) node_error(n, E0105, trf(E0105));
        emit_const(INT_VAL(n->v.i));
        break;
    case N_FLOAT:
        emit_const(FLOAT_VAL(n->v.f));
        break;
    case N_STRING:
        emit_const_index(str_const(n->str, n->len));
        break;
    case N_INTERP: {
        if (n->n > 255) {
            node_error(n, E0214, trf(E0214));
            emit_op(OP_NIL);
            break;
        }
        if (n->n == 0) {
            emit_const_index(str_const("", 0));
            break;
        }
        for (int i = 0; i < n->n; i++) expr(n->list[i]);
        set_pos(n);
        emit_u8(OP_STR, n->n);
        adj(1 - n->n);
        break;
    }
    case N_IDENT:
        load_var(n->str, n->len, n);
        break;
    case N_THIS:
        if (!C.cls) {
            node_error(n, E0210, trf(E0210));
            emit_op(OP_NIL);
        } else {
            load_var("this", 4, n);
        }
        break;
    case N_SUPER:
        if (!C.cls || !C.cls->has_super) {
            node_error(n, E0211, trf(E0211));
            emit_op(OP_NIL);
        } else {
            load_var("this", 4, n);
            load_var("super", 5, n);
            emit_u16(OP_GET_SUPER, str_const(n->str, n->len));
        }
        break;
    case N_PAREN:
        expr(n->a);
        break;
    case N_LIST: {
        bool incremental = n->n > 64 || has_spread(n);
        if (!incremental) {
            for (int i = 0; i < n->n; i++) expr(n->list[i]);
            set_pos(n);
            emit_u16(OP_LIST, n->n);
            adj(1 - n->n);
        } else {
            emit_u16(OP_LIST, 0);
            adj(1);
            for (int i = 0; i < n->n; i++) {
                Node *e = n->list[i];
                if (e->kind == N_SPREAD) {
                    expr(e->a);
                    set_pos(e);
                    emit_op(OP_LIST_EXTEND);
                } else {
                    expr(e);
                    emit_op(OP_LIST_APPEND);
                }
            }
        }
        break;
    }
    case N_MAP: {
        if (n->n <= 32) {
            for (int i = 0; i < n->n; i++) {
                expr(n->list[i]->a);
                expr(n->list[i]->b);
            }
            set_pos(n);
            emit_u16(OP_MAP, n->n);
            adj(1 - 2 * n->n);
        } else {
            emit_u16(OP_MAP, 0);
            adj(1);
            for (int i = 0; i < n->n; i++) {
                emit_op(OP_DUP);
                expr(n->list[i]->a);
                expr(n->list[i]->b);
                set_pos(n->list[i]);
                emit_op(OP_SET_INDEX);
            }
        }
        break;
    }
    case N_UNARY: {
        Value v;
        if (const_eval(n, &v)) {
            if (IS_BOOL(v)) emit_op(AS_BOOL(v) ? OP_TRUE : OP_FALSE);
            else emit_const(v);
            break;
        }
        expr(n->a);
        set_pos(n);
        emit_op(n->op == T_MINUS ? OP_NEG : n->op == T_BANG ? OP_NOT : OP_BNOT);
        break;
    }
    case N_BINARY: {
        Value v;
        if (const_eval(n, &v)) {
            if (IS_BOOL(v)) emit_op(AS_BOOL(v) ? OP_TRUE : OP_FALSE);
            else emit_const(v);
            break;
        }
        expr(n->a);
        expr(n->b);
        set_pos(n);
        emit_op(binop_code(n->op));
        break;
    }
    case N_LOGICAL: {
        expr(n->a);
        int j = emit_jump(n->op == T_ANDAND ? OP_JUMP_IF_FALSE_KEEP : n->op == T_OROR ? OP_JUMP_IF_TRUE_KEEP : OP_JUMP_IF_NOT_NIL_KEEP);
        emit_op(OP_POP);
        expr(n->b);
        patch_jump(j);
        break;
    }
    case N_RANGE:
        expr(n->a);
        expr(n->b);
        set_pos(n);
        emit_u8(OP_RANGE, n->flag);
        break;
    case N_CALL:
        call_expr(n);
        break;
    case N_INDEX:
        expr(n->a);
        expr(n->b);
        set_pos(n);
        emit_op(OP_GET_INDEX);
        break;
    case N_MEMBER:
        expr(n->a);
        set_pos(n);
        emit_u16(OP_GET_PROP, str_const(n->str, n->len));
        break;
    case N_FN:
        function(n, FT_FUNCTION);
        break;
    case N_IF:
        if_expr(n, true);
        break;
    case N_MATCH:
        match_expr(n);
        break;
    case N_YIELD:
        if (C.fs->type == FT_SCRIPT || C.fs->type == FT_INIT) {
            node_error(n, E0213, trf(E0213));
            emit_op(OP_NIL);
            break;
        }
        C.fs->has_yield = true;
        if (n->a) expr(n->a);
        else emit_op(OP_NIL);
        set_pos(n);
        emit_op(OP_YIELD);
        break;
    case N_SPREAD:
        node_error(n, E0109, trf(E0109, "'...'"));
        emit_op(OP_NIL);
        break;
    default:
        /* 解析出错后残留的节点 */
        emit_op(OP_NIL);
        break;
    }
}

/* ---------- 函数 ---------- */

static void function(Node *n, FnType type) {
    FnState *fs = xmalloc(sizeof(FnState));
    memset(fs, 0, sizeof *fs);
    fs->enclosing = C.fs;
    fs->type = type;
    fs->fn = function_new(C.mod);
    /* 把函数挂到外层常量表，保持可达 */
    int kidx = add_const(OBJ_VAL(fs->fn));
    if (n->str && n->len) fs->fn->name = string_copy(n->str, (size_t)n->len);
    C.fs = fs;
    fs->locals[0].name = type == FT_FUNCTION ? "" : "this";
    fs->locals[0].len = type == FT_FUNCTION ? 0 : 4;
    fs->locals[0].slot = 0;
    fs->nlocals = 1;
    fs->depth = 1;
    fs->fn->max_stack = 1;
    int nparams = 0, arity = 0;
    for (int i = 0; i < n->n; i++) {
        Node *prm = n->list[i];
        adj(1);
        add_local(prm->str, prm->len, fs->depth - 1, false, NULL);
        if (prm->flag) {
            fs->fn->variadic = true;
        } else {
            nparams++;
            if (!prm->a) arity++;
        }
    }
    fs->fn->arity = arity;
    fs->fn->nparams = nparams;
    set_pos(n);
    for (int i = 0; i < n->n; i++) {
        Node *prm = n->list[i];
        if (!prm->a) continue;
        set_pos(prm);
        emit_op(OP_DEFAULT);
        emit_byte((uint8_t)(i + 1));
        emit_byte(0xff);
        emit_byte(0xff);
        int j = here() - 2;
        expr(prm->a);
        emit_u8(OP_SET_LOCAL, i + 1);
        patch_jump(j);
    }
    ClassState *saved_cls = C.cls;
    if (n->flag) {
        expr(n->a);
        emit_op(OP_RETURN);
    } else if (n->a) {
        Node *body = n->a;
        for (int i = 0; i < body->n; i++) stmt(body->list[i]);
    }
    /* 隐式返回 */
    set_pos(n);
    if (type == FT_INIT) emit_u8(OP_GET_LOCAL, 0);
    else emit_op(OP_NIL);
    emit_op(OP_RETURN);
    C.cls = saved_cls;
    fs->fn->is_gen = fs->has_yield;
    fs->fn->max_stack += 4;
    ObjFunction *fn = fs->fn;
    C.fs = fs->enclosing;
    set_pos(n);
    emit_op(OP_CLOSURE);
    emit_byte((uint8_t)(kidx >> 8));
    emit_byte((uint8_t)kidx);
    for (int i = 0; i < fn->upvalue_count; i++) {
        emit_byte(fs->upvalues[i].is_local ? 1 : 0);
        emit_byte(fs->upvalues[i].index);
    }
    free(fs);
}

/* ---------- 语句 ---------- */

static void block_stmt(Node *n) {
    begin_scope();
    for (int i = 0; i < n->n; i++) stmt(n->list[i]);
    end_scope();
}

/* 块作为表达式：值为最后一条表达式语句的值，否则为 nil */
static void block_value(Node *n) {
    begin_scope();
    for (int i = 0; i < n->n - 1; i++) stmt(n->list[i]);
    if (n->n > 0) {
        Node *last = n->list[n->n - 1];
        if (last->kind == N_EXPR_STMT) {
            expr(last->a);
        } else if (last->kind == N_IF || last->kind == N_MATCH) {
            expr(last);
        } else {
            stmt(last);
            emit_op(OP_NIL);
        }
    } else {
        emit_op(OP_NIL);
    }
    end_scope_value();
}

static void loop_break(Loop *loop, int j) {
    if (loop->nbreaks == loop->cbreaks) {
        loop->cbreaks = loop->cbreaks ? loop->cbreaks * 2 : 4;
        loop->breaks = xrealloc(loop->breaks, sizeof(int) * (size_t)loop->cbreaks);
    }
    loop->breaks[loop->nbreaks++] = j;
}

static void assign_stmt(Node *n) {
    Node *t = n->a;
    OpCode op = OP_ADD;
    bool compound = n->op != T_EQ;
    switch (n->op) {
    case T_PLUSEQ: op = OP_ADD; break;
    case T_MINUSEQ: op = OP_SUB; break;
    case T_STAREQ: op = OP_MUL; break;
    case T_SLASHEQ: op = OP_DIV; break;
    case T_PERCENTEQ: op = OP_MOD; break;
    default: break;
    }
    if (t->kind == N_IDENT) {
        if (compound) {
            load_var(t->str, t->len, t);
            expr(n->b);
            set_pos(n);
            emit_op(op);
        } else {
            expr(n->b);
        }
        set_pos(t);
        store_var(t);
    } else if (t->kind == N_INDEX) {
        expr(t->a);
        expr(t->b);
        if (compound) {
            emit_op(OP_DUP2);
            set_pos(t);
            emit_op(OP_GET_INDEX);
            expr(n->b);
            set_pos(n);
            emit_op(op);
        } else {
            expr(n->b);
        }
        set_pos(t);
        emit_op(OP_SET_INDEX);
    } else if (t->kind == N_MEMBER) {
        int name = str_const(t->str, t->len);
        expr(t->a);
        if (compound) {
            emit_op(OP_DUP);
            set_pos(t);
            emit_u16(OP_GET_PROP, name);
            expr(n->b);
            set_pos(n);
            emit_op(op);
        } else {
            expr(n->b);
        }
        set_pos(t);
        emit_u16(OP_SET_PROP, name);
    } else {
        /* 解析阶段已报错 */
        expr(n->b);
        emit_op(OP_POP);
    }
}

static void for_stmt(Node *n) {
    FnState *fs = C.fs;
    if (n->n < 1 || !n->a || !n->b) return;
    begin_scope();
    expr(n->a);
    add_local("", 0, fs->depth - 1, false, n);
    set_pos(n->a);
    emit_op(OP_FOR_PREP);
    add_local("", 0, fs->depth - 1, false, n);
    Loop loop = {0};
    loop.enclosing = fs->loop;
    loop.start = here();
    loop.depth = fs->depth;
    loop.tryctx = fs->tryctx;
    fs->loop = &loop;
    set_pos(n->a);
    int exit_jump = emit_jump(n->n == 2 ? OP_FOR_NEXT2 : OP_FOR_NEXT);
    begin_scope();
    if (n->n == 2) {
        add_local(n->list[0]->str, n->list[0]->len, fs->depth - 2, false, n->list[0]);
        add_local(n->list[1]->str, n->list[1]->len, fs->depth - 1, false, n->list[1]);
    } else {
        add_local(n->list[0]->str, n->list[0]->len, fs->depth - 1, false, n->list[0]);
    }
    block_stmt(n->b);
    end_scope();
    set_pos(n);
    emit_loop(loop.start);
    patch_jump(exit_jump);
    for (int i = 0; i < loop.nbreaks; i++) patch_jump(loop.breaks[i]);
    free(loop.breaks);
    fs->loop = loop.enclosing;
    end_scope();
}

static void try_stmt(Node *n) {
    FnState *fs = C.fs;
    int d = fs->depth;
    TryCtx fin, cat;
    bool has_fin = n->c != NULL, has_catch = n->b != NULL;
    if (has_fin) push_try(&fin, n->c);
    if (has_catch) push_try(&cat, NULL);
    if (n->a) block_stmt(n->a);
    if (has_catch) {
        pop_try(&cat);
        int skip = emit_jump(OP_JUMP);
        bind_handlers(&cat);
        fs->depth = d;
        adj(1);
        begin_scope();
        add_local(n->str ? n->str : "", n->str ? n->len : 0, d, false, n);
        block_stmt(n->b);
        end_scope();
        patch_jump(skip);
    }
    if (has_fin) {
        pop_try(&fin);
        block_stmt(n->c);
        int end = emit_jump(OP_JUMP);
        bind_handlers(&fin);
        fs->depth = d;
        adj(1);
        begin_scope();
        add_local("", 0, d, false, n);
        block_stmt(n->c);
        emit_u8(OP_GET_LOCAL, d);
        emit_op(OP_RETHROW);
        end_scope();
        patch_jump(end);
    }
}

static void class_stmt(Node *n) {
    FnState *fs = C.fs;
    if (!n->str) return;
    int name = str_const(n->str, n->len);
    emit_u16(OP_CLASS, name);
    bool global = at_global_scope();
    int gslot = 0, lslot = 0;
    if (global) {
        gslot = declare_global(n->str, n->len, false, n);
        emit_u16(OP_DEF_GLOBAL, gslot);
    } else {
        lslot = fs->depth - 1;
        add_local(n->str, n->len, lslot, false, n);
    }
    ClassState cs;
    cs.enclosing = C.cls;
    cs.has_super = false;
    C.cls = &cs;
    begin_scope();
    if (n->a) {
        if (n->a->len == n->len && memcmp(n->a->str, n->str, (size_t)n->len) == 0)
            node_error(n->a, E0212, trf(E0212));
        expr(n->a);
        add_local("super", 5, fs->depth - 1, false, n->a);
        if (global) emit_u16(OP_GET_GLOBAL, gslot);
        else emit_u8(OP_GET_LOCAL, lslot);
        set_pos(n->a);
        emit_op(OP_INHERIT);
        cs.has_super = true;
    }
    if (global) emit_u16(OP_GET_GLOBAL, gslot);
    else emit_u8(OP_GET_LOCAL, lslot);
    for (int i = 0; i < n->n; i++) {
        Node *m = n->list[i];
        bool is_init = m->len == 4 && memcmp(m->str, "init", 4) == 0;
        function(m, is_init ? FT_INIT : FT_METHOD);
        emit_u16(OP_METHOD, str_const(m->str, m->len));
    }
    emit_op(OP_POP);
    end_scope();
    C.cls = cs.enclosing;
}

static void import_stmt(Node *n) {
    if (!n->a) return;
    const char *name = n->str;
    int len = n->len;
    char derived[128];
    if (!name) {
        /* 从路径推导模块名：取文件名并去掉扩展名 */
        const char *path = n->a->str;
        const char *base = strrchr(path, '/');
        base = base ? base + 1 : path;
        const char *dot = strrchr(base, '.');
        size_t bl = dot && dot != base ? (size_t)(dot - base) : strlen(base);
        bool ok = bl > 0 && bl < sizeof derived;
        for (size_t i = 0; ok && i < bl; i++) {
            unsigned char ch = (unsigned char)base[i];
            if (!(ch == '_' || (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch >= 0x80 ||
                  (i > 0 && ch >= '0' && ch <= '9')))
                ok = false;
        }
        if (!ok) {
            node_error(n->a, E0217, trf(E0217, path));
            return;
        }
        memcpy(derived, base, bl);
        derived[bl] = '\0';
        name = derived;
        len = (int)bl;
    }
    set_pos(n);
    emit_u16(OP_IMPORT, str_const(n->a->str, n->a->len));
    ObjString *interned = string_copy(name, (size_t)len);
    define_var(interned->chars, len, true, n);
}

static void stmt(Node *n) {
    FnState *fs = C.fs;
    set_pos(n);
#ifndef NDEBUG
    int depth_before = fs->depth;
    int locals_before = fs->nlocals;
#endif
    switch (n->kind) {
    case N_LET:
        if (!n->str) break;
        if (n->a) expr(n->a);
        else emit_op(OP_NIL);
        set_pos(n);
        define_var(n->str, n->len, n->flag, n);
        break;
    case N_FN_DECL:
        if (at_global_scope()) {
            int slot = declare_global(n->str, n->len, false, n);
            function(n->a, FT_FUNCTION);
            emit_u16(OP_DEF_GLOBAL, slot);
        } else {
            /* 先声明名字，函数体内才能递归引用自己 */
            add_local(n->str, n->len, fs->depth, false, n);
            function(n->a, FT_FUNCTION);
        }
        break;
    case N_CLASS:
        class_stmt(n);
        break;
    case N_ASSIGN:
        assign_stmt(n);
        break;
    case N_EXPR_STMT:
        expr(n->a);
        if (C.repl && at_global_scope()) emit_op(OP_ECHO);
        else emit_op(OP_POP);
        break;
    case N_IF:
        if_expr(n, false);
        break;
    case N_MATCH:
        expr(n);
        emit_op(OP_POP);
        break;
    case N_BLOCK:
        block_stmt(n);
        break;
    case N_WHILE: {
        Loop loop = {0};
        loop.enclosing = fs->loop;
        loop.start = here();
        loop.depth = fs->depth;
        loop.tryctx = fs->tryctx;
        fs->loop = &loop;
        expr(n->a);
        int exit_jump = emit_jump(OP_JUMP_IF_FALSE);
        block_stmt(n->b);
        emit_loop(loop.start);
        patch_jump(exit_jump);
        for (int i = 0; i < loop.nbreaks; i++) patch_jump(loop.breaks[i]);
        free(loop.breaks);
        fs->loop = loop.enclosing;
        break;
    }
    case N_FOR:
        for_stmt(n);
        break;
    case N_BREAK:
    case N_CONTINUE: {
        Loop *loop = fs->loop;
        if (!loop) {
            node_error(n, n->kind == N_BREAK ? E0204 : E0205, trf(n->kind == N_BREAK ? E0204 : E0205));
            break;
        }
        int d = fs->depth;
        inline_finally(loop->tryctx);
        emit_pop_n(fs->depth - loop->depth, true);
        if (n->kind == N_BREAK) loop_break(loop, emit_jump(OP_JUMP));
        else emit_loop(loop->start);
        reopen_ranges(loop->tryctx);
        fs->depth = d;
        break;
    }
    case N_RETURN: {
        if (fs->type == FT_SCRIPT) {
            node_error(n, E0206, trf(E0206));
            break;
        }
        if (fs->type == FT_INIT) {
            if (n->a) node_error(n, E0215, trf(E0215));
            emit_u8(OP_GET_LOCAL, 0);
        } else if (n->a) {
            expr(n->a);
        } else {
            emit_op(OP_NIL);
        }
        inline_finally(NULL);
        set_pos(n);
        emit_op(OP_RETURN);
        reopen_ranges(NULL);
        break;
    }
    case N_THROW:
        expr(n->a);
        set_pos(n);
        emit_op(OP_THROW);
        break;
    case N_TRY:
        try_stmt(n);
        break;
    case N_IMPORT:
        import_stmt(n);
        break;
    default:
        break;
    }
#ifndef NDEBUG
    /* 语句结束后栈深度的变化必须恰好等于新声明的局部变量数 */
    assert(C.diags->count > 0 || fs->depth - depth_before == fs->nlocals - locals_before);
#endif
}

ObjFunction *lumen_compile(const char *src, size_t len, ObjModule *mod, DiagList *diags, bool repl,
                           bool *incomplete) {
    Arena arena = {0};
    Parser parser;
    Node *root = parse_program(&parser, src, len, &arena, diags, false);
    if (incomplete) *incomplete = parser.incomplete;
    parser_free(&parser);
    if (diags->count > 0) {
        arena_free(&arena);
        return NULL;
    }

    vm.gc_disabled++;
    memset(&C, 0, sizeof C);
    C.mod = mod;
    C.diags = diags;
    C.repl = repl;
    C.line = 1;
    C.col = 1;
    /* 保存全局表状态，编译失败时回滚 */
    int saved_count = mod->count;
    uint8_t *saved_flags = xmalloc((size_t)(saved_count ? saved_count : 1));
    if (saved_count) memcpy(saved_flags, mod->flags, (size_t)saved_count);
    for (int i = 0; i < mod->count; i++) mod->flags[i] &= (uint8_t)~GF_THIS_UNIT;

    FnState *fs = xmalloc(sizeof(FnState));
    memset(fs, 0, sizeof *fs);
    fs->type = FT_SCRIPT;
    fs->fn = function_new(mod);
    fs->locals[0].name = "";
    fs->nlocals = 1;
    fs->depth = 1;
    fs->fn->max_stack = 1;
    C.fs = fs;
    for (int i = 0; i < root->n; i++) stmt(root->list[i]);
    emit_op(OP_NIL);
    emit_op(OP_RETURN);
    fs->fn->max_stack += 4;
    ObjFunction *fn = fs->fn;
    free(fs);

    /* 检查所有前向引用的全局变量都已声明 */
    for (int i = 0; i < C.npending; i++) {
        PendingRef *pr = &C.pending[i];
        if (!(mod->flags[pr->slot] & GF_DECLARED)) {
            cerror(pr->line, pr->col, pr->len, E0201, trf(E0201, mod->slot_names[pr->slot]->chars));
        }
    }
    free(C.pending);
    C.pending = NULL;
    arena_free(&arena);
    vm.gc_disabled--;
    if (diags->count > 0) {
        for (int i = saved_count; i < mod->count; i++) table_delete(&mod->names, mod->slot_names[i]);
        mod->count = saved_count;
        if (saved_count) memcpy(mod->flags, saved_flags, (size_t)saved_count);
        free(saved_flags);
        return NULL;
    }
    free(saved_flags);
    return fn;
}
