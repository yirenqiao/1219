package scheduler

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"flowforge/internal/i18n"
	"flowforge/internal/store"
	"flowforge/internal/workflow"
)

type call struct {
	id   string
	kind string
	at   time.Time
}

type fakeTrigger struct {
	mu    sync.Mutex
	calls []call
	err   error
}

func (f *fakeTrigger) Trigger(id string, overrides map[string]string, trigger string, at *time.Time) (*store.Run, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return nil, f.err
	}
	f.calls = append(f.calls, call{id, trigger, *at})
	return &store.Run{}, nil
}

func (f *fakeTrigger) take() []call {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := f.calls
	f.calls = nil
	return out
}

type memState struct {
	mu    sync.Mutex
	files map[string][]byte
	fail  bool
	saves int
}

func (m *memState) ReadJSON(name string, v any) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	data, ok := m.files[name]
	if !ok {
		return os.ErrNotExist
	}
	return json.Unmarshal(data, v)
}

func (m *memState) WriteJSON(name string, v any) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.fail {
		return errors.New("disk full")
	}
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if m.files == nil {
		m.files = map[string][]byte{}
	}
	m.files[name] = data
	m.saves++
	return nil
}

type fixture struct {
	t     *testing.T
	dir   string
	reg   *workflow.Registry
	trig  *fakeTrigger
	state *memState
	now   time.Time
	opts  Options
	s     *Scheduler
}

func newFixture(t *testing.T, start time.Time) *fixture {
	f := &fixture{t: t, dir: t.TempDir(), trig: &fakeTrigger{}, state: &memState{}, now: start}
	f.reg = workflow.NewRegistry(f.dir)
	f.opts = Options{Catchup: true}
	f.restart()
	return f
}

// restart 模拟进程重启：新的调度器实例，沿用持久化的状态。
func (f *fixture) restart() {
	opts := f.opts
	opts.Now = func() time.Time { return f.now }
	f.s = New(f.reg, f.trig, f.state, opts)
}

func (f *fixture) workflow(id, schedule, extra string) {
	f.t.Helper()
	if extra != "" {
		extra = "," + extra
	}
	src := fmt.Sprintf(`{"id":%q,"schedule":%q%s,"tasks":[{"id":"t","command":"true"}]}`, id, schedule, extra)
	if err := os.WriteFile(filepath.Join(f.dir, id+".json"), []byte(src), 0o644); err != nil {
		f.t.Fatal(err)
	}
	// 文件时间戳的精度有限：强制让指纹变化
	stamp := time.Now().Add(time.Duration(len(src)+int(time.Now().UnixNano()%1000)) * time.Second)
	os.Chtimes(filepath.Join(f.dir, id+".json"), stamp, stamp)
	f.reg.Reload()
	if errs := f.reg.Errors(); len(errs) > 0 {
		f.t.Fatalf("定义无效: %s", errs[0].Issues.Localize(i18n.ZH))
	}
}

// at 把时钟拨到指定时间并执行一次 Tick。
func (f *fixture) at(ts time.Time) []Fired {
	f.now = ts
	return f.s.Tick(ts)
}

func utc(y int, m time.Month, d, h, mi, s int) time.Time {
	return time.Date(y, m, d, h, mi, s, 0, time.UTC)
}

func TestFiresOnTimeExactlyOnce(t *testing.T) {
	f := newFixture(t, utc(2026, 12, 19, 10, 2, 30))
	f.workflow("five", "*/5 * * * *", `"timezone":"UTC"`)
	if fired := f.at(f.now); len(fired) != 0 {
		t.Fatalf("首次见到工作流不应触发: %+v", fired)
	}
	// 每秒 Tick 一次，跨过 10:05 和 10:10
	for ts := utc(2026, 12, 19, 10, 2, 31); !ts.After(utc(2026, 12, 19, 10, 11, 0)); ts = ts.Add(time.Second) {
		f.at(ts)
	}
	calls := f.trig.take()
	if len(calls) != 2 {
		t.Fatalf("应恰好触发 2 次，实际 %d: %+v", len(calls), calls)
	}
	for i, want := range []time.Time{utc(2026, 12, 19, 10, 5, 0), utc(2026, 12, 19, 10, 10, 0)} {
		if !calls[i].at.Equal(want) || calls[i].kind != store.TriggerSchedule || calls[i].id != "five" {
			t.Errorf("第 %d 次触发: %+v，期望 %s", i, calls[i], want)
		}
	}
}

func TestCatchupAfterDowntimeIsAtMostOne(t *testing.T) {
	f := newFixture(t, utc(2026, 12, 19, 10, 0, 30))
	f.workflow("hourly", "0 * * * *", `"timezone":"UTC"`)
	f.workflow("nocatch", "0 * * * *", `"timezone":"UTC","catchup":false`)
	f.at(f.now)
	f.at(utc(2026, 12, 19, 11, 0, 1))
	if calls := f.trig.take(); len(calls) != 2 {
		t.Fatalf("11:00 两个工作流都应触发: %+v", calls)
	}
	// 停机 5 小时 20 分钟后重启（错过 12:00 ~ 16:00 共 5 次）
	f.restart()
	fired := f.at(utc(2026, 12, 19, 16, 20, 0))
	calls := f.trig.take()
	if len(calls) != 1 || calls[0].id != "hourly" || calls[0].kind != store.TriggerCatchup || !calls[0].at.Equal(utc(2026, 12, 19, 16, 0, 0)) {
		t.Fatalf("停机后应只补跑最近的一次: %+v", calls)
	}
	for _, fd := range fired {
		if fd.Missed != 5 {
			t.Errorf("%s 错过的次数应为 5: %d", fd.WorkflowID, fd.Missed)
		}
		if fd.WorkflowID == "nocatch" && fd.Skipped != "catchup_disabled" {
			t.Errorf("catchup:false 的工作流不应补跑: %+v", fd)
		}
	}
	// 之后的 Tick 不会再补，下一个整点正常触发
	f.at(utc(2026, 12, 19, 16, 20, 1))
	f.at(utc(2026, 12, 19, 16, 59, 59))
	if calls := f.trig.take(); len(calls) != 0 {
		t.Fatalf("不应重复补跑: %+v", calls)
	}
	f.at(utc(2026, 12, 19, 17, 0, 0))
	calls = f.trig.take()
	if len(calls) != 2 || calls[0].kind != store.TriggerSchedule || calls[1].kind != store.TriggerSchedule {
		t.Fatalf("17:00 两个工作流都应正常触发: %+v", calls)
	}
}

func TestGlobalCatchupDisabled(t *testing.T) {
	f := newFixture(t, utc(2026, 12, 19, 10, 0, 30))
	f.opts.Catchup = false
	f.restart()
	f.workflow("hourly", "0 * * * *", `"timezone":"UTC"`)
	f.at(f.now)
	f.at(utc(2026, 12, 19, 15, 30, 0))
	if calls := f.trig.take(); len(calls) != 0 {
		t.Fatalf("全局关闭补跑后不应补跑: %+v", calls)
	}
	f.at(utc(2026, 12, 19, 16, 0, 2))
	if calls := f.trig.take(); len(calls) != 1 || calls[0].kind != store.TriggerSchedule {
		t.Fatalf("准点的调度仍应触发: %+v", calls)
	}
}

func TestRestartExactlyOnScheduleIsNormalRun(t *testing.T) {
	f := newFixture(t, utc(2026, 12, 19, 10, 0, 30))
	f.workflow("m", "* * * * *", `"timezone":"UTC"`)
	f.at(f.now)
	f.restart()
	// 停机 10 分钟，恰好在整分后 2 秒恢复：这一分钟的调度按正常运行处理，之前错过的不补
	fired := f.at(utc(2026, 12, 19, 10, 10, 2))
	calls := f.trig.take()
	if len(calls) != 1 || calls[0].kind != store.TriggerSchedule || !calls[0].at.Equal(utc(2026, 12, 19, 10, 10, 0)) || fired[0].Missed != 10 {
		t.Fatalf("恢复时恰逢调度时刻: %+v %+v", calls, fired)
	}
}

func TestPauseResume(t *testing.T) {
	f := newFixture(t, utc(2026, 12, 19, 10, 0, 30))
	f.workflow("m", "*/10 * * * *", `"timezone":"UTC"`)
	f.at(f.now)
	f.s.SetPaused("m", true)
	if !f.s.Paused("m") || len(f.s.PausedIDs()) != 1 {
		t.Fatal("应处于暂停状态")
	}
	w, _ := f.reg.Get("m")
	if next := f.s.NextRuns(w, 3); next != nil {
		t.Errorf("暂停时不应有下次运行预览: %v", next)
	}
	for ts := utc(2026, 12, 19, 10, 0, 31); ts.Before(utc(2026, 12, 19, 10, 45, 0)); ts = ts.Add(30 * time.Second) {
		f.at(ts)
	}
	if calls := f.trig.take(); len(calls) != 0 {
		t.Fatalf("暂停期间不应触发: %+v", calls)
	}
	// 暂停状态跨重启保留
	f.restart()
	if !f.s.Paused("m") {
		t.Fatal("暂停状态应被持久化")
	}
	f.now = utc(2026, 12, 19, 10, 45, 0)
	f.s.SetPaused("m", false)
	f.at(utc(2026, 12, 19, 10, 45, 1))
	if calls := f.trig.take(); len(calls) != 0 {
		t.Fatalf("恢复后不应补跑暂停期间错过的调度: %+v", calls)
	}
	if next := f.s.NextRuns(w, 2); len(next) != 2 || !next[0].Equal(utc(2026, 12, 19, 10, 50, 0)) {
		t.Errorf("下次运行预览: %v", next)
	}
	f.at(utc(2026, 12, 19, 10, 50, 0))
	if calls := f.trig.take(); len(calls) != 1 || calls[0].kind != store.TriggerSchedule {
		t.Fatalf("恢复后的下一个调度应正常触发: %+v", calls)
	}
}

func TestScheduleChangeAndRemoval(t *testing.T) {
	f := newFixture(t, utc(2026, 12, 19, 10, 0, 30))
	f.workflow("w", "0 12 * * *", `"timezone":"UTC"`)
	f.at(f.now)
	// 把表达式改成每分钟：游标重置，不会把 10:01 之前的分钟当成错过的
	f.workflow("w", "* * * * *", `"timezone":"UTC"`)
	f.at(utc(2026, 12, 19, 10, 30, 30))
	if calls := f.trig.take(); len(calls) != 0 {
		t.Fatalf("改表达式不应立即触发: %+v", calls)
	}
	f.at(utc(2026, 12, 19, 10, 31, 0))
	if calls := f.trig.take(); len(calls) != 1 {
		t.Fatalf("新表达式的下一分钟应触发: %+v", calls)
	}
	// 只改时区也算变化
	f.workflow("w", "* * * * *", `"timezone":"Asia/Tokyo"`)
	f.at(utc(2026, 12, 19, 10, 40, 30))
	if calls := f.trig.take(); len(calls) != 0 {
		t.Fatalf("改时区不应立即触发: %+v", calls)
	}
	// 文件删除一段时间后又回来：不补跑
	os.Remove(filepath.Join(f.dir, "w.json"))
	f.reg.Reload()
	f.at(utc(2026, 12, 19, 10, 41, 0))
	f.workflow("w", "* * * * *", `"timezone":"Asia/Tokyo"`)
	f.at(utc(2026, 12, 19, 13, 0, 30))
	if calls := f.trig.take(); len(calls) != 0 {
		t.Fatalf("重新出现的工作流不应补跑: %+v", calls)
	}
	// 去掉 schedule：不再触发
	os.WriteFile(filepath.Join(f.dir, "w.json"), []byte(`{"id":"w","tasks":[{"id":"t","command":"true"}]}`), 0o644)
	f.reg.Reload()
	f.at(utc(2026, 12, 19, 13, 5, 0))
	if calls := f.trig.take(); len(calls) != 0 {
		t.Fatalf("没有 schedule 的工作流不应触发: %+v", calls)
	}
}

func TestClockJumps(t *testing.T) {
	f := newFixture(t, utc(2026, 12, 19, 10, 0, 30))
	f.workflow("m", "*/10 * * * *", `"timezone":"UTC"`)
	f.at(f.now)
	f.at(utc(2026, 12, 19, 10, 10, 0))
	if calls := f.trig.take(); len(calls) != 1 {
		t.Fatalf("10:10 应触发: %+v", calls)
	}
	// 时钟回拨 5 分钟：10:10 已经触发过，不能再触发一次
	for ts := utc(2026, 12, 19, 10, 5, 0); !ts.After(utc(2026, 12, 19, 10, 10, 30)); ts = ts.Add(10 * time.Second) {
		f.at(ts)
	}
	if calls := f.trig.take(); len(calls) != 0 {
		t.Fatalf("时钟回拨不应导致重复触发: %+v", calls)
	}
	f.at(utc(2026, 12, 19, 10, 20, 0))
	if calls := f.trig.take(); len(calls) != 1 || !calls[0].at.Equal(utc(2026, 12, 19, 10, 20, 0)) {
		t.Fatalf("追上之后应继续正常触发: %+v", calls)
	}
	// 时钟大幅回退（之前的时间是错的）：重置游标，而不是停摆到“未来”
	f.at(utc(2026, 12, 18, 3, 0, 30))
	f.at(utc(2026, 12, 18, 3, 10, 0))
	if calls := f.trig.take(); len(calls) != 1 || !calls[0].at.Equal(utc(2026, 12, 18, 3, 10, 0)) {
		t.Fatalf("大幅回退后应按新时间继续调度: %+v", calls)
	}
	// 时钟向前跳一年：只补跑一次，而且要很快算完
	start := time.Now()
	fired := f.at(utc(2027, 12, 18, 3, 15, 0))
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Errorf("处理一年的积压耗时过长: %s", elapsed)
	}
	calls := f.trig.take()
	if len(calls) != 1 || calls[0].kind != store.TriggerCatchup || !calls[0].at.Equal(utc(2027, 12, 18, 3, 10, 0)) {
		t.Fatalf("向前跳变应只补跑最近的一次: %+v（%+v）", calls, fired)
	}
	f.at(utc(2027, 12, 18, 3, 20, 0))
	if calls := f.trig.take(); len(calls) != 1 || calls[0].kind != store.TriggerSchedule {
		t.Fatalf("跳变之后恢复正常: %+v", calls)
	}
}

func TestTimeZonesAndDST(t *testing.T) {
	f := newFixture(t, utc(2025, 3, 8, 0, 0, 0))
	f.workflow("tokyo", "0 9 * * *", `"timezone":"Asia/Tokyo"`)
	f.workflow("ny", "30 2 * * *", `"timezone":"America/New_York"`)
	f.at(f.now)
	var got []call
	for ts := f.now; ts.Before(utc(2025, 3, 11, 0, 0, 0)); ts = ts.Add(20 * time.Second) {
		f.at(ts)
		got = append(got, f.trig.take()...)
	}
	want := map[string][]time.Time{
		"tokyo": {utc(2025, 3, 9, 0, 0, 0), utc(2025, 3, 10, 0, 0, 0)},
		// 3 月 8 日 02:30 EST = 07:30Z；9 日 02:30 不存在，顺延到 03:30 EDT = 07:30Z；10 日 02:30 EDT = 06:30Z
		"ny": {utc(2025, 3, 8, 7, 30, 0), utc(2025, 3, 9, 7, 30, 0), utc(2025, 3, 10, 6, 30, 0)},
	}
	seen := map[string][]time.Time{}
	for _, c := range got {
		if c.kind != store.TriggerSchedule {
			t.Errorf("夏令时切换不应被当成补跑: %+v", c)
		}
		seen[c.id] = append(seen[c.id], c.at)
	}
	for id, times := range want {
		if len(seen[id]) != len(times) {
			t.Fatalf("%s 的触发次数 = %d，期望 %d: %v", id, len(seen[id]), len(times), seen[id])
		}
		for i := range times {
			if !seen[id][i].Equal(times[i]) {
				t.Errorf("%s 第 %d 次 = %s，期望 %s", id, i, seen[id][i], times[i])
			}
		}
	}
}

func TestTriggerErrorsDoNotCauseStorm(t *testing.T) {
	f := newFixture(t, utc(2026, 12, 19, 10, 0, 30))
	f.workflow("m", "* * * * *", `"timezone":"UTC"`)
	f.at(f.now)
	f.trig.err = i18n.E("run_skipped", "id", "m")
	var logs []string
	f.opts.Logf = func(format string, args ...any) { logs = append(logs, fmt.Sprintf(format, args...)) }
	f.restart()
	fired := f.at(utc(2026, 12, 19, 10, 1, 0))
	if len(fired) != 1 || fired[0].Skipped != "run_skipped" {
		t.Fatalf("触发失败应记录原因: %+v", fired)
	}
	// 同一分钟内的后续 Tick 不会反复重试
	for i := 1; i < 30; i++ {
		if fired := f.at(utc(2026, 12, 19, 10, 1, i)); len(fired) != 0 {
			t.Fatalf("失败的调度不应在同一分钟内反复触发: %+v", fired)
		}
	}
	if len(logs) != 1 {
		t.Errorf("应只记录一条日志: %v", logs)
	}
}

func TestStatePersistenceAndCorruption(t *testing.T) {
	f := newFixture(t, utc(2026, 12, 19, 10, 0, 30))
	f.workflow("m", "0 * * * *", `"timezone":"UTC"`)
	f.at(f.now)
	saves := f.state.saves
	for i := 0; i < 100; i++ {
		f.at(utc(2026, 12, 19, 10, 0, 31).Add(time.Duration(i) * time.Second))
	}
	if f.state.saves != saves {
		t.Errorf("没有变化时不应反复写状态文件: %d → %d", saves, f.state.saves)
	}
	// 状态写不进去：继续工作，恢复后补写；失败期间每秒都会重试，但日志只记一次（回归：磁盘写满时曾每秒刷一行）
	var logs []string
	f.s.opts.Logf = func(format string, args ...any) { logs = append(logs, fmt.Sprintf(format, args...)) }
	f.state.fail = true
	f.at(utc(2026, 12, 19, 11, 0, 0))
	for i := 1; i <= 30; i++ {
		f.at(utc(2026, 12, 19, 11, 0, i))
	}
	if len(logs) != 1 {
		t.Errorf("保存失败期间应只记录一条日志，实际 %d 条", len(logs))
	}
	if calls := f.trig.take(); len(calls) != 1 {
		t.Fatalf("状态写失败不应影响调度: %+v", calls)
	}
	f.state.fail = false
	f.at(utc(2026, 12, 19, 11, 0, 31))
	if f.state.saves != saves+1 {
		t.Error("存储恢复后应补写状态")
	}
	if calls := f.trig.take(); len(calls) != 0 {
		t.Fatalf("补写状态不应导致重复触发: %+v", calls)
	}
	// 状态文件损坏：从空状态开始，不 panic，也不会凭空补跑
	f.state.files[stateFile] = []byte(`{"paused": [1,2,3], "cursors": "nope"`)
	f.restart()
	if fired := f.at(utc(2026, 12, 19, 14, 30, 0)); len(fired) != 0 {
		t.Fatalf("状态损坏后不应补跑: %+v", fired)
	}
	f.state.files[stateFile] = []byte(`{"paused": null, "cursors": {"m": {"key": "0 * * * *|UTC"}}}`)
	f.restart()
	if fired := f.at(utc(2026, 12, 19, 14, 31, 0)); len(fired) != 0 {
		t.Fatalf("游标时间缺失时应视为首次见到: %+v", fired)
	}
	f.s.SetPaused("m", true) // Paused 为 null 时不应 panic
	f.s.Flush()
}

func TestRunLoopStops(t *testing.T) {
	f := newFixture(t, utc(2026, 12, 19, 10, 0, 30))
	done := make(chan struct{})
	ctx, cancel := contextWithCancel()
	go func() { f.s.Run(ctx); close(done) }()
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Run 没有随 ctx 结束")
	}
}

// 触发器在真正入队前终止，模拟进程在提交游标后退出。
type interruptedTrigger struct{}

func (interruptedTrigger) Trigger(string, map[string]string, string, *time.Time) (*store.Run, error) {
	panic("interrupted before enqueue")
}

func TestPendingTriggerSurvivesRestart(t *testing.T) {
	f := newFixture(t, utc(2026, 12, 19, 10, 0, 30))
	f.workflow("m", "* * * * *", `"timezone":"UTC"`)
	f.at(f.now)
	due := utc(2026, 12, 19, 10, 1, 0)
	f.s.mgr = interruptedTrigger{}
	func() {
		defer func() {
			if recover() != "interrupted before enqueue" {
				t.Fatal("expected interruption")
			}
		}()
		f.at(due)
	}()
	f.restart()
	f.at(due.Add(time.Second))
	f.restart()
	f.at(due.Add(2 * time.Second))
	if calls := f.trig.take(); len(calls) != 1 || !calls[0].at.Equal(due) {
		t.Fatalf("pending trigger lost or repeated: %+v", calls)
	}
}

func TestTransientQueueFailureRetriesWithBackoff(t *testing.T) {
	f := newFixture(t, utc(2026, 12, 19, 10, 0, 30))
	f.workflow("m", "* * * * *", `"timezone":"UTC"`)
	f.at(f.now)
	due := utc(2026, 12, 19, 10, 1, 0)
	f.trig.err = i18n.E("queue_full")
	f.at(due)
	f.trig.err = nil
	if len(f.at(due.Add(time.Second))) != 0 {
		t.Fatal("retried too early")
	}
	f.at(due.Add(10 * time.Second))
	if calls := f.trig.take(); len(calls) != 1 || !calls[0].at.Equal(due) {
		t.Fatalf("should retry the original time: %+v", calls)
	}
}
