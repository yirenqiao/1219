/* 国际化：三语消息表（中文 / 日本語 / English） */
#ifndef LUMEN_I18N_H
#define LUMEN_I18N_H
#include <stdbool.h>
#include <stdio.h>

typedef enum { LANG_EN, LANG_ZH, LANG_JA } Lang;

typedef enum {
#define M(id, text) id,
#include "msgs_en.h"
#undef M
    MSG_COUNT
} MsgId;

void i18n_set_lang(Lang lang);
Lang i18n_lang(void);
const char *i18n_lang_name(Lang lang);
bool i18n_parse_lang(const char *s, Lang *out);
/* 依次读取 LUMEN_LANG、LC_ALL、LC_MESSAGES、LANG 环境变量 */
void i18n_init_from_env(void);
/* 取当前语言的消息文本 */
const char *tr(MsgId id);
const char *tr_lang(MsgId id, Lang lang);
/* 消息键名，例如 "E0101" */
const char *msg_key(MsgId id);
/* 是否为带错误码的诊断消息（键名形如 E0123） */
bool msg_is_error(MsgId id);
/* 用 {0} {1} … 占位符格式化；参数个数必须等于模板里的占位符个数，全部为 const char*。返回 malloc 的字符串 */
char *trf(MsgId id, ...);
/* 自检：三张表键集合一致、占位符一致。返回问题数 */
int i18n_selfcheck(FILE *out);
/* 整数转字符串（轮转静态缓冲区），方便给 trf 传参 */
const char *istr(long long n);
#endif
