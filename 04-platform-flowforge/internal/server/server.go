// Package server 提供 REST API、SSE 事件流和内嵌的网页界面。
//
// 安全模型：除健康检查和静态界面外的所有接口都需要 Bearer 令牌（常数时间比较，失败有限流）；
// 校验 Host 头以阻止 DNS 重绑定；请求体有大小上限；所有 id 都经过白名单校验，不会被拼进任意路径；
// 界面由严格的 CSP 保护。访问日志只记录方法、路径、状态码等，不记录查询串、请求头和令牌。
package server

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"flowforge/internal/engine"
	"flowforge/internal/i18n"
	"flowforge/internal/scheduler"
	"flowforge/internal/store"
	"flowforge/internal/workflow"
)

const (
	maxBodyBytes       = 1 << 20
	defaultAuthLimit   = 20 // 每个来源地址每分钟允许的令牌错误次数
	defaultMaxStreams  = 64
	bodyReadTimeout    = 15 * time.Second
	ssePingInterval    = 15 * time.Second
	logPollInterval    = 200 * time.Millisecond
	logChunkBytes      = 64 << 10
	maxLogRangeBytes   = 4 << 20
	defaultRunsPerPage = 50
	maxRunsPerPage     = 200
)

// Config 是 HTTP 服务的配置。
type Config struct {
	Token        string    // 访问令牌，必填
	AllowedHosts []string  // 额外允许的 Host（域名）；IP 字面量和 localhost 始终允许
	AccessLog    io.Writer // 访问日志输出，nil 表示不记录
	ErrorLog     io.Writer // 内部错误输出
	Version      string
	Lang         i18n.Lang // 请求没有指定语言时使用
	AuthLimit    int       // 每分钟每个地址允许的令牌错误次数
	MaxStreams   int       // SSE 并发连接上限
}

// Server 是 HTTP 服务。
type Server struct {
	cfg       Config
	reg       *workflow.Registry
	store     *store.Store
	mgr       *engine.Manager
	sched     *scheduler.Scheduler
	started   time.Time
	tokenHash [32]byte
	routes    []route
	static    map[string]staticFile
	streams   atomic.Int64
	stop      chan struct{}
	stopOnce  sync.Once

	authMu       sync.Mutex
	authFailures map[string][]time.Time
}

// New 创建服务。
func New(cfg Config, reg *workflow.Registry, st *store.Store, mgr *engine.Manager, sched *scheduler.Scheduler) *Server {
	if cfg.AuthLimit <= 0 {
		cfg.AuthLimit = defaultAuthLimit
	}
	if cfg.MaxStreams <= 0 {
		cfg.MaxStreams = defaultMaxStreams
	}
	if cfg.ErrorLog == nil {
		cfg.ErrorLog = io.Discard
	}
	s := &Server{
		cfg: cfg, reg: reg, store: st, mgr: mgr, sched: sched,
		started:      time.Now(),
		tokenHash:    sha256.Sum256([]byte(cfg.Token)),
		stop:         make(chan struct{}),
		authFailures: map[string][]time.Time{},
	}
	s.static = loadStatic()
	s.registerRoutes()
	return s
}

// Stop 结束所有事件流（优雅停机的第一步）。
func (s *Server) Stop() { s.stopOnce.Do(func() { close(s.stop) }) }

type handlerFunc func(w http.ResponseWriter, r *http.Request, p params)

type params map[string]string

type route struct {
	method   string
	segments []string // 以 ":" 开头的是路径参数
	public   bool
	handler  handlerFunc
}

func (s *Server) handle(method, pattern string, h handlerFunc) {
	s.routes = append(s.routes, route{method: method, segments: splitPath(pattern), handler: h})
}

func splitPath(p string) []string {
	p = strings.Trim(p, "/")
	if p == "" {
		return nil
	}
	return strings.Split(p, "/")
}

func (s *Server) registerRoutes() {
	s.routes = append(s.routes, route{method: "GET", segments: splitPath("/api/health"), public: true, handler: s.handleHealth})
	s.handle("GET", "/api/version", s.handleVersion)
	s.handle("GET", "/api/stats", s.handleStats)
	s.handle("GET", "/api/events", s.handleEvents)
	s.handle("GET", "/api/workflows", s.handleWorkflows)
	s.handle("POST", "/api/workflows/validate", s.handleValidate)
	s.handle("GET", "/api/workflows/:id", s.handleWorkflow)
	s.handle("POST", "/api/workflows/:id/pause", s.handlePause)
	s.handle("POST", "/api/workflows/:id/resume", s.handleResume)
	s.handle("POST", "/api/workflows/:id/trigger", s.handleTrigger)
	s.handle("GET", "/api/runs", s.handleRuns)
	s.handle("GET", "/api/runs/:id", s.handleRun)
	s.handle("POST", "/api/runs/:id/cancel", s.handleCancel)
	s.handle("POST", "/api/runs/:id/retry", s.handleRetry)
	s.handle("GET", "/api/runs/:id/tasks/:task/log", s.handleLog)
	s.handle("GET", "/api/runs/:id/tasks/:task/log/stream", s.handleLogStream)
}

// match 找到路径对应的路由；allowed 是该路径支持的全部方法（用于 405 和 OPTIONS）。
func (s *Server) match(method, path string) (rt *route, p params, allowed []string) {
	segs := splitPath(path)
	for i := range s.routes {
		r := &s.routes[i]
		if len(r.segments) != len(segs) {
			continue
		}
		vals := params{}
		ok := true
		for j, seg := range r.segments {
			if strings.HasPrefix(seg, ":") {
				if segs[j] == "" { // “/api/workflows//trigger” 这样的空段不算路径参数
					ok = false
					break
				}
				vals[seg[1:]] = segs[j]
			} else if seg != segs[j] {
				ok = false
				break
			}
		}
		if !ok {
			continue
		}
		allowed = append(allowed, r.method)
		if rt == nil && (r.method == method || (method == "HEAD" && r.method == "GET")) {
			rt, p = r, vals
		}
	}
	return rt, p, allowed
}

// statusWriter 记录状态码和字节数，供访问日志使用。
type statusWriter struct {
	http.ResponseWriter
	status int
	bytes  int64
}

func (w *statusWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	n, err := w.ResponseWriter.Write(p)
	w.bytes += int64(n)
	return n, err
}

// Unwrap 让 http.ResponseController 能找到底层的 Flusher / 截止时间控制。
func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// Handler 返回完整的 HTTP 处理链。
func (s *Server) Handler() http.Handler {
	return http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		w := &statusWriter{ResponseWriter: rw}
		start := time.Now()
		defer func() {
			if rec := recover(); rec != nil {
				if rec == http.ErrAbortHandler {
					panic(rec)
				}
				fmt.Fprintf(s.cfg.ErrorLog, "panic: %v\n%s\n", rec, debug.Stack())
				if w.status == 0 {
					s.fail(w, r, i18n.E("internal"))
				}
			}
			s.accessLog(r, w, start)
		}()
		s.serve(w, r)
	})
}

func (s *Server) accessLog(r *http.Request, w *statusWriter, start time.Time) {
	if s.cfg.AccessLog == nil {
		return
	}
	path := r.URL.Path // 不含查询串
	if len(path) > 200 {
		path = path[:200] + "…"
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	line, _ := json.Marshal(struct {
		Time   string `json:"time"`
		Method string `json:"method"`
		Path   string `json:"path"`
		Status int    `json:"status"`
		Bytes  int64  `json:"bytes"`
		Ms     int64  `json:"ms"`
		Remote string `json:"remote"`
	}{start.UTC().Format(time.RFC3339), clipMethod(r.Method), path, w.status, w.bytes, time.Since(start).Milliseconds(), host})
	s.cfg.AccessLog.Write(append(line, '\n'))
}

func clipMethod(m string) string {
	if len(m) > 16 {
		return m[:16]
	}
	return m
}

func (s *Server) lang(r *http.Request) i18n.Lang {
	return i18n.FromAcceptLanguage(r.Header.Get("Accept-Language"), s.cfg.Lang)
}

func (s *Server) serve(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Content-Security-Policy", "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'")

	if !s.hostAllowed(r.Host) {
		s.fail(w, r, i18n.E("forbidden_host"))
		return
	}
	path := r.URL.Path
	if path != "/api" && !strings.HasPrefix(path, "/api/") {
		s.serveStatic(w, r)
		return
	}
	h.Set("Cache-Control", "no-store")
	rt, p, allowed := s.match(r.Method, path)
	if len(allowed) == 0 {
		s.fail(w, r, i18n.E("not_found"))
		return
	}
	allow := strings.Join(withHead(allowed), ", ")
	if r.Method == http.MethodOptions {
		// 不提供任何 CORS 头：跨站页面无法调用接口
		h.Set("Allow", allow+", OPTIONS")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if rt == nil {
		h.Set("Allow", allow+", OPTIONS")
		s.fail(w, r, i18n.E("method_not_allowed"))
		return
	}
	if !rt.public {
		if err := s.authenticate(r); err != nil {
			if err.Code == "unauthorized" {
				h.Set("WWW-Authenticate", `Bearer realm="flowforge"`)
			}
			s.fail(w, r, err)
			return
		}
	}
	rt.handler(w, r, p)
}

func withHead(methods []string) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, m := range methods {
		if !seen[m] {
			seen[m] = true
			out = append(out, m)
			if m == "GET" {
				out = append(out, "HEAD")
			}
		}
	}
	return out
}

// hostAllowed 校验 Host 头：只接受 IP 字面量、localhost 和显式配置的域名。
// DNS 重绑定攻击必须借助攻击者控制的域名，因此会被这里拦下。
func (s *Server) hostAllowed(hostport string) bool {
	host := hostport
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		host = h
	}
	host = strings.TrimSuffix(strings.TrimPrefix(host, "["), "]")
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if host == "" {
		return false
	}
	if host == "localhost" || net.ParseIP(host) != nil {
		return true
	}
	for _, allowed := range s.cfg.AllowedHosts {
		if strings.EqualFold(strings.TrimSpace(allowed), host) {
			return true
		}
	}
	return false
}

// authenticate 校验 Bearer 令牌。比较的是两个 SHA-256 摘要，耗时与令牌内容和长度无关。
func (s *Server) authenticate(r *http.Request) *i18n.Error {
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		ip = r.RemoteAddr
	}
	if s.authBlocked(ip) {
		return i18n.E("too_many_attempts")
	}
	header := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if len(header) < len(prefix) || !strings.EqualFold(header[:len(prefix)], prefix) {
		return i18n.E("unauthorized")
	}
	got := sha256.Sum256([]byte(strings.TrimSpace(header[len(prefix):])))
	if subtle.ConstantTimeCompare(got[:], s.tokenHash[:]) != 1 {
		s.authFailed(ip)
		return i18n.E("unauthorized")
	}
	return nil
}

func (s *Server) authBlocked(ip string) bool {
	s.authMu.Lock()
	defer s.authMu.Unlock()
	cutoff := time.Now().Add(-time.Minute)
	list := s.authFailures[ip]
	i := 0
	for i < len(list) && list[i].Before(cutoff) {
		i++
	}
	list = list[i:]
	if len(list) == 0 {
		delete(s.authFailures, ip)
		return false
	}
	s.authFailures[ip] = list
	return len(list) >= s.cfg.AuthLimit
}

func (s *Server) authFailed(ip string) {
	s.authMu.Lock()
	defer s.authMu.Unlock()
	if len(s.authFailures) > 10000 { // 防止伪造大量来源地址撑爆内存
		s.authFailures = map[string][]time.Time{}
	}
	s.authFailures[ip] = append(s.authFailures[ip], time.Now())
}

var statusByCode = map[string]int{
	"unauthorized":           http.StatusUnauthorized,
	"too_many_attempts":      http.StatusTooManyRequests,
	"forbidden_host":         http.StatusForbidden,
	"not_found":              http.StatusNotFound,
	"workflow_not_found":     http.StatusNotFound,
	"run_not_found":          http.StatusNotFound,
	"task_not_found":         http.StatusNotFound,
	"method_not_allowed":     http.StatusMethodNotAllowed,
	"body_too_large":         http.StatusRequestEntityTooLarge,
	"unsupported_media_type": http.StatusUnsupportedMediaType,
	"run_skipped":            http.StatusConflict,
	"run_not_active":         http.StatusConflict,
	"run_still_active":       http.StatusConflict,
	"run_nothing_to_retry":   http.StatusConflict,
	"run_definition_missing": http.StatusConflict,
	"queue_full":             http.StatusTooManyRequests,
	"too_many_streams":       http.StatusTooManyRequests,
	"shutting_down":          http.StatusServiceUnavailable,
	"storage_error":          http.StatusInternalServerError,
	"internal":               http.StatusInternalServerError,
}

// fail 输出本地化的错误响应：{"error": 文案, "code": 稳定的错误码}。
func (s *Server) fail(w http.ResponseWriter, r *http.Request, err error) {
	code := i18n.Code(err)
	status, ok := statusByCode[code]
	if !ok {
		status = http.StatusBadRequest
	}
	body := map[string]any{"code": code}
	if e, isLocal := err.(*i18n.Error); isLocal {
		if code == "storage_error" || code == "internal" {
			// 细节（文件路径等）只写入服务端日志
			fmt.Fprintf(s.cfg.ErrorLog, "error: %s %s: %v\n", r.Method, r.URL.Path, err)
			e = i18n.E(code, "detail", "")
		}
		body["error"] = e.Localize(s.lang(r))
	} else {
		fmt.Fprintf(s.cfg.ErrorLog, "error: %s %s: %v\n", r.Method, r.URL.Path, err)
		body["code"] = "internal"
		body["error"] = i18n.E("internal").Localize(s.lang(r))
	}
	writeJSON(w, status, body)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		status = http.StatusInternalServerError
		data = []byte(`{"code":"internal","error":"internal error"}`)
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	w.Write(append(data, '\n'))
}

// readBody 读取 JSON 请求体（可为空），带大小上限与读取超时。
func (s *Server) readBody(w http.ResponseWriter, r *http.Request) ([]byte, *i18n.Error) {
	if r.ContentLength > maxBodyBytes {
		return nil, i18n.E("body_too_large", "max", "1 MB")
	}
	rc := http.NewResponseController(w)
	rc.SetReadDeadline(time.Now().Add(bodyReadTimeout))
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	rc.SetReadDeadline(time.Time{})
	if err != nil {
		var tooLarge *http.MaxBytesError
		if asMaxBytes(err, &tooLarge) {
			return nil, i18n.E("body_too_large", "max", "1 MB")
		}
		return nil, i18n.E("bad_body")
	}
	if len(data) > 0 {
		ct := strings.ToLower(strings.TrimSpace(strings.SplitN(r.Header.Get("Content-Type"), ";", 2)[0]))
		if ct != "application/json" {
			return nil, i18n.E("unsupported_media_type")
		}
	}
	return data, nil
}

func asMaxBytes(err error, target **http.MaxBytesError) bool {
	for err != nil {
		if e, ok := err.(*http.MaxBytesError); ok {
			*target = e
			return true
		}
		u, ok := err.(interface{ Unwrap() error })
		if !ok {
			return false
		}
		err = u.Unwrap()
	}
	return false
}

// HTTPServer 用安全的超时参数包装 Handler。
func (s *Server) HTTPServer() *http.Server {
	return &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
		ErrorLog:          nil,
		BaseContext:       func(net.Listener) context.Context { return context.Background() },
	}
}
