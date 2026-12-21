//! 引擎的基本语义：读写、删除、TTL、快照、迭代、刷盘、合并、重启恢复、清空、备份与恢复。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use stratadb::engine::testutil::TempDir;
use stratadb::engine::{restore, verify_dir, Db, Options, SyncPolicy, WriteBatch};

fn small_opts() -> Options {
    Options {
        memtable_size: 32 * 1024,
        block_size: 512,
        block_cache_bytes: 256 * 1024,
        sync: SyncPolicy::Never,
        target_file_size: 24 * 1024,
        level_base_bytes: 64 * 1024,
        level_multiplier: 4,
        ..Options::default()
    }
}

fn collect(db: &Db, start: &[u8], end: Option<&[u8]>) -> Vec<(Vec<u8>, Vec<u8>)> {
    let mut it = db.iter(start, end);
    let mut v = Vec::new();
    while let Some((k, val, _)) = it.next().unwrap() {
        v.push((k, val));
    }
    v
}

#[test]
fn put_get_delete_overwrite() {
    let d = TempDir::new("basic");
    let db = Db::open(d.path(), small_opts()).unwrap();
    assert!(db.recovery_info().fresh);
    assert_eq!(db.get(b"missing").unwrap(), None);
    db.put(b"a", b"1").unwrap();
    db.put(b"b", b"2").unwrap();
    db.put(b"a", b"3").unwrap();
    assert_eq!(db.get(b"a").unwrap().as_deref(), Some(&b"3"[..]));
    db.delete(b"b").unwrap();
    assert_eq!(db.get(b"b").unwrap(), None);
    db.delete(b"never-existed").unwrap();
    // 空键、空值、二进制内容
    db.put(b"", b"").unwrap();
    assert_eq!(db.get(b"").unwrap().as_deref(), Some(&b""[..]));
    let bin: Vec<u8> = (0..=255u8).collect();
    db.put(&bin, &bin).unwrap();
    assert_eq!(db.get(&bin).unwrap(), Some(bin.clone()));
    assert_eq!(collect(&db, b"", None), vec![(vec![], vec![]), (bin.clone(), bin.clone()), (b"a".to_vec(), b"3".to_vec())]);
    // 过长的键被拒绝，不影响其他数据
    let e = db.put(&vec![b'k'; 70_000], b"v").unwrap_err();
    assert_eq!(e.code, "invalid_argument");
    assert_eq!(db.get(b"a").unwrap().as_deref(), Some(&b"3"[..]));
}

#[test]
fn survives_reopen_with_and_without_flush() {
    let d = TempDir::new("reopen");
    {
        let db = Db::open(d.path(), small_opts()).unwrap();
        for i in 0..3000u32 {
            db.put(format!("key{:05}", i).as_bytes(), format!("value-{}", i).as_bytes()).unwrap();
        }
        for i in (0..3000u32).step_by(3) {
            db.delete(format!("key{:05}", i).as_bytes()).unwrap();
        }
        assert!(db.stats().sst_files > 0, "应该已经发生过刷盘");
    }
    for round in 0..3 {
        let db = Db::open(d.path(), small_opts()).unwrap();
        assert!(!db.recovery_info().fresh);
        for i in 0..3000u32 {
            let got = db.get(format!("key{:05}", i).as_bytes()).unwrap();
            if i % 3 == 0 {
                assert_eq!(got, None, "round {round} key {i}");
            } else {
                assert_eq!(got, Some(format!("value-{}", i).into_bytes()), "round {round} key {i}");
            }
        }
        assert_eq!(collect(&db, b"key", Some(b"kez")).len(), 2000);
        db.put(format!("extra{round}").as_bytes(), b"x").unwrap();
    }
    let db = Db::open(d.path(), small_opts()).unwrap();
    assert_eq!(collect(&db, b"extra", Some(b"extrb")).len(), 3);
    drop(db);
    assert!(verify_dir(d.path()).unwrap().ok());
}

#[test]
fn second_open_is_rejected_by_lock() {
    let d = TempDir::new("lock");
    let db = Db::open(d.path(), small_opts()).unwrap();
    let e = Db::open(d.path(), small_opts()).err().unwrap();
    assert_eq!(e.code, "locked");
    assert_eq!(verify_dir(d.path()).unwrap_err().code, "locked");
    drop(db);
    Db::open(d.path(), small_opts()).unwrap();
}

#[test]
fn snapshots_are_isolated_from_later_writes_flush_and_compaction() {
    let d = TempDir::new("snap");
    let db = Db::open(d.path(), small_opts()).unwrap();
    for i in 0..500u32 {
        db.put(format!("k{:04}", i).as_bytes(), b"old").unwrap();
    }
    let snap = db.snapshot();
    for i in 0..500u32 {
        if i % 2 == 0 {
            db.put(format!("k{:04}", i).as_bytes(), b"new").unwrap();
        } else {
            db.delete(format!("k{:04}", i).as_bytes()).unwrap();
        }
    }
    db.put(b"zzz-added", b"x").unwrap();
    db.flush().unwrap();
    db.compact_all().unwrap();
    // 快照仍然看到旧世界
    for i in 0..500u32 {
        assert_eq!(snap.get(format!("k{:04}", i).as_bytes()).unwrap().unwrap().value, b"old");
    }
    assert!(snap.get(b"zzz-added").unwrap().is_none());
    let mut it = snap.iter(b"", None);
    let mut n = 0;
    while let Some((_, v, _)) = it.next().unwrap() {
        assert_eq!(v, b"old");
        n += 1;
    }
    assert_eq!(n, 500);
    // 当前视图看到新世界
    assert_eq!(collect(&db, b"k", Some(b"l")).len(), 250);
    assert_eq!(db.get(b"k0001").unwrap(), None);
    assert_eq!(db.get(b"k0002").unwrap().as_deref(), Some(&b"new"[..]));
    drop(it);
    drop(snap);
}

#[test]
fn range_and_prefix_scans() {
    let d = TempDir::new("scan");
    let db = Db::open(d.path(), small_opts()).unwrap();
    for p in ["user:", "order:", "cart:"] {
        for i in 0..300u32 {
            db.put(format!("{p}{:04}", i).as_bytes(), format!("{i}").as_bytes()).unwrap();
        }
    }
    db.put(b"user", b"exact").unwrap();
    db.put(b"user;", b"after").unwrap();
    db.flush().unwrap();
    for i in 0..300u32 {
        if i % 10 == 0 {
            db.delete(format!("user:{:04}", i).as_bytes()).unwrap();
        }
    }
    let users = collect(&db, b"user:", Some(b"user;"));
    assert_eq!(users.len(), 270);
    assert!(users.windows(2).all(|w| w[0].0 < w[1].0));
    assert!(users.iter().all(|(k, _)| k.starts_with(b"user:")));
    assert_eq!(collect(&db, b"user:0100", Some(b"user:0110")).len(), 9);
    assert_eq!(collect(&db, b"user:0101", Some(b"user:0101")).len(), 0);
    assert_eq!(collect(&db, b"z", None).len(), 0);
    assert_eq!(collect(&db, b"user:9", Some(b"a")).len(), 0); // end < start
    assert_eq!(collect(&db, b"", None).len(), 900 - 30 + 2);
}

#[test]
fn ttl_expiry_and_clock_going_backwards() {
    let d = TempDir::new("ttl");
    let clock = Arc::new(AtomicU64::new(1_000_000));
    let c2 = clock.clone();
    let mut opts = small_opts();
    opts.clock = Some(Arc::new(move || c2.load(Ordering::SeqCst)));
    let db = Db::open(d.path(), opts.clone()).unwrap();
    db.put_with_expire(b"short", b"v", 1_000_500).unwrap();
    db.put_with_expire(b"long", b"v", 2_000_000).unwrap();
    db.put(b"forever", b"v").unwrap();
    assert_eq!(db.get_entry(b"short").unwrap().unwrap().expire, 1_000_500);
    clock.store(1_000_499, Ordering::SeqCst);
    assert!(db.get(b"short").unwrap().is_some());
    clock.store(1_000_500, Ordering::SeqCst);
    assert!(db.get(b"short").unwrap().is_none(), "到达过期时间即不可见");
    assert_eq!(collect(&db, b"", None).len(), 2);

    // 时钟倒退：已经过期的键不能“复活”
    clock.store(900_000, Ordering::SeqCst);
    assert!(db.get(b"short").unwrap().is_none());
    assert_eq!(db.now(), 1_000_500);
    assert_eq!(collect(&db, b"", None).len(), 2);

    // 重启后时钟仍然比高水位早：依旧不复活
    db.flush().unwrap();
    drop(db);
    let db = Db::open(d.path(), opts.clone()).unwrap();
    assert!(db.get(b"short").unwrap().is_none());
    assert!(db.now() >= 1_000_500);
    assert!(db.get(b"long").unwrap().is_some());

    // 时钟前进：long 过期；合并后物理删除，forever 还在
    clock.store(3_000_000, Ordering::SeqCst);
    assert!(db.get(b"long").unwrap().is_none());
    db.compact_all().unwrap();
    assert_eq!(collect(&db, b"", None), vec![(b"forever".to_vec(), b"v".to_vec())]);
    assert_eq!(db.stats().sst_entries, 1);

    // 覆盖写会重置过期时间
    db.put_with_expire(b"k", b"1", 3_000_100).unwrap();
    db.put(b"k", b"2").unwrap();
    clock.store(4_000_000, Ordering::SeqCst);
    assert_eq!(db.get(b"k").unwrap().as_deref(), Some(&b"2"[..]));
}

#[test]
fn expired_value_still_shadows_older_version_in_deeper_level() {
    let d = TempDir::new("ttl-shadow");
    let clock = Arc::new(AtomicU64::new(1000));
    let c2 = clock.clone();
    let mut opts = small_opts();
    opts.background_compaction = false;
    opts.clock = Some(Arc::new(move || c2.load(Ordering::SeqCst)));
    let db = Db::open(d.path(), opts).unwrap();
    db.put(b"k", b"old-permanent").unwrap();
    db.compact_all().unwrap(); // 旧版本沉到 L1
    db.put_with_expire(b"k", b"temp", 2000).unwrap();
    db.flush().unwrap(); // 新版本在 L0
    clock.store(5000, Ordering::SeqCst);
    assert_eq!(db.get(b"k").unwrap(), None);
    // 再刷一个 L0 文件并多次重开：过期的新版本不能让旧版本重新露出来
    db.put(b"other", b"x").unwrap();
    db.flush().unwrap();
    assert_eq!(db.get(b"k").unwrap(), None);
    db.compact_all().unwrap();
    assert_eq!(db.get(b"k").unwrap(), None);
    assert_eq!(collect(&db, b"", None).len(), 1);
}

#[test]
fn atomic_batches_and_update_transactions() {
    let d = TempDir::new("batch");
    let db = Db::open(d.path(), small_opts()).unwrap();
    let mut b = WriteBatch::new();
    b.put(b"a", b"1", 0);
    b.put(b"b", b"2", 0);
    b.delete(b"a");
    b.put(b"a", b"3", 0); // 同一批次里后写的覆盖先写的
    db.write(b).unwrap();
    assert_eq!(db.get(b"a").unwrap().as_deref(), Some(&b"3"[..]));
    db.write(WriteBatch::new()).unwrap();

    // 读-改-写：闭包里读到自己尚未提交的写入
    let r = db
        .update(|t| {
            assert_eq!(t.get(b"a")?.unwrap().value, b"3");
            t.put(b"a", b"4", 0);
            assert_eq!(t.get(b"a")?.unwrap().value, b"4");
            t.delete(b"b");
            assert!(t.get(b"b")?.is_none());
            t.put(b"c", b"5", 0);
            let mut seen = Vec::new();
            t.scan(b"", None, &mut |k, v, _| {
                seen.push((k.to_vec(), v.to_vec()));
                true
            })?;
            assert_eq!(seen, vec![(b"a".to_vec(), b"4".to_vec()), (b"c".to_vec(), b"5".to_vec())]);
            Ok(42)
        })
        .unwrap();
    assert_eq!(r, 42);
    assert_eq!(collect(&db, b"", None), vec![(b"a".to_vec(), b"4".to_vec()), (b"c".to_vec(), b"5".to_vec())]);

    // 闭包返回错误：什么都不写
    let e = db.update(|t| -> stratadb::i18n::Result<()> {
        t.put(b"a", b"should-not-apply", 0);
        Err(stratadb::i18n::Error::invalid("err.internal", vec![("detail", "x".into())]))
    });
    assert!(e.is_err());
    assert_eq!(db.get(b"a").unwrap().as_deref(), Some(&b"4"[..]));
}

#[test]
fn compaction_drops_garbage_and_keeps_levels_sorted() {
    let d = TempDir::new("compact");
    let db = Db::open(d.path(), small_opts()).unwrap();
    // 反复覆盖同一批键，制造大量旧版本
    for round in 0..30u32 {
        for i in 0..400u32 {
            db.put(format!("key{:04}", i).as_bytes(), format!("r{round}-{}", "x".repeat(40)).as_bytes()).unwrap();
        }
    }
    for i in 0..200u32 {
        db.delete(format!("key{:04}", i).as_bytes()).unwrap();
    }
    db.compact_all().unwrap();
    let st = db.stats();
    assert_eq!(st.sst_entries, 200, "全量合并后只剩存活键的最新版本：{st:?}");
    assert!(st.compactions > 0);
    assert!(st.levels[0].files == 0);
    let all = collect(&db, b"", None);
    assert_eq!(all.len(), 200);
    assert!(all.iter().all(|(_, v)| v.starts_with(b"r29-")));
    assert!(db.verify_live().ok());
    drop(db);
    let rep = verify_dir(d.path()).unwrap();
    assert!(rep.ok(), "{:?}", rep.errors);
    assert_eq!(rep.entries, 200);
}

#[test]
fn background_compaction_builds_multiple_levels_without_losing_data() {
    let d = TempDir::new("levels");
    let db = Db::open(d.path(), small_opts()).unwrap();
    let n = 20_000u32;
    for i in 0..n {
        // 乱序写入，让各层的键范围互相交叠
        let k = (i * 7919) % n; // 7919 与 n 互素，所以这是一个排列
        db.put(format!("key{:06}", k).as_bytes(), format!("value-{k}-{}", "y".repeat(30)).as_bytes()).unwrap();
    }
    db.flush().unwrap();
    // 等后台合并平息
    for _ in 0..200 {
        let st = db.stats();
        if st.levels[0].files < 4 && !st.compaction_running {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let st = db.stats();
    let used_levels = st.levels.iter().filter(|l| l.files > 0).count();
    assert!(used_levels >= 2, "应当出现多层：{:?}", st.levels);
    assert!(st.compaction_error.is_none() && st.flush_error.is_none());
    for i in (0..n).step_by(7) {
        assert_eq!(db.get(format!("key{:06}", i).as_bytes()).unwrap(), Some(format!("value-{i}-{}", "y".repeat(30)).into_bytes()), "key {i}");
    }
    assert_eq!(collect(&db, b"", None).len(), n as usize);
    assert!(db.verify_live().ok());
}

#[test]
fn clear_is_atomic_and_durable() {
    let d = TempDir::new("clear");
    {
        let db = Db::open(d.path(), small_opts()).unwrap();
        for i in 0..5000u32 {
            db.put(format!("k{:05}", i).as_bytes(), &[b'v'; 50]).unwrap();
        }
        let snap = db.snapshot();
        db.clear().unwrap();
        assert_eq!(collect(&db, b"", None).len(), 0);
        assert_eq!(db.get(b"k00001").unwrap(), None);
        // 清空之前的快照仍然可读
        assert!(snap.get(b"k00001").unwrap().is_some());
        db.put(b"after", b"1").unwrap();
        drop(snap);
    }
    let db = Db::open(d.path(), small_opts()).unwrap();
    assert_eq!(collect(&db, b"", None), vec![(b"after".to_vec(), b"1".to_vec())]);
    drop(db);
    // 旧文件已被回收
    let ssts = std::fs::read_dir(d.path()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().ends_with(".sst")).count();
    assert!(ssts <= 1, "清空后不应残留旧的表文件，实际 {ssts} 个");
}

#[test]
fn backup_is_consistent_and_restorable() {
    let d = TempDir::new("backup-src");
    let out = TempDir::new("backup-out");
    let db = Arc::new(Db::open(d.path(), small_opts()).unwrap());
    for i in 0..4000u32 {
        db.put(format!("k{:05}", i).as_bytes(), format!("v{i}").as_bytes()).unwrap();
    }
    // 备份的同时持续写入
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (db2, stop2) = (db.clone(), stop.clone());
    let writer = std::thread::spawn(move || {
        let mut i = 0u32;
        while !stop2.load(Ordering::SeqCst) {
            db2.put(format!("live{:07}", i).as_bytes(), b"x").unwrap();
            i += 1;
        }
        i
    });
    let dest = out.path().join("bk1");
    let info = db.backup(&dest).unwrap();
    stop.store(true, Ordering::SeqCst);
    let written = writer.join().unwrap();
    assert!(info.files > 0 && info.bytes > 0);

    // 目标非空时拒绝
    assert_eq!(db.backup(&dest).unwrap_err().code, "invalid_argument");
    // 备份目录通过校验，并且本身可以打开
    let rep = verify_dir(&dest).unwrap();
    assert!(rep.ok(), "{:?}", rep.errors);
    let restored = out.path().join("restored");
    restore(&dest, &restored).unwrap();
    assert_eq!(restore(&dest, &restored).unwrap_err().code, "invalid_argument");
    let r = Db::open(&restored, small_opts()).unwrap();
    for i in 0..4000u32 {
        assert_eq!(r.get(format!("k{:05}", i).as_bytes()).unwrap(), Some(format!("v{i}").into_bytes()));
    }
    // live* 键是备份期间写入的：备份里是它的一个前缀（没有空洞）
    let live = collect(&r, b"live", Some(b"livf"));
    assert!(live.len() as u32 <= written);
    for (idx, (k, _)) in live.iter().enumerate() {
        assert_eq!(k, format!("live{:07}", idx).as_bytes(), "备份必须是写入历史的一个前缀");
    }
    // 源库不受影响
    assert_eq!(collect(&db, b"k", Some(b"l")).len(), 4000);

    // 损坏的备份拒绝恢复
    let sst = std::fs::read_dir(&dest).unwrap().flatten().find(|e| e.file_name().to_string_lossy().ends_with(".sst")).unwrap().path();
    let mut bytes = std::fs::read(&sst).unwrap();
    bytes[100] ^= 0xff;
    std::fs::write(&sst, &bytes).unwrap();
    let e = restore(&dest, &out.path().join("restored2")).unwrap_err();
    assert!(e.is_corruption());
    assert!(!out.path().join("restored2").exists());
}

#[test]
fn large_values_and_many_versions() {
    let d = TempDir::new("large");
    let db = Db::open(d.path(), small_opts()).unwrap();
    let big: Vec<u8> = (0..3_000_000u32).map(|i| (i % 251) as u8).collect();
    db.put(b"big", &big).unwrap();
    db.put(b"small", b"s").unwrap();
    for i in 0..2000u32 {
        db.put(b"hot", format!("{i}").as_bytes()).unwrap();
    }
    db.flush().unwrap();
    assert_eq!(db.get(b"big").unwrap().unwrap(), big);
    assert_eq!(db.get(b"hot").unwrap().unwrap(), b"1999");
    drop(db);
    let db = Db::open(d.path(), small_opts()).unwrap();
    assert_eq!(db.get(b"big").unwrap().unwrap(), big);
    db.compact_all().unwrap();
    assert_eq!(db.get(b"big").unwrap().unwrap().len(), big.len());
    assert_eq!(db.stats().sst_entries, 3);
}

/// 回归：恢复时把 WAL 刷成表文件，曾因为“没有更新版本”的哨兵值与“无快照”的 u64::MAX 相撞，
/// 把每个键最新的版本都当成被遮住的旧版本丢掉——重启后未刷盘的写入全部消失。
#[test]
fn regression_recovery_keeps_the_newest_version_of_every_key() {
    let d = TempDir::new("regress-sentinel");
    {
        let db = Db::open(d.path(), Options { sync: SyncPolicy::Never, ..Options::default() }).unwrap();
        db.put(b"only-in-wal", b"v1").unwrap();
        db.put(b"only-in-wal", b"v2").unwrap();
        db.put(b"deleted", b"x").unwrap();
        db.delete(b"deleted").unwrap();
        assert_eq!(db.stats().sst_files, 0, "数据应当还只在 WAL 和内存表里");
    }
    let db = Db::open(d.path(), Options::default()).unwrap();
    assert_eq!(db.recovery_info().wal_records, 4);
    assert_eq!(db.get(b"only-in-wal").unwrap().as_deref(), Some(&b"v2"[..]));
    assert_eq!(db.get(b"deleted").unwrap(), None);
    // 恢复时每个键只保留最新版本（这里是一条值 + 一条删除标记）
    assert_eq!(db.stats().sst_entries, 2);
}

#[test]
fn manifest_is_rewritten_when_it_grows_and_stays_consistent() {
    let d = TempDir::new("manifest-rotate");
    let mut opts = small_opts();
    opts.manifest_rotate_bytes = 2000;
    let manifests = |dir: &std::path::Path| -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).filter(|n| n.starts_with("MANIFEST-")).collect();
        v.sort();
        v
    };
    let db = Db::open(d.path(), opts.clone()).unwrap();
    let first = manifests(d.path());
    assert_eq!(first.len(), 1);
    for round in 0..60u32 {
        for i in 0..200u32 {
            db.put(format!("key{:05}", (i * 37 + round * 101) % 5000).as_bytes(), format!("r{round}-{}", "v".repeat(60)).as_bytes()).unwrap();
        }
        db.flush().unwrap();
    }
    db.put(b"tail", b"in-wal").unwrap();
    let now = manifests(d.path());
    assert_eq!(now.len(), 1, "旧清单应当被删除：{now:?}");
    assert_ne!(now, first, "清单应当已经重写过");
    assert!(std::fs::metadata(d.path().join(&now[0])).unwrap().len() < 20_000, "清单没有被压缩");
    assert_eq!(std::fs::read_to_string(d.path().join("CURRENT")).unwrap().trim(), now[0]);
    let expect = collect(&db, b"", None);
    // “崩溃拷贝”：此刻磁盘上的状态必须能恢复出同样的内容
    let copy = TempDir::new("manifest-rotate-copy");
    for _ in 0..200 {
        if db.stats().imm_bytes == 0 && !db.stats().compaction_running {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let mut copied = None;
    for _ in 0..50 {
        let target = copy.path().join("db");
        let _ = std::fs::remove_dir_all(&target);
        std::fs::create_dir_all(&target).unwrap();
        for e in std::fs::read_dir(d.path()).unwrap().flatten() {
            if e.file_name() != "LOCK" {
                let _ = std::fs::copy(e.path(), target.join(e.file_name()));
            }
        }
        if let Ok(c) = Db::open(&target, opts.clone()) {
            copied = Some(collect(&c, b"", None));
            break;
        }
    }
    assert_eq!(copied.as_ref(), Some(&expect), "重写清单之后的崩溃恢复");
    drop(db);
    assert!(verify_dir(d.path()).unwrap().ok());
    let db = Db::open(d.path(), opts).unwrap();
    assert_eq!(collect(&db, b"", None), expect);
}

#[test]
fn failed_manifest_rewrite_keeps_using_the_old_one() {
    use stratadb::engine::env::Faults;
    let d = TempDir::new("manifest-rotate-fail");
    let faults = Arc::new(Faults::default());
    let mut opts = small_opts();
    opts.background_compaction = false;
    opts.manifest_rotate_bytes = 600;
    opts.faults = Some(faults.clone());
    let db = Db::open(d.path(), opts.clone()).unwrap();
    let mut expect = Vec::new();
    for round in 0..30u32 {
        let k = format!("k{round:03}");
        db.put(k.as_bytes(), b"v").unwrap();
        // 刷盘本身（表文件 + 清单追加）恰好够用，随后的清单重写写到一半就没有空间了
        let table_bytes = 200;
        faults.write_budget.store(if round % 2 == 0 { table_bytes + 150 } else { -1 }, Ordering::SeqCst);
        let flushed = db.flush();
        faults.write_budget.store(-1, Ordering::SeqCst);
        if flushed.is_err() {
            // 预算连刷盘都不够：等后台重试成功
            for _ in 0..300 {
                if db.stats().imm_bytes == 0 {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        }
        expect.push((k.into_bytes(), b"v".to_vec()));
        assert_eq!(collect(&db, b"", None), expect, "round {round}");
        assert!(db.stats().fatal_error.is_none());
    }
    assert!(faults.failed_writes.load(Ordering::SeqCst) >= 5, "故障注入没有真正命中（{} 次）", faults.failed_writes.load(Ordering::SeqCst));
    drop(db);
    let rep = verify_dir(d.path()).unwrap();
    assert!(rep.ok(), "{:?}", rep.errors);
    opts.faults = None;
    let db = Db::open(d.path(), opts).unwrap();
    assert_eq!(collect(&db, b"", None), expect);
    let left: Vec<String> = std::fs::read_dir(d.path()).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).filter(|n| n.starts_with("MANIFEST-") || n.ends_with(".tmp")).collect();
    assert_eq!(left.len(), 1, "不应残留半成品：{left:?}");
}

#[test]
fn key_only_scan_shares_snapshot_and_visibility_with_regular_scan() {
    let dir = TempDir::new("keyscan");
    let db = Db::open(dir.path(), small_opts()).unwrap();
    db.put(b"a", &[42; 8192]).unwrap();
    db.put(b"b", b"old").unwrap();
    db.put(b"c", b"outside").unwrap();
    db.flush().unwrap();
    db.delete(b"b").unwrap();
    let snap = db.snapshot();
    db.delete(b"a").unwrap();
    let mut it = snap.iter(b"a", Some(b"c"));
    assert_eq!(it.next_key().unwrap(), Some((b"a".to_vec(), 0)));
    assert_eq!(it.next_key().unwrap(), None);
    assert_eq!(snap.get(b"a").unwrap().unwrap().value.len(), 8192);
}
