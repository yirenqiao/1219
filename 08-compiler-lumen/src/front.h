/* 前端：词法单元、抽象语法树、解析器接口 */
#ifndef LUMEN_FRONT_H
#define LUMEN_FRONT_H

#include "lumen.h"

typedef enum {
    T_EOF, T_NEWLINE, T_ERROR,
    T_IDENT, T_INT, T_FLOAT, T_STRING, T_INTERP, T_RAWSTRING,
    T_LPAREN, T_RPAREN, T_LBRACKET, T_RBRACKET, T_LBRACE, T_RBRACE,
    T_COMMA, T_DOT, T_DOTDOT, T_DOTDOTEQ, T_ELLIPSIS, T_COLON, T_SEMI, T_ARROW,
    T_PLUS, T_MINUS, T_STAR, T_SLASH, T_PERCENT, T_STARSTAR,
    T_AMP, T_PIPE, T_CARET, T_TILDE, T_SHL, T_SHR,
    T_BANG, T_EQ, T_EQEQ, T_BANGEQ, T_LT, T_LE, T_GT, T_GE,
    T_ANDAND, T_OROR, T_QQ,
    T_PLUSEQ, T_MINUSEQ, T_STAREQ, T_SLASHEQ, T_PERCENTEQ,
    T_LET, T_CONST, T_FN, T_RETURN, T_IF, T_ELSE, T_WHILE, T_FOR, T_IN,
    T_BREAK, T_CONTINUE, T_MATCH, T_CLASS, T_THIS, T_SUPER,
    T_TRY, T_CATCH, T_FINALLY, T_THROW, T_IMPORT, T_AS,
    T_TRUE, T_FALSE, T_NIL, T_YIELD, T_IS,
    T_COUNT
} TokType;

typedef struct {
    TokType type;
    const char *start; /* 词素起点（字符串类为内容起点，不含引号） */
    int len;
    int pos, end; /* 在源码中的字节范围（含引号） */
    int line, col;
} Token;

typedef struct {
    int pos, end, line;
    bool own_line; /* 注释前面这一行只有空白 */
} Comment;

typedef struct {
    const char *src;
    size_t len;
    size_t pos;
    int line, col;
    TokType last;
    char *nest;
    int nest_len, nest_cap;
    char *quotes; /* 插值栈：每层的引号字符 */
    int quote_len, quote_cap;
    DiagList *diags;
    Comment *comments;
    int ncomments, ccomments;
    bool keep_comments;
} Lexer;

void lexer_init(Lexer *L, const char *src, size_t len, DiagList *diags);
void lexer_free(Lexer *L);
Token lexer_next(Lexer *L);
const char *token_name(TokType t);
/* 解码字符串字面量内容里的转义；失败返回 false */
bool lex_unescape(const char *raw, int len, StrBuf *out);

typedef enum {
    /* 表达式 */
    N_NIL, N_BOOL, N_INT, N_FLOAT, N_STRING, N_INTERP, N_IDENT, N_THIS, N_SUPER,
    N_LIST, N_MAP, N_PAIR, N_SPREAD, N_UNARY, N_BINARY, N_LOGICAL, N_RANGE,
    N_CALL, N_INDEX, N_MEMBER, N_FN, N_PARAM, N_IF, N_MATCH, N_ARM, N_BLOCK, N_PAREN, N_YIELD,
    /* 模式 */
    N_PAT_WILD, N_PAT_BIND, N_PAT_LIT, N_PAT_ALT, N_PAT_LIST, N_PAT_REST, N_PAT_MAP,
    /* 语句 */
    N_LET, N_ASSIGN, N_EXPR_STMT, N_WHILE, N_FOR, N_BREAK, N_CONTINUE, N_RETURN, N_THROW,
    N_TRY, N_FN_DECL, N_CLASS, N_IMPORT
} NodeKind;

typedef struct Node Node;
struct Node {
    uint8_t kind;
    uint8_t op;   /* 运算符的 TokType */
    uint8_t flag; /* 各节点自定义：const / 含上界 / 箭头函数 / 可变参数 … */
    uint16_t depth; /* 子树高度，用于限制递归深度 */
    int line, col;
    int pos, end;
    Node *a, *b, *c;
    Node **list;
    int n;
    const char *str; /* 标识符 / 解码后的字符串 */
    int len;
    union {
        int64_t i;
        double f;
    } v;
};

typedef struct ArenaBlock ArenaBlock;
typedef struct {
    ArenaBlock *head;
    size_t used, cap;
} Arena;

void *arena_alloc(Arena *a, size_t n);
void arena_free(Arena *a);

typedef struct {
    Lexer lex;
    Token cur, prev, prev2;
    Arena *arena;
    DiagList *diags;
    int depth;
    bool panic;
    bool incomplete;
    bool neg_ctx; /* 正在解析一元负号的直接操作数 */
} Parser;

/* 解析整个程序，返回 N_BLOCK 根节点（即使有错误也返回尽力而为的树） */
Node *parse_program(Parser *P, const char *src, size_t len, Arena *arena, DiagList *diags, bool keep_comments);
void parser_free(Parser *P);

#define MAX_NEST_DEPTH 200
#define MAX_AST_DEPTH 1200

#endif
