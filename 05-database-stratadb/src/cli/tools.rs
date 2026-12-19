//! 交互式客户端与离线工具（备份、恢复、校验、合并、导出、导入、统计）。

use super::args;
use super::client::Client;
use crate::admin::render_reply;
use crate::engine::{self, Db, Options, SyncPolicy, WriteBatch};
use crate::i18n::{Error, Result};
use crate::server::resp::{split_inline, Reply};
use crate::tr;
use crate::util::codec::{base64_decode, base64_encode};
use crate::util::crc32c;
use crate::util::human_bytes;
use crate::util::json::Json;
use std::io::{BufRead, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

fn data_dir(p: &args::Parsed) -> PathBuf {
    p.get("dir").map(PathBuf::from).or_else(|| std::env::var("STRATADB_DIR").ok().filter(|s| !s.is_empty()).map(PathBuf::from)).unwrap_or_else(|| PathBuf::from("./data"))
}

fn no_extra(p: &args::Parsed, max: usize) -> Result<()> {
    match p.positional.get(max) {
        Some(extra) => Err(Error::invalid("cli.unexpected_argument", vec![("arg", extra.clone())])),
        None => Ok(()),
    }
}

/// 离线工具打开数据库时的参数：不需要每次写入都 fsync（结束时统一落盘）。
fn offline_options() -> Options {
    Options { sync: SyncPolicy::Never, ..Options::default() }
}

/// 离线工具只操作已有的数据库：目录不存在或不是数据库时报错，而不是悄悄新建一个。
fn open_existing(dir: &Path) -> Result<Db> {
    if !dir.join("CURRENT").exists() {
        return Err(Error::new("not_found", "err.not_a_database", vec![("dir", dir.display().to_string())]));
    }
    Db::open(dir, offline_options())
}

fn connect(p: &args::Parsed) -> Result<(Client, String)> {
    let host = p.get("host").unwrap_or("127.0.0.1").to_string();
    let port: u16 = p.num("port", 6380, |_| true)?;
    let addr = if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") };
    let mut c = Client::connect(&addr, Duration::from_secs(5)).map_err(|e| Error::new("io", "cli.connect_failed", vec![("addr", addr.clone()), ("detail", e.to_string())]))?;
    let password = p.get("password").map(|s| s.to_string()).or_else(|| std::env::var("STRATADB_PASSWORD").ok().filter(|s| !s.is_empty()));
    if let Some(pw) = password {
        if let Reply::Error(e) = c.cmd(&["AUTH", &pw]).map_err(|e| Error::io(&addr, e))? {
            return Err(Error::new("unauthorized", "cli.auth_failed", vec![("detail", e)]));
        }
    }
    Ok((c, addr))
}

fn show(reply: &Reply) -> String {
    let mut s = String::new();
    render_reply(reply, 0, &mut s);
    s
}

/// `stratadb cli`：带命令参数时执行一次，否则进入交互模式（从标准输入逐行读取）。
pub fn cli(argv: &[String]) -> Result<i32> {
    let p = args::parse(argv, &["host", "port", "password"], &[], &[("-h", "host"), ("-p", "port"), ("-a", "password")], true)?;
    let (mut c, addr) = connect(&p)?;
    c.set_timeout(Duration::from_secs(600));
    if !p.positional.is_empty() {
        let cmd: Vec<Vec<u8>> = p.positional.iter().map(|s| s.as_bytes().to_vec()).collect();
        let reply = c.command(&cmd).map_err(|e| Error::io(&addr, e))?;
        println!("{}", show(&reply));
        return Ok(if reply.is_error() { super::EXIT_FAIL } else { super::EXIT_OK });
    }
    let stdin = std::io::stdin();
    let interactive = std::io::IsTerminal::is_terminal(&stdin);
    if interactive {
        println!("{}", tr!("cli.repl_welcome", addr = addr));
    }
    let mut line = String::new();
    loop {
        if interactive {
            print!("{}> ", addr);
            let _ = std::io::stdout().flush();
        }
        line.clear();
        let n = stdin.lock().read_line(&mut line).map_err(|e| Error::io("stdin", e))?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.eq_ignore_ascii_case("quit") || trimmed.eq_ignore_ascii_case("exit") {
            break;
        }
        let cmd = match split_inline(trimmed.as_bytes()) {
            Some(c) if !c.is_empty() => c,
            Some(_) => continue,
            None => {
                println!("{}", tr!("cli.unbalanced_quotes"));
                continue;
            }
        };
        match c.command(&cmd) {
            Ok(reply) => println!("{}", show(&reply)),
            Err(e) => return Err(Error::new("io", "cli.connection_lost", vec![("detail", e.to_string())])),
        }
    }
    Ok(super::EXIT_OK)
}

/// `stratadb backup`：离线备份一个数据目录，或用 `--online` 让运行中的服务端做一次在线备份。
pub fn backup(argv: &[String]) -> Result<i32> {
    let p = args::parse(argv, &["dir", "host", "port", "password"], &["online"], &[("-h", "host"), ("-p", "port"), ("-a", "password")], false)?;
    no_extra(&p, 1)?;
    if p.has("online") {
        let (mut c, addr) = connect(&p)?;
        c.set_timeout(Duration::from_secs(3600));
        let mut cmd = vec![b"STRATA.BACKUP".to_vec()];
        if let Some(name) = p.positional.first() {
            cmd.push(name.as_bytes().to_vec());
        }
        return match c.command(&cmd).map_err(|e| Error::io(&addr, e))? {
            Reply::Array(items) => {
                let get = |k: &str| {
                    items.chunks(2).find(|c| matches!(&c[0], Reply::Bulk(b) if b == k.as_bytes())).map(|c| match &c[1] {
                        Reply::Bulk(b) => String::from_utf8_lossy(b).to_string(),
                        Reply::Int(i) => i.to_string(),
                        _ => String::new(),
                    })
                };
                println!(
                    "{}",
                    tr!(
                        "cli.backup_online_done",
                        name = get("name").unwrap_or_default(),
                        files = get("files").unwrap_or_default(),
                        size = human_bytes(get("bytes").and_then(|b| b.parse().ok()).unwrap_or(0)),
                        ms = get("duration_ms").unwrap_or_default()
                    )
                );
                Ok(super::EXIT_OK)
            }
            other => {
                eprintln!("{}", show(&other));
                Ok(super::EXIT_FAIL)
            }
        };
    }
    let dest = p.positional.first().ok_or_else(|| Error::invalid("cli.missing_argument", vec![("name", "DEST".into())]))?;
    let dir = data_dir(&p);
    let db = open_existing(&dir)?;
    let info = db.backup(Path::new(dest))?;
    db.close()?;
    println!("{}", tr!("cli.backup_done", dest = dest, files = info.files, size = human_bytes(info.bytes), entries = info.entries, ms = info.duration_ms));
    Ok(super::EXIT_OK)
}

pub fn restore(argv: &[String]) -> Result<i32> {
    let p = args::parse(argv, &[], &[], &[], false)?;
    no_extra(&p, 2)?;
    let (src, dest) = match (p.positional.first(), p.positional.get(1)) {
        (Some(s), Some(d)) => (s, d),
        _ => return Err(Error::invalid("cli.missing_argument", vec![("name", "BACKUP_DIR DATA_DIR".into())])),
    };
    let info = engine::restore(Path::new(src), Path::new(dest))?;
    println!("{}", tr!("cli.restore_done", src = src, dest = dest, files = info.files, size = human_bytes(info.bytes), ms = info.duration_ms));
    Ok(super::EXIT_OK)
}

pub fn verify(argv: &[String]) -> Result<i32> {
    let p = args::parse(argv, &["dir"], &[], &[], false)?;
    no_extra(&p, 0)?;
    let dir = data_dir(&p);
    let started = std::time::Instant::now();
    let rep = engine::verify_dir(&dir)?;
    println!("{}", tr!("verify.summary", dir = dir.display(), tables = rep.tables, blocks = rep.blocks, entries = rep.entries, size = human_bytes(rep.bytes), ms = started.elapsed().as_millis()));
    println!("{}", tr!("verify.wal", files = rep.wal_files, records = rep.wal_records));
    if rep.wal_torn_bytes > 0 {
        println!("{}", tr!("verify.torn_tail", bytes = rep.wal_torn_bytes));
    }
    if rep.ok() {
        println!("{}", tr!("verify.ok"));
        Ok(super::EXIT_OK)
    } else {
        for e in &rep.errors {
            eprintln!("{}", tr!("verify.problem", detail = e));
        }
        eprintln!("{}", tr!("verify.failed", count = rep.errors.len()));
        Ok(super::EXIT_FAIL)
    }
}

pub fn compact(argv: &[String]) -> Result<i32> {
    let p = args::parse(argv, &["dir"], &[], &[], false)?;
    no_extra(&p, 0)?;
    let dir = data_dir(&p);
    let db = open_existing(&dir)?;
    let before = db.stats();
    let started = std::time::Instant::now();
    db.compact_all()?;
    let after = db.stats();
    db.close()?;
    println!(
        "{}",
        tr!(
            "cli.compact_done",
            before_files = before.sst_files,
            before_size = human_bytes(before.sst_bytes),
            after_files = after.sst_files,
            after_size = human_bytes(after.sst_bytes),
            entries = after.sst_entries,
            ms = started.elapsed().as_millis()
        )
    );
    Ok(super::EXIT_OK)
}

pub fn stats(argv: &[String]) -> Result<i32> {
    let p = args::parse(argv, &["dir"], &[], &[], false)?;
    no_extra(&p, 0)?;
    let dir = data_dir(&p);
    let db = open_existing(&dir)?;
    let st = db.stats();
    let mut live = 0u64;
    let mut live_bytes = 0u64;
    let mut with_ttl = 0u64;
    let mut it = db.iter(b"", None);
    while let Some((k, v, x)) = it.next()? {
        live += 1;
        live_bytes += (k.len() + v.len()) as u64;
        if x != 0 {
            with_ttl += 1;
        }
    }
    drop(it);
    println!("{}", tr!("stats.title", dir = dir.display()));
    println!("{}", tr!("stats.keys", live = live, ttl = with_ttl, size = human_bytes(live_bytes)));
    println!("{}", tr!("stats.disk", size = human_bytes(st.disk_bytes), files = st.sst_files, entries = st.sst_entries, seq = st.last_seq));
    println!("{}", tr!("stats.levels_header"));
    for l in &st.levels {
        if l.files > 0 || l.level <= 1 {
            println!("  L{}  {:>5}  {:>12}  {:>12}", l.level, l.files, human_bytes(l.bytes), l.entries);
        }
    }
    let info = db.recovery_info();
    println!("{}", tr!("stats.recovery", records = info.wal_records, ms = info.duration_ms));
    db.close()?;
    Ok(super::EXIT_OK)
}

/// 导出格式（JSON Lines，可移植）：
/// 第一行 `{"stratadb_dump":1,...}`；之后每行一个键 `{"k":base64,"v":base64,"x":过期时间毫秒}`；
/// 最后一行 `{"end":true,"count":N,"crc32c":C}`，C 是所有键、值、过期时间依次累加的 CRC-32C。
pub fn dump(argv: &[String]) -> Result<i32> {
    let p = args::parse(argv, &["dir", "output"], &[], &[("-o", "output")], false)?;
    no_extra(&p, 0)?;
    let dir = data_dir(&p);
    let db = open_existing(&dir)?;
    let out_name = p.get("output").unwrap_or("-").to_string();
    let sink: Box<dyn Write> = if out_name == "-" { Box::new(std::io::stdout().lock()) } else { Box::new(std::fs::File::create(&out_name).map_err(|e| Error::io(&out_name, e))?) };
    let mut w = BufWriter::with_capacity(1 << 20, sink);
    let io = |e: std::io::Error| Error::io(&out_name, e);
    let snap = db.snapshot();
    writeln!(w, "{}", Json::obj(vec![("stratadb_dump", Json::num(1)), ("version", Json::str(crate::VERSION)), ("created_ms", Json::uint(crate::util::system_now_ms()))]).encode()).map_err(io)?;
    let mut it = snap.iter(b"", None);
    let mut count = 0u64;
    let mut crc = 0u32;
    while let Some((k, v, x)) = it.next()? {
        crc = crc32c::extend(crc, &k);
        crc = crc32c::extend(crc, &v);
        crc = crc32c::extend(crc, &x.to_le_bytes());
        writeln!(w, "{{\"k\":\"{}\",\"v\":\"{}\",\"x\":{}}}", base64_encode(&k), base64_encode(&v), x).map_err(io)?;
        count += 1;
    }
    writeln!(w, "{}", Json::obj(vec![("end", Json::Bool(true)), ("count", Json::uint(count)), ("crc32c", Json::uint(crc as u64))]).encode()).map_err(io)?;
    w.flush().map_err(io)?;
    drop(w);
    drop(it);
    drop(snap);
    db.close()?;
    eprintln!("{}", tr!("cli.dump_done", count = count, output = if out_name == "-" { "stdout".to_string() } else { out_name.clone() }));
    Ok(super::EXIT_OK)
}

struct DumpRecord {
    key: Vec<u8>,
    value: Vec<u8>,
    expire: u64,
}

enum DumpLine {
    Record(DumpRecord),
    End { count: u64, crc: u32 },
}

fn parse_dump_line(line: &str, lineno: usize, file: &str) -> Result<DumpLine> {
    let bad = || Error::invalid("cli.load_bad_line", vec![("file", file.to_string()), ("line", lineno.to_string())]);
    let v = Json::parse(line).map_err(|_| bad())?;
    if v.get("end").and_then(|e| e.as_bool()) == Some(true) {
        let count = v.get("count").and_then(|c| c.as_u64()).ok_or_else(bad)?;
        let crc = v.get("crc32c").and_then(|c| c.as_u64()).filter(|c| *c <= u32::MAX as u64).ok_or_else(bad)?;
        return Ok(DumpLine::End { count, crc: crc as u32 });
    }
    let key = v.get("k").and_then(|k| k.as_str()).and_then(base64_decode).ok_or_else(bad)?;
    let value = v.get("v").and_then(|k| k.as_str()).and_then(base64_decode).ok_or_else(bad)?;
    let expire = match v.get("x") {
        None | Some(Json::Null) => 0,
        Some(x) => x.as_u64().ok_or_else(bad)?,
    };
    if key.len() > engine::format::MAX_KEY_LEN {
        return Err(bad());
    }
    Ok(DumpLine::Record(DumpRecord { key, value, expire }))
}

/// 逐行读取导出文件并回调每条记录；同时核对头、尾、条数和校验和。
fn read_dump(path: &str, mut each: impl FnMut(DumpRecord) -> Result<()>) -> Result<u64> {
    let f = std::fs::File::open(path).map_err(|e| Error::io(path, e))?;
    let mut r = std::io::BufReader::with_capacity(1 << 20, f);
    let mut line = String::new();
    let mut lineno = 0usize;
    let mut count = 0u64;
    let mut crc = 0u32;
    let mut ended = false;
    loop {
        line.clear();
        let n = r.read_line(&mut line).map_err(|e| {
            if e.kind() == std::io::ErrorKind::InvalidData {
                Error::invalid("cli.load_bad_line", vec![("file", path.to_string()), ("line", (lineno + 1).to_string())])
            } else {
                Error::io(path, e)
            }
        })?;
        if n == 0 {
            break;
        }
        lineno += 1;
        let t = line.trim_end_matches(['\n', '\r']);
        if t.is_empty() {
            continue;
        }
        if ended {
            return Err(Error::invalid("cli.load_trailing", vec![("file", path.to_string()), ("line", lineno.to_string())]));
        }
        if lineno == 1 {
            let ok = Json::parse(t).ok().and_then(|v| v.get("stratadb_dump").and_then(|d| d.as_u64())) == Some(1);
            if !ok {
                return Err(Error::invalid("cli.load_bad_header", vec![("file", path.to_string())]));
            }
            continue;
        }
        match parse_dump_line(t, lineno, path)? {
            DumpLine::Record(rec) => {
                crc = crc32c::extend(crc, &rec.key);
                crc = crc32c::extend(crc, &rec.value);
                crc = crc32c::extend(crc, &rec.expire.to_le_bytes());
                count += 1;
                each(rec)?;
            }
            DumpLine::End { count: c, crc: x } => {
                if c != count || x != crc {
                    return Err(Error::invalid("cli.load_checksum", vec![("file", path.to_string())]));
                }
                ended = true;
            }
        }
    }
    if !ended {
        return Err(Error::invalid("cli.load_truncated", vec![("file", path.to_string())]));
    }
    Ok(count)
}

pub fn load(argv: &[String]) -> Result<i32> {
    let p = args::parse(argv, &["dir"], &["replace"], &[], false)?;
    no_extra(&p, 1)?;
    let file = p.positional.first().ok_or_else(|| Error::invalid("cli.missing_argument", vec![("name", "FILE".into())]))?.clone();
    // 第一遍只校验：文件不完整或被改动过时，一个字节都不写
    let total = read_dump(&file, |_| Ok(()))?;
    let dir = data_dir(&p);
    let db = Db::open(&dir, offline_options())?;
    if p.has("replace") {
        db.clear()?;
    }
    let now = db.now();
    let mut batch = WriteBatch::new();
    let mut loaded = 0u64;
    let mut expired = 0u64;
    read_dump(&file, |rec| {
        if rec.expire != 0 && rec.expire <= now {
            expired += 1;
            return Ok(());
        }
        batch.put(&rec.key, &rec.value, rec.expire);
        loaded += 1;
        if batch.len() >= 500 || batch.approx_bytes() > 4 << 20 {
            db.write(std::mem::take(&mut batch))?;
        }
        Ok(())
    })?;
    db.write(batch)?;
    db.flush()?;
    db.close()?;
    println!("{}", tr!("cli.load_done", loaded = loaded, expired = expired, total = total, dir = dir.display()));
    Ok(super::EXIT_OK)
}
