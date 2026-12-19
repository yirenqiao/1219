package workflow

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"flowforge/internal/i18n"
)

const minimal = `{"id":"demo","tasks":[{"id":"a","command":"echo a"}]}`

func codes(issues Issues) string {
	out := make([]string, len(issues))
	for i, e := range issues {
		out[i] = e.Code
	}
	return strings.Join(out, ",")
}

// checkLocalized 确认每个问题在三种语言下都有完整的文案。
func checkLocalized(t *testing.T, issues Issues) {
	t.Helper()
	for _, e := range issues {
		for _, l := range i18n.All {
			msg := e.Localize(l)
			if msg == "" || strings.HasPrefix(msg, "err.") || strings.Contains(msg, "{path}") || strings.Contains(msg, "{ref}") ||
				strings.Contains(msg, "{task}") || strings.Contains(msg, "{value}") || strings.Contains(msg, "{name}") {
				t.Errorf("%s 的 %s 文案不完整: %q", e.Code, l, msg)
			}
		}
	}
}

func TestParseMinimalDefaults(t *testing.T) {
	w, issues := Parse([]byte(minimal))
	if len(issues) > 0 {
		t.Fatal(issues)
	}
	if w.ID != "demo" || w.Name != "demo" || w.MaxParallel != DefaultMaxParallel || w.Concurrency != ConcurrencyAllow || !w.Catchup || w.Timeout != 0 {
		t.Errorf("默认值不符合预期: %+v", w)
	}
	task := w.Tasks[0]
	if task.Type != TypeShell || task.When != WhenOnSuccess || task.Retries != 0 || task.RetryDelay != DefaultRetryDelay ||
		task.RetryBackoff != DefaultRetryBackoff || task.RetryMaxDelay != DefaultRetryMaxDelay {
		t.Errorf("任务默认值不符合预期: %+v", task)
	}
	if string(w.Source) != minimal {
		t.Error("应保留原始 JSON")
	}
}

func TestParseFull(t *testing.T) {
	src := `{
	  "id": "full", "name": "完整示例", "description": "d", "schedule": " */5  9-17 * * mon-fri ", "timezone": "Asia/Tokyo",
	  "params": [{"name": "date", "default": "today", "description": "x"}, {"name": "n", "default": 7}, {"name": "flag", "default": true, "required": true}],
	  "env": {"A": "1", "B": 2, "C": "{{params.date}}"},
	  "max_parallel": 8, "concurrency": "queue", "timeout": "1h30m", "catchup": false,
	  "tasks": [
	    {"id": "extract", "command": "echo {{params.date}} {{run.id}}", "dir": "sub", "env": {"X": "y"}, "retries": 3, "retry_delay": "2s", "retry_backoff": 1.5, "retry_max_delay": 30, "timeout": 90},
	    {"id": "call", "type": "http", "method": "post", "url": "https://example.com/{{tasks.extract.output}}", "headers": {"X-Token": "{{params.date}}"}, "body": "{}", "expect_status": [200, 201], "depends_on": ["extract", "extract"]},
	    {"id": "cleanup", "command": "echo {{tasks.extract.status}} {{tasks.call.exit_code}} \\{{literal}}", "depends_on": ["call"], "when": "always"}
	  ]
	}`
	w, issues := Parse([]byte(src))
	if len(issues) > 0 {
		t.Fatal(issues)
	}
	if w.Schedule != "*/5 9-17 * * mon-fri" || w.Timeout != 90*time.Minute || w.Catchup || w.Concurrency != ConcurrencyQueue || w.MaxParallel != 8 {
		t.Errorf("顶层字段: %+v", w)
	}
	if len(w.Params) != 3 || w.Params[1].Default != "7" || w.Params[2].Default != "true" || !w.Params[2].Required {
		t.Errorf("参数: %+v", w.Params)
	}
	if w.Env["B"] != "2" {
		t.Errorf("env 数字应转为字符串: %v", w.Env)
	}
	e := w.Tasks[0]
	if e.Retries != 3 || e.RetryDelay != 2*time.Second || e.RetryBackoff != 1.5 || e.RetryMaxDelay != 30*time.Second || e.Timeout != 90*time.Second {
		t.Errorf("extract: %+v", e)
	}
	c := w.Tasks[1]
	if c.Method != "POST" || len(c.ExpectStatus) != 2 || c.Timeout != DefaultHTTPTimeout || len(c.DependsOn) != 1 {
		t.Errorf("call: %+v", c)
	}
}

func TestParseSyntaxErrors(t *testing.T) {
	cases := map[string]string{
		"":                       "wf_empty_file",
		"   \n ":                 "wf_empty_file",
		"{":                      "wf_json_syntax",
		`{"id": "a",}`:           "wf_json_syntax",
		`{"id": "a"} trailing`:   "wf_trailing_data",
		`{"id": "a"}{"id": "b"}`: "wf_trailing_data",
		"[]":                     "wf_type",
		"null":                   "wf_type",
		`"string"`:               "wf_type",
		"42":                     "wf_type",
		"\xff\xfe{}":             "wf_not_utf8",
		`{"id":"a","tasks":[{"id":"t","command":"x"}],"unknown":1}`: "wf_unknown_field",
	}
	for src, want := range cases {
		w, issues := Parse([]byte(src))
		if w != nil || len(issues) == 0 || issues[0].Code != want {
			t.Errorf("Parse(%q) = %s，期望 %s", src, codes(issues), want)
		}
		checkLocalized(t, issues)
	}
	// 语法错误要给出行列号
	_, issues := Parse([]byte("{\n  \"id\": \"a\",\n  \"tasks\": [\n    {\"id\": }\n  ]\n}"))
	if issues[0].Code != "wf_json_syntax" || issues[0].Params["line"] != "4" {
		t.Errorf("行号应为 4: %v", issues[0].Params)
	}
	// BOM 不影响解析
	if _, issues := Parse([]byte("\xef\xbb\xbf" + minimal)); len(issues) > 0 {
		t.Errorf("带 BOM 的文件应能解析: %v", issues)
	}
}

// 每个字段填入各种错误类型的值：必须得到明确的问题而不是 panic 或被悄悄接受。
func TestWrongTypesOnEveryField(t *testing.T) {
	base := func() map[string]any {
		var m map[string]any
		json.Unmarshal([]byte(`{
		  "id": "wf", "name": "n", "description": "d", "schedule": "0 0 * * *", "timezone": "UTC",
		  "params": [{"name": "p", "default": "v", "description": "d", "required": false}],
		  "env": {"K": "v"}, "max_parallel": 2, "concurrency": "skip", "timeout": "1m", "catchup": true,
		  "tasks": [
		    {"id": "s", "name": "n", "type": "shell", "command": "true", "dir": ".", "env": {"K": "v"}, "depends_on": [], "when": "on_success",
		     "timeout": "1s", "retries": 1, "retry_delay": "1s", "retry_backoff": 2, "retry_max_delay": "1m"},
		    {"id": "h", "type": "http", "method": "GET", "url": "http://localhost/", "headers": {"A": "b"}, "body": "", "expect_status": 200, "depends_on": ["s"]}
		  ]
		}`), &m)
		return m
	}
	if _, issues := Parse(mustJSON(base())); len(issues) > 0 {
		t.Fatalf("基准定义应有效: %v", issues)
	}
	bad := []any{nil, true, 42, -1, 1.5, "", "x y", []any{}, []any{1}, map[string]any{}, map[string]any{"a": []any{}}, "\u0000"}
	type target struct {
		get func(m map[string]any) map[string]any
		key string
	}
	top := func(m map[string]any) map[string]any { return m }
	task := func(i int) func(m map[string]any) map[string]any {
		return func(m map[string]any) map[string]any { return m["tasks"].([]any)[i].(map[string]any) }
	}
	param := func(m map[string]any) map[string]any { return m["params"].([]any)[0].(map[string]any) }
	var targets []target
	for _, k := range []string{"id", "name", "description", "schedule", "timezone", "params", "env", "max_parallel", "concurrency", "timeout", "catchup", "tasks"} {
		targets = append(targets, target{top, k})
	}
	for _, k := range []string{"id", "name", "type", "command", "dir", "env", "depends_on", "when", "timeout", "retries", "retry_delay", "retry_backoff", "retry_max_delay"} {
		targets = append(targets, target{task(0), k})
	}
	for _, k := range []string{"id", "type", "method", "url", "headers", "body", "expect_status", "depends_on"} {
		targets = append(targets, target{task(1), k})
	}
	for _, k := range []string{"name", "default", "description", "required"} {
		targets = append(targets, target{param, k})
	}
	accepted := 0
	for _, tg := range targets {
		for _, value := range bad {
			m := base()
			tg.get(m)[tg.key] = value
			func() {
				defer func() {
					if r := recover(); r != nil {
						t.Fatalf("字段 %s = %#v 导致 panic: %v", tg.key, value, r)
					}
				}()
				w, issues := Parse(mustJSON(m))
				if len(issues) == 0 {
					accepted++
					if w == nil {
						t.Fatalf("字段 %s = %#v：没有问题却返回了 nil", tg.key, value)
					}
					return
				}
				if w != nil {
					t.Fatalf("字段 %s = %#v：有问题时不应返回工作流", tg.key, value)
				}
				checkLocalized(t, issues)
			}()
		}
	}
	// 被接受的组合只应是语义上确实合法的（null 表示省略、空字符串的可选字段、数字形式的时长等）
	if accepted == 0 || accepted > len(targets)*len(bad)/2 {
		t.Errorf("被接受的组合数异常: %d / %d", accepted, len(targets)*len(bad))
	}
	// 几个必须被拒绝的典型组合
	must := []struct {
		key   string
		tg    func(m map[string]any) map[string]any
		value any
		code  string
	}{
		{"id", top, 42, "wf_type"}, {"id", top, "x y", "wf_bad_id"}, {"id", top, nil, "wf_required"},
		{"tasks", top, map[string]any{}, "wf_type"}, {"tasks", top, []any{}, "wf_no_tasks"}, {"tasks", top, []any{1}, "wf_type"},
		{"max_parallel", top, 1.5, "wf_type"}, {"max_parallel", top, -1, "wf_range"}, {"max_parallel", top, "2", "wf_type"},
		{"catchup", top, "true", "wf_type"}, {"concurrency", top, "x y", "wf_bad_enum"}, {"timeout", top, "x y", "wf_bad_duration"},
		{"timeout", top, -1, "wf_bad_duration"}, {"timeout", top, true, "wf_type"}, {"env", top, []any{}, "wf_type"},
		{"env", top, map[string]any{"a": []any{}}, "wf_type"}, {"params", top, map[string]any{}, "wf_type"},
		{"schedule", top, "x y", "cron_field_count"}, {"timezone", top, "x y", "bad_timezone"},
		{"retries", task(0), -1, "wf_range"}, {"retries", task(0), 1.5, "wf_type"}, {"retry_backoff", task(0), "x y", "wf_type"},
		{"command", task(0), "", "wf_required"}, {"command", task(0), nil, "wf_required"}, {"command", task(0), "\u0000", "wf_nul_byte"},
		{"depends_on", task(0), "x y", "wf_type"}, {"depends_on", task(0), []any{1}, "wf_type"}, {"when", task(0), "x y", "wf_bad_enum"},
		{"type", task(0), "x y", "wf_bad_enum"}, {"url", task(1), "x y", "wf_bad_url"}, {"url", task(1), "", "wf_required"},
		{"expect_status", task(1), "x y", "wf_bad_status"}, {"expect_status", task(1), 42, "wf_bad_status"}, {"headers", task(1), []any{}, "wf_type"},
		{"method", task(1), "x y", "wf_bad_enum"}, {"name", param, "x y", "wf_bad_param_name"}, {"required", param, 42, "wf_type"},
		{"default", param, []any{}, "wf_type"},
	}
	for _, c := range must {
		m := base()
		c.tg(m)[c.key] = c.value
		_, issues := Parse(mustJSON(m))
		if !strings.Contains(codes(issues), c.code) {
			t.Errorf("字段 %s = %#v：期望 %s，实际 [%s]", c.key, c.value, c.code, codes(issues))
		}
	}
}

func mustJSON(v any) []byte {
	data, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return data
}

func wf(tasks string, extra ...string) []byte {
	return []byte(`{"id":"w",` + strings.Join(append(extra, `"tasks":[`+tasks+`]`), ",") + `}`)
}

func TestGraphValidation(t *testing.T) {
	cases := []struct {
		name, tasks, code, contains string
	}{
		{"重复 id", `{"id":"a","command":"x"},{"id":"a","command":"y"}`, "wf_duplicate_task", `"a"`},
		{"未知依赖", `{"id":"a","command":"x","depends_on":["ghost"]}`, "wf_unknown_dep", `"ghost"`},
		{"自依赖", `{"id":"a","command":"x","depends_on":["a"]}`, "wf_self_dep", `"a"`},
		{"两节点环", `{"id":"a","command":"x","depends_on":["b"]},{"id":"b","command":"x","depends_on":["a"]}`, "wf_cycle", "a → b → a"},
		{"三节点环", `{"id":"root","command":"x"},{"id":"a","command":"x","depends_on":["c","root"]},{"id":"b","command":"x","depends_on":["a"]},{"id":"c","command":"x","depends_on":["b"]}`, "wf_cycle", "a → b → c → a"},
		{"on_failure 无上游", `{"id":"a","command":"x","when":"on_failure"}`, "wf_on_failure_no_deps", `"a"`},
		{"shell 任务用了 http 字段", `{"id":"a","command":"x","url":"http://x/"}`, "wf_field_not_for_type", "tasks.a.url"},
		{"http 任务用了 command", `{"id":"a","type":"http","url":"http://x/","command":"x"}`, "wf_field_not_for_type", "tasks.a.command"},
		{"头部含换行", `{"id":"a","type":"http","url":"http://x/","headers":{"X":"a\r\nInjected: 1"}}`, "wf_bad_header_value", "tasks.a.headers.X"},
		{"头部名非法", `{"id":"a","type":"http","url":"http://x/","headers":{"X Y":"a"}}`, "wf_bad_header_name", ""},
		{"非 http 地址", `{"id":"a","type":"http","url":"file:///etc/passwd"}`, "wf_bad_url", "file:///etc/passwd"},
		{"id 含路径", `{"id":"../../x","command":"x"}`, "wf_bad_id", "../../x"},
		{"env 名非法", `{"id":"a","command":"x","env":{"1BAD":"v"}}`, "wf_bad_env_name", ""},
	}
	for _, c := range cases {
		w, issues := Parse(wf(c.tasks))
		if w != nil || !strings.Contains(codes(issues), c.code) {
			t.Errorf("%s: 期望 %s，实际 [%s]", c.name, c.code, codes(issues))
			continue
		}
		checkLocalized(t, issues)
		if msg := issues.Localize(i18n.ZH); !strings.Contains(msg, c.contains) {
			t.Errorf("%s: 文案 %q 应包含 %q", c.name, msg, c.contains)
		}
	}
	// 无环的菱形依赖
	w, issues := Parse(wf(`{"id":"a","command":"x"},{"id":"b","command":"x","depends_on":["a"]},{"id":"c","command":"x","depends_on":["a"]},{"id":"d","command":"x","depends_on":["b","c"]}`))
	if len(issues) > 0 {
		t.Fatal(issues)
	}
	up := Upstream(w)
	if len(up["d"]) != 3 || !up["d"]["a"] || len(up["a"]) != 0 {
		t.Errorf("上游集合不正确: %v", up)
	}
	if deps := w.Dependents("a"); len(deps) != 2 {
		t.Errorf("Dependents(a) = %v", deps)
	}
}

func TestLimits(t *testing.T) {
	var many []string
	for i := 0; i <= MaxTasks; i++ {
		many = append(many, fmt.Sprintf(`{"id":"t%d","command":"x"}`, i))
	}
	if _, issues := Parse(wf(strings.Join(many, ","))); !strings.Contains(codes(issues), "wf_too_many") {
		t.Errorf("任务数超限: %s", codes(issues))
	}
	if _, issues := Parse(wf(`{"id":"a","command":"` + strings.Repeat("x", MaxCommandLen+1) + `"}`)); !strings.Contains(codes(issues), "wf_too_long") {
		t.Errorf("命令超长: %s", codes(issues))
	}
	if _, issues := Parse(wf(`{"id":"` + strings.Repeat("a", 65) + `","command":"x"}`)); !strings.Contains(codes(issues), "wf_bad_id") {
		t.Errorf("id 超长: %s", codes(issues))
	}
	if _, issues := Parse(wf(`{"id":"a","command":"x","retries":21}`)); !strings.Contains(codes(issues), "wf_range") {
		t.Errorf("重试次数超限: %s", codes(issues))
	}
	if _, issues := Parse(wf(`{"id":"a","command":"x","timeout":"8d"}`)); !strings.Contains(codes(issues), "wf_bad_duration") {
		t.Errorf("时长超限: %s", codes(issues))
	}
	// 深层嵌套的 JSON 不应导致栈溢出或长时间卡住
	deep := strings.Repeat("[", 100000) + strings.Repeat("]", 100000)
	if _, issues := Parse([]byte(`{"id":"a","tasks":` + deep + `}`)); len(issues) == 0 {
		t.Error("深层嵌套应被拒绝")
	}
	// 定时触发的工作流不能有无默认值的必填参数
	if _, issues := Parse(wf(`{"id":"a","command":"x"}`, `"schedule":"@daily"`, `"params":[{"name":"p","required":true}]`)); !strings.Contains(codes(issues), "wf_schedule_required_param") {
		t.Errorf("必填参数 + 定时: %s", codes(issues))
	}
	if _, issues := Parse(wf(`{"id":"a","command":"x"}`, `"params":[{"name":"p"},{"name":"p"}]`)); !strings.Contains(codes(issues), "wf_duplicate_param") {
		t.Errorf("重复参数: %s", codes(issues))
	}
}

func TestTemplateValidation(t *testing.T) {
	cases := []struct {
		name, tasks, extra, code, contains string
	}{
		{"未声明的参数", `{"id":"a","command":"echo {{params.nope}}"}`, "", "tmpl_unknown_param", "nope"},
		{"不存在的任务", `{"id":"a","command":"echo {{tasks.ghost.output}}"}`, "", "tmpl_unknown_task", "ghost"},
		{"引用非上游任务", `{"id":"a","command":"x"},{"id":"b","command":"echo {{tasks.a.output}}"}`, "", "tmpl_not_upstream", "depends_on"},
		{"引用自己", `{"id":"a","command":"echo {{tasks.a.output}}"}`, "", "tmpl_self_ref", ""},
		{"未知字段", `{"id":"a","command":"x"},{"id":"b","depends_on":["a"],"command":"{{tasks.a.stdout}}"}`, "", "tmpl_bad_task_field", "stdout"},
		{"未知 run 字段", `{"id":"a","command":"{{run.secret}}"}`, "", "tmpl_bad_run_field", "secret"},
		{"未闭合", `{"id":"a","command":"echo {{params.x"}`, "", "tmpl_unclosed", "tasks.a.command"},
		{"无法识别", `{"id":"a","command":"docker ps --format '{{.Names}}'"}`, "", "tmpl_bad_ref", `\{{`},
		{"未知过滤器", `{"id":"a","command":"{{params.p | upper}}"}`, `"params":[{"name":"p"}]`, "tmpl_bad_filter", "upper"},
		{"全局 env 引用任务", `{"id":"a","command":"x"}`, `"env":{"X":"{{tasks.a.output}}"}`, "tmpl_task_in_global", "env.X"},
		{"env 中的未知参数", `{"id":"a","command":"x","env":{"K":"{{params.zzz}}"}}`, "", "tmpl_unknown_param", "tasks.a.env.K"},
		{"url 中的未知参数", `{"id":"a","type":"http","url":"http://x/{{params.zzz}}"}`, "", "tmpl_unknown_param", "tasks.a.url"},
		{"header 中的未知参数", `{"id":"a","type":"http","url":"http://x/","headers":{"A":"{{params.zzz}}"}}`, "", "tmpl_unknown_param", "tasks.a.headers.A"},
	}
	for _, c := range cases {
		var extra []string
		if c.extra != "" {
			extra = append(extra, c.extra)
		}
		w, issues := Parse(wf(c.tasks, extra...))
		if w != nil || !strings.Contains(codes(issues), c.code) {
			t.Errorf("%s: 期望 %s，实际 [%s]", c.name, c.code, codes(issues))
			continue
		}
		checkLocalized(t, issues)
		if msg := issues.Localize(i18n.EN); !strings.Contains(msg, c.contains) {
			t.Errorf("%s: 文案 %q 应包含 %q", c.name, msg, c.contains)
		}
	}
	// 间接上游可以引用；转义的 \{{ 不算模板
	ok := `{"id":"a","command":"x"},{"id":"b","command":"x","depends_on":["a"]},{"id":"c","depends_on":["b"],"command":"echo {{tasks.a.output}} {{ tasks.b.status | quote }} \\{{.Names}}"}`
	if _, issues := Parse(wf(ok)); len(issues) > 0 {
		t.Errorf("应通过: %v", issues)
	}
}

func TestRender(t *testing.T) {
	ctx := &RenderContext{
		Params: map[string]string{"date": "2026-12-19", "evil": "'; rm -rf / #", "tpl": "{{params.date}}"},
		Tasks:  map[string]TaskResult{"extract": {Output: "/tmp/a b.csv", Status: "success", ExitCode: "0"}},
		Run:    map[string]string{"id": "r1", "date": "2026-12-19"},
	}
	cases := map[string]string{
		"plain":                            "plain",
		"{{params.date}}":                  "2026-12-19",
		"a {{ params.date }} b {{run.id}}": "a 2026-12-19 b r1",
		"{{tasks.extract.output}}":         "/tmp/a b.csv",
		"{{tasks.extract.output | quote}}": "'/tmp/a b.csv'",
		"{{tasks.extract.status}}-{{tasks.extract.exit_code}}": "success-0",
		"{{params.evil|quote}}":                                `''\''; rm -rf / #'`,
		"{{params.tpl}}":                                       "{{params.date}}", // 参数值不会被二次展开
		`\{{.Names}} and {{params.date}}`:                      "{{.Names}} and 2026-12-19",
		"}} stray {{params.date}}":                             "}} stray 2026-12-19",
		"日期：{{params.date}}。":                                  "日期：2026-12-19。",
	}
	for in, want := range cases {
		got, err := Render(in, ctx)
		if err != nil || got != want {
			t.Errorf("Render(%q) = %q, %v；期望 %q", in, got, err, want)
		}
	}
	for in, code := range map[string]string{
		"{{params.missing}}":    "tmpl_unknown_param",
		"{{tasks.nope.output}}": "tmpl_unknown_task",
		"{{bogus}}":             "tmpl_bad_ref",
		"{{params.date":         "tmpl_unclosed",
		"{{params.date | sh}}":  "tmpl_bad_filter",
		"{{params.}}":           "tmpl_bad_ref",
		"{{}}":                  "tmpl_bad_ref",
		"{{tasks.extract}}":     "tmpl_bad_ref",
		"{{params.a.b}}":        "tmpl_bad_ref",
	} {
		if _, err := Render(in, ctx); err == nil || i18n.Code(err) != code {
			t.Errorf("Render(%q) 应返回 %s，实际 %v", in, code, err)
		}
	}
	if ShellQuote("") != "''" || ShellQuote("a'b") != `'a'\''b'` {
		t.Error("ShellQuote 结果不正确")
	}
}

func TestResolveParams(t *testing.T) {
	w, issues := Parse(wf(`{"id":"a","command":"x"}`, `"params":[{"name":"date","default":"today"},{"name":"must","required":true}]`))
	if len(issues) > 0 {
		t.Fatal(issues)
	}
	got, err := w.ResolveParams(map[string]string{"must": "1"})
	if err != nil || got["date"] != "today" || got["must"] != "1" {
		t.Errorf("合并默认值: %v %v", got, err)
	}
	for name, c := range map[string]struct {
		in   map[string]string
		code string
	}{
		"缺少必填":  {map[string]string{}, "param_required"},
		"必填为空":  {map[string]string{"must": ""}, "param_required"},
		"未知参数":  {map[string]string{"must": "1", "nope": "x"}, "unknown_param"},
		"值过长":   {map[string]string{"must": strings.Repeat("x", MaxParamValue+1)}, "param_too_long"},
		"含 NUL": {map[string]string{"must": "a\x00b"}, "param_bad_value"},
	} {
		if _, err := w.ResolveParams(c.in); err == nil || i18n.Code(err) != c.code {
			t.Errorf("%s: 期望 %s，实际 %v", name, c.code, err)
		}
	}
}

func TestParseDuration(t *testing.T) {
	for in, want := range map[string]time.Duration{"30s": 30 * time.Second, "5m": 5 * time.Minute, "1h30m": 90 * time.Minute, "7d": 7 * 24 * time.Hour, "0": 0, "0.5d": 12 * time.Hour, " 2s ": 2 * time.Second} {
		if got, err := ParseDuration(in); err != nil || got != want {
			t.Errorf("ParseDuration(%q) = %v, %v", in, got, err)
		}
	}
	for _, in := range []string{"", "abc", "-5s", "5", "1e9d", "d", "1dd", "--1d", "NaNd", "Infd"} {
		if _, err := ParseDuration(in); err == nil {
			t.Errorf("ParseDuration(%q) 应失败", in)
		}
	}
}

func TestValidID(t *testing.T) {
	for _, ok := range []string{"a", "A1", "etl-daily", "x_y-z", "20261219T101500-ab12cd34", strings.Repeat("a", 64)} {
		if !ValidID(ok) {
			t.Errorf("%q 应合法", ok)
		}
	}
	for _, bad := range []string{"", ".", "..", "../x", "a/b", "a\\b", "-a", "_a", "a.b", "a b", "a\x00", "a\n", "名字", strings.Repeat("a", 65), "%2e%2e", "a:b", "~"} {
		if ValidID(bad) {
			t.Errorf("%q 不应合法", bad)
		}
	}
}

func write(t *testing.T, dir, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestRegistryLoadAndReload(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "a.json", `{"id":"alpha","tasks":[{"id":"t","command":"echo 1"}]}`)
	write(t, dir, "broken.json", `{"id":"broken","tasks":[`)
	write(t, dir, "dup.json", `{"id":"alpha","tasks":[{"id":"t","command":"echo dup"}]}`)
	write(t, dir, "notes.txt", "ignored")
	write(t, dir, ".hidden.json", `{"id":"hidden","tasks":[{"id":"t","command":"x"}]}`)
	os.Mkdir(filepath.Join(dir, "sub.json"), 0o755)
	reg := NewRegistry(dir)
	changes := 0
	reg.OnChange(func() { changes++ })
	if list := reg.List(); len(list) != 1 || list[0].ID != "alpha" || list[0].Tasks[0].Command != "echo 1" {
		t.Fatalf("应只加载 alpha（先到先得）: %+v", list)
	}
	if list := reg.List(); list[0].BaseDir != dir || filepath.Base(list[0].File) != "a.json" {
		t.Errorf("File / BaseDir 不正确: %s %s", list[0].File, list[0].BaseDir)
	}
	errs := reg.Errors()
	if len(errs) != 2 || errs[0].File != "broken.json" || errs[1].File != "dup.json" || errs[1].Issues[0].Code != "wf_duplicate_id" {
		t.Fatalf("加载错误不符合预期: %+v", errs)
	}
	if reg.Reload() {
		t.Error("内容没变时 Reload 应返回 false")
	}
	// 修复坏文件、修改已有文件、删除重复文件
	old, _ := reg.Get("alpha")
	time.Sleep(10 * time.Millisecond)
	write(t, dir, "broken.json", `{"id":"beta","tasks":[{"id":"t","command":"echo fixed"}]}`)
	write(t, dir, "a.json", `{"id":"alpha","tasks":[{"id":"t","command":"echo two"}]}`)
	os.Remove(filepath.Join(dir, "dup.json"))
	if !reg.Reload() || changes != 1 {
		t.Fatalf("应检测到变化: changes=%d", changes)
	}
	if len(reg.List()) != 2 || len(reg.Errors()) != 0 {
		t.Fatalf("重新加载后: %d 个工作流，%d 个错误", len(reg.List()), len(reg.Errors()))
	}
	now, _ := reg.Get("alpha")
	if now.Tasks[0].Command != "echo two" || old.Tasks[0].Command != "echo 1" {
		t.Error("旧的定义对象不应被原地修改（运行中的任务还在使用它）")
	}
	// 删除文件
	os.Remove(filepath.Join(dir, "a.json"))
	reg.Reload()
	if _, ok := reg.Get("alpha"); ok {
		t.Error("删除文件后工作流应消失")
	}
	// 目录整个消失：不 panic，报告错误，恢复后重新加载
	os.RemoveAll(dir)
	reg.Reload()
	if len(reg.List()) != 0 || len(reg.Errors()) != 1 || reg.Errors()[0].Issues[0].Code != "wf_dir_missing" {
		t.Errorf("目录消失后: %+v", reg.Errors())
	}
	os.Mkdir(dir, 0o755)
	write(t, dir, "a.json", minimal)
	reg.Reload()
	if len(reg.List()) != 1 || len(reg.Errors()) != 0 {
		t.Error("目录恢复后应重新加载")
	}
}

func TestLoadFileErrors(t *testing.T) {
	dir := t.TempDir()
	if _, issues := LoadFile(filepath.Join(dir, "missing.json")); codes(issues) != "file_not_found" {
		t.Errorf("不存在的文件: %s", codes(issues))
	}
	if _, issues := LoadFile(dir); codes(issues) != "wf_not_regular" {
		t.Errorf("目录: %s", codes(issues))
	}
	big := filepath.Join(dir, "big.json")
	os.WriteFile(big, []byte(`{"id":"a","description":"`+strings.Repeat("x", MaxFileBytes)+`","tasks":[]}`), 0o644)
	if _, issues := LoadFile(big); codes(issues) != "wf_file_too_large" {
		t.Errorf("超大文件: %s", codes(issues))
	}
	if os.Getuid() != 0 {
		secret := filepath.Join(dir, "secret.json")
		os.WriteFile(secret, []byte(minimal), 0o000)
		if _, issues := LoadFile(secret); codes(issues) != "file_permission" {
			t.Errorf("无权限: %s", codes(issues))
		}
	}
}

// 随仓库发布的示例必须全部有效。
func TestExamplesAreValid(t *testing.T) {
	dir := filepath.Join("..", "..", "examples")
	reg := NewRegistry(dir)
	if errs := reg.Errors(); len(errs) > 0 {
		for _, fe := range errs {
			t.Errorf("%s: %s", fe.File, fe.Issues.Localize(i18n.ZH))
		}
	}
	if len(reg.List()) < 4 {
		t.Errorf("示例数量不足: %d", len(reg.List()))
	}
}

func FuzzParse(f *testing.F) {
	f.Add([]byte(minimal))
	f.Add([]byte(`{"id":"a","schedule":"* * * * *","tasks":[{"id":"t","type":"http","url":"http://x/{{params.p}}"}],"params":[{"name":"p"}]}`))
	f.Fuzz(func(t *testing.T, data []byte) {
		w, issues := Parse(data)
		if (w == nil) == (len(issues) == 0) {
			t.Fatalf("工作流与问题列表必须恰好有一个为空")
		}
	})
}

func FuzzRender(f *testing.F) {
	f.Add("echo {{params.a}} {{tasks.t.output | quote}} \\{{x}}")
	f.Fuzz(func(t *testing.T, s string) {
		Render(s, &RenderContext{Params: map[string]string{"a": "1"}, Tasks: map[string]TaskResult{"t": {}}, Run: map[string]string{}})
	})
}

// 回归：文件被改坏时继续使用上一个有效版本，而不是让工作流（和它的调度）消失。
func TestRegistryKeepsLastGoodVersion(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "a.json", `{"id":"alpha","schedule":"@daily","tasks":[{"id":"t","command":"echo v1"}]}`)
	reg := NewRegistry(dir)
	time.Sleep(10 * time.Millisecond)
	write(t, dir, "a.json", `{"id":"alpha","tasks":[{"id":"t","command":"echo v2"`) // 保存到一半
	reg.Reload()
	w, ok := reg.Get("alpha")
	if !ok || w.Tasks[0].Command != "echo v1" || w.Schedule != "@daily" {
		t.Fatalf("改坏后应保留上一个有效版本: %+v", w)
	}
	errs := reg.Errors()
	if len(errs) != 1 || !errs[0].KeptPrevious || errs[0].Issues[0].Code != "wf_json_syntax" {
		t.Fatalf("应报告错误并标记沿用旧版本: %+v", errs)
	}
	// 另一个文件抢用同一个 id：新文件有效，旧版本让位
	write(t, dir, "b.json", `{"id":"alpha","tasks":[{"id":"t","command":"echo from-b"}]}`)
	reg.Reload()
	if w, _ := reg.Get("alpha"); w.Tasks[0].Command != "echo from-b" {
		t.Errorf("有效的新定义应优先于沿用的旧版本: %s", w.Tasks[0].Command)
	}
	os.Remove(filepath.Join(dir, "b.json"))
	time.Sleep(10 * time.Millisecond)
	write(t, dir, "a.json", `{"id":"alpha","tasks":[{"id":"t","command":"echo v3"}]}`)
	reg.Reload()
	if w, _ := reg.Get("alpha"); w.Tasks[0].Command != "echo v3" || len(reg.Errors()) != 0 {
		t.Errorf("修好之后应加载新版本: %+v %+v", w, reg.Errors())
	}
	// 文件删除：不沿用
	os.Remove(filepath.Join(dir, "a.json"))
	reg.Reload()
	if _, ok := reg.Get("alpha"); ok {
		t.Error("文件删除后不应沿用旧版本")
	}
}

func TestUnquotedReferenceWarnings(t *testing.T) {
	w, issues := Parse(wf(`{"id":"a","command":"echo {{params.p}} {{params.p}} {{params.p | quote}} {{run.id}}"},
	  {"id":"b","depends_on":["a"],"env":{"X":"{{tasks.a.output}}"},"command":"echo \"{{tasks.a.output}}\" {{tasks.a.status}} \"$X\""},
	  {"id":"my-http","type":"http","depends_on":["a"],"url":"http://x/{{params.p}}"}`, `"params":[{"name":"p"}]`))
	if len(issues) > 0 {
		t.Fatal(issues)
	}
	if len(w.Warnings) != 2 || w.Warnings[0].Code != "warn_unquoted_ref" || w.Warnings[0].Params["env"] != "FF_PARAM_P" || w.Warnings[1].Params["env"] != "FF_OUTPUT_A" {
		t.Fatalf("警告: %s", w.Warnings.Localize(i18n.EN))
	}
	checkLocalized(t, w.Warnings)
	if OutputEnvName("my-task_1") != "FF_OUTPUT_MY_TASK_1" {
		t.Error(OutputEnvName("my-task_1"))
	}
	reg := NewRegistry(filepath.Join("..", "..", "examples"))
	for _, ex := range reg.List() {
		if len(ex.Warnings) > 0 {
			t.Errorf("示例 %s 不应有警告: %s", ex.ID, ex.Warnings.Localize(i18n.ZH))
		}
	}
}
