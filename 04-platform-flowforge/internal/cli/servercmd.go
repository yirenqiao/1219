package cli

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"flowforge/internal/engine"
	"flowforge/internal/i18n"
	"flowforge/internal/scheduler"
	"flowforge/internal/server"
	"flowforge/internal/store"
	"flowforge/internal/workflow"
)

const (
	defaultAddr     = "127.0.0.1:3500"
	minTokenLength  = 16
	tokenFileName   = "token"
	pruneInterval   = time.Hour
	httpDrainPeriod = 5 * time.Second
)

// serverConfig 是 server 命令解析后的配置。
type serverConfig struct {
	addr          string
	workflows     string
	data          string
	allowedHosts  []string
	maxActive     int
	logMax        int64
	retention     store.Retention
	killGrace     time.Duration
	shutdownGrace time.Duration
	catchup       bool
	accessLog     bool
	reload        time.Duration
}

// loadDotEnv 读取当前目录下的 .env（如果有）：KEY=VALUE，每行一个；已存在的环境变量优先。
func loadDotEnv(getenv func(string) string) func(string) string {
	f, err := os.Open(".env")
	if err != nil {
		return getenv
	}
	defer f.Close()
	extra := map[string]string{}
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		v = strings.TrimSpace(v)
		if len(v) >= 2 && (v[0] == '"' || v[0] == '\'') && v[len(v)-1] == v[0] {
			v = v[1 : len(v)-1]
		}
		extra[strings.TrimSpace(strings.TrimPrefix(k, "export "))] = v
	}
	return func(name string) string {
		if v, ok := os.LookupEnv(name); ok {
			return v
		}
		return extra[name]
	}
}

// parseSize 解析 "10MB"、"512KB"、"1GB" 或纯字节数。
func parseSize(s string) (int64, bool) {
	s = strings.ToUpper(strings.TrimSpace(s))
	s = strings.TrimSpace(strings.TrimSuffix(s, "B"))
	mult := int64(1)
	if s != "" {
		switch s[len(s)-1] {
		case 'K':
			mult = 1 << 10
		case 'M':
			mult = 1 << 20
		case 'G':
			mult = 1 << 30
		}
		if mult > 1 {
			s = strings.TrimSpace(s[:len(s)-1])
		}
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n <= 0 || n > (1<<40)/mult {
		return 0, false
	}
	return n * mult, true
}

func (a *app) serverConfig(args []string) (*serverConfig, *i18n.Error) {
	p, err := parseFlags(args, flagSpec{
		bools: []string{"no-catchup", "no-access-log"},
		values: []string{"addr", "workflows", "data", "allowed-hosts", "max-active-runs", "log-max-bytes",
			"retention-runs", "retention-age", "kill-grace", "shutdown-grace", "reload-interval"},
	})
	if err != nil {
		return nil, err
	}
	if len(p.args) > 0 {
		return nil, i18n.E("cli_unexpected_arg", "value", p.args[0])
	}
	env := loadDotEnv(a.getenv)
	a.getenv = env
	// 取值优先级：命令行 > 环境变量（含 .env）> 默认值
	get := func(flag, envName, def string) (value, source string) {
		if v, ok := p.values[flag]; ok {
			return v[len(v)-1], "--" + flag
		}
		if v := env(envName); v != "" {
			return v, envName
		}
		return def, ""
	}
	bad := func(source, value string) *i18n.Error {
		return i18n.E("cli_bad_flag_value", "flag", source, "value", value)
	}
	cfg := &serverConfig{catchup: true, accessLog: true}
	cfg.addr, _ = get("addr", "FLOWFORGE_ADDR", defaultAddr)
	cfg.workflows, _ = get("workflows", "FLOWFORGE_WORKFLOWS", "workflows")
	cfg.data, _ = get("data", "FLOWFORGE_DATA", "data")
	if hosts, _ := get("allowed-hosts", "FLOWFORGE_ALLOWED_HOSTS", ""); hosts != "" {
		for _, h := range strings.Split(hosts, ",") {
			if h = strings.TrimSpace(h); h != "" {
				cfg.allowedHosts = append(cfg.allowedHosts, h)
			}
		}
	}
	integer := func(flag, envName string, def, min, max int) (int, *i18n.Error) {
		raw, source := get(flag, envName, strconv.Itoa(def))
		n, cerr := strconv.Atoi(raw)
		if cerr != nil || n < min || n > max {
			return 0, bad(source, raw)
		}
		return n, nil
	}
	duration := func(flag, envName string, def time.Duration) (time.Duration, *i18n.Error) {
		raw, source := get(flag, envName, "")
		if raw == "" {
			return def, nil
		}
		d, derr := workflow.ParseDuration(raw)
		if derr != nil {
			return 0, bad(source, raw)
		}
		return d, nil
	}
	if cfg.maxActive, err = integer("max-active-runs", "FLOWFORGE_MAX_ACTIVE_RUNS", 32, 1, 10000); err != nil {
		return nil, err
	}
	if cfg.retention.MaxRuns, err = integer("retention-runs", "FLOWFORGE_RETENTION_RUNS", 200, 0, 1000000); err != nil {
		return nil, err
	}
	if cfg.retention.MaxAge, err = duration("retention-age", "FLOWFORGE_RETENTION_AGE", 30*24*time.Hour); err != nil {
		return nil, err
	}
	if cfg.killGrace, err = duration("kill-grace", "FLOWFORGE_KILL_GRACE", engine.DefaultKillGrace); err != nil {
		return nil, err
	}
	if cfg.shutdownGrace, err = duration("shutdown-grace", "FLOWFORGE_SHUTDOWN_GRACE", 30*time.Second); err != nil {
		return nil, err
	}
	if cfg.reload, err = duration("reload-interval", "FLOWFORGE_RELOAD_INTERVAL", 2*time.Second); err != nil {
		return nil, err
	}
	rawSize, source := get("log-max-bytes", "FLOWFORGE_LOG_MAX_BYTES", "10MB")
	size, ok := parseSize(rawSize)
	if !ok {
		return nil, bad(source, rawSize)
	}
	cfg.logMax = size
	if p.bools["no-catchup"] || isFalse(env("FLOWFORGE_CATCHUP")) {
		cfg.catchup = false
	}
	if p.bools["no-access-log"] || isFalse(env("FLOWFORGE_ACCESS_LOG")) {
		cfg.accessLog = false
	}
	return cfg, nil
}

func isFalse(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "false", "0", "no", "off":
		return true
	}
	return false
}

// isLoopback 判断监听地址是否只对本机开放。
func isLoopback(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// resolveToken 决定访问令牌：优先使用运维人员通过 FLOWFORGE_TOKEN 指定的；
// 否则读取数据目录中的令牌文件，没有就生成一个（0600）并标记为“新生成”，以便只在首次启动时打印。
func resolveToken(env func(string) string, dataDir string, loopback bool) (token string, generated bool, err error) {
	if explicit := env("FLOWFORGE_TOKEN"); explicit != "" {
		if len(explicit) < minTokenLength {
			return "", false, i18n.E("cli_token_too_short", "min", strconv.Itoa(minTokenLength))
		}
		return explicit, false, nil
	}
	if !loopback {
		return "", false, i18n.E("cli_token_required")
	}
	path := filepath.Join(dataDir, tokenFileName)
	if data, rerr := os.ReadFile(path); rerr == nil {
		if tok := strings.TrimSpace(string(data)); len(tok) >= minTokenLength {
			os.Chmod(path, 0o600) // 纠正被改宽的权限
			return tok, false, nil
		}
	} else if !errors.Is(rerr, os.ErrNotExist) {
		return "", false, i18n.E("cli_token_file", "path", path, "detail", rerr.Error())
	}
	raw := make([]byte, 32)
	if _, rerr := rand.Read(raw); rerr != nil {
		return "", false, rerr
	}
	token = hex.EncodeToString(raw)
	f, cerr := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if cerr != nil {
		return "", false, i18n.E("cli_token_file", "path", path, "detail", cerr.Error())
	}
	_, werr := f.WriteString(token + "\n")
	if cerr := f.Close(); werr == nil {
		werr = cerr
	}
	if werr != nil {
		return "", false, i18n.E("cli_token_file", "path", path, "detail", werr.Error())
	}
	return token, true, nil
}

func cmdServer(a *app, args []string) int {
	cfg, cerr := a.serverConfig(args)
	if cerr != nil {
		return a.usageError(cerr)
	}
	logf := func(format string, v ...any) {
		fmt.Fprintf(a.stderr, time.Now().Format("2006-01-02 15:04:05 ")+format+"\n", v...)
	}
	loopback := isLoopback(cfg.addr)
	if _, _, err := net.SplitHostPort(cfg.addr); err != nil {
		return a.usageError(i18n.E("cli_bad_flag_value", "flag", "--addr", "value", cfg.addr))
	}

	st, err := store.Open(cfg.data)
	if err != nil {
		if errors.Is(err, store.ErrLocked) {
			return a.fail(i18n.E("cli_data_locked", "path", cfg.data), exitFailed)
		}
		return a.fail(i18n.E("cli_data_dir", "path", cfg.data, "detail", err.Error()), exitFailed)
	}
	defer st.Close()
	for _, warning := range st.Warnings {
		logf("%s", a.t("cli.server.corrupt_run", "detail", warning))
	}
	token, generated, err := resolveToken(a.getenv, st.Dir(), loopback)
	if err != nil {
		return a.fail(err, exitFailed)
	}

	reg := workflow.NewRegistry(cfg.workflows)
	reportLoadErrors := func() {
		for _, fe := range reg.Errors() {
			for _, issue := range fe.Issues {
				logf("%s", a.t("cli.server.load_error", "file", fe.File, "detail", issue.Localize(a.lang)))
			}
			if fe.KeptPrevious {
				logf("%s", a.t("cli.server.kept_previous", "file", fe.File))
			}
		}
	}
	reportLoadErrors()

	bus := engine.NewBus()
	mgr := engine.NewManager(st, reg, bus, engine.Config{
		MaxActiveRuns: cfg.maxActive, LogMaxBytes: cfg.logMax, Retention: cfg.retention,
		KillGrace: cfg.killGrace, Lang: a.lang, Logf: logf,
	})
	if runs, groups := mgr.Recover(); runs > 0 {
		logf("%s", a.t("cli.server.recovered", "runs", strconv.Itoa(runs), "groups", strconv.Itoa(groups)))
	}
	mgr.Prune()
	sched := scheduler.New(reg, mgr, st, scheduler.Options{
		Catchup: cfg.catchup, Logf: logf,
		OnChange: func() { bus.Publish(engine.Event{Type: "workflows"}) },
	})
	reg.OnChange(func() {
		bus.Publish(engine.Event{Type: "workflows"})
		logf("%s", a.t("cli.server.reloaded", "count", strconv.Itoa(len(reg.List()))))
		reportLoadErrors()
	})

	srvCfg := server.Config{Token: token, AllowedHosts: cfg.allowedHosts, Version: Version, Lang: a.lang, ErrorLog: a.stderr}
	if cfg.accessLog {
		srvCfg.AccessLog = a.stdout
	}
	srv := server.New(srvCfg, reg, st, mgr, sched)
	httpSrv := srv.HTTPServer()
	ln, err := net.Listen("tcp", cfg.addr)
	if err != nil {
		return a.fail(i18n.E("cli_listen", "addr", cfg.addr, "detail", err.Error()), exitFailed)
	}

	url := "http://" + ln.Addr().String()
	fmt.Fprintln(a.stderr, a.t("cli.server.started", "version", Version, "url", url))
	fmt.Fprintln(a.stderr, a.t("cli.server.dirs", "workflows", reg.Dir(), "count", strconv.Itoa(len(reg.List())), "data", st.Dir()))
	switch {
	case generated:
		fmt.Fprintln(a.stderr, a.t("cli.server.token_new", "token", token, "path", filepath.Join(st.Dir(), tokenFileName)))
	case a.getenv("FLOWFORGE_TOKEN") != "":
		fmt.Fprintln(a.stderr, a.t("cli.server.token_env"))
	default:
		fmt.Fprintln(a.stderr, a.t("cli.server.token_file", "path", filepath.Join(st.Dir(), tokenFileName)))
	}
	if !loopback {
		fmt.Fprintln(a.stderr, a.t("cli.server.exposed"))
	}

	ctx, stopBackground := context.WithCancel(context.Background())
	defer stopBackground()
	go reg.Watch(ctx, cfg.reload)
	go sched.Run(ctx)
	go func() {
		ticker := time.NewTicker(pruneInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				mgr.Prune()
			}
		}
	}()
	serveErr := make(chan error, 1)
	go func() { serveErr <- httpSrv.Serve(ln) }()

	sigs := make(chan os.Signal, 2)
	signal.Notify(sigs, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sigs)
	select {
	case err := <-serveErr:
		return a.fail(i18n.E("cli_listen", "addr", cfg.addr, "detail", err.Error()), exitFailed)
	case <-sigs:
	}

	// 优雅停机：停止调度 → 等待（或在宽限期后中断）运行中的任务 → 保存状态 → 关闭 HTTP
	active, _ := mgr.Counts()
	fmt.Fprintln(a.stderr, a.t("cli.server.stopping", "active", strconv.Itoa(active), "grace", cfg.shutdownGrace.String()))
	stopBackground()
	graceCtx, cancelGrace := context.WithTimeout(context.Background(), cfg.shutdownGrace)
	go func() {
		if _, ok := <-sigs; ok { // 第二次信号：不再等待
			fmt.Fprintln(a.stderr, a.t("cli.server.force"))
			cancelGrace()
		}
	}()
	mgr.Shutdown(graceCtx)
	cancelGrace()
	sched.Flush()
	srv.Stop()
	drainCtx, cancelDrain := context.WithTimeout(context.Background(), httpDrainPeriod)
	httpSrv.Shutdown(drainCtx)
	cancelDrain()
	httpSrv.Close()
	fmt.Fprintln(a.stderr, a.t("cli.server.stopped"))
	return exitOK
}
