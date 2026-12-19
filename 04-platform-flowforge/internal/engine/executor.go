// Package engine 负责执行工作流：按依赖关系并行调度任务、重试与退避、超时与取消（终止整个进程组）、
// 跳过传播、日志采集；Manager 在此之上管理并发策略、排队、重试失败任务和崩溃恢复。
package engine

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"flowforge/internal/cron"
	"flowforge/internal/i18n"
	"flowforge/internal/store"
	"flowforge/internal/workflow"
)

// 取消运行的原因，通过 context.WithCancelCause 传入 Execute。
var (
	ErrCancelled  = errors.New("run cancelled by user")
	ErrShutdown   = errors.New("server shutting down")
	errRunTimeout = errors.New("run timeout")
)

// DefaultKillGrace 是 SIGTERM 之后等待进程组退出的默认时间，之后发送 SIGKILL。
const DefaultKillGrace = 5 * time.Second

// Executor 执行单次运行，本身不保存任何运行状态，可并发复用。
type Executor struct {
	KillGrace time.Duration
	Lang      i18n.Lang // 写入日志的说明行使用的语言
	Environ   []string  // 任务继承的基础环境，默认是 os.Environ()

	clientOnce sync.Once
	client     *http.Client
}

// Hooks 是执行过程中的回调。
type Hooks struct {
	// OpenLog 打开某个任务的日志。
	OpenLog func(taskID string) LogSink
	// Changed 在运行状态每次变化后调用（持有运行锁，run 在返回前不会被修改）；mode 说明这次变化需要多快落盘。
	Changed func(run *store.Run, mode store.SaveMode)
}

func (x *Executor) httpClient() *http.Client {
	x.clientOnce.Do(func() { x.client = newHTTPClient() })
	return x.client
}

// Close 释放空闲的 HTTP 连接。
func (x *Executor) Close() {
	if x.client != nil {
		x.client.CloseIdleConnections()
	}
}

func (x *Executor) grace() time.Duration {
	if x.KillGrace > 0 {
		return x.KillGrace
	}
	return DefaultKillGrace
}

func (x *Executor) note(key string, kv ...string) string {
	p := i18n.P{}
	for i := 0; i+1 < len(kv); i += 2 {
		p[kv[i]] = kv[i+1]
	}
	return "[flowforge] " + i18n.T(x.Lang, key, p) + "\n"
}

// NewRun 根据定义构造一次运行的初始状态（尚未分配 id）。
func NewRun(def *workflow.Workflow, params map[string]string, trigger string, scheduledAt *time.Time, now time.Time) *store.Run {
	run := &store.Run{
		WorkflowID:   def.ID,
		WorkflowName: def.Name,
		Status:       store.RunQueued,
		Trigger:      trigger,
		Params:       params,
		CreatedAt:    now.UTC(),
		BaseDir:      def.BaseDir,
		Timezone:     def.Timezone,
		Tasks:        make([]store.TaskState, len(def.Tasks)),
	}
	if scheduledAt != nil {
		t := scheduledAt.UTC()
		run.ScheduledAt = &t
	}
	for i, t := range def.Tasks {
		run.Tasks[i] = store.TaskState{
			ID: t.ID, Name: t.Name, Type: t.Type, When: t.When,
			DependsOn:   append([]string(nil), t.DependsOn...),
			Status:      store.TaskPending,
			MaxAttempts: t.Retries + 1,
		}
	}
	return run
}

type runState struct {
	x        *Executor
	upstream map[string]map[string]bool // 每个任务的全部上游
	def      *workflow.Workflow
	hooks    Hooks
	ctx      context.Context

	mu  sync.Mutex
	run *store.Run
}

// update 在运行锁内修改状态并通知。
func (rs *runState) update(mode store.SaveMode, fn func()) {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	fn()
	rs.run.Seq++
	if rs.hooks.Changed != nil {
		rs.hooks.Changed(rs.run, mode)
	}
}

type abortKind int

const (
	abortNone abortKind = iota
	abortCancel
	abortShutdown
	abortTimeout
)

func (rs *runState) aborted() abortKind {
	if rs.ctx.Err() == nil {
		return abortNone
	}
	switch context.Cause(rs.ctx) {
	case errRunTimeout:
		return abortTimeout
	case ErrShutdown:
		return abortShutdown
	}
	return abortCancel
}

// Execute 执行一次运行直到结束，返回最终状态。run 由调用方创建（见 NewRun），执行期间只通过 Hooks.Changed 对外暴露。
// 取消：用 context.WithCancelCause 包装 ctx，并以 ErrCancelled 或 ErrShutdown 作为原因。
func (x *Executor) Execute(ctx context.Context, def *workflow.Workflow, run *store.Run, hooks Hooks) string {
	started := time.Now()
	runCtx := ctx
	if def.Timeout > 0 {
		var cancel context.CancelFunc
		runCtx, cancel = context.WithTimeoutCause(ctx, def.Timeout, errRunTimeout)
		defer cancel()
	}
	rs := &runState{x: x, def: def, hooks: hooks, ctx: runCtx, run: run, upstream: workflow.Upstream(def)}
	rs.update(store.SaveSync, func() {
		now := time.Now().UTC()
		run.Status = store.RunRunning
		run.StartedAt = &now
	})

	maxParallel := def.MaxParallel
	if maxParallel <= 0 {
		maxParallel = workflow.DefaultMaxParallel
	}
	done := make(chan struct{}, len(def.Tasks))
	running := 0
	aborting := false
	for {
		if !aborting && rs.aborted() != abortNone {
			aborting = true
			rs.abortPending()
		}
		var ready []int
		if !aborting {
			ready = rs.settle()
		}
		for _, idx := range ready {
			if running >= maxParallel {
				break
			}
			running++
			rs.update(store.SaveLazy, func() {
				now := time.Now().UTC()
				t := &run.Tasks[idx]
				t.Status = store.TaskRunning
				t.StartedAt = &now
			})
			go func(idx int) {
				defer func() { done <- struct{}{} }()
				rs.runTask(idx)
			}(idx)
		}
		if running == 0 {
			break
		}
		if aborting {
			<-done
			running--
			continue
		}
		select {
		case <-done:
			running--
		case <-runCtx.Done():
		}
	}

	var final string
	rs.update(store.SaveSync, func() {
		now := time.Now().UTC()
		run.FinishedAt = &now
		run.DurationMs = time.Since(started).Milliseconds()
		switch rs.aborted() {
		case abortCancel:
			run.Status = store.RunCancelled
		case abortShutdown:
			run.Status = store.RunInterrupted
		case abortTimeout:
			run.Status = store.RunTimeout
			run.Error = i18n.E("run_timeout", "timeout", def.Timeout.String())
		default:
			run.Status = store.RunSuccess
			for _, t := range run.Tasks {
				if t.Status == store.TaskFailed || t.Status == store.TaskTimeout {
					run.Status = store.RunFailed
					break
				}
			}
		}
		// 兜底：运行已经结束，不应再有未到终态的任务
		for i := range run.Tasks {
			if !store.TaskFinished(run.Tasks[i].Status) {
				run.Tasks[i].Status = store.TaskSkipped
				run.Tasks[i].SkipReason = store.SkipUpstreamFailed
			}
		}
		final = run.Status
	})
	return final
}

// abortPending 把还没开始的任务标记为终态（取消 / 中断 / 因运行超时而跳过）。
func (rs *runState) abortPending() {
	kind := rs.aborted()
	rs.update(store.SaveLazy, func() {
		for i := range rs.run.Tasks {
			t := &rs.run.Tasks[i]
			if t.Status != store.TaskPending {
				continue
			}
			switch kind {
			case abortTimeout:
				t.Status, t.SkipReason = store.TaskSkipped, store.SkipRunTimeout
			case abortShutdown:
				t.Status, t.SkipReason = store.TaskSkipped, store.SkipInterrupted
			default:
				t.Status = store.TaskCancelled
			}
		}
	})
}

// settle 反复检查待执行的任务：上游都结束后决定执行还是跳过。返回可以启动的任务下标（按定义顺序）。
func (rs *runState) settle() []int {
	var ready []int
	changed := false
	rs.mu.Lock()
	for progress := true; progress; {
		progress = false
		ready = ready[:0]
		for i := range rs.run.Tasks {
			t := &rs.run.Tasks[i]
			if t.Status != store.TaskPending {
				continue
			}
			decision, reason := decide(rs.run, t)
			switch decision {
			case decideRun:
				ready = append(ready, i)
			case decideSkip:
				t.Status, t.SkipReason = store.TaskSkipped, reason
				progress, changed = true, true
			}
		}
	}
	if changed {
		rs.run.Seq++
		if rs.hooks.Changed != nil {
			rs.hooks.Changed(rs.run, store.SaveLazy)
		}
	}
	rs.mu.Unlock()
	return ready
}

const (
	decideWait = iota
	decideRun
	decideSkip
)

// decide 根据上游状态和 when 条件决定一个待执行任务的去向。
func decide(run *store.Run, t *store.TaskState) (decision int, skipReason string) {
	failed, skipped := false, false
	for _, depID := range t.DependsOn {
		dep := run.Task(depID)
		if dep == nil {
			continue
		}
		if !store.TaskFinished(dep.Status) {
			return decideWait, ""
		}
		switch dep.Status {
		case store.TaskSuccess:
		case store.TaskSkipped:
			if dep.SkipReason == store.SkipConditionUnmet {
				skipped = true
			} else {
				failed = true
			}
		default:
			failed = true
		}
	}
	switch t.When {
	case workflow.WhenAlways:
		return decideRun, ""
	case workflow.WhenOnFailure:
		if failed {
			return decideRun, ""
		}
		return decideSkip, store.SkipConditionUnmet
	default:
		if failed {
			return decideSkip, store.SkipUpstreamFailed
		}
		if skipped {
			return decideSkip, store.SkipConditionUnmet
		}
		return decideRun, ""
	}
}

// renderContext 构造模板数据（调用时持有运行锁）。
func (rs *runState) renderContext(taskID string, attempt int) *workflow.RenderContext {
	run := rs.run
	ctx := &workflow.RenderContext{
		Params: run.Params,
		Tasks:  make(map[string]workflow.TaskResult, len(run.Tasks)),
		Run: map[string]string{
			"id":          run.ID,
			"workflow_id": run.WorkflowID,
			"trigger":     run.Trigger,
			"task_id":     taskID,
			"attempt":     strconv.Itoa(attempt),
		},
	}
	loc, err := cron.LoadLocation(rs.def.Timezone)
	if err != nil {
		loc = time.Local
	}
	at := run.CreatedAt
	if run.ScheduledAt != nil {
		at = *run.ScheduledAt
	}
	ctx.Run["scheduled_at"] = at.In(loc).Format(time.RFC3339)
	ctx.Run["date"] = at.In(loc).Format("2006-01-02")
	for _, t := range run.Tasks {
		exit := ""
		if t.ExitCode != nil {
			exit = strconv.Itoa(*t.ExitCode)
		}
		ctx.Tasks[t.ID] = workflow.TaskResult{Output: t.Output, Status: t.Status, ExitCode: exit}
	}
	return ctx
}

func withPath(err error, path string) *i18n.Error {
	if e, ok := err.(*i18n.Error); ok {
		return e.With("path", path)
	}
	return i18n.E("internal", "detail", ": "+err.Error())
}

// attemptOutcome 是一次尝试的结果。
type attemptOutcome struct {
	ok       bool
	timedOut bool
	fatal    bool // 不值得重试（模板错误等确定性失败）
	exitCode *int
	output   string
	err      *i18n.Error
}

// runTask 执行一个任务的全部尝试并写入最终状态。
func (rs *runState) runTask(idx int) {
	x := rs.x
	def := &rs.def.Tasks[idx]
	started := time.Now()
	var log LogSink = discardLog{}
	if rs.hooks.OpenLog != nil {
		log = rs.hooks.OpenLog(def.ID)
	}
	defer log.Close()

	maxAttempts := def.Retries + 1
	var out attemptOutcome
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		rs.update(store.SaveLazy, func() {
			t := &rs.run.Tasks[idx]
			t.Status = store.TaskRunning
			t.Attempt = attempt
			t.NextRetryAt = nil
			t.PGID = 0
			t.LogSize = log.Size()
		})
		if maxAttempts > 1 {
			log.Note(x.note("log.attempt", "attempt", strconv.Itoa(attempt), "max", strconv.Itoa(maxAttempts)))
		}
		out = rs.attempt(idx, def, attempt, log)
		if out.ok || out.fatal || rs.aborted() != abortNone {
			break
		}
		if attempt < maxAttempts {
			delay := retryDelay(def, attempt)
			log.Note(x.note("log.retry_in", "delay", delay.String()))
			rs.update(store.SaveLazy, func() {
				t := &rs.run.Tasks[idx]
				next := time.Now().Add(delay).UTC()
				t.Status = store.TaskRetrying
				t.NextRetryAt = &next
				t.Error = out.err
				t.ExitCode = out.exitCode
				t.PGID = 0
				t.LogSize = log.Size()
			})
			timer := time.NewTimer(delay)
			select {
			case <-timer.C:
			case <-rs.ctx.Done():
				timer.Stop()
			}
			if rs.aborted() != abortNone {
				break
			}
		}
	}

	abort := rs.aborted()
	if !out.ok {
		switch abort {
		case abortCancel:
			log.Note(x.note("log.cancelled"))
		case abortShutdown:
			log.Note(x.note("log.interrupted"))
		case abortTimeout:
			log.Note(x.note("log.run_timeout"))
		}
	}
	rs.update(store.SaveLazy, func() {
		t := &rs.run.Tasks[idx]
		now := time.Now().UTC()
		t.FinishedAt = &now
		t.DurationMs = time.Since(started).Milliseconds()
		t.NextRetryAt = nil
		t.PGID = 0
		t.ExitCode = out.exitCode
		t.Output = out.output
		t.LogSize = log.Size()
		t.LogTruncated = log.Truncated()
		t.Error = nil
		switch {
		case out.ok:
			t.Status = store.TaskSuccess
		case abort == abortCancel:
			t.Status = store.TaskCancelled
		case abort == abortShutdown:
			t.Status = store.TaskInterrupted
		case abort == abortTimeout:
			t.Status = store.TaskTimeout
			t.Error = i18n.E("run_timeout", "timeout", rs.def.Timeout.String())
		case out.timedOut:
			t.Status = store.TaskTimeout
			t.Error = out.err
		default:
			t.Status = store.TaskFailed
			t.Error = out.err
		}
	})
}

// retryDelay 计算第 attempt 次失败后的等待时间：delay × backoff^(attempt-1)，不超过上限。
func retryDelay(t *workflow.Task, attempt int) time.Duration {
	base := float64(t.RetryDelay)
	backoff := t.RetryBackoff
	if backoff < 1 {
		backoff = 1
	}
	d := base * math.Pow(backoff, float64(attempt-1))
	max := float64(t.RetryMaxDelay)
	if max <= 0 {
		max = float64(workflow.DefaultRetryMaxDelay)
	}
	if d > max || math.IsInf(d, 0) || math.IsNaN(d) {
		d = max
	}
	return time.Duration(d)
}

// attempt 执行一次尝试。
func (rs *runState) attempt(idx int, def *workflow.Task, attempt int, log LogSink) attemptOutcome {
	x := rs.x
	rs.mu.Lock()
	rctx := rs.renderContext(def.ID, attempt)
	baseDir := rs.run.BaseDir
	runID, workflowID := rs.run.ID, rs.run.WorkflowID
	params := rs.run.Params
	rs.mu.Unlock()

	fatal := func(err *i18n.Error) attemptOutcome {
		log.Note("[flowforge] " + err.Localize(x.Lang) + "\n")
		return attemptOutcome{fatal: true, err: err}
	}
	render := func(field, value string) (string, *i18n.Error) {
		s, err := workflow.Render(value, rctx)
		if err != nil {
			return "", withPath(err, "tasks."+def.ID+"."+field)
		}
		return s, nil
	}

	ctx := rs.ctx
	var cancel context.CancelFunc = func() {}
	if def.Timeout > 0 {
		ctx, cancel = context.WithTimeout(rs.ctx, def.Timeout)
	}
	defer cancel()
	timedOut := func() bool {
		return rs.ctx.Err() == nil && errors.Is(ctx.Err(), context.DeadlineExceeded)
	}

	if def.Type == workflow.TypeHTTP {
		spec := httpSpec{method: def.Method, expect: def.ExpectStatus, timeout: def.Timeout, headers: map[string]string{}}
		var err *i18n.Error
		if spec.url, err = render("url", def.URL); err != nil {
			return fatal(err)
		}
		if spec.body, err = render("body", def.Body); err != nil {
			return fatal(err)
		}
		for k, v := range def.Headers {
			if spec.headers[k], err = render("headers."+k, v); err != nil {
				return fatal(err)
			}
		}
		status, output, taskErr := runHTTP(ctx, x.httpClient(), spec, log)
		out := attemptOutcome{output: output}
		if status > 0 {
			out.exitCode = &status
		}
		switch {
		case timedOut():
			out.timedOut = true
			out.err = i18n.E("task_timeout", "timeout", def.Timeout.String())
			log.Note(x.note("log.task_timeout", "timeout", def.Timeout.String()))
		case rs.ctx.Err() != nil:
		case taskErr != nil:
			out.err = taskErr
			log.Note("[flowforge] " + taskErr.Localize(x.Lang) + "\n")
		default:
			out.ok = true
		}
		return out
	}

	command, err := render("command", def.Command)
	if err != nil {
		return fatal(err)
	}
	dir, err := render("dir", def.Dir)
	if err != nil {
		return fatal(err)
	}
	switch {
	case dir == "":
		dir = baseDir
	case !filepath.IsAbs(dir):
		dir = filepath.Join(baseDir, dir)
	}
	extra := map[string]string{}
	for k, v := range rs.def.Env {
		if extra[k], err = render("env."+k, v); err != nil {
			return fatal(withPath(err, "env."+k))
		}
	}
	for k, v := range def.Env {
		if extra[k], err = render("env."+k, v); err != nil {
			return fatal(err)
		}
	}
	for k, v := range params {
		extra["FF_PARAM_"+strings.ToUpper(k)] = v
	}
	// 上游任务的 output 也以环境变量提供：在命令里写 "$FF_OUTPUT_XXX" 不存在注入问题
	for id := range rs.upstream[def.ID] {
		extra[workflow.OutputEnvName(id)] = rctx.Tasks[id].Output
	}
	extra["FLOWFORGE_RUN_ID"] = runID
	extra["FLOWFORGE_WORKFLOW_ID"] = workflowID
	extra["FLOWFORGE_TASK_ID"] = def.ID
	extra["FLOWFORGE_ATTEMPT"] = strconv.Itoa(attempt)
	for k, v := range extra {
		if strings.ContainsRune(v, 0) {
			return fatal(i18n.E("env_nul_byte", "name", k))
		}
	}
	if strings.ContainsRune(command, 0) {
		return fatal(i18n.E("env_nul_byte", "name", "command"))
	}
	base := x.Environ
	if base == nil {
		base = os.Environ()
	}

	res := runShell(ctx, command, dir, childEnv(base, extra), log, x.grace(), func(pgid int) {
		rs.update(store.SaveNow, func() { rs.run.Tasks[idx].PGID = pgid })
	})
	out := attemptOutcome{output: res.output}
	if res.startErr != nil {
		out.err = i18n.E("task_start_failed", "detail", clipText(res.startErr.Error(), 300))
		log.Note("[flowforge] " + out.err.Localize(x.Lang) + "\n")
		return out
	}
	if res.started {
		code := res.exitCode
		out.exitCode = &code
	}
	switch {
	case timedOut():
		out.timedOut = true
		out.err = i18n.E("task_timeout", "timeout", def.Timeout.String())
		log.Note(x.note("log.task_timeout", "timeout", def.Timeout.String()))
	case rs.ctx.Err() != nil && res.killed:
		// 运行被取消 / 超时 / 服务停止：由 runTask 统一写状态
	case res.signal != "":
		out.err = i18n.E("task_signaled", "signal", res.signal)
		log.Note("[flowforge] " + out.err.Localize(x.Lang) + "\n")
	case res.exitCode != 0:
		out.err = i18n.E("task_exit_code", "code", strconv.Itoa(res.exitCode))
		log.Note(x.note("log.exit_code", "code", strconv.Itoa(res.exitCode)))
	default:
		out.ok = true
	}
	return out
}

// discardLog 在调用方没有提供日志时使用。
type discardLog struct{}

func (discardLog) Write(p []byte) (int, error) { return len(p), nil }
func (discardLog) Note(string)                 {}
func (discardLog) Size() int64                 { return 0 }
func (discardLog) Truncated() bool             { return false }
func (discardLog) Close() error                { return nil }

var _ = fmt.Sprint
