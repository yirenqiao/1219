/* 内存分配与精确的标记-清除垃圾回收。
 * 约定：只有 alloc_obj 会触发回收；缓冲区的扩容（mem_realloc）不会。
 * 因此一个刚创建的对象在"下一次对象分配"之前都是安全的。 */
#include "lumen.h"

#define GC_MIN_THRESHOLD (1024 * 1024)
#define HARD_MAX_ALLOC ((size_t)1 << 30)

void *mem_realloc(void *p, size_t old_size, size_t new_size) {
    vm.bytes_allocated += new_size;
    vm.bytes_allocated -= old_size;
    if (new_size == 0) {
        free(p);
        return NULL;
    }
    void *q = realloc(p, new_size);
    if (!q) {
        fprintf(stderr, "%s\n", tr(E0406));
        exit(70);
    }
    return q;
}

bool mem_check(size_t bytes) {
    if (bytes > HARD_MAX_ALLOC) return vm_fatal(E0403, istr((long long)(vm.limits.max_heap ? vm.limits.max_heap : HARD_MAX_ALLOC)));
    if (vm.limits.max_heap && vm.bytes_allocated + bytes > vm.limits.max_heap) {
        if (!vm.gc_disabled) gc_collect();
        if (vm.bytes_allocated + bytes > vm.limits.max_heap)
            return vm_fatal(E0403, istr((long long)vm.limits.max_heap));
    }
    return true;
}

Obj *alloc_obj(size_t size, ObjType type) {
    if (!vm.gc_disabled) {
        bool collected = false;
        if (vm.gc_stress || vm.bytes_allocated > vm.next_gc) {
            gc_collect();
            collected = true;
        }
        if (vm.limits.max_heap && vm.bytes_allocated + size > vm.limits.max_heap) {
            if (!collected) gc_collect();
            if (vm.bytes_allocated + size > vm.limits.max_heap && vm.pending_limit == 0) {
                /* 软限制：记录下来，由解释循环在下一条指令处抛出 */
                vm.pending_limit = E0403;
                vm_request_tick();
            }
        }
    }
    Obj *o = mem_realloc(NULL, 0, size);
    o->type = (uint8_t)type;
    o->marked = 0;
    o->next = vm.objects;
    vm.objects = o;
    return o;
}

void gc_mark_obj(Obj *o) {
    if (!o || o->marked) return;
    o->marked = 1;
    if (o->type == OBJ_STRING || o->type == OBJ_RANGE || o->type == OBJ_NATIVE) return; /* 无子对象 */
    if (vm.gray_count == vm.gray_cap) {
        vm.gray_cap = vm.gray_cap ? vm.gray_cap * 2 : 256;
        vm.gray = xrealloc(vm.gray, sizeof(Obj *) * (size_t)vm.gray_cap);
    }
    vm.gray[vm.gray_count++] = o;
}

void gc_mark_value(Value v) {
    if (IS_OBJ(v)) gc_mark_obj(AS_OBJ(v));
}

static void mark_table(Table *t) {
    for (int i = 0; i < t->cap; i++) {
        TEntry *e = &t->entries[i];
        if (!e->key) continue;
        gc_mark_obj((Obj *)e->key);
        gc_mark_value(e->value);
    }
}

static void blacken(Obj *o) {
    switch (o->type) {
    case OBJ_LIST: {
        ObjList *l = (ObjList *)o;
        for (int i = 0; i < l->count; i++) gc_mark_value(l->items[i]);
        break;
    }
    case OBJ_MAP: {
        ObjMap *m = (ObjMap *)o;
        for (int i = 0; i < m->used; i++) {
            gc_mark_value(m->entries[i].key);
            gc_mark_value(m->entries[i].value);
        }
        break;
    }
    case OBJ_FUNCTION: {
        ObjFunction *fn = (ObjFunction *)o;
        gc_mark_obj((Obj *)fn->name);
        gc_mark_obj((Obj *)fn->module);
        for (int i = 0; i < fn->nconsts; i++) gc_mark_value(fn->consts[i]);
        break;
    }
    case OBJ_CLOSURE: {
        ObjClosure *c = (ObjClosure *)o;
        gc_mark_obj((Obj *)c->fn);
        for (int i = 0; i < c->upvalue_count; i++) gc_mark_obj((Obj *)c->upvalues[i]);
        break;
    }
    case OBJ_UPVALUE: {
        ObjUpvalue *u = (ObjUpvalue *)o;
        gc_mark_value(u->closed);
        gc_mark_obj((Obj *)u->gen);
        break;
    }
    case OBJ_CLASS: {
        ObjClass *k = (ObjClass *)o;
        gc_mark_obj((Obj *)k->name);
        gc_mark_obj((Obj *)k->super);
        gc_mark_value(k->init);
        mark_table(&k->methods);
        break;
    }
    case OBJ_INSTANCE: {
        ObjInstance *inst = (ObjInstance *)o;
        gc_mark_obj((Obj *)inst->klass);
        mark_table(&inst->fields);
        break;
    }
    case OBJ_BOUND: {
        ObjBound *b = (ObjBound *)o;
        gc_mark_value(b->receiver);
        gc_mark_value(b->method);
        break;
    }
    case OBJ_MODULE: {
        ObjModule *m = (ObjModule *)o;
        gc_mark_obj((Obj *)m->name);
        gc_mark_obj((Obj *)m->path);
        mark_table(&m->names);
        for (int i = 0; i < m->count; i++) {
            gc_mark_value(m->globals[i]);
            gc_mark_obj((Obj *)m->slot_names[i]);
        }
        break;
    }
    case OBJ_GENERATOR: {
        ObjGenerator *g = (ObjGenerator *)o;
        gc_mark_obj((Obj *)g->closure);
        if (g->state == GEN_NEW || g->state == GEN_SUSPENDED)
            for (int i = 0; i < g->saved_count; i++) gc_mark_value(g->saved[i]);
        for (ObjUpvalue *u = g->open; u; u = u->next) gc_mark_obj((Obj *)u);
        break;
    }
    default:
        break;
    }
}

static void free_obj(Obj *o) {
    switch (o->type) {
    case OBJ_STRING:
        mem_realloc(o, sizeof(ObjString) + (size_t)((ObjString *)o)->len + 1, 0);
        break;
    case OBJ_LIST: {
        ObjList *l = (ObjList *)o;
        FREE_ARRAY(Value, l->items, l->cap);
        mem_realloc(o, sizeof(ObjList), 0);
        break;
    }
    case OBJ_MAP: {
        ObjMap *m = (ObjMap *)o;
        FREE_ARRAY(MapEntry, m->entries, m->cap);
        FREE_ARRAY(int32_t, m->index, m->index_cap);
        mem_realloc(o, sizeof(ObjMap), 0);
        break;
    }
    case OBJ_RANGE:
        mem_realloc(o, sizeof(ObjRange), 0);
        break;
    case OBJ_FUNCTION: {
        ObjFunction *fn = (ObjFunction *)o;
        FREE_ARRAY(uint8_t, fn->code, fn->cap);
        FREE_ARRAY(Value, fn->consts, fn->cconsts);
        FREE_ARRAY(LineInfo, fn->lines, fn->clines);
        FREE_ARRAY(Handler, fn->handlers, fn->chandlers);
        mem_realloc(o, sizeof(ObjFunction), 0);
        break;
    }
    case OBJ_CLOSURE: {
        ObjClosure *c = (ObjClosure *)o;
        FREE_ARRAY(ObjUpvalue *, c->upvalues, c->upvalue_count);
        mem_realloc(o, sizeof(ObjClosure), 0);
        break;
    }
    case OBJ_UPVALUE:
        mem_realloc(o, sizeof(ObjUpvalue), 0);
        break;
    case OBJ_NATIVE:
        mem_realloc(o, sizeof(ObjNative), 0);
        break;
    case OBJ_CLASS:
        table_free(&((ObjClass *)o)->methods);
        mem_realloc(o, sizeof(ObjClass), 0);
        break;
    case OBJ_INSTANCE:
        table_free(&((ObjInstance *)o)->fields);
        mem_realloc(o, sizeof(ObjInstance), 0);
        break;
    case OBJ_BOUND:
        mem_realloc(o, sizeof(ObjBound), 0);
        break;
    case OBJ_MODULE: {
        ObjModule *m = (ObjModule *)o;
        table_free(&m->names);
        FREE_ARRAY(Value, m->globals, m->cap);
        FREE_ARRAY(uint8_t, m->flags, m->cap);
        FREE_ARRAY(ObjString *, m->slot_names, m->cap);
        mem_realloc(o, sizeof(ObjModule), 0);
        break;
    }
    case OBJ_GENERATOR: {
        ObjGenerator *g = (ObjGenerator *)o;
        FREE_ARRAY(Value, g->saved, g->saved_cap);
        mem_realloc(o, sizeof(ObjGenerator), 0);
        break;
    }
    }
}

static void mark_roots(void) {
    for (Value *v = vm.stack; v < vm.sp; v++) gc_mark_value(*v);
    for (int i = 0; i < vm.frame_count; i++) {
        gc_mark_obj((Obj *)vm.frames[i].closure);
        gc_mark_obj((Obj *)vm.frames[i].gen);
        gc_mark_obj((Obj *)vm.frames[i].init_module);
    }
    for (ObjUpvalue *u = vm.open_upvalues; u; u = u->next) gc_mark_obj((Obj *)u);
    for (int i = 0; i < vm.nbuiltins; i++) gc_mark_value(vm.builtins[i]);
    mark_table(&vm.builtin_names);
    mark_table(&vm.modules);
    for (int i = 0; i < TM_COUNT; i++) mark_table(&vm.type_methods[i]);
    gc_mark_obj((Obj *)vm.error_class);
    gc_mark_obj((Obj *)vm.s_init);
    gc_mark_obj((Obj *)vm.s_message);
    gc_mark_obj((Obj *)vm.s_code);
    gc_mark_obj((Obj *)vm.s_stack);
    gc_mark_obj((Obj *)vm.s_this);
    gc_mark_obj((Obj *)vm.s_super);
    gc_mark_value(vm.exc);
    gc_mark_value(vm.trace);
    for (int i = 0; i < vm.import_depth; i++) gc_mark_obj((Obj *)vm.import_stack[i]);
}

void gc_collect(void) {
    vm.gc_runs++;
    mark_roots();
    while (vm.gray_count > 0) blacken(vm.gray[--vm.gray_count]);
    /* 驻留表是弱引用：移除未标记的字符串 */
    for (int i = 0; i < vm.strings.cap; i++) {
        TEntry *e = &vm.strings.entries[i];
        if (e->key && !e->key->obj.marked) table_delete(&vm.strings, e->key);
    }
    Obj **link = &vm.objects;
    while (*link) {
        Obj *o = *link;
        if (o->marked) {
            o->marked = 0;
            link = &o->next;
        } else {
            *link = o->next;
            free_obj(o);
        }
    }
    vm.next_gc = vm.bytes_allocated * 2;
    if (vm.next_gc < GC_MIN_THRESHOLD) vm.next_gc = GC_MIN_THRESHOLD;
}

void gc_free_all(void) {
    Obj *o = vm.objects;
    while (o) {
        Obj *next = o->next;
        free_obj(o);
        o = next;
    }
    vm.objects = NULL;
    free(vm.gray);
    vm.gray = NULL;
    vm.gray_count = vm.gray_cap = 0;
}
