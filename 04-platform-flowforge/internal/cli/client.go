package cli

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"flowforge/internal/i18n"
	"flowforge/internal/store"
)

var clientFlags = flagSpec{values: []string{"server", "token-file", "data"}}

// client 是 REST API 的简单封装。
type client struct {
	base  string
	token string
	lang  i18n.Lang
	http  *http.Client
}

func withClientFlags(spec flagSpec) flagSpec {
	spec.values = append(append([]string{}, spec.values...), clientFlags.values...)
	return spec
}

// newClient 根据选项和环境变量确定服务地址与令牌。
// 令牌来源依次为：FLOWFORGE_TOKEN、--token-file、<数据目录>/token。
func (a *app) newClient(p *parsed) (*client, *i18n.Error) {
	base := strings.TrimRight(p.value("server", a.getenv("FLOWFORGE_URL")), "/")
	if base == "" {
		addr := a.getenv("FLOWFORGE_ADDR")
		if addr == "" {
			addr = defaultAddr
		}
		base = "http://" + addr
	}
	u, err := url.Parse(base)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, i18n.E("cli_bad_flag_value", "flag", "--server", "value", base)
	}
	token := a.getenv("FLOWFORGE_TOKEN")
	if token == "" {
		path := p.value("token-file", "")
		if path == "" {
			dir := p.value("data", a.getenv("FLOWFORGE_DATA"))
			if dir == "" {
				dir = "data"
			}
			path = filepath.Join(dir, tokenFileName)
		}
		data, rerr := os.ReadFile(path)
		if rerr != nil {
			return nil, i18n.E("cli_no_token", "path", path)
		}
		token = strings.TrimSpace(string(data))
	}
	return &client{base: base, token: token, lang: a.lang, http: &http.Client{Timeout: 30 * time.Second}}, nil
}

// do 发送请求；非 2xx 时返回服务端给出的本地化错误。
func (c *client) do(method, path string, body any) (*http.Response, []byte, error) {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return nil, nil, err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, c.base+path, reader)
	if err != nil {
		return nil, nil, i18n.E("cli_connect", "url", c.base, "detail", err.Error())
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept-Language", c.lang.String())
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, nil, i18n.E("cli_connect", "url", c.base, "detail", err.Error())
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return nil, nil, i18n.E("cli_connect", "url", c.base, "detail", err.Error())
	}
	if resp.StatusCode >= 300 {
		var apiErr struct {
			Error string `json:"error"`
			Code  string `json:"code"`
		}
		if json.Unmarshal(data, &apiErr) == nil && apiErr.Error != "" {
			return resp, data, &serverError{message: apiErr.Error, code: apiErr.Code}
		}
		return resp, data, i18n.E("cli_http_status", "status", resp.Status)
	}
	return resp, data, nil
}

// serverError 是服务端已经按语言生成好的错误。
type serverError struct{ message, code string }

func (e *serverError) Error() string { return e.message }

func (c *client) getJSON(path string, v any) error {
	_, data, err := c.do("GET", path, nil)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, v)
}

type runView struct {
	ID           string            `json:"id"`
	WorkflowID   string            `json:"workflow_id"`
	WorkflowName string            `json:"workflow_name"`
	Status       string            `json:"status"`
	Trigger      string            `json:"trigger"`
	Params       map[string]string `json:"params"`
	CreatedAt    time.Time         `json:"created_at"`
	DurationMs   int64             `json:"duration_ms"`
	Tasks        []taskView        `json:"tasks"`
}

type taskView struct {
	ID         string `json:"id"`
	Status     string `json:"status"`
	Attempt    int    `json:"attempt"`
	DurationMs int64  `json:"duration_ms"`
	LogSize    int64  `json:"log_size"`
	SkipReason string `json:"skip_reason"`
	Error      *struct {
		Message string `json:"message"`
	} `json:"error"`
}

func localTime(t time.Time) string {
	if t.IsZero() {
		return "-"
	}
	return t.Local().Format("2006-01-02 15:04:05")
}

func cmdList(a *app, args []string) int {
	p, perr := parseFlags(args, withClientFlags(flagSpec{}))
	if perr != nil {
		return a.usageError(perr)
	}
	c, cerr := a.newClient(p)
	if cerr != nil {
		return a.fail(cerr, exitFailed)
	}
	var resp struct {
		Workflows []struct {
			ID        string      `json:"id"`
			Name      string      `json:"name"`
			Schedule  string      `json:"schedule"`
			Timezone  string      `json:"timezone"`
			Paused    bool        `json:"paused"`
			TaskCount int         `json:"task_count"`
			NextRuns  []time.Time `json:"next_runs"`
			LastRun   *struct {
				Status string `json:"status"`
			} `json:"last_run"`
		} `json:"workflows"`
		Errors []struct {
			File   string `json:"file"`
			Issues []struct {
				Message string `json:"message"`
			} `json:"issues"`
		} `json:"errors"`
	}
	if err := c.getJSON("/api/workflows", &resp); err != nil {
		return a.fail(err, exitFailed)
	}
	if len(resp.Workflows) == 0 {
		a.outf("cli.list.empty")
	} else {
		rows := [][]string{{a.t("cli.col.id"), a.t("cli.col.name"), a.t("cli.col.schedule"), a.t("cli.col.next"), a.t("cli.col.last"), a.t("cli.col.tasks")}}
		for _, w := range resp.Workflows {
			schedule, next, last := "-", "-", "-"
			if w.Schedule != "" {
				schedule = w.Schedule
				if w.Timezone != "" {
					schedule += " (" + w.Timezone + ")"
				}
				switch {
				case w.Paused:
					next = a.t("cli.list.paused")
				case len(w.NextRuns) > 0:
					next = localTime(w.NextRuns[0])
				}
			}
			if w.LastRun != nil {
				last = a.t("status." + w.LastRun.Status)
			}
			rows = append(rows, []string{w.ID, sanitize(w.Name), schedule, next, last, strconv.Itoa(w.TaskCount)})
		}
		table(a.stdout, rows)
	}
	for _, fe := range resp.Errors {
		for _, issue := range fe.Issues {
			fmt.Fprintln(a.stderr, a.t("cli.server.load_error", "file", sanitize(fe.File), "detail", sanitize(issue.Message)))
		}
	}
	return exitOK
}

func cmdTrigger(a *app, args []string) int {
	p, perr := parseFlags(args, withClientFlags(flagSpec{bools: []string{"wait"}, values: []string{"param"}, short: map[string]string{"p": "param", "w": "wait"}}))
	if perr != nil {
		return a.usageError(perr)
	}
	if len(p.args) != 1 {
		return a.usageError(i18n.E("cli_missing_arg", "name", "<workflow>"))
	}
	overrides, kerr := parseKV(p.values["param"])
	if kerr != nil {
		return a.usageError(kerr)
	}
	c, cerr := a.newClient(p)
	if cerr != nil {
		return a.fail(cerr, exitFailed)
	}
	var resp struct {
		Run runView `json:"run"`
	}
	_, data, err := c.do("POST", "/api/workflows/"+url.PathEscape(p.args[0])+"/trigger", map[string]any{"params": overrides})
	if err != nil {
		return a.fail(err, exitFailed)
	}
	if err := json.Unmarshal(data, &resp); err != nil {
		return a.fail(err, exitFailed)
	}
	a.outf("cli.trigger.created", "id", resp.Run.ID, "status", "@status."+resp.Run.Status)
	if !p.bools["wait"] {
		return exitOK
	}
	run, err := a.waitRun(c, resp.Run.ID)
	if err != nil {
		return a.fail(err, exitFailed)
	}
	a.printRunSummary(run)
	if run.Status == store.RunSuccess {
		return exitOK
	}
	return exitFailed
}

// waitRun 轮询直到运行结束。
func (a *app) waitRun(c *client, id string) (*runView, error) {
	for {
		var resp struct {
			Run runView `json:"run"`
		}
		if err := c.getJSON("/api/runs/"+url.PathEscape(id), &resp); err != nil {
			return nil, err
		}
		if store.RunFinished(resp.Run.Status) {
			return &resp.Run, nil
		}
		time.Sleep(500 * time.Millisecond)
	}
}

func (a *app) printRunSummary(run *runView) {
	rows := [][]string{{a.t("cli.col.task"), a.t("cli.col.status"), a.t("cli.col.attempts"), a.t("cli.col.duration"), a.t("cli.col.detail")}}
	for _, t := range run.Tasks {
		detail := ""
		switch {
		case t.Error != nil:
			detail = sanitize(t.Error.Message)
		case t.SkipReason != "":
			detail = a.t("skip." + t.SkipReason)
		}
		rows = append(rows, []string{t.ID, a.t("status." + t.Status), strconv.Itoa(t.Attempt), formatDuration(t.DurationMs), detail})
	}
	table(a.stdout, rows)
	a.outf("cli.run.finished", "status", "@status."+run.Status, "duration", formatDuration(run.DurationMs))
}

func cmdRuns(a *app, args []string) int {
	p, perr := parseFlags(args, withClientFlags(flagSpec{values: []string{"workflow", "status", "limit"}, short: map[string]string{"n": "limit"}}))
	if perr != nil {
		return a.usageError(perr)
	}
	if len(p.args) > 0 {
		return a.usageError(i18n.E("cli_unexpected_arg", "value", p.args[0]))
	}
	c, cerr := a.newClient(p)
	if cerr != nil {
		return a.fail(cerr, exitFailed)
	}
	q := url.Values{}
	q.Set("limit", p.value("limit", "20"))
	if v := p.value("workflow", ""); v != "" {
		q.Set("workflow", v)
	}
	if v := p.value("status", ""); v != "" {
		q.Set("status", v)
	}
	var resp struct {
		Runs  []runView `json:"runs"`
		Total int       `json:"total"`
	}
	if err := c.getJSON("/api/runs?"+q.Encode(), &resp); err != nil {
		return a.fail(err, exitFailed)
	}
	if len(resp.Runs) == 0 {
		a.outf("cli.runs.empty")
		return exitOK
	}
	rows := [][]string{{a.t("cli.col.run"), a.t("cli.col.workflow"), a.t("cli.col.status"), a.t("cli.col.trigger"), a.t("cli.col.created"), a.t("cli.col.duration")}}
	for _, r := range resp.Runs {
		rows = append(rows, []string{r.ID, r.WorkflowID, a.t("status." + r.Status), a.t("trigger." + r.Trigger), localTime(r.CreatedAt), formatDuration(r.DurationMs)})
	}
	table(a.stdout, rows)
	a.outf("cli.runs.total", "shown", strconv.Itoa(len(resp.Runs)), "total", strconv.Itoa(resp.Total))
	return exitOK
}

func cmdCancel(a *app, args []string) int {
	return a.runAction(args, "cancel", "cli.cancel.ok")
}

func cmdRetry(a *app, args []string) int {
	return a.runAction(args, "retry", "cli.retry.ok")
}

func (a *app) runAction(args []string, action, okKey string) int {
	p, perr := parseFlags(args, withClientFlags(flagSpec{}))
	if perr != nil {
		return a.usageError(perr)
	}
	if len(p.args) != 1 {
		return a.usageError(i18n.E("cli_missing_arg", "name", "<run>"))
	}
	c, cerr := a.newClient(p)
	if cerr != nil {
		return a.fail(cerr, exitFailed)
	}
	_, data, err := c.do("POST", "/api/runs/"+url.PathEscape(p.args[0])+"/"+action, nil)
	if err != nil {
		return a.fail(err, exitFailed)
	}
	var resp struct {
		Run runView `json:"run"`
	}
	json.Unmarshal(data, &resp)
	a.outf(okKey, "id", resp.Run.ID)
	return exitOK
}

// fetchLog 读取一段日志，返回数据、下一个偏移量以及是否已读完。
func (c *client) fetchLog(runID, taskID string, offset int64) (data []byte, next int64, complete bool, err error) {
	path := fmt.Sprintf("/api/runs/%s/tasks/%s/log?offset=%d&limit=%d", url.PathEscape(runID), url.PathEscape(taskID), offset, 1<<20)
	resp, body, err := c.do("GET", path, nil)
	if err != nil {
		return nil, offset, false, err
	}
	next, _ = strconv.ParseInt(resp.Header.Get("X-Log-Next"), 10, 64)
	return body, next, resp.Header.Get("X-Log-Complete") == "true", nil
}

// cmdLogs 输出任务日志；-f 持续跟随直到任务（或整个运行）结束。
func cmdLogs(a *app, args []string) int {
	p, perr := parseFlags(args, withClientFlags(flagSpec{bools: []string{"follow"}, short: map[string]string{"f": "follow"}}))
	if perr != nil {
		return a.usageError(perr)
	}
	if len(p.args) < 1 || len(p.args) > 2 {
		return a.usageError(i18n.E("cli_missing_arg", "name", "<run>"))
	}
	c, cerr := a.newClient(p)
	if cerr != nil {
		return a.fail(cerr, exitFailed)
	}
	runID := p.args[0]
	follow := p.bools["follow"]
	if len(p.args) == 2 {
		// 单个任务：原样输出
		var offset int64
		for {
			data, next, complete, err := c.fetchLog(runID, p.args[1], offset)
			if err != nil {
				return a.fail(err, exitFailed)
			}
			a.stdout.Write(data)
			advanced := next > offset
			offset = next
			if complete || (!follow && !advanced) {
				return exitOK
			}
			if !advanced {
				time.Sleep(300 * time.Millisecond)
			}
		}
	}
	// 整个运行：每行加上任务前缀
	offsets := map[string]int64{}
	partial := map[string][]byte{}
	for {
		var resp struct {
			Run runView `json:"run"`
		}
		if err := c.getJSON("/api/runs/"+url.PathEscape(runID), &resp); err != nil {
			return a.fail(err, exitFailed)
		}
		progressed := false
		for _, t := range resp.Run.Tasks {
			for {
				data, next, _, err := c.fetchLog(runID, t.ID, offsets[t.ID])
				if err != nil {
					return a.fail(err, exitFailed)
				}
				if next <= offsets[t.ID] {
					break
				}
				offsets[t.ID] = next
				progressed = true
				buf := append(partial[t.ID], data...)
				for {
					i := bytes.IndexByte(buf, '\n')
					if i < 0 {
						break
					}
					fmt.Fprintf(a.stdout, "[%s] %s\n", t.ID, bytes.TrimRight(buf[:i], "\r"))
					buf = buf[i+1:]
				}
				partial[t.ID] = buf
			}
		}
		finished := store.RunFinished(resp.Run.Status)
		if (finished || !follow) && !progressed {
			for _, t := range resp.Run.Tasks {
				if len(partial[t.ID]) > 0 {
					fmt.Fprintf(a.stdout, "[%s] %s\n", t.ID, partial[t.ID])
				}
			}
			return exitOK
		}
		if !progressed {
			time.Sleep(300 * time.Millisecond)
		}
	}
}
