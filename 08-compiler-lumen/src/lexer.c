/* 手写词法分析器：支持 UTF-8 标识符、字符串插值、换行作为语句结束符 */
#include "front.h"

static const struct {
    const char *word;
    TokType type;
} keywords[] = {
    {"let", T_LET},     {"const", T_CONST},       {"fn", T_FN},         {"return", T_RETURN},
    {"if", T_IF},       {"else", T_ELSE},         {"while", T_WHILE},   {"for", T_FOR},
    {"in", T_IN},       {"break", T_BREAK},       {"continue", T_CONTINUE}, {"match", T_MATCH},
    {"class", T_CLASS}, {"this", T_THIS},         {"super", T_SUPER},   {"try", T_TRY},
    {"catch", T_CATCH}, {"finally", T_FINALLY},   {"throw", T_THROW},   {"import", T_IMPORT},
    {"as", T_AS},       {"true", T_TRUE},         {"false", T_FALSE},   {"nil", T_NIL},
    {"yield", T_YIELD}, {"is", T_IS},
};

static const char *const tok_names[T_COUNT] = {
    [T_EOF] = "EOF", [T_NEWLINE] = "newline", [T_ERROR] = "error",
    [T_IDENT] = "identifier", [T_INT] = "integer", [T_FLOAT] = "float", [T_STRING] = "string",
    [T_INTERP] = "string", [T_RAWSTRING] = "string",
    [T_LPAREN] = "(", [T_RPAREN] = ")", [T_LBRACKET] = "[", [T_RBRACKET] = "]",
    [T_LBRACE] = "{", [T_RBRACE] = "}", [T_COMMA] = ",", [T_DOT] = ".", [T_DOTDOT] = "..",
    [T_DOTDOTEQ] = "..=", [T_ELLIPSIS] = "...", [T_COLON] = ":", [T_SEMI] = ";", [T_ARROW] = "=>",
    [T_PLUS] = "+", [T_MINUS] = "-", [T_STAR] = "*", [T_SLASH] = "/", [T_PERCENT] = "%",
    [T_STARSTAR] = "**", [T_AMP] = "&", [T_PIPE] = "|", [T_CARET] = "^", [T_TILDE] = "~",
    [T_SHL] = "<<", [T_SHR] = ">>", [T_BANG] = "!", [T_EQ] = "=", [T_EQEQ] = "==",
    [T_BANGEQ] = "!=", [T_LT] = "<", [T_LE] = "<=", [T_GT] = ">", [T_GE] = ">=",
    [T_ANDAND] = "&&", [T_OROR] = "||", [T_QQ] = "??", [T_PLUSEQ] = "+=", [T_MINUSEQ] = "-=",
    [T_STAREQ] = "*=", [T_SLASHEQ] = "/=", [T_PERCENTEQ] = "%=",
    [T_LET] = "let", [T_CONST] = "const", [T_FN] = "fn", [T_RETURN] = "return", [T_IF] = "if",
    [T_ELSE] = "else", [T_WHILE] = "while", [T_FOR] = "for", [T_IN] = "in", [T_BREAK] = "break",
    [T_CONTINUE] = "continue", [T_MATCH] = "match", [T_CLASS] = "class", [T_THIS] = "this",
    [T_SUPER] = "super", [T_TRY] = "try", [T_CATCH] = "catch", [T_FINALLY] = "finally",
    [T_THROW] = "throw", [T_IMPORT] = "import", [T_AS] = "as", [T_TRUE] = "true",
    [T_FALSE] = "false", [T_NIL] = "nil", [T_YIELD] = "yield", [T_IS] = "is",
};

const char *token_name(TokType t) { return tok_names[t] ? tok_names[t] : "?"; }

void lexer_init(Lexer *L, const char *src, size_t len, DiagList *diags) {
    memset(L, 0, sizeof *L);
    L->src = src;
    L->len = len;
    L->line = 1;
    L->col = 1;
    L->last = T_NEWLINE;
    L->diags = diags;
    /* 跳过 UTF-8 BOM 与 shebang 行 */
    if (len >= 3 && (unsigned char)src[0] == 0xEF && (unsigned char)src[1] == 0xBB &&
        (unsigned char)src[2] == 0xBF)
        L->pos = 3;
    if (L->pos + 1 < len && src[L->pos] == '#' && src[L->pos + 1] == '!')
        while (L->pos < len && src[L->pos] != '\n') L->pos++;
}

void lexer_free(Lexer *L) {
    free(L->nest);
    free(L->quotes);
    free(L->comments);
    L->nest = L->quotes = NULL;
    L->comments = NULL;
}

static void lex_error(Lexer *L, MsgId id, int line, int col, int len, char *msg) {
    diag_add(L->diags, id, line, col, len, msg);
}

static int peekc(Lexer *L, size_t off) {
    return L->pos + off < L->len ? (unsigned char)L->src[L->pos + off] : -1;
}

/* 前进一个字节；列号按码点计 */
static void adv(Lexer *L) {
    unsigned char c = (unsigned char)L->src[L->pos++];
    if (c == '\n') {
        L->line++;
        L->col = 1;
    } else if ((c & 0xC0) != 0x80) {
        L->col++;
    }
}

static void nest_push(Lexer *L, char c) {
    if (L->nest_len == L->nest_cap) {
        L->nest_cap = L->nest_cap ? L->nest_cap * 2 : 32;
        L->nest = xrealloc(L->nest, (size_t)L->nest_cap);
    }
    L->nest[L->nest_len++] = c;
}

static char nest_top(Lexer *L) { return L->nest_len ? L->nest[L->nest_len - 1] : 0; }

static void quote_push(Lexer *L, char c) {
    if (L->quote_len == L->quote_cap) {
        L->quote_cap = L->quote_cap ? L->quote_cap * 2 : 8;
        L->quotes = xrealloc(L->quotes, (size_t)L->quote_cap);
    }
    L->quotes[L->quote_len++] = c;
}

static bool is_ident_start(int c) { return c == '_' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c >= 0x80; }
static bool is_digit(int c) { return c >= '0' && c <= '9'; }
static bool is_ident_char(int c) { return is_ident_start(c) || is_digit(c); }

/* 上一个词法单元能否结束一条语句（决定换行是否有意义） */
static bool can_end_stmt(TokType t) {
    switch (t) {
    case T_IDENT: case T_INT: case T_FLOAT: case T_STRING: case T_RAWSTRING:
    case T_RPAREN: case T_RBRACKET: case T_RBRACE:
    case T_BREAK: case T_CONTINUE: case T_RETURN: case T_THIS:
    case T_TRUE: case T_FALSE: case T_NIL: case T_YIELD: case T_ERROR:
        return true;
    default:
        return false;
    }
}

/* 是否为全角空格 U+3000 或零宽的 U+FEFF（BOM）；两者都当作空白 */
static bool at_ideographic_space(const char *s, size_t i, size_t n) {
    if (i + 2 >= n) return false;
    unsigned char a = (unsigned char)s[i], b = (unsigned char)s[i + 1], c = (unsigned char)s[i + 2];
    return (a == 0xE3 && b == 0x80 && c == 0x80) || (a == 0xEF && b == 0xBB && c == 0xBF);
}

/* 向前看：下一行是否以 `.成员`、else、catch、finally 开头（此时换行不结束语句） */
static bool continuation_ahead(Lexer *L) {
    size_t i = L->pos;
    const char *s = L->src;
    size_t n = L->len;
    for (;;) {
        while (i < n && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n')) i++;
        if (at_ideographic_space(s, i, n)) {
            i += 3;
            continue;
        }
        if (i + 1 < n && s[i] == '/' && s[i + 1] == '/') {
            while (i < n && s[i] != '\n') i++;
            continue;
        }
        if (i + 1 < n && s[i] == '/' && s[i + 1] == '*') {
            i += 2;
            while (i + 1 < n && !(s[i] == '*' && s[i + 1] == '/')) i++;
            i = i + 2 <= n ? i + 2 : n;
            continue;
        }
        break;
    }
    if (i >= n) return false;
    if (s[i] == '.') return !(i + 1 < n && s[i + 1] == '.');
    static const char *const words[] = {"else", "catch", "finally"};
    for (int k = 0; k < 3; k++) {
        size_t wl = strlen(words[k]);
        if (i + wl <= n && memcmp(s + i, words[k], wl) == 0 &&
            (i + wl == n || !is_ident_char((unsigned char)s[i + wl])))
            return true;
    }
    return false;
}

static Token make_tok(Lexer *L, TokType t, size_t start, int line, int col) {
    Token tok;
    tok.type = t;
    tok.start = L->src + start;
    tok.len = (int)(L->pos - start);
    tok.pos = (int)start;
    tok.end = (int)L->pos;
    tok.line = line;
    tok.col = col;
    L->last = t;
    return tok;
}

static void add_comment(Lexer *L, size_t start, int line) {
    if (!L->keep_comments) return;
    /* 字符串插值内部的注释属于字符串字面量本身（格式化时整段原样拷贝），不单独登记 */
    if (L->quote_len > 0) return;
    if (L->ncomments == L->ccomments) {
        L->ccomments = L->ccomments ? L->ccomments * 2 : 16;
        L->comments = xrealloc(L->comments, sizeof(Comment) * (size_t)L->ccomments);
    }
    Comment *c = &L->comments[L->ncomments++];
    c->pos = (int)start;
    c->end = (int)L->pos;
    c->line = line;
    /* 判断注释之前本行是否只有空白 */
    size_t i = start;
    bool own = true;
    while (i > 0 && L->src[i - 1] != '\n') {
        char ch = L->src[i - 1];
        if (ch != ' ' && ch != '\t' && ch != '\r') {
            own = false;
            break;
        }
        i--;
    }
    c->own_line = own;
}

/* 扫描字符串主体。start 为词素起点（含引号或插值结束的 `}`），调用时 pos 已越过它 */
static Token scan_string(Lexer *L, char quote, size_t start, int line, int col) {
    size_t content = L->pos;
    for (;;) {
        int c = peekc(L, 0);
        if (c < 0 || c == '\n') {
            lex_error(L, E0103, line, col, 1, trf(E0103));
            Token t = make_tok(L, T_ERROR, start, line, col);
            return t;
        }
        if (c == quote) {
            Token t;
            size_t cend = L->pos;
            adv(L);
            t = make_tok(L, T_STRING, start, line, col);
            t.start = L->src + content;
            t.len = (int)(cend - content);
            return t;
        }
        if (c == '\\') {
            adv(L);
            if (peekc(L, 0) >= 0 && peekc(L, 0) != '\n') adv(L);
            continue;
        }
        if (c == '$' && peekc(L, 1) == '{') {
            size_t cend = L->pos;
            adv(L);
            adv(L);
            quote_push(L, quote);
            nest_push(L, 'I');
            Token t = make_tok(L, T_INTERP, start, line, col);
            t.start = L->src + content;
            t.len = (int)(cend - content);
            return t;
        }
        adv(L);
    }
}

static Token scan_number(Lexer *L, size_t start, int line, int col) {
    TokType type = T_INT;
    bool bad = false;
    if (peekc(L, 0) == '0' && (peekc(L, 1) == 'x' || peekc(L, 1) == 'X' || peekc(L, 1) == 'b' ||
                               peekc(L, 1) == 'B' || peekc(L, 1) == 'o' || peekc(L, 1) == 'O')) {
        int base = (peekc(L, 1) | 0x20) == 'x' ? 16 : (peekc(L, 1) | 0x20) == 'b' ? 2 : 8;
        adv(L);
        adv(L);
        int digits = 0;
        for (;;) {
            int c = peekc(L, 0);
            if (c == '_') {
                adv(L);
                continue;
            }
            int v = is_digit(c) ? c - '0' : ((c | 0x20) >= 'a' && (c | 0x20) <= 'f') ? (c | 0x20) - 'a' + 10 : 99;
            if (!is_ident_char(c)) break;
            if (v >= base) bad = true;
            digits++;
            adv(L);
        }
        if (digits == 0) bad = true;
    } else {
        while (is_digit(peekc(L, 0)) || peekc(L, 0) == '_') adv(L);
        if (peekc(L, 0) == '.' && is_digit(peekc(L, 1))) {
            type = T_FLOAT;
            adv(L);
            while (is_digit(peekc(L, 0)) || peekc(L, 0) == '_') adv(L);
        }
        if ((peekc(L, 0) | 0x20) == 'e' &&
            (is_digit(peekc(L, 1)) || ((peekc(L, 1) == '+' || peekc(L, 1) == '-') && is_digit(peekc(L, 2))))) {
            type = T_FLOAT;
            adv(L);
            if (peekc(L, 0) == '+' || peekc(L, 0) == '-') adv(L);
            while (is_digit(peekc(L, 0))) adv(L);
        }
        if (is_ident_start(peekc(L, 0))) {
            bad = true;
            while (is_ident_char(peekc(L, 0))) adv(L);
        }
    }
    if (bad) {
        int n = (int)(L->pos - start);
        lex_error(L, E0106, line, col, n, trf(E0106));
        return make_tok(L, T_ERROR, start, line, col);
    }
    return make_tok(L, type, start, line, col);
}

Token lexer_next(Lexer *L) {
    for (;;) {
        int c = peekc(L, 0);
        if (c == ' ' || c == '\t' || c == '\r') {
            adv(L);
            continue;
        }
        if (at_ideographic_space(L->src, L->pos, L->len)) {
            adv(L);
            adv(L);
            adv(L);
            continue;
        }
        if (c == '\n') {
            size_t start = L->pos;
            int line = L->line, col = L->col;
            adv(L);
            char top = nest_top(L);
            if (top != '(' && top != '[' && top != 'I' && can_end_stmt(L->last) && !continuation_ahead(L)) {
                Token t = make_tok(L, T_NEWLINE, start, line, col);
                return t;
            }
            continue;
        }
        if (c == '/' && peekc(L, 1) == '/') {
            size_t start = L->pos;
            int line = L->line;
            while (peekc(L, 0) >= 0 && peekc(L, 0) != '\n') adv(L);
            add_comment(L, start, line);
            continue;
        }
        if (c == '/' && peekc(L, 1) == '*') {
            size_t start = L->pos;
            int line = L->line, col = L->col;
            adv(L);
            adv(L);
            bool closed = false;
            while (peekc(L, 0) >= 0) {
                if (peekc(L, 0) == '*' && peekc(L, 1) == '/') {
                    adv(L);
                    adv(L);
                    closed = true;
                    break;
                }
                adv(L);
            }
            if (!closed) lex_error(L, E0107, line, col, 2, trf(E0107));
            else add_comment(L, start, line);
            continue;
        }
        break;
    }

    size_t start = L->pos;
    int line = L->line, col = L->col;
    int c = peekc(L, 0);
    if (c < 0) {
        Token t = make_tok(L, T_EOF, start, line, col);
        return t;
    }
    if (is_digit(c)) return scan_number(L, start, line, col);
    if (is_ident_start(c)) {
        while (is_ident_char(peekc(L, 0)) && !at_ideographic_space(L->src, L->pos, L->len)) adv(L);
        size_t n = L->pos - start;
        TokType type = T_IDENT;
        for (size_t i = 0; i < sizeof keywords / sizeof keywords[0]; i++) {
            if (strlen(keywords[i].word) == n && memcmp(keywords[i].word, L->src + start, n) == 0) {
                type = keywords[i].type;
                break;
            }
        }
        /* 错误恢复：这些关键字只能出现在语句开头，绝不会直接出现在 ( 或 [ 里面。
         * 如果此时还有未闭合的括号，说明前面漏了右括号——丢弃它们，让换行重新生效。 */
        if (type == T_LET || type == T_CONST || type == T_CLASS || type == T_WHILE || type == T_FOR ||
            type == T_RETURN || type == T_IMPORT || type == T_TRY || type == T_THROW || type == T_BREAK ||
            type == T_CONTINUE) {
            while (L->nest_len && (nest_top(L) == '(' || nest_top(L) == '[')) L->nest_len--;
        }
        return make_tok(L, type, start, line, col);
    }
    adv(L);
    TokType t;
    switch (c) {
    case '"':
    case '\'':
        return scan_string(L, (char)c, start, line, col);
    case '`': {
        size_t content = L->pos;
        while (peekc(L, 0) >= 0 && peekc(L, 0) != '`') adv(L);
        if (peekc(L, 0) < 0) {
            lex_error(L, E0103, line, col, 1, trf(E0103));
            return make_tok(L, T_ERROR, start, line, col);
        }
        size_t cend = L->pos;
        adv(L);
        Token tok = make_tok(L, T_RAWSTRING, start, line, col);
        tok.start = L->src + content;
        tok.len = (int)(cend - content);
        return tok;
    }
    case '(': nest_push(L, '('); t = T_LPAREN; break;
    case '[': nest_push(L, '['); t = T_LBRACKET; break;
    case '{': nest_push(L, '{'); t = T_LBRACE; break;
    case ')':
        if (nest_top(L) == '(') L->nest_len--;
        t = T_RPAREN;
        break;
    case ']':
        if (nest_top(L) == '[') L->nest_len--;
        t = T_RBRACKET;
        break;
    case '}':
        /* 错误恢复：丢弃未闭合的圆括号 / 方括号 */
        while (L->nest_len && (nest_top(L) == '(' || nest_top(L) == '[')) L->nest_len--;
        if (nest_top(L) == 'I') {
            /* 插值表达式结束，继续扫描字符串 */
            L->nest_len--;
            char q = L->quotes[--L->quote_len];
            return scan_string(L, q, start, line, col);
        }
        if (nest_top(L) == '{') L->nest_len--;
        t = T_RBRACE;
        break;
    case ',': t = T_COMMA; break;
    case ':': t = T_COLON; break;
    case ';': t = T_SEMI; break;
    case '~': t = T_TILDE; break;
    case '^': t = T_CARET; break;
    case '.':
        if (peekc(L, 0) == '.') {
            adv(L);
            if (peekc(L, 0) == '.') {
                adv(L);
                t = T_ELLIPSIS;
            } else if (peekc(L, 0) == '=') {
                adv(L);
                t = T_DOTDOTEQ;
            } else {
                t = T_DOTDOT;
            }
        } else {
            t = T_DOT;
        }
        break;
    case '+': t = peekc(L, 0) == '=' ? (adv(L), T_PLUSEQ) : T_PLUS; break;
    case '-': t = peekc(L, 0) == '=' ? (adv(L), T_MINUSEQ) : T_MINUS; break;
    case '*':
        if (peekc(L, 0) == '*') {
            adv(L);
            t = T_STARSTAR;
        } else {
            t = peekc(L, 0) == '=' ? (adv(L), T_STAREQ) : T_STAR;
        }
        break;
    case '/': t = peekc(L, 0) == '=' ? (adv(L), T_SLASHEQ) : T_SLASH; break;
    case '%': t = peekc(L, 0) == '=' ? (adv(L), T_PERCENTEQ) : T_PERCENT; break;
    case '&': t = peekc(L, 0) == '&' ? (adv(L), T_ANDAND) : T_AMP; break;
    case '|': t = peekc(L, 0) == '|' ? (adv(L), T_OROR) : T_PIPE; break;
    case '!': t = peekc(L, 0) == '=' ? (adv(L), T_BANGEQ) : T_BANG; break;
    case '=':
        if (peekc(L, 0) == '=') {
            adv(L);
            t = T_EQEQ;
        } else if (peekc(L, 0) == '>') {
            adv(L);
            t = T_ARROW;
        } else {
            t = T_EQ;
        }
        break;
    case '<':
        if (peekc(L, 0) == '<') {
            adv(L);
            t = T_SHL;
        } else {
            t = peekc(L, 0) == '=' ? (adv(L), T_LE) : T_LT;
        }
        break;
    case '>':
        if (peekc(L, 0) == '>') {
            adv(L);
            t = T_SHR;
        } else {
            t = peekc(L, 0) == '=' ? (adv(L), T_GE) : T_GT;
        }
        break;
    case '?':
        if (peekc(L, 0) == '?') {
            adv(L);
            t = T_QQ;
            break;
        }
        /* fallthrough */
    default: {
        char shown[16];
        if (c >= 0x20 && c < 0x7f) snprintf(shown, sizeof shown, "%c", c);
        else snprintf(shown, sizeof shown, "\\x%02X", c);
        lex_error(L, E0101, line, col, 1, trf(E0101, shown));
        return make_tok(L, T_ERROR, start, line, col);
    }
    }
    return make_tok(L, t, start, line, col);
}

bool lex_unescape(const char *raw, int len, StrBuf *out) {
    for (int i = 0; i < len; i++) {
        char c = raw[i];
        if (c != '\\') {
            sb_putc(out, c);
            continue;
        }
        if (++i >= len) return false;
        switch (raw[i]) {
        case 'n': sb_putc(out, '\n'); break;
        case 't': sb_putc(out, '\t'); break;
        case 'r': sb_putc(out, '\r'); break;
        case '0': sb_putc(out, '\0'); break;
        case '\\': case '"': case '\'': case '$': case '`':
            sb_putc(out, raw[i]);
            break;
        case 'u': {
            if (i + 1 >= len || raw[i + 1] != '{') return false;
            i += 2;
            uint32_t cp = 0;
            int digits = 0;
            while (i < len && raw[i] != '}') {
                int ch = (unsigned char)raw[i] | 0x20;
                int v = is_digit((unsigned char)raw[i]) ? raw[i] - '0' : (ch >= 'a' && ch <= 'f') ? ch - 'a' + 10 : -1;
                if (v < 0 || ++digits > 6) return false;
                cp = cp * 16 + (uint32_t)v;
                i++;
            }
            if (i >= len || digits == 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return false;
            char buf[4];
            int k = utf8_encode(cp, buf);
            sb_append(out, buf, (size_t)k);
            break;
        }
        default:
            return false;
        }
    }
    return true;
}
