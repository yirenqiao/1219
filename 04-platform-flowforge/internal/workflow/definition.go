// Package workflow 定义工作流文件的结构，并负责解析、校验（含 DAG 检查）、模板渲染和目录热加载。
package workflow

import (
	"sort"
	"strings"
	"time"

	"flowforge/internal/i18n"
)

// 并发策略：上一次运行还没结束时，新的触发如何处理。
const (
	ConcurrencyAllow = "allow" // 并行运行
	ConcurrencySkip  = "skip"  // 跳过本次触发
	ConcurrencyQueue = "queue" // 排队，等前一次结束
)

// 任务类型。
const (
	TypeShell = "shell"
	TypeHTTP  = "http"
)

// 任务的执行条件。
const (
	WhenOnSuccess = "on_success" // 所有上游成功才执行（默认）
	WhenOnFailure = "on_failure" // 上游有失败时才执行（清理、告警）
	WhenAlways    = "always"     // 上游结束后总是执行
)

// 各种上限，防止一个畸形文件拖垮调度器。
const (
	MaxFileBytes   = 1 << 20
	MaxTasks       = 500
	MaxParams      = 100
	MaxEnvVars     = 200
	MaxCommandLen  = 64 << 10
	MaxFieldLen    = 8 << 10
	MaxNameLen     = 200
	MaxIDLen       = 64
	MaxRetries     = 20
	MaxParallelCap = 256
	MaxDuration    = 7 * 24 * time.Hour
	MaxParamValue  = 4096

	DefaultMaxParallel   = 4
	DefaultRetryDelay    = time.Second
	DefaultRetryBackoff  = 2.0
	DefaultRetryMaxDelay = 5 * time.Minute
	DefaultHTTPTimeout   = 30 * time.Second
)

// Workflow 是一个校验通过的工作流定义。
type Workflow struct {
	ID          string
	Name        string
	Description string
	Schedule    string // 规范化后的 cron 表达式，空表示只能手动触发
	Timezone    string // IANA 时区名，空表示服务器本机时区
	Params      []Param
	Env         map[string]string
	MaxParallel int
	Concurrency string
	Timeout     time.Duration
	Catchup     bool
	Tasks       []Task

	// Warnings 是不影响加载、但值得注意的问题（例如把未加引号的参数拼进 shell 命令）。
	Warnings Issues

	File    string // 来源文件的绝对路径
	BaseDir string // 相对工作目录的基准（文件所在目录）
	Source  []byte // 原始 JSON，随每次运行保存为快照
}

// Param 是一个运行参数。
type Param struct {
	Name        string
	Default     string
	Description string
	Required    bool
}

// Task 是工作流中的一个任务。
type Task struct {
	ID        string
	Name      string
	Type      string
	DependsOn []string
	When      string
	Timeout   time.Duration
	Retries   int
	// 第 n 次重试前等待 RetryDelay × RetryBackoff^(n-1)，不超过 RetryMaxDelay
	RetryDelay    time.Duration
	RetryBackoff  float64
	RetryMaxDelay time.Duration

	// shell
	Command string
	Dir     string
	Env     map[string]string

	// http
	Method       string
	URL          string
	Headers      map[string]string
	Body         string
	ExpectStatus []int // 空表示任意 2xx
}

// Task 按 id 查找任务。
func (w *Workflow) Task(id string) *Task {
	for i := range w.Tasks {
		if w.Tasks[i].ID == id {
			return &w.Tasks[i]
		}
	}
	return nil
}

// Dependents 返回直接依赖 id 的任务。
func (w *Workflow) Dependents(id string) []string {
	var out []string
	for _, t := range w.Tasks {
		for _, d := range t.DependsOn {
			if d == id {
				out = append(out, t.ID)
			}
		}
	}
	return out
}

// ResolveParams 把触发时给出的参数与默认值合并并校验。
func (w *Workflow) ResolveParams(overrides map[string]string) (map[string]string, error) {
	known := make(map[string]Param, len(w.Params))
	out := make(map[string]string, len(w.Params))
	for _, p := range w.Params {
		known[p.Name] = p
		out[p.Name] = p.Default
	}
	names := make([]string, 0, len(overrides))
	for name := range overrides {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		if _, ok := known[name]; !ok {
			return nil, i18n.E("unknown_param", "name", clip(name, 80))
		}
		v := overrides[name]
		if len(v) > MaxParamValue {
			return nil, i18n.E("param_too_long", "name", name, "max", itoa(MaxParamValue))
		}
		if strings.ContainsRune(v, 0) {
			return nil, i18n.E("param_bad_value", "name", name)
		}
		out[name] = v
	}
	for _, p := range w.Params {
		if p.Required && out[p.Name] == "" {
			return nil, i18n.E("param_required", "name", p.Name)
		}
	}
	return out, nil
}

// Issues 是一个文件里发现的全部问题。
type Issues []*i18n.Error

func (is Issues) Error() string { return is.Localize(i18n.EN) }

// Localize 把所有问题按语言逐行输出。
func (is Issues) Localize(l i18n.Lang) string {
	lines := make([]string, len(is))
	for i, e := range is {
		lines[i] = e.Localize(l)
	}
	return strings.Join(lines, "\n")
}

func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	// 不在多字节字符中间截断
	for n > 0 && !isRuneStart(s[n]) {
		n--
	}
	return s[:n] + "…"
}

func isRuneStart(b byte) bool { return b&0xC0 != 0x80 }
