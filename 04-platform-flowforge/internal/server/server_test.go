package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"flowforge/internal/engine"
	"flowforge/internal/i18n"
	"flowforge/internal/scheduler"
	"flowforge/internal/store"
	"flowforge/internal/workflow"
)

const testToken = "test-token-0123456789abcdef"

type stack struct {
	t      *testing.T
	wfDir  string
	data   string
	reg    *workflow.Registry
	st     *store.Store
	mgr    *engine.Manager
	sched  *scheduler.Scheduler
	srv    *Server
	ts     *httptest.Server
	access *syncBuffer
	errlog *syncBuffer
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

var baseWorkflows = map[string]string{
	"hello.json": `{"id":"hello","name":"你好 <b>世界</b>","description":"d","schedule":"0 3 * * *","timezone":"Asia/Tokyo",
	  "params":[{"name":"who","default":"world","description":"问候对象"}],
	  "tasks":[{"id":"greet","command":"echo \"hello $FF_PARAM_WHO\""},{"id":"done","depends_on":["greet"],"command":"echo {{tasks.greet.output | quote}}"}]}`,
	"fail.json":   `{"id":"fail","tasks":[{"id":"ok","command":"echo fine"},{"id":"bad","depends_on":["ok"],"command":"echo boom >&2; exit 3"},{"id":"after","depends_on":["bad"],"command":"true"}]}`,
	"slow.json":   `{"id":"slow","concurrency":"skip","tasks":[{"id":"sleep","command":"echo started; sleep 30"}]}`,
	"broken.json": `{"id":"broken","tasks":[{"id":"a","command":"x","depends_on":["ghost"]}]}`,
}

func newStack(t *testing.T, cfg Config, files map[string]string) *stack {
	t.Helper()
	if files == nil {
		files = baseWorkflows
	}
	s := &stack{t: t, wfDir: t.TempDir(), data: t.TempDir(), access: &syncBuffer{}, errlog: &syncBuffer{}}
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(s.wfDir, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	var err error
	s.reg = workflow.NewRegistry(s.wfDir)
	if s.st, err = store.Open(s.data); err != nil {
		t.Fatal(err)
	}
	bus := engine.NewBus()
	s.mgr = engine.NewManager(s.st, s.reg, bus, engine.Config{KillGrace: 200 * time.Millisecond, Lang: i18n.EN, LogMaxBytes: 4 << 20})
	s.sched = scheduler.New(s.reg, s.mgr, s.st, scheduler.Options{Catchup: true, OnChange: func() { bus.Publish(engine.Event{Type: "workflows"}) }})
	cfg.Token = testToken
	cfg.Version = "9.9.9-test"
	cfg.AccessLog = s.access
	cfg.ErrorLog = s.errlog
	if cfg.AuthLimit == 0 {
		cfg.AuthLimit = 1000000
	}
	s.srv = New(cfg, s.reg, s.st, s.mgr, s.sched)
	s.ts = httptest.NewServer(s.srv.Handler())
	t.Cleanup(func() {
		s.srv.Stop()
		s.ts.CloseClientConnections()
		s.ts.Close()
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		s.mgr.Shutdown(ctx)
		s.st.Close()
	})
	return s
}

type response struct {
	status int
	header http.Header
	body   []byte
	json   map[string]any
}

func (r *response) code() string {
	if r.json == nil {
		return ""
	}
	c, _ := r.json["code"].(string)
	return c
}

func (s *stack) do(method, path string, body any, headers ...string) *response {
	s.t.Helper()
	var reader io.Reader
	switch b := body.(type) {
	case nil:
	case string:
		reader = strings.NewReader(b)
	case []byte:
		reader = bytes.NewReader(b)
	default:
		data, _ := json.Marshal(b)
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, s.ts.URL+path, reader)
	if err != nil {
		s.t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+testToken)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for i := 0; i+1 < len(headers); i += 2 {
		if headers[i] == "Host" {
			req.Host = headers[i+1]
			continue
		}
		if headers[i+1] == "" {
			req.Header.Del(headers[i])
		} else {
			req.Header.Set(headers[i], headers[i+1])
		}
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		s.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	out := &response{status: resp.StatusCode, header: resp.Header, body: data}
	json.Unmarshal(data, &out.json)
	return out
}

func (s *stack) trigger(id string, params map[string]any) string {
	s.t.Helper()
	resp := s.do("POST", "/api/workflows/"+id+"/trigger", map[string]any{"params": params})
	if resp.status != http.StatusCreated {
		s.t.Fatalf("触发 %s 失败: %d %s", id, resp.status, resp.body)
	}
	return resp.json["run"].(map[string]any)["id"].(string)
}

func (s *stack) waitRun(id string) map[string]any {
	s.t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		resp := s.do("GET", "/api/runs/"+id, nil)
		run := resp.json["run"].(map[string]any)
		if store.RunFinished(run["status"].(string)) {
			return run
		}
		time.Sleep(10 * time.Millisecond)
	}
	s.t.Fatalf("运行 %s 没有结束", id)
	return nil
}

func (s *stack) waitTaskRunning(id, task string) {
	s.t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if run, ok := s.st.Get(id); ok {
			if t := run.Task(task); t != nil && t.Status == store.TaskRunning && t.PGID != 0 {
				return
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	s.t.Fatalf("任务 %s/%s 没有开始运行", id, task)
}

// 每一条需要鉴权的路由：缺少令牌、令牌错误、鉴权方案错误都必须是 401，且不执行任何操作。
func TestEveryRouteRequiresToken(t *testing.T) {
	s := newStack(t, Config{}, nil)
	runID := s.trigger("hello", nil)
	s.waitRun(runID)
	before := len(s.st.All())
	fill := func(seg string) string {
		switch seg {
		case ":id":
			return "ID"
		case ":task":
			return "greet"
		}
		return seg
	}
	checked := 0
	for _, rt := range s.srv.routes {
		for _, id := range []string{"hello", runID} {
			parts := make([]string, len(rt.segments))
			for i, seg := range rt.segments {
				parts[i] = strings.ReplaceAll(fill(seg), "ID", id)
			}
			path := "/" + strings.Join(parts, "/")
			variants := map[string][]string{
				"缺少令牌":     {"Authorization", ""},
				"令牌错误":     {"Authorization", "Bearer wrong-token-0123456789abcdef"},
				"令牌前缀":     {"Authorization", "Bearer " + testToken[:len(testToken)-1]},
				"令牌加后缀":    {"Authorization", "Bearer " + testToken + "x"},
				"Basic 方案": {"Authorization", "Basic " + testToken},
				"没有方案":     {"Authorization", testToken},
				"空 Bearer": {"Authorization", "Bearer "},
				"令牌放在查询串里": {"Authorization", ""},
			}
			for name, hdr := range variants {
				target := path
				if name == "令牌放在查询串里" {
					target += "?token=" + testToken + "&access_token=" + testToken
				}
				resp := s.do(rt.method, target, nil, hdr...)
				if rt.public {
					if resp.status != http.StatusOK {
						t.Errorf("公开接口 %s %s（%s）应为 200，实际 %d", rt.method, path, name, resp.status)
					}
					continue
				}
				checked++
				if resp.status != http.StatusUnauthorized || resp.code() != "unauthorized" {
					t.Errorf("%s %s（%s）应为 401，实际 %d %s", rt.method, path, name, resp.status, resp.body)
				}
				if resp.header.Get("WWW-Authenticate") == "" {
					t.Errorf("%s %s 的 401 应带 WWW-Authenticate", rt.method, path)
				}
				if strings.Contains(string(resp.body), "greet") || strings.Contains(string(resp.body), "hello world") {
					t.Errorf("%s %s 未鉴权却泄露了内容: %s", rt.method, path, resp.body)
				}
			}
		}
	}
	if checked < 200 {
		t.Fatalf("只检查了 %d 种组合", checked)
	}
	if len(s.st.All()) != before || s.sched.Paused("hello") {
		t.Error("未鉴权的请求产生了副作用")
	}
	// 合法的令牌：大小写不敏感的方案名、令牌两侧的空白
	for _, auth := range []string{"Bearer " + testToken, "bearer " + testToken, "BEARER  " + testToken + " "} {
		if resp := s.do("GET", "/api/version", nil, "Authorization", auth); resp.status != http.StatusOK {
			t.Errorf("Authorization %q 应被接受: %d", auth, resp.status)
		}
	}
}

func TestAuthFailureRateLimit(t *testing.T) {
	s := newStack(t, Config{AuthLimit: 5}, nil)
	for i := 0; i < 5; i++ {
		if resp := s.do("GET", "/api/version", nil, "Authorization", "Bearer nope"); resp.status != http.StatusUnauthorized {
			t.Fatalf("第 %d 次应为 401: %d", i, resp.status)
		}
	}
	// 不带令牌的请求不计入失败次数（界面在登录前会这样请求）
	for i := 0; i < 20; i++ {
		s.do("GET", "/api/version", nil, "Authorization", "")
	}
	resp := s.do("GET", "/api/version", nil, "Authorization", "Bearer nope")
	if resp.status != http.StatusTooManyRequests || resp.code() != "too_many_attempts" {
		t.Fatalf("超过次数后应为 429: %d %s", resp.status, resp.body)
	}
	if resp := s.do("GET", "/api/version", nil); resp.status != http.StatusTooManyRequests {
		t.Errorf("封禁期间即使令牌正确也不放行（否则可以借此判断令牌是否猜对）: %d", resp.status)
	}
	if resp := s.do("GET", "/api/health", nil); resp.status != http.StatusOK {
		t.Errorf("公开接口不受影响: %d", resp.status)
	}
	// 一分钟后恢复
	s.srv.authMu.Lock()
	for ip, list := range s.srv.authFailures {
		for i := range list {
			list[i] = list[i].Add(-61 * time.Second)
		}
		s.srv.authFailures[ip] = list
	}
	s.srv.authMu.Unlock()
	if resp := s.do("GET", "/api/version", nil); resp.status != http.StatusOK {
		t.Errorf("窗口过后应恢复: %d", resp.status)
	}
	s.srv.authMu.Lock()
	if len(s.srv.authFailures) != 0 {
		t.Error("过期的失败记录应被清理")
	}
	s.srv.authMu.Unlock()
}

func TestHostHeaderCheck(t *testing.T) {
	s := newStack(t, Config{AllowedHosts: []string{"flow.example.com", " Internal.Corp "}}, nil)
	port := s.ts.Listener.Addr().(*net.TCPAddr).Port
	allowed := []string{
		fmt.Sprintf("127.0.0.1:%d", port), "127.0.0.1", fmt.Sprintf("localhost:%d", port), "LOCALHOST", "localhost.",
		fmt.Sprintf("[::1]:%d", port), "[::1]", "192.168.1.20:3500", "10.0.0.5", "flow.example.com", "FLOW.example.com:443", "internal.corp:8080",
	}
	for _, host := range allowed {
		if resp := s.do("GET", "/api/version", nil, "Host", host); resp.status != http.StatusOK {
			t.Errorf("Host %q 应被允许: %d %s", host, resp.status, resp.body)
		}
	}
	denied := []string{
		"evil.example", "evil.example:" + fmt.Sprint(port), "attacker.com", "localhost.evil.example", "127.0.0.1.evil.example",
		"flow.example.com.evil.example", "xflow.example.com", "example.com", "0x7f.1", "localhost:80:80", "a b",
	}
	for _, host := range denied {
		for _, path := range []string{"/api/version", "/api/health", "/", "/app.js", "/api/events"} {
			resp := s.do("GET", path, nil, "Host", host)
			if resp.status != http.StatusForbidden || resp.code() != "forbidden_host" {
				t.Errorf("Host %q 访问 %s 应为 403，实际 %d", host, path, resp.status)
			}
		}
	}
	// 重绑定攻击的典型形态：恶意页面用自己的域名 POST 到本机服务
	resp := s.do("POST", "/api/workflows/hello/trigger", map[string]any{}, "Host", "rebind.attacker.example", "Origin", "http://rebind.attacker.example")
	if resp.status != http.StatusForbidden || len(s.st.All()) != 0 {
		t.Errorf("重绑定请求不应被执行: %d", resp.status)
	}
}

func TestSecurityHeadersAndStatic(t *testing.T) {
	s := newStack(t, Config{}, nil)
	for _, path := range []string{"/", "/index.html", "/app.js", "/i18n.js", "/style.css", "/favicon.svg", "/api/health", "/api/version", "/api/nope", "/nope"} {
		resp := s.do("GET", path, nil)
		csp := resp.header.Get("Content-Security-Policy")
		if !strings.Contains(csp, "default-src 'self'") || strings.Contains(csp, "unsafe") || !strings.Contains(csp, "frame-ancestors 'none'") {
			t.Errorf("%s 的 CSP 不符合要求: %q", path, csp)
		}
		if resp.header.Get("X-Content-Type-Options") != "nosniff" || resp.header.Get("X-Frame-Options") != "DENY" || resp.header.Get("Referrer-Policy") != "no-referrer" {
			t.Errorf("%s 缺少安全响应头: %v", path, resp.header)
		}
		if resp.header.Get("Access-Control-Allow-Origin") != "" {
			t.Errorf("%s 不应返回 CORS 头", path)
		}
	}
	types := map[string]string{"/": "text/html", "/app.js": "text/javascript", "/style.css": "text/css", "/favicon.svg": "image/svg+xml", "/i18n.js": "text/javascript"}
	for path, ct := range types {
		resp := s.do("GET", path, nil, "Authorization", "")
		if resp.status != http.StatusOK || !strings.HasPrefix(resp.header.Get("Content-Type"), ct) || len(resp.body) < 100 {
			t.Errorf("静态文件 %s: %d %s", path, resp.status, resp.header.Get("Content-Type"))
		}
		etag := resp.header.Get("ETag")
		if cached := s.do("GET", path, nil, "If-None-Match", etag); cached.status != http.StatusNotModified || len(cached.body) != 0 {
			t.Errorf("%s 的条件请求应为 304: %d", path, cached.status)
		}
		if head := s.do("HEAD", path, nil); head.status != http.StatusOK || len(head.body) != 0 {
			t.Errorf("HEAD %s: %d", path, head.status)
		}
	}
	for _, path := range []string{"/static/index.html", "/embed.go", "/app.js/", "/.env", "/index.html%00", "/..%2f..%2fetc%2fpasswd", "/data/token", "/token"} {
		if resp := s.do("GET", path, nil); resp.status != http.StatusNotFound {
			t.Errorf("GET %s 应为 404，实际 %d", path, resp.status)
		}
	}
	if resp := s.do("POST", "/", "{}"); resp.status != http.StatusMethodNotAllowed || resp.header.Get("Allow") != "GET, HEAD" {
		t.Errorf("POST / 应为 405: %d", resp.status)
	}
}

func TestMethodsHeadOptions(t *testing.T) {
	s := newStack(t, Config{}, nil)
	runID := s.trigger("hello", nil)
	s.waitRun(runID)
	// HEAD：与 GET 相同的状态码，没有响应体，也不会卡在事件流上
	for _, path := range []string{"/api/health", "/api/version", "/api/workflows", "/api/workflows/hello", "/api/runs", "/api/runs/" + runID,
		"/api/stats", "/api/runs/" + runID + "/tasks/greet/log", "/api/events", "/api/runs/" + runID + "/tasks/greet/log/stream"} {
		done := make(chan *response, 1)
		go func() { done <- s.do("HEAD", path, nil) }()
		select {
		case resp := <-done:
			if resp.status != http.StatusOK || len(resp.body) != 0 {
				t.Errorf("HEAD %s: %d，响应体 %d 字节", path, resp.status, len(resp.body))
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("HEAD %s 没有及时返回", path)
		}
	}
	if resp := s.do("HEAD", "/api/version", nil, "Authorization", ""); resp.status != http.StatusUnauthorized {
		t.Errorf("HEAD 同样需要令牌: %d", resp.status)
	}
	// OPTIONS：204 + Allow，没有 CORS 头，不需要令牌，不执行任何操作
	resp := s.do("OPTIONS", "/api/workflows/hello/trigger", nil, "Authorization", "", "Origin", "http://evil.example", "Access-Control-Request-Method", "POST")
	if resp.status != http.StatusNoContent || resp.header.Get("Allow") != "POST, OPTIONS" || resp.header.Get("Access-Control-Allow-Origin") != "" || resp.header.Get("Access-Control-Allow-Methods") != "" {
		t.Errorf("OPTIONS: %d %v", resp.status, resp.header)
	}
	if resp := s.do("OPTIONS", "/api/runs", nil); resp.header.Get("Allow") != "GET, HEAD, OPTIONS" {
		t.Errorf("Allow = %q", resp.header.Get("Allow"))
	}
	if resp := s.do("OPTIONS", "/api/nope", nil); resp.status != http.StatusNotFound {
		t.Errorf("未知路径的 OPTIONS: %d", resp.status)
	}
	// 方法不对：405 + JSON + Allow
	for _, c := range [][2]string{{"POST", "/api/runs"}, {"DELETE", "/api/runs/" + runID}, {"GET", "/api/workflows/hello/trigger"}, {"PUT", "/api/workflows/hello"}, {"PATCH", "/api/health"}, {"TRACE", "/api/version"}, {"CONNECT", "/api/version"}} {
		resp := s.do(c[0], c[1], nil)
		if resp.status != http.StatusMethodNotAllowed || resp.code() != "method_not_allowed" || resp.header.Get("Allow") == "" {
			t.Errorf("%s %s 应为 405: %d %s", c[0], c[1], resp.status, resp.body)
		}
	}
	for _, path := range []string{"/api", "/api/", "/api/nope", "/api/workflows/hello/nope", "/api/runs/" + runID + "/tasks", "/api/runs/" + runID + "/tasks/greet", "/api/workflows//trigger"} {
		if resp := s.do("GET", path, nil); resp.status != http.StatusNotFound || resp.code() != "not_found" {
			t.Errorf("GET %s 应为 404 not_found: %d %s", path, resp.status, resp.body)
		}
	}
	if len(s.st.All()) != 1 {
		t.Error("这些请求不应创建新的运行")
	}
}

func TestLocalizedErrors(t *testing.T) {
	s := newStack(t, Config{Lang: i18n.ZH}, nil)
	cases := map[string]string{
		"":                           "工作流 \"nope\" 不存在",
		"zh-CN,zh;q=0.9":             "工作流 \"nope\" 不存在",
		"ja":                         "ワークフロー \"nope\" が見つかりません",
		"en-US,en;q=0.8":             "workflow \"nope\" not found",
		"fr;q=0.9, ja;q=0.5, en;q=0": "ワークフロー \"nope\" が見つかりません",
		"de":                         "工作流 \"nope\" 不存在",
	}
	for lang, want := range cases {
		resp := s.do("GET", "/api/workflows/nope", nil, "Accept-Language", lang)
		if resp.status != http.StatusNotFound || resp.code() != "workflow_not_found" || resp.json["error"] != want {
			t.Errorf("Accept-Language %q: %d %v", lang, resp.status, resp.json)
		}
	}
	// 任务错误信息、cron 说明、加载错误也随语言变化
	runID := s.trigger("fail", nil)
	s.waitRun(runID)
	messages := map[string]string{}
	for _, lang := range []string{"zh", "ja", "en"} {
		run := s.do("GET", "/api/runs/"+runID, nil, "Accept-Language", lang).json["run"].(map[string]any)
		for _, tk := range run["tasks"].([]any) {
			task := tk.(map[string]any)
			if task["id"] == "bad" {
				e := task["error"].(map[string]any)
				if e["code"] != "task_exit_code" {
					t.Errorf("错误码应稳定: %v", e)
				}
				messages[lang] = e["message"].(string)
			}
		}
		wf := s.do("GET", "/api/workflows/hello", nil, "Accept-Language", lang).json["workflow"].(map[string]any)
		messages[lang+"-cron"] = wf["schedule_text"].(string)
		list := s.do("GET", "/api/workflows", nil, "Accept-Language", lang).json
		issue := list["errors"].([]any)[0].(map[string]any)["issues"].([]any)[0].(map[string]any)
		if issue["code"] != "wf_unknown_dep" {
			t.Errorf("加载错误的错误码: %v", issue)
		}
		messages[lang+"-load"] = issue["message"].(string)
	}
	if messages["zh"] != "命令以退出码 3 结束" || messages["ja"] != "コマンドが終了コード 3 で終了しました" || messages["en"] != "command exited with code 3" {
		t.Errorf("任务错误文案: %v", messages)
	}
	for _, suffix := range []string{"-cron", "-load"} {
		if messages["zh"+suffix] == messages["en"+suffix] || messages["ja"+suffix] == messages["en"+suffix] || messages["zh"+suffix] == "" {
			t.Errorf("%s 文案没有随语言变化: %v", suffix, messages)
		}
	}
}

func TestWorkflowEndpoints(t *testing.T) {
	s := newStack(t, Config{}, nil)
	list := s.do("GET", "/api/workflows", nil)
	wfs := list.json["workflows"].([]any)
	if list.status != 200 || len(wfs) != 3 {
		t.Fatalf("应有 3 个有效的工作流: %d %s", len(wfs), list.body)
	}
	errs := list.json["errors"].([]any)
	if len(errs) != 1 || errs[0].(map[string]any)["file"] != "broken.json" || errs[0].(map[string]any)["kept_previous"] != false {
		t.Errorf("加载错误: %v", errs)
	}
	var hello map[string]any
	for _, w := range wfs {
		if w.(map[string]any)["id"] == "hello" {
			hello = w.(map[string]any)
		}
	}
	if hello["name"] != "你好 <b>世界</b>" || hello["schedule"] != "0 3 * * *" || hello["paused"] != false || len(hello["next_runs"].([]any)) != 1 || hello["file"] != "hello.json" {
		t.Errorf("列表项: %v", hello)
	}
	if _, has := hello["tasks"]; has {
		t.Error("列表不应包含任务定义")
	}
	next, _ := time.Parse(time.RFC3339, hello["next_runs"].([]any)[0].(string))
	tokyo, _ := time.LoadLocation("Asia/Tokyo")
	if local := next.In(tokyo); local.Hour() != 3 || local.Minute() != 0 || !next.After(time.Now()) {
		t.Errorf("下次运行应为东京时间 03:00: %s", local)
	}
	detail := s.do("GET", "/api/workflows/hello", nil).json["workflow"].(map[string]any)
	tasks := detail["tasks"].([]any)
	if len(tasks) != 2 || tasks[1].(map[string]any)["depends_on"].([]any)[0] != "greet" || len(detail["next_runs"].([]any)) != 5 {
		t.Errorf("详情: %v", detail)
	}
	if resp := s.do("GET", "/api/workflows/broken", nil); resp.status != 404 {
		t.Errorf("加载失败的工作流不可访问: %d", resp.status)
	}
	// 暂停 / 恢复
	paused := s.do("POST", "/api/workflows/hello/pause", nil)
	if paused.status != 200 || paused.json["workflow"].(map[string]any)["paused"] != true || len(paused.json["workflow"].(map[string]any)["next_runs"].([]any)) != 0 {
		t.Errorf("暂停: %s", paused.body)
	}
	if !s.sched.Paused("hello") {
		t.Error("调度器应记录暂停状态")
	}
	if resp := s.do("POST", "/api/workflows/hello/pause", nil); resp.status != 200 {
		t.Errorf("重复暂停应幂等: %d", resp.status)
	}
	resumed := s.do("POST", "/api/workflows/hello/resume", "{}")
	if resumed.status != 200 || resumed.json["workflow"].(map[string]any)["paused"] != false {
		t.Errorf("恢复: %s", resumed.body)
	}
	if resp := s.do("POST", "/api/workflows/nope/pause", nil); resp.status != 404 {
		t.Errorf("暂停不存在的工作流: %d", resp.status)
	}
	// 校验接口
	ok := s.do("POST", "/api/workflows/validate", `{"id":"x","schedule":"*/5 * * * *","tasks":[{"id":"a","command":"true"}]}`)
	if ok.status != 200 || ok.json["valid"] != true || ok.json["schedule_text"] == "" {
		t.Errorf("校验通过的响应: %s", ok.body)
	}
	bad := s.do("POST", "/api/workflows/validate", `{"id":"x","tasks":[{"id":"a","command":"{{params.p}}","depends_on":["a"]}]}`, "Accept-Language", "en")
	if bad.status != 200 || bad.json["valid"] != false || len(bad.json["issues"].([]any)) == 0 {
		t.Errorf("校验失败的响应: %s", bad.body)
	}
	if resp := s.do("POST", "/api/workflows/validate", ""); resp.status != 400 || resp.code() != "body_required" {
		t.Errorf("空请求体: %d %s", resp.status, resp.body)
	}
	if resp := s.do("POST", "/api/workflows/validate", "not json"); resp.status != 200 || resp.json["valid"] != false {
		t.Errorf("非 JSON 内容应作为校验结果返回: %d %s", resp.status, resp.body)
	}
	if len(s.reg.List()) != 3 {
		t.Error("校验接口不应改变已加载的工作流")
	}
}

func TestTriggerBodyValidation(t *testing.T) {
	s := newStack(t, Config{}, nil)
	post := func(body any, headers ...string) *response {
		return s.do("POST", "/api/workflows/hello/trigger", body, headers...)
	}
	bad := map[string]string{
		`{`:                               "invalid_json",
		`[]`:                              "body_not_object",
		`"str"`:                           "body_not_object",
		`42`:                              "body_not_object",
		`null`:                            "body_not_object",
		`{"params":{}} trailing`:          "invalid_json",
		`{"params":[]}`:                   "params_not_object",
		`{"params":"x"}`:                  "params_not_object",
		`{"params":42}`:                   "params_not_object",
		`{"params":{"who":null}}`:         "param_bad_type",
		`{"params":{"who":["a"]}}`:        "param_bad_type",
		`{"params":{"who":{"a":1}}}`:      "param_bad_type",
		`{"params":{"nope":"x"}}`:         "unknown_param",
		`{"params":{"who":"a\u0000b"}}`:   "param_bad_value",
		`{"extra":1}`:                     "unknown_field",
		`{"params":{},"workflow":"slow"}`: "unknown_field",
		`{"params":{"who":"` + strings.Repeat("x", 5000) + `"}}`: "param_too_long",
	}
	for body, code := range bad {
		resp := post(body)
		if resp.status != http.StatusBadRequest || resp.code() != code {
			t.Errorf("请求体 %.60s 应返回 400 %s，实际 %d %s", body, code, resp.status, resp.body)
		}
		for _, lang := range []string{"zh", "ja", "en"} {
			msg, _ := post(body, "Accept-Language", lang).json["error"].(string)
			if msg == "" || strings.Contains(msg, "{") || strings.HasPrefix(msg, "err.") {
				t.Errorf("请求体 %.40s 的 %s 文案不完整: %q", body, lang, msg)
			}
		}
	}
	if resp := post(`{"params":{}}`, "Content-Type", "text/plain"); resp.status != http.StatusUnsupportedMediaType {
		t.Errorf("非 JSON 的 Content-Type: %d", resp.status)
	}
	if resp := post(`{"params":{}}`, "Content-Type", "application/x-www-form-urlencoded"); resp.status != http.StatusUnsupportedMediaType {
		t.Errorf("表单提交（跨站表单能发出的类型）必须被拒绝: %d", resp.status)
	}
	if len(s.st.All()) != 0 {
		t.Fatalf("无效的请求不应创建运行: %d", len(s.st.All()))
	}
	// 超大请求体
	huge := `{"params":{"who":"` + strings.Repeat("a", 2<<20) + `"}}`
	if resp := post(huge); resp.status != http.StatusRequestEntityTooLarge || resp.code() != "body_too_large" {
		t.Errorf("2 MB 的请求体应为 413: %d %s", resp.status, resp.body)
	}
	// 没有 Content-Length 的分块上传同样受限
	pr, pw := io.Pipe()
	go func() {
		chunk := bytes.Repeat([]byte("a"), 64<<10)
		for i := 0; i < 64; i++ {
			if _, err := pw.Write(chunk); err != nil {
				break
			}
		}
		pw.Close()
	}()
	req, _ := http.NewRequest("POST", s.ts.URL+"/api/workflows/hello/trigger", pr)
	req.Header.Set("Authorization", "Bearer "+testToken)
	req.Header.Set("Content-Type", "application/json")
	if resp, err := http.DefaultClient.Do(req); err == nil {
		if resp.StatusCode != http.StatusRequestEntityTooLarge {
			t.Errorf("分块的超大请求体应为 413: %d", resp.StatusCode)
		}
		resp.Body.Close()
	}
	// 合法的各种写法
	for _, body := range []any{nil, "", "{}", `{"params":null}`, `{"params":{}}`, `{"params":{"who":"火星"}}`, `{"params":{"who":42}}`, `{"params":{"who":true}}`, `{"params":{"who":1.5e3}}`} {
		resp := post(body)
		if resp.status != http.StatusCreated {
			t.Errorf("请求体 %v 应被接受: %d %s", body, resp.status, resp.body)
		}
	}
	runs, _ := s.st.List(store.Filter{})
	seen := map[string]bool{}
	for _, r := range runs {
		seen[r.Params["who"]] = true
	}
	for _, want := range []string{"world", "火星", "42", "true", "1.5e3"} {
		if !seen[want] {
			t.Errorf("参数值 %q 没有被正确传入: %v", want, seen)
		}
	}
}

func TestRunLifecycleEndpoints(t *testing.T) {
	s := newStack(t, Config{}, nil)
	id := s.trigger("hello", map[string]any{"who": "<script>alert(1)</script>"})
	run := s.waitRun(id)
	if run["status"] != "success" || run["workflow_id"] != "hello" || run["trigger"] != "manual" || run["task_count"].(float64) != 2 {
		t.Fatalf("运行详情: %v", run)
	}
	tasks := run["tasks"].([]any)
	if out := tasks[1].(map[string]any)["output"]; out != "hello <script>alert(1)</script>" {
		t.Errorf("任务输出应原样返回（由界面负责安全显示）: %v", out)
	}
	if resp := s.do("GET", "/api/runs/"+id, nil); !strings.Contains(string(resp.body), `\u003cscript\u003e`) {
		t.Error("JSON 输出应转义尖括号")
	}
	if resp := s.do("GET", "/api/runs/"+id, nil); !strings.HasPrefix(resp.header.Get("Content-Type"), "application/json") || resp.header.Get("Cache-Control") != "no-store" {
		t.Errorf("响应头: %v", resp.header)
	}
	// 取消 / 重试的状态校验
	if resp := s.do("POST", "/api/runs/"+id+"/cancel", nil); resp.status != http.StatusConflict || resp.code() != "run_not_active" {
		t.Errorf("取消已结束的运行: %d %s", resp.status, resp.body)
	}
	if resp := s.do("POST", "/api/runs/"+id+"/retry", nil); resp.status != http.StatusConflict || resp.code() != "run_nothing_to_retry" {
		t.Errorf("重试成功的运行: %d %s", resp.status, resp.body)
	}
	for _, path := range []string{"/api/runs/20200101T000000-00000000", "/api/runs/20200101T000000-00000000/tasks/a/log"} {
		if resp := s.do("GET", path, nil); resp.status != 404 || resp.code() != "run_not_found" {
			t.Errorf("GET %s: %d %s", path, resp.status, resp.body)
		}
	}
	if resp := s.do("GET", "/api/runs/"+id+"/tasks/ghost/log", nil); resp.status != 404 || resp.code() != "task_not_found" {
		t.Errorf("不存在的任务: %d %s", resp.status, resp.body)
	}
	// 失败 → 重试失败的任务
	failID := s.trigger("fail", nil)
	failed := s.waitRun(failID)
	if failed["status"] != "failed" || failed["task_counts"].(map[string]any)["skipped"].(float64) != 1 {
		t.Fatalf("失败的运行: %v", failed)
	}
	retry := s.do("POST", "/api/runs/"+failID+"/retry", nil)
	if retry.status != http.StatusCreated {
		t.Fatalf("重试: %d %s", retry.status, retry.body)
	}
	retried := s.waitRun(retry.json["run"].(map[string]any)["id"].(string))
	if retried["retry_of"] != failID || retried["trigger"] != "retry" || retried["tasks"].([]any)[0].(map[string]any)["reused"] != true {
		t.Errorf("重试运行: %v", retried)
	}
	// 取消运行中的任务；skip 策略下重复触发返回 409
	slowID := s.trigger("slow", nil)
	s.waitTaskRunning(slowID, "sleep")
	if resp := s.do("POST", "/api/workflows/slow/trigger", nil); resp.status != http.StatusConflict || resp.code() != "run_skipped" {
		t.Errorf("skip 策略: %d %s", resp.status, resp.body)
	}
	if resp := s.do("POST", "/api/runs/"+slowID+"/retry", nil); resp.status != http.StatusConflict || resp.code() != "run_still_active" {
		t.Errorf("重试进行中的运行: %d %s", resp.status, resp.body)
	}
	if resp := s.do("POST", "/api/runs/"+slowID+"/cancel", nil); resp.status != http.StatusAccepted {
		t.Errorf("取消: %d %s", resp.status, resp.body)
	}
	if cancelled := s.waitRun(slowID); cancelled["status"] != "cancelled" {
		t.Errorf("取消后的状态: %v", cancelled["status"])
	}
}

func TestRunsListFiltersAndPagination(t *testing.T) {
	s := newStack(t, Config{}, nil)
	var ids []string
	for i := 0; i < 7; i++ {
		ids = append(ids, s.trigger("hello", nil))
		time.Sleep(2 * time.Millisecond)
	}
	ids = append(ids, s.trigger("fail", nil))
	for _, id := range ids {
		s.waitRun(id)
	}
	get := func(q string) *response { return s.do("GET", "/api/runs"+q, nil) }
	all := get("")
	if all.json["total"].(float64) != 8 || len(all.json["runs"].([]any)) != 8 || all.json["limit"].(float64) != 50 {
		t.Fatalf("全部: %s", all.body)
	}
	first := all.json["runs"].([]any)[0].(map[string]any)
	if first["id"] != ids[7] {
		t.Error("应按创建时间倒序")
	}
	if _, has := first["tasks"]; has {
		t.Error("列表项不应包含任务明细")
	}
	page := get("?limit=3&offset=6")
	if len(page.json["runs"].([]any)) != 2 || page.json["total"].(float64) != 8 {
		t.Errorf("分页: %s", page.body)
	}
	if n := get("?workflow=fail").json["total"].(float64); n != 1 {
		t.Errorf("按工作流: %v", n)
	}
	if n := get("?status=failed,timeout").json["total"].(float64); n != 1 {
		t.Errorf("按状态: %v", n)
	}
	if n := get("?status=success&trigger=manual&q=HELLO").json["total"].(float64); n != 7 {
		t.Errorf("组合筛选: %v", n)
	}
	if n := get("?workflow=deleted-workflow").json["total"].(float64); n != 0 {
		t.Errorf("不存在的工作流应返回空列表而不是错误: %v", n)
	}
	for _, q := range []string{"?limit=0", "?limit=201", "?limit=abc", "?limit=-1", "?offset=-1", "?offset=1e9", "?limit=9999999999999999999",
		"?status=bogus", "?status=success,", "?trigger=evil", "?workflow=../etc", "?workflow=a%2Fb", "?q=" + strings.Repeat("x", 300)} {
		resp := get(q)
		if resp.status != http.StatusBadRequest || (resp.code() != "bad_query" && resp.code() != "bad_query_value") {
			t.Errorf("GET /api/runs%s 应为 400: %d %s", q, resp.status, resp.body)
		}
	}
	// 统计
	stats := s.do("GET", "/api/stats", nil).json
	if stats["runs"].(map[string]any)["total"].(float64) != 8 || stats["workflows"].(map[string]any)["load_errors"].(float64) != 1 {
		t.Errorf("统计: %v", stats)
	}
	day := stats["last_24h"].(map[string]any)
	if day["total"].(float64) != 8 || day["success"].(float64) != 7 || day["success_rate"].(float64) != 0.875 {
		t.Errorf("24 小时统计: %v", day)
	}
	if len(stats["daily"].([]any)) != 14 || len(stats["upcoming"].([]any)) != 3 {
		t.Errorf("每日统计 / 即将运行: %v %v", stats["daily"], stats["upcoming"])
	}
	version := s.do("GET", "/api/version", nil).json
	if version["version"] != "9.9.9-test" || version["name"] != "FlowForge" {
		t.Errorf("版本: %v", version)
	}
	if health := s.do("GET", "/api/health", nil, "Authorization", ""); health.json["status"] != "ok" || len(health.json) != 1 {
		t.Errorf("健康检查应只暴露状态: %v", health.json)
	}
}

func TestLogEndpoint(t *testing.T) {
	s := newStack(t, Config{}, map[string]string{"l.json": `{"id":"l","tasks":[{"id":"t","command":"printf '0123456789abcdefghij'; printf '\\377\\000<script>alert(1)</script>\\n'"},{"id":"quiet","command":"true"}]}`})
	id := s.trigger("l", nil)
	s.waitRun(id)
	base := "/api/runs/" + id + "/tasks/t/log"
	full := s.do("GET", base, nil)
	if full.status != 200 || !strings.HasPrefix(string(full.body), "0123456789abcdefghij\xff\x00<script>") {
		t.Fatalf("完整日志: %d %q", full.status, full.body)
	}
	if ct := full.header.Get("Content-Type"); ct != "text/plain; charset=utf-8" || full.header.Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("日志必须以纯文本返回并禁止嗅探: %q", ct)
	}
	size := fmt.Sprint(len(full.body))
	if full.header.Get("X-Log-Size") != size || full.header.Get("X-Log-Start") != "0" || full.header.Get("X-Log-Next") != size || full.header.Get("X-Log-Complete") != "true" {
		t.Errorf("日志响应头: %v", full.header)
	}
	part := s.do("GET", base+"?offset=10&limit=5", nil)
	if string(part.body) != "abcde" || part.header.Get("X-Log-Start") != "10" || part.header.Get("X-Log-Next") != "15" || part.header.Get("X-Log-Complete") != "false" {
		t.Errorf("范围读取: %q %v", part.body, part.header)
	}
	tail := s.do("GET", base+"?offset=-8", nil)
	if string(tail.body) != "script>\n" {
		t.Errorf("从末尾读取: %q", tail.body)
	}
	beyond := s.do("GET", base+"?offset=99999", nil)
	if len(beyond.body) != 0 || beyond.header.Get("X-Log-Complete") != "true" || beyond.header.Get("X-Log-Start") != size {
		t.Errorf("超出末尾: %q %v", beyond.body, beyond.header)
	}
	for _, q := range []string{"?offset=abc", "?limit=0", "?limit=-5", "?limit=99999999", "?offset=1e5", "?offset=99999999999999999999"} {
		if resp := s.do("GET", base+q, nil); resp.status != 400 {
			t.Errorf("GET log%s 应为 400: %d", q, resp.status)
		}
	}
	dl := s.do("GET", base+"?download=1", nil)
	if !bytes.Equal(dl.body, full.body) || !strings.Contains(dl.header.Get("Content-Disposition"), `attachment; filename="`+id+`-t.log"`) {
		t.Errorf("下载: %v", dl.header)
	}
	quiet := s.do("GET", "/api/runs/"+id+"/tasks/quiet/log", nil)
	if quiet.status != 200 || len(quiet.body) != 0 || quiet.header.Get("X-Log-Complete") != "true" {
		t.Errorf("没有输出的任务: %d %q", quiet.status, quiet.body)
	}
	if dl := s.do("GET", "/api/runs/"+id+"/tasks/quiet/log?download=1", nil); dl.status != 200 || len(dl.body) != 0 {
		t.Errorf("下载空日志: %d", dl.status)
	}
}

// rawRequest 直接在 TCP 连接上发送原始请求，用于构造客户端库不会发出的畸形请求。
func (s *stack) rawRequest(raw string) (status int, body string) {
	s.t.Helper()
	conn, err := net.Dial("tcp", s.ts.Listener.Addr().String())
	if err != nil {
		s.t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := conn.Write([]byte(raw)); err != nil {
		return 0, ""
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		return 0, ""
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, string(data)
}

func TestPathTraversalAndMalformedTargets(t *testing.T) {
	s := newStack(t, Config{}, nil)
	secret := filepath.Join(s.data, "token")
	os.WriteFile(secret, []byte("TOP-SECRET-TOKEN-FILE\n"), 0o600)
	os.WriteFile(filepath.Join(s.wfDir, "secret.txt"), []byte("TOP-SECRET-WORKFLOW-DIR"), 0o600)
	id := s.trigger("hello", nil)
	s.waitRun(id)
	host := s.ts.Listener.Addr().String()
	auth := "Authorization: Bearer " + testToken + "\r\n"
	targets := []string{
		"/api/runs/..%2f..%2ftoken", "/api/runs/%2e%2e/%2e%2e/token", "/api/runs/../../token", "/api/runs/..",
		"/api/runs/" + id + "/tasks/..%2f..%2f..%2f..%2ftoken/log", "/api/runs/" + id + "/tasks/%2e%2e/log",
		"/api/runs/" + id + "/tasks/greet%00/log", "/api/runs/" + id + "/tasks/greet.log/log", "/api/runs/" + id + "/tasks/..%5c..%5ctoken/log",
		"/api/runs/" + id + "%2f..%2f..%2f..%2ftoken", "/api/runs/" + id + "/tasks/greet/log/../../../../../token",
		"/api/workflows/..%2fsecret.txt", "/api/workflows/%2e%2e%2f%2e%2e%2fetc%2fpasswd", "/api/workflows/hello%2f..%2f..%2fsecret.txt/trigger",
		"/api/workflows/hello.json", "/api/workflows/.", "/api/workflows/%00", "/api/workflows/hello%0d%0aX-Injected:%201",
		"/..%2f..%2f..%2fetc%2fpasswd", "/%2e%2e/%2e%2e/etc/passwd", "/../../../etc/passwd", "//etc/passwd", "/static/../../go.mod", "/app.js/../../go.mod",
		"/api/runs/" + strings.Repeat("a", 5000), "/api/runs/" + strings.Repeat("%2e", 2000),
		"/api//runs", "////", "/api/runs?limit=%zz", "/api/%zz", "/%", "/api/runs/%", "*", "http://evil.example/api/version", "/api/runs/\x00", "/api/runs/ä",
	}
	for _, target := range targets {
		for _, method := range []string{"GET", "POST"} {
			status, body := s.rawRequest(method + " " + target + " HTTP/1.1\r\nHost: " + host + "\r\n" + auth + "Content-Length: 0\r\nConnection: close\r\n\r\n")
			if status == 0 {
				continue // 连接被直接拒绝也可以接受
			}
			if status >= 500 {
				t.Errorf("%s %.80q 导致了 %d", method, target, status)
			}
			if status == 200 && !strings.Contains(target, "limit=") {
				t.Errorf("%s %.80q 不应成功: %s", method, target, body)
			}
			if strings.Contains(body, "TOP-SECRET") || strings.Contains(body, "root:") || strings.Contains(body, "module flowforge") {
				t.Fatalf("%s %.80q 泄露了文件内容: %s", method, target, body)
			}
		}
	}
	// 其他畸形请求：不带 Host、超长请求头、非法的 HTTP 版本、半截请求
	weird := []string{
		"GET /api/version HTTP/1.1\r\n\r\n",
		"GET /api/version HTTP/1.1\r\nHost: " + host + "\r\nHost: evil.example\r\n\r\n",
		"GET /api/version HTTP/1.1\r\nHost: " + host + "\r\nX-Big: " + strings.Repeat("a", 200000) + "\r\n\r\n",
		"GET /api/version HTTP/9.9\r\nHost: " + host + "\r\n\r\n",
		"GET /api/version\r\n\r\n",
		"\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03",
		"POST /api/workflows/hello/trigger HTTP/1.1\r\nHost: " + host + "\r\n" + auth + "Content-Length: -5\r\n\r\n",
		"POST /api/workflows/hello/trigger HTTP/1.1\r\nHost: " + host + "\r\n" + auth + "Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n",
		"POST /api/workflows/hello/trigger HTTP/1.1\r\nHost: " + host + "\r\n" + auth + "Content-Type: application/json\r\nContent-Length: 10\r\nContent-Length: 20\r\n\r\n{}",
		"GET /api/version HTTP/1.1\r\nHost: " + host + "\r\nAuthorization: Bearer " + strings.Repeat("x", 60000) + "\r\n\r\n",
	}
	for _, raw := range weird {
		// 505 是 net/http 对未知协议版本的标准应答，不算服务端故障
		if status, _ := s.rawRequest(raw); (status >= 500 && status != http.StatusHTTPVersionNotSupported) || status == 200 || status == 201 {
			t.Errorf("畸形请求 %.60q 的状态码 = %d", raw, status)
		}
	}
	if len(s.st.All()) != 1 {
		t.Errorf("畸形请求不应触发运行: %d", len(s.st.All()))
	}
	// 服务仍然健康
	if resp := s.do("GET", "/api/version", nil); resp.status != 200 {
		t.Fatalf("畸形请求之后服务应仍然可用: %d", resp.status)
	}
	if strings.Contains(s.errlog.String(), "panic") {
		t.Errorf("出现了 panic:\n%s", s.errlog.String())
	}
}

func TestAccessLogHasNoSecrets(t *testing.T) {
	s := newStack(t, Config{}, nil)
	s.do("GET", "/api/runs?q=SEARCH-TERM&token=QUERY-SECRET", nil, "Cookie", "session=COOKIE-SECRET", "X-Api-Key", "HEADER-SECRET")
	s.do("POST", "/api/workflows/hello/trigger", `{"params":{"who":"BODY-SECRET"}}`)
	s.do("GET", "/api/version", nil, "Authorization", "Bearer WRONG-TOKEN-VALUE")
	s.do("GET", "/api/runs/\"injected\":true,\"x\":\"", nil)
	deadline := time.Now().Add(2 * time.Second)
	for strings.Count(s.access.String(), "\n") < 4 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	log := s.access.String()
	for _, secret := range []string{testToken, "QUERY-SECRET", "SEARCH-TERM", "COOKIE-SECRET", "HEADER-SECRET", "BODY-SECRET", "WRONG-TOKEN-VALUE", "Bearer"} {
		if strings.Contains(log, secret) {
			t.Errorf("访问日志里出现了 %q:\n%s", secret, log)
		}
	}
	lines := strings.Split(strings.TrimSpace(log), "\n")
	if len(lines) != 4 {
		t.Fatalf("应有 4 行访问日志: %q", log)
	}
	for _, line := range lines {
		var entry map[string]any
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatalf("访问日志不是合法的 JSON: %q", line)
		}
		if len(entry) != 7 || entry["remote"] != "127.0.0.1" {
			t.Errorf("访问日志字段: %v", entry)
		}
	}
	var first map[string]any
	json.Unmarshal([]byte(lines[0]), &first)
	if first["path"] != "/api/runs" || first["status"].(float64) != 200 || first["method"] != "GET" {
		t.Errorf("第一行: %v", first)
	}
}

func TestStorageErrorDoesNotLeakPaths(t *testing.T) {
	s := newStack(t, Config{}, nil)
	os.RemoveAll(filepath.Join(s.data, "runs"))
	os.WriteFile(filepath.Join(s.data, "runs"), []byte("x"), 0o600)
	resp := s.do("POST", "/api/workflows/hello/trigger", nil, "Accept-Language", "en")
	if resp.status != http.StatusInternalServerError || resp.code() != "storage_error" {
		t.Fatalf("存储故障应返回 500 storage_error: %d %s", resp.status, resp.body)
	}
	if strings.Contains(string(resp.body), s.data) || strings.Contains(string(resp.body), "runs") {
		t.Errorf("错误响应不应包含服务器路径: %s", resp.body)
	}
	if !strings.Contains(s.errlog.String(), "not a directory") {
		t.Errorf("细节应写入服务端日志: %q", s.errlog.String())
	}
	if health := s.do("GET", "/api/health", nil); health.json["status"] != "degraded" {
		t.Errorf("健康检查应反映存储故障: %v", health.json)
	}
	if stats := s.do("GET", "/api/stats", nil); stats.json["storage_ok"] != false {
		t.Errorf("统计应反映存储故障: %v", stats.json["storage_ok"])
	}
}

func TestHotReloadVisibleThroughAPI(t *testing.T) {
	s := newStack(t, Config{}, nil)
	os.WriteFile(filepath.Join(s.wfDir, "new.json"), []byte(`{"id":"brand-new","tasks":[{"id":"a","command":"true"}]}`), 0o644)
	os.WriteFile(filepath.Join(s.wfDir, "broken.json"), []byte(`{"id":"broken","tasks":[{"id":"a","command":"fixed"}]}`), 0o644)
	os.Remove(filepath.Join(s.wfDir, "fail.json"))
	s.reg.Reload()
	list := s.do("GET", "/api/workflows", nil).json
	ids := map[string]bool{}
	for _, w := range list["workflows"].([]any) {
		ids[w.(map[string]any)["id"].(string)] = true
	}
	if !ids["brand-new"] || !ids["broken"] || ids["fail"] || len(list["errors"].([]any)) != 0 {
		t.Errorf("热加载后的列表: %v errors=%v", ids, list["errors"])
	}
}

var _ = sync.Mutex{}
