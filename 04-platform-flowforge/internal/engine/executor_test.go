package engine

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"flowforge/internal/i18n"
	"flowforge/internal/store"
	"flowforge/internal/workflow"
)

// memLog 把日志收集在内存里。
type memLog struct {
	mu  sync.Mutex
	buf bytes.Buffer
	max int
	cut bool
}

func (l *memLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.max > 0 && l.buf.Len()+len(p) > l.max {
		l.cut = true
		return len(p), nil
	}
	l.buf.Write(p)
	return len(p), nil
}
func (l *memLog) Note(s string) { l.mu.Lock(); l.buf.WriteString(s); l.mu.Unlock() }
func (l *memLog) Size() int64   { l.mu.Lock(); defer l.mu.Unlock(); return int64(l.buf.Len()) }
func (l *memLog) Truncated() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.cut
}
func (l *memLog) Close() error { return nil }
func (l *memLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

type harness struct {
	t        *testing.T
	def      *workflow.Workflow
	run      *store.Run
	logs     map[string]*memLog
	mu       sync.Mutex
	maxLive  int // 同时处于 running 的任务数峰值
	history  []string
	exec     *Executor
	cancel   context.CancelCauseFunc
	ctx      context.Context
	onChange func(run *store.Run)
}

func parseDef(t *testing.T, src string) *workflow.Workflow {
	t.Helper()
	def, issues := workflow.Parse([]byte(src))
	if len(issues) > 0 {
		t.Fatalf("测试用的定义无效: %s", issues.Localize(i18n.ZH))
	}
	def.BaseDir = t.TempDir()
	return def
}

func newHarness(t *testing.T, src string, params map[string]string) *harness {
	t.Helper()
	def := parseDef(t, src)
	resolved, err := def.ResolveParams(params)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	run := NewRun(def, resolved, store.TriggerManual, nil, now)
	run.ID = store.NewRunID(now)
	ctx, cancel := context.WithCancelCause(context.Background())
	t.Cleanup(func() { cancel(nil) })
	return &harness{t: t, def: def, run: run, logs: map[string]*memLog{}, ctx: ctx, cancel: cancel,
		exec: &Executor{KillGrace: 300 * time.Millisecond, Lang: i18n.EN}}
}

func (h *harness) execute() string {
	status := h.exec.Execute(h.ctx, h.def, h.run, Hooks{
		OpenLog: func(taskID string) LogSink {
			h.mu.Lock()
			defer h.mu.Unlock()
			if l, ok := h.logs[taskID]; ok {
				return l
			}
			l := &memLog{}
			h.logs[taskID] = l
			return l
		},
		Changed: func(run *store.Run, _ store.SaveMode) {
			live := 0
			for _, t := range run.Tasks {
				if t.Status == store.TaskRunning || t.Status == store.TaskRetrying {
					live++
				}
			}
			h.mu.Lock()
			if live > h.maxLive {
				h.maxLive = live
			}
			h.history = append(h.history, run.Status)
			cb := h.onChange
			h.mu.Unlock()
			if cb != nil {
				cb(run)
			}
		},
	})
	h.exec.Close()
	return status
}

func (h *harness) task(id string) *store.TaskState {
	t := h.run.Task(id)
	if t == nil {
		h.t.Fatalf("没有任务 %s", id)
	}
	return t
}

func (h *harness) log(id string) string {
	h.mu.Lock()
	l := h.logs[id]
	h.mu.Unlock()
	if l == nil {
		return ""
	}
	return l.String()
}

func (h *harness) expect(statuses map[string]string) {
	h.t.Helper()
	for id, want := range statuses {
		if got := h.task(id).Status; got != want {
			h.t.Errorf("任务 %s 状态 = %s，期望 %s（日志：%q）", id, got, want, h.log(id))
		}
	}
}

// pidAlive 报告进程是否还活着（僵尸不算）。
func pidAlive(pid int) bool {
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return syscall.Kill(pid, 0) == nil && runtime.GOOS != "linux"
	}
	idx := bytes.LastIndexByte(data, ')')
	return idx >= 0 && !strings.HasPrefix(strings.TrimSpace(string(data[idx+1:])), "Z")
}

func readPids(t *testing.T, path string) []int {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取 pid 文件: %v", err)
	}
	var pids []int
	for _, f := range strings.Fields(string(data)) {
		pid, err := strconv.Atoi(f)
		if err != nil {
			t.Fatalf("pid 文件内容异常: %q", data)
		}
		pids = append(pids, pid)
	}
	return pids
}

func waitGone(t *testing.T, pids []int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		alive := 0
		for _, pid := range pids {
			if pidAlive(pid) {
				alive++
			}
		}
		if alive == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("进程仍然存活: %v", pids)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestSimpleDAGOrderAndOutputs(t *testing.T) {
	h := newHarness(t, `{"id":"w","params":[{"name":"who","default":"world"}],"env":{"GLOBAL":"g-{{params.who}}"},"tasks":[
	  {"id":"a","command":"echo line1; echo; echo \"hello $FF_PARAM_WHO\"; echo '  '"},
	  {"id":"b","depends_on":["a"],"env":{"UP":"{{tasks.a.output}}"},"command":"echo \"$UP|$GLOBAL|$FLOWFORGE_TASK_ID|$FLOWFORGE_ATTEMPT|{{run.id}}|{{tasks.a.status}}|{{tasks.a.exit_code}}\""},
	  {"id":"c","depends_on":["a"],"command":"echo to-stderr >&2; printf 'no newline'"},
	  {"id":"d","depends_on":["b","c"],"command":"echo {{tasks.b.output | quote}} > out.txt; cat out.txt"}
	]}`, map[string]string{"who": "火星 'x'"})
	if status := h.execute(); status != store.RunSuccess {
		t.Fatalf("运行状态 = %s", status)
	}
	h.expect(map[string]string{"a": "success", "b": "success", "c": "success", "d": "success"})
	if out := h.task("a").Output; out != "hello 火星 'x'" {
		t.Errorf("a 的 output = %q", out)
	}
	want := "hello 火星 'x'|g-火星 'x'|b|1|" + h.run.ID + "|success|0"
	if out := h.task("b").Output; out != want {
		t.Errorf("b 的 output = %q，期望 %q", out, want)
	}
	if out := h.task("c").Output; out != "no newline" {
		t.Errorf("c 的 output 应只取 stdout 的最后一行: %q", out)
	}
	if !strings.Contains(h.log("c"), "to-stderr") {
		t.Error("stderr 应进入日志")
	}
	if out := h.task("d").Output; out != want {
		t.Errorf("quote 过滤器应保证内容原样传递: %q", out)
	}
	// 相对工作目录以定义文件所在目录为准
	if _, err := os.Stat(filepath.Join(h.def.BaseDir, "out.txt")); err != nil {
		t.Errorf("任务应在 BaseDir 下执行: %v", err)
	}
	if h.run.StartedAt == nil || h.run.FinishedAt == nil || h.run.FinishedAt.Before(*h.run.StartedAt) {
		t.Error("运行的起止时间不正确")
	}
	b, a := h.task("b"), h.task("a")
	if b.StartedAt.Before(*a.FinishedAt) {
		t.Error("b 不应早于 a 结束就开始")
	}
	if a.ExitCode == nil || *a.ExitCode != 0 || a.Attempt != 1 || a.MaxAttempts != 1 {
		t.Errorf("a 的状态字段: %+v", a)
	}
}

func TestParallelismLimit(t *testing.T) {
	var tasks []string
	for i := 0; i < 8; i++ {
		tasks = append(tasks, fmt.Sprintf(`{"id":"t%d","command":"sleep 0.25"}`, i))
	}
	h := newHarness(t, `{"id":"w","max_parallel":3,"tasks":[`+strings.Join(tasks, ",")+`]}`, nil)
	start := time.Now()
	if status := h.execute(); status != store.RunSuccess {
		t.Fatalf("运行状态 = %s", status)
	}
	elapsed := time.Since(start)
	if h.maxLive != 3 {
		t.Errorf("同时运行的任务数峰值 = %d，期望恰好 3", h.maxLive)
	}
	// 8 个任务、并行度 3：至少 3 批
	if elapsed < 700*time.Millisecond || elapsed > 3*time.Second {
		t.Errorf("总耗时 %s 不符合并行度 3 的预期", elapsed)
	}
}

func TestRetriesWithBackoff(t *testing.T) {
	h := newHarness(t, `{"id":"w","tasks":[
	  {"id":"flaky","retries":3,"retry_delay":"100ms","retry_backoff":2,"command":"echo attempt $FLOWFORGE_ATTEMPT; [ $FLOWFORGE_ATTEMPT -ge 3 ] || exit 7; echo ok-$FLOWFORGE_ATTEMPT"},
	  {"id":"after","depends_on":["flaky"],"command":"echo {{tasks.flaky.output}}"}
	]}`, nil)
	sawRetrying := false
	h.onChange = func(run *store.Run) {
		if tk := run.Task("flaky"); tk.Status == store.TaskRetrying {
			sawRetrying = true
			if tk.NextRetryAt == nil || tk.Error == nil || tk.Error.Code != "task_exit_code" {
				t.Errorf("等待重试时应记录下次重试时间和上次的错误: %+v", tk)
			}
		}
	}
	start := time.Now()
	if status := h.execute(); status != store.RunSuccess {
		t.Fatalf("运行状态 = %s，日志 %q", status, h.log("flaky"))
	}
	elapsed := time.Since(start)
	f := h.task("flaky")
	if f.Attempt != 3 || f.MaxAttempts != 4 || f.Output != "ok-3" || f.Error != nil || f.NextRetryAt != nil {
		t.Errorf("flaky: %+v", f)
	}
	if !sawRetrying {
		t.Error("应经历 retrying 状态")
	}
	// 退避：100ms + 200ms
	if elapsed < 300*time.Millisecond || elapsed > 3*time.Second {
		t.Errorf("耗时 %s 不符合指数退避", elapsed)
	}
	log := h.log("flaky")
	for _, want := range []string{"attempt 1/4", "attempt 2/4", "attempt 3/4", "retrying in 100ms", "retrying in 200ms", "command exited with code 7"} {
		if !strings.Contains(log, want) {
			t.Errorf("日志缺少 %q：%q", want, log)
		}
	}
	if h.task("after").Output != "ok-3" {
		t.Errorf("下游应拿到最后一次尝试的输出: %q", h.task("after").Output)
	}
}

func TestRetryExhaustedAndBackoffCap(t *testing.T) {
	h := newHarness(t, `{"id":"w","tasks":[{"id":"bad","retries":2,"retry_delay":"50ms","retry_backoff":10,"retry_max_delay":"80ms","command":"exit 3"},
	  {"id":"down","depends_on":["bad"],"command":"echo never"}]}`, nil)
	start := time.Now()
	if status := h.execute(); status != store.RunFailed {
		t.Fatalf("运行状态 = %s", status)
	}
	bad := h.task("bad")
	if bad.Status != store.TaskFailed || bad.Attempt != 3 || bad.ExitCode == nil || *bad.ExitCode != 3 || bad.Error.Code != "task_exit_code" {
		t.Errorf("bad: %+v", bad)
	}
	if elapsed := time.Since(start); elapsed > 1500*time.Millisecond {
		t.Errorf("退避应被 retry_max_delay 限制，实际耗时 %s", elapsed)
	}
	if d := h.task("down"); d.Status != store.TaskSkipped || d.SkipReason != store.SkipUpstreamFailed || d.StartedAt != nil {
		t.Errorf("down: %+v", d)
	}
	if retryDelay(&workflow.Task{RetryDelay: time.Second, RetryBackoff: 10, RetryMaxDelay: time.Minute}, 50) != time.Minute {
		t.Error("极大的指数不应溢出")
	}
}

func TestWhenConditionsAndSkipPropagation(t *testing.T) {
	h := newHarness(t, `{"id":"w","tasks":[
	  {"id":"ok","command":"true"},
	  {"id":"boom","command":"exit 1"},
	  {"id":"after_ok","depends_on":["ok"],"command":"true"},
	  {"id":"after_boom","depends_on":["boom"],"command":"true"},
	  {"id":"deep","depends_on":["after_boom"],"command":"true"},
	  {"id":"cleanup","depends_on":["boom"],"when":"on_failure","command":"echo cleaning"},
	  {"id":"no_need","depends_on":["ok"],"when":"on_failure","command":"echo never"},
	  {"id":"after_no_need","depends_on":["no_need"],"command":"echo never"},
	  {"id":"rescue_deep","depends_on":["deep"],"when":"on_failure","command":"echo rescue"},
	  {"id":"finally","depends_on":["deep","after_ok","no_need"],"when":"always","command":"echo {{tasks.deep.status}}/{{tasks.after_ok.status}}/{{tasks.no_need.status}}/[{{tasks.deep.output}}]"},
	  {"id":"mixed","depends_on":["ok","boom"],"command":"true"}
	]}`, nil)
	if status := h.execute(); status != store.RunFailed {
		t.Fatalf("有任务失败时运行应为 failed，实际 %s", status)
	}
	h.expect(map[string]string{
		"ok": "success", "boom": "failed", "after_ok": "success", "after_boom": "skipped", "deep": "skipped",
		"cleanup": "success", "no_need": "skipped", "after_no_need": "skipped", "rescue_deep": "success", "finally": "success", "mixed": "skipped",
	})
	reasons := map[string]string{"after_boom": store.SkipUpstreamFailed, "deep": store.SkipUpstreamFailed, "mixed": store.SkipUpstreamFailed,
		"no_need": store.SkipConditionUnmet, "after_no_need": store.SkipConditionUnmet}
	for id, want := range reasons {
		if got := h.task(id).SkipReason; got != want {
			t.Errorf("%s 的跳过原因 = %s，期望 %s", id, got, want)
		}
	}
	if out := h.task("finally").Output; out != "skipped/success/skipped/[]" {
		t.Errorf("always 任务拿到的上游状态: %q", out)
	}
}

func TestOnFailureCleanupDoesNotMaskFailure(t *testing.T) {
	h := newHarness(t, `{"id":"w","tasks":[{"id":"a","command":"exit 2"},{"id":"c","depends_on":["a"],"when":"on_failure","command":"true"}]}`, nil)
	if status := h.execute(); status != store.RunFailed {
		t.Errorf("清理任务成功不应把运行变成成功: %s", status)
	}
	h2 := newHarness(t, `{"id":"w","tasks":[{"id":"a","command":"true"},{"id":"c","depends_on":["a"],"when":"on_failure","command":"true"}]}`, nil)
	if status := h2.execute(); status != store.RunSuccess {
		t.Errorf("没有失败、清理任务被跳过时运行应成功: %s", status)
	}
}

func TestTaskTimeoutKillsWholeProcessGroup(t *testing.T) {
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "pids")
	// 任务本身、子进程、孙进程都在 sleep；还有一个忽略 SIGTERM 的孙进程
	h := newHarness(t, `{"id":"w","tasks":[{"id":"slow","timeout":"300ms","retries":1,"retry_delay":"10ms","command":"echo $$ >> $PIDS; sh -c 'sleep 300 & echo $! >> $PIDS; trap \"\" TERM; echo $$ >> $PIDS; sleep 300' & sleep 300 & echo $! >> $PIDS; echo started; wait"},
	  {"id":"next","depends_on":["slow"],"command":"true"}]}`, nil)
	h.def.Env = map[string]string{"PIDS": pidFile}
	start := time.Now()
	if status := h.execute(); status != store.RunFailed {
		t.Fatalf("运行状态 = %s", status)
	}
	elapsed := time.Since(start)
	slow := h.task("slow")
	if slow.Status != store.TaskTimeout || slow.Attempt != 2 || slow.Error == nil || slow.Error.Code != "task_timeout" {
		t.Errorf("slow: %+v", slow)
	}
	// 两次尝试，每次 300ms 超时 + 300ms 宽限期（有进程忽略 SIGTERM）
	if elapsed < 600*time.Millisecond || elapsed > 4*time.Second {
		t.Errorf("耗时 %s 不符合预期", elapsed)
	}
	pids := readPids(t, pidFile)
	if len(pids) != 8 {
		t.Fatalf("应记录 8 个 pid（两次尝试各 4 个），实际 %v", pids)
	}
	waitGone(t, pids)
	if !strings.Contains(h.log("slow"), "timed out after 300ms") {
		t.Errorf("日志应说明超时: %q", h.log("slow"))
	}
	if h.task("next").Status != store.TaskSkipped {
		t.Error("超时任务的下游应被跳过")
	}
}

func TestTermIgnoringTaskIsKilledAfterGrace(t *testing.T) {
	h := newHarness(t, `{"id":"w","tasks":[{"id":"stubborn","timeout":"200ms","command":"trap '' TERM INT HUP; echo armed; while :; do sleep 0.05; done"}]}`, nil)
	start := time.Now()
	h.execute()
	elapsed := time.Since(start)
	if h.task("stubborn").Status != store.TaskTimeout {
		t.Errorf("状态 = %s", h.task("stubborn").Status)
	}
	if elapsed < 450*time.Millisecond || elapsed > 2500*time.Millisecond {
		t.Errorf("应在超时 + 宽限期（约 500ms）后被 SIGKILL，实际 %s", elapsed)
	}
}

func TestGracefulTermWithinGrace(t *testing.T) {
	// 子进程收到 SIGTERM 后需要一点时间收尾：宽限期内应让它做完
	dir := t.TempDir()
	marker := filepath.Join(dir, "cleaned")
	h := newHarness(t, `{"id":"w","tasks":[{"id":"t","timeout":"200ms","command":"trap 'sleep 0.1; echo done > `+marker+`; exit 0' TERM; echo ready; while :; do sleep 0.02; done"}]}`, nil)
	h.exec.KillGrace = 2 * time.Second
	start := time.Now()
	h.execute()
	if _, err := os.Stat(marker); err != nil {
		t.Error("任务应有机会在宽限期内完成清理")
	}
	if elapsed := time.Since(start); elapsed > 1500*time.Millisecond {
		t.Errorf("进程组提前退出后不应等满宽限期: %s", elapsed)
	}
	if h.task("t").Status != store.TaskTimeout {
		t.Errorf("即使优雅退出，超时任务仍应标记为 timeout: %s", h.task("t").Status)
	}
}

func TestCancelMidRun(t *testing.T) {
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "pids")
	h := newHarness(t, `{"id":"w","max_parallel":2,"tasks":[
	  {"id":"done","command":"echo fast"},
	  {"id":"long1","depends_on":["done"],"retries":5,"command":"echo $$ >> `+pidFile+`; sleep 300 & echo $! >> `+pidFile+`; wait"},
	  {"id":"long2","depends_on":["done"],"command":"echo $$ >> `+pidFile+`; sleep 300"},
	  {"id":"waiting","depends_on":["done"],"command":"echo never"},
	  {"id":"final","depends_on":["long1","long2"],"when":"always","command":"echo never"}
	]}`, nil)
	go func() {
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if data, _ := os.ReadFile(pidFile); len(strings.Fields(string(data))) >= 3 {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		h.cancel(ErrCancelled)
	}()
	start := time.Now()
	status := h.execute()
	if status != store.RunCancelled {
		t.Fatalf("运行状态 = %s", status)
	}
	if elapsed := time.Since(start); elapsed > 4*time.Second {
		t.Errorf("取消耗时过长: %s", elapsed)
	}
	h.expect(map[string]string{"done": "success", "long1": "cancelled", "long2": "cancelled", "waiting": "cancelled", "final": "cancelled"})
	if h.task("long1").Attempt != 1 {
		t.Error("取消后不应再重试")
	}
	waitGone(t, readPids(t, pidFile))
	if !strings.Contains(h.log("long1"), "cancelled") {
		t.Errorf("日志应记录取消: %q", h.log("long1"))
	}
	for _, tk := range h.run.Tasks {
		if tk.PGID != 0 {
			t.Errorf("任务 %s 结束后不应保留进程组号", tk.ID)
		}
	}
}

func TestCancelDuringRetryBackoff(t *testing.T) {
	h := newHarness(t, `{"id":"w","tasks":[{"id":"a","retries":3,"retry_delay":"1m","command":"exit 1"}]}`, nil)
	h.onChange = func(run *store.Run) {
		if run.Tasks[0].Status == store.TaskRetrying {
			h.cancel(ErrCancelled)
		}
	}
	done := make(chan string, 1)
	go func() { done <- h.execute() }()
	select {
	case status := <-done:
		if status != store.RunCancelled || h.task("a").Status != store.TaskCancelled {
			t.Errorf("状态 = %s / %s", status, h.task("a").Status)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("等待重试期间的取消没有生效")
	}
}

func TestRunTimeout(t *testing.T) {
	h := newHarness(t, `{"id":"w","timeout":"300ms","max_parallel":1,"tasks":[
	  {"id":"a","command":"sleep 300"},{"id":"b","command":"echo never"},{"id":"c","depends_on":["a"],"when":"always","command":"echo never"}]}`, nil)
	start := time.Now()
	if status := h.execute(); status != store.RunTimeout {
		t.Fatalf("运行状态 = %s", status)
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Errorf("耗时 %s", elapsed)
	}
	h.expect(map[string]string{"a": "timeout", "b": "skipped", "c": "skipped"})
	if h.task("b").SkipReason != store.SkipRunTimeout || h.run.Error == nil || h.run.Error.Code != "run_timeout" {
		t.Errorf("跳过原因 / 运行错误不正确: %+v %+v", h.task("b"), h.run.Error)
	}
}

func TestShutdownInterrupts(t *testing.T) {
	h := newHarness(t, `{"id":"w","tasks":[{"id":"a","command":"sleep 300"},{"id":"b","depends_on":["a"],"command":"true"}]}`, nil)
	h.onChange = func(run *store.Run) {
		if run.Tasks[0].PGID != 0 {
			h.cancel(ErrShutdown)
		}
	}
	if status := h.execute(); status != store.RunInterrupted {
		t.Fatalf("运行状态 = %s", status)
	}
	h.expect(map[string]string{"a": "interrupted", "b": "skipped"})
	if h.task("b").SkipReason != store.SkipInterrupted {
		t.Errorf("b 的跳过原因 = %s", h.task("b").SkipReason)
	}
}

func TestStartFailuresAndSignals(t *testing.T) {
	h := newHarness(t, `{"id":"w","tasks":[
	  {"id":"nodir","dir":"does/not/exist","command":"true"},
	  {"id":"notfound","command":"definitely-not-a-command-xyz"},
	  {"id":"segv","command":"kill -SEGV $$"},
	  {"id":"killed","command":"kill -KILL $$"}]}`, nil)
	if status := h.execute(); status != store.RunFailed {
		t.Fatalf("运行状态 = %s", status)
	}
	if e := h.task("nodir").Error; e == nil || e.Code != "task_start_failed" {
		t.Errorf("nodir: %+v", h.task("nodir"))
	}
	if tk := h.task("notfound"); tk.ExitCode == nil || *tk.ExitCode != 127 || tk.Error.Code != "task_exit_code" {
		t.Errorf("notfound: %+v", tk)
	}
	for _, id := range []string{"segv", "killed"} {
		if tk := h.task(id); tk.Status != store.TaskFailed || tk.Error == nil || tk.Error.Code != "task_signaled" {
			t.Errorf("%s: %+v err=%v", id, tk, tk.Error)
		}
	}
	for _, l := range i18n.All {
		if msg := h.task("segv").Error.Localize(l); msg == "" || strings.Contains(msg, "{") {
			t.Errorf("信号错误的 %s 文案: %q", l, msg)
		}
	}
}

func TestTokenNotLeakedToTasks(t *testing.T) {
	t.Setenv("FLOWFORGE_TOKEN", "super-secret-token-value")
	t.Setenv("OTHER_VAR", "visible")
	h := newHarness(t, `{"id":"w","tasks":[{"id":"a","command":"echo \"token=[${FLOWFORGE_TOKEN:-}] other=[$OTHER_VAR]\"; env | grep -c FLOWFORGE_TOKEN || true"}]}`, nil)
	h.execute()
	if log := h.log("a"); !strings.Contains(log, "token=[] other=[visible]") || strings.Contains(log, "super-secret") {
		t.Errorf("访问令牌不应传给任务进程: %q", log)
	}
}

func TestHostileOutput(t *testing.T) {
	h := newHarness(t, `{"id":"w","tasks":[
	  {"id":"binary","command":"head -c 4096 /dev/urandom; echo; printf 'tail\\033[31m-red\\033[0m\\000nul\\r\\n'"},
	  {"id":"longline","command":"head -c 300000 /dev/zero | tr '\\0' 'x'"},
	  {"id":"use","depends_on":["binary","longline"],"env":{"A":"{{tasks.binary.output}}","B":"{{tasks.longline.output}}"},"command":"printf '%s' \"$A\" | wc -c; printf '%s' \"$B\" | wc -c"}
	]}`, nil)
	if status := h.execute(); status != store.RunSuccess {
		t.Fatalf("运行状态 = %s：%q", status, h.log("use"))
	}
	if out := h.task("binary").Output; out != "tail[31m-red[0mnul" {
		t.Errorf("output 应去掉控制字符: %q", out)
	}
	if out := h.task("longline").Output; len(out) != maxOutputBytes {
		t.Errorf("超长的行应被截断到 %d 字节，实际 %d", maxOutputBytes, len(out))
	}
	if !strings.Contains(h.log("use"), strconv.Itoa(maxOutputBytes)) {
		t.Errorf("下游应拿到截断后的 output: %q", h.log("use"))
	}
}

func TestInvalidUTF8OutputStaysValid(t *testing.T) {
	h := newHarness(t, `{"id":"w","tasks":[{"id":"a","command":"printf 'ok \\377\\376 end\\n'"}]}`, nil)
	h.execute()
	if out := h.task("a").Output; out != "ok \uFFFD end" {
		t.Errorf("非法 UTF-8 应被替换: %q", out)
	}
}

// 任务输出 1 GB：必须被及时读走（不阻塞进程）、日志受上限保护、内存不暴涨。
func TestHugeOutputIsDrainedAndCapped(t *testing.T) {
	size := "1073741824"
	if testing.Short() {
		size = "67108864"
	}
	h := newHarness(t, `{"id":"w","tasks":[{"id":"big","timeout":"60s","command":"head -c `+size+` /dev/zero | tr '\\0' 'y'; echo; echo finished"}]}`, nil)
	h.logs["big"] = &memLog{max: 1 << 20}
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	start := time.Now()
	if status := h.execute(); status != store.RunSuccess {
		t.Fatalf("运行状态 = %s", status)
	}
	runtime.GC()
	runtime.ReadMemStats(&after)
	t.Logf("输出 %s 字节耗时 %s，堆增长 %d KB", size, time.Since(start).Round(time.Millisecond), (int64(after.HeapAlloc)-int64(before.HeapAlloc))/1024)
	big := h.task("big")
	if big.Output != "finished" || !big.LogTruncated || big.LogSize > 1<<20 {
		t.Errorf("big: output=%q truncated=%v size=%d", big.Output, big.LogTruncated, big.LogSize)
	}
	if grown := int64(after.HeapAlloc) - int64(before.HeapAlloc); grown > 16<<20 {
		t.Errorf("堆内存增长 %d MB，疑似把输出攒在了内存里", grown>>20)
	}
}

func TestBackgroundStragglersAreReaped(t *testing.T) {
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "pids")
	// 命令本身立刻结束，但留下了后台进程（握着 stdout）
	h := newHarness(t, `{"id":"w","tasks":[{"id":"a","command":"sleep 300 & echo $! >> `+pidFile+`; (sleep 300 & echo $! >> `+pidFile+`) ; echo main-done"}]}`, nil)
	start := time.Now()
	if status := h.execute(); status != store.RunSuccess {
		t.Fatalf("运行状态 = %s", status)
	}
	if elapsed := time.Since(start); elapsed > 1500*time.Millisecond {
		t.Errorf("不应等待后台进程: %s", elapsed)
	}
	if h.task("a").Output != "main-done" {
		t.Errorf("output = %q", h.task("a").Output)
	}
	waitGone(t, readPids(t, pidFile))
}

func TestSetsidEscapeeDoesNotHangTask(t *testing.T) {
	if _, err := os.Stat("/usr/bin/setsid"); err != nil {
		if _, err2 := os.Stat("/bin/setsid"); err2 != nil {
			t.Skip("没有 setsid 命令")
		}
	}
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "pid")
	// setsid 让后台进程脱离任务的进程组，并且它继续握着输出管道
	h := newHarness(t, `{"id":"w","tasks":[{"id":"a","command":"setsid sh -c 'echo $$ > `+pidFile+`; sleep 60' & sleep 0.2; echo main-done"}]}`, nil)
	start := time.Now()
	status := h.execute()
	elapsed := time.Since(start)
	pids := readPids(t, pidFile)
	defer func() {
		for _, pid := range pids {
			syscall.Kill(-pid, syscall.SIGKILL)
			syscall.Kill(pid, syscall.SIGKILL)
		}
	}()
	if status != store.RunSuccess || h.task("a").Output != "main-done" {
		t.Errorf("状态 = %s，output = %q", status, h.task("a").Output)
	}
	if elapsed > pipeDrainWait+2*time.Second {
		t.Errorf("逃出进程组的后台进程不应让任务一直挂着: %s", elapsed)
	}
}

func countZombieChildren() int {
	entries, _ := os.ReadDir("/proc")
	self := strconv.Itoa(os.Getpid())
	n := 0
	for _, e := range entries {
		data, err := os.ReadFile("/proc/" + e.Name() + "/stat")
		if err != nil {
			continue
		}
		idx := bytes.LastIndexByte(data, ')')
		if idx < 0 {
			continue
		}
		fields := strings.Fields(string(data[idx+1:]))
		if len(fields) >= 2 && fields[0] == "Z" && fields[1] == self {
			n++
		}
	}
	return n
}

func countFDs() int {
	entries, _ := os.ReadDir("/proc/self/fd")
	return len(entries)
}

// 连续执行大量运行后：没有僵尸子进程、没有文件描述符泄漏、没有协程泄漏。
func TestNoLeaksAfterManyRuns(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("依赖 /proc")
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprintln(w, "pong") }))
	defer srv.Close()
	src := `{"id":"w","max_parallel":4,"tasks":[
	  {"id":"a","command":"echo a; sleep 30 & true"},
	  {"id":"b","command":"exit 1","retries":1,"retry_delay":"1ms"},
	  {"id":"c","depends_on":["a"],"timeout":"30ms","command":"sleep 30"},
	  {"id":"h","type":"http","url":"` + srv.URL + `"},
	  {"id":"d","depends_on":["a","b","c","h"],"when":"always","command":"echo done"}]}`
	runOnce := func() {
		h := newHarness(t, src, nil)
		h.exec.KillGrace = 50 * time.Millisecond
		h.execute()
	}
	runOnce() // 预热（HTTP 连接池、运行时线程）
	time.Sleep(100 * time.Millisecond)
	fds, goroutines := countFDs(), runtime.NumGoroutine()
	n := 60
	if testing.Short() {
		n = 15
	}
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); runOnce() }()
		if i%6 == 5 {
			wg.Wait()
		}
	}
	wg.Wait()
	var gotFDs, gotGoroutines, zombies int
	for i := 0; i < 50; i++ {
		time.Sleep(50 * time.Millisecond)
		gotFDs, gotGoroutines, zombies = countFDs(), runtime.NumGoroutine(), countZombieChildren()
		if gotFDs <= fds+3 && gotGoroutines <= goroutines+3 && zombies == 0 {
			break
		}
	}
	t.Logf("%d 次运行后：fd %d → %d，协程 %d → %d，僵尸子进程 %d", n, fds, gotFDs, goroutines, gotGoroutines, zombies)
	if gotFDs > fds+3 {
		t.Errorf("文件描述符泄漏: %d → %d", fds, gotFDs)
	}
	if gotGoroutines > goroutines+3 {
		buf := make([]byte, 1<<16)
		t.Errorf("协程泄漏: %d → %d\n%s", goroutines, gotGoroutines, buf[:runtime.Stack(buf, true)])
	}
	if zombies != 0 {
		t.Errorf("存在 %d 个僵尸子进程", zombies)
	}
}

func TestHTTPTask(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok":
			fmt.Fprintf(w, "first line\n%s %s %s|%s\n\n", r.Method, r.Header.Get("X-Date"), r.Header.Get("User-Agent"), readAll(r))
		case "/flaky":
			if hits.Add(1) < 3 {
				http.Error(w, "try later", http.StatusServiceUnavailable)
				return
			}
			fmt.Fprint(w, "recovered")
		case "/teapot":
			w.WriteHeader(http.StatusTeapot)
			fmt.Fprint(w, "short and stout")
		case "/slow":
			select {
			case <-time.After(10 * time.Second):
			case <-r.Context().Done():
			}
		case "/loop":
			http.Redirect(w, r, "/loop", http.StatusFound)
		case "/big":
			w.Write(bytes.Repeat([]byte("z"), 3<<20))
		}
	}))
	defer srv.Close()
	h := newHarness(t, `{"id":"w","params":[{"name":"base"},{"name":"date","default":"2026-12-19"}],"max_parallel":8,"tasks":[
	  {"id":"ok","type":"http","method":"POST","url":"{{params.base}}/ok","headers":{"X-Date":"{{params.date}}"},"body":"payload-{{params.date}}"},
	  {"id":"flaky","type":"http","url":"{{params.base}}/flaky","retries":3,"retry_delay":"10ms"},
	  {"id":"teapot","type":"http","url":"{{params.base}}/teapot"},
	  {"id":"teapot_ok","type":"http","url":"{{params.base}}/teapot","expect_status":[200,418]},
	  {"id":"slow","type":"http","url":"{{params.base}}/slow","timeout":"200ms"},
	  {"id":"loop","type":"http","url":"{{params.base}}/loop"},
	  {"id":"big","type":"http","url":"{{params.base}}/big"},
	  {"id":"refused","type":"http","url":"http://127.0.0.1:1/"},
	  {"id":"badurl","type":"http","url":"{{params.date}}"},
	  {"id":"use","depends_on":["ok","teapot"],"when":"always","command":"echo '{{tasks.ok.exit_code}} {{tasks.teapot.exit_code}} {{tasks.ok.output}}'"}
	]}`, map[string]string{"base": srv.URL})
	h.execute()
	h.expect(map[string]string{"ok": "success", "flaky": "success", "teapot": "failed", "teapot_ok": "success", "slow": "timeout",
		"loop": "failed", "big": "success", "refused": "failed", "badurl": "failed", "use": "success"})
	if out := h.task("ok").Output; out != "POST 2026-12-19 FlowForge|payload-2026-12-19" {
		t.Errorf("ok 的 output = %q", out)
	}
	if h.task("flaky").Attempt != 3 || h.task("flaky").Output != "recovered" {
		t.Errorf("flaky: %+v", h.task("flaky"))
	}
	if e := h.task("teapot").Error; e == nil || e.Code != "http_unexpected_status" || e.Params["status"] != "418" {
		t.Errorf("teapot: %+v", e)
	}
	if e := h.task("slow").Error; e == nil || e.Code != "task_timeout" {
		t.Errorf("slow: %+v", e)
	}
	if e := h.task("badurl").Error; e == nil || e.Code != "http_bad_url" {
		t.Errorf("badurl: %+v", e)
	}
	if e := h.task("refused").Error; e == nil || e.Code != "http_request_failed" {
		t.Errorf("refused: %+v", e)
	}
	if size := h.task("big").LogSize; size > httpBodyLogBytes+1024 {
		t.Errorf("响应体写入日志应有上限: %d", size)
	}
	if out := h.task("use").Output; !strings.HasPrefix(out, "200 418 POST") {
		t.Errorf("use: %q", out)
	}
	if !strings.Contains(h.log("ok"), "< 200 OK") || !strings.Contains(h.log("ok"), "> POST "+srv.URL+"/ok") {
		t.Errorf("http 日志: %q", h.log("ok"))
	}
}

func readAll(r *http.Request) string {
	var b bytes.Buffer
	b.ReadFrom(r.Body)
	return b.String()
}

func TestRedactURL(t *testing.T) {
	cases := map[string]string{
		"http://user:pass@example.com/x?y=1": "http://***@example.com/x?y=1",
		"https://example.com/a@b":            "https://example.com/a@b",
		"http://example.com":                 "http://example.com",
	}
	for in, want := range cases {
		if got := redactURL(in); got != want {
			t.Errorf("redactURL(%q) = %q", in, got)
		}
	}
}

func TestDecide(t *testing.T) {
	mk := func(when string, deps ...store.TaskState) (*store.Run, *store.TaskState) {
		run := &store.Run{}
		t := store.TaskState{ID: "t", When: when, Status: store.TaskPending}
		for _, d := range deps {
			run.Tasks = append(run.Tasks, d)
			t.DependsOn = append(t.DependsOn, d.ID)
		}
		run.Tasks = append(run.Tasks, t)
		return run, &run.Tasks[len(run.Tasks)-1]
	}
	ok := store.TaskState{ID: "ok", Status: store.TaskSuccess}
	bad := store.TaskState{ID: "bad", Status: store.TaskFailed}
	running := store.TaskState{ID: "run", Status: store.TaskRunning}
	condSkip := store.TaskState{ID: "cs", Status: store.TaskSkipped, SkipReason: store.SkipConditionUnmet}
	failSkip := store.TaskState{ID: "fs", Status: store.TaskSkipped, SkipReason: store.SkipUpstreamFailed}
	timeout := store.TaskState{ID: "to", Status: store.TaskTimeout}
	cases := []struct {
		when   string
		deps   []store.TaskState
		want   int
		reason string
	}{
		{"on_success", nil, decideRun, ""},
		{"on_success", []store.TaskState{ok}, decideRun, ""},
		{"on_success", []store.TaskState{ok, running}, decideWait, ""},
		{"on_success", []store.TaskState{bad, running}, decideWait, ""},
		{"on_success", []store.TaskState{ok, bad}, decideSkip, store.SkipUpstreamFailed},
		{"on_success", []store.TaskState{timeout}, decideSkip, store.SkipUpstreamFailed},
		{"on_success", []store.TaskState{ok, condSkip}, decideSkip, store.SkipConditionUnmet},
		{"on_success", []store.TaskState{failSkip, condSkip}, decideSkip, store.SkipUpstreamFailed},
		{"on_failure", []store.TaskState{ok}, decideSkip, store.SkipConditionUnmet},
		{"on_failure", []store.TaskState{ok, condSkip}, decideSkip, store.SkipConditionUnmet},
		{"on_failure", []store.TaskState{ok, bad}, decideRun, ""},
		{"on_failure", []store.TaskState{failSkip}, decideRun, ""},
		{"on_failure", []store.TaskState{bad, running}, decideWait, ""},
		{"always", []store.TaskState{bad, condSkip, failSkip}, decideRun, ""},
		{"always", []store.TaskState{running}, decideWait, ""},
	}
	for i, c := range cases {
		run, task := mk(c.when, c.deps...)
		got, reason := decide(run, task)
		if got != c.want || reason != c.reason {
			t.Errorf("用例 %d（%s）: 得到 %d/%q，期望 %d/%q", i, c.when, got, reason, c.want, c.reason)
		}
	}
}

func TestChildEnv(t *testing.T) {
	env := childEnv([]string{"A=1", "FLOWFORGE_TOKEN=secret", "B=has=equals", "MALFORMED", "=x"}, map[string]string{"A": "override", "C": "3"})
	got := strings.Join(env, ";")
	if got != "A=override;B=has=equals;C=3" {
		t.Errorf("childEnv = %q", got)
	}
}

// 上游输出通过环境变量传递：内容里的 shell 元字符不会被执行。
func TestUpstreamOutputEnvIsInjectionSafe(t *testing.T) {
	h := newHarness(t, `{"id":"w","tasks":[
	  {"id":"evil-src","command":"echo '$(touch pwned) ; touch pwned2 \u0060touch pwned3\u0060'"},
	  {"id":"other","command":"echo unrelated"},
	  {"id":"use","depends_on":["evil-src"],"command":"echo \"got: $FF_OUTPUT_EVIL_SRC\"; echo {{tasks.evil-src.output | quote}}; echo \"other=[${FF_OUTPUT_OTHER:-unset}]\""}
	]}`, nil)
	if status := h.execute(); status != store.RunSuccess {
		t.Fatalf("状态 = %s: %q", status, h.log("use"))
	}
	want := "$(touch pwned) ; touch pwned2 `touch pwned3`"
	if log := h.log("use"); !strings.Contains(log, "got: "+want+"\n"+want+"\n") || !strings.Contains(log, "other=[unset]") {
		t.Errorf("日志: %q", log)
	}
	entries, _ := os.ReadDir(h.def.BaseDir)
	if len(entries) != 0 {
		t.Errorf("上游输出被当作命令执行了: %v", entries)
	}
}

// 回归：500 个任务的运行不应被状态落盘拖慢（曾经每个任务两次 fsync + 每次变化重写整个文件，耗时约 6 秒）。
func TestLargeRunThroughManagerIsFast(t *testing.T) {
	var tasks []string
	for l := 0; l < 50; l++ {
		for i := 0; i < 10; i++ {
			dep := ""
			if l > 0 {
				dep = fmt.Sprintf(`,"depends_on":["t%d_%d","t%d_%d"]`, l-1, i, l-1, (i+1)%10)
			}
			tasks = append(tasks, fmt.Sprintf(`{"id":"t%d_%d","command":"true"%s}`, l, i, dep))
		}
	}
	e := newEnv(t, Config{}, map[string]string{"big.json": `{"id":"big","max_parallel":16,"tasks":[` + strings.Join(tasks, ",") + `]}`})
	start := time.Now()
	run := e.wait(e.trigger("big", nil).ID)
	elapsed := time.Since(start)
	t.Logf("500 个任务耗时 %s", elapsed.Round(time.Millisecond))
	if run.Status != store.RunSuccess {
		t.Fatalf("状态 = %s", run.Status)
	}
	limit := 20 * time.Second // 竞态检测下很慢，留足余量；未修复时在同样条件下要 40 秒以上
	if elapsed > limit {
		t.Errorf("耗时 %s 超过 %s", elapsed, limit)
	}
	// 落盘的最终状态完整
	e.st.Close()
	st2, err := store.Open(e.data)
	if err != nil {
		t.Fatal(err)
	}
	defer st2.Close()
	got, ok := st2.Get(run.ID)
	if !ok || got.Status != store.RunSuccess || len(got.Tasks) != 500 || got.Tasks[499].Status != store.TaskSuccess {
		t.Errorf("重新加载后的记录不完整")
	}
}
