package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"flowforge/internal/cron"
	"flowforge/internal/i18n"
	"flowforge/internal/store"
	"flowforge/internal/workflow"
)

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request, _ params) {
	ok, _, _ := s.store.Health()
	status := "ok"
	if !ok {
		status = "degraded"
	}
	// 公开接口：只给出状态，不暴露版本、路径等细节
	writeJSON(w, http.StatusOK, map[string]any{"status": status})
}

func (s *Server) handleVersion(w http.ResponseWriter, r *http.Request, _ params) {
	writeJSON(w, http.StatusOK, map[string]any{
		"name":       "FlowForge",
		"version":    s.cfg.Version,
		"go":         runtime.Version(),
		"os":         runtime.GOOS,
		"arch":       runtime.GOARCH,
		"started_at": s.started.UTC(),
		"uptime_s":   int64(time.Since(s.started).Seconds()),
	})
}

type issueJSON struct {
	Code    string            `json:"code"`
	Message string            `json:"message"`
	Params  map[string]string `json:"params,omitempty"`
}

func issuesJSON(l i18n.Lang, issues workflow.Issues) []issueJSON {
	out := make([]issueJSON, len(issues))
	for i, e := range issues {
		out[i] = issueJSON{Code: e.Code, Message: e.Localize(l), Params: e.Params}
	}
	return out
}

type runBrief struct {
	ID         string     `json:"id"`
	Status     string     `json:"status"`
	Trigger    string     `json:"trigger"`
	CreatedAt  time.Time  `json:"created_at"`
	FinishedAt *time.Time `json:"finished_at,omitempty"`
	DurationMs int64      `json:"duration_ms"`
}

func durationString(d time.Duration) string {
	if d == 0 {
		return ""
	}
	return d.String()
}

// workflowJSON 把定义转换成接口输出；detail 为 true 时包含任务的完整定义。
func (s *Server) workflowJSON(l i18n.Lang, w *workflow.Workflow, runs []*store.Run, detail bool) map[string]any {
	out := map[string]any{
		"id":           w.ID,
		"name":         w.Name,
		"description":  w.Description,
		"schedule":     w.Schedule,
		"timezone":     w.Timezone,
		"paused":       s.sched.Paused(w.ID),
		"concurrency":  w.Concurrency,
		"max_parallel": w.MaxParallel,
		"timeout":      durationString(w.Timeout),
		"catchup":      w.Catchup,
		"task_count":   len(w.Tasks),
		"file":         relFile(s.reg.Dir(), w.File),
	}
	if w.Schedule != "" {
		if sched, err := cron.Parse(w.Schedule); err == nil {
			out["schedule_text"] = sched.Describe(l)
		}
		n := 1
		if detail {
			n = 5
		}
		next := s.sched.NextRuns(w, n)
		if next == nil {
			next = []time.Time{}
		}
		for i := range next {
			next[i] = next[i].UTC()
		}
		out["next_runs"] = next
	}
	prms := make([]map[string]any, len(w.Params))
	for i, p := range w.Params {
		prms[i] = map[string]any{"name": p.Name, "default": p.Default, "description": p.Description, "required": p.Required}
	}
	out["params"] = prms

	active := 0
	var last *store.Run
	for _, r := range runs {
		if r.WorkflowID != w.ID {
			continue
		}
		if !store.RunFinished(r.Status) {
			active++
		}
		if last == nil || r.CreatedAt.After(last.CreatedAt) || (r.CreatedAt.Equal(last.CreatedAt) && r.ID > last.ID) {
			last = r
		}
	}
	out["active_runs"] = active
	if last != nil {
		out["last_run"] = runBrief{last.ID, last.Status, last.Trigger, last.CreatedAt, last.FinishedAt, last.DurationMs}
	}
	if detail {
		tasks := make([]map[string]any, len(w.Tasks))
		for i, t := range w.Tasks {
			tj := map[string]any{
				"id": t.ID, "name": t.Name, "type": t.Type, "when": t.When,
				"depends_on": nonNil(t.DependsOn), "retries": t.Retries,
				"timeout": durationString(t.Timeout),
			}
			if t.Retries > 0 {
				tj["retry_delay"] = t.RetryDelay.String()
				tj["retry_backoff"] = t.RetryBackoff
				tj["retry_max_delay"] = t.RetryMaxDelay.String()
			}
			if t.Type == workflow.TypeHTTP {
				tj["method"], tj["url"] = t.Method, t.URL
				tj["expect_status"] = t.ExpectStatus
			} else {
				tj["command"], tj["dir"] = t.Command, t.Dir
			}
			tasks[i] = tj
		}
		out["tasks"] = tasks
		out["env_names"] = sortedKeys(w.Env)
		out["warnings"] = issuesJSON(l, w.Warnings)
	}
	return out
}

func nonNil(list []string) []string {
	if list == nil {
		return []string{}
	}
	return list
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func relFile(dir, file string) string {
	if rest, ok := strings.CutPrefix(file, strings.TrimSuffix(dir, "/")+"/"); ok {
		return rest
	}
	if i := strings.LastIndexByte(file, '/'); i >= 0 {
		return file[i+1:]
	}
	return file
}

func (s *Server) handleWorkflows(w http.ResponseWriter, r *http.Request, _ params) {
	l := s.lang(r)
	runs := s.store.All()
	defs := s.reg.List()
	list := make([]map[string]any, len(defs))
	for i, d := range defs {
		list[i] = s.workflowJSON(l, d, runs, false)
	}
	fileErrors := s.reg.Errors()
	errs := make([]map[string]any, len(fileErrors))
	for i, fe := range fileErrors {
		errs[i] = map[string]any{"file": fe.File, "issues": issuesJSON(l, fe.Issues), "kept_previous": fe.KeptPrevious}
	}
	writeJSON(w, http.StatusOK, map[string]any{"workflows": list, "errors": errs, "server_time": time.Now().UTC()})
}

func (s *Server) workflowByID(w http.ResponseWriter, r *http.Request, id string) (*workflow.Workflow, bool) {
	if !workflow.ValidID(id) {
		s.fail(w, r, i18n.E("bad_id"))
		return nil, false
	}
	def, ok := s.reg.Get(id)
	if !ok {
		s.fail(w, r, i18n.E("workflow_not_found", "id", id))
		return nil, false
	}
	return def, true
}

func (s *Server) handleWorkflow(w http.ResponseWriter, r *http.Request, p params) {
	def, ok := s.workflowByID(w, r, p["id"])
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"workflow": s.workflowJSON(s.lang(r), def, s.store.All(), true)})
}

func (s *Server) handleValidate(w http.ResponseWriter, r *http.Request, _ params) {
	body, berr := s.readBody(w, r)
	if berr != nil {
		s.fail(w, r, berr)
		return
	}
	if len(bytes.TrimSpace(body)) == 0 {
		s.fail(w, r, i18n.E("body_required"))
		return
	}
	l := s.lang(r)
	def, issues := workflow.Parse(body)
	resp := map[string]any{"valid": len(issues) == 0, "issues": issuesJSON(l, issues)}
	resp["warnings"] = []issueJSON{}
	if def != nil {
		resp["warnings"] = issuesJSON(l, def.Warnings)
		resp["workflow"] = map[string]any{"id": def.ID, "name": def.Name, "task_count": len(def.Tasks), "schedule": def.Schedule}
		if def.Schedule != "" {
			if sched, err := cron.Parse(def.Schedule); err == nil {
				resp["schedule_text"] = sched.Describe(l)
			}
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handlePause(w http.ResponseWriter, r *http.Request, p params) {
	s.setPaused(w, r, p, true)
}

func (s *Server) handleResume(w http.ResponseWriter, r *http.Request, p params) {
	s.setPaused(w, r, p, false)
}

func (s *Server) setPaused(w http.ResponseWriter, r *http.Request, p params, paused bool) {
	def, ok := s.workflowByID(w, r, p["id"])
	if !ok {
		return
	}
	if _, berr := s.readBody(w, r); berr != nil {
		s.fail(w, r, berr)
		return
	}
	s.sched.SetPaused(def.ID, paused)
	writeJSON(w, http.StatusOK, map[string]any{"workflow": s.workflowJSON(s.lang(r), def, s.store.All(), true)})
}

// decodeParams 解析触发请求体：{"params": {"名称": 字符串 | 数字 | 布尔}}。
func decodeParams(body []byte) (map[string]string, *i18n.Error) {
	if len(bytes.TrimSpace(body)) == 0 {
		return nil, nil
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	var root any
	if err := dec.Decode(&root); err != nil {
		return nil, i18n.E("invalid_json")
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, i18n.E("invalid_json")
	}
	obj, ok := root.(map[string]any)
	if !ok {
		return nil, i18n.E("body_not_object")
	}
	for k := range obj {
		if k != "params" {
			return nil, i18n.E("unknown_field", "field", clip(k, 60))
		}
	}
	raw, has := obj["params"]
	if !has || raw == nil {
		return nil, nil
	}
	pm, ok := raw.(map[string]any)
	if !ok {
		return nil, i18n.E("params_not_object")
	}
	out := make(map[string]string, len(pm))
	for k, v := range pm {
		switch x := v.(type) {
		case string:
			out[k] = x
		case json.Number:
			out[k] = x.String()
		case bool:
			out[k] = strconv.FormatBool(x)
		default:
			return nil, i18n.E("param_bad_type", "name", clip(k, 60))
		}
	}
	return out, nil
}

func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return strings.ToValidUTF8(s[:n], "") + "…"
}

func (s *Server) handleTrigger(w http.ResponseWriter, r *http.Request, p params) {
	def, ok := s.workflowByID(w, r, p["id"])
	if !ok {
		return
	}
	body, berr := s.readBody(w, r)
	if berr != nil {
		s.fail(w, r, berr)
		return
	}
	overrides, perr := decodeParams(body)
	if perr != nil {
		s.fail(w, r, perr)
		return
	}
	run, err := s.mgr.Trigger(def.ID, overrides, store.TriggerManual, nil)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"run": s.runJSON(s.lang(r), run, true)})
}

// runJSON 把运行快照转换成接口输出，并补上本地化的错误文案和实时的日志大小。
func (s *Server) runJSON(l i18n.Lang, run *store.Run, detail bool) map[string]any {
	out := map[string]any{
		"id": run.ID, "workflow_id": run.WorkflowID, "workflow_name": run.WorkflowName,
		"status": run.Status, "trigger": run.Trigger, "params": run.Params,
		"created_at": run.CreatedAt, "duration_ms": run.DurationMs, "seq": run.Seq,
		"timezone": run.Timezone,
	}
	if run.Params == nil {
		out["params"] = map[string]string{}
	}
	if run.ScheduledAt != nil {
		out["scheduled_at"] = run.ScheduledAt
	}
	if run.StartedAt != nil {
		out["started_at"] = run.StartedAt
	}
	if run.FinishedAt != nil {
		out["finished_at"] = run.FinishedAt
	}
	if run.RetryOf != "" {
		out["retry_of"] = run.RetryOf
	}
	if run.Error != nil {
		out["error"] = map[string]any{"code": run.Error.Code, "message": run.Error.Localize(l)}
	}
	counts := map[string]int{}
	for _, t := range run.Tasks {
		counts[t.Status]++
	}
	out["task_counts"] = counts
	out["task_count"] = len(run.Tasks)
	if !detail {
		return out
	}
	tasks := make([]map[string]any, len(run.Tasks))
	for i, t := range run.Tasks {
		tj := map[string]any{
			"id": t.ID, "name": t.Name, "type": t.Type, "when": t.When,
			"depends_on": nonNil(t.DependsOn), "status": t.Status,
			"attempt": t.Attempt, "max_attempts": t.MaxAttempts,
			"duration_ms": t.DurationMs, "output": t.Output,
			"log_size": t.LogSize, "log_truncated": t.LogTruncated, "reused": t.Reused,
		}
		if !store.TaskFinished(t.Status) {
			tj["log_size"] = s.store.LogSize(run, t.ID)
		}
		if t.StartedAt != nil {
			tj["started_at"] = t.StartedAt
		}
		if t.FinishedAt != nil {
			tj["finished_at"] = t.FinishedAt
		}
		if t.NextRetryAt != nil {
			tj["next_retry_at"] = t.NextRetryAt
		}
		if t.ExitCode != nil {
			tj["exit_code"] = *t.ExitCode
		}
		if t.SkipReason != "" {
			tj["skip_reason"] = t.SkipReason
		}
		if t.Error != nil {
			tj["error"] = map[string]any{"code": t.Error.Code, "message": t.Error.Localize(l)}
		}
		tasks[i] = tj
	}
	out["tasks"] = tasks
	return out
}

func queryInt(q url.Values, name string, def, min, max int) (int, *i18n.Error) {
	raw := q.Get(name)
	if raw == "" {
		return def, nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < min || n > max {
		return 0, i18n.E("bad_query", "name", name, "min", strconv.Itoa(min), "max", strconv.Itoa(max))
	}
	return n, nil
}

func (s *Server) handleRuns(w http.ResponseWriter, r *http.Request, _ params) {
	q := r.URL.Query()
	limit, err := queryInt(q, "limit", defaultRunsPerPage, 1, maxRunsPerPage)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	offset, err := queryInt(q, "offset", 0, 0, 1<<30)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	f := store.Filter{Limit: limit, Offset: offset, Query: q.Get("q")}
	if len(f.Query) > 200 {
		s.fail(w, r, i18n.E("bad_query_value", "name", "q"))
		return
	}
	if wf := q.Get("workflow"); wf != "" {
		if !workflow.ValidID(wf) {
			s.fail(w, r, i18n.E("bad_query_value", "name", "workflow"))
			return
		}
		f.WorkflowID = wf
	}
	if st := q.Get("status"); st != "" {
		for _, one := range strings.Split(st, ",") {
			if !containsString(store.RunStatuses, one) {
				s.fail(w, r, i18n.E("bad_query_value", "name", "status"))
				return
			}
			f.Statuses = append(f.Statuses, one)
		}
	}
	if tr := q.Get("trigger"); tr != "" {
		if !containsString(store.Triggers, tr) {
			s.fail(w, r, i18n.E("bad_query_value", "name", "trigger"))
			return
		}
		f.Trigger = tr
	}
	runs, total := s.store.List(f)
	l := s.lang(r)
	list := make([]map[string]any, len(runs))
	for i, run := range runs {
		list[i] = s.runJSON(l, run, false)
	}
	writeJSON(w, http.StatusOK, map[string]any{"runs": list, "total": total, "limit": limit, "offset": offset})
}

func containsString(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func (s *Server) runByID(w http.ResponseWriter, r *http.Request, id string) (*store.Run, bool) {
	if !workflow.ValidID(id) {
		s.fail(w, r, i18n.E("bad_id"))
		return nil, false
	}
	run, ok := s.store.Get(id)
	if !ok {
		s.fail(w, r, i18n.E("run_not_found", "id", id))
		return nil, false
	}
	return run, true
}

func (s *Server) handleRun(w http.ResponseWriter, r *http.Request, p params) {
	run, ok := s.runByID(w, r, p["id"])
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"run": s.runJSON(s.lang(r), run, true)})
}

func (s *Server) handleCancel(w http.ResponseWriter, r *http.Request, p params) {
	run, ok := s.runByID(w, r, p["id"])
	if !ok {
		return
	}
	if _, berr := s.readBody(w, r); berr != nil {
		s.fail(w, r, berr)
		return
	}
	if err := s.mgr.Cancel(run.ID); err != nil {
		s.fail(w, r, err)
		return
	}
	latest, _ := s.store.Get(run.ID)
	if latest == nil {
		latest = run
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"run": s.runJSON(s.lang(r), latest, true)})
}

func (s *Server) handleRetry(w http.ResponseWriter, r *http.Request, p params) {
	run, ok := s.runByID(w, r, p["id"])
	if !ok {
		return
	}
	if _, berr := s.readBody(w, r); berr != nil {
		s.fail(w, r, berr)
		return
	}
	created, err := s.mgr.Retry(run.ID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"run": s.runJSON(s.lang(r), created, true)})
}

type periodStats struct {
	Total       int     `json:"total"`
	Success     int     `json:"success"`
	Failed      int     `json:"failed"`
	SuccessRate float64 `json:"success_rate"` // 0-1；没有已结束的运行时为 -1
	AvgMs       int64   `json:"avg_duration_ms"`
}

func summarize(runs []*store.Run, since time.Time) periodStats {
	var st periodStats
	var totalMs int64
	for _, r := range runs {
		if !store.RunFinished(r.Status) || r.CreatedAt.Before(since) {
			continue
		}
		st.Total++
		totalMs += r.DurationMs
		if r.Status == store.RunSuccess {
			st.Success++
		} else {
			st.Failed++
		}
	}
	st.SuccessRate = -1
	if st.Total > 0 {
		st.SuccessRate = float64(st.Success) / float64(st.Total)
		st.AvgMs = totalMs / int64(st.Total)
	}
	return st
}

func (s *Server) handleStats(w http.ResponseWriter, r *http.Request, _ params) {
	now := time.Now()
	runs := s.store.All()
	byStatus := map[string]int{}
	for _, st := range store.RunStatuses {
		byStatus[st] = 0
	}
	for _, run := range runs {
		byStatus[run.Status]++
	}
	defs := s.reg.List()
	scheduled, paused := 0, 0
	type upcoming struct {
		WorkflowID   string    `json:"workflow_id"`
		WorkflowName string    `json:"workflow_name"`
		Timezone     string    `json:"timezone"`
		At           time.Time `json:"at"`
	}
	next := []upcoming{}
	for _, d := range defs {
		if d.Schedule == "" {
			continue
		}
		scheduled++
		if s.sched.Paused(d.ID) {
			paused++
			continue
		}
		for _, t := range s.sched.NextRuns(d, 3) {
			next = append(next, upcoming{d.ID, d.Name, d.Timezone, t.UTC()})
		}
	}
	sort.Slice(next, func(i, j int) bool {
		if !next[i].At.Equal(next[j].At) {
			return next[i].At.Before(next[j].At)
		}
		return next[i].WorkflowID < next[j].WorkflowID
	})
	if len(next) > 10 {
		next = next[:10]
	}
	// 最近 14 天按（服务器本地）日期统计
	type day struct {
		Date    string `json:"date"`
		Success int    `json:"success"`
		Failed  int    `json:"failed"`
	}
	days := make([]day, 14)
	index := map[string]int{}
	for i := range days {
		d := now.AddDate(0, 0, i-13).Format("2006-01-02")
		days[i].Date = d
		index[d] = i
	}
	for _, run := range runs {
		if !store.RunFinished(run.Status) {
			continue
		}
		if i, ok := index[run.CreatedAt.In(now.Location()).Format("2006-01-02")]; ok {
			if run.Status == store.RunSuccess {
				days[i].Success++
			} else {
				days[i].Failed++
			}
		}
	}
	active, queued := s.mgr.Counts()
	storageOK, _, _ := s.store.Health()
	writeJSON(w, http.StatusOK, map[string]any{
		"workflows":   map[string]int{"total": len(defs), "scheduled": scheduled, "paused": paused, "load_errors": len(s.reg.Errors())},
		"runs":        map[string]any{"total": len(runs), "by_status": byStatus, "active": active, "queued": queued},
		"last_24h":    summarize(runs, now.Add(-24*time.Hour)),
		"last_7d":     summarize(runs, now.Add(-7*24*time.Hour)),
		"daily":       days,
		"upcoming":    next,
		"storage_ok":  storageOK,
		"server_time": now.UTC(),
		"uptime_s":    int64(time.Since(s.started).Seconds()),
	})
}
