/* C 层单元测试：词法分析器、UTF-8 工具、消息表、通配符、浮点格式化、格式化器 */
#include "front.h"

static int failures, checks;

#define CHECK(cond, name)                                  \
    do {                                                   \
        checks++;                                          \
        if (cond) {                                        \
            printf("ok %d - %s\n", checks, name);          \
        } else {                                           \
            failures++;                                    \
            printf("not ok %d - %s (%s:%d)\n", checks, name, __FILE__, __LINE__); \
        }                                                  \
    } while (0)

/* 把源码分词成用空格分隔的词法单元类型名，便于比较 */
static char *lex_kinds(const char *src, int *errors) {
    DiagList d;
    diag_init(&d);
    Lexer L;
    lexer_init(&L, src, strlen(src), &d);
    StrBuf sb;
    sb_init(&sb);
    for (int guard = 0; guard < 10000; guard++) {
        Token t = lexer_next(&L);
        if (sb.len) sb_putc(&sb, ' ');
        switch (t.type) {
        case T_IDENT: sb_puts(&sb, "id"); break;
        case T_INT: sb_puts(&sb, "int"); break;
        case T_FLOAT: sb_puts(&sb, "float"); break;
        case T_STRING: sb_puts(&sb, "str"); break;
        case T_RAWSTRING: sb_puts(&sb, "raw"); break;
        case T_INTERP: sb_puts(&sb, "interp"); break;
        case T_NEWLINE: sb_puts(&sb, "NL"); break;
        case T_ERROR: sb_puts(&sb, "ERR"); break;
        case T_EOF: sb_puts(&sb, "EOF"); break;
        default: sb_puts(&sb, token_name(t.type)); break;
        }
        if (t.type == T_EOF) break;
    }
    if (errors) *errors = d.count;
    lexer_free(&L);
    diag_free(&d);
    return sb.data;
}

static void check_lex(const char *src, const char *want, int want_errors) {
    int errors = 0;
    char *got = lex_kinds(src, &errors);
    bool ok = strcmp(got, want) == 0 && errors == want_errors;
    CHECK(ok, src);
    if (!ok) printf("#   got:  %s (%d errors)\n#   want: %s (%d errors)\n", got, errors, want, want_errors);
    free(got);
}

static void test_lexer(void) {
    check_lex("", "EOF", 0);
    check_lex("let x = 1", "let id = int EOF", 0);
    check_lex("a\nb", "id NL id EOF", 0);
    check_lex("a +\nb", "id + id EOF", 0);
    check_lex("f(a,\n b)\n", "id ( id , id ) NL EOF", 0);
    check_lex("[1,\n2]\n{ a\n}", "[ int , int ] NL { id NL } EOF", 0);
    check_lex("f(fn() {\n a\n })", "id ( fn ( ) { id NL } ) EOF", 0);
    check_lex("a\n  .b()\n.c", "id . id ( ) . id EOF", 0);
    check_lex("a\n..b", "id NL .. id EOF", 0);
    check_lex("}\nelse {", "} else { EOF", 0);
    check_lex("}\n// c\n\n catch e", "} catch id EOF", 0);
    check_lex("}\nelsewhere", "} NL id EOF", 0);
    check_lex("return\n1", "return NL int EOF", 0);
    check_lex("1..5 1..=5 ...x 1.5 1.e 1e5 1.5e-3 0x1F 0b11 0o7 1_000", "int .. int int ..= int ... id float int . id float float int int int int EOF", 0);
    check_lex("12abc 0x 0b12 1e+", "ERR ERR ERR ERR + EOF", 4);
    check_lex("== != <= >= && || ?? => ** << >> += -= *= /= %= ! ~ ^ & | % ; :", "== != <= >= && || ?? => ** << >> += -= *= /= %= ! ~ ^ & | % ; : EOF", 0);
    check_lex("\"plain\" 'single' `raw ${x}\nline`", "str str raw EOF", 0);
    check_lex("\"a ${b} c\"", "interp id str EOF", 0);
    check_lex("\"${a}${b}\"", "interp id interp id str EOF", 0);
    check_lex("\"${ {k: 1}[\"k\"] }\"", "interp { id : int } [ str ] str EOF", 0);
    check_lex("\"a ${\"in ${x} ner\"} z\"", "interp interp id str str EOF", 0);
    check_lex("\"\\${not}\" \"esc \\\" q\"", "str str EOF", 0);
    check_lex("\"open", "ERR EOF", 1);
    check_lex("\"open\nnext", "ERR NL id EOF", 1);
    check_lex("`open", "ERR EOF", 1);
    check_lex("a // c\nb /* x\ny */ c", "id NL id id EOF", 0);
    check_lex("/* open", "EOF", 1);
    check_lex("a @ b # c ?", "id ERR id ERR id ERR EOF", 3);
    check_lex("变量 = 値 + café_1", "id = id + id EOF", 0);
    check_lex("a\xE3\x80\x80" "b", "id id EOF", 0);
    check_lex("#!/usr/bin/env lumen\nprint", "id EOF", 0);
    check_lex("\xEF\xBB\xBFlet", "let EOF", 0);
    check_lex("\xEF\xBB\xBF\xEF\xBB\xBFx\xEF\xBB\xBFy", "id id EOF", 0);
    check_lex("letx fnn iff true1 nil", "id id id id nil EOF", 0);
    check_lex("(\nlet x", "( let id EOF", 0);
    check_lex("(a\nlet x\ny", "( id let id NL id EOF", 0);
    check_lex("a.b.c", "id . id . id EOF", 0);
    check_lex("x\n\n\n\ny", "id NL id EOF", 0);
    check_lex("\"${\n1\n}\"", "interp int str EOF", 0);
}

static void test_positions(void) {
    DiagList d;
    diag_init(&d);
    Lexer L;
    const char *src = "let 名前 = \"値\"\n  x";
    lexer_init(&L, src, strlen(src), &d);
    Token t = lexer_next(&L);
    CHECK(t.line == 1 && t.col == 1, "position of first token");
    t = lexer_next(&L);
    CHECK(t.line == 1 && t.col == 5 && t.len == 6, "identifier column counts code points");
    t = lexer_next(&L);
    CHECK(t.col == 8, "column after CJK identifier");
    t = lexer_next(&L);
    CHECK(t.type == T_STRING && t.col == 10 && t.len == 3, "string token content");
    t = lexer_next(&L);
    CHECK(t.type == T_NEWLINE, "newline token");
    t = lexer_next(&L);
    CHECK(t.line == 2 && t.col == 3, "position on second line");
    lexer_free(&L);
    diag_free(&d);
}

static void test_unescape(void) {
    StrBuf sb;
    sb_init(&sb);
    const char *raw = "a\\n\\t\\\\\\\"\\u{4e2d}\\u{1F30D}\\$";
    CHECK(lex_unescape(raw, (int)strlen(raw), &sb) && strcmp(sb.data, "a\n\t\\\"\xE4\xB8\xAD\xF0\x9F\x8C\x8D$") == 0, "unescape valid");
    sb_free(&sb);
    static const char *const bad[] = {"\\q", "\\u{}", "\\u{110000}", "\\u{D800}", "\\u{12", "\\u12", "\\", "\\u{1234567}", "\\x41"};
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        sb_init(&sb);
        CHECK(!lex_unescape(bad[i], (int)strlen(bad[i]), &sb), bad[i]);
        sb_free(&sb);
    }
}

static void test_utf8(void) {
    uint32_t cp = 0;
    CHECK(utf8_decode((const unsigned char *)"A", 1, &cp) == 1 && cp == 'A', "decode ascii");
    CHECK(utf8_decode((const unsigned char *)"\xE4\xB8\xAD", 3, &cp) == 3 && cp == 0x4E2D, "decode 3-byte");
    CHECK(utf8_decode((const unsigned char *)"\xF0\x9F\x8C\x8D", 4, &cp) == 4 && cp == 0x1F30D, "decode 4-byte");
    CHECK(utf8_decode((const unsigned char *)"\xE4\xB8", 2, &cp) == 0, "truncated sequence");
    CHECK(utf8_decode((const unsigned char *)"\xC0\x80", 2, &cp) == 0, "overlong 2-byte");
    CHECK(utf8_decode((const unsigned char *)"\xE0\x80\x80", 3, &cp) == 0, "overlong 3-byte");
    CHECK(utf8_decode((const unsigned char *)"\xED\xA0\x80", 3, &cp) == 0, "surrogate");
    CHECK(utf8_decode((const unsigned char *)"\xF4\x90\x80\x80", 4, &cp) == 0, "beyond U+10FFFF");
    CHECK(utf8_decode((const unsigned char *)"\x80", 1, &cp) == 0, "lone continuation");
    CHECK(utf8_decode((const unsigned char *)"\xFF", 1, &cp) == 0, "invalid lead byte");
    size_t bad = 0;
    CHECK(utf8_valid("ok \xE4\xB8\xAD", 6, &bad), "valid string");
    CHECK(!utf8_valid("ab\xFFzz", 5, &bad) && bad == 2, "invalid position");
    CHECK(utf8_count("a\xE4\xB8\xAD\xF0\x9F\x8C\x8D", 8) == 3, "count code points");
    char buf[4];
    bool roundtrip = true;
    static const uint32_t cps[] = {0, 0x7F, 0x80, 0x7FF, 0x800, 0xFFFF, 0x10000, 0x10FFFF};
    for (size_t i = 0; i < sizeof cps / sizeof cps[0]; i++) {
        int n = utf8_encode(cps[i], buf);
        uint32_t back = 1;
        if (utf8_decode((const unsigned char *)buf, (size_t)n, &back) != n || back != cps[i]) roundtrip = false;
    }
    CHECK(roundtrip, "encode/decode round trip at boundaries");
    CHECK(cp_width(0x4E2D) == 2 && cp_width('a') == 1 && cp_width(0x3042) == 2, "display width");
}

static void test_misc(void) {
    char buf[64];
    format_double(1.0, buf, sizeof buf);
    CHECK(strcmp(buf, "1.0") == 0, "format 1.0");
    format_double(0.1, buf, sizeof buf);
    CHECK(strcmp(buf, "0.1") == 0, "format 0.1");
    format_double(1.0 / 3.0, buf, sizeof buf);
    CHECK(strtod(buf, NULL) == 1.0 / 3.0, "format round-trips");
    format_double(1e300 * 1e10, buf, sizeof buf);
    CHECK(strcmp(buf, "inf") == 0, "format inf");
    CHECK(glob_match("*.lm", 4, "a.lm", 4), "glob star");
    CHECK(!glob_match("a?", 2, "a", 1), "glob question");
    CHECK(glob_match("[a-c]x", 6, "bx", 2), "glob class");
    CHECK(i18n_selfcheck(stderr) == 0, "message tables consistent");
    Lang l;
    CHECK(i18n_parse_lang("zh_CN.UTF-8", &l) && l == LANG_ZH, "parse zh_CN.UTF-8");
    CHECK(i18n_parse_lang("ja", &l) && l == LANG_JA, "parse ja");
    CHECK(i18n_parse_lang("C", &l) && l == LANG_EN, "parse C");
    CHECK(!i18n_parse_lang("zhx", &l) && !i18n_parse_lang("fr_FR", &l) && !i18n_parse_lang("", &l), "reject unknown languages");
    i18n_set_lang(LANG_ZH);
    char *m = trf(E0306, "f", "2", "3");
    CHECK(strcmp(m, "f() 需要 2 个参数，实际传入 3 个") == 0, "format zh message");
    free(m);
    i18n_set_lang(LANG_JA);
    m = trf(E0309, "list", "string");
    CHECK(strcmp(m, "list を string でインデックス指定することはできません") == 0, "placeholders can be reordered");
    free(m);
    i18n_set_lang(LANG_EN);
    for (int id = 0; id < MSG_COUNT; id++) {
        if (!tr_lang((MsgId)id, LANG_ZH)[0] || !tr_lang((MsgId)id, LANG_JA)[0]) {
            CHECK(false, msg_key((MsgId)id));
        }
    }
    StrBuf sb;
    sb_init(&sb);
    sb_json_str(&sb, "a\"\\\n\x01\xE4\xB8\xAD", 8);
    CHECK(strcmp(sb.data, "\"a\\\"\\\\\\n\\u0001\xE4\xB8\xAD\"") == 0, "json string escaping");
    sb_free(&sb);
}

static void test_formatter(void) {
    static const char *const cases[][2] = {
        {"let  x=1", "let x = 1\n"},
        {"", ""},
        {"\n\n\n", ""},
        {"// only comment", "// only comment\n"},
        {"a;b;c", "a\nb\nc\n"},
        {"if a{b}else{c}", "if a {\n    b\n} else {\n    c\n}\n"},
        {"f( )", "f()\n"},
        {"x = [ ]", "x = []\n"},
        {"let s = \"a  ${ b+1 }  c\"", "let s = \"a  ${ b+1 }  c\"\n"},
        {"let n = 0xFF + 1_000", "let n = 0xFF + 1_000\n"},
        {"-  -x", "--x\n"},
        {"a\n\n\n\nb", "a\n\nb\n"},
        /* 回归：重复的 BOM 曾被当成标识符，导致格式化不幂等 */
        {"\xEF\xBB\xBF\xEF\xBB\xBF", ""},
        {"\xEF\xBB\xBFx\xEF\xBB\xBF", "x\n"},
    };
    for (size_t i = 0; i < sizeof cases / sizeof cases[0]; i++) {
        DiagList d;
        diag_init(&d);
        char *out = lumen_format(cases[i][0], strlen(cases[i][0]), &d);
        bool ok = out && strcmp(out, cases[i][1]) == 0 && !lumen_format_fell_back;
        CHECK(ok, cases[i][0]);
        if (!ok) printf("#   got: %s\n", out ? out : "(null)");
        if (out) {
            char *again = lumen_format(out, strlen(out), &d);
            CHECK(again && strcmp(again, out) == 0, "idempotent");
            free(again);
        }
        free(out);
        diag_free(&d);
    }
    DiagList d;
    diag_init(&d);
    CHECK(lumen_format("let x = (", 9, &d) == NULL && d.count > 0, "format rejects syntax errors");
    diag_free(&d);
}

int main(void) {
    test_lexer();
    test_positions();
    test_unescape();
    test_utf8();
    test_misc();
    test_formatter();
    printf("# %d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
}
