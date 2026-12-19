package workflow

import (
	"strconv"
	"strings"

	"flowforge/internal/i18n"
)

// 模板语法：{{params.NAME}}、{{tasks.ID.output}}（上游任务标准输出的最后一个非空行）、
// {{tasks.ID.status}}、{{tasks.ID.exit_code}}、{{run.id}} 等；可加过滤器 {{params.x | quote}}
// 把值转成 shell 单引号字面量。需要字面的 "{{" 时写 "\{{"。
// 渲染只做一遍：参数值里即使含有 "{{...}}" 也不会被再次展开。

// Ref 是模板里的一处引用。
type Ref struct {
	Namespace string // params / tasks / run
	Name      string // 参数名、任务 id 或 run 字段
	Field     string // tasks 的 output / status / exit_code
	Quote     bool
	Raw       string
}

type segment struct {
	text string
	ref  *Ref
}

var runFields = map[string]bool{
	"id": true, "workflow_id": true, "trigger": true, "scheduled_at": true, "date": true, "attempt": true, "task_id": true,
}

var taskFields = map[string]bool{"output": true, "status": true, "exit_code": true}

func itoa(n int) string { return strconv.Itoa(n) }

// parseTemplate 把字符串切成字面量和引用；错误不含 path，由调用方补上。
func parseTemplate(s string) ([]segment, *i18n.Error) {
	if !strings.Contains(s, "{{") {
		return []segment{{text: s}}, nil
	}
	var segs []segment
	var lit strings.Builder
	for len(s) > 0 {
		i := strings.Index(s, "{{")
		if i < 0 {
			lit.WriteString(s)
			break
		}
		if i > 0 && s[i-1] == '\\' { // \{{ 是字面的 {{
			lit.WriteString(s[:i-1])
			lit.WriteString("{{")
			s = s[i+2:]
			continue
		}
		lit.WriteString(s[:i])
		end := strings.Index(s[i+2:], "}}")
		if end < 0 {
			return nil, i18n.E("tmpl_unclosed", "ref", clip(s[i:], 40))
		}
		raw := s[i : i+2+end+2]
		ref, err := parseRef(s[i+2:i+2+end], raw)
		if err != nil {
			return nil, err
		}
		if lit.Len() > 0 {
			segs = append(segs, segment{text: lit.String()})
			lit.Reset()
		}
		segs = append(segs, segment{ref: ref})
		s = s[i+2+end+2:]
	}
	if lit.Len() > 0 {
		segs = append(segs, segment{text: lit.String()})
	}
	return segs, nil
}

func parseRef(inner, raw string) (*Ref, *i18n.Error) {
	raw = clip(raw, 80)
	expr, filter, hasFilter := strings.Cut(inner, "|")
	ref := &Ref{Raw: raw}
	if hasFilter {
		if strings.TrimSpace(filter) != "quote" {
			return nil, i18n.E("tmpl_bad_filter", "ref", raw, "filter", clip(strings.TrimSpace(filter), 40))
		}
		ref.Quote = true
	}
	parts := strings.Split(strings.TrimSpace(expr), ".")
	bad := func() (*Ref, *i18n.Error) { return nil, i18n.E("tmpl_bad_ref", "ref", raw) }
	for _, p := range parts {
		if p == "" {
			return bad()
		}
	}
	switch parts[0] {
	case "params":
		if len(parts) != 2 {
			return bad()
		}
		ref.Namespace, ref.Name = "params", parts[1]
	case "run":
		if len(parts) != 2 {
			return bad()
		}
		if !runFields[parts[1]] {
			return nil, i18n.E("tmpl_bad_run_field", "ref", raw, "field", parts[1])
		}
		ref.Namespace, ref.Name = "run", parts[1]
	case "tasks":
		if len(parts) != 3 {
			return bad()
		}
		if !taskFields[parts[2]] {
			return nil, i18n.E("tmpl_bad_task_field", "ref", raw, "field", parts[2])
		}
		ref.Namespace, ref.Name, ref.Field = "tasks", parts[1], parts[2]
	default:
		return bad()
	}
	return ref, nil
}

// TaskResult 是模板可以读取的上游任务结果。
type TaskResult struct {
	Output   string
	Status   string
	ExitCode string
}

// RenderContext 是渲染模板时可用的数据。
type RenderContext struct {
	Params map[string]string
	Tasks  map[string]TaskResult
	Run    map[string]string
}

// Render 渲染模板；引用不存在的参数或任务时返回带原始引用文本的错误。
func Render(s string, ctx *RenderContext) (string, error) {
	segs, perr := parseTemplate(s)
	if perr != nil {
		return "", perr
	}
	if len(segs) == 1 && segs[0].ref == nil {
		return segs[0].text, nil
	}
	var b strings.Builder
	for _, seg := range segs {
		if seg.ref == nil {
			b.WriteString(seg.text)
			continue
		}
		r := seg.ref
		var v string
		switch r.Namespace {
		case "params":
			val, ok := ctx.Params[r.Name]
			if !ok {
				return "", i18n.E("tmpl_unknown_param", "ref", r.Raw, "name", r.Name)
			}
			v = val
		case "run":
			v = ctx.Run[r.Name]
		case "tasks":
			res, ok := ctx.Tasks[r.Name]
			if !ok {
				return "", i18n.E("tmpl_unknown_task", "ref", r.Raw, "task", r.Name)
			}
			switch r.Field {
			case "output":
				v = res.Output
			case "status":
				v = res.Status
			case "exit_code":
				v = res.ExitCode
			}
		}
		if r.Quote {
			v = ShellQuote(v)
		}
		b.WriteString(v)
	}
	return b.String(), nil
}

// ShellQuote 把任意字符串变成 POSIX shell 的单引号字面量。
func ShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// checkTemplate 静态检查一个字段里的引用：参数必须已声明，任务必须是（直接或间接的）上游。
// upstream 为 nil 表示该位置不允许引用任务（全局 env）。
func checkTemplate(path, s string, params map[string]bool, tasks map[string]bool, upstream map[string]bool, self string) Issues {
	segs, perr := parseTemplate(s)
	if perr != nil {
		return Issues{perr.With("path", path)}
	}
	var issues Issues
	for _, seg := range segs {
		r := seg.ref
		if r == nil {
			continue
		}
		switch r.Namespace {
		case "params":
			if !params[r.Name] {
				issues = append(issues, i18n.E("tmpl_unknown_param", "path", path, "ref", r.Raw, "name", r.Name))
			}
		case "tasks":
			switch {
			case upstream == nil:
				issues = append(issues, i18n.E("tmpl_task_in_global", "path", path, "ref", r.Raw))
			case !tasks[r.Name]:
				issues = append(issues, i18n.E("tmpl_unknown_task", "path", path, "ref", r.Raw, "task", r.Name))
			case r.Name == self:
				issues = append(issues, i18n.E("tmpl_self_ref", "path", path, "ref", r.Raw))
			case !upstream[r.Name]:
				issues = append(issues, i18n.E("tmpl_not_upstream", "path", path, "ref", r.Raw, "task", r.Name, "self", self))
			}
		}
	}
	return issues
}

// unquotedRefs 找出 shell 命令里未经 quote 过滤器处理的参数 / 上游输出引用。
// 这些值会被原样拼进命令：如果内容来自不可信的来源（接口传入的参数、HTTP 响应），就可能被当作命令执行。
func unquotedRefs(path, command string) Issues {
	segs, err := parseTemplate(command)
	if err != nil {
		return nil
	}
	var out Issues
	seen := map[string]bool{}
	for _, seg := range segs {
		r := seg.ref
		if r == nil || r.Quote || seen[r.Raw] {
			continue
		}
		if r.Namespace == "params" || (r.Namespace == "tasks" && r.Field == "output") {
			seen[r.Raw] = true
			out = append(out, i18n.E("warn_unquoted_ref", "path", path, "ref", r.Raw, "env", EnvNameFor(r)))
		}
	}
	return out
}

// EnvNameFor 返回与引用等价的环境变量名：参数是 FF_PARAM_<名称>，上游输出是 FF_OUTPUT_<任务 id>。
func EnvNameFor(r *Ref) string {
	if r.Namespace == "params" {
		return "FF_PARAM_" + strings.ToUpper(r.Name)
	}
	return OutputEnvName(r.Name)
}

// OutputEnvName 返回携带某个上游任务 output 的环境变量名。
func OutputEnvName(taskID string) string {
	return "FF_OUTPUT_" + strings.ToUpper(strings.ReplaceAll(taskID, "-", "_"))
}
