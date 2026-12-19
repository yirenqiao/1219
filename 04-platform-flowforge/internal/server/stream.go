package server

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"flowforge/internal/engine"
	"flowforge/internal/i18n"
	"flowforge/internal/store"
	"flowforge/internal/workflow"
)

// sse 是一条 Server-Sent Events 连接。
type sse struct {
	w  http.ResponseWriter
	rc *http.ResponseController
}

// openStream 占用一个事件流名额并写出响应头；名额用尽时返回 429。
func (s *Server) openStream(w http.ResponseWriter, r *http.Request) (*sse, func(), bool) {
	if s.streams.Add(1) > int64(s.cfg.MaxStreams) {
		s.streams.Add(-1)
		s.fail(w, r, i18n.E("too_many_streams"))
		return nil, nil, false
	}
	h := w.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Accel-Buffering", "no") // 让 nginx 不要缓冲事件流
	w.WriteHeader(http.StatusOK)
	st := &sse{w: w, rc: http.NewResponseController(w)}
	st.rc.Flush()
	return st, func() { s.streams.Add(-1) }, true
}

// send 写出一个事件；客户端长时间不读时靠写超时断开，避免占住连接。
func (st *sse) send(event string, data any) error {
	payload, err := json.Marshal(data)
	if err != nil {
		return err
	}
	st.rc.SetWriteDeadline(time.Now().Add(30 * time.Second))
	if _, err := fmt.Fprintf(st.w, "event: %s\ndata: %s\n\n", event, payload); err != nil {
		return err
	}
	return st.rc.Flush()
}

func (st *sse) ping() error {
	st.rc.SetWriteDeadline(time.Now().Add(30 * time.Second))
	if _, err := io.WriteString(st.w, ": ping\n\n"); err != nil {
		return err
	}
	return st.rc.Flush()
}

// handleEvents 推送运行状态变化（event: run）和定义 / 暂停状态变化（event: workflows）。
// 可用 ?run=<id> 只订阅某一次运行。事件被丢弃（消费太慢）时发送 event: resync，客户端应重新拉取。
func (s *Server) handleEvents(w http.ResponseWriter, r *http.Request, _ params) {
	only := r.URL.Query().Get("run")
	if only != "" && !workflow.ValidID(only) {
		s.fail(w, r, i18n.E("bad_query_value", "name", "run"))
		return
	}
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		return
	}
	sub := s.mgr.Bus().Subscribe()
	defer s.mgr.Bus().Unsubscribe(sub)
	st, release, ok := s.openStream(w, r)
	if !ok {
		return
	}
	defer release()
	l := s.lang(r)
	if st.send("hello", map[string]any{"server_time": time.Now().UTC()}) != nil {
		return
	}
	ping := time.NewTicker(ssePingInterval)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.stop:
			st.send("bye", map[string]any{})
			return
		case <-ping.C:
			if st.ping() != nil {
				return
			}
		case ev := <-sub.C:
			if sub.TakeLagged() {
				if st.send("resync", map[string]any{}) != nil {
					return
				}
			}
			// 把已经排队的事件一并取出并合并：同一个运行只发最新的快照。
			// 上百个任务的运行每秒会产生几百次状态变化，逐个发送只会让慢的客户端越落越远。
			for _, item := range coalesce(ev, sub.C) {
				var err error
				switch item.Type {
				case "run":
					if only != "" && item.Run.ID != only {
						continue
					}
					err = st.send("run", s.runJSON(l, item.Run, true))
				default:
					err = st.send(item.Type, map[string]any{})
				}
				if err != nil {
					return
				}
			}
		}
	}
}

// coalesce 取出通道里已经就绪的事件（不阻塞），与 first 合并：每个运行只保留最新的快照，
// 非运行事件每种只保留一个；输出顺序按各自最后一次出现的先后。
func coalesce(first engine.Event, ch <-chan engine.Event) []engine.Event {
	events := []engine.Event{first}
	for len(events) < 1024 {
		select {
		case ev := <-ch:
			events = append(events, ev)
			continue
		default:
		}
		break
	}
	if len(events) == 1 {
		return events
	}
	seen := map[string]bool{}
	out := make([]engine.Event, 0, len(events))
	for i := len(events) - 1; i >= 0; i-- {
		key := events[i].Type
		if events[i].Type == "run" {
			key = "run:" + events[i].Run.ID
		}
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, events[i])
	}
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out
}

func (s *Server) taskOfRun(w http.ResponseWriter, r *http.Request, p params) (*store.Run, *store.TaskState, bool) {
	run, ok := s.runByID(w, r, p["id"])
	if !ok {
		return nil, nil, false
	}
	if !workflow.ValidID(p["task"]) {
		s.fail(w, r, i18n.E("bad_id"))
		return nil, nil, false
	}
	task := run.Task(p["task"])
	if task == nil {
		s.fail(w, r, i18n.E("task_not_found", "id", p["task"]))
		return nil, nil, false
	}
	return run, task, true
}

func queryInt64(r *http.Request, name string, def, min, max int64) (int64, *i18n.Error) {
	raw := r.URL.Query().Get(name)
	if raw == "" {
		return def, nil
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < min || n > max {
		return 0, i18n.E("bad_query", "name", name, "min", strconv.FormatInt(min, 10), "max", strconv.FormatInt(max, 10))
	}
	return n, nil
}

const maxLogOffset = int64(1) << 50

// handleLog 返回任务日志的一段原始字节。
// ?offset=N（负数表示从末尾往前）&limit=M（默认 1 MB，最大 4 MB）；?download=1 下载完整日志。
// 响应头 X-Log-Start / X-Log-Next / X-Log-Size 给出本段的范围和日志当前的总大小，
// X-Log-Complete 为 true 表示任务已结束且已读到末尾。
func (s *Server) handleLog(w http.ResponseWriter, r *http.Request, p params) {
	run, task, ok := s.taskOfRun(w, r, p)
	if !ok {
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/plain; charset=utf-8")
	if r.URL.Query().Get("download") == "1" {
		f, size, err := s.store.OpenLogFile(run, task.ID)
		if err != nil {
			s.fail(w, r, i18n.E("storage_error", "detail", err.Error()))
			return
		}
		h.Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s-%s.log"`, run.ID, task.ID))
		h.Set("Content-Length", strconv.FormatInt(size, 10))
		if f == nil {
			return
		}
		defer f.Close()
		if r.Method != http.MethodHead {
			io.CopyN(w, f, size)
		}
		return
	}
	offset, qerr := queryInt64(r, "offset", 0, -maxLogOffset, maxLogOffset)
	if qerr != nil {
		s.fail(w, r, qerr)
		return
	}
	limit, qerr := queryInt64(r, "limit", 1<<20, 1, maxLogRangeBytes)
	if qerr != nil {
		s.fail(w, r, qerr)
		return
	}
	data, start, size, err := s.store.ReadLog(run, task.ID, offset, limit)
	if err != nil {
		s.fail(w, r, i18n.E("storage_error", "detail", err.Error()))
		return
	}
	// task 来自读日志之前取的快照：任务在那时已经结束，日志就不会再增长，读到末尾才算完整
	finished := store.TaskFinished(task.Status)
	truncated := task.LogTruncated
	next := start + int64(len(data))
	h.Set("X-Log-Start", strconv.FormatInt(start, 10))
	h.Set("X-Log-Next", strconv.FormatInt(next, 10))
	h.Set("X-Log-Size", strconv.FormatInt(size, 10))
	h.Set("X-Log-Complete", strconv.FormatBool(finished && next >= size))
	h.Set("X-Log-Truncated", strconv.FormatBool(truncated))
	h.Set("Content-Length", strconv.Itoa(len(data)))
	if r.Method != http.MethodHead {
		w.Write(data)
	}
}

// handleLogStream 用 SSE 实时推送任务日志：event: chunk {offset, next, text}，结束时 event: end。
// ?offset=N 指定起点（负数表示从末尾往前）。text 中非法的 UTF-8 字节会被替换为 U+FFFD。
func (s *Server) handleLogStream(w http.ResponseWriter, r *http.Request, p params) {
	run, task, ok := s.taskOfRun(w, r, p)
	if !ok {
		return
	}
	offset, qerr := queryInt64(r, "offset", 0, -maxLogOffset, maxLogOffset)
	if qerr != nil {
		s.fail(w, r, qerr)
		return
	}
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		return
	}
	st, release, ok := s.openStream(w, r)
	if !ok {
		return
	}
	defer release()
	taskID := task.ID
	lastPing := time.Now()
	first := true
	for {
		// 先看状态、再读日志：任务结束后日志不再增长，此时读到末尾才算真正结束
		finished, status, truncated := true, "", false
		if latest, ok := s.store.Get(run.ID); ok {
			if t := latest.Task(taskID); t != nil {
				finished, status, truncated = store.TaskFinished(t.Status), t.Status, t.LogTruncated
			}
		}
		data, start, size, err := s.store.ReadLog(run, taskID, offset, logChunkBytes)
		if err != nil {
			st.send("end", map[string]any{"size": size, "status": status, "error": true})
			return
		}
		if first {
			first = false
			offset = start
			if st.send("start", map[string]any{"offset": start, "size": size}) != nil {
				return
			}
		}
		if len(data) > 0 {
			atEnd := start+int64(len(data)) >= size
			if cut := incompleteTail(data); cut > 0 && cut < len(data) && !(atEnd && finished) {
				data = data[:len(data)-cut]
			} else if cut == len(data) && !(atEnd && finished) {
				data = nil // 只有半个字符，等下一轮
			}
		}
		if len(data) > 0 {
			next := start + int64(len(data))
			if st.send("chunk", map[string]any{"offset": start, "next": next, "text": strings.ToValidUTF8(string(data), "\uFFFD")}) != nil {
				return
			}
			offset = next
			lastPing = time.Now()
			select {
			case <-r.Context().Done():
				return
			case <-s.stop:
				return
			default:
			}
			continue
		}
		if finished {
			st.send("end", map[string]any{"size": size, "status": status, "truncated": truncated})
			return
		}
		if time.Since(lastPing) > ssePingInterval {
			if st.ping() != nil {
				return
			}
			lastPing = time.Now()
		}
		select {
		case <-r.Context().Done():
			return
		case <-s.stop:
			return
		case <-time.After(logPollInterval):
		}
	}
}

// incompleteTail 返回末尾不完整的 UTF-8 序列的字节数（0 表示末尾是完整的字符）。
func incompleteTail(data []byte) int {
	for i := 1; i <= utf8.UTFMax && i <= len(data); i++ {
		b := data[len(data)-i]
		if utf8.RuneStart(b) {
			if utf8.FullRune(data[len(data)-i:]) {
				return 0
			}
			return i
		}
	}
	return 0
}
