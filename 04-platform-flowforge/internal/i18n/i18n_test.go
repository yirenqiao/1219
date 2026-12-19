package i18n

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

var placeholder = regexp.MustCompile(`\{(\w+)\}`)

func placeholders(s string) string {
	set := map[string]bool{}
	for _, m := range placeholder.FindAllStringSubmatch(s, -1) {
		set[m[1]] = true
	}
	names := make([]string, 0, len(set))
	for n := range set {
		names = append(names, n)
	}
	sort.Strings(names)
	return strings.Join(names, ",")
}

// 每个键都要有三种非空的译文，且占位符一致。
func TestCatalogComplete(t *testing.T) {
	if len(Keys()) < 200 {
		t.Fatalf("文案表太小: %d", len(Keys()))
	}
	for _, key := range Keys() {
		entry, _ := Entry(key)
		for i, text := range entry {
			if strings.TrimSpace(text) == "" {
				t.Errorf("%s 缺少 %s 译文", key, All[i])
			}
		}
		if placeholders(entry[0]) != placeholders(entry[1]) || placeholders(entry[0]) != placeholders(entry[2]) {
			t.Errorf("%s 三种语言的占位符不一致: zh{%s} ja{%s} en{%s}", key, placeholders(entry[0]), placeholders(entry[1]), placeholders(entry[2]))
		}
		// 中文和日文里不应残留整句英文（专有名词、命令、占位符除外）
		if key != "cli.col.id" && entry[0] == entry[2] && len(entry[2]) > 12 {
			t.Errorf("%s 的中文与英文完全相同，疑似漏译", key)
		}
	}
}

func goSources(t *testing.T) map[string]string {
	t.Helper()
	root := filepath.Join("..", "..")
	out := map[string]string{}
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if name := d.Name(); name == "test" || name == "node_modules" || (strings.HasPrefix(name, ".") && name != "." && name != "..") {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasSuffix(path, ".go") && !strings.HasSuffix(path, "_test.go") && !strings.Contains(path, "catalog") {
			data, rerr := os.ReadFile(path)
			if rerr != nil {
				return rerr
			}
			out[path] = string(data)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(out) < 15 {
		t.Fatalf("只找到 %d 个 Go 源文件", len(out))
	}
	return out
}

// Go 代码里用到的每个文案键都必须存在。
func TestKeysUsedInGoExist(t *testing.T) {
	patterns := []struct {
		re     *regexp.Regexp
		prefix string
	}{
		{regexp.MustCompile(`i18n\.E\("([a-z0-9_]+)"`), "err."},
		{regexp.MustCompile(`\bp\.add\("([a-z0-9_]+)"`), "err."},
		{regexp.MustCompile(`\bbad\("([a-z0-9_]+)"`), "err."},
		{regexp.MustCompile(`i18n\.T\([A-Za-z.]+, "([a-z0-9_.]+)"`), ""},
		{regexp.MustCompile(`\ba\.(?:t|outf|errf)\("([a-z0-9_.]+)"`), ""},
		{regexp.MustCompile(`\bx\.note\("([a-z0-9_.]+)"`), ""},
		{regexp.MustCompile(`"@([a-z0-9_]+\.[a-z0-9_.]*[a-z0-9_])"`), ""},
		{regexp.MustCompile(`"cli\.[a-z0-9_.]+"`), "\x00"},
	}
	used := 0
	for path, src := range goSources(t) {
		for _, p := range patterns {
			for _, m := range p.re.FindAllStringSubmatch(src, -1) {
				key := ""
				if p.prefix == "\x00" {
					key = strings.Trim(m[0], `"`)
				} else {
					key = p.prefix + m[1]
				}
				if strings.HasSuffix(key, ".") {
					continue
				}
				used++
				if !Has(key) {
					t.Errorf("%s 使用了不存在的文案键 %q", path, key)
				}
			}
		}
		// 动态拼接的前缀：至少要有一个键以它开头
		for _, m := range regexp.MustCompile(`"@?((?:status|skip|trigger|type|cron\.[a-z]+|err)\.)"`).FindAllStringSubmatch(src, -1) {
			found := false
			for _, k := range Keys() {
				if strings.HasPrefix(k, m[1]) {
					found = true
					break
				}
			}
			if !found {
				t.Errorf("%s 使用了前缀 %q，但没有任何键以它开头", path, m[1])
			}
		}
	}
	if used < 150 {
		t.Fatalf("只匹配到 %d 处文案引用，正则可能失效了", used)
	}
}

// 没有被任何代码引用的键多半是改名后的遗留。
func TestNoUnusedKeys(t *testing.T) {
	var all strings.Builder
	for _, src := range goSources(t) {
		all.WriteString(src)
	}
	src := all.String()
	dynamic := []string{"status.", "skip.", "trigger.", "type.", "cron.field.", "cron.any.", "cron.month.", "cron.dow.", "cli.help.opt."}
	for _, key := range Keys() {
		isDynamic := false
		for _, p := range dynamic {
			if strings.HasPrefix(key, p) {
				isDynamic = true
			}
		}
		if isDynamic {
			continue
		}
		name := strings.TrimPrefix(key, "err.")
		if !strings.Contains(src, `"`+name+`"`) && !strings.Contains(src, `"`+key+`"`) && !strings.Contains(src, `"@`+key+`"`) {
			t.Errorf("文案键 %q 没有被任何代码使用", key)
		}
	}
}

var uiEntry = regexp.MustCompile(`(?m)^\s+'([a-z0-9_.]+)': \[('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"), ('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"), ('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")\],$`)

func uiCatalog(t *testing.T) map[string][3]string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "web", "static", "i18n.js"))
	if err != nil {
		t.Fatal(err)
	}
	out := map[string][3]string{}
	for _, m := range uiEntry.FindAllStringSubmatch(string(data), -1) {
		if _, dup := out[m[1]]; dup {
			t.Errorf("界面文案键重复: %s", m[1])
		}
		out[m[1]] = [3]string{m[2][1 : len(m[2])-1], m[3][1 : len(m[3])-1], m[4][1 : len(m[4])-1]}
	}
	// 文案表里每一行都应被正则识别，否则说明有格式不规范的条目被漏检
	lines := regexp.MustCompile(`(?m)^\s+'[a-z0-9_.]+': \[`).FindAllString(string(data), -1)
	if len(lines) != len(out) || len(out) < 150 {
		t.Fatalf("界面文案表有 %d 行，但只解析出 %d 条", len(lines), len(out))
	}
	return out
}

// 界面文案：三语齐全、占位符一致；界面用到的键都存在；后端的状态值在界面里都有译文。
func TestUICatalog(t *testing.T) {
	catalog := uiCatalog(t)
	for key, entry := range catalog {
		for i, text := range entry {
			if strings.TrimSpace(text) == "" {
				t.Errorf("界面文案 %s 缺少 %s 译文", key, All[i])
			}
		}
		if placeholders(entry[0]) != placeholders(entry[1]) || placeholders(entry[0]) != placeholders(entry[2]) {
			t.Errorf("界面文案 %s 的占位符不一致", key)
		}
	}
	read := func(name string) string {
		data, err := os.ReadFile(filepath.Join("..", "..", "web", "static", name))
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	app, html := read("app.js"), read("index.html")
	used := map[string]bool{}
	for _, m := range regexp.MustCompile(`'([a-z0-9_]+(?:\.[a-z0-9_]+)+)'`).FindAllStringSubmatch(app, -1) {
		used[m[1]] = true
	}
	for _, m := range regexp.MustCompile(`data-i18n(?:-[a-z-]+)?="([^"]+)"`).FindAllStringSubmatch(html, -1) {
		used[m[1]] = true
	}
	if len(used) < 120 {
		t.Fatalf("只在界面代码里找到 %d 个文案键", len(used))
	}
	for key := range used {
		if _, ok := catalog[key]; !ok {
			t.Errorf("界面使用了不存在的文案键 %q", key)
		}
	}
	// 动态拼接的键：'status.' + x 等
	prefixes := regexp.MustCompile(`'([a-z0-9_.]+\.)' \+`).FindAllStringSubmatch(app, -1)
	if len(prefixes) < 5 {
		t.Fatalf("动态键前缀只找到 %d 个", len(prefixes))
	}
	dynamic := map[string]bool{}
	for _, m := range prefixes {
		dynamic[m[1]] = true
	}
	for key := range catalog {
		isDynamic := false
		for p := range dynamic {
			if strings.HasPrefix(key, p) {
				isDynamic = true
			}
		}
		if !isDynamic && !used[key] {
			t.Errorf("界面文案键 %q 没有被使用", key)
		}
	}
	// 与后端共用的取值
	for _, key := range Keys() {
		for _, p := range []string{"status.", "skip.", "trigger."} {
			if strings.HasPrefix(key, p) {
				if _, ok := catalog[key]; !ok {
					t.Errorf("界面缺少 %q 的译文", key)
				}
			}
		}
	}
	for _, key := range []string{"when.on_success", "when.on_failure", "when.always", "concurrency.allow", "concurrency.skip", "concurrency.queue",
		"filter.kind.all", "filter.kind.scheduled", "filter.kind.paused", "filter.kind.failing"} {
		if _, ok := catalog[key]; !ok {
			t.Errorf("界面缺少 %q 的译文", key)
		}
	}
	// 界面代码不得使用会把字符串当作 HTML 解析的接口
	for _, banned := range []string{"innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function"} {
		if strings.Contains(app, banned) {
			t.Errorf("app.js 不应使用 %s", banned)
		}
	}
	if strings.Contains(html, "<script>") || strings.Contains(html, "style=") || regexp.MustCompile(`\son[a-z]+=`).MatchString(html) {
		t.Error("index.html 不应包含内联脚本、内联样式或内联事件处理器")
	}
	if regexp.MustCompile(`https?://`).MatchString(html) {
		t.Error("index.html 不应引用外部资源")
	}
}

func TestParseLang(t *testing.T) {
	cases := map[string]Lang{"zh": ZH, "zh-CN": ZH, "zh_CN.UTF-8": ZH, "ja": JA, "ja_JP.eucJP": JA, "JA": JA, "en": EN, "en_US.UTF-8": EN, "en-GB": EN}
	for in, want := range cases {
		if got, ok := ParseLang(in); !ok || got != want {
			t.Errorf("ParseLang(%q) = %v, %v", in, got, ok)
		}
	}
	for _, in := range []string{"", "C", "POSIX", "fr_FR", "xx", "C.UTF-8"} {
		if _, ok := ParseLang(in); ok {
			t.Errorf("ParseLang(%q) 不应被识别", in)
		}
	}
}

func TestFromEnv(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	if fromEnv(env(nil)) != ZH {
		t.Error("没有任何线索时默认中文")
	}
	if fromEnv(env(map[string]string{"LANG": "ja_JP.UTF-8"})) != JA {
		t.Error("应识别 LANG")
	}
	if fromEnv(env(map[string]string{"LANG": "ja_JP.UTF-8", "FLOWFORGE_LANG": "en"})) != EN {
		t.Error("FLOWFORGE_LANG 优先")
	}
	if fromEnv(env(map[string]string{"LANG": "C.UTF-8", "LC_ALL": "C"})) != ZH {
		t.Error("C locale 应回退到默认语言")
	}
	if fromEnv(env(map[string]string{"FLOWFORGE_LANG": "klingon", "LC_MESSAGES": "en_US"})) != EN {
		t.Error("无法识别的值应继续向后查找")
	}
}

func TestAcceptLanguage(t *testing.T) {
	cases := []struct {
		header string
		want   Lang
	}{
		{"", ZH}, {"ja", JA}, {"en-US,en;q=0.9", EN}, {"fr-FR,ja;q=0.8,en;q=0.5", JA},
		{"zh;q=0.1, en;q=0.9", EN}, {"en;q=0, ja", JA}, {"*", ZH}, {"fr, de", ZH},
		{"en;q=abc, ja;q=0.5", JA}, {"ja;q=0.5, en;q=0.5", JA}, {";;;,,,", ZH},
		{strings.Repeat("x,", 5000) + "en", ZH},
	}
	for _, c := range cases {
		if got := FromAcceptLanguage(c.header, ZH); got != c.want {
			t.Errorf("FromAcceptLanguage(%.40q) = %v，期望 %v", c.header, got, c.want)
		}
	}
}

func TestTAndErrors(t *testing.T) {
	if got := T(EN, "err.cron_bad_value", P{"field": "@cron.field.minute", "value": "99", "min": "0", "max": "59"}); got != `invalid value "99" in cron minute field (allowed: 0-59)` {
		t.Errorf("T = %q", got)
	}
	if got := T(JA, "no.such.key"); got != "no.such.key" {
		t.Errorf("未知键应原样返回: %q", got)
	}
	// 参数值即使长得像占位符或引用也不会被二次展开
	if got := T(EN, "err.workflow_not_found", P{"id": "{id}@status.failed"}); got != `workflow "{id}@status.failed" not found` {
		t.Errorf("参数值被二次处理: %q", got)
	}
	if got := T(EN, "err.workflow_not_found", P{"id": "@nonexistent"}); got != `workflow "@nonexistent" not found` {
		t.Errorf("不存在的引用应原样输出: %q", got)
	}
	e := E("run_not_found", "id", "abc")
	if e.Error() != `run "abc" not found` || e.Localize(ZH) != `运行记录 "abc" 不存在` || Code(e) != "run_not_found" {
		t.Errorf("Error 行为不符合预期: %q / %q", e.Error(), e.Localize(ZH))
	}
	if w := e.With("x", "y"); w.Params["x"] != "y" || e.Params["x"] != "" {
		t.Error("With 应返回副本")
	}
	if Code(os.ErrNotExist) != "internal" || Localize(JA, os.ErrNotExist) == "" || Localize(JA, nil) != "" {
		t.Error("普通 error 的处理不符合预期")
	}
}
