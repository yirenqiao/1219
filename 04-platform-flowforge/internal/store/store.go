package store

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"flowforge/internal/i18n"
	"flowforge/internal/workflow"
)

const (
	maxRunFileBytes = 32 << 20
	runFile         = "run.json"
	definitionFile  = "definition.json"
)

// SaveMode 决定一次状态更新何时写入磁盘。内存中的索引总是立即更新。
type SaveMode int

const (
	// SaveLazy 允许把短时间内的多次更新合并成一次写入（最多延迟 lazyWriteInterval）。
	// 用于任务开始、结束这类高频变化：进程崩溃时最多丢失这段时间内的变化，重启后这些任务会被标记为中断。
	SaveLazy SaveMode = iota
	// SaveNow 立即写入但不 fsync：能扛住进程崩溃（kill -9），用于记录任务的进程组号。
	SaveNow
	// SaveSync 立即写入并 fsync：能扛住断电，用于运行的开始与结束。
	SaveSync
)

// lazyWriteInterval 是 SaveLazy 合并写入的时间窗口。
const lazyWriteInterval = 25 * time.Millisecond

type writeState struct {
	mu      sync.Mutex
	version int64 // 内存中的版本
	written int64 // 已写入磁盘的版本
	last    time.Time
	timer   *time.Timer
}

// ErrLocked 表示数据目录正被另一个 FlowForge 进程使用。
var ErrLocked = errors.New("data directory is locked by another process")

// Store 是基于文件的运行记录仓库。内存中保留全部运行的不可变快照作为索引，
// 磁盘上的 run.json 是唯一的事实来源；写盘失败时内存状态继续可用，并通过 Health 暴露错误。
type Store struct {
	dir  string
	lock *os.File

	mu        sync.RWMutex
	runs      map[string]*Run
	scheduled map[scheduleKey]string // 由持久化运行记录重建，不含手动重试
	writes    map[string]*writeState // 每个运行的写盘状态

	errMu     sync.Mutex
	lastErr   string
	lastErrAt time.Time

	// Warnings 是启动加载时发现的问题（损坏的记录等），只在 Open 期间写入。
	Warnings []string
}

// Open 打开（必要时创建）数据目录并加载历史运行。
func Open(dir string) (*Store, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(abs, "runs"), 0o700); err != nil {
		return nil, err
	}
	lock, err := os.OpenFile(filepath.Join(abs, ".lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, ErrLocked
	}
	os.Chmod(abs, 0o700) // 目录可能是事先建好的：收紧权限，里面有令牌和任务日志
	removeTempFiles(abs)
	s := &Store{dir: abs, lock: lock, runs: map[string]*Run{}, scheduled: make(map[scheduleKey]string), writes: map[string]*writeState{}}
	s.load()
	return s, nil
}

// Close 写完被延迟的更新并释放目录锁。
func (s *Store) Close() error {
	if s.lock == nil {
		return nil
	}
	s.mu.RLock()
	ids := make([]string, 0, len(s.writes))
	for id := range s.writes {
		ids = append(ids, id)
	}
	s.mu.RUnlock()
	for _, id := range ids {
		s.flush(id)
	}
	err := s.lock.Close()
	s.lock = nil
	return err
}

// Dir 返回数据目录的绝对路径。
func (s *Store) Dir() string { return s.dir }

func (s *Store) runDir(workflowID, runID string) string {
	return filepath.Join(s.dir, "runs", workflowID, runID)
}

// load 扫描 runs 目录。损坏或不一致的记录被改名隔离（.corrupt-*），不会让启动失败。
func (s *Store) load() {
	root := filepath.Join(s.dir, "runs")
	wfDirs, err := os.ReadDir(root)
	if err != nil {
		s.Warnings = append(s.Warnings, "runs: "+err.Error())
		return
	}
	for _, wfDir := range wfDirs {
		if !wfDir.IsDir() || !workflow.ValidID(wfDir.Name()) {
			continue
		}
		runDirs, err := os.ReadDir(filepath.Join(root, wfDir.Name()))
		if err != nil {
			s.Warnings = append(s.Warnings, wfDir.Name()+": "+err.Error())
			continue
		}
		for _, rd := range runDirs {
			if !rd.IsDir() || strings.HasPrefix(rd.Name(), ".") {
				continue
			}
			dir := filepath.Join(root, wfDir.Name(), rd.Name())
			run, err := readRun(dir, wfDir.Name(), rd.Name())
			if err != nil {
				s.Warnings = append(s.Warnings, fmt.Sprintf("%s/%s: %v", wfDir.Name(), rd.Name(), err))
				quarantine := filepath.Join(root, wfDir.Name(), ".corrupt-"+rd.Name())
				os.RemoveAll(quarantine)
				os.Rename(dir, quarantine) // 失败（如只读文件系统）也无妨，下次启动再试
				continue
			}
			removeTempFiles(dir)
			s.runs[run.ID] = run
			s.indexSchedule(run)
		}
	}
}

func removeTempFiles(dir string) {
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".tmp-") {
			os.Remove(filepath.Join(dir, e.Name()))
		}
	}
}

func readRun(dir, workflowID, runID string) (*Run, error) {
	if !workflow.ValidID(runID) {
		return nil, errors.New("invalid run directory name")
	}
	f, err := os.Open(filepath.Join(dir, runFile))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxRunFileBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxRunFileBytes {
		return nil, errors.New("run.json too large")
	}
	var run Run
	if err := json.Unmarshal(data, &run); err != nil {
		return nil, fmt.Errorf("run.json: %w", err)
	}
	if run.ID != runID || run.WorkflowID != workflowID {
		return nil, errors.New("run.json does not match its directory")
	}
	if !contains(RunStatuses, run.Status) {
		return nil, fmt.Errorf("unknown run status %q", run.Status)
	}
	seen := map[string]bool{}
	for _, t := range run.Tasks {
		if !workflow.ValidID(t.ID) || seen[t.ID] || !contains(TaskStatuses, t.Status) {
			return nil, fmt.Errorf("invalid task state %q", t.ID)
		}
		seen[t.ID] = true
	}
	if run.Params == nil {
		run.Params = map[string]string{}
	}
	return &run, nil
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// NewRunID 生成按时间排序、不可预测的运行 id。
func NewRunID(now time.Time) string {
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err) // 系统随机源不可用时无法安全运行
	}
	return now.UTC().Format("20060102T150405") + "-" + hex.EncodeToString(b[:])
}

// CreateRun 为新的运行分配 id、建立目录并写入初始状态与定义快照。
func (s *Store) CreateRun(run *Run, definition []byte) error {
	if !workflow.ValidID(run.WorkflowID) {
		return i18n.E("bad_id")
	}
	wfDir := filepath.Join(s.dir, "runs", run.WorkflowID)
	if err := os.MkdirAll(wfDir, 0o700); err != nil {
		return s.fail(err)
	}
	var dir string
	for attempt := 0; ; attempt++ {
		run.ID = NewRunID(run.CreatedAt)
		// 运行 id 在所有工作流之间唯一（接口按 id 直接查找运行）
		s.mu.RLock()
		_, taken := s.runs[run.ID]
		s.mu.RUnlock()
		if taken && attempt < 5 {
			continue
		}
		dir = filepath.Join(wfDir, run.ID)
		err := os.Mkdir(dir, 0o700)
		if err == nil {
			break
		}
		if !os.IsExist(err) || attempt >= 5 {
			return s.fail(err)
		}
	}
	if err := os.Mkdir(filepath.Join(dir, "logs"), 0o700); err != nil {
		os.RemoveAll(dir)
		return s.fail(err)
	}
	if err := writeFileAtomic(filepath.Join(dir, definitionFile), definition, true); err != nil {
		os.RemoveAll(dir)
		return s.fail(err)
	}
	if err := s.write(run, true); err != nil {
		os.RemoveAll(dir)
		return err
	}
	s.mu.Lock()
	s.runs[run.ID] = run.Clone()
	s.indexSchedule(run)
	s.mu.Unlock()
	return nil
}

// SaveRun 保存运行的当前状态。内存索引总是立即更新；何时写盘由 mode 决定。
// 写盘失败会返回错误并记录到 Health，但内存状态照常可用。
// 返回写入索引的不可变快照；运行已被删除时返回 nil。
func (s *Store) SaveRun(run *Run, mode SaveMode) (*Run, error) {
	snapshot := run.Clone()
	s.mu.Lock()
	if _, ok := s.runs[run.ID]; !ok {
		s.mu.Unlock()
		return nil, nil // 已被保留策略删除
	}
	ws := s.writes[run.ID]
	if ws == nil {
		ws = &writeState{}
		s.writes[run.ID] = ws
	}
	s.mu.Unlock()
	// 加锁顺序固定为 ws.mu → s.mu（flush 也是如此），同一个运行的写入因此严格串行
	ws.mu.Lock()
	defer ws.mu.Unlock()
	s.mu.Lock()
	if _, ok := s.runs[run.ID]; !ok {
		s.mu.Unlock()
		return nil, nil
	}
	s.runs[run.ID] = snapshot
	s.mu.Unlock()
	ws.version++
	version := ws.version

	if mode == SaveLazy && time.Since(ws.last) < lazyWriteInterval {
		if ws.timer == nil {
			id := run.ID
			ws.timer = time.AfterFunc(lazyWriteInterval, func() { s.flush(id) })
		}
		return snapshot, nil
	}
	if ws.timer != nil {
		ws.timer.Stop()
		ws.timer = nil
	}
	err := s.write(snapshot, mode == SaveSync)
	ws.written, ws.last = version, time.Now()
	return snapshot, err
}

// flush 把被延迟的更新写入磁盘。
func (s *Store) flush(id string) {
	s.mu.RLock()
	ws := s.writes[id]
	s.mu.RUnlock()
	if ws == nil {
		return
	}
	ws.mu.Lock()
	defer ws.mu.Unlock()
	ws.timer = nil
	s.mu.RLock()
	snapshot, ok := s.runs[id]
	version := ws.version
	s.mu.RUnlock()
	if !ok || version == ws.written {
		return
	}
	s.write(snapshot, false)
	ws.written, ws.last = version, time.Now()
}

func (s *Store) write(run *Run, durable bool) error {
	data, err := json.Marshal(run)
	if err != nil {
		return s.fail(err)
	}
	if err := writeFileAtomic(filepath.Join(s.runDir(run.WorkflowID, run.ID), runFile), data, durable); err != nil {
		return s.fail(err)
	}
	return nil
}

// writeFileAtomic 先写临时文件再改名，读者永远不会看到写了一半的内容。
func writeFileAtomic(path string, data []byte, durable bool) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	_, err = tmp.Write(data)
	if err == nil && durable {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(name, path)
	}
	if err != nil {
		os.Remove(name)
	}
	return err
}

func (s *Store) fail(err error) error {
	s.errMu.Lock()
	s.lastErr = err.Error()
	s.lastErrAt = time.Now()
	s.errMu.Unlock()
	return i18n.E("storage_error", "detail", ": "+err.Error())
}

// Health 返回最近一次存储错误（5 分钟内没有新的错误视为已恢复）。
func (s *Store) Health() (ok bool, lastErr string, at time.Time) {
	s.errMu.Lock()
	defer s.errMu.Unlock()
	if s.lastErr == "" || time.Since(s.lastErrAt) > 5*time.Minute {
		return true, "", time.Time{}
	}
	return false, s.lastErr, s.lastErrAt
}

type scheduleKey struct {
	workflowID string
	at         time.Time
}

func (s *Store) indexSchedule(r *Run) {
	if r.ScheduledAt != nil && (r.Trigger == TriggerSchedule || r.Trigger == TriggerCatchup) {
		s.scheduled[scheduleKey{r.WorkflowID, r.ScheduledAt.UTC()}] = r.ID
	}
}

// Scheduled 查找已经落盘的调度，覆盖入队成功后、清除待处理标记前的崩溃窗口。
func (s *Store) Scheduled(workflowID string, at time.Time) (*Run, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	id, ok := s.scheduled[scheduleKey{workflowID, at.UTC()}]
	return s.runs[id], ok
}

// Get 返回运行的快照；调用方不得修改它。
func (s *Store) Get(id string) (*Run, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	r, ok := s.runs[id]
	return r, ok
}

// Definition 返回运行触发时的工作流定义快照。
func (s *Store) Definition(run *Run) ([]byte, error) {
	f, err := os.Open(filepath.Join(s.runDir(run.WorkflowID, run.ID), definitionFile))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, workflow.MaxFileBytes+1))
}

// Filter 是运行列表的筛选条件；零值字段表示不限。
type Filter struct {
	WorkflowID string
	Statuses   []string
	Trigger    string
	Query      string // 匹配运行 id 或工作流名称 / id 的子串（不区分大小写）
	Limit      int
	Offset     int
}

// List 按创建时间倒序返回匹配的运行，以及匹配总数。
func (s *Store) List(f Filter) ([]*Run, int) {
	q := strings.ToLower(f.Query)
	s.mu.RLock()
	matched := make([]*Run, 0, len(s.runs))
	for _, r := range s.runs {
		if f.WorkflowID != "" && r.WorkflowID != f.WorkflowID {
			continue
		}
		if len(f.Statuses) > 0 && !contains(f.Statuses, r.Status) {
			continue
		}
		if f.Trigger != "" && r.Trigger != f.Trigger {
			continue
		}
		if q != "" && !strings.Contains(strings.ToLower(r.ID), q) &&
			!strings.Contains(strings.ToLower(r.WorkflowID), q) &&
			!strings.Contains(strings.ToLower(r.WorkflowName), q) {
			continue
		}
		matched = append(matched, r)
	}
	s.mu.RUnlock()
	sortRuns(matched)
	total := len(matched)
	if f.Offset > 0 {
		if f.Offset >= total {
			return []*Run{}, total
		}
		matched = matched[f.Offset:]
	}
	if f.Limit > 0 && len(matched) > f.Limit {
		matched = matched[:f.Limit]
	}
	return matched, total
}

func sortRuns(runs []*Run) {
	sort.Slice(runs, func(i, j int) bool {
		if !runs[i].CreatedAt.Equal(runs[j].CreatedAt) {
			return runs[i].CreatedAt.After(runs[j].CreatedAt)
		}
		return runs[i].ID > runs[j].ID
	})
}

// All 返回全部运行的快照（顺序不定）。
func (s *Store) All() []*Run {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*Run, 0, len(s.runs))
	for _, r := range s.runs {
		out = append(out, r)
	}
	return out
}

// Delete 删除一次运行的全部文件。
func (s *Store) Delete(id string) error {
	s.mu.Lock()
	run, ok := s.runs[id]
	ws := s.writes[id]
	if ok && run.ScheduledAt != nil {
		key := scheduleKey{run.WorkflowID, run.ScheduledAt.UTC()}
		if s.scheduled[key] == id {
			delete(s.scheduled, key)
		}
	}
	delete(s.runs, id)
	delete(s.writes, id)
	s.mu.Unlock()
	if !ok {
		return nil
	}
	if ws != nil {
		// 等正在进行的写入结束，并取消还没执行的延迟写入，避免删除目录后又被写回
		ws.mu.Lock()
		if ws.timer != nil {
			ws.timer.Stop()
			ws.timer = nil
		}
		ws.mu.Unlock()
	}
	if err := os.RemoveAll(s.runDir(run.WorkflowID, run.ID)); err != nil {
		return s.fail(err)
	}
	os.Remove(filepath.Join(s.dir, "runs", run.WorkflowID)) // 目录空了就顺手删掉，非空时会失败，无妨
	return nil
}

// Retention 是保留策略；零值表示不限。
type Retention struct {
	MaxRuns int           // 每个工作流最多保留的已结束运行数
	MaxAge  time.Duration // 已结束运行的最长保留时间
}

// Prune 按保留策略删除已结束的运行，返回被删除的 id。运行中和排队中的记录永远不会被删。
func (s *Store) Prune(policy Retention, now time.Time) []string {
	if policy.MaxRuns <= 0 && policy.MaxAge <= 0 {
		return nil
	}
	byWorkflow := map[string][]*Run{}
	for _, r := range s.All() {
		if RunFinished(r.Status) {
			byWorkflow[r.WorkflowID] = append(byWorkflow[r.WorkflowID], r)
		}
	}
	var deleted []string
	for _, runs := range byWorkflow {
		sortRuns(runs)
		for i, r := range runs {
			tooMany := policy.MaxRuns > 0 && i >= policy.MaxRuns
			finished := r.CreatedAt
			if r.FinishedAt != nil {
				finished = *r.FinishedAt
			}
			tooOld := policy.MaxAge > 0 && now.Sub(finished) > policy.MaxAge
			if tooMany || tooOld {
				if s.Delete(r.ID) == nil {
					deleted = append(deleted, r.ID)
				}
			}
		}
	}
	if policy.MaxAge > 0 {
		s.pruneQuarantine(now.Add(-policy.MaxAge))
	}
	sort.Strings(deleted)
	return deleted
}

// pruneQuarantine 删除过期的隔离目录（.corrupt-*）。
func (s *Store) pruneQuarantine(before time.Time) {
	root := filepath.Join(s.dir, "runs")
	wfDirs, _ := os.ReadDir(root)
	for _, wfDir := range wfDirs {
		entries, _ := os.ReadDir(filepath.Join(root, wfDir.Name()))
		for _, e := range entries {
			if !strings.HasPrefix(e.Name(), ".corrupt-") {
				continue
			}
			if info, err := e.Info(); err == nil && info.ModTime().Before(before) {
				os.RemoveAll(filepath.Join(root, wfDir.Name(), e.Name()))
			}
		}
	}
}

// ReadJSON 读取数据目录下的一个 JSON 文件；文件不存在时返回 os.ErrNotExist。
func (s *Store) ReadJSON(name string, v any) error {
	f, err := os.Open(filepath.Join(s.dir, name))
	if err != nil {
		return err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxRunFileBytes))
	if err != nil {
		return err
	}
	return json.Unmarshal(data, v)
}

// WriteJSON 原子地写入数据目录下的一个 JSON 文件。
func (s *Store) WriteJSON(name string, v any) error {
	data, err := json.MarshalIndent(v, "", " ")
	if err != nil {
		return err
	}
	if err := writeFileAtomic(filepath.Join(s.dir, name), data, true); err != nil {
		return s.fail(err)
	}
	return nil
}
