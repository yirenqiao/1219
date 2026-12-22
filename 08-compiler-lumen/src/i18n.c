/* 三语消息表的查找与格式化 */
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>

#include "lumen.h"

typedef struct {
    const char *key;
    const char *text;
} MsgEntry;

static const MsgEntry table_en[] = {
#define M(id, text) {#id, text},
#include "msgs_en.h"
#undef M
};

static const MsgEntry table_zh[] = {
#define M(id, text) {#id, text},
#include "msgs_zh.h"
#undef M
};

static const MsgEntry table_ja[] = {
#define M(id, text) {#id, text},
#include "msgs_ja.h"
#undef M
};

#define COUNT(t) ((int)(sizeof(t) / sizeof((t)[0])))

static Lang current = LANG_EN;
/* 中文 / 日文表按键名解析到 MsgId 的索引（表里的顺序可以和英文不同） */
static const char *resolved[3][MSG_COUNT];
static bool resolved_ready;

static void resolve(void) {
    if (resolved_ready) return;
    resolved_ready = true;
    for (int i = 0; i < MSG_COUNT; i++) resolved[LANG_EN][i] = table_en[i].text;
    const MsgEntry *tabs[3] = {table_en, table_zh, table_ja};
    int counts[3] = {COUNT(table_en), COUNT(table_zh), COUNT(table_ja)};
    for (int l = LANG_ZH; l <= LANG_JA; l++) {
        for (int i = 0; i < MSG_COUNT; i++) {
            resolved[l][i] = NULL;
            /* 通常顺序一致，先试同一下标 */
            if (i < counts[l] && strcmp(tabs[l][i].key, table_en[i].key) == 0) {
                resolved[l][i] = tabs[l][i].text;
                continue;
            }
            for (int k = 0; k < counts[l]; k++) {
                if (strcmp(tabs[l][k].key, table_en[i].key) == 0) {
                    resolved[l][i] = tabs[l][k].text;
                    break;
                }
            }
        }
    }
}

void i18n_set_lang(Lang lang) { current = lang; }
Lang i18n_lang(void) { return current; }

const char *i18n_lang_name(Lang lang) { return lang == LANG_ZH ? "zh" : lang == LANG_JA ? "ja" : "en"; }

bool i18n_parse_lang(const char *s, Lang *out) {
    if (!s) return false;
    if (strncmp(s, "zh", 2) == 0) *out = LANG_ZH;
    else if (strncmp(s, "ja", 2) == 0) *out = LANG_JA;
    else if (strncmp(s, "en", 2) == 0 || strcmp(s, "C") == 0 || strcmp(s, "POSIX") == 0 || strncmp(s, "C.", 2) == 0) *out = LANG_EN;
    else return false;
    /* "zh"、"zh_CN.UTF-8"、"ja-JP" 之类都接受；"zhx" 这种不接受 */
    if (s[0] != 'C' && s[0] != 'P' && s[2] != '\0' && s[2] != '_' && s[2] != '-' && s[2] != '.' && s[2] != '@') return false;
    return true;
}

void i18n_init_from_env(void) {
    static const char *const vars[] = {"LUMEN_LANG", "LC_ALL", "LC_MESSAGES", "LANG"};
    for (int i = 0; i < 4; i++) {
        const char *v = getenv(vars[i]);
        Lang l;
        if (v && v[0] && i18n_parse_lang(v, &l)) {
            current = l;
            return;
        }
    }
    current = LANG_EN;
}

const char *tr_lang(MsgId id, Lang lang) {
    resolve();
    if (id < 0 || id >= MSG_COUNT) return "?";
    const char *t = resolved[lang][id];
    return t ? t : resolved[LANG_EN][id];
}

const char *tr(MsgId id) { return tr_lang(id, current); }

const char *msg_key(MsgId id) {
    if (id < 0 || id >= MSG_COUNT) return "E0000";
    return table_en[id].key;
}

bool msg_is_error(MsgId id) {
    const char *k = msg_key(id);
    return k[0] == 'E' && k[1] >= '0' && k[1] <= '9';
}

/* 模板里出现的最大占位符下标 + 1 */
static int placeholder_count(const char *t) {
    int n = 0;
    for (const char *p = t; *p; p++) {
        if (p[0] == '{' && p[1] >= '0' && p[1] <= '9' && p[2] == '}') {
            if (p[1] - '0' + 1 > n) n = p[1] - '0' + 1;
        }
    }
    return n;
}

char *trfv(MsgId id, va_list ap) {
    const char *args[10] = {0};
    int n = placeholder_count(tr_lang(id, LANG_EN));
    for (int i = 0; i < n; i++) {
        args[i] = va_arg(ap, const char *);
        if (!args[i]) args[i] = "";
    }
    const char *t = tr(id);
    StrBuf sb;
    sb_init(&sb);
    for (const char *p = t; *p; p++) {
        if (p[0] == '{' && p[1] >= '0' && p[1] <= '9' && p[2] == '}' && p[1] - '0' < n) {
            sb_puts(&sb, args[p[1] - '0']);
            p += 2;
        } else {
            sb_putc(&sb, *p);
        }
    }
    if (!sb.data) sb_append(&sb, "", 0);
    return sb.data;
}

char *trf(MsgId id, ...) {
    va_list ap;
    va_start(ap, id);
    char *s = trfv(id, ap);
    va_end(ap);
    return s;
}

const char *istr(long long n) {
    static char bufs[8][32];
    static int next;
    char *b = bufs[next];
    next = (next + 1) % 8;
    snprintf(b, 32, "%lld", n);
    return b;
}

/* 占位符集合的位掩码 */
static unsigned placeholder_mask(const char *t) {
    unsigned m = 0;
    for (const char *p = t; *p; p++)
        if (p[0] == '{' && p[1] >= '0' && p[1] <= '9' && p[2] == '}') m |= 1u << (p[1] - '0');
    return m;
}

int i18n_selfcheck(FILE *out) {
    int problems = 0;
    const MsgEntry *tabs[3] = {table_en, table_zh, table_ja};
    int counts[3] = {COUNT(table_en), COUNT(table_zh), COUNT(table_ja)};
    static const char *const names[3] = {"en", "zh", "ja"};
    for (int l = 0; l < 3; l++) {
        /* 重复键 */
        for (int i = 0; i < counts[l]; i++) {
            for (int k = i + 1; k < counts[l]; k++) {
                if (strcmp(tabs[l][i].key, tabs[l][k].key) == 0) {
                    fprintf(out, "duplicate key %s in %s\n", tabs[l][i].key, names[l]);
                    problems++;
                }
            }
            if (tabs[l][i].text[0] == '\0') {
                fprintf(out, "empty text for %s in %s\n", tabs[l][i].key, names[l]);
                problems++;
            }
        }
    }
    for (int l = 1; l < 3; l++) {
        if (counts[l] != counts[0]) {
            fprintf(out, "%s has %d keys, en has %d\n", names[l], counts[l], counts[0]);
            problems++;
        }
        for (int i = 0; i < counts[0]; i++) {
            const char *found = NULL;
            for (int k = 0; k < counts[l]; k++)
                if (strcmp(tabs[l][k].key, table_en[i].key) == 0) found = tabs[l][k].text;
            if (!found) {
                fprintf(out, "key %s missing in %s\n", table_en[i].key, names[l]);
                problems++;
            } else if (placeholder_mask(found) != placeholder_mask(table_en[i].text)) {
                fprintf(out, "placeholders differ for %s in %s\n", table_en[i].key, names[l]);
                problems++;
            }
        }
        for (int k = 0; k < counts[l]; k++) {
            bool found = false;
            for (int i = 0; i < counts[0]; i++)
                if (strcmp(tabs[l][k].key, table_en[i].key) == 0) found = true;
            if (!found) {
                fprintf(out, "extra key %s in %s\n", tabs[l][k].key, names[l]);
                problems++;
            }
        }
    }
    /* 占位符必须从 {0} 起连续编号 */
    for (int i = 0; i < counts[0]; i++) {
        unsigned m = placeholder_mask(table_en[i].text);
        if (m & (m + 1)) {
            fprintf(out, "non-contiguous placeholders in %s\n", table_en[i].key);
            problems++;
        }
    }
    fprintf(out, "i18n: %d keys x 3 languages, %d problem(s)\n", counts[0], problems);
    return problems;
}
