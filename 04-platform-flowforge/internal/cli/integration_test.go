package cli

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// 集成测试：编译出真正的二进制，作为独立进程启动，再从外部操作它（信号、kill -9、命令行客户端）。

var (
	buildOnce sync.Once
	binPath   string
	buildErr  error
)

func binary(t *testing.T) string {
	t.Helper()
	if testing.Short() {
		t.Skip("-short 模式下跳过需要编译二进制的集成测试")
	}
	buildOnce.Do(func() {
		dir, err := os.MkdirTemp("", "flowforge-bin-")
		if err != nil {
			buildErr = err
			return
		}
		binPath = filepath.Join(dir, "flowforge")
		cmd := exec.Command("go", "build", "-o", binPath, ".")
		cmd.Dir = projectRoot
		if out, err := cmd.CombinedOutput(); err != nil {
			buildErr = fmt.Errorf("go build: %v\n%s", err, out)
		}
	})
	if buildErr != nil {
		t.Fatal(buildErr)
	}
	return binPath
}

func TestMain(m *testing.M) {
	code := m.Run()
	if binPath != "" {
		os.RemoveAll(filepath.Dir(binPath))
	}
	os.Exit(code)
}

type proc struct {
	t      *testing.T
	cmd    *exec.Cmd
	url    string
	stderr *lockedBuffer
	stdout *lockedBuffer
	done   chan struct{}
	err    error
}

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

var urlPattern = regexp.MustCompile(`http://127\.0\.0\.1:\d+`)

func cleanEnv(extra ...string) []string {
	env := []string{"PATH=" + os.Getenv("PATH"), "HOME=" + os.Getenv("HOME"), "TMPDIR=" + os.Getenv("TMPDIR"), "FLOWFORGE_LANG=en"}
	return append(env, extra...)
}

// startServer 启动服务进程并等它打印出监听地址。
func startServer(t *testing.T, data, workflows string, env []string, args ...string) *proc {
	t.Helper()
	p := spawn(t, env, append([]string{"server", "--addr", "127.0.0.1:0", "--data", data, "--workflows", workflows, "--kill-grace", "300ms"}, args...)...)
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		if m := urlPattern.FindString(p.stderr.String()); m != "" {
			p.url = m
			return p
		}
		select {
		case <-p.done:
			t.Fatalf("服务进程提前退出: %v\n%s", p.err, p.stderr.String())
		default:
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("服务没有在限定时间内启动:\n%s", p.stderr.String())
	return nil
}

func spawn(t *testing.T, env []string, args ...string) *proc {
	t.Helper()
	p := &proc{t: t, stderr: &lockedBuffer{}, stdout: &lockedBuffer{}, done: make(chan struct{})}
	p.cmd = exec.Command(binary(t), args...)
	p.cmd.Env = env
	p.cmd.Dir = t.TempDir()
	p.cmd.Stdout = p.stdout
	p.cmd.Stderr = p.stderr
	p.cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := p.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { p.err = p.cmd.Wait(); close(p.done) }()
	t.Cleanup(func() {
		select {
		case <-p.done:
		default:
			p.cmd.Process.Kill()
			<-p.done
		}
	})
	return p
}

func (p *proc) wait(timeout time.Duration) int {
	p.t.Helper()
	select {
	case <-p.done:
		return p.cmd.ProcessState.ExitCode()
	case <-time.After(timeout):
		p.t.Fatalf("进程没有在 %s 内退出:\n%s", timeout, p.stderr.String())
		return -1
	}
}

func (p *proc) api(method, path, token string, body string) (int, map[string]any) {
	p.t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, _ := http.NewRequest(method, p.url+path, reader)
	req.Header.Set("Authorization", "Bearer "+token)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		p.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	var out map[string]any
	json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

// cli 以独立进程运行一条客户端命令。
func cli(t *testing.T, env []string, args ...string) result {
	t.Helper()
	cmd := exec.Command(binary(t), args...)
	cmd.Env = env
	cmd.Dir = t.TempDir()
	var out, errBuf bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errBuf
	err := cmd.Run()
	code := 0
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else {
			t.Fatal(err)
		}
	}
	return result{code, out.String(), errBuf.String()}
}

func alive(pid int) bool {
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return false
	}
	idx := bytes.LastIndexByte(data, ')')
	return idx >= 0 && !strings.HasPrefix(strings.TrimSpace(string(data[idx+1:])), "Z")
}

func pidsFrom(t *testing.T, path string, want int) []int {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		data, _ := os.ReadFile(path)
		fields := strings.Fields(string(data))
		if len(fields) >= want {
			var pids []int
			for _, f := range fields {
				pid, _ := strconv.Atoi(f)
				pids = append(pids, pid)
			}
			return pids
		}
		if time.Now().After(deadline) {
			t.Fatalf("pid 文件 %s 里没有等到 %d 个进程号: %q", path, want, data)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func waitDead(t *testing.T, pids []int, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		n := 0
		for _, pid := range pids {
			if alive(pid) {
				n++
			}
		}
		if n == 0 {
			return
		}
		if time.Now().After(deadline) {
			for _, pid := range pids {
				syscall.Kill(pid, syscall.SIGKILL)
			}
			t.Fatalf("进程仍然存活: %v", pids)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func setupDirs(t *testing.T, workflows map[string]string) (data, wf string) {
	t.Helper()
	data, wf = filepath.Join(t.TempDir(), "data"), t.TempDir()
	for name, content := range workflows {
		writeFile(t, wf, name, content)
	}
	return data, wf
}

// kill -9 服务进程 → 重启：历史保留，未结束的运行标记为中断，遗留的任务进程被清理。
func TestCrashRecoveryAfterKill9(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "pids")
	data, wf := setupDirs(t, map[string]string{
		"quick.json": `{"id":"quick","tasks":[{"id":"a","command":"echo persisted-output"}]}`,
		"long.json":  `{"id":"long","tasks":[{"id":"work","command":"echo $$ >> ` + pidFile + `; sh -c 'echo $$ >> ` + pidFile + `; sleep 600' & sleep 600 & echo $! >> ` + pidFile + `; echo working; wait"},{"id":"after","depends_on":["work"],"command":"true"}]}`,
		"queue.json": `{"id":"queue","concurrency":"queue","tasks":[{"id":"a","command":"sleep 600"}]}`,
	})
	first := startServer(t, data, wf, cleanEnv())
	// 令牌：首次启动生成并打印一次，文件权限 0600
	tokenBytes, err := os.ReadFile(filepath.Join(data, "token"))
	if err != nil {
		t.Fatal(err)
	}
	token := strings.TrimSpace(string(tokenBytes))
	if info, _ := os.Stat(filepath.Join(data, "token")); info.Mode().Perm() != 0o600 || len(token) != 64 {
		t.Errorf("令牌文件: %v %d", info.Mode(), len(token))
	}
	if strings.Count(first.stderr.String(), token) != 1 {
		t.Errorf("首次启动应恰好打印一次令牌:\n%s", first.stderr.String())
	}
	if info, _ := os.Stat(data); info.Mode().Perm() != 0o700 {
		t.Errorf("数据目录权限: %v", info.Mode())
	}
	_, created := first.api("POST", "/api/workflows/quick/trigger", token, "")
	quickID := created["run"].(map[string]any)["id"].(string)
	deadline := time.Now().Add(10 * time.Second)
	for {
		_, got := first.api("GET", "/api/runs/"+quickID, token, "")
		if got["run"].(map[string]any)["status"] == "success" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("quick 没有完成")
		}
		time.Sleep(20 * time.Millisecond)
	}
	_, created = first.api("POST", "/api/workflows/long/trigger", token, "")
	longID := created["run"].(map[string]any)["id"].(string)
	_, created = first.api("POST", "/api/workflows/queue/trigger", token, "")
	queueRunning := created["run"].(map[string]any)["id"].(string)
	_, created = first.api("POST", "/api/workflows/queue/trigger", token, "")
	queued := created["run"].(map[string]any)["id"].(string)
	pids := pidsFrom(t, pidFile, 3)
	time.Sleep(200 * time.Millisecond) // 让进程组号落盘

	// 第二个实例不能同时使用同一个数据目录
	second := spawn(t, cleanEnv(), "server", "--addr", "127.0.0.1:0", "--data", data, "--workflows", wf)
	if code := second.wait(10 * time.Second); code != exitFailed || !strings.Contains(second.stderr.String(), "in use by another FlowForge process") {
		t.Errorf("数据目录应被锁住: 退出码 %d\n%s", code, second.stderr.String())
	}

	// kill -9：没有任何清理的机会
	if err := first.cmd.Process.Signal(syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	<-first.done
	for _, pid := range pids {
		if !alive(pid) {
			t.Fatalf("服务被 kill -9 后任务进程 %d 应该还活着（成为孤儿），否则这个测试没有意义", pid)
		}
	}
	// 模拟写到一半的状态文件和临时文件
	os.WriteFile(filepath.Join(data, "runs", "long", longID, ".tmp-999"), []byte(`{"id": "half`), 0o600)

	restarted := startServer(t, data, wf, cleanEnv(), "--shutdown-grace", "1s")
	if strings.Contains(restarted.stderr.String(), token) {
		t.Error("再次启动不应再打印令牌")
	}
	if !strings.Contains(restarted.stderr.String(), "3 run(s) were unfinished") {
		t.Errorf("启动日志应说明恢复情况:\n%s", restarted.stderr.String())
	}
	waitDead(t, pids, 5*time.Second)
	status, got := restarted.api("GET", "/api/runs/"+longID, token, "")
	run := got["run"].(map[string]any)
	if status != 200 || run["status"] != "interrupted" || run["error"].(map[string]any)["code"] != "run_interrupted" {
		t.Errorf("崩溃时在跑的运行: %v", run)
	}
	tasks := run["tasks"].([]any)
	if tasks[0].(map[string]any)["status"] != "interrupted" || tasks[1].(map[string]any)["status"] != "skipped" {
		t.Errorf("任务状态: %v", tasks)
	}
	for id, want := range map[string]string{quickID: "success", queueRunning: "interrupted", queued: "interrupted"} {
		_, got := restarted.api("GET", "/api/runs/"+id, token, "")
		if s := got["run"].(map[string]any)["status"]; s != want {
			t.Errorf("运行 %s 的状态 = %v，期望 %s", id, s, want)
		}
	}
	// 崩溃前的日志还在
	env := cleanEnv("FLOWFORGE_URL="+restarted.url, "FLOWFORGE_TOKEN="+token)
	if r := cli(t, env, "logs", quickID, "a"); r.code != 0 || r.stdout != "persisted-output\n" {
		t.Errorf("历史日志: %+v", r)
	}
	if r := cli(t, env, "logs", longID); r.code != 0 || !strings.Contains(r.stdout, "[work] working") {
		t.Errorf("中断的运行的日志: %+v", r)
	}
	// 中断的运行可以重试；重试的运行正常执行
	if r := cli(t, env, "retry", longID); r.code != 0 || !strings.Contains(r.stdout, "created retry run") {
		t.Errorf("重试: %+v", r)
	}
	newPids := pidsFrom(t, pidFile, 6)[3:]
	// 优雅停机：SIGTERM 后在宽限期内中断任务并退出
	restarted.cmd.Process.Signal(syscall.SIGTERM)
	if code := restarted.wait(15 * time.Second); code != 0 {
		t.Errorf("SIGTERM 后应正常退出: %d\n%s", code, restarted.stderr.String())
	}
	waitDead(t, newPids, 5*time.Second)
	if _, err := os.Stat(filepath.Join(data, "runs", "long", longID, ".tmp-999")); !os.IsNotExist(err) {
		t.Error("遗留的临时文件应被清理")
	}
}

func TestGracefulShutdownWaitsForRunningTasks(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "done")
	data, wf := setupDirs(t, map[string]string{
		"brief.json":   `{"id":"brief","tasks":[{"id":"a","command":"sleep 1; echo ok > ` + marker + `"}]}`,
		"forever.json": `{"id":"forever","tasks":[{"id":"a","command":"trap '' TERM; sleep 600"}]}`,
	})
	token := "integration-token-0123456789"
	srv := startServer(t, data, wf, cleanEnv("FLOWFORGE_TOKEN="+token), "--shutdown-grace", "2s")
	if strings.Contains(srv.stderr.String(), token) {
		t.Error("通过环境变量提供的令牌不应被打印")
	}
	if _, err := os.Stat(filepath.Join(data, "token")); !os.IsNotExist(err) {
		t.Error("使用显式令牌时不应生成令牌文件")
	}
	_, created := srv.api("POST", "/api/workflows/brief/trigger", token, "")
	briefID := created["run"].(map[string]any)["id"].(string)
	_, created = srv.api("POST", "/api/workflows/forever/trigger", token, "")
	foreverID := created["run"].(map[string]any)["id"].(string)
	time.Sleep(300 * time.Millisecond)
	start := time.Now()
	srv.cmd.Process.Signal(syscall.SIGTERM)
	// 停机期间不再接受新的触发，但健康检查仍然可用
	time.Sleep(200 * time.Millisecond)
	if status, body := srv.api("POST", "/api/workflows/brief/trigger", token, ""); status != http.StatusServiceUnavailable || body["code"] != "shutting_down" {
		t.Errorf("停机期间触发应返回 503: %d %v", status, body)
	}
	if code := srv.wait(20 * time.Second); code != 0 {
		t.Fatalf("退出码 = %d\n%s", code, srv.stderr.String())
	}
	elapsed := time.Since(start)
	if elapsed < 1800*time.Millisecond || elapsed > 8*time.Second {
		t.Errorf("停机耗时 %s：应等满 2 秒宽限期后中断剩余任务", elapsed)
	}
	if _, err := os.Stat(marker); err != nil {
		t.Error("宽限期内能完成的任务应被等待完成")
	}
	// 状态已落盘：重新启动后可以读到
	again := startServer(t, data, wf, cleanEnv("FLOWFORGE_TOKEN="+token))
	if strings.Contains(again.stderr.String(), "unfinished") {
		t.Errorf("优雅停机后不应再有未结束的运行:\n%s", again.stderr.String())
	}
	_, got := again.api("GET", "/api/runs/"+briefID, token, "")
	if got["run"].(map[string]any)["status"] != "success" {
		t.Errorf("brief: %v", got["run"])
	}
	_, got = again.api("GET", "/api/runs/"+foreverID, token, "")
	if got["run"].(map[string]any)["status"] != "interrupted" {
		t.Errorf("forever: %v", got["run"])
	}
	// 连续两次信号：立即中断
	_, created = again.api("POST", "/api/workflows/forever/trigger", token, "")
	time.Sleep(300 * time.Millisecond)
	start = time.Now()
	again.cmd.Process.Signal(syscall.SIGINT)
	time.Sleep(100 * time.Millisecond)
	again.cmd.Process.Signal(syscall.SIGINT)
	if code := again.wait(20 * time.Second); code != 0 {
		t.Errorf("退出码 = %d", code)
	}
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Errorf("第二次信号应立即中断（默认宽限期是 30 秒），实际耗时 %s", elapsed)
	}
}

func TestServerRefusesUnsafeBind(t *testing.T) {
	data, wf := setupDirs(t, nil)
	p := spawn(t, cleanEnv(), "server", "--addr", "0.0.0.0:0", "--data", data, "--workflows", wf)
	if code := p.wait(10 * time.Second); code != exitFailed || !strings.Contains(p.stderr.String(), "refusing to listen on a non-loopback address") {
		t.Errorf("没有显式令牌时监听 0.0.0.0 应被拒绝: %d\n%s", code, p.stderr.String())
	}
	// 数据目录里已有自动生成的令牌也不行：必须由运维人员显式设置
	os.MkdirAll(data, 0o700)
	os.WriteFile(filepath.Join(data, "token"), []byte(strings.Repeat("a", 64)+"\n"), 0o600)
	p = spawn(t, cleanEnv(), "server", "--addr", ":0", "--data", data, "--workflows", wf)
	if code := p.wait(10 * time.Second); code != exitFailed {
		t.Errorf("已有令牌文件时监听所有地址同样应被拒绝: %d", code)
	}
	// 显式令牌：允许，并给出警告
	ok := spawn(t, cleanEnv("FLOWFORGE_TOKEN=explicit-operator-token-123456"), "server", "--addr", "0.0.0.0:0", "--data", data, "--workflows", wf)
	deadline := time.Now().Add(10 * time.Second)
	for !strings.Contains(ok.stderr.String(), "Warning: the server is reachable from other machines") {
		if time.Now().After(deadline) {
			t.Fatalf("应启动并给出警告:\n%s", ok.stderr.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
	ok.cmd.Process.Signal(syscall.SIGTERM)
	ok.wait(10 * time.Second)
	// 端口被占用：给出明确的错误
	srv := startServer(t, filepath.Join(t.TempDir(), "d2"), wf, cleanEnv())
	busy := spawn(t, cleanEnv(), "server", "--addr", strings.TrimPrefix(srv.url, "http://"), "--data", filepath.Join(t.TempDir(), "d3"), "--workflows", wf)
	if code := busy.wait(10 * time.Second); code != exitFailed || !strings.Contains(busy.stderr.String(), "cannot listen on") {
		t.Errorf("端口被占用: %d\n%s", code, busy.stderr.String())
	}
}

func TestClientCommandsEndToEnd(t *testing.T) {
	data, wf := setupDirs(t, map[string]string{
		"greet.json": `{"id":"greet","name":"问候","schedule":"0 4 * * *","timezone":"Asia/Shanghai","params":[{"name":"who","default":"world"}],"tasks":[{"id":"say","command":"echo hello $FF_PARAM_WHO"},{"id":"again","depends_on":["say"],"command":"echo again; sleep 0.3; echo {{tasks.say.output | quote}}"}]}`,
		"bad.json":   `{"id":"bad","tasks":[{"id":"x","command":"echo nope >&2; exit 9"}]}`,
		"wait.json":  `{"id":"wait","tasks":[{"id":"x","command":"echo begin; sleep 600"}]}`,
		"oops.json":  `{"id":"oops","tasks":[`,
	})
	srv := startServer(t, data, wf, cleanEnv())
	// 客户端从数据目录读取令牌
	env := cleanEnv("FLOWFORGE_URL="+srv.url, "FLOWFORGE_DATA="+data)
	list := cli(t, env, "list")
	if list.code != 0 || !strings.Contains(list.stdout, "greet") || !strings.Contains(list.stdout, "0 4 * * * (Asia/Shanghai)") || !strings.Contains(list.stderr, "oops.json") {
		t.Fatalf("list: %+v", list)
	}
	if r := cli(t, cleanEnv("FLOWFORGE_URL="+srv.url, "FLOWFORGE_TOKEN=wrong-token-0123456789"), "--lang", "ja", "list"); r.code != exitFailed || !strings.Contains(r.stderr, "有効なアクセストークンが必要です") {
		t.Errorf("错误的令牌应得到本地化的服务端错误: %+v", r)
	}
	trig := cli(t, env, "trigger", "greet", "-p", "who=CLI", "--wait")
	if trig.code != 0 || !strings.Contains(trig.stdout, "created run") || !strings.Contains(trig.stdout, "Run finished: success") || !strings.Contains(trig.stdout, "say") {
		t.Fatalf("trigger --wait: %+v", trig)
	}
	runID := regexp.MustCompile(`\d{8}T\d{6}-[0-9a-f]{8}`).FindString(trig.stdout)
	if r := cli(t, env, "trigger", "bad", "--wait"); r.code != exitFailed || !strings.Contains(r.stdout, "command exited with code 9") {
		t.Errorf("失败的运行 --wait 应返回 1: %+v", r)
	}
	if r := cli(t, env, "--lang", "zh", "trigger", "nope"); r.code != exitFailed || !strings.Contains(r.stderr, "工作流 \"nope\" 不存在") {
		t.Errorf("未知工作流: %+v", r)
	}
	if r := cli(t, env, "trigger", "greet", "-p", "bogus=1"); r.code != exitFailed || !strings.Contains(r.stderr, "bogus") {
		t.Errorf("未知参数: %+v", r)
	}
	runs := cli(t, env, "--lang", "ja", "runs")
	if runs.code != 0 || !strings.Contains(runs.stdout, runID) || !strings.Contains(runs.stdout, "成功") || !strings.Contains(runs.stdout, "失敗") || !strings.Contains(runs.stdout, "2 件中 2 件を表示") {
		t.Errorf("runs: %+v", runs)
	}
	if r := cli(t, env, "runs", "--workflow", "bad", "--status", "failed", "--limit", "1"); r.code != 0 || strings.Contains(r.stdout, runID) || !strings.Contains(r.stdout, "showing 1 of 1") {
		t.Errorf("runs 筛选: %+v", r)
	}
	if r := cli(t, env, "runs", "--status", "bogus"); r.code != exitFailed {
		t.Errorf("非法的筛选条件: %+v", r)
	}
	if r := cli(t, env, "logs", runID, "say"); r.code != 0 || r.stdout != "hello CLI\n" {
		t.Errorf("logs 单个任务: %+v", r)
	}
	if r := cli(t, env, "logs", runID); r.code != 0 || r.stdout != "[say] hello CLI\n[again] again\n[again] hello CLI\n" {
		t.Errorf("logs 整个运行: %+v", r)
	}
	if r := cli(t, env, "logs", runID, "ghost"); r.code != exitFailed {
		t.Errorf("logs 不存在的任务: %+v", r)
	}
	// logs -f 跟随一个进行中的运行，取消后结束
	started := cli(t, env, "trigger", "wait")
	waitID := regexp.MustCompile(`\d{8}T\d{6}-[0-9a-f]{8}`).FindString(started.stdout)
	follow := exec.Command(binary(t), "logs", "-f", waitID)
	follow.Env = env
	pipe, _ := follow.StdoutPipe()
	if err := follow.Start(); err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(pipe)
	line, _ := reader.ReadString('\n')
	if line != "[x] begin\n" {
		t.Errorf("logs -f 的第一行: %q", line)
	}
	if r := cli(t, env, "cancel", waitID); r.code != 0 {
		t.Errorf("cancel: %+v", r)
	}
	rest, _ := io.ReadAll(reader)
	done := make(chan error, 1)
	go func() { done <- follow.Wait() }()
	select {
	case err := <-done:
		if err != nil || !strings.Contains(string(rest), "cancelled") {
			t.Errorf("logs -f 应在运行结束后退出并输出最后的日志: %v %q", err, rest)
		}
	case <-time.After(10 * time.Second):
		follow.Process.Kill()
		t.Fatal("logs -f 没有在运行结束后退出")
	}
	if r := cli(t, env, "cancel", waitID); r.code != exitFailed || !strings.Contains(r.stderr, "already finished") {
		t.Errorf("重复取消: %+v", r)
	}
	if r := cli(t, env, "retry", runID); r.code != exitFailed || !strings.Contains(r.stderr, "nothing to retry") {
		t.Errorf("重试成功的运行: %+v", r)
	}
	// 访问日志在标准输出，一行一个 JSON，不含令牌
	token, _ := os.ReadFile(filepath.Join(data, "token"))
	access := srv.stdout.String()
	if strings.Contains(access, strings.TrimSpace(string(token))) || !strings.Contains(access, `"path":"/api/workflows"`) {
		t.Errorf("访问日志:\n%.500s", access)
	}
	// 热加载：修好坏文件后无需重启
	writeFile(t, wf, "oops.json", `{"id":"oops","tasks":[{"id":"a","command":"true"}]}`)
	deadline := time.Now().Add(10 * time.Second)
	for {
		if r := cli(t, env, "list"); strings.Contains(r.stdout, "oops") && r.stderr == "" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("修改后的工作流没有被热加载")
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// flowforge run 被 Ctrl-C 打断：退出码 130，任务进程全部结束。
func TestLocalRunInterruptedBySignal(t *testing.T) {
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "pids")
	file := writeFile(t, dir, "long.json", `{"id":"long","tasks":[{"id":"a","command":"echo $$ >> `+pidFile+`; sleep 600 & echo $! >> `+pidFile+`; wait"},{"id":"b","depends_on":["a"],"command":"echo never"}]}`)
	p := spawn(t, cleanEnv(), "run", file, "--kill-grace", "300ms")
	pids := pidsFrom(t, pidFile, 2)
	p.cmd.Process.Signal(syscall.SIGINT)
	if code := p.wait(10 * time.Second); code != exitCancelled {
		t.Errorf("退出码 = %d，期望 130\n%s", code, p.stderr.String())
	}
	waitDead(t, pids, 3*time.Second)
	if !strings.Contains(p.stderr.String(), "Run finished: cancelled") || strings.Contains(p.stdout.String(), "never") {
		t.Errorf("输出:\n%s\n%s", p.stderr.String(), p.stdout.String())
	}
}
