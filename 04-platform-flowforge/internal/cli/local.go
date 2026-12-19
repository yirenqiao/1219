package cli

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"flowforge/internal/cron"
	"flowforge/internal/engine"
	"flowforge/internal/i18n"
	"flowforge/internal/store"
	"flowforge/internal/workflow"
)

// cmdValidate 校验一个或多个工作流文件 / 目录。全部通过返回 0，否则返回 1。
func cmdValidate(a *app, args []string) int {
	p, err := parseFlags(args, flagSpec{})
	if err != nil {
		return a.usageError(err)
	}
	if len(p.args) == 0 {
		return a.usageError(i18n.E("cli_missing_arg", "name", "<file|dir>"))
	}
	var files []string
	for _, path := range p.args {
		info, serr := os.Stat(path)
		if serr != nil {
			fmt.Fprintf(a.stderr, "%s: %s\n", path, a.t("err.file_not_found"))
			return exitFailed
		}
		if !info.IsDir() {
			files = append(files, path)
			continue
		}
		entries, rerr := os.ReadDir(path)
		if rerr != nil {
			fmt.Fprintf(a.stderr, "%s: %v\n", path, rerr)
			return exitFailed
		}
		for _, e := range entries {
			if !e.IsDir() && !strings.HasPrefix(e.Name(), ".") && strings.HasSuffix(strings.ToLower(e.Name()), ".json") {
				files = append(files, filepath.Join(path, e.Name()))
			}
		}
	}
	sort.Strings(files)
	if len(files) == 0 {
		a.errf("cli.validate.no_files")
		return exitFailed
	}
	bad, warnings := 0, 0
	seen := map[string]string{}
	for _, file := range files {
		w, issues := workflow.LoadFile(file)
		if len(issues) == 0 {
			if other, dup := seen[w.ID]; dup {
				issues = workflow.Issues{i18n.E("wf_duplicate_id", "id", w.ID, "file", other)}
			} else {
				seen[w.ID] = file
			}
		}
		if len(issues) > 0 {
			bad++
			fmt.Fprintf(a.stdout, "✗ %s\n", file)
			for _, issue := range issues {
				fmt.Fprintf(a.stdout, "    %s\n", issue.Localize(a.lang))
			}
			continue
		}
		fmt.Fprintf(a.stdout, "✓ %s  %s\n", file, a.t("cli.validate.ok", "id", w.ID, "tasks", strconv.Itoa(len(w.Tasks))))
		for _, warning := range w.Warnings {
			warnings++
			fmt.Fprintf(a.stdout, "    ⚠ %s\n", warning.Localize(a.lang))
		}
	}
	fmt.Fprintln(a.stdout, a.t("cli.validate.summary", "total", strconv.Itoa(len(files)), "bad", strconv.Itoa(bad), "warnings", strconv.Itoa(warnings)))
	if bad > 0 {
		return exitFailed
	}
	return exitOK
}

// cmdCron 解释 cron 表达式并列出接下来的触发时间。
func cmdCron(a *app, args []string) int {
	p, err := parseFlags(args, flagSpec{values: []string{"count", "tz"}, short: map[string]string{"n": "count"}})
	if err != nil {
		return a.usageError(err)
	}
	if len(p.args) == 0 {
		return a.usageError(i18n.E("cli_missing_arg", "name", "<expr>"))
	}
	expr := strings.Join(p.args, " ") // 允许不加引号直接写 5 个字段（只要 shell 不展开 *）
	sched, perr := cron.Parse(expr)
	if perr != nil {
		return a.fail(perr, exitFailed)
	}
	n, cerr := strconv.Atoi(p.value("count", "5"))
	if cerr != nil || n < 1 || n > 1000 {
		return a.usageError(i18n.E("cli_bad_flag_value", "flag", "-n", "value", p.value("count", "")))
	}
	loc, lerr := cron.LoadLocation(p.value("tz", ""))
	if lerr != nil {
		return a.fail(lerr, exitFailed)
	}
	fmt.Fprintln(a.stdout, a.t("cli.cron.expr", "expr", sched.String()))
	fmt.Fprintln(a.stdout, sched.Describe(a.lang))
	zone := loc.String()
	if zone == "Local" {
		zone = a.t("cli.cron.local_zone")
	}
	fmt.Fprintln(a.stdout, a.t("cli.cron.next", "n", strconv.Itoa(n), "zone", zone))
	for _, t := range sched.NextN(time.Now(), loc, n) {
		fmt.Fprintf(a.stdout, "  %s  %s\n", t.Format("2006-01-02 15:04 -07:00"), i18n.T(a.lang, "cron.dow."+strconv.Itoa(int(t.Weekday()))))
	}
	return exitOK
}

// prefixLog 把任务输出按行加上 "[任务] " 前缀写到终端；多个任务并行时每行保持完整。
type prefixLog struct {
	mu     *sync.Mutex
	out    io.Writer
	prefix string
	bufMu  sync.Mutex // stdout 和 stderr 两个读取协程会同时写入
	buf    []byte
	size   int64
}

const maxLineBuffer = 64 << 10

func (l *prefixLog) Write(p []byte) (int, error) {
	l.bufMu.Lock()
	defer l.bufMu.Unlock()
	l.size += int64(len(p))
	l.buf = append(l.buf, p...)
	for {
		i := bytes.IndexByte(l.buf, '\n')
		if i < 0 {
			if len(l.buf) < maxLineBuffer {
				break
			}
			l.emit(l.buf) // 超长的行强制换行输出
			l.buf = l.buf[:0]
			break
		}
		l.emit(l.buf[:i])
		l.buf = l.buf[i+1:]
	}
	return len(p), nil
}

func (l *prefixLog) emit(line []byte) {
	l.mu.Lock()
	defer l.mu.Unlock()
	fmt.Fprintf(l.out, "%s%s\n", l.prefix, bytes.TrimRight(line, "\r"))
}

func (l *prefixLog) Note(line string) { l.Write([]byte(line)) }
func (l *prefixLog) Size() int64 {
	l.bufMu.Lock()
	defer l.bufMu.Unlock()
	return l.size
}
func (l *prefixLog) Truncated() bool { return false }
func (l *prefixLog) Close() error {
	l.bufMu.Lock()
	defer l.bufMu.Unlock()
	if len(l.buf) > 0 {
		l.emit(l.buf)
		l.buf = nil
	}
	return nil
}

func formatDuration(ms int64) string {
	d := time.Duration(ms) * time.Millisecond
	switch {
	case d < time.Second:
		return fmt.Sprintf("%dms", ms)
	case d < time.Minute:
		return fmt.Sprintf("%.1fs", d.Seconds())
	}
	return d.Round(time.Second).String()
}

// cmdRun 在前台本地执行一个工作流：不需要服务端，不写数据目录，适合在 CI 里使用。
// 退出码：0 成功；1 失败或超时；2 文件无效或用法错误；130 被 Ctrl-C 取消。
func cmdRun(a *app, args []string) int {
	p, err := parseFlags(args, flagSpec{values: []string{"param", "kill-grace"}, short: map[string]string{"p": "param"}})
	if err != nil {
		return a.usageError(err)
	}
	if len(p.args) != 1 {
		return a.usageError(i18n.E("cli_missing_arg", "name", "<file>"))
	}
	overrides, kerr := parseKV(p.values["param"])
	if kerr != nil {
		return a.usageError(kerr)
	}
	grace := engine.DefaultKillGrace
	if raw := p.value("kill-grace", a.getenv("FLOWFORGE_KILL_GRACE")); raw != "" {
		d, derr := workflow.ParseDuration(raw)
		if derr != nil {
			return a.usageError(i18n.E("cli_bad_flag_value", "flag", "--kill-grace", "value", raw))
		}
		grace = d
	}
	def, issues := workflow.LoadFile(p.args[0])
	if len(issues) > 0 {
		fmt.Fprintf(a.stderr, "✗ %s\n", p.args[0])
		for _, issue := range issues {
			fmt.Fprintf(a.stderr, "    %s\n", issue.Localize(a.lang))
		}
		return exitUsage
	}
	params, perr := def.ResolveParams(overrides)
	if perr != nil {
		return a.fail(perr, exitUsage)
	}
	now := time.Now()
	run := engine.NewRun(def, params, store.TriggerCLI, nil, now)
	run.ID = store.NewRunID(now)

	var outMu sync.Mutex
	say := func(line string) {
		outMu.Lock()
		fmt.Fprintln(a.stderr, line)
		outMu.Unlock()
	}
	say(a.t("cli.run.start", "name", sanitize(def.Name), "id", run.ID, "tasks", strconv.Itoa(len(def.Tasks))))
	last := map[string]string{}
	hooks := engine.Hooks{
		OpenLog: func(taskID string) engine.LogSink {
			return &prefixLog{mu: &outMu, out: a.stdout, prefix: "[" + taskID + "] "}
		},
		Changed: func(r *store.Run, _ store.SaveMode) {
			for _, t := range r.Tasks {
				key := t.Status + "#" + strconv.Itoa(t.Attempt)
				if last[t.ID] == key {
					continue
				}
				last[t.ID] = key
				switch t.Status {
				case store.TaskRunning:
					if t.Attempt == 0 {
						continue
					}
					if t.Attempt > 1 {
						say("▶ " + a.t("cli.run.task_retry", "task", t.ID, "attempt", strconv.Itoa(t.Attempt), "max", strconv.Itoa(t.MaxAttempts)))
					} else {
						say("▶ " + a.t("cli.run.task_start", "task", t.ID))
					}
				case store.TaskSuccess:
					if !t.Reused {
						say("✓ " + a.t("cli.run.task_done", "task", t.ID, "status", "@status."+t.Status, "duration", formatDuration(t.DurationMs)))
					}
				case store.TaskSkipped:
					say("↷ " + a.t("cli.run.task_skipped", "task", t.ID, "reason", "@skip."+t.SkipReason))
				case store.TaskFailed, store.TaskTimeout, store.TaskCancelled, store.TaskInterrupted:
					detail := ""
					if t.Error != nil {
						detail = " — " + t.Error.Localize(a.lang)
					}
					say("✗ " + a.t("cli.run.task_done", "task", t.ID, "status", "@status."+t.Status, "duration", formatDuration(t.DurationMs)) + detail)
				}
			}
		},
	}
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	sigs := make(chan os.Signal, 2)
	signal.Notify(sigs, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sigs)
	go func() {
		if _, ok := <-sigs; ok {
			say(a.t("cli.run.cancelling"))
			cancel(engine.ErrCancelled)
		}
	}()
	exec := &engine.Executor{KillGrace: grace, Lang: a.lang}
	status := exec.Execute(ctx, def, run, hooks)
	exec.Close()
	signal.Stop(sigs)
	close(sigs)

	say(a.t("cli.run.finished", "status", "@status."+status, "duration", formatDuration(run.DurationMs)))
	switch status {
	case store.RunSuccess:
		return exitOK
	case store.RunCancelled:
		return exitCancelled
	}
	return exitFailed
}
