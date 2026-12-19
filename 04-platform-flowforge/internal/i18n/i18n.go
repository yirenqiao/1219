// Package i18n 提供中文 / 日本語 / English 三语文案、语言协商，以及可本地化的错误类型。
//
// 约定：
//   - 文案里的占位符写作 {name}，三种语言必须使用同一组占位符（由测试保证）；
//   - 参数值以 "@" 开头时表示它本身是一个文案键，会按同一语言再查一次（例如字段名、状态名）；
//   - 错误码 code 是稳定的机器可读标识，对应的文案键是 "err." + code。
package i18n

import (
	"os"
	"sort"
	"strconv"
	"strings"
)

// Lang 是界面语言。
type Lang int

const (
	ZH Lang = iota
	JA
	EN
)

// Default 是没有任何语言线索时使用的语言。
const Default = ZH

// All 按固定顺序列出全部语言。
var All = []Lang{ZH, JA, EN}

func (l Lang) String() string {
	switch l {
	case JA:
		return "ja"
	case EN:
		return "en"
	default:
		return "zh"
	}
}

// ParseLang 识别 zh / ja / en，以及 zh-CN、ja_JP.UTF-8、en_US 这类带地区或编码的写法。
func ParseLang(s string) (Lang, bool) {
	s = strings.ToLower(strings.TrimSpace(s))
	if i := strings.IndexAny(s, "-_.@"); i >= 0 {
		s = s[:i]
	}
	switch s {
	case "zh", "cn", "chinese":
		return ZH, true
	case "ja", "jp", "japanese":
		return JA, true
	case "en", "english":
		return EN, true
	}
	return Default, false
}

// FromEnv 依次查看 FLOWFORGE_LANG、LC_ALL、LC_MESSAGES、LANG，都没有可识别的值时返回默认语言。
func FromEnv() Lang {
	return fromEnv(os.Getenv)
}

func fromEnv(get func(string) string) Lang {
	for _, name := range []string{"FLOWFORGE_LANG", "LC_ALL", "LC_MESSAGES", "LANG"} {
		if l, ok := ParseLang(get(name)); ok {
			return l
		}
	}
	return Default
}

// FromAcceptLanguage 解析 Accept-Language（支持 q 值），返回权重最高的受支持语言；
// 没有可识别的语言时返回 fallback。
func FromAcceptLanguage(header string, fallback Lang) Lang {
	if len(header) > 1024 { // 恶意超长请求头不值得解析
		header = header[:1024]
	}
	type cand struct {
		lang Lang
		q    float64
		pos  int
	}
	var cands []cand
	for i, part := range strings.Split(header, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		q := 1.0
		tag := part
		if semi := strings.IndexByte(part, ';'); semi >= 0 {
			tag = strings.TrimSpace(part[:semi])
			for _, param := range strings.Split(part[semi+1:], ";") {
				param = strings.TrimSpace(param)
				if v, ok := strings.CutPrefix(param, "q="); ok {
					f, err := strconv.ParseFloat(v, 64)
					if err != nil || f < 0 || f > 1 {
						f = 0
					}
					q = f
				}
			}
		}
		if q <= 0 {
			continue
		}
		if l, ok := ParseLang(tag); ok {
			cands = append(cands, cand{l, q, i})
		}
	}
	if len(cands) == 0 {
		return fallback
	}
	sort.SliceStable(cands, func(a, b int) bool {
		if cands[a].q != cands[b].q {
			return cands[a].q > cands[b].q
		}
		return cands[a].pos < cands[b].pos
	})
	return cands[0].lang
}

// P 是文案参数。
type P map[string]string

// T 返回 key 在指定语言下的文案并替换占位符；未知的键原样返回，便于发现遗漏。
func T(l Lang, key string, params ...P) string {
	entry, ok := messages[key]
	if !ok {
		return key
	}
	text := entry[int(l)]
	if len(params) == 0 || len(params[0]) == 0 || !strings.Contains(text, "{") {
		return text
	}
	p := params[0]
	var b strings.Builder
	for {
		i := strings.IndexByte(text, '{')
		if i < 0 {
			break
		}
		j := strings.IndexByte(text[i:], '}')
		if j < 0 {
			break
		}
		name := text[i+1 : i+j]
		b.WriteString(text[:i])
		if v, ok := p[name]; ok {
			if ref, isRef := strings.CutPrefix(v, "@"); isRef {
				if _, known := messages[ref]; known {
					v = T(l, ref)
				}
			}
			b.WriteString(v)
		} else {
			b.WriteString(text[i : i+j+1])
		}
		text = text[i+j+1:]
	}
	b.WriteString(text)
	return b.String()
}

// Has 报告文案键是否存在。
func Has(key string) bool {
	_, ok := messages[key]
	return ok
}

// Keys 返回全部文案键（已排序），供测试使用。
func Keys() []string {
	keys := make([]string, 0, len(messages))
	for k := range messages {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// Entry 返回某个键的三语原文。
func Entry(key string) ([3]string, bool) {
	e, ok := messages[key]
	return e, ok
}

// Error 是可本地化、可持久化的错误：Code 稳定，文案在展示时按语言生成。
type Error struct {
	Code   string            `json:"code"`
	Params map[string]string `json:"params,omitempty"`
}

// E 构造错误；kv 是成对的参数名与参数值。
func E(code string, kv ...string) *Error {
	e := &Error{Code: code}
	if len(kv) >= 2 {
		e.Params = make(map[string]string, len(kv)/2)
		for i := 0; i+1 < len(kv); i += 2 {
			e.Params[kv[i]] = kv[i+1]
		}
	}
	return e
}

// Error 实现 error 接口，使用英文文案（用于日志与测试输出）。
func (e *Error) Error() string { return e.Localize(EN) }

// Localize 返回指定语言的错误文案。
func (e *Error) Localize(l Lang) string {
	if e == nil {
		return ""
	}
	return T(l, "err."+e.Code, P(e.Params))
}

// With 返回附加了一个参数的副本。
func (e *Error) With(name, value string) *Error {
	c := &Error{Code: e.Code, Params: make(map[string]string, len(e.Params)+1)}
	for k, v := range e.Params {
		c.Params[k] = v
	}
	c.Params[name] = value
	return c
}

// Localize 把任意 error 转成指定语言的文案：*Error 走文案表，其他错误原样输出。
func Localize(l Lang, err error) string {
	if err == nil {
		return ""
	}
	if e, ok := err.(*Error); ok {
		return e.Localize(l)
	}
	return err.Error()
}

// Code 返回错误码；非 *Error 返回 "internal"。
func Code(err error) string {
	if e, ok := err.(*Error); ok && e != nil {
		return e.Code
	}
	return "internal"
}
