//! TCP 服务：每个连接一个线程，支持流水线；连接数、请求大小、空闲时间、输出缓冲都有上限。

use super::core::{execute, ClientInfo, ConnState, Shared};
use super::resp::{Limits, Parsed, Reply, RequestParser};
use crate::i18n::{Error, Result};
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// 应答攒到这么多就先发出去（流水线很长时不让输出缓冲无限增长）。
const FLUSH_THRESHOLD: usize = 64 * 1024;
const READ_CHUNK: usize = 32 * 1024;
/// 连接线程的栈大小：命令执行没有深递归，小栈让大量连接更便宜。
const STACK_SIZE: usize = 256 * 1024;

pub struct Listener {
    pub addr: SocketAddr,
    thread: Option<JoinHandle<()>>,
    ticker: Option<JoinHandle<()>>,
    shared: Arc<Shared>,
}

/// 运维日志：`[UTC 时间] 级别 消息`，写到标准错误。
pub fn log(level: &str, msg: &str) {
    let line = format!("[{}] {} {}\n", crate::util::format_utc(crate::util::system_now_ms()), level, msg);
    let _ = std::io::stderr().write_all(line.as_bytes());
}

struct Registered {
    shared: Arc<Shared>,
    id: u64,
}

impl Drop for Registered {
    fn drop(&mut self) {
        self.shared.clients.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id);
    }
}

fn handle(shared: Arc<Shared>, mut stream: TcpStream, peer: SocketAddr) {
    let id = shared.next_client_id.fetch_add(1, Ordering::SeqCst);
    let info = Arc::new(ClientInfo {
        id,
        addr: peer.to_string(),
        name: Mutex::new(String::new()),
        connected: Instant::now(),
        last_cmd: Mutex::new((String::new(), Instant::now())),
        stream: stream.try_clone().ok(),
    });
    shared.clients.lock().unwrap_or_else(|e| e.into_inner()).insert(id, info.clone());
    let _guard = Registered { shared: shared.clone(), id };

    let cfg = &shared.cfg;
    let _ = stream.set_nodelay(true);
    let idle_timeout = if cfg.timeout > 0 { Some(Duration::from_secs(cfg.timeout)) } else { None };
    let _ = stream.set_read_timeout(idle_timeout);
    let _ = stream.set_write_timeout(Some(Duration::from_secs(cfg.write_timeout.max(1))));
    let limits = Limits { max_bulk: cfg.max_value_size, max_request: cfg.max_request_size, max_args: 1 << 20, max_inline: 64 * 1024 };
    let mut parser = RequestParser::new(limits);
    let mut conn = ConnState::new(id, peer.to_string(), peer.ip());
    let mut buf = vec![0u8; READ_CHUNK];
    let mut out: Vec<u8> = Vec::new();
    let m = &shared.metrics;
    // 当前这条没收全的请求是从什么时候开始的；None 表示缓冲区里没有半条请求
    let mut pending_since: Option<Instant> = None;

    'outer: loop {
        // 处理缓冲区里所有完整的命令（流水线）
        loop {
            match parser.next() {
                Parsed::Command(args) => {
                    {
                        let mut last = info.last_cmd.lock().unwrap_or_else(|e| e.into_inner());
                        last.0 = String::from_utf8_lossy(&args[0][..args[0].len().min(32)]).to_ascii_lowercase();
                        last.1 = Instant::now();
                    }
                    let reply = execute(&shared, &mut conn, args);
                    let reply = if reply.approx_size() > cfg.output_buffer_limit { super::commands::Budget::exceeded() } else { reply };
                    reply.encode(&mut out);
                    if conn.close {
                        break;
                    }
                    if out.len() >= FLUSH_THRESHOLD {
                        m.net_out.fetch_add(out.len() as u64, Ordering::Relaxed);
                        if stream.write_all(&out).is_err() {
                            break 'outer; // 客户端不收数据或已断开
                        }
                        out.clear();
                    }
                }
                Parsed::Incomplete => break,
                Parsed::ProtocolError(msg) => {
                    m.protocol_errors.fetch_add(1, Ordering::Relaxed);
                    Reply::Error(format!("ERR {}", msg)).encode(&mut out);
                    conn.close = true;
                    break;
                }
            }
        }
        if !out.is_empty() {
            m.net_out.fetch_add(out.len() as u64, Ordering::Relaxed);
            if stream.write_all(&out).is_err() {
                break;
            }
            out.clear();
            if out.capacity() > 1 << 20 {
                out = Vec::new(); // 大应答之后归还内存
            }
        }
        if conn.close || shared.shutdown.load(Ordering::Acquire) {
            break;
        }
        if !parser.pending() {
            if pending_since.take().is_some() {
                let _ = stream.set_read_timeout(idle_timeout);
            }
        } else if cfg.request_timeout > 0 {
            // 一条请求必须在 request-timeout 之内收全：慢慢滴字节（slow loris）拖不住连接
            let limit = Duration::from_secs(cfg.request_timeout);
            let elapsed = pending_since.get_or_insert_with(Instant::now).elapsed();
            if elapsed >= limit {
                m.protocol_errors.fetch_add(1, Ordering::Relaxed);
                break;
            }
            let remaining = limit - elapsed;
            let _ = stream.set_read_timeout(Some(idle_timeout.map(|t| t.min(remaining)).unwrap_or(remaining)));
        }
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                m.net_in.fetch_add(n as u64, Ordering::Relaxed);
                parser.feed(&buf[..n]);
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => break, // 空闲超时或连接错误
        }
    }
    let _ = stream.flush();
    let _ = stream.shutdown(Shutdown::Both);
}

impl Listener {
    /// 绑定地址并开始接受连接。
    pub fn start(shared: Arc<Shared>) -> Result<Listener> {
        let want = format!("{}:{}", if shared.cfg.bind.contains(':') { format!("[{}]", shared.cfg.bind) } else { shared.cfg.bind.clone() }, shared.cfg.port);
        let listener = TcpListener::bind(&want).map_err(|e| Error::io(&want, e))?;
        let addr = listener.local_addr().map_err(|e| Error::io(&want, e))?;
        *shared.resp_addr.lock().unwrap_or_else(|e| e.into_inner()) = addr.to_string();
        let sh = shared.clone();
        let thread = std::thread::Builder::new()
            .name("strata-accept".into())
            .spawn(move || {
                for incoming in listener.incoming() {
                    if sh.shutdown.load(Ordering::Acquire) {
                        break;
                    }
                    let stream = match incoming {
                        Ok(s) => s,
                        Err(_) => {
                            // 例如文件描述符耗尽：稍等再试，不能空转
                            std::thread::sleep(Duration::from_millis(50));
                            continue;
                        }
                    };
                    sh.metrics.connections_total.fetch_add(1, Ordering::Relaxed);
                    let peer = match stream.peer_addr() {
                        Ok(p) => p,
                        Err(_) => continue,
                    };
                    if sh.client_count() >= sh.cfg.maxclients {
                        sh.metrics.connections_rejected.fetch_add(1, Ordering::Relaxed);
                        let mut s = stream;
                        let _ = s.set_write_timeout(Some(Duration::from_secs(1)));
                        let _ = s.write_all(b"-ERR max number of clients reached\r\n");
                        continue;
                    }
                    let sh2 = sh.clone();
                    let spawned = std::thread::Builder::new().name("strata-conn".into()).stack_size(STACK_SIZE).spawn(move || handle(sh2, stream, peer));
                    if spawned.is_err() {
                        sh.metrics.connections_rejected.fetch_add(1, Ordering::Relaxed);
                    }
                }
            })
            .map_err(|e| Error::io("thread", e))?;
        let sh = shared.clone();
        let ticker = std::thread::Builder::new()
            .name("strata-metrics".into())
            .spawn(move || {
                let mut next = Instant::now() + Duration::from_secs(1);
                while !sh.shutdown.load(Ordering::Acquire) {
                    std::thread::sleep(Duration::from_millis(50));
                    if Instant::now() >= next {
                        next += Duration::from_secs(1);
                        sh.metrics.tick(sh.client_count() as u64);
                    }
                }
            })
            .map_err(|e| Error::io("thread", e))?;
        Ok(Listener { addr, thread: Some(thread), ticker: Some(ticker), shared })
    }

    /// 优雅停机：停止接受新连接，让正在处理的命令做完并把应答发出去，然后关闭连接。
    /// 返回被强制断开的连接数。
    pub fn stop(&mut self, grace: Duration) -> usize {
        let sh = &self.shared;
        sh.shutdown.store(true, Ordering::Release);
        // 唤醒阻塞在 accept 上的线程
        let wake = if self.addr.ip().is_unspecified() {
            SocketAddr::new(if self.addr.is_ipv4() { "127.0.0.1".parse().unwrap_or(self.addr.ip()) } else { "::1".parse().unwrap_or(self.addr.ip()) }, self.addr.port())
        } else {
            self.addr
        };
        let _ = TcpStream::connect_timeout(&wake, Duration::from_millis(500));
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        // 关闭读方向：阻塞在 read 上的连接线程立刻醒来；写方向保持，已经在执行的命令还能把应答发完
        for c in sh.clients.lock().unwrap_or_else(|e| e.into_inner()).values() {
            if let Some(s) = &c.stream {
                let _ = s.shutdown(Shutdown::Read);
            }
        }
        let deadline = Instant::now() + grace;
        // 第二次收到停止信号：不再等待
        while sh.client_count() > 0 && Instant::now() < deadline && crate::signal::count() < 2 {
            std::thread::sleep(Duration::from_millis(10));
        }
        let forced = sh.client_count();
        if forced > 0 {
            for c in sh.clients.lock().unwrap_or_else(|e| e.into_inner()).values() {
                if let Some(s) = &c.stream {
                    let _ = s.shutdown(Shutdown::Both);
                }
            }
            let deadline = Instant::now() + Duration::from_secs(2);
            while sh.client_count() > 0 && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        if let Some(t) = self.ticker.take() {
            let _ = t.join();
        }
        forced
    }
}
