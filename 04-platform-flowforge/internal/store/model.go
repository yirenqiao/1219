// Package store 用普通文件保存运行记录、任务状态和日志，不依赖数据库。
//
// 目录结构：
//
//	<data>/token                         访问令牌（0600）
//	<data>/scheduler.json                调度器状态（暂停的工作流、调度游标）
//	<data>/runs/<workflow>/<run>/run.json         运行与任务状态（原子写入）
//	<data>/runs/<workflow>/<run>/definition.json  触发时的工作流定义快照
//	<data>/runs/<workflow>/<run>/logs/<task>.log  任务日志（追加写入，有大小上限）
package store

import (
	"time"

	"flowforge/internal/i18n"
)

// 运行状态。
const (
	RunQueued      = "queued"
	RunRunning     = "running"
	RunSuccess     = "success"
	RunFailed      = "failed"
	RunTimeout     = "timeout"
	RunCancelled   = "cancelled"
	RunInterrupted = "interrupted" // 服务进程在运行途中退出
)

// 任务状态。
const (
	TaskPending     = "pending"
	TaskRunning     = "running"
	TaskRetrying    = "retrying" // 等待下一次重试
	TaskSuccess     = "success"
	TaskFailed      = "failed"
	TaskTimeout     = "timeout"
	TaskCancelled   = "cancelled"
	TaskSkipped     = "skipped"
	TaskInterrupted = "interrupted"
)

// 触发方式。
const (
	TriggerManual   = "manual"
	TriggerSchedule = "schedule"
	TriggerCatchup  = "catchup" // 停机期间错过的调度，补跑一次
	TriggerRetry    = "retry"   // 重试失败的任务
	TriggerCLI      = "cli"     // flowforge run 本地执行
)

// 任务被跳过的原因。
const (
	SkipUpstreamFailed = "upstream_failed" // 上游失败或被跳过
	SkipConditionUnmet = "condition_unmet" // when 条件不满足（例如 on_failure 但上游都成功了）
	SkipRunTimeout     = "run_timeout"     // 整个运行超时，还没轮到它
	SkipInterrupted    = "interrupted"     // 服务退出时还没开始
)

// RunStatuses / TaskStatuses 列出全部取值，供校验筛选条件和测试使用。
var (
	RunStatuses  = []string{RunQueued, RunRunning, RunSuccess, RunFailed, RunTimeout, RunCancelled, RunInterrupted}
	TaskStatuses = []string{TaskPending, TaskRunning, TaskRetrying, TaskSuccess, TaskFailed, TaskTimeout, TaskCancelled, TaskSkipped, TaskInterrupted}
	Triggers     = []string{TriggerManual, TriggerSchedule, TriggerCatchup, TriggerRetry, TriggerCLI}
)

// RunFinished 报告运行状态是否为终态。
func RunFinished(status string) bool {
	return status != RunQueued && status != RunRunning
}

// TaskFinished 报告任务状态是否为终态。
func TaskFinished(status string) bool {
	return status != TaskPending && status != TaskRunning && status != TaskRetrying
}

// Run 是一次运行的完整状态。
type Run struct {
	ID           string            `json:"id"`
	WorkflowID   string            `json:"workflow_id"`
	WorkflowName string            `json:"workflow_name"`
	Status       string            `json:"status"`
	Trigger      string            `json:"trigger"`
	ScheduledAt  *time.Time        `json:"scheduled_at,omitempty"`
	Params       map[string]string `json:"params"`
	CreatedAt    time.Time         `json:"created_at"`
	StartedAt    *time.Time        `json:"started_at,omitempty"`
	FinishedAt   *time.Time        `json:"finished_at,omitempty"`
	DurationMs   int64             `json:"duration_ms"`
	RetryOf      string            `json:"retry_of,omitempty"`
	Error        *i18n.Error       `json:"error,omitempty"`
	BaseDir      string            `json:"base_dir,omitempty"`
	Timezone     string            `json:"timezone,omitempty"`
	Tasks        []TaskState       `json:"tasks"`
	Seq          int64             `json:"seq"` // 每次状态变化加一，客户端据此丢弃过期的事件
}

// TaskState 是一个任务在某次运行中的状态。
type TaskState struct {
	ID           string      `json:"id"`
	Name         string      `json:"name,omitempty"`
	Type         string      `json:"type"`
	DependsOn    []string    `json:"depends_on,omitempty"`
	When         string      `json:"when,omitempty"`
	Status       string      `json:"status"`
	Attempt      int         `json:"attempt"`
	MaxAttempts  int         `json:"max_attempts"`
	StartedAt    *time.Time  `json:"started_at,omitempty"`
	FinishedAt   *time.Time  `json:"finished_at,omitempty"`
	DurationMs   int64       `json:"duration_ms"`
	NextRetryAt  *time.Time  `json:"next_retry_at,omitempty"`
	ExitCode     *int        `json:"exit_code,omitempty"`
	Output       string      `json:"output,omitempty"`
	Error        *i18n.Error `json:"error,omitempty"`
	SkipReason   string      `json:"skip_reason,omitempty"`
	Reused       bool        `json:"reused,omitempty"` // 重试失败任务时沿用了上一次运行的成功结果
	PGID         int         `json:"pgid,omitempty"`   // 运行中的进程组，用于崩溃恢复后清理
	LogSize      int64       `json:"log_size"`
	LogTruncated bool        `json:"log_truncated,omitempty"`
}

// Clone 返回深拷贝；Store 对外只暴露不可变的快照。
func (r *Run) Clone() *Run {
	c := *r
	c.ScheduledAt = cloneTime(r.ScheduledAt)
	c.StartedAt = cloneTime(r.StartedAt)
	c.FinishedAt = cloneTime(r.FinishedAt)
	c.Error = cloneErr(r.Error)
	if r.Params != nil {
		c.Params = make(map[string]string, len(r.Params))
		for k, v := range r.Params {
			c.Params[k] = v
		}
	}
	c.Tasks = make([]TaskState, len(r.Tasks))
	for i, t := range r.Tasks {
		ct := t
		ct.DependsOn = append([]string(nil), t.DependsOn...)
		ct.StartedAt = cloneTime(t.StartedAt)
		ct.FinishedAt = cloneTime(t.FinishedAt)
		ct.NextRetryAt = cloneTime(t.NextRetryAt)
		ct.Error = cloneErr(t.Error)
		if t.ExitCode != nil {
			v := *t.ExitCode
			ct.ExitCode = &v
		}
		c.Tasks[i] = ct
	}
	return &c
}

// Task 返回指定任务的状态指针。
func (r *Run) Task(id string) *TaskState {
	for i := range r.Tasks {
		if r.Tasks[i].ID == id {
			return &r.Tasks[i]
		}
	}
	return nil
}

func cloneTime(t *time.Time) *time.Time {
	if t == nil {
		return nil
	}
	v := *t
	return &v
}

func cloneErr(e *i18n.Error) *i18n.Error {
	if e == nil {
		return nil
	}
	c := &i18n.Error{Code: e.Code}
	if e.Params != nil {
		c.Params = make(map[string]string, len(e.Params))
		for k, v := range e.Params {
			c.Params[k] = v
		}
	}
	return c
}
