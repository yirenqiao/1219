//! 集成测试的公共部分：启动真正的服务端进程（临时目录、系统分配的端口），以及一个极简的 HTTP 客户端。
#![allow(dead_code)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use stratadb::cli::client::Client;
use stratadb::engine::testutil::TempDir;
use stratadb::server::resp::Reply;

pub const BIN: &str = env!("CARGO_BIN_EXE_stratadb");

pub struct Server {
    pub child: Option<Child>,
    pub resp: String,
    pub admin: String,
    pub dir: PathBuf,
    pub log: Arc<Mutex<Vec<String>>>,
    _tmp: Option<TempDir>,
}

#[derive(Default)]
pub struct ServerOpts {
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub dir: Option<PathBuf>,
    /// 用这个 shell 前缀启动（例如 `ulimit -f 2048;`）。
    pub shell_prefix: Option<String>,
}

pub fn opts(args: &[&str]) -> ServerOpts {
    ServerOpts { args: args.iter().map(|s| s.to_string()).collect(), ..Default::default() }
}

impl Server {
    pub fn start(args: &[&str]) -> Server {
        Server::start_with(opts(args)).expect("服务端启动失败")
    }

    pub fn start_in(dir: &Path, args: &[&str]) -> Server {
        let mut o = opts(args);
        o.dir = Some(dir.to_path_buf());
        Server::start_with(o).expect("服务端启动失败")
    }

    /// 启动并等待就绪。启动失败时返回它的日志。
    pub fn start_with(o: ServerOpts) -> Result<Server, String> {
        let (tmp, dir) = match &o.dir {
            Some(d) => (None, d.clone()),
            None => {
                let t = TempDir::new("server");
                let d = t.path().join("data");
                (Some(t), d)
            }
        };
        let mut argv: Vec<String> = vec!["server".into(), "--lang".into(), "en".into(), "--port".into(), "0".into(), "--dir".into(), dir.display().to_string()];
        if !o.args.iter().any(|a| a == "--admin-port") {
            argv.push("--admin-port".into());
            argv.push("0".into());
        }
        if !o.args.iter().any(|a| a == "--backup-dir") {
            argv.push("--backup-dir".into());
            argv.push(dir.parent().unwrap_or(Path::new("/tmp")).join("backups").display().to_string());
        }
        argv.extend(o.args.iter().cloned());
        let mut cmd = match &o.shell_prefix {
            Some(prefix) => {
                let mut c = Command::new("sh");
                let quoted: Vec<String> = argv.iter().map(|a| format!("'{}'", a.replace('\'', "'\\''"))).collect();
                c.arg("-c").arg(format!("{} exec '{}' {}", prefix, BIN, quoted.join(" ")));
                c
            }
            None => {
                let mut c = Command::new(BIN);
                c.args(&argv);
                c
            }
        };
        cmd.env_remove("STRATADB_LANG").env_remove("STRATADB_REQUIREPASS").env_remove("STRATADB_PASSWORD");
        for (k, v) in &o.env {
            cmd.env(k, v);
        }
        let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn().map_err(|e| e.to_string())?;
        let stderr = child.stderr.take().unwrap();
        let log = Arc::new(Mutex::new(Vec::new()));
        let log2 = log.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                log2.lock().unwrap().push(line);
            }
        });
        let deadline = Instant::now() + Duration::from_secs(60);
        let mut resp = String::new();
        let mut admin = String::new();
        let admin_expected = !o.args.windows(2).any(|w| w[0] == "--admin-port" && w[1] == "off");
        loop {
            {
                let lines = log.lock().unwrap();
                for l in lines.iter() {
                    if let Some(i) = l.find("listening on ") {
                        resp = l[i + 13..].trim().to_string();
                    }
                    if let Some(i) = l.find("http://") {
                        admin = l[i + 7..].trim().trim_end_matches('/').to_string();
                    }
                }
                if lines.iter().any(|l| l.contains("Ready to accept connections")) && !resp.is_empty() && (!admin.is_empty() || !admin_expected) {
                    break;
                }
            }
            if let Ok(Some(status)) = child.try_wait() {
                std::thread::sleep(Duration::from_millis(100));
                return Err(format!("exit {:?}\n{}", status.code(), log.lock().unwrap().join("\n")));
            }
            if Instant::now() > deadline {
                let _ = child.kill();
                return Err(format!("timeout\n{}", log.lock().unwrap().join("\n")));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        Ok(Server { child: Some(child), resp, admin, dir, log, _tmp: tmp })
    }

    pub fn pid(&self) -> u32 {
        self.child.as_ref().unwrap().id()
    }

    pub fn client(&self) -> Client {
        Client::connect(&self.resp, Duration::from_secs(5)).expect("连接服务端失败")
    }

    pub fn authed(&self, password: &str) -> Client {
        let mut c = self.client();
        assert_eq!(c.cmd(&["AUTH", password]).unwrap(), Reply::ok());
        c
    }

    pub fn log_text(&self) -> String {
        self.log.lock().unwrap().join("\n")
    }

    /// 管理令牌（没有设置 requirepass 时由服务端生成）。
    pub fn admin_token(&self) -> String {
        std::fs::read_to_string(self.dir.join("admin.token")).expect("admin.token").trim().to_string()
    }

    /// kill -9：不给任何清理的机会。
    pub fn kill9(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }

    /// 发送 SIGTERM 并等待退出，返回退出码。
    pub fn terminate(&mut self) -> Option<i32> {
        let mut c = self.child.take()?;
        let _ = Command::new("kill").arg("-TERM").arg(c.id().to_string()).status();
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            match c.try_wait() {
                Ok(Some(s)) => return s.code(),
                Ok(None) if Instant::now() > deadline => {
                    let _ = c.kill();
                    let _ = c.wait();
                    panic!("服务端没有在 30 秒内退出\n{}", self.log_text());
                }
                _ => std::thread::sleep(Duration::from_millis(10)),
            }
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.kill9();
    }
}

pub fn b(s: &str) -> Reply {
    Reply::Bulk(s.as_bytes().to_vec())
}

pub fn arr(items: &[&str]) -> Reply {
    Reply::Array(items.iter().map(|s| b(s)).collect())
}

pub fn err_text(r: &Reply) -> String {
    match r {
        Reply::Error(e) => e.clone(),
        other => panic!("期望错误应答，实际是 {other:?}"),
    }
}

pub struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).to_string()
    }
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
    pub fn json(&self) -> stratadb::util::json::Json {
        stratadb::util::json::Json::parse(&self.text()).unwrap_or_else(|e| panic!("不是 JSON（{e}）：{}", self.text()))
    }
}

/// 发送原始字节并读取一个 HTTP 应答（Connection: close）。
pub fn http_raw(addr: &str, request: &[u8]) -> Option<HttpResponse> {
    let mut s = TcpStream::connect(addr).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(30))).ok()?;
    s.write_all(request).ok()?;
    let mut buf = Vec::new();
    let _ = s.read_to_end(&mut buf);
    let head_end = buf.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.split("\r\n");
    let status: u16 = lines.next()?.split(' ').nth(1)?.parse().ok()?;
    let headers = lines.filter_map(|l| l.split_once(':').map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))).collect();
    Some(HttpResponse { status, headers, body: buf[head_end + 4..].to_vec() })
}

pub fn http(addr: &str, method: &str, path: &str, token: Option<&str>, body: Option<&str>, extra: &[(&str, &str)]) -> HttpResponse {
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
    if let Some(t) = token {
        req.push_str(&format!("Authorization: Bearer {t}\r\n"));
    }
    for (k, v) in extra {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    if let Some(bd) = body {
        if !extra.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")) {
            req.push_str("Content-Type: application/json\r\n");
        }
        req.push_str(&format!("Content-Length: {}\r\n", bd.len()));
    }
    req.push_str("\r\n");
    if let Some(bd) = body {
        req.push_str(bd);
    }
    http_raw(addr, req.as_bytes()).unwrap_or_else(|| panic!("{method} {path} 没有得到应答"))
}

/// 进程打开的文件描述符个数和线程数。
pub fn fd_and_threads(pid: u32) -> (usize, usize) {
    let fds = std::fs::read_dir(format!("/proc/{pid}/fd")).map(|d| d.count()).unwrap_or(0);
    let threads = std::fs::read_to_string(format!("/proc/{pid}/status"))
        .ok()
        .and_then(|s| s.lines().find(|l| l.starts_with("Threads:")).and_then(|l| l.split_whitespace().nth(1).and_then(|n| n.parse().ok())))
        .unwrap_or(0);
    (fds, threads)
}

pub fn rss_kb(pid: u32) -> u64 {
    std::fs::read_to_string(format!("/proc/{pid}/status"))
        .ok()
        .and_then(|s| s.lines().find(|l| l.starts_with("VmRSS:")).and_then(|l| l.split_whitespace().nth(1).and_then(|n| n.parse().ok())))
        .unwrap_or(0)
}

pub fn run_cli(args: &[&str], env: &[(&str, &str)]) -> (i32, String, String) {
    let mut cmd = Command::new(BIN);
    cmd.args(args).env_remove("STRATADB_LANG").env_remove("STRATADB_DIR").env_remove("STRATADB_PASSWORD").env_remove("LC_ALL").env_remove("LC_MESSAGES").env("LANG", "C");
    for (k, v) in env {
        cmd.env(k, v);
    }
    let out = cmd.stdin(Stdio::null()).output().expect("运行 stratadb 失败");
    (out.status.code().unwrap_or(-1), String::from_utf8_lossy(&out.stdout).to_string(), String::from_utf8_lossy(&out.stderr).to_string())
}
