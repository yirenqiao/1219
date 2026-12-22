package engine

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"flowforge/internal/i18n"
	"flowforge/internal/store"
	"flowforge/internal/workflow"
)

type env struct {
	t     *testing.T
	wfDir string
	data  string
	reg   *workflow.Registry
	st    *store.Store
	mgr   *Manager
	bus   *Bus
}

func newEnv(t *testing.T, cfg Config, files map[string]string) *env {
	t.Helper()
	e := &env{t: t, wfDir: t.TempDir(), data: t.TempDir()}
	for name, content := range files {
		e.write(name, content)
	}
	e.reg = workflow.NewRegistry(e.wfDir)
	for _, fe := range e.reg.Errors() {
		t.Fatalf("测试用的工作流无效 %s: %s", fe.File, fe.Issues.Localize(i18n.ZH))
	}
	e.open(cfg)
	return e
}

func (e *env) write(name, content string) {
	e.t.Helper()
	if err := os.WriteFile(filepath.Join(e.wfDir, name), []byte(content), 0o644); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) open(cfg Config) {
	e.t.Helper()
	st, err := store.Open(e.data)
	if err != nil {
		e.t.Fatal(err)
	}
	if cfg.KillGrace == 0 {
		cfg.KillGrace = 200 * time.Millisecond
	}
	cfg.Lang = i18n.EN
	e.st, e.bus = st, NewBus()
	e.mgr = NewManager(st, e.reg, e.bus, cfg)
	mgr := e.mgr
	e.t.Cleanup(func() {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		mgr.Shutdown(ctx)
		st.Close()
	})
}

func (e *env) trigger(id string, params map[string]string) *store.Run {
	e.t.Helper()
	run, err := e.mgr.Trigger(id, params, store.TriggerManual, nil)
	if err != nil {
		e.t.Fatalf("触发 %s 失败: %v", id, err)
	}
	return run
}

func (e *env) wait(id string) *store.Run {
	e.t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		if run, ok := e.st.Get(id); ok && store.RunFinished(run.Status) {
			// 等 Manager 把它从活动表里移除，之后的断言才稳定
			if !contains(e.mgr.ActiveIDs(), id) {
				return run
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	run, _ := e.st.Get(id)
	e.t.Fatalf("运行 %s 没有在限定时间内结束: %+v", id, run)
	return nil
}

func (e *env) waitStatus(id, status string) *store.Run {
	e.t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if run, ok := e.st.Get(id); ok && run.Status == status {
			return run
		}
		time.Sleep(5 * time.Millisecond)
	}
	run, _ := e.st.Get(id)
	e.t.Fatalf("运行 %s 没有进入状态 %s: %+v", id, status, run)
	return nil
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func one(id, extra, command string) string {
	if extra != "" {
		extra += ","
	}
	return fmt.Sprintf(`{"id":%q,%s"tasks":[{"id":"t","command":%q}]}`, id, extra, command)
}

func TestTriggerPersistsAndPublishes(t *testing.T) {
	e := newEnv(t, Config{}, map[string]string{"a.json": `{"id":"a","params":[{"name":"x","default":"1"}],"tasks":[{"id":"t","command":"echo x=$FF_PARAM_X"}]}`})
	sub := e.bus.Subscribe()
	defer e.bus.Unsubscribe(sub)
	run := e.trigger("a", map[string]string{"x": "42"})
	final := e.wait(run.ID)
	if final.Status != store.RunSuccess || final.Tasks[0].Output != "x=42" || final.Params["x"] != "42" || final.Trigger != store.TriggerManual {
		t.Errorf("结果: %+v", final)
	}
	data, _, size, err := e.st.ReadLog(final, "t", 0, 1000)
	if err != nil || string(data) != "x=42\n" || final.Tasks[0].LogSize != size {
		t.Errorf("日志: %q size=%d logSize=%d %v", data, size, final.Tasks[0].LogSize, err)
	}
	// 事件：seq 单调递增，最后一个是终态
	var last *store.Run
	seq := int64(-1)
	timeout := time.After(2 * time.Second)
	for last == nil || !store.RunFinished(last.Status) {
		select {
		case ev := <-sub.C:
			if ev.Type == "run" && ev.Run.ID == run.ID {
				if ev.Run.Seq < seq {
					t.Errorf("事件的 seq 倒退: %d → %d", seq, ev.Run.Seq)
				}
				seq, last = ev.Run.Seq, ev.Run
			}
		case <-timeout:
			t.Fatal("没有收到终态事件")
		}
	}
	// 未知工作流、未知参数
	if _, err := e.mgr.Trigger("nope", nil, store.TriggerManual, nil); i18n.Code(err) != "workflow_not_found" {
		t.Errorf("未知工作流: %v", err)
	}
	if _, err := e.mgr.Trigger("a", map[string]string{"y": "1"}, store.TriggerManual, nil); i18n.Code(err) != "unknown_param" {
		t.Errorf("未知参数: %v", err)
	}
	if len(e.st.All()) != 1 {
		t.Error("失败的触发不应留下运行记录")
	}
}

func TestConcurrencySkip(t *testing.T) {
	e := newEnv(t, Config{}, map[string]string{"s.json": one("s", `"concurrency":"skip"`, "sleep 0.4")})
	first := e.trigger("s", nil)
	if _, err := e.mgr.Trigger("s", nil, store.TriggerManual, nil); i18n.Code(err) != "run_skipped" {
		t.Fatalf("运行中再次触发应被跳过: %v", err)
	}
	if !e.mgr.Busy("s") {
		t.Error("Busy 应为 true")
	}
	e.wait(first.ID)
	second := e.trigger("s", nil)
	e.wait(second.ID)
	if len(e.st.All()) != 2 {
		t.Errorf("被跳过的触发不应留下记录: %d", len(e.st.All()))
	}
}

func TestConcurrencyQueueRunsInOrder(t *testing.T) {
	dir := t.TempDir()
	out := filepath.Join(dir, "order")
	e := newEnv(t, Config{}, map[string]string{"q.json": `{"id":"q","concurrency":"queue","params":[{"name":"n"}],"tasks":[{"id":"t","command":"echo start-$FF_PARAM_N >> ` + out + `; sleep 0.15; echo end-$FF_PARAM_N >> ` + out + `"}]}`})
	var ids []string
	for i := 0; i < 4; i++ {
		run := e.trigger("q", map[string]string{"n": fmt.Sprint(i)})
		ids = append(ids, run.ID)
	}
	if active, queued := e.mgr.Counts(); active != 1 || queued != 3 {
		t.Errorf("应有 1 个在执行、3 个排队: %d %d", active, queued)
	}
	if run, _ := e.st.Get(ids[3]); run.Status != store.RunQueued {
		t.Errorf("后面的运行应处于 queued: %s", run.Status)
	}
	for _, id := range ids {
		e.wait(id)
	}
	data, _ := os.ReadFile(out)
	want := "start-0\nend-0\nstart-1\nend-1\nstart-2\nend-2\nstart-3\nend-3\n"
	if string(data) != want {
		t.Errorf("排队的运行应严格按顺序、互不重叠:\n%s", data)
	}
}

func TestConcurrencyAllowRunsInParallel(t *testing.T) {
	e := newEnv(t, Config{}, map[string]string{"p.json": one("p", "", "sleep 0.4")})
	start := time.Now()
	var ids []string
	for i := 0; i < 5; i++ {
		ids = append(ids, e.trigger("p", nil).ID)
	}
	if active, queued := e.mgr.Counts(); active != 5 || queued != 0 {
		t.Errorf("allow 策略应全部同时执行: %d %d", active, queued)
	}
	for _, id := range ids {
		e.wait(id)
	}
	if elapsed := time.Since(start); elapsed > 1500*time.Millisecond {
		t.Errorf("5 个运行应并行完成: %s", elapsed)
	}
}

func TestGlobalActiveLimitAndQueueFull(t *testing.T) {
	e := newEnv(t, Config{MaxActiveRuns: 2, MaxQueuedRuns: 3}, map[string]string{"p.json": one("p", "", "sleep 0.3"), "o.json": one("o", "", "true")})
	var ids []string
	for i := 0; i < 5; i++ {
		ids = append(ids, e.trigger("p", nil).ID)
	}
	if active, queued := e.mgr.Counts(); active != 2 || queued != 3 {
		t.Fatalf("全局上限 2：%d 个在执行，%d 个排队", active, queued)
	}
	if _, err := e.mgr.Trigger("o", nil, store.TriggerManual, nil); i18n.Code(err) != "queue_full" {
		t.Errorf("队列满时应拒绝: %v", err)
	}
	maxActive := 0
	done := make(chan struct{})
	go func() {
		for {
			select {
			case <-done:
				return
			default:
			}
			if a, _ := e.mgr.Counts(); a > maxActive {
				maxActive = a
			}
			time.Sleep(2 * time.Millisecond)
		}
	}()
	for _, id := range ids {
		if e.wait(id).Status != store.RunSuccess {
			t.Errorf("运行 %s 应成功", id)
		}
	}
	close(done)
	if maxActive > 2 {
		t.Errorf("同时执行的运行数超过上限: %d", maxActive)
	}
}

func TestCancelQueuedAndFinished(t *testing.T) {
	e := newEnv(t, Config{}, map[string]string{"q.json": one("q", `"concurrency":"queue"`, "sleep 0.3")})
	first := e.trigger("q", nil)
	queued := e.trigger("q", nil)
	if err := e.mgr.Cancel(queued.ID); err != nil {
		t.Fatal(err)
	}
	got, _ := e.st.Get(queued.ID)
	if got.Status != store.RunCancelled || got.Tasks[0].Status != store.TaskCancelled || got.FinishedAt == nil || got.StartedAt != nil {
		t.Errorf("排队中的运行被取消后: %+v", got)
	}
	if err := e.mgr.Cancel(queued.ID); i18n.Code(err) != "run_not_active" {
		t.Errorf("重复取消: %v", err)
	}
	if err := e.mgr.Cancel("20200101T000000-00000000"); i18n.Code(err) != "run_not_found" {
		t.Errorf("取消不存在的运行: %v", err)
	}
	if err := e.mgr.Cancel(first.ID); err != nil {
		t.Fatal(err)
	}
	if e.wait(first.ID).Status != store.RunCancelled {
		t.Error("执行中的运行应被取消")
	}
	if _, queuedNow := e.mgr.Counts(); queuedNow != 0 {
		t.Error("队列应为空")
	}
}

func TestRetryReusesSuccessfulTasks(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "fixed")
	count := filepath.Join(dir, "count")
	e := newEnv(t, Config{}, map[string]string{"r.json": `{"id":"r","params":[{"name":"p","default":"d"}],"tasks":[
	  {"id":"prep","command":"echo x >> ` + count + `; echo prep-$FF_PARAM_P"},
	  {"id":"work","depends_on":["prep"],"command":"test -f ` + marker + ` && echo got-{{tasks.prep.output}}"},
	  {"id":"after","depends_on":["work"],"command":"echo after-{{tasks.work.output}}"}]}`})
	first := e.wait(e.trigger("r", map[string]string{"p": "custom"}).ID)
	if first.Status != store.RunFailed {
		t.Fatalf("第一次应失败: %s", first.Status)
	}
	if _, err := e.mgr.Retry("20200101T000000-00000000"); i18n.Code(err) != "run_not_found" {
		t.Errorf("重试不存在的运行: %v", err)
	}
	// 修复外部条件，并且把定义改掉：重试必须使用原运行的定义快照和参数
	os.WriteFile(marker, nil, 0o644)
	e.write("r.json", one("r", "", "echo totally-different"))
	e.reg.Reload()
	retry, err := e.mgr.Retry(first.ID)
	if err != nil {
		t.Fatal(err)
	}
	second := e.wait(retry.ID)
	if second.Status != store.RunSuccess || second.RetryOf != first.ID || second.Trigger != store.TriggerRetry || second.Params["p"] != "custom" {
		t.Fatalf("重试运行: %+v", second)
	}
	if len(second.Tasks) != 3 {
		t.Fatalf("重试应使用原定义（3 个任务），实际 %d", len(second.Tasks))
	}
	prep := second.Task("prep")
	if !prep.Reused || prep.Status != store.TaskSuccess || prep.Output != "prep-custom" || prep.StartedAt != nil {
		t.Errorf("已成功的任务应沿用结果而不重新执行: %+v", prep)
	}
	if data, _ := os.ReadFile(count); strings.Count(string(data), "x") != 1 {
		t.Errorf("prep 被重复执行了: %q", data)
	}
	if out := second.Task("after").Output; out != "after-got-prep-custom" {
		t.Errorf("下游应能引用沿用的输出: %q", out)
	}
	if _, err := e.mgr.Retry(second.ID); i18n.Code(err) != "run_nothing_to_retry" {
		t.Errorf("成功的运行不能重试: %v", err)
	}
	// 定义快照丢失
	third := e.wait(e.trigger("r", nil).ID)
	os.Remove(filepath.Join(e.data, "runs", "r", first.ID, "definition.json"))
	if _, err := e.mgr.Retry(first.ID); i18n.Code(err) != "run_definition_missing" {
		t.Errorf("快照丢失: %v", err)
	}
	_ = third
}

func TestRetryWhileActiveIsRejected(t *testing.T) {
	e := newEnv(t, Config{}, map[string]string{"a.json": one("a", "", "sleep 5")})
	run := e.trigger("a", nil)
	e.waitStatus(run.ID, store.RunRunning)
	if _, err := e.mgr.Retry(run.ID); i18n.Code(err) != "run_still_active" {
		t.Errorf("运行中不能重试: %v", err)
	}
	e.mgr.Cancel(run.ID)
	e.wait(run.ID)
}

// 定义在运行途中被修改、甚至文件被删除：进行中的运行按触发时的定义跑完。
func TestHotReloadAndDeleteDuringRun(t *testing.T) {
	e := newEnv(t, Config{}, map[string]string{"h.json": `{"id":"h","tasks":[{"id":"first","command":"sleep 0.4; echo v1"},{"id":"second","depends_on":["first"],"command":"echo second-{{tasks.first.output}}"}]}`})
	run := e.trigger("h", nil)
	e.waitStatus(run.ID, store.RunRunning)
	e.write("h.json", `{"id":"h","tasks":[{"id":"other","command":"echo v2"}]}`)
	e.reg.Reload()
	final := e.wait(run.ID)
	if final.Status != store.RunSuccess || len(final.Tasks) != 2 || final.Task("second").Output != "second-v1" {
		t.Errorf("运行中途改定义不应影响已开始的运行: %+v", final)
	}
	next := e.wait(e.trigger("h", nil).ID)
	if len(next.Tasks) != 1 || next.Tasks[0].Output != "v2" {
		t.Errorf("新的运行应使用新定义: %+v", next)
	}
	// 删除文件
	e.write("h.json", `{"id":"h","tasks":[{"id":"slow","command":"sleep 0.4; echo survived"}]}`)
	e.reg.Reload()
	run3 := e.trigger("h", nil)
	e.waitStatus(run3.ID, store.RunRunning)
	os.Remove(filepath.Join(e.wfDir, "h.json"))
	e.reg.Reload()
	if _, err := e.mgr.Trigger("h", nil, store.TriggerManual, nil); i18n.Code(err) != "workflow_not_found" {
		t.Errorf("文件删除后不能再触发: %v", err)
	}
	final3 := e.wait(run3.ID)
	if final3.Status != store.RunSuccess || final3.Tasks[0].Output != "survived" {
		t.Errorf("文件删除不应影响进行中的运行: %+v", final3)
	}
	// 历史记录仍可查询和重试失败（这里没有失败，仅确认记录在）
	if _, ok := e.st.Get(run3.ID); !ok {
		t.Error("工作流删除后历史记录应保留")
	}
}

func TestShutdownGraceAndInterrupt(t *testing.T) {
	e := newEnv(t, Config{}, map[string]string{
		"quick.json": one("quick", "", "sleep 0.2; echo finished"),
		"slow.json":  one("slow", `"concurrency":"queue"`, "sleep 60"),
	})
	quick := e.trigger("quick", nil)
	slow := e.trigger("slow", nil)
	queued := e.trigger("slow", nil)
	e.waitStatus(slow.ID, store.RunRunning)
	ctx, cancel := context.WithTimeout(context.Background(), 600*time.Millisecond)
	defer cancel()
	start := time.Now()
	e.mgr.Shutdown(ctx)
	elapsed := time.Since(start)
	if elapsed < 500*time.Millisecond || elapsed > 3*time.Second {
		t.Errorf("停机耗时 %s：应等满宽限期再中断", elapsed)
	}
	if r, _ := e.st.Get(quick.ID); r.Status != store.RunSuccess {
		t.Errorf("宽限期内能完成的运行应正常结束: %s", r.Status)
	}
	if r, _ := e.st.Get(slow.ID); r.Status != store.RunInterrupted || r.Tasks[0].Status != store.TaskInterrupted {
		t.Errorf("超过宽限期的运行应被中断: %+v", r)
	}
	if r, _ := e.st.Get(queued.ID); r.Status != store.RunInterrupted || r.Tasks[0].Status != store.TaskSkipped || r.Tasks[0].SkipReason != store.SkipInterrupted {
		t.Errorf("排队中的运行应标记为中断: %+v", r)
	}
	if _, err := e.mgr.Trigger("quick", nil, store.TriggerManual, nil); i18n.Code(err) != "shutting_down" {
		t.Errorf("停机后不应接受新的触发: %v", err)
	}
	if active, queuedN := e.mgr.Counts(); active != 0 || queuedN != 0 {
		t.Errorf("停机后不应有活动的运行: %d %d", active, queuedN)
	}
}

// 模拟进程崩溃：磁盘上留有 running / queued 状态的记录和仍在运行的进程组。
func TestRecoverMarksInterruptedAndKillsOrphans(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("孤儿进程清理依赖 /proc")
	}
	e := newEnv(t, Config{}, map[string]string{"c.json": `{"id":"c","tasks":[{"id":"a","command":"sleep 120"},{"id":"b","depends_on":["a"],"command":"true"}]}`})
	// 手工构造“崩溃现场”：一个真实的进程组 + 一条 running 记录
	def, _ := e.reg.Get("c")
	crashed := NewRun(def, map[string]string{}, store.TriggerSchedule, nil, time.Now())
	if err := e.st.CreateRun(crashed, def.Source); err != nil {
		t.Fatal(err)
	}
	pidFile := filepath.Join(t.TempDir(), "pid")
	started := make(chan int, 1)
	go runShell(context.Background(), "echo $$ > "+pidFile+"; sleep 120 & wait", "", append(os.Environ(), "FLOWFORGE_RUN_ID="+crashed.ID), discardLog{}, time.Second, func(pgid int) { started <- pgid })
	pgid := <-started
	// 另一个无关的进程组：不带本次运行的标记，绝不能被误杀
	innocent := make(chan int, 1)
	innocentCtx, stopInnocent := context.WithCancel(context.Background())
	defer stopInnocent()
	go runShell(innocentCtx, "sleep 120", "", append(os.Environ(), "FLOWFORGE_RUN_ID=some-other-run"), discardLog{}, 50*time.Millisecond, func(pgid int) { innocent <- pgid })
	innocentPG := <-innocent
	time.Sleep(100 * time.Millisecond)

	now := time.Now().UTC()
	crashed.Status = store.RunRunning
	crashed.StartedAt = &now
	crashed.Tasks[0].Status = store.TaskRunning
	crashed.Tasks[0].Attempt = 1
	crashed.Tasks[0].StartedAt = &now
	crashed.Tasks[0].PGID = pgid
	e.st.SaveRun(crashed, store.SaveSync)
	stale := NewRun(def, map[string]string{}, store.TriggerManual, nil, time.Now())
	e.st.CreateRun(stale, def.Source)
	// 一条记录声称的进程组其实属于无关进程（pid 被复用的情形）
	reused := NewRun(def, map[string]string{}, store.TriggerManual, nil, time.Now())
	e.st.CreateRun(reused, def.Source)
	reused.Status = store.RunRunning
	reused.Tasks[0].Status = store.TaskRetrying
	reused.Tasks[0].PGID = innocentPG
	e.st.SaveRun(reused, store.SaveSync)
	cancelled := e.trigger("c", nil)
	e.waitStatus(cancelled.ID, store.RunRunning)
	if err := e.mgr.Cancel(cancelled.ID); err != nil {
		t.Fatal(err)
	}
	finished := e.wait(cancelled.ID)

	// “重启”：新的 Store / Manager 读取同一个数据目录
	e.st.Close()
	st2, err := store.Open(e.data)
	if err != nil {
		t.Fatal(err)
	}
	defer st2.Close()
	mgr2 := NewManager(st2, e.reg, NewBus(), Config{Lang: i18n.EN})
	runs, groups := mgr2.Recover()
	if runs != 3 || groups != 1 {
		t.Errorf("应恢复 3 条记录、清理 1 个进程组，实际 %d / %d", runs, groups)
	}
	got, _ := st2.Get(crashed.ID)
	if got.Status != store.RunInterrupted || got.Error == nil || got.Error.Code != "run_interrupted" || got.FinishedAt == nil {
		t.Errorf("崩溃的运行: %+v", got)
	}
	if a := got.Task("a"); a.Status != store.TaskInterrupted || a.PGID != 0 || a.FinishedAt == nil {
		t.Errorf("运行中的任务应标记为 interrupted: %+v", a)
	}
	if b := got.Task("b"); b.Status != store.TaskSkipped || b.SkipReason != store.SkipInterrupted {
		t.Errorf("未开始的任务应标记为跳过: %+v", b)
	}
	if got, _ := st2.Get(stale.ID); got.Status != store.RunInterrupted {
		t.Errorf("排队中的记录也应标记为中断: %s", got.Status)
	}
	if got, _ := st2.Get(finished.ID); got.Status != store.RunCancelled {
		t.Errorf("已结束的记录不应被改动: %s", got.Status)
	}
	waitGone(t, readPids(t, pidFile))
	if !pidAlive(innocentPG) {
		t.Error("没有本次运行标记的进程组被误杀了")
	}
	// 重复恢复是幂等的
	if runs, groups := mgr2.Recover(); runs != 0 || groups != 0 {
		t.Errorf("第二次恢复应无事可做: %d %d", runs, groups)
	}
	stopInnocent()
	time.Sleep(200 * time.Millisecond)
}

func TestRetentionAppliedAfterRuns(t *testing.T) {
	e := newEnv(t, Config{Retention: store.Retention{MaxRuns: 3}}, map[string]string{"a.json": one("a", "", "true")})
	var last string
	for i := 0; i < 8; i++ {
		last = e.wait(e.trigger("a", nil).ID).ID
		time.Sleep(2 * time.Millisecond)
	}
	deadline := time.Now().Add(2 * time.Second)
	for len(e.st.All()) > 3 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := len(e.st.All()); n != 3 {
		t.Errorf("应只保留 3 条记录，实际 %d", n)
	}
	if _, ok := e.st.Get(last); !ok {
		t.Error("最新的记录应保留")
	}
	entries, _ := os.ReadDir(filepath.Join(e.data, "runs", "a"))
	if len(entries) != 3 {
		t.Errorf("磁盘上应只剩 3 个运行目录: %d", len(entries))
	}
}

// 500 个并发触发：全部被接受、全部成功结束、没有重复的 id、没有残留的活动状态。
func TestFiveHundredConcurrentTriggers(t *testing.T) {
	n := 500
	if testing.Short() {
		n = 100
	}
	e := newEnv(t, Config{MaxActiveRuns: 16, MaxQueuedRuns: n}, map[string]string{
		"a.json": `{"id":"a","params":[{"name":"n"}],"tasks":[{"id":"t","command":"echo n=$FF_PARAM_N"},{"id":"u","depends_on":["t"],"command":"echo {{tasks.t.output}}"}]}`,
		"q.json": `{"id":"q","concurrency":"queue","params":[{"name":"n"}],"tasks":[{"id":"t","command":"echo n=$FF_PARAM_N"}]}`,
	})
	sub := e.bus.Subscribe() // 一个从不消费的订阅者不应拖慢或卡住任何东西
	defer e.bus.Unsubscribe(sub)
	goroutines := runtime.NumGoroutine()
	var wg sync.WaitGroup
	ids := make([]string, n)
	errs := make([]error, n)
	start := time.Now()
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			wf := "a"
			if i%5 == 0 {
				wf = "q"
			}
			run, err := e.mgr.Trigger(wf, map[string]string{"n": fmt.Sprint(i)}, store.TriggerManual, nil)
			if err != nil {
				errs[i] = err
				return
			}
			ids[i] = run.ID
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("第 %d 个触发失败: %v", i, err)
		}
	}
	seen := map[string]bool{}
	for i, id := range ids {
		if seen[id] {
			t.Fatalf("运行 id 重复: %s", id)
		}
		seen[id] = true
		run := e.wait(id)
		if run.Status != store.RunSuccess || run.Tasks[0].Output != fmt.Sprintf("n=%d", i) {
			t.Fatalf("第 %d 个运行: %s %q", i, run.Status, run.Tasks[0].Output)
		}
	}
	t.Logf("%d 个并发触发全部完成，耗时 %s", n, time.Since(start).Round(time.Millisecond))
	if active, queued := e.mgr.Counts(); active != 0 || queued != 0 {
		t.Errorf("结束后不应有活动的运行: %d %d", active, queued)
	}
	if !sub.TakeLagged() {
		t.Error("不消费的订阅者应被标记为落后")
	}
	// 排队策略的工作流：顺序与触发顺序（id 顺序）一致
	var qruns []*store.Run
	for _, r := range e.st.All() {
		if r.WorkflowID == "q" {
			qruns = append(qruns, r)
		}
	}
	sort.Slice(qruns, func(i, j int) bool { return qruns[i].StartedAt.Before(*qruns[j].StartedAt) })
	for i := 1; i < len(qruns); i++ {
		if qruns[i].StartedAt.Before(*qruns[i-1].FinishedAt) {
			t.Fatalf("排队策略的运行出现了重叠: %s 与 %s", qruns[i-1].ID, qruns[i].ID)
		}
	}
	time.Sleep(200 * time.Millisecond)
	if now := runtime.NumGoroutine(); now > goroutines+5 {
		t.Errorf("协程泄漏: %d → %d", goroutines, now)
	}
	if z := countZombieChildren(); z != 0 {
		t.Errorf("存在 %d 个僵尸子进程", z)
	}
}

func TestBusSlowSubscriberDoesNotBlock(t *testing.T) {
	bus := NewBus()
	slow := bus.Subscribe()
	done := make(chan struct{})
	go func() {
		for i := 0; i < 10000; i++ {
			bus.Publish(Event{Type: "workflows"})
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Publish 被慢订阅者阻塞")
	}
	if !slow.TakeLagged() || slow.TakeLagged() {
		t.Error("Lagged 标记应被置位，且读取后清除")
	}
	bus.Unsubscribe(slow)
	if bus.Count() != 0 {
		t.Error("取消订阅后计数应为 0")
	}
}

func TestScheduledReplayUsesPersistedRun(t *testing.T) {
	e := newEnv(t, Config{}, map[string]string{"a.json": one("a", "", "true")})
	due := time.Now().UTC().Truncate(time.Minute)
	run, err := e.mgr.Trigger("a", nil, store.TriggerSchedule, &due)
	if err != nil {
		t.Fatal(err)
	}
	e.wait(run.ID)
	e.mgr.Shutdown(context.Background())
	e.st.Close()
	e.open(Config{})
	again, err := e.mgr.Trigger("a", nil, store.TriggerCatchup, &due)
	if err != nil || again.ID != run.ID || len(e.st.All()) != 1 {
		t.Fatalf("duplicate run after restart: %+v %v", again, err)
	}
}
