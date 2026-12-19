//! 管理端口：一个极简的 HTTP/1.1 服务，提供 JSON 接口、Prometheus 指标和内嵌的网页界面。
//!
//! 安全措施：除 `/health` 和静态文件外全部要求 `Authorization: Bearer <令牌>`；
//! 校验 Host 头（防 DNS 重绑定）；不返回任何 CORS 头；带请求体的请求必须是 JSON；
//! 严格的 CSP；请求头、请求体、连接数、读取时间都有上限。

mod api;
mod http;

use crate::i18n::{Error, Result};
use crate::server::Shared;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

pub use api::render_reply;
pub use http::{Request, Response};

/// 同时处理的管理连接数上限。
const MAX_CONNECTIONS: usize = 64;

pub struct Admin {
    pub addr: SocketAddr,
    thread: Option<JoinHandle<()>>,
    shared: Arc<Shared>,
    active: Arc<AtomicUsize>,
}

struct Slot(Arc<AtomicUsize>);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Admin {
    /// 启动管理端口；配置里关闭时返回 None。
    pub fn start(shared: Arc<Shared>) -> Result<Option<Admin>> {
        let port = match shared.cfg.admin_port {
            Some(p) => p,
            None => return Ok(None),
        };
        let host = &shared.cfg.admin_bind;
        let want = format!("{}:{}", if host.contains(':') { format!("[{}]", host) } else { host.clone() }, port);
        let listener = TcpListener::bind(&want).map_err(|e| Error::io(&want, e))?;
        let addr = listener.local_addr().map_err(|e| Error::io(&want, e))?;
        *shared.admin_addr.lock().unwrap_or_else(|e| e.into_inner()) = addr.to_string();
        let active = Arc::new(AtomicUsize::new(0));
        let (sh, act) = (shared.clone(), active.clone());
        let thread = std::thread::Builder::new()
            .name("strata-admin".into())
            .spawn(move || {
                for incoming in listener.incoming() {
                    if sh.shutdown.load(Ordering::Acquire) {
                        break;
                    }
                    let stream = match incoming {
                        Ok(s) => s,
                        Err(_) => {
                            std::thread::sleep(Duration::from_millis(50));
                            continue;
                        }
                    };
                    if act.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
                        act.fetch_sub(1, Ordering::SeqCst);
                        http::reject_busy(stream);
                        continue;
                    }
                    let slot = Slot(act.clone());
                    let sh2 = sh.clone();
                    let spawned = std::thread::Builder::new().name("strata-http".into()).stack_size(512 * 1024).spawn(move || {
                        let _slot = slot;
                        http::serve_connection(&sh2, stream, &api::route);
                    });
                    // 线程起不来时 slot 随闭包一起被丢弃，计数自动归还
                    drop(spawned);
                }
            })
            .map_err(|e| Error::io("thread", e))?;
        Ok(Some(Admin { addr, thread: Some(thread), shared, active }))
    }

    pub fn stop(&mut self) {
        self.shared.shutdown.store(true, Ordering::Release);
        let wake = if self.addr.ip().is_unspecified() {
            SocketAddr::new(if self.addr.is_ipv4() { "127.0.0.1".parse().unwrap_or(self.addr.ip()) } else { "::1".parse().unwrap_or(self.addr.ip()) }, self.addr.port())
        } else {
            self.addr
        };
        let _ = TcpStream::connect_timeout(&wake, Duration::from_millis(500));
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        // 等进行中的请求结束（连接的读超时保证不会无限等待）
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while self.active.load(Ordering::SeqCst) > 0 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}
