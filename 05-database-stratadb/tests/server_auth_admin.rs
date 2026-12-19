//! 鉴权矩阵（每条命令、每个管理接口）、管理接口的功能与防护、监听地址的安全默认值。

mod common;
use common::*;
use stratadb::server::commands::{COMMANDS, FLAG_NOAUTH};
use stratadb::server::resp::Reply;
use stratadb::util::codec::base64_encode;
use stratadb::util::json::Json;

const PASS: &str = "correct horse battery staple";

fn pass_env() -> ServerOpts {
    ServerOpts { env: vec![("STRATADB_REQUIREPASS".into(), PASS.into())], ..opts(&[]) }
}

#[test]
fn every_command_requires_auth() {
    let s = Server::start_with(pass_env()).unwrap();
    let mut c = s.client();
    for spec in COMMANDS {
        // 给足参数，确保拒绝的原因是未认证而不是参数个数
        let n = spec.arity.unsigned_abs() as usize;
        let mut args: Vec<String> = vec![spec.name.to_string()];
        while args.len() < n.max(1) {
            args.push("x".into());
        }
        let argv: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        if spec.flags & FLAG_NOAUTH != 0 {
            continue;
        }
        let r = c.cmd(&argv).unwrap();
        assert_eq!(err_text(&r), "NOAUTH Authentication required.", "{} 在未认证时没有被拒绝", spec.name);
    }
    // 未认证时什么都没写进去；MULTI 也进不去
    assert_eq!(err_text(&c.cmd(&["MULTI"]).unwrap()), "NOAUTH Authentication required.");
    assert!(err_text(&c.cmd(&["HELLO"]).unwrap()).starts_with("NOAUTH"));
    assert!(err_text(&c.cmd(&["HELLO", "2"]).unwrap()).starts_with("NOAUTH"));
    // 错误的口令
    assert!(err_text(&c.cmd(&["AUTH", "wrong"]).unwrap()).starts_with("WRONGPASS"));
    assert!(err_text(&c.cmd(&["AUTH", "admin", PASS]).unwrap()).starts_with("WRONGPASS"), "只有 default 用户");
    assert!(err_text(&c.cmd(&["AUTH", ""]).unwrap()).starts_with("WRONGPASS"));
    assert!(err_text(&c.cmd(&["AUTH", &PASS[..PASS.len() - 1]]).unwrap()).starts_with("WRONGPASS"));
    assert!(err_text(&c.cmd(&["HELLO", "2", "AUTH", "default", "nope"]).unwrap()).starts_with("WRONGPASS"));
    assert_eq!(err_text(&c.cmd(&["GET", "k"]).unwrap()), "NOAUTH Authentication required.");
    // 正确的口令（两种形式 + HELLO AUTH）
    assert_eq!(c.cmd(&["AUTH", PASS]).unwrap(), Reply::ok());
    assert_eq!(c.cmd(&["SET", "k", "v"]).unwrap(), Reply::ok());
    let mut c2 = s.client();
    assert_eq!(c2.cmd(&["AUTH", "default", PASS]).unwrap(), Reply::ok());
    assert_eq!(c2.cmd(&["GET", "k"]).unwrap(), b("v"));
    let mut c3 = s.client();
    assert!(matches!(c3.cmd(&["HELLO", "2", "AUTH", "default", PASS, "SETNAME", "x"]).unwrap(), Reply::Array(_)));
    assert_eq!(c3.cmd(&["GET", "k"]).unwrap(), b("v"));
    // RESET 之后要重新认证
    assert_eq!(c3.cmd(&["RESET"]).unwrap(), Reply::Simple("RESET".into()));
    assert!(err_text(&c3.cmd(&["GET", "k"]).unwrap()).starts_with("NOAUTH"));
    // 口令不出现在 CONFIG GET、INFO、慢日志和服务端日志里
    for cmd in [vec!["CONFIG", "GET", "*"], vec!["INFO"], vec!["SLOWLOG", "GET", "100"], vec!["CLIENT", "LIST"]] {
        let mut out = String::new();
        stratadb::admin::render_reply(&c.cmd(&cmd).unwrap(), 0, &mut out);
        assert!(!out.contains(PASS), "{cmd:?} 泄露了口令");
    }
    assert!(!s.log_text().contains(PASS));
}

#[test]
fn auth_brute_force_is_rate_limited() {
    let s = Server::start_with(pass_env()).unwrap();
    let mut c = s.client();
    for i in 0..10 {
        assert!(err_text(&c.cmd(&["AUTH", &format!("guess{i}")]).unwrap()).starts_with("WRONGPASS"), "第 {i} 次");
    }
    // 之后连正确的口令也不放行（否则可以借此判断是否猜中）
    assert!(err_text(&c.cmd(&["AUTH", PASS]).unwrap()).contains("too many failed"));
    let mut c2 = s.client();
    assert!(err_text(&c2.cmd(&["AUTH", PASS]).unwrap()).contains("too many failed"));
    // 管理接口共用同一个限流器
    assert_eq!(http(&s.admin, "GET", "/api/overview", Some(PASS), None, &[]).status, 429);
}

#[test]
fn slowlog_redacts_auth_arguments() {
    let s = Server::start_with(ServerOpts { env: vec![("STRATADB_REQUIREPASS".into(), PASS.into())], ..opts(&["--slowlog-threshold-ms", "0"]) }).unwrap();
    let mut c = s.authed(PASS);
    c.cmd(&["SET", "a", "1"]).unwrap();
    let mut out = String::new();
    stratadb::admin::render_reply(&c.cmd(&["SLOWLOG", "GET", "100"]).unwrap(), 0, &mut out);
    assert!(out.contains("AUTH") && out.contains("(redacted)"), "{out}");
    assert!(!out.contains(PASS));
    let r = http(&s.admin, "GET", "/api/slowlog", Some(PASS), None, &[]);
    assert_eq!(r.status, 200);
    assert!(!r.text().contains(PASS));
}

#[test]
fn refuses_public_bind_without_password() {
    for args in [vec!["--bind", "0.0.0.0"], vec!["--admin-bind", "0.0.0.0"], vec!["--bind", "::"]] {
        let e = Server::start_with(opts(&args)).err().expect("没有口令时不能监听非本机地址");
        assert!(e.contains("not a loopback address"), "{e}");
    }
    // 口令太短也不行
    let e = Server::start_with(ServerOpts { env: vec![("STRATADB_REQUIREPASS".into(), "short".into())], ..opts(&["--bind", "0.0.0.0"]) }).err().unwrap();
    assert!(e.contains("at least 12 characters"), "{e}");
    // 口令不能用命令行传
    let e = Server::start_with(opts(&["--requirepass", "whatever-long-password"])).err().unwrap();
    assert!(e.contains("process list"), "{e}");
    // 有足够强的口令时可以
    let s = Server::start_with(ServerOpts { env: vec![("STRATADB_REQUIREPASS".into(), PASS.into())], ..opts(&["--bind", "0.0.0.0", "--admin-bind", "0.0.0.0"]) }).unwrap();
    let port = s.resp.rsplit(':').next().unwrap().to_string();
    let mut c = stratadb::cli::client::Client::connect(&format!("127.0.0.1:{port}"), std::time::Duration::from_secs(5)).unwrap();
    assert!(err_text(&c.cmd(&["PING"]).unwrap()).starts_with("NOAUTH"));
    // 默认只监听本机
    let d = Server::start(&[]);
    assert!(d.resp.starts_with("127.0.0.1:") && d.admin.starts_with("127.0.0.1:"));
}

const ROUTES: &[(&str, &str)] = &[
    ("GET", "/metrics"),
    ("GET", "/api/session"),
    ("GET", "/api/overview"),
    ("GET", "/api/config"),
    ("GET", "/api/keys"),
    ("GET", "/api/key?k=YQ"),
    ("PUT", "/api/key"),
    ("DELETE", "/api/key?k=YQ"),
    ("POST", "/api/console"),
    ("GET", "/api/slowlog"),
    ("POST", "/api/slowlog/reset"),
    ("GET", "/api/backups"),
    ("POST", "/api/backups"),
    ("POST", "/api/compact"),
    ("POST", "/api/flush"),
    ("POST", "/api/verify"),
];

#[test]
fn every_admin_route_requires_the_token() {
    for with_password in [false, true] {
        let s = if with_password { Server::start_with(pass_env()).unwrap() } else { Server::start(&[]) };
        let token = if with_password { PASS.to_string() } else { s.admin_token() };
        assert!(token.len() >= 12);
        if with_password {
            assert!(!s.dir.join("admin.token").exists(), "设置了口令时不应再生成令牌文件");
        } else {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(s.dir.join("admin.token")).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "令牌文件必须只有属主可读");
        }
        for (method, path) in ROUTES {
            let body = if *method == "GET" || *method == "DELETE" { None } else { Some("{}") };
            // 不带令牌
            let r = http(&s.admin, method, path, None, body, &[]);
            assert_eq!(r.status, 401, "{method} {path} 不带令牌");
            assert_eq!(r.json().get("code").unwrap().as_str(), Some("unauthorized"));
            assert_eq!(r.header("WWW-Authenticate"), Some("Bearer"));
            // 令牌放在查询串里不算数
            let sep = if path.contains('?') { '&' } else { '?' };
            let enc = token.replace(' ', "%20");
            let r = http(&s.admin, method, &format!("{path}{sep}token={enc}&access_token={enc}"), None, body, &[]);
            assert_eq!(r.status, 401, "{method} {path}：查询串里的令牌不能被接受");
            // Basic 认证、Cookie 都不算
            let r = http(&s.admin, method, path, None, body, &[("Authorization", &format!("Basic {}", base64_encode(format!("x:{token}").as_bytes()))), ("Cookie", &format!("token={token}"))]);
            assert_eq!(r.status, 401, "{method} {path}：Basic / Cookie");
        }
        // 错误的令牌（各试一次，避免触发限流）
        let r = http(&s.admin, "GET", "/api/overview", Some("wrong-token"), None, &[]);
        assert_eq!(r.status, 401);
        let r = http(&s.admin, "GET", "/api/overview", Some(&token[..token.len() - 1]), None, &[]);
        assert_eq!(r.status, 401);
        // 正确的令牌
        for (method, path) in ROUTES {
            if *method != "GET" {
                continue;
            }
            let r = http(&s.admin, method, path, Some(&token), None, &[]);
            assert!(r.status == 200 || (r.status == 404 && path.starts_with("/api/key?")), "{method} {path} → {}: {}", r.status, r.text());
        }
        // 公开的只有健康检查和静态文件
        assert_eq!(http(&s.admin, "GET", "/health", None, None, &[]).json().get("status").unwrap().as_str(), Some("ok"));
        for p in ["/", "/app.js", "/app.css", "/i18n.js"] {
            let r = http(&s.admin, "GET", p, None, None, &[]);
            assert_eq!(r.status, 200, "{p}");
            assert!(!r.text().contains(&token), "静态文件里不能有令牌");
            assert!(r.body.len() > 500);
        }
        assert_eq!(http(&s.admin, "GET", "/nope", None, None, &[]).status, 404);
        assert_eq!(http(&s.admin, "GET", "/api/nope", Some(&token), None, &[]).status, 404);
        assert_eq!(http(&s.admin, "GET", "/../etc/passwd", None, None, &[]).status, 404);
        assert_eq!(http(&s.admin, "GET", "/%2e%2e/%2e%2e/etc/passwd", None, None, &[]).status, 404);
    }
}

#[test]
fn security_headers_host_check_and_request_hardening() {
    let s = Server::start(&[]);
    let token = s.admin_token();
    let r = http(&s.admin, "GET", "/", None, None, &[]);
    let csp = r.header("Content-Security-Policy").unwrap();
    for needle in ["default-src 'none'", "script-src 'self'", "style-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"] {
        assert!(csp.contains(needle), "CSP 缺少 {needle}");
    }
    assert!(!csp.contains("unsafe"), "CSP 里不能有 unsafe-*");
    assert_eq!(r.header("X-Content-Type-Options"), Some("nosniff"));
    assert_eq!(r.header("X-Frame-Options"), Some("DENY"));
    assert_eq!(r.header("Cache-Control"), Some("no-store"));
    assert_eq!(r.header("Referrer-Policy"), Some("no-referrer"));
    assert!(r.header("Access-Control-Allow-Origin").is_none(), "不返回任何 CORS 头");
    let html = r.text();
    assert!(!html.contains("<script>") && !html.contains("style=\"") && !html.contains("onclick") && !html.contains("http://") && !html.contains("https://"), "页面里不能有内联脚本 / 样式或外部资源");
    let js = http(&s.admin, "GET", "/app.js", None, None, &[]).text();
    let code: String = js.lines().filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n");
    for banned in ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function"] {
        assert!(!code.contains(banned), "前端代码里出现了 {banned}");
    }
    let api = http(&s.admin, "GET", "/api/overview", Some(&token), None, &[]);
    assert!(api.header("Content-Type").unwrap().starts_with("application/json"));
    assert!(api.header("Access-Control-Allow-Origin").is_none());

    // Host 校验（DNS 重绑定）
    let raw = |host: &str, path: &str| {
        let req = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n");
        http_raw(&s.admin, req.as_bytes()).unwrap()
    };
    assert_eq!(raw("evil.example.com", "/api/overview").status, 403);
    assert_eq!(raw("evil.example.com", "/").status, 403);
    assert_eq!(raw("evil.example.com:80", "/health").status, 403);
    assert_eq!(raw("localhost", "/api/overview").status, 200);
    assert_eq!(raw("LOCALHOST:1234", "/api/overview").status, 200);
    assert_eq!(raw("[::1]:99", "/api/overview").status, 200);
    assert_eq!(raw("127.0.0.1", "/api/overview").status, 200);
    let no_host = http_raw(&s.admin, b"GET /health HTTP/1.1\r\nConnection: close\r\n\r\n").unwrap();
    assert_eq!(no_host.status, 403);

    // 畸形请求：都得到 4xx / 5xx，服务端不受影响
    let cases: Vec<(&[u8], u16)> = vec![
        (b"GARBAGE\r\n\r\n", 400),
        (b"GET\r\n\r\n", 400),
        (b"GET / HTTP/2.0\r\nHost: x\r\n\r\n", 400),
        (b"GET http://evil/ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", 400),
        (b"GET /a b HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", 400),
        (b"GET /%zz HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", 400),
        (b"get / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", 400),
        (b"GET / HTTP/1.1\r\nHost 127.0.0.1\r\n\r\n", 400),
        (b"POST /api/console HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: abc\r\n\r\n", 400),
        (b"POST /api/console HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: -5\r\n\r\n", 400),
        (b"POST /api/console HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\n", 400),
        (b"POST /api/console HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 99999999999999999999999\r\n\r\n", 413),
        (b"POST /api/console HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 900000000\r\n\r\n", 413),
        (b"POST /api/console HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n", 501),
    ];
    for (req, want) in cases {
        let r = http_raw(&s.admin, req).unwrap_or_else(|| panic!("{:?} 没有应答", String::from_utf8_lossy(req)));
        assert_eq!(r.status, want, "{:?}", String::from_utf8_lossy(req));
        assert!(r.json().get("code").is_some());
    }
    // 巨大的请求头
    let mut big = b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Junk: ".to_vec();
    big.extend(std::iter::repeat_n(b'a', 100_000));
    big.extend_from_slice(b"\r\n\r\n");
    assert_eq!(http_raw(&s.admin, &big).unwrap().status, 431);
    // 带请求体的接口必须是 JSON（跨站表单提交不了）
    let r = http(&s.admin, "POST", "/api/console", Some(&token), Some("command=FLUSHDB"), &[("Content-Type", "application/x-www-form-urlencoded")]);
    assert_eq!(r.status, 415);
    let r = http(&s.admin, "POST", "/api/console", Some(&token), Some("{\"command\":\"FLUSHDB\"}"), &[("Content-Type", "text/plain")]);
    assert_eq!(r.status, 415);
    for bad in ["", "not json", "[1,2]", "{\"command\": 5}", "{\"command\": \"\"}", "{\"command\": \"SET a \\\"unbalanced\"}", "\"str\"", "{"] {
        let r = http(&s.admin, "POST", "/api/console", Some(&token), Some(bad), &[]);
        assert_eq!(r.status, 400, "{bad:?} → {}", r.text());
    }
    // 方法不对
    assert_eq!(http(&s.admin, "DELETE", "/api/overview", Some(&token), None, &[]).status, 405);
    assert_eq!(http(&s.admin, "POST", "/health", None, Some("{}"), &[]).status, 405);
    // 错误信息按 Accept-Language 本地化，错误码不变
    let mut seen = std::collections::HashSet::new();
    for lang in ["zh-CN,zh;q=0.9", "ja", "en-US", "fr"] {
        let r = http(&s.admin, "GET", "/api/key?k=bm9wZQ", Some(&token), None, &[("Accept-Language", lang)]);
        assert_eq!(r.status, 404);
        let j = r.json();
        assert_eq!(j.get("code").unwrap().as_str(), Some("key_not_found"));
        seen.insert(j.get("error").unwrap().as_str().unwrap().to_string());
    }
    assert_eq!(seen.len(), 3, "zh / ja / en 三种文案；fr 回退到服务端语言（测试里是 en）：{seen:?}");
    // 在同一个 HTTP 连接上连续请求（keep-alive）
    use std::io::{Read, Write};
    let mut conn = std::net::TcpStream::connect(&s.admin).unwrap();
    conn.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
    for _ in 0..3 {
        conn.write_all(format!("GET /health HTTP/1.1\r\nHost: {}\r\n\r\n", s.admin).as_bytes()).unwrap();
        // 读完整个应答（头 + Content-Length 指定的体），下一轮才不会读到上一轮的残留
        let mut got = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            let n = conn.read(&mut buf).unwrap();
            assert!(n > 0, "连接被提前关闭");
            got.extend_from_slice(&buf[..n]);
            let text = String::from_utf8_lossy(&got).to_string();
            if let Some(h) = text.find("\r\n\r\n") {
                let len: usize = text[..h].lines().find_map(|l| l.strip_prefix("Content-Length: ")).unwrap().trim().parse().unwrap();
                if got.len() >= h + 4 + len {
                    assert!(text.starts_with("HTTP/1.1 200"), "{text}");
                    assert!(text.contains("Connection: keep-alive"));
                    break;
                }
            }
        }
    }
    // 经过这一切，服务端仍然健康
    assert_eq!(http(&s.admin, "GET", "/health", None, None, &[]).status, 200);
    assert!(s.client().cmd(&["PING"]).is_ok());
}

fn jstr(j: &Json, k: &str) -> String {
    j.get(k).and_then(|v| v.as_str()).unwrap_or_else(|| panic!("缺少字段 {k}: {}", j.encode())).to_string()
}

#[test]
fn admin_api_keys_console_slowlog_backups_metrics() {
    let s = Server::start(&["--slowlog-threshold-ms", "0"]);
    let token = s.admin_token();
    let t = Some(token.as_str());
    let mut c = s.client();
    for i in 0..120 {
        c.cmd(&["SET", &format!("item:{:03}", i), &format!("value-{i}")]).unwrap();
    }
    c.cmd(&["SET", "ttl-key", "x", "EX", "500"]).unwrap();
    let xss = "<img src=x onerror=window.__xss=1>";
    c.cmd(&["SET", xss, xss]).unwrap();
    let bin_key: Vec<u8> = vec![0x00, 0xff, 0xfe, b'k'];
    let bin_val: Vec<u8> = (0..=255u8).collect();
    c.command(&[b"SET".to_vec(), bin_key.clone(), bin_val.clone()]).unwrap();

    // 概览
    let o = http(&s.admin, "GET", "/api/overview", t, None, &[]).json();
    assert_eq!(o.get("status").unwrap().get("state").unwrap().as_str(), Some("ok"));
    assert!(o.get("ops").unwrap().get("total").unwrap().as_u64().unwrap() >= 123);
    assert_eq!(o.get("levels").unwrap().as_arr().unwrap().len(), 7);
    assert_eq!(o.get("server").unwrap().get("clients").unwrap().as_u64(), Some(1));
    for k in ["latency", "latency_total", "memory", "disk", "compaction", "cache", "keys", "samples", "commands", "clients", "uptime_s", "version"] {
        assert!(o.get(k).is_some(), "概览缺少 {k}");
    }
    assert!(o.get("memory").unwrap().get("rss").unwrap().as_u64().unwrap() > 1_000_000);

    // 键列表：分页、前缀
    let page1 = http(&s.admin, "GET", "/api/keys?limit=50", t, None, &[]).json();
    let keys1 = page1.get("keys").unwrap().as_arr().unwrap();
    assert_eq!(keys1.len(), 50);
    let first = &keys1[0];
    assert_eq!(jstr(first, "key"), base64_encode(&bin_key), "二进制键排在最前，按 base64 原样返回");
    assert_eq!(jstr(first, "text"), "\\x00\\xff\\xfek");
    assert_eq!(first.get("binary").unwrap().as_bool(), Some(true));
    assert_eq!(first.get("size").unwrap().as_u64(), Some(256));
    let mut all = keys1.len();
    let mut next = page1.get("next").unwrap().as_str().map(|s| s.to_string());
    let mut pages = 1;
    while let Some(n) = next {
        let p = http(&s.admin, "GET", &format!("/api/keys?limit=50&after={}", n.replace('+', "-").replace('/', "_").replace('=', "")), t, None, &[]).json();
        all += p.get("keys").unwrap().as_arr().unwrap().len();
        next = p.get("next").unwrap().as_str().map(|s| s.to_string());
        pages += 1;
        assert!(pages < 10);
    }
    assert_eq!(all, 123);
    assert_eq!(pages, 3);
    let pfx = http(&s.admin, "GET", &format!("/api/keys?prefix={}&limit=500", base64_encode(b"item:01").replace('=', "")), t, None, &[]).json();
    assert_eq!(pfx.get("keys").unwrap().as_arr().unwrap().len(), 10);
    assert!(pfx.get("next").unwrap().is_null());
    assert_eq!(http(&s.admin, "GET", "/api/keys?limit=0", t, None, &[]).status, 400);
    assert_eq!(http(&s.admin, "GET", "/api/keys?limit=501", t, None, &[]).status, 400);
    assert_eq!(http(&s.admin, "GET", "/api/keys?prefix=!!!", t, None, &[]).status, 400);

    // 读取：XSS 载荷以 JSON 字符串返回，尖括号被转义；二进制值原样往返
    let url_key = |k: &[u8]| base64_encode(k).replace('+', "-").replace('/', "_").replace('=', "");
    let r = http(&s.admin, "GET", &format!("/api/key?k={}", url_key(xss.as_bytes())), t, None, &[]);
    assert_eq!(r.status, 200);
    assert!(!r.text().contains('<'), "JSON 应答里不能出现未转义的 <");
    assert_eq!(jstr(&r.json(), "text"), xss);
    let r = http(&s.admin, "GET", &format!("/api/key?k={}", url_key(&bin_key)), t, None, &[]).json();
    assert_eq!(stratadb::util::codec::base64_decode(&jstr(&r, "value")).unwrap(), bin_val);
    assert_eq!(r.get("utf8").unwrap().as_bool(), Some(false));
    assert_eq!(r.get("ttl_ms").unwrap().as_i64(), Some(-1));
    let r = http(&s.admin, "GET", &format!("/api/key?k={}", url_key(b"ttl-key")), t, None, &[]).json();
    let ttl = r.get("ttl_ms").unwrap().as_i64().unwrap();
    assert!(ttl > 490_000 && ttl <= 500_000);
    assert_eq!(http(&s.admin, "GET", "/api/key", t, None, &[]).status, 400);

    // 写入 / 修改 / 删除
    let put = |body: String| http(&s.admin, "PUT", "/api/key", t, Some(&body), &[]);
    let body = |k: &[u8], v: &[u8], extra: &str| format!("{{\"key\":\"{}\",\"value\":\"{}\"{}}}", base64_encode(k), base64_encode(v), extra);
    let r = put(body(b"new-key", b"hello", ",\"mode\":\"create\""));
    assert_eq!(r.status, 201, "{}", r.text());
    assert_eq!(put(body(b"new-key", b"again", ",\"mode\":\"create\"")).status, 409);
    assert_eq!(c.cmd(&["GET", "new-key"]).unwrap(), b("hello"));
    assert_eq!(put(body(b"new-key", &[0, 159, 146, 150], ",\"ttl_ms\":60000")).status, 200);
    assert_eq!(c.cmd(&["GET", "new-key"]).unwrap(), Reply::Bulk(vec![0, 159, 146, 150]));
    assert!(matches!(c.cmd(&["TTL", "new-key"]).unwrap(), Reply::Int(n) if (58..=60).contains(&n)));
    assert_eq!(put(body(b"new-key", b"keep", ",\"ttl_ms\":\"keep\"")).status, 200);
    assert!(matches!(c.cmd(&["TTL", "new-key"]).unwrap(), Reply::Int(n) if (55..=60).contains(&n)));
    assert_eq!(put(body(b"new-key", b"forever", ",\"ttl_ms\":null")).status, 200);
    assert_eq!(c.cmd(&["TTL", "new-key"]).unwrap(), Reply::Int(-1));
    for bad in [",\"ttl_ms\":0", ",\"ttl_ms\":-5", ",\"ttl_ms\":1.5", ",\"ttl_ms\":\"soon\"", ",\"ttl_ms\":1e300"] {
        assert_eq!(put(body(b"new-key", b"x", bad)).status, 400, "{bad}");
    }
    assert_eq!(put("{\"key\":\"###\",\"value\":\"\"}".into()).status, 400);
    assert_eq!(put("{\"value\":\"\"}".into()).status, 400);
    assert_eq!(put(body(&vec![b'k'; 70_000], b"x", "")).status, 413);
    assert_eq!(c.cmd(&["GET", "new-key"]).unwrap(), b("forever"), "失败的请求不能改动数据");
    assert_eq!(http(&s.admin, "DELETE", &format!("/api/key?k={}", url_key(b"new-key")), t, None, &[]).status, 200);
    assert_eq!(http(&s.admin, "DELETE", &format!("/api/key?k={}", url_key(b"new-key")), t, None, &[]).status, 404);
    assert_eq!(c.cmd(&["EXISTS", "new-key"]).unwrap(), Reply::Int(0));

    // 控制台
    let run = |cmd: &str| http(&s.admin, "POST", "/api/console", t, Some(&Json::obj(vec![("command", Json::str(cmd))]).encode()), &[]).json();
    assert_eq!(jstr(&run("SET greeting \"hello world\""), "text"), "OK");
    assert_eq!(jstr(&run("get greeting"), "text"), "\"hello world\"");
    assert_eq!(jstr(&run("INCR counter"), "text"), "(integer) 1");
    assert_eq!(jstr(&run("GET nope"), "text"), "(nil)");
    assert_eq!(jstr(&run("MGET greeting nope"), "text"), "1) \"hello world\"\n2) (nil)");
    let e = run("NOSUCH");
    assert_eq!(e.get("error").unwrap().as_bool(), Some(true));
    assert!(jstr(&e, "text").starts_with("(error) ERR unknown command"));
    for cmd in ["MULTI", "EXEC", "WATCH k", "AUTH x", "QUIT"] {
        assert!(jstr(&run(cmd), "text").contains("not available in the web console"), "{cmd}");
    }
    assert!(jstr(&run(&format!("GET \"{}\"", xss.replace('"', "\\\""))), "text").contains("<img"));
    assert_eq!(c.cmd(&["GET", "greeting"]).unwrap(), b("hello world"));

    // 慢日志（阈值 0：全部记录）
    let sl = http(&s.admin, "GET", "/api/slowlog", t, None, &[]).json();
    let entries = sl.get("entries").unwrap().as_arr().unwrap();
    assert!(entries.len() > 100 && entries.len() <= 128);
    assert!(entries.iter().any(|e| jstr(e, "command").starts_with("SET greeting")));
    assert_eq!(http(&s.admin, "POST", "/api/slowlog/reset", t, None, &[]).status, 200);
    assert!(http(&s.admin, "GET", "/api/slowlog", t, None, &[]).json().get("entries").unwrap().as_arr().unwrap().len() <= 3);

    // 备份
    assert_eq!(http(&s.admin, "GET", "/api/backups", t, None, &[]).json().get("backups").unwrap().as_arr().unwrap().len(), 0);
    let r = http(&s.admin, "POST", "/api/backups", t, Some("{\"name\":\"nightly-1\"}"), &[]);
    assert_eq!(r.status, 201, "{}", r.text());
    assert_eq!(jstr(&r.json(), "name"), "nightly-1");
    assert_eq!(http(&s.admin, "POST", "/api/backups", t, Some("{\"name\":\"nightly-1\"}"), &[]).status, 409);
    for bad in ["../escape", "a/b", ".hidden", "", "x y", "a\\u0000b", &"n".repeat(65), "..", "ok.partial"] {
        let r = http(&s.admin, "POST", "/api/backups", t, Some(&format!("{{\"name\":\"{bad}\"}}")), &[]);
        if bad.is_empty() {
            assert_eq!(r.status, 201, "空名字 = 自动命名");
        } else {
            assert_eq!(r.status, 400, "备份名 {bad:?} 应被拒绝：{}", r.text());
        }
    }
    let list = http(&s.admin, "GET", "/api/backups", t, None, &[]).json();
    assert_eq!(list.get("backups").unwrap().as_arr().unwrap().len(), 2);
    let backup_root = s.dir.parent().unwrap().join("backups");
    assert!(backup_root.join("nightly-1").join("CURRENT").exists());
    assert!(!s.dir.parent().unwrap().join("escape").exists());
    let rep = stratadb::engine::verify_dir(&backup_root.join("nightly-1")).unwrap();
    assert!(rep.ok() && rep.entries >= 123);
    // RESP 的备份命令走同一套校验
    assert!(c.cmd(&["STRATA.BACKUP", "../../x"]).unwrap().is_error());
    assert!(matches!(c.cmd(&["STRATA.BACKUP", "from-resp"]).unwrap(), Reply::Array(_)));

    // 维护
    assert_eq!(http(&s.admin, "POST", "/api/flush", t, None, &[]).status, 200);
    assert_eq!(http(&s.admin, "POST", "/api/compact", t, None, &[]).status, 200);
    let v = http(&s.admin, "POST", "/api/verify", t, None, &[]).json();
    assert_eq!(v.get("ok").unwrap().as_bool(), Some(true));
    assert!(v.get("entries").unwrap().as_u64().unwrap() >= 123);

    // Prometheus 指标
    let m = http(&s.admin, "GET", "/metrics", t, None, &[]);
    assert!(m.header("Content-Type").unwrap().starts_with("text/plain"));
    let text = m.text();
    for needle in [
        "stratadb_up 1",
        "stratadb_commands_total ",
        "stratadb_connected_clients 1",
        "stratadb_level_files{level=\"0\"}",
        "stratadb_command_duration_microseconds{quantile=\"0.99\"}",
        "stratadb_storage_healthy 1",
        "# TYPE stratadb_disk_bytes gauge",
    ] {
        assert!(text.contains(needle), "指标里缺少 {needle}");
    }
    for line in text.lines().filter(|l| !l.starts_with('#') && !l.is_empty()) {
        let (_, value) = line.rsplit_once(' ').unwrap();
        assert!(value.parse::<f64>().is_ok(), "指标行的值不是数字：{line}");
    }
    // 配置接口不泄露口令字段的内容
    let cfg = http(&s.admin, "GET", "/api/config", t, None, &[]).text();
    assert!(cfg.contains("\"requirepass\"") && !cfg.contains(&token));
}

#[test]
fn http_request_on_resp_port_is_cut_off() {
    // 浏览器被诱导向 RESP 端口发 HTTP 请求（跨协议攻击）：命令不能被执行
    let s = Server::start(&[]);
    use std::io::{Read, Write};
    let mut conn = std::net::TcpStream::connect(&s.resp).unwrap();
    conn.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
    conn.write_all(b"POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 30\r\n\r\nSET hacked 1\r\nFLUSHALL\r\n").unwrap();
    let mut buf = Vec::new();
    let _ = conn.read_to_end(&mut buf);
    assert!(String::from_utf8_lossy(&buf).contains("HTTP request received"));
    let mut c = s.client();
    assert_eq!(c.cmd(&["EXISTS", "hacked"]).unwrap(), Reply::Int(0));
}
