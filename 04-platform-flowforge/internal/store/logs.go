package store

import (
	"io"
	"os"
	"path/filepath"
	"sync"

	"flowforge/internal/workflow"
)

// DefaultLogMaxBytes 是单个任务日志的默认上限。
const DefaultLogMaxBytes = 10 << 20

// LogWriter 把任务输出追加到日志文件，超过上限后丢弃后续内容并写入一条截断说明。
// Write 永远不返回错误：日志写不进去（磁盘满、权限）不应该让任务本身失败或让管道阻塞。
type LogWriter struct {
	mu        sync.Mutex
	f         *os.File
	size      int64
	max       int64
	truncated bool
	notice    string
	onError   func(error)
	failed    bool
}

func (s *Store) logPath(run *Run, taskID string) string {
	return filepath.Join(s.runDir(run.WorkflowID, run.ID), "logs", taskID+".log")
}

// OpenLog 以追加方式打开任务日志。max 是字节上限，notice 是超限时写入的说明行。
func (s *Store) OpenLog(run *Run, taskID string, max int64, notice string) *LogWriter {
	w := &LogWriter{max: max, notice: notice, onError: func(err error) { s.fail(err) }}
	if !workflow.ValidID(taskID) {
		w.failed = true
		return w
	}
	f, err := os.OpenFile(s.logPath(run, taskID), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		s.fail(err)
		w.failed = true
		return w
	}
	w.f = f
	if info, err := f.Stat(); err == nil {
		w.size = info.Size()
	}
	return w
}

// Write 实现 io.Writer。
func (w *LogWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	n := len(p)
	if w.failed || w.truncated || w.f == nil {
		return n, nil
	}
	if w.max > 0 && w.size+int64(len(p)) > w.max {
		room := w.max - w.size
		if room > 0 {
			w.raw(p[:room])
		}
		w.truncated = true
		w.raw([]byte(w.notice))
		return n, nil
	}
	w.raw(p)
	return n, nil
}

// Note 写入一行引擎自己的说明（尝试次数、超时等），不受大小上限约束。
func (w *LogWriter) Note(line string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.failed || w.f == nil {
		return
	}
	w.raw([]byte(line))
}

func (w *LogWriter) raw(p []byte) {
	n, err := w.f.Write(p)
	w.size += int64(n)
	if err != nil {
		w.failed = true
		if w.onError != nil {
			w.onError(err)
		}
	}
}

// Size 返回已写入的字节数。
func (w *LogWriter) Size() int64 {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.size
}

// Truncated 报告日志是否因超限被截断。
func (w *LogWriter) Truncated() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.truncated
}

// Close 关闭日志文件。
func (w *LogWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.f == nil {
		return nil
	}
	err := w.f.Close()
	w.f = nil
	return err
}

// LogSize 返回任务日志当前的大小；文件不存在时为 0。
func (s *Store) LogSize(run *Run, taskID string) int64 {
	if !workflow.ValidID(taskID) {
		return 0
	}
	info, err := os.Stat(s.logPath(run, taskID))
	if err != nil {
		return 0
	}
	return info.Size()
}

// ReadLog 从 offset 开始最多读取 limit 字节，返回数据和文件当前大小。
// offset 为负数表示从末尾往前数（-1024 即最后 1 KB）。
func (s *Store) ReadLog(run *Run, taskID string, offset, limit int64) (data []byte, start, size int64, err error) {
	if !workflow.ValidID(taskID) {
		return nil, 0, 0, os.ErrNotExist
	}
	f, err := os.Open(s.logPath(run, taskID))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, 0, 0, nil // 任务还没产生任何输出
		}
		return nil, 0, 0, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, 0, 0, err
	}
	size = info.Size()
	if offset < 0 {
		offset += size
		if offset < 0 {
			offset = 0
		}
	}
	if offset >= size {
		return nil, size, size, nil
	}
	if limit <= 0 || limit > size-offset {
		limit = size - offset
	}
	data = make([]byte, limit)
	n, err := f.ReadAt(data, offset)
	if err != nil && err != io.EOF {
		return nil, offset, size, err
	}
	return data[:n], offset, size, nil
}

// OpenLogFile 打开日志文件供整体下载；文件不存在时返回 (nil, 0, nil)。
func (s *Store) OpenLogFile(run *Run, taskID string) (*os.File, int64, error) {
	if !workflow.ValidID(taskID) {
		return nil, 0, os.ErrNotExist
	}
	f, err := os.Open(s.logPath(run, taskID))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, 0, nil
		}
		return nil, 0, err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, 0, err
	}
	return f, info.Size(), nil
}
