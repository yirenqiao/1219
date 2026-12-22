/* Playground 的 HTTP 服务器：单线程 poll 事件循环 + 每次执行 fork 一个受 rlimit 约束的沙箱子进程。
 * 父进程从不解析或执行用户代码，因此恶意程序最多只能弄坏自己的子进程。 */
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <strings.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

#include "lumen.h"

#if defined(__SANITIZE_ADDRESS__)
#define LUMEN_SANITIZED 1
#elif defined(__has_feature)
#if __has_feature(address_sanitizer)
#define LUMEN_SANITIZED 1
#endif
#endif

#define MAX_CONNS 512
#define MAX_HEADER 8192
#define MAX_BODY (256 * 1024)
#define MAX_CHILD_OUT (4 * 1024 * 1024)
#define READ_TIMEOUT_MS 10000
#define WRITE_TIMEOUT_MS 10000
#define QUEUE_TIMEOUT_MS 30000
#define CHILD_GRACE_MS 2500

enum { ST_FREE, ST_READING, ST_QUEUED, ST_RUNNING, ST_WRITING };
enum { ACT_RUN, ACT_FORMAT, ACT_DISASM, ACT_CHECK };

typedef struct {
    int state;
    int fd;
    char *req;
    size_t req_len, req_cap;
    size_t body_off, content_len;
    bool header_done;
    char *resp;
    size_t resp_len, resp_off;
    double deadline;
    int action;
    Lang lang;
    pid_t child;
    int pipe_fd;
    StrBuf child_out;
    bool head_only;
} Conn;

static Conn conns[MAX_CONNS];
static int listen_fd = -1;
static volatile sig_atomic_t stop_flag;
static int running_children;
static int max_children = 8;

static void on_signal(int sig) {
    (void)sig;
    stop_flag = 1;
}

static void set_nonblock(int fd) {
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl >= 0) fcntl(fd, F_SETFL, fl | O_NONBLOCK);
    int fdfl = fcntl(fd, F_GETFD, 0);
    if (fdfl >= 0) fcntl(fd, F_SETFD, fdfl | FD_CLOEXEC);
}

static void conn_close(Conn *c) {
    if (c->state == ST_FREE) return;
    if (c->child > 0) {
        kill(c->child, SIGKILL);
        waitpid(c->child, NULL, 0);
        running_children--;
        c->child = 0;
    }
    if (c->pipe_fd >= 0) close(c->pipe_fd);
    if (c->fd >= 0) close(c->fd);
    free(c->req);
    free(c->resp);
    sb_free(&c->child_out);
    memset(c, 0, sizeof *c);
    c->fd = c->pipe_fd = -1;
    c->state = ST_FREE;
}

/* 构造完整的 HTTP 响应（带安全相关的响应头）并进入写状态 */
static void respond(Conn *c, int status, const char *mime, const char *body, size_t len) {
    const char *reason = status == 200 ? "OK" : status == 400 ? "Bad Request" : status == 403 ? "Forbidden" :
                         status == 404 ? "Not Found" : status == 405 ? "Method Not Allowed" :
                         status == 408 ? "Request Timeout" : status == 413 ? "Payload Too Large" :
                         status == 431 ? "Request Header Fields Too Large" : status == 503 ? "Service Unavailable" : "Error";
    StrBuf sb;
    sb_init(&sb);
    sb_printf(&sb,
              "HTTP/1.1 %d %s\r\n"
              "Content-Type: %s\r\n"
              "Content-Length: %zu\r\n"
              "Connection: close\r\n"
              "Cache-Control: no-store\r\n"
              "X-Content-Type-Options: nosniff\r\n"
              "X-Frame-Options: DENY\r\n"
              "Referrer-Policy: no-referrer\r\n"
              "Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
              "img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'\r\n"
              "\r\n",
              status, reason, mime, len);
    if (!c->head_only) sb_append(&sb, body, len);
    free(c->resp);
    c->resp = sb.data;
    c->resp_len = sb.len;
    c->resp_off = 0;
    c->state = ST_WRITING;
    c->deadline = now_ms() + WRITE_TIMEOUT_MS;
}

static void respond_error(Conn *c, int status, MsgId msg) {
    StrBuf sb;
    sb_init(&sb);
    const char *text = tr_lang(msg, c->lang);
    sb_puts(&sb, "{\"ok\":false,\"output\":\"\",\"diagnostics\":[],\"error\":{\"code\":\"HTTP\",\"message\":");
    sb_json_str(&sb, text, strlen(text));
    sb_puts(&sb, ",\"trace\":\"\"}}");
    respond(c, status, "application/json; charset=utf-8", sb.data, sb.len);
    sb_free(&sb);
}

/* ---------- 子进程：真正执行用户代码 ---------- */

static void child_limits(void) {
    struct rlimit rl;
    rl.rlim_cur = 5;
    rl.rlim_max = 6;
    setrlimit(RLIMIT_CPU, &rl);
#ifndef LUMEN_SANITIZED
    /* 地址空间上限；Sanitizer 构建需要巨大的虚拟地址空间，所以跳过 */
    rl.rlim_cur = rl.rlim_max = (rlim_t)768 * 1024 * 1024;
    setrlimit(RLIMIT_AS, &rl);
#endif
    rl.rlim_cur = rl.rlim_max = 0;
    setrlimit(RLIMIT_FSIZE, &rl);
    setrlimit(RLIMIT_CORE, &rl);
#ifdef RLIMIT_NPROC
    setrlimit(RLIMIT_NPROC, &rl);
#endif
    rl.rlim_cur = rl.rlim_max = 32;
    setrlimit(RLIMIT_NOFILE, &rl);
}

static void write_all(int fd, const char *p, size_t n) {
    while (n > 0) {
        ssize_t w = write(fd, p, n);
        if (w < 0) {
            if (errno == EINTR) continue;
            return;
        }
        p += w;
        n -= (size_t)w;
    }
}

static void child_main(int action, Lang lang, const char *code, size_t len, int out_fd) {
    signal(SIGPIPE, SIG_DFL);
    child_limits();
    i18n_set_lang(lang);
    StrBuf js;
    sb_init(&js);
    DiagList diags;
    diag_init(&diags);
    if (action == ACT_FORMAT) {
        char *out = lumen_format(code, len, &diags);
        sb_printf(&js, "{\"ok\":%s,\"code\":", out ? "true" : "false");
        if (out) sb_json_str(&js, out, strlen(out));
        else sb_puts(&js, "null");
        sb_puts(&js, ",\"diagnostics\":");
        diag_json(&js, &diags);
        sb_putc(&js, '}');
        free(out);
    } else {
        Limits lim;
        limits_sandbox(&lim);
        double t0 = now_ms();
        vm_init(&lim, true);
        StrBuf output;
        sb_init(&output);
        vm.capture = &output;
        vm.gc_disabled++;
        ObjModule *mod = module_new(string_cstr("main"), string_cstr("main.lm"));
        vm_push(OBJ_VAL(mod));
        vm.gc_disabled--;
        if (action == ACT_RUN) {
            RunStatus st = vm_run_source(mod, code, len, &diags, false, NULL);
            sb_printf(&js, "{\"ok\":%s,\"output\":", st == RUN_OK ? "true" : "false");
            sb_json_str(&js, output.data ? output.data : "", output.len);
            sb_puts(&js, ",\"diagnostics\":");
            diag_json(&js, &diags);
            sb_puts(&js, ",\"error\":");
            if (st == RUN_RUNTIME_ERROR) {
                StrBuf text;
                sb_init(&text);
                vm_error_text(&text);
                sb_printf(&js, "{\"code\":\"%s\",\"limit\":%s,\"message\":", vm_error_code(), vm.fatal ? "true" : "false");
                sb_json_str(&js, text.data ? text.data : "", text.len);
                /* 第一个调用栈帧的行号，供界面标记 */
                int line = 0;
                const char *at = text.data ? strstr(text.data, "(main.lm:") : NULL;
                if (at) line = atoi(at + 9);
                sb_printf(&js, ",\"line\":%d}", line);
                sb_free(&text);
            } else {
                sb_puts(&js, "null");
            }
            sb_printf(&js, ",\"stats\":{\"instructions\":%lld,\"heapBytes\":%zu,\"gcRuns\":%zu,\"ms\":%.1f}}",
                      (long long)vm.instr_count, vm.bytes_allocated, vm.gc_runs, now_ms() - t0);
        } else {
            vm.gc_disabled++;
            ObjFunction *fn = lumen_compile(code, len, mod, &diags, false, NULL);
            sb_printf(&js, "{\"ok\":%s,\"listing\":", fn ? "true" : "false");
            if (fn && action == ACT_DISASM) {
                StrBuf listing;
                sb_init(&listing);
                disassemble(&listing, fn);
                sb_json_str(&js, listing.data ? listing.data : "", listing.len);
                sb_free(&listing);
            } else {
                sb_puts(&js, "\"\"");
            }
            sb_puts(&js, ",\"diagnostics\":");
            diag_json(&js, &diags);
            sb_putc(&js, '}');
        }
    }
    write_all(out_fd, js.data, js.len);
    _exit(0);
}

static bool start_child(Conn *c) {
    int fds[2];
    if (pipe(fds) != 0) return false;
    pid_t pid = fork();
    if (pid < 0) {
        close(fds[0]);
        close(fds[1]);
        return false;
    }
    if (pid == 0) {
        /* 子进程：关掉除管道写端以外的所有连接 */
        close(fds[0]);
        if (listen_fd >= 0) close(listen_fd);
        for (int i = 0; i < MAX_CONNS; i++) {
            if (conns[i].state == ST_FREE) continue;
            if (conns[i].fd >= 0) close(conns[i].fd);
            if (conns[i].pipe_fd >= 0) close(conns[i].pipe_fd);
        }
        child_main(c->action, c->lang, c->req + c->body_off, c->content_len, fds[1]);
        _exit(0);
    }
    close(fds[1]);
    set_nonblock(fds[0]);
    c->pipe_fd = fds[0];
    c->child = pid;
    c->state = ST_RUNNING;
    Limits lim;
    limits_sandbox(&lim);
    c->deadline = now_ms() + lim.timeout_ms + CHILD_GRACE_MS;
    running_children++;
    return true;
}

/* 子进程结束（或被杀）后，把结果转成 HTTP 响应 */
static void finish_child(Conn *c, bool timed_out) {
    int status = 0;
    if (c->child > 0) {
        if (timed_out) kill(c->child, SIGKILL);
        waitpid(c->child, &status, 0);
        c->child = 0;
        running_children--;
    }
    if (c->pipe_fd >= 0) {
        close(c->pipe_fd);
        c->pipe_fd = -1;
    }
    bool ok = !timed_out && WIFEXITED(status) && WEXITSTATUS(status) == 0 && c->child_out.len > 1 &&
              c->child_out.data[c->child_out.len - 1] == '}';
    if (ok) {
        respond(c, 200, "application/json; charset=utf-8", c->child_out.data, c->child_out.len);
    } else {
        /* 超时被杀，或触发 rlimit 而异常结束：由父进程给出本地化的限制错误 */
        Limits lim;
        limits_sandbox(&lim);
        bool cpu = timed_out || (WIFSIGNALED(status) && (WTERMSIG(status) == SIGXCPU || WTERMSIG(status) == SIGKILL));
        StrBuf sb, msg;
        sb_init(&sb);
        sb_init(&msg);
        Lang saved = i18n_lang();
        i18n_set_lang(c->lang);
        char *m = cpu ? trf(E0405, istr(lim.timeout_ms)) : xstrdup(tr(API_CRASH));
        sb_printf(&msg, "%s[%s]: %s\n", tr(LBL_ERROR), cpu ? "E0405" : "E0403", m);
        free(m);
        i18n_set_lang(saved);
        sb_printf(&sb, "{\"ok\":false,\"output\":\"\",\"diagnostics\":[],\"error\":{\"code\":\"%s\",\"limit\":true,\"message\":", cpu ? "E0405" : "E0403");
        sb_json_str(&sb, msg.data, msg.len);
        sb_puts(&sb, ",\"line\":0},\"stats\":null}");
        respond(c, 200, "application/json; charset=utf-8", sb.data, sb.len);
        sb_free(&sb);
        sb_free(&msg);
    }
    sb_free(&c->child_out);
}

/* ---------- 请求解析 ---------- */

/* 在请求头中查找某个头的值（大小写不敏感）；返回值指向请求缓冲区内部 */
static const char *find_header(const char *req, size_t header_len, const char *name, size_t *vlen) {
    size_t nlen = strlen(name);
    const char *p = memchr(req, '\n', header_len);
    const char *end = req + header_len;
    while (p && p + 1 < end) {
        p++;
        if ((size_t)(end - p) > nlen && strncasecmp(p, name, nlen) == 0 && p[nlen] == ':') {
            const char *v = p + nlen + 1;
            while (v < end && (*v == ' ' || *v == '\t')) v++;
            const char *e = v;
            while (e < end && *e != '\r' && *e != '\n') e++;
            *vlen = (size_t)(e - v);
            return v;
        }
        p = memchr(p, '\n', (size_t)(end - p));
    }
    return NULL;
}

static void handle_request(Conn *c) {
    char *req = c->req;
    size_t hlen = c->body_off;
    char method[8] = {0}, path[256] = {0};
    /* 请求行：METHOD SP PATH SP VERSION */
    size_t i = 0, k = 0;
    while (i < hlen && req[i] != ' ' && k < sizeof method - 1) method[k++] = req[i++];
    if (i >= hlen || req[i] != ' ') {
        respond_error(c, 400, API_BAD_REQUEST);
        return;
    }
    i++;
    k = 0;
    while (i < hlen && req[i] != ' ' && req[i] != '\r' && req[i] != '\n' && k < sizeof path - 1) path[k++] = req[i++];
    if (i >= hlen || req[i] != ' ' || path[0] != '/') {
        respond_error(c, 400, API_BAD_REQUEST);
        return;
    }
    /* 查询串里的 lang 决定诊断语言 */
    char *q = strchr(path, '?');
    if (q) {
        *q++ = '\0';
        char *lp = strstr(q, "lang=");
        Lang l;
        if (lp && (lp == q || lp[-1] == '&')) {
            char lv[3] = {lp[5], lp[5] ? lp[6] : '\0', '\0'};
            if (i18n_parse_lang(lv, &l)) c->lang = l;
        }
    }
    bool is_get = strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0;
    c->head_only = strcmp(method, "HEAD") == 0;
    if (is_get) {
        const char *p = strcmp(path, "/") == 0 ? "/index.html" : path;
        size_t len = 0;
        const char *mime = NULL;
        const char *data = web_asset(p, &len, &mime);
        if (!data) {
            respond_error(c, 404, API_NOT_FOUND);
            return;
        }
        respond(c, 200, mime, data, len);
        return;
    }
    if (strcmp(method, "POST") != 0) {
        respond_error(c, 405, API_BAD_REQUEST);
        return;
    }
    /* 拒绝跨站请求：Origin 存在时必须与 Host 一致 */
    size_t olen = 0, host_len = 0;
    const char *origin = find_header(req, hlen, "Origin", &olen);
    const char *host = find_header(req, hlen, "Host", &host_len);
    if (origin) {
        const char *oh = origin;
        size_t ol = olen;
        if (ol > 7 && strncmp(oh, "http://", 7) == 0) {
            oh += 7;
            ol -= 7;
        } else if (ol > 8 && strncmp(oh, "https://", 8) == 0) {
            oh += 8;
            ol -= 8;
        }
        if (!host || ol != host_len || memcmp(oh, host, ol) != 0) {
            respond_error(c, 403, API_BAD_REQUEST);
            return;
        }
    }
    if (strcmp(path, "/api/run") == 0) c->action = ACT_RUN;
    else if (strcmp(path, "/api/format") == 0) c->action = ACT_FORMAT;
    else if (strcmp(path, "/api/disasm") == 0) c->action = ACT_DISASM;
    else if (strcmp(path, "/api/check") == 0) c->action = ACT_CHECK;
    else {
        respond_error(c, 404, API_NOT_FOUND);
        return;
    }
    c->state = ST_QUEUED;
    c->deadline = now_ms() + QUEUE_TIMEOUT_MS;
}

static void on_readable(Conn *c) {
    for (;;) {
        if (c->req_len + 4096 > c->req_cap) {
            c->req_cap = c->req_cap ? c->req_cap * 2 : 8192;
            c->req = xrealloc(c->req, c->req_cap + 1);
        }
        ssize_t n = read(c->fd, c->req + c->req_len, c->req_cap - c->req_len);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) break;
            conn_close(c);
            return;
        }
        if (n == 0) {
            /* 对端在请求完成之前关闭 */
            conn_close(c);
            return;
        }
        c->req_len += (size_t)n;
        if (!c->header_done) {
            c->req[c->req_len] = '\0';
            char *end = NULL;
            for (size_t i = 0; i + 3 < c->req_len; i++) {
                if (c->req[i] == '\r' && c->req[i + 1] == '\n' && c->req[i + 2] == '\r' && c->req[i + 3] == '\n') {
                    end = c->req + i;
                    break;
                }
            }
            if (!end) {
                if (c->req_len > MAX_HEADER) {
                    respond_error(c, 431, API_TOO_LARGE);
                    return;
                }
                continue;
            }
            c->header_done = true;
            c->body_off = (size_t)(end - c->req) + 4;
            if (c->body_off > MAX_HEADER + 4) {
                respond_error(c, 431, API_TOO_LARGE);
                return;
            }
            size_t vlen = 0;
            const char *cl = find_header(c->req, c->body_off, "Content-Length", &vlen);
            size_t tl = 0;
            if (find_header(c->req, c->body_off, "Transfer-Encoding", &tl)) {
                respond_error(c, 400, API_BAD_REQUEST);
                return;
            }
            c->content_len = 0;
            if (cl) {
                if (vlen == 0 || vlen > 9) {
                    respond_error(c, vlen ? 413 : 400, vlen ? API_TOO_LARGE : API_BAD_REQUEST);
                    return;
                }
                size_t v = 0;
                for (size_t i = 0; i < vlen; i++) {
                    if (cl[i] < '0' || cl[i] > '9') {
                        respond_error(c, 400, API_BAD_REQUEST);
                        return;
                    }
                    v = v * 10 + (size_t)(cl[i] - '0');
                }
                if (v > MAX_BODY) {
                    respond_error(c, 413, API_TOO_LARGE);
                    return;
                }
                c->content_len = v;
            }
        }
        if (c->req_len - c->body_off >= c->content_len) {
            handle_request(c);
            return;
        }
        if (c->req_len > MAX_HEADER + MAX_BODY + 8) {
            respond_error(c, 413, API_TOO_LARGE);
            return;
        }
    }
}

static void on_writable(Conn *c) {
    while (c->resp_off < c->resp_len) {
        ssize_t n = write(c->fd, c->resp + c->resp_off, c->resp_len - c->resp_off);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) return;
            conn_close(c);
            return;
        }
        c->resp_off += (size_t)n;
    }
    conn_close(c);
}

static void on_child_readable(Conn *c) {
    char buf[16384];
    for (;;) {
        ssize_t n = read(c->pipe_fd, buf, sizeof buf);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) return;
            finish_child(c, false);
            return;
        }
        if (n == 0) {
            finish_child(c, false);
            return;
        }
        sb_append(&c->child_out, buf, (size_t)n);
        if (c->child_out.len > MAX_CHILD_OUT) {
            finish_child(c, true);
            return;
        }
    }
}

int serve_main(const char *host, int port, int workers) {
    max_children = workers;
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof addr);
    addr.sin_family = AF_INET;
    addr.sin_port = htons((uint16_t)port);
    if (strcmp(host, "localhost") == 0) host = "127.0.0.1";
    if (inet_pton(AF_INET, host, &addr.sin_addr) != 1) {
        fprintf(stderr, "lumen: ");
        char *m = trf(SERVE_BIND_FAIL, host, istr(port), "invalid IPv4 address");
        fprintf(stderr, "%s\n", m);
        free(m);
        return 2;
    }
    listen_fd = socket(AF_INET, SOCK_STREAM, 0);
    int one = 1;
    if (listen_fd >= 0) setsockopt(listen_fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    if (listen_fd < 0 || bind(listen_fd, (struct sockaddr *)&addr, sizeof addr) != 0 || listen(listen_fd, 512) != 0) {
        char *m = trf(SERVE_BIND_FAIL, host, istr(port), strerror(errno));
        fprintf(stderr, "lumen: %s\n", m);
        free(m);
        if (listen_fd >= 0) close(listen_fd);
        return 1;
    }
    set_nonblock(listen_fd);
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_signal;
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);
    for (int i = 0; i < MAX_CONNS; i++) {
        memset(&conns[i], 0, sizeof conns[i]);
        conns[i].fd = conns[i].pipe_fd = -1;
    }
    Lang server_lang = i18n_lang();
    char *m = trf(SERVE_LISTENING, host, istr(port));
    printf("%s\n", m);
    free(m);
    fflush(stdout);

    static struct pollfd pfds[MAX_CONNS * 2 + 1];
    static int owner[MAX_CONNS * 2 + 1];
    while (!stop_flag) {
        int n = 0, active = 0;
        for (int i = 0; i < MAX_CONNS; i++)
            if (conns[i].state != ST_FREE) active++;
        pfds[n].fd = listen_fd;
        pfds[n].events = active < MAX_CONNS ? POLLIN : 0;
        pfds[n].revents = 0;
        owner[n++] = -1;
        for (int i = 0; i < MAX_CONNS; i++) {
            Conn *c = &conns[i];
            if (c->state == ST_READING || c->state == ST_WRITING) {
                pfds[n].fd = c->fd;
                pfds[n].events = c->state == ST_READING ? POLLIN : POLLOUT;
                pfds[n].revents = 0;
                owner[n++] = i;
            } else if (c->state == ST_RUNNING) {
                pfds[n].fd = c->pipe_fd;
                pfds[n].events = POLLIN;
                pfds[n].revents = 0;
                owner[n++] = i;
            }
        }
        int rc = poll(pfds, (nfds_t)n, 50);
        if (rc < 0 && errno != EINTR) break;
        double now = now_ms();
        if (rc > 0) {
            for (int k = 1; k < n; k++) {
                if (!pfds[k].revents) continue;
                Conn *c = &conns[owner[k]];
                if (c->state == ST_READING && pfds[k].fd == c->fd) on_readable(c);
                else if (c->state == ST_WRITING && pfds[k].fd == c->fd) on_writable(c);
                else if (c->state == ST_RUNNING && pfds[k].fd == c->pipe_fd) on_child_readable(c);
            }
            if (pfds[0].revents & POLLIN) {
                for (;;) {
                    int fd = accept(listen_fd, NULL, NULL);
                    if (fd < 0) break;
                    Conn *slot = NULL;
                    for (int i = 0; i < MAX_CONNS; i++) {
                        if (conns[i].state == ST_FREE) {
                            slot = &conns[i];
                            break;
                        }
                    }
                    if (!slot) {
                        close(fd);
                        break;
                    }
                    set_nonblock(fd);
                    memset(slot, 0, sizeof *slot);
                    slot->fd = fd;
                    slot->pipe_fd = -1;
                    slot->state = ST_READING;
                    slot->lang = server_lang;
                    slot->deadline = now + READ_TIMEOUT_MS;
                    sb_init(&slot->child_out);
                }
            }
        }
        /* 超时处理与排队调度 */
        for (int i = 0; i < MAX_CONNS; i++) {
            Conn *c = &conns[i];
            if (c->state == ST_FREE) continue;
            if (c->state == ST_QUEUED && running_children < max_children) {
                if (!start_child(c)) respond_error(c, 503, API_BUSY);
                continue;
            }
            if (now < c->deadline) continue;
            switch (c->state) {
            case ST_READING:
                respond_error(c, 408, API_TIMEOUT);
                break;
            case ST_QUEUED:
                respond_error(c, 503, API_BUSY);
                break;
            case ST_RUNNING:
                finish_child(c, true);
                break;
            case ST_WRITING:
                conn_close(c);
                break;
            default:
                break;
            }
        }
    }
    for (int i = 0; i < MAX_CONNS; i++) conn_close(&conns[i]);
    close(listen_fd);
    listen_fd = -1;
    printf("%s\n", tr(SERVE_STOPPED));
    return 0;
}
