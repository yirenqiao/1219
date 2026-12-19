package server

import (
	"flowforge/internal/engine"
	"flowforge/internal/store"

	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

type sseEvent struct {
	name string
	data map[string]any
}

type sseClient struct {
	t      *testing.T
	resp   *http.Response
	events chan sseEvent
	cancel context.CancelFunc
	closed chan struct{}
}

// openSSE 建立事件流；返回非 200 时 events 为 nil。
func (s *stack) openSSE(path string, headers ...string) *sseClient {
	s.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, "GET", s.ts.URL+path, nil)
	req.Header.Set("Authorization", "Bearer "+testToken)
	for i := 0; i+1 < len(headers); i += 2 {
		if headers[i+1] == "" {
			req.Header.Del(headers[i])
		} else {
			req.Header.Set(headers[i], headers[i+1])
		}
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		cancel()
		s.t.Fatal(err)
	}
	c := &sseClient{t: s.t, resp: resp, cancel: cancel, closed: make(chan struct{})}
	s.t.Cleanup(c.close)
	if resp.StatusCode != http.StatusOK {
		close(c.closed)
		return c
	}
	c.events = make(chan sseEvent, 4096)
	go func() {
		defer close(c.closed)
		defer close(c.events)
		reader := bufio.NewReaderSize(resp.Body, 1<<20)
		var name string
		var data []string
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				return
			}
			line = strings.TrimRight(line, "\n")
			switch {
			case line == "":
				if len(data) > 0 {
					var parsed map[string]any
					if err := json.Unmarshal([]byte(strings.Join(data, "\n")), &parsed); err != nil {
						s.t.Errorf("事件 %s 的数据不是合法的 JSON: %v", name, err)
					}
					c.events <- sseEvent{name, parsed}
				}
				name, data = "", nil
			case strings.HasPrefix(line, "event: "):
				name = line[7:]
			case strings.HasPrefix(line, "data: "):
				data = append(data, line[6:])
			}
		}
	}()
	return c
}

func (c *sseClient) close() {
	c.cancel()
	c.resp.Body.Close()
	<-c.closed
}

// next 等待下一个事件；流结束时 ok 为 false。
func (c *sseClient) next(timeout time.Duration) (sseEvent, bool) {
	c.t.Helper()
	select {
	case ev, ok := <-c.events:
		return ev, ok
	case <-time.After(timeout):
		c.t.Fatal("等待事件超时")
		return sseEvent{}, false
	}
}

func TestEventStream(t *testing.T) {
	s := newStack(t, Config{}, nil)
	c := s.openSSE("/api/events", "Accept-Language", "ja")
	if ct := c.resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") || c.resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("响应头: %v", c.resp.Header)
	}
	if ev, _ := c.next(3 * time.Second); ev.name != "hello" {
		t.Fatalf("第一个事件应为 hello: %+v", ev)
	}
	id := s.trigger("fail", nil)
	statuses := []string{}
	var last map[string]any
	lastSeq := -1.0
	for {
		ev, ok := c.next(10 * time.Second)
		if !ok {
			t.Fatal("事件流意外结束")
		}
		if ev.name != "run" || ev.data["id"] != id {
			continue
		}
		if seq := ev.data["seq"].(float64); seq < lastSeq {
			t.Errorf("seq 倒退: %v → %v", lastSeq, seq)
		} else {
			lastSeq = seq
		}
		status := ev.data["status"].(string)
		if len(statuses) == 0 || statuses[len(statuses)-1] != status {
			statuses = append(statuses, status)
		}
		last = ev.data
		if status == "failed" {
			break
		}
	}
	// 积压的事件会被合并，中间状态可能被跳过，但顺序不会乱，且一定以终态结束
	if seq := strings.Join(statuses, ","); !strings.HasSuffix(seq, "failed") || !strings.Contains("queued,running,failed", seq) {
		t.Errorf("状态变化序列: %v", statuses)
	}
	// 事件里带完整的任务状态，错误文案按建立连接时的语言
	for _, tk := range last["tasks"].([]any) {
		task := tk.(map[string]any)
		if task["id"] == "bad" && task["error"].(map[string]any)["message"] != "コマンドが終了コード 3 で終了しました" {
			t.Errorf("事件中的错误文案: %v", task["error"])
		}
		if task["id"] == "after" && (task["status"] != "skipped" || task["skip_reason"] != "upstream_failed") {
			t.Errorf("事件中的跳过状态: %v", task)
		}
	}
	// 暂停 / 定义变化 → workflows 事件
	s.do("POST", "/api/workflows/hello/pause", nil)
	for {
		ev, _ := c.next(5 * time.Second)
		if ev.name == "workflows" {
			break
		}
	}
	// 服务停止时事件流结束
	s.srv.Stop()
	for {
		ev, ok := c.next(5 * time.Second)
		if !ok {
			break
		}
		if ev.name != "bye" && ev.name != "run" && ev.name != "workflows" {
			t.Errorf("意外的事件: %+v", ev)
		}
	}
}

func TestEventStreamFilterAndAuth(t *testing.T) {
	s := newStack(t, Config{}, nil)
	for _, hdr := range [][]string{{"Authorization", ""}, {"Authorization", "Bearer nope"}} {
		c := s.openSSE("/api/events", hdr...)
		if c.resp.StatusCode != http.StatusUnauthorized || c.events != nil {
			t.Errorf("事件流必须鉴权: %d", c.resp.StatusCode)
		}
		c2 := s.openSSE("/api/runs/x/tasks/y/log/stream", hdr...)
		if c2.resp.StatusCode != http.StatusUnauthorized {
			t.Errorf("日志流必须鉴权: %d", c2.resp.StatusCode)
		}
	}
	if c := s.openSSE("/api/events?run=../x"); c.resp.StatusCode != http.StatusBadRequest {
		t.Errorf("非法的 run 参数: %d", c.resp.StatusCode)
	}
	first := s.trigger("hello", nil)
	s.waitRun(first)
	second := s.trigger("slow", nil)
	c := s.openSSE("/api/events?run=" + second)
	c.next(3 * time.Second) // hello
	other := s.trigger("hello", nil)
	s.waitRun(other)
	s.do("POST", "/api/runs/"+second+"/cancel", nil)
	for {
		ev, ok := c.next(10 * time.Second)
		if !ok {
			t.Fatal("事件流意外结束")
		}
		if ev.name != "run" {
			continue
		}
		if ev.data["id"] != second {
			t.Fatalf("带 run 过滤的事件流收到了其他运行的事件: %v", ev.data["id"])
		}
		if ev.data["status"] == "cancelled" {
			break
		}
	}
}

func TestStreamLimitAndRelease(t *testing.T) {
	s := newStack(t, Config{MaxStreams: 2}, nil)
	goroutines := runtime.NumGoroutine()
	a := s.openSSE("/api/events")
	b := s.openSSE("/api/events")
	a.next(3 * time.Second)
	b.next(3 * time.Second)
	c := s.openSSE("/api/events", "Accept-Language", "en")
	if c.resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("超过上限的事件流应为 429: %d", c.resp.StatusCode)
	}
	id := s.trigger("hello", nil)
	s.waitRun(id)
	d := s.openSSE("/api/runs/" + id + "/tasks/greet/log/stream")
	if d.resp.StatusCode != http.StatusTooManyRequests {
		t.Errorf("日志流与事件流共用上限: %d", d.resp.StatusCode)
	}
	c.close()
	d.close()
	// 客户端断开后名额被释放
	a.close()
	deadline := time.Now().Add(3 * time.Second)
	for s.srv.streams.Load() != 1 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := s.srv.streams.Load(); n != 1 {
		t.Fatalf("断开后应释放名额: %d", n)
	}
	// 反复连接、断开：名额和协程都不泄漏
	for i := 0; i < 30; i++ {
		x := s.openSSE("/api/events")
		if x.resp.StatusCode != http.StatusOK {
			t.Fatalf("第 %d 次连接失败: %d", i, x.resp.StatusCode)
		}
		x.next(3 * time.Second)
		x.close()
		for s.srv.streams.Load() != 1 && time.Now().Before(time.Now().Add(time.Second)) {
			time.Sleep(2 * time.Millisecond)
		}
	}
	b.close()
	deadline = time.Now().Add(3 * time.Second)
	for (s.srv.streams.Load() != 0 || s.mgr.Bus().Count() != 0 || runtime.NumGoroutine() > goroutines+4) && time.Now().Before(deadline) {
		http.DefaultClient.CloseIdleConnections() // 空闲的 keep-alive 连接两端各占协程，不算泄漏
		time.Sleep(20 * time.Millisecond)
	}
	if s.srv.streams.Load() != 0 || s.mgr.Bus().Count() != 0 {
		t.Errorf("连接全部断开后：名额 %d，订阅 %d", s.srv.streams.Load(), s.mgr.Bus().Count())
	}
	if now := runtime.NumGoroutine(); now > goroutines+4 {
		buf := make([]byte, 1<<16)
		t.Errorf("协程泄漏: %d → %d\n%s", goroutines, now, buf[:runtime.Stack(buf, true)])
	}
}

func TestLiveLogStream(t *testing.T) {
	dir := t.TempDir()
	gate := filepath.Join(dir, "gate")
	// “你好” 的 UTF-8 字节被拆成两次写出，中间有停顿：流式输出不能出现乱码
	s := newStack(t, Config{}, map[string]string{"live.json": `{"id":"live","tasks":[{"id":"t","command":"echo line-1; printf '\\344\\275'; sleep 0.5; printf '\\240\\345\\245\\275\\n'; while [ ! -f ` + gate + ` ]; do sleep 0.05; done; echo line-3; printf '\\377\\376 bad bytes \\033[31mred\\033[0m\\n'"}]}`})
	id := s.trigger("live", nil)
	s.waitTaskRunning(id, "t")
	c := s.openSSE("/api/runs/" + id + "/tasks/t/log/stream")
	var text strings.Builder
	offset := 0.0
	sawStart, releasedGate := false, false
	for {
		ev, ok := c.next(15 * time.Second)
		if !ok {
			t.Fatal("日志流在 end 事件之前结束")
		}
		switch ev.name {
		case "start":
			sawStart = true
		case "chunk":
			if ev.data["offset"].(float64) != offset {
				t.Errorf("chunk 的 offset 不连续: %v，期望 %v", ev.data["offset"], offset)
			}
			offset = ev.data["next"].(float64)
			chunk := ev.data["text"].(string)
			if !utf8.ValidString(chunk) {
				t.Errorf("chunk 不是合法的 UTF-8: %q", chunk)
			}
			text.WriteString(chunk)
			if !releasedGate && strings.Contains(text.String(), "你好") {
				// 实时性：任务还没结束，前面的输出已经到了
				if strings.Contains(text.String(), "line-3") {
					t.Error("line-3 不应在放行之前出现")
				}
				releasedGate = true
				os.WriteFile(gate, nil, 0o644)
			}
		case "end":
			if ev.data["status"] != "success" || ev.data["size"].(float64) != offset {
				t.Errorf("end 事件: %v（已读到 %v）", ev.data, offset)
			}
			got := text.String()
			want := "line-1\n你好\nline-3\n\uFFFD bad bytes \x1b[31mred\x1b[0m\n"
			if got != want {
				t.Errorf("日志内容 = %q，期望 %q", got, want)
			}
			if !sawStart || !releasedGate {
				t.Error("应先收到 start，并在任务结束前收到实时输出")
			}
			if _, more := c.next(3 * time.Second); more {
				t.Error("end 之后流应关闭")
			}
			return
		}
	}
}

func TestLogStreamOffsets(t *testing.T) {
	s := newStack(t, Config{}, map[string]string{"big.json": `{"id":"big","tasks":[{"id":"t","command":"i=0; while [ $i -lt 4000 ]; do echo \"line $i 中文内容 padding padding padding padding padding\"; i=$((i+1)); done"},{"id":"empty","command":"true"}]}`})
	id := s.trigger("big", nil)
	s.waitRun(id)
	full := s.do("GET", "/api/runs/"+id+"/tasks/t/log?limit=4194304", nil)
	read := func(path string) (string, float64, sseEvent) {
		c := s.openSSE(path)
		if c.resp.StatusCode != http.StatusOK {
			t.Fatalf("%s: %d", path, c.resp.StatusCode)
		}
		var text strings.Builder
		start := -1.0
		for {
			ev, ok := c.next(10 * time.Second)
			if !ok {
				t.Fatalf("%s: 没有 end 事件", path)
			}
			switch ev.name {
			case "start":
				start = ev.data["offset"].(float64)
			case "chunk":
				text.WriteString(ev.data["text"].(string))
			case "end":
				return text.String(), start, ev
			}
		}
	}
	base := "/api/runs/" + id + "/tasks/t/log/stream"
	// 多个 64 KB 的块在多字节字符处拼接，不能出现替换字符
	all, start, end := read(base)
	if all != string(full.body) || start != 0 || strings.ContainsRune(all, utf8.RuneError) || end.data["size"].(float64) != float64(len(full.body)) {
		t.Errorf("完整读取不一致: %d 字节 vs %d 字节，start=%v", len(all), len(full.body), start)
	}
	tail, start, _ := read(base + "?offset=-1000")
	if start != float64(len(full.body)-1000) || !strings.HasSuffix(string(full.body), strings.TrimLeft(tail, "\uFFFD")) {
		t.Errorf("从末尾 1000 字节开始: start=%v", start)
	}
	mid, start, _ := read(base + fmt.Sprintf("?offset=%d", len(full.body)-10))
	if start != float64(len(full.body)-10) || len(mid) > 12 {
		t.Errorf("从指定偏移开始: start=%v %q", start, mid)
	}
	beyond, start, _ := read(base + "?offset=999999999")
	if beyond != "" || start != float64(len(full.body)) {
		t.Errorf("超出末尾: start=%v %q", start, beyond)
	}
	empty, _, end := read("/api/runs/" + id + "/tasks/empty/log/stream")
	if empty != "" || end.data["size"].(float64) != 0 {
		t.Errorf("没有输出的任务: %q %v", empty, end.data)
	}
	if c := s.openSSE(base + "?offset=abc"); c.resp.StatusCode != http.StatusBadRequest {
		t.Errorf("非法的 offset: %d", c.resp.StatusCode)
	}
	if c := s.openSSE("/api/runs/" + id + "/tasks/ghost/log/stream"); c.resp.StatusCode != http.StatusNotFound {
		t.Errorf("不存在的任务: %d", c.resp.StatusCode)
	}
}

func TestIncompleteTail(t *testing.T) {
	cases := map[string]int{"": 0, "abc": 0, "你": 0, "\xe4": 1, "a\xe4\xbd": 2, "ok\xf0\x9f\x98": 3, "\xf0\x9f\x98\x80": 0, "\xff": 0, "\x80\x80": 0, "a\xc3": 1}
	for in, want := range cases {
		if got := incompleteTail([]byte(in)); got != want {
			t.Errorf("incompleteTail(%q) = %d，期望 %d", in, got, want)
		}
	}
}

func TestCoalesceEvents(t *testing.T) {
	ch := make(chan engine.Event, 16)
	run := func(id string, seq int64) engine.Event {
		return engine.Event{Type: "run", Run: &store.Run{ID: id, Seq: seq}}
	}
	if got := coalesce(run("a", 1), ch); len(got) != 1 || got[0].Run.Seq != 1 {
		t.Fatalf("没有积压时应原样返回: %+v", got)
	}
	for _, ev := range []engine.Event{run("b", 1), run("a", 2), {Type: "workflows"}, run("a", 3), {Type: "workflows"}, run("c", 1)} {
		ch <- ev
	}
	got := coalesce(run("a", 1), ch)
	var desc []string
	for _, ev := range got {
		if ev.Type == "run" {
			desc = append(desc, fmt.Sprintf("%s#%d", ev.Run.ID, ev.Run.Seq))
		} else {
			desc = append(desc, ev.Type)
		}
	}
	if strings.Join(desc, ",") != "b#1,a#3,workflows,c#1" {
		t.Errorf("合并结果: %v", desc)
	}
	if len(ch) != 0 {
		t.Error("通道应被取空")
	}
}
