// Package scheduler 按 cron 表达式触发工作流。
//
// 每个工作流有一个“游标”：最近一次已处理的调度时刻（首次见到时为当前时间）。每次 Tick 检查游标之后、
// 当前时间之前是否有应触发的时刻：
//   - 准点（误差在 MisfireGrace 内）：正常触发一次，标记为 schedule；
//   - 已经晚了（服务停机、暂停之外的卡顿、时钟向前跳变）：无论错过多少次都只补跑最近的一次，标记为 catchup；
//     工作流设置 "catchup": false 或全局关闭补跑时则完全不补；
//   - 时钟向后跳变：游标在未来，等时间追上游标后再继续，已触发过的时刻不会重复触发；
//     但如果回退超过 MaxBackwardJump，认为之前的时钟是错的，游标重置为当前时间。
package scheduler

import (
	"context"
	"errors"
	"os"
	"sort"
	"sync"
	"time"

	"flowforge/internal/cron"
	"flowforge/internal/i18n"
	"flowforge/internal/store"
	"flowforge/internal/workflow"
)

const (
	stateFile = "scheduler.json"
	// DefaultMisfireGrace 是判定“准点”的容差。
	DefaultMisfireGrace = 60 * time.Second
	// MaxBackwardJump 是容忍的时钟回退幅度。
	MaxBackwardJump = 2 * time.Hour
	maxCountSteps   = 10000
)

// Triggerer 是调度器触发运行所需的接口（由 engine.Manager 实现）。
type Triggerer interface {
	Trigger(workflowID string, overrides map[string]string, trigger string, scheduledAt *time.Time) (*store.Run, error)
}

// StateStore 持久化调度器状态（由 store.Store 实现）。
type StateStore interface {
	ReadJSON(name string, v any) error
	WriteJSON(name string, v any) error
}

// Options 是调度器的可选配置。
type Options struct {
	Now          func() time.Time
	MisfireGrace time.Duration
	Catchup      bool // 全局是否允许补跑
	Logf         func(format string, args ...any)
	OnChange     func() // 暂停状态变化时调用
}

type cursor struct {
	Pending string    `json:"pending,omitempty"` // 先持久化计划时刻和触发方式，入队确认后再清除
	retryAt time.Time // 仅在当前进程内退避，重启时立即重试
	Key     string    `json:"key"` // 表达式 + 时区；变了就重置游标
	At      time.Time `json:"at"`
}

type state struct {
	Paused  map[string]bool   `json:"paused"`
	Cursors map[string]cursor `json:"cursors"`
}

// Scheduler 是 cron 调度器。
type Scheduler struct {
	reg   *workflow.Registry
	mgr   Triggerer
	store StateStore
	opts  Options

	tickMu      sync.Mutex // 同一时刻只有一轮调度可以尝试入队
	mu          sync.Mutex
	state       state
	dirty       bool
	saveFailing bool // 上一次保存失败了；只在状态变化时记日志，避免磁盘写满时每秒刷屏
}

// Fired 描述一次 Tick 中的触发决定（供测试与日志使用）。
type Fired struct {
	WorkflowID  string
	ScheduledAt time.Time
	Kind        string // schedule / catchup
	Missed      int    // 游标之后累计到期的次数
	Skipped     string // 非空表示没有真正触发：catchup_disabled / 触发返回的错误码
}

// New 创建调度器并载入持久化的状态；状态文件损坏时从空状态开始（不会因此补跑）。
func New(reg *workflow.Registry, mgr Triggerer, st StateStore, opts Options) *Scheduler {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.MisfireGrace <= 0 {
		opts.MisfireGrace = DefaultMisfireGrace
	}
	if opts.Logf == nil {
		opts.Logf = func(string, ...any) {}
	}
	s := &Scheduler{reg: reg, mgr: mgr, store: st, opts: opts}
	if err := st.ReadJSON(stateFile, &s.state); err != nil && !errors.Is(err, os.ErrNotExist) {
		opts.Logf("scheduler state unreadable, starting fresh: %v", err)
		s.state = state{}
	}
	if s.state.Paused == nil {
		s.state.Paused = map[string]bool{}
	}
	if s.state.Cursors == nil {
		s.state.Cursors = map[string]cursor{}
	}
	return s
}

// Run 每秒检查一次，直到 ctx 结束。
func (s *Scheduler) Run(ctx context.Context) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.Tick(s.opts.Now())
		}
	}
}

func location(w *workflow.Workflow) *time.Location {
	loc, err := cron.LoadLocation(w.Timezone)
	if err != nil {
		return time.Local
	}
	return loc
}

// Tick 以 now 为当前时间执行一轮调度检查。
func (s *Scheduler) Tick(now time.Time) []Fired {
	s.tickMu.Lock()
	defer s.tickMu.Unlock()
	var jobs []Fired
	s.mu.Lock()
	present := map[string]bool{}
	for _, w := range s.reg.List() {
		if w.Schedule == "" {
			continue
		}
		present[w.ID] = true
		key := w.Schedule + "|" + w.Timezone
		c, ok := s.state.Cursors[w.ID]
		if !ok || c.Key != key || c.At.IsZero() {
			s.state.Cursors[w.ID] = cursor{Key: key, At: now}
			s.dirty = true
			continue
		}
		if s.state.Paused[w.ID] {
			continue
		}
		if c.Pending != "" {
			if !now.Before(c.retryAt) {
				jobs = append(jobs, Fired{WorkflowID: w.ID, ScheduledAt: c.At, Kind: c.Pending, Missed: 1})
			}
			continue
		}
		if c.At.After(now) {
			if c.At.Sub(now) > MaxBackwardJump {
				s.opts.Logf("clock moved back by %s; resetting schedule cursor of %s", c.At.Sub(now).Round(time.Second), w.ID)
				s.state.Cursors[w.ID] = cursor{Key: key, At: now}
				s.dirty = true
			}
			continue
		}
		sched, err := cron.Parse(w.Schedule)
		if err != nil {
			continue // 定义加载时已校验，这里只是防御
		}
		loc := location(w)
		first, ok := sched.Next(c.At, loc)
		if !ok || first.After(now) {
			continue
		}
		last, missed := first, 1
		for missed < maxCountSteps {
			next, ok := sched.Next(last, loc)
			if !ok || next.After(now) {
				break
			}
			last = next
			missed++
		}
		if missed >= maxCountSteps {
			// 积压极多（高频任务长期停机）：直接从最近 24 小时里找最后一次
			from := now.Add(-24 * time.Hour)
			if from.Before(last) {
				from = last
			}
			for {
				next, ok := sched.Next(from, loc)
				if !ok || next.After(now) {
					break
				}
				from, last = next, next
			}
		}
		c = cursor{Key: key, At: last}
		s.dirty = true
		f := Fired{WorkflowID: w.ID, ScheduledAt: last, Kind: store.TriggerSchedule, Missed: missed}
		if now.Sub(last) > s.opts.MisfireGrace {
			f.Kind = store.TriggerCatchup
			if !s.opts.Catchup || !w.Catchup {
				f.Skipped = "catchup_disabled"
			}
		}
		if f.Skipped == "" {
			c.Pending = f.Kind
		}
		s.state.Cursors[w.ID] = c
		jobs = append(jobs, f)
	}
	for id := range s.state.Cursors {
		if !present[id] {
			delete(s.state.Cursors, id)
			s.dirty = true
		}
	}
	s.saveLocked()
	s.mu.Unlock()

	out := make([]Fired, 0, len(jobs))
	for _, f := range jobs {
		if f.Skipped == "" {
			at := f.ScheduledAt
			if _, err := s.mgr.Trigger(f.WorkflowID, nil, f.Kind, &at); err != nil {
				f.Skipped = i18n.Code(err)
				s.opts.Logf("schedule %s at %s not started: %v", f.WorkflowID, at.Format(time.RFC3339), err)
			}
			s.mu.Lock()
			c, ok := s.state.Cursors[f.WorkflowID]
			if ok && c.At.Equal(at) && c.Pending == f.Kind {
				switch f.Skipped {
				case "storage_error", "queue_full", "shutting_down":
					c.retryAt = now.Add(10 * time.Second)
				default:
					// 入队成功或按工作流策略跳过，均已处理完毕。
					c.Pending = ""
					c.retryAt = time.Time{}
					s.dirty = true
				}
				s.state.Cursors[f.WorkflowID] = c
			}
			s.mu.Unlock()
		} else {
			s.opts.Logf("schedule %s: %d missed run(s) up to %s not replayed (catch-up disabled)", f.WorkflowID, f.Missed, f.ScheduledAt.Format(time.RFC3339))
		}
		out = append(out, f)
	}
	if len(jobs) != 0 {
		s.Flush()
	}
	return out
}

func (s *Scheduler) saveLocked() {
	if !s.dirty {
		return
	}
	if err := s.store.WriteJSON(stateFile, &s.state); err != nil {
		if !s.saveFailing {
			s.saveFailing = true
			s.opts.Logf("save scheduler state failed (will keep retrying quietly): %v", err)
		}
		return // 保持 dirty，下一轮重试
	}
	if s.saveFailing {
		s.saveFailing = false
		s.opts.Logf("scheduler state saved again")
	}
	s.dirty = false
}

// Flush 立即保存状态（停机前调用）。
func (s *Scheduler) Flush() {
	s.mu.Lock()
	s.saveLocked()
	s.mu.Unlock()
}

// SetPaused 暂停或恢复一个工作流的定时调度。恢复时游标重置为当前时间：暂停期间错过的调度不会补跑。
func (s *Scheduler) SetPaused(workflowID string, paused bool) {
	s.mu.Lock()
	if paused {
		s.state.Paused[workflowID] = true
	} else {
		delete(s.state.Paused, workflowID)
		if c, ok := s.state.Cursors[workflowID]; ok {
			c = cursor{Key: c.Key, At: s.opts.Now()}
			s.state.Cursors[workflowID] = c
		}
	}
	s.dirty = true
	s.saveLocked()
	s.mu.Unlock()
	if s.opts.OnChange != nil {
		s.opts.OnChange()
	}
}

// Paused 报告工作流是否被暂停。
func (s *Scheduler) Paused(workflowID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state.Paused[workflowID]
}

// PausedIDs 返回全部被暂停的工作流 id。
func (s *Scheduler) PausedIDs() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	ids := make([]string, 0, len(s.state.Paused))
	for id := range s.state.Paused {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// NextRuns 预览工作流接下来的 n 次调度时间（按工作流时区）；没有定时或已暂停时返回空。
func (s *Scheduler) NextRuns(w *workflow.Workflow, n int) []time.Time {
	if w.Schedule == "" || s.Paused(w.ID) {
		return nil
	}
	sched, err := cron.Parse(w.Schedule)
	if err != nil {
		return nil
	}
	return sched.NextN(s.opts.Now(), location(w), n)
}
