//! 破坏性测试：对数据目录里每一种文件做截断、比特翻转、删除，
//! 要求打开 / 校验要么报告损坏，要么恢复出正确的数据——绝不 panic，绝不悄悄返回错误的数据。
//! 另外覆盖磁盘写满、fsync 失败等 I/O 故障。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use stratadb::engine::env::Faults;
use stratadb::engine::testutil::TempDir;
use stratadb::engine::{verify_dir, Db, Options, SyncPolicy};
use stratadb::util::rng::Rng;

fn opts() -> Options {
    Options {
        memtable_size: 16 * 1024,
        block_size: 256,
        block_cache_bytes: 0,
        sync: SyncPolicy::Never,
        target_file_size: 8 * 1024,
        level_base_bytes: 24 * 1024,
        level_multiplier: 3,
        background_compaction: false,
        ..Options::default()
    }
}

/// 构造一个“样本库”：多层 SSTable + 清单 + 带未刷盘数据的 WAL。
/// 返回 (SST 里的数据, 只在 WAL 里的写入序列)。
type Pairs = Vec<(Vec<u8>, Vec<u8>)>;

fn build_sample(dir: &Path) -> (BTreeMap<Vec<u8>, Vec<u8>>, Pairs) {
    let db = Db::open(dir, opts()).unwrap();
    let mut base = BTreeMap::new();
    let mut rng = Rng::new(1);
    for round in 0..3 {
        for i in 0..400u32 {
            let k = format!("base{:04}", (i * 7 + round * 131) % 600).into_bytes();
            let v = rng.bytes(20 + (i % 40) as usize);
            db.put(&k, &v).unwrap();
            base.insert(k, v);
        }
        db.flush().unwrap();
        db.compact_once().unwrap();
    }
    for i in 0..50u32 {
        let k = format!("base{:04}", i * 3).into_bytes();
        db.delete(&k).unwrap();
        base.remove(&k);
    }
    db.flush().unwrap();
    // 这些只存在于 WAL
    let mut wal_writes = Vec::new();
    for i in 0..60u32 {
        let k = format!("wal{:03}", i).into_bytes();
        let v = format!("wal-value-{i}").into_bytes();
        db.put(&k, &v).unwrap();
        wal_writes.push((k, v));
    }
    assert!(db.stats().sst_files >= 2);
    drop(db);
    (base, wal_writes)
}

fn copy_dir(from: &Path, to: &Path) {
    let _ = std::fs::remove_dir_all(to);
    std::fs::create_dir_all(to).unwrap();
    for e in std::fs::read_dir(from).unwrap() {
        let e = e.unwrap();
        std::fs::copy(e.path(), to.join(e.file_name())).unwrap();
    }
}

#[derive(Debug, PartialEq)]
enum Outcome {
    /// 打开失败并报告损坏。
    Rejected,
    /// 打开成功，数据完全正确。
    Intact,
    /// 打开成功，SST 数据正确，WAL 写入只恢复出前 n 条（尾部写了一半）。
    WalPrefix(usize),
    /// 打开成功，但读取时报告损坏（没有返回错误数据）。
    ReadError,
}

/// 打开被破坏的目录并核对。任何“悄悄返回错误数据”的情况直接 panic。
fn check(dir: &Path, base: &BTreeMap<Vec<u8>, Vec<u8>>, wal: &[(Vec<u8>, Vec<u8>)], what: &str) -> Outcome {
    let db = match Db::open(dir, opts()) {
        Ok(db) => db,
        Err(e) => {
            assert!(e.is_corruption(), "{what}: 打开失败但不是“损坏”错误：{e} ({})", e.code);
            return Outcome::Rejected;
        }
    };
    let mut read_error = false;
    // 点查
    for (k, v) in base.iter() {
        match db.get(k) {
            Ok(Some(got)) => assert_eq!(&got, v, "{what}: 键 {:?} 的值被悄悄改变", String::from_utf8_lossy(k)),
            Ok(None) => panic!("{what}: 键 {:?} 悄悄丢失", String::from_utf8_lossy(k)),
            Err(e) => {
                assert!(e.is_corruption(), "{what}: {e}");
                read_error = true;
            }
        }
    }
    // 全量扫描
    let mut it = db.iter(b"", None);
    let mut scanned: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
    loop {
        match it.next() {
            Ok(Some((k, v, _))) => scanned.push((k, v)),
            Ok(None) => break,
            Err(e) => {
                assert!(e.is_corruption(), "{what}: {e}");
                read_error = true;
                break;
            }
        }
    }
    drop(it);
    if read_error {
        // 扫描在报错之前给出的内容也必须都是对的
        for (k, v) in &scanned {
            let expect = base.get(k).or_else(|| wal.iter().find(|(wk, _)| wk == k).map(|(_, v)| v));
            assert_eq!(expect, Some(v), "{what}: 扫描返回了错误的数据");
        }
        return Outcome::ReadError;
    }
    let got_base: Vec<_> = scanned.iter().filter(|(k, _)| k.starts_with(b"base")).cloned().collect();
    let want_base: Vec<_> = base.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    assert_eq!(got_base.len(), want_base.len(), "{what}: SST 数据的键数不对");
    assert_eq!(got_base, want_base, "{what}: SST 数据不一致");
    let got_wal: Vec<_> = scanned.iter().filter(|(k, _)| k.starts_with(b"wal")).cloned().collect();
    assert!(got_wal.len() <= wal.len(), "{what}");
    assert_eq!(&got_wal[..], &wal[..got_wal.len()], "{what}: WAL 恢复结果必须是写入历史的一个前缀");
    if got_wal.len() == wal.len() {
        Outcome::Intact
    } else {
        Outcome::WalPrefix(got_wal.len())
    }
}

fn files_of(dir: &Path, pred: impl Fn(&str) -> bool) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir).unwrap().flatten().map(|e| e.path()).filter(|p| pred(&p.file_name().unwrap().to_string_lossy())).collect();
    v.sort();
    v
}

fn offsets(len: usize, dense_step: usize) -> Vec<usize> {
    let mut v: Vec<usize> = (0..len).step_by(dense_step).collect();
    v.extend((0..len.min(40)).chain(len.saturating_sub(80)..len));
    v.sort();
    v.dedup();
    v
}

#[test]
fn sample_is_healthy() {
    let d = TempDir::new("corrupt-sample");
    let (base, wal) = build_sample(d.path());
    let rep = verify_dir(d.path()).unwrap();
    assert!(rep.ok(), "{:?}", rep.errors);
    assert_eq!(rep.wal_records, 60);
    assert!(rep.tables >= 2);
    assert_eq!(check(d.path(), &base, &wal, "未破坏"), Outcome::Intact);
}

#[test]
fn sstable_truncation_and_bit_flips() {
    let d = TempDir::new("corrupt-sst");
    let work = TempDir::new("corrupt-sst-work");
    let (base, wal) = build_sample(d.path());
    let ssts = files_of(d.path(), |n| n.ends_with(".sst"));
    assert!(ssts.len() >= 2);
    let mut rng = Rng::new(42);
    let mut rejected = 0;
    let mut read_errors = 0;
    for sst in &ssts {
        let name = sst.file_name().unwrap();
        let bytes = std::fs::read(sst).unwrap();
        // 截断：清单里记录的大小对不上，或文件尾不完整 → 必须拒绝打开
        for cut in offsets(bytes.len(), bytes.len() / 12 + 1) {
            copy_dir(d.path(), work.path());
            std::fs::write(work.path().join(name), &bytes[..cut]).unwrap();
            assert!(!verify_dir(work.path()).unwrap().ok(), "verify 应发现 {name:?} 被截断到 {cut}");
            assert_eq!(check(work.path(), &base, &wal, &format!("{name:?} 截断到 {cut}")), Outcome::Rejected);
        }
        // 比特翻转
        for pos in offsets(bytes.len(), bytes.len() / 25 + 1) {
            copy_dir(d.path(), work.path());
            let mut m = bytes.clone();
            m[pos] ^= 1 << rng.below(8);
            std::fs::write(work.path().join(name), &m).unwrap();
            let rep = verify_dir(work.path()).unwrap();
            assert!(!rep.ok(), "verify 应发现 {name:?} 在 {pos} 处的翻转");
            assert!(rep.errors.iter().all(|e| e.is_corruption()));
            match check(work.path(), &base, &wal, &format!("{name:?} 翻转 {pos}")) {
                Outcome::Rejected => rejected += 1,
                Outcome::ReadError => read_errors += 1,
                o => panic!("{name:?} 翻转 {pos} 没有被发现：{o:?}"),
            }
        }
        // 删除
        copy_dir(d.path(), work.path());
        std::fs::remove_file(work.path().join(name)).unwrap();
        assert!(!verify_dir(work.path()).unwrap().ok());
        assert_eq!(check(work.path(), &base, &wal, &format!("{name:?} 被删除")), Outcome::Rejected);
        // 换成另一个合法的 SST（大小不同 / 内容不同）
        let other = ssts.iter().find(|p| *p != sst).unwrap();
        copy_dir(d.path(), work.path());
        std::fs::copy(other, work.path().join(name)).unwrap();
        assert!(!verify_dir(work.path()).unwrap().ok(), "verify 应发现 {name:?} 被换成了别的文件");
    }
    assert!(rejected > 0 && read_errors > 0, "两种发现途径都应该出现：打开时 {rejected}，读取时 {read_errors}");
}

#[test]
fn wal_truncation_and_bit_flips() {
    let d = TempDir::new("corrupt-wal");
    let work = TempDir::new("corrupt-wal-work");
    let (base, wal) = build_sample(d.path());
    let wals = files_of(d.path(), |n| n.ends_with(".wal"));
    assert_eq!(wals.len(), 1);
    let name = wals[0].file_name().unwrap().to_owned();
    let bytes = std::fs::read(&wals[0]).unwrap();
    // 每条记录的起始偏移
    let mut bounds = vec![16usize];
    while *bounds.last().unwrap() < bytes.len() {
        let o = *bounds.last().unwrap();
        let len = u32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]) as usize;
        bounds.push(o + 12 + len);
    }
    assert_eq!(bounds.len(), 61);

    // 在每一个字节处截断：恢复出的一定是“截断点之前完整记录”这个前缀
    for cut in 0..bytes.len() {
        copy_dir(d.path(), work.path());
        std::fs::write(work.path().join(&name), &bytes[..cut]).unwrap();
        let complete = bounds.iter().filter(|b| **b <= cut).count().saturating_sub(1);
        if cut % 97 == 0 {
            // 先校验再打开（打开会把 WAL 回放并换成新的）
            let rep = verify_dir(work.path()).unwrap();
            assert!(rep.ok(), "写了一半的尾部不算损坏：{:?}", rep.errors);
            assert_eq!(rep.wal_records as usize, complete);
        }
        let out = check(work.path(), &base, &wal, &format!("WAL 截断到 {cut}"));
        let expect = if complete == wal.len() { Outcome::Intact } else { Outcome::WalPrefix(complete) };
        assert_eq!(out, expect, "WAL 截断到 {cut}");
    }
    // 翻转每个字节里的一位
    let mut rng = Rng::new(9);
    let last_start = bounds[bounds.len() - 2];
    for pos in 0..bytes.len() {
        copy_dir(d.path(), work.path());
        let mut m = bytes.clone();
        m[pos] ^= 1 << rng.below(8);
        std::fs::write(work.path().join(&name), &m).unwrap();
        match check(work.path(), &base, &wal, &format!("WAL 翻转 {pos}")) {
            Outcome::Rejected => {
                let rep = verify_dir(work.path()).unwrap();
                assert!(!rep.ok() && rep.errors.iter().all(|e| e.is_corruption()));
            }
            // 只有最后一条记录的负载（或它的校验和）被破坏时，才允许当作“写了一半”丢弃
            Outcome::WalPrefix(n) => {
                assert_eq!(n, wal.len() - 1, "WAL 翻转 {pos}");
                assert!(pos >= last_start + 8, "WAL 中间的损坏（偏移 {pos}）被悄悄接受了");
            }
            o => panic!("WAL 翻转 {pos}：{o:?}"),
        }
    }
    // 删除 WAL：清单指向的日志不见了，必须拒绝（否则就是悄悄丢数据）
    copy_dir(d.path(), work.path());
    std::fs::remove_file(work.path().join(&name)).unwrap();
    assert_eq!(check(work.path(), &base, &wal, "WAL 被删除"), Outcome::Rejected);
    assert!(!verify_dir(work.path()).unwrap().ok());

    // 抢救模式：中间损坏时不拒绝打开，保留损坏点之前的内容
    copy_dir(d.path(), work.path());
    let mut m = bytes.clone();
    let mid = bounds[30] + 14;
    m[mid] ^= 0x40;
    std::fs::write(work.path().join(&name), &m).unwrap();
    assert!(Db::open(work.path(), opts()).err().unwrap().is_corruption());
    let mut o = opts();
    o.salvage_wal = true;
    let db = Db::open(work.path(), o).unwrap();
    assert!(db.recovery_info().salvaged);
    assert!(db.recovery_info().wal_dropped_bytes > 0);
    drop(db);
    assert_eq!(check(work.path(), &base, &wal, "抢救之后"), Outcome::WalPrefix(30));
}

#[test]
fn wal_record_removed_from_the_middle_is_detected() {
    let d = TempDir::new("corrupt-wal-gap");
    let (base, wal) = build_sample(d.path());
    let path = files_of(d.path(), |n| n.ends_with(".wal")).remove(0);
    let bytes = std::fs::read(&path).unwrap();
    // 整条删掉第 10 条记录：每条记录各自的校验和都还是对的，只有序列号的连续性能发现
    let mut o = 16usize;
    for _ in 0..10 {
        o += 12 + u32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]) as usize;
    }
    let len = 12 + u32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]) as usize;
    let mut m = bytes[..o].to_vec();
    m.extend_from_slice(&bytes[o + len..]);
    std::fs::write(&path, &m).unwrap();
    assert!(!verify_dir(d.path()).unwrap().ok());
    assert_eq!(check(d.path(), &base, &wal, "WAL 中间少一条记录"), Outcome::Rejected);
}

#[test]
fn manifest_and_current_damage() {
    let d = TempDir::new("corrupt-manifest");
    let work = TempDir::new("corrupt-manifest-work");
    let (base, wal) = build_sample(d.path());
    let manifest = files_of(d.path(), |n| n.starts_with("MANIFEST-")).remove(0);
    let name = manifest.file_name().unwrap().to_owned();
    let bytes = std::fs::read(&manifest).unwrap();
    let mut rng = Rng::new(5);
    let mut intact = 0;
    let mut rejected = 0;
    // 截断：要么拒绝，要么（只丢了最后那条无关紧要的记录）数据完整。不允许悄悄回到旧状态。
    for cut in 0..bytes.len() {
        copy_dir(d.path(), work.path());
        std::fs::write(work.path().join(&name), &bytes[..cut]).unwrap();
        match check(work.path(), &base, &wal, &format!("清单截断到 {cut}")) {
            Outcome::Rejected => rejected += 1,
            Outcome::Intact => intact += 1,
            o => panic!("清单截断到 {cut}：{o:?}"),
        }
    }
    assert!(rejected > intact, "绝大多数截断都应被拒绝（拒绝 {rejected}，完好 {intact}）");
    // 翻转
    for pos in 0..bytes.len() {
        copy_dir(d.path(), work.path());
        let mut m = bytes.clone();
        m[pos] ^= 1 << rng.below(8);
        std::fs::write(work.path().join(&name), &m).unwrap();
        match check(work.path(), &base, &wal, &format!("清单翻转 {pos}")) {
            Outcome::Rejected | Outcome::Intact => {}
            o => panic!("清单翻转 {pos}：{o:?}"),
        }
    }
    // 清单被删除、CURRENT 被删除 / 截断 / 写入垃圾
    copy_dir(d.path(), work.path());
    std::fs::remove_file(work.path().join(&name)).unwrap();
    assert_eq!(check(work.path(), &base, &wal, "清单被删除"), Outcome::Rejected);
    copy_dir(d.path(), work.path());
    std::fs::remove_file(work.path().join("CURRENT")).unwrap();
    assert_eq!(check(work.path(), &base, &wal, "CURRENT 被删除"), Outcome::Rejected);
    assert!(!verify_dir(work.path()).unwrap().ok());
    let current = std::fs::read(d.path().join("CURRENT")).unwrap();
    for cut in 0..current.len() {
        copy_dir(d.path(), work.path());
        std::fs::write(work.path().join("CURRENT"), &current[..cut]).unwrap();
        assert_eq!(check(work.path(), &base, &wal, &format!("CURRENT 截断到 {cut}")), Outcome::Rejected);
    }
    for pos in 0..current.len() {
        for bit in 0..8 {
            copy_dir(d.path(), work.path());
            let mut m = current.clone();
            m[pos] ^= 1 << bit;
            std::fs::write(work.path().join("CURRENT"), &m).unwrap();
            assert_eq!(check(work.path(), &base, &wal, &format!("CURRENT 翻转 {pos}:{bit}")), Outcome::Rejected);
        }
    }
}

#[test]
fn garbage_and_foreign_files_do_not_confuse_open() {
    let d = TempDir::new("corrupt-foreign");
    let (base, wal) = build_sample(d.path());
    // 无关的文件、崩溃留下的临时文件、孤儿表文件（内容是垃圾）
    std::fs::write(d.path().join("notes.txt"), b"hello").unwrap();
    std::fs::write(d.path().join("CURRENT.tmp"), b"junk").unwrap();
    std::fs::write(d.path().join("999999.sst"), b"this is not a table").unwrap();
    std::fs::create_dir(d.path().join("subdir")).unwrap();
    assert_eq!(check(d.path(), &base, &wal, "混入无关文件"), Outcome::Intact);
    assert!(d.path().join("notes.txt").exists(), "不认识的文件不能删");
    // 回归：目录里出现过 999999 号文件后，新文件的编号是 7 位数，重新打开不能把 CURRENT 误判成损坏
    assert!(!d.path().join("999999.sst").exists(), "孤儿表文件应被清理");
    assert!(!d.path().join("CURRENT.tmp").exists());
    // 新分配的文件编号必须避开曾经见过的最大编号，且之后还能正常写入
    let db = Db::open(d.path(), opts()).unwrap();
    for i in 0..2000u32 {
        db.put(format!("more{i}").as_bytes(), &[1u8; 30]).unwrap();
    }
    db.flush().unwrap();
    drop(db);
    assert!(verify_dir(d.path()).unwrap().ok());

    // 完全空的目录、只有垃圾的目录
    let e = TempDir::new("corrupt-empty");
    assert_eq!(verify_dir(e.path()).unwrap_err().code, "not_found");
    assert_eq!(verify_dir(&e.path().join("nope")).unwrap_err().code, "not_found");
    std::fs::write(e.path().join("000001.sst"), b"junk").unwrap();
    assert!(Db::open(e.path(), opts()).err().unwrap().is_corruption(), "有数据文件却没有 CURRENT：不能当成新库");
}

#[test]
fn disk_full_during_writes_loses_nothing_acknowledged() {
    let d = TempDir::new("fault-full");
    let faults = Arc::new(Faults::default());
    let mut o = opts();
    o.faults = Some(faults.clone());
    o.background_compaction = true;
    let db = Db::open(d.path(), o.clone()).unwrap();
    let mut acked: BTreeMap<Vec<u8>, Vec<u8>> = BTreeMap::new();
    let mut rng = Rng::new(77);
    let mut failures = 0;
    for round in 0..40 {
        // 每轮给一个随机的写入预算，耗尽后所有写入（WAL、刷盘、合并、清单）都会失败
        faults.write_budget.store(rng.range(200, 30_000) as i64, Ordering::SeqCst);
        for i in 0..400u32 {
            let k = format!("k{:05}", rng.below(3000)).into_bytes();
            let v = rng.bytes(10 + (i % 50) as usize);
            match db.put(&k, &v) {
                Ok(()) => {
                    acked.insert(k, v);
                }
                Err(e) => {
                    failures += 1;
                    assert!(e.code == "io" || e.code == "readonly", "round {round}: 意外的错误 {e} ({})", e.code);
                }
            }
        }
        // 磁盘“腾出空间”
        faults.write_budget.store(-1, Ordering::SeqCst);
        // 等后台任务从错误中恢复
        for _ in 0..600 {
            let st = db.stats();
            if st.flush_error.is_none() && st.imm_bytes == 0 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(db.stats().fatal_error.is_none(), "写满不应导致不可恢复的错误：{:?}", db.stats().fatal_error);
        // 已确认的写入一条不少；被拒绝的写入没有生效（值与确认过的一致）
        for (k, v) in &acked {
            assert_eq!(db.get(k).unwrap().as_ref(), Some(v), "round {round}");
        }
    }
    assert!(failures > 100, "故障注入应该真的造成了写入失败（实际 {failures} 次）");
    db.put(b"after-recovery", b"ok").unwrap();
    acked.insert(b"after-recovery".to_vec(), b"ok".to_vec());
    drop(db);
    // 重启后依然完整，且所有校验和通过
    let rep = verify_dir(d.path()).unwrap();
    assert!(rep.ok(), "{:?}", rep.errors);
    o.faults = None;
    let db = Db::open(d.path(), o).unwrap();
    let mut it = db.iter(b"", None);
    let mut all = BTreeMap::new();
    while let Some((k, v, _)) = it.next().unwrap() {
        all.insert(k, v);
    }
    assert_eq!(all, acked);
}

#[test]
fn fsync_failure_makes_database_read_only_instead_of_lying() {
    let d = TempDir::new("fault-fsync");
    let faults = Arc::new(Faults::default());
    let mut o = opts();
    o.faults = Some(faults.clone());
    o.sync = SyncPolicy::Always;
    let db = Db::open(d.path(), o.clone()).unwrap();
    db.put(b"durable", b"1").unwrap();
    faults.fail_sync.store(true, Ordering::SeqCst);
    assert!(db.put(b"lost?", b"2").is_err(), "fsync 失败的写入不能被确认");
    faults.fail_sync.store(false, Ordering::SeqCst);
    // fsync 失败之后内核可能已经丢弃了脏页：不能假装后面的写入是安全的
    let e = db.put(b"later", b"3").unwrap_err();
    assert_eq!(e.code, "readonly");
    assert!(db.stats().fatal_error.is_some());
    // 读取仍然可用
    assert_eq!(db.get(b"durable").unwrap().as_deref(), Some(&b"1"[..]));
    drop(db);
    o.faults = None;
    let db = Db::open(d.path(), o).unwrap();
    assert_eq!(db.get(b"durable").unwrap().as_deref(), Some(&b"1"[..]));
    assert!(db.get(b"later").unwrap().is_none());
    db.put(b"works-again", b"4").unwrap();
}

#[test]
fn open_fails_cleanly_on_unusable_paths() {
    let d = TempDir::new("fault-path");
    // 路径中间是一个普通文件
    let file = d.path().join("plainfile");
    std::fs::write(&file, b"x").unwrap();
    let e = Db::open(&file.join("db"), opts()).err().unwrap();
    assert_eq!(e.code, "io");
    let e = Db::open(&file, opts()).err().unwrap();
    assert_eq!(e.code, "io");
    // 备份到无法创建的位置
    let db = Db::open(&d.path().join("db"), opts()).unwrap();
    db.put(b"a", b"1").unwrap();
    assert_eq!(db.backup(&file.join("bk")).unwrap_err().code, "io");
    assert_eq!(db.get(b"a").unwrap().as_deref(), Some(&b"1"[..]));
    // 只读目录（root 不受权限限制，此时跳过）
    use std::os::unix::fs::PermissionsExt;
    let ro = d.path().join("readonly");
    std::fs::create_dir(&ro).unwrap();
    std::fs::set_permissions(&ro, std::fs::Permissions::from_mode(0o500)).unwrap();
    let probe = std::fs::write(ro.join("probe"), b"x");
    if probe.is_err() {
        let e = Db::open(&ro, opts()).err().unwrap();
        assert_eq!(e.code, "io");
    } else {
        eprintln!("以 root 运行：跳过只读目录的权限检查");
    }
    std::fs::set_permissions(&ro, std::fs::Permissions::from_mode(0o700)).unwrap();
}
