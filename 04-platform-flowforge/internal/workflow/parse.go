package workflow

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"flowforge/internal/cron"
	"flowforge/internal/i18n"
)

var (
	daysPattern  = regexp.MustCompile(`^[0-9]{1,5}(\.[0-9]{1,6})?$`)
	idPattern    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
	namePattern  = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)
	headerName   = regexp.MustCompile(`^[A-Za-z0-9!#$%&'*+.^_|~-]{1,100}$`)
	httpMethods  = []string{"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"}
	concurrences = []string{ConcurrencyAllow, ConcurrencySkip, ConcurrencyQueue}
	whens        = []string{WhenOnSuccess, WhenOnFailure, WhenAlways}
	taskTypes    = []string{TypeShell, TypeHTTP}
)

// ValidID 报告字符串能否作为工作流 / 任务 / 运行的标识（同时也保证它可以安全地用作文件名）。
func ValidID(s string) bool { return idPattern.MatchString(s) }

// LoadFile 读取并校验一个工作流文件。
func LoadFile(path string) (*Workflow, Issues) {
	abs, err := filepath.Abs(path)
	if err != nil {
		abs = path
	}
	info, err := os.Stat(abs)
	if err != nil {
		return nil, Issues{fileError(err)}
	}
	if info.IsDir() || !info.Mode().IsRegular() {
		return nil, Issues{i18n.E("wf_not_regular")}
	}
	if info.Size() > MaxFileBytes {
		return nil, Issues{i18n.E("wf_file_too_large", "max", itoa(MaxFileBytes>>10))}
	}
	f, err := os.Open(abs)
	if err != nil {
		return nil, Issues{fileError(err)}
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, MaxFileBytes+1))
	if err != nil {
		return nil, Issues{fileError(err)}
	}
	if len(data) > MaxFileBytes {
		return nil, Issues{i18n.E("wf_file_too_large", "max", itoa(MaxFileBytes>>10))}
	}
	w, issues := Parse(data)
	if w != nil {
		w.File = abs
		w.BaseDir = filepath.Dir(abs)
	}
	return w, issues
}

func fileError(err error) *i18n.Error {
	switch {
	case errors.Is(err, os.ErrNotExist):
		return i18n.E("file_not_found")
	case errors.Is(err, os.ErrPermission):
		return i18n.E("file_permission")
	}
	return i18n.E("file_read", "detail", err.Error())
}

// Parse 解析并校验工作流 JSON。有任何问题时返回 nil 和全部问题（而不是只报第一个）。
func Parse(data []byte) (*Workflow, Issues) {
	data = bytes.TrimPrefix(data, []byte("\xef\xbb\xbf")) // 容忍 UTF-8 BOM
	if !utf8.Valid(data) {
		return nil, Issues{i18n.E("wf_not_utf8")}
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var root any
	if err := dec.Decode(&root); err != nil {
		return nil, Issues{syntaxIssue(data, err, dec.InputOffset())}
	}
	if _, err := dec.Token(); err != io.EOF {
		line, col := position(data, dec.InputOffset())
		return nil, Issues{i18n.E("wf_trailing_data", "line", itoa(line), "col", itoa(col))}
	}
	p := &parser{}
	w := p.workflow(root)
	if len(p.issues) > 0 {
		return nil, p.issues
	}
	w.Source = append([]byte(nil), data...)
	return w, nil
}

func syntaxIssue(data []byte, err error, fallback int64) *i18n.Error {
	offset := fallback
	var se *json.SyntaxError
	if errors.As(err, &se) {
		offset = se.Offset
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		if len(bytes.TrimSpace(data)) == 0 {
			return i18n.E("wf_empty_file")
		}
		offset = int64(len(data))
	}
	line, col := position(data, offset)
	return i18n.E("wf_json_syntax", "line", itoa(line), "col", itoa(col), "detail", clip(err.Error(), 200))
}

func position(data []byte, offset int64) (line, col int) {
	if offset > int64(len(data)) {
		offset = int64(len(data))
	}
	if offset < 0 {
		offset = 0
	}
	line, col = 1, 1
	for _, b := range data[:offset] {
		if b == '\n' {
			line++
			col = 1
		} else if isRuneStart(b) {
			col++
		}
	}
	return line, col
}

type parser struct {
	issues Issues
}

func (p *parser) add(code string, kv ...string) {
	if len(p.issues) < 100 { // 问题太多时不再累积
		p.issues = append(p.issues, i18n.E(code, kv...))
	}
}

func join(path, key string) string {
	if path == "" {
		return key
	}
	return path + "." + key
}

// object 取出对象并报告不认识的字段。
func (p *parser) object(v any, path string, allowed ...string) map[string]any {
	m, ok := v.(map[string]any)
	if !ok {
		where := path
		if where == "" {
			where = "$"
		}
		p.add("wf_type", "path", where, "expected", "@type.object")
		return nil
	}
	var unknown []string
	for k := range m {
		found := false
		for _, a := range allowed {
			if a == k {
				found = true
				break
			}
		}
		if !found {
			unknown = append(unknown, k)
		}
	}
	sort.Strings(unknown)
	for _, k := range unknown {
		p.add("wf_unknown_field", "path", join(path, clip(k, 60)), "allowed", strings.Join(allowed, ", "))
	}
	return m
}

func (p *parser) str(m map[string]any, path, key string, required bool, maxLen int) string {
	v, ok := m[key]
	if !ok || v == nil {
		if required {
			p.add("wf_required", "path", join(path, key))
		}
		return ""
	}
	s, ok := v.(string)
	if !ok {
		p.add("wf_type", "path", join(path, key), "expected", "@type.string")
		return ""
	}
	if required && strings.TrimSpace(s) == "" {
		p.add("wf_required", "path", join(path, key))
		return ""
	}
	if len(s) > maxLen {
		p.add("wf_too_long", "path", join(path, key), "max", itoa(maxLen))
		return ""
	}
	if strings.ContainsRune(s, 0) {
		p.add("wf_nul_byte", "path", join(path, key))
		return ""
	}
	return s
}

func (p *parser) integer(m map[string]any, path, key string, def, min, max int) int {
	v, ok := m[key]
	if !ok || v == nil {
		return def
	}
	n, ok := v.(json.Number)
	if !ok {
		p.add("wf_type", "path", join(path, key), "expected", "@type.integer")
		return def
	}
	i, err := n.Int64()
	if err != nil {
		// 1e2、3.0 这类写法也算整数
		f, ferr := n.Float64()
		if ferr != nil || f != math.Trunc(f) || math.IsInf(f, 0) || math.Abs(f) > 1e15 {
			p.add("wf_type", "path", join(path, key), "expected", "@type.integer")
			return def
		}
		i = int64(f)
	}
	if i < int64(min) || i > int64(max) {
		p.add("wf_range", "path", join(path, key), "min", itoa(min), "max", itoa(max))
		return def
	}
	return int(i)
}

func (p *parser) number(m map[string]any, path, key string, def, min, max float64) float64 {
	v, ok := m[key]
	if !ok || v == nil {
		return def
	}
	n, ok := v.(json.Number)
	if !ok {
		p.add("wf_type", "path", join(path, key), "expected", "@type.number")
		return def
	}
	f, err := n.Float64()
	if err != nil || math.IsNaN(f) || f < min || f > max {
		p.add("wf_range", "path", join(path, key), "min", trimFloat(min), "max", trimFloat(max))
		return def
	}
	return f
}

func trimFloat(f float64) string { return strings.TrimSuffix(fmt.Sprintf("%.1f", f), ".0") }

func (p *parser) boolean(m map[string]any, path, key string, def bool) bool {
	v, ok := m[key]
	if !ok || v == nil {
		return def
	}
	b, ok := v.(bool)
	if !ok {
		p.add("wf_type", "path", join(path, key), "expected", "@type.boolean")
		return def
	}
	return b
}

// duration 接受 "90s"、"5m"、"1h30m" 这样的字符串，或以秒为单位的数字。
func (p *parser) duration(m map[string]any, path, key string, def time.Duration) time.Duration {
	v, ok := m[key]
	if !ok || v == nil {
		return def
	}
	var d time.Duration
	switch x := v.(type) {
	case string:
		parsed, err := ParseDuration(x)
		if err != nil {
			p.add("wf_bad_duration", "path", join(path, key), "value", clip(x, 40))
			return def
		}
		d = parsed
	case json.Number:
		f, err := x.Float64()
		if err != nil || math.IsNaN(f) || f < 0 || f > MaxDuration.Seconds() {
			p.add("wf_bad_duration", "path", join(path, key), "value", clip(x.String(), 40))
			return def
		}
		d = time.Duration(f * float64(time.Second))
	default:
		p.add("wf_type", "path", join(path, key), "expected", "@type.duration")
		return def
	}
	if d < 0 || d > MaxDuration {
		p.add("wf_bad_duration", "path", join(path, key), "value", clip(fmt.Sprint(v), 40))
		return def
	}
	return d
}

// ParseDuration 解析时长：Go 的写法（30s、5m、1h30m），另外支持 d（天）作为单一单位，如 "7d"。
func ParseDuration(s string) (time.Duration, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, errors.New("empty")
	}
	if days, ok := strings.CutSuffix(s, "d"); ok {
		// 只接受普通的十进制数：ParseFloat 还会接受 NaN、Inf、十六进制等写法
		if !daysPattern.MatchString(days) {
			return 0, errors.New("bad days")
		}
		n, err := strconv.ParseFloat(days, 64)
		if err != nil || n > 3650 {
			return 0, errors.New("bad days")
		}
		return time.Duration(n * 24 * float64(time.Hour)), nil
	}
	d, err := time.ParseDuration(s)
	if err != nil {
		return 0, err
	}
	if d < 0 {
		return 0, errors.New("negative")
	}
	return d, nil
}

func (p *parser) stringMap(m map[string]any, path, key string, keyOK func(string) bool, keyCode string, maxEntries int) map[string]string {
	v, ok := m[key]
	if !ok || v == nil {
		return nil
	}
	obj, ok := v.(map[string]any)
	if !ok {
		p.add("wf_type", "path", join(path, key), "expected", "@type.string_map")
		return nil
	}
	if len(obj) > maxEntries {
		p.add("wf_too_many", "path", join(path, key), "max", itoa(maxEntries))
		return nil
	}
	names := make([]string, 0, len(obj))
	for k := range obj {
		names = append(names, k)
	}
	sort.Strings(names)
	out := make(map[string]string, len(obj))
	for _, k := range names {
		kp := join(path, key) + "." + clip(k, 60)
		if !keyOK(k) {
			p.add(keyCode, "path", kp)
			continue
		}
		s, ok := scalarString(obj[k])
		if !ok {
			p.add("wf_type", "path", kp, "expected", "@type.string")
			continue
		}
		if len(s) > MaxFieldLen {
			p.add("wf_too_long", "path", kp, "max", itoa(MaxFieldLen))
			continue
		}
		if strings.ContainsRune(s, 0) {
			p.add("wf_nul_byte", "path", kp)
			continue
		}
		out[k] = s
	}
	return out
}

// scalarString 接受字符串、数字、布尔值（环境变量和参数默认值常写成 7、true）。
func scalarString(v any) (string, bool) {
	switch x := v.(type) {
	case string:
		return x, true
	case json.Number:
		return x.String(), true
	case bool:
		if x {
			return "true", true
		}
		return "false", true
	}
	return "", false
}

func (p *parser) enum(m map[string]any, path, key, def string, allowed []string) string {
	v, ok := m[key]
	if !ok || v == nil {
		return def
	}
	s, ok := v.(string)
	if !ok {
		p.add("wf_type", "path", join(path, key), "expected", "@type.string")
		return def
	}
	for _, a := range allowed {
		if s == a {
			return s
		}
	}
	p.add("wf_bad_enum", "path", join(path, key), "value", clip(s, 40), "allowed", strings.Join(allowed, " / "))
	return def
}

func (p *parser) id(m map[string]any, path, key string) string {
	v, ok := m[key]
	if !ok || v == nil {
		p.add("wf_required", "path", join(path, key))
		return ""
	}
	s, ok := v.(string)
	if !ok {
		p.add("wf_type", "path", join(path, key), "expected", "@type.string")
		return ""
	}
	if !ValidID(s) {
		p.add("wf_bad_id", "path", join(path, key), "value", clip(s, 80))
		return ""
	}
	return s
}

func (p *parser) workflow(root any) *Workflow {
	m := p.object(root, "", "id", "name", "description", "schedule", "timezone", "params", "env",
		"max_parallel", "concurrency", "timeout", "catchup", "tasks")
	if m == nil {
		return nil
	}
	w := &Workflow{
		ID:          p.id(m, "", "id"),
		Name:        p.str(m, "", "name", false, MaxNameLen),
		Description: p.str(m, "", "description", false, MaxFieldLen),
		Timezone:    p.str(m, "", "timezone", false, 64),
		MaxParallel: p.integer(m, "", "max_parallel", DefaultMaxParallel, 1, MaxParallelCap),
		Concurrency: p.enum(m, "", "concurrency", ConcurrencyAllow, concurrences),
		Timeout:     p.duration(m, "", "timeout", 0),
		Catchup:     p.boolean(m, "", "catchup", true),
		Env:         p.stringMap(m, "", "env", namePattern.MatchString, "wf_bad_env_name", MaxEnvVars),
	}
	if w.Name == "" {
		w.Name = w.ID
	}
	if w.Timezone != "" {
		if _, err := cron.LoadLocation(w.Timezone); err != nil {
			p.issues = append(p.issues, err.(*i18n.Error))
		}
	}
	if raw := p.str(m, "", "schedule", false, 512); strings.TrimSpace(raw) != "" {
		sched, err := cron.Parse(raw)
		if err != nil {
			p.issues = append(p.issues, err.(*i18n.Error))
		} else {
			w.Schedule = sched.String()
		}
	}
	w.Params = p.params(m)
	w.Tasks = p.tasks(m)
	if w.Schedule != "" {
		// 定时触发不会带参数：必填参数必须有默认值，否则每次调度都会失败
		for _, prm := range w.Params {
			if prm.Required && prm.Default == "" {
				p.add("wf_schedule_required_param", "name", prm.Name)
			}
		}
	}
	if len(p.issues) > 0 {
		return w
	}
	p.graph(w)
	return w
}

func (p *parser) params(m map[string]any) []Param {
	v, ok := m["params"]
	if !ok || v == nil {
		return nil
	}
	list, ok := v.([]any)
	if !ok {
		p.add("wf_type", "path", "params", "expected", "@type.array")
		return nil
	}
	if len(list) > MaxParams {
		p.add("wf_too_many", "path", "params", "max", itoa(MaxParams))
		return nil
	}
	seen := map[string]bool{}
	var out []Param
	for i, item := range list {
		path := fmt.Sprintf("params[%d]", i)
		pm := p.object(item, path, "name", "default", "description", "required")
		if pm == nil {
			continue
		}
		name := p.str(pm, path, "name", true, 64)
		if name != "" && !namePattern.MatchString(name) {
			p.add("wf_bad_param_name", "path", path+".name", "value", clip(name, 80))
			continue
		}
		if seen[name] && name != "" {
			p.add("wf_duplicate_param", "path", path+".name", "name", name)
			continue
		}
		seen[name] = true
		def := ""
		if dv, has := pm["default"]; has && dv != nil {
			s, ok := scalarString(dv)
			switch {
			case !ok:
				p.add("wf_type", "path", path+".default", "expected", "@type.string")
			case len(s) > MaxParamValue:
				p.add("wf_too_long", "path", path+".default", "max", itoa(MaxParamValue))
			case strings.ContainsRune(s, 0):
				p.add("wf_nul_byte", "path", path+".default")
			default:
				def = s
			}
		}
		out = append(out, Param{
			Name:        name,
			Default:     def,
			Description: p.str(pm, path, "description", false, MaxFieldLen),
			Required:    p.boolean(pm, path, "required", false),
		})
	}
	return out
}

func (p *parser) tasks(m map[string]any) []Task {
	v, ok := m["tasks"]
	if !ok || v == nil {
		p.add("wf_required", "path", "tasks")
		return nil
	}
	list, ok := v.([]any)
	if !ok {
		p.add("wf_type", "path", "tasks", "expected", "@type.array")
		return nil
	}
	if len(list) == 0 {
		p.add("wf_no_tasks")
		return nil
	}
	if len(list) > MaxTasks {
		p.add("wf_too_many", "path", "tasks", "max", itoa(MaxTasks))
		return nil
	}
	out := make([]Task, 0, len(list))
	for i, item := range list {
		path := fmt.Sprintf("tasks[%d]", i)
		tm := p.object(item, path, "id", "name", "type", "depends_on", "when", "timeout", "retries",
			"retry_delay", "retry_backoff", "retry_max_delay", "command", "dir", "env",
			"method", "url", "headers", "body", "expect_status")
		if tm == nil {
			continue
		}
		t := Task{
			ID:            p.id(tm, path, "id"),
			Name:          p.str(tm, path, "name", false, MaxNameLen),
			Type:          p.enum(tm, path, "type", TypeShell, taskTypes),
			When:          p.enum(tm, path, "when", WhenOnSuccess, whens),
			Retries:       p.integer(tm, path, "retries", 0, 0, MaxRetries),
			RetryDelay:    p.duration(tm, path, "retry_delay", DefaultRetryDelay),
			RetryBackoff:  p.number(tm, path, "retry_backoff", DefaultRetryBackoff, 1, 10),
			RetryMaxDelay: p.duration(tm, path, "retry_max_delay", DefaultRetryMaxDelay),
		}
		if t.ID != "" {
			path = "tasks." + t.ID // 之后的报错用任务 id 定位，比下标好找
		}
		t.DependsOn = p.dependsOn(tm, path)
		switch t.Type {
		case TypeShell:
			t.Timeout = p.duration(tm, path, "timeout", 0)
			t.Command = p.str(tm, path, "command", true, MaxCommandLen)
			t.Dir = p.str(tm, path, "dir", false, MaxFieldLen)
			t.Env = p.stringMap(tm, path, "env", namePattern.MatchString, "wf_bad_env_name", MaxEnvVars)
			for _, k := range []string{"method", "url", "headers", "body", "expect_status"} {
				if _, has := tm[k]; has {
					p.add("wf_field_not_for_type", "path", join(path, k), "type", TypeShell)
				}
			}
		case TypeHTTP:
			t.Timeout = p.duration(tm, path, "timeout", DefaultHTTPTimeout)
			if t.Timeout == 0 {
				t.Timeout = DefaultHTTPTimeout
			}
			t.Method = strings.ToUpper(p.str(tm, path, "method", false, 16))
			if t.Method == "" {
				t.Method = "GET"
			}
			if !contains(httpMethods, t.Method) {
				p.add("wf_bad_enum", "path", join(path, "method"), "value", clip(t.Method, 20), "allowed", strings.Join(httpMethods, " / "))
			}
			t.URL = p.str(tm, path, "url", true, MaxFieldLen)
			if t.URL != "" && !strings.Contains(t.URL, "{{") {
				if err := CheckURL(t.URL); err != nil {
					p.add("wf_bad_url", "path", join(path, "url"), "value", clip(t.URL, 120))
				}
			}
			t.Headers = p.stringMap(tm, path, "headers", headerName.MatchString, "wf_bad_header_name", 50)
			for k, v := range t.Headers {
				if strings.ContainsAny(v, "\r\n") {
					p.add("wf_bad_header_value", "path", join(path, "headers")+"."+k)
				}
			}
			t.Body = p.str(tm, path, "body", false, MaxCommandLen)
			t.ExpectStatus = p.expectStatus(tm, path)
			for _, k := range []string{"command", "dir", "env"} {
				if _, has := tm[k]; has {
					p.add("wf_field_not_for_type", "path", join(path, k), "type", TypeHTTP)
				}
			}
		}
		out = append(out, t)
	}
	return out
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// CheckURL 要求是带主机名的 http / https 地址。
func CheckURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil {
		return err
	}
	if (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.Hostname() == "" {
		return errors.New("not an http(s) url")
	}
	return nil
}

func (p *parser) dependsOn(tm map[string]any, path string) []string {
	v, ok := tm["depends_on"]
	if !ok || v == nil {
		return nil
	}
	list, ok := v.([]any)
	if !ok {
		p.add("wf_type", "path", join(path, "depends_on"), "expected", "@type.string_array")
		return nil
	}
	seen := map[string]bool{}
	var out []string
	for i, item := range list {
		s, ok := item.(string)
		if !ok {
			p.add("wf_type", "path", fmt.Sprintf("%s.depends_on[%d]", path, i), "expected", "@type.string")
			continue
		}
		if !ValidID(s) {
			p.add("wf_bad_id", "path", fmt.Sprintf("%s.depends_on[%d]", path, i), "value", clip(s, 80))
			continue
		}
		if !seen[s] { // 重复写的依赖直接去重
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

func (p *parser) expectStatus(tm map[string]any, path string) []int {
	v, ok := tm["expect_status"]
	if !ok || v == nil {
		return nil
	}
	list, isList := v.([]any)
	if !isList {
		list = []any{v}
	}
	if len(list) > 50 {
		p.add("wf_too_many", "path", join(path, "expect_status"), "max", "50")
		return nil
	}
	var out []int
	for _, item := range list {
		n, ok := item.(json.Number)
		code, err := int64(0), error(nil)
		if ok {
			code, err = n.Int64()
		}
		if !ok || err != nil || code < 100 || code > 599 {
			p.add("wf_bad_status", "path", join(path, "expect_status"))
			return nil
		}
		out = append(out, int(code))
	}
	return out
}

// graph 做跨任务的检查：重复 id、未知依赖、环、on_failure 无上游、模板引用。
func (p *parser) graph(w *Workflow) {
	index := map[string]int{}
	for i, t := range w.Tasks {
		if _, dup := index[t.ID]; dup {
			p.add("wf_duplicate_task", "id", t.ID)
			continue
		}
		index[t.ID] = i
	}
	for _, t := range w.Tasks {
		for _, d := range t.DependsOn {
			if d == t.ID {
				p.add("wf_self_dep", "task", t.ID)
			} else if _, known := index[d]; !known {
				p.add("wf_unknown_dep", "task", t.ID, "dep", d)
			}
		}
		if t.When == WhenOnFailure && len(t.DependsOn) == 0 {
			p.add("wf_on_failure_no_deps", "task", t.ID)
		}
	}
	if len(p.issues) > 0 {
		return
	}
	if cycle := findCycle(w); cycle != nil {
		p.add("wf_cycle", "cycle", strings.Join(cycle, " → "))
		return
	}
	// 模板引用
	params := map[string]bool{}
	for _, prm := range w.Params {
		params[prm.Name] = true
	}
	taskSet := map[string]bool{}
	for _, t := range w.Tasks {
		taskSet[t.ID] = true
	}
	for _, k := range sortedKeys(w.Env) {
		p.issues = append(p.issues, checkTemplate("env."+k, w.Env[k], params, taskSet, nil, "")...)
	}
	up := Upstream(w)
	for _, t := range w.Tasks {
		path := "tasks." + t.ID
		check := func(field, value string) {
			p.issues = append(p.issues, checkTemplate(path+"."+field, value, params, taskSet, up[t.ID], t.ID)...)
		}
		check("command", t.Command)
		if t.Type == TypeShell {
			w.Warnings = append(w.Warnings, unquotedRefs(path+".command", t.Command)...)
		}
		check("dir", t.Dir)
		for _, k := range sortedKeys(t.Env) {
			check("env."+k, t.Env[k])
		}
		check("url", t.URL)
		check("body", t.Body)
		for _, k := range sortedKeys(t.Headers) {
			check("headers."+k, t.Headers[k])
		}
	}
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// findCycle 用三色 DFS 找环，返回形如 [a b c a] 的路径；无环返回 nil。
func findCycle(w *Workflow) []string {
	deps := map[string][]string{}
	for _, t := range w.Tasks {
		deps[t.ID] = t.DependsOn
	}
	const (
		white = iota
		grey
		black
	)
	color := map[string]int{}
	var stack []string
	var cycle []string
	var visit func(id string) bool
	visit = func(id string) bool {
		color[id] = grey
		stack = append(stack, id)
		for _, d := range deps[id] {
			switch color[d] {
			case grey:
				// 栈里从 d 开始到当前节点就是环
				for i, s := range stack {
					if s == d {
						cycle = append(append([]string{}, stack[i:]...), d)
						return true
					}
				}
			case white:
				if visit(d) {
					return true
				}
			}
		}
		stack = stack[:len(stack)-1]
		color[id] = black
		return false
	}
	for _, t := range w.Tasks {
		if color[t.ID] == white && visit(t.ID) {
			// 依赖方向是“下游 → 上游”，反过来按执行方向展示更直观
			for i, j := 0, len(cycle)-1; i < j; i, j = i+1, j-1 {
				cycle[i], cycle[j] = cycle[j], cycle[i]
			}
			return cycle
		}
	}
	return nil
}

// Upstream 返回每个任务的全部（直接与间接）上游；要求图无环。
func Upstream(w *Workflow) map[string]map[string]bool {
	deps := map[string][]string{}
	for _, t := range w.Tasks {
		deps[t.ID] = t.DependsOn
	}
	memo := map[string]map[string]bool{}
	var walk func(id string) map[string]bool
	walk = func(id string) map[string]bool {
		if m, ok := memo[id]; ok {
			return m
		}
		m := map[string]bool{}
		memo[id] = m
		for _, d := range deps[id] {
			m[d] = true
			for u := range walk(d) {
				m[u] = true
			}
		}
		return m
	}
	for _, t := range w.Tasks {
		walk(t.ID)
	}
	return memo
}
