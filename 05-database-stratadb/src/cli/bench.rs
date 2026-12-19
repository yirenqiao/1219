//! `stratadb bench`：对一个运行中的服务端做压测，报告吞吐和延迟分位数。

use super::args;
use super::client::Client;
use crate::i18n::{Error, Result};
use crate::server::metrics::{HistSnapshot, Histogram};
use crate::server::resp::Reply;
use crate::tr;
use crate::util::rng::Rng;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub struct BenchResult {
    pub name: String,
    pub requests: u64,
    pub errors: u64,
    pub seconds: f64,
    pub latency: HistSnapshot,
}

impl BenchResult {
    pub fn throughput(&self) -> f64 {
        if self.seconds > 0.0 {
            self.requests as f64 / self.seconds
        } else {
            0.0
        }
    }
}

pub struct BenchOpts {
    pub addr: String,
    pub password: Option<String>,
    pub clients: usize,
    pub requests: u64,
    pub value_size: usize,
    pub keyspace: u64,
    pub pipeline: usize,
    pub seed: u64,
}

fn key(n: u64) -> Vec<u8> {
    format!("key:{:012}", n).into_bytes()
}

fn make_command(test: &str, rng: &mut Rng, o: &BenchOpts, value: &[u8]) -> Vec<Vec<u8>> {
    let k = key(rng.below(o.keyspace.max(1)));
    match test {
        "set" => vec![b"SET".to_vec(), k, value.to_vec()],
        "get" => vec![b"GET".to_vec(), k],
        "incr" => vec![b"INCR".to_vec(), format!("counter:{:06}", rng.below(1000)).into_bytes()],
        "del" => vec![b"DEL".to_vec(), k],
        "mset" => {
            let mut c = vec![b"MSET".to_vec()];
            for _ in 0..10 {
                c.push(key(rng.below(o.keyspace.max(1))));
                c.push(value.to_vec());
            }
            c
        }
        "setex" => vec![b"SET".to_vec(), k, value.to_vec(), b"EX".to_vec(), b"3600".to_vec()],
        // mixed：80% 读，20% 写
        _ => {
            if rng.chance(4, 5) {
                vec![b"GET".to_vec(), k]
            } else {
                vec![b"SET".to_vec(), k, value.to_vec()]
            }
        }
    }
}

/// 按显示宽度补空格（中日文字符占两格），让三种语言的表头都能对齐。
fn pad(s: &str, width: usize, right_align: bool) -> String {
    let w: usize = s.chars().map(|c| if (c as u32) >= 0x1100 { 2 } else { 1 }).sum();
    let fill = " ".repeat(width.saturating_sub(w));
    if right_align {
        format!("{fill}{s}")
    } else {
        format!("{s}{fill}")
    }
}

pub const TESTS: &[&str] = &["set", "get", "incr", "mset", "setex", "del", "mixed"];

/// 跑一个测试项。延迟按“一次往返”（一个流水线批次）统计。
pub fn run_test(test: &str, o: &BenchOpts) -> Result<BenchResult> {
    let hist = Arc::new(Histogram::default());
    let errors = Arc::new(AtomicU64::new(0));
    let done = Arc::new(AtomicU64::new(0));
    let per_client = o.requests / o.clients as u64;
    let mut handles = Vec::new();
    let started = Instant::now();
    for c in 0..o.clients {
        let (hist, errors, done) = (hist.clone(), errors.clone(), done.clone());
        let test = test.to_string();
        let o = BenchOpts { addr: o.addr.clone(), password: o.password.clone(), ..*o };
        handles.push(std::thread::spawn(move || -> std::io::Result<()> {
            let mut cl = Client::connect(&o.addr, Duration::from_secs(5))?;
            if let Some(p) = &o.password {
                if let Reply::Error(e) = cl.cmd(&["AUTH", p])? {
                    return Err(std::io::Error::other(e));
                }
            }
            let mut rng = Rng::new(o.seed ^ (c as u64).wrapping_mul(0x9E37_79B9));
            let mut value = vec![0u8; o.value_size];
            rng.fill(&mut value);
            for b in &mut value {
                *b = b'a' + (*b % 26);
            }
            let mut left = per_client;
            while left > 0 {
                let n = (o.pipeline as u64).min(left) as usize;
                let cmds: Vec<Vec<Vec<u8>>> = (0..n).map(|_| make_command(&test, &mut rng, &o, &value)).collect();
                let t = Instant::now();
                let replies = cl.pipeline(&cmds)?;
                hist.record(t.elapsed().as_micros() as u64);
                let bad = replies.iter().filter(|r| r.is_error()).count() as u64;
                if bad > 0 {
                    errors.fetch_add(bad, Ordering::Relaxed);
                }
                done.fetch_add(n as u64, Ordering::Relaxed);
                left -= n as u64;
            }
            Ok(())
        }));
    }
    let mut first_err: Option<std::io::Error> = None;
    for h in handles {
        match h.join() {
            Ok(Ok(())) => {}
            Ok(Err(e)) => first_err = first_err.or(Some(e)),
            Err(_) => first_err = first_err.or(Some(std::io::Error::other("worker thread panicked"))),
        }
    }
    if let Some(e) = first_err {
        return Err(Error::io(&o.addr, e));
    }
    Ok(BenchResult { name: test.to_string(), requests: done.load(Ordering::Relaxed), errors: errors.load(Ordering::Relaxed), seconds: started.elapsed().as_secs_f64(), latency: hist.snapshot() })
}

pub fn run(argv: &[String]) -> Result<i32> {
    let p = args::parse(
        argv,
        &["host", "port", "password", "clients", "requests", "size", "keyspace", "pipeline", "tests", "seed"],
        &["csv"],
        &[("-h", "host"), ("-p", "port"), ("-a", "password"), ("-c", "clients"), ("-n", "requests"), ("-d", "size"), ("-r", "keyspace"), ("-P", "pipeline"), ("-t", "tests")],
        false,
    )?;
    if let Some(extra) = p.positional.first() {
        return Err(Error::invalid("cli.unexpected_argument", vec![("arg", extra.clone())]));
    }
    let host = p.get("host").unwrap_or("127.0.0.1").to_string();
    let port: u16 = p.num("port", 6380, |_| true)?;
    let o = BenchOpts {
        addr: if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") },
        password: p.get("password").map(|s| s.to_string()).or_else(|| std::env::var("STRATADB_PASSWORD").ok().filter(|s| !s.is_empty())),
        clients: p.num("clients", 50usize, |n| (1..=10_000).contains(n))?,
        requests: p.num("requests", 100_000u64, |n| *n >= 1)?,
        value_size: p.num("size", 64usize, |n| *n <= 16 << 20)?,
        keyspace: p.num("keyspace", 100_000u64, |n| *n >= 1)?,
        pipeline: p.num("pipeline", 1usize, |n| (1..=10_000).contains(n))?,
        seed: p.num("seed", 42u64, |_| true)?,
    };
    if o.requests < o.clients as u64 {
        return Err(Error::invalid("bench.too_few_requests", vec![]));
    }
    let tests: Vec<String> = p.get("tests").unwrap_or("set,get,incr,mixed").split(',').map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()).collect();
    for t in &tests {
        if !TESTS.contains(&t.as_str()) {
            return Err(Error::invalid("bench.unknown_test", vec![("test", t.clone()), ("known", TESTS.join(", "))]));
        }
    }
    let csv = p.has("csv");
    if csv {
        println!("test,requests,errors,seconds,ops_per_sec,p50_ms,p95_ms,p99_ms,max_ms");
    } else {
        println!("{}", tr!("bench.header", addr = o.addr, clients = o.clients, requests = o.requests, size = o.value_size, keyspace = o.keyspace, pipeline = o.pipeline));
        println!(
            "{} {} {:>10} {:>10} {:>10} {:>10} {}",
            pad(&tr!("bench.col_test"), 8, false),
            pad(&tr!("bench.col_ops"), 12, true),
            "p50 ms",
            "p95 ms",
            "p99 ms",
            "max ms",
            pad(&tr!("bench.col_errors"), 8, true)
        );
    }
    let ms = |us: u64| us as f64 / 1000.0;
    let mut any_error = false;
    for t in &tests {
        let r = run_test(t, &o)?;
        any_error |= r.errors > 0;
        let l = &r.latency;
        if csv {
            println!(
                "{},{},{},{:.3},{:.0},{:.3},{:.3},{:.3},{:.3}",
                r.name,
                r.requests,
                r.errors,
                r.seconds,
                r.throughput(),
                ms(l.percentile(50.0)),
                ms(l.percentile(95.0)),
                ms(l.percentile(99.0)),
                ms(l.max)
            );
        } else {
            println!("{:<8} {:>12.0} {:>10.3} {:>10.3} {:>10.3} {:>10.3} {:>8}", r.name, r.throughput(), ms(l.percentile(50.0)), ms(l.percentile(95.0)), ms(l.percentile(99.0)), ms(l.max), r.errors);
        }
    }
    if !csv && o.pipeline > 1 {
        println!("{}", tr!("bench.pipeline_note", pipeline = o.pipeline));
    }
    Ok(if any_error { super::EXIT_FAIL } else { super::EXIT_OK })
}
