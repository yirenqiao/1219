//! HTTP/1.1 的最小实现：只支持带 Content-Length 的请求，所有输入都有上限。

use crate::i18n::Lang;
use crate::server::Shared;
use crate::util::json::Json;
use std::io::{Read, Write};
use std::net::{IpAddr, TcpStream};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

pub const MAX_HEADER: usize = 16 * 1024;
pub const MAX_BODY: usize = 8 * 1024 * 1024;
const HEADER_DEADLINE: Duration = Duration::from_secs(15);
const BODY_DEADLINE: Duration = Duration::from_secs(60);
const IDLE: Duration = Duration::from_secs(30);

pub struct Request {
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub peer: IpAddr,
    pub lang: Lang,
    pub keep_alive: bool,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
    pub fn query(&self, name: &str) -> Option<&str> {
        self.query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
}

pub struct Response {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Vec<u8>,
    pub headers: Vec<(&'static str, String)>,
    /// 回复后关闭连接。
    pub close: bool,
}

impl Response {
    pub fn json(status: u16, v: &Json) -> Response {
        Response { status, content_type: "application/json; charset=utf-8", body: v.encode().into_bytes(), headers: Vec::new(), close: false }
    }
    pub fn text(status: u16, content_type: &'static str, body: impl Into<Vec<u8>>) -> Response {
        Response { status, content_type, body: body.into(), headers: Vec::new(), close: false }
    }
    /// 错误应答：`error` 是本地化的说明，`code` 是稳定的机器可读错误码。
    pub fn error(status: u16, code: &str, lang: Lang, key: &str, args: &[(&str, &dyn std::fmt::Display)]) -> Response {
        Response::json(status, &Json::obj(vec![("error", Json::str(crate::i18n::tl(lang, key, args))), ("code", Json::str(code))]))
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        411 => "Length Required",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        _ => "Error",
    }
}

const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

fn write_response(stream: &mut TcpStream, resp: &Response, head_only: bool, keep_alive: bool) -> std::io::Result<()> {
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nReferrer-Policy: no-referrer\r\nCache-Control: no-store\r\nContent-Security-Policy: {}\r\nCross-Origin-Resource-Policy: same-origin\r\nConnection: {}\r\n",
        resp.status,
        reason(resp.status),
        resp.content_type,
        resp.body.len(),
        CSP,
        if keep_alive { "keep-alive" } else { "close" }
    );
    for (k, v) in &resp.headers {
        // 头部值里不允许出现换行
        let clean: String = v.chars().filter(|c| *c != '\r' && *c != '\n').collect();
        head.push_str(&format!("{}: {}\r\n", k, clean));
    }
    head.push_str("\r\n");
    // 头和体一次写出：小应答只占一个 TCP 段
    let mut out = head.into_bytes();
    if !head_only {
        out.extend_from_slice(&resp.body);
    }
    stream.write_all(&out)?;
    stream.flush()
}

pub fn reject_busy(mut stream: TcpStream) {
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let resp = Response::error(503, "busy", crate::i18n::lang(), "api.busy", &[]);
    let _ = write_response(&mut stream, &resp, false, false);
}

/// 百分号解码；非法的转义或非 UTF-8 的结果返回 None。
pub fn percent_decode(s: &str, plus_is_space: bool) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' => {
                if i + 2 >= b.len() {
                    return None;
                }
                let h = (b[i + 1] as char).to_digit(16)?;
                let l = (b[i + 2] as char).to_digit(16)?;
                out.push((h * 16 + l) as u8);
                i += 3;
            }
            b'+' if plus_is_space => {
                out.push(b' ');
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

enum ReadError {
    /// 连接关闭或空闲超时：不用回复。
    Closed,
    Http(u16, &'static str, &'static str),
}

/// 带截止时间的读取：慢速发送（slow loris）到点就断。
fn read_some(stream: &mut TcpStream, buf: &mut Vec<u8>, deadline: Instant) -> Result<usize, ReadError> {
    let now = Instant::now();
    if now >= deadline {
        return Err(ReadError::Http(408, "timeout", "api.timeout"));
    }
    let _ = stream.set_read_timeout(Some(deadline - now));
    let mut chunk = [0u8; 8192];
    match stream.read(&mut chunk) {
        Ok(0) => Err(ReadError::Closed),
        Ok(n) => {
            buf.extend_from_slice(&chunk[..n]);
            Ok(n)
        }
        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => Err(ReadError::Http(408, "timeout", "api.timeout")),
        Err(_) => Err(ReadError::Closed),
    }
}

fn read_request(stream: &mut TcpStream, pending: &mut Vec<u8>, peer: IpAddr, default_lang: Lang) -> Result<Request, ReadError> {
    // 等第一个字节用空闲超时；之后整个请求头必须在限定时间内到齐
    if pending.is_empty() {
        match read_some(stream, pending, Instant::now() + IDLE) {
            Ok(_) => {}
            Err(_) => return Err(ReadError::Closed),
        }
    }
    let deadline = Instant::now() + HEADER_DEADLINE;
    let head_end = loop {
        if let Some(i) = pending.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        if pending.len() > MAX_HEADER {
            return Err(ReadError::Http(431, "header_too_large", "api.header_too_large"));
        }
        read_some(stream, pending, deadline)?;
    };
    if head_end > MAX_HEADER {
        return Err(ReadError::Http(431, "header_too_large", "api.header_too_large"));
    }
    let bad = || ReadError::Http(400, "bad_request", "api.bad_request");
    let head = std::str::from_utf8(&pending[..head_end]).map_err(|_| bad())?.to_string();
    let mut lines = head.split("\r\n");
    let request_line = lines.next().ok_or_else(bad)?;
    let mut parts = request_line.split(' ');
    let method = parts.next().ok_or_else(bad)?.to_string();
    let target = parts.next().ok_or_else(bad)?;
    let version = parts.next().ok_or_else(bad)?;
    if parts.next().is_some() || !(version == "HTTP/1.1" || version == "HTTP/1.0") {
        return Err(bad());
    }
    if method.is_empty() || !method.bytes().all(|b| b.is_ascii_uppercase()) || !target.starts_with('/') || target.len() > 4096 {
        return Err(bad());
    }
    if target.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err(bad());
    }
    let (raw_path, raw_query) = target.split_once('?').unwrap_or((target, ""));
    let path = percent_decode(raw_path, false).ok_or_else(bad)?;
    let mut query = Vec::new();
    for pair in raw_query.split('&').filter(|p| !p.is_empty()).take(32) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        query.push((percent_decode(k, true).ok_or_else(bad)?, percent_decode(v, true).ok_or_else(bad)?));
    }
    let mut headers: Vec<(String, String)> = Vec::new();
    for line in lines {
        let (k, v) = line.split_once(':').ok_or_else(bad)?;
        if k.is_empty() || k.bytes().any(|b| b <= 0x20 || b == 0x7f) {
            return Err(bad());
        }
        headers.push((k.to_ascii_lowercase(), v.trim().to_string()));
        if headers.len() > 100 {
            return Err(ReadError::Http(431, "header_too_large", "api.header_too_large"));
        }
    }
    let find = |name: &str| headers.iter().filter(|(k, _)| k == name).map(|(_, v)| v.as_str()).collect::<Vec<_>>();
    if !find("transfer-encoding").is_empty() {
        return Err(ReadError::Http(501, "not_implemented", "api.no_chunked"));
    }
    let lengths = find("content-length");
    let content_length = match lengths.as_slice() {
        [] => 0usize,
        [one] => {
            if one.is_empty() || !one.bytes().all(|b| b.is_ascii_digit()) {
                return Err(bad());
            }
            one.parse::<usize>().map_err(|_| ReadError::Http(413, "payload_too_large", "api.body_too_large"))?
        }
        _ => return Err(bad()),
    };
    if content_length > MAX_BODY {
        return Err(ReadError::Http(413, "payload_too_large", "api.body_too_large"));
    }
    let body_start = head_end + 4;
    let deadline = Instant::now() + BODY_DEADLINE;
    while pending.len() < body_start + content_length {
        read_some(stream, pending, deadline)?;
    }
    let body = pending[body_start..body_start + content_length].to_vec();
    pending.drain(..body_start + content_length);
    let lang = find("accept-language").first().and_then(|h| crate::i18n::from_accept_language(h)).unwrap_or(default_lang);
    let conn_hdr = find("connection").first().map(|s| s.to_ascii_lowercase()).unwrap_or_default();
    let keep_alive = if version == "HTTP/1.0" { conn_hdr.contains("keep-alive") } else { !conn_hdr.contains("close") };
    Ok(Request { method, path, query, headers, body, peer, lang, keep_alive })
}

pub fn serve_connection(shared: &Shared, mut stream: TcpStream, route: &dyn Fn(&Shared, &Request) -> Response) {
    let peer = match stream.peer_addr() {
        Ok(p) => p.ip(),
        Err(_) => return,
    };
    let _ = stream.set_nodelay(true);
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let mut pending = Vec::new();
    let default_lang = crate::i18n::lang();
    for _ in 0..1000 {
        if shared.shutdown.load(Ordering::Acquire) {
            break;
        }
        let req = match read_request(&mut stream, &mut pending, peer, default_lang) {
            Ok(r) => r,
            Err(ReadError::Closed) => break,
            Err(ReadError::Http(status, code, key)) => {
                let _ = write_response(&mut stream, &Response::error(status, code, default_lang, key, &[]), false, false);
                break;
            }
        };
        let started = Instant::now();
        // 处理函数里的 panic 不能带走整个进程：转成 500
        let resp = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| route(shared, &req))).unwrap_or_else(|_| Response::error(500, "internal", req.lang, "api.internal", &[]));
        let keep = req.keep_alive && !resp.close && !shared.shutdown.load(Ordering::Acquire);
        if shared.cfg.access_log {
            // 不记录查询串、请求头和请求体
            crate::server::log("HTTP", &format!("{} {} {} {}B {}us {}", req.method, crate::util::escape_bytes(req.path.as_bytes()), resp.status, resp.body.len(), started.elapsed().as_micros(), peer));
        }
        if write_response(&mut stream, &resp, req.method == "HEAD", keep).is_err() || !keep {
            break;
        }
    }
    let _ = stream.shutdown(std::net::Shutdown::Both);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode() {
        assert_eq!(percent_decode("a%20b+c", true).as_deref(), Some("a b c"));
        assert_eq!(percent_decode("a+b", false).as_deref(), Some("a+b"));
        assert_eq!(percent_decode("%E4%B8%AD", false).as_deref(), Some("中"));
        assert_eq!(percent_decode("%", false), None);
        assert_eq!(percent_decode("%4", false), None);
        assert_eq!(percent_decode("%zz", false), None);
        assert_eq!(percent_decode("%ff", false), None);
        assert_eq!(percent_decode("", false).as_deref(), Some(""));
        assert_eq!(percent_decode("abc%", false), None);
        assert_eq!(percent_decode("abc%4", false), None);
    }
}
