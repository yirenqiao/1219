//! 崩溃一致性：在写入负载下随机时刻 kill -9 真正的服务端进程，重启后检查：
//! 已确认的写入一条不少、未确认的至多多出“正在路上的那一条”、事务要么全有要么全无、所有校验和通过。
//! 反复多轮（默认 30 轮；用 STRATADB_CRASH_ROUNDS 调整）。

mod common;
use common::*;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use stratadb::cli::client::Client;
use stratadb::server::resp::Reply;
use stratadb::util::rng::Rng;

const WRITERS: usize = 4;

/// 每个写线程已确认的进度。负载的每一步 i 依次做：
///   SET s:{t}:{i}  →  EXEC{ SET pa:{t}:{i}; SET pb:{t}:{i} }  →  INCR n:{t}  →  （i 为 5 的倍数时）DEL s:{t}:{i-3}
struct Progress {
    set_acked: AtomicI64,
    pair_acked: AtomicI64,
    incr_acked: AtomicI64,
    del_acked: AtomicI64,
    next: AtomicU64,
}

fn value(t: usize, i: u64) -> String {
    format!("v-{t}-{i}-{}", "x".repeat(((i * 7 + t as u64) % 180) as usize))
}

fn writer(addr: String, t: usize, p: Arc<Progress>, stop: Arc<AtomicBool>) {
    let mut c = match Client::connect(&addr, Duration::from_secs(5)) {
        Ok(c) => c,
        Err(_) => return,
    };
    let mut i = p.next.load(Ordering::Acquire);
    while !stop.load(Ordering::Relaxed) {
        let ok = (|| -> std::io::Result<bool> {
            if c.cmd(&["SET", &format!("s:{t}:{i}"), &value(t, i)])? != Reply::ok() {
                return Ok(false);
            }
            p.set_acked.store(i as i64, Ordering::Release);
            c.cmd(&["MULTI"])?;
            c.cmd(&["SET", &format!("pa:{t}:{i}"), &value(t, i)])?;
            c.cmd(&["SET", &format!("pb:{t}:{i}"), &value(t, i)])?;
            if !matches!(c.cmd(&["EXEC"])?, Reply::Array(_)) {
                return Ok(false);
            }
            p.pair_acked.store(i as i64, Ordering::Release);
            match c.cmd(&["INCR", &format!("n:{t}")])? {
                Reply::Int(n) => p.incr_acked.store(n, Ordering::Release),
                _ => return Ok(false),
            }
            if i.is_multiple_of(5) && i >= 3 {
                if !matches!(c.cmd(&["DEL", &format!("s:{t}:{}", i - 3)])?, Reply::Int(_)) {
                    return Ok(false);
                }
                p.del_acked.store(i as i64, Ordering::Release);
            }
            Ok(true)
        })();
        match ok {
            Ok(true) => {
                i += 1;
                p.next.store(i, Ordering::Release);
            }
            _ => return, // 连接断了（服务端被杀）
        }
    }
}

fn get(c: &mut Client, key: &str) -> Option<String> {
    match c.cmd(&["GET", key]).unwrap() {
        Reply::Bulk(b) => Some(String::from_utf8(b).unwrap()),
        Reply::Nil => None,
        o => panic!("{o:?}"),
    }
}

fn verify_state(s: &Server, progress: &[Arc<Progress>], round: usize) {
    let mut c = s.client();
    for (t, p) in progress.iter().enumerate() {
        let set_acked = p.set_acked.load(Ordering::Acquire);
        let pair_acked = p.pair_acked.load(Ordering::Acquire);
        let incr_acked = p.incr_acked.load(Ordering::Acquire);
        let del_acked = p.del_acked.load(Ordering::Acquire);
        // 已确认的 SET：全部存在且内容正确（被确认删除的除外）
        for i in 0..=set_acked {
            let i = i as u64;
            let deleted_by = i + 3; // s:{t}:{i} 在第 i+3 步（若是 5 的倍数）被删除
            let got = get(&mut c, &format!("s:{t}:{i}"));
            if deleted_by.is_multiple_of(5) && (deleted_by as i64) <= del_acked {
                assert_eq!(got, None, "第 {round} 轮：已确认的删除丢失 s:{t}:{i}");
            } else if deleted_by.is_multiple_of(5) && (deleted_by as i64) <= set_acked + 1 {
                // 删除可能正在路上：两种结果都合法，但存在时内容必须正确
                assert!(got.is_none() || got.as_deref() == Some(&value(t, i)[..]), "第 {round} 轮：s:{t}:{i} 的内容不对");
            } else {
                assert_eq!(got.as_deref(), Some(&value(t, i)[..]), "第 {round} 轮：已确认的写入丢失或损坏 s:{t}:{i}（已确认到 {set_acked}）");
            }
        }
        // 未确认的：最多多出正在路上的那一条
        let extra = get(&mut c, &format!("s:{t}:{}", set_acked + 1));
        if let Some(v) = extra {
            assert_eq!(v, value(t, (set_acked + 1) as u64), "第 {round} 轮：未确认的写入内容不对");
        }
        assert_eq!(get(&mut c, &format!("s:{t}:{}", set_acked + 2)), None, "第 {round} 轮：出现了从未发出的写入");
        // 事务：已确认的两个键都在；最后那一个要么都在要么都不在
        for i in 0..=pair_acked {
            assert_eq!(get(&mut c, &format!("pa:{t}:{i}")).as_deref(), Some(&value(t, i as u64)[..]), "第 {round} 轮：pa:{t}:{i}");
            assert_eq!(get(&mut c, &format!("pb:{t}:{i}")).as_deref(), Some(&value(t, i as u64)[..]), "第 {round} 轮：pb:{t}:{i}");
        }
        let a = get(&mut c, &format!("pa:{t}:{}", pair_acked + 1));
        let b2 = get(&mut c, &format!("pb:{t}:{}", pair_acked + 1));
        assert_eq!(a.is_some(), b2.is_some(), "第 {round} 轮：事务只生效了一半（t={t} i={}）", pair_acked + 1);
        // 计数器：不小于已确认的值，最多多 1
        let n: i64 = get(&mut c, &format!("n:{t}")).map(|v| v.parse().unwrap()).unwrap_or(0);
        assert!(n == incr_acked || n == incr_acked + 1, "第 {round} 轮：计数器 n:{t} = {n}，已确认 {incr_acked}");
        // 以恢复后的实际状态为新的起点
        let next = if a.is_some() { pair_acked + 2 } else { pair_acked + 1 };
        let next = next.max(if get(&mut c, &format!("s:{t}:{}", set_acked + 1)).is_some() { set_acked + 2 } else { set_acked + 1 });
        p.next.store(next as u64, Ordering::Release);
        p.set_acked.store(next - 1, Ordering::Release);
        p.pair_acked.store(next - 1, Ordering::Release);
        p.incr_acked.store(n, Ordering::Release);
    }
}

fn run_crash_rounds(sync: &str, rounds: usize, seed: u64) {
    let tmp = stratadb::engine::testutil::TempDir::new(&format!("crash-{sync}"));
    let dir = tmp.path().join("data");
    let args = ["--sync", sync, "--memtable-size", "96kb", "--target-file-size", "64kb", "--level-base-size", "256kb"];
    let progress: Vec<Arc<Progress>> = (0..WRITERS)
        .map(|_| Arc::new(Progress { set_acked: AtomicI64::new(-1), pair_acked: AtomicI64::new(-1), incr_acked: AtomicI64::new(0), del_acked: AtomicI64::new(-1), next: AtomicU64::new(0) }))
        .collect();
    let mut rng = Rng::new(seed);
    let mut total_ops = 0u64;
    let mut torn_rounds = 0;
    for round in 0..rounds {
        let mut s = Server::start_in(&dir, &args);
        if s.log_text().contains("half-written") {
            torn_rounds += 1;
        }
        // 先核对上一轮崩溃之后的状态
        verify_state(&s, &progress, round);
        let stop = Arc::new(AtomicBool::new(false));
        let before: u64 = progress.iter().map(|p| p.next.load(Ordering::Acquire)).sum();
        // 补齐上一轮“正在路上”的那一步里可能缺的部分，保持每步的不变量
        {
            let mut c = s.client();
            for (t, p) in progress.iter().enumerate() {
                let upto = p.next.load(Ordering::Acquire);
                for i in upto.saturating_sub(2)..upto {
                    for prefix in ["s", "pa", "pb"] {
                        let key = format!("{prefix}:{t}:{i}");
                        let deleted = prefix == "s" && (i + 3) % 5 == 0;
                        if !deleted && get(&mut c, &key).is_none() {
                            c.cmd(&["SET", &key, &value(t, i)]).unwrap();
                        }
                    }
                }
                // 删除进度同样以当前状态为准
                let done = (0..upto).rev().find(|i| i % 5 == 0 && *i >= 3 && get(&mut c, &format!("s:{t}:{}", i - 3)).is_none());
                p.del_acked.store(done.map(|d| d as i64).unwrap_or(-1), Ordering::Release);
                for i in (0..upto).filter(|i| i % 5 == 0 && *i >= 3) {
                    c.cmd(&["DEL", &format!("s:{t}:{}", i - 3)]).unwrap();
                    p.del_acked.store(i as i64, Ordering::Release);
                }
            }
        }
        let hs: Vec<_> = (0..WRITERS)
            .map(|t| {
                let (addr, p, stop) = (s.resp.clone(), progress[t].clone(), stop.clone());
                std::thread::spawn(move || writer(addr, t, p, stop))
            })
            .collect();
        std::thread::sleep(Duration::from_millis(rng.range(40, 450)));
        s.kill9();
        stop.store(true, Ordering::Relaxed);
        for h in hs {
            h.join().unwrap();
        }
        total_ops += progress.iter().map(|p| p.next.load(Ordering::Acquire)).sum::<u64>() - before;
        // 进程被杀之后，磁盘上的状态必须通过完整校验（末尾写了一半的记录不算损坏）
        let rep = stratadb::engine::verify_dir(&dir).unwrap();
        assert!(rep.ok(), "第 {round} 轮崩溃后校验失败：{:?}", rep.errors);
    }
    let mut s = Server::start_in(&dir, &args);
    verify_state(&s, &progress, rounds);
    let mut c = s.client();
    assert!(matches!(c.cmd(&["STRATA.COMPACT"]).unwrap(), Reply::Simple(_)));
    assert!(matches!(c.cmd(&["STRATA.VERIFY"]).unwrap(), Reply::Array(_)));
    drop(c);
    assert_eq!(s.terminate(), Some(0));
    assert!(stratadb::engine::verify_dir(&dir).unwrap().ok());
    eprintln!("sync={sync}：{rounds} 轮 kill -9，共确认 {total_ops} 步写入（每步 5 条命令），其中 {torn_rounds} 轮恢复时丢弃了写了一半的日志尾部");
    assert!(total_ops > rounds as u64 * 5, "写入负载太轻（{total_ops} 步），测试没有意义");
}

fn rounds(default: usize) -> usize {
    std::env::var("STRATADB_CRASH_ROUNDS").ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

#[test]
fn kill9_under_load_sync_always_loses_no_acknowledged_write() {
    run_crash_rounds("always", rounds(30), 1);
}

/// 进程崩溃（而不是断电）时，三种落盘策略都不丢已确认的写入：确认之前数据已经交给了操作系统。
#[test]
fn kill9_under_load_sync_never_and_everysec() {
    run_crash_rounds("never", rounds(30) / 2, 2);
    run_crash_rounds("everysec", rounds(30) / 3, 3);
}
