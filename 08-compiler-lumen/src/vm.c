/* 栈式字节码虚拟机：调用、闭包、类、异常、生成器、模块导入与沙箱限制 */
#include <errno.h>
#include <limits.h>
#include <math.h>
#include <time.h>

#include "lumen.h"

VM vm;

#define TICK_INTERVAL 1024
static int vm_ticks;

double now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

void limits_default(Limits *l) {
    l->max_instructions = 0;
    l->max_heap = 0;
    l->max_depth = 10000;
    l->max_output = 0;
    l->timeout_ms = 0;
    l->stack_slots = 1 << 20;
}

void limits_sandbox(Limits *l) {
    l->max_instructions = 50000000;
    l->max_heap = 64u * 1024 * 1024;
    l->max_depth = 500;
    l->max_output = 256 * 1024;
    l->timeout_ms = 3000;
    l->stack_slots = 1 << 16;
}

void vm_push(Value v) { *vm.sp++ = v; }
Value vm_pop(void) { return *--vm.sp; }

#define PUSH(v) (*vm.sp++ = (v))
#define POP() (*--vm.sp)
#define PEEK(n) (vm.sp[-1 - (n)])

void define_builtin(const char *name, Value v) {
    vm_push(v);
    ObjString *s = string_cstr(name);
    Value idx;
    if (table_get(&vm.builtin_names, s, &idx)) {
        vm.builtins[AS_INT(idx)] = v;
    } else {
        if (vm.nbuiltins == vm.cbuiltins) {
            vm.cbuiltins = vm.cbuiltins ? vm.cbuiltins * 2 : 32;
            vm.builtins = xrealloc(vm.builtins, sizeof(Value) * (size_t)vm.cbuiltins);
        }
        vm.builtins[vm.nbuiltins] = v;
        table_set(&vm.builtin_names, s, INT_VAL(vm.nbuiltins));
        vm.nbuiltins++;
    }
    vm_pop();
}

void define_method(int tm, const char *name, NativeFn fn, int min_args, int max_args) {
    ObjNative *n = native_new(fn, name, min_args, max_args);
    vm_push(OBJ_VAL(n));
    table_set(&vm.type_methods[tm], string_cstr(name), OBJ_VAL(n));
    vm_pop();
}

void vm_init(const Limits *limits, bool sandbox) {
    memset(&vm, 0, sizeof vm);
    vm.limits = *limits;
    if (vm.limits.stack_slots < 1024) vm.limits.stack_slots = 1024;
    if (vm.limits.max_depth < 8) vm.limits.max_depth = 8;
    vm.sandbox = sandbox;
    vm.stack = xmalloc(sizeof(Value) * (size_t)vm.limits.stack_slots);
    vm.sp = vm.stack;
    vm.stack_end = vm.stack + vm.limits.stack_slots;
    vm.frame_cap = 64;
    vm.frames = xmalloc(sizeof(CallFrame) * (size_t)vm.frame_cap);
    vm.next_gc = 1024 * 1024;
    vm.exc = NIL_VAL;
    vm.trace = NIL_VAL;
    vm.rng = 0x9E3779B97F4A7C15ULL;
    const char *stress = getenv("LUMEN_GC_STRESS");
    vm.gc_stress = stress && stress[0] && strcmp(stress, "0") != 0;
    table_init(&vm.strings);
    table_init(&vm.builtin_names);
    table_init(&vm.modules);
    for (int i = 0; i < TM_COUNT; i++) table_init(&vm.type_methods[i]);
    vm.gc_disabled++;
    vm.s_init = string_cstr("init");
    vm.s_message = string_cstr("message");
    vm.s_code = string_cstr("code");
    vm.s_stack = string_cstr("stack");
    vm.s_this = string_cstr("this");
    vm.s_super = string_cstr("super");
    stdlib_init();
    stdlib_ext_init();
    vm.gc_disabled--;
    vm_ticks = TICK_INTERVAL;
    if (!run_prelude()) {
        fprintf(stderr, "lumen: internal error: prelude failed\n");
        exit(70);
    }
    vm.instr_count = 0;
    vm.output_bytes = 0;
    vm.deadline = vm.limits.timeout_ms ? now_ms() + vm.limits.timeout_ms : 0;
    vm.ready = true;
}

void vm_free(void) {
    gc_free_all();
    table_free(&vm.strings);
    table_free(&vm.builtin_names);
    table_free(&vm.modules);
    for (int i = 0; i < TM_COUNT; i++) table_free(&vm.type_methods[i]);
    free(vm.stack);
    free(vm.frames);
    free(vm.builtins);
    free(vm.import_stack);
    memset(&vm, 0, sizeof vm);
}

static void emit_output(const char *s, size_t n) {
    if (n == 0) return;
    if (vm.capture) sb_append(vm.capture, s, n);
    else fwrite(s, 1, n, stdout);
}

void vm_write(const char *s, size_t n) {
    if (vm.limits.max_output && vm.output_bytes + n > vm.limits.max_output) {
        size_t room = vm.limits.max_output > vm.output_bytes ? vm.limits.max_output - vm.output_bytes : 0;
        /* 不要把一个 UTF-8 字符截成两半 */
        while (room > 0 && ((unsigned char)s[room] & 0xC0) == 0x80) room--;
        emit_output(s, room);
        vm.output_bytes = vm.limits.max_output;
        if (vm.pending_limit == 0) vm.pending_limit = E0404;
        vm_ticks = 0;
        return;
    }
    vm.output_bytes += n;
    emit_output(s, n);
}

/* ---------- 错误 ---------- */

void vm_request_tick(void) { vm_ticks = 0; }

size_t vm_print_limit(void) { return vm.limits.max_heap ? vm.limits.max_heap / 4 : (size_t)256 * 1024 * 1024; }

static bool raise_error(MsgId id, char *msg, bool fatal) {
    if (fatal) vm.fatal = true;
    vm.has_exc = true;
    if (!vm.error_class) {
        vm.exc = OBJ_VAL(string_cstr(msg));
        free(msg);
        return false;
    }
    vm.gc_disabled++;
    ObjInstance *inst = instance_new(vm.error_class);
    table_set(&inst->fields, vm.s_message, OBJ_VAL(string_cstr(msg)));
    table_set(&inst->fields, vm.s_code, OBJ_VAL(string_cstr(msg_key(id))));
    table_set(&inst->fields, vm.s_stack, NIL_VAL);
    vm.gc_disabled--;
    vm.exc = OBJ_VAL(inst);
    free(msg);
    return false;
}

bool vm_error(MsgId id, ...) {
    va_list ap;
    va_start(ap, id);
    char *msg = trfv(id, ap);
    va_end(ap);
    return raise_error(id, msg, false);
}

bool vm_fatal(MsgId id, ...) {
    va_list ap;
    va_start(ap, id);
    char *msg = trfv(id, ap);
    va_end(ap);
    return raise_error(id, msg, true);
}

void vm_clear_error(void) {
    vm.has_exc = false;
    vm.fatal = false;
    vm.exc = NIL_VAL;
    vm.trace = NIL_VAL;
    vm.pending_limit = 0;
}

int fn_line_at(ObjFunction *fn, int pc, int *col) {
    int lo = 0, hi = fn->nlines - 1, best = -1;
    while (lo <= hi) {
        int mid = (lo + hi) / 2;
        if (fn->lines[mid].pc <= pc) {
            best = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    if (best < 0) {
        if (col) *col = 0;
        return 0;
    }
    if (col) *col = fn->lines[best].col;
    return fn->lines[best].line;
}

/* 生成调用栈文本：每帧一行 "  at 函数 (文件:行:列)" */
static void capture_trace(void) {
    StrBuf sb;
    sb_init(&sb);
    int shown = 0;
    for (int i = vm.frame_count - 1; i >= 0; i--) {
        if (shown == 12 && i > 4) {
            sb_printf(&sb, "  ... (%d)\n", i - 3);
            i = 4;
            shown++;
            continue;
        }
        CallFrame *f = &vm.frames[i];
        ObjFunction *fn = f->closure->fn;
        int pc = (int)(f->ip - fn->code) - 1;
        int col = 0;
        int line = fn_line_at(fn, pc < 0 ? 0 : pc, &col);
        const char *name = fn->name ? fn->name->chars : (i == 0 || f->init_module ? "<main>" : "<fn>");
        sb_printf(&sb, "  at %s (%s:%d:%d)\n", name, fn->module && fn->module->path ? fn->module->path->chars : "?", line, col);
        shown++;
    }
    vm.gc_disabled++;
    vm.trace = OBJ_VAL(string_copy(sb.data ? sb.data : "", sb.len));
    if (IS_INSTANCE(vm.exc)) {
        ObjInstance *inst = AS_INSTANCE(vm.exc);
        Value cur;
        if (!table_get(&inst->fields, vm.s_stack, &cur) || IS_NIL(cur)) table_set(&inst->fields, vm.s_stack, vm.trace);
    }
    vm.gc_disabled--;
    sb_free(&sb);
}

const char *vm_error_code(void) {
    if (IS_INSTANCE(vm.exc)) {
        Value code;
        if (table_get(&AS_INSTANCE(vm.exc)->fields, vm.s_code, &code) && IS_STRING(code)) return AS_STRING(code)->chars;
    }
    return "E0315";
}

void vm_error_text(StrBuf *sb) {
    Value trace = vm.trace;
    if (IS_INSTANCE(vm.exc)) {
        ObjInstance *inst = AS_INSTANCE(vm.exc);
        Value code, msg, st;
        bool has_code = table_get(&inst->fields, vm.s_code, &code) && IS_STRING(code);
        bool has_msg = table_get(&inst->fields, vm.s_message, &msg);
        if (table_get(&inst->fields, vm.s_stack, &st) && IS_STRING(st)) trace = st;
        if (has_code && inst->klass == vm.error_class) {
            sb_printf(sb, "%s[%s]: ", tr(LBL_ERROR), AS_STRING(code)->chars);
            if (has_msg) value_to_sb(sb, msg, false);
        } else {
            sb_printf(sb, "%s[E0315]: ", tr(E0315));
            value_to_sb(sb, vm.exc, false);
        }
    } else {
        sb_printf(sb, "%s[E0315]: ", tr(E0315));
        value_to_sb(sb, vm.exc, false);
    }
    sb_putc(sb, '\n');
    if (IS_STRING(trace) && AS_STRING(trace)->len > 0) {
        sb_printf(sb, "%s\n", tr(LBL_TRACE));
        sb_append(sb, AS_STRING(trace)->chars, (size_t)AS_STRING(trace)->len);
    }
}

/* ---------- 上值 ---------- */

static ObjUpvalue *capture_upvalue(Value *local) {
    ObjUpvalue *prev = NULL, *u = vm.open_upvalues;
    while (u && u->location > local) {
        prev = u;
        u = u->next;
    }
    if (u && u->location == local) return u;
    ObjUpvalue *created = upvalue_new(local);
    created->next = u;
    if (prev) prev->next = created;
    else vm.open_upvalues = created;
    return created;
}

static void close_upvalues(Value *last) {
    while (vm.open_upvalues && vm.open_upvalues->location >= last) {
        ObjUpvalue *u = vm.open_upvalues;
        u->closed = *u->location;
        u->location = &u->closed;
        vm.open_upvalues = u->next;
        u->next = NULL;
    }
}

/* ---------- 算术 ---------- */

int num_arith(int op, Value a, Value b, Value *out) {
    if (IS_INT(a) && IS_INT(b)) {
        int64_t x = AS_INT(a), y = AS_INT(b), r = 0;
        switch (op) {
        case OP_ADD:
            if (__builtin_add_overflow(x, y, &r)) return E0304;
            break;
        case OP_SUB:
            if (__builtin_sub_overflow(x, y, &r)) return E0304;
            break;
        case OP_MUL:
            if (__builtin_mul_overflow(x, y, &r)) return E0304;
            break;
        case OP_DIV:
            if (y == 0) return E0303;
            if (x == INT64_MIN && y == -1) return E0304;
            r = x / y;
            break;
        case OP_MOD:
            if (y == 0) return E0303;
            r = y == -1 ? 0 : x % y;
            break;
        case OP_POW: {
            if (y < 0) {
                *out = FLOAT_VAL(pow((double)x, (double)y));
                return 0;
            }
            int64_t base = x;
            r = 1;
            while (y > 0) {
                if (y & 1) {
                    if (__builtin_mul_overflow(r, base, &r)) return E0304;
                }
                y >>= 1;
                if (y > 0 && __builtin_mul_overflow(base, base, &base)) return E0304;
            }
            break;
        }
        case OP_BAND: r = x & y; break;
        case OP_BOR: r = x | y; break;
        case OP_BXOR: r = x ^ y; break;
        case OP_SHL:
            if (y < 0 || y > 63) return E0316;
            r = (int64_t)((uint64_t)x << y);
            break;
        case OP_SHR:
            if (y < 0 || y > 63) return E0316;
            r = x < 0 ? ~(~x >> y) : x >> y;
            break;
        case OP_EQ: *out = BOOL_VAL(x == y); return 0;
        case OP_NE: *out = BOOL_VAL(x != y); return 0;
        case OP_LT: *out = BOOL_VAL(x < y); return 0;
        case OP_LE: *out = BOOL_VAL(x <= y); return 0;
        case OP_GT: *out = BOOL_VAL(x > y); return 0;
        case OP_GE: *out = BOOL_VAL(x >= y); return 0;
        default: return -1;
        }
        *out = INT_VAL(r);
        return 0;
    }
    if (!IS_NUM(a) || !IS_NUM(b)) return -1;
    double x = AS_NUM(a), y = AS_NUM(b);
    switch (op) {
    case OP_ADD: *out = FLOAT_VAL(x + y); return 0;
    case OP_SUB: *out = FLOAT_VAL(x - y); return 0;
    case OP_MUL: *out = FLOAT_VAL(x * y); return 0;
    case OP_DIV:
        if (y == 0.0) {
            /* IEEE 语义，但避免直接做浮点除零 */
            *out = FLOAT_VAL(x == 0.0 || x != x ? (double)NAN : ((x > 0) == !signbit(y) ? (double)INFINITY : -(double)INFINITY));
            return 0;
        }
        *out = FLOAT_VAL(x / y);
        return 0;
    case OP_MOD: *out = FLOAT_VAL(fmod(x, y)); return 0;
    case OP_POW: *out = FLOAT_VAL(pow(x, y)); return 0;
    case OP_EQ: *out = BOOL_VAL(x == y); return 0;
    case OP_NE: *out = BOOL_VAL(x != y); return 0;
    case OP_LT: *out = BOOL_VAL(x < y); return 0;
    case OP_LE: *out = BOOL_VAL(x <= y); return 0;
    case OP_GT: *out = BOOL_VAL(x > y); return 0;
    case OP_GE: *out = BOOL_VAL(x >= y); return 0;
    default: return -1;
    }
}

static const char *op_symbol(int op) {
    switch (op) {
    case OP_ADD: return "+";
    case OP_SUB: return "-";
    case OP_MUL: return "*";
    case OP_DIV: return "/";
    case OP_MOD: return "%";
    case OP_POW: return "**";
    case OP_BAND: return "&";
    case OP_BOR: return "|";
    case OP_BXOR: return "^";
    case OP_SHL: return "<<";
    case OP_SHR: return ">>";
    case OP_LT: return "<";
    case OP_LE: return "<=";
    case OP_GT: return ">";
    case OP_GE: return ">=";
    case OP_IN: return "in";
    case OP_IS: return "is";
    case OP_RANGE: return "..";
    default: return "?";
    }
}

/* 通用二元运算（慢路径）：栈顶两个操作数，成功后替换为结果 */
static bool binary_slow(int op) {
    Value b = PEEK(0), a = PEEK(1), out;
    int rc = num_arith(op, a, b, &out);
    if (rc == 0) {
        vm.sp--;
        vm.sp[-1] = out;
        return true;
    }
    if (rc == E0316) return vm_error(E0316, istr(AS_INT(b)));
    if (rc > 0) return vm_error((MsgId)rc);
    if (op == OP_ADD && IS_STRING(a) && IS_STRING(b)) {
        if (!mem_check((size_t)AS_STRING(a)->len + (size_t)AS_STRING(b)->len)) return false;
        ObjString *s = string_concat(AS_STRING(a), AS_STRING(b));
        vm.sp--;
        vm.sp[-1] = OBJ_VAL(s);
        return true;
    }
    if (op == OP_ADD && IS_LIST(a) && IS_LIST(b)) {
        if (!mem_check(((size_t)AS_LIST(a)->count + (size_t)AS_LIST(b)->count) * sizeof(Value))) return false;
        ObjList *l = list_new();
        ObjList *x = AS_LIST(PEEK(1)), *y = AS_LIST(PEEK(0));
        for (int i = 0; i < x->count; i++) list_append(l, x->items[i]);
        for (int i = 0; i < y->count; i++) list_append(l, y->items[i]);
        vm.sp--;
        vm.sp[-1] = OBJ_VAL(l);
        return true;
    }
    if (op == OP_MUL && ((IS_STRING(a) && IS_INT(b)) || (IS_INT(a) && IS_STRING(b)))) {
        ObjString *s = IS_STRING(a) ? AS_STRING(a) : AS_STRING(b);
        int64_t n = IS_INT(a) ? AS_INT(a) : AS_INT(b);
        if (n < 0 || s->len == 0) n = 0; /* 空串重复任意次仍是空串：不能按 n 循环 */
        if (s->len > 0 && n > (int64_t)((size_t)1 << 30) / s->len) return mem_check(((size_t)1 << 30) + 1);
        size_t total = (size_t)s->len * (size_t)n;
        if (!mem_check(total)) return false;
        char *buf = xmalloc(total + 1);
        for (int64_t i = 0; i < n; i++) memcpy(buf + (size_t)i * (size_t)s->len, s->chars, (size_t)s->len);
        ObjString *r = string_take(buf, total);
        vm.sp--;
        vm.sp[-1] = OBJ_VAL(r);
        return true;
    }
    if (op >= OP_LT && op <= OP_GE) {
        if (IS_STRING(a) && IS_STRING(b)) {
            ObjString *x = AS_STRING(a), *y = AS_STRING(b);
            int n = x->len < y->len ? x->len : y->len;
            int c = memcmp(x->chars, y->chars, (size_t)n);
            if (c == 0) c = (x->len > y->len) - (x->len < y->len);
            bool r = op == OP_LT ? c < 0 : op == OP_LE ? c <= 0 : op == OP_GT ? c > 0 : c >= 0;
            vm.sp--;
            vm.sp[-1] = BOOL_VAL(r);
            return true;
        }
        return vm_error(E0321, value_type_name(a), value_type_name(b));
    }
    return vm_error(E0301, op_symbol(op), value_type_name(a), value_type_name(b));
}

/* ---------- 调用 ---------- */

static const char *fn_display_name(ObjFunction *fn) { return fn->name ? fn->name->chars : "<fn>"; }

static bool arity_error(const char *name, int min, int max, int got) {
    char expect[48];
    if (max < 0) snprintf(expect, sizeof expect, "%d+", min);
    else if (min == max) snprintf(expect, sizeof expect, "%d", min);
    else snprintf(expect, sizeof expect, "%d-%d", min, max);
    return vm_error(E0306, name, expect, istr(got));
}

static bool gen_resume(ObjGenerator *g, int mode);

static bool call_closure(ObjClosure *cl, int argc) {
    ObjFunction *fn = cl->fn;
    if (argc < fn->arity || (argc > fn->nparams && !fn->variadic))
        return arity_error(fn_display_name(fn), fn->arity, fn->variadic ? -1 : fn->nparams, argc);
    if (vm.sp + fn->max_stack + 16 >= vm.stack_end) return vm_error(E0402, istr(vm.limits.max_depth));
    while (argc < fn->nparams) {
        PUSH(UNDEF_VAL);
        argc++;
    }
    if (fn->variadic) {
        int extra = argc - fn->nparams;
        ObjList *rest = list_new();
        for (int i = 0; i < extra; i++) list_append(rest, vm.sp[-extra + i]);
        vm.sp -= extra;
        PUSH(OBJ_VAL(rest));
        argc = fn->nparams + 1;
    }
    if (fn->is_gen) {
        /* 调用生成器函数：不执行函数体，返回挂起的生成器对象 */
        ObjGenerator *g = generator_new(cl);
        int n = argc + 1;
        g->saved_cap = fn->max_stack + 16;
        g->saved = ALLOC(Value, g->saved_cap);
        memcpy(g->saved, vm.sp - n, sizeof(Value) * (size_t)n);
        g->saved_count = n;
        g->ip = fn->code;
        vm.sp -= n;
        PUSH(OBJ_VAL(g));
        return true;
    }
    if (vm.frame_count >= vm.limits.max_depth) return vm_error(E0402, istr(vm.limits.max_depth));
    if (vm.frame_count == vm.frame_cap) {
        vm.frame_cap *= 2;
        vm.frames = xrealloc(vm.frames, sizeof(CallFrame) * (size_t)vm.frame_cap);
    }
    CallFrame *f = &vm.frames[vm.frame_count++];
    f->closure = cl;
    f->ip = fn->code;
    f->slots = vm.sp - argc - 1;
    f->gen = NULL;
    f->init_module = NULL;
    return true;
}

static bool call_native(ObjNative *n, int argc) {
    if (argc < n->min_args || (n->max_args >= 0 && argc > n->max_args))
        return arity_error(n->name, n->min_args, n->max_args, argc);
    if (vm.sp + 64 >= vm.stack_end) return vm_error(E0402, istr(vm.limits.max_depth));
    Value *base = vm.sp - argc - 1;
    Value out = NIL_VAL;
    if (!n->fn(argc, vm.sp - argc, &out)) return false;
    vm.sp = base;
    PUSH(out);
    return true;
}

static bool call_value(Value callee, int argc);

/* 调用一个方法值（接收者已在 callee 槽位） */
static bool call_method(Value m, int argc) {
    if (IS_CLOSURE(m)) return call_closure(AS_CLOSURE(m), argc);
    if (IS_NATIVE(m)) {
        ObjNative *n = AS_NATIVE(m);
        if (n->special == 1) {
            Value recv = vm.sp[-argc - 1];
            if (argc != 0) return arity_error(n->name, 0, 0, argc);
            if (!IS_GENERATOR(recv)) return vm_error(E0310, n->name, "generator");
            return gen_resume(AS_GENERATOR(recv), GM_CALL);
        }
        return call_native(n, argc);
    }
    return vm_error(E0305, value_type_name(m));
}

static bool call_value(Value callee, int argc) {
    if (IS_OBJ(callee)) {
        switch (OBJ_TYPE(callee)) {
        case OBJ_CLOSURE:
            return call_closure(AS_CLOSURE(callee), argc);
        case OBJ_NATIVE:
            return call_method(callee, argc);
        case OBJ_CLASS: {
            ObjClass *k = AS_CLASS(callee);
            ObjInstance *inst = instance_new(k);
            vm.sp[-argc - 1] = OBJ_VAL(inst);
            if (IS_CLOSURE(k->init)) return call_closure(AS_CLOSURE(k->init), argc);
            if (argc != 0) return arity_error(k->name->chars, 0, 0, argc);
            return true;
        }
        case OBJ_BOUND: {
            ObjBound *b = (ObjBound *)AS_OBJ(callee);
            vm.sp[-argc - 1] = b->receiver;
            return call_method(b->method, argc);
        }
        default:
            break;
        }
    }
    return vm_error(E0305, value_type_name(callee));
}

static int type_method_index(Value v) {
    if (!IS_OBJ(v)) return -1;
    switch (OBJ_TYPE(v)) {
    case OBJ_STRING: return TM_STRING;
    case OBJ_LIST: return TM_LIST;
    case OBJ_MAP: return TM_MAP;
    case OBJ_RANGE: return TM_RANGE;
    case OBJ_GENERATOR: return TM_GENERATOR;
    default: return -1;
    }
}

/* 读取模块导出；失败时抛错 */
static bool module_get(ObjModule *m, ObjString *name, Value *out) {
    int slot = module_slot(m, name, false);
    if (slot < 0 || !(m->flags[slot] & GF_DECLARED) || (name->len > 0 && name->chars[0] == '_' && !m->native))
        return vm_error(E0504, m->name->chars, name->chars);
    if (IS_UNDEF(m->globals[slot])) return vm_error(E0302, name->chars);
    *out = m->globals[slot];
    return true;
}

static bool invoke(ObjString *name, int argc) {
    Value recv = vm.sp[-argc - 1];
    Value v;
    if (IS_OBJ(recv)) {
        switch (OBJ_TYPE(recv)) {
        case OBJ_INSTANCE: {
            ObjInstance *inst = AS_INSTANCE(recv);
            if (table_get(&inst->fields, name, &v)) {
                vm.sp[-argc - 1] = v;
                return call_value(v, argc);
            }
            if (table_get(&inst->klass->methods, name, &v)) return call_method(v, argc);
            break;
        }
        case OBJ_MODULE:
            if (!module_get(AS_MODULE(recv), name, &v)) return false;
            vm.sp[-argc - 1] = v;
            return call_value(v, argc);
        default: {
            int tm = type_method_index(recv);
            if (tm >= 0 && table_get(&vm.type_methods[tm], name, &v)) return call_method(v, argc);
            break;
        }
        }
    }
    return vm_error(E0308, value_type_name(recv), name->chars);
}

static bool get_property(Value recv, ObjString *name, Value *out) {
    Value v;
    if (IS_OBJ(recv)) {
        switch (OBJ_TYPE(recv)) {
        case OBJ_INSTANCE: {
            ObjInstance *inst = AS_INSTANCE(recv);
            if (table_get(&inst->fields, name, out)) return true;
            if (table_get(&inst->klass->methods, name, &v)) {
                *out = OBJ_VAL(bound_new(recv, v));
                return true;
            }
            break;
        }
        case OBJ_MODULE:
            return module_get(AS_MODULE(recv), name, out);
        case OBJ_CLASS:
            if (name->len == 4 && memcmp(name->chars, "name", 4) == 0) {
                *out = OBJ_VAL(AS_CLASS(recv)->name);
                return true;
            }
            break;
        default: {
            int tm = type_method_index(recv);
            if (tm >= 0 && table_get(&vm.type_methods[tm], name, &v)) {
                *out = OBJ_VAL(bound_new(recv, v));
                return true;
            }
            break;
        }
        }
    }
    return vm_error(E0308, value_type_name(recv), name->chars);
}

/* ---------- 下标 ---------- */

/* 把区间解析为 [lo, hi) 并钳制到 [0, len]；负数从末尾算起 */
static bool slice_bounds(ObjRange *r, int64_t len, int64_t *lo, int64_t *hi) {
    if (r->step != 1) return vm_error(E0310, "slice", "range (step 1)");
    int64_t a = r->start, b = r->end;
    if (a < 0) a += len;
    if (b < 0) b += len;
    if (a < 0) a = 0;
    if (b > len) b = len;
    if (a > b) a = b;
    *lo = a;
    *hi = b;
    return true;
}

static bool get_index(Value obj, Value idx, Value *out) {
    if (IS_LIST(obj)) {
        ObjList *l = AS_LIST(obj);
        if (IS_INT(idx)) {
            int64_t i = AS_INT(idx);
            if (i < 0) i += l->count;
            if (i < 0 || i >= l->count) return vm_error(E0307, istr(AS_INT(idx)), istr(l->count));
            *out = l->items[i];
            return true;
        }
        if (IS_RANGE(idx)) {
            int64_t lo = 0, hi = 0;
            if (!slice_bounds(AS_RANGE(idx), l->count, &lo, &hi)) return false;
            ObjList *r = list_new();
            l = AS_LIST(obj);
            for (int64_t i = lo; i < hi; i++) list_append(r, l->items[i]);
            *out = OBJ_VAL(r);
            return true;
        }
    } else if (IS_STRING(obj)) {
        ObjString *s = AS_STRING(obj);
        if (IS_INT(idx)) {
            int64_t i = AS_INT(idx);
            if (i < 0) i += s->nchars;
            if (i < 0 || i >= s->nchars) return vm_error(E0307, istr(AS_INT(idx)), istr(s->nchars));
            int a = string_byte_offset(s, (int)i);
            int b = string_byte_offset(s, (int)i + 1);
            *out = OBJ_VAL(string_copy(s->chars + a, (size_t)(b - a)));
            return true;
        }
        if (IS_RANGE(idx)) {
            int64_t lo = 0, hi = 0;
            if (!slice_bounds(AS_RANGE(idx), s->nchars, &lo, &hi)) return false;
            int a = string_byte_offset(s, (int)lo);
            int b = string_byte_offset(s, (int)hi);
            *out = OBJ_VAL(string_copy(s->chars + a, (size_t)(b - a)));
            return true;
        }
    } else if (IS_MAP(obj)) {
        if (!value_hashable(idx)) return vm_error(E0313, value_type_name(idx));
        if (!map_get(AS_MAP(obj), idx, out)) *out = NIL_VAL;
        return true;
    }
    return vm_error(E0309, value_type_name(obj), value_type_name(idx));
}

static bool set_index(Value obj, Value idx, Value v) {
    if (IS_LIST(obj) && IS_INT(idx)) {
        ObjList *l = AS_LIST(obj);
        int64_t i = AS_INT(idx);
        if (i < 0) i += l->count;
        if (i < 0 || i >= l->count) return vm_error(E0307, istr(AS_INT(idx)), istr(l->count));
        l->items[i] = v;
        return true;
    }
    if (IS_MAP(obj)) {
        if (!map_set(AS_MAP(obj), idx, v)) return vm_error(E0313, value_type_name(idx));
        return true;
    }
    return vm_error(E0309, value_type_name(obj), value_type_name(idx));
}

static bool contains(Value item, Value coll, bool *out) {
    if (IS_LIST(coll)) {
        ObjList *l = AS_LIST(coll);
        *out = false;
        for (int i = 0; i < l->count; i++) {
            if (values_equal(l->items[i], item)) {
                *out = true;
                break;
            }
        }
        return true;
    }
    if (IS_MAP(coll)) {
        Value tmp;
        *out = map_get(AS_MAP(coll), item, &tmp);
        return true;
    }
    if (IS_STRING(coll) && IS_STRING(item)) {
        ObjString *h = AS_STRING(coll), *n = AS_STRING(item);
        *out = n->len == 0;
        for (int i = 0; !*out && i + n->len <= h->len; i++)
            if (memcmp(h->chars + i, n->chars, (size_t)n->len) == 0) *out = true;
        return true;
    }
    if (IS_RANGE(coll)) {
        ObjRange *r = AS_RANGE(coll);
        *out = false;
        if (!IS_NUM(item)) return true;
        if (IS_FLOAT(item)) {
            double d = AS_FLOAT(item);
            if (d != floor(d) || d < -9.2e18 || d > 9.2e18) return true;
            item = INT_VAL((int64_t)d);
        }
        int64_t x = AS_INT(item);
        if (r->step > 0) {
            if (x >= r->start && x < r->end) *out = ((uint64_t)x - (uint64_t)r->start) % (uint64_t)r->step == 0;
        } else if (r->step < 0) {
            if (x <= r->start && x > r->end)
                *out = ((uint64_t)r->start - (uint64_t)x) % ((uint64_t)0 - (uint64_t)r->step) == 0;
        }
        return true;
    }
    return vm_error(E0301, "in", value_type_name(item), value_type_name(coll));
}

/* ---------- 生成器 ---------- */

/* 恢复生成器：把保存的栈帧拷回 VM 栈顶并压入调用帧 */
static bool gen_resume(ObjGenerator *g, int mode) {
    if (g->state == GEN_RUNNING) return vm_error(E0318);
    if (g->state == GEN_DONE) {
        if (mode == GM_CALL) {
            vm.sp[-1] = NIL_VAL;
        } else {
            /* for 循环：由调用方根据返回后的帧数判断是否结束 */
            g->mode = mode;
        }
        return true;
    }
    ObjFunction *fn = g->closure->fn;
    if (vm.sp + fn->max_stack + 32 >= vm.stack_end || vm.frame_count >= vm.limits.max_depth)
        return vm_error(E0402, istr(vm.limits.max_depth));
    if (vm.frame_count == vm.frame_cap) {
        vm.frame_cap *= 2;
        vm.frames = xrealloc(vm.frames, sizeof(CallFrame) * (size_t)vm.frame_cap);
    }
    Value *base = vm.sp;
    memcpy(base, g->saved, sizeof(Value) * (size_t)g->saved_count);
    vm.sp = base + g->saved_count;
    /* 把挂起期间指向保存区的上值重新指回栈上 */
    if (g->open) {
        ObjUpvalue *tail = NULL;
        for (ObjUpvalue *u = g->open; u; u = u->next) {
            u->location = base + (u->location - g->saved);
            u->gen = NULL;
            tail = u;
        }
        tail->next = vm.open_upvalues;
        vm.open_upvalues = g->open;
        g->open = NULL;
    }
    if (g->state == GEN_SUSPENDED) PUSH(NIL_VAL); /* yield 表达式的值 */
    g->saved_count = 0;
    CallFrame *f = &vm.frames[vm.frame_count++];
    f->closure = g->closure;
    f->ip = g->ip;
    f->slots = base;
    f->gen = g;
    f->init_module = NULL;
    g->state = GEN_RUNNING;
    g->mode = mode;
    return true;
}

/* ---------- 导入 ---------- */

static void import_push(ObjModule *m) {
    if (vm.import_depth == vm.import_cap) {
        vm.import_cap = vm.import_cap ? vm.import_cap * 2 : 8;
        vm.import_stack = xrealloc(vm.import_stack, sizeof(ObjModule *) * (size_t)vm.import_cap);
    }
    vm.import_stack[vm.import_depth++] = m;
}

/* 返回 0 出错；1 已压入模块对象；2 已压入模块初始化帧 */
static int do_import(ObjString *spec, ObjModule *from) {
    if (vm.sandbox) {
        vm_error(E0420, "import");
        return 0;
    }
    StrBuf path;
    sb_init(&path);
    if (spec->len > 0 && spec->chars[0] != '/' && from && from->path) {
        const char *fp = from->path->chars;
        const char *slash = strrchr(fp, '/');
        if (slash) sb_append(&path, fp, (size_t)(slash - fp) + 1);
    }
    sb_append(&path, spec->chars, (size_t)spec->len);
    if (strlen(path.data) != path.len) {
        sb_free(&path);
        vm_error(E0501, spec->chars, "invalid path");
        return 0;
    }
    char real[PATH_MAX];
    if (!realpath(path.data, real)) {
        /* 允许省略 .lm 扩展名 */
        sb_puts(&path, ".lm");
        if (!realpath(path.data, real)) {
            path.data[path.len - 3] = '\0';
            vm_error(E0501, path.data, strerror(errno));
            sb_free(&path);
            return 0;
        }
    }
    vm.gc_disabled++;
    ObjString *key = string_cstr(real);
    Value existing;
    if (table_get(&vm.modules, key, &existing)) {
        vm.gc_disabled--;
        sb_free(&path);
        ObjModule *m = AS_MODULE(existing);
        if (m->state == 1) {
            StrBuf chain;
            sb_init(&chain);
            bool started = false;
            for (int i = 0; i < vm.import_depth; i++) {
                if (vm.import_stack[i] == m) started = true;
                if (started) {
                    sb_puts(&chain, vm.import_stack[i]->name->chars);
                    sb_puts(&chain, " -> ");
                }
            }
            sb_puts(&chain, m->name->chars);
            vm_error(E0502, chain.data);
            sb_free(&chain);
            return 0;
        }
        PUSH(existing);
        return 1;
    }
    size_t len = 0;
    char *src = read_file(real, &len);
    if (!src) {
        vm.gc_disabled--;
        vm_error(E0501, path.data, strerror(errno));
        sb_free(&path);
        return 0;
    }
    const char *base = strrchr(path.data, '/');
    base = base ? base + 1 : path.data;
    const char *dot = strrchr(base, '.');
    ObjString *name = string_copy(base, dot && dot != base ? (size_t)(dot - base) : strlen(base));
    ObjModule *m = module_new(name, string_copy(path.data, path.len));
    DiagList diags;
    diag_init(&diags);
    ObjFunction *fn = lumen_compile(src, len, m, &diags, false, NULL);
    if (!fn) {
        StrBuf detail;
        sb_init(&detail);
        sb_puts(&detail, path.data);
        sb_putc(&detail, '\n');
        diag_render(&detail, &diags, path.data, src, len);
        while (detail.len > 0 && detail.data[detail.len - 1] == '\n') detail.data[--detail.len] = '\0';
        vm.gc_disabled--;
        vm_error(E0503, detail.data);
        sb_free(&detail);
        diag_free(&diags);
        free(src);
        sb_free(&path);
        return 0;
    }
    diag_free(&diags);
    free(src);
    sb_free(&path);
    ObjClosure *cl = closure_new(fn);
    table_set(&vm.modules, key, OBJ_VAL(m));
    m->state = 1;
    PUSH(OBJ_VAL(cl));
    vm.gc_disabled--;
    if (!call_closure(cl, 0)) {
        table_delete(&vm.modules, key);
        return 0;
    }
    vm.frames[vm.frame_count - 1].init_module = m;
    import_push(m);
    return 2;
}

static void import_failed(ObjModule *m) {
    /* 模块初始化抛出异常：从注册表移除，下次导入会重新执行 */
    for (int i = 0; i < vm.modules.cap; i++) {
        TEntry *e = &vm.modules.entries[i];
        if (e->key && IS_MODULE(e->value) && AS_MODULE(e->value) == m) {
            table_delete(&vm.modules, e->key);
            break;
        }
    }
    if (vm.import_depth > 0) vm.import_depth--;
}

/* ---------- 异常展开 ---------- */

/* 在调用栈中寻找处理器。找到则恢复现场并返回 true；否则把栈展开到 base 帧并返回 false */
static bool unwind(int base, Value *base_sp) {
    Value exc = vm.exc;
    while (vm.frame_count > base) {
        CallFrame *f = &vm.frames[vm.frame_count - 1];
        ObjFunction *fn = f->closure->fn;
        if (!vm.fatal) {
            int pc = (int)(f->ip - fn->code) - 1;
            Handler *best = NULL;
            for (int i = 0; i < fn->nhandlers; i++) {
                Handler *h = &fn->handlers[i];
                if (pc >= h->start && pc < h->end && (!best || h->level > best->level)) best = h;
            }
            if (best) {
                Value *target = f->slots + best->depth;
                close_upvalues(target);
                vm.sp = target;
                PUSH(exc);
                f->ip = fn->code + best->handler;
                vm.has_exc = false;
                vm.exc = NIL_VAL;
                return true;
            }
        }
        close_upvalues(f->slots);
        if (f->gen) {
            f->gen->state = GEN_DONE;
            f->gen->saved_count = 0;
        }
        if (f->init_module) import_failed(f->init_module);
        vm.sp = f->slots;
        vm.frame_count--;
    }
    if (base_sp) vm.sp = base_sp;
    return false;
}

/* ---------- 解释循环 ---------- */

static bool tick(void) {
    vm.instr_count += TICK_INTERVAL;
    vm_ticks = TICK_INTERVAL;
    if (vm.pending_limit) {
        MsgId id = vm.pending_limit;
        vm.pending_limit = 0;
        if (id == E0404) return vm_fatal(E0404, istr((long long)vm.limits.max_output));
        return vm_fatal(E0403, istr((long long)vm.limits.max_heap));
    }
    if (vm.limits.max_instructions && vm.instr_count > vm.limits.max_instructions)
        return vm_fatal(E0401, istr((long long)vm.limits.max_instructions));
    if (vm.deadline != 0 && now_ms() > vm.deadline) return vm_fatal(E0405, istr(vm.limits.timeout_ms));
    return true;
}

#define READ_BYTE() (*ip++)
#define READ_U16() (ip += 2, (uint16_t)((ip[-2] << 8) | ip[-1]))
#define CONST_AT(i) (frame->closure->fn->consts[i])
#define RELOAD()                                \
    do {                                        \
        frame = &vm.frames[vm.frame_count - 1]; \
        ip = frame->ip;                         \
        slots = frame->slots;                   \
    } while (0)
#define FAIL() goto error
#define ARITH_FAST(OPC, BUILTIN, OPER)                                    \
    do {                                                                  \
        Value b_ = PEEK(0), a_ = PEEK(1);                                 \
        if (IS_INT(a_) && IS_INT(b_)) {                                   \
            int64_t r_;                                                   \
            if (BUILTIN(AS_INT(a_), AS_INT(b_), &r_)) {                   \
                vm_error(E0304);                                          \
                FAIL();                                                   \
            }                                                             \
            vm.sp--;                                                      \
            vm.sp[-1] = INT_VAL(r_);                                      \
        } else if (IS_FLOAT(a_) && IS_FLOAT(b_)) {                        \
            vm.sp--;                                                      \
            vm.sp[-1] = FLOAT_VAL(AS_FLOAT(a_) OPER AS_FLOAT(b_));        \
        } else if (!binary_slow(OPC)) {                                   \
            FAIL();                                                       \
        }                                                                 \
    } while (0)
#define COMPARE_FAST(OPC, CMP)                             \
    do {                                                   \
        Value b_ = PEEK(0), a_ = PEEK(1);                  \
        if (IS_INT(a_) && IS_INT(b_)) {                    \
            vm.sp--;                                       \
            vm.sp[-1] = BOOL_VAL(AS_INT(a_) CMP AS_INT(b_)); \
        } else if (!binary_slow(OPC)) {                    \
            FAIL();                                        \
        }                                                  \
    } while (0)

/* 运行直到帧数回落到 base；成功时结果在栈顶 */
static bool run(int base, Value *base_sp) {
    CallFrame *frame;
    uint8_t *ip;
    Value *slots;
    RELOAD();
    for (;;) {
        if (--vm_ticks <= 0) {
            frame->ip = ip;
            if (!tick()) goto error_saved;
        }
        uint8_t op = READ_BYTE();
        switch (op) {
        case OP_CONST: {
            int k = READ_U16();
            PUSH(CONST_AT(k));
            break;
        }
        case OP_CONST24: {
            int k = (ip[0] << 16) | (ip[1] << 8) | ip[2];
            ip += 3;
            PUSH(CONST_AT(k));
            break;
        }
        case OP_INT64:
        case OP_FLOAT64: {
            uint64_t bits = 0;
            for (int i = 0; i < 8; i++) bits = (bits << 8) | ip[i];
            ip += 8;
            if (op == OP_INT64) {
                PUSH(INT_VAL((int64_t)bits));
            } else {
                double d;
                memcpy(&d, &bits, sizeof d);
                PUSH(FLOAT_VAL(d));
            }
            break;
        }
        case OP_NIL: PUSH(NIL_VAL); break;
        case OP_TRUE: PUSH(BOOL_VAL(true)); break;
        case OP_FALSE: PUSH(BOOL_VAL(false)); break;
        case OP_INT8: PUSH(INT_VAL((int8_t)READ_BYTE())); break;
        case OP_POP: vm.sp--; break;
        case OP_POPN: vm.sp -= READ_BYTE(); break;
        case OP_UNWIND: {
            int n = READ_BYTE();
            close_upvalues(vm.sp - n);
            vm.sp -= n;
            break;
        }
        case OP_SLIDE: {
            int n = READ_BYTE();
            Value top = PEEK(0);
            close_upvalues(vm.sp - n - 1);
            vm.sp -= n;
            vm.sp[-1] = top;
            break;
        }
        case OP_DUP: {
            Value v = PEEK(0);
            PUSH(v);
            break;
        }
        case OP_DUP2: {
            Value a = PEEK(1), b = PEEK(0);
            PUSH(a);
            PUSH(b);
            break;
        }
        case OP_GET_LOCAL: PUSH(slots[READ_BYTE()]); break;
        case OP_SET_LOCAL: slots[READ_BYTE()] = POP(); break;
        case OP_GET_UPVALUE: PUSH(*frame->closure->upvalues[READ_BYTE()]->location); break;
        case OP_SET_UPVALUE: *frame->closure->upvalues[READ_BYTE()]->location = POP(); break;
        case OP_GET_GLOBAL: {
            int slot = READ_U16();
            ObjModule *m = frame->closure->fn->module;
            Value v = m->globals[slot];
            if (IS_UNDEF(v)) {
                vm_error(E0302, m->slot_names[slot]->chars);
                FAIL();
            }
            PUSH(v);
            break;
        }
        case OP_SET_GLOBAL: {
            int slot = READ_U16();
            ObjModule *m = frame->closure->fn->module;
            if (IS_UNDEF(m->globals[slot])) {
                vm_error(E0302, m->slot_names[slot]->chars);
                FAIL();
            }
            m->globals[slot] = POP();
            break;
        }
        case OP_DEF_GLOBAL: {
            int slot = READ_U16();
            frame->closure->fn->module->globals[slot] = POP();
            break;
        }
        case OP_GET_BUILTIN: PUSH(vm.builtins[READ_U16()]); break;
        case OP_ADD: ARITH_FAST(OP_ADD, __builtin_add_overflow, +); break;
        case OP_SUB: ARITH_FAST(OP_SUB, __builtin_sub_overflow, -); break;
        case OP_MUL: ARITH_FAST(OP_MUL, __builtin_mul_overflow, *); break;
        case OP_DIV:
        case OP_MOD:
        case OP_POW:
        case OP_BAND:
        case OP_BOR:
        case OP_BXOR:
        case OP_SHL:
        case OP_SHR:
            if (!binary_slow(op)) FAIL();
            break;
        case OP_EQ: {
            bool r = values_equal(PEEK(1), PEEK(0));
            vm.sp--;
            vm.sp[-1] = BOOL_VAL(r);
            break;
        }
        case OP_NE: {
            bool r = !values_equal(PEEK(1), PEEK(0));
            vm.sp--;
            vm.sp[-1] = BOOL_VAL(r);
            break;
        }
        case OP_LT: COMPARE_FAST(OP_LT, <); break;
        case OP_LE: COMPARE_FAST(OP_LE, <=); break;
        case OP_GT: COMPARE_FAST(OP_GT, >); break;
        case OP_GE: COMPARE_FAST(OP_GE, >=); break;
        case OP_IN: {
            bool r = false;
            if (!contains(PEEK(1), PEEK(0), &r)) FAIL();
            vm.sp--;
            vm.sp[-1] = BOOL_VAL(r);
            break;
        }
        case OP_IS: {
            Value k = PEEK(0), v = PEEK(1);
            if (!IS_CLASS(k)) {
                vm_error(E0301, "is", value_type_name(v), value_type_name(k));
                FAIL();
            }
            bool r = IS_INSTANCE(v) && class_is_subclass(AS_INSTANCE(v)->klass, AS_CLASS(k));
            vm.sp--;
            vm.sp[-1] = BOOL_VAL(r);
            break;
        }
        case OP_NEG: {
            Value v = PEEK(0);
            if (IS_INT(v)) {
                if (AS_INT(v) == INT64_MIN) {
                    vm_error(E0304);
                    FAIL();
                }
                vm.sp[-1] = INT_VAL(-AS_INT(v));
            } else if (IS_FLOAT(v)) {
                vm.sp[-1] = FLOAT_VAL(-AS_FLOAT(v));
            } else {
                vm_error(E0320, "-", value_type_name(v));
                FAIL();
            }
            break;
        }
        case OP_NOT:
            vm.sp[-1] = BOOL_VAL(!value_truthy(PEEK(0)));
            break;
        case OP_BNOT: {
            Value v = PEEK(0);
            if (!IS_INT(v)) {
                vm_error(E0320, "~", value_type_name(v));
                FAIL();
            }
            vm.sp[-1] = INT_VAL(~AS_INT(v));
            break;
        }
        case OP_JUMP: {
            int off = READ_U16();
            ip += off;
            break;
        }
        case OP_JUMP_IF_FALSE: {
            int off = READ_U16();
            if (!value_truthy(POP())) ip += off;
            break;
        }
        case OP_JUMP_IF_TRUE: {
            int off = READ_U16();
            if (value_truthy(POP())) ip += off;
            break;
        }
        case OP_JUMP_IF_FALSE_KEEP: {
            int off = READ_U16();
            if (!value_truthy(PEEK(0))) ip += off;
            break;
        }
        case OP_JUMP_IF_TRUE_KEEP: {
            int off = READ_U16();
            if (value_truthy(PEEK(0))) ip += off;
            break;
        }
        case OP_JUMP_IF_NOT_NIL_KEEP: {
            int off = READ_U16();
            if (!IS_NIL(PEEK(0))) ip += off;
            break;
        }
        case OP_LOOP: {
            int off = READ_U16();
            ip -= off;
            break;
        }
        case OP_DEFAULT: {
            int slot = READ_BYTE();
            int off = READ_U16();
            if (!IS_UNDEF(slots[slot])) ip += off;
            break;
        }
        case OP_CALL: {
            int argc = READ_BYTE();
            frame->ip = ip;
            if (!call_value(PEEK(argc), argc)) goto error_saved;
            RELOAD();
            break;
        }
        case OP_CALL_SPREAD:
        case OP_INVOKE_SPREAD: {
            ObjString *name = op == OP_INVOKE_SPREAD ? AS_STRING(CONST_AT(READ_U16())) : NULL;
            frame->ip = ip;
            ObjList *args = AS_LIST(PEEK(0));
            int n = args->count;
            if (vm.sp + n + 16 >= vm.stack_end) {
                vm_error(E0402, istr(vm.limits.max_depth));
                goto error_saved;
            }
            /* 列表仍在原槽位上保持可达，直到参数全部拷到栈上 */
            vm.sp--;
            Value *dst = vm.sp;
            vm.sp += n;
            if (n > 0) memmove(dst, args->items, sizeof(Value) * (size_t)n);
            if (name ? !invoke(name, n) : !call_value(PEEK(n), n)) goto error_saved;
            RELOAD();
            break;
        }
        case OP_INVOKE: {
            ObjString *name = AS_STRING(CONST_AT(READ_U16()));
            int argc = READ_BYTE();
            frame->ip = ip;
            if (!invoke(name, argc)) goto error_saved;
            RELOAD();
            break;
        }
        case OP_SUPER_INVOKE: {
            ObjString *name = AS_STRING(CONST_AT(READ_U16()));
            int argc = READ_BYTE();
            frame->ip = ip;
            Value sup = POP();
            Value m;
            if (!IS_CLASS(sup) || !table_get(&AS_CLASS(sup)->methods, name, &m)) {
                vm_error(E0308, IS_CLASS(sup) ? AS_CLASS(sup)->name->chars : value_type_name(sup), name->chars);
                goto error_saved;
            }
            if (!call_method(m, argc)) goto error_saved;
            RELOAD();
            break;
        }
        case OP_GET_PROP: {
            ObjString *name = AS_STRING(CONST_AT(READ_U16()));
            Value out;
            if (!get_property(PEEK(0), name, &out)) FAIL();
            vm.sp[-1] = out;
            break;
        }
        case OP_SET_PROP: {
            ObjString *name = AS_STRING(CONST_AT(READ_U16()));
            Value obj = PEEK(1);
            if (!IS_INSTANCE(obj)) {
                vm_error(E0319, value_type_name(obj), name->chars);
                FAIL();
            }
            table_set(&AS_INSTANCE(obj)->fields, name, PEEK(0));
            vm.sp -= 2;
            break;
        }
        case OP_GET_INDEX: {
            Value out;
            if (!get_index(PEEK(1), PEEK(0), &out)) FAIL();
            vm.sp--;
            vm.sp[-1] = out;
            break;
        }
        case OP_SET_INDEX:
            if (!set_index(PEEK(2), PEEK(1), PEEK(0))) FAIL();
            vm.sp -= 3;
            break;
        case OP_GET_SUPER: {
            ObjString *name = AS_STRING(CONST_AT(READ_U16()));
            Value sup = POP();
            Value m;
            if (!IS_CLASS(sup) || !table_get(&AS_CLASS(sup)->methods, name, &m)) {
                vm_error(E0308, IS_CLASS(sup) ? AS_CLASS(sup)->name->chars : value_type_name(sup), name->chars);
                FAIL();
            }
            ObjBound *b = bound_new(PEEK(0), m);
            vm.sp[-1] = OBJ_VAL(b);
            break;
        }
        case OP_LIST: {
            int n = READ_U16();
            ObjList *l = list_new();
            for (int i = 0; i < n; i++) list_append(l, vm.sp[-n + i]);
            vm.sp -= n;
            PUSH(OBJ_VAL(l));
            break;
        }
        case OP_MAP: {
            int n = READ_U16();
            ObjMap *m = map_new();
            Value *kv = vm.sp - 2 * n;
            for (int i = 0; i < n; i++) {
                if (!map_set(m, kv[2 * i], kv[2 * i + 1])) {
                    vm_error(E0313, value_type_name(kv[2 * i]));
                    FAIL();
                }
            }
            vm.sp -= 2 * n;
            PUSH(OBJ_VAL(m));
            break;
        }
        case OP_LIST_APPEND:
            list_append(AS_LIST(PEEK(1)), PEEK(0));
            vm.sp--;
            break;
        case OP_LIST_EXTEND: {
            ObjList *l = AS_LIST(PEEK(1));
            Value src = PEEK(0);
            if (IS_LIST(src)) {
                ObjList *s = AS_LIST(src);
                int n = s->count;
                for (int i = 0; i < n; i++) list_append(l, s->items[i]);
            } else if (IS_RANGE(src)) {
                ObjRange *r = AS_RANGE(src);
                int64_t n = range_len(r);
                if (!mem_check((size_t)(n > (1 << 28) ? (1 << 28) : n) * sizeof(Value) * 4)) FAIL();
                for (int64_t i = 0; i < n; i++) list_append(l, INT_VAL(r->start + i * r->step));
            } else if (IS_MAP(src)) {
                ObjMap *m = AS_MAP(src);
                for (int i = 0; i < m->used; i++)
                    if (!IS_UNDEF(m->entries[i].key)) list_append(l, m->entries[i].key);
            } else if (IS_STRING(src)) {
                ObjString *s = AS_STRING(src);
                int i = 0;
                while (i < s->len) {
                    int j = i + 1;
                    while (j < s->len && ((unsigned char)s->chars[j] & 0xC0) == 0x80) j++;
                    ObjString *ch = string_copy(s->chars + i, (size_t)(j - i));
                    list_append(AS_LIST(PEEK(1)), OBJ_VAL(ch));
                    s = AS_STRING(PEEK(0));
                    i = j;
                }
            } else {
                vm_error(E0311, value_type_name(src));
                FAIL();
            }
            vm.sp--;
            break;
        }
        case OP_RANGE: {
            int inclusive = READ_BYTE();
            Value b = PEEK(0), a = PEEK(1);
            if (!IS_INT(a) || !IS_INT(b)) {
                vm_error(E0301, "..", value_type_name(a), value_type_name(b));
                FAIL();
            }
            int64_t end = AS_INT(b);
            if (inclusive) {
                if (end == INT64_MAX) {
                    vm_error(E0304);
                    FAIL();
                }
                end++;
            }
            ObjRange *r = range_new(AS_INT(a), end, 1);
            vm.sp--;
            vm.sp[-1] = OBJ_VAL(r);
            break;
        }
        case OP_STR: {
            int n = READ_BYTE();
            StrBuf sb;
            sb_init(&sb);
            for (int i = 0; i < n; i++) value_to_sb(&sb, vm.sp[-n + i], false);
            if (!mem_check(sb.len)) {
                sb_free(&sb);
                FAIL();
            }
            ObjString *s = string_copy(sb.data ? sb.data : "", sb.len);
            sb_free(&sb);
            vm.sp -= n;
            PUSH(OBJ_VAL(s));
            break;
        }
        case OP_CLOSURE: {
            ObjFunction *fn = (ObjFunction *)AS_OBJ(CONST_AT(READ_U16()));
            ObjClosure *cl = closure_new(fn);
            PUSH(OBJ_VAL(cl));
            for (int i = 0; i < cl->upvalue_count; i++) {
                int is_local = READ_BYTE();
                int index = READ_BYTE();
                cl->upvalues[i] = is_local ? capture_upvalue(slots + index) : frame->closure->upvalues[index];
            }
            break;
        }
        case OP_RETURN: {
            Value result = POP();
            close_upvalues(slots);
            ObjGenerator *g = frame->gen;
            ObjModule *im = frame->init_module;
            vm.sp = slots;
            vm.frame_count--;
            if (g) {
                g->state = GEN_DONE;
                g->saved_count = 0;
                if (g->mode == GM_CALL) {
                    vm.sp[-1] = NIL_VAL;
                } else {
                    if (g->mode == GM_FOR2) vm.sp--;
                    vm.frames[vm.frame_count - 1].ip = g->for_exit;
                }
            } else if (im) {
                im->state = 2;
                if (vm.import_depth > 0) vm.import_depth--;
                PUSH(OBJ_VAL(im));
            } else {
                PUSH(result);
            }
            if (vm.frame_count == base) return true;
            RELOAD();
            break;
        }
        case OP_YIELD: {
            ObjGenerator *g = frame->gen;
            Value v = POP();
            int n = (int)(vm.sp - slots);
            if (!g || n > g->saved_cap) {
                vm_error(E0318);
                FAIL();
            }
            memcpy(g->saved, slots, sizeof(Value) * (size_t)n);
            g->saved_count = n;
            /* 把仍然打开的上值改指向保存区 */
            ObjUpvalue *head = NULL, *tail = NULL;
            while (vm.open_upvalues && vm.open_upvalues->location >= slots) {
                ObjUpvalue *u = vm.open_upvalues;
                vm.open_upvalues = u->next;
                u->location = g->saved + (u->location - slots);
                u->gen = g;
                u->next = NULL;
                if (tail) tail->next = u;
                else head = u;
                tail = u;
            }
            g->open = head;
            g->ip = ip;
            g->state = GEN_SUSPENDED;
            vm.sp = slots;
            vm.frame_count--;
            if (g->mode == GM_CALL) vm.sp[-1] = v;
            else PUSH(v);
            if (vm.frame_count == base) return true;
            RELOAD();
            break;
        }
        case OP_CLASS: {
            ObjClass *k = class_new(AS_STRING(CONST_AT(READ_U16())));
            PUSH(OBJ_VAL(k));
            break;
        }
        case OP_INHERIT: {
            Value sup = PEEK(1);
            ObjClass *k = AS_CLASS(PEEK(0));
            if (!IS_CLASS(sup)) {
                vm_error(E0314, value_type_name(sup));
                FAIL();
            }
            k->super = AS_CLASS(sup);
            table_add_all(&AS_CLASS(sup)->methods, &k->methods);
            k->init = AS_CLASS(sup)->init;
            vm.sp--;
            break;
        }
        case OP_METHOD: {
            ObjString *name = AS_STRING(CONST_AT(READ_U16()));
            ObjClass *k = AS_CLASS(PEEK(1));
            table_set(&k->methods, name, PEEK(0));
            if (name == vm.s_init) k->init = PEEK(0);
            vm.sp--;
            break;
        }
        case OP_THROW:
            vm.exc = POP();
            vm.has_exc = true;
            FAIL();
        case OP_RETHROW:
            vm.exc = POP();
            vm.has_exc = true;
            frame->ip = ip;
            goto rethrow;
        case OP_FOR_PREP: {
            Value it = PEEK(0);
            if (!(IS_LIST(it) || IS_MAP(it) || IS_STRING(it) || IS_RANGE(it) || IS_GENERATOR(it))) {
                vm_error(E0311, value_type_name(it));
                FAIL();
            }
            PUSH(INT_VAL(0));
            break;
        }
        case OP_FOR_NEXT:
        case OP_FOR_NEXT2: {
            int off = READ_U16();
            bool two = op == OP_FOR_NEXT2;
            Value it = PEEK(1);
            int64_t i = AS_INT(PEEK(0));
            switch (OBJ_TYPE(it)) {
            case OBJ_LIST: {
                ObjList *l = AS_LIST(it);
                if (i >= l->count) {
                    ip += off;
                    break;
                }
                vm.sp[-1] = INT_VAL(i + 1);
                if (two) PUSH(INT_VAL(i));
                PUSH(l->items[i]);
                break;
            }
            case OBJ_RANGE: {
                ObjRange *r = AS_RANGE(it);
                if (i >= range_len(r)) {
                    ip += off;
                    break;
                }
                vm.sp[-1] = INT_VAL(i + 1);
                if (two) PUSH(INT_VAL(i));
                PUSH(INT_VAL((int64_t)((uint64_t)r->start + (uint64_t)i * (uint64_t)r->step)));
                break;
            }
            case OBJ_MAP: {
                ObjMap *m = AS_MAP(it);
                while (i < m->used && IS_UNDEF(m->entries[i].key)) i++;
                if (i >= m->used) {
                    ip += off;
                    break;
                }
                vm.sp[-1] = INT_VAL(i + 1);
                PUSH(m->entries[i].key);
                if (two) PUSH(m->entries[i].value);
                break;
            }
            case OBJ_STRING: {
                ObjString *s = AS_STRING(it);
                if (i >= s->len) {
                    ip += off;
                    break;
                }
                int j = (int)i + 1;
                while (j < s->len && ((unsigned char)s->chars[j] & 0xC0) == 0x80) j++;
                ObjString *ch = string_copy(s->chars + i, (size_t)(j - (int)i));
                s = AS_STRING(PEEK(1));
                vm.sp[-1] = INT_VAL(j);
                if (two) PUSH(INT_VAL(s->nchars == s->len ? i : utf8_count(s->chars, (size_t)i)));
                PUSH(OBJ_VAL(ch));
                break;
            }
            default: {
                ObjGenerator *g = AS_GENERATOR(it);
                frame->ip = ip;
                if (g->state == GEN_DONE) {
                    ip += off;
                    break;
                }
                g->for_exit = ip + off;
                if (two) {
                    vm.sp[-1] = INT_VAL(i + 1);
                    PUSH(INT_VAL(i));
                }
                if (!gen_resume(g, two ? GM_FOR2 : GM_FOR1)) goto error_saved;
                RELOAD();
                break;
            }
            }
            break;
        }
        case OP_IMPORT: {
            ObjString *spec = AS_STRING(CONST_AT(READ_U16()));
            frame->ip = ip;
            int rc = do_import(spec, frame->closure->fn->module);
            if (rc == 0) goto error_saved;
            if (rc == 2) RELOAD();
            break;
        }
        case OP_IS_LIST_LEN: {
            int n = READ_BYTE();
            int at_least = READ_BYTE();
            Value v = PEEK(0);
            bool ok = IS_LIST(v) && (at_least ? AS_LIST(v)->count >= n : AS_LIST(v)->count == n);
            PUSH(BOOL_VAL(ok));
            break;
        }
        case OP_LIST_REST: {
            int n = READ_BYTE();
            ObjList *r = list_new();
            ObjList *l = AS_LIST(PEEK(0));
            for (int i = n; i < l->count; i++) list_append(r, l->items[i]);
            vm.sp[-1] = OBJ_VAL(r);
            break;
        }
        case OP_MAP_HAS: {
            int k = READ_U16();
            Value v = PEEK(0);
            Value tmp;
            bool ok = IS_MAP(v) && (k == 0xffff || map_get(AS_MAP(v), CONST_AT(k), &tmp));
            PUSH(BOOL_VAL(ok));
            break;
        }
        case OP_MATCH_FAIL: {
            StrBuf sb;
            sb_init(&sb);
            value_to_sb(&sb, PEEK(0), true);
            if (sb.len > 60) {
                size_t cut = 60;
                while (cut > 0 && ((unsigned char)sb.data[cut] & 0xC0) == 0x80) cut--;
                sb.data[cut] = '\0';
                sb.len = cut;
                sb_puts(&sb, "...");
            }
            vm_error(E0312, sb.data);
            sb_free(&sb);
            FAIL();
        }
        case OP_ECHO: {
            Value v = PEEK(0);
            if (!IS_NIL(v)) {
                StrBuf sb;
                sb_init(&sb);
                value_to_sb(&sb, v, true);
                sb_putc(&sb, '\n');
                vm_write(sb.data, sb.len);
                sb_free(&sb);
            }
            vm.sp--;
            break;
        }
        default:
            vm_error(E0305, "bytecode");
            FAIL();
        }
        continue;

    error:
        frame->ip = ip;
    error_saved:
        capture_trace();
    rethrow:
        if (!unwind(base, base_sp)) return false;
        RELOAD();
    }
}

bool vm_call_host(Value callee, int argc, Value *out) {
    int base = vm.frame_count;
    Value *base_sp = vm.sp - argc - 1;
    if (!call_value(callee, argc)) {
        capture_trace();
        vm.sp = base_sp;
        return false;
    }
    if (vm.frame_count > base) {
        if (!run(base, base_sp)) return false;
    }
    *out = POP();
    vm.sp = base_sp;
    return true;
}

RunStatus vm_run_source(ObjModule *mod, const char *src, size_t len, DiagList *diags, bool repl, bool *incomplete) {
    vm.gc_disabled++;
    ObjFunction *fn = lumen_compile(src, len, mod, diags, repl, incomplete);
    if (!fn) {
        vm.gc_disabled--;
        return RUN_COMPILE_ERROR;
    }
    ObjClosure *cl = closure_new(fn);
    vm_push(OBJ_VAL(cl));
    vm.gc_disabled--;
    Value out;
    if (!vm_call_host(OBJ_VAL(cl), 0, &out)) return RUN_RUNTIME_ERROR;
    return RUN_OK;
}
