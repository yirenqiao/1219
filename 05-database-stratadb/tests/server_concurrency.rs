//! 并发压力：多个客户端线程同时操作，检查“看起来可线性化”的不变量。

mod common;
use common::*;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use stratadb::cli::client::Client;
use stratadb::server::resp::Reply;
use stratadb::util::rng::Rng;

fn connect(addr: &str) -> Client {
    Client::connect(addr, Duration::from_secs(5)).unwrap()
}

fn int(r: Reply) -> i64 {
    match r {
        Reply::Int(i) => i,
        Reply::Bulk(b) => String::from_utf8(b).unwrap().parse().unwrap(),
        o => panic!("期望整数：{o:?}"),
    }
}

#[test]
fn incr_totals_are_exact_and_each_client_sees_increasing_values() {
    let s = Server::start(&["--sync", "never"]);
    let threads = 32;
    let per = 1500;
    let hs: Vec<_> = (0..threads)
        .map(|t| {
            let addr = s.resp.clone();
            std::thread::spawn(move || {
                let mut c = connect(&addr);
                let mut last = [0i64; 4];
                for i in 0..per {
                    let k = (t + i) % 4;
                    let v = int(c.cmd(&["INCR", &format!("counter{k}")]).unwrap());
                    assert!(v > last[k], "INCR 的返回值必须严格递增（{} → {v}）", last[k]);
                    last[k] = v;
                }
            })
        })
        .collect();
    for h in hs {
        h.join().unwrap();
    }
    let mut c = s.client();
    let total: i64 = (0..4).map(|k| int(c.cmd(&["GET", &format!("counter{k}")]).unwrap())).sum();
    assert_eq!(total, (threads * per) as i64);
}

#[test]
fn multi_exec_transfers_keep_the_total_and_readers_never_see_partial_state() {
    let s = Server::start(&["--sync", "never", "--memtable-size", "64kb", "--target-file-size", "64kb", "--level-base-size", "256kb"]);
    let accounts = 8;
    let initial = 1000i64;
    let mut c = s.client();
    for a in 0..accounts {
        c.cmd(&["SET", &format!("acct:{a}"), &initial.to_string()]).unwrap();
    }
    let stop = Arc::new(AtomicBool::new(false));
    let transfers = Arc::new(AtomicU64::new(0));
    let mut hs = Vec::new();
    for t in 0..12u64 {
        let (addr, stop, transfers) = (s.resp.clone(), stop.clone(), transfers.clone());
        hs.push(std::thread::spawn(move || {
            let mut c = connect(&addr);
            let mut rng = Rng::new(t);
            while !stop.load(Ordering::Relaxed) {
                let from = rng.below(accounts);
                let to = (from + 1 + rng.below(accounts - 1)) % accounts;
                let amount = rng.range(1, 20).to_string();
                assert_eq!(c.cmd(&["MULTI"]).unwrap(), Reply::ok());
                c.cmd(&["DECRBY", &format!("acct:{from}"), &amount]).unwrap();
                c.cmd(&["INCRBY", &format!("acct:{to}"), &amount]).unwrap();
                // 顺带写一些别的键，推动刷盘与合并
                c.cmd(&["SET", &format!("noise:{t}:{}", rng.below(500)), &"n".repeat(200)]).unwrap();
                match c.cmd(&["EXEC"]).unwrap() {
                    Reply::Array(v) => assert_eq!(v.len(), 3),
                    o => panic!("{o:?}"),
                }
                transfers.fetch_add(1, Ordering::Relaxed);
            }
        }));
    }
    // 读者：MGET 是一次快照读，EXEC 是原子可见的，所以任何时刻总和都不变
    let mut readers = Vec::new();
    for _ in 0..4 {
        let (addr, stop) = (s.resp.clone(), stop.clone());
        readers.push(std::thread::spawn(move || {
            let mut c = connect(&addr);
            let keys: Vec<String> = (0..accounts).map(|a| format!("acct:{a}")).collect();
            let mut args = vec!["MGET"];
            args.extend(keys.iter().map(|k| k.as_str()));
            let mut checks = 0u64;
            while !stop.load(Ordering::Relaxed) {
                let sum: i64 = match c.cmd(&args).unwrap() {
                    Reply::Array(v) => v.into_iter().map(int).sum(),
                    o => panic!("{o:?}"),
                };
                assert_eq!(sum, initial * accounts as i64, "读者看到了转账的中间状态");
                // 事务里读也一样
                c.cmd(&["MULTI"]).unwrap();
                for k in &keys {
                    c.cmd(&["GET", k]).unwrap();
                }
                let sum2: i64 = match c.cmd(&["EXEC"]).unwrap() {
                    Reply::Array(v) => v.into_iter().map(int).sum(),
                    o => panic!("{o:?}"),
                };
                assert_eq!(sum2, initial * accounts as i64);
                // 范围扫描也是快照
                let sum3: i64 = match c.cmd(&["STRATA.PREFIX", "acct:"]).unwrap() {
                    Reply::Array(v) => v.chunks(2).map(|kv| int(kv[1].clone())).sum(),
                    o => panic!("{o:?}"),
                };
                assert_eq!(sum3, initial * accounts as i64, "范围扫描看到了中间状态");
                checks += 1;
            }
            checks
        }));
    }
    std::thread::sleep(Duration::from_secs(4));
    stop.store(true, Ordering::Relaxed);
    for h in hs {
        h.join().unwrap();
    }
    let checks: u64 = readers.into_iter().map(|r| r.join().unwrap()).sum();
    assert!(transfers.load(Ordering::Relaxed) > 2000, "转账次数太少：{}", transfers.load(Ordering::Relaxed));
    assert!(checks > 200);
    let total: i64 = (0..accounts).map(|a| int(c.cmd(&["GET", &format!("acct:{a}")]).unwrap())).sum();
    assert_eq!(total, initial * accounts as i64);
    // 期间确实发生过刷盘与合并
    match c.cmd(&["INFO", "persistence"]).unwrap() {
        Reply::Bulk(b) => {
            let t = String::from_utf8_lossy(&b).to_string();
            let flushes: u64 = t.lines().find(|l| l.starts_with("flushes:")).unwrap()[8..].trim().parse().unwrap();
            assert!(flushes > 3, "{t}");
            assert!(t.contains("storage_status:ok"));
        }
        o => panic!("{o:?}"),
    }
    assert!(matches!(c.cmd(&["STRATA.VERIFY"]).unwrap(), Reply::Array(_)));
}

#[test]
fn watch_based_compare_and_swap_never_loses_updates() {
    let s = Server::start(&["--sync", "never"]);
    let mut c = s.client();
    c.cmd(&["SET", "cas", "0"]).unwrap();
    let successes = Arc::new(AtomicU64::new(0));
    let aborts = Arc::new(AtomicU64::new(0));
    let hs: Vec<_> = (0..10)
        .map(|_| {
            let (addr, successes, aborts) = (s.resp.clone(), successes.clone(), aborts.clone());
            std::thread::spawn(move || {
                let mut c = connect(&addr);
                let mut done = 0;
                while done < 200 {
                    c.cmd(&["WATCH", "cas"]).unwrap();
                    let cur = int(c.cmd(&["GET", "cas"]).unwrap());
                    c.cmd(&["MULTI"]).unwrap();
                    c.cmd(&["SET", "cas", &(cur + 1).to_string()]).unwrap();
                    match c.cmd(&["EXEC"]).unwrap() {
                        Reply::Array(_) => {
                            done += 1;
                            successes.fetch_add(1, Ordering::Relaxed);
                        }
                        Reply::NilArray => {
                            aborts.fetch_add(1, Ordering::Relaxed);
                        }
                        o => panic!("{o:?}"),
                    }
                }
            })
        })
        .collect();
    for h in hs {
        h.join().unwrap();
    }
    assert_eq!(int(c.cmd(&["GET", "cas"]).unwrap()), 2000, "乐观锁下不能丢更新");
    assert_eq!(successes.load(Ordering::Relaxed), 2000);
    assert!(aborts.load(Ordering::Relaxed) > 0, "这么多并发应当出现过冲突");
}

#[test]
fn set_nx_is_mutually_exclusive() {
    let s = Server::start(&["--sync", "never"]);
    for round in 0..40 {
        let key = format!("lock:{round}");
        let winners = Arc::new(AtomicU64::new(0));
        let barrier = Arc::new(std::sync::Barrier::new(16));
        let hs: Vec<_> = (0..16)
            .map(|t| {
                let (addr, key, winners, barrier) = (s.resp.clone(), key.clone(), winners.clone(), barrier.clone());
                std::thread::spawn(move || {
                    let mut c = connect(&addr);
                    barrier.wait();
                    let r = if t % 2 == 0 { c.cmd(&["SET", &key, &t.to_string(), "NX"]).unwrap() } else { c.cmd(&["SETNX", &key, &t.to_string()]).unwrap() };
                    if r == Reply::ok() || r == Reply::Int(1) {
                        winners.fetch_add(1, Ordering::Relaxed);
                    }
                })
            })
            .collect();
        for h in hs {
            h.join().unwrap();
        }
        assert_eq!(winners.load(Ordering::Relaxed), 1, "第 {round} 轮：SET NX 必须恰好一个赢家");
    }
}

#[test]
fn monotonic_reads_under_heavy_flush_and_compaction_then_restart() {
    let tmp = stratadb::engine::testutil::TempDir::new("conc-restart");
    let dir = tmp.path().join("data");
    let args = ["--sync", "never", "--memtable-size", "64kb", "--target-file-size", "64kb", "--level-base-size", "256kb", "--block-cache-size", "1mb"];
    let mut s = Server::start_in(&dir, &args);
    let stop = Arc::new(AtomicBool::new(false));
    let writers = 8u64;
    let keys_per = 300u64;
    // 每个写线程负责自己的一组键，值是单调递增的版本号（带填充）
    let progress: Arc<Vec<Vec<AtomicU64>>> = Arc::new((0..writers).map(|_| (0..keys_per).map(|_| AtomicU64::new(0)).collect()).collect());
    let mut hs = Vec::new();
    for w in 0..writers {
        let (addr, stop, progress) = (s.resp.clone(), stop.clone(), progress.clone());
        hs.push(std::thread::spawn(move || {
            let mut c = connect(&addr);
            let mut rng = Rng::new(w + 100);
            let mut versions = vec![0u64; keys_per as usize];
            while !stop.load(Ordering::Relaxed) {
                let k = rng.below(keys_per) as usize;
                versions[k] += 1;
                let value = format!("{:012}:{}", versions[k], "p".repeat(rng.below(120) as usize));
                assert_eq!(c.cmd(&["SET", &format!("w{w}:k{k:04}"), &value]).unwrap(), Reply::ok());
                progress[w as usize][k].store(versions[k], Ordering::Release);
            }
        }));
    }
    let mut readers = Vec::new();
    for r in 0..4u64 {
        let (addr, stop, progress) = (s.resp.clone(), stop.clone(), progress.clone());
        readers.push(std::thread::spawn(move || {
            let mut c = connect(&addr);
            let mut rng = Rng::new(r + 900);
            let mut seen: std::collections::HashMap<(u64, u64), u64> = std::collections::HashMap::new();
            let mut reads = 0u64;
            while !stop.load(Ordering::Relaxed) {
                let (w, k) = (rng.below(writers), rng.below(keys_per));
                // 先记下“已经确认写入”的版本，再去读：读到的不能比它旧
                let floor = progress[w as usize][k as usize].load(Ordering::Acquire);
                let got = match c.cmd(&["GET", &format!("w{w}:k{k:04}")]).unwrap() {
                    Reply::Bulk(b) => String::from_utf8(b).unwrap()[..12].parse::<u64>().unwrap(),
                    Reply::Nil => 0,
                    o => panic!("{o:?}"),
                };
                assert!(got >= floor, "读到了比已确认写入更旧的版本：w{w} k{k} 读到 {got}，已确认 {floor}");
                let prev = seen.insert((w, k), got).unwrap_or(0);
                assert!(got >= prev, "同一个读者看到版本倒退：{prev} → {got}");
                reads += 1;
            }
            reads
        }));
    }
    std::thread::sleep(Duration::from_secs(5));
    stop.store(true, Ordering::Relaxed);
    for h in hs {
        h.join().unwrap();
    }
    let reads: u64 = readers.into_iter().map(|r| r.join().unwrap()).sum();
    assert!(reads > 5000);
    let check = |s: &Server| {
        let mut c = s.client();
        let mut expected = 0;
        for w in 0..writers {
            for k in 0..keys_per {
                let want = progress[w as usize][k as usize].load(Ordering::Acquire);
                let got = match c.cmd(&["GET", &format!("w{w}:k{k:04}")]).unwrap() {
                    Reply::Bulk(b) => String::from_utf8(b).unwrap()[..12].parse::<u64>().unwrap(),
                    Reply::Nil => 0,
                    o => panic!("{o:?}"),
                };
                assert_eq!(got, want, "w{w} k{k}");
                if want > 0 {
                    expected += 1;
                }
            }
        }
        assert_eq!(c.cmd(&["DBSIZE"]).unwrap(), Reply::Int(expected));
    };
    check(&s);
    let mut c = s.client();
    let info = match c.cmd(&["INFO", "persistence"]).unwrap() {
        Reply::Bulk(b) => String::from_utf8(b).unwrap(),
        o => panic!("{o:?}"),
    };
    let field = |name: &str| -> u64 { info.lines().find(|l| l.starts_with(name)).unwrap()[name.len()..].trim().parse().unwrap() };
    assert!(field("flushes:") > 10 && field("compactions:") > 3, "{info}");
    drop(c);
    assert_eq!(s.terminate(), Some(0));
    let s2 = Server::start_in(&dir, &args);
    check(&s2);
    drop(s2);
    let rep = stratadb::engine::verify_dir(&dir).unwrap();
    assert!(rep.ok(), "{:?}", rep.errors);
}
