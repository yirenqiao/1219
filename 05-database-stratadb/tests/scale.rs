//! 规模测试：120 万个键下的正确性、扫描、重启恢复时间与内存占用。

mod common;
use common::*;
use std::time::{Duration, Instant};
use stratadb::cli::client::Client;
use stratadb::server::resp::Reply;
use stratadb::util::rng::Rng;

const KEYS: u64 = 1_200_000;

fn key(i: u64) -> String {
    format!("user:{:08}:profile", i)
}

fn val(i: u64) -> String {
    format!("{{\"id\":{i},\"name\":\"user-{i}\",\"score\":{}}}", i * 7 % 1000)
}

#[test]
fn one_point_two_million_keys() {
    let tmp = stratadb::engine::testutil::TempDir::new("scale");
    let dir = tmp.path().join("data");
    let mut s = Server::start_in(&dir, &["--sync", "never"]);
    let t0 = Instant::now();
    let workers: Vec<_> = (0..8u64)
        .map(|w| {
            let addr = s.resp.clone();
            std::thread::spawn(move || {
                let mut c = Client::connect(&addr, Duration::from_secs(5)).unwrap();
                let mut i = w;
                while i < KEYS {
                    let mut batch = Vec::with_capacity(500);
                    while batch.len() < 500 && i < KEYS {
                        batch.push(vec![b"SET".to_vec(), key(i).into_bytes(), val(i).into_bytes()]);
                        i += 8;
                    }
                    for r in c.pipeline(&batch).unwrap() {
                        assert_eq!(r, Reply::ok());
                    }
                }
            })
        })
        .collect();
    for w in workers {
        w.join().unwrap();
    }
    let load_secs = t0.elapsed().as_secs_f64();
    let mut c = s.client();
    c.set_timeout(Duration::from_secs(120));

    // 精确计数
    let t = Instant::now();
    assert_eq!(c.cmd(&["DBSIZE"]).unwrap(), Reply::Int(KEYS as i64));
    let dbsize_ms = t.elapsed().as_millis();

    // 随机点查（命中与未命中）
    let mut rng = Rng::new(1);
    let t = Instant::now();
    for _ in 0..20_000 {
        let i = rng.below(KEYS);
        assert_eq!(c.cmd(&["GET", &key(i)]).unwrap(), b(&val(i)));
    }
    let get_us = t.elapsed().as_micros() as f64 / 20_000.0;
    for _ in 0..5_000 {
        assert_eq!(c.cmd(&["GET", &format!("user:{:08}:missing", rng.below(KEYS))]).unwrap(), Reply::Nil);
    }

    // SCAN 完整遍历：每个键恰好一次
    let t = Instant::now();
    let mut cursor = "0".to_string();
    let mut count = 0u64;
    let mut last: Option<Vec<u8>> = None;
    loop {
        match c.cmd(&["SCAN", &cursor, "COUNT", "5000"]).unwrap() {
            Reply::Array(v) => {
                if let Reply::Array(keys) = &v[1] {
                    for k in keys {
                        if let Reply::Bulk(k) = k {
                            assert!(last.as_ref().map(|l| l < k).unwrap_or(true), "SCAN 应按键序且不重复");
                            last = Some(k.clone());
                            count += 1;
                        }
                    }
                }
                cursor = match &v[0] {
                    Reply::Bulk(n) => String::from_utf8(n.clone()).unwrap(),
                    o => panic!("{o:?}"),
                };
            }
            o => panic!("{o:?}"),
        }
        if cursor == "0" {
            break;
        }
    }
    assert_eq!(count, KEYS);
    let scan_secs = t.elapsed().as_secs_f64();

    // 前缀 / 范围查询只碰到相关的那一小段
    let t = Instant::now();
    match c.cmd(&["KEYS", "user:0000123*"]).unwrap() {
        Reply::Array(a) => assert_eq!(a.len(), 10),
        o => panic!("{o:?}"),
    }
    match c.cmd(&["STRATA.RANGE", &key(600_000), &key(600_100), "KEYSONLY"]).unwrap() {
        Reply::Array(a) => assert_eq!(a.len(), 100),
        o => panic!("{o:?}"),
    }
    assert!(t.elapsed() < Duration::from_secs(2), "前缀查询不应退化成全表扫描：{:?}", t.elapsed());

    // 删除三分之一、覆盖三分之一
    let t = Instant::now();
    let mut batch = Vec::new();
    for i in (0..KEYS).step_by(3) {
        batch.push(vec![b"DEL".to_vec(), key(i).into_bytes()]);
        batch.push(vec![b"SET".to_vec(), key(i + 1).into_bytes(), b"updated".to_vec()]);
        if batch.len() >= 1000 {
            c.pipeline(&batch).unwrap();
            batch.clear();
        }
    }
    c.pipeline(&batch).unwrap();
    let mutate_secs = t.elapsed().as_secs_f64();
    assert_eq!(c.cmd(&["DBSIZE"]).unwrap(), Reply::Int((KEYS - KEYS / 3) as i64));
    let rss_mb = rss_kb(s.pid()) / 1024;
    let info = match c.cmd(&["INFO", "persistence"]).unwrap() {
        Reply::Bulk(b) => String::from_utf8(b).unwrap(),
        o => panic!("{o:?}"),
    };
    assert!(info.contains("storage_status:ok"), "{info}");
    let disk: u64 = info.lines().find(|l| l.starts_with("disk_bytes:")).unwrap()[11..].trim().parse().unwrap();
    drop(c);

    // kill -9 后重启：测恢复时间，再核对数据
    s.kill9();
    let t = Instant::now();
    let s = Server::start_in(&dir, &["--sync", "never"]);
    let recovery_ms = t.elapsed().as_millis();
    let mut c = s.client();
    c.set_timeout(Duration::from_secs(120));
    assert_eq!(c.cmd(&["DBSIZE"]).unwrap(), Reply::Int((KEYS - KEYS / 3) as i64));
    for _ in 0..20_000 {
        let i = rng.below(KEYS);
        let got = c.cmd(&["GET", &key(i)]).unwrap();
        match i % 3 {
            0 => assert_eq!(got, Reply::Nil, "键 {i} 应已删除"),
            1 => assert_eq!(got, b("updated"), "键 {i}"),
            _ => assert_eq!(got, b(&val(i)), "键 {i}"),
        }
    }
    assert!(matches!(c.cmd(&["STRATA.VERIFY"]).unwrap(), Reply::Array(_)));
    eprintln!(
        "规模测试：写入 {KEYS} 个键 {load_secs:.1}s（{:.0} 键/秒）；DBSIZE {dbsize_ms}ms；随机 GET 平均 {get_us:.0}µs；SCAN 全量 {scan_secs:.1}s；改写三分之二 {mutate_secs:.1}s；RSS {rss_mb}MB；磁盘 {}MB；kill -9 后恢复 {recovery_ms}ms",
        KEYS as f64 / load_secs,
        disk >> 20
    );
    assert!(rss_mb < 1500, "内存占用过高：{rss_mb} MB");
}
