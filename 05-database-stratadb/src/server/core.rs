//! 命令执行的核心：共享状态、连接状态、鉴权、事务（MULTI/EXEC/WATCH）、服务级命令。

use super::commands::{self, Budget, Ctx, ReadStore, Spec, FLAG_CONN, FLAG_NOAUTH, FLAG_READ, FLAG_WRITE};
use super::metrics::Metrics;
use super::resp::Reply;
use crate::config::Config;
use crate::engine::format::MAX_KEY_LEN;
use crate::engine::{BackupInfo, Db};
use crate::i18n::{Error, Lang};
use crate::util::sha256::secret_eq;
use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// SCAN 游标表：游标编号 → 续扫位置。容量有限，最旧的先淘汰。
/// (下一个编号, 编号 → 续扫位置, 按创建顺序排列的编号)
type CursorTable = (u64, HashMap<u64, Vec<u8>>, VecDeque<u64>);

pub struct Cursors {
    inner: Mutex<CursorTable>,
    capacity: usize,
}

impl Cursors {
    pub fn new(capacity: usize) -> Cursors {
        Cursors { inner: Mutex::new((1, HashMap::new(), VecDeque::new())), capacity }
    }
    pub fn put(&self, key: Vec<u8>) -> u64 {
        let mut g = lock(&self.inner);
        let id = g.0;
        g.0 += 1;
        g.1.insert(id, key);
        g.2.push_back(id);
        while g.2.len() > self.capacity {
            if let Some(old) = g.2.pop_front() {
                g.1.remove(&old);
            }
        }
        id
    }
    pub fn get(&self, id: u64) -> Option<Vec<u8>> {
        lock(&self.inner).1.get(&id).cloned()
    }
    pub fn len(&self) -> usize {
        lock(&self.inner).1.len()
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// 口令猜测限流：同一来源地址一分钟内失败 10 次后，封禁一分钟（期间正确的口令也不放行）。
/// (窗口内的失败次数, 窗口起点, 封禁到何时)
type Attempts = (u32, Instant, Option<Instant>);

pub struct AuthLimiter {
    inner: Mutex<HashMap<IpAddr, Attempts>>,
}

pub const AUTH_MAX_FAILURES: u32 = 10;
const AUTH_WINDOW: Duration = Duration::from_secs(60);

impl Default for AuthLimiter {
    fn default() -> Self {
        AuthLimiter { inner: Mutex::new(HashMap::new()) }
    }
}

impl AuthLimiter {
    /// 当前是否允许尝试。
    pub fn allowed(&self, ip: IpAddr) -> bool {
        let mut g = lock(&self.inner);
        match g.get(&ip) {
            Some((_, _, Some(until))) if Instant::now() < *until => false,
            Some((_, start, _)) if start.elapsed() > AUTH_WINDOW => {
                g.remove(&ip);
                true
            }
            _ => true,
        }
    }
    pub fn failed(&self, ip: IpAddr) {
        let mut g = lock(&self.inner);
        if g.len() > 10_000 {
            g.clear(); // 防止被大量来源地址撑爆
        }
        let now = Instant::now();
        let e = g.entry(ip).or_insert((0, now, None));
        if e.1.elapsed() > AUTH_WINDOW {
            *e = (0, now, None);
        }
        e.0 += 1;
        if e.0 >= AUTH_MAX_FAILURES {
            e.2 = Some(now + AUTH_WINDOW);
        }
    }
    pub fn succeeded(&self, ip: IpAddr) {
        lock(&self.inner).remove(&ip);
    }
}

pub struct ClientInfo {
    pub id: u64,
    pub addr: String,
    pub name: Mutex<String>,
    pub connected: Instant,
    pub last_cmd: Mutex<(String, Instant)>,
    pub stream: Option<TcpStream>,
}

pub struct Shared {
    pub db: Db,
    pub cfg: Config,
    pub metrics: Metrics,
    pub cursors: Cursors,
    pub limiter: AuthLimiter,
    pub clients: Mutex<HashMap<u64, Arc<ClientInfo>>>,
    pub next_client_id: AtomicU64,
    pub shutdown: AtomicBool,
    pub run_id: String,
    /// 管理接口的令牌（设置了 requirepass 时就是它，否则是自动生成的）。
    pub admin_token: String,
    pub backup_lock: Mutex<()>,
    /// 实际监听到的地址（端口为 0 时由系统分配）。
    pub resp_addr: Mutex<String>,
    pub admin_addr: Mutex<String>,
}

impl Shared {
    pub fn new(db: Db, cfg: Config, admin_token: String) -> Shared {
        let mut rng = crate::util::rng::Rng::from_entropy();
        Shared {
            db,
            cfg,
            metrics: Metrics::default(),
            cursors: Cursors::new(10_000),
            limiter: AuthLimiter::default(),
            clients: Mutex::new(HashMap::new()),
            next_client_id: AtomicU64::new(1),
            shutdown: AtomicBool::new(false),
            run_id: crate::util::codec::hex_encode(&rng.bytes(20)),
            admin_token,
            backup_lock: Mutex::new(()),
            resp_addr: Mutex::new(String::new()),
            admin_addr: Mutex::new(String::new()),
        }
    }

    pub fn client_count(&self) -> usize {
        lock(&self.clients).len()
    }

    /// 执行一次在线备份。`name` 只能是简单的名字，备份写到 `backup-dir/<name>`。
    pub fn backup(&self, name: Option<&str>) -> Result<(String, BackupInfo), Error> {
        let name = match name {
            Some(n) => n.to_string(),
            None => {
                let ts = crate::util::format_utc(crate::util::system_now_ms());
                format!("backup-{}", ts.replace(['-', ':'], "").replace(' ', "-"))
            }
        };
        let ok =
            !name.is_empty() && name.len() <= 64 && !name.starts_with('.') && !name.ends_with(".partial") && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.');
        if !ok {
            return Err(Error::invalid("err.backup_name", vec![]));
        }
        let _g = self.backup_lock.try_lock().map_err(|_| Error::new("busy", "err.backup_busy", vec![]))?;
        crate::engine::env::create_dir_all(&self.cfg.backup_dir).map_err(|e| Error::io(self.cfg.backup_dir.display(), e))?;
        let dest = self.cfg.backup_dir.join(&name);
        if dest.exists() {
            return Err(Error::new("conflict", "err.backup_exists", vec![("name", name)]));
        }
        let info = self.db.backup(&dest)?;
        Ok((name, info))
    }
}

pub struct ConnState {
    pub id: u64,
    pub addr: String,
    pub ip: IpAddr,
    pub authed: bool,
    pub name: String,
    pub multi: Option<Vec<Vec<Vec<u8>>>>,
    pub multi_dirty: bool,
    pub multi_bytes: usize,
    pub watched: Vec<(Vec<u8>, Option<u64>)>,
    /// 回复之后关闭连接。
    pub close: bool,
    /// 来自网页控制台（无状态）：不支持事务、认证等连接级命令。
    pub console: bool,
}

impl ConnState {
    pub fn new(id: u64, addr: String, ip: IpAddr) -> ConnState {
        ConnState { id, addr, ip, authed: false, name: String::new(), multi: None, multi_dirty: false, multi_bytes: 0, watched: Vec::new(), close: false, console: false }
    }
}

pub fn engine_error(e: &Error) -> Reply {
    let prefix = match e.code {
        "readonly" => "READONLY",
        "shutdown" => "ERR server is shutting down:",
        _ => "ERR",
    };
    Reply::Error(format!("{} {}", prefix, e.localized(Lang::En)))
}

fn show_arg(a: &[u8]) -> String {
    let mut s = crate::util::escape_bytes(&a[..a.len().min(32)]);
    if a.len() > 32 {
        s.push_str("...");
    }
    s
}

fn wrong_args(name: &str) -> Reply {
    Reply::err(format!("ERR wrong number of arguments for '{}' command", name))
}

/// 在 MULTI 里可以排队的连接级命令。
const MULTI_CONN_ALLOWED: &[&str] = &["ping", "echo", "select", "time"];

/// 执行一条命令并记录指标与慢日志。
pub fn execute(sh: &Shared, conn: &mut ConnState, args: Vec<Vec<u8>>) -> Reply {
    let started = Instant::now();
    let (reply, name) = dispatch(sh, conn, &args);
    let micros = started.elapsed().as_micros() as u64;
    sh.metrics.record_command(name, micros, reply.is_error());
    let threshold = sh.cfg.slowlog_threshold_ms;
    if threshold >= 0 && micros >= threshold as u64 * 1000 && name != "slowlog" {
        // AUTH / HELLO 的参数里有口令，不能进慢日志
        let redacted;
        let shown: &[Vec<u8>] = if name == "auth" || name == "hello" {
            redacted = vec![args[0].clone(), b"(redacted)".to_vec()];
            &redacted
        } else {
            &args
        };
        sh.metrics.slowlog_add(sh.cfg.slowlog_max_len, micros, shown, &conn.addr, name);
    }
    reply
}

fn dispatch(sh: &Shared, conn: &mut ConnState, args: &[Vec<u8>]) -> (Reply, &'static str) {
    let raw = &args[0];
    let lower = if raw.len() <= 32 { String::from_utf8_lossy(raw).to_ascii_lowercase() } else { String::new() };
    // 浏览器被诱导向本端口发 HTTP 请求（跨协议攻击）：立刻断开
    if lower == "post" || lower == "host:" || lower == "put" || lower == "options" {
        conn.close = true;
        sh.metrics.protocol_errors.fetch_add(1, Ordering::Relaxed);
        return (Reply::err("ERR HTTP request received on the Redis protocol port; closing connection"), "unknown");
    }
    let spec = match commands::lookup(&lower) {
        Some(s) => s,
        None => {
            if conn.multi.is_some() {
                conn.multi_dirty = true;
            }
            let mut shown = String::new();
            for a in args.iter().skip(1).take(8) {
                shown.push_str(&format!("'{}' ", show_arg(a)));
            }
            return (Reply::err(format!("ERR unknown command '{}', with args beginning with: {}", show_arg(raw), shown)), "unknown");
        }
    };
    let name = spec.name;
    let argc = args.len() as i32;
    if (spec.arity > 0 && argc != spec.arity) || (spec.arity < 0 && argc < -spec.arity) {
        if conn.multi.is_some() {
            conn.multi_dirty = true;
        }
        return (wrong_args(name), name);
    }
    if sh.cfg.requirepass.is_some() && !conn.authed && spec.flags & FLAG_NOAUTH == 0 {
        return (Reply::err("NOAUTH Authentication required."), name);
    }
    if conn.console && matches!(name, "multi" | "exec" | "discard" | "watch" | "unwatch" | "auth" | "hello" | "quit" | "reset") {
        return (Reply::err(format!("ERR '{}' is not available in the web console (each request is a separate session)", name)), name);
    }
    // 写命令的键长度上限
    if spec.flags & FLAG_WRITE != 0 {
        for i in commands::key_indexes(spec, args.len()) {
            if args[i].len() > MAX_KEY_LEN {
                if conn.multi.is_some() {
                    conn.multi_dirty = true;
                }
                return (Reply::err(format!("ERR key is too long (max {} bytes)", MAX_KEY_LEN)), name);
            }
        }
    }
    // 事务里：除了控制事务本身的命令，其余都排队
    if conn.multi.is_some() && !matches!(name, "exec" | "discard" | "multi" | "watch" | "quit" | "reset") {
        if spec.flags & FLAG_CONN != 0 && !MULTI_CONN_ALLOWED.contains(&name) {
            conn.multi_dirty = true;
            return (Reply::err(format!("ERR '{}' is not supported inside MULTI", name)), name);
        }
        let size: usize = args.iter().map(|a| a.len() + 16).sum();
        if conn.multi_bytes + size > sh.cfg.max_request_size {
            conn.multi_dirty = true;
            return (Reply::err("ERR transaction is too large (max-request-size)"), name);
        }
        conn.multi_bytes += size;
        if let Some(q) = &mut conn.multi {
            q.push(args.to_vec());
        }
        return (Reply::Simple("QUEUED".into()), name);
    }
    let cx = Ctx { max_value: sh.cfg.max_value_size, output_limit: sh.cfg.output_buffer_limit, cursors: &sh.cursors, metrics: &sh.metrics };
    let reply = if spec.flags & FLAG_CONN != 0 {
        conn_command(sh, conn, spec, args)
    } else if spec.flags & FLAG_READ != 0 {
        let snap = sh.db.snapshot();
        let now = snap.now();
        let mut st = ReadStore { snap, now };
        commands::run(name, args, &mut st, &cx).unwrap_or_else(|e| engine_error(&e))
    } else {
        match sh.db.update(|txn| commands::run(name, args, txn, &cx)) {
            Ok(r) => r,
            Err(e) => engine_error(&e),
        }
    };
    (reply, name)
}

fn exec(sh: &Shared, conn: &mut ConnState) -> Reply {
    let queue = match conn.multi.take() {
        Some(q) => q,
        None => return Reply::err("ERR EXEC without MULTI"),
    };
    let dirty = conn.multi_dirty;
    conn.multi_dirty = false;
    conn.multi_bytes = 0;
    let watched = std::mem::take(&mut conn.watched);
    if dirty {
        return Reply::err("EXECABORT Transaction discarded because of previous errors.");
    }
    let cx = Ctx { max_value: sh.cfg.max_value_size, output_limit: sh.cfg.output_buffer_limit, cursors: &sh.cursors, metrics: &sh.metrics };
    let result = sh.db.update(|txn| {
        // WATCH 的键在这期间被改过：放弃整个事务
        for (k, seq) in &watched {
            if txn.latest_seq(k)? != *seq {
                return Ok(None);
            }
        }
        let mut replies = Vec::with_capacity(queue.len());
        let mut budget = Budget::new(sh.cfg.output_buffer_limit);
        for cmd in &queue {
            let lower = String::from_utf8_lossy(&cmd[0]).to_ascii_lowercase();
            let reply = match commands::lookup(&lower) {
                Some(spec) if spec.flags & FLAG_CONN != 0 => simple_conn_command(sh, spec.name, cmd),
                Some(spec) => commands::run(spec.name, cmd, txn, &cx).unwrap_or_else(|e| engine_error(&e)),
                None => Reply::err("ERR unknown command"),
            };
            if !budget.take(reply.approx_size()) {
                // 应答放不下：整个事务不提交
                return Err(Error::new("too_large", "err.reply_too_large", vec![]));
            }
            replies.push(reply);
        }
        Ok(Some(replies))
    });
    match result {
        Ok(Some(r)) => Reply::Array(r),
        Ok(None) => Reply::NilArray,
        Err(e) => engine_error(&e),
    }
}

/// 不依赖连接状态的简单命令（也可以出现在事务里）。
fn simple_conn_command(sh: &Shared, name: &str, args: &[Vec<u8>]) -> Reply {
    match name {
        "ping" => match args.len() {
            1 => Reply::Simple("PONG".into()),
            2 => Reply::Bulk(args[1].clone()),
            _ => wrong_args(name),
        },
        "echo" => Reply::Bulk(args[1].clone()),
        "select" => match commands::parse_i64(&args[1]) {
            Some(0) => Reply::ok(),
            Some(_) => Reply::err("ERR DB index is out of range"),
            None => Reply::err(commands::ERR_NOT_INT),
        },
        "time" => {
            let ms = sh.db.now();
            Reply::Array(vec![Reply::bulk((ms / 1000).to_string()), Reply::bulk(((ms % 1000) * 1000).to_string())])
        }
        _ => Reply::err(format!("ERR '{}' is not supported here", name)),
    }
}

fn check_password(sh: &Shared, conn: &mut ConnState, user: Option<&[u8]>, pass: &[u8]) -> Reply {
    let expected = match &sh.cfg.requirepass {
        Some(p) => p,
        None => return Reply::err("ERR Client sent AUTH, but no password is set. Did you mean AUTH <password>?"),
    };
    if !sh.limiter.allowed(conn.ip) {
        return Reply::err("ERR too many failed authentication attempts; try again in a minute");
    }
    let user_ok = user.map(|u| u == b"default").unwrap_or(true);
    // 无论用户名对不对都做一次比较，避免时间差异
    let pass_ok = secret_eq(pass, expected.as_bytes());
    if user_ok && pass_ok {
        conn.authed = true;
        sh.limiter.succeeded(conn.ip);
        Reply::ok()
    } else {
        sh.limiter.failed(conn.ip);
        sh.metrics.auth_failures.fetch_add(1, Ordering::Relaxed);
        Reply::err("WRONGPASS invalid username-password pair or user is disabled.")
    }
}

fn conn_command(sh: &Shared, conn: &mut ConnState, spec: &Spec, args: &[Vec<u8>]) -> Reply {
    let name = spec.name;
    let sub = || args.get(1).map(|a| String::from_utf8_lossy(a).to_ascii_uppercase()).unwrap_or_default();
    match name {
        "ping" | "echo" | "select" | "time" => simple_conn_command(sh, name, args),
        "quit" => {
            conn.close = true;
            Reply::ok()
        }
        "reset" => {
            conn.multi = None;
            conn.multi_dirty = false;
            conn.multi_bytes = 0;
            conn.watched.clear();
            conn.name.clear();
            conn.authed = false;
            Reply::Simple("RESET".into())
        }
        "auth" => match args.len() {
            2 => check_password(sh, conn, None, &args[1]),
            3 => check_password(sh, conn, Some(&args[1]), &args[2]),
            _ => wrong_args(name),
        },
        "hello" => {
            let mut i = 1;
            if args.len() > 1 {
                match commands::parse_i64(&args[1]) {
                    Some(2) => {}
                    Some(3) => return Reply::err("NOPROTO sorry, this protocol version is not supported"),
                    Some(_) => return Reply::err("NOPROTO unsupported protocol version"),
                    None => return Reply::err("ERR Protocol version is not an integer or out of range"),
                }
                i = 2;
            }
            let mut new_name: Option<String> = None;
            while i < args.len() {
                match String::from_utf8_lossy(&args[i]).to_ascii_uppercase().as_str() {
                    "AUTH" if i + 2 < args.len() => {
                        let r = check_password(sh, conn, Some(&args[i + 1]), &args[i + 2]);
                        if r.is_error() {
                            return r;
                        }
                        i += 3;
                    }
                    "SETNAME" if i + 1 < args.len() => {
                        match valid_client_name(&args[i + 1]) {
                            Some(n) => new_name = Some(n),
                            None => return Reply::err("ERR Client names cannot contain spaces, newlines or special characters."),
                        }
                        i += 2;
                    }
                    _ => return Reply::err(format!("ERR Syntax error in HELLO option '{}'", show_arg(&args[i]))),
                }
            }
            if sh.cfg.requirepass.is_some() && !conn.authed {
                return Reply::err("NOAUTH HELLO must be called with the client already authenticated, otherwise the HELLO <proto> AUTH <user> <pass> option can be used to authenticate the client and select the RESP protocol version at the same time");
            }
            if let Some(n) = new_name {
                set_client_name(sh, conn, n);
            }
            Reply::Array(vec![
                Reply::bulk("server"),
                Reply::bulk("stratadb"),
                Reply::bulk("version"),
                Reply::bulk(crate::VERSION),
                Reply::bulk("proto"),
                Reply::Int(2),
                Reply::bulk("id"),
                Reply::Int(conn.id as i64),
                Reply::bulk("mode"),
                Reply::bulk("standalone"),
                Reply::bulk("role"),
                Reply::bulk("master"),
                Reply::bulk("modules"),
                Reply::Array(vec![]),
            ])
        }
        "multi" => {
            if conn.multi.is_some() {
                return Reply::err("ERR MULTI calls can not be nested");
            }
            conn.multi = Some(Vec::new());
            conn.multi_dirty = false;
            conn.multi_bytes = 0;
            Reply::ok()
        }
        "exec" => exec(sh, conn),
        "discard" => {
            if conn.multi.take().is_none() {
                return Reply::err("ERR DISCARD without MULTI");
            }
            conn.multi_dirty = false;
            conn.multi_bytes = 0;
            conn.watched.clear();
            Reply::ok()
        }
        "watch" => {
            if conn.multi.is_some() {
                return Reply::err("ERR WATCH inside MULTI is not allowed");
            }
            if conn.watched.len() + args.len() > 10_000 {
                return Reply::err("ERR too many watched keys");
            }
            for k in &args[1..] {
                match sh.db.latest_seq(k) {
                    Ok(seq) => {
                        if !conn.watched.iter().any(|(wk, _)| wk == k) {
                            conn.watched.push((k.clone(), seq));
                        }
                    }
                    Err(e) => return engine_error(&e),
                }
            }
            Reply::ok()
        }
        "unwatch" => {
            conn.watched.clear();
            Reply::ok()
        }
        "flushdb" | "flushall" => {
            if args.len() > 2 || (args.len() == 2 && !matches!(sub().as_str(), "ASYNC" | "SYNC")) {
                return Reply::err(commands::ERR_SYNTAX);
            }
            match sh.db.clear() {
                Ok(()) => Reply::ok(),
                Err(e) => engine_error(&e),
            }
        }
        "info" => Reply::Bulk(info_text(sh, args.get(1).map(|a| String::from_utf8_lossy(a).to_ascii_lowercase()).as_deref()).into_bytes()),
        "config" => match sub().as_str() {
            "GET" if args.len() >= 3 => {
                let mut out = Vec::new();
                for (key, _) in crate::config::KEYS {
                    if args[2..].iter().any(|p| crate::util::glob::glob_match(&p.to_ascii_lowercase(), key.as_bytes())) {
                        out.push(Reply::bulk(*key));
                        out.push(Reply::bulk(sh.cfg.get(key).unwrap_or_default()));
                    }
                }
                Reply::Array(out)
            }
            "SET" | "REWRITE" => Reply::err("ERR CONFIG SET is not supported; edit the config file and restart the server"),
            "RESETSTAT" if args.len() == 2 => {
                sh.metrics.slowlog_reset();
                Reply::ok()
            }
            "GET" => wrong_args("config|get"),
            other => Reply::err(format!("ERR unknown subcommand '{}'. Try CONFIG GET <pattern>.", other)),
        },
        "command" => match sub().as_str() {
            "" => Reply::Array(commands::COMMANDS.iter().map(command_info).collect()),
            "COUNT" => Reply::Int(commands::COMMANDS.len() as i64),
            "LIST" => Reply::Array(commands::COMMANDS.iter().map(|c| Reply::bulk(c.name)).collect()),
            "DOCS" => Reply::Array(vec![]),
            "INFO" => {
                if args.len() == 2 {
                    Reply::Array(commands::COMMANDS.iter().map(command_info).collect())
                } else {
                    Reply::Array(args[2..].iter().map(|n| commands::lookup(&String::from_utf8_lossy(n).to_ascii_lowercase()).map(command_info).unwrap_or(Reply::NilArray)).collect())
                }
            }
            "GETKEYS" if args.len() >= 3 => {
                let lower = String::from_utf8_lossy(&args[2]).to_ascii_lowercase();
                match commands::lookup(&lower) {
                    Some(spec) => {
                        let keys: Vec<Reply> = commands::key_indexes(spec, args.len() - 2).into_iter().map(|i| Reply::Bulk(args[i + 2].clone())).collect();
                        if keys.is_empty() {
                            Reply::err("ERR The command has no key arguments")
                        } else {
                            Reply::Array(keys)
                        }
                    }
                    None => Reply::err("ERR Invalid command specified"),
                }
            }
            other => Reply::err(format!("ERR unknown subcommand '{}'. Try COMMAND HELP.", other)),
        },
        "client" => match sub().as_str() {
            "SETNAME" if args.len() == 3 => match valid_client_name(&args[2]) {
                Some(n) => {
                    set_client_name(sh, conn, n);
                    Reply::ok()
                }
                None => Reply::err("ERR Client names cannot contain spaces, newlines or special characters."),
            },
            "GETNAME" if args.len() == 2 => {
                if conn.name.is_empty() {
                    Reply::Nil
                } else {
                    Reply::bulk(conn.name.clone())
                }
            }
            "ID" if args.len() == 2 => Reply::Int(conn.id as i64),
            "SETINFO" if args.len() == 4 => Reply::ok(),
            "INFO" if args.len() == 2 => {
                let g = lock(&sh.clients);
                Reply::Bulk(g.get(&conn.id).map(|c| client_line(c)).unwrap_or_default().into_bytes())
            }
            "LIST" => {
                let g = lock(&sh.clients);
                let mut v: Vec<&Arc<ClientInfo>> = g.values().collect();
                v.sort_by_key(|c| c.id);
                let text: String = v.iter().map(|c| client_line(c)).collect();
                Reply::Bulk(text.into_bytes())
            }
            "SETNAME" | "GETNAME" | "ID" | "SETINFO" | "INFO" => wrong_args(&format!("client|{}", sub().to_ascii_lowercase())),
            other => Reply::err(format!("ERR unknown subcommand '{}'. Try CLIENT HELP.", other)),
        },
        "slowlog" => match sub().as_str() {
            "GET" => {
                let n = match args.get(2).map(|a| commands::parse_i64(a)) {
                    None => 10,
                    Some(Some(-1)) => usize::MAX,
                    Some(Some(n)) if n >= 0 => n as usize,
                    _ => return Reply::err(commands::ERR_NOT_INT),
                };
                Reply::Array(
                    sh.metrics
                        .slowlog_get(n)
                        .into_iter()
                        .map(|e| {
                            Reply::Array(vec![
                                Reply::Int(e.id as i64),
                                Reply::Int((e.unix_ms / 1000) as i64),
                                Reply::Int(e.micros as i64),
                                Reply::Array(e.args.into_iter().map(Reply::Bulk).collect()),
                                Reply::bulk(e.client),
                                Reply::bulk(""),
                            ])
                        })
                        .collect(),
                )
            }
            "LEN" => Reply::Int(sh.metrics.slowlog_len() as i64),
            "RESET" => {
                sh.metrics.slowlog_reset();
                Reply::ok()
            }
            other => Reply::err(format!("ERR unknown subcommand '{}'. Try SLOWLOG GET, LEN or RESET.", other)),
        },
        "strata.backup" => {
            if args.len() > 2 {
                return wrong_args(name);
            }
            let wanted = args.get(1).map(|a| String::from_utf8_lossy(a).to_string());
            match sh.backup(wanted.as_deref()) {
                Ok((n, info)) => Reply::Array(vec![
                    Reply::bulk("name"),
                    Reply::bulk(n),
                    Reply::bulk("files"),
                    Reply::Int(info.files as i64),
                    Reply::bulk("bytes"),
                    Reply::Int(info.bytes as i64),
                    Reply::bulk("entries"),
                    Reply::Int(info.entries as i64),
                    Reply::bulk("duration_ms"),
                    Reply::Int(info.duration_ms as i64),
                ]),
                Err(e) => engine_error(&e),
            }
        }
        "strata.compact" => match sh.db.compact_all() {
            Ok(()) => Reply::ok(),
            Err(e) => engine_error(&e),
        },
        "strata.flush" => match sh.db.flush() {
            Ok(()) => Reply::ok(),
            Err(e) => engine_error(&e),
        },
        "strata.verify" => {
            let rep = sh.db.verify_live();
            if let Some(e) = rep.errors.first() {
                return engine_error(e);
            }
            Reply::Array(vec![
                Reply::bulk("tables"),
                Reply::Int(rep.tables as i64),
                Reply::bulk("blocks"),
                Reply::Int(rep.blocks as i64),
                Reply::bulk("entries"),
                Reply::Int(rep.entries as i64),
                Reply::bulk("bytes"),
                Reply::Int(rep.bytes as i64),
            ])
        }
        "strata.stats" => {
            let st = sh.db.stats();
            let mut out = Vec::new();
            for l in &st.levels {
                out.push(Reply::bulk(format!("L{} files={} bytes={} entries={}", l.level, l.files, l.bytes, l.entries)));
            }
            out.push(Reply::bulk(format!("memtable bytes={} entries={}", st.memtable_bytes, st.memtable_entries)));
            out.push(Reply::bulk(format!("flushes={} compactions={} stalls={}", st.flushes, st.compactions, st.stalls)));
            Reply::Array(out)
        }
        _ => Reply::err(format!("ERR unknown command '{}'", name)),
    }
}

fn valid_client_name(raw: &[u8]) -> Option<String> {
    if raw.len() > 256 || raw.iter().any(|b| *b < b'!' || *b > b'~') {
        return None;
    }
    Some(String::from_utf8_lossy(raw).to_string())
}

fn set_client_name(sh: &Shared, conn: &mut ConnState, name: String) {
    conn.name = name.clone();
    if let Some(c) = lock(&sh.clients).get(&conn.id) {
        *lock(&c.name) = name;
    }
}

fn client_line(c: &ClientInfo) -> String {
    let last = lock(&c.last_cmd);
    format!("id={} addr={} name={} age={} idle={} cmd={}\n", c.id, c.addr, lock(&c.name), c.connected.elapsed().as_secs(), last.1.elapsed().as_secs(), if last.0.is_empty() { "NULL" } else { &last.0 })
}

fn command_info(c: &Spec) -> Reply {
    let mut flags = Vec::new();
    if c.flags & FLAG_WRITE != 0 {
        flags.push(Reply::Simple("write".into()));
    }
    if c.flags & FLAG_READ != 0 {
        flags.push(Reply::Simple("readonly".into()));
    }
    if c.flags & commands::FLAG_ADMIN != 0 {
        flags.push(Reply::Simple("admin".into()));
    }
    if c.flags & FLAG_NOAUTH != 0 {
        flags.push(Reply::Simple("no_auth".into()));
    }
    if c.flags & commands::FLAG_SLOW == 0 && c.flags & commands::FLAG_ADMIN == 0 {
        flags.push(Reply::Simple("fast".into()));
    }
    Reply::Array(vec![Reply::bulk(c.name), Reply::Int(c.arity as i64), Reply::Array(flags), Reply::Int(c.keys.0 as i64), Reply::Int(c.keys.1 as i64), Reply::Int(c.keys.2 as i64)])
}

/// 进程的常驻内存（字节）。读不到时返回 0。
pub fn rss_bytes() -> u64 {
    std::fs::read_to_string("/proc/self/statm").ok().and_then(|s| s.split_whitespace().nth(1).and_then(|p| p.parse::<u64>().ok())).map(|pages| pages * 4096).unwrap_or(0)
}

pub fn info_text(sh: &Shared, section: Option<&str>) -> String {
    let st = sh.db.stats();
    let m = &sh.metrics;
    let want = |s: &str| matches!(section, None | Some("all") | Some("everything") | Some("default")) || section == Some(s);
    let mut o = String::new();
    let up = m.started.elapsed().as_secs();
    if want("server") {
        o.push_str(&format!(
            "# Server\r\nredis_version:7.0.0\r\nstratadb_version:{}\r\nredis_mode:standalone\r\nos:{}\r\narch_bits:64\r\nprocess_id:{}\r\nrun_id:{}\r\ntcp_port:{}\r\nuptime_in_seconds:{}\r\nuptime_in_days:{}\r\n\r\n",
            crate::VERSION,
            std::env::consts::OS,
            std::process::id(),
            sh.run_id,
            lock(&sh.resp_addr).rsplit(':').next().unwrap_or("0"),
            up,
            up / 86400
        ));
    }
    if want("clients") {
        o.push_str(&format!("# Clients\r\nconnected_clients:{}\r\nmaxclients:{}\r\nblocked_clients:0\r\n\r\n", sh.client_count(), sh.cfg.maxclients));
    }
    if want("memory") {
        let rss = rss_bytes();
        o.push_str(&format!(
            "# Memory\r\nused_memory:{}\r\nused_memory_human:{}\r\nused_memory_rss:{}\r\nmemtable_bytes:{}\r\nblock_cache_bytes:{}\r\nblock_cache_capacity:{}\r\nindex_filter_bytes:{}\r\nmaxmemory:0\r\n\r\n",
            rss,
            crate::util::human_bytes(rss).replace(' ', ""),
            rss,
            st.memtable_bytes + st.imm_bytes,
            st.cache_used,
            st.cache_capacity,
            st.index_filter_bytes
        ));
    }
    if want("persistence") {
        o.push_str(&format!(
            "# Persistence\r\nloading:0\r\nsync_policy:{}\r\nwal_bytes:{}\r\nsst_files:{}\r\nsst_bytes:{}\r\ndisk_bytes:{}\r\nlast_sequence:{}\r\nflushes:{}\r\ncompactions:{}\r\ncompaction_running:{}\r\nwrite_stalls:{}\r\nstorage_status:{}\r\n\r\n",
            sh.cfg.get("sync").unwrap_or_default(),
            st.wal_bytes,
            st.sst_files,
            st.sst_bytes,
            st.disk_bytes,
            st.last_seq,
            st.flushes,
            st.compactions,
            st.compaction_running as u8,
            st.stalls,
            if st.fatal_error.is_some() {
                "readonly"
            } else if st.flush_error.is_some() || st.compaction_error.is_some() {
                "degraded"
            } else {
                "ok"
            }
        ));
    }
    if want("stats") {
        let lat = m.latency_total.snapshot();
        o.push_str(&format!(
            "# Stats\r\ntotal_connections_received:{}\r\ntotal_commands_processed:{}\r\ninstantaneous_ops_per_sec:{}\r\ntotal_net_input_bytes:{}\r\ntotal_net_output_bytes:{}\r\nrejected_connections:{}\r\ntotal_error_replies:{}\r\nkeyspace_hits:{}\r\nkeyspace_misses:{}\r\nauth_failures:{}\r\nlatency_p50_usec:{}\r\nlatency_p99_usec:{}\r\n\r\n",
            m.connections_total.load(Ordering::Relaxed),
            m.commands.load(Ordering::Relaxed),
            m.ops_per_sec(),
            m.net_in.load(Ordering::Relaxed),
            m.net_out.load(Ordering::Relaxed),
            m.connections_rejected.load(Ordering::Relaxed),
            m.errors.load(Ordering::Relaxed),
            m.keyspace_hits.load(Ordering::Relaxed),
            m.keyspace_misses.load(Ordering::Relaxed),
            m.auth_failures.load(Ordering::Relaxed),
            lat.percentile(50.0),
            lat.percentile(99.0)
        ));
    }
    if want("replication") {
        o.push_str("# Replication\r\nrole:master\r\nconnected_slaves:0\r\n\r\n");
    }
    if want("commandstats") && section.is_some() {
        o.push_str("# Commandstats\r\n");
        for (name, calls, usec) in m.per_command() {
            o.push_str(&format!("cmdstat_{}:calls={},usec={},usec_per_call={:.2}\r\n", name, calls, usec, usec as f64 / calls.max(1) as f64));
        }
        o.push_str("\r\n");
    }
    if want("keyspace") {
        o.push_str("# Keyspace\r\n");
        if st.approx_keys > 0 {
            // 记录数的估计值（含尚未合并掉的旧版本与删除标记）；精确值用 DBSIZE
            o.push_str(&format!("db0:keys={},expires=0,avg_ttl=0\r\n", st.approx_keys));
        }
    }
    o
}
