package engine

import (
	"context"
	"sort"
	"sync"
	"time"

	"flowforge/internal/i18n"
	"flowforge/internal/store"
	"flowforge/internal/workflow"
)

// Config 是 Manager 的配置。
type Config struct {
	MaxActiveRuns int             // 同时执行的运行数上限，超出的排队
	MaxQueuedRuns int             // 排队上限，超出后拒绝新的触发
	LogMaxBytes   int64           // 单个任务日志的大小上限
	Retention     store.Retention // 保留策略
	KillGrace     time.Duration
	Lang          i18n.Lang
	Logf          func(format string, args ...any) // 运行期的告警输出
}

// Manager 管理运行的生命周期：触发、并发策略、排队、取消、重试失败任务、崩溃恢复和保留策略。
type Manager struct {
	cfg   Config
	store *store.Store
	reg   *workflow.Registry
	exec  *Executor
	bus   *Bus

	mu     sync.Mutex
	active map[string]*activeRun
	queue  []*pendingRun
	closed bool
	wg     sync.WaitGroup
}

type activeRun struct {
	workflowID string
	cancel     context.CancelCauseFunc
}

type pendingRun struct {
	run *store.Run
	def *workflow.Workflow
}

// NewManager 创建 Manager。
func NewManager(st *store.Store, reg *workflow.Registry, bus *Bus, cfg Config) *Manager {
	if cfg.MaxActiveRuns <= 0 {
		cfg.MaxActiveRuns = 32
	}
	if cfg.MaxQueuedRuns <= 0 {
		cfg.MaxQueuedRuns = 1000
	}
	if cfg.LogMaxBytes <= 0 {
		cfg.LogMaxBytes = store.DefaultLogMaxBytes
	}
	if cfg.Logf == nil {
		cfg.Logf = func(string, ...any) {}
	}
	return &Manager{
		cfg: cfg, store: st, reg: reg, bus: bus,
		exec:   &Executor{KillGrace: cfg.KillGrace, Lang: cfg.Lang},
		active: map[string]*activeRun{},
	}
}

// Bus 返回事件总线。
func (m *Manager) Bus() *Bus { return m.bus }

// Counts 返回正在执行和排队中的运行数。
func (m *Manager) Counts() (active, queued int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.active), len(m.queue)
}

// Recover 在启动时处理上次进程退出时尚未结束的运行：清理遗留的进程组，并把记录标记为 interrupted。
// 返回被标记的运行数和被清理的进程组数。
func (m *Manager) Recover() (runs, groups int) {
	wanted := map[int]string{}
	var stale []*store.Run
	for _, r := range m.store.All() {
		if store.RunFinished(r.Status) {
			continue
		}
		stale = append(stale, r)
		for _, t := range r.Tasks {
			if t.PGID > 1 && !store.TaskFinished(t.Status) {
				wanted[t.PGID] = r.ID
			}
		}
	}
	groups = killOrphanGroups(wanted)
	now := time.Now().UTC()
	for _, snapshot := range stale {
		run := snapshot.Clone()
		for i := range run.Tasks {
			t := &run.Tasks[i]
			switch {
			case t.Status == store.TaskPending:
				t.Status, t.SkipReason = store.TaskSkipped, store.SkipInterrupted
			case !store.TaskFinished(t.Status):
				t.Status = store.TaskInterrupted
				t.FinishedAt = &now
				t.NextRetryAt = nil
				t.LogSize = m.store.LogSize(run, t.ID)
			}
			t.PGID = 0
		}
		run.Status = store.RunInterrupted
		run.FinishedAt = &now
		run.Error = i18n.E("run_interrupted")
		run.Seq++
		if _, err := m.store.SaveRun(run, store.SaveSync); err != nil {
			m.cfg.Logf("recover %s: %v", run.ID, err)
		}
	}
	return len(stale), groups
}

// Trigger 触发指定工作流的一次运行。
func (m *Manager) Trigger(workflowID string, overrides map[string]string, trigger string, scheduledAt *time.Time) (*store.Run, error) {
	def, ok := m.reg.Get(workflowID)
	if !ok {
		return nil, i18n.E("workflow_not_found", "id", workflowID)
	}
	params, err := def.ResolveParams(overrides)
	if err != nil {
		return nil, err
	}
	run := NewRun(def, params, trigger, scheduledAt, time.Now())
	return m.enqueue(run, def)
}

// Retry 基于一次未成功的运行创建新的运行：已经成功的任务沿用原结果，其余任务重新执行。
// 使用原运行保存的定义快照和参数，因此不受之后定义改动的影响。
func (m *Manager) Retry(runID string) (*store.Run, error) {
	orig, ok := m.store.Get(runID)
	if !ok {
		return nil, i18n.E("run_not_found", "id", runID)
	}
	if !store.RunFinished(orig.Status) {
		return nil, i18n.E("run_still_active")
	}
	if orig.Status == store.RunSuccess {
		return nil, i18n.E("run_nothing_to_retry")
	}
	source, err := m.store.Definition(orig)
	if err != nil {
		return nil, i18n.E("run_definition_missing")
	}
	def, issues := workflow.Parse(source)
	if len(issues) > 0 {
		return nil, i18n.E("run_definition_missing")
	}
	def.BaseDir = orig.BaseDir
	params := make(map[string]string, len(orig.Params))
	for k, v := range orig.Params {
		params[k] = v
	}
	run := NewRun(def, params, store.TriggerRetry, orig.ScheduledAt, time.Now())
	run.RetryOf = orig.ID
	for i := range run.Tasks {
		prev := orig.Task(run.Tasks[i].ID)
		if prev != nil && prev.Status == store.TaskSuccess {
			t := &run.Tasks[i]
			t.Status = store.TaskSuccess
			t.Reused = true
			t.Output = prev.Output
			t.Attempt = prev.Attempt
			if prev.ExitCode != nil {
				code := *prev.ExitCode
				t.ExitCode = &code
			}
		}
	}
	return m.enqueue(run, def)
}

func (m *Manager) enqueue(run *store.Run, def *workflow.Workflow) (*store.Run, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, i18n.E("shutting_down")
	}
	if run.ScheduledAt != nil && (run.Trigger == store.TriggerSchedule || run.Trigger == store.TriggerCatchup) {
		if existing, ok := m.store.Scheduled(run.WorkflowID, *run.ScheduledAt); ok {
			m.mu.Unlock()
			return existing, nil
		}
	}
	if def.Concurrency == workflow.ConcurrencySkip && m.busyLocked(def.ID) {
		m.mu.Unlock()
		return nil, i18n.E("run_skipped", "id", def.ID)
	}
	if len(m.queue) >= m.cfg.MaxQueuedRuns {
		m.mu.Unlock()
		return nil, i18n.E("queue_full", "max", itoa(m.cfg.MaxQueuedRuns))
	}
	// 在锁内创建记录，保证排队顺序与 id 顺序一致，也保证 skip 策略的检查与入队是原子的
	if err := m.store.CreateRun(run, def.Source); err != nil {
		m.mu.Unlock()
		return nil, err
	}
	snapshot, _ := m.store.Get(run.ID)
	m.queue = append(m.queue, &pendingRun{run: run, def: def})
	m.bus.Publish(Event{Type: "run", Run: snapshot})
	m.dispatchLocked()
	m.mu.Unlock()
	if latest, ok := m.store.Get(run.ID); ok {
		snapshot = latest
	}
	return snapshot, nil
}

// busyLocked 报告某个工作流是否有正在执行或排队中的运行。
func (m *Manager) busyLocked(workflowID string) bool {
	for _, a := range m.active {
		if a.workflowID == workflowID {
			return true
		}
	}
	for _, p := range m.queue {
		if p.run.WorkflowID == workflowID {
			return true
		}
	}
	return false
}

// Busy 报告某个工作流是否有正在执行或排队中的运行。
func (m *Manager) Busy(workflowID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.busyLocked(workflowID)
}

// dispatchLocked 按先进先出的顺序启动排队中的运行；allow 以外的策略同一工作流同时只执行一个。
func (m *Manager) dispatchLocked() {
	if m.closed {
		return
	}
	runningWF := map[string]bool{}
	for _, a := range m.active {
		runningWF[a.workflowID] = true
	}
	blocked := map[string]bool{} // 保证同一工作流内的先后顺序
	remaining := m.queue[:0]
	for _, p := range m.queue {
		wf := p.run.WorkflowID
		exclusive := p.def.Concurrency != workflow.ConcurrencyAllow
		if len(m.active) >= m.cfg.MaxActiveRuns || blocked[wf] || (exclusive && runningWF[wf]) {
			if exclusive {
				blocked[wf] = true
			}
			remaining = append(remaining, p)
			continue
		}
		runningWF[wf] = true
		m.startLocked(p)
	}
	for i := len(remaining); i < len(m.queue); i++ {
		m.queue[i] = nil
	}
	m.queue = remaining
}

func (m *Manager) startLocked(p *pendingRun) {
	ctx, cancel := context.WithCancelCause(context.Background())
	m.active[p.run.ID] = &activeRun{workflowID: p.run.WorkflowID, cancel: cancel}
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer cancel(nil)
		notice := "\n[flowforge] " + i18n.T(m.cfg.Lang, "log.truncated", i18n.P{"max": formatBytes(m.cfg.LogMaxBytes)}) + "\n"
		hooks := Hooks{
			OpenLog: func(taskID string) LogSink {
				return m.store.OpenLog(p.run, taskID, m.cfg.LogMaxBytes, notice)
			},
			Changed: m.changed,
		}
		m.exec.Execute(ctx, p.def, p.run, hooks)
		m.mu.Lock()
		delete(m.active, p.run.ID)
		m.dispatchLocked()
		m.mu.Unlock()
		m.prune()
	}()
}

// changed 把运行的最新状态写入仓库并广播。
func (m *Manager) changed(run *store.Run, mode store.SaveMode) {
	snapshot, err := m.store.SaveRun(run, mode)
	if err != nil {
		m.cfg.Logf("save run %s: %v", run.ID, err)
	}
	if snapshot != nil {
		m.bus.Publish(Event{Type: "run", Run: snapshot})
	}
}

func (m *Manager) prune() {
	if deleted := m.store.Prune(m.cfg.Retention, time.Now()); len(deleted) > 0 {
		m.bus.Publish(Event{Type: "workflows"})
	}
}

// Prune 立即执行一次保留策略，返回删除的运行数。
func (m *Manager) Prune() int {
	deleted := m.store.Prune(m.cfg.Retention, time.Now())
	return len(deleted)
}

// Cancel 取消一次运行：排队中的直接标记为已取消；执行中的终止全部任务进程（异步完成）。
func (m *Manager) Cancel(runID string) error {
	m.mu.Lock()
	if a, ok := m.active[runID]; ok {
		a.cancel(ErrCancelled)
		m.mu.Unlock()
		return nil
	}
	for i, p := range m.queue {
		if p.run.ID != runID {
			continue
		}
		m.queue = append(m.queue[:i], m.queue[i+1:]...)
		m.finishUnstarted(p.run, store.RunCancelled, store.TaskCancelled, "")
		m.mu.Unlock()
		return nil
	}
	m.mu.Unlock()
	if _, ok := m.store.Get(runID); !ok {
		return i18n.E("run_not_found", "id", runID)
	}
	return i18n.E("run_not_active")
}

// finishUnstarted 结束一个从未开始执行的运行。
func (m *Manager) finishUnstarted(run *store.Run, status, taskStatus, skipReason string) {
	now := time.Now().UTC()
	run.Status = status
	run.FinishedAt = &now
	for i := range run.Tasks {
		if run.Tasks[i].Status == store.TaskPending {
			run.Tasks[i].Status = taskStatus
			run.Tasks[i].SkipReason = skipReason
		}
	}
	run.Seq++
	m.changed(run, store.SaveSync)
}

// Shutdown 停止接收新的触发，等待执行中的运行结束；ctx 到期后中断仍在执行的运行（终止其进程组）。
func (m *Manager) Shutdown(ctx context.Context) {
	m.mu.Lock()
	m.closed = true
	queued := m.queue
	m.queue = nil
	for _, p := range queued {
		m.finishUnstarted(p.run, store.RunInterrupted, store.TaskSkipped, store.SkipInterrupted)
	}
	m.mu.Unlock()

	done := make(chan struct{})
	go func() { m.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-ctx.Done():
		m.mu.Lock()
		for _, a := range m.active {
			a.cancel(ErrShutdown)
		}
		m.mu.Unlock()
		<-done
	}
	m.exec.Close()
}

// ActiveIDs 返回正在执行的运行 id（已排序），供测试和诊断使用。
func (m *Manager) ActiveIDs() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	ids := make([]string, 0, len(m.active))
	for id := range m.active {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

func itoa(n int) string {
	return formatInt(int64(n))
}
