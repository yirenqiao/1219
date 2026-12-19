package store

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"flowforge/internal/i18n"
)

func open(t *testing.T, dir string) *Store {
	t.Helper()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func newRun(wf string, created time.Time) *Run {
	return &Run{
		WorkflowID: wf, WorkflowName: "名称 " + wf, Status: RunQueued, Trigger: TriggerManual, CreatedAt: created,
		Params: map[string]string{"k": "v"},
		Tasks:  []TaskState{{ID: "a", Type: "shell", Status: TaskPending, MaxAttempts: 1}, {ID: "b", Type: "shell", Status: TaskPending, DependsOn: []string{"a"}, MaxAttempts: 1}},
	}
}

func create(t *testing.T, s *Store, wf string, created time.Time, status string) *Run {
	t.Helper()
	run := newRun(wf, created)
	if err := s.CreateRun(run, []byte(`{"id":"`+wf+`"}`)); err != nil {
		t.Fatal(err)
	}
	if status != RunQueued {
		run.Status = status
		if RunFinished(status) {
			fin := created.Add(time.Second)
			run.FinishedAt = &fin
		}
		if _, err := s.SaveRun(run, SaveSync); err != nil {
			t.Fatal(err)
		}
	}
	return run
}

func TestCreateSaveReload(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	now := time.Now().UTC().Truncate(time.Millisecond)
	run := create(t, s, "etl", now, RunQueued)
	if !strings.HasPrefix(run.ID, now.Format("20060102T150405")+"-") {
		t.Errorf("运行 id 应以时间开头: %s", run.ID)
	}
	code := 3
	started := now.Add(time.Second)
	run.Status = RunFailed
	run.StartedAt = &started
	run.Error = i18n.E("run_timeout", "timeout", "5s")
	run.Tasks[0].Status = TaskFailed
	run.Tasks[0].ExitCode = &code
	run.Tasks[0].Error = i18n.E("task_exit_code", "code", "3")
	run.Tasks[0].Output = "输出 <b>x</b>"
	snapshot, err := s.SaveRun(run, SaveSync)
	if err != nil {
		t.Fatal(err)
	}
	// 快照与调用方的对象互不影响
	run.Tasks[0].Output = "mutated"
	run.Params["k"] = "mutated"
	*run.Tasks[0].ExitCode = 99
	run.Error.Params["timeout"] = "mutated"
	got, _ := s.Get(run.ID)
	if got != snapshot || got.Tasks[0].Output != "输出 <b>x</b>" || got.Params["k"] != "v" || *got.Tasks[0].ExitCode != 3 || got.Error.Params["timeout"] != "5s" {
		t.Errorf("快照被外部修改影响: %+v", got)
	}
	def, err := s.Definition(got)
	if err != nil || string(def) != `{"id":"etl"}` {
		t.Errorf("定义快照: %q %v", def, err)
	}
	// 文件权限：目录 0700，文件 0600
	info, _ := os.Stat(filepath.Join(dir, "runs", "etl", run.ID))
	fileInfo, _ := os.Stat(filepath.Join(dir, "runs", "etl", run.ID, "run.json"))
	if info.Mode().Perm() != 0o700 || fileInfo.Mode().Perm() != 0o600 {
		t.Errorf("权限过宽: %v %v", info.Mode(), fileInfo.Mode())
	}
	s.Close()
	// 重启后历史仍在
	s2 := open(t, dir)
	again, ok := s2.Get(run.ID)
	if !ok || again.Status != RunFailed || again.Tasks[0].Error.Code != "task_exit_code" || !again.StartedAt.Equal(started) || again.Tasks[1].DependsOn[0] != "a" {
		t.Errorf("重新加载后的记录不一致: %+v", again)
	}
	if len(s2.Warnings) != 0 {
		t.Errorf("不应有警告: %v", s2.Warnings)
	}
}

func TestLockPreventsSecondOpen(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	if _, err := Open(dir); err != ErrLocked {
		t.Errorf("第二次打开应返回 ErrLocked，实际 %v", err)
	}
	s.Close()
	s2, err := Open(dir)
	if err != nil {
		t.Fatalf("关闭后应能再次打开: %v", err)
	}
	s2.Close()
}

func TestOpenTightensPermissions(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")
	os.Mkdir(dir, 0o755)
	os.WriteFile(filepath.Join(dir, ".tmp-leftover"), []byte("x"), 0o600)
	open(t, dir)
	info, _ := os.Stat(dir)
	if info.Mode().Perm() != 0o700 {
		t.Errorf("数据目录权限应收紧为 0700: %v", info.Mode())
	}
	if _, err := os.Stat(filepath.Join(dir, ".tmp-leftover")); !os.IsNotExist(err) {
		t.Error("遗留的临时文件应被清理")
	}
}

func TestListFilterAndPagination(t *testing.T) {
	s := open(t, t.TempDir())
	base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	var ids []string
	for i := 0; i < 25; i++ {
		wf := "alpha"
		if i%5 == 0 {
			wf = "beta"
		}
		status := RunSuccess
		if i%3 == 0 {
			status = RunFailed
		}
		r := create(t, s, wf, base.Add(time.Duration(i)*time.Minute), status)
		if i%4 == 0 {
			r.Trigger = TriggerSchedule
			s.SaveRun(r, SaveNow)
		}
		ids = append(ids, r.ID)
	}
	all, total := s.List(Filter{})
	if total != 25 || len(all) != 25 || all[0].ID != ids[24] || all[24].ID != ids[0] {
		t.Fatalf("默认应按创建时间倒序返回全部: total=%d first=%s", total, all[0].ID)
	}
	page, total := s.List(Filter{Limit: 10, Offset: 20})
	if total != 25 || len(page) != 5 || page[0].ID != ids[4] {
		t.Errorf("分页: total=%d len=%d", total, len(page))
	}
	if page, _ := s.List(Filter{Limit: 10, Offset: 100}); len(page) != 0 {
		t.Error("越界的 offset 应返回空列表")
	}
	if _, total := s.List(Filter{WorkflowID: "beta"}); total != 5 {
		t.Errorf("按工作流筛选: %d", total)
	}
	if _, total := s.List(Filter{Statuses: []string{RunFailed}}); total != 9 {
		t.Errorf("按状态筛选: %d", total)
	}
	if _, total := s.List(Filter{Statuses: []string{RunFailed, RunSuccess}, Trigger: TriggerSchedule}); total != 7 {
		t.Errorf("按触发方式筛选: %d", total)
	}
	if _, total := s.List(Filter{Query: "名称 BETA"}); total != 5 {
		t.Errorf("按名称搜索（不区分大小写）: %d", total)
	}
	if got, total := s.List(Filter{Query: ids[7][5:]}); total != 1 || got[0].ID != ids[7] {
		t.Errorf("按 id 片段搜索: %d", total)
	}
	if _, total := s.List(Filter{WorkflowID: "alpha", Statuses: []string{RunFailed}, Query: "zzz"}); total != 0 {
		t.Error("不匹配时应为 0")
	}
}

func TestCorruptStateFilesAreQuarantined(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	now := time.Now().UTC()
	good := create(t, s, "wf", now, RunSuccess)
	truncated := create(t, s, "wf", now.Add(time.Second), RunSuccess)
	garbage := create(t, s, "wf", now.Add(2*time.Second), RunSuccess)
	empty := create(t, s, "wf", now.Add(3*time.Second), RunSuccess)
	wrongID := create(t, s, "wf", now.Add(4*time.Second), RunSuccess)
	badStatus := create(t, s, "wf", now.Add(5*time.Second), RunSuccess)
	badTask := create(t, s, "wf", now.Add(6*time.Second), RunSuccess)
	missing := create(t, s, "wf", now.Add(7*time.Second), RunSuccess)
	s.Close()

	path := func(r *Run) string { return filepath.Join(dir, "runs", "wf", r.ID, "run.json") }
	data, _ := os.ReadFile(path(truncated))
	os.WriteFile(path(truncated), data[:len(data)/2], 0o600)
	os.WriteFile(path(garbage), []byte("\x00\xff\x13 not json at all"), 0o600)
	os.WriteFile(path(empty), nil, 0o600)
	os.WriteFile(path(wrongID), []byte(strings.Replace(string(data), truncated.ID, "20200101T000000-deadbeef", 1)), 0o600)
	rewrite := func(r *Run, fn func(m map[string]any)) {
		raw, _ := os.ReadFile(path(r))
		var m map[string]any
		json.Unmarshal(raw, &m)
		fn(m)
		out, _ := json.Marshal(m)
		os.WriteFile(path(r), out, 0o600)
	}
	rewrite(badStatus, func(m map[string]any) { m["status"] = "exploded" })
	rewrite(badTask, func(m map[string]any) { m["tasks"].([]any)[0].(map[string]any)["id"] = "../../etc" })
	os.Remove(path(missing))
	// 各种不该出现的目录项
	os.WriteFile(filepath.Join(dir, "runs", "stray-file"), []byte("x"), 0o600)
	os.Mkdir(filepath.Join(dir, "runs", "bad name!"), 0o700)
	os.WriteFile(filepath.Join(dir, "runs", "wf", "stray.txt"), []byte("x"), 0o600)
	os.WriteFile(filepath.Join(dir, "runs", "wf", good.ID, ".tmp-123"), []byte("partial"), 0o600)

	s2 := open(t, dir)
	if len(s2.All()) != 1 {
		t.Fatalf("只有完好的记录应被加载，实际 %d 条", len(s2.All()))
	}
	if _, ok := s2.Get(good.ID); !ok {
		t.Error("完好的记录丢失")
	}
	if len(s2.Warnings) != 7 {
		t.Errorf("应有 7 条警告，实际 %d: %v", len(s2.Warnings), s2.Warnings)
	}
	entries, _ := os.ReadDir(filepath.Join(dir, "runs", "wf"))
	quarantined := 0
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".corrupt-") {
			quarantined++
		}
	}
	if quarantined != 7 {
		t.Errorf("应隔离 7 个目录，实际 %d", quarantined)
	}
	if _, err := os.Stat(filepath.Join(dir, "runs", "wf", good.ID, ".tmp-123")); !os.IsNotExist(err) {
		t.Error("运行目录里的临时文件应被清理")
	}
	s2.Close()
	// 再次启动：隔离目录不会被重复处理
	s3 := open(t, dir)
	if len(s3.Warnings) != 0 || len(s3.All()) != 1 {
		t.Errorf("第二次启动应干净: %v", s3.Warnings)
	}
	// 隔离目录过期后被保留策略清掉
	old := time.Now().Add(-48 * time.Hour)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".corrupt-") {
			os.Chtimes(filepath.Join(dir, "runs", "wf", e.Name()), old, old)
		}
	}
	s3.Prune(Retention{MaxAge: 24 * time.Hour}, time.Now())
	entries, _ = os.ReadDir(filepath.Join(dir, "runs", "wf"))
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".corrupt-") {
			t.Errorf("过期的隔离目录应被删除: %s", e.Name())
		}
	}
}

func TestPruneRetention(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	var a []*Run
	for i := 0; i < 10; i++ {
		a = append(a, create(t, s, "a", now.Add(-time.Duration(10-i)*time.Hour), RunSuccess))
	}
	oldActive := create(t, s, "a", now.Add(-100*time.Hour), RunRunning)
	oldQueued := create(t, s, "a", now.Add(-99*time.Hour), RunQueued)
	b := create(t, s, "b", now.Add(-50*time.Hour), RunFailed)
	fresh := create(t, s, "b", now.Add(-time.Minute), RunSuccess)

	if deleted := s.Prune(Retention{}, now); len(deleted) != 0 {
		t.Error("没有策略时不应删除任何记录")
	}
	deleted := s.Prune(Retention{MaxRuns: 4}, now)
	if len(deleted) != 6 {
		t.Fatalf("每个工作流保留 4 条：应删除 6 条，实际 %d", len(deleted))
	}
	for _, r := range a[:6] {
		if _, ok := s.Get(r.ID); ok {
			t.Errorf("较旧的 %s 应被删除", r.ID)
		}
		if _, err := os.Stat(filepath.Join(dir, "runs", "a", r.ID)); !os.IsNotExist(err) {
			t.Errorf("%s 的目录应被删除", r.ID)
		}
	}
	for _, r := range append(a[6:], oldActive, oldQueued, b, fresh) {
		if _, ok := s.Get(r.ID); !ok {
			t.Errorf("%s 不应被删除", r.ID)
		}
	}
	deleted = s.Prune(Retention{MaxAge: 3 * time.Hour}, now)
	if len(deleted) != 2 { // a 中 4 小时前的那条和 b 中 50 小时前的那条
		t.Errorf("按时间清理应删除 2 条，实际 %v", deleted)
	}
	if _, ok := s.Get(oldActive.ID); !ok {
		t.Error("运行中的记录再旧也不能删")
	}
	if _, ok := s.Get(oldQueued.ID); !ok {
		t.Error("排队中的记录再旧也不能删")
	}
	// 工作流的最后一条记录删除后，空目录也会被清掉
	s.Prune(Retention{MaxAge: time.Second}, now.Add(time.Hour))
	if _, err := os.Stat(filepath.Join(dir, "runs", "b")); !os.IsNotExist(err) {
		t.Error("空的工作流目录应被删除")
	}
	// 被删除的运行之后再保存不会复活
	if snap, err := s.SaveRun(fresh, SaveSync); snap != nil || err != nil {
		t.Errorf("已删除的运行不应被重新写入: %v %v", snap, err)
	}
}

func TestLogWriterCapAndNotes(t *testing.T) {
	s := open(t, t.TempDir())
	run := create(t, s, "wf", time.Now(), RunRunning)
	w := s.OpenLog(run, "a", 100, "\n[truncated]\n")
	w.Note("[note before]\n")
	for i := 0; i < 30; i++ {
		if n, err := w.Write([]byte("0123456789")); n != 10 || err != nil {
			t.Fatalf("Write 必须总是报告成功: %d %v", n, err)
		}
	}
	w.Note("[note after]\n")
	if !w.Truncated() {
		t.Error("应标记为已截断")
	}
	w.Close()
	w.Write([]byte("after close")) // 关闭后写入不应 panic
	w.Note("x")
	data, start, size, err := s.ReadLog(run, "a", 0, 1<<20)
	if err != nil || start != 0 || size != int64(len(data)) {
		t.Fatal(err, start, size)
	}
	text := string(data)
	if !strings.HasPrefix(text, "[note before]\n0123456789") || !strings.HasSuffix(text, "\n[truncated]\n[note after]\n") || strings.Count(text, "[truncated]") != 1 {
		t.Errorf("日志内容不符合预期: %q", text)
	}
	if body := strings.Count(text, "0123456789"); body > 10 {
		t.Errorf("正文超过上限: %d 段", body)
	}
	// 追加打开：大小从现有文件继续计
	w2 := s.OpenLog(run, "a", 1000, "")
	if w2.Size() != size {
		t.Errorf("追加打开后的大小 = %d，期望 %d", w2.Size(), size)
	}
	w2.Close()
}

func TestReadLogRanges(t *testing.T) {
	s := open(t, t.TempDir())
	run := create(t, s, "wf", time.Now(), RunRunning)
	if data, start, size, err := s.ReadLog(run, "a", 0, 100); err != nil || data != nil || start != 0 || size != 0 {
		t.Errorf("还没有日志文件时应返回空: %v %d %d %v", data, start, size, err)
	}
	w := s.OpenLog(run, "a", 0, "")
	w.Write([]byte("0123456789abcdefghij"))
	w.Close()
	cases := []struct {
		offset, limit int64
		want          string
		start         int64
	}{
		{0, 5, "01234", 0}, {5, 5, "56789", 5}, {15, 100, "fghij", 15}, {20, 10, "", 20}, {999, 10, "", 20},
		{-5, 100, "fghij", 15}, {-5, 2, "fg", 15}, {-999, 3, "012", 0}, {0, 0, "0123456789abcdefghij", 0},
	}
	for _, c := range cases {
		data, start, size, err := s.ReadLog(run, "a", c.offset, c.limit)
		if err != nil || string(data) != c.want || start != c.start || size != 20 {
			t.Errorf("ReadLog(%d, %d) = %q start=%d size=%d err=%v", c.offset, c.limit, data, start, size, err)
		}
	}
	for _, bad := range []string{"../a", "a/b", "", "..", "a.log"} {
		if _, _, _, err := s.ReadLog(run, bad, 0, 10); err == nil {
			t.Errorf("任务名 %q 应被拒绝", bad)
		}
		if s.LogSize(run, bad) != 0 {
			t.Errorf("LogSize(%q) 应为 0", bad)
		}
		if f, _, err := s.OpenLogFile(run, bad); err == nil || f != nil {
			t.Errorf("OpenLogFile(%q) 应被拒绝", bad)
		}
		if w := s.OpenLog(run, bad, 0, ""); w.f != nil {
			t.Errorf("OpenLog(%q) 不应创建文件", bad)
		}
	}
	if s.LogSize(run, "a") != 20 || s.LogSize(run, "none") != 0 {
		t.Error("LogSize 不正确")
	}
}

// 磁盘写满（用 /dev/full 模拟）和目录消失时：不 panic，任务照常进行，错误可见。
func TestStorageFailuresAreSurvivable(t *testing.T) {
	if _, err := os.Stat("/dev/full"); err != nil {
		t.Skip("没有 /dev/full")
	}
	dir := t.TempDir()
	s := open(t, dir)
	run := create(t, s, "wf", time.Now(), RunRunning)
	if ok, _, _ := s.Health(); !ok {
		t.Fatal("初始状态应健康")
	}
	logPath := filepath.Join(dir, "runs", "wf", run.ID, "logs", "a.log")
	if err := os.Symlink("/dev/full", logPath); err != nil {
		t.Fatal(err)
	}
	w := s.OpenLog(run, "a", 0, "")
	for i := 0; i < 3; i++ {
		if n, err := w.Write([]byte("data that cannot be stored")); n != 26 || err != nil {
			t.Fatalf("磁盘满时 Write 仍应报告成功以免阻塞任务: %d %v", n, err)
		}
	}
	w.Note("note")
	w.Close()
	if ok, msg, _ := s.Health(); ok || !strings.Contains(msg, "no space") {
		t.Errorf("磁盘满应反映在 Health 中: %v %q", ok, msg)
	}
	// 运行目录被外部删除：保存返回错误，但内存中的状态照常更新
	os.RemoveAll(filepath.Join(dir, "runs", "wf", run.ID))
	run.Status = RunSuccess
	snap, err := s.SaveRun(run, SaveSync)
	if err == nil || i18n.Code(err) != "storage_error" || snap == nil || snap.Status != RunSuccess {
		t.Errorf("SaveRun 应返回 storage_error 并仍更新内存: %v %v", snap, err)
	}
	if got, _ := s.Get(run.ID); got.Status != RunSuccess {
		t.Error("内存索引应反映最新状态")
	}
	w2 := s.OpenLog(run, "b", 0, "")
	w2.Write([]byte("x"))
	w2.Close()
	// runs 目录变成不可创建的位置：CreateRun 返回错误而不是 panic
	os.RemoveAll(filepath.Join(dir, "runs"))
	os.WriteFile(filepath.Join(dir, "runs"), []byte("not a dir"), 0o600)
	if err := s.CreateRun(newRun("wf2", time.Now()), []byte("{}")); err == nil || i18n.Code(err) != "storage_error" {
		t.Errorf("CreateRun 应返回 storage_error: %v", err)
	}
	if err := s.CreateRun(newRun("../evil", time.Now()), []byte("{}")); err == nil {
		t.Error("非法的工作流 id 应被拒绝")
	}
}

func TestStateJSON(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	var v map[string]int
	if err := s.ReadJSON("state.json", &v); !os.IsNotExist(err) {
		t.Errorf("文件不存在时应返回 ErrNotExist: %v", err)
	}
	if err := s.WriteJSON("state.json", map[string]int{"a": 1}); err != nil {
		t.Fatal(err)
	}
	if err := s.ReadJSON("state.json", &v); err != nil || v["a"] != 1 {
		t.Errorf("读回: %v %v", v, err)
	}
	os.WriteFile(filepath.Join(dir, "state.json"), []byte("{broken"), 0o600)
	if err := s.ReadJSON("state.json", &v); err == nil {
		t.Error("损坏的文件应返回错误")
	}
}

// 并发保存与读取：读者永远只会看到完整的 JSON。
func TestConcurrentSaveIsAtomic(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	run := create(t, s, "wf", time.Now(), RunRunning)
	path := filepath.Join(dir, "runs", "wf", run.ID, "run.json")
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			data, err := os.ReadFile(path)
			if err != nil {
				t.Errorf("读取失败: %v", err)
				return
			}
			var r Run
			if err := json.Unmarshal(data, &r); err != nil {
				t.Errorf("读到了不完整的文件: %v", err)
				return
			}
		}
	}()
	for i := 0; i < 300; i++ {
		run.Seq = int64(i)
		run.Tasks[0].Output = strings.Repeat("x", i*10)
		mode := SaveMode(i % 3)
		if _, err := s.SaveRun(run, mode); err != nil {
			t.Fatal(err)
		}
	}
	close(stop)
	wg.Wait()
	if entries, _ := os.ReadDir(filepath.Dir(path)); len(entries) != 3 {
		var names []string
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Errorf("不应残留临时文件: %v", names)
	}
}

func TestRunIDsUniqueAndSortable(t *testing.T) {
	s := open(t, t.TempDir())
	now := time.Now()
	seen := map[string]bool{}
	var wg sync.WaitGroup
	var mu sync.Mutex
	for i := 0; i < 200; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			run := newRun("wf", now)
			if err := s.CreateRun(run, []byte("{}")); err != nil {
				t.Error(err)
				return
			}
			mu.Lock()
			if seen[run.ID] {
				t.Errorf("运行 id 重复: %s", run.ID)
			}
			seen[run.ID] = true
			mu.Unlock()
		}()
	}
	wg.Wait()
	if len(s.All()) != 200 {
		t.Errorf("应有 200 条记录: %d", len(s.All()))
	}
	if a, b := NewRunID(now), NewRunID(now.Add(time.Second)); a >= b {
		t.Errorf("id 应按时间排序: %s %s", a, b)
	}
	_ = fmt.Sprint
}

// 回归：高频的 SaveLazy 会被合并成少量写入，但最终状态一定落盘；SaveNow / SaveSync 立即可见。
func TestLazySavesAreCoalescedAndFlushed(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	run := create(t, s, "wf", time.Now(), RunRunning)
	path := filepath.Join(dir, "runs", "wf", run.ID, "run.json")
	onDisk := func() Run {
		var r Run
		data, _ := os.ReadFile(path)
		json.Unmarshal(data, &r)
		return r
	}
	for i := 1; i <= 200; i++ {
		run.Seq = int64(i)
		if snap, err := s.SaveRun(run, SaveLazy); err != nil || snap.Seq != int64(i) {
			t.Fatal(err)
		}
		if got, _ := s.Get(run.ID); got.Seq != int64(i) {
			t.Fatal("内存索引必须立即更新")
		}
	}
	if onDisk().Seq == 200 {
		t.Log("200 次更新在一个时间窗口内全部写完（机器很快），合并未被观察到")
	}
	deadline := time.Now().Add(2 * time.Second)
	for onDisk().Seq != 200 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if onDisk().Seq != 200 {
		t.Fatalf("延迟的更新最终必须写入磁盘: %d", onDisk().Seq)
	}
	run.Seq = 201
	s.SaveRun(run, SaveLazy)
	run.Seq = 202
	s.SaveRun(run, SaveNow)
	if onDisk().Seq != 202 {
		t.Error("SaveNow 必须立即写入")
	}
	time.Sleep(2 * lazyWriteInterval)
	if onDisk().Seq != 202 {
		t.Error("过期的延迟写入不能覆盖更新的内容")
	}
	// Close 会把还没写的延迟更新写完
	run.Seq = 203
	s.SaveRun(run, SaveNow)
	run.Seq = 204
	s.SaveRun(run, SaveLazy)
	s.Close()
	if onDisk().Seq != 204 {
		t.Errorf("Close 应写完延迟的更新: %d", onDisk().Seq)
	}
	// 删除后，挂起的延迟写入不会把目录写回来
	s2 := open(t, dir)
	r2, _ := s2.Get(run.ID)
	live := r2.Clone()
	live.Status = RunSuccess
	s2.SaveRun(live, SaveNow)
	live.Seq = 300
	s2.SaveRun(live, SaveLazy)
	s2.Delete(live.ID)
	time.Sleep(3 * lazyWriteInterval)
	if _, err := os.Stat(filepath.Dir(path)); !os.IsNotExist(err) {
		t.Error("已删除的运行被延迟写入复活了")
	}
}
