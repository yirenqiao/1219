package workflow

import (
	"context"
	"fmt"
	"hash/fnv"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"flowforge/internal/i18n"
)

// MaxFiles 是工作流目录里最多加载的文件数。
const MaxFiles = 1000

// FileError 记录一个加载失败的文件。
type FileError struct {
	File   string // 相对工作流目录的文件名
	Issues Issues
	// KeptPrevious 为 true 表示这个文件之前有过一个有效的版本，它仍然在生效：
	// 编辑时的一个笔误不应该让线上的工作流和它的定时调度凭空消失。
	KeptPrevious bool
}

// Registry 保存当前生效的工作流定义，并在目录内容变化时重新加载。
// 某个文件出错只影响它自己：其他文件照常生效，错误通过 Errors 暴露给界面和接口。
type Registry struct {
	dir string

	mu          sync.RWMutex
	workflows   map[string]*Workflow
	byFile      map[string]*Workflow // 文件名 → 最近一次成功加载的定义
	order       []string
	errors      []FileError
	fingerprint string
	loadedAt    time.Time
	listeners   []func()
}

// NewRegistry 创建注册表并立即加载一次。目录不存在不算致命错误（会作为一条加载错误展示）。
func NewRegistry(dir string) *Registry {
	r := &Registry{dir: dir, workflows: map[string]*Workflow{}, byFile: map[string]*Workflow{}}
	r.Reload()
	return r
}

// Dir 返回工作流目录。
func (r *Registry) Dir() string { return r.dir }

// OnChange 注册定义变化时的回调（在加载完成后、不持锁的情况下调用）。
func (r *Registry) OnChange(fn func()) {
	r.mu.Lock()
	r.listeners = append(r.listeners, fn)
	r.mu.Unlock()
}

// Get 返回指定 id 的工作流。
func (r *Registry) Get(id string) (*Workflow, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	w, ok := r.workflows[id]
	return w, ok
}

// List 按 id 排序返回全部工作流。
func (r *Registry) List() []*Workflow {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]*Workflow, 0, len(r.order))
	for _, id := range r.order {
		out = append(out, r.workflows[id])
	}
	return out
}

// Errors 返回最近一次加载中出错的文件。
func (r *Registry) Errors() []FileError {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return append([]FileError(nil), r.errors...)
}

// scan 列出目录中的工作流文件并计算指纹（文件名、大小、修改时间）。
func (r *Registry) scan() (files []string, fingerprint string, err error) {
	entries, err := os.ReadDir(r.dir)
	if err != nil {
		return nil, "err:" + err.Error(), err
	}
	h := fnv.New64a()
	for _, e := range entries {
		name := e.Name()
		if strings.HasPrefix(name, ".") || !strings.HasSuffix(strings.ToLower(name), ".json") {
			continue
		}
		info, err := os.Stat(filepath.Join(r.dir, name)) // 跟随符号链接
		if err != nil || info.IsDir() {
			continue
		}
		files = append(files, name)
		// inode 一并计入：很多编辑器保存时是“写新文件再改名”，即使大小和修改时间碰巧相同也能发现
		var inode uint64
		if st, ok := info.Sys().(*syscall.Stat_t); ok {
			inode = uint64(st.Ino)
		}
		fmt.Fprintf(h, "%s|%d|%d|%d\n", name, info.Size(), info.ModTime().UnixNano(), inode)
	}
	sort.Strings(files)
	return files, fmt.Sprintf("%x:%d", h.Sum64(), len(files)), nil
}

// Reload 重新扫描目录；内容没有变化时什么都不做。返回是否发生了变化。
func (r *Registry) Reload() bool {
	files, fp, scanErr := r.scan()
	r.mu.RLock()
	same := fp == r.fingerprint && !r.loadedAt.IsZero()
	r.mu.RUnlock()
	if same {
		return false
	}
	r.mu.RLock()
	previous := r.byFile
	r.mu.RUnlock()
	workflows := map[string]*Workflow{}
	byFile := map[string]*Workflow{}
	source := map[string]string{}
	var errs []FileError
	if scanErr != nil {
		errs = append(errs, FileError{File: ".", Issues: Issues{dirError(scanErr)}})
	}
	if len(files) > MaxFiles {
		errs = append(errs, FileError{File: ".", Issues: Issues{i18n.E("wf_too_many_files", "max", itoa(MaxFiles))}})
		files = files[:MaxFiles]
	}
	type loaded struct {
		name string
		w    *Workflow
		kept bool
	}
	var candidates []loaded
	for _, name := range files {
		w, issues := LoadFile(filepath.Join(r.dir, name))
		if len(issues) > 0 {
			fe := FileError{File: name, Issues: issues}
			if prev, ok := previous[name]; ok {
				// 文件改坏了：继续使用上一个有效版本
				fe.KeptPrevious = true
				candidates = append(candidates, loaded{name, prev, true})
			}
			errs = append(errs, fe)
			continue
		}
		candidates = append(candidates, loaded{name, w, false})
	}
	// 新加载成功的定义优先占用 id，沿用的旧版本排在后面
	sort.SliceStable(candidates, func(i, j int) bool { return !candidates[i].kept && candidates[j].kept })
	for _, c := range candidates {
		if other, dup := source[c.w.ID]; dup {
			if !c.kept {
				errs = append(errs, FileError{File: c.name, Issues: Issues{i18n.E("wf_duplicate_id", "id", c.w.ID, "file", other)}})
			}
			continue
		}
		source[c.w.ID] = c.name
		workflows[c.w.ID] = c.w
		byFile[c.name] = c.w
	}
	sort.SliceStable(errs, func(i, j int) bool { return errs[i].File < errs[j].File })
	order := make([]string, 0, len(workflows))
	for id := range workflows {
		order = append(order, id)
	}
	sort.Strings(order)

	r.mu.Lock()
	r.workflows, r.byFile, r.order, r.errors = workflows, byFile, order, errs
	r.fingerprint, r.loadedAt = fp, time.Now()
	listeners := append([]func(){}, r.listeners...)
	r.mu.Unlock()
	for _, fn := range listeners {
		fn()
	}
	return true
}

func dirError(err error) *i18n.Error {
	switch {
	case os.IsNotExist(err):
		return i18n.E("wf_dir_missing")
	case os.IsPermission(err):
		return i18n.E("file_permission")
	}
	return i18n.E("file_read", "detail", err.Error())
}

// Watch 每隔 interval 检查一次目录，直到 ctx 结束。
func (r *Registry) Watch(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		interval = 2 * time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			r.Reload()
		}
	}
}
