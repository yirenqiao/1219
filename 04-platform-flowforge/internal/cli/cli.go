// Package cli 实现 flowforge 命令行：server、validate、run、cron 等本地命令，
// 以及 list、trigger、runs、logs、cancel、retry 等通过 REST API 操作服务端的命令。
package cli

import (
	"fmt"
	"io"
	"os"
	"sort"
	"strings"

	"flowforge/internal/i18n"
)

// Version 是程序版本，可在构建时用 -ldflags "-X flowforge/internal/cli.Version=..." 覆盖。
var Version = "1.0.0"

// 退出码。
const (
	exitOK        = 0
	exitFailed    = 1   // 运行失败、校验不通过、请求被拒绝
	exitUsage     = 2   // 用法错误
	exitCancelled = 130 // 被 Ctrl-C 取消
)

// app 是一次命令行调用的上下文。
type app struct {
	lang   i18n.Lang
	stdout io.Writer
	stderr io.Writer
	getenv func(string) string
}

func (a *app) t(key string, kv ...string) string {
	p := i18n.P{}
	for i := 0; i+1 < len(kv); i += 2 {
		p[kv[i]] = kv[i+1]
	}
	return i18n.T(a.lang, key, p)
}

func (a *app) outf(key string, kv ...string) { fmt.Fprintln(a.stdout, a.t(key, kv...)) }
func (a *app) errf(key string, kv ...string) { fmt.Fprintln(a.stderr, a.t(key, kv...)) }

// fail 输出错误并返回退出码。
func (a *app) fail(err error, code int) int {
	fmt.Fprintln(a.stderr, a.t("cli.error_prefix")+i18n.Localize(a.lang, err))
	return code
}

func (a *app) usageError(err error) int {
	fmt.Fprintln(a.stderr, a.t("cli.error_prefix")+i18n.Localize(a.lang, err))
	fmt.Fprintln(a.stderr, a.t("cli.see_help"))
	return exitUsage
}

// flagSpec 描述一个命令接受的选项。
type flagSpec struct {
	bools  []string          // 开关
	values []string          // 带值的选项（可重复）
	short  map[string]string // 短选项 → 长选项
}

type parsed struct {
	bools  map[string]bool
	values map[string][]string
	args   []string
}

func (p *parsed) value(name, def string) string {
	if v := p.values[name]; len(v) > 0 {
		return v[len(v)-1]
	}
	return def
}

func has(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// parseFlags 解析参数：--name value、--name=value、-n value、开关，以及 "--" 之后的原样参数。
// 自己实现而不用 flag 包，是为了让报错也能三语输出。
func parseFlags(args []string, spec flagSpec) (*parsed, *i18n.Error) {
	p := &parsed{bools: map[string]bool{}, values: map[string][]string{}}
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			p.args = append(p.args, args[i+1:]...)
			break
		}
		if !strings.HasPrefix(arg, "-") || arg == "-" {
			p.args = append(p.args, arg)
			continue
		}
		name, value, hasValue := strings.Cut(strings.TrimLeft(arg, "-"), "=")
		if !strings.HasPrefix(arg, "--") {
			long, ok := spec.short[name]
			if !ok {
				return nil, i18n.E("cli_unknown_flag", "flag", arg)
			}
			name = long
		}
		switch {
		case has(spec.bools, name):
			if hasValue {
				switch strings.ToLower(value) {
				case "true", "1", "yes":
					p.bools[name] = true
				case "false", "0", "no":
					p.bools[name] = false
				default:
					return nil, i18n.E("cli_bad_flag_value", "flag", "--"+name, "value", value)
				}
			} else {
				p.bools[name] = true
			}
		case has(spec.values, name):
			if !hasValue {
				if i+1 >= len(args) {
					return nil, i18n.E("cli_flag_needs_value", "flag", "--"+name)
				}
				i++
				value = args[i]
			}
			p.values[name] = append(p.values[name], value)
		default:
			return nil, i18n.E("cli_unknown_flag", "flag", arg)
		}
	}
	return p, nil
}

// extractLang 取出全局的 --lang 选项（可以出现在命令前后任意位置）。
func extractLang(args []string) (rest []string, value string, found bool, err *i18n.Error) {
	for i := 0; i < len(args); i++ {
		arg := args[i]
		switch {
		case arg == "--":
			rest = append(rest, args[i:]...)
			return rest, value, found, nil
		case arg == "--lang":
			if i+1 >= len(args) {
				return nil, "", false, i18n.E("cli_flag_needs_value", "flag", "--lang")
			}
			i++
			value, found = args[i], true
		case strings.HasPrefix(arg, "--lang="):
			value, found = strings.TrimPrefix(arg, "--lang="), true
		default:
			rest = append(rest, arg)
		}
	}
	return rest, value, found, nil
}

type command struct {
	name string
	run  func(a *app, args []string) int
}

func commands() []command {
	return []command{
		{"server", cmdServer},
		{"validate", cmdValidate},
		{"run", cmdRun},
		{"cron", cmdCron},
		{"list", cmdList},
		{"trigger", cmdTrigger},
		{"runs", cmdRuns},
		{"logs", cmdLogs},
		{"cancel", cmdCancel},
		{"retry", cmdRetry},
		{"version", cmdVersion},
	}
}

// Main 是命令行入口，返回进程退出码。
func Main(args []string, stdout, stderr io.Writer) int {
	a := &app{lang: i18n.FromEnv(), stdout: stdout, stderr: stderr, getenv: os.Getenv}
	rest, langValue, found, lerr := extractLang(args)
	if lerr != nil {
		return a.usageError(lerr)
	}
	if found {
		l, ok := i18n.ParseLang(langValue)
		if !ok {
			return a.usageError(i18n.E("cli_bad_lang", "value", langValue))
		}
		a.lang = l
	}
	if len(rest) == 0 {
		a.help()
		return exitUsage
	}
	name := rest[0]
	switch name {
	case "help", "-h", "--help":
		a.help()
		return exitOK
	case "-v", "--version":
		return cmdVersion(a, nil)
	}
	for _, arg := range rest[1:] {
		if arg == "--" {
			break
		}
		if arg == "-h" || arg == "--help" {
			a.help()
			return exitOK
		}
	}
	for _, c := range commands() {
		if c.name == name {
			return c.run(a, rest[1:])
		}
	}
	return a.usageError(i18n.E("cli_unknown_command", "name", name))
}

func (a *app) help() {
	fmt.Fprintln(a.stdout, a.t("cli.help.title", "version", Version))
	fmt.Fprintln(a.stdout)
	fmt.Fprintln(a.stdout, a.t("cli.help.usage"))
	fmt.Fprintln(a.stdout)
	fmt.Fprintln(a.stdout, a.t("cli.help.commands"))
	rows := [][2]string{
		{"server", "cli.help.server"},
		{"validate <file|dir>...", "cli.help.validate"},
		{"run <file> [-p k=v]...", "cli.help.run"},
		{"cron <expr> [-n N] [--tz ZONE]", "cli.help.cron"},
		{"list", "cli.help.list"},
		{"trigger <workflow> [-p k=v]... [--wait]", "cli.help.trigger"},
		{"runs [--workflow ID] [--status S] [--limit N]", "cli.help.runs"},
		{"logs <run> [task] [-f]", "cli.help.logs"},
		{"cancel <run>", "cli.help.cancel"},
		{"retry <run>", "cli.help.retry"},
		{"version", "cli.help.version"},
	}
	for _, r := range rows {
		fmt.Fprintf(a.stdout, "  %-46s %s\n", r[0], a.t(r[1]))
	}
	fmt.Fprintln(a.stdout)
	fmt.Fprintln(a.stdout, a.t("cli.help.global"))
	fmt.Fprintf(a.stdout, "  %-46s %s\n", "--lang zh|ja|en", a.t("cli.help.lang"))
	fmt.Fprintf(a.stdout, "  %-46s %s\n", "-h, --help", a.t("cli.help.help"))
	fmt.Fprintln(a.stdout)
	fmt.Fprintln(a.stdout, a.t("cli.help.server_opts"))
	opts := [][2]string{
		{"--addr HOST:PORT", "cli.help.opt.addr"},
		{"--workflows DIR", "cli.help.opt.workflows"},
		{"--data DIR", "cli.help.opt.data"},
		{"--allowed-hosts a.example,b.example", "cli.help.opt.allowed_hosts"},
		{"--max-active-runs N", "cli.help.opt.max_active"},
		{"--log-max-bytes SIZE", "cli.help.opt.log_max"},
		{"--retention-runs N", "cli.help.opt.retention_runs"},
		{"--retention-age DURATION", "cli.help.opt.retention_age"},
		{"--kill-grace DURATION", "cli.help.opt.kill_grace"},
		{"--shutdown-grace DURATION", "cli.help.opt.shutdown_grace"},
		{"--no-catchup", "cli.help.opt.no_catchup"},
		{"--no-access-log", "cli.help.opt.no_access_log"},
	}
	for _, r := range opts {
		fmt.Fprintf(a.stdout, "  %-46s %s\n", r[0], a.t(r[1]))
	}
	fmt.Fprintln(a.stdout)
	fmt.Fprintln(a.stdout, a.t("cli.help.client_opts"))
	copts := [][2]string{
		{"--server URL", "cli.help.opt.server"},
		{"--token-file FILE", "cli.help.opt.token_file"},
	}
	for _, r := range copts {
		fmt.Fprintf(a.stdout, "  %-46s %s\n", r[0], a.t(r[1]))
	}
	fmt.Fprintln(a.stdout)
	fmt.Fprintln(a.stdout, a.t("cli.help.footer"))
}

func cmdVersion(a *app, _ []string) int {
	fmt.Fprintf(a.stdout, "flowforge %s\n", Version)
	return exitOK
}

// parseKV 解析 -p name=value 形式的参数。
func parseKV(items []string) (map[string]string, *i18n.Error) {
	out := map[string]string{}
	for _, item := range items {
		k, v, ok := strings.Cut(item, "=")
		if !ok || k == "" {
			return nil, i18n.E("cli_bad_param", "value", item)
		}
		out[k] = v
	}
	return out, nil
}

// displayWidth 估算字符串在终端里的显示宽度（中日文等全角字符占两列）。
func displayWidth(s string) int {
	w := 0
	for _, r := range s {
		switch {
		case r >= 0x1100 && r <= 0x115F, r >= 0x2E80 && r <= 0xA4CF, r >= 0xAC00 && r <= 0xD7A3,
			r >= 0xF900 && r <= 0xFAFF, r >= 0xFE30 && r <= 0xFE4F, r >= 0xFF00 && r <= 0xFF60, r >= 0xFFE0 && r <= 0xFFE6:
			w += 2
		default:
			w++
		}
	}
	return w
}

// table 按列对齐输出。
func table(w io.Writer, rows [][]string) {
	widths := []int{}
	for _, row := range rows {
		for i, cell := range row {
			if i >= len(widths) {
				widths = append(widths, 0)
			}
			if dw := displayWidth(cell); dw > widths[i] {
				widths[i] = dw
			}
		}
	}
	for _, row := range rows {
		var b strings.Builder
		for i, cell := range row {
			b.WriteString(cell)
			if i < len(row)-1 {
				b.WriteString(strings.Repeat(" ", widths[i]-displayWidth(cell)+2))
			}
		}
		fmt.Fprintln(w, strings.TrimRight(b.String(), " "))
	}
}

// sanitize 去掉会扰乱终端的控制字符（工作流名称等来自文件的内容）。
func sanitize(s string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r < 0xa0) {
			return -1
		}
		return r
	}, s)
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
