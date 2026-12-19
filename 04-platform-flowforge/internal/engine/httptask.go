package engine

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"flowforge/internal/i18n"
	"flowforge/internal/workflow"
)

const (
	httpBodyLogBytes = 64 << 10 // 响应体写入日志的上限
	httpBodyMaxBytes = 1 << 20  // 响应体最多读取的字节数
	httpMaxRedirects = 5
)

type httpSpec struct {
	method  string
	url     string
	headers map[string]string
	body    string
	expect  []int
	timeout time.Duration
}

// newHTTPClient 创建 http 任务共用的客户端。
func newHTTPClient() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConnsPerHost = 4
	transport.ResponseHeaderTimeout = 0 // 由每个任务自己的超时控制
	return &http.Client{
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= httpMaxRedirects {
				return errors.New("too many redirects")
			}
			return nil
		},
	}
}

// runHTTP 执行一次 HTTP 请求。返回状态码、output（响应体最后一个非空行）和错误。
func runHTTP(ctx context.Context, client *http.Client, spec httpSpec, log LogSink) (status int, output string, taskErr *i18n.Error) {
	if err := workflow.CheckURL(spec.url); err != nil {
		return 0, "", i18n.E("http_bad_url", "url", clipText(spec.url, 200))
	}
	var body io.Reader
	if spec.body != "" {
		body = strings.NewReader(spec.body)
	}
	req, err := http.NewRequestWithContext(ctx, spec.method, spec.url, body)
	if err != nil {
		return 0, "", i18n.E("http_bad_url", "url", clipText(spec.url, 200))
	}
	req.Header.Set("User-Agent", "FlowForge")
	for k, v := range spec.headers {
		if strings.ContainsAny(v, "\r\n") {
			return 0, "", i18n.E("http_bad_header", "name", k)
		}
		if strings.EqualFold(k, "Host") {
			req.Host = v
			continue
		}
		req.Header.Set(k, v)
	}
	fmt.Fprintf(log, "> %s %s\n", spec.method, redactURL(spec.url))
	started := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return 0, "", nil // 调用方根据 ctx 判断是超时还是取消
		}
		return 0, "", i18n.E("http_request_failed", "detail", clipText(err.Error(), 300))
	}
	defer resp.Body.Close()
	data, readErr := io.ReadAll(io.LimitReader(resp.Body, httpBodyMaxBytes))
	fmt.Fprintf(log, "< %s (%d ms, %d bytes)\n", resp.Status, time.Since(started).Milliseconds(), len(data))
	shown := data
	if len(shown) > httpBodyLogBytes {
		shown = shown[:httpBodyLogBytes]
	}
	if len(shown) > 0 {
		log.Write(shown)
		if shown[len(shown)-1] != '\n' {
			log.Write([]byte("\n"))
		}
	}
	if readErr != nil && ctx.Err() == nil {
		return resp.StatusCode, "", i18n.E("http_request_failed", "detail", clipText(readErr.Error(), 300))
	}
	var tracker lastLine
	tracker.Write(data)
	output = tracker.Value()
	if !statusExpected(resp.StatusCode, spec.expect) {
		expected := "2xx"
		if len(spec.expect) > 0 {
			parts := make([]string, len(spec.expect))
			for i, c := range spec.expect {
				parts[i] = fmt.Sprint(c)
			}
			expected = strings.Join(parts, ", ")
		}
		return resp.StatusCode, output, i18n.E("http_unexpected_status", "status", fmt.Sprint(resp.StatusCode), "expected", expected)
	}
	return resp.StatusCode, output, nil
}

func statusExpected(code int, expect []int) bool {
	if len(expect) == 0 {
		return code >= 200 && code <= 299
	}
	for _, c := range expect {
		if c == code {
			return true
		}
	}
	return false
}

// redactURL 去掉 URL 中的用户名口令，避免凭据进入日志。
func redactURL(raw string) string {
	scheme, rest, ok := strings.Cut(raw, "://")
	if !ok {
		return raw
	}
	hostEnd := strings.IndexAny(rest, "/?#")
	if hostEnd < 0 {
		hostEnd = len(rest)
	}
	if at := strings.LastIndexByte(rest[:hostEnd], '@'); at >= 0 {
		return scheme + "://***@" + rest[at+1:]
	}
	return raw
}

func clipText(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return strings.ToValidUTF8(s[:n], "") + "…"
}
