/* 小型正则引擎：先解析成语法树，再编译为指令，由 Pike VM（Thompson NFA 模拟）执行。
 * 不回溯，所以没有指数级爆炸；按码点匹配，支持捕获组、惰性量词、字符类、锚点和 \b。 */
#include "lumen.h"

enum { R_CHAR, R_ANY, R_CLASS, R_CAT, R_ALT, R_REPEAT, R_GROUP, R_BOL, R_EOL, R_WORDB, R_NWORDB, R_EMPTY };

typedef struct RNode RNode;
struct RNode {
    int kind;
    uint32_t ch;
    int cls;
    int min, max; /* max = -1 表示无上限 */
    bool greedy;
    int cap; /* 捕获组编号，-1 为非捕获 */
    RNode *a, *b;
};

typedef struct {
    uint32_t lo, hi;
} RRange;

typedef struct {
    RRange *ranges;
    int n, cap;
    bool negated;
} RClass;

enum { I_CHAR, I_ANY, I_CLASS, I_SPLIT, I_JMP, I_SAVE, I_MATCH, I_BOL, I_EOL, I_WORDB, I_NWORDB };

typedef struct {
    int op;
    uint32_t ch;
    int x, y;
} RInst;

#define RE_MAX_GROUPS 10
#define RE_MAX_PROG 4000
#define RE_MAX_DEPTH 100
#define RE_STEP_BUDGET 20000000L

struct Regex {
    RInst *prog;
    int nprog, cprog;
    RClass *classes;
    int nclasses, cclasses;
    int ngroups;
    RNode **nodes;
    int nnodes, cnodes;
    /* 解析状态 */
    const char *pat;
    size_t len, pos;
    const char *err;
    int depth;
};

static RNode *new_rnode(Regex *re, int kind) {
    RNode *n = xmalloc(sizeof(RNode));
    memset(n, 0, sizeof *n);
    n->kind = kind;
    n->cap = -1;
    if (re->nnodes == re->cnodes) {
        re->cnodes = re->cnodes ? re->cnodes * 2 : 32;
        re->nodes = xrealloc(re->nodes, sizeof(RNode *) * (size_t)re->cnodes);
    }
    re->nodes[re->nnodes++] = n;
    return n;
}

static int new_class(Regex *re) {
    if (re->nclasses == re->cclasses) {
        re->cclasses = re->cclasses ? re->cclasses * 2 : 8;
        re->classes = xrealloc(re->classes, sizeof(RClass) * (size_t)re->cclasses);
    }
    RClass *c = &re->classes[re->nclasses];
    c->ranges = NULL;
    c->n = c->cap = 0;
    c->negated = false;
    return re->nclasses++;
}

static void class_add(Regex *re, int ci, uint32_t lo, uint32_t hi) {
    RClass *c = &re->classes[ci];
    if (c->n == c->cap) {
        c->cap = c->cap ? c->cap * 2 : 8;
        c->ranges = xrealloc(c->ranges, sizeof(RRange) * (size_t)c->cap);
    }
    c->ranges[c->n].lo = lo;
    c->ranges[c->n].hi = hi;
    c->n++;
}

/* 把 \d \w \s（及大写取反形式）加入字符类 */
static bool class_add_escape(Regex *re, int ci, int c) {
    switch (c) {
    case 'd': class_add(re, ci, '0', '9'); return true;
    case 'w':
        class_add(re, ci, 'a', 'z');
        class_add(re, ci, 'A', 'Z');
        class_add(re, ci, '0', '9');
        class_add(re, ci, '_', '_');
        return true;
    case 's':
        class_add(re, ci, ' ', ' ');
        class_add(re, ci, '\t', '\r');
        class_add(re, ci, 0x3000, 0x3000);
        return true;
    case 'D':
        class_add(re, ci, 0, '0' - 1);
        class_add(re, ci, '9' + 1, 0x10FFFF);
        return true;
    case 'W':
        class_add(re, ci, 0, '0' - 1);
        class_add(re, ci, '9' + 1, 'A' - 1);
        class_add(re, ci, 'Z' + 1, '_' - 1);
        class_add(re, ci, '_' + 1, 'a' - 1);
        class_add(re, ci, 'z' + 1, 0x10FFFF);
        return true;
    case 'S':
        class_add(re, ci, 0, '\t' - 1);
        class_add(re, ci, '\r' + 1, ' ' - 1);
        class_add(re, ci, ' ' + 1, 0x2FFF);
        class_add(re, ci, 0x3001, 0x10FFFF);
        return true;
    default:
        return false;
    }
}

static bool re_eof(Regex *re) { return re->pos >= re->len; }

static uint32_t re_next_cp(Regex *re) {
    uint32_t cp = 0;
    int k = utf8_decode((const unsigned char *)re->pat + re->pos, re->len - re->pos, &cp);
    if (k == 0) {
        k = 1;
        cp = (unsigned char)re->pat[re->pos];
    }
    re->pos += (size_t)k;
    return cp;
}

static uint32_t simple_escape(uint32_t c) {
    switch (c) {
    case 'n': return '\n';
    case 't': return '\t';
    case 'r': return '\r';
    case 'f': return '\f';
    case 'v': return '\v';
    case '0': return 0;
    default: return c;
    }
}

static RNode *parse_alt(Regex *re);

static RNode *parse_atom(Regex *re) {
    uint32_t c = re_next_cp(re);
    switch (c) {
    case '(': {
        RNode *g = new_rnode(re, R_GROUP);
        if (re->pos + 1 < re->len && re->pat[re->pos] == '?' && re->pat[re->pos + 1] == ':') {
            re->pos += 2;
        } else if (re->pos < re->len && re->pat[re->pos] == '?') {
            re->err = "unsupported group syntax";
            return g;
        } else {
            if (re->ngroups >= RE_MAX_GROUPS) {
                re->err = "too many groups";
                return g;
            }
            g->cap = re->ngroups++;
        }
        if (++re->depth > RE_MAX_DEPTH) {
            re->err = "nesting too deep";
            return g;
        }
        g->a = parse_alt(re);
        re->depth--;
        if (re->err) return g;
        if (re_eof(re) || re->pat[re->pos] != ')') {
            re->err = "missing )";
            return g;
        }
        re->pos++;
        return g;
    }
    case '[': {
        RNode *n = new_rnode(re, R_CLASS);
        int ci = new_class(re);
        n->cls = ci;
        if (!re_eof(re) && re->pat[re->pos] == '^') {
            re->classes[ci].negated = true;
            re->pos++;
        }
        bool first = true;
        for (;;) {
            if (re_eof(re)) {
                re->err = "missing ]";
                return n;
            }
            uint32_t lo = re_next_cp(re);
            if (lo == ']' && !first) break;
            first = false;
            if (lo == '\\') {
                if (re_eof(re)) {
                    re->err = "trailing backslash";
                    return n;
                }
                uint32_t e = re_next_cp(re);
                if (e < 128 && class_add_escape(re, ci, (int)e)) continue;
                lo = simple_escape(e);
            }
            uint32_t hi = lo;
            if (re->pos + 1 < re->len && re->pat[re->pos] == '-' && re->pat[re->pos + 1] != ']') {
                re->pos++;
                hi = re_next_cp(re);
                if (hi == '\\') {
                    if (re_eof(re)) {
                        re->err = "trailing backslash";
                        return n;
                    }
                    hi = simple_escape(re_next_cp(re));
                }
                if (hi < lo) {
                    re->err = "bad character range";
                    return n;
                }
            }
            class_add(re, ci, lo, hi);
        }
        return n;
    }
    case '.':
        return new_rnode(re, R_ANY);
    case '^':
        return new_rnode(re, R_BOL);
    case '$':
        return new_rnode(re, R_EOL);
    case '\\': {
        if (re_eof(re)) {
            re->err = "trailing backslash";
            return new_rnode(re, R_EMPTY);
        }
        uint32_t e = re_next_cp(re);
        if (e == 'b') return new_rnode(re, R_WORDB);
        if (e == 'B') return new_rnode(re, R_NWORDB);
        if (e < 128 && strchr("dwsDWS", (int)e)) {
            RNode *n = new_rnode(re, R_CLASS);
            n->cls = new_class(re);
            class_add_escape(re, n->cls, (int)e);
            return n;
        }
        if (e >= '1' && e <= '9') {
            re->err = "backreferences are not supported";
            return new_rnode(re, R_EMPTY);
        }
        RNode *n = new_rnode(re, R_CHAR);
        n->ch = simple_escape(e);
        return n;
    }
    case '*':
    case '+':
    case '?':
        re->err = "nothing to repeat";
        return new_rnode(re, R_EMPTY);
    default: {
        RNode *n = new_rnode(re, R_CHAR);
        n->ch = c;
        return n;
    }
    }
}

static RNode *parse_repeat(Regex *re) {
    RNode *atom = parse_atom(re);
    while (!re->err && !re_eof(re)) {
        char c = re->pat[re->pos];
        int min, max;
        if (c == '*') {
            min = 0;
            max = -1;
            re->pos++;
        } else if (c == '+') {
            min = 1;
            max = -1;
            re->pos++;
        } else if (c == '?') {
            min = 0;
            max = 1;
            re->pos++;
        } else if (c == '{') {
            /* {m} {m,} {m,n}；不符合这个形状时当作普通字符 */
            size_t p = re->pos + 1;
            int m = 0, digits = 0;
            while (p < re->len && re->pat[p] >= '0' && re->pat[p] <= '9' && digits < 5) {
                m = m * 10 + (re->pat[p] - '0');
                p++;
                digits++;
            }
            if (digits == 0) break;
            int n = m;
            if (p < re->len && re->pat[p] == ',') {
                p++;
                n = -1;
                int d2 = 0, v = 0;
                while (p < re->len && re->pat[p] >= '0' && re->pat[p] <= '9' && d2 < 5) {
                    v = v * 10 + (re->pat[p] - '0');
                    p++;
                    d2++;
                }
                if (d2 > 0) n = v;
            }
            if (p >= re->len || re->pat[p] != '}') break;
            if (m > 1000 || n > 1000 || (n >= 0 && n < m)) {
                re->err = "bad repetition count";
                return atom;
            }
            min = m;
            max = n;
            re->pos = p + 1;
        } else {
            break;
        }
        RNode *r = new_rnode(re, R_REPEAT);
        r->a = atom;
        r->min = min;
        r->max = max;
        r->greedy = true;
        if (!re_eof(re) && re->pat[re->pos] == '?') {
            r->greedy = false;
            re->pos++;
        }
        atom = r;
    }
    return atom;
}

static RNode *parse_cat(Regex *re) {
    RNode *left = NULL;
    while (!re->err && !re_eof(re) && re->pat[re->pos] != '|' && re->pat[re->pos] != ')') {
        RNode *r = parse_repeat(re);
        if (!left) {
            left = r;
        } else {
            RNode *c = new_rnode(re, R_CAT);
            c->a = left;
            c->b = r;
            left = c;
        }
    }
    return left ? left : new_rnode(re, R_EMPTY);
}

static RNode *parse_alt(Regex *re) {
    RNode *left = parse_cat(re);
    while (!re->err && !re_eof(re) && re->pat[re->pos] == '|') {
        re->pos++;
        if (++re->depth > RE_MAX_DEPTH * 10) {
            re->err = "too many alternatives";
            return left;
        }
        RNode *right = parse_cat(re);
        RNode *a = new_rnode(re, R_ALT);
        a->a = left;
        a->b = right;
        left = a;
    }
    return left;
}

static int emit(Regex *re, int op, uint32_t ch, int x, int y) {
    if (re->nprog >= RE_MAX_PROG) {
        re->err = "pattern too large";
        return 0;
    }
    if (re->nprog == re->cprog) {
        re->cprog = re->cprog ? re->cprog * 2 : 64;
        re->prog = xrealloc(re->prog, sizeof(RInst) * (size_t)re->cprog);
    }
    RInst *i = &re->prog[re->nprog];
    i->op = op;
    i->ch = ch;
    i->x = x;
    i->y = y;
    return re->nprog++;
}

static void gen(Regex *re, RNode *n, int depth) {
    if (re->err) return;
    /* CAT / ALT 链是左深的，深度过大时拒绝，避免递归过深 */
    if (depth > 3000) {
        re->err = "pattern too large";
        return;
    }
    switch (n->kind) {
    case R_CHAR: emit(re, I_CHAR, n->ch, 0, 0); break;
    case R_ANY: emit(re, I_ANY, 0, 0, 0); break;
    case R_CLASS: emit(re, I_CLASS, 0, n->cls, 0); break;
    case R_BOL: emit(re, I_BOL, 0, 0, 0); break;
    case R_EOL: emit(re, I_EOL, 0, 0, 0); break;
    case R_WORDB: emit(re, I_WORDB, 0, 0, 0); break;
    case R_NWORDB: emit(re, I_NWORDB, 0, 0, 0); break;
    case R_EMPTY: break;
    case R_CAT:
        gen(re, n->a, depth + 1);
        gen(re, n->b, depth + 1);
        break;
    case R_ALT: {
        int split = emit(re, I_SPLIT, 0, 0, 0);
        gen(re, n->a, depth + 1);
        int jmp = emit(re, I_JMP, 0, 0, 0);
        if (re->err) return;
        re->prog[split].x = split + 1;
        re->prog[split].y = re->nprog;
        gen(re, n->b, depth + 1);
        if (re->err) return;
        re->prog[jmp].x = re->nprog;
        break;
    }
    case R_GROUP:
        if (n->cap >= 0) emit(re, I_SAVE, 0, 2 * n->cap, 0);
        gen(re, n->a, depth + 1);
        if (n->cap >= 0) emit(re, I_SAVE, 0, 2 * n->cap + 1, 0);
        break;
    case R_REPEAT: {
        for (int i = 0; i < n->min && !re->err; i++) gen(re, n->a, depth + 1);
        if (n->max < 0) {
            /* L1: split L2, L3; L2: body; jmp L1; L3: */
            int split = emit(re, I_SPLIT, 0, 0, 0);
            gen(re, n->a, depth + 1);
            int jmp = emit(re, I_JMP, 0, split, 0);
            (void)jmp;
            if (re->err) return;
            re->prog[split].x = n->greedy ? split + 1 : re->nprog;
            re->prog[split].y = n->greedy ? re->nprog : split + 1;
        } else {
            /* (body)? 重复 max-min 次，每个都可以直接跳到末尾 */
            int count = n->max - n->min;
            int *splits = count > 0 ? xmalloc(sizeof(int) * (size_t)count) : NULL;
            int made = 0;
            for (int i = 0; i < count && !re->err; i++) {
                splits[made++] = emit(re, I_SPLIT, 0, 0, 0);
                gen(re, n->a, depth + 1);
            }
            if (!re->err) {
                for (int i = 0; i < made; i++) {
                    re->prog[splits[i]].x = n->greedy ? splits[i] + 1 : re->nprog;
                    re->prog[splits[i]].y = n->greedy ? re->nprog : splits[i] + 1;
                }
            }
            free(splits);
        }
        break;
    }
    }
}

void regex_free(Regex *re) {
    if (!re) return;
    for (int i = 0; i < re->nnodes; i++) free(re->nodes[i]);
    free(re->nodes);
    for (int i = 0; i < re->nclasses; i++) free(re->classes[i].ranges);
    free(re->classes);
    free(re->prog);
    free(re);
}

Regex *regex_compile(const char *pat, size_t len, const char **err) {
    Regex *re = xmalloc(sizeof(Regex));
    memset(re, 0, sizeof *re);
    re->pat = pat;
    re->len = len;
    re->ngroups = 1;
    RNode *root = parse_alt(re);
    if (!re->err && !re_eof(re)) re->err = "unmatched )";
    if (!re->err) {
        emit(re, I_SAVE, 0, 0, 0);
        gen(re, root, 0);
        emit(re, I_SAVE, 0, 1, 0);
        emit(re, I_MATCH, 0, 0, 0);
    }
    if (re->err) {
        *err = re->err;
        regex_free(re);
        return NULL;
    }
    /* 语法树不再需要 */
    for (int i = 0; i < re->nnodes; i++) free(re->nodes[i]);
    free(re->nodes);
    re->nodes = NULL;
    re->nnodes = 0;
    re->pat = NULL;
    return re;
}

int regex_ngroups(Regex *re) { return re->ngroups; }

/* ---------- Pike VM ---------- */

typedef struct {
    int pc;
    int caps[2 * RE_MAX_GROUPS];
} RThread;

typedef struct {
    RThread *t;
    int n;
} RList;

typedef struct {
    Regex *re;
    const char *s;
    size_t len;
    int *mark;
    int gen;
    long budget;
    int ncap;
} RExec;

static bool is_word_cp(uint32_t c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c >= 0x80;
}

static bool word_before(RExec *x, size_t pos) {
    if (pos == 0) return false;
    size_t p = pos - 1;
    while (p > 0 && ((unsigned char)x->s[p] & 0xC0) == 0x80) p--;
    uint32_t cp = 0;
    if (utf8_decode((const unsigned char *)x->s + p, x->len - p, &cp) == 0) cp = (unsigned char)x->s[p];
    return is_word_cp(cp);
}

static bool word_at(RExec *x, size_t pos) {
    if (pos >= x->len) return false;
    uint32_t cp = 0;
    if (utf8_decode((const unsigned char *)x->s + pos, x->len - pos, &cp) == 0) cp = (unsigned char)x->s[pos];
    return is_word_cp(cp);
}

static bool class_match(RClass *c, uint32_t cp) {
    bool in = false;
    for (int i = 0; i < c->n; i++) {
        if (cp >= c->ranges[i].lo && cp <= c->ranges[i].hi) {
            in = true;
            break;
        }
    }
    return in != c->negated;
}

/* 沿 ε 边展开，把线程加入列表（递归深度不超过程序长度） */
static void add_thread(RExec *x, RList *l, int pc, int *caps, size_t pos) {
    if (x->mark[pc] == x->gen) return;
    x->mark[pc] = x->gen;
    x->budget--;
    RInst *i = &x->re->prog[pc];
    switch (i->op) {
    case I_JMP:
        add_thread(x, l, i->x, caps, pos);
        break;
    case I_SPLIT:
        add_thread(x, l, i->x, caps, pos);
        add_thread(x, l, i->y, caps, pos);
        break;
    case I_SAVE: {
        int old = caps[i->x];
        caps[i->x] = (int)pos;
        add_thread(x, l, pc + 1, caps, pos);
        caps[i->x] = old;
        break;
    }
    case I_BOL:
        if (pos == 0 || x->s[pos - 1] == '\n') add_thread(x, l, pc + 1, caps, pos);
        break;
    case I_EOL:
        if (pos == x->len || x->s[pos] == '\n') add_thread(x, l, pc + 1, caps, pos);
        break;
    case I_WORDB:
        if (word_before(x, pos) != word_at(x, pos)) add_thread(x, l, pc + 1, caps, pos);
        break;
    case I_NWORDB:
        if (word_before(x, pos) == word_at(x, pos)) add_thread(x, l, pc + 1, caps, pos);
        break;
    default: {
        RThread *t = &l->t[l->n++];
        t->pc = pc;
        memcpy(t->caps, caps, sizeof(int) * (size_t)x->ncap);
        break;
    }
    }
}

int regex_search(Regex *re, const char *s, size_t len, size_t start, int *caps, int max_caps) {
    RExec x;
    x.re = re;
    x.s = s;
    x.len = len;
    x.gen = 0;
    x.budget = RE_STEP_BUDGET;
    x.ncap = 2 * re->ngroups;
    x.mark = xmalloc(sizeof(int) * (size_t)re->nprog);
    for (int i = 0; i < re->nprog; i++) x.mark[i] = -1;
    RList clist, nlist;
    clist.t = xmalloc(sizeof(RThread) * (size_t)re->nprog);
    nlist.t = xmalloc(sizeof(RThread) * (size_t)re->nprog);
    clist.n = nlist.n = 0;
    int init[2 * RE_MAX_GROUPS];
    int best[2 * RE_MAX_GROUPS];
    for (int i = 0; i < 2 * RE_MAX_GROUPS; i++) init[i] = best[i] = -1;
    bool matched = false;
    int result = 0;
    size_t pos = start;
    for (;;) {
        /* 还没匹配到时，在每个位置都尝试开始一次新的匹配（最低优先级） */
        if (!matched) {
            x.gen++;
            /* 需要保留 clist 中已有线程的标记：重新标记 */
            for (int i = 0; i < clist.n; i++) x.mark[clist.t[i].pc] = x.gen;
            add_thread(&x, &clist, 0, init, pos);
        }
        uint32_t cp = 0;
        int w = 0;
        if (pos < len) {
            w = utf8_decode((const unsigned char *)s + pos, len - pos, &cp);
            if (w == 0) {
                w = 1;
                cp = (unsigned char)s[pos];
            }
        }
        if (clist.n == 0) {
            if (matched || pos >= len) break;
            if (--x.budget < 0) {
                result = -1;
                goto done;
            }
            pos += (size_t)w;
            continue;
        }
        x.gen++;
        nlist.n = 0;
        for (int i = 0; i < clist.n; i++) {
            RThread *t = &clist.t[i];
            RInst *in = &re->prog[t->pc];
            x.budget--;
            bool step = false;
            switch (in->op) {
            case I_MATCH:
                memcpy(best, t->caps, sizeof(int) * (size_t)x.ncap);
                matched = true;
                /* 优先级更低的线程全部丢弃 */
                i = clist.n;
                break;
            case I_CHAR: step = pos < len && cp == in->ch; break;
            case I_ANY: step = pos < len && cp != '\n'; break;
            case I_CLASS: step = pos < len && class_match(&re->classes[in->x], cp); break;
            default: break;
            }
            if (step) add_thread(&x, &nlist, t->pc + 1, t->caps, pos + (size_t)w);
        }
        if (x.budget < 0) {
            result = -1;
            goto done;
        }
        RList tmp = clist;
        clist = nlist;
        nlist = tmp;
        if (pos >= len) {
            /* 输入结束：再处理一轮只可能命中 MATCH 的线程 */
            for (int i = 0; i < clist.n; i++) {
                if (re->prog[clist.t[i].pc].op == I_MATCH) {
                    memcpy(best, clist.t[i].caps, sizeof(int) * (size_t)x.ncap);
                    matched = true;
                    break;
                }
            }
            break;
        }
        pos += (size_t)w;
    }
    result = matched ? 1 : 0;
    if (matched) {
        for (int i = 0; i < max_caps; i++) caps[i] = i < x.ncap ? best[i] : -1;
    }
done:
    free(x.mark);
    free(clist.t);
    free(nlist.t);
    return result;
}

/* ---------- glob ---------- */

bool glob_match(const char *pat, size_t plen, const char *s, size_t slen) {
    /* 迭代式通配符匹配：* 任意串，? 任意一个码点，[abc] / [a-z] / [!abc] 字符集 */
    size_t p = 0, i = 0, star_p = (size_t)-1, star_i = 0;
    while (i < slen) {
        bool ok = false;
        size_t np = p, ni = i;
        if (p < plen) {
            uint32_t sc = 0;
            int sw = utf8_decode((const unsigned char *)s + i, slen - i, &sc);
            if (sw == 0) {
                sw = 1;
                sc = (unsigned char)s[i];
            }
            if (pat[p] == '*') {
                star_p = p;
                star_i = i;
                p++;
                continue;
            }
            if (pat[p] == '?') {
                ok = true;
                np = p + 1;
                ni = i + (size_t)sw;
            } else if (pat[p] == '[') {
                size_t q = p + 1;
                bool neg = q < plen && (pat[q] == '!' || pat[q] == '^');
                if (neg) q++;
                bool in = false, closed = false, first = true;
                while (q < plen) {
                    if (pat[q] == ']' && !first) {
                        closed = true;
                        q++;
                        break;
                    }
                    first = false;
                    uint32_t lo = 0, hi;
                    int k = utf8_decode((const unsigned char *)pat + q, plen - q, &lo);
                    if (k == 0) {
                        k = 1;
                        lo = (unsigned char)pat[q];
                    }
                    q += (size_t)k;
                    hi = lo;
                    if (q + 1 < plen && pat[q] == '-' && pat[q + 1] != ']') {
                        q++;
                        k = utf8_decode((const unsigned char *)pat + q, plen - q, &hi);
                        if (k == 0) {
                            k = 1;
                            hi = (unsigned char)pat[q];
                        }
                        q += (size_t)k;
                    }
                    if (sc >= lo && sc <= hi) in = true;
                }
                if (closed) {
                    ok = in != neg;
                    np = q;
                    ni = i + (size_t)sw;
                } else {
                    /* 没有闭合的 [ 当作普通字符 */
                    ok = sc == '[';
                    np = p + 1;
                    ni = i + (size_t)sw;
                }
            } else {
                uint32_t pc = 0;
                int pw = utf8_decode((const unsigned char *)pat + p, plen - p, &pc);
                if (pw == 0) {
                    pw = 1;
                    pc = (unsigned char)pat[p];
                }
                if (pc == '\\' && p + (size_t)pw < plen) {
                    p += (size_t)pw;
                    pw = utf8_decode((const unsigned char *)pat + p, plen - p, &pc);
                    if (pw == 0) {
                        pw = 1;
                        pc = (unsigned char)pat[p];
                    }
                }
                ok = pc == sc;
                np = p + (size_t)pw;
                ni = i + (size_t)sw;
            }
        }
        if (ok) {
            p = np;
            i = ni;
        } else if (star_p != (size_t)-1) {
            /* 回退：让上一个 * 多吃一个码点 */
            star_i++;
            while (star_i < slen && ((unsigned char)s[star_i] & 0xC0) == 0x80) star_i++;
            i = star_i;
            p = star_p + 1;
        } else {
            return false;
        }
    }
    while (p < plen && pat[p] == '*') p++;
    return p == plen;
}
