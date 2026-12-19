//! RESP2 协议：增量式请求解析器（多批量与内联命令）和应答编码。
//!
//! 解析器的内存占用有硬上限：声明的长度先校验再使用，绝不按声明值预分配。

/// 一条应答。
#[derive(Clone, Debug, PartialEq)]
pub enum Reply {
    Simple(String),
    Error(String),
    Int(i64),
    Bulk(Vec<u8>),
    Nil,
    Array(Vec<Reply>),
    NilArray,
}

impl Reply {
    pub fn ok() -> Reply {
        Reply::Simple("OK".into())
    }
    pub fn err(msg: impl Into<String>) -> Reply {
        Reply::Error(msg.into())
    }
    pub fn bulk(b: impl Into<Vec<u8>>) -> Reply {
        Reply::Bulk(b.into())
    }
    pub fn is_error(&self) -> bool {
        matches!(self, Reply::Error(_))
    }

    pub fn encode(&self, out: &mut Vec<u8>) {
        match self {
            Reply::Simple(s) => {
                out.push(b'+');
                push_line(out, s);
            }
            Reply::Error(s) => {
                out.push(b'-');
                push_line(out, s);
            }
            Reply::Int(i) => {
                out.push(b':');
                out.extend_from_slice(i.to_string().as_bytes());
                out.extend_from_slice(b"\r\n");
            }
            Reply::Bulk(b) => {
                out.push(b'$');
                out.extend_from_slice(b.len().to_string().as_bytes());
                out.extend_from_slice(b"\r\n");
                out.extend_from_slice(b);
                out.extend_from_slice(b"\r\n");
            }
            Reply::Nil => out.extend_from_slice(b"$-1\r\n"),
            Reply::NilArray => out.extend_from_slice(b"*-1\r\n"),
            Reply::Array(items) => {
                out.push(b'*');
                out.extend_from_slice(items.len().to_string().as_bytes());
                out.extend_from_slice(b"\r\n");
                for it in items {
                    it.encode(out);
                }
            }
        }
    }

    /// 编码后的大致字节数（用于输出缓冲上限的判断）。
    pub fn approx_size(&self) -> usize {
        match self {
            Reply::Simple(s) | Reply::Error(s) => s.len() + 3,
            Reply::Int(_) => 24,
            Reply::Bulk(b) => b.len() + 16,
            Reply::Nil | Reply::NilArray => 5,
            Reply::Array(items) => 16 + items.iter().map(|i| i.approx_size()).sum::<usize>(),
        }
    }
}

/// 状态行和错误行里不能出现换行，否则会破坏协议帧。
fn push_line(out: &mut Vec<u8>, s: &str) {
    for b in s.bytes() {
        out.push(if b == b'\r' || b == b'\n' { b' ' } else { b });
    }
    out.extend_from_slice(b"\r\n");
}

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// 单个参数的最大字节数（proto-max-bulk-len）。
    pub max_bulk: usize,
    /// 一条请求（所有参数之和）的最大字节数。
    pub max_request: usize,
    /// 一条请求的最大参数个数。
    pub max_args: usize,
    /// 内联命令一行的最大长度。
    pub max_inline: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits { max_bulk: 32 << 20, max_request: 64 << 20, max_args: 1 << 20, max_inline: 64 * 1024 }
    }
}

#[derive(Debug, PartialEq)]
pub enum Parsed {
    /// 还需要更多数据。
    Incomplete,
    Command(Vec<Vec<u8>>),
    /// 协议错误：回复这条消息后必须关闭连接。
    ProtocolError(String),
}

/// 增量解析器。`feed` 追加收到的字节，`next` 取出下一条完整的命令。
pub struct RequestParser {
    buf: Vec<u8>,
    pos: usize,
    /// 找行尾时已经扫描过的位置（避免对同一段数据反复扫描）。
    scan: usize,
    limits: Limits,
    /// 正在解析的多批量请求：(还差几个参数, 已得到的参数, 当前参数的长度)
    multi: Option<(usize, Vec<Vec<u8>>, Option<usize>)>,
    request_bytes: usize,
}

impl RequestParser {
    pub fn new(limits: Limits) -> RequestParser {
        RequestParser { buf: Vec::new(), pos: 0, scan: 0, limits, multi: None, request_bytes: 0 }
    }

    pub fn feed(&mut self, data: &[u8]) {
        // 已消费的前缀占了一半以上时整理一次，保持缓冲区紧凑
        if self.pos > 0 && (self.pos >= self.buf.len() || self.pos > 64 * 1024) {
            self.buf.drain(..self.pos);
            self.scan -= self.pos.min(self.scan);
            self.pos = 0;
        }
        self.buf.extend_from_slice(data);
    }

    /// 缓冲区里尚未消费的字节数。
    pub fn buffered(&self) -> usize {
        self.buf.len() - self.pos
    }

    /// 是否有一条尚未收全的请求。
    pub fn pending(&self) -> bool {
        self.multi.is_some() || self.buffered() > 0
    }

    /// 解析器当前占用的内存（缓冲区 + 已解析出的参数）。
    pub fn memory(&self) -> usize {
        self.buf.capacity() + self.request_bytes
    }

    /// 取一行（不含 CRLF）。返回 None 表示还没收到行尾。
    fn line(&mut self, max: usize) -> Result<Option<(usize, usize)>, String> {
        let start = self.pos;
        let from = self.scan.max(start);
        match self.buf[from..].iter().position(|b| *b == b'\n') {
            Some(i) => {
                let nl = from + i;
                let end = if nl > start && self.buf[nl - 1] == b'\r' { nl - 1 } else { nl };
                if end - start > max {
                    return Err("Protocol error: too big inline request".into());
                }
                self.pos = nl + 1;
                self.scan = self.pos;
                Ok(Some((start, end)))
            }
            None => {
                self.scan = self.buf.len();
                if self.buf.len() - start > max {
                    return Err("Protocol error: too big inline request".into());
                }
                Ok(None)
            }
        }
    }

    fn parse_len(s: &[u8]) -> Option<i64> {
        if s.is_empty() || s.len() > 20 {
            return None;
        }
        let (neg, digits) = if s[0] == b'-' { (true, &s[1..]) } else { (false, s) };
        if digits.is_empty() || !digits.iter().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let mut v: i64 = 0;
        for d in digits {
            v = v.checked_mul(10)?.checked_add((d - b'0') as i64)?;
        }
        Some(if neg { -v } else { v })
    }

    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> Parsed {
        match self.next_inner() {
            Ok(p) => p,
            Err(msg) => {
                // 出错后丢弃所有状态：调用方会关闭连接
                self.buf.clear();
                self.pos = 0;
                self.scan = 0;
                self.multi = None;
                self.request_bytes = 0;
                Parsed::ProtocolError(msg)
            }
        }
    }

    fn next_inner(&mut self) -> Result<Parsed, String> {
        loop {
            if self.multi.is_none() {
                if self.pos >= self.buf.len() {
                    return Ok(Parsed::Incomplete);
                }
                if self.buf[self.pos] != b'*' {
                    // 内联命令
                    let (s, e) = match self.line(self.limits.max_inline)? {
                        Some(r) => r,
                        None => return Ok(Parsed::Incomplete),
                    };
                    let args = split_inline(&self.buf[s..e]).ok_or_else(|| "Protocol error: unbalanced quotes in request".to_string())?;
                    if args.is_empty() {
                        continue; // 空行
                    }
                    return Ok(Parsed::Command(args));
                }
                let (s, e) = match self.line(64)? {
                    Some(r) => r,
                    None => return Ok(Parsed::Incomplete),
                };
                let n = Self::parse_len(&self.buf[s + 1..e]).ok_or_else(|| "Protocol error: invalid multibulk length".to_string())?;
                if n > self.limits.max_args as i64 {
                    return Err("Protocol error: invalid multibulk length".into());
                }
                if n <= 0 {
                    continue; // 空数组 / 空值：忽略
                }
                self.request_bytes = 0;
                self.multi = Some((n as usize, Vec::with_capacity((n as usize).min(64)), None));
            }
            // 读参数
            loop {
                let need_len = matches!(self.multi, Some((_, _, None)));
                if need_len {
                    if self.pos >= self.buf.len() {
                        return Ok(Parsed::Incomplete);
                    }
                    if self.buf[self.pos] != b'$' {
                        return Err(format!("Protocol error: expected '$', got '{}'", printable(self.buf[self.pos])));
                    }
                    let (s, e) = match self.line(64)? {
                        Some(r) => r,
                        None => return Ok(Parsed::Incomplete),
                    };
                    let n = Self::parse_len(&self.buf[s + 1..e]).ok_or_else(|| "Protocol error: invalid bulk length".to_string())?;
                    if n < 0 || n > self.limits.max_bulk as i64 {
                        return Err("Protocol error: invalid bulk length".into());
                    }
                    self.request_bytes += n as usize + 16;
                    if self.request_bytes > self.limits.max_request {
                        return Err("Protocol error: request too large".into());
                    }
                    if let Some((_, _, cur)) = &mut self.multi {
                        *cur = Some(n as usize);
                    }
                }
                let len = match &self.multi {
                    Some((_, _, Some(l))) => *l,
                    _ => return Err("Protocol error: parser state".into()),
                };
                if self.buf.len() - self.pos < len + 2 {
                    return Ok(Parsed::Incomplete);
                }
                if &self.buf[self.pos + len..self.pos + len + 2] != b"\r\n" {
                    return Err("Protocol error: bulk string not terminated by CRLF".into());
                }
                let arg = self.buf[self.pos..self.pos + len].to_vec();
                self.pos += len + 2;
                self.scan = self.pos;
                let done = match &mut self.multi {
                    Some((remaining, args, cur)) => {
                        args.push(arg);
                        *cur = None;
                        *remaining -= 1;
                        *remaining == 0
                    }
                    None => false,
                };
                if done {
                    let (_, args, _) = self.multi.take().unwrap_or((0, Vec::new(), None));
                    self.request_bytes = 0;
                    return Ok(Parsed::Command(args));
                }
            }
        }
    }
}

fn printable(b: u8) -> char {
    if b.is_ascii_graphic() {
        b as char
    } else {
        '?'
    }
}

/// 按 redis-cli 的规则拆分一行：空白分隔，支持双引号（含 `\n` `\xHH` 等转义）和单引号。
/// 引号不配对时返回 None。
pub fn split_inline(line: &[u8]) -> Option<Vec<Vec<u8>>> {
    let mut args = Vec::new();
    let mut i = 0;
    let n = line.len();
    loop {
        while i < n && line[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= n {
            return Some(args);
        }
        let mut cur = Vec::new();
        if line[i] == b'"' {
            i += 1;
            loop {
                if i >= n {
                    return None;
                }
                match line[i] {
                    b'\\' if i + 3 < n && line[i + 1] == b'x' && line[i + 2].is_ascii_hexdigit() && line[i + 3].is_ascii_hexdigit() => {
                        let h = (line[i + 2] as char).to_digit(16).unwrap_or(0) * 16 + (line[i + 3] as char).to_digit(16).unwrap_or(0);
                        cur.push(h as u8);
                        i += 4;
                    }
                    b'\\' if i + 1 < n => {
                        cur.push(match line[i + 1] {
                            b'n' => b'\n',
                            b'r' => b'\r',
                            b't' => b'\t',
                            b'b' => 8,
                            b'a' => 7,
                            c => c,
                        });
                        i += 2;
                    }
                    b'"' => {
                        // 闭合引号后面必须是空白或行尾
                        if i + 1 < n && !line[i + 1].is_ascii_whitespace() {
                            return None;
                        }
                        i += 1;
                        break;
                    }
                    c => {
                        cur.push(c);
                        i += 1;
                    }
                }
            }
        } else if line[i] == b'\'' {
            i += 1;
            loop {
                if i >= n {
                    return None;
                }
                match line[i] {
                    b'\\' if i + 1 < n && line[i + 1] == b'\'' => {
                        cur.push(b'\'');
                        i += 2;
                    }
                    b'\'' => {
                        if i + 1 < n && !line[i + 1].is_ascii_whitespace() {
                            return None;
                        }
                        i += 1;
                        break;
                    }
                    c => {
                        cur.push(c);
                        i += 1;
                    }
                }
            }
        } else {
            while i < n && !line[i].is_ascii_whitespace() {
                cur.push(line[i]);
                i += 1;
            }
        }
        args.push(cur);
    }
}

/// 把命令编码成 RESP 多批量请求（客户端使用）。
pub fn encode_command(args: &[Vec<u8>], out: &mut Vec<u8>) {
    out.push(b'*');
    out.extend_from_slice(args.len().to_string().as_bytes());
    out.extend_from_slice(b"\r\n");
    for a in args {
        out.push(b'$');
        out.extend_from_slice(a.len().to_string().as_bytes());
        out.extend_from_slice(b"\r\n");
        out.extend_from_slice(a);
        out.extend_from_slice(b"\r\n");
    }
}

/// 应答解析（客户端使用）。返回 Ok(None) 表示数据还不完整。
pub fn parse_reply(buf: &[u8], depth: usize) -> Result<Option<(Reply, usize)>, String> {
    if depth > 32 {
        return Err("reply nested too deeply".into());
    }
    if buf.is_empty() {
        return Ok(None);
    }
    let nl = match buf.iter().position(|b| *b == b'\n') {
        Some(i) => i,
        None => {
            if buf.len() > 1 << 20 {
                return Err("reply line too long".into());
            }
            return Ok(None);
        }
    };
    // 至少要有“类型字节 + CR”才谈得上一行（回归：输入 "\r\n" 曾导致切片越界）
    if nl < 2 || buf[nl - 1] != b'\r' {
        return Err("malformed reply line".into());
    }
    let line = &buf[1..nl - 1];
    let used = nl + 1;
    let text = || String::from_utf8_lossy(line).to_string();
    match buf[0] {
        b'+' => Ok(Some((Reply::Simple(text()), used))),
        b'-' => Ok(Some((Reply::Error(text()), used))),
        b':' => {
            let v = std::str::from_utf8(line).ok().and_then(|s| s.parse::<i64>().ok()).ok_or("malformed integer reply")?;
            Ok(Some((Reply::Int(v), used)))
        }
        b'$' => {
            let n = RequestParser::parse_len(line).ok_or("malformed bulk length")?;
            if n < 0 {
                return Ok(Some((Reply::Nil, used)));
            }
            if n > 1 << 30 {
                return Err("bulk reply too large".into());
            }
            let n = n as usize;
            if buf.len() < used + n + 2 {
                return Ok(None);
            }
            if &buf[used + n..used + n + 2] != b"\r\n" {
                return Err("malformed bulk reply".into());
            }
            Ok(Some((Reply::Bulk(buf[used..used + n].to_vec()), used + n + 2)))
        }
        b'*' => {
            let n = RequestParser::parse_len(line).ok_or("malformed array length")?;
            if n < 0 {
                return Ok(Some((Reply::NilArray, used)));
            }
            if n > 1 << 26 {
                return Err("array reply too large".into());
            }
            let mut items = Vec::with_capacity((n as usize).min(1024));
            let mut off = used;
            for _ in 0..n {
                match parse_reply(&buf[off..], depth + 1)? {
                    Some((r, u)) => {
                        items.push(r);
                        off += u;
                    }
                    None => return Ok(None),
                }
            }
            Ok(Some((Reply::Array(items), off)))
        }
        _ => Err("unknown reply type".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::rng::Rng;

    fn parse_all(input: &[u8], limits: Limits) -> (Vec<Vec<Vec<u8>>>, Option<String>) {
        let mut p = RequestParser::new(limits);
        p.feed(input);
        let mut cmds = Vec::new();
        loop {
            match p.next() {
                Parsed::Command(c) => cmds.push(c),
                Parsed::Incomplete => return (cmds, None),
                Parsed::ProtocolError(e) => return (cmds, Some(e)),
            }
        }
    }

    fn v(parts: &[&str]) -> Vec<Vec<u8>> {
        parts.iter().map(|s| s.as_bytes().to_vec()).collect()
    }

    #[test]
    fn multibulk_inline_and_pipelining() {
        let input = b"*2\r\n$3\r\nGET\r\n$1\r\nk\r\nPING\r\n*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$0\r\n\r\n\r\n  \r\nset a \"b c\\n\\x41\" 'd\\'e'\nECHO hi";
        let (cmds, err) = parse_all(input, Limits::default());
        assert_eq!(err, None);
        assert_eq!(cmds, vec![v(&["GET", "k"]), v(&["PING"]), v(&["SET", "k", ""]), v(&["set", "a", "b c\nA", "d'e"])]);
        // 最后一条内联命令还没有换行
        let (cmds, _) = parse_all(b"*0\r\n*-1\r\nPING\r\n", Limits::default());
        assert_eq!(cmds, vec![v(&["PING"])]);
    }

    #[test]
    fn binary_safe_arguments() {
        let payload: Vec<u8> = (0..=255u8).collect();
        let mut input = Vec::new();
        encode_command(&[b"SET".to_vec(), payload.clone(), b"\r\n*3\r\n".to_vec()], &mut input);
        let (cmds, err) = parse_all(&input, Limits::default());
        assert_eq!(err, None);
        assert_eq!(cmds, vec![vec![b"SET".to_vec(), payload, b"\r\n*3\r\n".to_vec()]]);
    }

    /// 一次只喂一个字节，结果必须与一次喂完相同。
    #[test]
    fn byte_at_a_time_equals_all_at_once() {
        let mut input = Vec::new();
        for i in 0..50 {
            encode_command(&[b"SET".to_vec(), format!("key{i}").into_bytes(), vec![b'x'; i * 37]], &mut input);
            input.extend_from_slice(format!("INCR counter{i}\r\n").as_bytes());
        }
        let (expect, _) = parse_all(&input, Limits::default());
        assert_eq!(expect.len(), 100);
        let mut p = RequestParser::new(Limits::default());
        let mut got = Vec::new();
        for b in &input {
            p.feed(std::slice::from_ref(b));
            loop {
                match p.next() {
                    Parsed::Command(c) => got.push(c),
                    Parsed::Incomplete => break,
                    Parsed::ProtocolError(e) => panic!("{e}"),
                }
            }
        }
        assert_eq!(got, expect);
    }

    #[test]
    fn protocol_errors() {
        let l = Limits { max_bulk: 100, max_request: 300, max_args: 10, max_inline: 50 };
        let cases: Vec<(&[u8], &str)> = vec![
            (b"*abc\r\n", "invalid multibulk length"),
            (b"*99999999999999999999999\r\n", "invalid multibulk length"),
            (b"*11\r\n", "invalid multibulk length"),
            (b"*1\r\n$-1\r\n", "invalid bulk length"),
            (b"*1\r\n$101\r\n", "invalid bulk length"),
            (b"*1\r\n$abc\r\n", "invalid bulk length"),
            (b"*1\r\n$9223372036854775808\r\n", "invalid bulk length"),
            (b"*2\r\n*1\r\n", "expected '$', got '*'"),
            (b"*1\r\n:5\r\n", "expected '$', got ':'"),
            (b"*1\r\n$3\r\nabcde\r\n", "not terminated by CRLF"),
            (b"*4\r\n$100\r\n", ""),
            (b"\"unbalanced\r\n", "unbalanced quotes"),
            (b"'unbalanced\r\n", "unbalanced quotes"),
            (b"\"a\"b\r\n", "unbalanced quotes"),
        ];
        for (input, expect) in cases {
            let (_, err) = parse_all(input, l);
            if expect.is_empty() {
                assert_eq!(err, None);
            } else {
                let e = err.unwrap_or_else(|| panic!("应当报错：{:?}", String::from_utf8_lossy(input)));
                assert!(e.contains(expect), "{:?} → {e}", String::from_utf8_lossy(input));
            }
        }
        // 总大小超限
        let mut big = b"*4\r\n".to_vec();
        for _ in 0..4 {
            big.extend_from_slice(b"$100\r\n");
            big.extend_from_slice(&[b'a'; 100]);
            big.extend_from_slice(b"\r\n");
        }
        assert!(parse_all(&big, l).1.unwrap().contains("request too large"));
        // 内联行过长（没有换行也要报错，不能无限缓冲）
        assert!(parse_all(&[b'a'; 60], l).1.unwrap().contains("too big inline"));
        assert!(parse_all(b"*1111111111111111111111111111111111111111111111111111111111111111111111", l).1.is_some());
    }

    #[test]
    fn huge_declared_lengths_do_not_allocate() {
        let mut p = RequestParser::new(Limits::default());
        // 声明 100 万个参数、每个 32MB，但只发来头部：内存占用必须很小
        p.feed(b"*1048576\r\n$33554432\r\n");
        assert_eq!(p.next(), Parsed::Incomplete);
        assert!(p.memory() < 64 * 1024 * 1024 / 1000 * 600, "memory={}", p.memory());
        assert!(p.memory() < 40 * 1024 * 1024);
        let mut p = RequestParser::new(Limits::default());
        p.feed(b"*1048577\r\n");
        assert!(matches!(p.next(), Parsed::ProtocolError(_)));
    }

    #[test]
    fn deeply_nested_arrays_are_rejected_without_recursion() {
        let mut input = Vec::new();
        for _ in 0..100_000 {
            input.extend_from_slice(b"*1\r\n");
        }
        let (cmds, err) = parse_all(&input, Limits::default());
        assert!(cmds.is_empty());
        assert!(err.unwrap().contains("expected '$'"));
    }

    #[test]
    fn slow_loris_line_scan_is_linear() {
        // 64KB 的内联命令逐字节到达：不能每次都从头扫描
        let mut p = RequestParser::new(Limits::default());
        let t = std::time::Instant::now();
        for _ in 0..60_000 {
            p.feed(b"a");
            assert_eq!(p.next(), Parsed::Incomplete);
        }
        p.feed(b"\r\n");
        assert!(matches!(p.next(), Parsed::Command(_)));
        assert!(t.elapsed().as_millis() < 2000, "耗时 {:?}", t.elapsed());
        // 32MB 的参数分成小块到达
        let mut p = RequestParser::new(Limits::default());
        p.feed(b"*1\r\n$33554432\r\n");
        let chunk = vec![b'z'; 16 * 1024];
        let t = std::time::Instant::now();
        for _ in 0..2048 {
            p.feed(&chunk);
            assert_eq!(p.next(), Parsed::Incomplete);
        }
        p.feed(b"\r\n");
        match p.next() {
            Parsed::Command(c) => assert_eq!(c[0].len(), 32 << 20),
            o => panic!("{o:?}"),
        }
        assert!(t.elapsed().as_millis() < 3000, "耗时 {:?}", t.elapsed());
    }

    #[test]
    fn fuzz_random_and_mutated_streams() {
        let l = Limits { max_bulk: 4096, max_request: 16 * 1024, max_args: 64, max_inline: 1024 };
        let mut rng = Rng::new(2026);
        let mut valid = Vec::new();
        encode_command(&[b"SET".to_vec(), b"key".to_vec(), vec![7u8; 300]], &mut valid);
        encode_command(&[b"MGET".to_vec(), b"a".to_vec(), b"b".to_vec()], &mut valid);
        valid.extend_from_slice(b"PING \"quoted arg\" 'x'\r\n");
        for round in 0..30_000 {
            let mut input = match round % 3 {
                0 => {
                    let n = rng.below(200) as usize;
                    rng.bytes(n)
                }
                1 => {
                    // 在合法流上做随机变异
                    let mut m = valid.clone();
                    for _ in 0..rng.range(1, 6) {
                        let i = rng.below(m.len() as u64) as usize;
                        match rng.below(3) {
                            0 => m[i] = rng.next_u64() as u8,
                            1 => {
                                m.remove(i);
                            }
                            _ => {
                                let alphabet = b"*$\r\n-0123456789";
                                m.insert(i, alphabet[rng.below(alphabet.len() as u64) as usize])
                            }
                        }
                    }
                    m
                }
                _ => {
                    // 只由协议字符组成的随机串
                    let n = rng.below(120) as usize;
                    let alphabet = b"*$\r\n-0123456789a \"'\\";
                    (0..n).map(|_| alphabet[rng.below(alphabet.len() as u64) as usize]).collect()
                }
            };
            if rng.chance(1, 10) {
                input.extend_from_slice(&valid);
            }
            let mut p = RequestParser::new(l);
            // 随机分片喂入
            let mut off = 0;
            let mut dead = false;
            while off < input.len() && !dead {
                let n = (rng.range(1, 64) as usize).min(input.len() - off);
                p.feed(&input[off..off + n]);
                off += n;
                loop {
                    match p.next() {
                        Parsed::Command(c) => {
                            assert!(!c.is_empty());
                            assert!(c.len() <= l.max_args);
                            assert!(c.iter().all(|a| a.len() <= l.max_bulk.max(l.max_inline)));
                        }
                        Parsed::Incomplete => break,
                        Parsed::ProtocolError(_) => {
                            dead = true;
                            break;
                        }
                    }
                }
                // 内存有界：缓冲区不会超过“请求上限 + 一次读取”太多
                assert!(p.memory() <= l.max_request * 4 + 128 * 1024, "memory={}", p.memory());
            }
        }
    }

    #[test]
    fn reply_roundtrip() {
        let r = Reply::Array(vec![
            Reply::Simple("OK".into()),
            Reply::Error("ERR x".into()),
            Reply::Int(-42),
            Reply::Bulk(vec![0, 13, 10, 255]),
            Reply::Nil,
            Reply::NilArray,
            Reply::Array(vec![Reply::Bulk(vec![])]),
        ]);
        let mut buf = Vec::new();
        r.encode(&mut buf);
        assert_eq!(parse_reply(&buf, 0).unwrap(), Some((r, buf.len())));
        for cut in 0..buf.len() {
            assert_eq!(parse_reply(&buf[..cut], 0).unwrap(), None, "cut={cut}");
        }
        // 错误消息里的换行不会注入额外的应答
        let mut buf = Vec::new();
        Reply::Error("ERR bad\r\n+OK".into()).encode(&mut buf);
        assert_eq!(buf, b"-ERR bad  +OK\r\n");
        // 客户端解析器同样不能被恶意服务端搞崩
        let mut rng = Rng::new(4);
        for _ in 0..20_000 {
            let n = rng.below(40) as usize;
            let alphabet = b"*$+-:\r\n0123456789ab";
            let junk: Vec<u8> = (0..n).map(|_| alphabet[rng.below(alphabet.len() as u64) as usize]).collect();
            let _ = parse_reply(&junk, 0);
        }
        for bad in [&b"\r\n"[..], b"\n", b"+\n", b"\r\r\n"] {
            assert!(parse_reply(bad, 0).is_err(), "{bad:?}");
        }
        let deep: Vec<u8> = b"*1\r\n".repeat(10_000);
        assert!(parse_reply(&deep, 0).is_err());
    }
}
