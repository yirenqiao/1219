/* 对象、字符串驻留、哈希表、值的比较与打印 */
#include <math.h>

#include "lumen.h"

/* ---------- 字符串键哈希表 ---------- */

void table_init(Table *t) {
    t->count = t->cap = 0;
    t->entries = NULL;
}

void table_free(Table *t) {
    FREE_ARRAY(TEntry, t->entries, t->cap);
    table_init(t);
}

static TEntry *table_find(TEntry *entries, int cap, ObjString *key) {
    uint32_t i = key->hash & (uint32_t)(cap - 1);
    TEntry *tomb = NULL;
    for (;;) {
        TEntry *e = &entries[i];
        if (e->key == NULL) {
            if (IS_NIL(e->value)) return tomb ? tomb : e;
            if (!tomb) tomb = e;
        } else if (e->key == key) {
            return e;
        }
        i = (i + 1) & (uint32_t)(cap - 1);
    }
}

bool table_get(Table *t, ObjString *key, Value *out) {
    if (t->count == 0) return false;
    TEntry *e = table_find(t->entries, t->cap, key);
    if (!e->key) return false;
    *out = e->value;
    return true;
}

static void table_grow(Table *t, int cap) {
    TEntry *entries = ALLOC(TEntry, cap);
    for (int i = 0; i < cap; i++) {
        entries[i].key = NULL;
        entries[i].value = NIL_VAL;
    }
    int count = 0;
    for (int i = 0; i < t->cap; i++) {
        TEntry *e = &t->entries[i];
        if (!e->key) continue;
        TEntry *d = table_find(entries, cap, e->key);
        d->key = e->key;
        d->value = e->value;
        count++;
    }
    FREE_ARRAY(TEntry, t->entries, t->cap);
    t->entries = entries;
    t->cap = cap;
    t->count = count;
}

bool table_set(Table *t, ObjString *key, Value v) {
    if ((t->count + 1) * 4 > t->cap * 3) table_grow(t, t->cap < 8 ? 8 : t->cap * 2);
    TEntry *e = table_find(t->entries, t->cap, key);
    bool is_new = e->key == NULL;
    if (is_new && IS_NIL(e->value)) t->count++;
    e->key = key;
    e->value = v;
    return is_new;
}

bool table_delete(Table *t, ObjString *key) {
    if (t->count == 0) return false;
    TEntry *e = table_find(t->entries, t->cap, key);
    if (!e->key) return false;
    e->key = NULL;
    e->value = BOOL_VAL(true); /* 墓碑 */
    return true;
}

void table_add_all(Table *from, Table *to) {
    for (int i = 0; i < from->cap; i++) {
        TEntry *e = &from->entries[i];
        if (e->key) table_set(to, e->key, e->value);
    }
}

ObjString *table_find_string(Table *t, const char *chars, size_t len, uint32_t hash) {
    if (t->count == 0) return NULL;
    uint32_t i = hash & (uint32_t)(t->cap - 1);
    for (;;) {
        TEntry *e = &t->entries[i];
        if (e->key == NULL) {
            if (IS_NIL(e->value)) return NULL;
        } else if (e->key->hash == hash && (size_t)e->key->len == len && memcmp(e->key->chars, chars, len) == 0) {
            return e->key;
        }
        i = (i + 1) & (uint32_t)(t->cap - 1);
    }
}

/* ---------- 字符串 ---------- */

/* 一次处理 8 个字节的哈希；只在进程内使用，不要求跨平台一致 */
static uint32_t hash_bytes(const char *s, size_t n) {
    uint64_t h = 0x9E3779B97F4A7C15ULL ^ (uint64_t)n;
    while (n >= 8) {
        uint64_t w;
        memcpy(&w, s, 8);
        h = (h ^ w) * 0xff51afd7ed558ccdULL;
        h ^= h >> 32;
        s += 8;
        n -= 8;
    }
    uint64_t tail = 0;
    if (n) memcpy(&tail, s, n);
    h = (h ^ tail) * 0xc4ceb9fe1a85ec53ULL;
    h ^= h >> 29;
    return (uint32_t)(h ^ (h >> 32));
}

ObjString *string_copy(const char *chars, size_t len) {
    uint32_t hash = hash_bytes(chars, len);
    ObjString *s = table_find_string(&vm.strings, chars, len, hash);
    if (s) return s;
    s = (ObjString *)alloc_obj(sizeof(ObjString) + len + 1, OBJ_STRING);
    s->hash = hash;
    s->len = (int32_t)len;
    if (len) memcpy(s->chars, chars, len);
    s->chars[len] = '\0';
    s->nchars = utf8_count(chars, len);
    table_set(&vm.strings, s, NIL_VAL);
    return s;
}

ObjString *string_take(char *chars, size_t len) {
    ObjString *s = string_copy(chars ? chars : "", len);
    free(chars);
    return s;
}

ObjString *string_cstr(const char *s) { return string_copy(s, strlen(s)); }

ObjString *string_concat(ObjString *a, ObjString *b) {
    if (a->len == 0) return b;
    if (b->len == 0) return a;
    /* 直接在新对象里拼接，避免中间缓冲区；码点数可以直接相加 */
    size_t len = (size_t)a->len + (size_t)b->len;
    int32_t nchars = a->nchars + b->nchars;
    ObjString *s = (ObjString *)alloc_obj(sizeof(ObjString) + len + 1, OBJ_STRING);
    memcpy(s->chars, a->chars, (size_t)a->len);
    memcpy(s->chars + a->len, b->chars, (size_t)b->len);
    s->chars[len] = '\0';
    s->len = (int32_t)len;
    s->nchars = nchars;
    s->hash = hash_bytes(s->chars, len);
    ObjString *existing = table_find_string(&vm.strings, s->chars, len, s->hash);
    if (existing) return existing; /* 刚分配的副本没有被引用，留给 GC 回收 */
    table_set(&vm.strings, s, NIL_VAL);
    return s;
}

int string_byte_offset(ObjString *s, int cp_index) {
    if (s->nchars == s->len) return cp_index; /* 纯 ASCII */
    int i = 0, cp = 0;
    while (i < s->len && cp < cp_index) {
        i++;
        while (i < s->len && ((unsigned char)s->chars[i] & 0xC0) == 0x80) i++;
        cp++;
    }
    return i;
}

/* ---------- 列表 ---------- */

ObjList *list_new(void) {
    ObjList *l = (ObjList *)alloc_obj(sizeof(ObjList), OBJ_LIST);
    l->count = l->cap = 0;
    l->items = NULL;
    return l;
}

void list_append(ObjList *l, Value v) {
    if (l->count == l->cap) {
        int ncap = l->cap < 8 ? 8 : l->cap * 2;
        l->items = GROW_ARRAY(Value, l->items, l->cap, ncap);
        l->cap = ncap;
    }
    l->items[l->count++] = v;
}

void list_insert(ObjList *l, int idx, Value v) {
    list_append(l, v);
    for (int i = l->count - 1; i > idx; i--) l->items[i] = l->items[i - 1];
    l->items[idx] = v;
}

Value list_remove_at(ObjList *l, int idx) {
    Value v = l->items[idx];
    for (int i = idx; i < l->count - 1; i++) l->items[i] = l->items[i + 1];
    l->count--;
    return v;
}

/* ---------- 有序哈希表 ---------- */

ObjMap *map_new(void) {
    ObjMap *m = (ObjMap *)alloc_obj(sizeof(ObjMap), OBJ_MAP);
    m->count = m->used = m->cap = 0;
    m->entries = NULL;
    m->index = NULL;
    m->index_cap = 0;
    return m;
}

static uint32_t hash_int(int64_t i) {
    uint64_t x = (uint64_t)i;
    x ^= x >> 33;
    x *= 0xff51afd7ed558ccdULL;
    x ^= x >> 33;
    return (uint32_t)x;
}

bool value_hashable(Value v) {
    switch (v.type) {
    case VAL_NIL:
    case VAL_BOOL:
    case VAL_INT:
        return true;
    case VAL_FLOAT:
        return !isnan(AS_FLOAT(v));
    case VAL_OBJ:
        return OBJ_TYPE(v) == OBJ_STRING;
    default:
        return false;
    }
}

static uint32_t value_hash(Value v) {
    switch (v.type) {
    case VAL_NIL: return 7;
    case VAL_BOOL: return AS_BOOL(v) ? 3 : 5;
    case VAL_INT: return hash_int(AS_INT(v));
    case VAL_FLOAT: {
        double d = AS_FLOAT(v);
        /* 与整数相等的浮点数要有相同的哈希 */
        if (d >= -9.2e18 && d <= 9.2e18 && d == (double)(int64_t)d) return hash_int((int64_t)d);
        uint64_t bits;
        memcpy(&bits, &d, sizeof bits);
        return hash_int((int64_t)bits);
    }
    default: return AS_STRING(v)->hash;
    }
}

static bool key_equal(Value a, Value b) {
    if (IS_NUM(a) && IS_NUM(b)) {
        if (IS_INT(a) && IS_INT(b)) return AS_INT(a) == AS_INT(b);
        return AS_NUM(a) == AS_NUM(b);
    }
    if (a.type != b.type) return false;
    switch (a.type) {
    case VAL_NIL: return true;
    case VAL_BOOL: return AS_BOOL(a) == AS_BOOL(b);
    case VAL_OBJ: return AS_OBJ(a) == AS_OBJ(b);
    default: return false;
    }
}

/* 返回条目下标或 -1；slot_out 为索引表中的位置（未找到时是可插入的位置） */
static int map_find(ObjMap *m, Value key, uint32_t hash, int *slot_out) {
    if (m->index_cap == 0) return -1;
    uint32_t mask = (uint32_t)m->index_cap - 1;
    uint32_t i = hash & mask;
    int tomb = -1;
    for (;;) {
        int32_t e = m->index[i];
        if (e == -1) {
            if (slot_out) *slot_out = tomb >= 0 ? tomb : (int)i;
            return -1;
        }
        if (e == -2) {
            if (tomb < 0) tomb = (int)i;
        } else if (m->entries[e].hash == hash && key_equal(m->entries[e].key, key)) {
            if (slot_out) *slot_out = (int)i;
            return e;
        }
        i = (i + 1) & mask;
    }
}

static void map_rebuild(ObjMap *m, int new_cap) {
    MapEntry *ne = ALLOC(MapEntry, new_cap);
    int n = 0;
    for (int i = 0; i < m->used; i++)
        if (!IS_UNDEF(m->entries[i].key)) ne[n++] = m->entries[i];
    FREE_ARRAY(MapEntry, m->entries, m->cap);
    m->entries = ne;
    m->cap = new_cap;
    m->used = m->count = n;
    int icap = 8;
    while (icap < new_cap * 2) icap *= 2;
    FREE_ARRAY(int32_t, m->index, m->index_cap);
    m->index = ALLOC(int32_t, icap);
    m->index_cap = icap;
    for (int i = 0; i < icap; i++) m->index[i] = -1;
    uint32_t mask = (uint32_t)icap - 1;
    for (int i = 0; i < n; i++) {
        uint32_t s = ne[i].hash & mask;
        while (m->index[s] != -1) s = (s + 1) & mask;
        m->index[s] = i;
    }
}

bool map_get(ObjMap *m, Value key, Value *out) {
    if (!value_hashable(key)) return false;
    int e = map_find(m, key, value_hash(key), NULL);
    if (e < 0) return false;
    *out = m->entries[e].value;
    return true;
}

bool map_set(ObjMap *m, Value key, Value value) {
    if (!value_hashable(key)) return false;
    uint32_t hash = value_hash(key);
    int slot = 0;
    int e = map_find(m, key, hash, &slot);
    if (e >= 0) {
        m->entries[e].value = value;
        return true;
    }
    if (m->used >= m->cap) {
        map_rebuild(m, m->count < 4 ? 8 : m->count * 2);
        map_find(m, key, hash, &slot);
    }
    m->entries[m->used].key = key;
    m->entries[m->used].value = value;
    m->entries[m->used].hash = hash;
    m->index[slot] = m->used;
    m->used++;
    m->count++;
    return true;
}

bool map_delete(ObjMap *m, Value key) {
    if (!value_hashable(key)) return false;
    int slot = 0;
    int e = map_find(m, key, value_hash(key), &slot);
    if (e < 0) return false;
    m->entries[e].key = UNDEF_VAL;
    m->entries[e].value = NIL_VAL;
    m->index[slot] = -2;
    m->count--;
    return true;
}

void map_clear(ObjMap *m) {
    FREE_ARRAY(MapEntry, m->entries, m->cap);
    FREE_ARRAY(int32_t, m->index, m->index_cap);
    m->entries = NULL;
    m->index = NULL;
    m->count = m->used = m->cap = m->index_cap = 0;
}

/* ---------- 其他对象 ---------- */

ObjRange *range_new(int64_t start, int64_t end, int64_t step) {
    ObjRange *r = (ObjRange *)alloc_obj(sizeof(ObjRange), OBJ_RANGE);
    r->start = start;
    r->end = end;
    r->step = step;
    return r;
}

int64_t range_len(ObjRange *r) {
    if (r->step > 0) {
        if (r->start >= r->end) return 0;
        uint64_t span = (uint64_t)r->end - (uint64_t)r->start;
        uint64_t n = (span - 1) / (uint64_t)r->step + 1;
        return n > (uint64_t)INT64_MAX ? INT64_MAX : (int64_t)n;
    }
    if (r->start <= r->end) return 0;
    uint64_t span = (uint64_t)r->start - (uint64_t)r->end;
    uint64_t step = (uint64_t)0 - (uint64_t)r->step;
    uint64_t n = (span - 1) / step + 1;
    return n > (uint64_t)INT64_MAX ? INT64_MAX : (int64_t)n;
}

ObjFunction *function_new(ObjModule *module) {
    ObjFunction *fn = (ObjFunction *)alloc_obj(sizeof(ObjFunction), OBJ_FUNCTION);
    memset((char *)fn + sizeof(Obj), 0, sizeof(ObjFunction) - sizeof(Obj));
    fn->module = module;
    return fn;
}

ObjClosure *closure_new(ObjFunction *fn) {
    ObjUpvalue **ups = fn->upvalue_count ? ALLOC(ObjUpvalue *, fn->upvalue_count) : NULL;
    for (int i = 0; i < fn->upvalue_count; i++) ups[i] = NULL;
    ObjClosure *c = (ObjClosure *)alloc_obj(sizeof(ObjClosure), OBJ_CLOSURE);
    c->fn = fn;
    c->upvalues = ups;
    c->upvalue_count = fn->upvalue_count;
    return c;
}

ObjUpvalue *upvalue_new(Value *slot) {
    ObjUpvalue *u = (ObjUpvalue *)alloc_obj(sizeof(ObjUpvalue), OBJ_UPVALUE);
    u->location = slot;
    u->closed = NIL_VAL;
    u->next = NULL;
    u->gen = NULL;
    return u;
}

ObjNative *native_new(NativeFn fn, const char *name, int min_args, int max_args) {
    ObjNative *n = (ObjNative *)alloc_obj(sizeof(ObjNative), OBJ_NATIVE);
    n->fn = fn;
    n->name = name;
    n->min_args = min_args;
    n->max_args = max_args;
    n->special = 0;
    return n;
}

ObjClass *class_new(ObjString *name) {
    ObjClass *k = (ObjClass *)alloc_obj(sizeof(ObjClass), OBJ_CLASS);
    k->name = name;
    k->super = NULL;
    k->init = NIL_VAL;
    table_init(&k->methods);
    return k;
}

ObjInstance *instance_new(ObjClass *klass) {
    ObjInstance *i = (ObjInstance *)alloc_obj(sizeof(ObjInstance), OBJ_INSTANCE);
    i->klass = klass;
    table_init(&i->fields);
    return i;
}

ObjBound *bound_new(Value receiver, Value method) {
    ObjBound *b = (ObjBound *)alloc_obj(sizeof(ObjBound), OBJ_BOUND);
    b->receiver = receiver;
    b->method = method;
    return b;
}

ObjModule *module_new(ObjString *name, ObjString *path) {
    ObjModule *m = (ObjModule *)alloc_obj(sizeof(ObjModule), OBJ_MODULE);
    m->name = name;
    m->path = path;
    table_init(&m->names);
    m->globals = NULL;
    m->flags = NULL;
    m->slot_names = NULL;
    m->count = m->cap = 0;
    m->state = 0;
    m->native = false;
    return m;
}

int module_slot(ObjModule *m, ObjString *name, bool create) {
    Value v;
    if (table_get(&m->names, name, &v)) return (int)AS_INT(v);
    if (!create) return -1;
    if (m->count == m->cap) {
        int ncap = m->cap < 8 ? 8 : m->cap * 2;
        m->globals = GROW_ARRAY(Value, m->globals, m->cap, ncap);
        m->flags = GROW_ARRAY(uint8_t, m->flags, m->cap, ncap);
        m->slot_names = GROW_ARRAY(ObjString *, m->slot_names, m->cap, ncap);
        m->cap = ncap;
    }
    int slot = m->count++;
    m->globals[slot] = UNDEF_VAL;
    m->flags[slot] = 0;
    m->slot_names[slot] = name;
    table_set(&m->names, name, INT_VAL(slot));
    return slot;
}

void module_define(ObjModule *m, const char *name, Value v) {
    vm_push(v);
    ObjString *s = string_cstr(name);
    int slot = module_slot(m, s, true);
    m->globals[slot] = v;
    m->flags[slot] = GF_DECLARED | GF_CONST;
    vm_pop();
}

ObjGenerator *generator_new(ObjClosure *closure) {
    ObjGenerator *g = (ObjGenerator *)alloc_obj(sizeof(ObjGenerator), OBJ_GENERATOR);
    g->closure = closure;
    g->state = GEN_NEW;
    g->mode = GM_CALL;
    g->saved = NULL;
    g->saved_count = g->saved_cap = 0;
    g->ip = NULL;
    g->for_exit = NULL;
    g->open = NULL;
    return g;
}

bool class_is_subclass(ObjClass *k, ObjClass *base) {
    for (int guard = 0; k && guard < 10000; k = k->super, guard++)
        if (k == base) return true;
    return false;
}

/* ---------- 值语义 ---------- */

bool value_truthy(Value v) { return !(IS_NIL(v) || (IS_BOOL(v) && !AS_BOOL(v))); }

static long equal_budget;

static bool equal_depth(Value a, Value b, int depth) {
    if (IS_NUM(a) && IS_NUM(b)) {
        if (IS_INT(a) && IS_INT(b)) return AS_INT(a) == AS_INT(b);
        return AS_NUM(a) == AS_NUM(b);
    }
    if (a.type != b.type) return false;
    switch (a.type) {
    case VAL_NIL:
    case VAL_UNDEF:
        return true;
    case VAL_BOOL:
        return AS_BOOL(a) == AS_BOOL(b);
    case VAL_OBJ:
        break;
    default:
        return false;
    }
    if (AS_OBJ(a) == AS_OBJ(b)) return true;
    if (OBJ_TYPE(a) != OBJ_TYPE(b)) return false;
    /* 嵌套过深、自引用或比较量过大时退化为同一性比较 */
    if (depth > 64 || --equal_budget < 0) return false;
    switch (OBJ_TYPE(a)) {
    case OBJ_LIST: {
        ObjList *x = AS_LIST(a), *y = AS_LIST(b);
        if (x->count != y->count) return false;
        for (int i = 0; i < x->count; i++)
            if (!equal_depth(x->items[i], y->items[i], depth + 1)) return false;
        return true;
    }
    case OBJ_MAP: {
        ObjMap *x = AS_MAP(a), *y = AS_MAP(b);
        if (x->count != y->count) return false;
        for (int i = 0; i < x->used; i++) {
            if (IS_UNDEF(x->entries[i].key)) continue;
            Value other;
            if (!map_get(y, x->entries[i].key, &other)) return false;
            if (!equal_depth(x->entries[i].value, other, depth + 1)) return false;
        }
        return true;
    }
    case OBJ_RANGE: {
        ObjRange *x = AS_RANGE(a), *y = AS_RANGE(b);
        return x->start == y->start && x->end == y->end && x->step == y->step;
    }
    case OBJ_BOUND: {
        ObjBound *x = (ObjBound *)AS_OBJ(a), *y = (ObjBound *)AS_OBJ(b);
        return equal_depth(x->receiver, y->receiver, 65) && equal_depth(x->method, y->method, 65);
    }
    default:
        return false;
    }
}

bool values_equal(Value a, Value b) {
    equal_budget = 2000000;
    return equal_depth(a, b, 0);
}

const char *value_type_name(Value v) {
    switch (v.type) {
    case VAL_NIL: return "nil";
    case VAL_BOOL: return "bool";
    case VAL_INT: return "int";
    case VAL_FLOAT: return "float";
    case VAL_UNDEF: return "undefined";
    case VAL_OBJ:
        switch (OBJ_TYPE(v)) {
        case OBJ_STRING: return "string";
        case OBJ_LIST: return "list";
        case OBJ_MAP: return "map";
        case OBJ_RANGE: return "range";
        case OBJ_FUNCTION:
        case OBJ_CLOSURE:
        case OBJ_NATIVE:
        case OBJ_BOUND:
            return "function";
        case OBJ_CLASS: return "class";
        case OBJ_INSTANCE: return AS_INSTANCE(v)->klass->name->chars;
        case OBJ_MODULE: return "module";
        case OBJ_GENERATOR: return "generator";
        default: return "object";
        }
    }
    return "?";
}

static void repr_string(StrBuf *sb, ObjString *s) {
    sb_putc(sb, '"');
    for (int i = 0; i < s->len; i++) {
        unsigned char c = (unsigned char)s->chars[i];
        switch (c) {
        case '"': sb_puts(sb, "\\\""); break;
        case '\\': sb_puts(sb, "\\\\"); break;
        case '\n': sb_puts(sb, "\\n"); break;
        case '\t': sb_puts(sb, "\\t"); break;
        case '\r': sb_puts(sb, "\\r"); break;
        case '\0': sb_puts(sb, "\\0"); break;
        case '$':
            if (i + 1 < s->len && s->chars[i + 1] == '{') sb_puts(sb, "\\$");
            else sb_putc(sb, '$');
            break;
        default:
            if (c < 0x20 || c == 0x7f) sb_printf(sb, "\\u{%x}", c);
            else sb_putc(sb, (char)c);
        }
    }
    sb_putc(sb, '"');
}

#define MAX_PRINT_DEPTH 64

typedef struct {
    Obj *stack[MAX_PRINT_DEPTH];
    int depth;
} PrintCtx;

static void to_sb(StrBuf *sb, Value v, bool repr, PrintCtx *pc) {
    char buf[64];
    /* 共享子结构可能让输出指数膨胀：超过上限后不再追加 */
    if (sb->len > vm_print_limit()) return;
    switch (v.type) {
    case VAL_NIL:
        sb_puts(sb, "nil");
        return;
    case VAL_UNDEF:
        sb_puts(sb, "<undefined>");
        return;
    case VAL_BOOL:
        sb_puts(sb, AS_BOOL(v) ? "true" : "false");
        return;
    case VAL_INT: {
        /* 手写的整数转字符串，比 printf 快得多 */
        char *p = buf + sizeof buf;
        uint64_t u = AS_INT(v) < 0 ? (uint64_t)0 - (uint64_t)AS_INT(v) : (uint64_t)AS_INT(v);
        do {
            *--p = (char)('0' + u % 10);
            u /= 10;
        } while (u);
        if (AS_INT(v) < 0) *--p = '-';
        sb_append(sb, p, (size_t)(buf + sizeof buf - p));
        return;
    }
    case VAL_FLOAT:
        format_double(AS_FLOAT(v), buf, sizeof buf);
        sb_puts(sb, buf);
        return;
    case VAL_OBJ:
        break;
    }
    Obj *o = AS_OBJ(v);
    switch (o->type) {
    case OBJ_STRING:
        if (repr) repr_string(sb, (ObjString *)o);
        else sb_append(sb, ((ObjString *)o)->chars, (size_t)((ObjString *)o)->len);
        return;
    case OBJ_LIST:
    case OBJ_MAP: {
        /* 自引用与过深嵌套：打印省略号 */
        for (int i = 0; i < pc->depth; i++) {
            if (pc->stack[i] == o) {
                sb_puts(sb, o->type == OBJ_LIST ? "[...]" : "{...}");
                return;
            }
        }
        if (pc->depth >= MAX_PRINT_DEPTH) {
            sb_puts(sb, o->type == OBJ_LIST ? "[...]" : "{...}");
            return;
        }
        pc->stack[pc->depth++] = o;
        if (o->type == OBJ_LIST) {
            ObjList *l = (ObjList *)o;
            sb_putc(sb, '[');
            for (int i = 0; i < l->count; i++) {
                if (i) sb_puts(sb, ", ");
                to_sb(sb, l->items[i], true, pc);
            }
            sb_putc(sb, ']');
        } else {
            ObjMap *m = (ObjMap *)o;
            sb_putc(sb, '{');
            bool first = true;
            for (int i = 0; i < m->used; i++) {
                if (IS_UNDEF(m->entries[i].key)) continue;
                if (!first) sb_puts(sb, ", ");
                first = false;
                to_sb(sb, m->entries[i].key, true, pc);
                sb_puts(sb, ": ");
                to_sb(sb, m->entries[i].value, true, pc);
            }
            sb_putc(sb, '}');
        }
        pc->depth--;
        return;
    }
    case OBJ_RANGE: {
        ObjRange *r = (ObjRange *)o;
        if (r->step == 1) sb_printf(sb, "%lld..%lld", (long long)r->start, (long long)r->end);
        else sb_printf(sb, "range(%lld, %lld, %lld)", (long long)r->start, (long long)r->end, (long long)r->step);
        return;
    }
    case OBJ_FUNCTION: {
        ObjFunction *fn = (ObjFunction *)o;
        sb_printf(sb, "<fn %s>", fn->name ? fn->name->chars : "anonymous");
        return;
    }
    case OBJ_CLOSURE: {
        ObjFunction *fn = ((ObjClosure *)o)->fn;
        sb_printf(sb, "<fn %s>", fn->name ? fn->name->chars : "anonymous");
        return;
    }
    case OBJ_NATIVE:
        sb_printf(sb, "<native fn %s>", ((ObjNative *)o)->name);
        return;
    case OBJ_BOUND:
        to_sb(sb, ((ObjBound *)o)->method, repr, pc);
        return;
    case OBJ_CLASS:
        sb_printf(sb, "<class %s>", ((ObjClass *)o)->name->chars);
        return;
    case OBJ_INSTANCE: {
        ObjInstance *inst = (ObjInstance *)o;
        Value msg;
        if (vm.error_class && class_is_subclass(inst->klass, vm.error_class) &&
            table_get(&inst->fields, vm.s_message, &msg)) {
            sb_puts(sb, inst->klass->name->chars);
            sb_puts(sb, ": ");
            if (pc->depth < MAX_PRINT_DEPTH && !IS_INSTANCE(msg)) to_sb(sb, msg, false, pc);
            return;
        }
        sb_printf(sb, "<%s instance>", inst->klass->name->chars);
        return;
    }
    case OBJ_MODULE:
        sb_printf(sb, "<module %s>", ((ObjModule *)o)->name->chars);
        return;
    case OBJ_GENERATOR: {
        ObjFunction *fn = ((ObjGenerator *)o)->closure->fn;
        sb_printf(sb, "<generator %s>", fn->name ? fn->name->chars : "anonymous");
        return;
    }
    default:
        sb_puts(sb, "<object>");
    }
}

void value_to_sb(StrBuf *sb, Value v, bool repr) {
    PrintCtx pc;
    pc.depth = 0;
    to_sb(sb, v, repr, &pc);
}

ObjString *value_to_string(Value v, bool repr) {
    if (IS_STRING(v) && !repr) return AS_STRING(v);
    StrBuf sb;
    sb_init(&sb);
    value_to_sb(&sb, v, repr);
    ObjString *s = string_copy(sb.data ? sb.data : "", sb.len);
    sb_free(&sb);
    return s;
}
