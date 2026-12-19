package engine

import (
	"context"
	"io"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

// LogSink 是任务日志的写入端。
type LogSink interface {
	io.Writer
	Note(line string) // 引擎自己的说明行，不计入大小上限
	Size() int64
	Truncated() bool
	Close() error
}

const (
	maxOutputBytes  = 4096            // {{tasks.x.output}} 的长度上限
	pipeDrainWait   = 2 * time.Second // 进程组清理后等待管道读完的时间
	copyBufferBytes = 32 << 10
)

// lastLine 记录流中最后一个非空行（任务的 output）。
type lastLine struct {
	cur      []byte
	last     string
	overflow bool
}

func (l *lastLine) Write(p []byte) {
	for len(p) > 0 {
		i := indexByte(p, '\n')
		chunk := p
		if i >= 0 {
			chunk = p[:i]
		}
		if room := maxOutputBytes - len(l.cur); room > 0 {
			if len(chunk) > room {
				chunk = chunk[:room]
			}
			l.cur = append(l.cur, chunk...)
		}
		if i < 0 {
			return
		}
		l.flush()
		p = p[i+1:]
	}
}

func indexByte(p []byte, c byte) int {
	for i, b := range p {
		if b == c {
			return i
		}
	}
	return -1
}

func (l *lastLine) flush() {
	line := cleanOutput(string(l.cur))
	l.cur = l.cur[:0]
	if line != "" {
		l.last = line
	}
}

// Value 返回最后一个非空行。
func (l *lastLine) Value() string {
	if len(l.cur) > 0 {
		l.flush()
	}
	return l.last
}

// cleanOutput 去掉首尾空白、非法 UTF-8 和控制字符（NUL 会让后续的 exec 失败，ESC 会污染终端）。
func cleanOutput(s string) string {
	s = strings.ToValidUTF8(s, "\uFFFD")
	s = strings.Map(func(r rune) rune {
		if r == '\t' {
			return r
		}
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, s)
	return strings.TrimSpace(s)
}

type shellResult struct {
	started  bool
	startErr error
	exitCode int
	signal   string // 被信号终止时的信号名
	output   string
	killed   bool // 因 ctx 结束而被终止
}

// runShell 用 sh -c 在独立的进程组里执行命令，输出写入 log。
// ctx 结束时先向整个进程组发 SIGTERM，宽限期过后发 SIGKILL；命令正常结束后同样清理组内残留的后台进程。
func runShell(ctx context.Context, command, dir string, env []string, log LogSink, grace time.Duration, onStart func(pgid int)) shellResult {
	var res shellResult
	if ctx.Err() != nil {
		res.killed = true
		return res
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		res.startErr = err
		return res
	}
	errR, errW, err := os.Pipe()
	if err != nil {
		outR.Close()
		outW.Close()
		res.startErr = err
		return res
	}
	cmd := exec.Command("sh", "-c", command)
	cmd.Dir = dir
	cmd.Env = env
	cmd.Stdout = outW
	cmd.Stderr = errW
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	err = cmd.Start()
	outW.Close()
	errW.Close()
	if err != nil {
		outR.Close()
		errR.Close()
		res.startErr = err
		return res
	}
	res.started = true
	pgid := cmd.Process.Pid
	if onStart != nil {
		onStart(pgid)
	}

	var tracker lastLine
	var readers sync.WaitGroup
	readers.Add(2)
	go func() {
		defer readers.Done()
		buf := make([]byte, copyBufferBytes)
		for {
			n, err := outR.Read(buf)
			if n > 0 {
				log.Write(buf[:n])
				tracker.Write(buf[:n])
			}
			if err != nil {
				return
			}
		}
	}()
	go func() {
		defer readers.Done()
		buf := make([]byte, copyBufferBytes)
		for {
			n, err := errR.Read(buf)
			if n > 0 {
				log.Write(buf[:n])
			}
			if err != nil {
				return
			}
		}
	}()
	readersDone := make(chan struct{})
	go func() { readers.Wait(); close(readersDone) }()

	exited := make(chan struct{})
	reaped := false
	var waitErr error
	go func() {
		if err := blockUntilExited(cmd.Process.Pid); err != nil {
			waitErr = cmd.Wait()
			reaped = true
		}
		close(exited)
	}()

	select {
	case <-exited:
	case <-ctx.Done():
		res.killed = true
		syscall.Kill(-pgid, syscall.SIGTERM)
		// 等整个进程组体面退出：领头进程结束且管道读完（说明子孙进程也都退出了），否则等到宽限期结束
		timer := time.NewTimer(grace)
		gone := make(chan struct{})
		go func() { <-exited; <-readersDone; close(gone) }()
		select {
		case <-gone:
		case <-timer.C:
		}
		timer.Stop()
	}
	// 无论哪种结局都清理进程组里的残留进程。领头进程此时尚未被回收（僵尸），进程组号不会被复用。
	syscall.Kill(-pgid, syscall.SIGKILL)
	<-exited
	if !reaped {
		waitErr = cmd.Wait()
	}
	// 用 setsid 逃出进程组的后台进程可能还握着管道：不无限等待
	select {
	case <-readersDone:
	case <-time.After(pipeDrainWait):
	}
	outR.Close()
	errR.Close()
	<-readersDone

	res.output = tracker.Value()
	res.exitCode = cmd.ProcessState.ExitCode()
	if ws, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		res.signal = ws.Signal().String()
	}
	_ = waitErr
	return res
}

// childEnv 构造任务的环境变量：继承服务进程的环境（去掉访问令牌），再叠加工作流与任务自己的变量。
func childEnv(base []string, extra map[string]string) []string {
	merged := map[string]string{}
	order := []string{}
	set := func(k, v string) {
		if _, ok := merged[k]; !ok {
			order = append(order, k)
		}
		merged[k] = v
	}
	for _, kv := range base {
		k, v, ok := strings.Cut(kv, "=")
		if !ok || k == "" || k == "FLOWFORGE_TOKEN" {
			continue
		}
		set(k, v)
	}
	keys := make([]string, 0, len(extra))
	for k := range extra {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		set(k, extra[k])
	}
	out := make([]string, 0, len(order))
	for _, k := range order {
		out = append(out, k+"="+merged[k])
	}
	return out
}
