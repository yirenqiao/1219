//! 数据命令的实现。所有命令都针对 `Store` 抽象编写：
//! 只读命令跑在快照上（不加锁），写命令和 MULTI/EXEC 跑在引擎的写事务里。

use super::resp::Reply;
use crate::engine::format::prefix_end;
use crate::engine::{Entry, ScanFn, Snapshot, Txn};
use crate::i18n::Result;
use crate::util::glob::{glob_match, literal_prefix};

pub trait Store {
    fn now(&self) -> u64;
    fn get(&mut self, key: &[u8]) -> Result<Option<Entry>>;
    fn put(&mut self, key: &[u8], value: &[u8], expire: u64);
    fn del(&mut self, key: &[u8]);
    fn scan(&mut self, start: &[u8], end: Option<&[u8]>, f: &mut ScanFn) -> Result<()>;

    // 事务必须合并未提交的写入。普通快照则可省去值的复制。
    fn scan_keys(&mut self, start: &[u8], end: Option<&[u8]>, f: &mut dyn FnMut(&[u8]) -> bool) -> Result<()> {
        self.scan(start, end, &mut |key, _, _| f(key))
    }
}

impl Store for Txn<'_> {
    fn now(&self) -> u64 {
        Txn::now(self)
    }
    fn get(&mut self, key: &[u8]) -> Result<Option<Entry>> {
        Txn::get(self, key)
    }
    fn put(&mut self, key: &[u8], value: &[u8], expire: u64) {
        Txn::put(self, key, value, expire)
    }
    fn del(&mut self, key: &[u8]) {
        Txn::delete(self, key)
    }
    fn scan(&mut self, start: &[u8], end: Option<&[u8]>, f: &mut ScanFn) -> Result<()> {
        Txn::scan(self, start, end, f)
    }
}

/// 只读视图：基于快照，不阻塞写入。
pub struct ReadStore {
    pub snap: Snapshot,
    pub now: u64,
}

impl Store for ReadStore {
    fn now(&self) -> u64 {
        self.now
    }
    fn get(&mut self, key: &[u8]) -> Result<Option<Entry>> {
        self.snap.get(key)
    }
    fn put(&mut self, _key: &[u8], _value: &[u8], _expire: u64) {
        debug_assert!(false, "只读视图上不会执行写命令");
    }
    fn del(&mut self, _key: &[u8]) {
        debug_assert!(false, "只读视图上不会执行写命令");
    }
    fn scan_keys(&mut self, start: &[u8], end: Option<&[u8]>, f: &mut dyn FnMut(&[u8]) -> bool) -> Result<()> {
        let mut it = self.snap.iter(start, end);
        while let Some((key, _)) = it.next_key()? {
            if !f(&key) {
                break;
            }
        }
        Ok(())
    }
    fn scan(&mut self, start: &[u8], end: Option<&[u8]>, f: &mut ScanFn) -> Result<()> {
        let mut it = self.snap.iter(start, end);
        while let Some((k, v, x)) = it.next()? {
            if !f(&k, &v, x) {
                break;
            }
        }
        Ok(())
    }
}

pub const FLAG_WRITE: u8 = 1;
pub const FLAG_READ: u8 = 2;
/// 连接 / 服务级命令（不经过 Store）。
pub const FLAG_CONN: u8 = 4;
/// 未认证时也允许。
pub const FLAG_NOAUTH: u8 = 8;
/// 可能很慢（全量扫描）。
pub const FLAG_SLOW: u8 = 16;
/// 管理类。
pub const FLAG_ADMIN: u8 = 32;

/// 命令表项：名称（小写）、参数个数（负数表示“至少”）、标志、键的位置（first, last, step）。
pub struct Spec {
    pub name: &'static str,
    pub arity: i32,
    pub flags: u8,
    pub keys: (i32, i32, i32),
}

const fn s(name: &'static str, arity: i32, flags: u8, first: i32, last: i32, step: i32) -> Spec {
    Spec { name, arity, flags, keys: (first, last, step) }
}

pub static COMMANDS: &[Spec] = &[
    s("get", 2, FLAG_READ, 1, 1, 1),
    s("set", -3, FLAG_WRITE, 1, 1, 1),
    s("setnx", 3, FLAG_WRITE, 1, 1, 1),
    s("setex", 4, FLAG_WRITE, 1, 1, 1),
    s("psetex", 4, FLAG_WRITE, 1, 1, 1),
    s("getset", 3, FLAG_WRITE, 1, 1, 1),
    s("getdel", 2, FLAG_WRITE, 1, 1, 1),
    s("getex", -2, FLAG_WRITE, 1, 1, 1),
    s("mget", -2, FLAG_READ, 1, -1, 1),
    s("mset", -3, FLAG_WRITE, 1, -1, 2),
    s("msetnx", -3, FLAG_WRITE, 1, -1, 2),
    s("del", -2, FLAG_WRITE, 1, -1, 1),
    s("unlink", -2, FLAG_WRITE, 1, -1, 1),
    s("exists", -2, FLAG_READ, 1, -1, 1),
    s("incr", 2, FLAG_WRITE, 1, 1, 1),
    s("decr", 2, FLAG_WRITE, 1, 1, 1),
    s("incrby", 3, FLAG_WRITE, 1, 1, 1),
    s("decrby", 3, FLAG_WRITE, 1, 1, 1),
    s("incrbyfloat", 3, FLAG_WRITE, 1, 1, 1),
    s("append", 3, FLAG_WRITE, 1, 1, 1),
    s("strlen", 2, FLAG_READ, 1, 1, 1),
    s("getrange", 4, FLAG_READ, 1, 1, 1),
    s("substr", 4, FLAG_READ, 1, 1, 1),
    s("setrange", 4, FLAG_WRITE, 1, 1, 1),
    s("expire", -3, FLAG_WRITE, 1, 1, 1),
    s("pexpire", -3, FLAG_WRITE, 1, 1, 1),
    s("expireat", -3, FLAG_WRITE, 1, 1, 1),
    s("pexpireat", -3, FLAG_WRITE, 1, 1, 1),
    s("persist", 2, FLAG_WRITE, 1, 1, 1),
    s("ttl", 2, FLAG_READ, 1, 1, 1),
    s("pttl", 2, FLAG_READ, 1, 1, 1),
    s("expiretime", 2, FLAG_READ, 1, 1, 1),
    s("pexpiretime", 2, FLAG_READ, 1, 1, 1),
    s("type", 2, FLAG_READ, 1, 1, 1),
    s("keys", 2, FLAG_READ | FLAG_SLOW, 0, 0, 0),
    s("scan", -2, FLAG_READ, 0, 0, 0),
    s("dbsize", 1, FLAG_READ | FLAG_SLOW, 0, 0, 0),
    s("strata.range", -3, FLAG_READ, 0, 0, 0),
    s("strata.prefix", -2, FLAG_READ, 0, 0, 0),
    s("flushdb", -1, FLAG_CONN | FLAG_WRITE, 0, 0, 0),
    s("flushall", -1, FLAG_CONN | FLAG_WRITE, 0, 0, 0),
    s("multi", 1, FLAG_CONN, 0, 0, 0),
    s("exec", 1, FLAG_CONN, 0, 0, 0),
    s("discard", 1, FLAG_CONN, 0, 0, 0),
    s("watch", -2, FLAG_CONN, 1, -1, 1),
    s("unwatch", 1, FLAG_CONN, 0, 0, 0),
    s("ping", -1, FLAG_CONN, 0, 0, 0),
    s("echo", 2, FLAG_CONN, 0, 0, 0),
    s("auth", -2, FLAG_CONN | FLAG_NOAUTH, 0, 0, 0),
    s("hello", -1, FLAG_CONN | FLAG_NOAUTH, 0, 0, 0),
    s("quit", -1, FLAG_CONN | FLAG_NOAUTH, 0, 0, 0),
    s("reset", 1, FLAG_CONN | FLAG_NOAUTH, 0, 0, 0),
    s("select", 2, FLAG_CONN, 0, 0, 0),
    s("time", 1, FLAG_CONN, 0, 0, 0),
    s("info", -1, FLAG_CONN, 0, 0, 0),
    s("config", -2, FLAG_CONN | FLAG_ADMIN, 0, 0, 0),
    s("command", -1, FLAG_CONN, 0, 0, 0),
    s("client", -2, FLAG_CONN, 0, 0, 0),
    s("slowlog", -2, FLAG_CONN | FLAG_ADMIN, 0, 0, 0),
    s("strata.backup", -1, FLAG_CONN | FLAG_ADMIN, 0, 0, 0),
    s("strata.compact", 1, FLAG_CONN | FLAG_ADMIN, 0, 0, 0),
    s("strata.flush", 1, FLAG_CONN | FLAG_ADMIN, 0, 0, 0),
    s("strata.verify", 1, FLAG_CONN | FLAG_ADMIN, 0, 0, 0),
    s("strata.stats", 1, FLAG_CONN | FLAG_ADMIN, 0, 0, 0),
];

pub fn lookup(name_lower: &str) -> Option<&'static Spec> {
    COMMANDS.iter().find(|c| c.name == name_lower)
}

/// 命令里各个键参数的下标。
pub fn key_indexes(spec: &Spec, argc: usize) -> Vec<usize> {
    let (first, last, step) = spec.keys;
    if first <= 0 || step <= 0 {
        return Vec::new();
    }
    let last = if last < 0 { argc as i32 + last } else { last };
    let mut v = Vec::new();
    let mut i = first;
    while i <= last && (i as usize) < argc {
        v.push(i as usize);
        i += step;
    }
    v
}

pub const ERR_NOT_INT: &str = "ERR value is not an integer or out of range";
pub const ERR_SYNTAX: &str = "ERR syntax error";
const ERR_OVERFLOW: &str = "ERR increment or decrement would overflow";
const ERR_NOT_FLOAT: &str = "ERR value is not a valid float";

/// 与 Redis 的 string2ll 一致的严格整数解析：不允许空白、正号、前导零。
pub fn parse_i64(b: &[u8]) -> Option<i64> {
    if b.is_empty() || b.len() > 20 {
        return None;
    }
    let (neg, digits) = if b[0] == b'-' { (true, &b[1..]) } else { (false, b) };
    if digits.is_empty() || !digits.iter().all(|c| c.is_ascii_digit()) {
        return None;
    }
    if digits.len() > 1 && digits[0] == b'0' {
        return None;
    }
    if neg && digits == b"0" {
        return None;
    }
    let mut v: i64 = 0;
    for d in digits {
        let d = (d - b'0') as i64;
        v = v.checked_mul(10)?;
        v = if neg { v.checked_sub(d)? } else { v.checked_add(d)? };
    }
    Some(v)
}

fn parse_f64(b: &[u8]) -> Option<f64> {
    let s = std::str::from_utf8(b).ok()?;
    if s.is_empty() || s.starts_with(char::is_whitespace) || s.ends_with(char::is_whitespace) {
        return None;
    }
    let lower = s.to_ascii_lowercase();
    if lower.contains("nan") {
        return None;
    }
    s.parse::<f64>().ok()
}

/// 浮点数的输出格式：最短的、能精确还原的十进制表示，不用科学计数法。
fn format_f64(v: f64) -> String {
    let s = format!("{}", v);
    if s == "-0" {
        "0".into()
    } else {
        s
    }
}

fn upper(b: &[u8]) -> String {
    String::from_utf8_lossy(b).to_ascii_uppercase()
}

/// 应答大小的预算：超出输出缓冲上限时提前中止，而不是先把巨大的应答攒在内存里。
pub struct Budget {
    used: usize,
    limit: usize,
}

impl Budget {
    pub fn new(limit: usize) -> Budget {
        Budget { used: 0, limit }
    }
    /// 记一笔；超限返回 false。
    pub fn take(&mut self, n: usize) -> bool {
        self.used = self.used.saturating_add(n + 16);
        self.used <= self.limit
    }
    pub fn exceeded() -> Reply {
        Reply::err("ERR reply exceeds output-buffer-limit; narrow the query (use SCAN, MATCH or LIMIT)")
    }
}

pub struct Ctx<'a> {
    pub max_value: usize,
    pub output_limit: usize,
    pub cursors: &'a super::core::Cursors,
    pub metrics: &'a super::metrics::Metrics,
}

fn ttl_ms(e: &Entry, now: u64) -> i64 {
    if e.expire == 0 {
        -1
    } else {
        e.expire.saturating_sub(now) as i64
    }
}

/// 把“相对 / 绝对、秒 / 毫秒”的过期参数换算成绝对的 Unix 毫秒。
/// Ok(None) 表示时间已经过去；Err 表示数值非法或溢出。
fn abs_expire(arg: &[u8], unit_ms: i64, relative: bool, now: u64, cmd: &str) -> std::result::Result<Option<u64>, Reply> {
    let invalid = || Reply::err(format!("ERR invalid expire time in '{}' command", cmd));
    let v = parse_i64(arg).ok_or_else(|| Reply::err(ERR_NOT_INT))?;
    let ms = v.checked_mul(unit_ms).ok_or_else(invalid)?;
    let abs = if relative { ms.checked_add(now as i64).ok_or_else(invalid)? } else { ms };
    if abs <= now as i64 {
        Ok(None)
    } else {
        Ok(Some(abs as u64))
    }
}

/// 执行一条数据命令。`args[0]` 是命令名，`name` 是它的小写形式；参数个数已经校验过。
pub fn run(name: &str, args: &[Vec<u8>], st: &mut dyn Store, cx: &Ctx) -> Result<Reply> {
    let now = st.now();
    let too_big = || Reply::err("ERR string exceeds maximum allowed size (max-value-size)");
    let hit = |found: bool| {
        let c = if found { &cx.metrics.keyspace_hits } else { &cx.metrics.keyspace_misses };
        c.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    };
    Ok(match name {
        "get" => {
            let e = st.get(&args[1])?;
            hit(e.is_some());
            e.map(|e| Reply::Bulk(e.value)).unwrap_or(Reply::Nil)
        }
        "set" => {
            let (mut nx, mut xx, mut get, mut keepttl) = (false, false, false, false);
            let mut expire: Option<Option<u64>> = None;
            let mut i = 3;
            while i < args.len() {
                let opt = upper(&args[i]);
                match opt.as_str() {
                    "NX" if !xx => nx = true,
                    "XX" if !nx => xx = true,
                    "GET" => get = true,
                    "KEEPTTL" if expire.is_none() => keepttl = true,
                    "EX" | "PX" | "EXAT" | "PXAT" if expire.is_none() && !keepttl && i + 1 < args.len() => {
                        let unit = if opt.starts_with('E') { 1000 } else { 1 };
                        let relative = !opt.ends_with("AT");
                        let raw = match parse_i64(&args[i + 1]) {
                            Some(v) => v,
                            None => return Ok(Reply::err(ERR_NOT_INT)),
                        };
                        if raw <= 0 {
                            return Ok(Reply::err("ERR invalid expire time in 'set' command"));
                        }
                        match abs_expire(&args[i + 1], unit, relative, now, "set") {
                            Ok(x) => expire = Some(x),
                            Err(r) => return Ok(r),
                        }
                        i += 1;
                    }
                    _ => return Ok(Reply::err(ERR_SYNTAX)),
                }
                i += 1;
            }
            let old = if nx || xx || get || keepttl { st.get(&args[1])? } else { None };
            let allowed = !(nx && old.is_some() || xx && old.is_none());
            if allowed {
                match expire {
                    Some(None) => st.del(&args[1]), // 过期时间已经过去：等价于写入后立即过期
                    Some(Some(x)) => st.put(&args[1], &args[2], x),
                    None => st.put(&args[1], &args[2], if keepttl { old.as_ref().map(|e| e.expire).unwrap_or(0) } else { 0 }),
                }
            }
            if get {
                old.map(|e| Reply::Bulk(e.value)).unwrap_or(Reply::Nil)
            } else if allowed {
                Reply::ok()
            } else {
                Reply::Nil
            }
        }
        "setnx" => {
            if st.get(&args[1])?.is_some() {
                Reply::Int(0)
            } else {
                st.put(&args[1], &args[2], 0);
                Reply::Int(1)
            }
        }
        "setex" | "psetex" => {
            let raw = match parse_i64(&args[2]) {
                Some(v) => v,
                None => return Ok(Reply::err(ERR_NOT_INT)),
            };
            if raw <= 0 {
                return Ok(Reply::err(format!("ERR invalid expire time in '{}' command", name)));
            }
            match abs_expire(&args[2], if name == "setex" { 1000 } else { 1 }, true, now, name) {
                Ok(Some(x)) => st.put(&args[1], &args[3], x),
                Ok(None) => st.del(&args[1]),
                Err(r) => return Ok(r),
            }
            Reply::ok()
        }
        "getset" => {
            let old = st.get(&args[1])?;
            st.put(&args[1], &args[2], 0);
            old.map(|e| Reply::Bulk(e.value)).unwrap_or(Reply::Nil)
        }
        "getdel" => match st.get(&args[1])? {
            Some(e) => {
                st.del(&args[1]);
                Reply::Bulk(e.value)
            }
            None => Reply::Nil,
        },
        "getex" => {
            // GETEX key [EX s | PX ms | EXAT ts | PXAT ms | PERSIST]
            let mut action: Option<Option<u64>> = None; // Some(None)=PERSIST 或已过去
            let mut delete = false;
            if args.len() > 2 {
                let opt = upper(&args[2]);
                match (opt.as_str(), args.len()) {
                    ("PERSIST", 3) => action = Some(Some(0)),
                    ("EX" | "PX" | "EXAT" | "PXAT", 4) => {
                        let unit = if opt.starts_with('E') { 1000 } else { 1 };
                        let raw = match parse_i64(&args[3]) {
                            Some(v) => v,
                            None => return Ok(Reply::err(ERR_NOT_INT)),
                        };
                        if raw <= 0 {
                            return Ok(Reply::err("ERR invalid expire time in 'getex' command"));
                        }
                        match abs_expire(&args[3], unit, !opt.ends_with("AT"), now, "getex") {
                            Ok(Some(x)) => action = Some(Some(x)),
                            Ok(None) => delete = true,
                            Err(r) => return Ok(r),
                        }
                    }
                    _ => return Ok(Reply::err(ERR_SYNTAX)),
                }
            }
            match st.get(&args[1])? {
                Some(e) => {
                    if delete {
                        st.del(&args[1]);
                    } else if let Some(Some(x)) = action {
                        if x != e.expire {
                            st.put(&args[1], &e.value, x);
                        }
                    }
                    Reply::Bulk(e.value)
                }
                None => Reply::Nil,
            }
        }
        "mget" => {
            let mut out = Vec::with_capacity(args.len() - 1);
            let mut budget = Budget::new(cx.output_limit);
            for k in &args[1..] {
                match st.get(k)? {
                    Some(e) => {
                        if !budget.take(e.value.len()) {
                            return Ok(Budget::exceeded());
                        }
                        out.push(Reply::Bulk(e.value));
                    }
                    None => out.push(Reply::Nil),
                }
            }
            Reply::Array(out)
        }
        "mset" | "msetnx" => {
            if args.len() % 2 != 1 {
                return Ok(Reply::err(format!("ERR wrong number of arguments for '{}' command", name)));
            }
            if name == "msetnx" {
                for kv in args[1..].chunks(2) {
                    if st.get(&kv[0])?.is_some() {
                        return Ok(Reply::Int(0));
                    }
                }
            }
            for kv in args[1..].chunks(2) {
                st.put(&kv[0], &kv[1], 0);
            }
            if name == "mset" {
                Reply::ok()
            } else {
                Reply::Int(1)
            }
        }
        "del" | "unlink" => {
            let mut n = 0;
            for k in &args[1..] {
                if st.get(k)?.is_some() {
                    st.del(k);
                    n += 1;
                }
            }
            Reply::Int(n)
        }
        "exists" => {
            let mut n = 0;
            for k in &args[1..] {
                if st.get(k)?.is_some() {
                    n += 1;
                }
            }
            Reply::Int(n)
        }
        "incr" | "decr" | "incrby" | "decrby" => {
            let delta = match name {
                "incr" => 1,
                "decr" => -1,
                _ => match parse_i64(&args[2]) {
                    Some(v) if name == "incrby" => v,
                    // DECRBY i64::MIN 取负会溢出
                    Some(v) => match v.checked_neg() {
                        Some(n) => n,
                        None => return Ok(Reply::err("ERR decrement would overflow")),
                    },
                    None => return Ok(Reply::err(ERR_NOT_INT)),
                },
            };
            let old = st.get(&args[1])?;
            let cur = match &old {
                Some(e) => match parse_i64(&e.value) {
                    Some(v) => v,
                    None => return Ok(Reply::err(ERR_NOT_INT)),
                },
                None => 0,
            };
            let next = match cur.checked_add(delta) {
                Some(v) => v,
                None => return Ok(Reply::err(ERR_OVERFLOW)),
            };
            st.put(&args[1], next.to_string().as_bytes(), old.map(|e| e.expire).unwrap_or(0));
            Reply::Int(next)
        }
        "incrbyfloat" => {
            let delta = match parse_f64(&args[2]) {
                Some(v) => v,
                None => return Ok(Reply::err(ERR_NOT_FLOAT)),
            };
            let old = st.get(&args[1])?;
            let cur = match &old {
                Some(e) => match parse_f64(&e.value) {
                    Some(v) => v,
                    None => return Ok(Reply::err(ERR_NOT_FLOAT)),
                },
                None => 0.0,
            };
            let next = cur + delta;
            if !next.is_finite() {
                return Ok(Reply::err("ERR increment would produce NaN or Infinity"));
            }
            let text = format_f64(next);
            st.put(&args[1], text.as_bytes(), old.map(|e| e.expire).unwrap_or(0));
            Reply::Bulk(text.into_bytes())
        }
        "append" => {
            let old = st.get(&args[1])?;
            let (mut v, expire) = old.map(|e| (e.value, e.expire)).unwrap_or((Vec::new(), 0));
            if v.len() + args[2].len() > cx.max_value {
                return Ok(too_big());
            }
            v.extend_from_slice(&args[2]);
            st.put(&args[1], &v, expire);
            Reply::Int(v.len() as i64)
        }
        "strlen" => Reply::Int(st.get(&args[1])?.map(|e| e.value.len()).unwrap_or(0) as i64),
        "getrange" | "substr" => {
            let (start, end) = match (parse_i64(&args[2]), parse_i64(&args[3])) {
                (Some(a), Some(b)) => (a, b),
                _ => return Ok(Reply::err(ERR_NOT_INT)),
            };
            let v = st.get(&args[1])?.map(|e| e.value).unwrap_or_default();
            let len = v.len() as i64;
            let mut s0 = if start < 0 { len.saturating_add(start) } else { start };
            let mut e0 = if end < 0 { len.saturating_add(end) } else { end };
            s0 = s0.max(0);
            e0 = e0.max(0).min(len - 1);
            if len == 0 || s0 > e0 {
                Reply::Bulk(Vec::new())
            } else {
                Reply::Bulk(v[s0 as usize..=e0 as usize].to_vec())
            }
        }
        "setrange" => {
            let off = match parse_i64(&args[2]) {
                Some(v) if v >= 0 => v as usize,
                Some(_) => return Ok(Reply::err("ERR offset is out of range")),
                None => return Ok(Reply::err(ERR_NOT_INT)),
            };
            let old = st.get(&args[1])?;
            let (mut v, expire) = old.map(|e| (e.value, e.expire)).unwrap_or((Vec::new(), 0));
            if args[3].is_empty() {
                return Ok(Reply::Int(v.len() as i64));
            }
            let end = match off.checked_add(args[3].len()) {
                Some(e) if e <= cx.max_value => e,
                _ => return Ok(too_big()),
            };
            if v.len() < end {
                v.resize(end, 0);
            }
            v[off..end].copy_from_slice(&args[3]);
            st.put(&args[1], &v, expire);
            Reply::Int(v.len() as i64)
        }
        "expire" | "pexpire" | "expireat" | "pexpireat" => {
            let (mut nx, mut xx, mut gt, mut lt) = (false, false, false, false);
            for o in &args[3..] {
                match upper(o).as_str() {
                    "NX" => nx = true,
                    "XX" => xx = true,
                    "GT" => gt = true,
                    "LT" => lt = true,
                    other => return Ok(Reply::err(format!("ERR Unsupported option {}", other))),
                }
            }
            if nx && (xx || gt || lt) {
                return Ok(Reply::err("ERR NX and XX, GT or LT options at the same time are not compatible"));
            }
            if gt && lt {
                return Ok(Reply::err("ERR GT and LT options at the same time are not compatible"));
            }
            let unit = if name == "expire" || name == "expireat" { 1000 } else { 1 };
            let when = match abs_expire(&args[2], unit, !name.ends_with("at"), now, name) {
                Ok(w) => w,
                Err(r) => return Ok(r),
            };
            let e = match st.get(&args[1])? {
                Some(e) => e,
                None => return Ok(Reply::Int(0)),
            };
            // 没有过期时间的键视为“无穷远”
            let cur = if e.expire == 0 { u64::MAX } else { e.expire };
            let new = when.unwrap_or(0);
            if (nx && e.expire != 0) || (xx && e.expire == 0) || (gt && new <= cur) || (lt && new >= cur) {
                return Ok(Reply::Int(0));
            }
            match when {
                Some(x) => st.put(&args[1], &e.value, x),
                None => st.del(&args[1]),
            }
            Reply::Int(1)
        }
        "persist" => match st.get(&args[1])? {
            Some(e) if e.expire != 0 => {
                st.put(&args[1], &e.value, 0);
                Reply::Int(1)
            }
            _ => Reply::Int(0),
        },
        "ttl" | "pttl" => match st.get(&args[1])? {
            None => Reply::Int(-2),
            Some(e) => {
                let ms = ttl_ms(&e, now);
                if ms < 0 {
                    Reply::Int(-1)
                } else if name == "ttl" {
                    Reply::Int((ms + 500) / 1000)
                } else {
                    Reply::Int(ms)
                }
            }
        },
        "expiretime" | "pexpiretime" => match st.get(&args[1])? {
            None => Reply::Int(-2),
            Some(e) if e.expire == 0 => Reply::Int(-1),
            Some(e) => Reply::Int(if name == "expiretime" { (e.expire / 1000) as i64 } else { e.expire as i64 }),
        },
        "type" => Reply::Simple(if st.get(&args[1])?.is_some() { "string" } else { "none" }.into()),
        "keys" => {
            let pattern = &args[1];
            let prefix = literal_prefix(pattern);
            let end = prefix_end(&prefix);
            let mut out = Vec::new();
            let mut budget = Budget::new(cx.output_limit);
            let mut over = false;
            st.scan_keys(&prefix, end.as_deref(), &mut |k| {
                if glob_match(pattern, k) {
                    if !budget.take(k.len()) {
                        over = true;
                        return false;
                    }
                    out.push(Reply::Bulk(k.to_vec()));
                }
                true
            })?;
            if over {
                Budget::exceeded()
            } else {
                Reply::Array(out)
            }
        }
        "dbsize" => {
            let mut n = 0i64;
            st.scan_keys(b"", None, &mut |_| {
                n += 1;
                true
            })?;
            Reply::Int(n)
        }
        "scan" => {
            let mut pattern: Option<&[u8]> = None;
            let mut count = 10usize;
            let mut i = 2;
            while i < args.len() {
                let opt = upper(&args[i]);
                if i + 1 >= args.len() {
                    return Ok(Reply::err(ERR_SYNTAX));
                }
                match opt.as_str() {
                    "MATCH" => pattern = Some(&args[i + 1]),
                    "COUNT" => match parse_i64(&args[i + 1]) {
                        Some(n) if n >= 1 => count = (n as u64).min(100_000) as usize,
                        Some(_) => return Ok(Reply::err(ERR_SYNTAX)),
                        None => return Ok(Reply::err(ERR_NOT_INT)),
                    },
                    "TYPE" => {
                        if upper(&args[i + 1]) != "STRING" {
                            // 只有字符串类型：其他类型的过滤结果永远为空
                            return Ok(Reply::Array(vec![Reply::bulk("0"), Reply::Array(vec![])]));
                        }
                    }
                    _ => return Ok(Reply::err(ERR_SYNTAX)),
                }
                i += 2;
            }
            // 游标是服务端保存的续扫位置的编号
            let resume: Option<Vec<u8>> = match args[1].as_slice() {
                b"0" => None,
                c => match std::str::from_utf8(c).ok().and_then(|s| s.parse::<u64>().ok()).and_then(|id| cx.cursors.get(id)) {
                    Some(k) => Some(k),
                    None => return Ok(Reply::err("ERR invalid cursor")),
                },
            };
            let prefix = pattern.map(literal_prefix).unwrap_or_default();
            let end = prefix_end(&prefix);
            // 从“上次最后一个键”之后继续：键 + \0 是严格大于它的最小键
            let mut start = prefix.clone();
            if let Some(r) = &resume {
                let mut after = r.clone();
                after.push(0);
                if after > start {
                    start = after;
                }
            }
            let mut out = Vec::new();
            let mut examined = 0usize;
            let mut last: Option<Vec<u8>> = None;
            let mut more = false;
            let mut budget = Budget::new(cx.output_limit);
            let mut over = false;
            st.scan_keys(&start, end.as_deref(), &mut |k| {
                if examined >= count {
                    more = true;
                    return false;
                }
                examined += 1;
                if examined == count {
                    last = Some(k.to_vec());
                }
                if pattern.map(|p| glob_match(p, k)).unwrap_or(true) {
                    if !budget.take(k.len()) {
                        over = true;
                        return false;
                    }
                    out.push(Reply::Bulk(k.to_vec()));
                }
                true
            })?;
            if over {
                return Ok(Budget::exceeded());
            }
            let next = match (more, last) {
                (true, Some(k)) => cx.cursors.put(k).to_string(),
                _ => "0".to_string(),
            };
            Reply::Array(vec![Reply::bulk(next), Reply::Array(out)])
        }
        "strata.range" | "strata.prefix" => {
            // STRATA.RANGE start end [LIMIT n] [KEYSONLY]   —— end 为空串表示到末尾
            // STRATA.PREFIX prefix [LIMIT n] [KEYSONLY]
            let (start, end, mut i): (Vec<u8>, Option<Vec<u8>>, usize) =
                if name == "strata.range" { (args[1].clone(), if args[2].is_empty() { None } else { Some(args[2].clone()) }, 3) } else { (args[1].clone(), prefix_end(&args[1]), 2) };
            let mut limit = 1000usize;
            let mut keys_only = false;
            while i < args.len() {
                match upper(&args[i]).as_str() {
                    "KEYSONLY" => keys_only = true,
                    "LIMIT" if i + 1 < args.len() => {
                        match parse_i64(&args[i + 1]) {
                            Some(n) if n >= 0 => limit = (n as u64).min(10_000_000) as usize,
                            _ => return Ok(Reply::err(ERR_NOT_INT)),
                        }
                        i += 1;
                    }
                    _ => return Ok(Reply::err(ERR_SYNTAX)),
                }
                i += 1;
            }
            let mut out = Vec::new();
            let mut n = 0usize;
            let mut budget = Budget::new(cx.output_limit);
            let mut over = false;
            if limit > 0 {
                let mut collect = |k: &[u8], v: &[u8]| {
                    if !budget.take(k.len() + if keys_only { 0 } else { v.len() }) {
                        over = true;
                        return false;
                    }
                    out.push(Reply::Bulk(k.to_vec()));
                    if !keys_only {
                        out.push(Reply::Bulk(v.to_vec()));
                    }
                    n += 1;
                    n < limit
                };
                if keys_only {
                    st.scan_keys(&start, end.as_deref(), &mut |k| collect(k, &[]))?;
                } else {
                    st.scan(&start, end.as_deref(), &mut |k, v, _| collect(k, v))?;
                }
            }
            if over {
                Budget::exceeded()
            } else {
                Reply::Array(out)
            }
        }
        _ => Reply::err(format!("ERR unknown command '{}'", name)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_integer_parsing() {
        for (s, v) in [("0", Some(0)), ("-1", Some(-1)), ("123", Some(123)), ("9223372036854775807", Some(i64::MAX)), ("-9223372036854775808", Some(i64::MIN))] {
            assert_eq!(parse_i64(s.as_bytes()), v, "{s}");
        }
        for s in ["", "-", "+1", " 1", "1 ", "01", "-0", "1.0", "0x10", "9223372036854775808", "-9223372036854775809", "1e3", "١", "99999999999999999999999"] {
            assert_eq!(parse_i64(s.as_bytes()), None, "{s:?}");
        }
    }

    #[test]
    fn floats() {
        assert_eq!(parse_f64(b"1.5"), Some(1.5));
        assert_eq!(parse_f64(b"-2e3"), Some(-2000.0));
        assert_eq!(parse_f64(b" 1"), None);
        assert_eq!(parse_f64(b"nan"), None);
        assert_eq!(parse_f64(b""), None);
        assert_eq!(parse_f64(b"abc"), None);
        assert_eq!(format_f64(10.5), "10.5");
        assert_eq!(format_f64(3.0), "3");
        assert_eq!(format_f64(-0.0), "0");
        assert_eq!(format_f64(5.0e3), "5000");
        assert_eq!(format_f64(1e21), "1000000000000000000000");
    }

    #[test]
    fn command_table_is_consistent() {
        let mut names = std::collections::HashSet::new();
        for c in COMMANDS {
            assert!(names.insert(c.name), "重复的命令 {}", c.name);
            assert_eq!(c.name, c.name.to_ascii_lowercase());
            assert!(c.arity != 0);
            let kinds = [FLAG_WRITE | FLAG_CONN, FLAG_READ, FLAG_CONN, FLAG_WRITE];
            assert!(kinds.contains(&(c.flags & (FLAG_WRITE | FLAG_READ | FLAG_CONN))), "{} 的类别标志不明确", c.name);
        }
        let mset = lookup("mset").unwrap();
        assert_eq!(key_indexes(mset, 5), vec![1, 3]);
        assert_eq!(key_indexes(lookup("del").unwrap(), 4), vec![1, 2, 3]);
        assert_eq!(key_indexes(lookup("get").unwrap(), 2), vec![1]);
        assert_eq!(key_indexes(lookup("ping").unwrap(), 1), Vec::<usize>::new());
    }
}
