/* 字节码反汇编 */
#include "lumen.h"

const char *const op_names[] = {
#define OP(name, fmt, eff) #name,
#include "opcodes.h"
#undef OP
};

const signed char op_formats[] = {
#define OP(name, fmt, eff) fmt,
#include "opcodes.h"
#undef OP
};

const signed char op_effects[] = {
#define OP(name, fmt, eff) eff,
#include "opcodes.h"
#undef OP
};

static void const_comment(StrBuf *sb, ObjFunction *fn, int k) {
    if (k < 0 || k >= fn->nconsts) return;
    StrBuf tmp;
    sb_init(&tmp);
    value_to_sb(&tmp, fn->consts[k], true);
    if (tmp.len > 40) {
        size_t cut = 40;
        while (cut > 0 && ((unsigned char)tmp.data[cut] & 0xC0) == 0x80) cut--;
        tmp.data[cut] = '\0';
        tmp.len = cut;
        sb_puts(&tmp, "...");
    }
    sb_printf(sb, " ; %s", tmp.data ? tmp.data : "");
    sb_free(&tmp);
}

static void disasm_one(StrBuf *sb, ObjFunction *fn) {
    sb_printf(sb, "== %s (arity=%d", fn->name ? fn->name->chars : "<script>", fn->arity);
    if (fn->nparams != fn->arity) sb_printf(sb, "..%d", fn->nparams);
    if (fn->variadic) sb_puts(sb, ", variadic");
    if (fn->is_gen) sb_puts(sb, ", generator");
    sb_printf(sb, ", upvalues=%d, max_stack=%d, %d bytes) ==\n", fn->upvalue_count, fn->max_stack, fn->count);
    int pc = 0, last_line = -1;
    while (pc < fn->count) {
        int op = fn->code[pc];
        int col = 0;
        int line = fn_line_at(fn, pc, &col);
        if (line != last_line) sb_printf(sb, "%04d %5d  ", pc, line);
        else sb_printf(sb, "%04d     |  ", pc);
        last_line = line;
        if (op >= OP_COUNT) {
            sb_printf(sb, "?? %d\n", op);
            pc++;
            continue;
        }
        sb_printf(sb, "%-20s", op_names[op]);
        const uint8_t *c = fn->code + pc + 1;
        int rest = fn->count - pc - 1;
        switch (op_formats[op]) {
        case 0:
            pc += 1;
            break;
        case 1:
            if (rest < 1) goto truncated;
            sb_printf(sb, " %d", op == OP_INT8 ? (int)(int8_t)c[0] : c[0]);
            pc += 2;
            break;
        case 2: {
            if (rest < 2) goto truncated;
            int k = (c[0] << 8) | c[1];
            sb_printf(sb, " %d", k);
            if (op == OP_CONST || op == OP_GET_PROP || op == OP_SET_PROP || op == OP_METHOD || op == OP_CLASS ||
                op == OP_GET_SUPER || op == OP_IMPORT || op == OP_INVOKE_SPREAD || (op == OP_MAP_HAS && k != 0xffff))
                const_comment(sb, fn, k);
            if ((op == OP_GET_GLOBAL || op == OP_SET_GLOBAL || op == OP_DEF_GLOBAL) && fn->module && k < fn->module->count)
                sb_printf(sb, " ; %s", fn->module->slot_names[k]->chars);
            pc += 3;
            break;
        }
        case 3: {
            if (rest < 3) goto truncated;
            int k = (c[0] << 8) | c[1];
            sb_printf(sb, " %d %d", k, c[2]);
            const_comment(sb, fn, k);
            pc += 4;
            break;
        }
        case 4: {
            if (rest < 2) goto truncated;
            int off = (c[0] << 8) | c[1];
            sb_printf(sb, " %d ; -> %04d", off, op == OP_LOOP ? pc + 3 - off : pc + 3 + off);
            pc += 3;
            break;
        }
        case 5: {
            if (rest < 2) goto truncated;
            int k = (c[0] << 8) | c[1];
            sb_printf(sb, " %d", k);
            const_comment(sb, fn, k);
            pc += 3;
            if (k < fn->nconsts && IS_OBJ_TYPE(fn->consts[k], OBJ_FUNCTION)) {
                ObjFunction *inner = (ObjFunction *)AS_OBJ(fn->consts[k]);
                for (int i = 0; i < inner->upvalue_count && pc + 1 < fn->count; i++) {
                    sb_printf(sb, "\n%04d     |    %s %d", pc, fn->code[pc] ? "local" : "upvalue", fn->code[pc + 1]);
                    pc += 2;
                }
            }
            break;
        }
        case 6:
            if (rest < 2) goto truncated;
            sb_printf(sb, " %d %d", c[0], c[1]);
            pc += 3;
            break;
        case 7: {
            if (rest < 3) goto truncated;
            int off = (c[1] << 8) | c[2];
            sb_printf(sb, " %d %d ; -> %04d", c[0], off, pc + 4 + off);
            pc += 4;
            break;
        }
        case 8: {
            if (rest < 3) goto truncated;
            int k = (c[0] << 16) | (c[1] << 8) | c[2];
            sb_printf(sb, " %d", k);
            const_comment(sb, fn, k);
            pc += 4;
            break;
        }
        case 9: {
            if (rest < 8) goto truncated;
            uint64_t bits = 0;
            for (int i = 0; i < 8; i++) bits = (bits << 8) | c[i];
            if (op == OP_INT64) {
                sb_printf(sb, " %lld", (long long)(int64_t)bits);
            } else {
                double d;
                char buf[64];
                memcpy(&d, &bits, sizeof d);
                format_double(d, buf, sizeof buf);
                sb_printf(sb, " %s", buf);
            }
            pc += 9;
            break;
        }
        default:
            pc += 1;
        }
        sb_putc(sb, '\n');
        continue;
    truncated:
        sb_puts(sb, " <truncated>\n");
        break;
    }
    for (int i = 0; i < fn->nhandlers; i++) {
        Handler *h = &fn->handlers[i];
        sb_printf(sb, "  handler [%04d, %04d) -> %04d depth=%d level=%d\n", h->start, h->end, h->handler, h->depth, h->level);
    }
}

void disassemble(StrBuf *sb, ObjFunction *fn) {
    /* 广度优先遍历常量表里的嵌套函数；用显式队列避免递归 */
    ObjFunction **queue = NULL;
    int n = 0, cap = 0, head = 0;
    queue = xmalloc(sizeof(ObjFunction *) * 16);
    cap = 16;
    queue[n++] = fn;
    while (head < n) {
        ObjFunction *cur = queue[head++];
        if (head > 1) sb_putc(sb, '\n');
        disasm_one(sb, cur);
        for (int i = 0; i < cur->nconsts; i++) {
            if (IS_OBJ_TYPE(cur->consts[i], OBJ_FUNCTION)) {
                if (n == cap) {
                    cap *= 2;
                    queue = xrealloc(queue, sizeof(ObjFunction *) * (size_t)cap);
                }
                queue[n++] = (ObjFunction *)AS_OBJ(cur->consts[i]);
            }
        }
    }
    free(queue);
}
