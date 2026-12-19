package cli

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"flowforge/internal/i18n"
)

type result struct {
	code   int
	stdout string
	stderr string
}

// run 在进程内执行命令行。测试不依赖外部的语言环境变量。
func run(t *testing.T, args ...string) result {
	t.Helper()
	var out, errBuf bytes.Buffer
	code := Main(args, &out, &errBuf)
	return result{code, out.String(), errBuf.String()}
}

func isolateEnv(t *testing.T) {
	t.Helper()
	for _, name := range []string{"FLOWFORGE_LANG", "LC_ALL", "LC_MESSAGES", "LANG", "FLOWFORGE_TOKEN", "FLOWFORGE_URL", "FLOWFORGE_ADDR", "FLOWFORGE_DATA", "FLOWFORGE_WORKFLOWS"} {
		t.Setenv(name, "")
	}
	t.Chdir(t.TempDir()) // 避免读到开发者工作目录里的 .env 或 data/token
}

func writeFile(t *testing.T, dir, name, content string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestHelpAndVersionInThreeLanguages(t *testing.T) {
	isolateEnv(t)
	seen := map[string]bool{}
	for _, lang := range []string{"zh", "ja", "en"} {
		r := run(t, "--lang", lang, "help")
		if r.code != 0 || r.stderr != "" {
			t.Fatalf("help (%s): %+v", lang, r)
		}
		for _, cmd := range []string{"server", "validate", "run", "cron", "list", "trigger", "runs", "logs", "cancel", "retry", "version", "--lang", "--addr", "--token-file"} {
			if !strings.Contains(r.stdout, cmd) {
				t.Errorf("%s 帮助里缺少 %s", lang, cmd)
			}
		}
		if strings.Contains(r.stdout, "cli.help") || strings.Contains(r.stdout, "{") {
			t.Errorf("%s 帮助里有未翻译的键或未替换的占位符:\n%s", lang, r.stdout)
		}
		seen[r.stdout] = true
		if alt := run(t, "server", "--help", "--lang="+lang); alt.code != 0 || alt.stdout != r.stdout {
			t.Errorf("<命令> --help 应输出同样的帮助 (%s)", lang)
		}
	}
	if len(seen) != 3 {
		t.Error("三种语言的帮助应各不相同")
	}
	if r := run(t, "version"); r.code != 0 || r.stdout != "flowforge "+Version+"\n" {
		t.Errorf("version: %+v", r)
	}
	if r := run(t); r.code != exitUsage || !strings.Contains(r.stdout, "flowforge") {
		t.Errorf("不带参数应显示帮助并返回 2: %+v", r)
	}
}

func TestLanguageSelection(t *testing.T) {
	isolateEnv(t)
	msg := func(args ...string) string { return run(t, append(args, "bogus-command")...).stderr }
	if got := msg(); !strings.Contains(got, "不认识的命令") {
		t.Errorf("默认应为中文: %q", got)
	}
	t.Setenv("LANG", "ja_JP.UTF-8")
	if got := msg(); !strings.Contains(got, "不明なコマンド") {
		t.Errorf("应跟随系统语言: %q", got)
	}
	t.Setenv("FLOWFORGE_LANG", "en")
	if got := msg(); !strings.Contains(got, "unknown command") {
		t.Errorf("FLOWFORGE_LANG 应优先于 LANG: %q", got)
	}
	if got := msg("--lang", "zh"); !strings.Contains(got, "不认识的命令") {
		t.Errorf("--lang 应优先于环境变量: %q", got)
	}
	if got := run(t, "bogus-command", "--lang=ja").stderr; !strings.Contains(got, "不明なコマンド") {
		t.Errorf("--lang 可以写在命令之后: %q", got)
	}
	if r := run(t, "--lang", "klingon", "version"); r.code != exitUsage || !strings.Contains(r.stderr, "klingon") {
		t.Errorf("不支持的语言: %+v", r)
	}
	if r := run(t, "version", "--lang"); r.code != exitUsage {
		t.Errorf("--lang 缺少值: %+v", r)
	}
}

func TestFlagParsing(t *testing.T) {
	spec := flagSpec{bools: []string{"follow", "wait"}, values: []string{"param", "limit"}, short: map[string]string{"p": "param", "f": "follow", "n": "limit"}}
	p, err := parseFlags([]string{"a", "-p", "x=1", "--param=y=2", "-f", "--limit", "5", "b", "--wait=false", "--", "--not-a-flag", "-z"}, spec)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(p.args, ",") != "a,b,--not-a-flag,-z" || strings.Join(p.values["param"], ",") != "x=1,y=2" || !p.bools["follow"] || p.bools["wait"] || p.value("limit", "") != "5" || p.value("none", "def") != "def" {
		t.Errorf("解析结果: %+v", p)
	}
	for args, code := range map[string]string{
		"--nope":         "cli_unknown_flag",
		"-x":             "cli_unknown_flag",
		"--param":        "cli_flag_needs_value",
		"-p":             "cli_flag_needs_value",
		"--follow=maybe": "cli_bad_flag_value",
	} {
		if _, err := parseFlags(strings.Fields(args), spec); err == nil || err.Code != code {
			t.Errorf("parseFlags(%q) 应返回 %s: %v", args, code, err)
		}
	}
	if kv, err := parseKV([]string{"a=1", "b=x=y", "c="}); err != nil || kv["a"] != "1" || kv["b"] != "x=y" || kv["c"] != "" {
		t.Errorf("parseKV: %v %v", kv, err)
	}
	for _, bad := range []string{"novalue", "=x", ""} {
		if _, err := parseKV([]string{bad}); err == nil {
			t.Errorf("parseKV(%q) 应失败", bad)
		}
	}
}

func TestParseSizeAndLoopback(t *testing.T) {
	for in, want := range map[string]int64{"1024": 1024, "10MB": 10 << 20, "512kb": 512 << 10, "1G": 1 << 30, " 2 MB ": 2 << 20, "3m": 3 << 20} {
		if got, ok := parseSize(in); !ok || got != want {
			t.Errorf("parseSize(%q) = %d, %v", in, got, ok)
		}
	}
	for _, in := range []string{"", "MB", "-1", "0", "1.5MB", "abc", "10XB", "99999999999GB"} {
		if _, ok := parseSize(in); ok {
			t.Errorf("parseSize(%q) 应失败", in)
		}
	}
	for addr, want := range map[string]bool{
		"127.0.0.1:3500": true, "localhost:3500": true, "[::1]:3500": true, "127.5.6.7:80": true,
		"0.0.0.0:3500": false, ":3500": false, "[::]:3500": false, "192.168.1.5:3500": false, "example.com:80": false, "garbage": false,
	} {
		if isLoopback(addr) != want {
			t.Errorf("isLoopback(%q) 应为 %v", addr, want)
		}
	}
}

func TestResolveToken(t *testing.T) {
	dir := t.TempDir()
	env := func(v string) func(string) string {
		return func(k string) string {
			if k == "FLOWFORGE_TOKEN" {
				return v
			}
			return ""
		}
	}
	// 非本机地址且没有显式令牌：拒绝
	if _, _, err := resolveToken(env(""), dir, false); i18n.Code(err) != "cli_token_required" {
		t.Errorf("应拒绝: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "token")); !os.IsNotExist(err) {
		t.Error("被拒绝时不应生成令牌文件")
	}
	if _, _, err := resolveToken(env("short"), dir, true); i18n.Code(err) != "cli_token_too_short" {
		t.Errorf("过短的令牌: %v", err)
	}
	if tok, generated, err := resolveToken(env("an-explicit-operator-token"), dir, false); err != nil || generated || tok != "an-explicit-operator-token" {
		t.Errorf("显式令牌: %q %v %v", tok, generated, err)
	}
	// 首次启动生成，之后复用
	tok, generated, err := resolveToken(env(""), dir, true)
	if err != nil || !generated || len(tok) != 64 {
		t.Fatalf("首次生成: %q %v %v", tok, generated, err)
	}
	info, _ := os.Stat(filepath.Join(dir, "token"))
	if info.Mode().Perm() != 0o600 {
		t.Errorf("令牌文件权限应为 0600: %v", info.Mode())
	}
	again, generated2, err := resolveToken(env(""), dir, true)
	if err != nil || generated2 || again != tok {
		t.Errorf("第二次应复用: %v %v", generated2, err)
	}
	// 权限被改宽后会被纠正；内容被清空则重新生成
	os.Chmod(filepath.Join(dir, "token"), 0o644)
	resolveToken(env(""), dir, true)
	if info, _ := os.Stat(filepath.Join(dir, "token")); info.Mode().Perm() != 0o600 {
		t.Errorf("权限应被纠正: %v", info.Mode())
	}
	os.WriteFile(filepath.Join(dir, "token"), []byte("\n"), 0o600)
	fresh, generated3, _ := resolveToken(env(""), dir, true)
	if !generated3 || fresh == tok || len(fresh) != 64 {
		t.Error("令牌文件为空时应重新生成")
	}
	other, _, _ := resolveToken(env(""), t.TempDir(), true)
	if other == fresh {
		t.Error("每个数据目录的令牌应各不相同")
	}
}

func TestValidateCommand(t *testing.T) {
	isolateEnv(t)
	dir := t.TempDir()
	good := writeFile(t, dir, "good.json", `{"id":"good","tasks":[{"id":"a","command":"true"}]}`)
	bad := writeFile(t, dir, "bad.json", `{"id":"bad","tasks":[{"id":"a","command":"{{params.x}}"},{"id":"b","depends_on":["a","zz"],"command":"true"}]}`)
	writeFile(t, dir, "dup.json", `{"id":"good","tasks":[{"id":"a","command":"true"}]}`)
	writeFile(t, dir, "ignored.txt", "x")
	if r := run(t, "validate", good); r.code != 0 || !strings.Contains(r.stdout, "✓") || !strings.Contains(r.stdout, "good") {
		t.Errorf("有效文件: %+v", r)
	}
	r := run(t, "--lang", "en", "validate", bad)
	if r.code != exitFailed || !strings.Contains(r.stdout, "✗") || !strings.Contains(r.stdout, `depends on unknown task "zz"`) {
		t.Errorf("无效文件: %+v", r)
	}
	r = run(t, "--lang", "ja", "validate", dir)
	if r.code != exitFailed || strings.Count(r.stdout, "✗") != 2 || strings.Count(r.stdout, "✓") != 1 || !strings.Contains(r.stdout, "3 ファイル中、2 ファイルに問題があります") {
		t.Errorf("目录: %+v", r)
	}
	if !strings.Contains(r.stdout, "既に使われています") {
		t.Errorf("目录校验应发现重复的 id: %s", r.stdout)
	}
	if r := run(t, "validate"); r.code != exitUsage {
		t.Errorf("缺少参数: %+v", r)
	}
	if r := run(t, "validate", filepath.Join(dir, "missing.json")); r.code != exitFailed {
		t.Errorf("不存在的文件: %+v", r)
	}
	if r := run(t, "validate", t.TempDir()); r.code != exitFailed {
		t.Errorf("空目录: %+v", r)
	}
	// 随仓库发布的示例
	if r := run(t, "validate", examplesDir(t)); r.code != 0 {
		t.Errorf("示例应全部有效: %+v", r)
	}
}

var projectRoot = func() string {
	wd, _ := os.Getwd()
	return filepath.Join(wd, "..", "..")
}()

func examplesDir(t *testing.T) string {
	t.Helper()
	return filepath.Join(projectRoot, "examples")
}

func TestCronCommand(t *testing.T) {
	isolateEnv(t)
	r := run(t, "--lang", "en", "cron", "*/15 9-17 * * mon-fri", "-n", "3", "--tz", "Asia/Tokyo")
	if r.code != 0 || !strings.Contains(r.stdout, "Expression: */15 9-17 * * mon-fri") || !strings.Contains(r.stdout, "Asia/Tokyo") || strings.Count(r.stdout, "+09:00") != 3 {
		t.Errorf("cron: %+v", r)
	}
	if r := run(t, "cron", "0", "3", "*", "*", "1"); r.code != 0 || !strings.Contains(r.stdout, "0 3 * * 1") || !strings.Contains(r.stdout, "周一") {
		t.Errorf("不加引号的 5 个字段: %+v", r)
	}
	if r := run(t, "--lang", "ja", "cron", "61 * * * *"); r.code != exitFailed || !strings.Contains(r.stderr, "エラー") || !strings.Contains(r.stderr, "61") {
		t.Errorf("无效表达式: %+v", r)
	}
	if r := run(t, "cron", "* * * * *", "--tz", "Mars/Olympus"); r.code != exitFailed || !strings.Contains(r.stderr, "Mars/Olympus") {
		t.Errorf("无效时区: %+v", r)
	}
	for _, n := range []string{"0", "-1", "abc", "100000"} {
		if r := run(t, "cron", "* * * * *", "-n", n); r.code != exitUsage {
			t.Errorf("-n %s 应为用法错误: %+v", n, r)
		}
	}
	if r := run(t, "cron"); r.code != exitUsage {
		t.Errorf("缺少表达式: %+v", r)
	}
}

func TestRunCommand(t *testing.T) {
	isolateEnv(t)
	dir := t.TempDir()
	ok := writeFile(t, dir, "ok.json", `{"id":"ok","name":"演示\u001b[31m","params":[{"name":"who","default":"world"}],"tasks":[
	  {"id":"a","command":"echo hello $FF_PARAM_WHO; echo err >&2"},{"id":"b","depends_on":["a"],"command":"printf 'partial'; pwd"}]}`)
	r := run(t, "--lang", "en", "run", ok, "-p", "who=CI")
	if r.code != 0 {
		t.Fatalf("成功的运行应返回 0: %+v", r)
	}
	for _, want := range []string{"[a] hello CI\n", "[a] err\n", "[b] partial" + dir + "\n"} {
		if !strings.Contains(r.stdout, want) {
			t.Errorf("stdout 缺少 %q:\n%s", want, r.stdout)
		}
	}
	for _, want := range []string{"a started", "a success", "b success", "Run finished: success"} {
		if !strings.Contains(r.stderr, want) {
			t.Errorf("stderr 缺少 %q:\n%s", want, r.stderr)
		}
	}
	if strings.Contains(r.stderr, "\x1b") {
		t.Errorf("工作流名称里的控制字符不应原样输出到终端: %q", r.stderr)
	}
	fail := writeFile(t, dir, "fail.json", `{"id":"f","tasks":[{"id":"a","command":"exit 4"},{"id":"b","depends_on":["a"],"command":"true"},{"id":"c","depends_on":["a"],"when":"on_failure","command":"echo cleanup"}]}`)
	r = run(t, "--lang", "zh", "run", fail)
	if r.code != exitFailed || !strings.Contains(r.stderr, "命令以退出码 4 结束") || !strings.Contains(r.stderr, "b 已跳过：上游任务未成功") || !strings.Contains(r.stdout, "[c] cleanup") || !strings.Contains(r.stderr, "运行结束：失败") {
		t.Errorf("失败的运行应返回 1 并说明原因: %+v", r)
	}
	timeout := writeFile(t, dir, "timeout.json", `{"id":"t","timeout":"200ms","tasks":[{"id":"a","command":"sleep 30"}]}`)
	if r := run(t, "run", timeout, "--kill-grace", "100ms"); r.code != exitFailed || !strings.Contains(r.stderr, "超时") {
		t.Errorf("超时的运行应返回 1: %+v", r)
	}
	invalid := writeFile(t, dir, "invalid.json", `{"id":"x","tasks":[]}`)
	if r := run(t, "run", invalid); r.code != exitUsage || !strings.Contains(r.stderr, "tasks") {
		t.Errorf("无效的文件应返回 2: %+v", r)
	}
	if r := run(t, "run", ok, "-p", "nope=1"); r.code != exitUsage || !strings.Contains(r.stderr, "nope") {
		t.Errorf("未知参数应返回 2: %+v", r)
	}
	if r := run(t, "run", ok, "-p", "broken"); r.code != exitUsage {
		t.Errorf("格式错误的参数: %+v", r)
	}
	if r := run(t, "run"); r.code != exitUsage {
		t.Errorf("缺少文件: %+v", r)
	}
	if r := run(t, "run", ok, "--kill-grace", "soon"); r.code != exitUsage {
		t.Errorf("无效的 --kill-grace: %+v", r)
	}
	if r := run(t, "run", filepath.Join(dir, "missing.json")); r.code != exitUsage {
		t.Errorf("不存在的文件: %+v", r)
	}
}

// 示例工作流可以在一台普通的 Linux 机器上直接跑通。
func TestExamplesRunLocally(t *testing.T) {
	isolateEnv(t)
	work := t.TempDir()
	r := run(t, "run", filepath.Join(examplesDir(t), "etl-daily.json"), "-p", "rows=200", "-p", "date=2026-12-01", "-p", "workdir="+work)
	if r.code != 0 || !strings.Contains(r.stdout, "销售日报 2026-12-01") {
		t.Fatalf("ETL 示例: %+v", r)
	}
	if _, err := os.Stat(filepath.Join(work, "flowforge-sales-report-2026-12-01.txt")); err != nil {
		t.Errorf("应生成报表: %v", err)
	}
	if entries, _ := os.ReadDir(work); len(entries) != 1 {
		t.Errorf("临时目录应被清理，只留下报表: %v", entries)
	}
	src := t.TempDir()
	writeFile(t, src, "a.txt", "data")
	dest := filepath.Join(t.TempDir(), "backups")
	for i := 0; i < 4; i++ {
		if r := run(t, "run", filepath.Join(examplesDir(t), "backup-with-cleanup.json"), "-p", "source="+src, "-p", "dest="+dest, "-p", "keep=2"); r.code != 0 {
			t.Fatalf("备份示例第 %d 次: %+v", i, r)
		}
	}
	if entries, _ := os.ReadDir(dest); len(entries) != 2 {
		t.Errorf("应只保留 2 份备份: %v", entries)
	}
	// 源目录不存在：失败并清理，不留下半成品
	r = run(t, "--lang", "en", "run", filepath.Join(examplesDir(t), "backup-with-cleanup.json"), "-p", "source=/nonexistent-dir-xyz", "-p", "dest="+dest)
	if r.code != exitFailed || !strings.Contains(r.stderr, "cleanup_failed") {
		t.Errorf("备份失败时应执行清理任务: %+v", r)
	}
	if entries, _ := os.ReadDir(dest); len(entries) != 2 {
		t.Errorf("失败的备份不应留下文件: %v", entries)
	}
	r = run(t, "run", filepath.Join(examplesDir(t), "flaky-retry.json"), "-p", "fail_times=1", "-p", "slow_seconds=0")
	if r.code != 0 || !strings.Contains(r.stdout, "attempt-2") {
		t.Errorf("重试示例: %+v", r)
	}
	// 健康检查示例：没有服务可探测时走告警分支
	r = run(t, "--lang", "en", "run", filepath.Join(examplesDir(t), "http-healthcheck.json"), "-p", "url=http://127.0.0.1:1/health")
	if r.code != exitFailed || !strings.Contains(r.stdout+r.stderr, "[alert]") {
		t.Errorf("健康检查示例（失败分支）: %+v", r)
	}
}

func TestPrefixLog(t *testing.T) {
	var out bytes.Buffer
	l := &prefixLog{mu: new(syncMutex), out: &out, prefix: "[t] "}
	l.Write([]byte("one\ntw"))
	l.Write([]byte("o\r\n\nthree"))
	l.Note("[note]\n")
	l.Write([]byte(strings.Repeat("x", maxLineBuffer+10)))
	l.Close()
	lines := strings.Split(out.String(), "\n")
	if lines[0] != "[t] one" || lines[1] != "[t] two" || lines[2] != "[t] " || lines[3] != "[t] three[note]" {
		t.Errorf("前缀输出: %q", lines[:4])
	}
	if l.Size() != int64(len("one\ntwo\r\n\nthree[note]\n")+maxLineBuffer+10) || l.Truncated() {
		t.Errorf("Size = %d", l.Size())
	}
	if !strings.HasSuffix(out.String(), "\n") || len(lines) < 6 {
		t.Errorf("超长的行应被强制换行输出，结尾的残留也要输出: %d 行", len(lines))
	}
}

func TestTableAlignment(t *testing.T) {
	var out bytes.Buffer
	table(&out, [][]string{{"ID", "名称", "X"}, {"a", "中文名字", "1"}, {"long-id", "en", "2"}})
	lines := strings.Split(strings.TrimRight(out.String(), "\n"), "\n")
	col := func(line, cell string) int { return displayWidth(line[:strings.Index(line, cell)]) }
	if col(lines[0], "X") != col(lines[1], "1") || col(lines[1], "1") != col(lines[2], "2") {
		t.Errorf("中日文宽字符下列没有对齐:\n%s", out.String())
	}
	if sanitize("a\x1b[31mb\x07\u009bc\tд") != "a[31mbcд" {
		t.Errorf("sanitize = %q", sanitize("a\x1b[31mb\x07\u009bc\tд"))
	}
}

func TestServerConfigErrors(t *testing.T) {
	isolateEnv(t)
	for _, args := range [][]string{
		{"server", "--addr", "not-an-address"},
		{"server", "--max-active-runs", "0"},
		{"server", "--log-max-bytes", "tiny"},
		{"server", "--retention-age", "forever"},
		{"server", "--kill-grace", "-5s"},
		{"server", "--unknown-flag"},
		{"server", "extra-arg"},
		{"server", "--addr"},
	} {
		if r := run(t, args...); r.code != exitUsage || r.stderr == "" {
			t.Errorf("%v 应为用法错误: %+v", args, r)
		}
	}
	t.Setenv("FLOWFORGE_RETENTION_RUNS", "many")
	if r := run(t, "--lang", "en", "server"); r.code != exitUsage || !strings.Contains(r.stderr, "FLOWFORGE_RETENTION_RUNS") {
		t.Errorf("环境变量里的非法值应指明来源: %+v", r)
	}
	t.Setenv("FLOWFORGE_RETENTION_RUNS", "")
	// 非本机地址没有令牌：拒绝启动，并且不留下数据
	data := filepath.Join(t.TempDir(), "data")
	r := run(t, "--lang", "en", "server", "--addr", "0.0.0.0:0", "--data", data, "--workflows", t.TempDir())
	if r.code != exitFailed || !strings.Contains(r.stderr, "FLOWFORGE_TOKEN") {
		t.Errorf("应拒绝启动: %+v", r)
	}
	if _, err := os.Stat(filepath.Join(data, "token")); !os.IsNotExist(err) {
		t.Error("拒绝启动时不应生成令牌")
	}
	t.Setenv("FLOWFORGE_TOKEN", "short")
	if r := run(t, "server", "--addr", "127.0.0.1:0", "--data", data, "--workflows", t.TempDir()); r.code != exitFailed || !strings.Contains(r.stderr, "16") {
		t.Errorf("过短的令牌应被拒绝: %+v", r)
	}
}

func TestClientWithoutServerOrToken(t *testing.T) {
	isolateEnv(t)
	if r := run(t, "--lang", "en", "list"); r.code != exitFailed || !strings.Contains(r.stderr, "no access token found") {
		t.Errorf("没有令牌: %+v", r)
	}
	t.Setenv("FLOWFORGE_TOKEN", "some-token-0123456789")
	if r := run(t, "--lang", "en", "list", "--server", "http://127.0.0.1:1"); r.code != exitFailed || !strings.Contains(r.stderr, "cannot reach the FlowForge server") {
		t.Errorf("连不上服务: %+v", r)
	}
	if r := run(t, "list", "--server", "ftp://x"); r.code != exitFailed {
		t.Errorf("非法的服务地址: %+v", r)
	}
	for _, args := range [][]string{{"trigger"}, {"logs"}, {"cancel"}, {"retry"}, {"runs", "extra"}, {"trigger", "a", "b"}, {"logs", "a", "b", "c"}} {
		if r := run(t, args...); r.code != exitUsage {
			t.Errorf("%v 应为用法错误: %+v", args, r)
		}
	}
}
