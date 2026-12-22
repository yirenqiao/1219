/* Lumen 语言核心头文件：值、对象、虚拟机、前端接口 */
#ifndef LUMEN_H
#define LUMEN_H

#include <stdarg.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "i18n.h"

#define LUMEN_VERSION "1.0.0"

/* ---------- 通用工具 ---------- */

/* 可增长字符串缓冲区（不经过 GC） */
typedef struct {
    char *data;
    size_t len, cap;
} StrBuf;

void sb_init(StrBuf *sb);
void sb_free(StrBuf *sb);
void sb_append(StrBuf *sb, const char *s, size_t n);
void sb_puts(StrBuf *sb, const char *s);
void sb_putc(StrBuf *sb, char c);
void sb_printf(StrBuf *sb, const char *fmt, ...);
/* 以 JSON 字符串形式追加（带引号与转义） */
void sb_json_str(StrBuf *sb, const char *s, size_t n);

void *xmalloc(size_t n);
void *xrealloc(void *p, size_t n);
char *xstrdup(const char *s);

/* UTF-8 工具 */
int utf8_decode(const unsigned char *s, size_t n, uint32_t *cp); /* 返回字节数，非法返回 0 */
int utf8_encode(uint32_t cp, char *out);                         /* 返回字节数 */
bool utf8_valid(const char *s, size_t n, size_t *bad);
int utf8_count(const char *s, size_t n);
int cp_width(uint32_t cp); /* 终端显示宽度：东亚宽字符为 2 */
/* 读取整个文件；失败返回 NULL 并设置 errno。上限 16MB（超出时 errno=EFBIG） */
char *read_file(const char *path, size_t *len);
/* 把浮点数格式化为可往返的最短表示 */
void format_double(double d, char *buf, size_t n);

/* ---------- 诊断信息 ---------- */

typedef struct {
    MsgId id;
    int line, col, len;
    char *msg;
} Diag;

typedef struct {
    Diag *items;
    int count, cap;
} DiagList;

#define MAX_DIAGS 50

void diag_init(DiagList *dl);
void diag_free(DiagList *dl);
/* msg 的所有权转移给列表 */
void diag_add(DiagList *dl, MsgId id, int line, int col, int len, char *msg);
void diag_print(FILE *out, const DiagList *dl, const char *file, const char *src, size_t srclen);
void diag_render(StrBuf *sb, const DiagList *dl, const char *file, const char *src, size_t srclen);
void diag_json(StrBuf *sb, const DiagList *dl);

/* ---------- 值 ---------- */

typedef struct Obj Obj;
typedef struct ObjString ObjString;
typedef struct ObjModule ObjModule;
typedef struct ObjGenerator ObjGenerator;
typedef struct ObjClass ObjClass;

typedef enum { VAL_NIL, VAL_BOOL, VAL_INT, VAL_FLOAT, VAL_OBJ, VAL_UNDEF } ValueType;

typedef struct {
    ValueType type;
    union {
        bool b;
        int64_t i;
        double f;
        Obj *o;
    } as;
} Value;

#define NIL_VAL ((Value){VAL_NIL, {.i = 0}})
#define UNDEF_VAL ((Value){VAL_UNDEF, {.i = 0}})
#define BOOL_VAL(x) ((Value){VAL_BOOL, {.b = (x)}})
#define INT_VAL(x) ((Value){VAL_INT, {.i = (x)}})
#define FLOAT_VAL(x) ((Value){VAL_FLOAT, {.f = (x)}})
#define OBJ_VAL(x) ((Value){VAL_OBJ, {.o = (Obj *)(x)}})

#define IS_NIL(v) ((v).type == VAL_NIL)
#define IS_UNDEF(v) ((v).type == VAL_UNDEF)
#define IS_BOOL(v) ((v).type == VAL_BOOL)
#define IS_INT(v) ((v).type == VAL_INT)
#define IS_FLOAT(v) ((v).type == VAL_FLOAT)
#define IS_NUM(v) ((v).type == VAL_INT || (v).type == VAL_FLOAT)
#define IS_OBJ(v) ((v).type == VAL_OBJ)
#define AS_BOOL(v) ((v).as.b)
#define AS_INT(v) ((v).as.i)
#define AS_FLOAT(v) ((v).as.f)
#define AS_OBJ(v) ((v).as.o)
#define AS_NUM(v) ((v).type == VAL_INT ? (double)(v).as.i : (v).as.f)

/* ---------- 对象 ---------- */

typedef enum {
    OBJ_STRING,
    OBJ_LIST,
    OBJ_MAP,
    OBJ_RANGE,
    OBJ_FUNCTION,
    OBJ_CLOSURE,
    OBJ_UPVALUE,
    OBJ_NATIVE,
    OBJ_CLASS,
    OBJ_INSTANCE,
    OBJ_BOUND,
    OBJ_MODULE,
    OBJ_GENERATOR
} ObjType;

struct Obj {
    uint8_t type;
    uint8_t marked;
    Obj *next;
};

/* 字符串：不可变、全部驻留；nchars 为码点数 */
struct ObjString {
    Obj obj;
    uint32_t hash;
    int32_t len;
    int32_t nchars;
    char chars[];
};

typedef struct {
    Obj obj;
    int count, cap;
    Value *items;
} ObjList;

/* 保持插入顺序的哈希表；key 为 UNDEF 表示已删除 */
typedef struct {
    Value key;
    Value value;
    uint32_t hash;
} MapEntry;

typedef struct {
    Obj obj;
    int count; /* 存活条目数 */
    int used;  /* 已使用的条目槽位（含墓碑） */
    int cap;
    MapEntry *entries;
    int32_t *index;
    int index_cap;
} ObjMap;

typedef struct {
    Obj obj;
    int64_t start, end, step; /* end 不含 */
} ObjRange;

/* 字符串键哈希表（全局名、字段、方法、驻留表） */
typedef struct {
    ObjString *key;
    Value value;
} TEntry;

typedef struct {
    int count, cap;
    TEntry *entries;
} Table;

typedef struct {
    int pc, line, col;
} LineInfo;

/* 异常处理表项：pc 落在 [start,end) 时跳到 handler，并把栈恢复到 depth */
typedef struct {
    int start, end, handler, depth, level;
} Handler;

typedef struct {
    Obj obj;
    int arity;   /* 必填参数个数 */
    int nparams; /* 位置参数总数（含带默认值的） */
    bool variadic;
    bool is_gen;
    int upvalue_count;
    int max_stack;
    uint8_t *code;
    int count, cap;
    Value *consts;
    int nconsts, cconsts;
    LineInfo *lines;
    int nlines, clines;
    Handler *handlers;
    int nhandlers, chandlers;
    ObjString *name;
    ObjModule *module;
} ObjFunction;

typedef struct ObjUpvalue {
    Obj obj;
    Value *location;
    Value closed;
    struct ObjUpvalue *next;
    ObjGenerator *gen; /* 非空表示 location 指向挂起生成器的保存区 */
} ObjUpvalue;

typedef struct {
    Obj obj;
    ObjFunction *fn;
    ObjUpvalue **upvalues;
    int upvalue_count;
} ObjClosure;

/* 原生函数：args[-1] 为接收者（方法调用时）；失败时先调用 vm_error 再返回 false */
typedef bool (*NativeFn)(int argc, Value *args, Value *out);

typedef struct {
    Obj obj;
    NativeFn fn;
    const char *name;
    int min_args, max_args; /* max_args < 0 表示不限 */
    int special;            /* 1 = 生成器恢复（由 VM 特殊处理） */
} ObjNative;

struct ObjClass {
    Obj obj;
    ObjString *name;
    ObjClass *super;
    Table methods;
    Value init;
};

typedef struct {
    Obj obj;
    ObjClass *klass;
    Table fields;
} ObjInstance;

typedef struct {
    Obj obj;
    Value receiver;
    Value method;
} ObjBound;

#define GF_CONST 1
#define GF_DECLARED 2
#define GF_THIS_UNIT 4

struct ObjModule {
    Obj obj;
    ObjString *name;
    ObjString *path;
    Table names; /* 名字 → 槽位下标 */
    Value *globals;
    uint8_t *flags;
    ObjString **slot_names;
    int count, cap;
    int state; /* 0 新建，1 加载中，2 已加载 */
    bool native;
};

enum { GEN_NEW, GEN_SUSPENDED, GEN_RUNNING, GEN_DONE };
enum { GM_CALL, GM_FOR1, GM_FOR2 };

struct ObjGenerator {
    Obj obj;
    ObjClosure *closure;
    int state;
    int mode;
    Value *saved;
    int saved_count, saved_cap;
    uint8_t *ip;
    uint8_t *for_exit;
    ObjUpvalue *open;
};

#define OBJ_TYPE(v) (AS_OBJ(v)->type)
#define IS_OBJ_TYPE(v, t) (IS_OBJ(v) && AS_OBJ(v)->type == (t))
#define IS_STRING(v) IS_OBJ_TYPE(v, OBJ_STRING)
#define IS_LIST(v) IS_OBJ_TYPE(v, OBJ_LIST)
#define IS_MAP(v) IS_OBJ_TYPE(v, OBJ_MAP)
#define IS_RANGE(v) IS_OBJ_TYPE(v, OBJ_RANGE)
#define IS_CLOSURE(v) IS_OBJ_TYPE(v, OBJ_CLOSURE)
#define IS_NATIVE(v) IS_OBJ_TYPE(v, OBJ_NATIVE)
#define IS_CLASS(v) IS_OBJ_TYPE(v, OBJ_CLASS)
#define IS_INSTANCE(v) IS_OBJ_TYPE(v, OBJ_INSTANCE)
#define IS_MODULE(v) IS_OBJ_TYPE(v, OBJ_MODULE)
#define IS_GENERATOR(v) IS_OBJ_TYPE(v, OBJ_GENERATOR)
#define AS_STRING(v) ((ObjString *)AS_OBJ(v))
#define AS_LIST(v) ((ObjList *)AS_OBJ(v))
#define AS_MAP(v) ((ObjMap *)AS_OBJ(v))
#define AS_RANGE(v) ((ObjRange *)AS_OBJ(v))
#define AS_CLOSURE(v) ((ObjClosure *)AS_OBJ(v))
#define AS_NATIVE(v) ((ObjNative *)AS_OBJ(v))
#define AS_CLASS(v) ((ObjClass *)AS_OBJ(v))
#define AS_INSTANCE(v) ((ObjInstance *)AS_OBJ(v))
#define AS_MODULE(v) ((ObjModule *)AS_OBJ(v))
#define AS_GENERATOR(v) ((ObjGenerator *)AS_OBJ(v))

/* ---------- 内存与 GC ---------- */

void *mem_realloc(void *p, size_t old_size, size_t new_size);
Obj *alloc_obj(size_t size, ObjType type);
void gc_collect(void);
void gc_mark_value(Value v);
void gc_mark_obj(Obj *o);
void gc_free_all(void);
/* 预先检查一次性的大分配是否会超过堆上限；超过则抛出限制错误并返回 false */
bool mem_check(size_t bytes);

#define ALLOC(type, n) ((type *)mem_realloc(NULL, 0, sizeof(type) * (size_t)(n)))
#define FREE_ARRAY(type, p, n) mem_realloc(p, sizeof(type) * (size_t)(n), 0)
#define GROW_ARRAY(type, p, oldn, newn) \
    ((type *)mem_realloc(p, sizeof(type) * (size_t)(oldn), sizeof(type) * (size_t)(newn)))

/* ---------- 对象操作 ---------- */

ObjString *string_copy(const char *chars, size_t len);
ObjString *string_take(char *chars, size_t len); /* 接管 xmalloc 的缓冲区 */
ObjString *string_cstr(const char *s);
ObjString *string_concat(ObjString *a, ObjString *b);
/* 码点下标 → 字节偏移；idx 可等于 nchars */
int string_byte_offset(ObjString *s, int cp_index);
ObjList *list_new(void);
void list_append(ObjList *l, Value v);
void list_insert(ObjList *l, int idx, Value v);
Value list_remove_at(ObjList *l, int idx);
ObjMap *map_new(void);
bool map_get(ObjMap *m, Value key, Value *out);
bool map_set(ObjMap *m, Value key, Value value); /* 键不可哈希时返回 false */
bool map_delete(ObjMap *m, Value key);
void map_clear(ObjMap *m);
bool value_hashable(Value v);
ObjRange *range_new(int64_t start, int64_t end, int64_t step);
int64_t range_len(ObjRange *r);
ObjFunction *function_new(ObjModule *module);
ObjClosure *closure_new(ObjFunction *fn);
ObjUpvalue *upvalue_new(Value *slot);
ObjNative *native_new(NativeFn fn, const char *name, int min_args, int max_args);
ObjClass *class_new(ObjString *name);
ObjInstance *instance_new(ObjClass *klass);
ObjBound *bound_new(Value receiver, Value method);
ObjModule *module_new(ObjString *name, ObjString *path);
int module_slot(ObjModule *m, ObjString *name, bool create);
void module_define(ObjModule *m, const char *name, Value v);
ObjGenerator *generator_new(ObjClosure *closure);

void table_init(Table *t);
void table_free(Table *t);
bool table_get(Table *t, ObjString *key, Value *out);
bool table_set(Table *t, ObjString *key, Value v); /* 新键返回 true */
bool table_delete(Table *t, ObjString *key);
void table_add_all(Table *from, Table *to);
ObjString *table_find_string(Table *t, const char *chars, size_t len, uint32_t hash);

bool values_equal(Value a, Value b);
bool value_truthy(Value v);
const char *value_type_name(Value v);
/* repr=true 时字符串带引号 */
void value_to_sb(StrBuf *sb, Value v, bool repr);
ObjString *value_to_string(Value v, bool repr);
bool class_is_subclass(ObjClass *k, ObjClass *base);

/* ---------- 字节码 ---------- */

typedef enum {
#define OP(name, fmt, eff) OP_##name,
#include "opcodes.h"
#undef OP
    OP_COUNT
} OpCode;

extern const char *const op_names[];
extern const signed char op_formats[];
extern const signed char op_effects[];

void disassemble(StrBuf *sb, ObjFunction *fn);
int fn_line_at(ObjFunction *fn, int pc, int *col);

/* ---------- 虚拟机 ---------- */

typedef struct {
    int64_t max_instructions; /* 0 = 不限 */
    size_t max_heap;          /* 0 = 不限 */
    int max_depth;
    size_t max_output; /* 0 = 不限 */
    int timeout_ms;    /* 0 = 不限 */
    int stack_slots;
} Limits;

typedef struct {
    ObjClosure *closure;
    uint8_t *ip;
    Value *slots;
    ObjGenerator *gen;
    ObjModule *init_module;
} CallFrame;

enum { TM_STRING, TM_LIST, TM_MAP, TM_RANGE, TM_GENERATOR, TM_COUNT };

typedef struct {
    Value *stack, *sp, *stack_end;
    CallFrame *frames;
    int frame_count, frame_cap;
    ObjUpvalue *open_upvalues;

    Obj *objects;
    size_t bytes_allocated, next_gc;
    int gc_disabled;
    bool gc_stress;
    Obj **gray;
    int gray_count, gray_cap;
    size_t gc_runs;

    Table strings;
    Table builtin_names;
    Value *builtins;
    int nbuiltins, cbuiltins;
    Table modules;
    Table type_methods[TM_COUNT];
    ObjClass *error_class;
    ObjString *s_init, *s_message, *s_code, *s_stack, *s_this, *s_super;

    Limits limits;
    bool sandbox;
    int64_t instr_count;
    double deadline;
    StrBuf *capture;
    size_t output_bytes;

    bool has_exc;
    Value exc;
    Value trace;
    bool fatal;
    MsgId pending_limit;
    bool exit_requested;
    int exit_code;

    int argc;
    char **argv;
    uint64_t rng;
    bool ready;
    ObjModule **import_stack;
    int import_depth, import_cap;
    const char *main_dir;
} VM;

extern VM vm;

typedef enum { RUN_OK, RUN_COMPILE_ERROR, RUN_RUNTIME_ERROR } RunStatus;

void limits_default(Limits *l);
void limits_sandbox(Limits *l);
void vm_init(const Limits *limits, bool sandbox);
void vm_free(void);
void vm_push(Value v);
Value vm_pop(void);
/* 抛出带错误码的运行时错误（Error 实例）；总是返回 false */
bool vm_error(MsgId id, ...);
/* 触发不可捕获的限制错误 */
bool vm_fatal(MsgId id, ...);
void vm_write(const char *s, size_t n);
/* 让解释循环在下一条指令处检查限制 */
void vm_request_tick(void);
/* 打印 / 序列化时单次输出的字节上限 */
size_t vm_print_limit(void);
char *trfv(MsgId id, va_list ap);
/* 编译并运行一段源码；diags 接收编译错误 */
RunStatus vm_run_source(ObjModule *mod, const char *src, size_t len, DiagList *diags, bool repl, bool *incomplete);
/* 在宿主层调用一个可调用值（参数已在栈上：callee, args…）；结果在 *out */
bool vm_call_host(Value callee, int argc, Value *out);
/* 把未捕获的异常渲染为本地化文本（含调用栈） */
void vm_error_text(StrBuf *sb);
/* 未捕获异常的错误码（非 Error 实例时为 "E0315"） */
const char *vm_error_code(void);
void vm_clear_error(void);
double now_ms(void);
void define_builtin(const char *name, Value v);
void define_method(int tm, const char *name, NativeFn fn, int min_args, int max_args);
void stdlib_init(void);
void stdlib_ext_init(void);
bool run_prelude(void);

/* 正则 */
typedef struct Regex Regex;
Regex *regex_compile(const char *pat, size_t len, const char **err);
void regex_free(Regex *re);
/* 从字节偏移 start 开始搜索；caps 为 [起,止) 字节偏移对，返回 1 匹配、0 不匹配、-1 过于复杂 */
int regex_search(Regex *re, const char *s, size_t len, size_t start, int *caps, int max_caps);
int regex_ngroups(Regex *re);
bool glob_match(const char *pat, size_t plen, const char *s, size_t slen);

/* ---------- 编译器 ---------- */

/* 编译源码为模块顶层函数；失败返回 NULL。incomplete 表示输入在文件尾被截断（REPL 续行用） */
ObjFunction *lumen_compile(const char *src, size_t len, ObjModule *mod, DiagList *diags, bool repl,
                           bool *incomplete);
/* 格式化源码；有语法错误时返回 NULL（diags 中有诊断） */
char *lumen_format(const char *src, size_t len, DiagList *diags);
extern bool lumen_format_fell_back;
int num_arith(int op, Value a, Value b, Value *out);

/* 其他子命令 */
int serve_main(const char *host, int port, int max_children);
const char *web_asset(const char *path, size_t *len, const char **mime);

#endif
